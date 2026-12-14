import {
  type Actor,
  type DeployEnvironment,
  type DeployHoldInputSchema,
  type DeployInput,
  type DeployRecipe,
  type DeployRecord,
  type DeployReplaces,
  type DeployResult,
  type DeployRunStep,
  deployHasCommit,
  deployIsActive,
  didWords,
  OWNER,
  type PlanDeployInput,
  type PlanDeployResult,
  PRIVATE,
  plannedCommit,
  type RemoteConfig,
} from "@majhi/shared";
import type { z } from "zod";
import { mrRemoteName } from "../../code/mrs/remote.ts";
import { classifyRemoteCommand } from "../../integrations/connections/remote-command.ts";
import { errorMessage, UserError } from "../../platform/errors.ts";
import type { DeployRepo } from "../../platform/store/deploys.ts";
import { type DeployGit, type DeployHead, envKeys, type SyncHead, syncFact } from "./git.ts";
import { gitlabVariableKeys } from "./gitlab.ts";
import { type DeployRefusal, deployIsUnchecked, deployRefusal } from "./guards.ts";
import { incidentBrief } from "./incident.ts";
import {
  bindRuns,
  bindsOf,
  commitOfVersion,
  deployedComponents,
  isBuild,
  isVersionless,
  nextPatch,
  notForChange,
  sentOf,
  tagOf,
  tagsOfRunning,
  versionPutLive,
  versionSent,
  withoutVersion,
  wordsOf,
} from "./recipe.ts";
import {
  type DeployContext,
  DeployProblem,
  type DeployProvider,
  type ProviderDeps,
  type Providers,
  type RepoRef,
  type RunHandle,
} from "./types.ts";
import { type VerifyDeps, verifyDeploy } from "./verify.ts";

/**
 * Deploys (docs/briefs/deploy-v2.md). `plan` writes a task's steps as planned records. `deploy` decides
 * whether a deploy may start, makes (or takes) the one record for the environment and commit, and returns at once;
 * the record's runs are followed in the background, in order, until they end, then checked. A failed run or check
 * rolls back, opens an incident task and tells the owner.
 *
 * Every step is keyed by the record: asking again for the same environment and commit finds the record, so a
 * deploy is never started twice, and a restart picks up the records that were moving.
 */

export interface DeployProject {
  id: string;
  org: string;
  path: string;
  base: string | undefined;
  remotes: Readonly<Record<string, RemoteConfig>>;
  environments: readonly DeployEnvironment[];
}

export interface DeployTask {
  id: string;
  org: string | undefined;
  repos?: readonly { project: string; landed?: { commit: string } | undefined }[];
}

export interface DeployDeps {
  repo: DeployRepo;
  projects: { get(id: string): Promise<DeployProject> };
  tasks: { get(id: string): DeployTask | undefined; landedCommits(project: string): ReadonlySet<string> };
  git: DeployGit;
  /**
   * Reads the base branch of these remotes again from where they live, so a deploy decides from what they have now.
   * A sentence when one could not be read (no sign-in, no route). Absent: the refs the project has are used as they are.
   */
  refresh?: (project: DeployProject, remotes: readonly string[], base: string) => Promise<string | undefined>;
  /** The host and repo of one of the project's remotes (default: the one merge requests go to). Undefined when it is not a host a provider reaches. */
  repoRef(project: DeployProject, remote?: string): Promise<RepoRef | undefined>;
  /** The project's card sets a test, build or lint command, so a commit no merge produced is unverified. */
  checksConfigured(project: string): boolean | Promise<boolean>;
  providers: Providers;
  providerDeps: ProviderDeps;
  /**
   * Sends the base branch to a remote that deploys, when it lacks the commit: a fast-forward, never forced, and only
   * what the actor may do (the owner's own deploy, or the workspace's authority for the captain's). Absent: nothing is
   * pushed, and a commit the host lacks waits to be pushed.
   */
  publish?: (input: {
    project: DeployProject;
    remote: string;
    branch: string;
    commit: string;
    actor: DeployActor;
    /** The deploy is a case's incident fix: the workspace's "Captain ships" switch applies to its push. */
    incidentFix: boolean;
  }) => Promise<{ ok: true } | { ok: false; why: string }>;
  /** One look at an environment's check address. */
  looks: Pick<VerifyDeps, "health">;
  /** How long the check after the runs lasts. */
  checkSeconds: number;
  /** Opens the incident task of a failed deploy and returns its id. */
  openIncident(input: {
    org: string;
    project: string;
    record: DeployRecord;
    title: string;
    text: string;
  }): Promise<string | undefined>;
  tellOwner(org: string, key: string, text: string): void;
  audit(row: {
    org: string;
    task: string;
    by: DeployRecord["by"];
    ok: boolean;
    title: string;
    detail: string;
  }): void;
  /** Something about deploys changed: screens read again. */
  changed(): void;
  /** A deploy went live: the next step of the plan may go now. */
  onLive?: (record: DeployRecord) => void;
  /** A task's plan came back empty: nothing deploys for its head. Kept so the ship decision does not wait for a plan. */
  nothingDeploys?: (task: string, by: DeployActor) => Promise<void>;
  /** One line in the room of the task a deploy belongs to, keyed so a repeat says nothing new. */
  taskNote?: (task: string, key: string, level: "info" | "warn", text: string) => void;
  /** The files a task changed in a project, when git can say: a plan leaves out the environments that deploy other parts. */
  changedIn?: (task: string, project: string) => Promise<string[] | undefined>;
  now(): Date;
  sleep(ms: number): Promise<void>;
  /** Time between looks at a run, and between looks of the check. */
  pollMs: number;
  verifyMs: number;
  /** A run that has not ended by then failed. */
  runTimeoutMs: number;
}

export type DeployActor = DeployRecord["by"];

/** What a deploy asks for: an environment of a project, the runs to start, and what it ships. */
export interface DeployRequest {
  project: string;
  env: string;
  runs: readonly DeployRunStep[];
  /** Default: the project's base branch tip. */
  commit?: string | undefined;
  task?: string | undefined;
  confirmUnchecked?: boolean | undefined;
  /** The record this is a step of, when it is one. */
  record?: DeployRecord | undefined;
  /** A deploy about to start: the remotes are read again first and waited for. A look at the plan never waits. */
  fresh?: boolean | undefined;
}

/** What the caller already knows about a deploy, from the owner or from the case: kept on the record. */
export interface DeployHint {
  /** What the environment runs now, when the caller read it or the owner said. */
  replaces?: DeployReplaces | undefined;
  /** The deploy is a case's incident fix, so a push of the base branch it needs is part of shipping that fix. */
  incidentFix?: boolean | undefined;
}

/** What a decision to deploy says before anything starts: the sentence that stops it, or what it would run with. */
export type Evaluated =
  | {
      ok: false;
      why: string;
      kind: DeployRefusal["kind"] | "setup" | "unpushed" | "sync";
      /** For `unpushed`: the commit the host lacks, which `deploy` sends first. */
      commit?: string;
      /** For `sync`: the deploy remote has commits the source lacks, and what they are. */
      sync?: SyncHead;
    }
  | { ok: true; project: DeployProject; env: DeployEnvironment; ctx: DeployContext; unchecked: boolean };

/** Calls to a provider that fail this many times in a row end the follow: what the run did is not known. */
const MAX_POLL_ERRORS = 5;
/** How long the host's answer about a commit is kept: a board that reads every few seconds asks the host once. */
const PREFLIGHT_KEEP_MS = 30_000;
/** How old the remotes' refs may be before a look at the plan (not a click) reads them again in the background. */
const BACKGROUND_REFRESH_MS = 5 * 60_000;

const reasonOf = (err: unknown): string => {
  const text = err instanceof DeployProblem ? err.message : errorMessage(err);
  return text.length > 600 ? `${text.slice(0, 599)}…` : text;
};

export class DeployService {
  private readonly flying = new Set<Promise<void>>();
  private readonly lanes = new Map<string, Promise<void>>();
  private readonly rollingBack = new Set<number>();
  private readonly listeners: (() => void)[] = [];
  private readonly preflights = new Map<
    string,
    { at: number; answer: { kind: "unpushed" | "setup"; why: string } | undefined }
  >();

  private readonly observed = new Map<number, number>();

  /** Read the actual target in the background; reports in a conversation never mark a deploy live. */
  reconcilePlanned(record: DeployRecord): void {
    const last = this.observed.get(record.id);
    if (record.state !== "planned" || (last !== undefined && this.deps.now().getTime() - last < 30_000))
      return;
    if (this.observed.size >= 1000) this.observed.clear();
    this.observed.set(record.id, this.deps.now().getTime());
    const work = this.observePlanned(record)
      .catch(() => undefined)
      .finally(() => {
        this.flying.delete(work);
      });
    this.flying.add(work);
  }

  private async observePlanned(record: DeployRecord): Promise<void> {
    const landing =
      record.task === undefined
        ? undefined
        : this.deps.tasks.get(record.task)?.repos?.find((r) => r.project === record.project)?.landed;
    if (landing === undefined) return;
    const project = await this.deps.projects.get(record.project);
    const env = project.environments.find((e) => e.env === record.env);
    if (env?.recipe === undefined || project.base === undefined) return;
    const current = await this.current(record.project, record.env);
    if (current?.commit === undefined || current.from === "record" || current.from === "owner") return;
    const head = await this.headOf(project, project.base, record.runs, true);
    if (head.kind !== "ready") return;
    if (head.commit !== current.commit) {
      const trees = this.deps.git.tree;
      if (trees === undefined) return;
      const expected = await trees(project.path, head.commit);
      if (expected === undefined || (await trees(project.path, current.commit)) !== expected) return;
    }
    if (current.commit !== landing.commit) {
      const expected = await this.deps.git.tree?.(project.path, landing.commit);
      if (expected === undefined || (await this.deps.git.tree?.(project.path, current.commit)) !== expected)
        return;
    }
    if (!(await this.verified(project, current.commit))) return;
    const result = await this.verify(this.contextFor(project, env, current.commit, project.base));
    if (!result.ok) return;
    const again = await this.current(record.project, record.env);
    if (
      again?.commit !== current.commit ||
      again.version !== current.version ||
      again.from === "record" ||
      again.from === "owner"
    )
      return;
    const at = this.deps.now().toISOString();
    const live = this.deps.repo.observeLive(record.id, current.commit, at, {
      ...(current.version === undefined ? {} : { version: current.version }),
      check: { ok: true, detail: `Observed deployment: ${result.detail}`, at },
    });
    if (live === undefined) return;
    this.audit(live, true, "Reconciled a verified deployment observed on the target");
    this.changed();
    this.deps.onLive?.(live);
  }

  constructor(private readonly deps: DeployDeps) {}

  private contextFor(
    project: DeployProject,
    env: DeployEnvironment,
    commit: string,
    base: string,
  ): DeployContext {
    return {
      org: project.org,
      project: project.id,
      env,
      base,
      commit,
      repoOf: (remote) => this.deps.repoRef(project, remote),
    };
  }

  /** A merge commit is checked when its full tree equals an already verified landing. */
  private async verified(project: DeployProject, commit: string): Promise<boolean> {
    const landed = this.deps.tasks.landedCommits(project.id);
    if (landed.has(commit)) return true;
    if (this.deps.git.tree === undefined) return false;
    const tree = await this.deps.git.tree(project.path, commit);
    if (tree === undefined) return false;
    for (const checked of landed) {
      if ((await this.deps.git.tree(project.path, checked)) === tree) return true;
    }
    return false;
  }

  /** Why a deploy of the commit to the environment may not start, or what it would run with. Starts nothing. */
  async evaluate(req: DeployRequest, actor: DeployActor, rest?: string): Promise<Evaluated> {
    const project = await this.deps.projects.get(req.project);
    const env = project.environments.find((e) => e.env === req.env);
    if (env === undefined) {
      return { ok: false, kind: "setup", why: `${project.id} has no ${req.env} environment.` };
    }
    if (req.runs.length === 0) {
      return { ok: false, kind: "setup", why: `The deploy of ${req.env} has no runs to start.` };
    }
    if (actor === "captain" && req.runs.some((r) => r.kind === "ssh")) {
      return { ok: false, kind: "setup", why: "An ssh run is the owner's: the captain does not start one." };
    }
    if (req.task !== undefined) {
      const task = this.deps.tasks.get(req.task);
      if ((task?.org ?? PRIVATE) !== project.org) {
        return { ok: false, kind: "setup", why: `${req.task} is not in the workspace of ${project.id}.` };
      }
    }
    const base = project.base;
    if (base === undefined) return { ok: false, kind: "setup", why: `${project.id} has no base branch.` };
    const head = await this.headOf(project, base, req.runs, req.fresh === true);
    if (head.kind === "unreadable") return { ok: false, kind: "unreadable", why: head.why };
    if (head.kind === "sync") {
      return {
        ok: false,
        kind: "sync",
        sync: head,
        why: `${syncFact(head)}, so the merged work cannot be pushed there as it is.`,
      };
    }
    const tip = head.commit;
    const commit = req.commit ?? tip;
    // The steps of the current plan before this one go first, each live. A step of an older plan does not count:
    // one that went out at another commit of this project, or that a later step of the same environment replaced.
    const before =
      req.record === undefined || req.record.task === undefined
        ? []
        : (() => {
            const all = this.deps.repo.ofTask(req.record.task);
            return all
              .filter((r) => r.seq < (req.record?.seq ?? 0))
              .filter((r) => !(r.project === project.id && deployHasCommit(r) && r.commit !== commit))
              .filter((r) => !all.some((o) => o.seq > r.seq && o.project === r.project && o.env === r.env))
              .map((r) => ({ env: `${r.project} ${r.env}`, live: r.state === "live" }));
          })();
    const facts = {
      actor,
      commit,
      tip,
      landed: await this.verified(project, commit),
      checksConfigured: await this.deps.checksConfigured(project.id),
      confirmUnchecked: req.confirmUnchecked === true,
      before,
      rest,
    };
    const refused = deployRefusal(facts);
    if (refused !== undefined) return { ok: false, ...refused };
    const ctx = this.contextFor(project, env, commit, base);
    // The host must have the commit before a run starts. A commit not pushed yet is a wait, not a failure.
    const missing = await this.hostLacks(ctx, req.runs);
    if (missing !== undefined) return { ok: false, ...missing, commit };
    return { ok: true, project, env, unchecked: deployIsUnchecked(facts), ctx };
  }

  /**
   * The head a deploy ships: the base branch of the remote the task landed on, checked against the remotes the runs
   * deploy on. The remotes are read again first (at most once in a while), never the owner's local branch.
   */
  private async headOf(
    project: DeployProject,
    base: string,
    runs: readonly DeployRunStep[],
    wait: boolean,
  ): Promise<DeployHead> {
    const source = mrRemoteName(project.remotes);
    const deploy = [...new Set(runs.flatMap((r) => ("remote" in r ? [r.remote] : [])))];
    const problem = await this.refreshed(project, [source, ...deploy], base, wait);
    const head = await this.deps.git.heads(project.path, base, source, deploy);
    // A remote that could not be read and has no copy here: say why, not only that the copy is missing.
    return head.kind === "unreadable" && problem !== undefined ? { kind: "unreadable", why: problem } : head;
  }

  private readonly refreshing = new Map<string, { at: number; running: Promise<string | undefined> }>();

  /**
   * Reads the remotes' base again, once at a time. A deploy (the click) and the push wait for it, at most once every
   * 30 seconds. A look at the plan (the board, the chores) never waits: it starts the read when the last one is five
   * minutes old and goes on with the refs it has, so a slow or unreachable host never holds a screen.
   */
  private refreshed(
    project: DeployProject,
    remotes: readonly string[],
    base: string,
    wait: boolean,
  ): Promise<string | undefined> {
    const refresh = this.deps.refresh;
    if (refresh === undefined) return Promise.resolve(undefined);
    const names = [...new Set(remotes)];
    const key = `${project.id}:${base}:${names.join(",")}`;
    const at = this.deps.now().getTime();
    const seen = this.refreshing.get(key);
    if (seen !== undefined && at - seen.at < (wait ? PREFLIGHT_KEEP_MS : BACKGROUND_REFRESH_MS)) {
      return wait ? seen.running : Promise.resolve(undefined);
    }
    const running = refresh(project, names, base).catch((err: unknown) => reasonOf(err));
    this.refreshing.set(key, { at, running });
    return wait ? running : Promise.resolve(undefined);
  }

  /** Asks the providers whether the host has the commit, once in a while for the same environment and commit. */
  private async hostLacks(
    ctx: DeployContext,
    runs: readonly DeployRunStep[],
  ): Promise<{ kind: "unpushed" | "setup"; why: string } | undefined> {
    const key = `${ctx.project}:${ctx.env.env}:${ctx.commit}`;
    const seen = this.preflights.get(key);
    const at = this.deps.now().getTime();
    if (seen !== undefined && at - seen.at < PREFLIGHT_KEEP_MS) return seen.answer;
    let answer: { kind: "unpushed" | "setup"; why: string } | undefined;
    try {
      for (const step of runs) {
        const why = await this.deps.providers[step.kind].preflight(ctx, step);
        if (why !== undefined) {
          answer = { kind: "unpushed", why };
          break;
        }
      }
    } catch (err) {
      answer = { kind: "setup", why: reasonOf(err) };
    }
    this.preflights.set(key, { at, answer });
    return answer;
  }

  /**
   * Writes a task's plan: the ordered steps, as planned records that replace the task's planned ones. Nothing runs.
   * The rails are here, not in the captain's prompt: an environment the project has, no ssh run from the captain,
   * a task and projects of one workspace, a step once.
   */
  async plan(input: PlanDeployInput, actor: DeployActor): Promise<PlanDeployResult> {
    return this.writePlan({ ...input, steps: await this.withEveryTarget(input.task, input.steps) }, actor);
  }

  /**
   * A plan that deploys a project to production deploys it to every production environment the project has that
   * its CI deploys (those with a recipe), one after another: the steps the plan names first, in its order, then the
   * rest in the project's order. A step the plan holds, or an environment the plan names, stays as it is. The ones
   * added are those that deploy a part the task changed (`notForChange`, the rule a case deploy uses too).
   */
  private async withEveryTarget(
    task: string,
    steps: PlanDeployInput["steps"],
  ): Promise<PlanDeployInput["steps"]> {
    const out = [...steps];
    for (const id of new Set(steps.map((s) => s.project))) {
      const project = await this.deps.projects.get(id).catch(() => undefined);
      if (project === undefined) continue;
      const production = project.environments.filter((e) => e.tier === "production");
      const goesToProduction = steps.some((s) => s.project === id && production.some((e) => e.env === s.env));
      if (!goesToProduction) continue;
      const last = out.map((s) => s.project).lastIndexOf(id);
      const deployable = production.filter((e) => e.recipe !== undefined);
      const changed = await this.deps.changedIn?.(task, id).catch(() => undefined);
      const more = deployable
        .filter((e) => !steps.some((s) => s.project === id && s.env === e.env))
        .filter((e) => notForChange(e, deployable, changed) === undefined)
        .map((e) => ({
          project: id,
          env: e.env,
          note: "Every production environment of the project gets the change, one after another.",
        }));
      out.splice(last + 1, 0, ...more);
    }
    return out.slice(0, 20);
  }

  private async writePlan(input: PlanDeployInput, actor: DeployActor): Promise<PlanDeployResult> {
    const task = this.deps.tasks.get(input.task);
    if (task === undefined) throw new UserError(`There is no task ${input.task}.`, 404);
    const org = task.org ?? PRIVATE;
    const seen = new Set<string>();
    for (const step of input.steps) {
      const project = await this.deps.projects.get(step.project).catch(() => undefined);
      if (project === undefined) throw new UserError(`There is no project ${step.project}.`, 404);
      if (project.org !== org) {
        throw new UserError(`${step.project} is not in the workspace of ${input.task}.`, 409);
      }
      if (!project.environments.some((e) => e.env === step.env)) {
        throw new UserError(
          `${step.project} has no ${step.env} environment. Its environments: ${project.environments.map((e) => e.env).join(", ") || "none"}.`,
          409,
        );
      }
      if (actor === "captain" && (step.runs ?? []).some((r) => r.kind === "ssh")) {
        throw new UserError("An ssh run is the owner's: the captain does not plan one.", 409);
      }
      if (
        step.runs === undefined &&
        project.environments.find((e) => e.env === step.env)?.recipe === undefined
      ) {
        throw new UserError(
          `${step.env} of ${step.project} has no recipe read from its CI, so name the runs to start.`,
          409,
        );
      }
      const key = `${step.project}:${step.env}`;
      if (seen.has(key)) throw new UserError(`${step.env} of ${step.project} is in the plan twice.`, 409);
      seen.add(key);
    }
    // A step that names no runs is the environment's recipe: what it cannot fill is said in the step's note.
    // 2026-12-14: runs the plan named won over the environment's recipe, so nbr got kinbe's GitHub runs and failed.
    // An environment with a recipe deploys by its recipe; named runs are only for one without.
    // if (step.runs !== undefined) return { runs: step.runs, said: undefined };
    const runsOf = async (step: PlanDeployInput["steps"][number]) => {
      const env = (await this.deps.projects.get(step.project)).environments.find((e) => e.env === step.env);
      const recipe = env?.recipe;
      if (recipe === undefined && step.runs !== undefined) return { runs: step.runs, said: undefined };
      if (recipe === undefined) throw new UserError(`${step.env} has no recipe.`, 409);
      const said = recipe.asks.map((a) => a.question).join(" ");
      const narrowed =
        recipe.components === undefined
          ? ""
          : ` Deploys ${recipe.components.all}: nothing narrows it to one part.`;
      return {
        runs: recipe.deploy,
        said: `From ${recipe.from.file}.${narrowed}${said === "" ? "" : ` Needs the owner: ${said}`}`,
      };
    };
    const chosen = await Promise.all(input.steps.map(runsOf));
    const notes = await Promise.all(
      input.steps.map(async (step, i) => {
        const gap = await this.envGap(org, step.project, step.env);
        const note = [step.note, chosen[i]?.said, gap].filter((n) => n !== undefined).join(" ");
        return note === "" ? undefined : note.slice(0, 500);
      }),
    );
    const at = this.deps.now().toISOString();
    // Steps that ran keep their place: the new ones come after them.
    const kept = this.deps.repo
      .ofTask(input.task)
      .filter((r) => r.state !== "planned" && !(r.state === "held" && !deployHasCommit(r)));
    const first = Math.max(0, ...kept.map((r) => r.seq)) + 1;
    const records = this.deps.repo.replacePlan(
      input.task,
      input.steps.map((step, i) => ({
        org,
        project: step.project,
        env: step.env,
        commit: plannedCommit(input.task, first + i),
        state: step.hold === undefined ? ("planned" as const) : ("held" as const),
        runs: chosen[i]?.runs ?? [],
        seq: first + i,
        ...(notes[i] === undefined ? {} : { note: notes[i] }),
        ...(step.hold === undefined ? {} : { reason: "Held for a migration: the owner lets it go" }),
        task: input.task,
        by: actor,
        at,
      })),
    );
    if (input.steps.length === 0) await this.deps.nothingDeploys?.(input.task, actor);
    this.changed();
    return { records };
  }

  /**
   * The keys of the release's `.env.example` that the environment's env variable lacks, in a sentence, or
   * undefined when nothing is missing or the environment names no variable. Names only, never a value.
   */
  private async envGap(org: string, projectId: string, envName: string): Promise<string | undefined> {
    const project = await this.deps.projects.get(projectId).catch(() => undefined);
    const env = project?.environments.find((e) => e.env === envName);
    if (project === undefined || env?.envVariable === undefined || project.base === undefined)
      return undefined;
    const name = env.envVariable;
    const tip = await this.deps.git.tip(project.path, project.base);
    const example =
      tip === undefined ? undefined : await this.deps.git.file(project.path, tip, ".env.example");
    if (example === undefined) return undefined;
    const repo = await this.deps.repoRef(project);
    if (repo === undefined)
      return `Could not check ${name}: the project's remote is not on a host majhi reaches.`;
    const got = await gitlabVariableKeys(this.deps.providerDeps, org, repo, name);
    if ("problem" in got) return `Could not check ${name}: ${got.problem}.`;
    const have = new Set(got.keys);
    const missing = envKeys(example).filter((k) => !have.has(k));
    if (missing.length === 0) return undefined;
    const listed = `${missing.slice(0, 12).join(", ")}${missing.length > 12 ? ` and ${missing.length - 12} more` : ""}`;
    return `${name} lacks ${listed} from .env.example.`;
  }

  /**
   * Deploys to an environment: a planned (or held, or failed) record by id, or the owner's own request. Returns the
   * record at once. The same environment and commit twice is one deploy: the second call returns the first's
   * record and starts nothing.
   */
  async deploy(
    input: DeployInput,
    actor: DeployActor,
    rest?: string,
    hint: DeployHint = {},
  ): Promise<DeployResult> {
    const rec = "record" in input ? this.deps.repo.get(input.record) : undefined;
    if ("record" in input && rec === undefined) {
      throw new UserError(`There is no deploy ${input.record}.`, 404);
    }
    const req: DeployRequest =
      rec !== undefined
        ? {
            project: rec.project,
            env: rec.env,
            runs: rec.runs,
            record: rec,
            ...(rec.task === undefined ? {} : { task: rec.task }),
            ...(deployHasCommit(rec) ? { commit: rec.commit } : {}),
            confirmUnchecked: input.confirmUnchecked === true,
          }
        : "record" in input
          ? (() => {
              throw new UserError("There is no such deploy.", 404);
            })()
          : { ...input, confirmUnchecked: input.confirmUnchecked === true };
    const retry = input.retry === true;
    const named =
      rec !== undefined
        ? rec
        : req.commit === undefined
          ? undefined
          : this.deps.repo.find(req.project, req.env, req.commit);
    // A record of this commit that is moving or live is the answer: nothing about it is decided again.
    if (named !== undefined && (deployIsActive(named.state) || named.state === "live")) {
      return { record: named, repeat: true };
    }
    // Failed or rolled back, and nobody asked to try again: the captain never retries a deploy by itself.
    if (
      rec !== undefined &&
      (rec.state === "failed" || rec.state === "rolled-back") &&
      !(retry && actor === "owner")
    ) {
      return { record: rec, repeat: true };
    }
    let evaluated = await this.evaluate({ ...req, fresh: true }, actor, rest);
    // A GitLab pipeline only has the commit once it is pushed there: send it, then look again.
    if (!evaluated.ok && evaluated.kind === "unpushed") {
      const sent = await this.publish(req, actor, hint.incidentFix === true);
      if (sent !== undefined) {
        if (!sent.ok) throw new UserError(sent.why, 409);
        evaluated = await this.evaluate({ ...req, fresh: true }, actor, rest);
      }
    }
    if (!evaluated.ok) throw new UserError(evaluated.why, 409);
    const { ctx, project, env } = evaluated;
    const existing = this.deps.repo.find(project.id, env.env, ctx.commit);
    const at = this.deps.now().toISOString();
    const carried = {
      by: actor,
      ...(req.task === undefined ? {} : { task: req.task }),
      ...(evaluated.unchecked ? { unchecked: true } : {}),
    };
    let record: DeployRecord | undefined;
    if (rec !== undefined && existing !== undefined && existing.id !== rec.id) {
      // Another record already has this environment and commit (another task shipped the same head): that one is
      // the answer, and the step that was only planned is moot.
      if (!deployHasCommit(rec)) this.deps.repo.dropUnstarted(rec.id);
      // The same head already failed here and the owner asks again: that is a retry of the failed record.
      const again =
        retry && actor === "owner" && (existing.state === "failed" || existing.state === "rolled-back")
          ? this.deps.repo.move(existing.id, existing.state, "queued", at, { ...carried, runs: req.runs })
          : undefined;
      if (again !== undefined) {
        this.audit(again, true, `Started by ${actor}`);
        this.changed();
        this.kick(again.id);
        return { record: again, repeat: false };
      }
      this.changed();
      return { record: existing, repeat: true };
    }
    if (rec !== undefined) {
      const stand = deployHasCommit(rec) ? {} : { commit: ctx.commit };
      if (rec.state === "failed" || rec.state === "rolled-back") {
        record = this.deps.repo.move(rec.id, rec.state, "queued", at, carried);
      } else if (rec.state === "planned" || rec.state === "held") {
        record = this.deps.repo.move(rec.id, rec.state, "queued", at, { ...carried, ...stand });
      }
    } else if (existing === undefined) {
      record = this.deps.repo.create({
        org: project.org,
        project: project.id,
        env: env.env,
        commit: ctx.commit,
        state: "queued",
        runs: req.runs,
        at,
        ...carried,
      });
    } else if (deployIsActive(existing.state) || existing.state === "live") {
      return { record: existing, repeat: true };
    } else if (existing.state === "held") {
      record = this.deps.repo.move(existing.id, "held", "queued", at, {
        ...carried,
        ...(existing.runs.length === 0 ? { runs: req.runs } : {}),
      });
    } else if (retry && actor === "owner") {
      record = this.deps.repo.move(existing.id, existing.state, "queued", at, {
        ...carried,
        runs: req.runs,
      });
    } else {
      return { record: existing, repeat: true };
    }
    if (record === undefined) {
      // Another caller made or moved it first: its record is the answer.
      const winner = this.deps.repo.find(project.id, env.env, ctx.commit);
      if (winner === undefined) throw new Error("A deploy record vanished");
      return { record: winner, repeat: true };
    }
    if (hint.replaces !== undefined && record.replaces === undefined) {
      record = this.deps.repo.annotate(record.id, at, { replaces: hint.replaces }) ?? record;
    }
    this.audit(record, true, `Started by ${actor}`);
    this.changed();
    this.kick(record.id);
    return { record, repeat: false };
  }

  /**
   * Pushes the base branch to each GitLab remote the request's runs go through, when that host lacks the commit. Undefined
   * when nothing here pushes (no pusher, no GitLab run, or the remotes have it). The host's answer is read again after.
   */
  private async publish(
    req: DeployRequest,
    actor: DeployActor,
    incidentFix: boolean,
  ): Promise<{ ok: true } | { ok: false; why: string } | undefined> {
    const publish = this.deps.publish;
    if (publish === undefined) return undefined;
    const project = await this.deps.projects.get(req.project);
    if (project.base === undefined) return undefined;
    const head =
      req.commit === undefined ? await this.headOf(project, project.base, req.runs, true) : undefined;
    const commit = req.commit ?? (head?.kind === "ready" ? head.commit : undefined);
    if (commit === undefined) return undefined;
    const remotes = new Set<string>();
    for (const run of req.runs) {
      if (run.kind === "gitlab-job" || run.kind === "gitlab-pipeline" || run.kind === "gitlab-merge") {
        remotes.add(run.remote);
      }
    }
    let sent = false;
    for (const remote of remotes) {
      const done = await publish({ project, remote, branch: project.base, commit, actor, incidentFix });
      if (!done.ok) return done;
      sent = true;
    }
    if (!sent) return undefined;
    if (req.task !== undefined) {
      this.deps.taskNote?.(
        req.task,
        `publish:${project.id}:${commit}`,
        "info",
        `Pushed ${project.base} to ${[...remotes].join(", ")}, so its pipeline has ${commit.slice(0, 7)}.`,
      );
    }
    // The host's answer about the commit is not the one kept from before the push.
    for (const key of [...this.preflights.keys()]) {
      if (key.startsWith(`${project.id}:`)) this.preflights.delete(key);
    }
    return { ok: true };
  }

  /** The owner said hold: no rule deploys this step or commit until the owner does it. */
  async hold(input: z.infer<typeof DeployHoldInputSchema>, by: Actor = OWNER): Promise<DeployRecord> {
    const heldWords = didWords(by, "held", "it");
    const deployBy = by.kind === "owner" ? "owner" : "captain";
    const at = this.deps.now().toISOString();
    if ("record" in input) {
      const rec = this.deps.repo.get(input.record);
      if (rec === undefined) throw new UserError(`There is no deploy ${input.record}.`, 404);
      if (rec.state === "held") return rec;
      if (rec.state !== "planned" && rec.state !== "queued") {
        throw new UserError(`Deploy ${rec.id} is ${rec.state}, so it cannot be held.`, 409);
      }
      const held = this.deps.repo.move(rec.id, rec.state, "held", at, { reason: heldWords, by: deployBy });
      if (held === undefined) throw new UserError(`Deploy ${rec.id} changed while it was held.`, 409);
      this.changed();
      return held;
    }
    const existing = this.deps.repo.find(input.project, input.env, input.commit);
    if (existing !== undefined) return existing;
    const project = await this.deps.projects.get(input.project);
    if (!project.environments.some((e) => e.env === input.env)) {
      throw new UserError(`${project.id} has no ${input.env} environment.`);
    }
    const record = this.deps.repo.create({
      org: project.org,
      project: project.id,
      env: input.env,
      commit: input.commit,
      state: "held",
      runs: input.runs ?? [],
      by: deployBy,
      reason: heldWords,
      at,
      ...(input.task === undefined ? {} : { task: input.task }),
    });
    const made = record ?? this.deps.repo.find(input.project, input.env, input.commit);
    if (made === undefined) throw new Error("A deploy record vanished");
    this.changed();
    return made;
  }

  /**
   * Goes back: runs the runs of the environment's earlier live deploy again, for a deploy that is live or whose
   * own rollback did not work. The owner's click, and what the captain log offers instead of Undo.
   */
  async rollback(id: number, actor: DeployActor): Promise<DeployResult> {
    const record = this.deps.repo.get(id);
    if (record === undefined) throw new UserError(`There is no deploy ${id}.`, 404);
    if (record.state === "rolled-back") return { record, repeat: true };
    if (record.state !== "live" && record.state !== "failed") {
      throw new UserError(
        `Deploy ${id} is ${record.state}. Only a live or a failed deploy can be rolled back.`,
        409,
      );
    }
    if (record.state === "live" && this.deps.repo.latestLive(record.project, record.env)?.id !== record.id) {
      throw new UserError(`A newer deploy of ${record.env} is live. Roll that one back.`, 409);
    }
    if (this.rollingBack.has(id)) return { record, repeat: true };
    this.rollingBack.add(id);
    this.changed();
    try {
      const done = await this.goBack(record);
      this.audit(record, done.ok, `Rolled back by ${actor}: ${done.detail}`);
      const at = this.deps.now().toISOString();
      const moved = done.ok
        ? this.deps.repo.move(record.id, record.state, "rolled-back", at, { rollback: done, finished: true })
        : this.deps.repo.annotate(record.id, at, { rollback: done });
      this.changed();
      if (moved === undefined) throw new UserError(`Deploy ${id} changed while it was rolled back.`, 409);
      if (!done.ok) throw new UserError(`The rollback did not work: ${done.detail}`, 409);
      return { record: moved, repeat: false };
    } finally {
      this.rollingBack.delete(id);
    }
  }

  /**
   * Whether these runs can be put back: every one of them can run again for an earlier commit (see `goBack`). A
   * deploy that cannot be put back is not started by the captain on its own.
   */
  repeatable(runs: readonly DeployRunStep[]): boolean {
    return runs.length > 0 && runs.every((step) => this.deps.providers[step.kind].redeploy !== undefined);
  }

  /** Whether the project's remote is on a host the deploy runs reach, so a landed commit must be pushed first. */
  async onHost(projectId: string): Promise<boolean> {
    const project = await this.deps.projects.get(projectId).catch(() => undefined);
    return project !== undefined && (await this.deps.repoRef(project)) !== undefined;
  }

  /** The deploys whose rollback is running now. */
  rollingBackIds(): number[] {
    return [...this.rollingBack];
  }

  /** Calls `listener` whenever a deploy record changes. */
  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  /** A project's deploys, newest first. */
  history(project: string, limit = 30): DeployRecord[] {
    return this.deps.repo.ofProject(project, limit);
  }

  /** Follows every deploy that was moving when majhi stopped. */
  resume(): void {
    for (const record of this.deps.repo.active()) this.kick(record.id);
  }

  /** Resolves when no deploy is being followed: for tests and a clean shutdown. */
  async idle(): Promise<void> {
    while (this.flying.size > 0) await Promise.all([...this.flying]);
  }

  // ---------------------------------------------------------------------------
  // Following a deploy

  private kick(id: number): void {
    const record = this.deps.repo.get(id);
    if (record === undefined) return;
    // One at a time per environment: a newer commit waits for the one that is going out.
    const lane = `${record.project}:${record.env}`;
    const before = this.lanes.get(lane) ?? Promise.resolve();
    const next: Promise<void> = before
      .then(() => this.drive(id))
      .catch((err: unknown) => this.crashed(id, err));
    this.lanes.set(lane, next);
    this.flying.add(next);
    void next.finally(() => {
      this.flying.delete(next);
      if (this.lanes.get(lane) === next) this.lanes.delete(lane);
    });
  }

  private async drive(id: number): Promise<void> {
    let record = this.deps.repo.get(id);
    let resumed = true;
    if (record?.state === "queued") {
      record = await this.begin(record);
      resumed = false;
    }
    if (record?.state === "running") record = await this.follow(record, resumed);
    if (record?.state === "verifying") await this.check(record);
  }

  /** The follow itself broke (a bug, a full disk): the record must not stay moving for ever. */
  private async crashed(id: number, err: unknown): Promise<void> {
    const record = this.deps.repo.get(id);
    if (record === undefined || !deployIsActive(record.state)) return;
    await this.fail(record, `majhi could not follow the deploy: ${reasonOf(err)}`, { rollback: true }).catch(
      () => undefined,
    );
  }

  private async contextOf(record: DeployRecord): Promise<DeployContext | undefined> {
    const project = await this.deps.projects.get(record.project).catch(() => undefined);
    const env = project?.environments.find((e) => e.env === record.env);
    if (project === undefined || env === undefined || project.base === undefined) return undefined;
    return this.contextFor(project, env, record.commit, project.base);
  }

  /**
   * queued to running: what the environment runs now is noted first, for a rollback, before any run starts. A recipe
   * that goes back by the version the environment ran needs it: without it nothing is deployed.
   */
  private async begin(record: DeployRecord): Promise<DeployRecord | undefined> {
    const previous = this.deps.repo.latestLive(record.project, record.env)?.commit;
    const ctx = await this.contextOf(record);
    const recipe = ctx?.env.recipe;
    let replaces = record.replaces;
    if (replaces === undefined && ctx !== undefined) {
      replaces = await this.current(record.project, record.env).catch(() => undefined);
    }
    const at = this.deps.now().toISOString();
    const running = this.deps.repo.move(record.id, "queued", "running", at, {
      ...(previous === undefined ? {} : { previous }),
      ...(replaces === undefined ? {} : { replaces }),
    });
    if (running === undefined) return undefined;
    this.changed();
    const lacking =
      recipe === undefined
        ? undefined
        : goesBackBy(
            recipe,
            replaces,
            deployedComponents(
              recipe,
              record.runs.map((r) => sentOf(r)),
            ),
          );
    if (lacking !== undefined) {
      return this.fail(running, `majhi did not start the deploy: ${lacking}`, { rollback: false });
    }
    return running;
  }

  /**
   * What an environment runs now: majhi's own last deploy of it (or what the last rolled-back one replaced), then the
   * host's own answer when the recipe says where to look (the CI's run title, a GitLab environment), then the image
   * its running containers use. Absent where none of them knows.
   */
  async current(
    projectId: string,
    envName: string,
    opts: { connection?: string | undefined; version?: string | undefined } = {},
  ): Promise<DeployReplaces | undefined> {
    const project = await this.deps.projects.get(projectId);
    const env = project.environments.find((e) => e.env === envName);
    const mine = this.deps.repo.latestSettled(projectId, envName);
    let found: DeployReplaces | undefined;
    if (opts.version !== undefined) {
      // The owner said which version it runs: the commit it was built from is read, not asked.
      const commit =
        env?.recipe === undefined
          ? undefined
          : (commitOfVersion(env.recipe, opts.version) ??
            (await this.builtCommit(project, env, env.recipe, opts.version)));
      return { version: opts.version, ...(commit === undefined ? {} : { commit }), from: "owner" };
    }
    if (mine?.state === "live") {
      found = {
        ...(mine.version === undefined ? {} : { version: mine.version }),
        commit: mine.commit,
        from: "record",
      };
    } else if (mine?.state === "rolled-back" && mine.replaces !== undefined) {
      found = { ...mine.replaces, from: "record" };
    }
    const recipe = env?.recipe;
    if (recipe === undefined || env === undefined) return found;
    const source = recipe.live;
    if (source !== undefined && project.base !== undefined) {
      const provider = this.deps.providers[source.kind === "run-name" ? "github-workflow" : "gitlab-job"];
      const ctx = this.contextFor(project, env, found?.commit ?? "unknown", project.base);
      const said = await provider.liveVersion?.(ctx, source).catch(() => undefined);
      if (said !== undefined) {
        const version = said.version;
        const commit = said.commit ?? (version === undefined ? undefined : commitOfVersion(recipe, version));
        found = {
          ...(version === undefined ? {} : { version }),
          ...(commit === undefined ? {} : { commit }),
          ...(said.job === undefined ? {} : { job: said.job }),
          from: "ci",
        };
      }
    }
    if (recipe.running !== undefined) {
      const tag = await this.runningTag(projectId, env, recipe.running, opts.connection);
      if (tag !== undefined) {
        const commit = found?.version === tag ? found.commit : commitOfVersion(recipe, tag);
        found = { version: tag, ...(commit === undefined ? {} : { commit }), from: "host" };
      }
    }
    // A version whose commit is not known yet: the build that made it was run from one.
    if (found?.version !== undefined && found.commit === undefined) {
      const commit = await this.builtCommit(project, env, recipe, found.version);
      if (commit !== undefined) found = { ...found, commit };
    }
    return found;
  }

  /**
   * When the host that deploys this environment last deployed it successfully, read from that host (an ISO time).
   * Undefined when the recipe has no pointer to look at, the host has no such deploy, or it cannot be asked.
   */
  async lastDeployAt(project: DeployProject, env: DeployEnvironment): Promise<string | undefined> {
    const recipe = env.recipe;
    if (recipe === undefined || project.base === undefined) return undefined;
    const github = recipe.history !== undefined || recipe.live?.kind === "run-name";
    const provider = this.deps.providers[github ? "github-workflow" : "gitlab-job"];
    const ctx = this.contextFor(project, env, "unknown", project.base);
    return provider.lastDeploy?.(ctx, recipe).catch(() => undefined);
  }

  /** The commit a version was built from, read from the titles of the build's recent runs. */
  private async builtCommit(
    project: DeployProject,
    env: DeployEnvironment,
    recipe: DeployRecipe,
    version: string,
  ): Promise<string | undefined> {
    const pick = recipe.pick;
    if (pick?.runs === undefined || project.base === undefined) return undefined;
    const ctx = this.contextFor(project, env, "unknown", project.base);
    const built = await this.deps.providers["github-workflow"]
      .builtVersions?.(ctx, pick.runs, pick.input)
      .catch(() => undefined);
    return built?.find((b) => b.version === version)?.commit;
  }

  /**
   * The ssh connections that could be the environment's host: the one the owner named (kept on the recipe), else
   * those whose id, name or host holds every word of the environment's name. More than one means asking.
   */
  async hostChoices(
    projectId: string,
    envName: string,
    connection?: string,
  ): Promise<{ id: string; alias: string; key?: string | undefined }[]> {
    const project = await this.deps.projects.get(projectId);
    const env = project.environments.find((e) => e.env === envName);
    const hosts = await this.deps.providerDeps.credentials.sshHosts(project.org);
    const named = connection ?? env?.recipe?.answers.connection;
    const chosen = named === undefined ? undefined : hosts.find((h) => h.id === named);
    if (chosen !== undefined) return [chosen];
    const wanted = [...wordsOf(envName.split("/").join(" ").split("-").join(" "))];
    return hosts.filter((h) => {
      const words = wordsOf(`${h.id} ${h.name} ${h.alias}`);
      return wanted.length > 0 && wanted.every((w) => words.has(w));
    });
  }

  /** The one tag the running containers of the build's image carry on the environment's host. Several tags: none. */
  private async runningTag(
    projectId: string,
    env: DeployEnvironment,
    running: NonNullable<DeployRecipe["running"]>,
    connection: string | undefined,
  ): Promise<string | undefined> {
    const choices = await this.hostChoices(projectId, env.env, connection).catch(() => []);
    const [host] = choices;
    if (choices.length !== 1 || host === undefined) return undefined;
    // The same gate every host command of a case passes: only a read runs.
    const command = "docker ps --format '{{.Image}}'";
    if (classifyRemoteCommand(command).kind !== "read") return undefined;
    const done = await this.deps.providerDeps.remote(host.alias, command, host.key);
    if (done.code !== 0) return undefined;
    const tags = tagsOfRunning(running, done.output.split("\n"));
    const [only] = tags;
    return tags.length === 1 ? only : undefined;
  }

  /**
   * The version the build is given when majhi picks it: the next patch after the highest it knows, from its own
   * deploy records, what the environment runs now and the titles of the build's recent runs.
   */
  async nextVersion(
    projectId: string,
    envName: string,
  ): Promise<{ version: string; after: string } | undefined> {
    const project = await this.deps.projects.get(projectId);
    const env = project.environments.find((e) => e.env === envName);
    const pick = env?.recipe?.pick;
    if (env === undefined || pick === undefined) return undefined;
    const known: (string | undefined)[] = [];
    // Targets of one registry share its versions; another registry has its own (its own pattern, its own numbers).
    const sameRegistry = (name: string) =>
      project.environments.find((e) => e.env === name)?.recipe?.pick?.registry === pick.registry;
    for (const r of this.deps.repo.ofProject(projectId, 200)) {
      if (sameRegistry(r.env)) known.push(r.version, r.replaces?.version);
    }
    const running = (await this.current(projectId, envName).catch(() => undefined))?.version;
    known.push(running);
    // 2026-12-15: what the other targets of the registry run now counts too. nbr ran 0.0.252 from a build majhi had no
    // record of, and kinbe's next version was picked as 0.0.252 again: the same tag over another target's image.
    for (const other of project.environments) {
      if (other.env === envName || !sameRegistry(other.env)) continue;
      known.push((await this.current(projectId, other.env).catch(() => undefined))?.version);
    }
    if (pick.runs !== undefined && project.base !== undefined) {
      const ctx = this.contextFor(project, env, "unknown", project.base);
      const built = await this.deps.providers["github-workflow"].builtVersions?.(ctx, pick.runs, pick.input);
      known.push(...(built ?? []).map((b) => b.version));
    }
    // The target keeps the shape of its own tag (a prefix, a suffix): what it runs now, else what it ran last.
    const like =
      running ??
      this.deps.repo.ofProject(projectId, 200).find((r) => r.env === envName && r.version !== undefined)
        ?.version;
    return nextPatch(known, like);
  }

  /**
   * Starts the record's runs one after the other, and waits for each to end: running to verifying, or to failed.
   * A run that was started and not ended (a restart in between) is followed, not started again.
   */
  /**
   * The finished build of the same commit, made by the same build run, in another environment's deploy that went live
   * (or is being checked): the version it made, the handle to keep, and where this deploy's build run is.
   */
  private sharedBuild(
    record: DeployRecord,
    input: string,
  ): { index: number; version: string; handle: RunHandle } | undefined {
    if (!deployHasCommit(record)) return undefined;
    const others = this.deps.repo
      .ofProject(record.project, 50)
      .filter(
        (r) =>
          r.id !== record.id && r.commit === record.commit && (r.state === "live" || r.state === "verifying"),
      );
    for (const [index, step] of record.runs.entries()) {
      if (!isBuild(step)) continue;
      for (const other of others) {
        const j = other.runs.findIndex((s) => sameRun(s, step));
        const handle = j < 0 ? undefined : other.handles[j];
        const version = handle?.inputs?.[input];
        if (handle?.ended === true && version !== undefined) return { index, version, handle };
      }
    }
    return undefined;
  }

  private async follow(record: DeployRecord, resumed: boolean): Promise<DeployRecord | undefined> {
    const ctx = await this.contextOf(record);
    if (ctx === undefined) {
      return this.fail(record, "The environment is not in the project any more.", { rollback: false });
    }
    if (record.runs.length === 0) {
      return this.fail(record, "The deploy has no runs to start.", { rollback: false });
    }
    const handles = [...record.handles];
    const recipe = ctx.env.recipe;
    // The version the build makes: its tag by the commit, else the one majhi picked (kept in the run it was sent to).
    let built =
      recipe?.build !== undefined
        ? tagOf(recipe.build, ctx.commit)
        : recipe?.pick === undefined
          ? undefined
          : handles.map((h) => h?.inputs?.[recipe.pick?.input ?? ""]).find((v) => v !== undefined);
    // Another environment already built this commit with the same build run (one image for several targets): its version
    // is this deploy's too, and the build is not asked for again. A GitLab job that ran is not run again in its pipeline,
    // so a new version sent to it would never be built.
    if (built === undefined && recipe?.pick !== undefined && !resumed) {
      const shared = this.sharedBuild(record, recipe.pick.input);
      if (shared !== undefined) {
        built = shared.version;
        handles[shared.index] = shared.handle;
        this.deps.repo.annotate(record.id, this.deps.now().toISOString(), { handles });
      }
    }
    // Only a deploy that builds the image picks a version: one that reuses the image of an earlier target has it filled in.
    if (built === undefined && recipe?.pick !== undefined && record.runs.some(isBuild) && !resumed) {
      built = (await this.nextVersion(record.project, record.env).catch(() => undefined))?.version;
      if (built === undefined) {
        return this.fail(
          record,
          "majhi does not know which versions the build made, so it cannot pick the next one",
          { rollback: false },
        );
      }
    }
    for (const [i, planned] of record.runs.entries()) {
      let step = planned;
      const provider = this.deps.providers[step.kind];
      let handle: RunHandle | undefined = handles[i];
      if (handle?.ended === true) continue;
      // A build that takes the version majhi picked may be refused because the version exists: once more, one patch up.
      let retried = false;
      let canStart = !resumed;
      const picks = isBuild(step);
      // Failing the build is not failing a deploy: nothing was deployed, so nothing goes back. A recipe's first of
      // several GitHub runs is its build, and a GitLab run that picks the version is.
      const building = picks || (i === 0 && record.runs.length > 1 && step.kind === "github-workflow");
      const goBack = !(recipe !== undefined && building);
      for (;;) {
        let outcome: RunHandle["outcome"];
        if (handle === undefined) {
          if (!canStart) {
            return this.fail(
              record,
              "majhi restarted before the run was known, so what it did is not known",
              { rollback: true },
            );
          }
          try {
            // The inputs only known now (the commit, the version the build made) are filled in just before the dispatch.
            const bound = bindRuns([planned], { ...factsOf(record, ctx), built });
            if (bound.missing.length > 0) {
              return this.fail(record, `majhi cannot fill ${bound.missing.join(", ")}`, { rollback: i > 0 });
            }
            step = bound.runs[0] ?? planned;
            // A build asked again with another version cannot be run again in the pipeline that ran it: it goes in a new one.
            if (retried && step.kind === "gitlab-job") step = { ...step, fresh: true };
            const refused = await provider.preflight(ctx, step);
            // Nothing was deployed yet when the first run is refused or does not start, so there is nothing to roll back.
            if (refused !== undefined) return this.fail(record, refused, { rollback: i > 0 });
            const started = await provider.start(ctx, step);
            outcome = started.outcome;
            const { outcome: _over, ...made } = started;
            const sent =
              step.kind === "github-workflow"
                ? step.inputs
                : step.kind === "gitlab-job"
                  ? step.variables
                  : undefined;
            const run = sent === undefined ? made : { ...made, inputs: sent };
            handle = run;
            handles[i] = run;
            this.deps.repo.annotate(record.id, this.deps.now().toISOString(), { handles });
            this.changed();
          } catch (err) {
            return this.fail(record, reasonOf(err), { rollback: i > 0 });
          }
        }
        const ended =
          outcome === undefined ? await this.waitFor(provider, ctx, step, handle) : progressOf(outcome);
        if (!ended.ok) {
          const again = picks && !retried && built !== undefined ? nextPatch([built]) : undefined;
          if (again === undefined) return this.fail(record, ended.detail, { rollback: goBack });
          retried = true;
          canStart = true;
          built = again.version;
          handle = undefined;
          delete handles[i];
          continue;
        }
        handles[i] = { ...handle, ended: true };
        this.deps.repo.annotate(record.id, this.deps.now().toISOString(), { handles });
        this.changed();
        break;
      }
    }
    // What the environment runs now is the version the recipe's inputs carried.
    const aligned = alignedRecipe(ctx.env.recipe, record.runs);
    const sentInputs = handles.map((h) => h?.inputs);
    const version =
      (aligned === undefined ? undefined : versionPutLive(aligned.deploy, sentInputs)) ??
      (ctx.env.recipe === undefined ? undefined : versionSent(ctx.env.recipe, sentInputs));
    const verifying = this.deps.repo.move(
      record.id,
      "running",
      "verifying",
      this.deps.now().toISOString(),
      version === undefined ? {} : { version },
    );
    this.changed();
    return verifying;
  }

  /** Looks at a run until it succeeds, fails or takes too long. */
  private async waitFor(
    provider: DeployProvider,
    ctx: DeployContext,
    step: DeployRunStep,
    run: RunHandle,
  ): Promise<{ ok: true } | { ok: false; detail: string }> {
    const deadline = this.deps.now().getTime() + this.deps.runTimeoutMs;
    let errors = 0;
    for (;;) {
      try {
        const progress = await provider.poll(ctx, step, run);
        errors = 0;
        if (progress.state === "success") return { ok: true };
        if (progress.state === "failed") return { ok: false, detail: progress.detail };
      } catch (err) {
        if (++errors >= MAX_POLL_ERRORS) return { ok: false, detail: reasonOf(err) };
      }
      if (this.deps.now().getTime() >= deadline) {
        return {
          ok: false,
          detail: `The run did not end within ${Math.round(this.deps.runTimeoutMs / 60_000)} minutes`,
        };
      }
      await this.deps.sleep(this.deps.pollMs);
    }
  }

  /** The check after the runs: verifying to live, or to failed. */
  private async check(record: DeployRecord): Promise<void> {
    const ctx = await this.contextOf(record);
    if (ctx === undefined) {
      await this.fail(record, "The environment is not in the project any more.", { rollback: false });
      return;
    }
    const result = await this.verify(ctx);
    const at = this.deps.now().toISOString();
    const check = { ok: result.ok, detail: result.detail, at };
    if (!result.ok) {
      await this.fail(record, result.detail, { rollback: true, check });
      return;
    }
    const live = this.deps.repo.move(record.id, "verifying", "live", at, { check, finished: true });
    if (live === undefined) return;
    this.audit(live, true, `Live: ${result.detail}`);
    this.changed();
    if (live.task !== undefined) {
      this.deps.taskNote?.(
        live.task,
        `deploy:${live.id}:live`,
        "info",
        `${live.env} is live at ${live.commit.slice(0, 7)}. ${result.detail}.`,
      );
    }
    this.deps.onLive?.(live);
  }

  private verify(ctx: DeployContext): Promise<{ ok: boolean; detail: string }> {
    return verifyDeploy(
      { health: ctx.env.check, waitSeconds: this.deps.checkSeconds },
      {
        health: this.deps.looks.health,
        sleep: (ms) => this.deps.sleep(ms),
        now: () => this.deps.now().getTime(),
        everyMs: this.deps.verifyMs,
      },
    );
  }

  // ---------------------------------------------------------------------------
  // Failure and rollback

  /**
   * The run or the check failed. Rolls back at once when something was deployed, opens an incident task with
   * what was seen, and tells the owner. Never silent.
   */
  private async fail(
    record: DeployRecord,
    reason: string,
    opts: { rollback: boolean; check?: DeployRecord["check"] },
  ): Promise<undefined> {
    const at = this.deps.now().toISOString();
    const failed = this.deps.repo.move(
      record.id,
      record.state as "queued" | "running" | "verifying",
      "failed",
      at,
      {
        reason,
        finished: true,
        ...(opts.check === undefined ? {} : { check: opts.check }),
      },
    );
    if (failed === undefined) return undefined;
    this.audit(failed, false, reason);
    this.changed();
    let current = failed;
    // A failed run is not a broken environment: one still healthy is never rolled back (a build that failed before
    // anything reached it, a run that ended before it changed anything). The check that failed already said it is not.
    const healthy =
      opts.rollback && opts.check === undefined
        ? await this.contextOf(failed)
            // Without a check address nothing can say it is healthy, so it goes back as before.
            .then((ctx) => (ctx?.env.check === undefined ? undefined : this.verify(ctx)))
            .catch(() => undefined)
        : undefined;
    const standing = healthy?.ok === true ? `${failed.env} is healthy (${healthy.detail}), so nothing was rolled back.` : undefined;
    if (opts.rollback && standing === undefined) {
      this.rollingBack.add(failed.id);
      this.changed();
      const done = await this.goBack(failed)
        .catch((err: unknown) => ({
          ok: false,
          detail: reasonOf(err),
          at: this.deps.now().toISOString(),
        }))
        .finally(() => this.rollingBack.delete(failed.id));
      const when = this.deps.now().toISOString();
      current =
        (done.ok
          ? this.deps.repo.move(failed.id, "failed", "rolled-back", when, { rollback: done })
          : this.deps.repo.annotate(failed.id, when, { rollback: done })) ?? failed;
      this.audit(current, done.ok, `Rollback: ${done.detail}`);
      this.changed();
    }
    const brief = incidentBrief({
      record: current,
      log: opts.check?.detail ?? reason,
      ...(standing === undefined ? {} : { standing }),
    });
    const incident = await this.deps
      .openIncident({ org: current.org, project: current.project, record: current, ...brief })
      .catch(() => undefined);
    if (incident !== undefined) {
      current = this.deps.repo.annotate(current.id, this.deps.now().toISOString(), { incident }) ?? current;
      this.changed();
    }
    const line = tellLine(current, reason);
    this.deps.tellOwner(current.org, `deploy:${current.id}:failed`, line);
    if (current.task !== undefined) {
      this.deps.taskNote?.(current.task, `deploy:${current.id}:failed`, "warn", line);
    }
    return undefined;
  }

  /**
   * Runs the runs of the environment's earlier live deploy again, each at that deploy's commit with its own inputs,
   * and checks the environment is healthy again. A deploy whose runs cannot be repeated says so.
   */
  private async goBack(record: DeployRecord): Promise<NonNullable<DeployRecord["rollback"]>> {
    const ctx = await this.contextOf(record);
    const at = () => this.deps.now().toISOString();
    if (ctx === undefined) {
      return { ok: false, detail: "The environment is not in the project any more.", at: at() };
    }
    const recipe = ctx.env.recipe;
    if (recipe?.rollback !== undefined && record.replaces !== undefined) {
      return this.goBackByRecipe(record, ctx, recipe, record.replaces);
    }
    const earlier =
      record.previous === undefined
        ? undefined
        : this.deps.repo.find(record.project, record.env, record.previous);
    if (earlier === undefined) {
      return { ok: false, detail: "There is no earlier deploy of this environment to go back to.", at: at() };
    }
    if (earlier.runs.length === 0) {
      return {
        ok: false,
        detail: `The earlier deploy (${earlier.commit.slice(0, 7)}) has no recorded runs, so majhi cannot repeat it. Ask the owner to roll ${record.env} back by hand.`,
        at: at(),
      };
    }
    const stuck = earlier.runs.find((step) => this.deps.providers[step.kind].redeploy === undefined);
    if (stuck !== undefined) {
      return {
        ok: false,
        detail: `A ${stuck.kind} run cannot go back to an earlier commit, so majhi cannot repeat the deploy of ${earlier.commit.slice(0, 7)}. Ask the owner to roll ${record.env} back by hand.`,
        at: at(),
      };
    }
    const back = { ...ctx, commit: earlier.commit };
    let last: RunHandle | undefined;
    for (const [i, step] of earlier.runs.entries()) {
      const redeploy = this.deps.providers[step.kind].redeploy;
      if (redeploy === undefined) continue;
      let handle: RunHandle;
      try {
        handle = await redeploy.call(this.deps.providers[step.kind], back, step, {
          commit: earlier.commit,
          run: earlier.handles[i],
        });
      } catch (err) {
        if (!(err instanceof DeployProblem)) throw err;
        return {
          ok: false,
          detail: `${err.message} Ask the owner to roll ${record.env} back by hand.`,
          at: at(),
        };
      }
      last = handle;
      const ended =
        handle.outcome !== undefined
          ? progressOf(handle.outcome)
          : await this.waitFor(this.deps.providers[step.kind], back, step, handle);
      if (!ended.ok) return { ok: false, detail: ended.detail, run: handle, at: at() };
    }
    const checked = await this.verify(ctx);
    return {
      ok: checked.ok,
      detail: checked.ok ? checked.detail : `Rolled back, but the check still fails: ${checked.detail}`,
      commit: earlier.commit,
      ...(last === undefined ? {} : { run: last }),
      at: at(),
    };
  }

  /**
   * Puts the version the deploy replaced back through the recipe's own rollback runs: the rollback workflow of the
   * project with the version before, or its release with it. Each run is started once and followed to its end.
   */
  private async goBackByRecipe(
    record: DeployRecord,
    ctx: DeployContext,
    recipe: DeployRecipe,
    replaces: DeployReplaces,
  ): Promise<NonNullable<DeployRecord["rollback"]>> {
    const at = () => this.deps.now().toISOString();
    const back = recipe.rollback;
    if (back === undefined) return { ok: false, detail: "The recipe has no rollback.", at: at() };
    const project = await this.deps.projects.get(record.project);
    const deployed = recipe.deploy.flatMap((_, i) =>
      record.handles[i]?.inputs === undefined ? [] : [record.handles[i]?.inputs],
    );
    const components = bindsOf(recipe.deploy, "components")
      .map((name) => deployed.map((inputs) => inputs?.[name]).find((v) => v !== undefined))
      .find((v) => v !== undefined);
    // A part with no image has no version to put back: it goes back by running the job at the commit it ran before.
    const versionless = isVersionless(recipe, components);
    // A rollback workflow starts from the base branch, so the run it makes is for the head of that branch now.
    const start =
      back.at === "previous" || versionless
        ? replaces.commit
        : ((project.base === undefined ? undefined : await this.deps.git.tip(project.path, project.base)) ??
          record.commit);
    if (start === undefined) {
      return {
        ok: false,
        detail: `majhi does not know the commit ${record.env} ran before, so it cannot put it back. Ask the owner to roll ${record.env} back by hand.`,
        at: at(),
      };
    }
    const bound = bindRuns(versionless ? withoutVersion(back.runs) : back.runs, {
      commit: start,
      previous: replaces,
      components,
    });
    if (bound.missing.length > 0) {
      return {
        ok: false,
        detail: `majhi cannot fill ${bound.missing.join(", ")}. Ask the owner to roll ${record.env} back by hand.`,
        at: at(),
      };
    }
    const going = { ...ctx, commit: start };
    let last: RunHandle | undefined;
    for (const step of bound.runs) {
      const provider = this.deps.providers[step.kind];
      let handle: RunHandle;
      try {
        handle =
          back.at === "previous" && provider.redeploy !== undefined && replaces.job !== undefined
            ? await provider.redeploy(going, step, { commit: start, run: { id: replaces.job } })
            : await provider.start(going, step);
      } catch (err) {
        if (!(err instanceof DeployProblem)) throw err;
        return {
          ok: false,
          detail: `${err.message} Ask the owner to roll ${record.env} back by hand.`,
          at: at(),
        };
      }
      last = handle;
      const ended =
        handle.outcome !== undefined
          ? progressOf(handle.outcome)
          : await this.waitFor(provider, going, step, handle);
      if (!ended.ok) return { ok: false, detail: ended.detail, run: handle, at: at() };
    }
    const checked = await this.verify(ctx);
    return {
      ok: checked.ok,
      detail: checked.ok ? checked.detail : `Rolled back, but the check still fails: ${checked.detail}`,
      ...(replaces.commit === undefined ? {} : { commit: replaces.commit }),
      ...(last === undefined ? {} : { run: last }),
      at: at(),
    };
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
    this.deps.changed();
  }

  private audit(record: DeployRecord, ok: boolean, detail: string): void {
    this.deps.audit({
      org: record.org,
      task: record.task ?? "",
      by: record.by,
      ok,
      title: `Deploy ${record.env} of ${record.project}`,
      detail: `${record.commit.slice(0, 7)}, deploy ${record.id}${record.run?.url === undefined ? "" : `, ${record.run.url}`}: ${detail}`,
    });
  }
}

/**
 * Whether two runs make the same thing: the same kind on the same remote, the same job, workflow or pipeline, and the
 * same fixed inputs (a workflow that builds for another registry by an input is another build). Bound inputs differ.
 */
function sameRun(a: DeployRunStep, b: DeployRunStep): boolean {
  const { bind: _a, ...left } = a as DeployRunStep & { bind?: unknown };
  const { bind: _b, ...right } = b as DeployRunStep & { bind?: unknown };
  return JSON.stringify(sorted(left)) === JSON.stringify(sorted(right));
}

/** A value with its object keys in order, so two equal runs print the same. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([x], [y]) => x.localeCompare(y))
      .map(([k, v]) => [k, sorted(v)]),
  );
}

/** The facts a run's `bind`s are filled from when it starts. */
function factsOf(record: DeployRecord, ctx: DeployContext) {
  const recipe = ctx.env.recipe;
  return {
    commit: ctx.commit,
    previous: record.replaces,
    components: recipe?.components?.all,
  };
}

/** The recipe, when the record's runs are its deploy runs (a deploy planned or started from it), else undefined. */
function alignedRecipe(
  recipe: DeployRecipe | undefined,
  runs: readonly DeployRunStep[],
): DeployRecipe | undefined {
  if (recipe === undefined || recipe.deploy.length !== runs.length) return undefined;
  const same = recipe.deploy.every((step, i) => {
    const run = runs[i];
    return (
      run !== undefined &&
      step.kind === run.kind &&
      (step.kind !== "github-workflow" ||
        (run.kind === "github-workflow" && step.workflow === run.workflow)) &&
      (step.kind !== "gitlab-job" || (run.kind === "gitlab-job" && step.job === run.job))
    );
  });
  return same ? recipe : undefined;
}

/**
 * A sentence when the recipe's rollback needs something the environment's current version lacks, else undefined. A
 * recipe with no rollback of its own goes back through the earlier deploy, as before.
 */
export function goesBackBy(
  recipe: DeployRecipe,
  replaces: DeployReplaces | undefined,
  /** The part of the project the deploy sends, when the recipe has parts. A part with no image goes back by commit, not by version. */
  components?: string | undefined,
): string | undefined {
  const back = recipe.rollback;
  if (back === undefined) return undefined;
  const versionless = isVersionless(recipe, components);
  if (!versionless && bindsOf(back.runs, "previous-version").length > 0 && replaces?.version === undefined) {
    return "it does not know which version the environment runs now, so it could not put it back";
  }
  if (
    (bindsOf(back.runs, "previous-commit").length > 0 || back.at === "previous" || versionless) &&
    replaces?.commit === undefined
  ) {
    return "it does not know which commit the environment runs now, so it could not put it back";
  }
  return undefined;
}

function progressOf(p: { state: "running" } | { state: "success" } | { state: "failed"; detail: string }) {
  return p.state === "success"
    ? ({ ok: true } as const)
    : ({ ok: false, detail: p.state === "failed" ? p.detail : "The command did not end." } as const);
}

/** What the owner is told when a deploy failed. */
function tellLine(record: DeployRecord, reason: string): string {
  const where = `${record.project} to ${record.env}`;
  const rolled =
    record.rollback === undefined
      ? "Nothing was deployed, so nothing was rolled back."
      : record.rollback.ok
        ? `${record.env} is back${record.rollback.commit === undefined ? "" : ` at ${record.rollback.commit.slice(0, 7)}`}.`
        : `The rollback did not work (${record.rollback.detail}), so ${record.env} may be broken.`;
  const incident = record.incident === undefined ? "" : ` Incident ${record.incident} is open.`;
  return `Deploy of ${where} failed: ${reason.split("\n")[0]}. ${rolled}${incident}`;
}
