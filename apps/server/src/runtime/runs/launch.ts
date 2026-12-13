import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  type AgentSession,
  buildEnv,
  type RunMount,
  type RuntimeOptions,
  SKILLS_OVERLAY_DIR,
  type StdioServerSpec,
  withToolsPath,
} from "@majhi/acp";
import {
  type AccountConfig,
  type AgentFrontmatter,
  type PcAccess,
  PRIVATE,
  PRIVATE_NAME,
  type Task,
  type TeamOverride,
} from "@majhi/shared";
import type { Decisions } from "../../autopilot/decisions/api.ts";
import { DECIDE_SERVER_NAME } from "../../autopilot/decisions/service.ts";
import { lockWorktree, type RepairResult, repairWorktree, samePath } from "../../code/git/worktrees.ts";
import { combineFacts, type ProjectEnvs } from "../../code/projects/env/service.ts";
import {
  type PreparedRun,
  prepareRunConnections,
  type RunConnections,
  type RunFilesDeps,
  removeRunFiles,
} from "../../integrations/connections/run-files.ts";
import { resolvePath } from "../../platform/config/load.ts";
import type { ConfigService } from "../../platform/config/service.ts";
import { UserError } from "../../platform/errors.ts";
import { isDirectory } from "../../platform/fs.ts";
import type { AcpRuntime } from "../../platform/runtime.ts";
import type { SecretStore } from "../../platform/secrets/store.ts";
import type { Store } from "../../platform/store/index.ts";
import { homeRefusal, secretName, sessionRuntime, taskHomeOrg } from "../../team/accounts/homes.ts";
import { ADMIN_SERVER_NAME, type AdminAccess } from "../../team/admin/access.ts";
import { isBossChat } from "../../team/admin/boss.ts";
import type { AgentStore } from "../../team/agents/store.ts";
import type { SkillStore } from "../../team/skills/store.ts";
import { CONTAINERS_SERVER_NAME, type RoomAccess, type ToolServer } from "../../work/rooms/access.ts";
import { type GatedTool, gateTools, SERENA_SERVER_NAME, turnedOff } from "../../work/rooms/gating.ts";
import { blockedPaths, checkReadMount, projectsFor, type ReadPolicy } from "../../work/tasks/read-mounts.ts";
import type { ProcessLaunch } from "../processes/manager.ts";
import { gitAttribution } from "./attribution.ts";
import type { ContextBudget } from "./context.ts";
import { packageCache } from "./package-cache.ts";
import { keepSerenaOutOfGit, type SerenaLaunch, serenaServer } from "./serena.ts";
import { riskScopeOfTask, shellRisk } from "./shell-risk.ts";
import { prepareRunSkills } from "./skills.ts";
import { toolsFolder } from "./tools-folder.ts";

/** An agent file and the account it runs on, checked. */
export interface ResolvedAgent {
  fm: AgentFrontmatter;
  instructions: string;
  account: AccountConfig;
  boss: string | undefined;
}

/** Reads the agent and its account. Throws a UserError the room can show as is. */
export async function resolveAgent(
  deps: { agents: AgentStore; config: ConfigService },
  agent: string,
): Promise<ResolvedAgent> {
  const stored = await deps.agents.get(agent);
  if (stored === undefined) throw new UserError(`Agent "${agent}" does not exist.`);
  if (!stored.ok) throw new UserError(`Agent "${agent}" is invalid: ${stored.errors.join("; ")}`);
  const fm = stored.agent.frontmatter;
  const { accounts, boss } = await deps.config.sections();
  const account = accounts[fm.account];
  if (account === undefined) throw new UserError(`Account "${fm.account}" is not in majhi.yaml.`);
  if (fm.scope !== "root" && account.org !== fm.scope && account.org !== "private") {
    throw new UserError(`@${fm.id} works in "${fm.scope}" and cannot use the account of "${account.org}".`);
  }
  return { fm, instructions: stored.agent.instructions, account, boss };
}

/**
 * The agent on another account for one run: the captain's lane on the account its workspace names
 * (5.18). Only an account of the run's workspace, or a Private one, is ever used: never another
 * workspace's credentials.
 */
export function withAccount(
  agent: ResolvedAgent,
  id: string | undefined,
  accounts: Readonly<Record<string, AccountConfig>>,
  org: string | undefined,
): ResolvedAgent {
  if (id === undefined || id === agent.fm.account) return agent;
  const account = accounts[id];
  if (account === undefined) throw new UserError(`Account "${id}" is not in majhi.yaml.`);
  const workspace = org ?? PRIVATE;
  if (account.org !== workspace && account.org !== PRIVATE) {
    throw new UserError(`${id} belongs to "${account.org}" and cannot run work of "${workspace}".`, 409);
  }
  return { ...agent, account, fm: { ...agent.fm, account: id } };
}

/** The agent with the owner's model and effort for one task put in place of its own. */
export function withOverride(agent: ResolvedAgent, override: TeamOverride | undefined): ResolvedAgent {
  if (override?.model === undefined && override?.effort === undefined) return agent;
  return {
    ...agent,
    fm: {
      ...agent.fm,
      ...(override.model === undefined ? {} : { model: override.model }),
      ...(override.effort === undefined ? {} : { effort: override.effort }),
    },
  };
}

export interface LaunchDeps {
  store: Store;
  runtime: AcpRuntime;
  options: RuntimeOptions;
  secrets: SecretStore;
  config: ConfigService;
  majhiHome: string;
  /**
   * Before a session starts on a login account: its sign-in file must belong to the person the account was
   * pinned to, or this rejects (and the account becomes signed out, with the reason). Absent: no check.
   */
  guardSignIn?: ((account: string) => Promise<void>) | undefined;
  admin?: AdminAccess | undefined;
  decisions?: Decisions | undefined;
  /** majhi-room and majhi-tasks (Phase 3). */
  rooms?: RoomAccess | undefined;
  /** Serena can start in the runner container (5.9 item 6). Undefined when agents do not run in one. */
  serena?: SerenaLaunch | undefined;
  /** Where connections keep their files (5.14). Undefined: runs get no connections. */
  connectionFiles?:
    | Pick<
        RunFilesDeps,
        "connectionDir" | "browsersPath" | "oauth" | "gitToken" | "connected" | "hostServices" | "browser"
      >
    | undefined;
  /** The skills store (SPEC 5.2): each run gets read-only copies of its agent's enabled skills. */
  skills?: Pick<SkillStore, "get" | "pathOf" | "effectiveFor"> | undefined;
  /**
   * Runs happen in runner containers, where Claude Code lists a mounted `.claude/skills` itself. Without
   * it a run gets a one-line note and `majhi-skills` to look skills up.
   */
  containerRunner?: boolean | undefined;
  /**
   * Set where every session on an account shares its folder as home (MAJHI_RUNNER=sandbox): a workspace's computer
   * access, so full-access and sandboxed sessions never share an account (`homeRefusal`).
   */
  sharedHomes?: ((org: string) => Promise<PcAccess>) | undefined;
  /** The captain's agent id. The captain is the owner's own agent: its sessions have full access in every workspace. */
  captain?: (() => Promise<string | undefined>) | undefined;
  /**
   * Makes the task's folder again, with the files a task starts with, when it is gone. True when it had to. It runs
   * before anything mounts or opens the folder: a bind mount of a missing folder fails the whole start.
   */
  ensureFolder?: ((task: Task) => Promise<boolean>) | undefined;
  /** The project environments of a task (installed dependencies): mounted read-only and first on PATH. Absent: none. */
  projectEnv?: Pick<ProjectEnvs, "facts"> | undefined;
}

/** What the task's project environments add to a run or a process, or undefined when there is none ready. */
async function projectEnvironment(
  deps: { projectEnv?: Pick<ProjectEnvs, "facts"> | undefined },
  task: string,
): Promise<ReturnType<typeof combineFacts> | undefined> {
  const facts = await deps.projectEnv?.facts(task).catch(() => []);
  return facts === undefined || facts.length === 0 ? undefined : combineFacts(facts);
}

export interface Launched {
  session: AgentSession;
  task: Task;
  /** The previous session was loaded. */
  resumed: boolean;
  /** The agent worked in this task before, so a new session needs its work carried over. */
  ranBefore: boolean;
  adminToken?: string | undefined;
  decideToken?: string | undefined;
  roomTokens?: { server: ToolServer; token: string }[] | undefined;
  /** The MCP servers the session was given, by name (recorded on the run). */
  tools: string[];
  /** Things the room should hear about this start, such as a tool left out. */
  notices: string[];
  /** Lines for the room that say what the run gained, one per connection id, posted once. */
  notes: { id: string; text: string }[];
  /** Fixed model and effort asked for (undefined for `auto` and for the ACP default). */
  model?: string | undefined;
  effort?: string | undefined;
  /** What the run holds of its connections, with its own folder of their files. */
  connections?: RunConnections | undefined;
  /** The run's folder of its agent's skills, removed when the session ends, and the prompt text naming them. */
  skills?: { dir: string; note: string; items: { name: string; description: string }[] } | undefined;
}

/**
 * Opens the agent's ACP session in the task folder (SPEC 5.1): its account's home and key, the
 * fixed model and effort, majhi-admin for admin agents and majhi-decide for everyone, and the
 * previous session loaded unless it was handed off. Tokens are revoked when the start fails.
 */
export async function launch(
  deps: LaunchDeps,
  run: { task: string; agent: string; freshNext: boolean; budget?: ContextBudget | undefined },
  agent: ResolvedAgent,
): Promise<Launched> {
  const { fm, boss } = agent;
  const task = deps.store.tasks.get(run.task);
  if (task === undefined) throw new UserError(`Task ${run.task} does not exist.`);
  const folderRemade = (await deps.ensureFolder?.(task)) === true;
  await deps.guardSignIn?.(fm.account);
  const runtimeAccount = await runtimeAccountOf(deps, agent, task);
  await deps.runtime.prepareHome(runtimeAccount);

  const attribution = await gitAttribution(deps, task, run.agent);
  const model = fm.model === "auto" ? undefined : fm.model;
  const effort = fm.effort === "auto" ? undefined : fm.effort;
  const resume = run.freshNext ? undefined : deps.store.runs.lastSessionId(run.task, run.agent);
  const ranBefore = resume !== undefined || deps.store.runs.ranBefore(run.task, run.agent);
  const caller = { task: run.task, agent: run.agent };
  const worktrees = task.repos.map((r) => r.worktree ?? join(task.folder, r.project));
  // Written before gating: a run that holds a connection gets majhi-connections.
  const held = await heldConnections(deps, task, fm, "session");
  const packages = await packageCache(deps.majhiHome, task).catch(() => undefined);
  const tools = await toolsFolder(deps.majhiHome, task).catch(() => undefined);
  const environment = await projectEnvironment(deps, run.task);
  // Claude Code lists a mounted `.claude/skills` itself, so a runner container needs no prompt text for it.
  const nativeSkills = deps.containerRunner === true && agent.account.tool === "claude";
  const skills =
    deps.skills === undefined
      ? undefined
      : await prepareRunSkills(
          { store: deps.skills, majhiHome: deps.majhiHome },
          await deps.skills.effectiveFor(fm),
          nativeSkills ? { overlayTarget: join(task.folder, SKILLS_OVERLAY_DIR) } : {},
        ).catch(async (err) => {
          if (held !== undefined) await removeRunFiles(held.dir);
          throw err;
        });
  const gated = gateTools(fm, {
    boss,
    teamSize: task.team.length,
    soloLead: task.mode === "lead" && task.kind !== "chat" && task.team[0] === run.agent && !isBossChat(task),
    chat: task.kind === "chat",
    opsTask: task.kind === "ops",
    incident: task.typing?.type === "incident",
    containersOn: deps.rooms?.canRunContainers ?? false,
    serena: deps.serena !== undefined,
    hasWorktrees: worktrees.length > 0,
    holdsConnections: held !== undefined,
    skillsFind: !nativeSkills && skills !== undefined && skills.dir !== "",
  });
  const on = (name: string) => gated.includes(name as GatedTool);
  const admin = on(ADMIN_SERVER_NAME) ? deps.admin?.attach(caller, fm, boss) : undefined;
  const decide = on(DECIDE_SERVER_NAME) ? deps.decisions?.attachTool(run.task, run.agent) : undefined;
  const rooms = deps.rooms?.attach(caller, gated);
  // Scripts in this run's shell call `docker`: the shim in the runner reaches this task's containers through majhi.
  const dockerShim = on(CONTAINERS_SERVER_NAME) ? deps.rooms?.attachDocker(caller) : undefined;
  // A repo's own `playwright test` in this run gets the workspace's test browser (started when a test first connects).
  const testBrowser = deps.rooms?.attachTestBrowser(caller);
  // Every Codex session, in a runner or natively, has majhi's hook asking before each tool call (docker/codex/).
  const codexHook = agent.account.tool === "codex" ? deps.rooms?.attachCodexHook(caller) : undefined;
  const roomTokens = [
    ...(rooms?.tokens ?? []),
    ...(dockerShim === undefined ? [] : [dockerShim.entry]),
    ...(codexHook === undefined ? [] : [codexHook.entry]),
    ...(testBrowser === undefined ? [] : [testBrowser.entry]),
  ];
  // Before the mounts: they read each worktree's entry in its repo.
  const notices: string[] = await repairWorktrees(task);
  if (folderRemade) notices.push("The task folder was missing, so it was made again.");
  let serena: StdioServerSpec | undefined;
  const firstWorktree = worktrees[0];
  if (on(SERENA_SERVER_NAME) && deps.serena !== undefined && firstWorktree !== undefined) {
    // A worktree the owner removed by hand must not stop the start: the agent just has no Serena.
    if (
      await keepSerenaOutOfGit(firstWorktree).then(
        () => true,
        () => false,
      )
    ) {
      serena = serenaServer(deps.serena, firstWorktree, agent.account.tool);
    }
  }
  const mcpServers = [admin?.server, decide?.server, ...(rooms?.servers ?? []), serena].flatMap((s) =>
    s === undefined ? [] : [s],
  );
  if (held !== undefined) {
    mcpServers.push(...held.servers);
    notices.push(...held.problems);
  }
  for (const name of skills?.missing ?? []) {
    notices.push(
      `Skill ${name} is turned on for @${run.agent} but not installed, so this run does not have it.`,
    );
  }
  let session: AgentSession;
  try {
    session = await deps.runtime.startSession({
      account: runtimeAccount,
      options: deps.options,
      cwd: task.folder,
      git: attribution.git,
      task: task.id,
      mounts: [
        // Read-only checkouts first: a task repo's own .git below one stays writable.
        ...(await readMounts(deps, task, run.agent, fm.scope)),
        ...(await repoMounts(task, {
          readOnly: await readOnlyRepos(deps.config, task),
          guardRefs: true,
          warn: (line) => notices.push(line),
        })),
        ...hooksMount(attribution.hooks),
        ...(held?.mounts ?? []),
        ...(packages?.mounts ?? []),
        ...(tools?.mounts ?? []),
        ...(environment?.mounts ?? []),
        ...(skills?.mounts ?? []),
      ],
      ...(resume === undefined ? {} : { resume }),
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      ...(mcpServers.length === 0 ? {} : { mcpServers }),
      ...(held === undefined &&
      packages === undefined &&
      tools === undefined &&
      environment === undefined &&
      dockerShim === undefined &&
      codexHook === undefined &&
      testBrowser === undefined
        ? {}
        : {
            env: {
              ...tools?.settings,
              ...packages?.env,
              ...held?.env,
              ...tools?.env,
              ...environment?.env,
              ...dockerShim?.env,
              ...codexHook?.env,
              ...testBrowser?.env,
            },
          }),
      ...(run.budget === undefined || run.budget.cap <= 0
        ? {}
        : { contextCap: { tokens: run.budget.cap, compactAt: run.budget.compactAt } }),
    });
  } catch (err) {
    if (held !== undefined) await removeRunFiles(held.dir);
    if (skills !== undefined && skills.dir !== "") await removeRunFiles(skills.dir);
    if (admin !== undefined) deps.admin?.revoke(admin.token);
    if (decide !== undefined) deps.decisions?.revoke(decide.token);
    deps.rooms?.revoke(roomTokens);
    throw err;
  }
  return {
    session,
    task,
    resumed: resume !== undefined && session.sessionId === resume,
    ranBefore,
    adminToken: admin?.token,
    decideToken: decide?.token,
    roomTokens: roomTokens.length === 0 ? undefined : roomTokens,
    tools: mcpServers.map((m) => m.name),
    notices,
    notes: held?.notes ?? [],
    model,
    effort,
    ...(held === undefined
      ? {}
      : { connections: { dir: held.dir, gate: held.gate, secrets: held.secrets, uses: held.uses } }),
    ...(skills === undefined || skills.dir === ""
      ? {}
      : { skills: { dir: skills.dir, note: skills.note, items: skills.items } }),
  };
}

/** The connections this run gets, with their files written. Undefined when it gets none. */
function heldConnections(
  deps: Pick<LaunchDeps, "config" | "secrets" | "majhiHome" | "connectionFiles">,
  task: Task,
  fm: AgentFrontmatter,
  kind: "session" | "process",
): Promise<PreparedRun | undefined> {
  if (deps.connectionFiles === undefined) return Promise.resolve(undefined);
  return prepareRunConnections(
    { config: deps.config, secrets: deps.secrets, majhiHome: deps.majhiHome, ...deps.connectionFiles },
    task,
    fm,
    kind,
  );
}

/**
 * What this agent reads in every run, read-only, at the same path as on the owner's machine: the
 * registered projects it may see (a root agent all of them, an org agent its own org's), then the
 * folders the owner mentioned for it and the task's investigation repos. The task's own worktrees
 * stay read-write. Each folder is checked again, so one that moved is left out rather than failing
 * the start. The runner's mount guard is the last check.
 */
export async function readMounts(
  deps: { config: ConfigService; majhiHome: string; secrets: Pick<SecretStore, "keyFile"> },
  task: Task,
  agent: string,
  scope: string,
): Promise<RunMount[]> {
  const loaded = await deps.config.load();
  if (loaded.state.status !== "loaded") return [];
  const { hostHome } = deps.config.paths;
  const blocked = blockedPaths({
    majhiHome: deps.majhiHome,
    hostHome,
    protectedPaths: [deps.secrets.keyFile],
  });
  const { workspaces, tasksDir } = loaded.state.config;
  const sections = await deps.config.sections();
  const projects = projectsFor(
    scope,
    Object.values(sections.projects).map((p) => ({ org: p.org, path: resolvePath(p.path, hostHome) })),
  );
  const mounts: RunMount[] = [];
  const add = async (path: string, policy: ReadPolicy) => {
    const ok = await checkReadMount(path, policy).catch(() => undefined);
    if (ok !== undefined && !mounts.some((m) => m.path === ok)) mounts.push({ path: ok, readOnly: true });
  };
  // A registered project is the owner's own choice, even outside the roots: it is its own root.
  for (const p of projects) {
    await add(p.path, { roots: [p.path], projects: [], scope: "root", blocked, tasksDir });
  }
  // The main captain may read work produced by any task. Workspace lanes keep their own mounts.
  if (scope === "root") {
    await add(tasksDir, { roots: [tasksDir], projects: [], scope: "root", blocked, tasksDir });
  }
  // Mentioned folders and investigation repos must lie inside the workspace roots.
  const wanted = (task.readMounts ?? []).filter((m) => m.agent === undefined || m.agent === agent);
  for (const m of wanted) {
    await add(m.path, { roots: workspaces, projects: [], scope: "root", blocked, tasksDir });
  }
  return mounts;
}

/**
 * The task's repos of protected projects that the owner did not let agents write in for this
 * task. Their worktrees are mounted read-only in agent runs.
 */
export async function readOnlyRepos(config: ConfigService, task: Task): Promise<Set<string>> {
  const loaded = await config.load();
  if (loaded.state.status !== "loaded") return new Set();
  const projects = (await config.sections()).projects;
  return new Set(
    task.repos
      .filter((r) => projects[r.project]?.protected === true && r.writes !== true)
      .map((r) => r.project),
  );
}

/**
 * Gives each task worktree back its entry in the source repo when that entry went missing, since
 * every git command in it fails otherwise, and locks it, so no `git worktree prune` drops the entry
 * again (worktrees made before majhi locked them get their lock here). Never stops the start: what it
 * did or could not do comes back as lines for the room.
 */
export async function repairWorktrees(task: Task): Promise<string[]> {
  const lines: string[] = [];
  for (const repo of task.repos) {
    if (repo.worktree === undefined) continue;
    const result = await repairWorktree(repo.source, repo.worktree, repo.branch).catch(
      (err: unknown): RepairResult => ({
        status: "skipped",
        reason: err instanceof Error ? err.message : String(err),
      }),
    );
    if (result.status === "repaired") {
      lines.push(
        `Repaired the git link of ${repo.worktree}: its entry in ${repo.source} was missing. ` +
          "Files and uncommitted changes are as they were.",
      );
    } else if (result.status === "skipped") {
      lines.push(
        `Git does not work in ${repo.worktree}: its entry in ${repo.source} is missing, and majhi ` +
          `could not repair it (${result.reason}).`,
      );
      continue;
    }
    // A folder the owner removed by hand has nothing to protect.
    if (!(await isDirectory(repo.worktree))) continue;
    await lockWorktree(repo.source, repo.worktree, task.id).catch((err: unknown) => {
      lines.push(
        `Could not lock ${repo.worktree} in ${repo.source}, so a \`git worktree prune\` could drop its entry: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }
  return lines;
}

/** majhi's hooks folder, read-only. Every run has it: the hooks keep its git on its own branches. */
function hooksMount(hooks: string): RunMount[] {
  return [{ path: hooks, readOnly: true }];
}

/**
 * The agent's account as a session of this task needs it: the home of the task's workspace on that account
 * (`taskHomeOrg`), with its API key when it has one.
 */
async function runtimeAccountOf(
  deps: Pick<LaunchDeps, "secrets" | "majhiHome" | "containerRunner" | "sharedHomes" | "captain">,
  agent: ResolvedAgent,
  task: Pick<Task, "org" | "kind">,
) {
  const { fm, account } = agent;
  if (deps.sharedHomes !== undefined) {
    const org = task.org ?? PRIVATE;
    // The captain manages every workspace as the owner: full access wherever it runs, on the owner's account.
    const captain = fm.id === (await deps.captain?.());
    const refusal = homeRefusal({
      accountId: fm.account,
      account,
      org,
      session: captain ? "full" : await deps.sharedHomes(org),
      owner: await deps.sharedHomes(account.org),
      workspace: org === PRIVATE ? PRIVATE_NAME : org,
      captain,
    });
    if (refusal !== undefined) throw new UserError(refusal, 409);
  }
  let apiKey: string | undefined;
  if (account.auth === "api-key" && account.key !== undefined) {
    apiKey = await deps.secrets.get(secretName(account.key));
    if (apiKey === undefined)
      throw new UserError(`The API key of ${fm.account} is missing. Add the account again.`);
  }
  return sessionRuntime(
    deps.majhiHome,
    fm.account,
    account,
    taskHomeOrg(task),
    deps.containerRunner === true,
    apiKey,
  );
}

/**
 * What a background process of the agent runs with (5.15): the same account, environment and
 * mounts as its session, so a command behaves the same in the agent's shell and in majhi's.
 */
export async function processLaunch(
  deps: Pick<
    LaunchDeps,
    | "store"
    | "options"
    | "secrets"
    | "majhiHome"
    | "connectionFiles"
    | "containerRunner"
    | "sharedHomes"
    | "captain"
  > & {
    agents: AgentStore;
    config: ConfigService;
    /** The captain's lane swaps its account, as for its session (runs/manager.ts): a process uses the same one. */
    accountFor?:
      | ((task: string, agent: string) => Promise<{ account?: string; refuse?: string } | undefined>)
      | undefined;
    /** Gives a process its own `docker` token, like a session's: a test it runs may call `docker`. */
    rooms?: Pick<RoomAccess, "attachDocker" | "revoke"> | undefined;
    projectEnv?: Pick<ProjectEnvs, "facts"> | undefined;
  },
  taskId: string,
  agentId: string,
): Promise<ProcessLaunch> {
  const task = deps.store.tasks.get(taskId);
  if (task === undefined) throw new UserError(`Task ${taskId} does not exist.`);
  const swap = await deps.accountFor?.(taskId, agentId);
  if (swap?.refuse !== undefined) throw new UserError(swap.refuse, 409);
  const resolved = withAccount(
    await resolveAgent(deps, agentId),
    swap?.account,
    (await deps.config.sections()).accounts,
    task.org,
  );
  const account = await runtimeAccountOf(deps, resolved, task);
  const attribution = await gitAttribution(deps, task, agentId);
  const mounts = [
    ...(await readMounts(deps, task, agentId, resolved.fm.scope)),
    ...(await repoMounts(task, { readOnly: await readOnlyRepos(deps.config, task), guardRefs: true })),
    ...hooksMount(attribution.hooks),
  ];
  // A process gets its own copy of the connection files: it may outlive the session.
  const held = await heldConnections(deps, task, resolved.fm, "process");
  const packages = await packageCache(deps.majhiHome, task).catch(() => undefined);
  const tools = await toolsFolder(deps.majhiHome, task).catch(() => undefined);
  const environment = await projectEnvironment(deps, taskId);
  // A test the process runs may call `docker` (a repo's deploy test): the shim in the runner reaches the task's
  // own containers through majhi with this token, revoked when the process ends. Not for an agent that has
  // `-majhi-containers`, as in its session.
  const docker = turnedOff(resolved.fm.tools).has(CONTAINERS_SERVER_NAME)
    ? undefined
    : deps.rooms?.attachDocker({ task: taskId, agent: agentId });
  const cleanups = [
    ...(held === undefined ? [] : [() => removeRunFiles(held.dir)]),
    ...(docker === undefined ? [] : [async () => deps.rooms?.revoke([docker.entry])]),
  ];
  return {
    folder: task.folder,
    env: withToolsPath({
      ...tools?.settings,
      ...packages?.env,
      ...held?.env,
      ...tools?.env,
      ...environment?.env,
      ...docker?.env,
      ...buildEnv(account, deps.options.base, attribution.git),
    }),
    account,
    mounts: [
      ...mounts,
      ...(held?.mounts ?? []),
      ...(packages?.mounts ?? []),
      ...(tools?.mounts ?? []),
      ...(environment?.mounts ?? []),
    ],
    // What a command of this process would do, read the way a command of the agent's own shell is.
    risk: (command) => shellRisk(command, riskScopeOfTask(task)),
    ...(cleanups.length === 0
      ? {}
      : { cleanup: async () => void (await Promise.all(cleanups.map((c) => c()))) }),
    ...(held === undefined ? {} : { secrets: held.secrets, gate: held.gate }),
  };
}

/**
 * What a runner needs besides the task folder: each task repo's `.git`, where the worktree keeps
 * its objects and refs. `config` and `hooks` are read-only, so a run cannot plant a hook or a
 * command in the config that the owner's own git would later run on the host. A repo in `readOnly`
 * gets only its worktree, read-only. Other checkouts' entries in `worktrees` are always read-only (see
 * `worktreeMounts`). For an agent's run (`guardRefs`) the refs are read-only too, but for majhi's task
 * branches: see `guardMounts`. `warn` hears when the run's own entry could not be found.
 */
export async function repoMounts(
  task: Task,
  options: { readOnly?: ReadonlySet<string>; guardRefs?: boolean; warn?: (line: string) => void } = {},
): Promise<RunMount[]> {
  const readOnly = options.readOnly ?? new Set<string>();
  const mounts: RunMount[] = [];
  for (const repo of task.repos) {
    if (repo.worktree === undefined) continue;
    // A protected project agents may not write in: its worktree is read-only, and its .git is not
    // mounted writable, so no commit or ref can be made there.
    if (readOnly.has(repo.project)) {
      mounts.push({ path: repo.worktree, readOnly: true });
      continue;
    }
    const gitDir = join(repo.source, ".git");
    if (!(await isDirectory(gitDir))) continue;
    // A read-only mount needs the folder to exist, or the run could create it and add hooks.
    await mkdir(join(gitDir, "hooks"), { recursive: true });
    mounts.push(
      { path: gitDir },
      { path: join(gitDir, "config"), readOnly: true },
      { path: join(gitDir, "hooks"), readOnly: true },
    );
    mounts.push(...(await worktreeMounts(gitDir, repo.worktree, options.warn)));
    if (options.guardRefs === true)
      mounts.push(...(await guardMounts(gitDir, repo.branch, repo.createdBranch)));
  }
  return mounts;
}

/**
 * `worktrees` read-only, but the run's own entry. A run (or the task terminal) sees only its own
 * worktree, so a `git worktree prune` there would delete the entry of every other checkout (the
 * owner's, other tasks'), and with it their HEAD and index. The own entry is matched by inode, so a
 * symlinked or oddly written path still finds it; when it cannot be found the folder stays read-only
 * all the same and `warn` says so.
 */
async function worktreeMounts(
  gitDir: string,
  worktree: string,
  warn: ((line: string) => void) | undefined,
): Promise<RunMount[]> {
  const entries = join(gitDir, "worktrees");
  await mkdir(entries, { recursive: true });
  const mounts: RunMount[] = [{ path: entries, readOnly: true }];
  const own = await worktreeEntry(worktree);
  if (own !== undefined && (await samePath(dirname(own), entries))) {
    mounts.push({ path: join(entries, basename(own)) });
  } else if (await isDirectory(worktree)) {
    warn?.(
      `Could not find the git entry of ${worktree} in ${entries}, so its .git/worktrees stays read-only ` +
        "and git commands there may fail.",
    );
  }
  return mounts;
}

/**
 * The refs a run may not write in the shared git folder, read-only: `refs/heads`, `refs/remotes` and
 * `refs/tags`, but the folder of the task's own branch (`refs/heads/feat` for `feat/acm-1-login`,
 * `refs/heads/task` for an older `task/acm-1-login`). majhi's hooks refuse every other ref change git
 * makes in a transaction, but git writes the branch of a `git branch -C` (copy) without one, so the
 * hooks never see it; a read-only folder refuses it, and a hand-written ref file too. A packed ref
 * changes as a new loose file, so it is covered the same way. A repo whose working branch the owner
 * named keeps only the hooks for its refs: that branch must stay writable.
 */
export async function guardMounts(
  gitDir: string,
  branch: string,
  createdBranch: boolean,
): Promise<RunMount[]> {
  if (!createdBranch && !branch.startsWith("task/")) return [];
  const folder = dirname(branch);
  if (folder === ".") return [];
  const refs = join(gitDir, "refs");
  const own = join(refs, "heads", folder);
  for (const dir of [own, join(refs, "remotes"), join(refs, "tags")]) {
    await mkdir(dir, { recursive: true });
  }
  // `git pack-refs --prune` (run by `git gc --auto` on the host) removes empty ref folders, and the
  // run's writable mount (the branch's own folder, such as `refs/heads/feat`) would go with it. Git skips
  // dot-files when it reads loose refs and prunes only empty folders, so this file keeps the folder alive.
  await writeFile(join(own, ".keep"), "");
  return [
    { path: join(refs, "heads"), readOnly: true },
    { path: own },
    { path: join(refs, "remotes"), readOnly: true },
    { path: join(refs, "tags"), readOnly: true },
  ];
}

/** The worktree's own entry in the repo's git folder, from its `.git` file. Undefined when unreadable. */
async function worktreeEntry(worktree: string): Promise<string | undefined> {
  const text = await readFile(join(worktree, ".git"), "utf8").catch(() => undefined);
  const path = /^gitdir: (.+)$/m.exec(text ?? "")?.[1]?.trim();
  if (path === undefined || path === "") return undefined;
  return isAbsolute(path) ? path : resolve(worktree, path);
}
