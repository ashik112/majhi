import { randomUUID } from "node:crypto";
import {
  DEFAULT_SSH_ROUTE,
  type GitAccount,
  type GitAuth,
  type MarkMergedResult,
  type MergeMethod,
  type MergeMrsResult,
  type MergeOrder,
  type MrHost,
  type OpenMrsResult,
  type ProjectFetchResult,
  type ProjectLink,
  type RefreshMrsResult,
  type RemoteConfig,
  type RepoMr,
  type ShipFix,
  type ShipOption,
  type ShipOptions,
  type SyncBaseResult,
  type MrComment,
  type Task,
  type TaskRepo,
  waitsForOwner,
} from "@majhi/shared";
import { logShip } from "../../platform/audit.ts";
import type { ConfigService } from "../../platform/config/service.ts";
import { errorMessage, UserError } from "../../platform/errors.ts";
import type { EventHub } from "../../platform/events/hub.ts";
import type { SecretStore } from "../../platform/secrets/store.ts";
import type { Store } from "../../platform/store/index.ts";
import { DEFAULT_IDENTITY } from "../../runtime/runs/checkpoint.ts";
import type { RoomService } from "../../work/rooms/feed/service.ts";
import {
  mergeSubject,
  readRepoStyle,
  taskBranchType,
  titleFor,
  typeOfBranch,
} from "../../work/tasks/branch-naming.ts";
import type { TaskService } from "../../work/tasks/service.ts";
import {
  HELD,
  heldResult,
  NO_CHANGES,
  planTargets,
  type ShipTargets,
  skippedResult,
  splitChanged,
  targetsFor,
} from "../../work/tasks/ship-plan.ts";
import { type FastForwardOutcome, fastForwardBranch } from "../git/fast-forward.ts";
import { FETCH_TIMEOUT_MS, git, gitOk, localBranchExists, refIsThere, uncommitted } from "../git/git.ts";
import type { GitLoginService } from "../git/logins.ts";
import { isSshAuthFailure, removeWorktree, syncBranch } from "../git/worktrees.ts";
import type { ProjectInfo, ProjectService } from "../projects/service.ts";
import { loadSshConfig, type SshConfig } from "../scan/sshConfig.ts";
import { renderMrDescription } from "./description.ts";
import type { HostGit } from "./hostGit.ts";
import type { MrHostClient, MrTarget } from "./hosts/index.ts";
import { MergeOrderCycle, mergeOrder, orderViolations, type ProjectGraph } from "./order.ts";
import { nextMerge, type RepoMrState } from "./policy.ts";
import { freeWaitingWorktree } from "./free.ts";
import { latestCommentAt, mergeComments, watchLines, watchNext } from "./watch.ts";
import { commitsAhead, PUSH_TIMEOUT_MS, PushProblem, pushBranch, remoteHasTip, remoteUrl } from "./push.ts";
import { hostNameOf, mrHostOf, mrRemoteName, realHostOf, repoSlug, rewriteRemoteUrl } from "./remote.ts";
import {
  chooseRoute,
  describeLogin,
  httpsPushUrl,
  httpsToSsh,
  loginsOf,
  ownerOf,
  type PushRoute,
} from "./route.ts";
import { ShipQueue } from "./ship-queue.ts";

export interface MrDeps {
  /** Overrides how a remote URL maps to its MR host. For tests whose remotes are local paths. */
  hostOf?: (url: string) => MrHost | undefined;
  /** Which accounts the owner's keys log in as per git host. Without it https remotes need the account's SSH route. */
  gitLogins?: Pick<GitLoginService, "list">;
  store: Store;
  config: ConfigService;
  projects: ProjectService;
  secrets: SecretStore;
  room: RoomService;
  events: EventHub;
  tasks: Pick<
    TaskService,
    | "get"
    | "close"
    | "closeAfterMerge"
    | "statusChanged"
    | "merge"
    | "reviewOptions"
    | "cards"
    | "doneAndShipped"
    | "apply"
    | "assertDeletable"
    | "shipPlan"
    | "deleteAfterShip"
    | "cleanForShip"
    | "ensureWorktrees"
  >;
  /** True while an agent of the task works, other than `except`. */
  working: (task: string, except?: string) => boolean;
  hosts: Record<MrHost, MrHostClient>;
  /** Asks the host helper to load the owner's SSH keys again, after a push or fetch they lacked. */
  reloadKeys?: () => Promise<boolean>;
  /** Pushes https remotes from the computer with its saved login. Without it only SSH routes push. */
  hostGit?: HostGit;
  /**
   * Reads a token reference, refreshing a signed-in GitLab or Bitbucket token that is about to
   * expire. Without it the secret is read as is.
   */
  freshToken?: (ref: string) => Promise<string | undefined>;
  /** Whether a token reference came from signing in (OAuth) rather than being pasted. */
  fromSignIn?: (ref: string) => Promise<boolean>;
  /** The org's own token for an https push, when it signed in to that host. Else the helper uses the saved login. */
  pushAuth?: (org: string, url: string) => Promise<GitAuth | undefined>;
  /**
   * Whether the captain merges this task's merge requests now, by the one ship decision (`ShipPlanner`):
   * Merge is the captain's for it, Autonomous is On, and nothing rests it (hours, a freeze). The owner's own
   * click does not ask. Without it the captain merges nothing.
   */
  captainMerges?: (task: Task) => Promise<{ yes: true } | { yes: false; why: string }>;
  /** Every merge request of a task is merged and its work landed in the base: deploys may go. */
  landed?: (task: string) => void;
  now?: () => Date;
}

/** Everything one repo needs to talk to its remote and its MR host. */
interface RepoContext {
  repo: TaskRepo;
  project: ProjectInfo;
  remote: string;
  remoteConfig: RemoteConfig | undefined;
  pushUrl: string | undefined;
  /** True when `pushUrl` is https and the computer pushes it. */
  viaHost: boolean;
  target: Omit<MrTarget, "token">;
  client: MrHostClient;
}

/** The `~/.ssh/config` alias a git account's SSH route names. None for the default key or no route. */
function sshAliasOf(account: GitAccount | undefined): string | undefined {
  const route = account?.ssh;
  return route === undefined || route === DEFAULT_SSH_ROUTE ? undefined : route;
}

/** A refusal the owner fixes on another page: Ship links straight to it. */
class FixableError extends UserError {
  constructor(
    message: string,
    readonly fix: ShipFix,
  ) {
    super(message, 409);
  }
}

/** The captain's merge was asked for a task the ship decision leaves to the owner. The timer skips these quietly. */
export class CaptainDoesNotMerge extends UserError {
  constructor(task: string, why: string) {
    super(`The captain does not merge ${task}: ${why}.`, 409);
  }
}

/** Pushing, opening, watching and merging the MRs of a task's repos (SPEC 5.5). */
export class MrService {
  private readonly busy = new Set<string>();
  /** Ships into one project and base branch go one at a time, in the order asked (5.18). */
  private readonly ships = new ShipQueue();
  /** Problems already said in the room, by task and kind, so a poll that fails the same way stays quiet. */
  private readonly said = new Map<string, string>();

  constructor(private readonly deps: MrDeps) {}

  private now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  private note(task: string, text: string, level: "info" | "error" = "info"): void {
    this.deps.room.post(task, `${level}:${randomUUID()}`, {
      type: "system",
      level,
      text,
    });
  }

  private audit(
    task: string,
    kind: "push" | "mr" | "merge" | "merge+push" | "update",
    who: string,
    ok: boolean,
    detail: string,
    project: string,
  ): void {
    logShip(this.deps.store, {
      task,
      kind,
      who,
      ok,
      project,
      detail,
      at: this.now(),
    });
  }

  /** Says a problem once until it changes or clears. */
  private problem(task: string, key: string, text: string): void {
    if (this.firstTime(task, key, text)) this.note(task, text, "error");
  }

  /** True the first time this key holds this text for the task, until it is resolved. */
  private firstTime(task: string, key: string, text: string): boolean {
    if (this.said.get(`${task}|${key}`) === text) return false;
    this.said.set(`${task}|${key}`, text);
    return true;
  }

  /** The problem of this kind is gone: a later one is news again. */
  private resolved(task: string, keyPrefix: string): void {
    for (const key of this.said.keys()) if (key.startsWith(`${task}|${keyPrefix}`)) this.said.delete(key);
  }

  private publish(id: string): Task {
    const task = this.deps.tasks.get(id);
    this.deps.room.publishTask(task);
    this.deps.events.emit(["tasks"]);
    return task;
  }

  // ---------------------------------------------------------------------------
  // Merge order

  private async graph(): Promise<ProjectGraph> {
    const infos = await this.deps.projects.infos();
    return new Map(infos.map((p) => [p.id, p.links.map((l: ProjectLink) => l.to)] as const));
  }

  /** Repos in merge order: the owner's override when every repo has a place, else the project links. */
  private async ordered(task: Task): Promise<{ repos: TaskRepo[]; overridden: boolean }> {
    const places = task.repos.map((r) => r.mergeOrder);
    if (places.length > 0 && places.every((p) => p !== undefined)) {
      const repos = [...task.repos].sort((a, b) => (a.mergeOrder ?? 0) - (b.mergeOrder ?? 0));
      return { repos, overridden: true };
    }
    try {
      const order = mergeOrder(
        task.repos.map((r) => r.project),
        await this.graph(),
      );
      return {
        repos: order.flatMap((p) => task.repos.filter((r) => r.project === p)),
        overridden: false,
      };
    } catch (err) {
      if (err instanceof MergeOrderCycle) throw new UserError(err.message, 409);
      throw err;
    }
  }

  async order(id: string): Promise<MergeOrder> {
    const { repos, overridden } = await this.ordered(this.deps.tasks.get(id));
    return { order: repos.map((r) => r.project), overridden };
  }

  async setOrder(id: string, order: readonly string[] | null): Promise<Task> {
    const task = this.deps.tasks.get(id);
    if (order !== null) {
      const have = task.repos.map((r) => r.project).sort();
      const given = [...order].sort();
      if (have.length !== given.length || have.some((p, i) => p !== given[i])) {
        throw new UserError(`List every repo of ${id} once: ${task.repos.map((r) => r.project).join(", ")}.`);
      }
      const problems = orderViolations(order, await this.graph());
      for (const p of problems) this.note(id, `Merge order: ${p}.`);
    }
    if (task.repos.some((r) => r.mr?.state === "merged")) {
      throw new UserError("A merge request is already merged, so the order can no longer change.", 409);
    }
    this.deps.store.tasks.setMergeOrder(id, order);
    return this.publish(id);
  }

  // ---------------------------------------------------------------------------
  // Credentials and targets

  private async token(
    project: ProjectInfo,
    host: MrHost,
    remote: RemoteConfig | undefined,
  ): Promise<string | undefined> {
    const orgs = (await this.deps.config.sections()).orgs;
    const ref = remote?.token ?? orgs[project.org]?.mr_tokens?.[host];
    if (ref === undefined) return undefined;
    const name = ref.replace(/^secret:/, "");
    const value =
      this.deps.freshToken === undefined
        ? await this.deps.secrets.get(name).catch(() => undefined)
        : await this.deps.freshToken(ref).catch(() => this.deps.secrets.get(name).catch(() => undefined));
    if (value === undefined) {
      throw new UserError(
        `${project.id} uses ${ref} for ${host}, but there is no such secret. Save it, or change the reference.`,
      );
    }
    return value;
  }

  /**
   * Whether the task's project works through merge requests: every repo it changes has a token for its
   * MR host (its remote's own, else the org's). Read from what is configured, no network.
   */
  async viaMergeRequests(task: Task): Promise<boolean> {
    const repos = task.repos.filter((r) => r.writes !== false);
    if (repos.length === 0) return false;
    for (const repo of repos) {
      try {
        const ctx = await this.context(repo);
        if ((await this.token(ctx.project, ctx.target.host, ctx.remoteConfig)) === undefined) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  private async context(repo: TaskRepo): Promise<RepoContext> {
    const project = await this.deps.projects.get(repo.project).catch(() => undefined);
    if (project === undefined) throw new UserError(`Project ${repo.project} is not registered any more.`);
    const remote = mrRemoteName(project.remotes);
    const remoteConfig = project.remotes[remote];
    const url = await remoteUrl(repo.source, remote).catch((err: unknown) => {
      throw new UserError(errorMessage(err));
    });
    const ssh = await loadSshConfig(this.deps.config.paths.hostHome);
    const account = await this.accountFor(project.org, url, ssh);
    const host =
      this.deps.hostOf === undefined ? mrHostOf(url, ssh, account !== undefined) : this.deps.hostOf(url);
    if (host === undefined) {
      throw new UserError(
        `Cannot tell which git host ${project.id} is on (${remote} is ${url}). Use a github, gitlab or bitbucket address for the remote, or add its alias to ~/.ssh/config.`,
      );
    }
    const alias = sshAliasOf(account);
    const real = realHostOf(url, ssh);
    // An alias the config cannot resolve is not a host name the API answers on.
    const hostName = alias !== undefined && real === alias.toLowerCase() ? undefined : real;
    let pushUrl = rewriteRemoteUrl(url, alias);
    let viaHost = false;
    if (/^https?:\/\//i.test(pushUrl)) {
      const routed = await this.routeFor(url, project.org, ssh);
      pushUrl = routed.url ?? pushUrl;
      viaHost = routed.route.state === "https";
    }
    return {
      repo,
      project,
      remote,
      remoteConfig,
      pushUrl: pushUrl === url ? undefined : pushUrl,
      viaHost,
      target: {
        host,
        slug: repoSlug(url),
        ...(hostName === undefined ? {} : { hostName }),
      },
      client: this.deps.hosts[host],
    };
  }

  private async targetOf(ctx: RepoContext): Promise<MrTarget> {
    const token = await this.token(ctx.project, ctx.target.host, ctx.remoteConfig);
    if (token === undefined) return { ...ctx.target };
    const ref =
      ctx.remoteConfig?.token ??
      (await this.deps.config.sections()).orgs[ctx.project.org]?.mr_tokens?.[ctx.target.host];
    const oauth = ref !== undefined && (await this.deps.fromSignIn?.(ref).catch(() => false)) === true;
    return { ...ctx.target, token, ...(oauth ? { oauth } : {}) };
  }

  // ---------------------------------------------------------------------------
  // Push and open

  /** Pushes each repo, opens one MR per repo in merge order, then writes the sibling links into each. */
  async open(id: string, pick: ShipTargets = {}, by?: string): Promise<OpenMrsResult> {
    const task = this.deps.tasks.get(id);
    if (task.status !== "review" && task.status !== "mr") {
      throw new UserError(`${id} is ${task.status}. Open merge requests from review.`, 409);
    }
    if (this.deps.working(id)) {
      throw new UserError(
        `An agent of ${id} is working. Wait for its turn to end, then open the merge requests.`,
        409,
      );
    }
    return this.exclusive(id, async () => {
      const steps = new StepClock();
      try {
        // A worktree removed while the merge request waited (5.5a) is made again from the branch first.
        if (task.repos.some((r) => r.worktree === undefined))
          await steps.time("making the worktree again", this.deps.tasks.ensureWorktrees(task));
        const cleaned = await steps.time("tidying the commits", this.deps.tasks.cleanForShip(id));
        const { repos } = await this.ordered(cleaned);
        const plans = await steps.time("checking the repos", this.preflight(repos, pick, task.repos));
        return await this.openPlanned(id, task, plans, steps, by);
      } finally {
        const slow = steps.summary(10_000);
        if (slow !== undefined) this.note(id, `Opening the merge requests took ${slow}.`);
      }
    });
  }

  private async openPlanned(
    id: string,
    task: Task,
    plans: Plan[],
    steps: StepClock,
    by: string | undefined,
  ): Promise<OpenMrsResult> {
    {
      const results: OpenMrsResult["repos"] = [];
      const opened: { ctx: RepoContext; target: MrTarget; number: number }[] = [];
      let failed = false;

      for (const plan of plans) {
        const { ctx } = plan;
        const project = ctx.project.id;
        if (plan.skip !== undefined) {
          results.push({ project, outcome: "skipped", detail: plan.skip });
          continue;
        }
        if (failed) {
          results.push({
            project,
            outcome: "skipped",
            detail: "Not tried: an earlier repo failed.",
          });
          continue;
        }
        try {
          const target = await steps.time("reading the host's sign-in", this.targetOf(ctx));
          const worktree = ctx.repo.worktree as string;
          const push = {
            worktree,
            remote: ctx.remote,
            branch: ctx.repo.branch,
            url: ctx.pushUrl,
            viaHost: this.hostPusher(ctx.viaHost, worktree, ctx.project.org),
            reloadKeys: this.deps.reloadKeys,
          };
          // A branch the remote already has at this tip is not pushed again.
          const current = await steps.time("asking the remote for the branch", remoteHasTip(push));
          if (!current) await steps.time("pushing", pushBranch(push));
          this.deps.store.tasks.setPushed(id, project, this.now().toISOString());
          const existing = this.deps.store.tasks.get(id)?.repos.find((r) => r.project === project)?.mr;
          if (existing !== undefined && existing.state === "open") {
            opened.push({ ctx, target, number: existing.number });
            results.push({
              project,
              outcome: "updated",
              url: existing.url,
              detail: current
                ? `${ctx.repo.branch} is already up to date on ${ctx.remote}, and the merge request is open.`
                : `Pushed ${ctx.repo.branch}; the merge request is already open.`,
            });
            continue;
          }
          const body = this.body(task, project, this.siblings(id, plans));
          const title = await this.titleOf(task, ctx.repo);
          const mr = await steps.time(
            "opening the merge request",
            ctx.client.open(target, { head: ctx.repo.branch, base: plan.into ?? ctx.repo.base, title, body }),
          );
          this.deps.store.tasks.setMr(id, project, {
            url: mr.url,
            number: mr.number,
            state: "open",
            ci: "none",
          });
          opened.push({ ctx, target, number: mr.number });
          results.push({
            project,
            outcome: "opened",
            url: mr.url,
            detail: `Pushed ${ctx.repo.branch} and opened ${mr.url}.`,
          });
        } catch (err) {
          failed = true;
          results.push({
            project,
            outcome: "failed",
            detail: errorMessage(err),
          });
        }
      }

      // Every MR is open now, so each description can name all of them.
      for (const { ctx, target, number } of opened) {
        try {
          const project = ctx.project.id;
          await ctx.client.updateDescription(target, number, {
            title: await this.titleOf(task, ctx.repo),
            body: this.body(task, project, this.siblings(id, plans)),
          });
        } catch (err) {
          this.note(
            id,
            `${ctx.project.id}: could not add the sibling links to the description (${errorMessage(err)}).`,
            "error",
          );
        }
      }

      for (const r of results)
        this.note(id, `${r.project}: ${r.detail}`, r.outcome === "failed" ? "error" : "info");
      for (const r of results) {
        if (r.outcome === "skipped") continue;
        this.audit(id, "mr", by ?? "owner", r.outcome !== "failed", r.url ?? r.detail, r.project);
      }
      const anyMr = this.deps.store.tasks.get(id)?.repos.some((r) => r.mr !== undefined) === true;
      if (!failed && anyMr) {
        if (task.status !== "mr") {
          const target = [
            ...new Set(plans.filter((p) => p.skip === undefined).map((p) => p.into ?? p.ctx.repo.base)),
          ].join(", ");
          // Settles the review card with what was opened.
          await this.deps.tasks.apply(
            id,
            { type: "mrOpened" },
            { ctx: { by: by ?? "owner", settle: `Opened merge requests into ${target}` } },
          );
          this.note(id, "Merge requests are open. Waiting for them to be merged.");
        }
        this.publish(id);
        await this.deps.tasks.statusChanged(id);
      } else if (failed) {
        this.note(
          id,
          "Stopped at the first failure. Nothing was undone: fix the cause and open the merge requests again to continue.",
          "error",
        );
        this.publish(id);
      }
      return { task: this.deps.tasks.get(id), repos: results };
    }
  }

  /** The sibling list for one description: repos with an MR, in merge order, from the store. */
  private siblings(id: string, plans: readonly Plan[]): { project: string; url?: string | undefined }[] {
    const stored = this.deps.store.tasks.get(id)?.repos ?? [];
    return plans
      .filter(
        (p) => p.skip === undefined || stored.find((r) => r.project === p.ctx.project.id)?.mr !== undefined,
      )
      .map((p) => ({
        project: p.ctx.project.id,
        url: stored.find((r) => r.project === p.ctx.project.id)?.mr?.url,
      }));
  }

  /** `feat: add login` when the repo's commits follow Conventional Commits, else `Add login`. */
  private async titleOf(task: Task, repo: TaskRepo): Promise<string> {
    const { commits } = await readRepoStyle(repo.source);
    const type = typeOfBranch(repo.branch) ?? taskBranchType(task);
    return titleFor({ title: task.title, type }, commits);
  }

  private body(
    task: Task,
    project: string,
    siblings: { project: string; url?: string | undefined }[],
  ): string {
    return renderMrDescription({
      title: task.title,
      brief: task.brief,
      project,
      siblings,
    });
  }

  /** Checks every repo before anything is pushed, so a problem in the last one does not leave the first half sent. */
  private async preflight(
    repos: readonly TaskRepo[],
    pick: ShipTargets,
    all: readonly TaskRepo[],
  ): Promise<Plan[]> {
    const plans: Plan[] = [];
    // A repo the task did not change gets no merge request, and needs no worktree or token.
    const { changed } = await splitChanged(repos);
    const targets = targetsFor(changed, pick, all);
    for (const repo of repos) {
      const ctx = await this.context(repo);
      const project = ctx.project.id;
      if (!changed.includes(repo) && repo.mr === undefined) {
        plans.push({ ctx, skip: NO_CHANGES });
        continue;
      }
      // majhi never pushes a protected repo for a merge request: it ships only alone, by the owner.
      if (ctx.project.protected) {
        plans.push({ ctx, skip: HELD });
        continue;
      }
      if (repo.worktree === undefined) {
        throw new UserError(`${project} has no worktree, so there is nothing to push.`);
      }
      const dirty = (await uncommitted(repo.worktree).catch(() => [])).filter((l) => !l.startsWith("??"));
      if (dirty.length > 0) {
        throw new UserError(
          `${project} has uncommitted changes. Ask the agent to commit them, then open the merge requests.`,
          409,
          dirty.slice(0, 5),
        );
      }
      // A merged request with work on the branch after it (a reopened task, the deploy remote brought in) is not
      // done: that work goes in a new request. Only a branch with nothing past the base is skipped.
      const mergedBefore = repo.mr?.state === "merged";
      if (
        mergedBefore &&
        (await commitsAhead(
          repo.source,
          targets.get(repo.project) ?? repo.base,
          ctx.remote,
          repo.branch,
        ).catch(() => 0)) === 0
      ) {
        plans.push({ ctx, skip: "Its merge request is already merged." });
        continue;
      }
      // Every host needs a token from an org or remote setting: majhi never falls back to a login
      // that happens to be on the machine, which could belong to another org.
      const token = await this.token(ctx.project, ctx.target.host, ctx.remoteConfig);
      if (token === undefined) {
        throw new UserError(
          `No ${ctx.target.host} token is set for ${project}. Save one (secrets.save) and set it as mr_tokens.${ctx.target.host} on the org ${ctx.project.org}, or as token on the remote ${ctx.remote} of the project.`,
        );
      }
      const base = targets.get(repo.project) ?? repo.base;
      const ahead = await commitsAhead(repo.source, base, ctx.remote, repo.branch).catch(() => 0);
      const hasMr = repo.mr !== undefined && !mergedBefore;
      plans.push(
        ahead === 0 && !hasMr
          ? {
              ctx,
              skip: `${repo.branch} has no commits past ${base}, so there is nothing to merge.`,
            }
          : { ctx, into: base },
      );
    }
    if (plans.every((p) => p.skip !== undefined)) {
      throw new UserError("No repo of this task has a commit to send.", 409);
    }
    return plans;
  }

  // ---------------------------------------------------------------------------
  // Ship: push, merge and push, and what each can do now

  /** Every Ship action for a task, allowed or refused with the reason and where to fix it. */
  async shipOptions(id: string): Promise<ShipOptions> {
    const task = this.deps.tasks.get(id);
    const local = await this.deps.tasks.reviewOptions(id);
    // Ship sends only the repos with changes; the rest are listed as skipped. Protected ones are
    // listed apart: each ships only alone.
    const split = await splitChanged(task.repos);
    const guarded = new Set((await this.deps.projects.infos()).filter((p) => p.protected).map((p) => p.id));
    const changed = split.changed.filter((r) => !guarded.has(r.project));
    const held = split.changed.filter((r) => guarded.has(r.project));
    const { unchanged } = split;
    const base = changed[0]?.base ?? local.base;
    const push = await this.option(async () => {
      const ready = await this.pushReady(task, changed);
      let ahead = 0;
      for (const { repo, target } of ready) {
        ahead += await commitsAhead(repo.source, repo.base, target.remote, repo.branch).catch(() => 1);
      }
      if (ahead === 0) throw new UserError(`Nothing to push: no commits ahead of ${base ?? "the base"}.`);
    });
    let host: MrHost | undefined;
    const mr = !push.ok
      ? push
      : task.status !== "review" && task.status !== "mr"
        ? {
            ok: false,
            why: `Open merge requests from review. ${id} is ${task.status}.`,
          }
        : await this.option(async () => {
            for (const repo of changed) {
              const ctx = await this.context(repo);
              host ??= ctx.target.host;
              if ((await this.token(ctx.project, ctx.target.host, ctx.remoteConfig)) === undefined) {
                const org =
                  (await this.deps.config.sections()).orgs[ctx.project.org]?.name ?? ctx.project.org;
                throw new FixableError(
                  `No ${HOST_LABEL[ctx.target.host]} token: add one in Workspaces > ${org}.`,
                  {
                    page: "orgs",
                    org: ctx.project.org,
                  },
                );
              }
            }
          });
    if (host === undefined) {
      const first = changed[0] ?? task.repos[0];
      host =
        first === undefined
          ? undefined
          : await this.context(first).then(
              (c) => c.target.host,
              () => undefined,
            );
    }
    return {
      ...(base === undefined ? {} : { base }),
      ...(host === undefined ? {} : { host }),
      changed: changed.map((r) => ({
        project: r.project,
        base: r.base,
        branch: r.branch,
      })),
      unchanged: unchanged.map((r) => r.project),
      protected: held.map((r) => ({
        project: r.project,
        base: r.base,
        branch: r.branch,
      })),
      merge: local.merge,
      mergePush: local.merge.ok ? push : local.merge,
      push,
      mr,
      done: local.done,
      ...(local.checks === undefined ? {} : { checks: local.checks }),
    };
  }

  private async option(check: () => Promise<void>): Promise<ShipOption> {
    try {
      await check();
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        why: errorMessage(err),
        ...(err instanceof FixableError ? { fix: err.fix } : {}),
      };
    }
  }

  /**
   * Pushes each repo's task branch to its MR remote, with no merge request. Never forced. With
   * `deleteAfter`, a push that worked everywhere removes the worktrees and local branches; the
   * remote branches stay.
   */
  async push(
    id: string,
    deleteAfter = false,
    by = "owner",
    /** The agent that asks, by its id: it is not in its own way, as its turn waits on this call. */
    asking?: string,
  ): Promise<{ results: ShipResult[]; task: Task }> {
    const task = this.deps.tasks.get(id);
    return this.exclusive(id, async () => {
      // Before the branch is tidied: a refused push must not rewrite it under an agent that works in it.
      if (this.deps.working(id, asking)) throw new UserError(AGENT_WORKING, 409);
      if (task.repos.some((r) => r.worktree === undefined)) await this.deps.tasks.ensureWorktrees(task);
      const plan = await this.deps.tasks.shipPlan(await this.deps.tasks.cleanForShip(id), {});
      const ready = await this.pushReady(
        task,
        plan.ship.map((s) => s.repo),
        asking,
      );
      if (deleteAfter) await this.deps.tasks.assertDeletable(ready.map((r) => r.repo));
      const results: ShipResult[] = [];
      const heads = new Map<string, string>();
      for (const { repo, target } of ready) {
        const project = repo.project;
        try {
          heads.set(project, (await git(repo.source, ["rev-parse", `refs/heads/${repo.branch}`])).trim());
          await pushBranch({
            worktree: repo.worktree as string,
            remote: target.remote,
            branch: repo.branch,
            url: target.pushUrl,
            viaHost: this.hostPusher(target.viaHost, repo.worktree as string, target.org),
            reloadKeys: this.deps.reloadKeys,
          });
          this.deps.store.tasks.setPushed(id, project, this.now().toISOString());
          results.push({
            project,
            into: repo.branch,
            ok: true,
            detail: `Pushed ${repo.branch} to ${target.remote}.`,
          });
        } catch (err) {
          results.push({
            project,
            into: repo.branch,
            ok: false,
            detail: pushFailure(err, target.remote, repo.branch),
          });
        }
      }
      for (const r of results) this.note(id, `${r.project}: ${r.detail}`, r.ok ? "info" : "error");
      for (const { repo, target } of ready) {
        const r = results.find((x) => x.project === repo.project);
        if (r === undefined) continue;
        this.audit(id, "push", by, r.ok, r.ok ? `${target.remote}/${repo.branch}` : r.detail, r.project);
      }
      const skipped = [...plan.unchanged.map(skippedResult), ...plan.held.map(heldResult)];
      if (deleteAfter && results.every((r) => r.ok)) {
        return {
          results: [...(await this.withDeleted(id, results, heads)), ...skipped],
          task: this.publish(id),
        };
      }
      return { results: [...results, ...skipped], task: this.publish(id) };
    });
  }

  /** Deletes the worktrees and local branches after a clean ship, and adds what happened to each result. */
  private async withDeleted(
    id: string,
    results: readonly ShipResult[],
    heads: ReadonlyMap<string, string>,
  ): Promise<ShipResult[]> {
    const deleted = await this.deps.tasks.deleteAfterShip(id, heads);
    return results.map((r) => {
      const extra = deleted.get(r.project);
      return extra === undefined ? r : { ...r, detail: `${r.detail} ${extra}` };
    });
  }

  /**
   * Merges the task into a local branch in each changed repo, then pushes those branches to the MR
   * remote. All or nothing up to the push: every repo must merge cleanly, and every remote target
   * must already be in its local copy (never forced), before anything merges. A push that fails
   * after the merges leaves that repo merged and not pushed, said per repo, so Push again sends it.
   */
  async mergeAndPush(input: {
    id: string;
    into?: string | undefined;
    /** The owner confirmed pushing local commits on a target that are not the task's. */
    pushLocalCommits?: boolean | undefined;
    /** The owner confirmed creating a target branch the remote does not have. */
    createRemoteBranch?: boolean | undefined;
    /** The owner typed this protected repo's name to ship it alone. */
    confirmProtected?: string | undefined;
    /** The owner merges past a failed check by sending the head of this merge. */
    confirmChecks?: string | undefined;
    targets?: Readonly<Record<string, string>> | undefined;
    project?: string | undefined;
    done: boolean;
    by: string;
    method?: MergeMethod | undefined;
    deleteAfter?: boolean | undefined;
  }): Promise<{ results: ShipResult[]; task: Task }> {
    const task = this.deps.tasks.get(input.id);
    const into = (project: string, base: string): string => input.targets?.[project] ?? input.into ?? base;
    const keys = task.repos
      .filter((r) => input.project === undefined || r.project === input.project)
      .map((r) => ShipQueue.key(r.project, into(r.project, r.base)));
    return this.exclusive(input.id, keys, async () => {
      const plan = await this.deps.tasks.shipPlan(await this.deps.tasks.cleanForShip(input.id), input);
      const ready = await this.pushReady(
        task,
        plan.ship.map((s) => s.repo),
      );
      if (input.deleteAfter === true) await this.deps.tasks.assertDeletable(ready.map((r) => r.repo));
      const targets = planTargets(plan);
      // Every remote target is read before anything merges. A push sends the whole local target,
      // so commits on it that are not the task's, or a branch the remote does not have, go out
      // only when the owner confirmed it.
      const behind: { project: string; remote: string; into: string }[] = [];
      const asks: string[] = [];
      for (const { repo, target } of ready) {
        const into = targets[repo.project] ?? repo.base;
        const state = await this.remoteState(repo.source, target, into, {
          branch: repo.branch,
          subject: mergeSubject(repo.branch),
        });
        if (state.behind) behind.push({ project: repo.project, remote: target.remote, into });
        if (state.missing && input.createRemoteBranch !== true) {
          asks.push(`${target.remote} has no branch ${into} for ${repo.project}. ${CONFIRM_NEW}`);
        }
        if (state.extra.length > 0 && input.pushLocalCommits !== true) {
          const n = state.extra.length;
          asks.push(
            `Your local ${into} in ${repo.project} has ${n} commit${n === 1 ? "" : "s"} that ${target.remote} does not have and that are not this task's: ${state.extra.slice(0, 5).join("; ")}${n > 5 ? "; and more" : ""}. ${CONFIRM_EXTRA}`,
          );
        }
      }
      if (asks.length > 0 && behind.length === 0) throw new UserError(asks.join(" "), 409);
      if (behind.length > 0) {
        const lines = behind.map(
          (b) => `${b.remote}/${b.into} has commits that your local ${b.into} in ${b.project} does not have.`,
        );
        const which = behind.length === 1 ? (behind[0]?.into ?? "it") : "them";
        throw new UserError(
          `${lines.join(" ")} majhi never force-pushes: bring ${which} up to date first, then ship again.`,
          409,
        );
      }
      const merged = await this.deps.tasks.merge({
        id: input.id,
        targets,
        project: input.project,
        confirmProtected: input.confirmProtected,
        confirmChecks: input.confirmChecks,
        done: false,
        by: input.by,
        settle: false,
        method: input.method,
      });
      if (!merged.results.every((r) => r.ok)) return merged;
      // The commit each branch is at once merged: "delete after" removes it only if it stays there.
      const heads = new Map<string, string>();
      for (const { repo } of ready) {
        heads.set(repo.project, (await git(repo.source, ["rev-parse", `refs/heads/${repo.branch}`])).trim());
      }
      const results: ShipResult[] = [];
      for (const { repo, target } of ready) {
        const into = targets[repo.project] ?? repo.base;
        try {
          await pushBranch({
            worktree: repo.source,
            remote: target.remote,
            branch: into,
            url: target.pushUrl,
            viaHost: this.hostPusher(target.viaHost, repo.source, target.org),
            reloadKeys: this.deps.reloadKeys,
          });
          results.push({
            project: repo.project,
            into,
            ok: true,
            detail: `Pushed ${into} to ${target.remote}.`,
          });
          await this.mirror(input.id, repo, into, `refs/heads/${into}`);
        } catch (err) {
          results.push({
            project: repo.project,
            into,
            ok: false,
            notPushed: true,
            detail: `Merged into ${into}, but ${pushFailure(err, target.remote, into)}`,
          });
        }
      }
      for (const r of results) this.note(input.id, `${r.project}: ${r.detail}`, r.ok ? "info" : "error");
      for (const r of results) {
        const target = ready.find((x) => x.repo.project === r.project)?.target;
        this.audit(
          input.id,
          "merge+push",
          input.by,
          r.ok,
          r.ok ? `${target?.remote ?? "origin"}/${r.into}` : r.detail,
          r.project,
        );
      }
      const stuck = results.filter((r) => r.notPushed === true);
      if (stuck.length > 0) {
        this.note(
          input.id,
          `Merged in your checkout but not pushed: ${stuck.map((r) => `${r.project} (${r.into})`).join(", ")}. Nothing was undone. Fix the cause, then Push again.`,
          "error",
        );
      }
      const skipped = [...plan.unchanged.map(skippedResult), ...plan.held.map(heldResult)];
      if (results.every((r) => r.ok) && plan.held.length === 0) {
        const into = [...new Set(results.map((r) => r.into))].join(", ");
        await this.deps.tasks.closeAfterMerge(input.id, {
          done: input.done === true,
          into,
          settle: true,
          by: input.by,
          pushed: true,
        });
        if (input.deleteAfter === true) {
          return {
            results: [...(await this.withDeleted(input.id, results, heads)), ...skipped],
            task: this.publish(input.id),
          };
        }
      }
      return {
        results: [...results, ...skipped],
        task: this.publish(input.id),
      };
    });
  }

  /**
   * Where a repo's branches are pushed: the MR remote, or `named`, through the SSH route of the
   * workspace's git account for its host.
   */
  private async pushTarget(repo: Pick<TaskRepo, "project" | "source">, named?: string): Promise<PushTarget> {
    const project = await this.deps.projects.get(repo.project).catch(() => undefined);
    if (project === undefined)
      throw new UserError(
        `${repo.project} is not a registered project any more. Register it in Projects.`,
        409,
      );
    const remote = named ?? mrRemoteName(project.remotes);
    const url = await remoteUrl(repo.source, remote).catch(() => undefined);
    if (url === undefined)
      throw new FixableError(
        `${project.id} has no MR remote: there is no remote named ${remote}. Pick its MR remote in Projects.`,
        { page: "projects", project: project.id },
      );
    const ssh = await loadSshConfig(this.deps.config.paths.hostHome);
    const pushUrl = rewriteRemoteUrl(url, sshAliasOf(await this.accountFor(project.org, url, ssh)));
    if (/^https?:\/\//i.test(pushUrl)) {
      const routed = await this.routeFor(url, project.org, ssh);
      if (routed.url !== undefined)
        return {
          org: project.org,
          remote,
          pushUrl: routed.url,
          viaHost: routed.route.state === "https",
        };
      const fix = { page: "orgs", org: project.org } as const;
      if (routed.route.state === "org-missing") {
        throw new FixableError(
          `${project.org} uses the git account ${routed.route.account}, but no SSH key on this computer logs in as it. Fix it in the org's Git accounts.`,
          { page: "orgs", org: project.org },
        );
      }
      if (routed.route.state === "ambiguous") {
        const host = hostNameOf(url) ?? "the host";
        const choices = routed.route.choices.map((c) => describeLogin(host, c)).join(", ");
        throw new FixableError(
          `${project.id}'s ${remote} remote is https, and more than one key could push it (${choices}). Pick one in ${project.org}'s Git accounts.`,
          fix,
        );
      }
      throw new FixableError(
        `${project.org} has no git account with an SSH key for ${hostNameOf(url) ?? "this host"}, and majhi pushes over SSH, not https. Add one in the workspace's Git accounts.`,
        fix,
      );
    }
    return {
      org: project.org,
      remote,
      pushUrl: pushUrl === url ? undefined : pushUrl,
      viaHost: false,
    };
  }

  /**
   * Pushes `ref` to `branch` on each mirror remote of the repo's project, never forced. A mirror that
   * cannot take it (moved on its own, no route) is said in the room; the ship it follows stands.
   */
  private async mirror(
    task: string,
    repo: Pick<TaskRepo, "project" | "source">,
    branch: string,
    ref: string,
  ) {
    const project = await this.deps.projects.get(repo.project).catch(() => undefined);
    const mirrors = Object.entries(project?.remotes ?? {}).filter(([, r]) => r.mirror === true);
    if (mirrors.length === 0) return;
    const commit = (
      await git(repo.source, ["rev-parse", "--verify", `${ref}^{commit}`]).catch(() => "")
    ).trim();
    for (const [name] of mirrors) {
      // The same push a deploy makes: SSH or https through the computer's login, a fast-forward, never forced.
      const sent =
        commit === ""
          ? { ok: false as const, why: `${ref} is not here` }
          : await this.pushBase(repo.project, name, branch, commit);
      if (sent.ok) {
        if (sent.pushed) this.note(task, `${repo.project}: pushed ${branch} to ${name} too.`);
      } else {
        this.note(task, `${repo.project}: could not push ${branch} to ${name}: ${sent.why}`, "error");
      }
    }
  }

  /**
   * Sends a project's base branch to one of its remotes, so the host that deploys has the commit. Never forced: the
   * remote takes it as a fast-forward or the push is refused. The owner's checkout must have the branch at `commit`
   * (what a merge left there), because a push sends the whole branch. A remote that has the commit already is not pushed to.
   */
  async pushBase(
    projectId: string,
    remote: string,
    branch: string,
    commit: string,
  ): Promise<{ ok: true; pushed: boolean } | { ok: false; why: string }> {
    try {
      const project = await this.deps.projects.get(projectId);
      // What is sent is the commit the source remote has as its base (where the task landed), or a local merge not
      // pushed yet: never a stale branch of the owner's checkout.
      const read = (ref: string) =>
        git(project.path, ["rev-parse", "--verify", "--quiet", ref]).then(
          (s) => s.trim(),
          () => undefined,
        );
      const source = mrRemoteName(project.remotes);
      const there = await read(`refs/remotes/${source}/${branch}`);
      const here = await read(`refs/heads/${branch}`);
      if (commit !== there && commit !== here) {
        return {
          ok: false,
          why: `${source}/${branch} is at ${there?.slice(0, 7) ?? "nothing"} here, not at ${commit.slice(0, 7)}, so majhi cannot push ${commit.slice(0, 7)} to ${remote}.`,
        };
      }
      const target = await this.pushTarget({ project: projectId, source: project.path }, remote);
      // The deploy remote is read again and must be an ancestor of what is sent: a fast-forward, never forced.
      if (await this.fetchTracking(project.path, target, branch)) {
        const theirs = `refs/remotes/${target.remote}/${branch}`;
        if (!(await gitOk(project.path, ["merge-base", "--is-ancestor", theirs, commit]))) {
          return {
            ok: false,
            why: `${target.remote}/${branch} has commits ${commit.slice(0, 7)} lacks, so it cannot be a fast-forward. The task's own agent merges them in first.`,
          };
        }
      }
      const request = {
        worktree: project.path,
        remote: target.remote,
        branch,
        from: commit,
        url: target.pushUrl,
        viaHost: this.hostPusher(target.viaHost, project.path, target.org),
        reloadKeys: this.deps.reloadKeys,
      };
      if (await remoteHasTip(request)) return { ok: true, pushed: false };
      await pushBranch(request);
      return { ok: true, pushed: true };
    } catch (err) {
      return { ok: false, why: pushFailure(err, remote, branch) };
    }
  }

  /**
   * Reads `branch` of a project's `remote` into `refs/remotes/<remote>/<branch>`, the way a push reaches it: the
   * host helper for an https remote the computer's saved login opens, else majhi's own git. A remote with no push
   * route is read as it is configured. False when the remote has no such branch; throws a sentence when it could
   * not be read. Task worktrees, their catch-up and cleanup read remotes through this.
   */
  async readBranch(input: { project: string; source: string; remote: string; branch: string }): Promise<boolean> {
    const target = await this.pushTarget({ project: input.project, source: input.source }, input.remote).catch(
      (): PushTarget => ({ org: "", remote: input.remote, pushUrl: undefined, viaHost: false }),
    );
    return this.fetchTracking(input.source, target, input.branch);
  }

  /**
   * Reads the base branch of these remotes again into their tracking refs, so a deploy decides from what they have
   * now. Local branches never move. A sentence when one could not be read (sign-in, no route); a remote with no such
   * branch is not a problem. A remote reached with the computer's saved login is read through the host helper.
   */
  async refreshRemotes(
    projectId: string,
    remotes: readonly string[],
    branch: string,
  ): Promise<string | undefined> {
    const project = await this.deps.projects.get(projectId);
    const problems: string[] = [];
    for (const remote of new Set(remotes)) {
      try {
        const target = await this.pushTarget({ project: projectId, source: project.path }, remote);
        await this.fetchTracking(project.path, target, branch);
      } catch (err) {
        problems.push(`${remote}: ${errorMessage(err)}`);
      }
    }
    return problems.length === 0 ? undefined : problems.join(" ");
  }

  /** The push function for an https route, or undefined for SSH and plain remotes. */
  private hostPusher(
    viaHost: boolean,
    path: string,
    org: string,
  ): ((url: string, branch: string) => Promise<void>) | undefined {
    const hostGit = this.deps.hostGit;
    if (!viaHost || hostGit === undefined) return undefined;
    const pushAuth = this.deps.pushAuth;
    return async (url, branch) => {
      const auth = pushAuth === undefined ? undefined : await pushAuth(org, url).catch(() => undefined);
      await hostGit.push({ path, url, branch, ...(auth === undefined ? {} : { auth }) });
    };
  }

  /**
   * The fetch for an https route: the host helper reads `branch` into the remote's tracking ref with the
   * computer's saved login (or the workspace's token). Undefined for SSH and plain remotes. A route that
   * needs the helper while it is not connected fails with a sentence that says so.
   */
  private hostFetcher(target: PushTarget, path: string): ((branch: string) => Promise<void>) | undefined {
    if (!target.viaHost) return undefined;
    const url = target.pushUrl;
    const hostGit = this.deps.hostGit;
    return async (branch) => {
      if (url === undefined || hostGit === undefined || !hostGit.connected()) {
        throw new Error(
          `${target.remote} is read with this computer's saved login, and majhi's host helper is not running. Quit majhi and open it again.`,
        );
      }
      const auth = await this.deps.pushAuth?.(target.org, url).catch(() => undefined);
      await hostGit.fetch({ path, url, branch, remote: target.remote, ...(auth === undefined ? {} : { auth }) });
    };
  }

  /** The workspace's git account for the host a remote reaches (an `~/.ssh/config` alias resolved). */
  private async accountFor(orgId: string, url: string, ssh: SshConfig): Promise<GitAccount | undefined> {
    const host = realHostOf(url, ssh);
    if (host === undefined) return undefined;
    return (await this.deps.config.sections()).orgs[orgId]?.git_accounts?.find((a) => a.host === host);
  }

  /** The SSH route for an https remote, from the keys this computer's logins show. `url` is the push address when one fits. */
  private async routeFor(
    url: string,
    orgId: string,
    ssh: SshConfig,
  ): Promise<{ route: PushRoute; url: string | undefined }> {
    const host = realHostOf(url, ssh);
    const found =
      host === undefined
        ? undefined
        : await this.deps.gitLogins?.list().then(
            (r) => r.hosts,
            () => undefined,
          );
    const bound = await this.accountFor(orgId, url, ssh);
    const route = chooseRoute({
      host,
      org: bound === undefined ? undefined : { account: bound.account, ssh: bound.ssh },
      owner: ownerOf(url),
      logins: host === undefined || found === undefined ? [] : loginsOf(found, host),
      httpsOk: this.deps.hostGit?.connected() === true && /^https:\/\//i.test(url),
    });
    if (route.state === "auto") return { route, url: httpsToSsh(url, route.alias) };
    if (route.state === "https") return { route, url: httpsPushUrl(url, route.account) };
    return { route, url: undefined };
  }

  /**
   * The repos a ship sends (its changed ones), each ready to push: a worktree, all committed, a
   * remote to push to.
   */
  private async pushReady(
    task: Task,
    repos: readonly TaskRepo[],
    /** The agent that asks, by its id: not counted as working. */
    asking?: string,
  ): Promise<{ repo: TaskRepo; target: PushTarget }[]> {
    const shipped = await this.deps.tasks.doneAndShipped(task);
    if (shipped !== undefined) throw new UserError(shipped, 409);
    if (task.repos.length === 0) throw new UserError("The task has no repo.", 409);
    if (this.deps.working(task.id, asking)) throw new UserError(AGENT_WORKING, 409);
    if (repos.length === 0)
      throw new UserError("Nothing to ship: no repo has changes since the task started.", 409);
    const out: { repo: TaskRepo; target: PushTarget }[] = [];
    for (const repo of repos) {
      if (repo.worktree === undefined)
        throw new UserError(`${repo.project} has no worktree yet, so there is nothing to push.`, 409);
      const dirty = (await uncommitted(repo.worktree).catch(() => [])).filter((l) => !l.startsWith("??"));
      if (dirty.length > 0)
        throw new UserError(`${repo.project} has uncommitted changes. Ask the agent to commit them.`, 409);
      out.push({ repo, target: await this.pushTarget(repo) });
    }
    return out;
  }

  /**
   * What pushing the local `branch` would do to the remote's: `behind` when the remote has commits
   * the local one lacks (a push would need a force), `extra` the local commits the remote lacks
   * (they would go out with the push), `missing` when the push would create the branch. Reads the
   * remote first (the computer's https route through the host helper). The task's own commits are not extra:
   * those on its branch, and the merge or squash commits majhi made for it (`own.subject`).
   */
  private async remoteState(
    source: string,
    target: PushTarget,
    branch: string,
    own: { branch: string; subject: string },
  ): Promise<{
    behind: boolean;
    extra: string[];
    missing: boolean;
  }> {
    const none = { behind: false, extra: [], missing: false };
    if (!(await localBranchExists(source, branch))) return none;
    const tracking = `refs/remotes/${target.remote}/${branch}`;
    if (!(await this.fetchTracking(source, target, branch))) {
      return { ...none, missing: true };
    }
    const behind = !(await gitOk(source, ["merge-base", "--is-ancestor", tracking, `refs/heads/${branch}`]));
    const extra = (
      await git(source, [
        "log",
        "--format=%h %s",
        `${tracking}..refs/heads/${branch}`,
        "--not",
        `refs/heads/${own.branch}`,
      ])
    )
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "" && !l.slice(l.indexOf(" ") + 1).startsWith(own.subject));
    return { behind, extra, missing: false };
  }

  /**
   * Fetches the remote's `branch` into its tracking ref. False when the remote has no such branch.
   * Forced (`+`) on purpose: the tracking ref must be what the remote has now, also after a rewrite
   * there. A plain fetch would refuse and leave a stale ref that still names commits the remote
   * dropped, which is the unsafe direction for "is this pushed" and for the check that follows.
   * Local branches never move here, and the old value stays in the ref's reflog.
   */
  private async fetchTracking(source: string, target: PushTarget, branch: string): Promise<boolean> {
    const tracking = `refs/remotes/${target.remote}/${branch}`;
    const from = target.pushUrl ?? target.remote;
    // An https remote that only the computer's saved login opens is read by the host helper, as it is pushed.
    const hostFetch = this.hostFetcher(target, source);
    const fetch = async (): Promise<string | undefined> => {
      try {
        if (hostFetch !== undefined) await hostFetch(branch);
        else
          await git(source, ["fetch", "--quiet", from, `+refs/heads/${branch}:${tracking}`], {
            timeoutMs: FETCH_TIMEOUT_MS,
          });
        return undefined;
      } catch (err) {
        return errorMessage(err);
      }
    };
    let failed = await fetch();
    if (failed !== undefined && isSshAuthFailure(failed) && this.deps.reloadKeys !== undefined) {
      if (await this.deps.reloadKeys().catch(() => false)) failed = await fetch();
    }
    if (failed === undefined) return true;
    if (/couldn't find remote ref|could not find remote ref/i.test(failed)) return false;
    if (hostFetch !== undefined) throw new UserError(`majhi could not read ${target.remote}: ${failed}`, 409);
    throw new UserError(
      isSshAuthFailure(failed)
        ? `majhi could not sign in to ${target.remote} to push. Open Git accounts and check this project's key, then ship again.`
        : `majhi could not reach ${target.remote} to push. Open Projects, pick this project and check its remote address and your connection, then ship again.`,
      409,
    );
  }

  /**
   * Brings the owner's local target branch up to the remote's, when that is a pure fast-forward, so a
   * ship that was refused for a behind branch can run. An agent asks through the owner's approval policy.
   */
  async updateTarget(input: {
    id: string;
    into?: string | undefined;
    targets?: Readonly<Record<string, string>> | undefined;
    project?: string | undefined;
    by: string;
  }): Promise<{ results: ShipResult[] }> {
    const task = this.deps.tasks.get(input.id);
    return this.exclusive(input.id, async () => {
      // Only the targets a ship would send to: the changed repos'.
      const plan = await this.deps.tasks.shipPlan(task, input);
      const results: ShipResult[] = [];
      for (const { repo, into } of plan.ship) {
        const target = await this.pushTarget(repo);
        let outcome: FastForwardOutcome;
        if (!(await this.fetchTracking(repo.source, target, into))) {
          outcome = {
            ok: false,
            reason: `${target.remote} has no branch ${into}.`,
          };
        } else {
          outcome = await fastForwardBranch({
            source: repo.source,
            branch: into,
            to: `refs/remotes/${target.remote}/${into}`,
            remote: target.remote,
          });
        }
        const detail = outcome.ok ? outcome.detail : outcome.reason;
        results.push({ project: repo.project, into, ok: outcome.ok, detail });
        this.audit(
          input.id,
          "update",
          input.by,
          outcome.ok,
          `${target.remote}/${into}: ${detail}`,
          repo.project,
        );
      }
      return { results };
    });
  }

  /**
   * Brings the MR remote's latest base branch into the task branch of each repo, for agents that
   * cannot fetch. majhi fetches with its own access; the task worktree then fast-forwards, rebases
   * (never pushed) or merges (pushed). Per repo; a refusal changes nothing.
   */
  async syncBase(input: {
    id: string;
    project?: string | undefined;
    by: string;
    fromOwnTask?: boolean;
  }): Promise<{ results: SyncBaseResult[] }> {
    const task = this.deps.tasks.get(input.id);
    const repos = task.repos.filter((r) => input.project === undefined || r.project === input.project);
    if (repos.length === 0) {
      const which = input.project === undefined ? "repos" : `repo ${input.project}`;
      throw new UserError(
        `${task.id} has no ${which}. To refresh a project's base without a task branch, use projects.fetch.`,
        404,
      );
    }
    return this.exclusive(input.id, async () => {
      const identity =
        (await this.deps.config.sections()).orgs[task.org ?? "private"]?.identity ?? DEFAULT_IDENTITY;
      const results: SyncBaseResult[] = [];
      for (const repo of repos) {
        const result = await this.syncRepo(task.id, repo, identity, input.fromOwnTask === true);
        results.push({ project: repo.project, ...result });
        const detail =
          result.status === "refused" ? `refused: ${result.reason ?? ""}` : `${result.status} ${repo.base}`;
        this.audit(input.id, "update", input.by, result.status !== "refused", detail, repo.project);
        if (result.status === "rebased" || result.status === "merged" || result.status === "fast-forwarded") {
          this.note(
            task.id,
            `${repo.project}: ${result.status} with the latest ${repo.base} from the remote.`,
          );
        }
      }
      return { results };
    });
  }

  private async syncRepo(
    task: string,
    repo: TaskRepo,
    identity: { name: string; email: string },
    fromOwnTask: boolean,
  ): Promise<Omit<SyncBaseResult, "project">> {
    const refused = (reason: string) => ({ status: "refused" as const, reason });
    if (repo.worktree === undefined) return refused("it has no worktree yet");
    if (!fromOwnTask && this.deps.working(task))
      return refused("an agent is working in it; wait for its turn to end");
    try {
      const target = await this.pushTarget(repo);
      if (!(await this.fetchTracking(repo.source, target, repo.base))) {
        return refused(`${target.remote} has no branch ${repo.base}`);
      }
      const pushed =
        repo.pushedAt !== undefined ||
        repo.mr !== undefined ||
        (await refIsThere(repo.source, `refs/remotes/${target.remote}/${repo.branch}`));
      const out = await syncBranch({
        worktree: repo.worktree,
        branch: repo.branch,
        upstream: `refs/remotes/${target.remote}/${repo.base}`,
        pushed,
        identity,
      });
      return out.status === "refused" ? { status: "refused", reason: out.reason } : out;
    } catch (err) {
      return refused(errorMessage(err));
    }
  }

  /**
   * Fetches a project's branch from its MR remote into the project's own checkout, for callers with
   * no task branch (a chat or read-only task, the captain) whose read-only mount cannot fetch. The
   * remote-tracking ref always moves to the remote's; the local branch only fast-forwards, under the
   * same rules as `updateTarget`. Waits behind ships into the same branch.
   */
  async fetchProject(input: { project: string; branch?: string | undefined }): Promise<ProjectFetchResult> {
    const project = await this.deps.projects.get(input.project).catch(() => undefined);
    if (project === undefined) throw new UserError(`${input.project} is not a registered project.`, 404);
    if (!project.exists)
      throw new UserError(`${project.id} has no checkout at ${project.path}. Fix its path in Projects.`, 409);
    const branch = input.branch ?? project.base;
    if (branch === undefined)
      throw new UserError(`${project.id} has no base branch. Say which branch to fetch.`, 409);
    return this.ships.run([ShipQueue.key(project.id, branch)], async () => {
      const target = await this.pushTarget({ project: project.id, source: project.path });
      const tracking = `refs/remotes/${target.remote}/${branch}`;
      const from = (await refIsThere(project.path, tracking))
        ? (await git(project.path, ["rev-parse", tracking])).trim()
        : undefined;
      if (!(await this.fetchTracking(project.path, target, branch)))
        throw new UserError(`${target.remote} has no branch ${branch}.`, 404);
      const to = (await git(project.path, ["rev-parse", tracking])).trim();
      const outcome = await fastForwardBranch({
        source: project.path,
        branch,
        to: tracking,
        remote: target.remote,
      });
      return {
        project: project.id,
        remote: target.remote,
        branch,
        ...(from === undefined ? {} : { from }),
        to,
        local: outcome.ok ? { ok: true, detail: outcome.detail } : { ok: false, detail: outcome.reason },
      };
    });
  }

  // ---------------------------------------------------------------------------
  // State

  /** Reads each open MR from its host. When all are merged, finishes the task. */
  async refresh(id: string): Promise<RefreshMrsResult> {
    const task = this.deps.tasks.get(id);
    return this.exclusive(id, async () => {
      const waited = this.deps.store.tasks.unmergedMrs().has(id);
      await this.readStates(task);
      await this.finishIfMerged(id);
      if (waited) await this.mergedLate(id);
      await this.freeWhileWaiting(id);
      return { task: this.deps.tasks.get(id) };
    });
  }

  /**
   * Stores what each host says about the task's merge requests (5.5a): open ones, and a closed one while the task
   * still waits, so a reopen is seen. Each change is said once in the room; what needs the owner is a card.
   */
  private async readStates(task: Task): Promise<void> {
    for (const repo of task.repos) {
      const was = repo.mr;
      if (was === undefined || was.state === "merged") continue;
      if (was.state === "closed" && task.status !== "mr") continue;
      try {
        const ctx = await this.context(repo);
        const target = await this.targetOf(ctx);
        const status = await ctx.client.status(target, was.number);
        const now = this.now().toISOString();
        const next: RepoMr = watchNext(was, status, now);
        // Comments cost requests: read them when the host shows activity since the last read, or never read yet.
        if (next.state === "open" && (was.activityAt === undefined || next.activityAt !== was.activityAt)) {
          const since = latestCommentAt(was);
          const fresh = await ctx.client.comments(target, was.number, since).catch(() => undefined);
          if (fresh !== undefined && fresh.length > 0) {
            next.comments = mergeComments(was.comments ?? [], fresh);
            const who = [...new Set(fresh.map((c) => c.author))].slice(0, 3).join(", ");
            this.note(
              task.id,
              `${repo.project}: ${fresh.length === 1 ? "a new comment" : `${fresh.length} new comments`} on !${was.number} by ${who}.`,
            );
          }
        }
        if (JSON.stringify(next) !== JSON.stringify(was)) {
          this.deps.store.tasks.setMr(task.id, repo.project, next);
          for (const line of watchLines(repo.project, was, next)) this.note(task.id, line.text, line.level);
          this.publish(task.id);
        }
        this.resolved(task.id, `read:${repo.project}`);
      } catch (err) {
        this.problem(
          task.id,
          `read:${repo.project}`,
          `${repo.project}: could not read the merge request (${errorMessage(err)}).`,
        );
      }
    }
  }

  /**
   * The comments waiting on the task's merge requests, by repo, and then forgets them as seen (5.5a): the owner
   * handed them to an agent or marked them read. The next read starts after the newest.
   */
  takeComments(id: string): { project: string; number: number; comments: MrComment[] }[] {
    const task = this.deps.tasks.get(id);
    const out: { project: string; number: number; comments: MrComment[] }[] = [];
    for (const repo of task.repos) {
      const mr = repo.mr;
      if (mr === undefined) continue;
      const comments = mr.comments ?? [];
      if (comments.length > 0) out.push({ project: repo.project, number: mr.number, comments });
      const seenAt = latestCommentAt(mr) ?? this.now().toISOString();
      const { comments: _taken, ...rest } = mr;
      this.deps.store.tasks.setMr(id, repo.project, { ...rest, commentsSeenAt: seenAt });
    }
    this.publish(id);
    return out;
  }

  /**
   * Waiting costs no worktree (5.5a): a day after the push, the worktree of a task waiting on its merge requests
   * goes when nothing in it would be lost. Kept ones say why once.
   */
  private async freeWhileWaiting(id: string): Promise<void> {
    const task = this.deps.tasks.get(id);
    if (task.status !== "mr" || this.deps.working(id)) return;
    for (const repo of task.repos) {
      if (repo.worktree === undefined || repo.mr === undefined || repo.mr.state === "merged") continue;
      try {
        const out = await freeWaitingWorktree({
          source: repo.source,
          worktree: repo.worktree,
          branch: repo.branch,
          taskFolder: task.folder,
          project: repo.project,
          hostHead: repo.mr.head,
          pushedAt: repo.pushedAt,
          now: this.now(),
        });
        if (out.freed) {
          this.deps.store.tasks.clearWorktree(id, repo.project);
          this.note(
            id,
            `${repo.project}: removed the worktree while the merge request waits. The branch is on the host; majhi makes the worktree again when work starts.`,
          );
          this.resolved(id, `keep:${repo.project}`);
        } else if (!out.quiet) {
          this.problem(id, `keep:${repo.project}`, `${repo.project}: kept the worktree while the merge request waits: ${out.why}.`);
        }
      } catch (err) {
        this.problem(id, `keep:${repo.project}`, `${repo.project}: could not remove the worktree (${errorMessage(err)}).`);
      }
    }
  }

  /** The owner keeps waiting on a quiet merge request: no quiet card for `days` more days. */
  keepWaiting(id: string, days: number): void {
    const until = new Date(this.now().getTime() + days * 86_400_000).toISOString();
    const task = this.deps.tasks.get(id);
    for (const repo of task.repos) {
      if (repo.mr?.state !== "open") continue;
      this.deps.store.tasks.setMr(id, repo.project, { ...repo.mr, quietUntil: until });
    }
    this.note(id, `Waiting on the merge request ${days} more days before asking again.`);
    this.publish(id);
  }

  private async finishIfMerged(id: string): Promise<boolean> {
    const task = this.deps.tasks.get(id);
    const withMr = task.repos.filter((r) => r.mr !== undefined);
    // An open merge request decides, not the status: an owner message sends an mr task back to work, and its
    // merge requests stay open. While an agent works in the task, the close waits for the next pass.
    if (withMr.length === 0 || !withMr.every((r) => r.mr?.state === "merged")) return false;
    // A task marked done before its merge requests merged finishes the same way, once: what landed is recorded,
    // the base is read, deploys are told. Not again once its work has landed.
    if (task.status === "done" && withMr.every((r) => r.landed !== undefined)) return false;
    if (this.deps.working(id)) return false;
    await this.complete(task);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Merge

  /**
   * Merges in order. `owner`: a click, which the owner may always make. `poll`: the captain's merge, on the
   * timer or through a call, which runs only when the ship decision says the captain merges this task.
   */
  async merge(id: string, trigger: "owner" | "poll"): Promise<MergeMrsResult> {
    const first = this.deps.tasks.get(id);
    if (!hasOpenMr(first)) throw new UserError(`${id} has no open merge request.`, 409);
    if (trigger === "poll") {
      const may = (await this.deps.captainMerges?.(first)) ?? {
        yes: false as const,
        why: "no ship decision",
      };
      if (!may.yes) throw new CaptainDoesNotMerge(id, may.why);
    }
    if (trigger === "owner") this.resolved(id, "");
    const keys = first.repos.filter((r) => r.mr !== undefined).map((r) => ShipQueue.key(r.project, r.base));
    return this.exclusive(id, keys, async () => {
      const merged: string[] = [];
      let stoppedAt: MergeMrsResult["stoppedAt"];
      for (let guard = 0; guard < 50; guard += 1) {
        const task = this.deps.tasks.get(id);
        await this.readStates(task);
        const fresh = this.deps.tasks.get(id);
        const { repos } = await this.ordered(fresh);
        const order: RepoMrState[] = repos
          .filter((r) => r.mr !== undefined)
          .map((r) => ({
            project: r.project,
            mr: r.mr ? { state: r.mr.state, ci: r.mr.ci } : undefined,
            pushedAt: r.pushedAt,
          }));
        const decision = nextMerge({
          trigger,
          order,
          nowMs: this.now().getTime(),
        });
        if (decision.action !== "stop") this.resolved(id, "stop:");
        if (decision.action === "done") break;
        if (decision.action === "wait") break;
        if (decision.action === "stop") {
          stoppedAt = { project: decision.project, reason: decision.reason };
          this.problem(
            id,
            `stop:${decision.project}`,
            `Merging stopped at ${decision.project}: ${decision.reason}`,
          );
          break;
        }
        const repo = fresh.repos.find((r) => r.project === decision.project);
        if (repo?.mr === undefined) break;
        const ctx0 = await this.context(repo).catch(() => undefined);
        if (ctx0?.project.protected === true) {
          // Nothing merges a protected repo: the owner merges it on the host.
          stoppedAt = {
            project: repo.project,
            reason: `${repo.project} is protected, so majhi never merges it. Merge it on the host yourself, then choose I merged it.`,
          };
          this.problem(id, `stop:${repo.project}`, `Merging stopped at ${repo.project}: ${stoppedAt.reason}`);
          break;
        }
        try {
          const ctx = ctx0 ?? (await this.context(repo));
          const target = await this.targetOf(ctx);
          await ctx.client.merge(target, repo.mr.number);
          const status = await ctx.client.status(target, repo.mr.number);
          this.deps.store.tasks.setMr(id, repo.project, {
            url: status.url || repo.mr.url,
            number: repo.mr.number,
            state: status.state,
            ci: status.ci,
            ...(status.review === undefined ? {} : { review: status.review }),
          });
          // The merge on the host is a merge: the owner's click or the poller's, whichever asked.
          // A poll that finds the host still merging logs it once, not on every pass.
          const who = trigger === "owner" ? "owner" : "majhi";
          const url = status.url || repo.mr.url;
          if (status.state === "merged") this.audit(id, "merge", who, true, url, repo.project);
          else if (this.firstTime(id, `merging:${repo.project}`, url))
            this.audit(id, "merge", who, true, `${url} (host still merging)`, repo.project);
          if (status.state !== "merged") {
            stoppedAt = {
              project: repo.project,
              reason: `${repo.project}: the host took the merge but has not merged it yet. majhi checks again on its own.`,
            };
            this.note(id, stoppedAt.reason);
            break;
          }
          merged.push(repo.project);
          this.note(id, `${repo.project}: merged ${repo.mr.url}.`);
          this.resolved(id, "merge:");
        } catch (err) {
          stoppedAt = { project: repo.project, reason: errorMessage(err) };
          // The poller retries on every pass: the same failure is logged once, as the room says it once.
          const text = `Merging stopped at ${repo.project}: ${errorMessage(err)}`;
          if (this.said.get(`${id}|merge:${repo.project}`) !== text)
            this.audit(
              id,
              "merge",
              trigger === "owner" ? "owner" : "majhi",
              false,
              errorMessage(err),
              repo.project,
            );
          this.problem(
            id,
            `merge:${repo.project}`,
            `Merging stopped at ${repo.project}: ${errorMessage(err)}`,
          );
          break;
        }
      }
      this.publish(id);
      const done = await this.finishIfMerged(id);
      return {
        task: this.deps.tasks.get(id),
        merged,
        ...(stoppedAt === undefined ? {} : { stoppedAt }),
        done,
      };
    });
  }

  /** The owner merged on the host. Checks with the host unless forced. */
  async markMerged(input: {
    id: string;
    project?: string | undefined;
    force: boolean;
  }): Promise<MarkMergedResult> {
    const task = this.deps.tasks.get(input.id);
    if (!hasOpenMr(task)) throw new UserError(`${input.id} has no open merge request.`, 409);
    const chosen = task.repos.filter(
      (r) => r.mr !== undefined && (input.project === undefined || r.project === input.project),
    );
    if (chosen.length === 0)
      throw new UserError(
        `${input.id} has no open merge request${input.project === undefined ? "" : ` for ${input.project}`}.`,
      );
    return this.exclusive(input.id, async () => {
      await this.readStates(task);
      const stillOpen: MarkMergedResult["stillOpen"] = [];
      for (const repo of this.deps.tasks.get(input.id).repos) {
        if (
          !chosen.some((c) => c.project === repo.project) ||
          repo.mr === undefined ||
          repo.mr.state === "merged"
        )
          continue;
        if (input.force) {
          this.deps.store.tasks.setMr(input.id, repo.project, {
            ...repo.mr,
            state: "merged",
          });
          this.note(input.id, `${repo.project}: recorded as merged, as the owner said.`);
          this.audit(
            input.id,
            "merge",
            "owner",
            true,
            "recorded as merged by the owner, not checked with the host",
            repo.project,
          );
        } else {
          stillOpen.push({ project: repo.project, state: repo.mr.state });
        }
      }
      if (stillOpen.length > 0) {
        this.note(
          input.id,
          `The host still shows ${stillOpen.map((s) => `${s.project} as ${s.state}`).join(", ")}. Merge it there, or record it as merged anyway.`,
          "error",
        );
      }
      this.publish(input.id);
      const done = await this.finishIfMerged(input.id);
      return { task: this.deps.tasks.get(input.id), stillOpen, done };
    });
  }

  // ---------------------------------------------------------------------------
  // After the merge

  /**
   * Every MR is merged: fetch the base so tasks waiting on this one start from it, remove the
   * worktrees (a worktree with uncommitted changes stays), mark the task done and start the tasks
   * that waited. The tracker update and the Housekeeper are not built yet.
   */
  private async complete(task: Task): Promise<void> {
    for (const repo of task.repos) {
      if (repo.mr === undefined) continue;
      const remote = await this.context(repo).then(
        (c) => c.remote,
        () => "origin",
      );
      const failed = await this.fetchBase(repo);
      if (failed !== undefined) {
        this.note(
          task.id,
          `${repo.project}: could not fetch ${repo.base} from ${remote} (${failed}). Tasks waiting on this one use the last copy on this machine.`,
          "error",
        );
      } else {
        // What the host merged into the base: the commit a deploy of this work ships.
        const landed = (
          await git(repo.source, ["rev-parse", `refs/remotes/${remote}/${repo.base}`]).catch(() => "")
        ).trim();
        if (landed !== "") {
          this.deps.store.tasks.setLanded(task.id, repo.project, {
            commit: landed,
            into: repo.base,
            at: this.now().toISOString(),
          });
          await this.mirror(task.id, repo, repo.base, `refs/remotes/${remote}/${repo.base}`);
        }
      }
    }
    for (const repo of task.repos) {
      if (repo.worktree === undefined) continue;
      const dirty = await uncommitted(repo.worktree).catch(() => []);
      if (dirty.length > 0) {
        this.note(
          task.id,
          `${repo.project}: kept the worktree ${repo.worktree}, which has uncommitted changes.`,
          "error",
        );
        continue;
      }
      try {
        await removeWorktree(repo.source, repo.worktree, false);
        this.deps.store.tasks.clearWorktree(task.id, repo.project);
      } catch (err) {
        this.note(task.id, `${repo.project}: could not remove the worktree (${errorMessage(err)}).`, "error");
      }
    }
    this.deps.landed?.(task.id);
    this.note(task.id, "Every merge request is merged. The task is done.");
    await this.deps.tasks.close(task.id, {
      whenSubtasksOpen: "stay",
      whenUnshipped: "stay",
      by: "majhi",
    });
  }

  /** Reads the repo's base from its MR remote, the way every other read does (the host helper for a saved login). */
  private async fetchBase(repo: TaskRepo): Promise<string | undefined> {
    try {
      const target = await this.pushTarget(repo);
      return (await this.fetchTracking(repo.source, target, repo.base))
        ? undefined
        : `${target.remote} has no branch ${repo.base}`;
    } catch (err) {
      return errorMessage(err);
    }
  }

  // ---------------------------------------------------------------------------
  // Polling

  /** One pass over the tasks in `mr`: read their MRs, merge those the captain merges, notice merges. */
  async poll(): Promise<void> {
    // Tasks in mr, and those an owner message sent back to work while their merge requests stayed open.
    const reviewing = this.deps.store.tasks
      .idsWithStatus("review")
      .filter((id) => hasOpenMr(this.deps.tasks.get(id)));
    for (const id of [...this.deps.store.tasks.idsWithStatus("mr"), ...reviewing]) {
      if (this.busy.has(id)) continue;
      try {
        await this.refresh(id);
        const task = this.deps.tasks.get(id);
        if (hasOpenMr(task)) await this.merge(id, "poll");
      } catch (err) {
        if (err instanceof CaptainDoesNotMerge) continue;
        this.problem(id, "poll", `Could not check the merge requests (${errorMessage(err)}).`);
      }
    }
    // A task closed before its MRs were merged: tasks that wait on it are waiting for the merge.
    for (const id of this.deps.store.tasks.doneWithOpenMrs()) {
      if (this.busy.has(id)) continue;
      try {
        await this.refresh(id);
      } catch (err) {
        this.problem(id, "poll", `Could not check the merge requests (${errorMessage(err)}).`);
      }
    }
  }

  /**
   * A closed task's last MR got merged, so tasks that wait on it with `merged` can go on. Those
   * that were paused for it are told; the owner starts them.
   */
  private async mergedLate(id: string): Promise<void> {
    const { store } = this.deps;
    if (store.tasks.unmergedMrs().has(id) || store.tasks.get(id)?.status !== "done") return;
    for (const link of store.tasks.linksTo(id)) {
      const holder =
        link.type === "depends-on" && link.when !== "ready" ? store.tasks.get(link.task) : undefined;
      if (holder?.status === "paused" && waitsForOwner(holder.pausedReason)) {
        this.note(
          holder.id,
          `Every merge request of ${id} is merged now. Start ${holder.id} when you are ready.`,
        );
      }
    }
    await this.deps.tasks.statusChanged(id);
  }

  /** One command at a time per task, so the timer and a click never merge the same MR twice. */
  private async exclusive<T>(id: string, run: () => Promise<T>): Promise<T>;
  /** With `keys` (see `ShipQueue.key`), the step also waits its turn behind earlier ships into the same project and branch. */
  private async exclusive<T>(id: string, keys: readonly string[], run: () => Promise<T>): Promise<T>;
  private async exclusive<T>(
    id: string,
    a: readonly string[] | (() => Promise<T>),
    b?: () => Promise<T>,
  ): Promise<T> {
    const keys = typeof a === "function" ? [] : a;
    const run = typeof a === "function" ? a : b;
    if (run === undefined) throw new Error("exclusive needs a step to run");
    if (this.busy.has(id))
      throw new UserError(`Another merge request step is running for ${id}. Try again in a moment.`, 409);
    this.busy.add(id);
    try {
      return await this.ships.run(keys, run);
    } finally {
      this.busy.delete(id);
    }
  }
}

interface Plan {
  ctx: RepoContext;
  /** Why this repo sends nothing. */
  skip?: string;
  /** The branch its merge request goes into. */
  into?: string;
}

/** Where a repo's branches are pushed. `pushUrl` is the git account's SSH alias address, when it differs. */
interface PushTarget {
  /** The project's org: an https push uses its own token when it signed in. */
  org: string;
  remote: string;
  pushUrl: string | undefined;
  /** True when `pushUrl` is https and the computer pushes it with its saved login. */
  viaHost: boolean;
}

/** The ends of the refusals the owner can confirm past; the Ship panel looks for them. */
export const CONFIRM_NEW = "Pushing would create it there. Confirm to create it.";
export const CONFIRM_EXTRA =
  "Pushing would send them with the task. Push them yourself first, or confirm to send them too.";

type ShipResult = {
  project: string;
  into: string;
  ok: boolean;
  detail: string;
  conflicts?: string[] | undefined;
  skipped?: boolean | undefined;
  notPushed?: boolean | undefined;
};

export const HOST_LABEL: Record<MrHost, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  bitbucket: "Bitbucket",
};

/** A failed push in plain words. A refused non-fast-forward says majhi never forces. */
function pushFailure(err: unknown, remote: string, branch: string): string {
  const message = errorMessage(err);
  if (/non-fast-forward|fetch first|\[rejected\]|failed to push some refs/i.test(message)) {
    return `${remote}/${branch} has commits the local ${branch} does not have, so the push was refused. majhi never force-pushes: bring ${branch} up to date first.`;
  }
  return err instanceof PushProblem ? message : `the push failed: ${message}`;
}

const AGENT_WORKING = "Another agent of the task is working. Wait for its turn to end.";

/**
 * A task with at least one merge request still open on its host. Also a task marked done: the merge request
 * decides, so the owner can still merge it from majhi. The poll merges only tasks in mr or review.
 */
function hasOpenMr(task: Task): boolean {
  return task.repos.some((r) => r.mr?.state === "open");
}

/** How long each step of a ship took, for one line in the room when the whole of it was slow. */
export class StepClock {
  private readonly start = Date.now();
  private readonly spent = new Map<string, number>();

  async time<T>(step: string, work: Promise<T>): Promise<T> {
    const at = Date.now();
    try {
      return await work;
    } finally {
      this.spent.set(step, (this.spent.get(step) ?? 0) + Date.now() - at);
    }
  }

  /** "48 s: pushing 40 s, opening the merge request 6 s", or undefined when the whole took less than `slowMs`. */
  summary(slowMs: number, now = Date.now()): string | undefined {
    const total = now - this.start;
    if (total < slowMs) return undefined;
    const secs = (ms: number) => `${Math.round(ms / 1000)} s`;
    const parts = [...this.spent]
      .filter(([, ms]) => ms >= 1000)
      .sort((a, b) => b[1] - a[1])
      .map(([step, ms]) => `${step} ${secs(ms)}`);
    return parts.length === 0 ? secs(total) : `${secs(total)}: ${parts.join(", ")}`;
  }
}
