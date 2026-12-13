import { errorMessage } from "../../platform/errors.ts";
import { killProcesses, listContainers, listProcesses, settleContainers } from "./list.ts";
import {
  type ContainerInfo,
  containersIn,
  inside,
  normal,
  type ProcessInfo,
  processesIn,
  withDescendants,
} from "./match.ts";

/** How often tasks that are not running are checked for what they left running. */
export const SWEEP_MS = 10 * 60_000;

export interface LeftoverTask {
  id: string;
  folder: string;
  status: string;
}

export interface LeftoverDeps {
  /** Every task with a folder, as it is now. */
  tasks(): LeftoverTask[];
  /** The task as it is now: the sweep checks again just before it stops anything. */
  task(id: string): LeftoverTask | undefined;
  /** The folder that holds every task folder: a task folder outside it is never swept. */
  tasksDir(): Promise<string | undefined>;
  /** Open terminals: the owner's own, kept with everything started in them. */
  terminalPids(): number[];
  /** One line in the task's room. */
  note(task: string, text: string): void;
  platform?: NodeJS.Platform;
  list?: { processes(): Promise<ProcessInfo[]>; containers(): Promise<ContainerInfo[]> };
  stop?: {
    processes(pids: readonly number[]): Promise<void>;
    containers(ids: readonly string[], remove: boolean): Promise<void>;
  };
}

export interface Settled {
  processes: string[];
  containers: string[];
}

/**
 * What a task left running when it stopped running (SPEC 5.15, 5.5a): processes and containers that run from
 * inside its folder, whoever started them. Stopped when the task leaves running; removed (containers, volumes
 * kept) when it ends. Nothing outside a task folder, nothing of majhi's own, no open terminal.
 */
export class TaskLeftovers {
  private sweeping = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: LeftoverDeps) {}

  private get windows(): boolean {
    return (this.deps.platform ?? process.platform) === "win32";
  }

  /** Stops what this task left running, unless it runs again. */
  async settle(id: string, ending?: boolean): Promise<Settled> {
    const [processes, containers] = await Promise.all([
      (this.deps.list?.processes ?? listProcesses)().catch(() => [] as ProcessInfo[]),
      (this.deps.list?.containers ?? listContainers)().catch(() => [] as ContainerInfo[]),
    ]);
    return this.settleFrom(id, processes, containers, ending);
  }

  private async settleFrom(
    id: string,
    processes: ProcessInfo[],
    containers: ContainerInfo[],
    endingNow?: boolean,
  ): Promise<Settled> {
    const out: Settled = { processes: [], containers: [] };
    const task = this.deps.task(id);
    if (task === undefined || task.status === "running" || task.folder === "") return out;
    // Only a folder majhi made for a task, never a checkout a task record might name.
    const root = await this.deps.tasksDir().catch(() => undefined);
    if (root === undefined || !inside(task.folder, root, this.windows) || normal(task.folder, this.windows) === normal(root, this.windows))
      return out;
    const keep = new Set(
      withDescendants(processes, [process.pid, ...this.deps.terminalPids()]).concat(process.ppid),
    );
    const found = processesIn(processes, task.folder, { windows: this.windows, keep });
    // Removing a task ends it whatever its status.
    const ending = endingNow ?? task.status === "done";
    const boxes = containersIn(containers, task.folder, this.windows).filter((c) => ending || c.running);
    if (found.length === 0 && boxes.length === 0) return out;
    // Checked again right before: a task that started in the meantime keeps everything.
    if (this.deps.task(id)?.status === "running") return out;
    if (found.length > 0) {
      await (this.deps.stop?.processes ?? ((p) => killProcesses(p, this.deps.platform)))(found.map((p) => p.pid));
      out.processes = found.map((p) => p.name);
    }
    if (boxes.length > 0) {
      await (this.deps.stop?.containers ?? settleContainers)(
        boxes.map((c) => c.id),
        ending,
      );
      out.containers = boxes.map((c) => c.name);
    }
    this.deps.note(id, sentence(out, ending));
    return out;
  }

  /** Every task that is not running, at once: after a start, and on the timer. */
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const idle = this.deps.tasks().filter((t) => t.status !== "running" && t.folder !== "");
      if (idle.length === 0) return;
      const [processes, containers] = await Promise.all([
        (this.deps.list?.processes ?? listProcesses)().catch(() => [] as ProcessInfo[]),
        (this.deps.list?.containers ?? listContainers)().catch(() => [] as ContainerInfo[]),
      ]);
      for (const t of idle) {
        await this.settleFrom(t.id, processes, containers).catch((err: unknown) =>
          console.error(`Leftovers of ${t.id}: ${errorMessage(err)}`),
        );
      }
    } finally {
      this.sweeping = false;
    }
  }

  start(): void {
    void this.sweep();
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
  }
}

function sentence(s: Settled, ending: boolean): string {
  const parts: string[] = [];
  if (s.processes.length > 0) parts.push(`${s.processes.length === 1 ? "1 process" : `${s.processes.length} processes`} (${[...new Set(s.processes)].join(", ")})`);
  if (s.containers.length > 0)
    parts.push(
      `${ending ? "removed" : "stopped"} ${s.containers.length === 1 ? "1 container" : `${s.containers.length} containers`} (${s.containers.join(", ")}${ending ? "; their volumes stay" : ""})`,
    );
  return `Stopped what this task left running: ${parts.join(", and ")}.`;
}
