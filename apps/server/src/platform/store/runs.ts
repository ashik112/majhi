import type { AuditBy, AuditDecision, AuditEntry, AuditList, AuditListInput } from "@majhi/shared";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, max, type SQL, sql } from "drizzle-orm";
import type { Db } from "./db.ts";
import { audit, permissionGrants, runs, skillUses, taskAllowances, tasks } from "./schema.ts";

/** A JSON array of names as stored on a run; undefined when none was recorded or it is not an array of strings. */
function namesOf(json: string | null): string[] | undefined {
  if (json === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === "string") : undefined;
  } catch {
    return undefined;
  }
}

export interface RunRow {
  id: number;
  task: string;
  agent: string;
  sessionId: string | undefined;
  startedAt: string;
  endedAt: string | undefined;
  stopReason: string | undefined;
  model: string | undefined;
  effort: string | undefined;
  inFlight: boolean;
  checkpoint: number;
  decisionId: string | undefined;
}

/** One row per agent process, for history and for resuming a session after a restart. */
export class RunRepo {
  constructor(private readonly db: Db) {}

  start(input: {
    task: string;
    agent: string;
    sessionId: string;
    model?: string | undefined;
    effort?: string | undefined;
    at: string;
  }): number {
    const row = this.db
      .insert(runs)
      .values({
        task: input.task,
        agent: input.agent,
        sessionId: input.sessionId,
        startedAt: input.at,
        model: input.model ?? null,
        effort: input.effort ?? null,
      })
      .returning({ id: runs.id })
      .get();
    return row.id;
  }

  /** The MCP servers a run attached. */
  setTools(id: number, tools: readonly string[]): void {
    this.db
      .update(runs)
      .set({ tools: JSON.stringify(tools) })
      .where(eq(runs.id, id))
      .run();
  }

  /** The skills a run had at launch. */
  setSkills(id: number, skills: readonly string[]): void {
    this.db
      .update(runs)
      .set({ skills: JSON.stringify(skills) })
      .where(eq(runs.id, id))
      .run();
  }

  /** An agent used a skill in this tool call. True the first time, false for a later report of the same call. */
  recordSkillUse(run: number, toolCallId: string, skill: string, at: string): boolean {
    return (
      this.db.insert(skillUses).values({ run, toolCallId, skill, at }).onConflictDoNothing().run().changes > 0
    );
  }

  /** Per skill: when it was last used and how many uses are at or after `since`. One query for every skill. */
  skillUsage(since: string): Map<string, { lastUsedAt: string; uses: number }> {
    const rows = this.db
      .select({
        skill: skillUses.skill,
        lastUsedAt: max(skillUses.at),
        uses: sql<number>`coalesce(sum(${skillUses.at} >= ${since}), 0)`,
      })
      .from(skillUses)
      .groupBy(skillUses.skill)
      .all();
    return new Map(
      rows.flatMap((r) =>
        r.lastUsedAt === null ? [] : [[r.skill, { lastUsedAt: r.lastUsedAt, uses: r.uses }]],
      ),
    );
  }

  /** Each agent's newest run in the task with the skills it had, and the distinct skills it used. */
  skillRuns(task: string): { agent: string; startedAt: string; had: string[]; used: string[] }[] {
    const latest = new Map<string, typeof runs.$inferSelect>();
    for (const r of this.db.select().from(runs).where(eq(runs.task, task)).orderBy(runs.id).all()) {
      latest.set(r.agent, r);
    }
    const ids = [...latest.values()].map((r) => r.id);
    const uses =
      ids.length === 0
        ? []
        : this.db
            .selectDistinct({ run: skillUses.run, skill: skillUses.skill })
            .from(skillUses)
            .where(inArray(skillUses.run, ids))
            .all();
    return [...latest.values()].flatMap((r) => {
      const had = namesOf(r.skills);
      if (had === undefined) return [];
      return [
        {
          agent: r.agent,
          startedAt: r.startedAt,
          had,
          used: uses.filter((u) => u.run === r.id).map((u) => u.skill),
        },
      ];
    });
  }

  /** What the agent's newest run with a record attached, with the task and time it started. */
  lastTools(agent: string): { task: string; at: string; tools: string[] } | undefined {
    const row = this.db
      .select({ task: runs.task, at: runs.startedAt, tools: runs.tools })
      .from(runs)
      .where(and(eq(runs.agent, agent), isNotNull(runs.tools)))
      .orderBy(desc(runs.id))
      .limit(1)
      .get();
    if (row?.tools == null) return undefined;
    try {
      const tools: unknown = JSON.parse(row.tools);
      if (!Array.isArray(tools)) return undefined;
      return { task: row.task, at: row.at, tools: tools.filter((t): t is string => typeof t === "string") };
    } catch {
      return undefined;
    }
  }

  end(id: number, stopReason: string, at: string): void {
    this.db
      .update(runs)
      .set({ endedAt: at, stopReason })
      .where(and(eq(runs.id, id), isNull(runs.endedAt)))
      .run();
  }

  /** Marks every run that never ended, like after a crash or restart. Returns how many. */
  endAllLive(stopReason: string, at: string): number {
    return this.db.update(runs).set({ endedAt: at, stopReason }).where(isNull(runs.endedAt)).run().changes;
  }

  /** The newest ACP session id for the pair, to resume it. A session that was handed off is never resumed. */
  lastSessionId(task: string, agent: string): string | undefined {
    const row = this.db
      .select({ sessionId: runs.sessionId, stopReason: runs.stopReason })
      .from(runs)
      .where(and(eq(runs.task, task), eq(runs.agent, agent), isNotNull(runs.sessionId)))
      .orderBy(desc(runs.id))
      .limit(1)
      .get();
    if (row === undefined || row.stopReason === "handoff") return undefined;
    return row.sessionId ?? undefined;
  }

  /** True when the agent had a session in this task before. */
  ranBefore(task: string, agent: string): boolean {
    return (
      this.db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.task, task), eq(runs.agent, agent)))
        .limit(1)
        .get() !== undefined
    );
  }

  /** A turn started (true), or ended on its own or by the owner (false). Crashes and pauses leave it set. */
  setInFlight(task: string, agent: string, runId: number, value: boolean): void {
    if (value) {
      this.db.update(runs).set({ inFlight: 1 }).where(eq(runs.id, runId)).run();
      return;
    }
    // Every run of the pair: an older run cut by a crash is continued by this one.
    this.db
      .update(runs)
      .set({ inFlight: 0 })
      .where(and(eq(runs.task, task), eq(runs.agent, agent)))
      .run();
  }

  /** (task, agent) pairs with a turn that was cut and has not continued yet. */
  interrupted(): { task: string; agent: string }[] {
    return this.db
      .selectDistinct({ task: runs.task, agent: runs.agent })
      .from(runs)
      .where(eq(runs.inFlight, 1))
      .all();
  }

  setCheckpoint(id: number, checkpoint: number, roomSeq: number): void {
    this.db.update(runs).set({ checkpoint, roomSeq }).where(eq(runs.id, id)).run();
  }

  /** The task's newest checkpoint number and the room position at it; 0 and 0 before the first. */
  lastCheckpoint(task: string): { checkpoint: number; roomSeq: number } {
    const top = this.db
      .select({ n: max(runs.checkpoint) })
      .from(runs)
      .where(eq(runs.task, task))
      .get();
    const n = top?.n ?? 0;
    if (n === 0) return { checkpoint: 0, roomSeq: 0 };
    const row = this.db
      .select({ roomSeq: runs.roomSeq })
      .from(runs)
      .where(and(eq(runs.task, task), eq(runs.checkpoint, n)))
      .orderBy(desc(runs.id))
      .limit(1)
      .get();
    return { checkpoint: n, roomSeq: row?.roomSeq ?? 0 };
  }

  /** What the run was set to: the decision provider's pick (with the decision's id) or a fallback tier's. */
  setPick(
    id: number,
    pick: { model?: string | undefined; effort?: string | undefined; decisionId?: string | undefined },
  ): void {
    this.db
      .update(runs)
      .set({
        ...(pick.decisionId === undefined ? {} : { decisionId: pick.decisionId }),
        ...(pick.model === undefined ? {} : { model: pick.model }),
        ...(pick.effort === undefined ? {} : { effort: pick.effort }),
      })
      .where(eq(runs.id, id))
      .run();
  }

  forTask(task: string): RunRow[] {
    return this.db
      .select()
      .from(runs)
      .where(eq(runs.task, task))
      .orderBy(runs.id)
      .all()
      .map((r) => ({
        id: r.id,
        task: r.task,
        agent: r.agent,
        sessionId: r.sessionId ?? undefined,
        startedAt: r.startedAt,
        endedAt: r.endedAt ?? undefined,
        stopReason: r.stopReason ?? undefined,
        model: r.model ?? undefined,
        effort: r.effort ?? undefined,
        inFlight: r.inFlight === 1,
        checkpoint: r.checkpoint,
        decisionId: r.decisionId ?? undefined,
      }));
  }
}

export interface AuditRow {
  task: string;
  agent: string;
  kind: string;
  title: string;
  decision: AuditDecision;
  by: AuditBy;
  at: string;
  /** The task's org. Filled from the task when the writer does not pass it. */
  org?: string | undefined;
  /** The target branch, the merge request link or the error. */
  detail?: string | undefined;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Every permission decision, the "allow for this task" choices, and what majhi pushed, merged or was approved to do. */
export class PermissionRepo {
  constructor(private readonly db: Db) {}

  log(row: AuditRow): void {
    const { org, detail, ...rest } = row;
    this.db
      .insert(audit)
      .values({ ...rest, org: org ?? this.orgOf(row.task) ?? null, detail: detail ?? null })
      .run();
  }

  /** The org of a task as the audit log records it: no org is "private". Undefined for a task that is gone. */
  private orgOf(task: string): string | undefined {
    const found = this.db.select({ org: tasks.org }).from(tasks).where(eq(tasks.id, task)).get();
    return found === undefined ? undefined : (found.org ?? "private");
  }

  audit(task: string): AuditRow[] {
    return this.db.select().from(audit).where(eq(audit.task, task)).orderBy(audit.id).all().map(toRow);
  }

  /** Rows across all tasks, newest first. `next` is set when older rows are left. */
  list(input: AuditListInput): AuditList {
    const limit = input.limit ?? 100;
    const where: (SQL | undefined)[] = [
      input.org === undefined ? undefined : eq(audit.org, input.org),
      input.task === undefined ? undefined : eq(audit.task, input.task),
      input.kinds === undefined || input.kinds.length === 0 ? undefined : inArray(audit.kind, input.kinds),
      input.agent === undefined ? undefined : eq(audit.agent, input.agent),
      input.decision === undefined ? undefined : eq(audit.decision, input.decision),
      input.from === undefined ? undefined : gte(audit.at, new Date(input.from).toISOString()),
      input.to === undefined ? undefined : untilEnd(input.to),
      input.before === undefined ? undefined : lt(audit.id, input.before),
    ];
    const rows = this.db
      .select()
      .from(audit)
      .where(and(...where))
      .orderBy(desc(audit.id))
      .limit(limit + 1)
      .all();
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      entries: page.map((r): AuditEntry => ({ id: r.id, ...toRow(r) })),
      ...(rows.length > limit && last !== undefined ? { next: last.id } : {}),
      kinds: this.distinct(audit.kind),
      agents: this.distinct(audit.agent),
      orgs: this.distinct(audit.org),
    };
  }

  private distinct(column: typeof audit.kind | typeof audit.agent | typeof audit.org): string[] {
    return this.db
      .selectDistinct({ value: column })
      .from(audit)
      .orderBy(column)
      .all()
      .flatMap((r) => (r.value === null ? [] : [r.value]));
  }

  /** Saves one retry. Expired grants are discarded instead of accumulating. */
  grantOnce(task: string, agent: string, fingerprint: string, expiresAt: number, now: number): void {
    this.db.transaction(() => {
      this.db.delete(permissionGrants).where(lte(permissionGrants.expiresAt, now)).run();
      this.db
        .insert(permissionGrants)
        .values({ task, agent, fingerprint, expiresAt })
        .onConflictDoUpdate({
          target: [permissionGrants.task, permissionGrants.agent, permissionGrants.fingerprint],
          set: { expiresAt },
        })
        .run();
    });
  }

  /** Atomically consumes the matching grant. A different agent, request or task cannot use it. */
  takeOnce(task: string, agent: string, fingerprint: string, now: number): boolean {
    const found = this.db
      .delete(permissionGrants)
      .where(
        and(
          eq(permissionGrants.task, task),
          eq(permissionGrants.agent, agent),
          eq(permissionGrants.fingerprint, fingerprint),
        ),
      )
      .returning({ until: permissionGrants.expiresAt })
      .get();
    return found !== undefined && found.until > now;
  }

  allow(task: string, kind: string): void {
    this.db.insert(taskAllowances).values({ task, kind }).onConflictDoNothing().run();
  }

  /** Every "allow for this task" choice, oldest task first. */
  allowances(): { task: string; kind: string }[] {
    return this.db
      .select({ task: taskAllowances.task, kind: taskAllowances.kind })
      .from(taskAllowances)
      .orderBy(taskAllowances.task, taskAllowances.kind)
      .all();
  }

  revoke(task: string, kind: string): void {
    this.db
      .delete(taskAllowances)
      .where(and(eq(taskAllowances.task, task), eq(taskAllowances.kind, kind)))
      .run();
  }

  allowed(task: string, kind: string): boolean {
    return (
      this.db
        .select({ kind: taskAllowances.kind })
        .from(taskAllowances)
        .where(and(eq(taskAllowances.task, task), eq(taskAllowances.kind, kind)))
        .get() !== undefined
    );
  }
}

/** `to` as an upper bound: a date alone covers that whole day. */
function untilEnd(to: string): SQL {
  if (!DAY.test(to)) return lte(audit.at, new Date(to).toISOString());
  const next = new Date(`${to}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return lt(audit.at, next.toISOString());
}

function toRow(r: Omit<typeof audit.$inferSelect, "id">): AuditRow {
  return {
    task: r.task,
    agent: r.agent,
    kind: r.kind,
    title: r.title,
    decision: r.decision as AuditDecision,
    by: r.by as AuditBy,
    at: r.at,
    ...(r.org === null ? {} : { org: r.org }),
    ...(r.detail === null ? {} : { detail: r.detail }),
  };
}
