import {
  type AgentLive,
  PRIVATE,
  PRIVATE_NAME,
  type ProcessInfo,
  permissionOptionLabel,
  type RoomItem,
} from "@majhi/shared";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Anchor,
  Brain,
  Check,
  ChevronRight,
  CircleAlert,
  GitCompareArrows,
  ListChecks,
  Paperclip,
  SendHorizontal,
  ShieldQuestion,
  TriangleAlert,
} from "lucide-react";
import { memo, type ReactNode, useContext, useState } from "react";
import { AgentAvatar } from "@/components/agent-avatar";
import { Button } from "@/components/ui/button";
import { PageLink } from "@/components/ui/page-link";
import { useToast } from "@/components/ui/toast";
import { WrongButton } from "@/features/decisions/wrong-button";
import { LogLink } from "@/features/handoff/handoff-block";
import { TaskRefText } from "@/features/task-drawer/task-ref";
import { linkifyPaths } from "@/features/viewer/model";
import { useAgentIndex } from "@/lib/agent-index";
import { type ApiRequestError, cmd } from "@/lib/api";
import { cn } from "@/lib/cn";
import { describeError } from "@/lib/errors";
import { formatAgo } from "@/lib/format";
import { useExtractMemory } from "@/lib/memory-queries";
import { useOrgs } from "@/lib/studio-queries";
import { useNow } from "@/lib/use-now";
import { ApprovalCard, SecretRequestCard } from "./approval-card";
import { PendingAsk } from "./ask-card";
import { DiagramItem } from "./diagram-item";
import { DockBar } from "./dock-bar";
import { Markdown } from "./markdown";
import { MediaView, RoomTaskContext, TaskFileLink, type TaskFiles } from "./media";
import { contextLine, permissionSummary, toolLabel } from "./model";
import { type OwnerContext, PausedCard, QuestionActions, ReviewCard } from "./owner-cards";
import { ProcessLine } from "./process-line";
import { type Quiet, valueParts } from "./system-lines";
import { ToolRow } from "./tool-row";

/** The inset of everything that is not a message: it lines up with the text beside the avatars. */
export const GUTTER = "pl-[34px]";

export function permissionDomId(itemId: string): string {
  return `perm-${itemId}`;
}

/** The id of a log row, so a search match can scroll to it. `key` is the row's key (the item id, or the first note of a folded line). */
export function rowDomId(key: string): string {
  return `room-row-${key}`;
}

type Of<T extends RoomItem["type"]> = Extract<RoomItem, { type: T }>;

export interface ItemContext {
  /** Ids of plan items shown pinned at the top, which the timeline skips. */
  pinned: ReadonlySet<string>;
  /** `task` is the card's own room: a captain's thread shows cards of other rooms too. */
  onPermission: (item: string, option: string, task: string) => void;
  answering: string | undefined;
  /** The task, so agent text can link to its files. */
  task: TaskFiles;
  /** The task is done: nothing waits on its cards any more. */
  taskDone: boolean;
  /** Stops the agent's run, while one is going: the row in progress offers it. */
  onStop?: (() => void) | undefined;
}

/** Item types that act on the whole task, and so get the owner context. The others never see it, so a change to the task does not redraw them. */
export const OWNER_CARD_TYPES: ReadonlySet<RoomItem["type"]> = new Set([
  "review",
  "paused",
  "owner-question",
]);

/** One room item. Wrapped so a long room paints only what is on screen. */
export const RoomItemView = memo(function RoomItemView({
  item,
  ctx,
  liveModel,
  waitingOn,
  owner,
  liveProcess,
  className,
  inLog = false,
  repeat = 1,
}: {
  item: RoomItem;
  ctx: ItemContext;
  /** For a process line only: the process list's newest report of the same run. */
  liveProcess?: ProcessInfo | undefined;
  /** The model its agent runs, for an agent message. A string, so the row stays as it is while the agent's status changes. */
  liveModel?: string | undefined;
  /** For a queued owner message only: the live state of the agent it waits for. */
  waitingOn?: AgentLive | undefined;
  /** The whole task and the room's hooks, for the review, paused and question cards only. */
  owner?: OwnerContext | undefined;
  /** Drawn in the log (not the "Needs you" dock), so it carries a row id. */
  inLog?: boolean;
  /** The space above it, from the row before. */
  className?: string | undefined;
  /** How many identical lines in a row this one stands for. */
  repeat?: number;
}) {
  if (item.type === "plan" && ctx.pinned.has(item.id)) return null;
  return (
    <li
      {...(inLog ? { id: rowDomId(item.id) } : {})}
      className={cn(
        "animate-fade-in list-none [contain-intrinsic-size:auto_40px] [content-visibility:auto]",
        className,
      )}
    >
      <ItemBody
        item={item}
        ctx={ctx}
        liveModel={liveModel}
        waitingOn={waitingOn}
        owner={owner}
        liveProcess={liveProcess}
        repeat={repeat}
      />
    </li>
  );
});

/** System notes posted in one moment, as one quiet line. */
export const NotesRow = memo(function NotesRow({
  quiet,
  at,
  rowKey,
  className,
}: {
  quiet: Quiet;
  at: string;
  rowKey: string;
  className?: string | undefined;
}) {
  return (
    <li id={rowDomId(rowKey)} className={cn("animate-fade-in list-none", className)}>
      <QuietLine quiet={quiet} at={at} />
    </li>
  );
});

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** When an item was posted: small, and on hover only for quiet lines. */
function Stamp({ at, hover }: { at: string; hover?: boolean }) {
  return (
    <time
      dateTime={at}
      title={new Date(at).toLocaleString()}
      className={cn(
        "tnum shrink-0 font-mono text-xs text-fg-dim",
        hover && "opacity-0 transition-opacity duration-150 group-hover/line:opacity-100",
      )}
    >
      {clock(at)}
    </time>
  );
}

/** Text with backticked values in mono, and task ids and @mentions as links. */
function QuietText({ text }: { text: string }) {
  return valueParts(text).map((part, i) =>
    part.value ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one line keep their order
      <span key={i} className="font-mono text-fg-muted">
        {part.text}
      </span>
    ) : (
      // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one line keep their order
      <TaskRefText key={i} text={part.text} />
    ),
  );
}

const QUIET_TONE = {
  info: "text-fg-faint",
  warn: "text-amber",
  error: "text-red",
} as const;

/**
 * One quiet line in the log, left aligned at the gutter: a short sentence, the full text behind a
 * small expander when there is more, and the time on hover. Warnings and errors wrap instead of
 * cutting, so the whole of what went wrong shows.
 */
export function QuietLine({
  quiet,
  at,
  tone = "info",
  icon,
  children,
  action,
}: {
  quiet: Quiet;
  at?: string | undefined;
  tone?: keyof typeof QUIET_TONE;
  icon?: ReactNode;
  /** More to show under the line when it is opened, in place of the plain detail text. */
  children?: ReactNode;
  /** A small control after the line's text, like "Wrong?". */
  action?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const more = children !== undefined || quiet.detail !== undefined;
  const plain = quiet.short.replaceAll("`", "");
  return (
    <div className={cn(GUTTER, "group/line flex flex-col")}>
      <div
        role={tone === "error" ? "alert" : undefined}
        className={cn("flex min-h-5 items-start gap-1.5 text-sm", QUIET_TONE[tone])}
      >
        <span aria-hidden="true" className="grid h-[18px] w-3.5 shrink-0 place-items-center">
          {icon ?? <span className="size-1 rounded-full bg-current opacity-70" />}
        </span>
        <p
          title={tone === "info" ? plain : undefined}
          className={cn("min-w-0", tone === "info" ? "truncate" : "text-pretty break-words")}
        >
          <QuietText text={quiet.short} />
        </p>
        {more && (
          <button
            type="button"
            aria-expanded={open}
            aria-label={open ? "Hide details" : "Show details"}
            title={open ? "Hide details" : "Show details"}
            onClick={() => setOpen((v) => !v)}
            className="grid size-[18px] shrink-0 cursor-pointer place-items-center rounded-xs text-fg-faint hover:bg-raised hover:text-fg"
          >
            <ChevronRight
              aria-hidden="true"
              className={cn("size-3 transition-transform duration-150", open && "rotate-90")}
            />
          </button>
        )}
        {action !== undefined && <span className="shrink-0">{action}</span>}
        {at !== undefined && (
          <span className="ml-auto pl-3">
            <Stamp at={at} hover />
          </span>
        )}
      </div>
      {open &&
        (children ?? (
          <p
            className={cn(
              "mt-1 mb-1 ml-5 rounded-md bg-sunken px-2.5 py-1.5 text-sm leading-[1.6] whitespace-pre-wrap break-words text-fg-muted",
            )}
          >
            <QuietText text={quiet.detail ?? ""} />
          </p>
        ))}
    </div>
  );
}

function ItemBody({
  item,
  ctx,
  liveModel,
  waitingOn,
  owner,
  liveProcess,
  repeat,
}: {
  item: RoomItem;
  ctx: ItemContext;
  repeat: number;
  liveModel: string | undefined;
  waitingOn: AgentLive | undefined;
  owner: OwnerContext | undefined;
  liveProcess: ProcessInfo | undefined;
}) {
  switch (item.type) {
    case "owner":
      return <OwnerMessage item={item} waitingOn={waitingOn} />;
    case "agent":
      return <AgentMessage item={item} model={liveModel} task={ctx.task} />;
    case "thought":
      return <Thought item={item} />;
    case "tool":
      return <ToolRow item={item} folder={ctx.task.folder} onStop={ctx.onStop} />;
    case "process":
      return <ProcessLine item={item} live={liveProcess} folder={ctx.task.folder} />;
    case "plan":
      return <PlanSummary item={item} />;
    case "permission":
      return <Permission item={item} onAnswer={ctx.onPermission} busy={ctx.answering === item.id} />;
    case "approval":
      return <ApprovalCard item={item} />;
    case "secret-request":
      return <SecretRequestCard item={item} />;
    case "ask":
      return <AskCard item={item} closed={ctx.taskDone} />;
    case "choice":
      return <ChoiceCard item={item} closed={ctx.taskDone} />;
    case "system":
      return <SystemLine item={item} repeat={repeat} />;
    case "context":
      return <ContextLine item={item} repeat={repeat} />;
    case "handoff":
      return <HandoffLine item={item} />;
    case "team-plan":
      return <TeamPlanLine item={item} />;
    case "diagram":
      return <DiagramItem spec={item.spec} agent={item.agent} />;
    case "review":
      return <ReviewCard item={item} owner={owner} />;
    case "paused":
      return <PausedCard item={item} owner={owner} />;
    case "owner-question":
      return <QuestionActions item={item} owner={owner} />;
    case "client":
      return <ClientMessage item={item} />;
  }
}

/** A client's message that opened or joined this task, in its one timeline. The chat itself is in Chats. */
function ClientMessage({ item }: { item: Of<"client"> }) {
  const name = item.sender.name === "" ? "Client" : item.sender.name;
  return (
    <article aria-label={name} className="flex gap-2.5">
      <span
        aria-hidden="true"
        className="flex size-6 shrink-0 items-center justify-center rounded-full bg-raised text-[10px] font-semibold text-fg-soft"
      >
        {name.slice(0, 1).toUpperCase()}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex h-6 items-center gap-2">
          <span className="text-base font-semibold text-fg">{name}</span>
          <Stamp at={item.at} />
        </div>
        <div
          className={cn(
            "w-fit rounded-lg bg-raised px-3 py-2 text-body whitespace-pre-wrap break-words text-fg",
          )}
        >
          {item.text}
        </div>
      </div>
    </article>
  );
}

const HANDOFF_WORDS: Record<Of<"handoff">["via"], string> = {
  plan: "gave its step to",
  mention: "handed to",
  tool: "handed to",
  pipeline: "finished, next step:",
  "review-loop": "passed the work to",
  guard: "woke",
};

/**
 * One agent woke another (5.3), as a quiet line. A mention's message is the agent's above it; work
 * handed over by the tool shows its first line, and all of it when opened.
 */
function HandoffLine({ item }: { item: Of<"handoff"> }) {
  const head = `@${item.from} ${HANDOFF_WORDS[item.via]} @${item.to}${item.queued ? ", after its current turn" : ""}`;
  if (item.via !== "tool" || item.text.trim() === "")
    return <QuietLine quiet={{ short: head }} at={item.at} />;
  const first = item.text.trim().split("\n", 1)[0] ?? "";
  return (
    <QuietLine quiet={{ short: `${head}: ${first}`, detail: item.text }} at={item.at}>
      <div
        className={cn("mt-1 mb-1 ml-5 rounded-md bg-sunken px-3 py-2 text-base leading-[1.6] text-fg-soft")}
      >
        <Markdown text={item.text} />
      </div>
    </QuietLine>
  );
}

/** The lead's plan (`record_plan`) as one quiet line; opened, the steps, why, and how the work gets done. */
function TeamPlanLine({ item }: { item: Of<"team-plan"> }) {
  const name = item.version > 1 ? `Plan v${item.version}` : "Plan";
  const steps = item.steps.map((s, i) => `${i + 1}. ${s.who} ${s.what}`).join(" · ");
  return (
    <QuietLine
      quiet={{ short: `${name}: ${steps}`, detail: item.why }}
      at={item.at}
      icon={<ListChecks className="size-3.5" />}
    >
      <div className={"mt-1 mb-1 ml-5 flex flex-col gap-1.5 rounded-md bg-sunken px-3 py-2 text-sm"}>
        <ol className="m-0 flex list-none flex-col gap-0.5 p-0 text-fg-soft">
          {item.steps.map((step, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the steps of one plan keep their order
            <li key={i}>
              <span className="tnum font-mono text-fg-faint">{i + 1}.</span>{" "}
              <TaskRefText text={`${step.who} ${step.what}`} />
            </li>
          ))}
        </ol>
        <p className="text-fg-muted text-pretty">{item.why}</p>
        {item.how.length > 0 && (
          <p className="flex flex-wrap gap-1">
            {item.how.map((h) => (
              <span key={h} className="rounded-xs border border-line px-1 font-mono text-xs text-fg-faint">
                {h}
              </span>
            ))}
          </p>
        )}
      </div>
    </QuietLine>
  );
}

/** A compaction, as one quiet line, with the handoff note when there is one. */
/** "text x12" for a line that repeated. */
function withCount(text: string, repeat: number): string {
  return repeat > 1 ? `${text} x${repeat}` : text;
}

function ContextLine({ item, repeat }: { item: Of<"context">; repeat: number }) {
  return (
    <div className="flex items-center gap-2">
      <div className="min-w-0">
        <QuietLine quiet={{ short: withCount(contextLine(item), repeat) }} at={item.at} />
      </div>
      {item.note && <TaskFileLink path={item.note} kind="markdown" label="note" />}
    </div>
  );
}

/** In the Captain conversation, the workspace a line was said in. Lines of the desk itself have none. */
function InWorkspace({ org }: { org: string | undefined }) {
  const orgs = useOrgs().data;
  if (org === undefined) return null;
  const name = org === PRIVATE ? PRIVATE_NAME : (orgs?.find((o) => o.id === org)?.name ?? org);
  return <span className="min-w-0 shrink truncate text-sm text-fg-faint">in {name}</span>;
}

/** The owner's side of the conversation: a light bubble in the same column as the agents. */
function OwnerMessage({ item, waitingOn }: { item: Of<"owner">; waitingOn: AgentLive | undefined }) {
  // Not the owner's: the captain (or majhi) wrote it into this task, and the record says so.
  const who = item.by === "captain" ? "Captain" : item.by === "majhi" ? "majhi" : "You";
  return (
    <article aria-label={who} className="flex gap-2.5">
      <span
        aria-hidden="true"
        className="flex size-6 shrink-0 items-center justify-center rounded-full bg-fg-soft text-[10px] font-semibold text-canvas"
      >
        {item.by === "captain" ? <Anchor className="size-3.5" /> : who.slice(0, 1).toUpperCase()}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex h-6 items-center gap-2">
          <span className="text-base font-semibold text-fg">{who}</span>
          <InWorkspace org={item.org} />
          <Stamp at={item.at} />
          {item.removed === true && <span className="text-sm text-fg-faint">Removed, not sent</span>}
        </div>
        <div
          className={cn(
            "w-fit rounded-lg bg-raised px-3 py-2 text-body whitespace-pre-wrap break-words text-fg",
            item.queued && "opacity-70",
            item.removed === true && "text-fg-faint line-through opacity-60",
          )}
        >
          <TaskRefText text={item.text} />
        </div>
        {item.queued && <QueuedNote item={item} live={waitingOn} />}
        {item.attachments.length > 0 && (
          <ul aria-label="Attachments" className="flex flex-wrap gap-1.5">
            {item.attachments.map((a) => (
              <li
                key={a.id}
                className="flex h-6 items-center gap-1 rounded-sm border border-line-strong px-1.5 font-mono text-xs text-fg-muted"
              >
                <Paperclip aria-hidden="true" className="size-3" />
                {a.name}
              </li>
            ))}
          </ul>
        )}
      </div>
    </article>
  );
}

/** Why a queued message has not gone yet, from the live state of the agent it waits for. */
function waitingText(agent: string, live: AgentLive | undefined, now: number): string {
  switch (live?.status) {
    case "working":
      return live.turnAt === undefined
        ? `Waits for @${agent} to finish its step`
        : `Waits for @${agent} to finish its step (started ${formatAgo(live.turnAt, now)})`;
    case "starting":
      return `Waiting for @${agent} to start`;
    case "queued":
      return `Waiting for a free slot for @${agent}`;
    case "waiting":
      if (live.lockedBy !== undefined) return `Waits for the folder @${live.lockedBy} is using`;
      return live.nowDoing === undefined
        ? `Waiting for @${agent}`
        : `Waiting for @${agent}: ${live.nowDoing}`;
    case "paused":
      return `Waiting: @${agent} is paused`;
    case "error":
      return `Waiting: @${agent} stopped with an error`;
    default:
      return `Queued for @${agent}'s next turn`;
  }
}

/** Under a queued message: what it waits for, and Send now or Remove. */
function QueuedNote({ item, live }: { item: Of<"owner">; live: AgentLive | undefined }) {
  const toast = useToast();
  const now = useNow(30_000);
  const agent = item.to ?? live?.agent ?? "the agent";
  const sendNow = useMutation<unknown, ApiRequestError>({
    mutationFn: () => cmd("room.sendNow", { task: item.task, item: item.id }),
    onSuccess: () => toast(`Sent to @${agent} now`),
    onError: (error) => toast("Could not send it now", { detail: describeError(error), tone: "error" }),
  });
  const remove = useMutation<unknown, ApiRequestError>({
    mutationFn: () => cmd("room.unqueue", { task: item.task, item: item.id }),
    onSuccess: () => toast("Removed. The agent never gets it."),
    onError: (error) => toast("Could not remove it", { detail: describeError(error), tone: "error" }),
  });
  const busy = sendNow.isPending || remove.isPending;
  const turning = live?.status === "working";
  return (
    <div className="flex min-w-0 items-center gap-1 pb-1 text-sm text-fg-faint">
      <span aria-live="polite" className="mr-1 min-w-0 text-pretty">
        {waitingText(agent, live, now)}
      </span>
      <Button
        size="sm"
        variant="ghost"
        className="h-6 shrink-0 px-1.5"
        disabled={busy}
        title={
          turning
            ? `Stop @${agent}'s current step and send this message now`
            : "Send this message now, without waiting"
        }
        onClick={() => sendNow.mutate()}
      >
        <SendHorizontal aria-hidden="true" />
        Send now
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className="h-6 shrink-0 px-1.5"
        disabled={busy}
        title="Take it out of the queue. The agent never gets it."
        onClick={() => remove.mutate()}
      >
        Remove
      </Button>
    </div>
  );
}

/** An agent's message: avatar, handle and model, then its text unboxed at a readable measure. */
function AgentMessage({
  item,
  model,
  task,
}: {
  item: Of<"agent">;
  model: string | undefined;
  task: TaskFiles;
}) {
  const info = useAgentIndex().get(item.agent);
  const meta = [info?.account, model ?? info?.model].filter(Boolean).join(" · ");
  // The captain speaks in a task from its workspace thread: it is "Captain", not a teammate's handle.
  const captain = info?.isBoss === true;
  return (
    <article aria-label={captain ? "Captain" : `@${item.agent}`} className="flex gap-2.5">
      {captain ? (
        <span
          aria-hidden="true"
          className="grid size-6 shrink-0 place-items-center rounded-full border border-line-control text-fg-muted"
        >
          <Anchor className="size-3.5" />
        </span>
      ) : (
        <AgentAvatar id={item.agent} size={24} />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex h-6 min-w-0 items-center gap-2">
          <span
            title={meta === "" ? undefined : meta}
            className={cn("shrink-0 text-base font-semibold text-fg", !captain && "font-mono")}
          >
            {captain ? "Captain" : `@${item.agent}`}
          </span>
          <InWorkspace org={item.org} />
          <Stamp at={item.at} />
        </div>
        {item.text !== "" && (
          <div className="min-w-0 text-body text-fg">
            <Markdown text={task === undefined ? item.text : linkifyPaths(item.text)} task={task} />
          </div>
        )}
        {item.media !== undefined && item.media.length > 0 && (
          <ul aria-label="Attached media" className="m-0 flex list-none flex-col items-start gap-2 p-0">
            {item.media.map((m) => (
              <li key={`${m.kind}:${m.src}`} className="max-w-full">
                <MediaView media={m} onLoad={task.onLoad} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </article>
  );
}

function Thought({ item }: { item: Of<"thought"> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={GUTTER}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="-ml-1.5 flex h-6 cursor-pointer items-center gap-1.5 rounded-sm px-1.5 text-sm text-fg-faint hover:bg-raised hover:text-fg-muted"
      >
        <Brain aria-hidden="true" className="size-3.5" />
        Thinking
        <ChevronRight aria-hidden="true" className={cn("size-3 transition-transform", open && "rotate-90")} />
      </button>
      {open && (
        <p
          className={cn(
            "mt-1 mb-1 rounded-md bg-sunken px-3 py-2 text-base whitespace-pre-wrap break-words text-fg-muted",
          )}
        >
          <TaskRefText text={item.text} />
        </p>
      )}
    </div>
  );
}

function PlanSummary({ item }: { item: Of<"plan"> }) {
  const done = item.entries.filter((e) => e.status === "completed").length;
  return (
    <details className={cn(GUTTER, "text-sm text-fg-faint")}>
      <summary className="flex cursor-pointer items-center gap-1.5 hover:text-fg-muted">
        <ListChecks aria-hidden="true" className="size-3.5" />
        Plan, {done} of {item.entries.length} done
      </summary>
      <PlanList entries={item.entries} />
    </details>
  );
}

function PlanList({ entries }: { entries: Of<"plan">["entries"] }) {
  return (
    <ul className="mt-1.5 flex flex-col gap-1">
      {entries.map((entry, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: plan entries have no id and keep their order
        <li key={i} className="flex items-start gap-2 text-base">
          <span
            aria-hidden="true"
            className={cn(
              "mt-1 flex size-3.5 shrink-0 items-center justify-center rounded-xs border text-[9px] leading-none",
              entry.status === "completed" && "border-green-line bg-green-wash text-green",
              entry.status === "in_progress" && "border-lamp-working/50 text-lamp-working",
              entry.status === "pending" && "border-line-control",
            )}
          >
            {entry.status === "completed" ? (
              <Check className="size-2.5" strokeWidth={3} />
            ) : entry.status === "in_progress" ? (
              <span className="size-1.5 rounded-full bg-current" />
            ) : null}
          </span>
          <span className={cn(entry.status === "completed" ? "text-fg-faint line-through" : "text-fg-soft")}>
            {entry.content}
            <span className="sr-only"> ({entry.status.replace("_", " ")})</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The agent's plan as a checklist, pinned above the room while it has open entries. */
export function PinnedPlan({ plan }: { plan: Of<"plan"> }) {
  const done = plan.entries.filter((e) => e.status === "completed").length;
  return (
    <section
      aria-label={`Plan of ${plan.agent}`}
      className="rounded-lg border border-line-strong bg-card px-3 py-2.5"
    >
      <h3 className="flex items-center gap-2 text-xs font-normal tracking-[0.08em] text-fg-faint uppercase">
        <ListChecks aria-hidden="true" className="size-3.5" />
        Plan
        <span className="font-mono normal-case tracking-normal">
          {done} of {plan.entries.length}
        </span>
      </h3>
      <PlanList entries={plan.entries} />
    </section>
  );
}

/** A command as one line of at most 80 characters, for a card's line. */
function oneLineOf(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 80 ? `${flat.slice(0, 79)}…` : flat;
}

function Permission({
  item,
  onAnswer,
  busy,
}: {
  item: Of<"permission">;
  onAnswer: (item: string, option: string, task: string) => void;
  busy: boolean;
}) {
  const summary = permissionSummary(item);
  if (!summary.pending) {
    return (
      <details className="group pl-[34px] text-sm text-fg-faint">
        <summary
          className={cn(
            "-ml-1.5 flex h-6 list-none items-center gap-1.5 rounded-sm px-1.5",
            summary.full ? "cursor-pointer hover:text-fg-muted" : "pointer-events-none",
          )}
        >
          <ShieldQuestion aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="shrink-0">{summary.verdict}</span>
          <code className="min-w-0 truncate font-mono text-xs">{summary.short}</code>
        </summary>
        {summary.full && (
          <pre className="mt-1.5 max-h-72 overflow-auto rounded-md border border-line bg-sunken p-2.5 font-mono text-xs whitespace-pre-wrap text-fg-soft">
            {summary.full}
          </pre>
        )}
      </details>
    );
  }
  const destructive = item.connection?.destructive === true;
  // Why it asks, in the owner's words: the gate's reason, and the word that looked destructive.
  const destroys = item.connection?.destroys;
  const reason =
    item.connection === undefined
      ? undefined
      : destructive
        ? `${destroys === undefined ? "It may delete or destroy something" : `It says "${destroys}"`}${item.connection.id === undefined ? `, and ${item.connection.why}` : ` in ${item.connection.name}`}. Only you can approve it.`
        : `This is a write: ${item.connection.why}.`;
  return (
    <DockBar
      id={permissionDomId(item.id)}
      label={`Permission: ${item.title}`}
      lamp="needs"
      title={
        item.connection === undefined
          ? `${item.agent} asks to`
          : item.connection.id === undefined
            ? `${item.agent} wants to run a command majhi could not check`
            : `${item.agent} wants to change ${item.connection.name}`
      }
      line={reason === undefined ? toolLabel(item.title) : `${reason} ${oneLineOf(item.title)}`}
      actions={item.options.map((option) => (
        <Button
          key={option.id}
          size="sm"
          variant={option.kind === "allow_once" ? "primary" : "secondary"}
          disabled={busy}
          onClick={() => onAnswer(item.id, option.id, item.task)}
        >
          {permissionOptionLabel(option)}
        </Button>
      ))}
      details={
        <>
          {item.hint !== undefined && <p>{item.hint}</p>}
          {item.connection === undefined ? (
            <code className="font-mono break-words text-fg-soft">{toolLabel(item.title)}</code>
          ) : item.connection.id === undefined ? (
            // No connection was named: the whole command is what is asked about, with the part majhi could not read.
            <>
              <pre className="max-h-72 overflow-auto rounded-md border border-line bg-sunken p-2.5 font-mono text-xs whitespace-pre-wrap text-fg-soft">
                {item.title}
              </pre>
              <p>
                majhi could not read <code className="font-mono">{item.connection.action}</code>
              </p>
            </>
          ) : (
            <code className="font-mono break-words text-fg-soft">{item.connection.action}</code>
          )}
          {reason !== undefined && <p className={destructive ? "text-red" : undefined}>{reason}</p>}
        </>
      }
    />
  );
}

/** A real trade-off for the owner, with the choices spelled out. Settled: one quiet line. */
/** `closed`: the task is done, so nothing waits on this card any more, whatever its state says. */
function ChoiceCard({ item, closed }: { item: Of<"choice">; closed: boolean }) {
  const toast = useToast();
  const choose = useMutation<unknown, ApiRequestError, string>({
    mutationFn: (option) => cmd("room.choose", { task: item.task, item: item.id, option }),
    onError: (error) => toast("Could not answer", { detail: error.message, tone: "error" }),
  });
  if (item.state !== "pending" || closed) {
    const label = item.options.find((o) => o.id === item.chosen)?.label;
    return (
      <QuietLine
        quiet={{
          short:
            label === undefined
              ? `Not answered: ${item.question}`
              : `${item.by === "captain" ? "Captain" : "You"} chose: ${label}`,
          detail: item.question,
        }}
        at={item.at}
        icon={<GitCompareArrows className="size-3.5" />}
      />
    );
  }
  return (
    <DockBar
      label="Choice"
      lamp="needs"
      title="Choice"
      line={item.question}
      actions={item.options.map((option, i) => (
        <Button
          key={option.id}
          size="sm"
          variant={i === 0 ? "primary" : "secondary"}
          disabled={choose.isPending}
          onClick={() => choose.mutate(option.id)}
        >
          {option.label}
        </Button>
      ))}
      details={<p className="text-pretty">{item.question}</p>}
    />
  );
}

function AskCard({ item, closed }: { item: Of<"ask">; closed: boolean }) {
  if (item.state !== "pending" || closed) {
    return (
      <div className="flex flex-col gap-0.5">
        {item.questions.map((q) => {
          const answer = item.answers?.[q.id];
          const option = q.options.find((o) => o.id === answer);
          const label = option?.label ?? answer;
          const verb = option === undefined ? "typed" : "chose";
          return (
            <QuietLine
              key={q.id}
              quiet={{
                short:
                  label === undefined
                    ? `Not answered: ${q.question}`
                    : `${item.by === "captain" ? "Captain" : "You"} ${verb}: ${label}`,
                detail: q.question,
              }}
              at={item.at}
              icon={<ListChecks className="size-3.5" />}
            />
          );
        })}
      </div>
    );
  }

  return <PendingAsk item={item} />;
}

const SYSTEM_ICON = {
  warn: <TriangleAlert className="size-3.5" />,
  error: <CircleAlert className="size-3.5" />,
};

/** Reads the task for memory again, after a read that did not give a usable answer. */
function RetryMemory({ task }: { task: string }) {
  const extract = useExtractMemory();
  const toast = useToast();
  return (
    <Button
      size="sm"
      variant="ghost"
      className="h-6 px-2"
      disabled={extract.isPending}
      onClick={() =>
        extract.mutate(
          { task },
          {
            onSuccess: () => toast("Memory saved", { detail: task }),
            onError: () =>
              toast("Memory was not saved", {
                detail: "The answer could not be used. Try again.",
                tone: "error",
              }),
          },
        )
      }
    >
      {extract.isPending ? "Reading..." : "Retry"}
    </Button>
  );
}

/** A warning or an error from majhi. Plain notes come grouped as a NotesRow instead. */
function SystemLine({ item, repeat }: { item: Of<"system">; repeat: number }) {
  const task = useContext(RoomTaskContext);
  const failed = item.failed;
  return (
    <QuietLine
      quiet={{ short: withCount(item.text, repeat) }}
      at={item.at}
      tone={item.level}
      icon={item.level === "info" ? undefined : SYSTEM_ICON[item.level]}
      action={
        item.pointer !== undefined ? (
          <Button asChild size="sm" variant="ghost" className="h-6 px-2">
            <Link to="/t/$taskId" params={{ taskId: item.pointer }}>
              Open {item.pointer}
            </Link>
          </Button>
        ) : item.decision !== undefined ? (
          <WrongButton decision={item.decision} />
        ) : failed?.log !== undefined && task !== undefined ? (
          <LogLink task={task} log={failed.log} />
        ) : item.action === "memory-retry" && task !== undefined ? (
          <RetryMemory task={task} />
        ) : item.action === "git-access" ? (
          <Button asChild size="sm" variant="ghost" className="h-6 px-2">
            <PageLink page="connections">Check Git access</PageLink>
          </Button>
        ) : item.action === "runner-memory" ? (
          <Button asChild size="sm" variant="ghost" className="h-6 px-2">
            <PageLink page="system">Raise memory</PageLink>
          </Button>
        ) : undefined
      }
    />
  );
}
