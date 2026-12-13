import {
  type BudgetAsk,
  batchDecisionId,
  budgetDecisionId,
  compareDecisions,
  type DecisionOption,
  type DecisionSuggestion,
  draftDecisionId,
  healsItself,
  incidentDecisionId,
  OPTION_LABEL_MAX,
  OUTBOUND_CHANNEL_LABEL,
  type OutboundChannel,
  type Draft as OutboundDraft,
  type OwnerDecision,
  type OwnerDecisionKind,
  OwnerDecisionSchema,
  permissionOptionLabel,
  plainAuthorityText,
  publishDecisionId,
  type RoomItem,
  roomDecisionId,
  SHIP_FAILED_PREFIX,
  signInDecisionId,
  type TaskId,
} from "@majhi/shared";
import type { ClientDraftInfo } from "../chat/replies.ts";
import { oneLine, PAUSE_TEXT, type Subject } from "../notifications/alerts/attention.ts";

/** What "Fix with agent" says to the lead of a task whose checks failed. */
export const FIX_CHECKS_TEXT =
  "The hand-off check failed on your latest commit. Read the failure with the hand-off tool, fix it, commit, and say when it is done.";

/** The captain's stored opinion on a decision. */
export interface Recommendation {
  option: string;
  reason: string;
}

/** A post that waits for the owner's approval to go out: read from the task's kind fields. */
export interface PostAsk {
  task: TaskId;
  org?: string | undefined;
  title: string;
  channel: string;
  schedule?: string | undefined;
  at: string;
}

/** What decisions are built from. Every list is what waits right now. */
export interface DecisionSources {
  /** Pending room items of open tasks: cards that wait for the owner. */
  items: readonly RoomItem[];
  subject: (task: string) => Subject | undefined;
  budgets: readonly BudgetAsk[];
  /** Accounts the owner has to sign in again. */
  signedOut: readonly {
    id: string;
    at: string;
    /** The account's workspace. */
    org?: string | undefined;
    /** What waits on this sign-in, in words ("Captain in Globex"): their pauses are not cards of their own. */
    waits?: readonly string[] | undefined;
    /** Why it is signed out, when a check found out (a sign-in that belongs to someone else than the account's owner). */
    reason?: string | undefined;
  }[];
  /** Paused cards that wait on a signed-out account: the account's sign-in decision carries them. */
  foldedPauses?: ReadonlySet<string>;
  /** Workspaces whose captain cannot run: their one "Captain cannot run" decision carries a lane's pause. */
  unpaidOrgs?: ReadonlySet<string>;
  recommendations: ReadonlyMap<string, Recommendation>;
  /**
   * Tasks in review that cannot merge now, by task id: why, and whether there is simply nothing to
   * merge (Mark done still works). A review card of such a task does not offer Merge.
   */
  shipBlocked?: ReadonlyMap<string, { why: string; empty: boolean }>;
  /** Drafts that wait for the owner one by one (the outbound gate, Draft mode). */
  drafts?: readonly OutboundDraft[];
  /** What a client reply draft answers: its chat, who wrote and why it waits. Absent for other channels. */
  clientDraft?: (draft: OutboundDraft) => ClientDraftInfo | undefined;
  /** Batches that are due in front of the owner: queued drafts of a channel in Batch mode. */
  batches?: readonly { org: string; channel: OutboundChannel; drafts: readonly OutboundDraft[] }[];
  /** High incidents nobody has acknowledged (the ops watch). */
  incidents?: readonly {
    id: number;
    org: string;
    title: string;
    at: string;
    escalated: boolean;
    /** The incident task that carries it, when one was opened: the queue shows the task's decisions and this one as one row. */
    task?: string | undefined;
    /** A fix the owner is asked to approve (Watch anything). */
    question?: { text: string; options: { id: string; label: string }[] } | undefined;
  }[];
  /** Post tasks with a draft the owner has not approved to publish. */
  posts?: readonly PostAsk[];
  /** A workspace's name, for the sentences that name it. */
  orgName?: (org: string) => string | undefined;
  /** Decisions another part of majhi builds itself: the trust ladder's notices, the monthly ceiling. */
  extras?: readonly OwnerDecision[];
}

/** "$40", "$7.50", "2M tokens", or both. */
function budgetText(b: BudgetAsk["cap"]): string {
  const parts: string[] = [];
  if (b.cost !== undefined) parts.push(Number.isInteger(b.cost) ? `$${b.cost}` : `$${b.cost.toFixed(2)}`);
  if (b.tokens !== undefined) {
    const t = b.tokens;
    const short =
      t >= 1_000_000
        ? `${+(t / 1_000_000).toFixed(1)}M`
        : t >= 1_000
          ? `${+(t / 1_000).toFixed(1)}k`
          : `${t}`;
    parts.push(`${short} tokens`);
  }
  return parts.join(" / ");
}

const PAUSE_TITLE: Record<string, string> = {
  limit: "Paused: the account hit its usage limit",
  error: "Paused after an error",
  "signed-out": "Paused: an account is signed out",
  down: "Paused: every agent is down",
  loop: "Stopped: the agents are going in circles",
  blocked: "Blocked and waits for you",
  autonomy: "Stopped by Autonomous",
};

interface Draft {
  kind: OwnerDecisionKind;
  title: string;
  /** Why the main action cannot succeed now, in one line. */
  blocked?: string;
  /** What it is in a full sentence. Falls back to the title. */
  sentence?: string;
  options: DecisionOption[];
  /** The suggestion that comes with the card itself. */
  suggestion?: DecisionSuggestion;
}

/** Who asks, as the owner reads it: "Captain" for the captain, `@name` for any other agent. */
function askerOf(agent: string, subject: Subject): string {
  return subject.lane === true || subject.captain === agent ? "Captain" : `@${agent}`;
}

/** The first option is the primary one, the rest follow in their order. */
function withPrimary(options: readonly DecisionOption[], primary: string | undefined): DecisionOption[] {
  const at = options.findIndex((o) => o.id === primary);
  const first = at === -1 ? 0 : at;
  const ordered = options
    .map((o, i) => ({ o, i }))
    .sort((a, b) => (a.i === first ? -1 : b.i === first ? 1 : a.i - b.i))
    .map(({ o }) => {
      const { primary: _drop, ...rest } = o;
      return rest;
    });
  return ordered.map((o, i) => (i === 0 ? { ...o, primary: true as const } : o));
}

/**
 * The decision a room item stands for, or undefined when it waits for nobody: an answered card, an
 * agent's message, a pause the owner made. The one rule of what is a decision; alerts use it too.
 */
function draftOf(
  item: RoomItem,
  subject: Subject,
  shipBlock?: { why: string; empty: boolean },
): Draft | undefined {
  // A card waits for the owner only while its task is in the state the card belongs to. A card left
  // from before (a review card of a task that moved on, a merge approval of a paused task) is no decision.
  const status = subject.status;
  const acting = status === undefined || status === "running" || status === "review";
  // A done task waits for nobody: a question left pending in it is not a decision.
  const finished = status === "done";
  switch (item.type) {
    case "ask": {
      if (item.state !== "pending" || finished) return undefined;
      const first = item.questions[0];
      const asker = askerOf(item.agent, subject);
      const title = `${asker} asks: ${oneLine(first?.question ?? "a question")}`;
      const sentence = `${asker} asks: ${first?.question ?? "a question"}`;
      // Several questions need the card; one question is answered here.
      if (item.questions.length !== 1 || first === undefined)
        return { kind: "question", title, sentence, options: [] };
      const suggested = first.options.some((o) => o.id === first.default) ? first.default : undefined;
      const typed: DecisionOption[] = first.freeText
        ? [{ id: "reply", label: "Write an answer", text: true }]
        : [];
      return {
        kind: "question",
        title,
        sentence,
        options: [...withPrimary(first.options, suggested), ...typed],
        ...(suggested === undefined
          ? {}
          : { suggestion: { option: suggested, reason: "The agent's suggestion", by: "agent" as const } }),
      };
    }
    case "choice":
      return item.state === "pending" && !finished
        ? {
            kind: "question",
            title: oneLine(item.question),
            sentence: item.question,
            options: withPrimary(item.options, undefined),
          }
        : undefined;
    case "owner-question":
      return item.state === "pending" && !finished
        ? {
            kind: "question",
            title: oneLine(item.text ?? `${askerOf(item.agent, subject)} is asking you something`),
            sentence: item.text ?? `${askerOf(item.agent, subject)} is asking you something`,
            options: withPrimary(
              item.choices.map((label, i) => ({ id: `c${i}`, label })),
              undefined,
            ),
          }
        : undefined;
    case "permission": {
      if (item.state !== "pending" || !acting) return undefined;
      const allow =
        item.options.find((o) => o.kind === "allow_once") ??
        item.options.find((o) => o.kind.startsWith("allow"));
      return {
        kind: "approval",
        title: `${askerOf(item.agent, subject)} needs approval: ${oneLine(item.title)}`,
        // The command in one clipped line: the card shows the whole of it once, in its own block.
        sentence: `${askerOf(item.agent, subject)} needs your approval: ${oneLine(item.title)}${item.hint === undefined ? "" : ` ${item.hint}`}`,
        options: withPrimary(
          item.options.map((o) => ({
            id: o.id,
            label: permissionOptionLabel(o),
            ...(o.kind === "allow_once"
              ? { effect: "approve" as const }
              : o.kind === "reject_once"
                ? { effect: "leave" as const }
                : {}),
          })),
          allow?.id,
        ),
      };
    }
    case "approval":
      // A split the agent asked for is carried out once its subtasks exist: the card has nothing left to ask.
      if (
        item.command === "tasks.split" &&
        subject.newestSubtask !== undefined &&
        subject.newestSubtask >= item.at
      )
        return undefined;
      // The captain's proposal: the owner's Apply or Reject, whatever state the lane task is in. Never in a batch.
      if (item.state === "pending" && item.proposal !== undefined) {
        return {
          kind: "approval",
          title: oneLine(item.summary),
          sentence: item.summary,
          options: [
            { id: "approve", label: "Apply", primary: true },
            { id: "reject", label: "Reject" },
          ],
        };
      }
      return item.state === "pending" && acting
        ? {
            kind: "approval",
            title: oneLine(item.summary),
            sentence:
              item.reason === undefined || item.reason === ""
                ? `@${item.agent} wants to: ${item.summary}`
                : `@${item.agent} wants to: ${item.summary}. Its reason: ${item.reason}`,
            options: [
              { id: "approve", label: "Approve", primary: true, effect: "approve" },
              { id: "reject", label: "Reject", effect: "leave" },
            ],
          }
        : undefined;
    case "secret-request":
      return item.state === "pending"
        ? {
            kind: "secret",
            title: `@${item.agent} needs a secret: ${oneLine(item.label)}`,
            sentence: `@${item.agent} needs a secret from you: ${item.label}`,
            options: [],
          }
        : undefined;
    case "review": {
      if (item.state !== "pending" || (status !== undefined && status !== "review")) return undefined;
      // The one gate: while the hand-off check of the head has no verdict, nothing is ready to ship.
      // Alerts, the bell, the banner and Home all read decisions, so none of them says it either.
      if (subject.checks === "running") return undefined;
      const who = item.lead === undefined ? "The team" : `@${item.lead}`;
      const name = `"${subject.title}"`;
      const repos = subject.repos ?? 1;
      const merge = { id: "merge", label: "Merge" };
      const done = { id: "done", label: "Mark done" };
      const changes: DecisionOption = { id: "changes", label: "Ask for changes", text: true };
      // A batch merges only what the captain checked, and only the one option it suggests.
      const checked = item.ready !== undefined;
      const ship = (o: DecisionOption, id: string): DecisionOption =>
        checked && o.id === id ? { ...o, effect: "approve" } : o;
      const own = (repos === 0 ? [done, changes] : [merge, done, changes]).map((o) =>
        ship(o, repos === 0 ? "done" : "merge"),
      );
      if (shipBlock !== undefined && repos > 0) {
        // The server knows Merge fails: say what is wrong, and offer only what can work.
        const rest = shipBlock.empty ? [done, changes] : [changes];
        const why = sentenceOf(shipBlock.why);
        return {
          kind: "ship",
          title: `Finished: ${oneLine(subject.title, 120)}`,
          sentence: shipBlock.empty
            ? `${who} finished ${name}. It changed no code, so there is nothing to merge.`
            : `${who} finished ${name}. It cannot be merged yet.`,
          blocked: why.slice(0, 300),
          options: withPrimary(rest, undefined),
        };
      }
      if (subject.checks === "failed" && repos > 0) {
        const fix: DecisionOption[] = item.lead === undefined ? [] : [{ id: "fix", label: "Fix with agent" }];
        return {
          kind: "ship",
          title: `Checks failed: ${oneLine(subject.title, 120)}`,
          sentence:
            `${who} finished ${name}, but its checks failed.${item.why === undefined ? "" : ` ${item.why}`}`.slice(
              0,
              500,
            ),
          options: withPrimary([...fix, done, changes], fix.length > 0 ? "fix" : undefined),
        };
      }
      if (item.why?.startsWith(SHIP_FAILED_PREFIX) === true && repos > 0) {
        return {
          kind: "ship",
          title: `Ship failed: ${oneLine(subject.title, 120)}`,
          sentence: `${who} finished ${name}. ${item.why}`.slice(0, 500),
          options: withPrimary(own, undefined),
        };
      }
      if (item.ready === undefined) {
        return {
          kind: "ship",
          title: `Ready to ship: ${oneLine(subject.title, 120)}`,
          sentence:
            repos === 0
              ? `${who} finished ${name}. It has no repo, so there is nothing to merge: read it, then mark it done or ask for changes.`
              : `${who} finished ${name} and waits for your review.${item.why?.startsWith("Checks failed") === true ? ` ${item.why}` : ""}`.slice(
                  0,
                  500,
                ),
          options: withPrimary(own, undefined),
        };
      }
      const pick = repos === 0 ? "done" : "merge";
      return {
        kind: "ship",
        title: `Ready to ship: ${oneLine(subject.title, 120)}`,
        sentence:
          repos === 0
            ? `${who} finished ${name}. It has no repo, so it is ready to mark done.`
            : `${who} finished ${name} and it is ready to merge.`,
        options: withPrimary(own, pick),
        suggestion: { option: pick, reason: item.ready, by: "captain" },
      };
    }
    case "paused": {
      const title = PAUSE_TITLE[item.reason];
      if (item.state !== "pending" || PAUSE_TEXT[item.reason] === undefined || title === undefined)
        return undefined;
      // A task paused only because its subtasks are open waits for them, not for the owner.
      if ((status !== undefined && status !== "paused") || (subject.openSubtasks ?? 0) > 0) return undefined;
      // A captain lane that majhi is bringing back by itself is no decision until that has failed for ten minutes.
      if (subject.lane === true && healsItself(item.reason, item.at, Date.now())) return undefined;
      // An error's own text is for the room, not for a line the owner reads: the reason says it.
      const why = item.reason === "error" ? undefined : item.why;
      return {
        kind: "paused",
        title: why === undefined ? title : oneLine(`${title.split(":")[0]}: ${why}`),
        sentence: `"${subject.title}" ${why === undefined ? `${title.charAt(0).toLowerCase()}${title.slice(1)}` : `is paused: ${why}`}`,
        options: [{ id: "resume", label: "Resume", primary: true, effect: "approve" }],
      };
    }
    default:
      return undefined;
  }
}

/** A reason as a sentence: capital first, full stop last. */
function sentenceOf(text: string): string {
  const flat = text.trim();
  const capped = `${flat.charAt(0).toUpperCase()}${flat.slice(1)}`;
  return /[.!?]$/.test(capped) ? capped : `${capped}.`;
}

/** Whether a room item is a decision. Alerts ask this, so what the inbox lists and what alerts say cannot differ. */
export function isDecisionItem(item: RoomItem, subject: Subject): boolean {
  return draftOf(item, subject) !== undefined;
}

/** The id of the decision a room item stands for. */
export function decisionIdOf(item: RoomItem): string {
  return roomDecisionId(item.task, item.id);
}

/**
 * Everything that waits for the owner as decisions: ship and budget first, then oldest first. Pure:
 * built from what the sources hold now, so an answered card or a raised budget is simply gone.
 */
export function buildDecisions(src: DecisionSources): OwnerDecision[] {
  const out: OwnerDecision[] = [];
  /**
   * The options and the suggestion. The captain's recommendation wins when it names an option the
   * decision has, else the card's own suggestion; the suggested option goes first, as the primary one.
   */
  const decorate = (
    id: string,
    raw: DecisionOption[],
    own?: DecisionSuggestion,
    workspace?: string,
    question = false,
  ) => {
    // An agent's answer can be any length; the schema holds a label to OPTION_LABEL_MAX, and one longer
    // would make the whole list invalid.
    const options = raw.map((o) =>
      o.label.length > OPTION_LABEL_MAX ? { ...o, label: `${o.label.slice(0, OPTION_LABEL_MAX - 1)}…` } : o,
    );
    const stored = src.recommendations.get(id);
    const picked: DecisionSuggestion | undefined =
      stored !== undefined && options.some((o) => o.id === stored.option)
        ? { option: stored.option, reason: stored.reason, by: "captain" }
        : own;
    // Reasons stored before the authority table name levels that no screen has any more.
    const chosen =
      picked === undefined
        ? undefined
        : { ...picked, reason: plainAuthorityText(picked.reason, workspace).slice(0, 600) };
    if (chosen === undefined) return { options };
    const ordered = withPrimary(options, chosen.option);
    // On a question, the suggested option is what a batch approves; other kinds mark theirs already.
    return {
      options: question
        ? ordered.map((o) =>
            o.id === chosen.option && o.text !== true ? { ...o, effect: "approve" as const } : o,
          )
        : ordered,
      suggestion: chosen,
    };
  };

  for (const item of src.items) {
    const subject = src.subject(item.task);
    if (subject === undefined) continue;
    // One card per problem: a pause that a sign-in or a payer fixes is told in that decision, not twice.
    if (src.foldedPauses?.has(item.id) === true) continue;
    if (
      subject.lane === true &&
      item.type === "paused" &&
      subject.org !== undefined &&
      src.unpaidOrgs?.has(subject.org) === true
    )
      continue;
    const draft = draftOf(
      item,
      subject,
      item.type === "review" ? src.shipBlocked?.get(item.task) : undefined,
    );
    if (draft === undefined) continue;
    const id = decisionIdOf(item);
    const workspace = subject.org === undefined ? undefined : src.orgName?.(subject.org);
    // A pause of the captain's own thread is a captain item: no task id or title, its reason, and Open goes to its thread.
    const captainItem =
      subject.lane === true && draft.kind === "paused"
        ? {
            title: workspace === undefined ? "Captain paused" : `Captain paused in ${workspace}`,
            sentence: item.type === "paused" && item.why !== undefined ? oneLine(item.why, 200) : draft.title,
          }
        : undefined;
    out.push({
      id,
      kind: draft.kind,
      ...(subject.org === undefined ? {} : { org: subject.org }),
      task: item.task,
      taskTitle: captainItem?.title ?? subject.title,
      ...(subject.chat ? { chat: true as const } : {}),
      title: captainItem?.title ?? draft.title,
      // The schema holds a sentence to 500 characters; the detail carries a question whole.
      sentence: (captainItem?.sentence ?? draft.sentence ?? draft.title).slice(0, 500),
      ...(draft.blocked === undefined ? {} : { blocked: draft.blocked }),
      ...decorate(id, draft.options, draft.suggestion, workspace, draft.kind === "question"),
      at: item.at,
      link:
        captainItem !== undefined
          ? { kind: "captain", ...(subject.org === undefined ? {} : { org: subject.org }) }
          : subject.chat
            ? { kind: "chat", id: item.task }
            : { kind: "task", id: item.task, item: item.id },
    });
  }

  for (const ask of src.budgets) {
    const id = budgetDecisionId(ask.scope, ask.day);
    const options: DecisionOption[] = [
      {
        id: "raise",
        label: `Raise to ${budgetText(ask.raiseTo)} for today`,
        primary: true,
        effect: "approve",
      },
      { id: "leave", label: "Leave it", effect: "leave" },
    ];
    out.push({
      id,
      kind: "budget",
      ...(ask.scope === "day" ? {} : { org: ask.scope }),
      title: oneLine(ask.text),
      sentence: ask.text,
      ...decorate(id, options),
      at: ask.at,
      link: { kind: "limits" },
    });
  }

  for (const d of src.drafts ?? []) {
    const id = draftDecisionId(d.id);
    const what = OUTBOUND_CHANNEL_LABEL[d.channel].toLowerCase();
    const options: DecisionOption[] = [
      { id: "send", label: "Approve", primary: true },
      { id: "discard", label: "Discard" },
    ];
    const client = d.channel === "client" ? src.clientDraft?.(d) : undefined;
    if (client !== undefined) {
      const who = client.from === undefined ? "a client" : client.from;
      const said =
        client.said === undefined
          ? ""
          : ` ${client.from ?? "They"} wrote: "${oneLine(client.said).slice(0, 160)}".`;
      const why = client.hold === undefined ? "" : ` Waiting because: ${client.hold}.`;
      const sendLabel =
        client.incident !== undefined ? "Send update" : client.weekly === true ? "Send report" : undefined;
      const sendOptions: DecisionOption[] =
        sendLabel === undefined
          ? options
          : options.map((o) => (o.id === "send" ? { ...o, label: sendLabel } : o));
      out.push({
        id,
        kind: "reply",
        org: d.org,
        ...(client.incident === undefined ? {} : { task: client.incident as TaskId }),
        title:
          client.weekly === true
            ? oneLine(`Weekly report for ${client.chat} (${client.app})`)
            : oneLine(`Reply to ${who} in ${client.chat} (${client.app}): ${d.body}`),
        sentence:
          client.weekly === true
            ? `The weekly report for ${client.chat} (${client.app}) is ready.${why} Read it, edit it in the chat if you want, then send it. Nothing is sent until you approve it.`
            : `A reply to ${who} in ${client.chat} (${client.app}) is ready.${said}${why} Nothing is sent until you approve it.`,
        ...decorate(id, sendOptions, undefined, src.orgName?.(d.org)),
        at: d.createdAt,
        link: { kind: "chat", id: client.room as TaskId },
      });
      continue;
    }
    const head = d.subject ?? d.body;
    out.push({
      id,
      kind: "draft",
      org: d.org,
      title: oneLine(`${OUTBOUND_CHANNEL_LABEL[d.channel]} to ${d.target}: ${head}`),
      sentence: `${"aeiou".includes(what.charAt(0)) ? "An" : "A"} ${what} to ${d.target} is drafted${d.voice === undefined ? "" : ` in the voice "${d.voice}"`}. Nothing is sent until you approve it.`,
      ...decorate(id, options, undefined, src.orgName?.(d.org)),
      at: d.createdAt,
      link: { kind: "decision", id },
    });
  }

  for (const b of src.batches ?? []) {
    const id = batchDecisionId(b.org, b.channel);
    const options: DecisionOption[] = [
      { id: "send", label: `Approve all ${b.drafts.length}`, primary: true },
      { id: "discard", label: "Discard all" },
    ];
    const label = OUTBOUND_CHANNEL_LABEL[b.channel].toLowerCase();
    out.push({
      id,
      kind: "batch",
      org: b.org,
      title: `${b.drafts.length} ${label} ${b.drafts.length === 1 ? "draft is" : "drafts are"} ready to approve`,
      sentence: `${b.drafts.length} ${label} ${b.drafts.length === 1 ? "draft waits" : "drafts wait"} in this batch. Nothing is sent until you approve.`,
      ...decorate(id, options, undefined, src.orgName?.(b.org)),
      at: b.drafts[0]?.createdAt ?? new Date(0).toISOString(),
      link: { kind: "decision", id },
    });
  }

  for (const inc of src.incidents ?? []) {
    const id = incidentDecisionId(inc.id);
    const options: DecisionOption[] =
      inc.question === undefined
        ? [{ id: "ack", label: "Acknowledge", primary: true }]
        : inc.question.options.map((o, i) => ({
            id: o.id,
            label: o.label,
            ...(i === 0 ? { primary: true as const } : {}),
          }));
    out.push({
      id,
      kind: "incident",
      org: inc.org,
      ...(inc.task === undefined ? {} : { task: inc.task as TaskId }),
      title: oneLine(inc.escalated ? `${inc.title} (not acknowledged yet)` : inc.title),
      sentence:
        inc.question !== undefined
          ? oneLine(`${inc.title}. ${inc.question.text}`).slice(0, 500)
          : inc.escalated
            ? `${inc.title}. majhi alerted you twice and nobody has acknowledged it. Acknowledging stops the alerts; it closes when its checks are green.`
            : `${inc.title}. Acknowledging stops the alerts; it closes when its checks are green.`,
      options,
      at: inc.at,
      link: inc.task === undefined ? { kind: "watch" } : { kind: "task", id: inc.task as TaskId },
    });
  }

  for (const post of src.posts ?? []) {
    const id = publishDecisionId(post.task);
    const where = post.schedule === undefined ? post.channel : `${post.channel}, ${post.schedule}`;
    out.push({
      id,
      kind: "publish",
      ...(post.org === undefined ? {} : { org: post.org }),
      task: post.task,
      taskTitle: post.title,
      title: oneLine(`Approve to publish: ${where}`),
      sentence: `"${post.title}" is drafted for ${where}. Nothing goes out until you approve it.`,
      ...decorate(id, [{ id: "approve", label: "Approve", primary: true }], undefined, undefined),
      at: post.at,
      link: { kind: "task", id: post.task },
    });
  }

  for (const account of src.signedOut) {
    out.push({
      id: signInDecisionId(account.id),
      kind: "sign-in",
      ...(account.org === undefined ? {} : { org: account.org }),
      ...(account.waits === undefined || account.waits.length === 0 ? {} : { waits: [...account.waits] }),
      title: `Sign in ${account.id}: its agents cannot run until you do`,
      sentence: `${account.id} is signed out. Its agents cannot run until you sign in again.${
        account.reason === undefined ? "" : ` ${account.reason}`
      }${
        account.waits === undefined || account.waits.length === 0
          ? ""
          : ` Waiting on it: ${account.waits.join(", ")}.`
      }`,
      options: [],
      at: account.at,
      link: { kind: "account", id: account.id },
    });
  }

  out.push(...(src.extras ?? []));
  return out.flatMap(fitDecision).sort(compareDecisions);
}

/** Cuts text to `max` characters, with "..." when it was longer. */
function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 3).trimEnd()}...`;
}

/**
 * A decision as the list may send it. Its text comes from agents and builders and can be any length, but the list
 * is checked as a whole: one sentence too long once failed the whole list, and Needs you showed nothing while
 * dozens of cards waited. So every text is fitted to its limit here, and a decision that still does not fit is
 * left out and logged, never the list.
 */
export function fitDecision(decision: OwnerDecision): OwnerDecision[] {
  const fitted: OwnerDecision = {
    ...decision,
    title: clip(decision.title.trim() === "" ? "Needs your answer" : decision.title, 300),
    ...(decision.sentence === undefined ? {} : { sentence: clip(decision.sentence, 500) }),
    ...(decision.blocked === undefined ? {} : { blocked: clip(decision.blocked, 300) }),
  };
  const checked = OwnerDecisionSchema.safeParse(fitted);
  if (checked.success) return [fitted];
  console.error(
    `Left decision ${decision.id} out of Needs you: ${checked.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
  );
  return [];
}
