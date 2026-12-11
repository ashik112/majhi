import type { PausedBy, Task, TaskStatus } from "@majhi/shared";
import { statusInfo } from "@/features/tasks/model";
import { cn } from "@/lib/cn";
import { LAMP_TEXT, Lamp } from "./lamp";

/** A task's status as its lamp and words. Color adds, never carries, the meaning. */
export function StatusBadge({
  status,
  pausedReason,
  pausedBy,
  yourTurn = false,
  className,
}: {
  status: TaskStatus;
  pausedReason?: string | undefined;
  pausedBy?: PausedBy | undefined;
  /** Running, but no agent is working: the task waits for the owner. */
  yourTurn?: boolean;
  className?: string;
}) {
  const info = statusInfo(status, pausedReason, yourTurn, pausedBy);
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border border-line-control bg-raised py-0.5 pr-2.5 pl-2 text-xs whitespace-nowrap",
        // Red is for incidents: a status that waits for the owner is the hollow ring beside plain words.
        info.lamp === "needs" ? "text-fg" : LAMP_TEXT[info.lamp],
        className,
      )}
    >
      <Lamp state={info.lamp} size={7} ring={info.lamp === "needs"} />
      {info.label}
    </span>
  );
}

/** A task's status badge, read from the task itself. */
export function TaskStatusBadge({
  task,
  yourTurn = false,
  className,
}: {
  task: Pick<Task, "status" | "pausedReason" | "pausedBy">;
  yourTurn?: boolean;
  className?: string;
}) {
  return (
    <StatusBadge
      status={task.status}
      pausedReason={task.pausedReason}
      pausedBy={task.pausedBy}
      yourTurn={yourTurn}
      {...(className === undefined ? {} : { className })}
    />
  );
}
