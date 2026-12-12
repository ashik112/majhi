import { z } from "zod";
import { IdSchema, OrgIdSchema } from "../common/ids.ts";
import { AutonomyOrgSchema, BudgetSchema } from "../system/settings.ts";
import { AuthorityLevelSchema } from "../work/risk-kinds.ts";
import { TaskIdSchema, TaskPrioritySchema } from "../work/tasks.ts";
import { AuthoritySchema } from "./authority.ts";
import { AutonomyModeSchema, SpendSchema } from "./autonomy.ts";

/**
 * The captain per workspace (SPEC 5.18): the choice of how much it does, the upkeep chores it runs at
 * fixed moments, its lane (one chat per workspace), its log with Undo, and the guards that keep it
 * from running away. The rules are in docs/PROGRESS.md under Phase 13.
 */

import { type CaptainChore, CaptainChoreSchema } from "./chores.ts";

export { type CaptainChore, CaptainChoreSchema };

export const CHORE_LABEL: Record<CaptainChore, string> = {
  ship: "Ship finished work",
  cards: "Approval cards",
  questions: "Agents' questions",
  memory: "Memory",
  projects: "Projects",
  triage: "Task triage",
  cleanup: "Cleanup",
  followups: "Follow-ups",
  discover: "Discover tools",
  watches: "Watch coverage",
  tidy: "Tidy up",
  health: "Health sweep",
  checklist: "Owner checklist",
  wiki: "Project wiki",
};

/**
 * Why the captain cannot run a step in a workspace (docs/briefs/captain.md): typed, so Needs you names the
 * fix and nothing reads the words. `signed-out` is told by the account's own sign-in decision.
 */
export const CannotRunReasonSchema = z.enum([
  "no-captain",
  "no-account",
  "provider-not-allowed",
  "account-of-another-workspace",
  "signed-out",
  "at-limit",
]);
export type CannotRunReason = z.infer<typeof CannotRunReasonSchema>;

/** Who caused an event. The captain's own events never start an upkeep run. */
export const CaptainCauseSchema = z.enum(["owner", "agent", "captain", "majhi"]);
export type CaptainCause = z.infer<typeof CaptainCauseSchema>;

/**
 * How a run ended. `capped`: it reached a cap (actions, tokens, minutes) and stopped with a line in
 * the log. `stopped`: "Stop the captain", or a restart cut it short. `rested`: the workspace's hours,
 * a freeze, or its budget kept it from acting.
 */
export const CaptainRunStatusSchema = z.enum(["running", "done", "capped", "failed", "stopped", "rested"]);
export type CaptainRunStatus = z.infer<typeof CaptainRunStatusSchema>;

/** What Undo does for one action, as stored. */
export const CaptainUndoSchema = z.discriminatedUnion("kind", [
  /** A merge: a revert commit on each target branch. */
  z.object({
    kind: z.literal("revert"),
    repos: z
      .array(
        z.object({
          project: IdSchema,
          source: z.string().min(1),
          into: z.string().min(1),
          before: z.string().regex(/^[0-9a-f]{40,64}$/),
          after: z.string().regex(/^[0-9a-f]{40,64}$/),
        }),
      )
      .min(1)
      .max(20),
  }),
  /** A deploy: run the target's rollback. The log offers "Roll back" for it instead of Undo. */
  z.object({ kind: z.literal("rollback"), record: z.number().int().positive() }),
  /** A change to majhi.yaml or the agent files: revert that commit of the config history. */
  z.object({ kind: z.literal("config"), commit: z.string().regex(/^[0-9a-f]{7,64}$/) }),
  /** A task's priority or due date the captain set: put the old ones back. */
  z.object({
    kind: z.literal("task"),
    task: TaskIdSchema,
    priority: TaskPrioritySchema.nullable(),
    due: z.string().nullable(),
  }),
  /** A memory step (kept, merged, dropped): the memory log's own undo. */
  z.object({ kind: z.literal("memory"), event: z.number().int().positive() }),
]);
export type CaptainUndo = z.infer<typeof CaptainUndoSchema>;

/**
 * One line of the captain's log. `done`: it acted. `asked`: it handed the matter to the owner (the
 * bell has it). `skipped`: it looked and left it, with why. `failed`: the action failed.
 */
export const CaptainActionSchema = z.object({
  id: z.number().int().positive(),
  at: z.string(),
  org: z.string(),
  chore: CaptainChoreSchema,
  /** What it did, one line in plain words. */
  text: z.string(),
  /** Why, one line. */
  reason: z.string(),
  /** What it looked at, one line: the checks that passed, the card, the rule. */
  evidence: z.string().optional(),
  task: TaskIdSchema.optional(),
  /** The decision provider's decision this line came from, so the owner can say it was wrong (5.12). */
  decision: z.string().max(40).optional(),
  outcome: z.enum(["done", "asked", "skipped", "failed"]),
  /** `yes`: Undo works. `no`: it cannot be undone (a push, a removed worktree), with `undoNote`. `done`: undone. */
  undo: z.enum(["yes", "no", "done"]).optional(),
  /** What the button says when Undo works: absent is "Undo", `roll-back` is a deploy's. */
  undoWord: z.enum(["roll-back"]).optional(),
  undoNote: z.string().optional(),
  undoneAt: z.string().optional(),
});
export type CaptainAction = z.infer<typeof CaptainActionSchema>;

export const CaptainRunSchema = z.object({
  id: z.number().int().positive(),
  org: z.string(),
  chore: CaptainChoreSchema,
  startedAt: z.string(),
  endedAt: z.string().optional(),
  status: CaptainRunStatusSchema,
  /** What started it, one line. */
  trigger: z.string(),
  actions: z.number().int().nonnegative(),
  tokens: z.number().int().nonnegative(),
  note: z.string().optional(),
});
export type CaptainRun = z.infer<typeof CaptainRunSchema>;

/** One chore in one workspace. */
export const CaptainChoreStateSchema = z.object({
  chore: CaptainChoreSchema,
  /** Turned off after two failures in a row, with why. Absent: on. */
  off: z.string().optional(),
  /** A run is going now. */
  running: z.boolean().optional(),
  /** Actions it took today. */
  today: z.number().int().nonnegative(),
  lastRun: z.string().optional(),
});
export type CaptainChoreState = z.infer<typeof CaptainChoreStateSchema>;

/**
 * What keeps the captain from working in a workspace right now, derived from live state and stored nowhere:
 * a permission card waiting in one of its lanes (with the two answers that settle it), or no account that may
 * pay for its turns. Stop everything is the status's own `stopped`.
 */
export const CaptainBlockerSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("permission"),
    task: TaskIdSchema,
    item: z.string(),
    /** What it asks to run, as the card says it. */
    title: z.string(),
    allow: z.string(),
    deny: z.string(),
  }),
  z.object({ kind: z.literal("account"), why: z.string() }),
]);
export type CaptainBlocker = z.infer<typeof CaptainBlockerSchema>;

/** One workspace on the Captain page. */
export const CaptainOrgSchema = z.object({
  org: z.string(),
  name: z.string(),
  /** The workspace's one authority level, set by the owner alone. */
  level: AuthorityLevelSchema,
  /** Who decides each row: derived from the level, never stored. */
  authority: AuthoritySchema,
  /** The settings as saved, for "More rules". */
  rules: AutonomyOrgSchema,
  /** The daily budget (its cap) and what the captain and autonomous work spent here today. */
  budget: BudgetSchema.optional(),
  used: SpendSchema,
  /** Today's one line: "shipped 2, tidied 8 memories, 1 thing for you". Empty when nothing happened. */
  summary: z.string(),
  /** Open owner cards in this workspace now: the same count as Needs you. */
  forYou: z.number().int().nonnegative(),
  /** Why it does not act right now (outside hours, a freeze, budget reached). */
  resting: z.string().optional(),
  /** The account that pays for the captain's turns in this workspace. Absent when none may. */
  pays: IdSchema.optional(),
  /** The captain's thread for this workspace (a chat that is not a task to the owner). */
  lane: TaskIdSchema.optional(),
  /** What the thread is doing: the captain is in a turn, something waits on the owner, or neither. */
  thread: z.enum(["working", "waiting", "idle"]).default("idle"),
  /** The same captain's on-call (Urgent) thread here, once it exists, and what it is doing. */
  onCall: TaskIdSchema.optional(),
  urgent: z.enum(["working", "waiting", "idle"]).default("idle"),
  /** Earlier threads here, closed by Start fresh, newest first: each keeps its history. */
  past: z.array(z.object({ id: TaskIdSchema, title: z.string(), at: z.string() })).default([]),
  /** Why a message waiting on the captain here waits, when something the owner can fix is in the way. */
  blocker: CaptainBlockerSchema.optional(),
  chores: z.array(CaptainChoreStateSchema),
});
export type CaptainOrg = z.infer<typeof CaptainOrgSchema>;

/** `captain.status`. */
export const CaptainStatusSchema = z.object({
  /** Always false: the captain is never stopped, Autonomous is the switch. Kept for older clients. */
  stopped: z.boolean(),
  stoppedAt: z.string().optional(),
  /** Autonomous, the master switch for everything the captain does by itself. */
  autonomy: AutonomyModeSchema,
  /** The captain agent. Absent: none chosen yet, and nothing runs. */
  captain: IdSchema.optional(),
  /** The day the summaries cover, `YYYY-MM-DD`. */
  day: z.string(),
  orgs: z.array(CaptainOrgSchema),
});
export type CaptainStatus = z.infer<typeof CaptainStatusSchema>;

/**
 * `captain.step`: from the owner's All conversation, ask the captain's step in one workspace to do or answer
 * something. The step runs there with that workspace's access only; its answer shows in the conversation,
 * tagged with the workspace.
 */
export const CaptainStepInputSchema = z.object({
  org: OrgIdSchema,
  ask: z.string().trim().min(1).max(4000),
});
export const CaptainStepResultSchema = z.object({ org: z.string(), chat: TaskIdSchema });

export const CaptainLogInputSchema = z.object({
  org: z.string().optional(),
  before: z.number().int().positive().optional(),
  /** Only lines newer than this id, and only the few newest runs: what a tab that holds the log reads to catch up. */
  after: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export const CaptainLogResultSchema = z.object({
  actions: z.array(CaptainActionSchema),
  runs: z.array(CaptainRunSchema),
});

export const CaptainUndoInputSchema = z.object({ id: z.number().int().positive() });
export const CaptainUndoResultSchema = z.object({ action: CaptainActionSchema, detail: z.string() });

export const CaptainChoreInputSchema = z.object({
  org: z.string().min(1).max(63),
  chore: CaptainChoreSchema,
});

/** The chores the owner can run by hand: the two that run while Autonomous is Off. */
export const CaptainRunnableChoreSchema = z.enum(["memory", "cleanup"]);
export type CaptainRunnableChore = z.infer<typeof CaptainRunnableChoreSchema>;

export const CaptainRunChoreInputSchema = z.object({
  org: z.string().min(1).max(63),
  chore: CaptainRunnableChoreSchema,
});

/** `captain.runChore`: whether a run started, and one plain line either way. The run goes on in the background. */
export const CaptainRunChoreResultSchema = z.object({
  started: z.boolean(),
  text: z.string(),
});
export type CaptainRunChoreResult = z.infer<typeof CaptainRunChoreResultSchema>;

/**
 * A budget ran out while autonomous work waits, and the captain asks the owner whether to raise it for
 * today: one per budget and day. `scope` is `day` for the autonomous budget, else the workspace id.
 * "Raise" doubles the budget for that day only and never writes the saved setting.
 */
export const BudgetAskSchema = z.object({
  scope: z.string().min(1).max(63),
  /** What the budget is called on a card: "Autonomous work" or the workspace's name. */
  name: z.string(),
  /** The workspace's day, `YYYY-MM-DD`. */
  day: z.string(),
  /** The budget that ran out. */
  cap: BudgetSchema,
  /** The budget for the rest of the day after "Raise". */
  raiseTo: BudgetSchema,
  /** Tasks waiting on it when it was asked. */
  waiting: z.number().int().nonnegative(),
  /** "Hooli used its $20 for today. 3 tasks are waiting. Raise it to $40 for today?" */
  text: z.string(),
  at: z.string(),
});
export type BudgetAsk = z.infer<typeof BudgetAskSchema>;

/** `captain.asks`: what the captain asks the owner about its budgets today. */
export const CaptainAsksSchema = z.object({
  budgets: z.array(BudgetAskSchema).default([]),
});

export const BudgetAnswerInputSchema = z.object({
  scope: z.string().min(1).max(63),
  answer: z.enum(["raise", "leave"]),
});

/** Agent slots under the concurrency limits (5.17): held by running agents, waiting in line, free. */
export const SlotRoomSchema = z.object({
  inUse: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
  limit: z.number().int().nonnegative(),
  free: z.number().int().nonnegative(),
});
export type SlotRoom = z.infer<typeof SlotRoomSchema>;

/** `tasks.slots`: free agent slots overall (`agents_max`) and per account (`per_account`), for planning. */
export const SlotCapacitySchema = z.object({
  agents: SlotRoomSchema,
  accounts: z.array(SlotRoomSchema.extend({ account: z.string() })),
});
export type SlotCapacity = z.infer<typeof SlotCapacitySchema>;
