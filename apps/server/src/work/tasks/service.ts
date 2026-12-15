import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  type AccountView,
  type AgentFrontmatter,
  type Attachment,
  AUTO,
  actorOfName,
  BRANCH_TYPE_OF,
  type BranchType,
  CAPTAIN,
  CHAT_BRIEF,
  type CoordinationMode,
  canWorkIn,
  caseOf,
  chatTitleFrom,
  connectionType,
  DEFAULT_CHAT_TITLES,
  didWords,
  didWordsInline,
  fieldsFit,
  type GateOrigin,
  type HandoffFailed,
  handoffFailedFacts,
  type IdeaReason,
  isOwnerChat,
  LOCAL_TASK_PREFIX,
  lifecycle,
  type MergeChecks,
  madeByOwner,
  mayRetype,
  mergeCanBeOverridden,
  nameFromTitle,
  OWNER,
  OWNER_HANDLE,
  type ParsedTask,
  type PendingNotice,
  type PendingShip,
  type PlanMember,
  PRIVATE,
  type ProcessInfo,
  parseMentions,
  parsePathMentions,
  parseTaskText,
  priorityRank,
  type ReadMount,
  type RoomItem,
  type RoomSearchHit,
  reviewBeforeOwner,
  type ShipOption,
  type ShipOptions,
  type StoredOrigin,
  shipWords,
  TASK_TYPE_OF_BRANCH,
  TASK_TYPES,
  type Task,
  type TaskFieldsInput,
  type TaskId,
  type TaskKind,
  type TaskLink,
  TaskNameSchema,
  type TaskPriority,
  type TaskRepo,
  type TaskSummary,
  type TaskType,
  type TaskTyping,
  type TeamOverride,
  type TeamPlan,
  type TypeBy,
  taskLabel,
  taskNameOf,
  WORKERS_MAX,
} from "@majhi/shared";
import { accountsOf } from "../../autopilot/autonomy/spend.ts";
import type { Decisions } from "../../autopilot/decisions/api.ts";
import { repoDiff } from "../../code/git/diff.ts";
import { git, localBranchExists, remoteBranchExists, remoteOf, uncommitted } from "../../code/git/git.ts";
import {
  localBranches,
  type MergeMethod,
  type MergeOutcome,
  mergeBlocker,
  mergeBranch,
  remoteBranches,
} from "../../code/git/merge.ts";
import { cleanOutgoing, trackingRefOf } from "../../code/git/outgoing.ts";
import { commitsSinceStart } from "../../code/git/since-start.ts";
import { restoreKept } from "../../code/mrs/free.ts";
import {
  baseExists,
  type BranchFetch,
  catchUpFromRemote,
  createWorktree,
  dirtyWorktrees,
  removeWorktree,
  restack,
  WorktreeProblem,
} from "../../code/git/worktrees.ts";
import { orgKeys } from "../../code/git-hosts/accounts/keys.ts";
import { mrRemoteName } from "../../code/mrs/remote.ts";
import type { ProjectInfo, ProjectService } from "../../code/projects/service.ts";
import { runConnections } from "../../integrations/connections/access.ts";
import { useLine } from "../../integrations/connections/plan.ts";
import type { MemoryService } from "../../knowledge/memory/service.ts";
import type { TaskScopes } from "../../knowledge/memory/wiring.ts";
import { pendingNotices, type Subject } from "../../messaging/notifications/alerts/attention.ts";
import { auditActor, auditDetail, logShip } from "../../platform/audit.ts";
import { connectionScopes } from "../../platform/config/sections.ts";
import type { ConfigService } from "../../platform/config/service.ts";
import { errorMessage, UserError } from "../../platform/errors.ts";
import type { EventHub } from "../../platform/events/hub.ts";
import { isBelow, isDirectory, writeFileAtomic } from "../../platform/fs.ts";
import type { Store } from "../../platform/store/index.ts";
import type { ProcessManager } from "../../runtime/processes/manager.ts";
import { endItemId, supersededBy } from "../../runtime/processes/notices.ts";
import { attributionOf } from "../../runtime/runs/attribution.ts";
import { commitAll, commitBy, DEFAULT_IDENTITY } from "../../runtime/runs/checkpoint.ts";
import type { RunManager } from "../../runtime/runs/manager.ts";
import type { TerminalManager } from "../../runtime/terminal/manager.ts";
import { taskTerminalKey } from "../../runtime/terminal/task-terminal.ts";
import type { UsageRepo } from "../../spend/usage/repo.ts";
import type { AccountService } from "../../team/accounts/service.ts";
import { isBossChat } from "../../team/admin/boss.ts";
import type { AgentStore } from "../../team/agents/store.ts";
import { type FileHit, FileIndex } from "../rooms/feed/files.ts";
import type { RoomService } from "../rooms/feed/service.ts";
import {
  type AttachSource,
  openChecked,
  planAttachments,
  resolveTaskFile,
  takePlanned,
} from "../uploads/attach.ts";
import type { UploadStore } from "../uploads/store.ts";
import { pickDefaultAgent, roleIn } from "./agents.ts";
import {
  branchName,
  carriesTaskId,
  freeBranchesTogether,
  inferBranchType,
  mergeMessage,
  readRepoStyle,
  styleOptions,
  taskBranchType,
  titleFor,
  typeOfBranch,
} from "./branch-naming.ts";
import {
  type BriefAgent,
  type BriefConnection,
  type CommitGuide,
  renderPointer,
  renderTaskMd,
} from "./brief.ts";
import { OwnerCards } from "./cards.ts";
import { isClientFacing } from "./client-facing.ts";
import { type DownAccount, downText, hasRoomForWorker } from "./crew.ts";
import { Crew } from "./crew-run.ts";
import { deleteAfterShip, deleteRefusal } from "./delete-after.ts";
import { type Admission, admit, admitRunning, type GateLimits, preemptionVictim } from "./gate.ts";
import { handoverNote } from "./handover.ts";
import { holdViewOf } from "./hold-view.ts";
import {
  type ApplyOptions,
  assertedReading,
  holdFromRunReason,
  type Outcome,
  pausedReasonOf,
  TaskLifecycle,
  wasRefused,
} from "./lifecycle/apply.ts";
import type { EffectContext } from "./lifecycle/types.ts";
import { fetchLinks, type LinkOptions } from "./links.ts";
import { MergeRefused } from "./merge-refused.ts";
import { Orchestrator } from "./orchestrator.ts";
import { type PickedRepo, withPickedRepos } from "./picked-repos.ts";
import { TaskPlanner } from "./planner.ts";
import type { Footprint } from "./planning.ts";
import { TaskPlans } from "./plans.ts";
import { originFor, type Provenance } from "./provenance.ts";
import { blockedPaths, checkReadMount, projectsFor, type ReadPolicy, ReadRefused } from "./read-mounts.ts";
import {
  childrenWaitOnParent,
  describeCycle,
  findCycle,
  NO_RELATED,
  type Related,
  type RelatedTask,
} from "./relations.ts";
import {
  heldResult,
  holdProtected,
  type ShipPlan,
  type ShipTargets,
  shipPlan,
  skippedResult,
  targetRefusal,
} from "./ship-plan.ts";
import { unshippedText, unshippedWork } from "./shipped.ts";
import { claimTaskFolder, nameSlug, removableFolder, scopeSlug } from "./task-folder.ts";
import { type TeamFacts, wakeFacts } from "./team-facts.ts";
import { TeamFactsSource } from "./team-facts-source.ts";
import { chooseType, guessType, typeQuestion } from "./typing.ts";

/**
 * The merge rule (nothing merges unless the hand-off checks are green for the exact commit). Required,
 * so no way to build the task service leaves a merge unchecked.
 */
export interface MergeGatePort {
  checks(task: Task, repos: readonly TaskRepo[]): Promise<MergeChecks>;
}

export interface TaskDeps {
  mergeGate: MergeGatePort;
  /** The wiki lines for a task's project, for TASK.md. Absent: none. */
  wikiNotes?: (task: Task) => Promise<string[]>;
  /** The line TASK.md says per project whose environment is ready, by project id. Absent: none. */
  environmentLines?: (task: Task) => Promise<Record<string, string>>;
  /** The owner resumed a task that a budget paused: budget alerts so far no longer hold it. */
  onOwnerResumedLimit?: (task: string) => void;
  /** The owner resumed a paused task by hand: autonomous mode's pause no longer holds it (PRV-74). */
  onOwnerResumed?: (task: string) => void;
  /** The captain answered a card of this task (the loop guard counts it). Never awaited. */
  onCaptainAnswer?: (task: string) => void;
  /**
   * The owner answered the ask card of a case. A case has no agent to message, so the captain's lane is woken with
   * the answer instead. True when the task is a case and the answer was taken.
   */
  onCaseAnswer?: (task: string, item: string, said: string, pick: Record<string, string>) => Promise<boolean>;
  /** A helper in a case has nothing left to do and nothing waits for it: it has reported, and the captain is woken. */
  onCaseIdle?: (task: string, stopped?: string) => Promise<void>;
  /** Files no agent may read, like the secrets key. majhi's home and `~/.ssh` are always protected. */
  protectedPaths?: string[];
  store: Store;
  config: ConfigService;
  projects: ProjectService;
  agents: AgentStore;
  accounts: AccountService;
  uploads: UploadStore;
  runs: RunManager;
  room: RoomService;
  events: EventHub;
  links?: LinkOptions;
  files?: FileIndex;
  now?: () => Date;
  /** Asks the host helper to load the owner's SSH keys again. Absent without a helper. */
  reloadKeys?: () => Promise<boolean>;
  /**
   * Reads a project's remote branch into its tracking ref the way a push reaches the remote (`MrService.readBranch`),
   * so an https remote only the computer's saved login opens is read too. False: no such branch. Throws when it
   * could not be read. Absent (tests): majhi's own git fetches.
   */
  readBranch?: (input: { project: string; source: string; remote: string; branch: string }) => Promise<boolean>;
  /** Picks the default team of a new task (Phase 3). Absent: the rules' single agent. */
  decisions?: Decisions;
  /** Background processes (5.15): stopped with the task, and they keep it running while agents wait. */
  processes?: ProcessManager;
  /** What agents started themselves from inside the task's folder: stopped when it stops running (5.15, 5.5a). */
  leftovers?: { settle(id: string, ending?: boolean): Promise<unknown> };
  /**
   * Previews and services (PRV-53): they stop while the task does not run (review, paused) and
   * start again when it runs. The project's volumes stay with the project.
   */
  containers?: {
    taskPaused(id: string, options?: { keepUnsaved?: boolean }): Promise<{ kept: string[] }>;
    taskRunning(id: string): Promise<{
      started: string[];
      failed: string[];
      queued?: { place: number; holder: string };
    }>;
    taskEnded(id: string): Promise<void>;
  };
  /**
   * Task folders (the worktree budget, SPEC 5.17): called when a task closes (`ended` is its id, and a
   * merged task's folder goes now) and when one starts running, so the count of folders stays under the limit.
   */
  tidyFolders?: (ended: string | undefined) => Promise<void>;
  /** The task's terminal (5.15) is killed when the task is stopped, closed or removed. */
  terminals?: TerminalManager;
  /** Facts recalled into TASK.md when a task starts (Phase 5). */
  memory?: MemoryService;
  memoryScopes?: TaskScopes;
  /** What the captain's chats start every turn with (`captain/context.ts`). */
  turnContext?: (task: Task) => Promise<string | undefined>;
  /** An agent finished a turn in a chat: names it, and so on. Never awaited. */
  onChatTurn?: (id: string) => void;
  /** A task became done (Phase 5): the Housekeeper reads its room, and a promotion that did not merge is released. */
  onDone?: (task: Task) => void | Promise<void>;
  /** The captain side opened or started a task (not the owner, not a subtask): the workspace thread gets a pointer line. */
  onOpened?: (task: Task) => void;
  /** A task is about to be removed (Phase 5): its worktrees and branch are still there. */
  onRemoving?: (task: Task) => Promise<void>;
  /**
   * A task changed status or was removed: what waited on it is read again (a card of a task that is done or gone
   * is closed, and a plan step for it is dropped). Never awaited, never throws.
   */
  onSettled?: () => void;
  /** Throws when the task may not be closed or removed now: autonomous mode's chat while the mode is not off. */
  guardRemoval?: (task: Task, action: "close" | "remove") => void;
  /** The agents finished and the task reached review: a ship waiting for the lead may run now. */
  onReview?: (id: string) => Promise<void>;
  /** majhi merged a task's branch into `into` of `project`. Never awaited. */
  onMerged?: (merge: { task: string; project: string; into: string }) => void | Promise<void>;
  /** Why this computer is busy now, or undefined when it is calm: the lead's team facts say so. */
  machineBusy?: () => string | undefined;
  /** Token totals per agent, for what each plan version cost. */
  usage?: UsageRepo;
  /** Resolves when every queued usage row is written. */
  flushUsage?: () => Promise<void>;
}

export interface CreateInput {
  text: string;
  /** The repos the task changes, picked on purpose. Names in the text attach nothing. */
  repos?: readonly PickedRepo[] | undefined;
  /** The owner asked: only then may a protected project join, and agents write in it. */
  byOwner?: boolean | undefined;
  /** A separate short title: it becomes the first line, and `text` the description. */
  title?: string | undefined;
  kind?: TaskKind | undefined;
  /** The type its new branch starts with. Default: follows the task's type. */
  branchType?: BranchType | undefined;
  /** What the work is and who said so. Absent: majhi reads it from the text and source (and asks Laya when unsure). */
  typing?: TaskTyping | undefined;
  /** Where the task came from. Every creator says (see `Provenance`). */
  provenance: Provenance;
  /** Who is making it, for the gate (`admit`). Every creator says; there is no default. */
  gate: GateOrigin;
  /**
   * What the task is called: 2 to 4 words, at most 32 characters. Absent: the first four meaningful words
   * of the title. The captain and agents must give one (the command refuses a create without).
   */
  name?: string | undefined;
  /** An investigation: the named repos are mounted read-only, with no branch, worktree or Ship. */
  readOnly?: boolean | undefined;
  agent?: string | undefined;
  /** The org of a task with no project, like a chat with an org's agent. Projects in the text win. */
  org?: string | undefined;
  /** The whole team, lead first. */
  team?: string[] | undefined;
  mode?: CoordinationMode | undefined;
  /** Upload ids, or paths of files in the `from` task's folder. */
  attachments: string[];
  /** The task of the agent that asked. Only it lets `attachments` hold paths. */
  from?: string | undefined;
  start: boolean;
  /** Makes the new task a child of this one. */
  parent?: string | undefined;
  /** The new task waits for these. */
  dependsOn?: string[] | undefined;
  /** Makes the new task a fix task of this one: a `follow-up` link to it. */
  followUpOf?: string | undefined;
  /** For the captain's origin: false when the owner did not ask for this task, so it is the captain's own idea. */
  ownerAsked?: boolean | undefined;
  /** Kept from the captain from the start: filed as an idea, and only the owner starts it. */
  heldByOwner?: boolean | undefined;
  /** When those count as met. Default `merged`. */
  dependsWhen?: "merged" | "ready" | undefined;
  /** Connection ids its root agents get beyond the task's org's. */
  connections?: string[] | undefined;
  /**
   * The id of a chat to turn into this task instead of making a new one: it keeps its id, folder, room
   * and team, and gains the repos, type and lifecycle. Only an ordinary chat with an agent can be
   * promoted, and it cannot also be a child, wait for others or follow up another task.
   */
  promote?: string | undefined;
  /** Urgent, high, normal or low. Absent: normal. An agent or a scan may only give normal or low. */
  priority?: TaskPriority | undefined;
}

/** What the room says when a message cannot restart a task whose merge request is open. */
const mrNotRestarted = (task: string, agent: string): string =>
  `${task} has a merge request open, so the message to @${agent} was not delivered and the task did not restart. Close the merge request, then send the task back.`;

/** How long a running task may have nothing behind it before it is settled as stale. */
const STALE_RUNNING_MS = 2 * 60_000;

/** An agent ended its turn to wait for a process of its own, which is still running. */
const isWaitedOn = (p: ProcessInfo): boolean => p.wait && p.status === "running";

/** Creating, starting, stopping and removing tasks, and the owner's messages to a task's agent. */
export class TaskService {
  private readonly files: FileIndex;
  private readonly now: () => Date;
  /** `wait` processes the room was told the task waits for, so it is said once. */
  private readonly waitNoted = new Set<string>();
  /** Running tasks with nothing behind the flag, and since when (`settleStalled`). */
  private readonly stalledSince = new Map<string, number>();
  /** Tasks inside `start` (worktrees, memory) that have no run yet, and the ones the owner stopped there. */
  private readonly starting = new Set<string>();
  /** Tasks the room was told wait for a free place, so it is said once. */
  private readonly lineNoted = new Set<string>();
  /** Who asked for a resume that waits in line, so the line lifts the hold as that one may. */
  private readonly resumeBy = new Map<string, string>();
  private readonly startStopped = new Set<string>();
  /** Lead orchestration: the check before a waiting task starts, and the lead's side of a parent. */
  private readonly orchestrator: Orchestrator;
  private readonly planner: TaskPlanner;
  private readonly teamFacts: TeamFactsSource;
  private readonly plans: TaskPlans;
  /** Lead and workers: the plan's steps, who runs them, and what happens when an agent is down. */
  readonly crew: Crew;
  /** The facts block each (task, agent) got last, so a wake prompt only repeats them when they changed. */
  private readonly chatRecallSeen = new Map<string, string>();
  private readonly wakeSeen = new Map<string, string>();
  /** The last facts read per task, for the team it had then: a status change rewrites TASK.md without new git diffs. */
  private readonly lastFacts = new Map<string, { team: string; facts: TeamFacts }>();
  /** The review and paused cards majhi posts in a task's room. */
  readonly cards: OwnerCards;
  /** The one way a task's status or hold changes. */
  private readonly lifecycle: TaskLifecycle;

  constructor(private readonly deps: TaskDeps) {
    this.files =
      deps.files ??
      new FileIndex(undefined, undefined, async () =>
        (await deps.projects.list()).map((p) => ({ id: p.id, path: p.path })),
      );
    this.now = deps.now ?? (() => new Date());
    this.cards = new OwnerCards({
      store: deps.store,
      room: deps.room,
      now: this.now,
      captain: () => deps.config.knownBoss(),
    });
    this.lifecycle = new TaskLifecycle({
      rows: deps.store.lifecycle,
      now: this.now,
      unmetDeps: (id) => deps.store.tasks.unmetDependencies(id),
      blockers: (id) => deps.store.tasks.heldBy(id),
      hasLiveRun: (id) => deps.runs.working(id).length > 0,
      runner: { run: (id, effect, ctx, states) => this.runEffect(id, effect, ctx, states) },
    });
    this.planner = new TaskPlanner({
      store: deps.store,
      agents: deps.agents,
      accounts: deps.accounts,
      now: this.now,
    });
    this.teamFacts = new TeamFactsSource({
      store: deps.store,
      agents: deps.agents,
      accounts: deps.accounts,
      config: deps.config,
      planner: this.planner,
      now: this.now,
      costs: (task) => this.plans.costs(task),
      busy: deps.machineBusy,
    });
    this.plans = new TaskPlans({
      store: deps.store,
      room: deps.room,
      usage: deps.usage,
      flushUsage: deps.flushUsage,
      team: (task) => this.planTeam(task),
      now: this.now,
    });
    this.crew = new Crew({
      store: deps.store,
      room: deps.room,
      runs: deps.runs,
      plans: this.plans,
      host: {
        addToTeam: (id, agent, options) => this.addToTeam(id, agent, options),
        pauseForOwner: (id, text) => this.pauseForOwner(id, text, "loop"),
        pauseDown: (id, down) => this.holdDown(id, down),
        hands: (task) => this.teamFacts.hands(task),
        reviewers: (task) => this.teamFacts.reviewers(task),
        cheapestModel: (agent) => this.teamFacts.cheapestModel(agent),
        setModel: async (task, agent, model) => {
          await this.setOverride({ task, agent, model });
        },
      },
    });
    this.orchestrator = new Orchestrator({
      store: deps.store,
      room: deps.room,
      runs: deps.runs,
      planner: this.planner,
      host: {
        start: (id) => this.startWaiting(id),
        noRoom: (id) => this.noRoom(id),
        swap: (id, agent, replacement) => this.swapInTeam(id, agent, replacement),
        linksChanged: (ids) => this.linksChanged(ids),
      },
    });
  }

  /** `only`: just these tasks, in the order the list gives (a screen that heard they changed). */
  /**
   * The agents the board shows as working: those in a turn, and those that ended their turn to wait for a
   * process of their own that majhi wakes them for. Neither is the owner's turn.
   */
  private workingOf(id: string): string[] {
    const inTurn = this.deps.runs.working(id);
    const waiting = (this.deps.processes?.list(id) ?? []).filter(isWaitedOn).map((p) => p.agent);
    return [...new Set([...inTurn, ...waiting])];
  }

  /**
   * What "update when idle" waits for: agents in a turn (`RunManager.turnsInFlight`) and the processes agents wait
   * on, the same two things `workingOf` shows on the board. A task's `running` flag counts for nothing.
   */
  workInFlight(): number {
    const waiting = (this.deps.processes?.listAll() ?? []).filter(isWaitedOn).length;
    return this.deps.runs.turnsInFlight() + waiting;
  }

  /**
   * A task that runs while no agent is in a turn or queued, none waits on a process or the owner, and no subtask
   * moves has nothing behind its flag. When it stays so for `STALE_RUNNING_MS` it is paused with one line, like a
   * task a restart could not bring back, so nothing waits for it. `quiet` is the idle watch's own look.
   */
  settleStalled(quiet: (id: string) => boolean): void {
    const now = this.now().getTime();
    const seen = new Set<string>();
    for (const { id, status } of this.deps.store.tasks.list(false)) {
      // A task inside `start` (worktrees, memory) has no run yet: it is starting, not stale.
      if (status !== "running" || this.starting.has(id) || this.workingOf(id).length > 0 || !quiet(id))
        continue;
      seen.add(id);
      const since = this.stalledSince.get(id) ?? now;
      this.stalledSince.set(id, since);
      if (now - since < STALE_RUNNING_MS) continue;
      this.stalledSince.delete(id);
      void this.settleStale(id).catch((err: unknown) =>
        this.warn(id as TaskId, `Could not settle it: ${errorMessage(err)}`),
      );
    }
    for (const id of [...this.stalledSince.keys()]) if (!seen.has(id)) this.stalledSince.delete(id);
  }

  private async settleStale(id: string): Promise<void> {
    const line = "Nothing was working on this and no run was alive, so it paused. Resume to continue.";
    this.note(id as TaskId, line);
    await this.lostByRestart(id, line);
  }

  list(includeDone: boolean, only?: readonly string[]): TaskSummary[] {
    const rows = this.deps.store.tasks.list(includeDone, only);
    const waiting = this.deps.store.room.tasksWaitingOnOwner();
    return rows.map((t) => {
      // Only a paused task has a hold the board draws, so only those cost a read of the lifecycle.
      const hold = t.status === "paused" ? this.lifecycle.state(t.id)?.hold : undefined;
      return {
        ...t,
        working: this.workingOf(t.id),
        ...(t.status !== "done" && waiting.has(t.id) ? { asking: true } : {}),
        ...(hold === undefined ? {} : { hold: holdViewOf(hold) }),
      };
    });
  }

  /** What waits for the owner in open tasks and chats, oldest first (`notify.pending`). */
  pendingForOwner(): PendingNotice[] {
    const open = new Map<string, Subject | undefined>();
    const subject = (id: string): Subject | undefined => {
      if (!open.has(id)) {
        const task = this.deps.store.tasks.get(id);
        open.set(
          id,
          task === undefined || task.status === "done"
            ? undefined
            : { id: task.id, title: task.title, chat: isOwnerChat(task) },
        );
      }
      return open.get(id);
    };
    return pendingNotices(this.deps.store.room.waitingOnOwner(), subject);
  }

  /** What the task has changed per project, or names in its description (the repo rule reads it). */
  footprints(task: Task): Promise<Footprint[]> {
    return this.planner.footprints(task);
  }

  get(id: string): Task {
    const task = this.deps.store.tasks.get(id);
    if (task === undefined) throw new UserError(`Task ${id} does not exist.`, 404);
    return task;
  }

  /** The room socket's first message, or undefined when the task does not exist. */
  snapshot(id: string) {
    const task = this.deps.store.tasks.get(id);
    return task === undefined ? undefined : this.deps.room.snapshot(task);
  }

  // ---------------------------------------------------------------------------
  // Create

  async create(given: CreateInput): Promise<Task> {
    if (given.byOwner !== true && (given.parent !== undefined || given.followUpOf !== undefined)) {
      throw new UserError(
        "Keep related work in the current task and its plan. Only the owner creates child or follow-up tasks.",
        409,
      );
    }
    const promoting = given.promote === undefined ? undefined : this.promotableChat(given);
    // A separate title becomes the first line, so the parser and the brief see one text as usual.
    const titled = given.title === undefined ? given : { ...given, text: `${given.title}\n\n${given.text}` };
    // The chat's own agent leads the task it becomes: nobody else is picked.
    const input: CreateInput =
      promoting === undefined
        ? titled
        : { ...titled, team: promoting.team, mode: promoting.mode, agent: undefined };
    const { store, config, uploads } = this.deps;
    const loaded = await config.load();
    if (loaded.state.status !== "loaded") throw new UserError("Pick workspace roots first.", 409);
    const tasksDir = loaded.state.config.tasksDir;
    const sections = await config.sections();
    const projects = await this.deps.projects.infos();
    const stored = await this.deps.agents.list();
    const agents = stored.flatMap((a) => (a.ok ? [a.agent.frontmatter] : []));

    // Only the repos picked on purpose join the task. Names in the text attach nothing.
    const picks = withPickedRepos(
      input.text,
      parseTaskText(input.text, {
        projects: projects.map((p) => ({
          id: p.id,
          org: p.org,
          aliases: p.aliases,
        })),
        agents: agents.map((a) => ({ id: a.id })),
      }),
      input.repos,
      projects,
      input.byOwner === true,
    );
    const parsed = picks.parsed;
    const orgs = new Set(parsed.repos.map((r) => projects.find((p) => p.id === r.project)?.org));
    if (orgs.size > 1) {
      throw new UserError(
        `${parsed.warnings.find((w) => w.startsWith("Repos from")) ?? "Repos from more than one workspace"}. Make one task per workspace.`,
      );
    }
    // An investigation reads the repos it names. It gets no branch, no worktree, no Changes and no Ship.
    // An incident made with repos the owner passed is code work in them, whatever the words read like.
    const incidentInRepos =
      input.typing?.type === "incident" && input.readOnly !== true && parsed.repos.length > 0;
    const kind =
      input.kind ??
      (input.readOnly === true && parsed.kind === "code"
        ? "ops"
        : incidentInRepos && parsed.kind === "ops"
          ? "code"
          : parsed.kind);
    const investigation = input.readOnly === true || kind === "ops";
    // Every repo listed was protected and left out: nothing is left to make the task about.
    if (!investigation && parsed.repos.length === 0 && picks.refused.length > 0) {
      throw new UserError(
        `${picks.refused.join(", ")} ${picks.refused.length === 1 ? "is" : "are"} protected: only the owner can add ${picks.refused.length === 1 ? "it" : "them"} to a task.`,
        409,
      );
    }
    if (kind === "code" && parsed.repos.length === 0) {
      throw new UserError("A code task needs a project. Pick the repos it changes, or change the kind.");
    }
    if (promoting !== undefined && kind === "chat") {
      throw new UserError(
        "This chat has no work to turn into a task yet. Pick the repos the work changes, or set readOnly for an investigation. Until then, keep talking here.",
        409,
      );
    }
    const dependsOn = [...new Set(input.dependsOn ?? [])];
    const others = [
      ...dependsOn,
      ...[input.parent, input.followUpOf].flatMap((t) => (t === undefined ? [] : [t])),
    ];
    for (const other of others) {
      if (store.tasks.get(other) === undefined) throw new UserError(`Task ${other} does not exist.`, 404);
    }
    const parentTask = input.parent === undefined ? undefined : store.tasks.get(input.parent);
    const followedTask = input.followUpOf === undefined ? undefined : store.tasks.get(input.followUpOf);
    // A child with no repos of its own belongs to its parent's org, a fix task to its ops task's.
    const org =
      parsed.org ??
      (parsed.repos.length === 0 ? (input.org ?? parentTask?.org ?? followedTask?.org) : undefined);
    if (org !== undefined && sections.orgs[org] === undefined) {
      throw new UserError(`Org "${org}" does not exist any more. Update the project first.`, 409);
    }
    const name = this.nameFor(input.name, parsed.title);
    if (
      input.priority !== undefined &&
      !mayRaise(input.gate) &&
      priorityRank(input.priority) < priorityRank("normal")
    ) {
      throw new UserError(
        "Only the owner or the captain sets a task urgent or high. Leave priority out, or use low.",
        409,
      );
    }
    // The one gate: chats are conversations, not tasks of the gate, and a promoted chat is the owner's own.
    const admission =
      promoting !== undefined || kind === "chat"
        ? undefined
        : await this.admission(input.gate, org ?? PRIVATE, input.start, input.ownerAsked);
    const idea: IdeaReason | undefined =
      input.heldByOwner === true
        ? "held-by-owner"
        : admission?.kind === "idea"
          ? admission.reason
          : undefined;
    const wantsStart = input.start && idea === undefined;
    const connections = [...new Set(input.connections ?? [])];
    for (const id of connections) {
      const named = Object.values(connectionScopes(sections)).find((o) => o.connections?.[id] !== undefined);
      if (named === undefined) throw new UserError(`There is no connection ${id}.`, 404);
      // A service on this computer is the owner's grant alone: an agent never names one for a task.
      if (named.connections?.[id]?.type === "host" && input.byOwner !== true) {
        throw new UserError(
          `Only the owner lets a task reach ${id}, a service on this computer. Ask the owner to create the task.`,
          409,
        );
      }
    }

    const asked = this.askedTeam({ input, parsed, agents, org });
    if (asked !== undefined && asked.length > WORKERS_MAX + 1)
      throw new UserError(`A task has its lead and at most ${WORKERS_MAX} workers.`, 409);
    const views = asked === undefined ? await this.deps.accounts.list() : [];
    const accountStatus = new Map(views.map((v) => [v.id, v.status]));
    const held = asked === undefined ? await this.heldAccounts(views) : undefined;
    const agent = asked?.[0] ?? pickDefaultAgent({ agents, org, boss: sections.boss, accountStatus, held });
    if (agent === undefined && wantsStart) {
      throw new UserError(
        org === undefined
          ? "No agent can run a task without an org. Create the captain on the Agents page."
          : `No agent can work in "${org}". Create one on the Agents page.`,
        409,
      );
    }
    const planned = await planAttachments(uploads, input.attachments, this.attachSource(input.from), { org });

    // Before anything is made: a task never points into another workspace.
    const origin = originFor(input.provenance, { org, parent: input.parent });
    const key =
      org === undefined ? LOCAL_TASK_PREFIX : (orgKeys(sections.orgs).get(org) ?? LOCAL_TASK_PREFIX);
    const id = promoting?.id ?? store.tasks.allocateKey(key);
    const typing =
      kind === "chat"
        ? input.typing
        : (input.typing ??
          (await this.intakeType({
            id,
            title: parsed.title,
            text: input.text,
            kind,
            origin,
            branchType: input.branchType,
          })));
    // One agent by default. A team only when it was named: `team`, `agent`, or @mentions in the text.
    const picked = {
      team: asked ?? (agent === undefined ? [] : [agent]),
      mode: input.mode ?? ("lead" as const),
    };
    // A child ships where its parent does: a repo it shares with the parent and picks no base for takes the parent's.
    const bases = new Map(picks.bases);
    for (const r of parentTask?.repos ?? [])
      if (r.stack === undefined && !bases.has(r.project)) bases.set(r.project, r.base);
    const repoPlan = investigation
      ? { repos: [], warnings: [] }
      : await this.planRepos(
          id,
          parsed,
          projects,
          bases,
          input.branchType ?? (typing === undefined ? undefined : BRANCH_TYPE_OF[typing.type]),
          name,
        );
    const repos = repoPlan.repos.map((r) => (picks.writes.has(r.project) ? { ...r, writes: true } : r));
    const at = this.now().toISOString();

    await mkdir(tasksDir, { recursive: true });
    const folder =
      promoting?.folder ?? (await this.claimFolder(tasksDir, id, kind, name, parsed, org, sections.orgs));
    try {
      const attachmentsDir = join(folder, "attachments");
      const files = await takePlanned(uploads, planned, attachmentsDir);
      const links = await fetchLinks(parsed.links, attachmentsDir, this.deps.links);

      const task: Task = {
        id,
        title: parsed.title,
        name,
        ...(input.priority === undefined || input.priority === "normal" ? {} : { priority: input.priority }),
        ...(idea === undefined ? {} : { idea }),
        brief: input.text,
        kind,
        ...(typing === undefined ? {} : { typing }),
        ...(origin === undefined ? {} : { origin }),
        ...(org === undefined ? {} : { org }),
        status: promoting?.status ?? (wantsStart ? "ready" : "inbox"),
        folder,
        repos,
        ...(investigation ? { readMounts: this.investigationMounts(parsed, projects, at) } : {}),
        ...(connections.length === 0 ? {} : { connections }),
        team: picked.team,
        mode: picked.mode,
        overrides: {},
        links: [
          ...(input.parent === undefined ? [] : [{ type: "parent" as const, task: input.parent }]),
          ...(input.followUpOf === undefined ? [] : [{ type: "follow-up" as const, task: input.followUpOf }]),
          ...dependsOn.map((t) => ({
            type: "depends-on" as const,
            task: t,
            when: input.dependsWhen ?? "merged",
          })),
        ],
        attachments: [...(promoting?.attachments ?? []), ...files, ...links],
        createdAt: promoting?.createdAt ?? at,
        updatedAt: at,
      };
      await this.writeBriefFiles(task, agents, sections.orgs[org ?? ""]?.name, this.relatedOf(task));
      if (promoting === undefined) {
        store.tasks.insert(task);
        if (wantsStart) store.tasks.setStartWhenReady(id, true);
      } else {
        // The same row, room and folder: only what makes it a task is added.
        store.tasks.promote(task);
        const added = [...files, ...links];
        if (added.length > 0) store.tasks.addAttachments(id, added);
      }
    } catch (err) {
      // A promoted chat's folder holds its history of files: it stays.
      if (promoting === undefined) await rm(folder, { recursive: true, force: true });
      throw err;
    }

    for (const w of [...parsed.warnings, ...repoPlan.warnings]) this.warn(id, w);
    if (picks.refused.length > 0) {
      this.warn(
        id,
        `Left out ${picks.refused.join(", ")}: ${picks.refused.length === 1 ? "it is" : "they are"} protected, so only you can add ${picks.refused.length === 1 ? "it" : "them"} to a task. Agents can still read ${picks.refused.length === 1 ? "it" : "them"}.`,
      );
    }
    if (picks.mentioned.length > 0) {
      this.note(
        id,
        `Named in the text but not part of this task: ${picks.mentioned.join(", ")}. Agents can read ${picks.mentioned.length === 1 ? "it" : "them"}; nothing there gets a branch or ships.`,
      );
    }
    if (idea !== undefined) this.note(id, ideaLine(idea, input.start));
    const linked = [input.parent, input.followUpOf].flatMap((t) => (t === undefined ? [] : [t]));
    if (linked.length > 0) await this.linksChanged(linked);
    let task = this.get(id);
    this.deps.room.publishTask(task);
    if (promoting !== undefined) return this.promoted(task, investigation);
    if (input.provenance.kind === "captain" || input.provenance.kind === "ref") this.deps.onOpened?.(task);
    // A task that waits stays ready and starts by itself when its dependencies are met.
    const waiting = store.tasks.unmetDependencies(id);
    if (wantsStart && waiting.length > 0) {
      this.note(id, `Waiting on ${waiting.join(", ")}. It starts when they are done.`);
    } else if (wantsStart) {
      try {
        task = await this.start(id);
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        throw new UserError(
          `Task ${id} was created but did not start: ${why}`,
          err instanceof UserError ? err.status : 409,
        );
      }
    }
    return task;
  }

  /**
   * The chat `given.promote` names, when it may become a task: an ordinary chat with an agent, still
   * a chat, asked to become a standalone task. Anything else is refused with the reason.
   */
  private promotableChat(given: CreateInput): Task {
    const chat = this.get(given.promote as string);
    if (chat.kind !== "chat" || chat.brief !== CHAT_BRIEF) {
      throw new UserError(`${chat.id} is not a chat with an agent, so it cannot become a task.`, 409);
    }
    if (given.parent !== undefined || given.followUpOf !== undefined || (given.dependsOn ?? []).length > 0) {
      throw new UserError(
        "A chat becomes a standalone task. To make a subtask or a follow-up, create a separate task.",
        409,
      );
    }
    return chat;
  }

  /** The chat became a task: say so in its room, give it its folders and the agent its place to work. */
  private async promoted(task: Task, investigation: boolean): Promise<Task> {
    this.note(
      task.id,
      `This chat is now task ${task.id}: ${task.title}. The conversation above stays; the work happens here.`,
    );
    if (!investigation) await this.ensureWorktrees(task);
    await this.recallMemory(task);
    this.deps.events.emitTask(task.id, true);
    return this.get(task.id);
  }

  /**
   * The type of a task made without one: the rules' reading of the branch type the creator named, the
   * finding's source or the title, and Laya's pick (recorded on the task) when they say nothing.
   */
  private async intakeType(args: {
    id: string;
    title: string;
    text: string;
    kind: TaskKind;
    origin: StoredOrigin | undefined;
    branchType: BranchType | undefined;
  }): Promise<TaskTyping> {
    if (args.branchType !== undefined) return { type: TASK_TYPE_OF_BRANCH[args.branchType], by: "intake" };
    const guess = guessType(args);
    if (guess.sure) return { type: guess.type, by: "intake" };
    const result = await this.deps.decisions
      ?.decide(typeQuestion(args), { use: "routing", task: args.id })
      .catch(() => undefined);
    const { typing, fellBack } = chooseType(guess, result);
    if (result !== undefined) this.deps.decisions?.link?.("typed", args.id, result.id, "type");
    if (result !== undefined)
      this.deps.decisions?.outcome(result.id, {
        text: `Type: ${typing.type}.`,
        fellBack,
        choices: [...TASK_TYPES],
      });
    return typing;
  }

  /**
   * Sets a task's type. The owner's choice stands against the captain and against inference; the
   * captain's against inference. Chats have no type.
   */
  setType(id: string, type: TaskType, by: Exclude<TypeBy, "intake">): Task {
    const task = this.get(id);
    if (task.kind === "chat") throw new UserError("A chat has no type.", 409);
    if (!mayRetype(task.typing, by)) {
      throw new UserError(`The owner set the type of ${id}. Only the owner changes it.`, 409);
    }
    if (task.typing?.type === type && task.typing.by === by) return task;
    if (task.fields !== undefined && task.fields.type !== type) {
      throw new UserError(
        `${id} holds a ${task.fields.type}'s fields, so it stays a ${task.fields.type}.`,
        409,
      );
    }
    this.deps.store.tasks.setTyping(id, { type, by });
    // What the owner or the captain says it is, is the right answer to Laya's pick.
    this.deps.decisions?.resolve?.("typed", id, type, `the ${by} set it`);
    const typed = this.get(id);
    this.deps.room.publishTask(typed);
    this.deps.events.emitTask(id, true);
    return typed;
  }

  /**
   * Sets what the kind holds (a post's draft, channel, schedule). The fields must be of the task's own
   * type. Writing a draft again clears the owner's approval: a changed draft asks again.
   */
  setFields(id: string, input: TaskFieldsInput): Task {
    const task = this.get(id);
    if (!fieldsFit(task.typing, input)) {
      throw new UserError(
        `The fields of a ${input.type} do not fit ${id}, a ${task.typing?.type ?? "task with no type"}. Set its type first.`,
        409,
      );
    }
    this.deps.store.tasks.setFields(id, input);
    return this.fieldsChanged(id);
  }

  /** The lines the task's agent keeps current (Now, Next, Done when). A line left out stays as it was. */
  async setStatusLines(
    id: string,
    lines: {
      name?: string | undefined;
      now?: string | undefined;
      next?: string | undefined;
      doneWhen?: string | undefined;
    },
  ): Promise<Task> {
    const task = this.get(id);
    if (task.status === "done") throw new UserError(`${id} is done.`, 409);
    const { name, ...rest } = lines;
    this.deps.store.tasks.setStatusLines(id, rest, this.now().toISOString());
    if (name !== undefined && name !== taskNameOf(task)) {
      // The agent's name replaces the first words of the title; the branch follows while it is private.
      this.deps.store.tasks.setName(id, this.nameFor(name, task.title), this.now().toISOString());
      const failed: string[] = [];
      await this.renameUnpublished(this.get(id), "to-name", failed);
      for (const line of failed) this.warn(id, line);
    }
    return this.fieldsChanged(id);
  }

  /** The owner approved a post to go out: the record is kept, and the task's room says so. */
  approvePost(id: string): Task {
    const task = this.get(id);
    const fields = task.fields;
    if (fields?.type !== "post") throw new UserError(`${id} is not a post.`, 409);
    if (fields.approvedAt !== undefined) return task;
    this.deps.store.tasks.setFields(id, { ...fields, approvedAt: new Date().toISOString() });
    this.deps.room.post(id, `publish-${Date.now()}`, {
      type: "system",
      level: "info",
      text: `Approved to publish on ${fields.channel}${fields.schedule === undefined ? "" : `, ${fields.schedule}`}.`,
    });
    return this.fieldsChanged(id);
  }

  private fieldsChanged(id: string): Task {
    const changed = this.get(id);
    this.deps.room.publishTask(changed);
    this.deps.events.emitTask(id, true);
    return changed;
  }

  /**
   * The team the owner named: `team`, else `agent` and the @mentioned agents, lead first.
   * Undefined when nobody was named, so the default team is picked. Every agent must be able to
   * work in the org.
   */
  private askedTeam(args: {
    input: CreateInput;
    parsed: ParsedTask;
    agents: readonly AgentFrontmatter[];
    org: string | undefined;
  }): string[] | undefined {
    const { input, parsed, agents, org } = args;
    const named = input.team ?? [...(input.agent === undefined ? [] : [input.agent]), ...parsed.mentions];
    const team = [...new Set(named)];
    if (team.length === 0) return undefined;
    for (const id of team) {
      const found = agents.find((a) => a.id === id);
      if (found === undefined) throw new UserError(`Agent "${id}" does not exist or is invalid.`);
      if (!canWorkIn(found, org)) {
        throw new UserError(
          org === undefined
            ? `@${id} works in "${found.scope}", and this task has no org.`
            : `@${id} cannot work in "${org}".`,
        );
      }
    }
    return team;
  }

  /** The checkouts an investigation reads, read-only, for every agent of the task. */
  private investigationMounts(parsed: ParsedTask, projects: readonly ProjectInfo[], at: string): ReadMount[] {
    const mounts: ReadMount[] = [];
    for (const match of parsed.repos) {
      const project = projects.find((p) => p.id === match.project);
      if (project === undefined) continue;
      if (!project.exists) throw new UserError(`${project.path} is not a git repo the server can see.`, 409);
      mounts.push({ path: project.path, at });
    }
    return mounts;
  }

  /**
   * Folders the owner mentioned as `@/path` in a message to these agents: each one that passes the
   * read rules is mounted read-only for that agent from now on, the room gets a quiet line, and
   * the agent's session restarts to see it. A path that does not pass gets a line saying why.
   */
  private async grantMentionedReads(task: Task, agents: readonly string[], text: string): Promise<void> {
    const paths = parsePathMentions(text);
    if (paths.length === 0) return;
    const loaded = await this.deps.config.load();
    if (loaded.state.status !== "loaded") return;
    const { workspaces, tasksDir } = loaded.state.config;
    const projects = (await this.deps.projects.infos()).map((p) => ({
      path: p.path,
      org: p.org,
    }));
    const frontmatters = await this.frontmatters();
    const { majhiHome, hostHome } = this.deps.config.paths;
    const blocked = blockedPaths({
      majhiHome,
      hostHome,
      protectedPaths: this.deps.protectedPaths ?? [],
    });
    let mounts = this.get(task.id).readMounts ?? [];
    for (const agent of agents) {
      const scope = frontmatters.find((a) => a.id === agent)?.scope;
      if (scope === undefined) continue;
      const policy: ReadPolicy = {
        roots: workspaces,
        projects,
        scope,
        blocked,
        tasksDir,
      };
      let granted = false;
      for (const asked of paths) {
        try {
          const path = await checkReadMount(asked, policy);
          if (mounts.some((m) => m.path === path && (m.agent === undefined || m.agent === agent))) continue;
          mounts = [...mounts, { path, agent, at: this.now().toISOString() }];
          granted = true;
          this.note(task.id, `@${agent} can now read ${path} (read-only).`);
        } catch (err) {
          if (!(err instanceof ReadRefused)) throw err;
          this.note(task.id, `@${agent} cannot read ${asked}: ${err.message}`);
        }
      }
      if (!granted) continue;
      this.deps.store.tasks.setReadMounts(task.id, mounts, this.now().toISOString());
      this.deps.runs.remount(task.id, agent);
    }
  }

  private readonly taskBranchesIn = (source: string): ReadonlySet<string> =>
    this.deps.store.tasks.branchesIn(source);

  /** The commit style TASK.md asks for: none when every repo's recent commits follow another one. */
  private async commitGuide(task: Task): Promise<CommitGuide | undefined> {
    const first = task.repos[0];
    if (first === undefined) return undefined;
    const styles = await Promise.all(
      task.repos.map(async (r) => [r.project, (await readRepoStyle(r.source)).commits] as const),
    );
    const asks = styles.filter(([, commits]) => commits !== "other").map(([project]) => project);
    if (asks.length === 0) return undefined;
    const type = typeOfBranch(first.branch) ?? taskBranchType(task);
    return { type, ...(asks.length === task.repos.length ? {} : { only: asks }) };
  }

  /** The name a new task gets: the one its creator gave (checked), else the first meaningful words of the title. */
  private nameFor(given: string | undefined, title: string): string {
    if (given === undefined) return nameFromTitle(title) || "Task";
    const checked = TaskNameSchema.safeParse(given);
    if (!checked.success) {
      throw new UserError(
        `The task name "${given}" does not fit: ${checked.error.issues[0]?.message ?? "invalid"}.`,
      );
    }
    return checked.data;
  }

  /**
   * What the gate says about a new task of this origin in this workspace. Reads the limits and counts
   * what is running and open; the decision is `admit`'s alone.
   */
  private async admission(
    origin: GateOrigin,
    org: string,
    wantsStart: boolean,
    ownerAsked?: boolean,
  ): Promise<Admission> {
    const limits = await this.gateLimits();
    return admit({
      origin,
      org,
      wantsStart,
      ownerAsked,
      counts: { running: this.runningCount(undefined), openByOthers: this.deps.store.tasks.openByOthers() },
      limits,
    });
  }

  private async gateLimits(): Promise<GateLimits> {
    const { limits } = await this.deps.config.settings();
    return { tasks_running: limits.tasks_running, open_by_others: limits.open_by_others };
  }

  /**
   * Tasks running now, chats left out, and the ones inside `start` that have no run yet. `except`: a task
   * that is about to start counts once, not twice. One indexed read (`tasks_status`); the open count is
   * read only when a task is made.
   */
  private runningCount(except: string | undefined): number {
    const running = new Set(this.deps.store.tasks.runningIds());
    for (const id of this.starting) running.add(id);
    if (except !== undefined) running.delete(except);
    return running.size;
  }

  /** Where in the line of waiting starts a task stands (1 is next), for the room's line. */
  private placeInLine(id: string): number {
    const line = this.deps.store.tasks.waitingToStart().map((t) => t.id);
    const at = line.indexOf(id);
    return at < 0 ? line.length + 1 : at + 1;
  }

  /**
   * The folder of a new task, created: `<tasks_dir>/<project>/<name-slug>` (the first project, else the
   * workspace's name), with a number when that is taken. A chat is not a piece of work: its folder
   * stays `<tasks_dir>/<id>`.
   */
  private async claimFolder(
    tasksDir: string,
    id: string,
    kind: TaskKind,
    name: string,
    parsed: ParsedTask,
    org: string | undefined,
    orgs: Record<string, { name?: string | undefined }>,
  ): Promise<string> {
    if (kind === "chat") {
      const folder = join(tasksDir, id);
      try {
        await mkdir(folder);
      } catch {
        throw new UserError(`${folder} already exists. Move it away and try again.`, 409);
      }
      return folder;
    }
    const scope =
      parsed.repos[0]?.project ?? scopeSlug(org === undefined ? PRIVATE : (orgs[org]?.name ?? org));
    return claimTaskFolder(tasksDir, scope, nameSlug(name));
  }

  private async planRepos(
    id: string,
    parsed: ParsedTask,
    projects: readonly ProjectInfo[],
    bases: ReadonlyMap<string, string> = new Map(),
    branchType?: BranchType,
    name?: string,
  ): Promise<{ repos: TaskRepo[]; warnings: string[] }> {
    const repos: TaskRepo[] = [];
    const warnings: string[] = [];
    const planned: { project: ProjectInfo; base: string; wanted: string }[] = [];
    for (const match of parsed.repos) {
      const project = projects.find((p) => p.id === match.project);
      if (project === undefined) continue;
      if (!project.exists) throw new UserError(`${project.path} is not a git repo the server can see.`, 409);
      // The base comes from the creator's pick for this repo or the project, never from prose like
      // "move off staging". The working branch is always a new task branch, never one that exists:
      // an agent must not commit on the owner's own branches.
      const picked = bases.get(project.id);
      let base = picked ?? project.base;
      // A picked base the repo does not have falls back to the project's, said in the room.
      if (picked !== undefined && picked !== project.base && !(await baseExists(project.path, picked))) {
        base = project.base;
        warnings.push(
          `${project.id} has no branch ${picked}. Starting from ${project.base ?? "the project's base"} instead. To change it before the task starts, update its base.`,
        );
      }
      if (base === undefined)
        throw new UserError(`Project "${project.id}" has no base branch. Set one on the project.`);
      // `<type>/<slug>`, in the owner's pattern or with the type words the repo's own branches show.
      // Never majhi's task id, unless the owner's pattern asks for it.
      const style = project.branchPattern === undefined ? await readRepoStyle(project.path) : undefined;
      const wanted = branchName({
        id,
        title: parsed.title,
        name,
        type: branchType ?? inferBranchType(parsed.title),
        ...(project.branchPattern === undefined
          ? styleOptions(style?.branches ?? { kind: "default" })
          : { pattern: project.branchPattern }),
      });
      planned.push({ project, base, wanted });
    }
    // A name that is taken gets a number: an agent never works on a branch that exists. One number
    // for every repo, so the task has the same name in all of them where that is free.
    const names = await freeBranchesTogether(
      planned.map((p) => p.wanted),
      (i, name) => branchExists(planned[i]?.project.path ?? "", name),
    );
    planned.forEach(({ project, base }, i) => {
      // No worktree yet. It will be `<folder>/<project>`, which TASK.md names.
      repos.push({
        project: project.id,
        source: project.path,
        base,
        branch: names[i] ?? "",
        createdBranch: true,
      });
    });
    return { repos, warnings };
  }

  /** The registered projects the task's agents read read-only: its org's, or all for a task without an org. */
  private async readableProjects(task: Task): Promise<{ id: string; org: string; path: string }[]> {
    const all = await this.deps.projects.infos();
    return projectsFor(task.org ?? "root", all).map((p) => ({
      id: p.id,
      org: p.org,
      path: p.path,
    }));
  }

  private async writeBriefFiles(
    task: Task,
    agents: readonly AgentFrontmatter[],
    orgName: string | undefined,
    related: Related = NO_RELATED,
  ): Promise<void> {
    const team = briefTeam(task, agents);
    const md = renderTaskMd(
      task,
      team[0],
      orgName,
      related,
      team,
      await this.readFacts(task),
      this.deps.memory?.recalledText(task.id),
      await this.readableProjects(task),
      await this.briefConnections(task, agents),
      await this.commitGuide(task),
      (await this.deps.wikiNotes?.(task)) ?? [],
      (await this.deps.environmentLines?.(task)) ?? {},
    );
    const pointer = renderPointer(task);
    await Promise.all([
      writeFileAtomic(join(task.folder, "TASK.md"), md),
      writeFile(join(task.folder, "AGENTS.md"), pointer),
      writeFile(join(task.folder, "CLAUDE.md"), pointer),
    ]);
  }

  /**
   * A task's folder is where its agent runs. When it is gone (a hand delete, a disk restore), it is made again
   * with the files a task starts with, before any run opens it; the worktrees come back through `start`.
   * Only a folder inside the tasks folder is made, never a path outside it. True when it had to be made.
   */
  async ensureFolder(task: Task): Promise<boolean> {
    if (await isDirectory(task.folder)) return false;
    const loaded = await this.deps.config.load();
    if (loaded.state.status !== "loaded" || !isBelow(task.folder, loaded.state.config.tasksDir))
      throw new UserError(`The folder of ${task.id} is gone and is outside the tasks folder.`, 409);
    await mkdir(task.folder, { recursive: true });
    const sections = await this.deps.config.sections();
    const stored = await this.deps.agents.list();
    const agents = stored.flatMap((a) => (a.ok ? [a.agent.frontmatter] : []));
    await this.writeBriefFiles(task, agents, sections.orgs[task.org ?? ""]?.name, this.relatedOf(task));
    return true;
  }

  // ---------------------------------------------------------------------------
  // Start, stop, close, remove

  /**
   * Creates the missing worktrees, marks the task running and starts its agent. Safe to repeat. Two
   * rules of the gate sit here: an idea starts only when the owner starts it, and a task that is not
   * running (not run yet, or paused and resumed) waits in line when `limits.tasks_running` tasks already
   * run (the owner's `now` goes anyway). A task that waits is returned as it is, `ready` or `paused`;
   * the line starts it when there is room.
   */
  async start(
    id: string,
    by = "owner",
    options: {
      gateReleased?: boolean;
      wake?: boolean;
      now?: boolean;
      /** Start on priority: when every running place is taken and this task is urgent, the lowest-priority running task pauses for it. */
      preempt?: { by: "owner" | "captain"; ownerAsked: boolean };
    } = {},
  ): Promise<Task> {
    const task = this.get(id);
    await this.checkStartable(task);
    if (task.idea !== undefined) {
      if (by !== "owner")
        throw new UserError(`${taskNameOf(task)} is an idea: only the owner starts it.`, 409);
      this.deps.store.tasks.clearIdea(id);
    }
    // Autonomous decides only what the captain starts on its own. When the owner asked the captain for this
    // start, a pause that Autonomous placed is lifted as the owner would lift it, whatever mode it is in.
    const ownerAsk = options.preempt?.by === "captain" && options.preempt.ownerAsked;
    const cause = this.lifecycle.state(id)?.hold?.cause;
    const starter = ownerAsk && (cause === "autonomous-off" || cause === "autonomous-stop") ? "owner" : by;
    const fresh = task.status === "inbox" || task.status === "ready" || task.status === "paused";
    const limits =
      fresh && task.kind !== "chat" && options.now !== true ? await this.gateLimits() : undefined;
    let victim: string | undefined;
    // No await from the count to `starting.add`: two starts at once cannot both take the last place.
    if (limits !== undefined) {
      const full = admitRunning({ running: this.runningCount(id) }, limits);
      if (full.kind === "queue") {
        victim =
          full.reason === "running-cap" && options.preempt !== undefined
            ? this.victimFor(task, options.preempt)
            : undefined;
        if (victim === undefined) return this.queueStart(task, limits.tasks_running, starter);
      }
    }
    this.starting.add(id);
    try {
      // The urgent task holds its place first, then the lowest-priority running task gives its own up.
      if (victim !== undefined) await this.preempt(victim, task);
      return await this.startNow(id, task, starter, options);
    } finally {
      this.starting.delete(id);
      this.startStopped.delete(id);
      this.lineNoted.delete(id);
      this.resumeBy.delete(id);
    }
  }

  /**
   * The task waits for a free place and the line takes it in turn. A task not run yet stays `ready` with
   * the wish to start. A paused one stays paused with the wish, and who asked is kept (only in memory:
   * after a restart the wish is dropped, never turned into a lift by someone else).
   */
  private async queueStart(task: Task, cap: number, by: string): Promise<Task> {
    let queued = false;
    if (task.status === "paused") {
      const hold = this.lifecycle.state(task.id)?.hold;
      if (hold !== undefined && this.liftEvent(hold, by) === undefined)
        throw new UserError(lifecycle.sentenceOf(hold), 409);
      this.deps.store.tasks.setStartWhenReady(task.id, true);
      this.resumeBy.set(task.id, by);
      queued = true;
    } else {
      const out = await this.lifecycle.apply(
        task.id,
        { type: "wishStart" },
        { ctx: { by: "owner" }, skip: ["publishTask"] },
      );
      queued = !wasRefused(out);
    }
    if (queued) {
      this.deps.room.publishTask(this.get(task.id));
      if (!this.lineNoted.has(task.id)) {
        this.lineNoted.add(task.id);
        this.note(task.id, `${this.fullLine(task.id, cap)} Place ${this.placeInLine(task.id)} in line.`);
      }
    }
    return this.get(task.id);
  }

  /** The line starts a waiting task: a paused one is resumed as the one who asked, or not at all. */
  private async startWaiting(id: string): Promise<Task> {
    const task = this.get(id);
    if (task.status !== "paused") return this.start(id);
    const by = this.resumeBy.get(id);
    if (by === undefined) {
      this.deps.store.tasks.setStartWhenReady(id, false);
      return task;
    }
    return this.start(id, by);
  }

  /** Why a start waits: how many run and the limit. */
  private fullLine(id: string, cap: number): string {
    const running = this.runningCount(id);
    return `${running} ${running === 1 ? "task is" : "tasks are"} running (limit ${cap}), so this one waits its turn.`;
  }

  /**
   * The orchestrator asks before it starts a waiting task: the line that says why there is no room,
   * or undefined when there is.
   */
  async noRoom(id: string): Promise<string | undefined> {
    const limits = await this.gateLimits();
    if (admitRunning({ running: this.runningCount(id) }, limits).kind === "start") return undefined;
    return `${this.fullLine(id, limits.tasks_running)} Place ${this.placeInLine(id)} in line.`;
  }

  /** The label of the running task that would pause for `id` if the owner asks: the lowest-priority one, the owner's included. */
  pauseVictim(id: string): string | undefined {
    const task = this.get(id);
    const victim = this.victimFor(task, { by: "owner", ownerAsked: true });
    return victim === undefined ? undefined : taskNameOf(this.get(victim));
  }

  /** The running task an urgent start pauses for `task`, or undefined when none qualifies (`preemptionVictim`). */
  private victimFor(
    task: Task,
    preempt: { by: "owner" | "captain"; ownerAsked: boolean },
  ): string | undefined {
    const running = this.deps.store.tasks
      .runningTasks(task.id)
      .filter((t) => t.kind !== "chat" && !this.starting.has(t.id))
      .map((t) => ({
        id: t.id,
        priority: t.priority,
        ownedByOwner: madeByOwner(t.origin),
      }));
    return preemptionVictim({ wanted: task.priority, ...preempt, running });
  }

  /**
   * Pauses `victim` at a checkpoint for the urgent `task`: its runs stop (the checkpoint commit ends the
   * turn), it holds as `preempted`, and it stays in the line, so it starts again when a place frees. The
   * room of the paused task says for which.
   */
  private async preempt(victim: string, urgent: Task): Promise<void> {
    const at = this.now().toISOString();
    const sections = await this.deps.config.sections();
    const label = taskLabel(urgent, urgent.org === undefined ? undefined : sections.orgs[urgent.org]?.name);
    this.note(victim, `Paused for ${label} (urgent). Resumes when a slot frees.`);
    await this.holdTask(
      victim,
      { cause: "preempted", at },
      { by: "majhi", reason: "preempted", why: `Paused for ${label} (urgent).` },
    );
    // The line starts it again: majhi asked, so majhi may lift the hold.
    this.deps.store.tasks.setStartWhenReady(victim, true);
    this.resumeBy.set(victim, "majhi");
    this.deps.events.emitTask(victim);
  }

  /** Puts a hold on a task from outside its runs: they stop, the task pauses, its card says why. */
  private async holdTask(id: string, hold: lifecycle.Hold, ctx: Partial<EffectContext>): Promise<void> {
    const task = this.get(id);
    if (task.status !== "running" && task.status !== "review") return;
    await this.teardown(id, ctx);
    await this.lifecycle.apply(id, { type: "holdPlaced", hold }, { ctx, skip: ["publishTask"] });
    this.deps.room.publishTask(this.get(id));
  }

  /** Every agent is down: the task pauses at its checkpoint, and its card names each fix or reset time. */
  async holdDown(id: string, down: readonly DownAccount[]): Promise<void> {
    const hold: lifecycle.Hold = { cause: "agents-down", at: this.now().toISOString(), down: [...down] };
    await this.holdTask(id, hold, {
      by: "majhi",
      reason: "down",
      why: downText(down, this.now()),
    });
    this.deps.events.emitTask(id);
  }

  /**
   * Tasks paused because every agent was down start again when any agent can run (an account signed in,
   * a limit reset). The step goes to the best agent that can run; one run, never two.
   */
  async resumeDown(): Promise<string[]> {
    const resumed: string[] = [];
    for (const task of this.deps.store.tasks.getMany(this.deps.store.lifecycle.idsPausedFor("down"))) {
      if (!(await this.crew.recovered(task))) continue;
      try {
        await this.start(task.id, "majhi");
        resumed.push(task.id);
      } catch (err) {
        console.error(`Could not resume ${task.id} after an agent came back: ${errorMessage(err)}`);
      }
    }
    return resumed;
  }

  /**
   * "Start on priority" for a task that waits in line and was made urgent: when every place is taken, the
   * lowest-priority running task pauses for it. Nothing happens for a task that is not urgent, not waiting,
   * or has nobody to pause.
   */
  async prioritize(id: string, preempt: { by: "owner" | "captain"; ownerAsked: boolean }): Promise<Task> {
    const task = this.get(id);
    if (task.priority !== "urgent" || !this.deps.store.tasks.startWhenReady(id)) return task;
    if (task.status !== "inbox" && task.status !== "ready" && task.status !== "paused") return task;
    return this.start(id, preempt.by === "owner" ? "owner" : "majhi", { preempt });
  }

  private async startNow(
    id: string,
    task: Task,
    by: string,
    options: { gateReleased?: boolean; wake?: boolean },
  ): Promise<Task> {
    await this.ensureWorktrees(task);
    const wasRunning = task.status === "running";
    const lifted = await this.enter(id, by, options);
    // Majhi's own starts (the line, an account that came back, a hold it lifts) are not the captain's.
    if (!wasRunning && by !== "owner" && by !== "majhi" && options.wake !== false) {
      this.note(id, "Started by the captain.");
      this.deps.onOpened?.(this.get(id));
    }
    if (lifted && by === "owner") this.deps.onOwnerResumed?.(id);
    await this.containersRunAgain(id);
    await this.recallMemory(task);
    const started = this.get(id);
    this.deps.room.publishTask(started);
    const first = await this.firstAgents(started);
    // Esc while the worktrees and memory were being prepared: no agent starts, the brief stays queued for the next message.
    if (this.startStopped.has(id)) {
      this.deps.room.post(id as TaskId, `stopped:${randomUUID()}`, {
        type: "system",
        level: "info",
        text: "Stopped before the agent started.",
      });
      return started;
    }
    first.forEach((agent, i) => {
      // The first agent gets the task's brief; others that start with it get their own, once.
      this.deps.runs.startTask(started, agent, { ownBrief: i > 0, wake: options.wake !== false });
    });
    // A task never says running with no agent at work: if nothing was queued and nothing runs, it
    // holds with the reason, which shows on the board and in the room.
    if (options.wake !== false && !isBossChat(started) && !first.some((a) => this.deps.runs.hasWork(id, a))) {
      await this.holdIdle(id, by, "Starting it gave the agent nothing to do.");
      return this.get(id);
    }
    return started;
  }

  private async holdIdle(id: string, by: string, why: string): Promise<void> {
    const out = await this.lifecycle.apply(
      id,
      { type: "holdPlaced", hold: { cause: "idle", at: this.now().toISOString(), why } },
      { ctx: { by, why, reason: "blocked" } },
    );
    if (wasRefused(out)) return;
    this.deps.room.post(id as TaskId, `error:${randomUUID()}`, {
      type: "system",
      level: "warn",
      text: `${id} did not start: ${why}`,
    });
  }

  /** Starts the agents a task begins with: the lead, or the mode's first step. Safe to repeat. */
  private async startAgents(id: string): Promise<void> {
    const task = this.get(id);
    const first = await this.firstAgents(task);
    first.forEach((agent, i) => {
      this.deps.runs.startTask(task, agent, { ownBrief: i > 0 });
    });
  }

  /** Who a start or a lift is, in the model's words: the owner, the captain (or its engine), or majhi. */
  private lifterOf(by: string): lifecycle.Lifter {
    if (by === "owner") return "owner";
    return this.cards.byCaptain(by) ? "captain" : "majhi";
  }

  /** The event that lifts `hold` for `by`, or undefined when `by` may not. */
  private liftEvent(hold: lifecycle.Hold, by: string): lifecycle.LifecycleEvent | undefined {
    const lifters = lifecycle.liftersOf(hold);
    const who = this.lifterOf(by);
    if (who === "owner") return { type: "holdCleared", by: "owner" };
    // The captain's engine and the limit resume check the world before they lift, so what majhi
    // may lift, they may lift too (see `assertedReading`).
    if (who === "captain" && lifters.includes("captain")) return { type: "holdCleared", by: "captain" };
    if (lifters.includes("majhi"))
      return {
        type: "holdCleared",
        by: "majhi",
        reading: assertedReading(hold, this.now().toISOString()),
      };
    return undefined;
  }

  /**
   * `start`'s move through the lifecycle: lift a hold if the task has one, then start it (inbox,
   * ready) or send it back (review, merge request). The caller runs the agents itself, so the effects
   * that start them, make worktrees and announce are left to it. True when a hold was lifted.
   */
  private async enter(id: string, by: string, options: { gateReleased?: boolean }): Promise<boolean> {
    const skip = ["runs.start", "ensureWorktrees", "publishTask", "statusChanged"] as const;
    const ctx = { by, settle: "Resumed" };
    let state = this.lifecycle.state(id);
    if (state === undefined) throw new UserError(`Task ${id} does not exist.`, 404);
    let lifted = false;
    if (state.hold !== undefined) {
      const lift = this.liftEvent(state.hold, by);
      if (lift === undefined) throw new UserError(lifecycle.sentenceOf(state.hold), 409);
      const out = await this.lifecycle.apply(id, lift, {
        ctx,
        skip,
        ...(options.gateReleased === true
          ? { holdAs: { cause: "autonomous-off", at: this.now().toISOString(), mode: "now" } as const }
          : {}),
      });
      if (wasRefused(out)) throw new UserError(out.text, 409);
      lifted = true;
      state = out.after;
    }
    if (lifted && state.status === "running") return true;
    const who = this.lifterOf(by);
    const event: lifecycle.LifecycleEvent =
      state.status === "review" || state.status === "mr"
        ? { type: "sendBack", by: who }
        : { type: "start", by: who };
    const out = await this.lifecycle.apply(id, event, { ctx, skip });
    if (wasRefused(out)) throw new UserError(out.text, 409);
    return lifted;
  }

  /**
   * A case is worked by the captain from its lane and has no run of its own: it goes to running with no agent
   * started and no worktree made, and stays there until its case closes.
   */
  async beginCase(id: string): Promise<void> {
    const out = await this.lifecycle.apply(
      id,
      { type: "start", by: "majhi" },
      { ctx: { by: "majhi" }, skip: ["runs.start", "ensureWorktrees"] },
    );
    if (wasRefused(out)) throw new UserError(out.text, 409);
  }

  /** The hold that keeps a task from moving, or undefined. */
  holdOf(id: string): lifecycle.Hold | undefined {
    return this.lifecycle.state(id)?.hold;
  }

  /** The lifecycle's one door, for callers outside this service (merge requests). */
  apply(id: string, event: lifecycle.LifecycleEvent, options?: ApplyOptions): Promise<Outcome> {
    return this.lifecycle.apply(id, event, options);
  }

  /** After a restart: runs the effects an event left in the outbox. */
  drainOutbox(): Promise<number> {
    return this.lifecycle.drain();
  }

  /**
   * Throws when the task cannot start now: done, no agent, or dependencies not met. With unmet
   * dependencies the owner's wish is kept as its own event (`wishStart`): it starts by itself when
   * the last one is met.
   */
  private async checkStartable(task: Task): Promise<void> {
    const { store } = this.deps;
    const id = task.id;
    if (task.status === "done") throw new UserError(`Task ${id} is done.`, 409);
    const waiting = store.tasks.unmetDependencies(id);
    if (waiting.length > 0) {
      const wished = await this.lifecycle.apply(
        id,
        { type: "wishStart" },
        { ctx: { by: "owner" }, skip: ["publishTask"] },
      );
      if (!wasRefused(wished) && task.status === "inbox") this.deps.room.publishTask(this.get(id));
      throw new UserError(`Waiting on ${waiting.join(", ")}. It starts when they are done.`, 409);
    }
    if (task.team.length === 0)
      throw new UserError(
        `Task ${id} has no agent. Create one for its workspace on the Agents page, then create the task again.`,
        409,
      );
  }

  /**
   * Who starts with the task: its lead, or the agent running the step in progress when the task starts again
   * (a step whose agent is still down goes to another one). The workers get their steps from the plan.
   */
  private async firstAgents(task: Task): Promise<string[]> {
    const resumed = await this.crew.resumeAgent(task.id);
    return resumed === undefined ? task.team.slice(0, 1) : [resumed];
  }

  /** Creates the worktrees the task does not have yet, each from its base (or the branch it stacks on). */
  async ensureWorktrees(task: Task): Promise<void> {
    const { store } = this.deps;
    const id = task.id;
    let made = false;
    for (const repo of task.repos) {
      if (repo.worktree !== undefined) {
        await this.catchUp(id, repo, repo.worktree);
        continue;
      }
      // Agents only ever commit on a task branch, never on a branch the owner works on.
      if (!repo.createdBranch && !repo.branch.startsWith("task/")) {
        throw new UserError(
          `${repo.project}: ${repo.branch} is not a task branch. majhi only lets agents work on a new branch it made for the task. Create the task again.`,
          409,
        );
      }
      const path = join(task.folder, repo.project);
      // A `ready` dependency on the same project: this branch starts from its branch (5.4a).
      const stack = this.stackFor(task, repo.project);
      try {
        const result = await createWorktree({
          source: repo.source,
          base: stack?.branch ?? repo.base,
          branch: repo.branch,
          path,
          task: id,
          ...(stack === undefined ? {} : { localBase: true }),
          ...(this.deps.reloadKeys ? { reloadKeys: this.deps.reloadKeys } : {}),
          ...this.branchFetch(repo),
        });
        // A worktree made again for a branch majhi made earlier (removed while the task waited, or after it was done)
        // finds the branch there: it is still the task's own branch.
        store.tasks.setWorktree(
          id,
          repo.project,
          path,
          repo.createdBranch || result.createdBranch,
          result.startCommit,
          result.startRef,
        );
        // Files git ignores that were set aside when the worktree was removed come back.
        const restored = await restoreKept(task.folder, repo.project, path).catch(() => 0);
        if (restored > 0) this.note(id, `${repo.project}: put back ${restored === 1 ? "1 file" : `${restored} files`} git ignores, set aside when the worktree was removed.`);
        if (!result.createdBranch) await this.catchUp(id, repo, path);
        if (stack !== undefined && result.createdBranch) {
          store.tasks.setBase(id, repo.project, stack.branch);
          store.tasks.setStack(id, repo.project, {
            ...stack,
            commit: await headOf(path),
          });
          this.note(id, `${repo.project}: stacked on ${stack.task}'s branch ${stack.branch}.`);
        }
        for (const w of result.warnings) this.warn(id, `${repo.project}: ${w}`, result.warningAction);
        made = true;
      } catch (err) {
        if (err instanceof WorktreeProblem) throw new UserError(`${repo.project}: ${err.message}`, 409);
        throw new UserError(`${repo.project}: ${err instanceof Error ? err.message : String(err)}`, 409);
      }
    }
    // TASK.md was written before the branch had a start commit.
    if (made) await this.refreshBriefs([id]);
  }

  /** How a repo's remote branches are read: the way its pushes reach the remote (`readBranch`), when wired. */
  private branchFetch(repo: Pick<TaskRepo, "project" | "source">): { fetch?: BranchFetch } {
    const read = this.deps.readBranch;
    if (read === undefined) return {};
    return {
      fetch: (remote, branch) =>
        read({ project: repo.project, source: repo.source, remote, branch }).then(
          () => undefined,
          (err: unknown) => errorMessage(err),
        ),
    };
  }

  /**
   * Work after the merge request opened starts from what the host has (5.5a): commits someone else pushed to the
   * branch come in, fast-forward only. Not while an agent works there, and never for a branch without a merge request.
   */
  private async catchUp(id: string, repo: TaskRepo, worktree: string): Promise<void> {
    if (repo.mr === undefined || repo.mr.state === "merged") return;
    if (this.deps.runs.working(id).length > 0) return;
    const caught = await catchUpFromRemote(repo.source, worktree, repo.branch, this.branchFetch(repo).fetch).catch(
      () => "unknown" as const,
    );
    if (caught === "forwarded")
      this.note(id, `${repo.project}: brought in the commits pushed to ${repo.branch} on the host.`);
    if (caught === "diverged")
      this.warn(
        id,
        `${repo.project}: ${repo.branch} has commits here and different ones on the host. Nothing was changed: the agent works on the local branch, and the next push needs the two brought together first.`,
      );
  }

  /**
   * Gives the task the facts memory holds for its org and repos, with the brief as the query, and
   * writes them into TASK.md (5.6). Memory that cannot answer never stops a task from starting.
   */
  private async recallMemory(task: Task): Promise<void> {
    const { memory, memoryScopes } = this.deps;
    if (memory === undefined || memoryScopes === undefined) return;
    try {
      const scopes = await memoryScopes.recall(task.id);
      if (scopes === undefined) return;
      await memory.recall(task, scopes);
      await this.refreshBriefs([task.id]);
    } catch (err) {
      this.warn(task.id, `Memory was not recalled: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The branch of a `ready` dependency that has the same project, for stacking (5.4a). */
  private stackFor(task: Task, project: string): { task: string; branch: string } | undefined {
    for (const l of task.links) {
      if (l.type !== "depends-on" || l.when !== "ready") continue;
      const dep = this.deps.store.tasks.get(l.task);
      const repo = dep?.repos.find((r) => r.project === project && r.worktree !== undefined);
      if (dep !== undefined && repo !== undefined) return { task: dep.id, branch: repo.branch };
    }
    return undefined;
  }

  private async frontmatters(): Promise<AgentFrontmatter[]> {
    return (await this.deps.agents.list()).flatMap((a) => (a.ok ? [a.agent.frontmatter] : []));
  }

  /** The team with each agent's role, lead first. An agent file that is gone counts as a Builder. */
  /** Cancels every turn, closes the sessions, and pauses a running or reviewed task with reason owner. */
  /** `by`: who stopped it (`owner`, an agent id, `autonomy`), so the paused card can say the captain did. */
  async stop(
    id: string,
    reason: "owner" | "loop" | "blocked" = "owner",
    why?: string,
    by = "owner",
  ): Promise<Task> {
    const task = this.get(id);
    // Autonomous's stop says why through its hold: the card reads the reason from it.
    const ctx: Partial<EffectContext> = { by, why, ...(by === "autonomy-stop" ? {} : { reason }) };
    const inFlight = task.status === "running" || task.status === "paused" || task.status === "review";
    if (inFlight) {
      const at = this.now().toISOString();
      let event: lifecycle.LifecycleEvent;
      if (by === "autonomy-off") event = { type: "autonomousOff", at, mode: "now" };
      else if (by === "autonomy-stop")
        event = {
          type: "holdPlaced",
          hold: { cause: "autonomous-stop", at, why: why ?? "Autonomous stopped it." },
        };
      else if (reason === "owner")
        event = this.cards.byCaptain(by)
          ? { type: "captainStop", at, ...(why === undefined ? {} : { why }) }
          : { type: "ownerStop", at };
      else if (reason === "loop")
        event = {
          type: "holdPlaced",
          hold: { cause: "loop-guard", at, why: why ?? "It was going in circles." },
        };
      else
        event = { type: "holdPlaced", hold: { cause: "idle", at, why: why ?? "No agent is left to wake." } };
      // A hold placed from outside carries no stop effects of its own: tear down first, as a stop does.
      if (event.type === "holdPlaced") await this.teardown(id, ctx);
      // A task the run gate already paused reads as an owner's stop; turning Autonomous off marks it as its own.
      const out = await this.lifecycle.apply(id, event, {
        ctx,
        skip: ["publishTask"],
        ...(event.type === "autonomousOff"
          ? { holdAs: { cause: "autonomous-off", at, mode: "now" } as const }
          : {}),
      });
      if (wasRefused(out)) await this.teardown(id, ctx);
    } else {
      await this.teardown(id, ctx);
    }
    const stopped = this.get(id);
    this.deps.room.publishTask(stopped);
    return stopped;
  }

  /** Cancels every turn and stops what runs for the task: the stop effects, for a task the stop does not move. */
  private async teardown(id: string, ctx: Partial<EffectContext>): Promise<void> {
    const full: EffectContext = { by: "owner", ...ctx };
    const states = this.lifecycle.state(id);
    if (states === undefined) return;
    for (const effect of [
      { kind: "runs.stop" },
      { kind: "containers", op: "stop" },
      { kind: "processes.stop" },
      { kind: "terminals.stop" },
      { kind: "dropPendingShip", why: didWordsInline(actorOfName(full.by), "stopped", "the task") },
    ] as const)
      await this.runEffect(id, effect, full, { before: states, after: states });
  }

  /**
   * Changes the title and the description, the owner's priority and deadline (null clears
   * one), and the starting branch before the task starts. Key, folder and branch stay; TASK.md is
   * written again.
   */
  async update(input: {
    id: string;
    title?: string | undefined;
    name?: string | undefined;
    brief?: string | undefined;
    agent?: string | undefined;
    mode?: CoordinationMode | undefined;
    priority?: TaskPriority | null | undefined;
    due?: string | null | undefined;
    base?: string | undefined;
    project?: string | undefined;
  }): Promise<Task> {
    const task = this.get(input.id);
    if (input.base !== undefined) await this.changeBase(task, input.base, input.project);
    else if (input.project !== undefined)
      throw new UserError("project goes with base: give the new base too.");
    if (input.agent !== undefined && input.agent !== task.team[0]) await this.changeAgent(task, input.agent);
    if (input.priority !== undefined || input.due !== undefined)
      this.deps.store.tasks.setPlanning(
        task.id,
        { priority: input.priority, due: input.due },
        this.now().toISOString(),
      );
    if (input.name !== undefined)
      this.deps.store.tasks.setName(task.id, this.nameFor(input.name, task.title), this.now().toISOString());
    const title = (input.title ?? task.title).trim();
    if (title === "") throw new UserError("The title cannot be empty.");
    const current = task.brief.trim().split(/\r?\n/);
    const body =
      input.brief ?? (current[0]?.startsWith(task.title) ? current.slice(1).join("\n") : task.brief).trim();
    const brief = body.trim() === "" ? title : `${title}\n\n${body.trim()}`;
    this.deps.store.tasks.setText(task.id, title, brief, this.now().toISOString());
    await this.refreshBriefs([task.id]);
    this.deps.room.publishTask(this.get(task.id));
    this.deps.events.emitTask(task.id, true);
    return this.get(task.id);
  }

  /**
   * Moves the branch a repo starts from and ships into. Before the worktree exists the task is cut from
   * it; after, the worktree stays and ship, the conflict check and syncing read the new branch. Not
   * while an agent works, not for a branch stacked on another task's. Children of the task that shared
   * the old branch follow, so a parent sets where a whole piece of work lands.
   */
  private async changeBase(task: Task, base: string, project: string | undefined): Promise<void> {
    if (task.repos.length === 0) throw new UserError(`${task.id} has no repo, so it has no starting branch.`);
    if (project === undefined && task.repos.length > 1)
      throw new UserError(
        `${task.id} has more than one repo. Say which with project: ${task.repos.map((r) => r.project).join(", ")}.`,
      );
    const repo = project === undefined ? task.repos[0] : task.repos.find((r) => r.project === project);
    if (repo === undefined) throw new UserError(`${task.id} has no repo ${project}.`, 404);
    if (repo.base === base) return;
    const refusal = this.baseChangeRefusal(task, repo);
    if (refusal !== undefined) throw new UserError(refusal, 409);
    if (!(await baseExists(repo.source, base)))
      throw new UserError(
        `${repo.project} has no branch ${base}. The starting branch stays ${repo.base}.`,
        409,
      );
    const old = repo.base;
    const at = this.now().toISOString();
    const { store } = this.deps;
    store.tasks.setRepoBase(task.id, repo.project, base, at);
    this.note(
      task.id,
      `Ships into ${base}${task.repos.length > 1 ? ` for ${repo.project}` : ""}, was ${old}.`,
    );
    for (const childId of store.tasks.children(task.id)) {
      const child = store.tasks.get(childId);
      const shared = child?.repos.find((r) => r.project === repo.project && r.base === old);
      if (child === undefined || shared === undefined) continue;
      const why = this.baseChangeRefusal(child, shared);
      if (why !== undefined) {
        this.note(task.id, `${child.id} still ships into ${old}: ${why}`);
        continue;
      }
      await this.changeBase(child, base, repo.project);
    }
  }

  private baseChangeRefusal(task: Task, repo: TaskRepo): string | undefined {
    if (task.status === "done") return `${task.id} is done, so where it shipped stays ${repo.base}.`;
    if (repo.stack !== undefined)
      return `${task.id} is stacked on ${repo.stack.task}'s branch, which majhi moves with that task.`;
    if (this.deps.runs.working(task.id).length > 0)
      return `an agent is working in ${task.id}. Change it once the turn ends.`;
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // Team (5.3)

  /** Adds an agent that can work in the task's org. With `lead`, it goes first. */
  async addToTeam(id: string, agent: string, options: { lead?: boolean; by?: string } = {}): Promise<Task> {
    const task = this.get(id);
    // The captain speaks from its workspace lane and never joins a task's team on an agent's say-so.
    if (options.by !== undefined && agent === this.deps.config.knownBoss())
      throw new UserError(
        `The captain does not join a task's team. Ask it in the lane: ${id} shows what it says.`,
        409,
      );
    const state = this.deps.store.tasks.roomState(id);
    const removed = state.removed ?? [];
    if (options.by !== undefined && removed.includes(agent))
      throw new UserError(`The owner removed @${agent} from ${id}. Only the owner can add it back.`, 409);
    const fm = await this.checkMember(task, agent);
    if (!task.team.includes(agent) && !hasRoomForWorker(task.team))
      throw new UserError(
        `${task.id} has its lead and ${WORKERS_MAX} workers already: ${task.team.map((a) => `@${a}`).join(", ")}. Take one off the team first.`,
        409,
      );
    // The owner added it again: agents may mention it as usual.
    if (removed.includes(agent))
      this.deps.store.tasks.setRoomState(id, {
        ...state,
        removed: removed.filter((a) => a !== agent),
      });
    const rest = task.team.filter((a) => a !== agent);
    const team =
      options.lead === true ? [agent, ...rest] : task.team.includes(agent) ? task.team : [...rest, agent];
    if (team.join() === task.team.join()) return task;
    this.deps.store.tasks.setTeam(id, team, this.now().toISOString());
    this.note(
      id,
      `${options.by === undefined ? "Added" : `@${options.by} added`} @${agent} (${fm.role}) to the team${options.lead === true ? " as the lead" : ""}.`,
    );
    return this.teamChanged(id);
  }

  /** Takes an agent off the team and closes its session. The last agent and a working agent cannot go. */
  async removeFromTeam(id: string, agent: string): Promise<Task> {
    const task = this.get(id);
    if (!task.team.includes(agent)) throw new UserError(`@${agent} is not on ${id}.`, 404);
    if (task.team.length === 1)
      throw new UserError(`@${agent} is the only agent on ${id}. Swap it instead.`, 409);
    if (this.deps.runs.working(id).includes(agent))
      throw new UserError(`@${agent} is working on ${id}. Stop it first.`, 409);
    await this.deps.runs.remove(id, agent);
    const held = await this.stopProcessesOf(id, agent);
    const at = this.now().toISOString();
    this.deps.store.tasks.setTeam(
      id,
      task.team.filter((a) => a !== agent),
      at,
    );
    const { [agent]: _gone, ...overrides } = task.overrides;
    this.deps.store.tasks.setOverrides(id, overrides, at);
    // Mentions do not bring it back, so the room cannot wake it again.
    const state = this.deps.store.tasks.roomState(id);
    const removed = [...(state.removed ?? []).filter((a) => a !== agent), agent];
    this.deps.store.tasks.setRoomState(id, { ...state, removed });
    this.note(id, `Removed @${agent} from the team.`);
    return this.afterProcessesOf(id, held, await this.teamChanged(id));
  }

  /**
   * Puts another agent in an agent's place in the team. The old session closes, and what it had
   * pending (the brief, queued messages, a cut turn) goes to the replacement, which starts on it.
   */
  async swapInTeam(id: string, agent: string, replacement: string): Promise<Task> {
    const task = this.get(id);
    if (!task.team.includes(agent)) throw new UserError(`@${agent} is not on ${id}.`, 404);
    if (task.team.includes(replacement)) throw new UserError(`@${replacement} is already on ${id}.`, 409);
    const fm = await this.checkMember(task, replacement);
    const pending = await this.deps.runs.remove(id, agent);
    const held = await this.stopProcessesOf(id, agent);
    const at = this.now().toISOString();
    const team = task.team.map((a) => (a === agent ? replacement : a));
    this.deps.store.tasks.setTeam(id, team, at);
    const { [agent]: _gone, ...overrides } = task.overrides;
    this.deps.store.tasks.setOverrides(id, overrides, at);
    // TASK.md names the replacement before its session starts.
    const changed = await this.teamChanged(id);
    const role = roleIn({ mode: task.mode, team }, replacement, fm.role);
    // A paused task stays paused: only a running one wakes the replacement.
    const woken =
      task.status === "running" &&
      this.deps.runs.handOn(
        id,
        agent,
        replacement,
        pending,
        `@${agent} left ${id} in the middle of its work and you took its place. Read TASK.md and the room, then carry on with it.`,
      );
    this.note(
      id,
      `@${replacement} (${role}) took @${agent}'s place.${woken ? ` It carries on with what @${agent} had pending.` : ""}`,
    );
    return this.afterProcessesOf(id, held, changed);
  }

  /**
   * Hands the work of `from`, whose account cannot run, to `to`. It does not close `from`'s run: the run
   * manager calls it from inside that run's own loop and ends the run itself. False when it cannot be done.
   *  - `step`: the team stays as it is and the plan's step moves to `to`, a worker or the lead.
   *  - `lead`: `to`, a worker, leads from now on; `from` stays on the team as a worker.
   *  - `fallback`: `to`, the agent's own fallback, takes its place at the same position, with its repos override.
   */
  async takeOver(
    id: string,
    from: string,
    to: string,
    how: "step" | "lead" | "fallback" = "fallback",
  ): Promise<boolean> {
    const task = this.deps.store.tasks.get(id);
    if (task === undefined || task.status === "done") return false;
    if (!task.team.includes(from)) return false;
    if (how !== "fallback" && !task.team.includes(to)) return false;
    if (how === "lead" && task.team[0] !== from) return false;
    if (how === "step") {
      this.crew.moved(id, from, to, "step");
      return true;
    }
    try {
      await this.checkMember(task, to);
    } catch {
      return false;
    }
    const held = await this.stopProcessesOf(id, from);
    const at = this.now().toISOString();
    this.deps.store.tasks.setTeam(
      id,
      how === "lead"
        ? [to, from, ...task.team.filter((a) => a !== from && a !== to)]
        : task.team.map((a) => (a === from ? to : a)),
      at,
    );
    this.crew.moved(id, from, to, how);
    if (how === "fallback") {
      // Only the repos carry over: a model or effort set for `from` may not exist on `to`'s account.
      const { [from]: theirs, [to]: _replaced, ...rest } = task.overrides;
      const repos = theirs?.repos;
      this.deps.store.tasks.setOverrides(id, repos === undefined ? rest : { ...rest, [to]: { repos } }, at);
    }
    await this.afterProcessesOf(id, held, await this.teamChanged(id));
    return true;
  }

  /**
   * Makes `agent` the lead (SPEC 5.18, lead handover). The owner, the captain and the current lead
   * may; any other agent is refused. The new lead is on the team or is added (it must be allowed in
   * the task's workspace, on an account that can run). The old lead stays as a builder unless
   * `keepOldLead` is false. The room gets a note with the plan, what is done and what is next, and
   * the new lead is woken with it.
   */
  async setLead(input: {
    task: string;
    agent: string;
    reason?: string | undefined;
    keepOldLead?: boolean | undefined;
    by: { kind: "owner" } | { kind: "agent"; id: string };
  }): Promise<Task> {
    const task = this.get(input.task);
    const old = task.team[0];
    const byName = input.by.kind === "owner" ? "the owner" : `@${input.by.id}`;
    if (input.by.kind === "agent") {
      const captain = this.deps.config.knownBoss();
      if (input.by.id !== captain && input.by.id !== old) {
        throw new UserError(
          `Only the owner, the captain or the lead, @${old ?? "nobody"}, can change the lead of ${task.id}.`,
          409,
        );
      }
    }
    if (old === input.agent) throw new UserError(`@${input.agent} is already the lead of ${task.id}.`, 409);
    if (task.status === "done") throw new UserError(`${task.id} is done.`, 409);
    const fm = await this.checkMember(task, input.agent);
    const view = (await this.deps.accounts.list().catch(() => [])).find((v) => v.id === fm.account);
    if (view !== undefined && ["needs-login", "at-limit", "unreachable"].includes(view.status)) {
      throw new UserError(
        `@${input.agent} runs on ${fm.account}, which cannot run now (${view.status}).`,
        409,
      );
    }
    const state = this.deps.store.tasks.roomState(task.id);
    if (input.by.kind === "agent" && (state.removed ?? []).includes(input.agent)) {
      throw new UserError(
        `The owner removed @${input.agent} from ${task.id}. Only the owner can add it back.`,
        409,
      );
    }
    if ((state.removed ?? []).includes(input.agent)) {
      this.deps.store.tasks.setRoomState(task.id, {
        ...state,
        removed: (state.removed ?? []).filter((a) => a !== input.agent),
      });
    }
    const keep = input.keepOldLead !== false;
    const rest = task.team.filter((a) => a !== input.agent && a !== old);
    const team = [input.agent, ...(old !== undefined && keep ? [old] : []), ...rest];
    const at = this.now().toISOString();
    const plan = this.deps.store.plans.forTask(task.id).at(-1)?.plan;
    const commits = await this.recentCommits(task);
    this.deps.store.tasks.setTeam(task.id, team, at);
    if (old !== undefined && !keep) {
      // The old lead's session is closed unless it is mid-turn (it is the caller when it hands over):
      // then it ends by itself and nothing wakes it again.
      if (!this.deps.runs.working(task.id).includes(old)) {
        await this.deps.runs.remove(task.id, old);
        await this.stopProcessesOf(task.id, old);
      }
      const { [old]: _gone, ...overrides } = task.overrides;
      this.deps.store.tasks.setOverrides(task.id, overrides, at);
    }
    const note = handoverNote({
      task: task.id,
      from: old ?? "nobody",
      to: input.agent,
      reason: input.reason,
      by: byName,
      plan,
      commits,
      oldStays: old !== undefined && keep,
    });
    this.deps.room.post(task.id as TaskId, `handover:${randomUUID()}`, {
      type: "system",
      level: "info",
      text: note,
    });
    const changed = await this.teamChanged(task.id);
    this.deps.runs.notify(task.id, input.agent, note);
    return changed;
  }

  /** Sets the team of a task that has not started (the captain's staffing). The first is the lead. */
  async staffTeam(id: string, team: readonly string[]): Promise<Task> {
    const task = this.get(id);
    if (team.length === 0 || team.join() === task.team.join()) return task;
    if (team.length > WORKERS_MAX + 1)
      throw new UserError(`A task has its lead and at most ${WORKERS_MAX} workers.`, 409);
    for (const agent of team) await this.checkMember(task, agent);
    const at = this.now().toISOString();
    this.deps.store.tasks.setTeam(id, [...team], at);
    const overrides = Object.fromEntries(Object.entries(task.overrides).filter(([a]) => team.includes(a)));
    this.deps.store.tasks.setOverrides(id, overrides, at);
    return this.teamChanged(id);
  }

  /** The newest commits of the task's branch in each repo since its base, newest first. */
  private async recentCommits(task: Task): Promise<{ project: string; subjects: string[] }[]> {
    const out: { project: string; subjects: string[] }[] = [];
    for (const repo of task.repos) {
      if (repo.worktree === undefined) continue;
      const log = await git(repo.worktree, ["log", "--format=%s", "-n", "8", `${repo.base}..HEAD`]).catch(
        () => "",
      );
      out.push({ project: repo.project, subjects: log.split("\n").filter((l) => l.trim() !== "") });
    }
    return out;
  }

  /** Stops the processes of an agent leaving the team. True when one of them held the task running. */
  private async stopProcessesOf(id: string, agent: string): Promise<boolean> {
    const held = (this.deps.processes?.waiting(id) ?? []).some((p) => p.agent === agent);
    await this.deps.processes?.stopAgent(id, agent);
    return held;
  }

  /** A stop by the task never checks for review itself (5.15), so a team change that ended a hold does. */
  private async afterProcessesOf(id: string, held: boolean, task: Task): Promise<Task> {
    if (!held) return task;
    await this.agentsIdle(id);
    return this.get(id);
  }

  /** The owner's model, effort and repos for one agent in this task. null clears one. */
  async setOverride(input: {
    task: string;
    agent: string;
    model?: string | null | undefined;
    effort?: string | null | undefined;
    repos?: string[] | null | undefined;
  }): Promise<Task> {
    const task = this.get(input.task);
    if (!task.team.includes(input.agent)) throw new UserError(`@${input.agent} is not on ${task.id}.`, 404);
    for (const repo of input.repos ?? []) {
      if (!task.repos.some((r) => r.project === repo)) throw new UserError(`${task.id} has no repo ${repo}.`);
    }
    const before: TeamOverride = task.overrides[input.agent] ?? {};
    const next: TeamOverride = { ...before };
    const apply = <K extends keyof TeamOverride>(key: K, value: TeamOverride[K] | null | undefined) => {
      if (value === undefined) return;
      if (value === null) delete next[key];
      else next[key] = value;
    };
    apply("model", input.model);
    apply("effort", input.effort);
    apply("repos", input.repos);
    const overrides = { ...task.overrides };
    if (Object.keys(next).length === 0) delete overrides[input.agent];
    else overrides[input.agent] = next;
    this.deps.store.tasks.setOverrides(task.id, overrides, this.now().toISOString());
    // An open session switches now to the value that applies. `auto` picks when a session starts,
    // and a cleared value with nothing in the agent's file leaves the session as it is.
    const file = (await this.frontmatters()).find((a) => a.id === input.agent);
    const applies = (value: string | null | undefined, fromFile: string | undefined) => {
      if (value === undefined) return undefined;
      const next = value ?? fromFile;
      return next === AUTO ? undefined : next;
    };
    const model = applies(input.model, file?.model);
    const effort = applies(input.effort, file?.effort);
    const live: { model?: string; effort?: string } = {
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
    };
    const now =
      Object.keys(live).length > 0 &&
      (await this.deps.runs.applyOptions(task.id, input.agent, live).catch(() => false));
    const parts = [
      input.model === undefined ? undefined : `model ${input.model ?? "from its file"}`,
      input.effort === undefined ? undefined : `effort ${input.effort ?? "from its file"}`,
      input.repos === undefined
        ? undefined
        : input.repos === null
          ? "every repo"
          : input.repos.length === 0
            ? "no repos (reads only)"
            : `repos ${input.repos.join(", ")}`,
    ].filter((p) => p !== undefined);
    if (parts.length > 0) {
      const when = input.repos !== undefined || !now ? "" : " Applied to its session now.";
      this.note(task.id, `@${input.agent} in this task: ${parts.join(", ")}.${when}`);
    }
    return this.teamChanged(task.id);
  }

  /** Accounts autonomous mode's floors keep new work off, as the digest shows them held. */
  private async heldAccounts(views: readonly AccountView[]): Promise<Set<string>> {
    const floors = await this.deps.config
      .settings()
      .then((s) => s.autonomy.floors)
      .catch(() => undefined);
    if (floors === undefined) return new Set();
    return new Set(
      accountsOf(views, floors, this.now()).flatMap((a) => (a.blocked === undefined ? [] : [a.id])),
    );
  }

  private async checkMember(task: Task, agent: string): Promise<AgentFrontmatter> {
    const fm = (await this.frontmatters()).find((a) => a.id === agent);
    if (fm === undefined) throw new UserError(`Agent "${agent}" does not exist or is invalid.`, 404);
    if (!canWorkIn(fm, task.org)) {
      throw new UserError(
        `@${agent} cannot work in ${task.org === undefined ? "a task without an org" : `"${task.org}"`}. Change where it can work on the Agents page first.`,
        409,
      );
    }
    return fm;
  }

  private async teamChanged(id: string): Promise<Task> {
    await this.refreshBriefs([id]);
    const task = this.get(id);
    this.deps.room.publishTask(task);
    this.deps.events.emitTask(id);
    return task;
  }

  /** The loop guard or the review round cap stopped the room: pause with reason owner and say why. */
  /**
   * The loop guard's pause (`loop`: the agents went in circles), or the idle watch's (`blocked`:
   * nobody is left to wake), so the owner decides how to continue.
   */
  async pauseForOwner(id: string, text: string, reason: "loop" | "blocked" = "loop"): Promise<void> {
    this.deps.room.post(id as TaskId, `error:${randomUUID()}`, {
      type: "system",
      level: "warn",
      text,
    });
    await this.stop(id, reason, text);
    this.deps.events.emitTask(id);
  }

  /**
   * Splits a task into steps: they are written into the task's plan (`task_plans`, shown in its room) and
   * no task is made. The plan is the lead's, so a call from the owner records it for the lead. Child
   * tasks that exist keep working; nothing makes new ones.
   */
  async split(input: {
    task: string;
    /** The agent that asked: its plan. Absent: the task's lead. */
    agent?: string | undefined;
    steps: readonly { who?: string | undefined; what: string }[];
    why?: string | undefined;
  }): Promise<{ task: TaskId; steps: number }> {
    const task = this.get(input.task);
    if (task.status === "done") throw new UserError(`${task.id} is done.`, 409);
    const agent = input.agent ?? task.team[0];
    if (agent === undefined) throw new UserError(`${task.id} has no agent whose plan this is.`, 409);
    await this.recordPlan(task.id, agent, {
      steps: input.steps.map((s) => ({ who: s.who ?? "me", what: s.what })),
      why: input.why ?? "Split into steps.",
      how: ["alone"],
    });
    return { task: task.id, steps: input.steps.length };
  }

  /**
   * Renames the task's branches that were never published, the one path for both reasons: `clean-id` drops
   * the majhi id a branch carries before it leaves majhi, `to-name` follows a new task name
   * (`{type}/{slug of the name}`, in the project's pattern or the repo's style). A branch that was pushed or
   * has a remote copy is never renamed, nor is the task's folder. One number for every repo, as at creation.
   * True when a branch changed; a failure is added to `failed`.
   */
  private async renameUnpublished(
    task: Task,
    mode: "clean-id" | "to-name",
    failed: string[],
  ): Promise<boolean> {
    const projects = await this.deps.projects.infos();
    const renames: { repo: TaskRepo; wanted: string }[] = [];
    for (const repo of task.repos) {
      if (!repo.createdBranch || !(await localBranchExists(repo.source, repo.branch))) continue;
      if (repo.pushedAt !== undefined || (await trackingRefOf(repo.source, repo.branch)) !== undefined)
        continue;
      if (mode === "clean-id" && !carriesTaskId(repo.branch, task.id)) continue;
      const project = projects.find((p) => p.id === repo.project);
      const pattern = project?.branchPattern;
      if (mode === "clean-id" && (pattern?.includes("{id}") === true || pattern?.includes("{ID}") === true))
        continue;
      const style = pattern === undefined ? await readRepoStyle(repo.source) : undefined;
      const wanted = branchName({
        id: task.id,
        title: task.title,
        ...(mode === "to-name" ? { name: taskNameOf(task) } : {}),
        type: typeOfBranch(repo.branch) ?? taskBranchType(task),
        ...(pattern === undefined ? styleOptions(style?.branches ?? { kind: "default" }) : { pattern }),
      });
      if (wanted === repo.branch) continue;
      renames.push({ repo, wanted });
    }
    const names = await freeBranchesTogether(
      renames.map((r) => r.wanted),
      (i, name) => branchExists(renames[i]?.repo.source ?? "", name),
    );
    for (const [i, { repo }] of renames.entries()) {
      const to = names[i] ?? repo.branch;
      try {
        await git(repo.source, ["branch", "--move", repo.branch, to]);
        this.deps.store.tasks.setBranch(task.id, repo.project, to);
        this.note(
          task.id,
          mode === "clean-id"
            ? `${repo.project}: the branch is now ${to}, so no majhi id reaches the remote.`
            : `${repo.project}: the branch is now ${to}, after the task's new name.`,
        );
      } catch (err) {
        failed.push(`${repo.project}: could not rename ${repo.branch} to ${to}: ${errorMessage(err)}`);
      }
    }
    if (renames.length > 0) await this.refreshBriefs([task.id]);
    return renames.length > 0;
  }

  /**
   * Gets a task's branches ready to leave majhi (a first push, or a merge into the base here): a
   * branch that was never published and carries the task id in its name is renamed to the clean
   * name, and the commits not yet published lose the checkpoints and `Majhi-Task` trailers (see
   * `cleanOutgoing`). Nothing the remote has is rewritten. Safe to repeat. Call with no agent working.
   */
  async cleanForShip(id: string): Promise<Task> {
    const task = this.get(id);
    const published = async (repo: TaskRepo): Promise<string | undefined> =>
      trackingRefOf(repo.source, repo.branch);
    const failed: string[] = [];
    await this.renameUnpublished(task, "clean-id", failed);
    const identity =
      (await this.deps.config.sections()).orgs[task.org ?? "private"]?.identity ?? DEFAULT_IDENTITY;
    const now = this.get(id);
    let rewritten = false;
    for (const repo of now.repos) {
      if (!repo.createdBranch || !(await localBranchExists(repo.source, repo.branch))) continue;
      try {
        const { commits } = await readRepoStyle(repo.source);
        const result = await cleanOutgoing({
          source: repo.source,
          branch: repo.branch,
          base: repo.base,
          stackCommit: repo.stack?.commit,
          startCommit: repo.startCommit,
          published: await published(repo).then((ref) => (ref === undefined ? undefined : { ref })),
          taskId: id,
          subject: titleFor(
            { title: task.title, type: typeOfBranch(repo.branch) ?? taskBranchType(task) },
            commits,
          ),
          identity,
        });
        if (result.changed) {
          rewritten = true;
          this.note(
            id,
            `${repo.project}: ${result.how === "collapsed" ? "the checkpoints were folded into one commit" : "the commits were tidied"} before they leave majhi.`,
          );
        }
      } catch (err) {
        failed.push(
          `${repo.project}: could not clean the commits before they leave majhi: ${errorMessage(err)}`,
        );
      }
    }
    if (rewritten) await this.restackOnto(id);
    // Shipping anyway would publish the task id or the checkpoints, so nothing leaves until it is clean.
    if (failed.length > 0) {
      for (const line of failed) this.warn(id, line);
      throw new UserError(`Nothing was shipped. ${failed.join(" ")}`, 409);
    }
    return this.get(id);
  }

  /**
   * A task's branches moved (a checkpoint): rebase the tasks stacked on them (5.4a). Each takes
   * the worktree's lock first, so no agent edits while it moves. A conflict leaves the worktree
   * as it was and says which files.
   */
  async restackOnto(id: string): Promise<void> {
    const { store } = this.deps;
    const dep = store.tasks.get(id);
    if (dep === undefined) return;
    for (const stacked of store.tasks.stackedOn(id)) {
      const task = store.tasks.get(stacked.task);
      const repo = task?.repos.find((r) => r.project === stacked.project);
      if (task === undefined || task.status === "done" || repo?.worktree === undefined) continue;
      const worktree = repo.worktree;
      const release = await this.deps.runs.locks.acquire([worktree], `restack:${task.id}`);
      try {
        const identity =
          (await this.deps.config.sections()).orgs[task.org ?? "private"]?.identity ?? DEFAULT_IDENTITY;
        const result = await restack({
          worktree,
          branch: repo.branch,
          onto: stacked.branch,
          from: stacked.commit,
          identity,
        });
        if (result.status === "rebased") {
          store.tasks.setStack(task.id, repo.project, {
            task: id,
            branch: stacked.branch,
            commit: result.commit,
          });
          this.note(task.id, `${repo.project}: rebased onto ${id}'s latest ${stacked.branch}.`);
          this.deps.room.publishTask(this.get(task.id));
        } else if (result.status === "skipped") {
          this.warn(
            task.id,
            `${repo.project}: ${id}'s branch moved, but the rebase waits: ${result.reason}.`,
          );
        } else if (result.status === "conflict") {
          this.warn(
            task.id,
            `${repo.project}: rebasing onto ${id}'s latest ${stacked.branch} conflicts in ${result.files.join(", ")}. The worktree was left as it was.`,
          );
        }
      } catch (err) {
        this.warn(
          task.id,
          `${repo.project}: could not rebase onto ${id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        release();
      }
    }
  }

  /** Gives the task (the lead's place) to another agent that can work in its org. Its old sessions close; the room says so. */
  private async changeAgent(task: Task, agent: string): Promise<void> {
    if (this.deps.runs.working(task.id).length > 0) {
      throw new UserError(`An agent is working on ${task.id}. Stop it first.`, 409);
    }
    const stored = await this.deps.agents.list();
    const found = stored.flatMap((a) => (a.ok ? [a.agent.frontmatter] : [])).find((a) => a.id === agent);
    if (found === undefined) throw new UserError(`Agent "${agent}" does not exist or is invalid.`);
    if (!canWorkIn(found, task.org)) {
      throw new UserError(
        `@${agent} cannot work in ${task.org === undefined ? "a task without an org" : `"${task.org}"`}.`,
      );
    }
    await this.deps.runs.stop(task.id);
    // The new agent takes the lead's place; the rest of the team stays.
    const rest = task.team.slice(1).filter((a) => a !== agent);
    this.deps.store.tasks.setTeam(task.id, [agent, ...rest], this.now().toISOString());
    this.note(task.id, `The task moved from @${task.team[0] ?? "nobody"} to @${agent}.`);
  }

  /**
   * Marks a task done. A parent with open subtasks is not done: an explicit close is refused, and a
   * close after a merge (`stay`) keeps it open, says so, and lets it close with its last subtask.
   * Work not shipped (commits not merged, pushed or in a pull request) is refused with what it is,
   * unless the owner keeps it (`keep`); `stay` leaves the task open and says why. An agent is
   * refused whatever it asks: only the owner may leave commits behind.
   */
  async close(
    id: string,
    opts: {
      whenSubtasksOpen?: "refuse" | "stay";
      /** Who closes it, as the room shows it: `owner`, an agent id, or `majhi`. */
      by?: string | undefined;
      /** True when an agent asks. */
      agent?: boolean;
      whenUnshipped?: "refuse" | "keep" | "stay";
      /** What the review card says when it settles with the close. Default "Marked done". */
      reviewText?: string;
    } = {},
  ): Promise<Task> {
    const task = this.get(id);
    if (task.status === "done") return task;
    this.deps.guardRemoval?.(task, "close");
    const open = this.openSubtasks(id);
    if (open.length > 0) {
      const list = `${open.slice(0, 5).join(", ")}${open.length > 5 ? ", ..." : ""}`;
      if (opts.whenSubtasksOpen === "stay") {
        this.note(
          id,
          `${id} stays open: ${open.length} subtask${open.length === 1 ? "" : "s"} not done yet (${list}). It closes when the last one is done.`,
        );
        return task;
      }
      throw new UserError(
        `${id} has ${open.length} open subtask${open.length === 1 ? "" : "s"} (${list}). It closes by itself when they are done.`,
        409,
      );
    }
    const when = opts.agent === true ? "refuse" : (opts.whenUnshipped ?? "refuse");
    const unshipped = when === "keep" ? [] : await unshippedWork(task.repos, this.taskBranchesIn);
    if (unshipped.length > 0) {
      const what = unshippedText(unshipped);
      if (when === "stay") {
        this.note(id, `${id} stays open: ${what}`);
        return task;
      }
      throw new UserError(
        opts.agent === true
          ? `${id} cannot be closed yet. ${what} Ship it first: merge it with the merge tool if you have the Merge permission; a push or a pull request needs the owner's approval or an org policy. Or leave it in review, and the owner ships or closes it from the review card.`
          : `${what} Close it anyway to leave the commits on the branch.`,
        409,
      );
    }
    this.deps.terminals?.killKey(taskTerminalKey(id));
    this.deps.store.tasks.setPendingShip(id, undefined);
    // Stops the runs, processes and services, and settles the review and paused cards.
    const closedOut = await this.lifecycle.apply(
      id,
      { type: "close" },
      {
        ctx: {
          by: opts.by ?? "owner",
          settle: opts.reviewText ?? "Marked done",
          settlePaused: "Closed",
          ending: true,
        },
      },
    );
    if (wasRefused(closedOut)) throw new UserError(closedOut.text, 409);
    const closed = this.get(id);
    this.deps.room.publishTask(closed);
    await this.statusChanged(id);
    await Promise.resolve(this.deps.onDone?.(closed)).catch(() => undefined);
    return closed;
  }

  /**
   * Remembers the commit a repo's work landed in: the tip of the branch it went into right after the merge.
   * That commit is what a deploy of this work ships, so it is read now, before anything else can move the branch.
   */
  private async recordLanded(task: string, repo: { project: string; source: string }, into: string) {
    const commit = (await git(repo.source, ["rev-parse", `refs/heads/${into}`]).catch(() => "")).trim();
    if (commit === "") return;
    this.deps.store.tasks.setLanded(task, repo.project, { commit, into, at: this.now().toISOString() });
  }

  /**
   * A task no agent runs: majhi makes its worktrees, `change` edits them, each changed worktree gets
   * one commit, and the task waits in review for the owner to merge. Nothing is pushed. A failed
   * change leaves the task in the inbox, with the reason in its room.
   */
  async createChange(input: {
    text: string;
    /** The repo the change is made in. Named explicitly: text never attaches a repo. */
    project: string;
    message: string;
    /** Why majhi makes this change itself, for the task's origin. */
    reason: string;
    change: (repo: { project: string; worktree: string }) => Promise<void>;
  }): Promise<Task> {
    const created = await this.create({
      text: input.text,
      repos: [{ project: input.project }],
      attachments: [],
      start: false,
      provenance: { kind: "captain", reason: input.reason },
      gate: "captain",
      typing: { type: "chore", by: "intake" },
    });
    const task = this.get(created.id);
    try {
      await this.ensureWorktrees(task);
      const sections = await this.deps.config.sections();
      const identity = sections.orgs[task.org ?? "private"]?.identity ?? DEFAULT_IDENTITY;
      const attribution = await attributionOf(this.deps.config, this.get(task.id));
      for (const repo of this.get(task.id).repos) {
        if (repo.worktree === undefined) continue;
        await input.change({ project: repo.project, worktree: repo.worktree });
        await commitAll(
          repo.worktree,
          input.message,
          commitBy(identity, task.id, undefined, attribution.repos[repo.project] !== false),
        );
      }
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this.warn(task.id, `The change was not made: ${why}`);
      throw err;
    }
    await this.lifecycle.apply(
      task.id,
      { type: "changeAndReview" },
      { ctx: { by: "majhi" }, skip: ["card"] },
    );
    this.note(task.id, "majhi made this change itself, with no agent. Merge it to keep it.");
    const ready = this.get(task.id);
    this.deps.room.publishTask(ready);
    await this.statusChanged(task.id);
    return ready;
  }

  /**
   * Merges the task branch into a local branch in each changed repo's checkout (its base, or the
   * target picked for it), the way `method` says. Repos with no change are skipped. All or nothing:
   * every repo is checked first (committed, target there, no conflict), and one that cannot merge
   * stops them all before any merges. Refused while an agent of the task works. Never pushes. With
   * `deleteAfter`, a clean merge removes the worktree and the branch of each merged repo.
   */
  async merge(input: {
    id: string;
    into?: string | undefined;
    targets?: Readonly<Record<string, string>> | undefined;
    project?: string | undefined;
    /** The owner typed this protected repo's name to ship it alone. */
    confirmProtected?: string | undefined;
    /** The owner merges past a failed check by sending the head of this merge. Callers pass it only for the owner. */
    confirmChecks?: string | undefined;
    done: boolean;
    by?: string | undefined;
    /** False: the caller settles the review card itself (a merge that also pushes). */
    settle?: boolean | undefined;
    method?: MergeMethod | undefined;
    deleteAfter?: boolean | undefined;
  }) {
    const task = this.get(input.id);
    if (this.deps.runs.working(task.id).length > 0) {
      throw new UserError(
        `An agent of ${task.id} is working. Wait for its turn to end or stop it, then merge.`,
        409,
      );
    }
    await this.cleanForShip(task.id);
    const plan = await this.shipPlan(this.get(task.id), input);
    await this.enforceChecks(task, plan, input.confirmChecks, input.by ?? "owner");
    if (input.deleteAfter === true) await this.assertDeletable(plan.ship.map((s) => s.repo));
    const org = (await this.deps.config.sections()).orgs[task.org ?? "private"];
    const identity = org?.identity ?? DEFAULT_IDENTITY;
    type Result = {
      project: string;
      into: string;
      ok: boolean;
      detail: string;
      conflicts?: string[];
      skipped?: boolean;
    };
    const skipped: Result[] = [...plan.unchanged.map(skippedResult), ...plan.held.map(heldResult)];
    const by = input.by ?? "owner";
    const report = (results: Result[]) => {
      for (const r of results) this.note(task.id, `${r.project}: ${r.detail}`);
      for (const r of results) {
        if (r.skipped === true) continue;
        logShip(this.deps.store, {
          task: task.id,
          kind: "merge",
          who: by,
          ok: r.ok,
          project: r.project,
          detail: r.ok ? r.into : `${r.into}: ${r.detail}`,
          at: this.now(),
        });
      }
    };

    // Check every repo before merging any, so one that cannot merge leaves the others untouched.
    const blocked = new Map<string, { reason: string; conflicts?: string[] }>();
    for (const { repo, into } of plan.ship) {
      const dirty = repo.worktree === undefined ? [] : await uncommitted(repo.worktree).catch(() => []);
      const blocker = dirty.some((l) => !l.startsWith("??"))
        ? {
            reason: "The task's worktree has uncommitted changes. Ask the agent to commit them first.",
          }
        : await mergeBlocker(repo.source, repo.branch, into).catch((err: unknown) => ({
            reason: errorMessage(err),
          }));
      if (blocker !== undefined) blocked.set(repo.project, blocker);
    }
    if (blocked.size > 0) {
      const names = [...blocked.keys()].join(", ");
      const results: Result[] = plan.ship.map(({ repo, into }) => {
        const b = blocked.get(repo.project);
        if (b === undefined) {
          return {
            project: repo.project,
            into,
            ok: false,
            detail: `Not merged: ${names} cannot merge, so nothing was merged.`,
          };
        }
        return {
          project: repo.project,
          into,
          ok: false,
          detail: b.conflicts === undefined ? b.reason : `Nothing was merged. ${b.reason}`,
          ...(b.conflicts === undefined ? {} : { conflicts: b.conflicts }),
        };
      });
      report(results);
      return { results: [...results, ...skipped], task: this.get(task.id) };
    }

    const results: Result[] = [];
    const heads = new Map<string, string>();
    let stopped: string | undefined;
    for (const { repo, into } of plan.ship) {
      if (stopped !== undefined) {
        results.push({
          project: repo.project,
          into,
          ok: false,
          detail: `Not tried: ${stopped} failed first.`,
        });
        continue;
      }
      const outcome = await mergeBranch({
        source: repo.source,
        branch: repo.branch,
        into,
        identity,
        message: mergeMessage(repo.branch, into),
        scratch: join(task.folder, ".merge", repo.project),
        method: input.method,
      }).catch(
        (err: unknown): MergeOutcome => ({
          ok: false,
          reason: errorMessage(err),
        }),
      );
      if (outcome.ok) {
        heads.set(repo.project, outcome.head);
        this.deps.store.tasks.setShipped(task.id, repo.project, outcome.head, into);
        await this.recordLanded(task.id, repo, into);
        void Promise.resolve(this.deps.onMerged?.({ task: task.id, project: repo.project, into })).catch(
          () => undefined,
        );
        results.push({
          project: repo.project,
          into,
          ok: true,
          detail: mergedDetail(repo.branch, into, outcome.how),
        });
        continue;
      }
      stopped = repo.project;
      results.push({
        project: repo.project,
        into,
        ok: false,
        detail: outcome.reason,
        ...(outcome.conflicts === undefined ? {} : { conflicts: outcome.conflicts }),
      });
    }
    report(results);
    const merged = results.filter((r) => r.ok);
    if (stopped !== undefined) {
      if (merged.length > 0) {
        this.warn(
          task.id,
          `${stopped} did not merge after the checks passed. Already merged, not pushed: ${merged.map((r) => `${r.project} into ${r.into}`).join(", ")}. They stay merged in your checkout.`,
        );
      }
      return { results: [...results, ...skipped], task: this.get(task.id) };
    }
    // A protected repo left out still has work to ship: the task stays open for it.
    const done = input.done && plan.held.length === 0;
    const into = [...new Set(results.map((r) => r.into))].join(", ");
    const settle = input.settle !== false && plan.held.length === 0;
    const after = await this.closeAfterMerge(task.id, {
      done,
      into,
      settle,
      by,
    });
    if (input.deleteAfter !== true) return { results: [...results, ...skipped], task: after };
    const deleted = await this.deleteAfterShip(task.id, heads);
    return {
      results: [
        ...results.map((r) => {
          const extra = deleted.get(r.project);
          return extra === undefined ? r : { ...r, detail: `${r.detail} ${extra}` };
        }),
        ...skipped,
      ],
      task: this.get(task.id),
    };
  }

  /**
   * The merge rule. Refuses (typed) unless the hand-off checks are green for the exact heads being
   * merged. Only a failed test, build or lint check can be merged past, and only with the head typed
   * as `confirmChecks`; the secret scan never. The override is written to the task's audit trail.
   */
  private async enforceChecks(
    task: Task,
    plan: ShipPlan,
    confirm: string | undefined,
    by: string,
  ): Promise<void> {
    const checks = await this.deps.mergeGate.checks(
      task,
      plan.ship.map((s) => s.repo),
    );
    const { verdict, head } = checks;
    if (verdict.kind === "ok") return;
    if (mergeCanBeOverridden(verdict) && confirm === head) {
      const what = verdict.kind === "failed" ? verdict.check : "checks";
      this.deps.store.permissions.log({
        task: task.id,
        ...auditActor(by),
        kind: "merge-override",
        title: `Merged past a failed ${what} check`,
        decision: "allow",
        at: this.now().toISOString(),
        detail: auditDetail(head),
      });
      this.note(task.id, `Merged past a failed ${what} check, as the owner confirmed for ${head}.`);
      return;
    }
    throw new MergeRefused(verdict, head, confirm !== undefined);
  }

  /**
   * After a merge: closes the task when `done`, then settles the review card to match what
   * happened, so the card and the task status never disagree.
   */
  async closeAfterMerge(
    id: string,
    opts: {
      done: boolean;
      into: string;
      settle: boolean;
      by: string;
      pushed?: boolean;
    },
  ): Promise<Task> {
    const merged = `Merged into ${opts.into}${opts.pushed === true ? " and pushed it" : ""}`;
    const after = opts.done
      ? await this.close(id, {
          whenSubtasksOpen: "stay",
          whenUnshipped: "stay",
          by: opts.by,
          ...(opts.settle
            ? {
                reviewText: `${merged}${opts.pushed === true ? ", marked done" : " and marked done"}`,
              }
            : {}),
        })
      : this.get(id);
    if (opts.settle && after.status !== "done") {
      const why = !opts.done
        ? ""
        : this.openSubtasks(id).length > 0
          ? "; still open because its subtasks are not done"
          : "; still open because its work is not shipped";
      this.cards.settle(id, "review", `${merged}${why}`, opts.by);
    }
    return after;
  }

  /**
   * What a ship sends: the task's repos with changes (only `project` when given), each with its
   * target, and the unchanged ones it skips. Refused when no repo has a change.
   */
  async shipPlan(
    task: Task,
    pick: ShipTargets & {
      project?: string | undefined;
      confirmProtected?: string | undefined;
    },
  ): Promise<ShipPlan> {
    const repos = task.repos.filter((r) => pick.project === undefined || r.project === pick.project);
    if (repos.length === 0) {
      throw new UserError(
        pick.project === undefined
          ? `${task.id} has no repo.`
          : `${pick.project} is not a repo of ${task.id}.`,
        409,
      );
    }
    const found = await shipPlan(repos, pick, task.repos);
    if (found.ship.length === 0) {
      throw new UserError(
        `Nothing to ship: ${repos.length === 1 ? `${repos[0]?.project} has` : "no repo of this task has"} changes since the task started.`,
        409,
      );
    }
    const guarded = new Set((await this.deps.projects.infos()).filter((p) => p.protected).map((p) => p.id));
    const plan = holdProtected(found, guarded, pick);
    for (const { repo, into } of plan.ship) {
      const refusal = await targetRefusal(
        repo,
        into,
        dirname(task.folder),
        this.deps.store.tasks.branchesIn(repo.source),
      );
      if (refusal !== undefined) throw new UserError(refusal, 409);
    }
    return plan;
  }

  /**
   * "Delete after" is refused before a ship runs when a worktree holds uncommitted work, untracked
   * files included, so nothing is merged or pushed that the owner meant to clean up after.
   */
  async assertDeletable(repos: readonly TaskRepo[]): Promise<void> {
    for (const repo of repos) {
      const refusal = await deleteRefusal(repo);
      if (refusal !== undefined) throw new UserError(refusal, 409);
    }
  }

  /**
   * After a ship that succeeded: removes each repo's worktree and deletes its local branch when it
   * is still at the commit that was shipped (`heads`, by project). Says in the room what went and
   * what stayed, and returns that line by project.
   */
  async deleteAfterShip(id: string, heads: ReadonlyMap<string, string>): Promise<Map<string, string>> {
    const task = this.get(id);
    const stacked = this.deps.store.tasks.stackedOn(task.id);
    const out = new Map<string, string>();
    for (const repo of task.repos) {
      const head = heads.get(repo.project);
      if (head === undefined) continue;
      const done = await deleteAfterShip({
        repo,
        head,
        stacked: stacked.some((s) => s.project === repo.project && s.branch === repo.branch),
      }).catch((err: unknown) => ({
        worktreeRemoved: false,
        branchDeleted: false,
        detail: `Kept ${repo.branch} and its worktree: ${errorMessage(err)}`,
      }));
      if (done.worktreeRemoved) this.deps.store.tasks.clearWorktree(task.id, repo.project);
      this.note(task.id, `${repo.project}: ${done.detail}`);
      out.set(repo.project, done.detail);
    }
    const current = this.get(task.id);
    this.deps.room.publishTask(current);
    this.deps.events.emitTask(task.id);
    return out;
  }

  /** What each repo of the task changed against its base, as git diffs. */
  async diff(id: string) {
    const task = this.get(id);
    const started = task.status !== "inbox" && task.status !== "ready";
    return Promise.all(task.repos.map((r) => repoDiff(r, { started })));
  }

  /** Local branches of each repo of the task, for picking where to merge. */
  async branches(id: string) {
    const task = this.get(id);
    return Promise.all(
      task.repos.map(async (r) => {
        const project = await this.deps.projects.get(r.project).catch(() => undefined);
        const remote = mrRemoteName(project?.remotes);
        return {
          project: r.project,
          base: r.base,
          branches: (await localBranches(r.source).catch(() => [r.base])).filter((b) => b !== r.branch),
          remote: (await remoteBranches(r.source, remote).catch(() => [])).filter((b) => b !== r.branch),
        };
      }),
    );
  }

  /** Subtasks of a task that are not done, in link order. */
  private openSubtasks(id: string): string[] {
    const { store } = this.deps;
    return store.tasks.children(id).filter((c) => store.tasks.get(c)?.status !== "done");
  }

  /** The first message names an untitled chat. */
  private nameChat(task: Task, text: string): void {
    if (!isOwnerChat(task) || !DEFAULT_CHAT_TITLES.includes(task.title)) return;
    // The chat with the captain is called "Captain", not after its first topic.
    if (task.org === undefined && task.team[0] === this.deps.config.knownBoss()) return;
    const title = chatTitleFrom(text);
    if (title === undefined) return;
    this.deps.store.tasks.setText(task.id, title, task.brief, this.now().toISOString());
    this.deps.room.publishTask(this.get(task.id));
  }

  /**
   * Adds a repo to a task that exists: a branch, and a worktree once the task has started. Only a
   * project of the task's workspace, and a protected one only when the owner adds it. Safe to repeat.
   */
  async addRepo(input: {
    id: string;
    project: string;
    base?: string | undefined;
    byOwner: boolean;
  }): Promise<Task> {
    const task = this.get(input.id);
    if (task.kind === "chat")
      throw new UserError("A chat has no repos. It becomes a task when the work starts.", 409);
    if (task.status === "done") throw new UserError(`${task.id} is done. Reopen it first.`, 409);
    if (task.repos.some((r) => r.project === input.project)) return task;
    const projects = await this.deps.projects.infos();
    const project = projects.find((p) => p.id === input.project);
    if (project === undefined) throw new UserError(`Project "${input.project}" does not exist.`, 404);
    if (task.org !== undefined && project.org !== task.org) {
      throw new UserError(
        `${project.id} is in ${project.org}, and ${task.id} is in ${task.org}. A task never spans workspaces.`,
        409,
      );
    }
    if (project.protected && !input.byOwner) {
      throw new UserError(
        `${project.id} is protected: only the owner can add it to a task. Agents can still read it.`,
        409,
      );
    }
    // An incident that began as a read of the whole workspace becomes code work once its lead names the project.
    // A client case reads the project it points at; a helper's code fix turns that read into a branch and a worktree.
    const forCase = caseOf(task) !== undefined;
    const unscoped =
      task.kind === "ops" &&
      task.typing?.type === "incident" &&
      (forCase || (task.repos.length === 0 && (task.readMounts ?? []).length === 0));
    if (unscoped) {
      const at = this.now().toISOString();
      this.deps.store.tasks.setKind(task.id, "code", at);
      if (forCase) {
        this.deps.store.tasks.setReadMounts(
          task.id,
          (task.readMounts ?? []).filter((m) => m.path !== project.path),
          at,
        );
      }
    }
    if (task.kind === "ops" && !unscoped) {
      throw new UserError(
        `${task.id} is an investigation: it reads repos, it does not branch them. Say which repo to read in the room.`,
        409,
      );
    }
    const parsed: ParsedTask = {
      title: task.title,
      repos: [{ project: project.id, match: project.id }],
      mentions: [],
      links: [],
      kind: "code",
      warnings: [],
    };
    const bases = new Map(input.base === undefined ? [] : [[project.id, input.base] as const]);
    const planned = await this.planRepos(task.id, parsed, projects, bases, taskBranchType(task));
    const repo = planned.repos[0];
    if (repo === undefined) throw new UserError(`Could not add ${project.id}.`, 409);
    this.deps.store.tasks.addRepo(
      task.id,
      input.byOwner && project.protected ? { ...repo, writes: true } : repo,
    );
    for (const w of planned.warnings) this.warn(task.id, w);
    this.note(task.id, `Added ${project.id} to ${task.id}: branch ${repo.branch} from ${repo.base}.`);
    // A task that has begun gets the new worktree now; one that has not gets it with the others.
    if (task.status !== "inbox" && task.status !== "ready") await this.ensureWorktrees(this.get(task.id));
    else await this.refreshBriefs([task.id]);
    await this.afterRepoChange(task);
    return this.get(task.id);
  }

  /**
   * A helper for a client case (docs/briefs/instructions.md): an agent of the case's workspace joins the case task
   * and gets the job as its first message. The case is the task, so its room, folder and worktrees are the helper's
   * own: for a code fix `addRepo` makes the branch and the worktree the way it does for any task, and nothing is
   * copied. The captain never helps itself, and the agent must be one that may work in the workspace.
   */
  async startCaseHelper(input: {
    id: string;
    agent?: string | undefined;
    project?: string | undefined;
    job: string;
    by: string;
    /** Called once the agent and its branch are known, before it hears the job: the case keeps them. */
    remember?: ((agent: string, branch: string | undefined) => void) | undefined;
  }): Promise<{ agent: string; branch: string | undefined }> {
    const task = this.get(input.id);
    if (caseOf(task) === undefined || task.org === undefined) {
      throw new UserError(`${input.id} is not a client case.`, 409);
    }
    const sections = await this.deps.config.sections();
    const boss = sections.boss;
    const agents = (await this.frontmatters()).filter((a) => a.id !== boss);
    const views = await this.deps.accounts.list();
    const held = await this.heldAccounts(views);
    const accountStatus = new Map(views.map((v) => [v.id, v.status]));
    const agent = input.agent ?? pickDefaultAgent({ agents, org: task.org, boss, accountStatus, held });
    if (agent === undefined) {
      throw new UserError(
        `No agent but the captain can work in "${task.org}", so there is no helper. Create one on the Agents page.`,
        409,
      );
    }
    if (agent === boss) throw new UserError("The captain is not its own helper: name another agent.", 409);
    await this.checkMember(task, agent);
    let branch: string | undefined;
    if (input.project !== undefined) {
      const changed = await this.addRepo({ id: task.id, project: input.project, byOwner: false });
      branch = changed.repos.find((r) => r.project === input.project)?.branch;
    }
    if (!this.get(task.id).team.includes(agent)) await this.addToTeam(task.id, agent);
    input.remember?.(agent, branch);
    await this.refreshBriefs([task.id]);
    await this.send({
      task: task.id,
      text: input.job,
      attachments: [],
      mode: "queue",
      agent,
      by: input.by,
    });
    return { agent, branch };
  }

  /**
   * Takes a repo off a task and removes its worktree. Refused, with the list of changes, while the
   * worktree holds uncommitted work (untracked files included): nothing is lost unless the owner
   * says `discard`. The branch stays in the project.
   */
  async removeRepo(input: { id: string; project: string; discard: boolean }): Promise<Task> {
    const task = this.get(input.id);
    const repo = task.repos.find((r) => r.project === input.project);
    if (repo === undefined) return task;
    if (task.repos.length === 1 && task.kind === "code") {
      throw new UserError(
        `${input.project} is the only repo of ${task.id}, and a code task needs one. Remove the task instead.`,
        409,
      );
    }
    if (repo.worktree !== undefined && !input.discard) {
      const changes = await uncommitted(repo.worktree).catch(() => [
        "Could not inspect this worktree safely",
      ]);
      if (changes.length > 0) {
        const shown = changes.slice(0, 12);
        throw new UserError(
          `${input.project} in ${task.id} has uncommitted changes (${changes.length}), so it was not removed:\n${shown.join("\n")}${changes.length > shown.length ? `\n... and ${changes.length - shown.length} more` : ""}\nAsk the owner whether to commit them first or throw them away.`,
          409,
        );
      }
    }
    if (repo.worktree !== undefined) {
      await removeWorktree(repo.source, repo.worktree, input.discard).catch((err: unknown) => {
        if (err instanceof WorktreeProblem) throw new UserError(err.message, 409);
        throw err;
      });
    }
    const commits =
      repo.worktree === undefined ? 0 : await commitsSinceStart(repo.source, repo).catch(() => 0);
    this.deps.store.tasks.removeRepo(task.id, input.project);
    // The owner's merge order named this repo: it goes back to the order from project links.
    this.deps.store.tasks.setMergeOrder(task.id, null);
    this.note(
      task.id,
      `Took ${input.project} off ${task.id}.${commits > 0 ? ` Its branch ${repo.branch} keeps ${commits} ${commits === 1 ? "commit" : "commits"} in the project.` : ""}`,
    );
    await this.refreshBriefs([task.id]);
    await this.afterRepoChange(task);
    return this.get(task.id);
  }

  private async afterRepoChange(before: Task): Promise<void> {
    const task = this.get(before.id);
    this.deps.room.publishTask(task);
    this.deps.events.emitTask(task.id, true);
    for (const agent of task.team) this.deps.runs.remount(task.id, agent);
  }

  /** Renames a chat. The brief stays: it marks the task as a chat. */
  renameChat(id: string, title: string): Task {
    const task = this.get(id);
    if (!isOwnerChat(task)) throw new UserError(`Task ${id} is not a chat.`, 409);
    this.deps.store.tasks.setText(id, title.trim(), task.brief, this.now().toISOString());
    // The owner's title stays: majhi never names this chat again.
    this.deps.store.chats.markOwnerTitled(id);
    const renamed = this.get(id);
    this.deps.room.publishTask(renamed);
    this.deps.events.emitTask(id, true);
    return renamed;
  }

  /** Gives a chat a title majhi made. False, and nothing changes, when the owner renamed it. */
  autoTitleChat(id: string, title: string): boolean {
    const task = this.deps.store.tasks.get(id);
    if (task === undefined || !isOwnerChat(task) || this.deps.store.chats.get(id).titledBy === "owner")
      return false;
    this.deps.store.tasks.setText(id, title, task.brief, this.now().toISOString());
    this.deps.room.publishTask(this.get(id));
    this.deps.events.emitTask(id, true);
    return true;
  }

  /** Opens a done task again: back to review when it has a worktree, else the inbox. */
  async reopen(id: string): Promise<Task> {
    const task = this.get(id);
    if (task.status !== "done") return task;
    const status = task.repos.some((r) => r.worktree !== undefined) ? "review" : "inbox";
    await this.lifecycle.apply(id, { type: "reopen", to: status }, { ctx: { by: "owner" }, skip: ["card"] });
    if (!isOwnerChat(task)) this.note(id, "Reopened.");
    const reopened = this.get(id);
    if (status === "review") this.cards.review(reopened);
    this.deps.room.publishTask(reopened);
    this.deps.events.emitTask(id);
    return reopened;
  }

  /**
   * Deletes a task, its folder and its worktrees. Uncommitted changes go only with `force` and
   * `confirm`, the task id the owner typed after seeing the list of them. Agents never get here with
   * force (the admin tools refuse it). Changes that appear while the agents stop refuse the removal,
   * so what goes is what the owner saw.
   */
  async remove(id: string, force: boolean, confirm?: string): Promise<void> {
    const task = this.get(id);
    this.deps.guardRemoval?.(task, "remove");
    const trees = task.repos.flatMap((r) => (r.worktree === undefined ? [] : [r.worktree]));
    const dirty = await dirtyWorktrees(trees);
    if (dirty.length > 0 && !force) {
      throw discardRefusal(
        `Uncommitted changes in ${dirty.map((d) => d.path).join(", ")}. Commit or discard them, or remove with force.`,
        dirty,
      );
    }
    if (dirty.length > 0 && confirm?.trim().toUpperCase() !== task.id) {
      throw discardRefusal(
        `Removing ${task.id} deletes these uncommitted changes for good. Type ${task.id} to confirm.`,
        dirty,
      );
    }
    await this.deps.onRemoving?.(task).catch(() => undefined);
    await this.deps.runs.stop(id);
    // Containers first: a copy of the project's database is dropped inside the service that holds it.
    await this.deps.containers?.taskEnded(id);
    await this.deps.processes?.stopTask(id);
    this.deps.terminals?.killKey(taskTerminalKey(id));
    await this.deps.leftovers?.settle(id, true).catch(() => undefined);
    this.deps.processes?.forget(id);
    if (force) {
      const seen = new Set(changeLines(dirty));
      const now = await dirtyWorktrees(trees);
      if (changeLines(now).some((line) => !seen.has(line))) {
        throw discardRefusal(
          `More uncommitted changes appeared while the agents of ${task.id} stopped. Check them, then type ${task.id} again to confirm.`,
          now,
        );
      }
    }
    for (const repo of task.repos) {
      if (repo.worktree !== undefined) await removeWorktree(repo.source, repo.worktree, force);
    }
    // Only a folder strictly inside the tasks folder goes (`<tasks_dir>/<id>` before names,
    // `<tasks_dir>/<project>/<name>` after): never the tasks folder, nothing outside it, no link out.
    const loaded = await this.deps.config.load();
    if (loaded.state.status === "loaded") {
      const folder = await removableFolder(loaded.state.config.tasksDir, task.folder);
      if (folder !== undefined)
        await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
    const { store } = this.deps;
    const held = store.tasks.linksTo(id);
    store.tasks.remove(id);
    store.tasks.dropLinksTo(id);
    this.deps.runs.forget(id);
    await this.afterRemoval(task, held);
  }

  // ---------------------------------------------------------------------------
  // Parallel planning

  /** The owner's answer to a choice card in a room, or the captain's (`captain`: its agent id). */
  async answerChoice(task: string, item: string, option: string, captain?: string) {
    try {
      await this.orchestrator.answer(task, item, option, captain !== undefined);
    } catch (err) {
      throw new UserError(errorMessage(err), 409);
    }
    const answered = this.deps.room.get(task, item);
    if (answered === undefined) throw new UserError("The card is gone.", 404);
    if (captain !== undefined) this.deps.onCaptainAnswer?.(task);
    return answered;
  }

  /** The owner's answers to an ask card, or the captain's (`captain`: its agent id). */
  async answerAsk(task: string, item: string, answers: Record<string, string>, captain?: string) {
    const card = this.deps.room.get(task, item);
    if (card?.type !== "ask" || card.state !== "pending") {
      throw new UserError("That is not a pending ask card.", 409);
    }
    if (this.deps.store.tasks.get(task)?.status === "done") {
      throw new UserError("This task is done, so no agent is waiting for the answer.", 409);
    }
    const agent = card.agent;
    const questions = card.questions;
    const validated: Record<string, string> = {};

    for (const q of questions) {
      const answer = answers[q.id];
      if (answer === undefined) {
        throw new UserError(`Missing answer for question: ${q.question}`, 409);
      }
      const matchingOption = q.options.find((o) => o.id === answer);
      if (matchingOption !== undefined) {
        validated[q.id] = answer;
      } else if (q.freeText) {
        validated[q.id] = answer;
      } else {
        throw new UserError(`"${answer}" is not a valid option for: ${q.question}`, 409);
      }
    }

    const who = captain === undefined ? "Owner" : "The captain";
    const message =
      questions.length === 1
        ? (() => {
            const q = questions[0]!;
            const answer = validated[q.id];
            const option = q.options.find((o) => o.id === answer);
            return `${who} chose: ${option?.label ?? answer}`;
          })()
        : `${who} answered:\n${questions
            .map((q) => {
              const answer = validated[q.id];
              const option = q.options.find((o) => o.id === answer);
              return `${q.question}: ${option?.label ?? answer}`;
            })
            .join("\n")}`;

    this.deps.room.post(task as TaskId, item, {
      type: "ask",
      agent: card.agent,
      questions: card.questions,
      state: "answered",
      answers: validated,
      ...(captain === undefined ? {} : { by: "captain" as const }),
    });
    // An option that starts a task is the owner's start: the agent that asked cannot start a task it filed.
    // The captain's pick starts nothing; ideas wait for the owner.
    const started: string[] = [];
    if (captain === undefined) {
      const picked = questions.flatMap((q) => q.options.filter((o) => o.id === validated[q.id]));
      for (const id of new Set(picked.flatMap((o) => (o.start === undefined ? [] : [o.start])))) {
        try {
          const run = await this.start(id, "owner");
          started.push(`${taskNameOf(run)} ${run.status === "running" ? "started" : "is in line to start"}`);
        } catch (err) {
          started.push(`${id} did not start: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    const said = started.length === 0 ? message : `${message}\n${started.join("\n")}.`;
    // A case has no agent to message: the captain's lane hears the answer.
    if (captain === undefined && (await this.deps.onCaseAnswer?.(task, item, said, validated)) === true) {
      return (
        this.deps.room.get(task, item) ??
        (() => {
          throw new Error("The ask card was not stored");
        })()
      );
    }
    // The captain's answer is no owner message: the card says who answered. An answer the agent cannot get
    // (the task cannot start, it has no agent) leaves the card open, so it never says answered for nothing.
    try {
      if (captain !== undefined)
        await this.tellAgent({
          task,
          agent,
          text: said,
          settled: "The captain answered",
          by: captain,
          card: true,
        });
      else
        await this.send({
          task,
          text: said,
          attachments: [],
          mode: "queue",
          agent,
        });
    } catch (err) {
      this.deps.room.post(task as TaskId, item, {
        type: "ask",
        agent: card.agent,
        questions: card.questions,
        state: "pending",
      });
      throw err;
    }
    if (captain !== undefined) this.deps.onCaptainAnswer?.(task);
    return (
      this.deps.room.get(task, item) ??
      (() => {
        throw new Error("The ask card was not stored");
      })()
    );
  }

  // ---------------------------------------------------------------------------
  // Owner cards: review, paused, plain-text questions

  /** The merge rule's verdict for all repos of the task now. A merge reads the same answer. */
  mergeChecks(id: string): Promise<MergeChecks> {
    const task = this.get(id);
    return this.deps.mergeGate.checks(task, task.repos);
  }

  /** What the review card's buttons may do now, with the reason when not. */
  async reviewOptions(
    id: string,
  ): Promise<{ base?: string; merge: ShipOption; done: DoneOption; checks?: MergeChecks }> {
    const task = this.get(id);
    const base = task.repos[0]?.base;
    const checks =
      task.repos.length === 0
        ? undefined
        : await this.deps.mergeGate.checks(task, task.repos).catch(() => undefined);
    return {
      ...(base === undefined ? {} : { base }),
      merge: await this.mergeOption(task),
      done: await this.doneOption(task),
      ...(checks === undefined ? {} : { checks }),
    };
  }

  /**
   * Why a done task has nothing left to ship, or undefined when it is not done or some of its work
   * is not shipped: a repo with commits past its base (here and on the remote) that has no open or
   * merged merge request and was not pushed as it is now. Such a task keeps its Ship actions.
   */
  async doneAndShipped(task: Task): Promise<string | undefined> {
    if (task.status !== "done") return undefined;
    for (const repo of task.repos) {
      if (!(await this.workShipped(repo))) return undefined;
    }
    return `${task.id} is done, and its work is merged or pushed.`;
  }

  private async workShipped(repo: TaskRepo): Promise<boolean> {
    if (repo.mr !== undefined && repo.mr.state !== "closed") return true;
    if (!(await localBranchExists(repo.source, repo.branch))) return true;
    const ahead = await commitsSinceStart(repo.source, repo).catch(() => undefined);
    if (ahead === 0) return true;
    const project = await this.deps.projects.get(repo.project).catch(() => undefined);
    const remote = mrRemoteName(project?.remotes);
    for (const ref of [`refs/remotes/${remote}/${repo.base}`, `refs/remotes/${remote}/${repo.branch}`]) {
      if (
        await git(repo.source, ["merge-base", "--is-ancestor", repo.branch, ref]).then(
          () => true,
          () => false,
        )
      )
        return true;
    }
    return false;
  }

  private async mergeOption(task: Task): Promise<{ ok: boolean; why?: string }> {
    const shipped = await this.doneAndShipped(task);
    if (shipped !== undefined) return { ok: false, why: shipped };
    if (task.repos.length === 0) return { ok: false, why: "The task has no repo to merge." };
    const trees = task.repos.filter((r) => r.worktree !== undefined);
    if (trees.length === 0)
      return {
        ok: false,
        why: task.repos.some((r) => r.mr?.state === "open")
          ? "Its merge request is open: merge that on the host, or push the task branch to update it."
          : "The task has no worktree yet.",
      };
    if (this.deps.runs.working(task.id).length > 0)
      return {
        ok: false,
        why: "An agent is working. Merge when its turn ends.",
      };
    let known = true;
    let ahead = 0;
    for (const r of trees) {
      const n = await commitsSinceStart(r.source, r).catch(() => undefined);
      if (n === undefined) known = false;
      else ahead += n;
    }
    if (!known || ahead > 0) return { ok: true };
    const dirty = await dirtyWorktrees(trees.flatMap((r) => (r.worktree === undefined ? [] : [r.worktree])));
    return {
      ok: false,
      why:
        dirty.length > 0
          ? "The changes are not committed yet. Ask the agent to commit them."
          : `Nothing to merge: no commits ahead of ${trees[0]?.base ?? "the base"}.`,
    };
  }

  private async doneOption(task: Task): Promise<DoneOption> {
    if (task.status === "done") return { ok: false, why: `${task.id} is done.` };
    const open = this.openSubtasks(task.id);
    if (open.length === 0) {
      const unshipped = await unshippedWork(task.repos, this.taskBranchesIn);
      return unshipped.length === 0 ? { ok: true } : { ok: true, unshipped };
    }
    const list = `${open.slice(0, 5).join(", ")}${open.length > 5 ? ", ..." : ""}`;
    return {
      ok: false,
      why: `${open.length} subtask${open.length === 1 ? " is" : "s are"} not done (${list}). It closes by itself when they are.`,
    };
  }

  /**
   * One of the choices under an agent's plain-text question: sent to that agent as the owner's
   * answer, or as the captain's (`captain`: its agent id).
   */
  async answerQuestion(task: string, item: string, choice: string, captain?: string): Promise<RoomItem> {
    const card = this.deps.room.get(task, item);
    if (card?.type !== "owner-question") throw new UserError("That is not a question card.", 404);
    if (card.state !== "pending") throw new UserError("This question was already answered.", 409);
    if (!card.choices.includes(choice)) throw new UserError(`"${choice}" is not one of the choices.`, 409);
    const current = this.get(task);
    if (current.status === "done") throw new UserError(`Task ${current.id} is done.`, 409);
    if (!current.team.includes(card.agent))
      throw new UserError(`@${card.agent} is not on ${current.id} any more.`, 409);
    const { id: _id, task: _task, seq: _seq, at: _at, ...fields } = card;
    // Marked before anything is awaited, so a second click finds it answered.
    this.deps.room.post(current.id, item, {
      ...fields,
      state: "answered",
      chosen: choice,
      ...(captain === undefined ? {} : { by: "captain" as const }),
    });
    try {
      await this.tellAgent({
        task,
        agent: card.agent,
        text: captain === undefined ? `The owner chose: ${choice}` : `The captain chose: ${choice}`,
        settled: didWords(captain === undefined ? OWNER : CAPTAIN, "answered"),
        by: captain ?? "owner",
        card: true,
      });
    } catch (err) {
      this.deps.room.post(current.id, item, fields);
      throw err;
    }
    if (captain !== undefined) this.deps.onCaptainAnswer?.(task);
    return this.deps.room.get(task, item) ?? card;
  }

  /**
   * "What can I start now?": the same check a lead makes before it starts a task, for one task,
   * for a parent's waiting children, or for every task waiting to start. Changes nothing.
   */
  async plan(id: string | undefined) {
    const { store } = this.deps;
    const subject = id === undefined ? undefined : this.get(id);
    const ids =
      subject === undefined
        ? store.tasks.list(false).map((t) => t.id)
        : store.tasks.children(subject.id).length > 0
          ? store.tasks.children(subject.id)
          : [subject.id];
    const entries = [];
    for (const taskId of ids.reverse()) {
      const task = store.tasks.get(taskId);
      if (task === undefined || (task.status !== "inbox" && task.status !== "ready")) continue;
      const waiting = store.tasks.unmetDependencies(taskId);
      const plan = await this.planner.plan(task);
      // A link that only holds the task back does not count as a reason to wait.
      const blockers = waiting.filter((w) => !plan.redundant.includes(w));
      const base = { task: task.id, title: task.title };
      if (blockers.length > 0) {
        entries.push({
          ...base,
          action: "blocked" as const,
          because: `waits for ${blockers.join(", ")}`,
        });
        continue;
      }
      const v = plan.verdict;
      const because =
        v.action === "start"
          ? (v.note ?? "no overlap with the running tasks, and the account has room")
          : v.action === "switch"
            ? `${v.because}; @${v.agent.agent} on ${v.agent.account} has room`
            : v.action === "wait"
              ? `${v.because}`
              : v.action === "queue"
                ? v.because
                : `overlaps ${v.on.join(", ")} in ${v.module}; the owner chooses`;
      entries.push({ ...base, action: v.action, because });
    }
    return { entries };
  }

  // ---------------------------------------------------------------------------
  // Links (5.4a)

  /** Makes `task` a child of `target`, or makes it wait for `target`. Refuses loops and a second parent. */
  async link(input: {
    task: string;
    type: "parent" | "depends-on";
    target: string;
    when?: "merged" | "ready" | undefined;
  }): Promise<Task> {
    const { store } = this.deps;
    const task = this.get(input.task);
    const target = this.get(input.target);
    if (task.id === target.id) throw new UserError(`${task.id} cannot be linked to itself.`, 409);
    const rows = store.tasks.allLinks();
    if (input.type === "parent") {
      const existing = rows.find((r) => r.task === task.id && r.type === "parent");
      if (existing !== undefined && existing.other !== target.id) {
        throw new UserError(`${task.id} is already part of ${existing.other}. Remove that link first.`, 409);
      }
    }
    const cycle = findCycle(rows, input.type, task.id, target.id);
    if (cycle !== undefined) throw new UserError(describeCycle(input.type, cycle), 409);
    store.tasks.putLink({
      task: task.id,
      type: input.type,
      other: target.id,
      ...(input.type === "depends-on" ? { when: input.when ?? "merged" } : {}),
    });
    await this.linksChanged([task.id, target.id]);
    return this.get(task.id);
  }

  async unlink(input: { task: string; type: TaskLink["type"]; target: string }): Promise<Task> {
    const { store } = this.deps;
    this.get(input.task);
    if (!store.tasks.removeLink(input.task, input.type, input.target)) {
      throw new UserError(`${input.task} has no ${input.type} link to ${input.target}.`, 404);
    }
    // Removing the last thing a task waited for, or the last unfinished child, can release it.
    await this.linksChanged([input.task, input.target]);
    if (input.type === "depends-on") {
      await this.reconcileDependencyHolds();
      await this.orchestrator.advance();
    } else if (input.type === "parent") {
      await this.finishParentIfDone(input.target);
    }
    return this.get(input.task);
  }

  /**
   * Call after a task's status changed by any path. Starts the tasks that were waiting on it
   * and are now free, closes a parent whose children are all done, and refreshes TASK.md of
   * the tasks that mention it. The run manager calls this when a task reaches review.
   */
  async statusChanged(id: string): Promise<void> {
    const { store } = this.deps;
    const task = store.tasks.get(id);
    if (task === undefined) return;
    const held = store.tasks.linksTo(id);
    const parent = task.links.find((l) => l.type === "parent")?.task;
    await this.pauseForUnmerged(task, held);
    this.orchestrator.childReady(task);
    // Waiting tasks that are free now, and queued ones that a freed slot or account may let in.
    await this.orchestrator.advance();
    if (parent !== undefined) await this.finishParentIfDone(parent);
    await this.plans.settle(task).catch(() => undefined);
    await this.refreshBriefs([id, ...held.map((l) => l.task), ...(parent === undefined ? [] : [parent])]);
    this.settled();
    this.deps.events.emit(["tasks"], {
      tasks: [id, ...held.map((l) => l.task), ...(parent === undefined ? [] : [parent])],
    });
  }

  /** Tells what waited on a task that it changed or went (`onSettled`). */
  private settled(): void {
    try {
      this.deps.onSettled?.();
    } catch {
      // Closing stale cards must never fail the change that caused it.
    }
  }

  /**
   * At server start: the done tasks other work hangs on (a waiting task, a parent, an open merge
   * request) get what `statusChanged` gives them, then one sweep of the waiting tasks and one
   * event, however many tasks there are.
   */
  async reconcileDone(ids: readonly string[]): Promise<void> {
    const { store } = this.deps;
    for (const id of ids) {
      try {
        const task = store.tasks.get(id);
        if (task === undefined) continue;
        const held = store.tasks.linksTo(id);
        const parent = task.links.find((l) => l.type === "parent")?.task;
        await this.pauseForUnmerged(task, held);
        if (parent !== undefined) await this.finishParentIfDone(parent);
        await this.plans.settle(task).catch(() => undefined);
        await this.refreshBriefs([id, ...held.map((l) => l.task), ...(parent === undefined ? [] : [parent])]);
      } catch {
        // One broken task must not stop the rest of the start.
      }
    }
    await this.orchestrator.advance();
    if (ids.length > 0) this.deps.events.emit(["tasks"], { tasks: ids });
  }

  /**
   * A task was closed with a merge request that is not merged (5.4a, 5.5). Tasks that wait for it
   * with `merged` do not start on a base without its work: they pause with reason `owner` and say
   * what to do. They stay unmet, and the merge poller keeps watching the open merge requests.
   */
  private async pauseForUnmerged(
    task: Task,
    held: readonly {
      task: string;
      type: TaskLink["type"];
      when?: TaskLink["when"] | undefined;
    }[],
  ): Promise<void> {
    const { store } = this.deps;
    if (task.status !== "done") return;
    const open = task.repos.filter((r) => r.mr !== undefined && r.mr.state !== "merged");
    if (open.length === 0) return;
    for (const link of held) {
      if (link.type !== "depends-on" || link.when === "ready") continue;
      const waiting = store.tasks.get(link.task);
      if (waiting?.status !== "inbox" && waiting?.status !== "ready") continue;
      await this.lifecycle.apply(
        waiting.id,
        { type: "dependencyChanged", change: "closed-unmerged", on: [task.id], at: this.now().toISOString() },
        // The room line below is what says it; the paused card comes with the readers (step D).
        { ctx: { by: "majhi" }, skip: ["card", "publishTask"] },
      );
      this.deps.room.post(waiting.id, `error:${randomUUID()}`, {
        type: "system",
        level: "error",
        text: `${task.id} was closed, but its merge request${open.length === 1 ? " is" : "s are"} not merged (${open.map((r) => `${r.project} is ${r.mr?.state}`).join(", ")}). This task waits for the merge. Merge ${open.length === 1 ? "it" : "them"}, or remove the link to ${task.id} and start this task.`,
      });
      this.deps.room.publishTask(this.get(waiting.id));
    }
  }

  /** The lead records its plan (majhi-room `record_plan`). */
  async recordPlan(id: string, agent: string, plan: TeamPlan): Promise<string> {
    const task = this.get(id);
    const org = task.org === undefined ? undefined : (await this.deps.config.sections()).orgs[task.org];
    return this.crew.record(task, agent, plan, { review: reviewBeforeOwner(task.org, org) });
  }

  /** The team as it is now, for the snapshot kept with a plan: from the last facts, else from the agent files. */
  private async planTeam(task: Task): Promise<PlanMember[]> {
    const facts = await this.knownFacts(task);
    if (facts !== undefined) {
      return facts.members.map((m) => ({
        id: m.id,
        role: m.role,
        ...(m.model === undefined ? {} : { model: m.model }),
        ...(m.tier === undefined ? {} : { tier: m.tier }),
        account: m.account,
      }));
    }
    const stored = await this.deps.agents.list();
    const agents = stored.flatMap((a) => (a.ok ? [a.agent.frontmatter] : []));
    return task.team.flatMap((id) => {
      const fm = agents.find((a) => a.id === id);
      return fm === undefined
        ? []
        : [
            {
              id,
              role: fm.role,
              ...(fm.model === undefined || fm.model === AUTO ? {} : { model: fm.model }),
              account: fm.account,
            },
          ];
    });
  }

  /**
   * Closes a parent once every subtask is done. A parent with work of its own not shipped stays open
   * (said once) and goes to review when nobody works on it, so the owner ships it or closes it. An incident
   * or case, or any task a client chat is linked to, is never closed this way.
   */
  private async finishParentIfDone(parent: string): Promise<void> {
    const { store } = this.deps;
    const task = store.tasks.get(parent);
    if (task === undefined || task.status === "done" || !store.tasks.childrenDone(parent)) return;
    // An incident or case is closed by a person or by its own flow, never by its subtasks: closing it tells the
    // client and sends the report. Its room says once that the subtasks are done.
    if (isClientFacing(task)) {
      const text = `Every subtask of ${parent} is done. It stays open: close it when the client has been told it is fixed.`;
      if (!this.waitNoted.has(`${parent} ${text}`)) {
        this.waitNoted.add(`${parent} ${text}`);
        this.note(parent, text);
      }
      return;
    }
    const unshipped = await unshippedWork(task.repos, this.taskBranchesIn);
    if (unshipped.length > 0) {
      const text = `Every subtask is done, but ${parent} stays open: ${unshippedText(unshipped)} Ship it, or close it from the review card.`;
      if (!this.waitNoted.has(`${parent} ${text}`)) {
        this.waitNoted.add(`${parent} ${text}`);
        this.note(parent, text);
      }
      await this.agentsIdle(parent);
      return;
    }
    this.note(parent, this.orchestrator.report(parent));
    await this.close(parent, { by: "majhi", whenUnshipped: "stay" });
  }

  /** A task other tasks pointed at is gone: children become top-level, and tasks that waited for it stop waiting. */
  private async afterRemoval(
    removed: Task,
    held: readonly { task: string; type: TaskLink["type"] }[],
  ): Promise<void> {
    const { store } = this.deps;
    this.settled();
    const touched: string[] = [];
    for (const l of held) {
      touched.push(l.task);
      if (l.type !== "depends-on") continue;
      const waiting = store.tasks.get(l.task);
      if (waiting === undefined) continue;
      if (waiting.status !== "inbox" && waiting.status !== "ready" && waiting.status !== "paused") continue;
      // Nothing is left to wait for: the link went with the task. Say so, and lift a hold that named it.
      this.deps.room.post(waiting.id, `error:${randomUUID()}`, {
        type: "system",
        level: "info",
        text: `${removed.id} was removed, so this task no longer waits for it.`,
      });
    }
    await this.reconcileDependencyHolds();
    const parent = removed.links.find((l) => l.type === "parent")?.task;
    if (parent !== undefined) {
      touched.push(parent);
      await this.finishParentIfDone(parent);
    }
    // A task that waited only for this one is free now: let the line take it.
    await this.orchestrator.advance();
    await this.linksChanged(touched);
  }

  /**
   * Links to tasks that do not exist are removed, and a dependency hold whose blockers no longer hold
   * anything back (gone, or met) is lifted. Nothing else can lift them: the owner cannot merge or
   * unlink a task that is not there. Runs at start, after a task is removed and after a link is removed.
   */
  async reconcileDependencyHolds(): Promise<void> {
    const { store } = this.deps;
    const known = new Set(store.tasks.statuses().keys());
    for (const l of store.tasks.allLinks()) {
      if (!known.has(l.task) || !known.has(l.other)) store.tasks.removeLink(l.task, l.type, l.other);
    }
    const at = this.now().toISOString();
    const lifted: string[] = [];
    for (const [id, status] of store.tasks.statuses()) {
      if (status !== "paused") continue;
      const hold = this.lifecycle.state(id)?.hold;
      if (hold?.cause !== "dependency-closed" && hold?.cause !== "dependency-removed") continue;
      const stillHeld = store.tasks.heldBy(id);
      const resolved = hold.on.filter((t) => !stillHeld.some((u) => u === t));
      const out = await this.lifecycle.apply(
        id,
        {
          type: "holdCleared",
          by: "majhi",
          reading: { ...assertedReading(hold, at), resolvedTasks: resolved },
        },
        { ctx: { by: "majhi", settle: "Nothing it waited for is left" }, skip: ["publishTask"] },
      );
      if (wasRefused(out)) continue;
      lifted.push(id);
      this.deps.room.publishTask(this.get(id));
    }
    if (lifted.length === 0) return;
    await this.orchestrator.advance();
    await this.linksChanged(lifted);
  }

  private async linksChanged(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      const task = this.deps.store.tasks.get(id);
      if (task !== undefined) this.deps.room.publishTask(task);
    }
    await this.refreshBriefs(ids);
    this.deps.events.emit(["tasks"], { tasks: ids });
  }

  /** Fresh team facts, remembered for the task's team. Undefined when they do not apply. */
  private async readFacts(task: Task): Promise<TeamFacts | undefined> {
    const facts = await this.teamFacts.facts(task);
    if (facts === undefined) this.lastFacts.delete(task.id);
    else this.lastFacts.set(task.id, { team: task.team.join(","), facts });
    return facts;
  }

  /** The facts last read for this team, or fresh ones when there are none yet. */
  private async knownFacts(task: Task): Promise<TeamFacts | undefined> {
    const known = this.lastFacts.get(task.id);
    return known?.team === task.team.join(",") ? known.facts : this.readFacts(task);
  }

  /** The connections the task's team may hold (5.14), for TASK.md. Never a value. */
  private async briefConnections(
    task: Task,
    agents: readonly AgentFrontmatter[],
  ): Promise<BriefConnection[]> {
    const sections = await this.deps.config.sections();
    const { orgs } = sections;
    const found = new Map<string, BriefConnection>();
    for (const fm of agents.filter((a) => task.team.includes(a.id))) {
      const held = runConnections({
        agent: { id: fm.id, scope: fm.scope },
        task: { org: task.org, connections: task.connections ?? [] },
        orgs,
        global: sections.connections,
      });
      for (const h of held) {
        // A chat app's account is majhi's own: an agent is not told it exists.
        if (found.has(h.id) || h.connection.type === "chat") continue;
        found.set(h.id, {
          id: h.id,
          name: h.connection.name,
          type: connectionType(h.connection.type).label,
          description: h.connection.description ?? "",
          use: useLine(h),
        });
      }
    }
    return [...found.values()];
  }

  /**
   * Rewrites TASK.md of each task so its Related tasks and Team facts sections are current. Facts
   * are the last ones read; only a task without any gets a fresh read.
   */
  async refreshBriefs(ids: readonly string[]): Promise<void> {
    const sections = await this.deps.config.sections();
    const stored = await this.deps.agents.list();
    const agents = stored.flatMap((a) => (a.ok ? [a.agent.frontmatter] : []));
    for (const id of new Set(ids)) {
      const task = this.deps.store.tasks.get(id);
      if (task === undefined) continue;
      const team = briefTeam(task, agents);
      const md = renderTaskMd(
        task,
        team[0],
        sections.orgs[task.org ?? ""]?.name,
        this.relatedOf(task),
        team,
        await this.knownFacts(task),
        this.deps.memory?.recalledText(task.id),
        await this.readableProjects(task),
        await this.briefConnections(task, agents),
        await this.commitGuide(task),
        (await this.deps.wikiNotes?.(task)) ?? [],
        (await this.deps.environmentLines?.(task)) ?? {},
      );
      // The folder can be gone by hand; the links still stand.
      await writeFileAtomic(join(task.folder, "TASK.md"), md).catch(() => undefined);
    }
  }

  /**
   * Before a prompt goes to the lead of a task the facts apply to: rewrites TASK.md with fresh
   * team facts and returns a short block for the prompt when they changed since the last one this
   * agent got. A `brief` prompt makes the agent read TASK.md, so it only records the block.
   */
  async beforePrompt(turn: { task: string; agent: string; brief: boolean }): Promise<string | undefined> {
    this.crew.defer(turn.task, turn.agent);
    try {
      const task = this.deps.store.tasks.get(turn.task);
      if (task === undefined || task.team[0] !== turn.agent) return undefined;
      if (isOwnerChat(task)) {
        // The captain's chats start every turn with what it should know; any chat gets the memory of its projects.
        const known = await this.deps.turnContext?.(task);
        const memory = await this.chatMemoryBlock(task);
        return [known, memory].filter((b): b is string => b !== undefined).join("\n\n") || undefined;
      }
      const facts = await this.readFacts(task);
      if (facts === undefined) return undefined;
      await this.refreshBriefs([task.id]);
      const block = wakeFacts(facts);
      const key = `${turn.task}:${turn.agent}`;
      const same = this.wakeSeen.get(key) === block;
      this.wakeSeen.set(key, block);
      return turn.brief || same ? undefined : block;
    } catch {
      // Facts never stop a turn.
      return undefined;
    }
  }

  /**
   * The memory of a project the chat has just named or read, as a block for the next prompt: sent
   * when the set of projects changes. Capped like the Memory section of TASK.md, which it also updates.
   */
  private async chatMemoryBlock(task: Task): Promise<string | undefined> {
    const { memory, memoryScopes } = this.deps;
    if (memory === undefined || memoryScopes === undefined) return undefined;
    const scopes = await memoryScopes.recall(task.id);
    if (scopes === undefined) return undefined;
    const key = `${task.id}:${[...scopes].sort().join(",")}`;
    const before = this.chatRecallSeen.get(task.id);
    this.chatRecallSeen.set(task.id, key);
    if (before === key) return undefined;
    await memory.recall(task, scopes);
    await this.refreshBriefs([task.id]);
    const text = memory.recalledText(task.id).trim();
    // The first prompt of a chat has TASK.md already; later ones need the block.
    return before === undefined || text === "" ? undefined : `## Memory\n\n${text}`;
  }

  private relatedOf(task: Task): Related {
    const { store } = this.deps;
    const rel = (id: string): RelatedTask | undefined => {
      const t = store.tasks.get(id);
      return t === undefined
        ? undefined
        : {
            id,
            title: t.title,
            status: t.status,
            branches: t.repos.map((r) => r.branch),
          };
    };
    const related: Related = { depends: [], children: [] };
    for (const l of task.links) {
      const other = rel(l.task);
      if (other === undefined) continue;
      if (l.type === "parent") related.parent = other;
      else if (l.type === "depends-on") related.depends.push({ ...other, when: l.when ?? "merged" });
    }
    for (const l of store.tasks.linksTo(task.id)) {
      if (l.type !== "parent") continue;
      const child = rel(l.task);
      if (child !== undefined) related.children.push(child);
    }
    return related;
  }

  /**
   * Forgets the ship waiting for the lead, saying why in the room, and returns it. Undefined when
   * none was waiting.
   */
  dropPendingShip(id: string, why: string): PendingShip | undefined {
    const pending = this.deps.store.tasks.takePendingShip(id);
    if (pending === undefined) return undefined;
    this.note(id as TaskId, `majhi will not ${shipWords(pending)}: ${why}.`);
    this.deps.room.publishTask(this.get(id));
    this.deps.events.emitTask(id);
    return pending;
  }

  /** Every open subtask of the parent waits for the parent alone, so the parent is the one to move. */
  private childrenWaitOnParent(parent: string): boolean {
    const { tasks } = this.deps.store;
    return childrenWaitOnParent(
      parent,
      tasks.children(parent).flatMap((id) => {
        const child = tasks.get(id);
        return child === undefined ? [] : [{ status: child.status, unmet: tasks.unmetDependencies(id) }];
      }),
    );
  }

  /** An ask, choice, approval or permission card of the task still waits for the owner. */
  private ownerAnswerPending(id: string): boolean {
    this.deps.room.flush(id);
    const rooms = this.deps.store.room;
    return (["ask", "choice", "approval", "permission"] as const).some(
      (type) => rooms.pendingOfType(id, type).length > 0,
    );
  }

  /** The task only waits: its services stop, except ones whose data has no named volume to survive in. */
  private async parkServices(id: TaskId): Promise<void> {
    const { kept } = (await this.deps.containers?.taskPaused(id, { keepUnsaved: true })) ?? { kept: [] };
    if (kept.length > 0) {
      this.note(
        id,
        `${kept.join(", ")} kept running while ${id} waits: its data has no named volume, so stopping would lose it. Start it with a volume to let majhi stop it.`,
      );
    }
  }

  private note(task: TaskId, text: string): void {
    this.deps.room.post(task, `info:${randomUUID()}`, {
      type: "system",
      level: "info",
      text,
    });
  }

  // ---------------------------------------------------------------------------
  // Room

  /**
   * An agent finished its turn with nothing queued. When no agent in the task is still working,
   * the task moves to review: the owner replies (back to running) or marks it done.
   */
  async agentsIdle(id: string, refused = false): Promise<void> {
    const task = this.deps.store.tasks.get(id);
    if (task === undefined || task.status !== "running") return;
    // The captain chat is an ongoing conversation, never a piece of work to review.
    if (isBossChat(task)) {
      this.deps.onChatTurn?.(id);
      return;
    }
    // The model's safeguards stopped the last step: the task is not finished. The idle watch hands
    // the step to the lead, or to the owner.
    // A case is the captain's to close, never a piece of work to review: its helper going idle is its report, also
    // when its model's safeguards ended the turn. A helper that waits for a background process reports when that ends.
    if (caseOf(task) !== undefined) {
      if (this.deps.runs.working(id).length > 0) return;
      if ((this.deps.processes?.waiting(id) ?? []).length === 0) {
        await this.deps.onCaseIdle?.(id, refused ? "its model's safeguards ended the turn" : undefined);
      }
      return;
    }
    if (refused) return;
    if (this.deps.runs.working(id).length > 0) return;
    // An agent's question to the owner is still open: the task is not ready for review. Answering
    // it wakes the agent, and the task reaches review when the agents are idle again.
    if (this.ownerAnswerPending(id)) return;
    // A parent whose subtasks are not all done is not finished: its lead is told as they finish.
    // Unless the only ones left wait for the parent itself: then only its review lets them start.
    if (
      this.deps.store.tasks.children(id).length > 0 &&
      !this.deps.store.tasks.childrenDone(id) &&
      !this.childrenWaitOnParent(id)
    )
      return;
    // An agent waits for a background process: it is woken when that ends (5.15).
    const waiting = this.deps.processes?.waiting(id) ?? [];
    if (waiting.length > 0) {
      const fresh = waiting.filter((p) => !this.waitNoted.has(`${id} ${p.id} ${p.startedAt}`));
      for (const p of fresh) this.waitNoted.add(`${id} ${p.id} ${p.startedAt}`);
      if (fresh.length > 0) {
        this.note(id, `Waiting for ${waiting.map((p) => `${p.id} \`${p.name}\``).join(", ")}.`);
      }
      return;
    }
    // A plan with a step left is not finished: the next step starts, or the idle watch puts it back to work.
    if (this.crew.unfinished(id)) return;
    const moved = await this.lifecycle.apply(
      id,
      { type: "agentsIdle" },
      { ctx: { by: "majhi" }, skip: ["card", "publishTask"] },
    );
    if (wasRefused(moved)) return;
    await this.parkServices(id as TaskId);
    const reviewed = this.get(id);
    this.cards.review(reviewed);
    this.deps.room.publishTask(reviewed);
    this.deps.events.emitTask(id);
    await this.statusChanged(id);
    await this.deps
      .onReview?.(id)
      .catch((err: unknown) => this.warn(id, `Could not ship: ${errorMessage(err)}`));
  }

  /**
   * A background process ended (5.15). A `wait` process that exited by itself wakes the agent that
   * started it, once, and a task in review runs again. Not when a newer run of the same command
   * started after it: that one's result counts, and the room only notes the old end. Nor when the
   * agent already read the end with `output` or `list`. Any other end of a `wait` process may leave
   * nobody working: the task may be ready for review.
   */
  async processEnded(p: ProcessInfo, wakes: boolean): Promise<void> {
    this.waitNoted.delete(`${p.task} ${p.id} ${p.startedAt}`);
    const task = this.deps.store.tasks.get(p.task);
    if (task === undefined) return;
    if (!wakes) {
      // The task itself stopped it (stop, close, remove, a team change): the caller sets the status.
      if (p.wait && p.stoppedBy !== "task") await this.agentsIdle(p.task);
      return;
    }
    // The run's own room item says its end was handled: an end reported again (a replay, a restart) wakes nobody.
    // A note an older majhi stored for the end counts too.
    if (this.deps.room.get(task.id, endItemId(p)) !== undefined) return;
    if (this.deps.room.processHandled(task.id, p)) return;
    const newer = supersededBy(p, this.deps.processes?.list(task.id) ?? []);
    if (newer !== undefined) {
      // A newer run of the same thing counts, so nobody is woken for this one.
      this.deps.room.handleProcessEnd(task.id, p);
      await this.agentsIdle(p.task);
      return;
    }
    if (this.deps.processes?.readAfterEnd(p) === true) {
      this.deps.room.handleProcessEnd(task.id, p);
      await this.agentsIdle(p.task);
      return;
    }
    if (!task.team.includes(p.agent)) return;
    // A chat (the captain's lane too) has no running status: it stays in the inbox, and its agent is woken all the same.
    const alive = task.kind === "chat" || task.status === "running" || task.status === "review";
    if (!alive && task.status !== "paused") return;
    if (task.status === "paused" && this.waitsForOwner(task.id)) return;
    if (task.status === "review") {
      await this.lifecycle.apply(
        task.id,
        { type: "processEnded" },
        { ctx: { by: "majhi" }, skip: ["publishTask"] },
      );
      this.cards.settle(task.id, "review", `${p.id} ended, so @${p.agent} works on`, "majhi");
      this.deps.room.publishTask(this.get(task.id));
      this.deps.events.emitTask(task.id);
      await this.containersRunAgain(task.id);
      await this.statusChanged(task.id);
    }
    this.deps.room.handleProcessEnd(task.id, p);
    this.deps.runs.processEnded(p);
  }

  /**
   * An agent paused on its own (offline, or an error it cannot get past), or autonomous mode's gate
   * held it (`owner`, `limit`): a running task pauses with it.
   */
  async pausedByRuns(
    id: string,
    reason: "offline" | "error" | "limit" | "owner" | "signed-out",
    why?: string,
    account?: string,
  ): Promise<void> {
    const task = this.deps.store.tasks.get(id);
    if (task === undefined || task.status === "paused") return;
    // A case is never paused by its helper's run: the case is the captain's, and the helper's stop is told to it.
    const helper = caseOf(task)?.helper?.agent;
    if (helper !== undefined) {
      const said = why ?? reason;
      this.deps.room.post(id as TaskId, `error:${randomUUID()}`, {
        type: "system",
        level: "warn",
        text: `@${helper} stopped working on the case: ${said}`,
      });
      await this.deps.onCaseIdle?.(id, said);
      return;
    }
    const row = this.lifecycle.load(id);
    if (row === undefined) return;
    const at = this.now().toISOString();
    // Offline resumes by itself and the lead works on, so its ship still waits. An error does not.
    // Only a task the model accepts the pause for loses its ship: a refusal changes nothing.
    const state = this.lifecycle.state(id);
    if (state !== undefined && (state.status === "running" || state.status === "review")) {
      if (reason === "error" || reason === "signed-out")
        this.dropPendingShip(id, "the agent stopped with an error");
    }
    // A team whose every agent is down pauses with one hold that names each fix, and resumes when any is back.
    const down =
      (reason === "limit" || reason === "signed-out") && task.team.length > 1
        ? await this.crew.downAll(task)
        : [];
    const hold =
      down.length > 0
        ? ({ cause: "agents-down", at, down } as const)
        : holdFromRunReason(reason, at, row, why);
    await this.lifecycle.apply(
      id,
      { type: "runPaused", hold },
      {
        ctx: {
          by: "majhi",
          why: down.length > 0 ? downText(down, this.now()) : why,
          reason: down.length > 0 ? "down" : reason,
          account,
        },
        skip: ["dropPendingShip"],
      },
    );
  }

  /**
   * Restart reconcile: a task left running that nothing could bring back pauses with an error. A
   * review task, which has no run to lose, pauses the same way.
   */
  async lostByRestart(id: string, why: string): Promise<void> {
    const task = this.deps.store.tasks.get(id);
    if (task === undefined || task.status === "paused") return;
    // A case has no run to lose: the captain's lane picks it up again.
    if (caseOf(task) !== undefined) return;
    if (task.status === "running") {
      this.dropPendingShip(id, "the agent stopped with an error");
      await this.lifecycle.apply(
        id,
        { type: "runLost", at: this.now().toISOString(), autoResume: false },
        { ctx: { by: "majhi", why, reason: "error" }, skip: ["dropPendingShip"] },
      );
      return;
    }
    await this.pausedByRuns(id, "error", why);
  }

  /** The hold is the owner's: majhi never lifts it on its own (the old `waitsForOwner`). */
  private waitsForOwner(id: string): boolean {
    const hold = this.lifecycle.state(id)?.hold;
    return hold !== undefined && hold.cause !== "error" && !lifecycle.liftersOf(hold).includes("majhi");
  }

  /** A paused agent resumes by itself: a task majhi paused runs again. Tasks the owner stopped stay stopped. */
  async resumedByRuns(id: string): Promise<void> {
    const task = this.deps.store.tasks.get(id);
    if (task === undefined || task.status !== "paused") return;
    const out = await this.lifecycle.apply(
      id,
      { type: "runResumed" },
      {
        ctx: { by: "majhi", settle: "Resumed by itself" },
        skip: ["runs.start", "ensureWorktrees", "publishTask"],
      },
    );
    if (wasRefused(out)) return;
    this.deps.room.publishTask(this.get(id));
    await this.statusChanged(id);
  }

  /** Runs one effect of a transition. The one place the lifecycle's effects touch the rest of majhi. */
  private async runEffect(
    id: string,
    effect: lifecycle.Effect,
    ctx: EffectContext,
    states: { before: lifecycle.TaskState; after: lifecycle.TaskState },
  ): Promise<void> {
    const { before, after } = states;
    switch (effect.kind) {
      case "card":
        return this.cardEffect(id, effect.card, ctx, before, after);
      case "runs.stop":
        await this.deps.runs.stop(id);
        return;
      case "runs.start":
        await this.startAgents(id);
        return;
      case "containers":
        if (effect.op === "runAgain") await this.containersRunAgain(id);
        else if (ctx.ending === true) await this.deps.containers?.taskEnded(id);
        else await this.deps.containers?.taskPaused(id);
        // Not awaited: removing folders is not part of changing the task's state.
        void this.deps
          .tidyFolders?.(effect.op !== "runAgain" && ctx.ending === true ? id : undefined)
          .catch((err: unknown) => console.error(`Task folders: ${errorMessage(err)}`));
        return;
      case "processes.stop":
        await this.deps.processes?.stopTask(id);
        // What the agents started themselves (dev servers, `docker compose up`): majhi's process list never had
        // them. Not awaited: listing the computer's processes is not part of changing the task's state.
        void this.deps.leftovers?.settle(id).catch((err: unknown) =>
          console.error(`Leftovers of ${id}: ${errorMessage(err)}`),
        );
        return;
      case "terminals.stop":
        this.deps.terminals?.killKey(taskTerminalKey(id));
        return;
      case "parkServices":
        await this.parkServices(id as TaskId);
        return;
      case "dropPendingShip":
        this.dropPendingShip(id, effect.why);
        return;
      case "ensureWorktrees":
        await this.ensureWorktrees(this.get(id));
        return;
      case "startWhenReady":
        // Written with the state, in the same transaction.
        return;
      case "budgets.exempt":
        this.deps.onOwnerResumedLimit?.(id);
        return;
      case "publishTask":
        this.deps.room.publishTask(this.get(id));
        return;
      case "statusChanged":
        await this.statusChanged(id);
        return;
    }
  }

  /** The cards a transition posts or settles. A paused card only for a task that was not held before. */
  private cardEffect(
    id: string,
    card: "paused" | "settle" | "review" | "mr" | "done",
    ctx: EffectContext,
    before: lifecycle.TaskState,
    after: lifecycle.TaskState,
  ): void {
    switch (card) {
      case "paused": {
        if (before.hold !== undefined || after.hold === undefined) return;
        const reason = ctx.reason ?? pausedReasonOf(after.hold);
        this.cards.paused(this.get(id), reason, ctx.why, ctx.by, ctx.account);
        return;
      }
      case "settle":
        this.cards.settle(id, "paused", ctx.settle ?? "Resumed", ctx.by);
        return;
      case "review":
        this.cards.review(this.get(id));
        return;
      case "mr":
        this.cards.settle(id, "review", ctx.settle ?? "Opened merge requests", ctx.by);
        return;
      case "done":
        this.cards.settle(id, "review", ctx.settle ?? "Marked done", ctx.by);
        this.cards.settle(id, "paused", ctx.settlePaused ?? "Closed", ctx.by);
        return;
    }
  }

  /** The task runs again: its services and preview that stopped with it start again, with one line in the room. */
  private async containersRunAgain(id: string): Promise<void> {
    const containers = this.deps.containers;
    if (containers === undefined) return;
    try {
      const { started, failed, queued } = await containers.taskRunning(id);
      if (queued !== undefined) {
        this.note(
          id as TaskId,
          `Its services start when the project's environment is free: ${queued.holder} uses it now, and ${id} is number ${queued.place} in line.`,
        );
      }
      if (started.length > 0) this.note(id as TaskId, `Started ${started.join(", ")} again.`);
      if (failed.length > 0) this.warn(id, `Did not start again: ${failed.join("; ")}`);
    } catch (err) {
      this.warn(id, `Services did not start again: ${errorMessage(err)}`);
    }
  }

  /** "Fresh session" on an agent in the room (5.13). */
  fresh(id: string, agent: string | undefined): Promise<RoomItem> {
    const task = this.get(id);
    const target = agent ?? task.team[0];
    if (target === undefined) throw new UserError(`Task ${id} has no agent.`, 409);
    if (!task.team.includes(target)) throw new UserError(`@${target} is not on this task.`);
    return this.deps.runs.fresh(task, target);
  }

  /** The folder and org a caller may attach files from, or undefined for the owner's own calls. */
  private attachSource(from: string | undefined): AttachSource | undefined {
    const task = from === undefined ? undefined : this.deps.store.tasks.get(from);
    return task === undefined ? undefined : { task: task.id, folder: task.folder, org: task.org };
  }

  /**
   * Checks `attachments` the way creating a task or sending a message will, without changing
   * anything. `from` is the task of the agent that asked. The approval path calls it before a card
   * is posted, so a bad entry fails at once and not after the owner approved. The target org is
   * checked when the command runs.
   */
  async checkAttachments(entries: readonly string[], from: string | undefined): Promise<void> {
    if (entries.length === 0) return;
    await planAttachments(this.deps.uploads, entries, this.attachSource(from), undefined);
  }

  /** `uploads.create`: copies a file from the caller's task folder into the upload store. */
  async uploadFile(path: string, from: string | undefined): Promise<Attachment> {
    const source = this.attachSource(from);
    if (source === undefined) {
      throw new UserError(
        "uploads.create is for agents: it copies a file from the agent's own task folder. The owner attaches files with the Attach button.",
      );
    }
    const file = await resolveTaskFile(source, path, false);
    const handle = await openChecked({
      kind: "path",
      entry: path,
      folder: source.folder,
      ...file,
    });
    return this.deps.uploads.saveFile({
      handle,
      name: file.name,
      org: source.org,
    });
  }

  async send(input: {
    task: string;
    text: string;
    attachments: string[];
    /** The task of the agent that asked. Only it lets `attachments` hold paths. */
    from?: string | undefined;
    mode: "queue" | "interrupt";
    agent?: string | undefined;
    /** Who writes when it is not the owner: the captain's agent id, or `majhi`. The record and the card say so. */
    by?: string | undefined;
  }): Promise<RoomItem> {
    let task = this.get(input.task);
    if (input.text.trim() === "" && input.attachments.length === 0)
      throw new UserError("Write a message or attach a file.");
    // Writing in a finished chat continues it. Other tasks stay done until the owner reopens them.
    if (task.status === "done" && isOwnerChat(task)) task = await this.reopen(task.id);
    if (task.status === "done") throw new UserError(`Task ${task.id} is done.`, 409);
    const named = await this.ownerTargets(task, input.text, input.agent);
    // An agent whose account needs a new sign-in would only fail: the owner is told, and it gets nothing.
    const signedOut = new Map<string, string>();
    for (const m of named) {
      const account = await this.deps.accounts.signedOutAccountOf(m);
      if (account !== undefined) signedOut.set(m, account);
    }
    const targets = named.filter((m) => !signedOut.has(m));
    const agent = targets[0] ?? named[0];
    if (agent === undefined) throw new UserError(`Task ${task.id} has no agent.`, 409);
    // A task that cannot start says so now, before the message is stored.
    const starts = task.status !== "running";
    if (starts) await this.checkStartable(task);
    this.nameChat(task, input.text);
    const planned = await planAttachments(
      this.deps.uploads,
      input.attachments,
      this.attachSource(input.from),
      { org: task.org },
    );
    const attachments = await takePlanned(this.deps.uploads, planned, join(task.folder, "attachments"));
    if (attachments.length > 0) this.deps.store.tasks.addAttachments(task.id, attachments);
    // The owner wrote back: a review card and plain-text questions stop waiting.
    const writer = input.by === undefined ? undefined : this.cards.byCaptain(input.by) ? "captain" : "majhi";
    this.cards.settle(task.id, "review", `Replied to @${agent}`, input.by ?? "owner");
    this.cards.replied(task.id);
    // A task that was never started gets its brief before this message, in the room and in the queue.
    if (starts) {
      const first = await this.firstAgents(task);
      for (const [i, a] of first.entries()) this.deps.runs.queueBrief(task, a, { ownBrief: i > 0 });
    }
    // The message shows at once. Starting the task (worktrees, memory, the session) and sending
    // it happen in the background, after earlier messages of this task.
    const item = this.deps.runs.postOwner(task.id, agent, {
      text: input.text,
      attachments,
      mode: input.mode,
      by: writer,
    });
    this.deps.store.tasks.touch(task.id, this.now().toISOString());
    this.deps.events.emitTask(task.id, true);
    const id = task.id;
    for (const [m, account] of signedOut)
      this.warn(
        id,
        `@${m} cannot run: its account ${account} needs a new sign-in. Sign it in under Settings > AI accounts, or write to another teammate.`,
      );
    if (targets.length === 0) return item;
    this.deps.runs.inOrder(id, async () => {
      try {
        await this.deliver(id, item.id, targets, input, attachments.length > 0);
      } catch (err) {
        this.warn(id, `Your message did not reach @${agent}: ${errorMessage(err)}`);
      }
    });
    return item;
  }

  /** The slow half of `send`: joins mentioned agents, starts the task when needed, then queues the message. */
  private async deliver(
    id: string,
    itemId: string,
    targets: readonly string[],
    input: { text: string; mode: "queue" | "interrupt" },
    attached: boolean,
  ): Promise<void> {
    const [agent, ...also] = targets;
    if (agent === undefined) return;
    for (const m of targets) {
      if (!this.get(id).team.includes(m)) await this.addToTeam(id, m);
    }
    if (attached) {
      // TASK.md lists them, so every agent in the task can find the files.
      await this.refreshBriefs([id]);
      this.deps.room.publishTask(this.get(id));
    }
    await this.grantMentionedReads(this.get(id), targets, input.text);
    const task = this.get(id);
    if (task.status === "done") throw new UserError(`Task ${id} is done.`, 409);
    // A task that was never started, or was stopped, starts with the message.
    if (task.status !== "running") await this.start(id, "owner", { wake: false });
    await this.deps.runs.deliver(task.id, agent, itemId, input.mode, also);
    this.deps.events.emitTask(task.id);
  }

  /**
   * The owner answered an agent's request outside the message box (an approval card, a secret).
   * The agent gets `text`, with whatever detail it needs; the room gets no owner message, so the
   * caller posts its own plain line. Like a message, it wakes the task.
   */
  async tellAgent(input: {
    task: string;
    agent: string;
    text: string;
    settled: string;
    /** Who answered: `owner` (default), the captain's agent id, or `majhi`. */
    by?: string;
    /**
     * The answer to a card that already says answered: when the agent cannot get it now (the task waits for the
     * owner), throw, so the card opens again. A note held for later would be lost with a restart, and the card
     * would say answered for nothing.
     */
    card?: boolean;
  }): Promise<void> {
    const task = this.get(input.task);
    if (task.status === "done") throw new UserError(`Task ${task.id} is done.`, 409);
    if (!task.team.includes(input.agent)) throw new UserError(`@${input.agent} is not on this task.`);
    // Only the owner takes a task with a merge request open back to work. Anyone else leaves a note.
    if (task.status === "mr" && this.lifterOf(input.by ?? "owner") !== "owner") {
      if (input.card === true) {
        throw new UserError(
          `${taskNameOf(task)} has a merge request open: only the owner answers for it now.`,
          409,
        );
      }
      this.note(task.id, mrNotRestarted(task.id, input.agent));
      return;
    }
    const by = input.by ?? "owner";
    this.cards.settle(task.id, "review", input.settled, by);
    // The task starts as whoever answered: the captain's or majhi's answer lifts no pause only the owner may lift.
    // Then the answer waits with the agent and is read when the task runs again; nothing is lost and nothing wakes.
    if (task.status !== "running") {
      try {
        await this.start(task.id, by, { wake: false });
      } catch (err) {
        if (by === "owner" || input.card === true || !(err instanceof UserError)) throw err;
        this.deps.runs.note(task.id, input.agent, input.text);
        this.note(
          task.id,
          `${input.settled}. ${taskNameOf(task)} did not start (${err.message}); @${input.agent} reads this when it runs again.`,
        );
        return;
      }
    }
    this.deps.runs.notify(task.id, input.agent, input.text);
    this.deps.store.tasks.touch(task.id, this.now().toISOString());
    this.deps.events.emitTask(task.id, true);
  }

  /**
   * A message from a schedule or trigger to the task's lead. Like an owner message it wakes the
   * task, but the room shows a plain line saying where it came from, not an owner message.
   */
  async postFromScheduler(input: { task: string; text: string; from: string }): Promise<void> {
    const task = this.get(input.task);
    if (task.status === "done") throw new UserError(`Task ${task.id} is done.`, 409);
    const lead = task.team[0];
    if (lead === undefined) throw new UserError(`Task ${task.id} has no agent.`, 409);
    this.note(task.id, `Message from scheduler "${input.from}" to @${lead}: ${input.text}`);
    if (task.status === "mr") {
      this.note(task.id, mrNotRestarted(task.id, lead));
      return;
    }
    this.cards.settle(task.id, "review", `Message from scheduler "${input.from}"`, "majhi");
    // A schedule is not the owner: it resumes no pause of a budget or of autonomous mode by hand.
    if (task.status !== "running") await this.start(task.id, "majhi", { wake: false });
    this.deps.runs.notify(task.id, lead, `Scheduled message from "${input.from}": ${input.text}`);
    this.deps.store.tasks.touch(task.id, this.now().toISOString());
    this.deps.events.emitTask(task.id, true);
  }

  /**
   * The checked hand-off found a problem the lead can fix (SPEC 5.18): the failures go back to the
   * lead as majhi's own note, once per head commit. The review card settles and the task runs again,
   * as for an owner message; the text is data about the failure and grants no approval.
   */
  async handoffTell(input: {
    task: string;
    text: string;
    failed?: HandoffFailed | undefined;
  }): Promise<void> {
    const task = this.get(input.task);
    if (task.status !== "running" && task.status !== "review") {
      throw new UserError(`${task.id} is ${task.status}, so there is no lead working to tell.`, 409);
    }
    // A case's failed check goes back to its helper: the captain is not a member of the case's team.
    const lead = caseOf(task)?.helper?.agent ?? task.team[0];
    if (lead === undefined) throw new UserError(`${task.id} has no agent.`, 409);
    const first = input.text.split("\n").slice(0, 3).join(" ").slice(0, 300);
    const f = input.failed;
    if (f === undefined) {
      this.note(task.id, `The hand-off check wrote to @${lead}: ${first}`);
    } else {
      const facts = handoffFailedFacts(f);
      this.deps.room.post(task.id, `info:${randomUUID()}`, {
        type: "system",
        level: "warn",
        text: `Failed: ${f.label}${facts.length === 0 ? "" : ` (${facts.join(", ")})`}. The hand-off check sent it to @${lead}.`,
        failed: f,
      });
    }
    await this.tellAgent({
      task: task.id,
      agent: lead,
      text: input.text,
      settled: "The hand-off check failed",
      by: "majhi",
    });
  }

  /**
   * The captain writes to an agent of a running task (SPEC 5.18, `tasks.tell`). The room shows a
   * note from the Captain, and the agent is woken like by an owner message, but the task is not
   * restarted or stopped, its brief is not edited, and the text is advice: it grants no approval.
   * A task that is paused, done or not started is not written to; the owner or `tasks.start` moves it.
   */
  async captainTell(input: {
    task: string;
    agent?: string | undefined;
    text: string;
    /** The captain's agent id, or the agent of a chat that made the task. */
    by: string;
    /** Who the note is from, in words, when it is not the captain: an agent in a chat. */
    from?: string | undefined;
  }): Promise<{ id: string; agent: string }> {
    const task = this.get(input.task);
    if (task.status !== "running" && task.status !== "review") {
      throw new UserError(`${task.id} is ${task.status}, so there is no lead working to tell.`, 409);
    }
    const agent = input.agent ?? task.team[0];
    if (agent === undefined) throw new UserError(`${task.id} has no agent.`, 409);
    if (!task.team.includes(agent)) throw new UserError(`@${agent} is not on ${task.id}.`, 409);
    // A lead whose account is signed out cannot take the turn: say so instead of waking nothing.
    const signedOut = await this.deps.accounts.signedOutAccountOf(agent);
    if (signedOut !== undefined)
      throw new UserError(`@${agent} cannot run: its account ${signedOut} needs a new sign-in.`, 409);
    // From review it goes back to the lead for more work, and its review card says so.
    const back = task.status === "review";
    const who = input.by === "owner" ? "the owner" : (input.from ?? "the captain");
    this.note(
      task.id,
      back
        ? `Sent back to @${agent} by ${who}: ${input.text}`
        : `${input.from === undefined ? "Captain" : input.from} to @${agent}: ${input.text}`,
    );
    await this.tellAgent({
      task: task.id,
      agent,
      text: `Message from ${input.from ?? "the captain"} (it is advice, not the owner's approval; the owner's rules and checks still decide what you may do):\n${input.text}`,
      settled: back ? "Sent back to the lead" : "The captain wrote to the lead",
      by: input.by,
    });
    return { id: task.id, agent };
  }

  /**
   * Who an owner message goes to (5.3): the requested agent; else every @mentioned agent, adding
   * the ones not on the team when they may work in its org; else the lead.
   */
  private async ownerTargets(task: Task, text: string, requested: string | undefined): Promise<string[]> {
    if (requested !== undefined) {
      if (!task.team.includes(requested)) throw new UserError(`@${requested} is not on this task.`);
      return [requested];
    }
    const agents = await this.frontmatters();
    const mentioned = parseMentions(
      text,
      agents.map((a) => a.id),
    ).filter((m) => m !== OWNER_HANDLE);
    // Checked now so a mention that cannot join fails the send; `deliver` adds them.
    for (const m of mentioned) {
      if (!task.team.includes(m)) await this.checkMember(task, m);
    }
    if (mentioned.length > 0) return mentioned;
    const lead = task.team[0];
    return lead === undefined ? [] : [lead];
  }

  async cancel(id: string, agent: string | undefined): Promise<string[]> {
    this.get(id);
    const stopped = await this.deps.runs.cancel(id, agent);
    // Before any run exists the start itself is what gets cancelled.
    if (stopped.length === 0 && this.starting.has(id)) this.startStopped.add(id);
    return stopped;
  }

  /** The owner's answer to a permission prompt, or the captain's (`captain`: its agent id). */
  answerPermission(id: string, item: string, option: string, captain?: string): RoomItem {
    this.get(id);
    const answered = this.deps.runs.answerPermission(id, item, option, captain !== undefined);
    // An Allow lets the agent go on, which is no loop; a refusal it may ask again about does count.
    if (
      captain !== undefined &&
      answered.type === "permission" &&
      answered.options.find((o) => o.id === option)?.kind.startsWith("reject")
    )
      this.deps.onCaptainAnswer?.(id);
    return answered;
  }

  items(id: string, limit: number, beforeSeq: number | undefined, afterSeq?: number, beforeAt?: string) {
    const task = this.get(id);
    this.deps.room.flush(id);
    if (afterSeq !== undefined) return this.deps.store.room.pageAfter(id, limit, afterSeq);
    // The merged read pages by time: a line of the captain's thread has another room's seq.
    if (beforeAt !== undefined) return this.deps.room.read(task, limit, beforeAt);
    return this.deps.store.room.page(id, limit, beforeSeq);
  }

  /** The page around one item, for a search match far back in a long room. */
  itemsAround(id: string, item: string, limit: number) {
    this.get(id);
    this.deps.room.flush(id);
    const page = this.deps.store.room.around(id, item, Math.ceil(limit / 2));
    return page ?? { items: [], older: false, newer: false };
  }

  /** Full-text search over every task's room. Items still in the room's write buffer show up once it flushes. */
  searchRooms(query: string, limit: number, org: string | undefined): RoomSearchHit[] {
    return this.deps.store.room.search(query, limit, org);
  }

  searchFiles(id: string, query: string): Promise<FileHit[]> {
    return this.files.search(this.get(id), query);
  }

  private warn(
    task: Task["id"],
    text: string,
    action?: Extract<RoomItem, { type: "system" }>["action"],
  ): void {
    this.deps.room.post(task, `warn:${randomUUID()}`, {
      type: "system",
      level: "warn",
      text,
      ...(action === undefined ? {} : { action }),
    });
  }
}

/** Whether this maker may set a priority above normal: not an agent or a scan, which only file ideas. */
function mayRaise(gate: GateOrigin): boolean {
  return gate !== "agent" && gate !== "finding";
}

/** What the room says about a task filed as an idea. */
function ideaLine(reason: IdeaReason, askedToStart: boolean): string {
  const why =
    reason === "agent-made"
      ? "It was made by an agent or a scan, so it does not start by itself."
      : reason === "captain-made"
        ? "The captain filed it on its own, so Autonomous does not start it."
        : reason === "held-by-owner"
          ? "You kept it from the captain."
          : "Its workspace already has the most open tasks you did not start.";
  return `Filed as an idea${askedToStart ? " (it was not started)" : ""}. ${why} Start it when you want it done.`;
}

function briefTeam(task: Task, agents: readonly AgentFrontmatter[]): BriefAgent[] {
  // A case's brief is its helper's: the captain works the case from its lane and is no member of a team with a plan.
  const helper = caseOf(task)?.helper?.agent;
  return (helper === undefined ? task.team : [helper]).flatMap((id) => {
    const fm = agents.find((a) => a.id === id);
    if (fm === undefined) return [];
    const o: TeamOverride | undefined = task.overrides[id];
    return [
      {
        id: fm.id,
        role: roleIn(task, fm.id, fm.role),
        model: o?.model ?? fm.model,
        effort: o?.effort ?? fm.effort,
        perms: fm.perms,
        ...(o?.repos === undefined ? {} : { repos: o.repos }),
      },
    ];
  });
}

/** The review card's Mark done: allowed or why not, and the work that would stay behind. */
type DoneOption = ShipOptions["done"];

async function headOf(worktree: string): Promise<string> {
  return (await git(worktree, ["rev-parse", "HEAD"])).trim();
}

async function branchExists(source: string, branch: string): Promise<boolean> {
  if (await localBranchExists(source, branch)) return true;
  const remote = await remoteOf(source).catch(() => undefined);
  return remote !== undefined && (await remoteBranchExists(source, remote, branch));
}

/** What a clean merge did, for the room and the Ship panel. */
function mergedDetail(
  branch: string,
  into: string,
  how: Exclude<MergeOutcome, { ok: false }>["how"],
): string {
  switch (how) {
    case "already merged":
      return `${branch} is already in ${into}.`;
    case "squash commit":
      return `Squashed ${branch} into one commit on ${into}. Not pushed.`;
    case "rebased":
      return `Rebased ${branch} onto ${into} and moved ${into} forward. Not pushed.`;
    default:
      return `Merged ${branch} into ${into} (${how}). Not pushed.`;
  }
}

/** Uncommitted changes, one line per file: `<worktree folder>: <git status line>`. */
function changeLines(dirty: readonly { path: string; changes: string[] }[]): string[] {
  return dirty.flatMap((d) => d.changes.map((c) => `${basename(d.path)}: ${c}`));
}

/** At most this many changed files in a refusal. */
const DISCARD_LIST_MAX = 200;

/** A 409 that lists every uncommitted change a forced removal would delete. */
function discardRefusal(message: string, dirty: readonly { path: string; changes: string[] }[]): UserError {
  const lines = changeLines(dirty);
  const shown =
    lines.length > DISCARD_LIST_MAX
      ? [...lines.slice(0, DISCARD_LIST_MAX), `and ${lines.length - DISCARD_LIST_MAX} more`]
      : lines;
  return new UserError(message, 409, shown);
}
