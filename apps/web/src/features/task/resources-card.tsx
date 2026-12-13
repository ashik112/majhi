import type { Task, TaskResourceRow } from "@majhi/shared";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/cn";
import { formatBytes } from "@/lib/format";
import { useTaskResources } from "@/lib/task-queries";

const KIND_TEXT: Record<TaskResourceRow["kind"], string> = {
  agent: "Agent CLI and what it started",
  process: "Background process and its children",
  container: "Container of this task",
};

/** CPU share as `12%`, `0.4%` below one, and `<0.1%` for a trace. */
function cpuText(pct: number): string {
  if (pct <= 0) return "0%";
  if (pct < 0.1) return "<0.1%";
  if (pct < 1) return `${pct.toFixed(1)}%`;
  return `${Math.round(pct)}%`;
}

/**
 * What the task's work uses of the computer now: each agent's CLI with everything it started, each background
 * process, and the containers of the task. CPU is a share of the whole machine. Read while the card is on screen.
 */
export function ResourcesCard({ task }: { task: Task }) {
  const open = task.status !== "done";
  const query = useTaskResources(task.id, open);
  if (!open) return null;
  const data = query.data;
  const cpu = (pct: number) => (data?.cpuKnown === false ? "…" : cpuText(pct));
  return (
    <Card aria-labelledby="resources-heading" className="gap-1 px-3 py-2.5">
      <div className="flex items-baseline gap-2">
        <h2 id="resources-heading" className="text-sm font-semibold">
          Resources
        </h2>
        {data && data.rows.length > 0 && (
          <span
            className="tnum ml-auto font-mono text-xs text-fg-soft"
            title="CPU is a share of the whole machine; memory adds up every process"
          >
            {cpu(data.total.cpuPct)} CPU · {formatBytes(data.total.memBytes)}
          </span>
        )}
      </div>
      {query.isError && !data ? (
        <p className="text-xs text-red">Could not read: {query.error.message}</p>
      ) : !data ? (
        <p className="text-xs text-fg-faint">Reading…</p>
      ) : data.rows.length === 0 ? (
        <p className="text-xs text-fg-faint">Nothing of this task is running.</p>
      ) : (
        <div className="grid grid-cols-[minmax(0,1fr)_48px_60px] gap-x-2 gap-y-1 text-xs">
          <span className="text-fg-faint">Running</span>
          <span className="text-right text-fg-faint">CPU</span>
          <span className="text-right text-fg-faint">Memory</span>
          {data.rows.map((r) => (
            <Row key={`${r.kind}:${r.id}`} row={r} cpu={cpu(r.cpuPct)} />
          ))}
        </div>
      )}
      {data?.note && <p className="text-xs text-amber">{data.note}</p>}
    </Card>
  );
}

function Row({ row, cpu }: { row: TaskResourceRow; cpu: string }) {
  const hint =
    row.processes === undefined || row.processes <= 1
      ? KIND_TEXT[row.kind]
      : `${KIND_TEXT[row.kind]}: ${row.processes} processes`;
  return (
    <>
      <span title={`${row.label}\n${hint}`} className="flex min-w-0 items-baseline gap-1.5">
        <span
          className={cn("truncate font-mono", row.kind === "agent" ? "font-medium" : "text-fg-soft")}
        >
          {row.label}
        </span>
        {row.kind === "container" && <span className="shrink-0 text-fg-faint">container</span>}
      </span>
      <span className={cn("tnum text-right font-mono", row.cpuPct >= 50 ? "text-amber" : undefined)}>
        {cpu}
      </span>
      <span className="tnum text-right font-mono text-fg-soft">{formatBytes(row.memBytes)}</span>
    </>
  );
}
