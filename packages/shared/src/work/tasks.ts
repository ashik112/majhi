import { z } from "zod";
import { CiStateSchema, MrStateSchema } from "../code/mr-state.ts";
import { TaskIdSchema } from "../common/ids.ts";
import { DiagramSpecSchema } from "../knowledge/diagram.ts";
import {
  ChatFileSchema,
  ChatSenderSchema,
  ClientOutcomeSchema,
  ExternalKeySchema,
  ReplyHoldSchema,
} from "../messaging/chat.ts";
import { DeployEnvironmentsSchema, EnvNameSchema } from "../operations/deploy.ts";
import { IncidentEventSchema, ReportSentSchema, ReportTextSchema } from "../operations/incident.ts";
import { ProcessInfoSchema } from "../runtime/processes.ts";
import { ConnectionTypeSchema } from "../integrations/connections.ts";
import { DaySchema } from "../spend/usage.ts";
import { CommitsPatchSchema } from "../system/settings.ts";
import { BranchPatternSchema, IdSchema, OrgIdSchema, SecretRefSchema } from "../team/accounts.ts";
import { SkillNameSchema } from "../team/skills.ts";
import { HandoffFailedSchema } from "./handoff.ts";
import { RiskKindSchema } from "./risk-kinds.ts";
import { CoordinationModeSchema, HandoffViaSchema, TeamOverrideSchema } from "./rooms.ts";
import { HoldViewSchema } from "./task-hold.ts";
import { TaskLineSchema, TaskNameSchema } from "./task-name.ts";
import { OriginViewSchema, StoredOriginSchema } from "./task-origin.ts";
import { TrailSchema } from "./task-trail.ts";
import { CaseViewSchema, TaskFieldsSchema, TaskTypingSchema } from "./task-type.ts";

/**
 * Projects, tasks, rooms and runs (SPEC 2, 3.1, 5.1, 5.4, 5.4a, 5.15).
 *
 * Files on disk:
 *   ~/.majhi/majhi.yaml           `projects:` section
 *   ~/.majhi/majhi.db             tasks, task repos, task links, room items, runs (SQLite, WAL)
 *   <tasks_dir>/<task-id>/        TASK.md, AGENTS.md, CLAUDE.md, attachments/, one worktree per repo
 */

// ---------------------------------------------------------------------------
// Projects (majhi.yaml)

/**
 * One git remote of a project, as majhi.yaml describes it (5.5). How a push reaches the host is not
 * here: it is the workspace's git account for that host (`orgs.<id>.git_accounts`, its `ssh` route).
 */
export const RemoteConfigSchema = z.looseObject({
  /** True on the remote MRs are opened against. Default: `origin`. */
  mr: z.boolean().optional(),
  /**
   * True on a copy of the repo kept current: after majhi pushes a branch to the MR remote, or a merge
   * request merges there, the same commit is pushed here. Never forced: a mirror that has moved on
   * its own is left as it is and said in the room.
   */
  mirror: z.boolean().optional(),
  /** Credentials for this remote's host: overrides the org's `mr_tokens`. */
  token: SecretRefSchema.optional(),
});
export type RemoteConfig = z.infer<typeof RemoteConfigSchema>;

/** `depends-on`: the other project merges first when a task changes both (5.5). */
export const ProjectLinkSchema = z.object({
  to: IdSchema,
  type: z.literal("depends-on"),
});
export type ProjectLink = z.infer<typeof ProjectLinkSchema>;

/**
 * The shell lines the hand-off check runs for a project instead of the ones its card read from the
 * repo. `test` may hold `{base}`: majhi swaps in the merge-base commit of the task branch and its
 * target (a sha it computed), so a project can test only what the task changed.
 */
export const HandoffCommandsSchema = z.object({
  install: z.string().trim().min(1).optional(),
  test: z.string().trim().min(1).optional(),
  build: z.string().trim().min(1).optional(),
  lint: z.string().trim().min(1).optional(),
  typecheck: z.string().trim().min(1).optional(),
});
export type HandoffCommands = z.infer<typeof HandoffCommandsSchema>;

export const ProjectConfigSchema = z.looseObject({
  /** An org id from `orgs`, or `private`. */
  org: OrgIdSchema,
  /** Absolute path, or one starting with `~/`, under a workspace root. */
  path: z.string().trim().min(1),
  /** Words that name this project in the task box: "api", "backend". Lowercase, unique across projects. */
  aliases: z.array(z.string().trim().toLowerCase().min(1)).default([]),
  /** Base branch for tasks. Default: the org's `base`, then the repo's default branch. */
  base: z.string().trim().min(1).optional(),
  /** Git remotes by name: which one takes MRs, and its own token. */
  remotes: z.record(z.string().trim().min(1), RemoteConfigSchema).optional(),
  /** Other projects this one depends on. Sets the merge order of a multi-repo task. */
  links: z.array(ProjectLinkSchema).optional(),
  /** Overrides the org's and majhi's `commits.attribution` for this project (5.7). */
  commits: CommitsPatchSchema.optional(),
  /** How new task branches are named here. Overrides the org's, and what the repo's branches show. */
  branch_pattern: BranchPatternSchema.optional(),
  /**
   * Infra or otherwise sensitive (gitops, terraform, deploy). majhi never adds it to a task by
   * itself, agents get it read-only unless the owner allows writes for a task, and it ships only
   * alone, when the owner types its name.
   */
  protected: z.boolean().optional(),
  /** Hand-off check commands that win over the project card's. */
  handoff: HandoffCommandsSchema.optional(),
  /** The environments this project is deployed to. Set once, here, and nowhere else. How it deploys is in its wiki. */
  deploy: DeployEnvironmentsSchema.optional(),
  /**
   * Environments majhi found in the project's CI that the owner removed: they are not added again. An environment
   * leaves this list when someone adds it back.
   */
  deploy_dismissed: z.array(EnvNameSchema).max(40).optional(),
});
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export const ProjectViewSchema = z.object({
  id: IdSchema,
  org: IdSchema,
  /** Absolute path. */
  path: z.string(),
  aliases: z.array(z.string()),
  /** Resolved base branch (project, then org, then the repo's default branch). */
  base: z.string().optional(),
  /** False when the path is not a git repo the server can see. */
  exists: z.boolean(),
  remotes: z.record(z.string(), RemoteConfigSchema).default({}),
  links: z.array(ProjectLinkSchema).default([]),
  /** The remote MRs are opened against: the one marked `mr`, else `origin`. */
  mrRemote: z.string().optional(),
  /** This project's own `commits.attribution`, when it overrides the org's. */
  commits: CommitsPatchSchema.optional(),
  /** See ProjectConfig.protected. */
  protected: z.boolean().default(false),
  /** This project's own hand-off check commands, when set. */
  handoff: HandoffCommandsSchema.optional(),
  /** The environments this project is deployed to. */
  deploy: DeployEnvironmentsSchema.optional(),
  /** Not protected, but looks like infra by its name or files: the UI offers to protect it. */
  looksLikeInfra: z.boolean().optional(),
});
export type ProjectView = z.infer<typeof ProjectViewSchema>;

// ---------------------------------------------------------------------------
// Tasks

export { type TaskId, TaskIdSchema } from "../common/ids.ts";

/**
 * One preset answer of an agent's ask card. `start`: a task of the same workspace that starts, as the owner's
 * start, when the owner picks this option. Agents cannot start the tasks they file; the owner's pick can.
 */
export const AskOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  start: TaskIdSchema.optional(),
});
export type AskOption = z.infer<typeof AskOptionSchema>;

/** Prefix for tasks without an org: they are HQ's, the owner's own level. Older ones keep LOCAL-. */
export const LOCAL_TASK_PREFIX = "HQ";

export const TaskKindSchema = z.enum(["code", "ops", "chat"]);
export type TaskKind = z.infer<typeof TaskKindSchema>;

export const TaskStatusSchema = z.enum(["inbox", "ready", "running", "paused", "review", "mr", "done"]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

/**
 * A task's priority, most urgent first: this order is the one rank everything uses (the line of
 * waiting starts, autonomous mode's backlog, the board). Absent means normal. A severity-high incident
 * is made `urgent`. Only the owner and the captain set `urgent` or `high`.
 */
export const TASK_PRIORITIES = ["urgent", "high", "normal", "low"] as const;
export const TaskPrioritySchema = z.enum(TASK_PRIORITIES);
export type TaskPriority = z.infer<typeof TaskPrioritySchema>;

/** 0 is the most urgent. */
export function priorityRank(priority: TaskPriority | undefined): number {
  return TASK_PRIORITIES.indexOf(priority ?? "normal");
}

/** A task the owner made (or started in a chat), as against one the captain, an agent or a signal made. */
export function madeByOwner(origin: { kind: string } | undefined): boolean {
  return origin === undefined || origin.kind === "owner" || origin.kind === "chat";
}

/**
 * The order waiting starts take their places: priority first, then the owner's before the captain's, then the oldest wish. When a place
 * frees, the first of this order starts. A running task is stopped for a more urgent one only when
 * the owner (or the captain, for a task it made or the owner asked about) starts that one on priority.
 */
export function lineOrder<
  T extends {
    priority?: TaskPriority | undefined;
    updatedAt: string;
    id: string;
    origin?: { kind: string } | undefined;
  },
>(waiting: readonly T[]): T[] {
  return [...waiting].sort(
    (a, b) =>
      priorityRank(a.priority) - priorityRank(b.priority) ||
      Number(!madeByOwner(a.origin)) - Number(!madeByOwner(b.origin)) ||
      a.updatedAt.localeCompare(b.updatedAt) ||
      a.id.localeCompare(b.id),
  );
}

/**
 * Why a task is paused. `owner`: you stopped it. `loop`: majhi's loop guard paused agents going in
 * circles. `blocked`: a task it waits on changed. owner, loop and blocked wait for you to continue.
 * `signed-out`: no agent could start because its account is signed out; it resumes by itself once
 * the account is healthy again. An account at its limit, or any other failed start, pauses as `error`.
 * `preempted`: a more urgent task took its running place; it resumes through the line when one frees.
 * `down`: every agent of the task is down (limit, signed out, offline account); it resumes by itself
 * when any account is back.
 */
export const PausedReasonSchema = z.enum([
  "limit",
  "offline",
  "error",
  "owner",
  "loop",
  "blocked",
  "signed-out",
  "preempted",
  "down",
  "autonomy",
]);
export type PausedReason = z.infer<typeof PausedReasonSchema>;

/**
 * Who paused a task, when it was not the owner by hand: the captain, or Autonomous being turned off.
 * Absent on older rows and on pauses by majhi itself (limits, going offline).
 */
/** Where the owner fixes what blocks a Ship action: a project's remotes, or an org's settings. */
export const ShipFixSchema = z.discriminatedUnion("page", [
  z.object({ page: z.literal("projects"), project: IdSchema }),
  z.object({ page: z.literal("orgs"), org: IdSchema }),
]);
export type ShipFix = z.infer<typeof ShipFixSchema>;

export const PausedBySchema = z.enum(["captain", "autonomy-off", "autonomy-stop"]);
export type PausedBy = z.infer<typeof PausedBySchema>;

/**
 * Pauses of a captain lane that majhi heals by itself: the lane watchdog resumes a lane held by an error, a
 * signed-out account, a usage limit or agents that are down, and tells the owner only when ten minutes have
 * passed without it working. Until then the pause is not a card for the owner.
 */
export const LANE_HEAL_REASONS: readonly PausedReason[] = ["error", "signed-out", "limit", "down"];
export const LANE_HEAL_MS = 10 * 60_000;

/** Whether majhi is still healing this pause of a captain lane: the reason is one it heals and the wait is not over. */
export function healsItself(reason: PausedReason, pausedAt: string, now: number): boolean {
  return LANE_HEAL_REASONS.includes(reason) && now - Date.parse(pausedAt) < LANE_HEAL_MS;
}

/** Paused until the owner continues it: never resumed by majhi on its own. */
export function waitsForOwner(reason: PausedReason | undefined): boolean {
  return reason === "owner" || reason === "loop" || reason === "blocked";
}

export { type CiState, CiStateSchema, type MrState, MrStateSchema } from "../code/mr-state.ts";

/** How a merge lands the task branch: a merge commit, one squashed commit, or a rebase and fast-forward. */
export const MergeMethodSchema = z.enum(["merge", "squash", "rebase"]);
export type MergeMethod = z.infer<typeof MergeMethodSchema>;

/**
 * A ship that stopped on conflicts, which majhi finishes once the lead has resolved them (the
 * owner's "Resolve and merge" click). Run at most once: majhi clears it before it runs the ship,
 * and when the lead stops without clean work.
 */
export const PendingShipSchema = z.object({
  action: z.enum(["merge", "mergePush"]),
  /** The local branch to merge into, or the targets joined for display when `targets` is set. */
  into: z.string(),
  /** The branch each repo merges into, by project. */
  targets: z.record(z.string(), z.string()).optional(),
  /** The commit each target was at when the ship was asked for, by project: a target that moved since is not shipped onto. */
  heads: z.record(z.string(), z.string()).optional(),
  method: MergeMethodSchema,
  deleteAfter: z.boolean(),
  /** The agent asked to resolve the conflicts. */
  lead: IdSchema,
  requestedAt: z.string(),
  by: z.string(),
});
export type PendingShip = z.infer<typeof PendingShipSchema>;

/** What a ship does, in a few words: "merge into main", "squash and push main", "rebase onto dev". */
export function shipWords(ship: Pick<PendingShip, "action" | "into" | "method">): string {
  if (ship.action === "mergePush") return `${ship.method} and push ${ship.into}`;
  return ship.method === "rebase" ? `rebase onto ${ship.into}` : `${ship.method} into ${ship.into}`;
}

/**
 * "Merge when checks pass": the owner's click in Ship while the hand-off check runs. majhi merges by
 * itself when the check of exactly `head` is green, through the normal merge path, and cancels it
 * (never merging) when the head moved, a check failed or the merge refuses. One per task.
 */
export const QueuedMergeSchema = z.object({
  task: z.string().min(1),
  action: z.enum(["merge", "mergePush"]),
  /** The local branch to merge into, or the targets joined for display when `targets` is set. */
  into: z.string(),
  /** The branch each repo merges into, by project. */
  targets: z.record(z.string(), z.string()).optional(),
  method: MergeMethodSchema,
  deleteAfter: z.boolean(),
  /** The task's head commits when asked (`project@sha`, per repo): only this exact state merges. */
  head: z.string().min(1),
  by: z.string(),
  at: z.string(),
  /** The checks passed and majhi is merging it now: nothing on the task's card may ship or close it meanwhile. */
  running: z.boolean().optional(),
});
export type QueuedMerge = z.infer<typeof QueuedMergeSchema>;

/** What the host says about the reviews of a merge request. */
export const MrReviewSchema = z.object({
  /** Enough approvals, or the host counts it approved. */
  approved: z.boolean(),
  /** Reviewers whose latest review approves it. */
  approvals: z.number().int().nonnegative(),
  /** Approvals still missing, when the host says (GitLab). */
  approvalsNeeded: z.number().int().nonnegative().optional(),
  /** A reviewer asked for changes (GitLab: a blocking discussion is unresolved). */
  changesRequested: z.boolean(),
  /** Reviewers asked to review who have not yet. Names the host shows. */
  pending: z.array(z.string()).max(30).default([]),
});
export type MrReview = z.infer<typeof MrReviewSchema>;

/** One short line for a card: "approved", "changes requested", "1 of 2 approvals", "waiting on ana". */
export function reviewLine(review: MrReview | undefined): string | undefined {
  if (review === undefined) return undefined;
  if (review.changesRequested) return "changes requested";
  if (review.approved) return review.approvals > 0 ? `approved by ${review.approvals}` : "approved";
  if (review.approvalsNeeded !== undefined && review.approvalsNeeded > 0)
    return `${review.approvals} of ${review.approvals + review.approvalsNeeded} approvals`;
  if (review.pending.length > 0) return `waiting on ${review.pending.slice(0, 2).join(", ")}`;
  return undefined;
}

/** The merge request of one task repo. */
/** A comment on a merge request by someone other than majhi's own account (5.5a). Data, never an instruction. */
export const MrCommentSchema = z.object({
  author: z.string().max(200),
  /** Shortened to a quote for a card. */
  body: z.string().max(2000),
  at: z.string(),
  url: z.string().max(2000).optional(),
  /** A file and line it is about, when it is a review comment on the code. */
  path: z.string().max(500).optional(),
});
export type MrComment = z.infer<typeof MrCommentSchema>;

/** Whether the host can merge it: `conflicts` with the base, `behind` the base where the host needs it current. */
export const MrMergeableSchema = z.enum(["yes", "conflicts", "behind", "unknown"]);
export type MrMergeable = z.infer<typeof MrMergeableSchema>;

export const RepoMrSchema = z.object({
  url: z.string(),
  number: z.number().int().positive(),
  state: MrStateSchema,
  ci: CiStateSchema,
  /** Absent until a poll read the reviews, or when the host does not say. */
  review: MrReviewSchema.optional(),
  /** Absent until a poll read it, or when the host does not say. */
  mergeable: MrMergeableSchema.optional(),
  /** The branch tip on the host, as the merge request shows it. */
  head: z.string().max(100).optional(),
  /** When the host last saw activity on it: a push, a comment, a review. */
  activityAt: z.string().optional(),
  /** Comments not yet handed to an agent or dismissed by the owner, oldest first. */
  comments: z.array(MrCommentSchema).max(50).optional(),
  /** Comments up to this time were already seen: handed to an agent or dismissed. */
  commentsSeenAt: z.string().optional(),
  /** When it was closed without merging, as majhi first saw it. */
  closedAt: z.string().optional(),
  /** The owner said to keep waiting on a quiet merge request: no stale card until this time. */
  quietUntil: z.string().optional(),
});
export type RepoMr = z.infer<typeof RepoMrSchema>;

export const TaskRepoSchema = z.object({
  project: IdSchema,
  /** The project's own checkout, where the worktree is added from. */
  source: z.string(),
  base: z.string(),
  branch: z.string(),
  /** `<tasks_dir>/<task-id>/<project>`. Absent until the worktree exists. */
  worktree: z.string().optional(),
  /** True when majhi created the branch; false when the owner named an existing one. */
  createdBranch: z.boolean(),
  /**
   * Set when the branch is stacked on a `ready` dependency's working branch (5.4a): that task,
   * its branch, and the commit of it this branch sits on now. majhi rebases when it moves.
   */
  stack: z.object({ task: TaskIdSchema, branch: z.string(), commit: z.string() }).optional(),
  /** The owner's place for this repo in the merge order (0 first). All repos carry one, or none. */
  mergeOrder: z.number().int().nonnegative().optional(),
  /** When the branch was last pushed for an MR. */
  pushedAt: z.string().optional(),
  /** The branch tip majhi itself merged, and the branch it went into. Squash merges keep no commits. */
  shipped: z.object({ head: z.string(), into: z.string() }).optional(),
  /**
   * The commit this repo's work landed in, on the branch it went into, and when: the base tip right
   * after majhi merged it, or the base tip fetched once its merge request was merged. What a deploy
   * ships. Absent on work that landed before deploys, so none of it is ever deployed by itself.
   */
  landed: z.object({ commit: z.string().min(7), into: z.string(), at: z.string() }).optional(),
  /** The commit majhi cut the branch from. Absent on older tasks and on branches the owner named. */
  startCommit: z.string().optional(),
  /** The ref that commit was taken from: the local base branch or its remote-tracking branch. */
  startRef: z.string().optional(),
  /** A protected project the owner let agents write in, for this task. Else agents get it read-only. */
  writes: z.boolean().optional(),
  /** Set once the MR is open. */
  mr: RepoMrSchema.optional(),
});
export type TaskRepo = z.infer<typeof TaskRepoSchema>;

/** `client`: the task is an incident a client room is told about; `task` is the room (a chat task). */
export const TaskLinkTypeSchema = z.enum(["parent", "depends-on", "follow-up", "client"]);
export const TaskLinkSchema = z.object({
  type: TaskLinkTypeSchema,
  /** The other task. For `parent`, the parent. */
  task: TaskIdSchema,
  /** For `depends-on`: when the dependency counts as met (5.4a). */
  when: z.enum(["merged", "ready"]).optional(),
});
export type TaskLink = z.infer<typeof TaskLinkSchema>;

export const AttachmentSchema = z.object({
  id: z.string(),
  kind: z.enum(["image", "file", "link"]),
  /** File name, or the link's title. */
  name: z.string(),
  mime: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
  /** For links. */
  url: z.string().optional(),
  /** Path under the task's `attachments/`. */
  path: z.string().optional(),
  /** Set when fetching or converting failed. */
  error: z.string().optional(),
});
export type Attachment = z.infer<typeof AttachmentSchema>;

/** A folder or file a task's agents may read, mounted read-only. No `agent` means every agent of the task. */
export const ReadMountSchema = z.object({
  path: z.string().min(1),
  agent: IdSchema.optional(),
  at: z.string(),
});
export type ReadMount = z.infer<typeof ReadMountSchema>;

/**
 * Why a task is an idea: filed, not started, and never started except by the owner (workflow reset,
 * Step 1). `agent-made`: an agent, a scan or a finding made it. `open-cap`: its workspace already
 * had `limits.open_by_others` open tasks the owner did not start. `captain-made`: the captain filed it for
 * itself, which Autonomous never does on its own. `held-by-owner`: the owner kept it from the captain.
 */
export const IdeaReasonSchema = z.enum(["agent-made", "open-cap", "captain-made", "held-by-owner"]);
export type IdeaReason = z.infer<typeof IdeaReasonSchema>;

export const TaskSchema = z.object({
  id: TaskIdSchema,
  /** One line, from the first line of the brief. */
  title: z.string(),
  /**
   * 2 to 4 words, at most 32 characters: what the owner sees, as `project · Name`. Absent on tasks
   * made before names; readers use `taskNameOf`.
   */
  name: TaskNameSchema.optional(),
  /** The three lines the task's agent keeps current (`majhi-tasks.status`). Absent until it sets them. */
  now: TaskLineSchema.optional(),
  next: TaskLineSchema.optional(),
  doneWhen: TaskLineSchema.optional(),
  /** Set while the task is an idea: an inbox task only the owner starts. Cleared when the owner starts it. */
  idea: IdeaReasonSchema.optional(),
  /** What the owner typed, verbatim. */
  brief: z.string(),
  kind: TaskKindSchema,
  /**
   * What the work is and who said so. Absent: untyped (every task made before types, and chats).
   * `by` only exists with `type`.
   */
  typing: TaskTypingSchema.optional(),
  /** What the kind holds beyond the common fields (a post's draft, channel, schedule). Checked against `typing.type` on every write. */
  fields: TaskFieldsSchema.optional(),
  /** Where it came from, as its creator set it. Absent for tasks made before origins. A parent is not stored here: it is the `parent` link. */
  origin: StoredOriginSchema.optional(),
  /** An org id, or absent for LOCAL tasks. */
  org: IdSchema.optional(),
  status: TaskStatusSchema,
  pausedReason: PausedReasonSchema.optional(),
  pausedBy: PausedBySchema.optional(),
  /** The owner's priority. Absent: normal. */
  priority: TaskPrioritySchema.optional(),
  /** The owner's deadline, `YYYY-MM-DD`. Within a priority, autonomous mode takes the nearest first. */
  due: DaySchema.optional(),
  /** The owner marked it Not for autonomous mode: the captain in autonomous mode leaves it alone. */
  /** Absolute path of the task folder. */
  folder: z.string(),
  repos: z.array(TaskRepoSchema),
  /**
   * Folders mounted read-only into the agents' runs: ones the owner mentioned with `@/path`, and the
   * repos of an investigation task, which has no branch, worktree or Ship. Absent for none.
   */
  readMounts: z.array(ReadMountSchema).optional(),
  /**
   * Connections the task's root agents get beyond its org's (SPEC 5.14): named when it was created,
   * or attached by a root agent. Absent for none.
   */
  connections: z.array(IdSchema).optional(),
  /** Agent ids. The first is the lead: owner messages without a mention go to it. */
  team: z.array(IdSchema),
  /** How the team takes turns (5.3). */
  mode: CoordinationModeSchema,
  /** The owner's model, effort and repo choices per agent for this task. */
  overrides: z.record(IdSchema, TeamOverrideSchema),
  links: z.array(TaskLinkSchema),
  attachments: z.array(AttachmentSchema),
  /** A ship majhi runs when the lead has resolved its conflicts. */
  pendingShip: PendingShipSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Task = z.infer<typeof TaskSchema>;

/**
 * Why a path given for another task's repo is refused, or undefined when it stays inside the repo:
 * relative, forward slashes, no `.` or `..` part, no empty part, and never into `.git`.
 */
export function repoPathProblem(path: string): string | undefined {
  if (path.includes("\0")) return "has a NUL byte";
  if (path.includes("\\")) return "uses a backslash; use forward slashes";
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return "is absolute; give it from the repo root";
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p === ".")) return "has an empty or . part";
  if (parts.includes("..")) return "leaves the repo (..)";
  if (parts.some((p) => p.toLowerCase() === ".git")) return "is inside .git";
  return undefined;
}

/** One file of a `tasks.changeBranch`: its path from the repo root and its whole new content. */
export const BranchFileSchema = z.object({
  path: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .superRefine((path, ctx) => {
      const problem = repoPathProblem(path);
      if (problem !== undefined) ctx.addIssue({ code: "custom", message: `${path} ${problem}` });
    }),
  content: z.string().max(512 * 1024),
});
export type BranchFile = z.infer<typeof BranchFileSchema>;

export const ChangeBranchInputSchema = z
  .object({
    /** The task whose branch changes. */
    task: TaskIdSchema,
    /** Which repo of that task. Needed when it has more than one. */
    project: IdSchema.optional(),
    /** The commit of the target branch the caller read its files from. A branch that moved since is refused. */
    base: z
      .string()
      .trim()
      .regex(/^[0-9a-fA-F]{7,40}$/, "base is a commit: 7 to 40 hex characters"),
    /** Whole files: for new files or full rewrites. */
    files: z
      .array(BranchFileSchema)
      .min(1)
      .max(50)
      .refine((files) => new Set(files.map((f) => f.path)).size === files.length, "Each path only once")
      .optional(),
    /** A unified diff relative to the repo root: for small edits. */
    patch: z
      .string()
      .min(1)
      .max(200 * 1024)
      .optional(),
    message: z.string().trim().min(1).max(2000),
  })
  .refine((v) => (v.files === undefined) !== (v.patch === undefined), "Give exactly one of files or patch");
export type ChangeBranchInput = z.infer<typeof ChangeBranchInputSchema>;

export const ChangeBranchResultSchema = z.object({
  task: TaskIdSchema,
  project: IdSchema,
  branch: z.string(),
  commit: z.string(),
  files: z.array(z.string()),
});
export type ChangeBranchResult = z.infer<typeof ChangeBranchResultSchema>;

/** The brief of a chat the owner started from the Chats page or Cmd J. It marks the task; it is never shown. */
export const CHAT_BRIEF = "Chat";
/** Starts the `why` of a review card when the captain tried to ship the task and failed; the reason follows. */
export const SHIP_FAILED_PREFIX = "The captain tried to ship it and failed: ";
/** The fixed title of the owner's chat with the captain: it never takes a title from its first topic. */
export const CAPTAIN_CHAT_TITLE = "Captain";
/** The same marker on chats made before the Chats page. */
export const BOSS_CHAT_BRIEF = "Captain chat";
/** What an untitled chat is called until the owner's first message names it. */
export const DEFAULT_CHAT_TITLES: readonly string[] = [CHAT_BRIEF, BOSS_CHAT_BRIEF];
/**
 * The brief of the captain's autonomy chat (PRV-74): where autonomous mode wakes the captain and the owner
 * guides it. A chat like the others, but never the owner's Cmd J chat.
 */
export const AUTONOMY_CHAT_BRIEF = "Autonomous mode";
/**
 * The brief of a captain lane (SPEC 5.18): the captain's chat for one workspace, where its upkeep
 * and autonomous mode wake it with that workspace's matters only.
 */
export const CAPTAIN_LANE_BRIEF = "Captain lane";
/** What the title of a workspace's second, on-call lane ends with: "Captain: Acme (on call)". */
export const ON_CALL_SUFFIX = " (on call)";

/**
 * The brief of a client room: a chat in a chat app with a client (docs/briefs/client-chats.md). It is a
 * `chat` task like the owner's, but nobody chats with an agent in it: the captain or the owner writes to the client.
 */
export const CLIENT_CHAT_BRIEF = "Client chat";

/** True for a client room. */
export function isClientRoom(task: Pick<Task, "kind" | "brief">): boolean {
  return task.kind === "chat" && task.brief === CLIENT_CHAT_BRIEF;
}

/** True for a chat with an agent: an ongoing conversation, not a piece of work to review. */
export function isOwnerChat(task: Pick<Task, "kind" | "brief">): boolean {
  return (
    task.kind === "chat" &&
    (task.brief === CHAT_BRIEF ||
      task.brief === BOSS_CHAT_BRIEF ||
      task.brief === AUTONOMY_CHAT_BRIEF ||
      task.brief === CAPTAIN_LANE_BRIEF ||
      task.brief === CLIENT_CHAT_BRIEF)
  );
}

/** True for the captain's autonomy chat (before Phase 13) and its lanes: never the owner's Cmd J chat. */
export function isAutonomyChat(task: Pick<Task, "kind" | "brief">): boolean {
  return task.kind === "chat" && (task.brief === AUTONOMY_CHAT_BRIEF || task.brief === CAPTAIN_LANE_BRIEF);
}

/** True for a captain lane. */
export function isCaptainLane(task: Pick<Task, "kind" | "brief">): boolean {
  return task.kind === "chat" && task.brief === CAPTAIN_LANE_BRIEF;
}

/** True for a captain lane or the root Captain chat: the captain's own threads, never a task to the owner. */
export function isCaptainThread(task: Pick<Task, "kind" | "brief">): boolean {
  return task.kind === "chat" && (task.brief === CAPTAIN_LANE_BRIEF || task.brief === BOSS_CHAT_BRIEF);
}

/** A chat title from the owner's first message: its first line, trimmed and cut to fit. */
export function chatTitleFrom(text: string): string | undefined {
  const line = text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "");
  if (line === undefined) return undefined;
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}...` : line;
}

/** One row of the task list. */
/** One line for a task waiting on its merge requests (5.5a), and whether it waits on the owner. */
export const MrStandingSchema = z.object({ text: z.string(), needs: z.boolean() });
export type MrStanding = z.infer<typeof MrStandingSchema>;

/**
 * What a task waiting on its merge requests waits for, in one line: the most urgent thing across its repos
 * (closed, failed pipeline, conflicts, changes requested, comments), else what the host still needs (pipeline,
 * approvals), else ready to merge. Undefined when no merge request is open or closed.
 */
export function mrStanding(repos: readonly { project: string; mr?: RepoMr | undefined }[]): MrStanding | undefined {
  const mrs = repos.flatMap((r) => (r.mr === undefined || r.mr.state === "merged" ? [] : [{ project: r.project, mr: r.mr }]));
  if (mrs.length === 0) return undefined;
  const name = (x: { project: string; mr: RepoMr }) => (mrs.length > 1 ? `${x.project} !${x.mr.number}` : `!${x.mr.number}`);
  const first = (test: (mr: RepoMr) => boolean) => mrs.find((x) => test(x.mr));
  const needs = (text: string): MrStanding => ({ text, needs: true });
  const waits = (text: string): MrStanding => ({ text, needs: false });
  let hit = first((mr) => mr.state === "closed");
  if (hit) return needs(`${name(hit)} was closed without merging`);
  hit = first((mr) => mr.ci === "failing");
  if (hit) return needs(`Pipeline failed on ${name(hit)}`);
  hit = first((mr) => mr.mergeable === "conflicts");
  if (hit) return needs(`${name(hit)} conflicts with its base`);
  hit = first((mr) => mr.review?.changesRequested === true);
  if (hit) return needs(`Changes requested on ${name(hit)}`);
  hit = first((mr) => (mr.comments?.length ?? 0) > 0);
  if (hit) {
    const n = hit.mr.comments?.length ?? 0;
    return needs(`${n === 1 ? "A new comment" : `${n} new comments`} on ${name(hit)}`);
  }
  hit = first((mr) => mr.mergeable === "behind");
  if (hit) return needs(`${name(hit)} is behind its base`);
  hit = first((mr) => mr.ci === "pending");
  if (hit) return waits(`Pipeline running on ${name(hit)}`);
  hit = first((mr) => mr.review !== undefined && !mr.review.approved);
  if (hit) {
    const r = hit.mr.review;
    const who = r?.pending[0];
    return waits(`${name(hit)} waits for ${who === undefined ? "an approval" : `${who}'s approval`}`);
  }
  return waits(mrs.length > 1 ? "Merge requests ready to merge" : `${name(mrs[0]!)} is ready to merge`);
}

export const TaskSummarySchema = TaskSchema.pick({
  id: true,
  title: true,
  name: true,
  now: true,
  next: true,
  doneWhen: true,
  idea: true,
  kind: true,
  typing: true,
  org: true,
  status: true,
  pausedReason: true,
  pausedBy: true,
  priority: true,
  due: true,
  team: true,
  mode: true,
  updatedAt: true,
}).extend({
  /** Autonomous mode runs this task: it created, started or adopted it (PRV-74). */
  autonomous: z.boolean().optional(),
  repos: z.array(z.object({ project: IdSchema, branch: z.string() })),
  /** Agents working right now. */
  working: z.array(IdSchema),
  links: z.array(TaskLinkSchema),
  /** For parent tasks: how many children, and how many are done. */
  children: z
    .object({ total: z.number().int().nonnegative(), done: z.number().int().nonnegative() })
    .optional(),
  /** Unmet `depends-on` links: the tasks this one waits for (5.4a). */
  waitingOn: z.array(TaskIdSchema),
  /** Where it came from, with the name to show (a parent's title, a watch's or schedule's name). */
  origin: OriginViewSchema.optional(),
  /** For a task waiting on its merge requests: what it waits for (`mrStanding`). */
  mrStanding: MrStandingSchema.optional(),
  /** Why a paused task waits and who ends it. Set only while the task is paused. */
  hold: HoldViewSchema.optional(),
  /**
   * What the task produced so far: its children, the merge request or local merge. Derived on read.
   * The hand-off check joins in the single read (`tasks.detail`).
   */
  trail: TrailSchema,
  /** Set when the task is a case a client reported: its client, its summary once closed, its open follow-ups. */
  case: CaseViewSchema.optional(),
  /** A chat with an agent (`isOwnerChat`). Chats show in Chats, not on the board. */
  chat: z.boolean().optional(),
  /** A workspace thread of the captain (5.18) or the root Captain chat: not a task to the owner. The board, Tree, counts and search leave it out. */
  lane: z.boolean().optional(),
  /**
   * The task or chat waits for the owner on an item: an approval, a permission, a secret, a question.
   * It counts under Needs you even while an agent still works. A quiet chat is shown on the board only then.
   */
  asking: z.boolean().optional(),
});
export type TaskSummary = z.infer<typeof TaskSummarySchema>;

/** The task list groups (SPEC 2). */
export function taskGroup(status: TaskStatus): "needs-you" | "working" | "up-next" | "done" {
  switch (status) {
    case "review":
    case "paused":
    case "mr":
      return "needs-you";
    case "running":
      return "working";
    case "inbox":
    case "ready":
      return "up-next";
    case "done":
      return "done";
  }
}

// ---------------------------------------------------------------------------
// Task box parsing (SPEC 3.1). Shared by the web (live chips) and the server
// (authoritative on create). Implemented in `task-parse.ts`.

export interface ParseContext {
  projects: readonly { id: string; org: string; aliases: readonly string[] }[];
  agents: readonly { id: string }[];
}

export const ParsedTaskSchema = z.object({
  title: z.string(),
  /** Projects matched by id or alias, in order of first mention. `match` is the text that matched. */
  repos: z.array(z.object({ project: IdSchema, match: z.string() })),
  /** `@agent-id` mentions of known agents. */
  mentions: z.array(IdSchema),
  links: z.array(z.string()),
  /** The org of the matched repos, when they agree. */
  org: IdSchema.optional(),
  kind: TaskKindSchema,
  warnings: z.array(z.string()),
});
export type ParsedTask = z.infer<typeof ParsedTaskSchema>;

// ---------------------------------------------------------------------------
// Room

const RoomItemBase = z.object({
  /** Stable id: upserts replace the item with the same id. */
  id: z.string(),
  task: TaskIdSchema,
  /** Increases with every insert or update in the task; clients keep the highest. */
  seq: z.number().int().nonnegative(),
  at: z.string(),
  /**
   * A line of the captain's workspace thread that is about this task. It stays in the thread's room (one stored
   * copy); the task's timeline reads it from there (`roomWithCaptain`) and the workspace thread leaves it out.
   */
  about: TaskIdSchema.optional(),
  /**
   * Set on a read of the owner's Captain conversation, never stored: the workspace of the captain step the line
   * was said in. Lines of the desk itself (the All conversation) have none.
   */
  org: OrgIdSchema.optional(),
});

export const ToolContentSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("diff"),
    path: z.string(),
    oldText: z.string().optional(),
    newText: z.string(),
  }),
  /** Terminal output, trimmed in the middle past 16 KB. */
  z.object({ type: z.literal("terminal"), output: z.string(), exitCode: z.number().int().optional() }),
]);
export type ToolContent = z.infer<typeof ToolContentSchema>;

/** Something the agent shows the owner: an image, video, audio, a page or file in the task folder, or a web link. */
export const MediaRefSchema = z.object({
  kind: z.enum(["image", "video", "audio", "file", "page", "link"]),
  name: z.string(),
  /** A task-files URL (`/api/tasks/<id>/files/<path>`) or an http(s) URL. */
  src: z.string(),
  mime: z.string().optional(),
});
export type MediaRef = z.infer<typeof MediaRefSchema>;

export const PermissionOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["allow_once", "allow_always", "reject_once", "reject_always"]),
});

/** How a plan gets the work done (PRV-52), for comparing plans later. */
export const PlanHowSchema = z.enum(["alone", "builders", "reviewer", "children", "parallel"]);
export type PlanHow = z.infer<typeof PlanHowSchema>;

/** The most steps a task's plan has (the lead's short plan, workflow reset step 1b). */
export const PLAN_STEPS_MAX = 8;

/** The most workers a task has besides its lead. */
export const WORKERS_MAX = 3;

/** How many times a step may be sent back: the second time it stops and goes to Needs you. */
export const STEP_SEND_BACKS_MAX = 2;

/** Where a step of the plan stands. A step with no status has not started. */
export const PlanStepStatusSchema = z.enum(["todo", "doing", "done", "stopped"]);
export type PlanStepStatus = z.infer<typeof PlanStepStatusSchema>;

/**
 * One step of a plan: who does it ("me" is the lead, an @agent is a worker) and what. The plan is the only
 * way a worker gets work. majhi keeps the step's progress on the plan's own row: `status`, the one result
 * line the worker posted and how many times it was sent back. A plan the lead records starts without them.
 */
export const PlanStepSchema = z.strictObject({
  /** `me` unless a teammate does it. Default `me`. */
  who: z.string().trim().min(1).max(80).default("me"),
  what: z.string().trim().min(1).max(300),
  status: PlanStepStatusSchema.optional(),
  /** The worker's one result line, set when the step is done. */
  result: z.string().max(300).optional(),
  /** Times the step was sent back for changes. */
  sentBack: z.number().int().nonnegative().optional(),
  /** Bounded correction when a turn ends without reporting success. */
  completionRetries: z.number().int().min(0).max(1).optional(),
  /** Why it stopped or was last sent back. */
  reason: z.string().max(600).optional(),
});
export type PlanStep = z.infer<typeof PlanStepSchema>;

/** The lead's plan for a task: who does what, in order, and why that is cheaper or faster. */
export const TeamPlanSchema = z.strictObject({
  /** In order. `who` is an @agent or "me". */
  steps: z.array(PlanStepSchema).min(1).max(PLAN_STEPS_MAX),
  /** Why this is cheaper or faster, in a line or two. */
  why: z.string().trim().min(1).max(600),
  how: z.array(PlanHowSchema).min(1).max(5),
});
export type TeamPlan = z.infer<typeof TeamPlanSchema>;

const PlanCount = z.number().int().nonnegative();

/** Tokens one agent used under a plan version. `tokens` counts input, output, cache read and cache write. */
export const PlanAgentTokensSchema = z.object({
  agent: IdSchema,
  turns: PlanCount,
  tokens: PlanCount,
  outputTokens: PlanCount,
  /** Null when none of its turns had a price. */
  costUsd: z.number().nonnegative().nullable(),
});
export type PlanAgentTokens = z.infer<typeof PlanAgentTokensSchema>;

/** What a plan version cost, read when the task reached review or done. */
export const PlanOutcomeSchema = z.object({
  at: z.string(),
  status: TaskStatusSchema,
  /** The tokens include the task's subtasks. */
  withSubtasks: z.boolean().default(false),
  agents: z.array(PlanAgentTokensSchema),
});
export type PlanOutcome = z.infer<typeof PlanOutcomeSchema>;

/** One member of the team when a plan was recorded, copied in so the history outlives the task. */
export const PlanMemberSchema = z.object({
  id: IdSchema,
  role: z.string(),
  model: z.string().optional(),
  tier: z.string().optional(),
  account: z.string(),
});
export type PlanMember = z.infer<typeof PlanMemberSchema>;

/** What happened to an owner card: one line, who did it (`owner`, an agent id or `majhi`), and when. */
export const CardOutcomeSchema = z.object({
  text: z.string(),
  by: z.string(),
  at: z.string(),
  /** The captain did it, itself or through autonomous mode: shown as "Captain" (5.18). Older outcomes lack it. */
  captain: z.literal(true).optional(),
});
export type CardOutcome = z.infer<typeof CardOutcomeSchema>;

/**
 * `pending` waits for the owner. `settled`: `outcome` says what happened. `replaced`: a newer card
 * of the same kind took its place, so it is not shown.
 */
export const CardStateSchema = z.enum(["pending", "settled", "replaced"]);
export type CardState = z.infer<typeof CardStateSchema>;

/** Actions on a review or paused card (`room.cardAction`). */
export const CardActionSchema = z.enum(["merge", "mergePush", "push", "mr", "done", "resume"]);
export type CardAction = z.infer<typeof CardActionSchema>;

/** Who did it, on a room item the owner usually answers: only ever the captain, absent for the owner. */
export const CaptainBySchema = z.literal("captain");

export const RoomItemSchema = z.discriminatedUnion("type", [
  RoomItemBase.extend({
    type: z.literal("owner"),
    text: z.string(),
    attachments: z.array(AttachmentSchema),
    /** Sent while the agent was busy: waits for its next turn. */
    queued: z.boolean(),
    /** The owner took it out of the queue before it was sent: the agent never got it. */
    removed: z.boolean().optional(),
    /** The agent it went to. */
    to: IdSchema.optional(),
    /** Who wrote it when it was not the owner: the captain or majhi itself. Absent: the owner. */
    by: z.enum(["captain", "majhi"]).optional(),
  }),
  RoomItemBase.extend({
    type: z.literal("agent"),
    agent: IdSchema,
    text: z.string(),
    /** Images and links the agent sent as ACP content blocks, beside its text. */
    media: z.array(MediaRefSchema).optional(),
  }),
  RoomItemBase.extend({ type: z.literal("thought"), agent: IdSchema, text: z.string() }),
  /**
   * One agent woke another (5.3): by @mention, the pipeline's next step or the review loop. `text`
   * is the message that did it. `queued` while the target is busy; it is sent on its next turn.
   */
  RoomItemBase.extend({
    type: z.literal("handoff"),
    from: IdSchema,
    to: IdSchema,
    via: HandoffViaSchema,
    text: z.string(),
    queued: z.boolean(),
  }),
  RoomItemBase.extend({
    type: z.literal("tool"),
    agent: IdSchema,
    toolCallId: z.string(),
    title: z.string(),
    /** ACP tool kind: read, edit, delete, move, search, execute, think, fetch, other. */
    kind: z.string(),
    status: z.enum(["pending", "in_progress", "completed", "failed"]),
    locations: z.array(z.string()),
    content: z.array(ToolContentSchema),
    /** The tool call loaded this installed skill: the row reads "Used skill" and links to it. */
    skill: SkillNameSchema.optional(),
  }),
  RoomItemBase.extend({
    type: z.literal("plan"),
    agent: IdSchema,
    entries: z.array(
      z.object({
        content: z.string(),
        status: z.enum(["pending", "in_progress", "completed"]),
      }),
    ),
  }),
  RoomItemBase.extend({
    type: z.literal("permission"),
    agent: IdSchema,
    title: z.string(),
    toolCallId: z.string().optional(),
    options: z.array(PermissionOptionSchema),
    state: z.enum(["pending", "answered", "auto", "cancelled"]),
    /** A bounded retry after restart. Only a hash is stored, never raw tool arguments or secrets. */
    resume: z
      .object({
        fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        expiresAt: z.number().int().positive(),
        tool: z.object({ connection: z.string(), name: z.string() }).optional(),
        /** The card asks for a shell command line, its title: majhi can judge it again by its rules. */
        exec: z.boolean().optional(),
        /**
         * The connections the run held, by what the gate reads of a command line (no secret): after a restart the
         * card is judged again by majhi's current rules, and closed when they no longer ask.
         */
        held: z
          .array(
            z.object({
              id: z.string(),
              type: ConnectionTypeSchema,
              context: z.string().optional(),
              clis: z.array(z.string()).max(50).optional(),
              server: z.string().optional(),
            }),
          )
          .max(100)
          .optional(),
      })
      .optional(),
    /** The option picked, by the owner (`answered`) or by the workspace's level (`auto`). */
    chosen: z.string().optional(),
    /** What kind of action it asks for (docs/briefs/workflow-reset.md, step 1b). Older items lack it. */
    risk: RiskKindSchema.optional(),
    /** Set when the captain answered it instead of the owner (5.18). Older items lack it. */
    by: CaptainBySchema.optional(),
    /** A line under the title: a better way to do what was asked, when majhi has one (a project's one-click deploy). */
    hint: z.string().max(400).optional(),
    /**
     * A write to one of the run's connections (5.14): which one, the action and why it counts as a
     * write. No remembered choice covers it, and Allow counts once. `destructive`: it deletes or
     * destroys something, so only the owner's own click approves it.
     */
    connection: z
      .object({
        id: z.string().optional(),
        name: z.string(),
        action: z.string(),
        why: z.string(),
        destructive: z.boolean().optional(),
        /** The words around what made it look destructive (`delete header.id`), so the owner sees what to check. */
        destroys: z.string().optional(),
      })
      .optional(),
  }),
  /**
   * A command the captain (or another agent with majhi tools) wants to run (5.16).
   * `pending` waits for the owner; `applied` ran (with `commit` for undo when it
   * changed config); `rejected`, `failed` and `undone` are final.
   */
  RoomItemBase.extend({
    type: z.literal("approval"),
    agent: IdSchema,
    command: z.string(),
    risk: z.enum(["read", "change", "destructive", "outbound"]),
    /** One line in plain words: "Create org Acme (key ACM)". */
    summary: z.string(),
    /** The command input as JSON, with secrets redacted. */
    input: z.string(),
    /** Why the agent wants it, in its words. */
    reason: z.string().optional(),
    state: z.enum(["pending", "applied", "rejected", "failed", "undone"]),
    /**
     * Set when the captain proposed a change it may not make: nothing ran. `input` is the exact call,
     * unredacted, that Apply runs as the owner. `basis` is what the call was measured against; if the
     * setting reads differently when the owner applies, the proposal is stale. `changes`: plain diff lines.
     */
    proposal: z
      .object({
        /** The workspace the captain proposed it for. */
        org: z.string(),
        basis: z.string().max(20000),
        changes: z.array(z.string().max(300)).max(60),
      })
      .optional(),
    /** Set when a saved "always allow" rule ran this without asking: the rule's scope. */
    rule: z.enum(["task", "org"]).optional(),
    /**
     * Set when autonomous mode decided the card (PRV-74): `approved` ran it within its limits,
     * `left` kept it pending for the owner. `why` is one line: the limit that allowed or held it.
     */
    autonomy: z
      .object({
        decision: z.enum(["approved", "left"]),
        why: z.string(),
        /** `captain`: the captain's upkeep decided it (5.18), not autonomous mode. */
        by: z.literal("captain").optional(),
        /** Where the owner fixes what the captain lacked (a sign-in or token). The card links there and the captain retries once it is fixed. */
        fix: ShipFixSchema.optional(),
      })
      .optional(),
    /** Set when it ran with no owner click: the policy or a rule let it. Older cards lack it. */
    alone: z.literal(true).optional(),
    /** Config history commit made by the command, for Undo. */
    commit: z.string().optional(),
    /** Result or error, one line. */
    result: z.string().optional(),
  }),
  /** An agent asks the owner for a secret; the UI renders a secure input, never chat text (5.16). */
  RoomItemBase.extend({
    type: z.literal("secret-request"),
    agent: IdSchema,
    /** The secret's name, like `newrelic-acme`; saved as `secret:<name>`. */
    name: IdSchema,
    /** What to paste, in plain words. */
    label: z.string(),
    /**
     * Set when the value belongs to one secret entry of a connection (an installed MCP server's
     * key): it is stored there, not under `name`.
     */
    bind: z.object({ connection: IdSchema, list: z.enum(["headers", "env"]), field: z.string() }).optional(),
    state: z.enum(["pending", "saved", "cancelled"]),
  }),
  /** An agent asks the owner one or more questions with preset options. */
  RoomItemBase.extend({
    type: z.literal("ask"),
    agent: IdSchema,
    questions: z
      .array(
        z.object({
          id: z.string(),
          question: z.string(),
          options: z.array(AskOptionSchema),
          default: z.string().optional(),
          freeText: z.boolean(),
        }),
      )
      .min(1),
    state: z.enum(["pending", "answered", "cancelled"]),
    /** questionId -> the option id chosen, or free text typed. */
    answers: z.record(z.string(), z.string()).optional(),
    /** Set when the captain answered it instead of the owner (5.18). Older items lack it. */
    by: CaptainBySchema.optional(),
  }),
  /**
   * A context budget event (5.13): compaction, handoff to a fresh session, or rotation. `auto` is a
   * compaction the agent's CLI did on its own inside a turn; `native` is one majhi asked for.
   */
  RoomItemBase.extend({
    type: z.literal("context"),
    agent: IdSchema,
    method: z.enum(["native", "auto", "handoff", "rotation", "fresh", "recovery"]),
    /** Tokens before and after, when known. */
    before: z.number().nonnegative().optional(),
    after: z.number().nonnegative().optional(),
    /** Path of the handoff note under the task folder, for `handoff`/`rotation`/`fresh`/`recovery`. */
    note: z.string().optional(),
  }),
  /**
   * A real trade-off for the owner, with the choices spelled out (lead orchestration): "PRV-18
   * overlaps PRV-17 in apps/server/src/runs. Start now and merge later, or wait?" `pending`
   * waits for the owner; the option picked is `chosen`.
   */
  RoomItemBase.extend({
    type: z.literal("choice"),
    agent: IdSchema.optional(),
    question: z.string(),
    options: z.array(z.object({ id: z.string(), label: z.string() })).min(2),
    state: z.enum(["pending", "answered", "cancelled"]),
    chosen: z.string().optional(),
    /** Set when the captain answered it instead of the owner (5.18). Older items lack it. */
    by: CaptainBySchema.optional(),
  }),
  /**
   * The task waits for the owner's review (majhi posts it when the agents are done). One per task:
   * a new one replaces the pending one before it.
   */
  RoomItemBase.extend({
    type: z.literal("review"),
    /** Whom "Ask for changes" addresses. */
    lead: IdSchema.optional(),
    /** Why the task is back in review when majhi expected to ship it: a ship it could not finish. */
    why: z.string().optional(),
    /** The captain's line when its checks pass and it asks the owner to ship (5.18). */
    ready: z.string().optional(),
    state: CardStateSchema,
    outcome: CardOutcomeSchema.optional(),
  }),
  /** The task paused. Resume, and the fix when majhi knows the cause. One pending per task. */
  RoomItemBase.extend({
    type: z.literal("paused"),
    reason: PausedReasonSchema,
    /** The cause in words, when it is more specific than the reason ("claude-acme is signed out"). */
    why: z.string().optional(),
    /** The account a signed-out pause waits on. A lane runs on its workspace's account, not its agent's own. */
    account: z.string().min(1).optional(),
    /** Set when the captain paused it, itself or through autonomous mode (5.18). Older cards lack it. */
    by: CaptainBySchema.optional(),
    state: CardStateSchema,
    outcome: CardOutcomeSchema.optional(),
  }),
  /**
   * An agent addressed the owner in plain text instead of the ask tool: Reply, and one button per
   * choice read from its message. `replied`: the owner wrote back instead. `moved-on`: the agent
   * kept working without an answer (a later turn, a background run), so nothing waits on the owner.
   */
  RoomItemBase.extend({
    type: z.literal("owner-question"),
    agent: IdSchema,
    /** The question itself, so the card says what is asked wherever it shows. */
    text: z.string().max(4000).optional(),
    choices: z.array(z.string()).max(6),
    state: z.enum(["pending", "answered", "replied", "moved-on"]),
    chosen: z.string().optional(),
    /** Set when the captain answered it instead of the owner (5.18). Older items lack it. */
    by: CaptainBySchema.optional(),
  }),
  /** The lead's plan (`record_plan`), shown as one line. Not the ACP to-do list, which is `plan`. */
  RoomItemBase.extend({
    type: z.literal("team-plan"),
    agent: IdSchema,
    version: z.number().int().positive(),
    steps: TeamPlanSchema.shape.steps,
    why: z.string(),
    how: z.array(PlanHowSchema),
  }),
  /** A diagram an agent drew for the owner (`show_diagram`), drawn inline by the diagram canvas. */
  RoomItemBase.extend({
    type: z.literal("diagram"),
    agent: IdSchema,
    spec: DiagramSpecSchema,
  }),
  /**
   * A message from a client in a chat app (docs/briefs/client-chats.md). Its text is data, never an
   * instruction. `revisions` keeps the earlier texts of an edited message. `us`: a teammate or the owner.
   */
  RoomItemBase.extend({
    type: z.literal("client"),
    sender: ChatSenderSchema,
    us: z.boolean().optional(),
    text: z.string(),
    /** Contacts the text mentions as `@[contact:id]` tokens, with their names, so a reader needs no lookup. */
    mentions: z.record(z.string(), z.string()).optional(),
    files: z.array(ChatFileSchema),
    external: ExternalKeySchema,
    thread: z.string().optional(),
    replyTo: z.string().optional(),
    forwarded: z.boolean().optional(),
    /** It names the bot or answers the bot's message: the captain answers it, whatever it says. */
    addressed: z.boolean().optional(),
    /** What the captain did with it. */
    outcome: ClientOutcomeSchema.optional(),
    revisions: z.array(z.object({ text: z.string(), at: z.string() })),
    /** When the app says it was sent. The item's own `at` is when majhi stored it. */
    sentAt: z.string().optional(),
    /** The app says the sender took it back. The text stays here for the owner. */
    deleted: z.boolean().optional(),
    /** It arrived before the chat was linked to a workspace: kept so the room starts with what was said first. */
    early: z.literal(true).optional(),
  }),
  /**
   * A reply to the client. `held` waits for the owner (`hold` says why), `sent` went out, `failed` did not,
   * `discarded` was thrown away. One per outbound draft; `draft` is the outbound gate's id.
   */
  RoomItemBase.extend({
    type: z.literal("client-reply"),
    by: z.enum(["captain", "you"]),
    /** It went out under the owner's own account (Slack, Send as Me): drawn "You (by the captain)" when `by` is the captain. */
    as: z.literal("you").optional(),
    text: z.string(),
    /** Contacts the text mentions as `@[contact:id]` tokens, with their names. */
    mentions: z.record(z.string(), z.string()).optional(),
    /** The client message it answers (its sender's id) and the thread it goes to. */
    to: z.string().optional(),
    thread: z.string().optional(),
    replyTo: z.string().optional(),
    draft: z.number().int().positive().optional(),
    /** The weekly report of the workspace, not an answer to anyone. */
    weekly: z.literal(true).optional(),
    state: z.enum(["held", "sent", "failed", "discarded"]),
    hold: ReplyHoldSchema.optional(),
    result: z.string().optional(),
    external: ExternalKeySchema.optional(),
  }),
  /** Messages are missing between `from` and `to`: the app keeps them for a day and majhi was off longer. */
  RoomItemBase.extend({
    type: z.literal("client-gap"),
    from: z.string(),
    to: z.string(),
  }),
  /** The captain asks whether two contacts are one person. Never merged on its own. */
  RoomItemBase.extend({
    type: z.literal("same-person"),
    a: z.string(),
    b: z.string(),
    /** Their names and apps as they were asked, so the card reads the same after a merge. */
    line: z.string(),
    state: z.enum(["asking", "same", "not-same"]),
    /** The merge it made, for Undo. */
    merge: z.number().int().positive().optional(),
  }),
  /** Asked once in the chat: a sender who looks like one of us (an admin of the chat or workspace). The answer is the person's role. */
  RoomItemBase.extend({
    type: z.literal("who-is"),
    /** The sender's id in the app. */
    sender: z.string(),
    name: z.string(),
    state: z.enum(["asking", "us", "client"]),
  }),
  /** A fact about a client incident: the cause, a reopen, an update told to a room. Read by the incident card, not drawn in the log. */
  RoomItemBase.extend({
    type: z.literal("incident-event"),
    detail: IncidentEventSchema,
  }),
  /**
   * The report of a resolved incident, in two versions. `client` goes to a client room only after the owner's click,
   * and neither version can change once it went to any room.
   */
  RoomItemBase.extend({
    type: z.literal("report"),
    /** When the incident this report is of was resolved: one report for each resolution. */
    resolvedAt: z.string(),
    internal: ReportTextSchema,
    client: ReportTextSchema,
    sent: z.array(ReportSentSchema),
  }),
  /**
   * A background process of the task (5.15), where it started: one item per run, `process:<id>:<startedAt>`,
   * updated in place until it ends. While it runs the page reads its live output from the room's process list.
   * `handled`: its end was dealt with (the agent that waited for it was woken, or nobody had to be).
   */
  RoomItemBase.extend({
    type: z.literal("process"),
    process: ProcessInfoSchema,
    handled: z.literal(true).optional(),
  }),
  RoomItemBase.extend({
    type: z.literal("system"),
    level: z.enum(["info", "warn", "error"]),
    text: z.string(),
    agent: IdSchema.optional(),
    /** The decision this line reports, so the owner can say it was wrong (5.12). */
    decision: z.string().max(40).optional(),
    /** The hand-off check step this line reports as failed: the room shows its log and a rerun beside it. */
    failed: HandoffFailedSchema.optional(),
    /** The button this line carries: Retry for the Housekeeper's read of the task, or Raise memory for the runner limit. */
    action: z.enum(["memory-retry", "runner-memory", "git-access"]).optional(),
    /** A pointer line in a workspace thread: the task this line is about ("Opened ACM-3: api is down"). Linked, never copied. */
    pointer: TaskIdSchema.optional(),
  }),
]);
export type RoomItem = z.infer<typeof RoomItemSchema>;

/** Room item types whose text `room.search` looks through: messages, handoffs, system lines and tool output. */
export const SEARCHABLE_ITEM_TYPES = ["owner", "agent", "handoff", "system", "tool"] as const;

/** A piece of a search snippet. `hit` marks the words the query matched. */
export const SearchSnippetPartSchema = z.object({ text: z.string(), hit: z.boolean() });

/** One room item that matches a search, with the task it is in. */
export const RoomSearchHitSchema = z.object({
  task: TaskIdSchema,
  taskTitle: z.string(),
  org: z.string().nullable(),
  /** The room item's id, to scroll to it. */
  item: z.string(),
  type: z.enum(SEARCHABLE_ITEM_TYPES),
  /** The agent that wrote it or ran the tool; absent for the owner and for system lines. */
  agent: IdSchema.optional(),
  at: z.string(),
  snippet: z.array(SearchSnippetPartSchema),
});
export type RoomSearchHit = z.infer<typeof RoomSearchHitSchema>;

export const RoomSearchInputSchema = z.object({
  query: z.string().trim().min(1).max(200),
  /** Only tasks of this org. Default: every task. */
  org: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(30),
});

/** Live state of one agent in a task. Not stored as a room item; sent on change. */
export const AgentLiveSchema = z.object({
  agent: IdSchema,
  /**
   * `queued`: waiting for a free slot under the concurrency limits (5.17), see `slot`.
   * `paused`: the task is paused (offline, limit, owner); it resumes from its checkpoint.
   */
  status: z.enum(["idle", "starting", "queued", "working", "waiting", "paused", "stopped", "error"]),
  /** Place in line while `queued`, 1-based. */
  slot: z.number().int().positive().optional(),
  /** Turns in the current session, for `max_turns` rotation. */
  turns: z.number().int().nonnegative().optional(),
  /** One line: what it is doing now. */
  nowDoing: z.string().optional(),
  /** While `waiting` for a worktree: the agent whose turn holds it. */
  lockedBy: IdSchema.optional(),
  /** When the agent last sent anything (text, thought, tool call), sent at most every few seconds. */
  activeAt: z.string().optional(),
  /** When the current turn started, while it runs. */
  turnAt: z.string().optional(),
  /** Messages waiting for its next turn. */
  queued: z.number().int().nonnegative(),
  usage: z
    .object({
      used: z.number().nonnegative(),
      /** What `used` is measured against: the context cap, or the model's window when there is no cap. */
      size: z.number().positive(),
      /** The model's window, when the cap makes `size` smaller. */
      window: z.number().positive().optional(),
    })
    .optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  /** Slash commands the agent advertises over ACP. */
  commands: z.array(z.object({ name: z.string(), description: z.string().optional() })),
  /** The last start failed (signed out, at its limit, a missing runner image, a crash). Cleared when it starts. */
  couldNotStart: z.boolean().optional(),
});
export type AgentLive = z.infer<typeof AgentLiveSchema>;

/**
 * `GET /api/tasks/<task-id>/room` (WebSocket). The server sends a snapshot of
 * the last 200 items and every agent's live state, then every upsert. Clients
 * send nothing; actions go through commands. Older items: `room.items`.
 */
export const RoomServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("snapshot"),
    items: z.array(RoomItemSchema),
    agents: z.array(AgentLiveSchema),
    /** True when older items exist. */
    more: z.boolean(),
    /** The task's background processes (5.15), running and ended. */
    processes: z.array(ProcessInfoSchema).default([]),
  }),
  z.object({ type: z.literal("item"), item: RoomItemSchema }),
  /**
   * More text for a streamed agent message or thought the socket already holds: `append` goes on
   * the end of the item `id`, which must be `offset` characters long now. Anything else is ignored.
   */
  z.object({
    type: z.literal("delta"),
    id: z.string(),
    offset: z.number().int().nonnegative(),
    append: z.string(),
  }),
  z.object({ type: z.literal("agent"), agent: AgentLiveSchema }),
  z.object({ type: z.literal("task"), task: TaskSchema }),
  /** Every process of the task, sent when any changed (output at most every 500 ms). */
  z.object({ type: z.literal("processes"), processes: z.array(ProcessInfoSchema) }),
]);
export type RoomServerMessage = z.infer<typeof RoomServerMessageSchema>;

/**
 * `POST /api/uploads` (multipart, field `file`) stores a file for a task that
 * is being written and answers with an `Attachment` of kind image or file.
 * Its id is passed to `tasks.create` or `room.send`. Max 20 MB. Unused uploads
 * are deleted after a day.
 */
export const UPLOAD_MAX_BYTES = 20 * 1024 * 1024;

/** File types that can be attached, by extension (lowercase, no dot), with the mime type each is sent as. */
export const ATTACHMENT_TYPES = {
  images: { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" },
  documents: { pdf: "application/pdf" },
  text: {
    txt: "text/plain",
    md: "text/markdown",
    csv: "text/csv",
    json: "application/json",
    log: "text/plain",
    yaml: "application/yaml",
    yml: "application/yaml",
    xml: "application/xml",
    html: "text/html",
    diff: "text/x-diff",
    patch: "text/x-diff",
  },
  archives: { zip: "application/zip" },
} as const;

const ATTACHMENT_EXTENSIONS: Record<string, string> = Object.assign({}, ...Object.values(ATTACHMENT_TYPES));

/** The allowed types in words, for error messages. */
export const ATTACHMENT_TYPES_TEXT =
  "images (png, jpeg, gif, webp), pdf, text (txt, md, csv, json, log, yaml, xml, html, diff, patch) and zip";

/** For an `<input accept>`: the allowed extensions. */
export const ATTACHMENT_ACCEPT = Object.keys(ATTACHMENT_EXTENSIONS)
  .map((ext) => `.${ext}`)
  .join(",");

/** The lowercase extension of a file name, without the dot. Empty when there is none. */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** The mime type for an allowed file name, or undefined when its extension is not allowed. */
export function attachmentMime(name: string): string | undefined {
  return ATTACHMENT_EXTENSIONS[extensionOf(name)];
}

/**
 * True when the extension is allowed and the mime type the sender gave fits it. A missing mime
 * type or `application/octet-stream` passes (browsers leave it empty for .md and .log); a
 * mismatch like `text/html` on a .png does not.
 */
export function attachmentAllowed(name: string, mime = ""): boolean {
  const expected = attachmentMime(name);
  if (expected === undefined) return false;
  const given = mime.trim().toLowerCase();
  if (given === "" || given === "application/octet-stream" || given === expected) return true;
  const ext = extensionOf(name);
  if (ext in ATTACHMENT_TYPES.images || ext === "pdf") return false;
  if (ext === "zip") return given === "application/x-zip-compressed" || given === "application/x-zip";
  // Text types: browsers and OSes disagree on the exact mime type of a .yaml or .diff.
  return (
    given.startsWith("text/") ||
    given === "application/json" ||
    given.endsWith("+json") ||
    given.endsWith("xml") ||
    given.endsWith("yaml")
  );
}

/**
 * Whether a review card's `why` is the hand-off check's own line ("Checks failed at Install. ..."): the card shows it
 * as a failed check, and a green check clears it. Lines written before 2026-12-14 named the step first
 * ("Install failed. ...") and are read as the check's too, so an old card does not keep a failure that is gone.
 */
export function isCheckLine(why: string | undefined): boolean {
  return why !== undefined && /^(?:Checks|Merge checks|Install|Tests|Build|Lint|Types|The checks) failed\b/.test(why);
}
