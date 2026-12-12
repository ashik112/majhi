import { type OrgView, type TaskSummary, taskLabel } from "@majhi/shared";
import { Link } from "@tanstack/react-router";
import { ChevronDown } from "lucide-react";
import { lazy, Suspense, useMemo, useState } from "react";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Menu } from "@/components/ui/menu";
import { Skeleton } from "@/components/ui/skeleton";
import { agentEntryOptions } from "@/features/chats/new-chat-options";
import { ProtectionProgress } from "@/features/protection/client-protection";
import { ComposerAutoFocus } from "@/features/room/auto-focus";
import { useFreshChat, useNewChat } from "@/lib/chat-queries";
import { useClients } from "@/lib/client-queries";
import { describeError } from "@/lib/errors";
import { useAgents, useOrgs } from "@/lib/studio-queries";
import { ChatChips } from "./chat-chips";
import { type ChatChip, nameOf, projectOf, type WorkState, workspaceName } from "./model";
import { WorkspaceTag, wsStyle } from "./parts";

const ChatBody = lazy(() => import("./chat-body"));

/** The id of the pseudo chat for client chats that wait to be linked (see `chat-body.tsx`). */
const NEW_CHATS = "new-chats";

const HEADER_OPEN_KEY = "majhi.taskHeader.open";

function readHeaderOpen(): boolean {
  try {
    return window.localStorage.getItem(HEADER_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * The header of a task's chat, a raised card above the conversation: workspace, `project · Name` and the facts on one
 * line, then Now. Next and Done when open with the chevron, which is remembered.
 */
function TaskHeader({
  task,
  hues,
  orgs,
}: {
  task: TaskSummary;
  hues: ReadonlyMap<string, number>;
  orgs: readonly OrgView[] | undefined;
}) {
  const [open, setOpen] = useState(readHeaderOpen);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      window.localStorage.setItem(HEADER_OPEN_KEY, next ? "1" : "0");
    } catch {
      // Without storage the choice lasts until the page reloads.
    }
  };
  const branch = task.repos[0]?.branch;
  const facts = [
    task.priority !== undefined && task.priority !== "normal" ? `${task.priority} priority` : undefined,
    task.due === undefined ? undefined : `due ${task.due}`,
    open ? branch : undefined,
  ].filter((f): f is string => f !== undefined);
  const project = projectOf(task);
  const more = task.next !== undefined || task.doneWhen !== undefined;
  return (
    <div className="cs-th" style={wsStyle(hues, task.org)}>
      <div className="cs-t">
        <WorkspaceTag name={workspaceName(orgs, task.org)} org={task.org} hues={hues} />
        <Link
          to="/t/$taskId"
          params={{ taskId: task.id }}
          className="cs-x2"
          aria-label={`Open ${project === "" ? "" : `${project} · `}${nameOf(task)}`}
        >
          {project !== "" && <span className="cs-p">{project} · </span>}
          {nameOf(task)}
        </Link>
        <span className="cs-facts">
          {facts.map((f) => (
            <span key={f} className="cs-fact">
              {f}
            </span>
          ))}
        </span>
        {more && (
          <button
            type="button"
            className="cs-th-more"
            aria-expanded={open}
            aria-label={open ? "Hide Next and Done when" : "Show Next and Done when"}
            onClick={toggle}
          >
            <ChevronDown aria-hidden="true" className="size-4" />
          </button>
        )}
      </div>
      {orgs?.find((o) => o.id === task.org)?.pcAccess === "sandboxed" && <ProtectionProgress />}
      {(task.now !== undefined || (open && more)) && (
        <div className="cs-kv" data-open={open || undefined}>
          {task.now !== undefined && (
            <>
              <i>Now</i>
              <span title={task.now}>{task.now}</span>
            </>
          )}
          {open && task.next !== undefined && (
            <>
              <i>Next</i>
              <span>{task.next}</span>
            </>
          )}
          {open && task.doneWhen !== undefined && (
            <>
              <i>Done when</i>
              <span>{task.doneWhen}</span>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Start fresh in the open conversation, after a confirmation. The old one stays listed with its history. */
function FreshButton({ open, onPick }: { open: TaskSummary; onPick: (id: string) => void }) {
  const fresh = useFreshChat();
  const [asking, setAsking] = useState(false);
  return (
    <>
      <button
        type="button"
        className="cs-chip"
        title="Clear this conversation and start a new one. The old one stays under Chats"
        onClick={() => setAsking(true)}
      >
        Start fresh
      </button>
      {asking && (
        <ConfirmDialog
          title="Start fresh?"
          body="This conversation is cleared and a new one starts. The old one is kept under Chats."
          confirmLabel="Start fresh"
          busy={fresh.isPending}
          error={fresh.error ? describeError(fresh.error) : undefined}
          onConfirm={() =>
            fresh.mutate(open.id, {
              onSuccess: (task) => {
                setAsking(false);
                onPick(task.id);
              },
            })
          }
          onCancel={() => {
            fresh.reset();
            setAsking(false);
          }}
        />
      )}
    </>
  );
}

/** The chips that are not conversations: client chats waiting to be linked, Start fresh, and a way to start a chat with an agent. */
function ChatTools({
  selected,
  open,
  onPick,
}: {
  selected: string;
  open: TaskSummary | undefined;
  onPick: (id: string) => void;
}) {
  const clients = useClients().data;
  const entries = useAgents().data;
  const orgs = useOrgs().data;
  const newChat = useNewChat();
  const conversation = open !== undefined && (open.chat === true || open.lane === true);
  const waiting =
    (clients?.newChats.length ?? 0) +
    (clients?.accounts.filter((a) => a.trouble === "webhook" || a.trouble === "needs-token").length ?? 0);
  const agents = agentEntryOptions(entries ?? [], orgs ?? []);
  return (
    <>
      {waiting > 0 && (
        <button
          type="button"
          className="cs-chip"
          aria-pressed={selected === NEW_CHATS}
          onClick={() => onPick(NEW_CHATS)}
        >
          <span className="cs-t">New chats</span>
          <span className="cs-unread">{waiting}</span>
        </button>
      )}
      {conversation && <FreshButton open={open} onPick={onPick} />}
      {agents.length > 0 && (
        <Menu
          label="New chat with an agent"
          align="right"
          items={agents.map((a) => ({
            group: a.group,
            label: `@${a.id}`,
            onSelect: () => newChat.mutate(a.id, { onSuccess: (task) => onPick(task.id) }),
          }))}
          trigger={(t) => (
            <button type="button" className="cs-chip" {...t}>
              New chat
            </button>
          )}
        />
      )}
    </>
  );
}

export function ChatPane(props: {
  chips: readonly ChatChip[];
  selected: string;
  /** Every task, to find the one the open chat is (or became) and the work it started. */
  tasks: ReadonlyMap<string, TaskSummary>;
  stateOf: (id: string) => WorkState | undefined;
  hues: ReadonlyMap<string, number>;
  orgs: readonly OrgView[] | undefined;
  focus: boolean;
  open: boolean;
  onPick: (id: string) => void;
  onFocus: () => void;
}) {
  // The chat the owner has open: a task once its work started in it, and work it started elsewhere.
  const open = props.tasks.get(props.selected);
  const moved = useMemo(
    () =>
      [...props.tasks.values()].filter(
        (t) => t.id !== props.selected && t.origin?.kind === "chat" && t.origin.room === props.selected,
      ),
    [props.tasks, props.selected],
  );
  return (
    <section
      className="cs-pane cs-glass"
      data-pane="chat"
      data-focus={props.focus}
      data-open={props.open}
      aria-label="Chat"
      onMouseDownCapture={props.onFocus}
    >
      <ChatChips
        chips={props.chips}
        selected={props.selected}
        stateOf={props.stateOf}
        hues={props.hues}
        orgs={props.orgs}
        onPick={props.onPick}
        tools={<ChatTools selected={props.selected} open={open} onPick={props.onPick} />}
      />
      {open !== undefined && open.kind !== "chat" && (
        <TaskHeader task={open} hues={props.hues} orgs={props.orgs} />
      )}
      {moved.map((t) => (
        <p key={t.id} className="cs-moved">
          Work moved to{" "}
          <Link to="/t/$taskId" params={{ taskId: t.id }}>
            {taskLabel(t, workspaceName(props.orgs, t.org))}
          </Link>
        </p>
      ))}
      <div className="cs-rule" />
      <Suspense
        fallback={
          <div className="cs-chat-body" role="status" aria-busy="true" aria-label="Opening the chat">
            <Skeleton className="h-16 w-2/3 rounded-lg" />
          </div>
        }
      >
        <ComposerAutoFocus.Provider value={false}>
          <ChatBody id={props.selected} />
        </ComposerAutoFocus.Provider>
      </Suspense>
    </section>
  );
}
