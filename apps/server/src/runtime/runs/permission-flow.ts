import { createHash, randomUUID } from "node:crypto";
import type { PermissionAsk } from "@majhi/acp";
import {
  type AllowRule,
  type AuthorityLevel,
  type CommandMeta,
  caseOf,
  currentRules,
  DEFAULT_LEVEL,
  isAlwaysKind,
  isCaptainLane,
  MAJHI_OPTION_PREFIX,
  PRIVATE,
  RISK_LABEL,
  type RiskKind,
  type RoomItem,
  riskVerdict,
  ruleCovers,
  type Task,
  withRule,
} from "@majhi/shared";
import { incidentShipsOf, levelOf } from "../../autopilot/captain/levels.ts";
import { isRootChat } from "../../autopilot/captain/tell.ts";
import type { DeferredResult, DeferredResults } from "../../integrations/connections/deferred.ts";
import { classifyCommand, type GateConnection, type GateWrite } from "../../integrations/connections/gate.ts";
import { redactSecrets } from "../../integrations/connections/redact.ts";
import { isIncidentTask } from "../../operations/cases/incident/engine.ts";
import type { ConfigService } from "../../platform/config/service.ts";
import { UserError } from "../../platform/errors.ts";
import type { RoomPayload, Store } from "../../platform/store/index.ts";
import type { RoomService } from "../../work/rooms/feed/service.ts";
import { permissionPayload } from "./items.ts";
import type { RunLive } from "./live.ts";
import {
  CLI_BACKGROUND_REFUSED,
  connectionTaskKey,
  connectionToolKey,
  connectionVerdict,
  isCliBackgroundWork,
  riskAllowKey,
  withoutUnaskedModes,
} from "./permissions.ts";
import { requestRisk } from "./request-risk.ts";
import type { AgentRun } from "./run.ts";
import { SandboxLog } from "./sandbox-log.ts";
import { riskScopeOfTask, shellRisk } from "./shell-risk.ts";

/** A permission card in the room. */
type PermissionItem = Extract<RoomItem, { type: "permission" }>;

/** The options majhi adds to a card, beside the agent's own. */
const TASK_OPTION = `${MAJHI_OPTION_PREFIX}task`;
const ALWAYS_OPTION = `${MAJHI_OPTION_PREFIX}always`;
const READS_OPTION = `${MAJHI_OPTION_PREFIX}reads`;

/** How long the owner's Allow on a captain's card lets the same command through once. */
const GRANT_MS = 60 * 60_000;

/** A card the captain does not wait on: the owner's answer reaches the captain's next turn. */
interface CaptainCard {
  task: string;
  agent: string;
  /** The command the captain asked to run, as the owner's Allow names it. */
  command: string;
  fingerprint: string;
  ask: PermissionAsk;
  risk: RiskKind;
  /** What the captain was told when the call was refused: dropped once the answer says it all. */
  told: DeferredResult | undefined;
  /** Set for a write to a connection: what the gate found, and the one MCP tool when it is one. */
  writes?: readonly GateWrite[] | undefined;
  tool?: ToolWrite | undefined;
}

/** The part of the connections service a card's "Always allow" and "It only reads" use. */
export interface ConnectionToolRules {
  addTool(id: string, tool: string, as: "allow" | "read", command: string, meta: CommandMeta): Promise<void>;
}

/**
 * Permission requests from agents (SPEC 5.15, docs/briefs/workflow-reset.md step 1b): each request has a risk
 * kind, read from its typed parts (`request-risk.ts`), and the workspace's one authority level says which
 * kinds go ahead. What is inside the task never asks and leaves one log row per kind per minute. A kind the
 * level does not allow waits in the room for the owner, who can allow it once, for this task, or "Always" in
 * this workspace for the kinds that can be saved. Kinds that always ask (deleting outside the task, secrets, a
 * client's server) offer Allow once and Deny only.
 * For a run that holds connections the gate comes first (5.14): reads of them run, and a write runs only
 * when the connection's `allow` holds it or the owner says so, once. Each is an audit row of kind
 * `connection-write`. A call of an MCP tool that is not destructive also offers "Allow in this task" (kept for
 * that connection and tool in this task only), and, to the owner alone, "Always allow this tool" (the tool
 * joins the connection's `allow`) and "It only reads" (it joins the connection's read tools). A destructive
 * write is never allowed by `allow` or a remembered choice, its card offers only Allow once and Deny.
 * The captain answers no permission card: a card exists because the level does not cover it.
 * The captain itself never waits on a card (`askCaptain`): its call is refused at once and says so, the card stays
 * for the owner, and the owner's answer wakes the captain. An Allow lets that same command run once when the
 * captain asks again, so it runs in the captain's own sandbox and not in majhi.
 */
export class PermissionFlow {
  private readonly sandbox: SandboxLog;
  /** Pending cards, rebuilt from their bounded, hashed resume metadata after restart. */
  private readonly captainCards = new Map<string, CaptainCard>();
  /** Requests the restart ended, until their agents are woken. */
  private readonly restarted: PermissionItem[] = [];

  constructor(
    private readonly deps: {
      store: Store;
      room: RoomService;
      connections?: ConnectionToolRules | undefined;
      /** Where the level, the incident switches and the saved Always rules are read, and where Always is saved. */
      config?: ConfigService | undefined;
      /** A card for the owner appeared or went: the captain's status (what a waiting message waits on) is read again. */
      onCardChange?: (() => void) | undefined;
      /** What the owner said on a captain's card, for the captain's next tool call or turn. */
      deferred?: DeferredResults | undefined;
      /**
       * Runs a command the owner allowed in the agent's own sandbox, as a background process the agent is woken
       * about when it ends. Resolves with the process id; rejects when it cannot start.
       */
      runAllowed?: ((task: string, agent: string, command: string) => Promise<string>) | undefined;
      /**
       * A better way to do what a raw command asks, in a sentence, when the project has one: a push or a job play
       * where majhi deploys the whole task with one click. Shown on the card and told to the captain.
       */
      deployWay?:
        | ((task: string, command: string) => Promise<{ card: string; captain: string } | undefined>)
        | undefined;
      /** Wakes an agent with a message from majhi (`RunManager.notify`). */
      notify?: ((task: string, agent: string, text: string, claim?: () => boolean) => void) | undefined;
    },
    private readonly live: RunLive,
    private readonly now: () => Date,
  ) {
    this.sandbox = new SandboxLog((row) => deps.store.permissions.log(row), now);
  }

  /** The session's permission handler. Resolves with the option id, or undefined when cancelled. */
  async ask(run: AgentRun, request: PermissionAsk, signal: AbortSignal): Promise<string | undefined> {
    const { store, room } = this.deps;
    if (isCliBackgroundWork(request)) return this.refuseCliBackground(run, request);
    const held = run.connections?.gate ?? [];
    // A run that holds connections never lets the CLI stop asking.
    const ask = held.length === 0 ? request : { ...request, options: withoutUnaskedModes(request.options) };
    const verdict = connectionVerdict(ask, held, (id) => run.mapper?.toolTitle(id));
    const task = store.tasks.get(run.task);
    const boss = (await this.deps.config?.sections())?.boss;
    const captains =
      task !== undefined &&
      task.team[0] === run.agent &&
      (isCaptainLane(task) || (boss !== undefined && isRootChat(task, boss)));
    if (verdict.kind === "write") return this.askWrite(run, ask, verdict.writes, signal, captains);
    const once = ask.options.find((o) => o.kind === "allow_once");
    const org = task?.org ?? PRIVATE;
    const kind = requestRisk(ask, riskScopeOfTask(task));
    const { level, rules, incident } = await this.policyOf(org);
    const go = riskVerdict(level, rules, org, kind, {
      incident,
      incidentFix: task !== undefined && isIncidentTask(task),
    });
    const keptForTask =
      !go.go && isAlwaysKind(kind) && store.permissions.allowed(run.task, riskAllowKey(kind));
    const id = `perm:${run.runId ?? "x"}:${++run.permSeq}`;
    const way =
      ask.kind === "execute" && ask.command !== undefined
        ? await this.deps.deployWay?.(run.task, ask.command).catch(() => undefined)
        : undefined;
    const hint = way?.card;
    const base = {
      type: "permission" as const,
      agent: run.agent,
      title: ask.title,
      ...(ask.toolCallId === undefined ? {} : { toolCallId: ask.toolCallId }),
      risk: kind,
      resume: this.resumeOf(ask),
      options: ask.options,
      ...(hint === undefined ? {} : { hint }),
    };
    if (once !== undefined && !go.go && !keptForTask && this.takeGrant(run, ask)) {
      room.post(run.task, id, { ...base, state: "auto", chosen: once.id });
      this.log(run, ask, "allow", "owner", "The owner allowed it on its card");
      return Promise.resolve(once.id);
    }
    if (once !== undefined && (go.go || keptForTask)) {
      if (kind === "sandbox") {
        this.sandbox.note({
          task: run.task,
          agent: run.agent,
          kind: ask.kind ?? "other",
          title: redactSecrets(ask.title, run.connections?.secrets ?? []),
          org,
        });
      } else {
        room.post(run.task, id, { ...base, state: "auto", chosen: once.id });
        this.log(run, ask, "allow", "rule", go.go && go.by === "rule" ? "Always" : "level");
      }
      return Promise.resolve(once.id);
    }
    const reused = this.reuse(run, ask, signal, captains);
    if (reused !== undefined) return reused;
    const refused = this.refusedInCase(run, ask, id, base);
    if (refused !== undefined) return refused;
    const options = this.cardOptions(ask.options, once?.id, kind);
    room.post(run.task, id, { ...base, options, state: "pending" });
    this.deps.onCardChange?.();
    if (captains) return this.askCaptain(run, { ...ask, options }, id, kind, undefined, way?.captain);
    this.live.set(run, { status: "waiting" });
    return new Promise<string | undefined>((resolve) => {
      run.pending.set(id, { ask: { ...ask, options }, resolve, risk: kind });
      signal.addEventListener("abort", () => this.cancelOne(run, id), { once: true });
    });
  }

  /**
   * The CLI's own background shell or Monitor is refused without a card: the agent is told to use majhi-processes,
   * on its next majhi call or in a message after its turn, whichever comes first.
   */
  private refuseCliBackground(run: AgentRun, ask: PermissionAsk): Promise<string | undefined> {
    this.log(run, ask, "deny", "rule", "The CLI's own background work: use majhi-processes");
    const told = this.deps.deferred?.add(run.task, run.agent, CLI_BACKGROUND_REFUSED);
    this.deps.notify?.(run.task, run.agent, CLI_BACKGROUND_REFUSED, told?.claim);
    const no =
      ask.options.find((o) => o.kind === "reject_once") ?? ask.options.find((o) => o.kind === "reject_always");
    return Promise.resolve(no?.id);
  }

  /**
   * The captain never waits on a card: its call is refused at once with the reject option, and the next majhi
   * call it makes says why. The card stays for the owner and is not tied to this run, so the end of the turn, a
   * fresh session or a stop does not take it away. `answerCaptainCard` wakes the captain with the answer.
   */
  private askCaptain(
    run: AgentRun,
    ask: PermissionAsk,
    id: string,
    kind: RiskKind,
    write?: { writes: readonly GateWrite[]; tool: ToolWrite | undefined },
    hint?: string,
  ): Promise<string | undefined> {
    const command = ask.command ?? ask.title;
    const shown = redactSecrets(command, run.connections?.secrets ?? []);
    const told = this.deps.deferred?.add(
      run.task,
      run.agent,
      `\`${shown}\` needs the owner, so it did not run. The owner was asked with a card, and you are woken with their answer. Go on with whatever does not need it; do not ask for it again until then.${hint === undefined ? "" : ` ${hint}`}`,
    );
    this.captainCards.set(id, {
      task: run.task,
      agent: run.agent,
      command: shown,
      fingerprint: requestFingerprint(ask, write?.writes),
      ask,
      risk: kind,
      told,
      ...(write === undefined ? {} : { writes: write.writes, tool: write.tool }),
    });
    const no =
      ask.options.find((o) => o.kind === "reject_once") ??
      ask.options.find((o) => o.kind === "reject_always");
    return Promise.resolve(no?.id);
  }

  /**
   * Whether the owner's answer on this card is still to come, though no run waits on it. An expired card, or one
   * whose task is done or whose agent left it, is not kept: the stale sweep closes it, not the owner's click.
   */
  keeps(itemId: string): boolean {
    const held = this.captainCards.get(itemId);
    if (held === undefined) return false;
    const item = this.deps.room.get(held.task, itemId);
    return item?.type === "permission" && this.captainCardLive(held, item);
  }

  /** The card is gone from the room (answered elsewhere or closed by the sweep): nothing waits on it here. */
  forget(itemId: string): void {
    this.captainCards.delete(itemId);
  }

  private captainCardLive(held: CaptainCard, item: Extract<RoomItem, { type: "permission" }>): boolean {
    const task = this.deps.store.tasks.get(held.task);
    return (
      (item.resume?.expiresAt ?? 0) > this.now().getTime() &&
      task !== undefined &&
      task.status !== "done" &&
      task.team.includes(held.agent)
    );
  }

  /** The command the owner allowed runs once, when the captain asks for it again. */
  private takeGrant(run: AgentRun, ask: PermissionAsk, writes?: readonly GateWrite[]): boolean {
    const task = this.deps.store.tasks.get(run.task);
    if (task === undefined || task.status === "done" || !task.team.includes(run.agent)) return false;
    return this.deps.store.permissions.takeOnce(
      run.task,
      run.agent,
      requestFingerprint(ask, writes),
      this.now().getTime(),
    );
  }

  /**
   * The owner answered a card the captain does not wait on. Allow lets the same command through once when the
   * captain asks again, and both answers wake the captain with a line that says so.
   */
  private answerCaptainCard(held: CaptainCard, itemId: string, option: string): RoomItem {
    const { store, room } = this.deps;
    const item = room.get(held.task, itemId);
    if (item === undefined || item.type !== "permission") throw new UserError("That card is gone.", 404);
    if (!this.captainCardLive(held, item)) {
      this.captainCards.delete(itemId);
      room.post(item.task, itemId, permissionPayload(item, { state: "cancelled" }));
      throw new UserError("This approval expired or its task changed. Request the operation again.", 409);
    }
    const chosen = held.ask.options.find((o) => o.id === option);
    if (chosen === undefined) {
      throw new UserError(
        `"${option}" is not one of the options: ${held.ask.options.map((o) => o.id).join(", ")}.`,
      );
    }
    const allowed = chosen.kind === "allow_once" || chosen.kind === "allow_always";
    this.captainCards.delete(itemId);
    const decision = allowed ? "allow" : "deny";
    for (const write of held.writes ?? [undefined]) {
      store.permissions.log({
        task: held.task,
        agent: held.agent,
        kind: write === undefined ? (held.ask.kind ?? "other") : "connection-write",
        title: redactSecrets(write === undefined ? held.ask.title : write.action, []),
        decision,
        by: "owner",
        at: this.now().toISOString(),
      });
    }
    // majhi's own choices on a write: this task's memory, or the connection's own lists.
    if (allowed && held.writes !== undefined && chosen.id.startsWith(MAJHI_OPTION_PREFIX)) {
      this.remember(held.task, held.writes, chosen.id);
    }
    if (allowed && isAlwaysKind(held.risk)) {
      if (chosen.id === ALWAYS_OPTION) this.keepRule(held.task, held.risk);
      else if (chosen.kind === "allow_always") store.permissions.allow(held.task, riskAllowKey(held.risk));
    }
    store.transaction(() => {
      if (allowed)
        store.permissions.grantOnce(
          held.task,
          held.agent,
          held.fingerprint,
          this.now().getTime() + GRANT_MS,
          this.now().getTime(),
        );
      room.post(item.task, itemId, permissionPayload(item, { state: "answered", chosen: option }));
    });
    if (allowed)
      this.tellCaptain(
        held,
        `The owner allowed \`${held.command}\`. Make the call again now: it goes ahead once without asking.`,
      );
    else
      this.tellCaptain(
        held,
        `The owner did not allow \`${held.command}\`. It did not run. Go on without it.`,
      );
    this.deps.onCardChange?.();
    const updated = room.get(held.task, itemId);
    if (updated === undefined) throw new Error("The prompt was not stored");
    return updated;
  }

  /** Only a hash and non-secret tool identity survive a restart. Pending cards expire after one day. */
  private resumeOf(
    ask: PermissionAsk,
    writes?: readonly GateWrite[],
    held?: readonly GateConnection[],
  ): NonNullable<PermissionItem["resume"]> {
    const tool = toolWriteOf(writes ?? []);
    return {
      fingerprint: requestFingerprint(ask, writes),
      expiresAt: this.now().getTime() + 24 * GRANT_MS,
      ...(tool === undefined ? {} : { tool }),
      ...(ask.kind === "execute" && (ask.command === undefined || ask.command === ask.title) ? { exec: true } : {}),
      ...(held === undefined || held.length === 0
        ? {}
        : {
            held: held.slice(0, 100).map((c) => ({
              id: c.id,
              type: c.type,
              ...(c.context === undefined ? {} : { context: c.context }),
              ...(c.clis === undefined ? {} : { clis: c.clis.slice(0, 50) }),
              ...(c.server === undefined ? {} : { server: c.server }),
            })),
          }),
    };
  }

  /**
   * At start, after `recover`: each restored card is judged again by majhi's current rules, which an update may have
   * changed. A card they no longer ask for is closed as allowed by majhi, the call is let through once, and its agent
   * is told to make it again. Only a command line is judged again; a tool call or a file write keeps its card.
   */
  async recheck(): Promise<void> {
    const { store, room } = this.deps;
    for (const [id, held] of [...this.captainCards]) {
      const item = room.get(held.task, id);
      if (item?.type !== "permission" || item.state !== "pending") continue;
      const task = store.tasks.get(held.task);
      if (task === undefined) continue;
      const asks = await this.stillAsks(item, task).catch(() => true);
      if (!asks) this.closeAsAllowed(held, id, item, task.status !== "paused" && task.status !== "done");
    }
  }

  private async stillAsks(item: PermissionItem, task: Task): Promise<boolean> {
    const command = item.title;
    // A connection write is judged again only when the card kept what the gate reads, or when the gate could not
    // name a connection at all: then only what the line is (a hidden run, a line it cannot read) made it a write.
    if (item.connection !== undefined) {
      const held: GateConnection[] | undefined =
        item.resume?.held?.map((c) => ({ ...c, allow: [] })) ??
        (item.connection.id === undefined ? [{ id: "unknown", type: "env", clis: [], allow: [] }] : undefined);
      if (held === undefined || item.resume?.tool !== undefined) return true;
      if (classifyCommand(command, held).kind === "write") return true;
    } else if (item.resume?.exec !== true && !/[;|$\n]/.test(command)) {
      // Cards from before `exec` was kept: a title with a shell's `;`, `|`, `$` or lines is a command line.
      return true;
    }
    const kind = shellRisk(command, riskScopeOfTask(task));
    const org = task.org ?? PRIVATE;
    const { level, rules, incident } = await this.policyOf(org);
    return !riskVerdict(level, rules, org, kind, { incident, incidentFix: isIncidentTask(task) }).go;
  }

  private closeAsAllowed(held: CaptainCard, id: string, item: PermissionItem, wake: boolean): void {
    const { store, room } = this.deps;
    const once = item.options.find((o) => o.kind === "allow_once");
    this.captainCards.delete(id);
    store.transaction(() => {
      store.permissions.grantOnce(
        held.task,
        held.agent,
        held.fingerprint,
        this.now().getTime() + GRANT_MS,
        this.now().getTime(),
      );
      room.post(
        item.task,
        id,
        permissionPayload(item, { state: "auto", ...(once === undefined ? {} : { chosen: once.id }) }),
      );
    });
    const text = `majhi no longer needs the owner for \`${held.command}\`. Make the call again now: it goes ahead without asking.`;
    // A paused task hears it with its next majhi call after it resumes, not now.
    if (wake) this.tellCaptain(held, text);
    else {
      if (held.told !== undefined) this.deps.deferred?.discard(held.task, held.agent, held.told);
      this.deps.deferred?.add(held.task, held.agent, text);
    }
    this.deps.onCardChange?.();
  }

  /** Repeated requests share the original card instead of producing a second approval. */
  private reuse(
    run: AgentRun,
    ask: PermissionAsk,
    signal: AbortSignal,
    captains: boolean,
    writes?: readonly GateWrite[],
  ): Promise<string | undefined> | undefined {
    const fingerprint = requestFingerprint(ask, writes);
    for (const [id, held] of this.captainCards) {
      if (held.task !== run.task || held.agent !== run.agent || held.fingerprint !== fingerprint) continue;
      const item = this.deps.room.get(run.task, id);
      if (
        item?.type !== "permission" ||
        item.state !== "pending" ||
        (item.resume?.expiresAt ?? 0) <= this.now().getTime()
      )
        continue;
      if (captains) return Promise.resolve(ask.options.find((o) => o.kind === "reject_once")?.id);
      this.captainCards.delete(id);
      this.live.set(run, { status: "waiting" });
      return new Promise((resolve) => {
        run.pending.set(id, {
          ask: { ...ask, options: item.options },
          resolve,
          ...(writes === undefined ? { risk: item.risk } : { writes }),
        });
        signal.addEventListener("abort", () => this.cancelOne(run, id), { once: true });
      });
    }
    return undefined;
  }

  /** Restores a pending card without ever executing a stored command on the owner's machine. */
  private restore(item: PermissionItem): boolean {
    const resume = item.resume;
    const task = this.deps.store.tasks.get(item.task);
    if (
      resume === undefined ||
      resume.expiresAt <= this.now().getTime() ||
      task === undefined ||
      task.status === "done" ||
      !task.team.includes(item.agent)
    )
      return false;
    this.captainCards.set(item.id, {
      task: item.task,
      agent: item.agent,
      command: item.title,
      fingerprint: resume.fingerprint,
      ask: { title: item.title, options: item.options },
      risk: item.risk ?? "sandbox",
      told: undefined,
      ...(resume.tool === undefined ? {} : { tool: resume.tool }),
      // What the owner's "Allow in this task" keeps, from what the card shows.
      ...(item.connection?.id === undefined
        ? {}
        : {
            writes: [
              {
                connection: item.connection.id,
                action: item.connection.action,
                why: item.connection.why,
                destructive: item.connection.destructive === true,
                allowed: false,
                ...(resume.tool === undefined ? {} : { tool: resume.tool.name }),
              },
            ],
          }),
    });
    return true;
  }

  /** The captain hears it with its next majhi call, or in a message of its own, whichever comes first. */
  private tellCaptain(held: CaptainCard, text: string): void {
    const { deferred, notify } = this.deps;
    if (held.told !== undefined) deferred?.discard(held.task, held.agent, held.told);
    const result = deferred?.add(held.task, held.agent, text);
    notify?.(held.task, held.agent, text, result?.claim);
  }

  /**
   * A helper in a client case never asks the owner (docs/briefs/instructions.md): what the level does not allow is
   * refused, with the card left as a line that says so, and the captain decides what to do about it. Resolves with
   * the refusing option, or undefined when the run is not a case's.
   */
  private refusedInCase(
    run: AgentRun,
    ask: PermissionAsk,
    id: string,
    base: Omit<Extract<RoomPayload, { type: "permission" }>, "state" | "options" | "chosen">,
  ): Promise<string | undefined> | undefined {
    const task = this.deps.store.tasks.get(run.task);
    if (task === undefined || caseOf(task) === undefined) return undefined;
    const no = ask.options.find((o) => o.kind === "reject_once" || o.kind === "reject_always");
    this.deps.room.post(run.task, id, {
      ...base,
      options: ask.options,
      state: "auto",
      ...(no === undefined ? {} : { chosen: no.id }),
    });
    this.deps.room.post(run.task, `case-no:${id}`, {
      type: "system",
      level: "info",
      text: `@${run.agent} asked for "${ask.title}", which the workspace's level does not allow. A helper in a case does not ask the owner: it was refused. The captain decides.`,
    });
    return Promise.resolve(no?.id);
  }

  /** The workspace's level, its saved Always rules and its incident switches, from the cached settings. */
  private async policyOf(org: string): Promise<{
    level: AuthorityLevel;
    rules: AllowRule[];
    incident: ReturnType<typeof incidentShipsOf>;
  }> {
    const config = this.deps.config;
    if (config === undefined) return { level: DEFAULT_LEVEL, rules: [], incident: {} };
    const { autonomy, policy } = await config.settings();
    return {
      level: levelOf(autonomy, org),
      rules: currentRules(policy),
      incident: incidentShipsOf(autonomy, org),
    };
  }

  /**
   * The options of a card for a kind the level does not allow. The kinds that can be saved offer Allow in
   * this task and Always in this workspace; the others offer the agent's own Allow once and Deny only, because
   * the agent's own "allow always" would let its CLI stop asking where majhi cannot see.
   */
  private cardOptions(
    own: PermissionAsk["options"],
    onceId: string | undefined,
    kind: RiskKind,
  ): PermissionAsk["options"] {
    if (onceId === undefined) return own;
    const kept = own.filter((o) => o.kind !== "allow_always");
    if (!isAlwaysKind(kind)) return kept;
    return kept.flatMap((o) =>
      o.id === onceId
        ? [
            o,
            { id: TASK_OPTION, name: "Allow in this task", kind: "allow_always" as const },
            {
              id: ALWAYS_OPTION,
              name: `Always ${RISK_LABEL[kind]} in this workspace`,
              kind: "allow_always" as const,
            },
          ]
        : [o],
    );
  }

  /** A connection write: allowed by the connection's `allow`, else a prompt that names the connection. */
  async askWrite(
    run: AgentRun,
    ask: PermissionAsk,
    writes: readonly GateWrite[],
    signal: AbortSignal,
    captains = false,
  ): Promise<string | undefined> {
    const { room } = this.deps;
    const id = `perm:${run.runId ?? "x"}:${++run.permSeq}`;
    const once = ask.options.find((o) => o.kind === "allow_once");
    const first = writes[0];
    const name = run.connections?.uses.find((u) => u.id === first?.connection)?.name;
    const destroys = writes.find((w) => w.destroys !== undefined)?.destroys;
    const connection = {
      ...(first?.connection === undefined ? {} : { id: first.connection }),
      name: name ?? first?.connection ?? "a connection",
      action: writes.map((w) => w.action).join("; "),
      why: first?.why ?? "it may change something",
      ...(writes.some((w) => w.destructive) ? { destructive: true } : {}),
      ...(destroys === undefined ? {} : { destroys }),
    };
    const base = {
      type: "permission" as const,
      agent: run.agent,
      title: ask.title,
      ...(ask.toolCallId === undefined ? {} : { toolCallId: ask.toolCallId }),
      risk: "client-server-write" as const,
      resume: this.resumeOf(ask, writes, run.connections?.gate),
      connection,
    };
    const tool = toolWriteOf(writes);
    const remembered =
      (tool !== undefined && this.deps.store.permissions.allowed(run.task, toolKey(tool))) ||
      this.allowedInTask(run.task, writes);
    if (once !== undefined && (writes.every((w) => w.allowed) || remembered)) {
      room.post(run.task, id, { ...base, options: ask.options, state: "auto", chosen: once.id });
      this.logWrites(run, writes, "allow", "rule");
      return Promise.resolve(once.id);
    }
    if (once !== undefined && this.takeGrant(run, ask, writes)) {
      room.post(run.task, id, { ...base, options: ask.options, state: "auto", chosen: once.id });
      this.logWrites(run, writes, "allow", "owner");
      return Promise.resolve(once.id);
    }
    const reused = this.reuse(run, ask, signal, captains, writes);
    if (reused !== undefined) return reused;
    const refused = this.refusedInCase(run, ask, id, base);
    if (refused !== undefined) return refused;
    // The agent's own "allow always" is dropped: it would let the CLI run the call again without asking.
    // A tool write gets majhi's own choices instead, which majhi keeps and enforces.
    const kept = once === undefined ? ask.options : ask.options.filter((o) => o.kind !== "allow_always");
    // A write that destroys nothing to a named connection also offers "Allow in this task": every such write to
    // that connection, for the rest of the task. A tool write adds the tool's own lists.
    const forTask = taskable(writes) ? [{ ...TASK_CHOICE, name: `Allow ${connection.name} in this task` }] : [];
    const extra = tool === undefined ? forTask : [...forTask, ...TOOL_OPTIONS];
    const options =
      once === undefined || extra.length === 0
        ? kept
        : kept.flatMap((o) => (o.id === once.id ? [o, ...extra] : [o]));
    room.post(run.task, id, { ...base, options, state: "pending" });
    this.deps.onCardChange?.();
    // The captain does not wait on it, as on any card: its call is refused now and the owner's answer wakes it.
    if (captains) {
      return this.askCaptain(run, { ...ask, options }, id, "client-server-write", { writes, tool });
    }
    this.live.set(run, { status: "waiting" });
    return new Promise<string | undefined>((resolve) => {
      run.pending.set(id, { ask: { ...ask, options }, resolve, writes });
      signal.addEventListener("abort", () => this.cancelOne(run, id), { once: true });
    });
  }

  /** The owner picked one of the prompt's options. */
  answer(run: AgentRun | undefined, task: string, itemId: string, option: string, captain = false): RoomItem {
    const { store, room } = this.deps;
    const existing = room.get(task, itemId);
    if (
      !this.captainCards.has(itemId) &&
      run?.pending.has(itemId) !== true &&
      existing?.type === "permission" &&
      existing.state === "pending"
    )
      this.restore(existing);
    const held = this.captainCards.get(itemId);
    if (held !== undefined && held.task === task) {
      // A card is there because the workspace's level does not cover the action: the owner answers it.
      if (captain)
        throw new UserError("This is above the workspace's level. Only the owner answers it.", 409);
      return this.answerCaptainCard(held, itemId, option);
    }
    const pending = run?.pending.get(itemId);
    const item = room.get(task, itemId);
    // Not in this room at all: nothing is closed, so say that instead of "the card is closed".
    if (item === undefined) throw new UserError(`There is no card ${itemId} in ${task}.`, 404);
    if (run === undefined || pending === undefined || item.type !== "permission") {
      // A card left from a run that ended or was replaced: close it, so it does not stay to be clicked again.
      if (item?.type === "permission" && item.state === "pending") {
        room.post(item.task, item.id, permissionPayload(item, { state: "cancelled" }));
        this.deps.onCardChange?.();
        this.wake([item], "its run had ended");
      }
      throw new UserError("That question ended: the agent moved on. The card is closed.", 409);
    }
    // A card is there because the workspace's level does not cover the action: the owner answers it.
    if (captain) throw new UserError("This is above the workspace's level. Only the owner answers it.", 409);
    const chosen = pending.ask.options.find((o) => o.id === option);
    if (chosen === undefined) {
      throw new UserError(
        `"${option}" is not one of the options: ${pending.ask.options.map((o) => o.id).join(", ")}.`,
      );
    }
    const allowed = chosen.kind === "allow_once" || chosen.kind === "allow_always";
    const mine = chosen.id.startsWith(MAJHI_OPTION_PREFIX);
    const kind = pending.risk;
    // majhi's own choices are only on a connection write or on a kind that can be saved.
    if (mine && pending.writes === undefined && (kind === undefined || !isAlwaysKind(kind))) {
      throw new UserError("That choice does not fit this prompt.", 409);
    }
    // majhi's choices all let this one call through: the agent is told the once-option.
    const resolveWith = mine
      ? (pending.ask.options.find((o) => o.kind === "allow_once")?.id ?? chosen.id)
      : chosen.id;
    run.pending.delete(itemId);
    if (mine && pending.writes !== undefined) this.remember(run.task, pending.writes, chosen.id);
    if (pending.writes !== undefined) {
      this.logWrites(run, pending.writes, allowed ? "allow" : "deny", "owner");
    } else {
      this.log(run, pending.ask, allowed ? "allow" : "deny", "owner");
      if (allowed && kind !== undefined && isAlwaysKind(kind)) {
        if (chosen.id === ALWAYS_OPTION) this.keepRule(task, kind);
        else if (chosen.kind === "allow_always") store.permissions.allow(task, riskAllowKey(kind));
      }
    }
    room.post(item.task, itemId, permissionPayload(item, { state: "answered", chosen: option }));
    pending.resolve(resolveWith);
    this.backToWork(run);
    this.deps.onCardChange?.();
    const updated = room.get(task, itemId);
    if (updated === undefined) throw new Error("The prompt was not stored");
    return updated;
  }

  /** Saves "Always" for the kind in the task's workspace: one rule per workspace and kind. If it cannot be saved, the next one asks again. */
  private keepRule(task: string, kind: RiskKind): void {
    const config = this.deps.config;
    if (config === undefined || !isAlwaysKind(kind)) return;
    const org = this.deps.store.tasks.get(task)?.org ?? PRIVATE;
    void (async () => {
      const { policy } = await config.settings();
      const rules = currentRules(policy);
      if (ruleCovers(rules, org, kind)) return;
      await config.setSettings(
        { policy: { rules: withRule(rules, { org, kind }) } },
        {
          command: "policy.set",
          meta: {
            actor: { kind: "owner" },
            reason: "Owner chose Always on a card",
            task,
          },
          summary: `always ${RISK_LABEL[kind]} in ${org}`,
        },
      );
    })().catch(() => undefined);
  }

  /** Whether the owner chose "Allow in this task" for the connection of every one of these writes. */
  private allowedInTask(task: string, writes: readonly GateWrite[]): boolean {
    return (
      taskable(writes) &&
      writes.every((w) => this.deps.store.permissions.allowed(task, connectionTaskKey(w.connection ?? "")))
    );
  }

  /** What one of majhi's choices on a write keeps: this task's memory, or the connection's own lists. */
  private remember(task: string, writes: readonly GateWrite[], choice: string): void {
    if (choice === TASK_OPTION) {
      if (!taskable(writes)) return;
      for (const w of writes) this.deps.store.permissions.allow(task, connectionTaskKey(w.connection ?? ""));
      return;
    }
    const tool = toolWriteOf(writes);
    if (tool === undefined) return;
    const as = choice === ALWAYS_OPTION ? "allow" : choice === READS_OPTION ? "read" : undefined;
    if (as === undefined) return;
    const meta: CommandMeta = {
      actor: { kind: "owner" },
      reason:
        as === "allow" ? "Owner chose Always allow this tool on a card" : "Owner said a tool only reads",
      task,
    };
    // The call is already let through. If the list cannot be saved, the next call asks again.
    void this.deps.connections
      ?.addTool(
        tool.connection,
        tool.name,
        as,
        as === "allow" ? "connections.allow" : "connections.edit",
        meta,
      )
      .catch(() => undefined);
  }

  /** Withdraws every prompt of the run that still waits. */
  /**
   * Preserve bounded cards when a session is replaced. Legacy or expired cards are closed and their agent is told.
   */
  dropOrphans(run: AgentRun): void {
    const { store, room } = this.deps;
    const dropped: PermissionItem[] = [];
    for (const item of store.room.pendingPermissions()) {
      if (item.type !== "permission" || item.task !== run.task || item.agent !== run.agent) continue;
      if (run.pending.has(item.id) || this.captainCards.has(item.id) || this.restore(item)) continue;
      room.post(item.task, item.id, permissionPayload(item, { state: "cancelled" }));
      dropped.push(item);
    }
    if (dropped.length === 0) return;
    this.deps.onCardChange?.();
    this.wake(dropped, "its session was replaced");
  }

  /**
   * At server start: restore bounded permission cards. Legacy or expired cards end with one line per task;
   * their agents are woken by `wakeAfterRestart` once everything is built.
   */
  recover(): void {
    const { store, room } = this.deps;
    const told = new Set<string>();
    for (const item of store.room.pendingPermissions()) {
      if (item.type !== "permission") continue;
      if (this.restore(item)) continue;
      room.post(item.task, item.id, permissionPayload(item, { state: "cancelled" }));
      this.restarted.push(item);
      // One line per task: why the request vanished.
      if (told.has(item.task)) continue;
      told.add(item.task);
      room.post(item.task, `restart:${randomUUID()}`, {
        type: "system",
        level: "info",
        text: "majhi restarted, so the open permission request ended. The agent is told to ask again if it still needs it.",
      });
    }
  }

  /** Wakes the agents whose request the restart ended, once each. */
  wakeAfterRestart(): void {
    this.wake(this.restarted.splice(0), "majhi restarted");
    void this.recheck().catch(() => undefined);
  }

  /**
   * An open request ended and nobody answered it: the agent that asked is woken with one line, through the same
   * `notify` as any other wake. Once per agent and task; the cards are closed first, so a request is never woken
   * twice. Not for a task that is done or paused. The agent may no longer need it, and majhi's rules may have changed, so
   * the command may now run without asking.
   */
  private wake(items: readonly PermissionItem[], why: string): void {
    const { store, notify } = this.deps;
    const seen = new Set<string>();
    for (const { task: id, agent } of items) {
      const key = `${id}\u0000${agent}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const task = store.tasks.get(id);
      // A paused task goes on from its own resume, with the agent told then; a done one has nothing left to ask.
      if (task === undefined || task.status === "done" || task.status === "paused") continue;
      if (!task.team.includes(agent)) continue;
      notify?.(id, agent, endedRequestLine(why));
    }
  }

  cancelAll(run: AgentRun, preserve = false): void {
    for (const id of [...run.pending.keys()]) {
      const item = this.deps.room.get(run.task, id);
      if (preserve && item?.type === "permission" && this.restore(item)) {
        const pending = run.pending.get(id);
        run.pending.delete(id);
        pending?.resolve(undefined);
      } else this.cancelOne(run, id);
    }
  }

  /** Marks one pending prompt cancelled and releases the agent's wait. */
  private cancelOne(run: AgentRun, id: string): void {
    const pending = run.pending.get(id);
    if (pending === undefined) return;
    run.pending.delete(id);
    const item = this.deps.room.get(run.task, id);
    if (item !== undefined && item.type === "permission" && item.state === "pending") {
      this.deps.room.post(item.task, id, permissionPayload(item, { state: "cancelled" }));
    }
    if (pending.writes !== undefined) this.logWrites(run, pending.writes, "cancelled", "owner");
    else this.log(run, pending.ask, "cancelled", "owner");
    pending.resolve(undefined);
    this.backToWork(run);
    this.deps.onCardChange?.();
  }

  private backToWork(run: AgentRun): void {
    if (run.pending.size === 0 && run.live.status === "waiting") this.live.set(run, { status: "working" });
  }

  /** One `connection-write` row per write, under the connection's own org. */
  private logWrites(
    run: AgentRun,
    writes: readonly GateWrite[],
    decision: "allow" | "deny" | "cancelled",
    by: "owner" | "rule" | "captain",
  ): void {
    for (const write of writes) {
      const org = run.connections?.uses.find((u) => u.id === write.connection)?.org;
      this.deps.store.permissions.log({
        task: run.task,
        agent: run.agent,
        kind: "connection-write",
        title: redactSecrets(write.action, run.connections?.secrets ?? []),
        decision,
        by,
        at: this.now().toISOString(),
        ...(org === undefined ? {} : { org }),
        detail: redactSecrets(
          `${write.connection ?? "a connection"}: ${write.action}`,
          run.connections?.secrets ?? [],
        ),
      });
    }
  }

  private log(
    run: AgentRun,
    ask: PermissionAsk,
    decision: "allow" | "deny" | "cancelled",
    by: "owner" | "rule" | "captain",
    detail?: string,
  ): void {
    this.deps.store.permissions.log({
      task: run.task,
      agent: run.agent,
      kind: ask.kind ?? "other",
      title: redactSecrets(ask.title, run.connections?.secrets ?? []),
      decision,
      by,
      at: this.now().toISOString(),
      ...(detail === undefined ? {} : { detail }),
    });
  }
}

const TASK_CHOICE = { id: TASK_OPTION, name: "Allow in this task", kind: "allow_always" as const };

/** Writes "Allow in this task" may cover: each names its connection and none destroys anything. */
function taskable(writes: readonly GateWrite[]): boolean {
  return writes.length > 0 && writes.every((w) => w.connection !== undefined && !w.destructive);
}

const TOOL_OPTIONS = [
  { id: ALWAYS_OPTION, name: "Always allow this tool", kind: "allow_always" as const },
  { id: READS_OPTION, name: "It only reads", kind: "allow_always" as const },
];

interface ToolWrite {
  connection: string;
  name: string;
}

/** The one MCP tool a prompt is about, when it is a write that is not destructive. Else undefined. */
function toolWriteOf(writes: readonly GateWrite[]): ToolWrite | undefined {
  const [only] = writes;
  if (writes.length !== 1 || only === undefined) return undefined;
  if (only.tool === undefined || only.connection === undefined || only.destructive) return undefined;
  return { connection: only.connection, name: only.tool };
}

const toolKey = (tool: ToolWrite): string => connectionToolKey(tool.connection, tool.name);

/** What an agent is told when its open request ended without an answer. */
export const endedRequestLine = (why: string): string =>
  `Your open permission request ended without an answer (${why}). Run it again if you still need it: majhi's rules may have changed, so it may now run without asking. If you no longer need it, answer in a line.`;

/** Hash the exact arguments and connection target, without persisting their contents. */
export function requestFingerprint(ask: PermissionAsk, writes?: readonly GateWrite[]): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value !== null && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, stable(v)]),
      );
    return value;
  };
  return createHash("sha256")
    .update(
      JSON.stringify(
        stable({
          kind: ask.kind,
          command: ask.command ?? ask.title,
          input: ask.input,
          locations: ask.locations,
          identity: ask.input === undefined && ask.command === undefined ? ask.toolCallId : undefined,
          writes: writes?.map(({ connection, action, destructive }) => ({ connection, action, destructive })),
        }),
      ),
    )
    .digest("hex");
}
