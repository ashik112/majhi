import { z } from "zod";
import { DecisionPatchSchema } from "../autopilot/decisions.ts";
import { GitAppsConfigSchema } from "../code/git-signin.ts";
import { isAbsolutePath } from "../common/paths.ts";
import {
  ConnectionConfigSchema,
  duplicateConnectionIds,
  GLOBAL_CONNECTIONS,
} from "../integrations/connections.ts";
import { PricesConfigSchema } from "../spend/usage.ts";
import { AccountConfigSchema, IdSchema, OrgsConfigSchema } from "../team/accounts.ts";
import { ProjectConfigSchema } from "../work/tasks.ts";
import {
  AutonomyFilePatchSchema,
  BudgetsFilePatchSchema,
  CleanupPatchSchema,
  CommitsPatchSchema,
  ContainersFilePatchSchema,
  ContextPatchSchema,
  EditorPatchSchema,
  LimitsPatchSchema,
  MemoryPatchSchema,
  NotificationsFilePatchSchema,
  PolicyFilePatchSchema,
  ResumePatchSchema,
  TurnsPatchSchema,
  WikiPatchSchema,
} from "./settings.ts";

/** A path in majhi.yaml: absolute, or relative to the owner's home with `~/`. */
export const ConfigPath = z
  .string()
  .trim()
  .min(1, { message: "Path is empty", abort: true })
  .refine((p) => isAbsolutePath(p) || p === "~" || p.startsWith("~/") || p.startsWith("~\\"), {
    message: "Use an absolute path, or one starting with ~/",
  });

export const MajhiConfigSchema = z
  .strictObject({
    workspaces: z.array(ConfigPath).min(1, "Add at least one workspace root"),
    tasks_dir: ConfigPath.optional(),
    /** Decision provider (5.12). Written only when the owner changes a value. */
    decisions: DecisionPatchSchema.optional(),
    /** Defaults for every org (5.13). Written only when the owner changes a value. */
    context: ContextPatchSchema.optional(),
    limits: LimitsPatchSchema.optional(),
    /** Turn limits: length, idle time and tool calls per turn (PRV-96). */
    turns: TurnsPatchSchema.optional(),
    resume: ResumePatchSchema.optional(),
    /** Agent attribution in commits (5.7). */
    commits: CommitsPatchSchema.optional(),
    /** The project wiki switch: off unless turned on here or per workspace. */
    wiki: WikiPatchSchema.optional(),
    /** Removed with the loop guard and review rounds. Old files still load; the section is ignored. */
    rooms: z.unknown().optional(),
    /** Memory curation: the auto threshold, review of every fact, the Housekeeper (5.6). */
    memory: MemoryPatchSchema.optional(),
    /** Which editor "Open in editor" uses: VS Code or Cursor. */
    editor: EditorPatchSchema.optional(),
    /** Removed in D1, kept so old config loads. */
    e2e: z.unknown().optional(),
    /** Cleanup of done tasks: after how many days (PRV-39). */
    cleanup: CleanupPatchSchema.optional(),
    /** Notifications when something needs the owner. */
    notifications: NotificationsFilePatchSchema.optional(),
    /** Previews and test services majhi runs for agents (PRV-53): the allowed images and the limits. */
    containers: ContainersFilePatchSchema.optional(),
    /** Weekly token and cost budgets per org and account, with alerts at 80% and 100% (PRV-40). */
    budgets: BudgetsFilePatchSchema.optional(),
    /** Autonomous mode (PRV-74): its caps, account floors, per-org push and merge, summary time and the owner's instructions. */
    autonomy: AutonomyFilePatchSchema.optional(),
    /** Approval policy for the captain's commands (5.16). Changing it is destructive. */
    policy: PolicyFilePatchSchema.optional(),
    boss: z.string().trim().min(1).optional(),
    /** The owner's rows of the price table (Phase 2c), in dollars per million tokens. */
    prices: PricesConfigSchema.optional(),
    accounts: z.record(IdSchema, AccountConfigSchema).optional(),
    orgs: OrgsConfigSchema.optional(),
    /** Owner-approved service connections available in every workspace. */
    connections: z.record(IdSchema, ConnectionConfigSchema).optional(),
    /** The OAuth apps majhi signs workspaces in to git hosts with. Public IDs and secret references only. */
    git_apps: GitAppsConfigSchema.optional(),
    projects: z.record(IdSchema, ProjectConfigSchema).optional(),
  })
  .superRefine((config, ctx) => {
    for (const { id, orgs } of duplicateConnectionIds({
      ...config.orgs,
      [GLOBAL_CONNECTIONS]: { connections: config.connections },
    })) {
      ctx.addIssue({
        code: "custom",
        path: ["connections", id],
        message: `Connection ${id} is in both ${orgs.join(" and ")}. Connection ids must be unique.`,
      });
    }
  });

export type MajhiConfig = z.infer<typeof MajhiConfigSchema>;

/** Name of the directory created under the first root when tasks_dir is not set. */
export const DEFAULT_TASKS_DIR_NAME = ".majhi";
