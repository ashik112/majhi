import { execFile } from "node:child_process";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import type { TaskResourceRow, TaskResources } from "@majhi/shared";
import { parseSize } from "../../system/machine/sensor.ts";
import { insideFolder, parsePsTable, parseWindowsTable, type ProcTable, treeUsage } from "./usage.ts";

/** A process table younger than this is shared by every card that asks. */
const FRESH_MS = 2_000;
const READ_TIMEOUT_MS = 10_000;

const WINDOWS_SCRIPT =
  "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,KernelModeTime,UserModeTime,WorkingSetSize | " +
  'ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$([uint64]$_.KernelModeTime + [uint64]$_.UserModeTime)`t$($_.WorkingSetSize)" }';

export interface TaskResourcesDeps {
  /** The task's folder: a container that mounts it is the task's. */
  folder: (task: string) => string;
  /** Each agent's running session in the task. */
  sessions: (task: string) => { agent: string; pid: number }[];
  /** Each running background process of the task. */
  processes: (task: string) => { id: string; name: string; pid: number }[];
  /** Runs `docker` with these arguments and resolves with its stdout. */
  docker: (args: readonly string[]) => Promise<string>;
  /** Reads the OS process table. Replaced in tests. */
  readTable?: () => Promise<ProcTable>;
  now?: () => number;
}

/**
 * What a task's work uses of the computer, read when the Resources card asks (every few seconds while it is
 * open), never in the background. CPU comes from two readings of the process table, so the first answer after
 * a quiet spell has memory only.
 */
export class TaskResourcesService {
  private prev: ProcTable | undefined;
  private cur: ProcTable | undefined;
  private reading: Promise<void> | undefined;
  private readonly windows = process.platform === "win32";
  private readonly cores = Math.max(1, availableParallelism());

  constructor(private readonly deps: TaskResourcesDeps) {}

  async read(task: string): Promise<TaskResources> {
    const now = this.deps.now?.() ?? Date.now();
    const [, containers] = await Promise.all([this.table(now), this.containers(task)]);
    const cur = this.cur;
    const prev = this.prev;
    const rows: TaskResourceRow[] = [];
    if (cur !== undefined) {
      for (const s of this.deps.sessions(task)) {
        rows.push({ kind: "agent", id: s.agent, label: `@${s.agent}`, ...treeUsage(cur, prev, s.pid, this.cores) });
      }
      for (const p of this.deps.processes(task)) {
        rows.push({ kind: "process", id: p.id, label: p.name, ...treeUsage(cur, prev, p.pid, this.cores) });
      }
    }
    rows.push(...containers.rows);
    const total = rows.reduce(
      (sum, r) => ({ cpuPct: sum.cpuPct + r.cpuPct, memBytes: sum.memBytes + r.memBytes }),
      { cpuPct: 0, memBytes: 0 },
    );
    const note = cur === undefined ? "majhi could not read the process list." : containers.note;
    return {
      at: new Date(now).toISOString(),
      rows,
      total: { cpuPct: Math.min(100, total.cpuPct), memBytes: total.memBytes },
      machineMemBytes: totalmem(),
      cpuKnown: prev !== undefined,
      ...(note === undefined ? {} : { note }),
    };
  }

  /** A fresh process table, shared by the cards that ask at the same time. The one before is kept for CPU. */
  private async table(now: number): Promise<void> {
    if (this.cur !== undefined && now - this.cur.at < FRESH_MS) return;
    this.reading ??= (this.deps.readTable ?? (() => this.readTable()))()
      .then((next) => {
        this.prev = this.cur;
        this.cur = next;
      })
      .catch(() => undefined)
      .finally(() => {
        this.reading = undefined;
      });
    await this.reading;
  }

  private async readTable(): Promise<ProcTable> {
    if (this.windows) {
      const shell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const out = await run(shell, ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT]);
      return parseWindowsTable(out, Date.now());
    }
    return parsePsTable(await run("ps", ["-A", "-o", "pid=,ppid=,time=,rss="]), Date.now());
  }

  /** The running containers labelled with the task, or that mount its folder, with their use now. */
  private async containers(task: string): Promise<{ rows: TaskResourceRow[]; note?: string }> {
    const { docker } = this.deps;
    try {
      const ids = (await docker(["ps", "-q"])).split(/\s+/).filter((id) => id !== "");
      if (ids.length === 0) return { rows: [] };
      const folder = this.deps.folder(task);
      const described = await docker([
        "inspect",
        "--format",
        '{{.Name}}\t{{index .Config.Labels "majhi.task"}}\t{{range .Mounts}}{{.Source}}|{{end}}',
        ...ids,
      ]);
      const names: string[] = [];
      for (const line of described.split(/\r?\n/)) {
        const [rawName, label, mounts] = line.split("\t");
        const name = rawName?.replace(/^\//, "");
        if (name === undefined || name === "") continue;
        const mine =
          label === task ||
          (mounts ?? "").split("|").some((m) => m !== "" && insideFolder(m, folder, this.windows));
        if (mine) names.push(name);
      }
      if (names.length === 0) return { rows: [] };
      const stats = await docker(["stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}", ...names]);
      const rows: TaskResourceRow[] = [];
      for (const line of stats.split(/\r?\n/)) {
        const [name, cpu, mem] = line.split("\t");
        if (name === undefined || cpu === undefined || mem === undefined) continue;
        // Docker counts one core as 100: the card counts the whole machine.
        const perCore = Number(cpu.replace("%", ""));
        const memBytes = parseSize(mem.split("/")[0] ?? "") ?? 0;
        const cpuPct = Number.isFinite(perCore) ? Math.min(100, perCore / this.cores) : 0;
        rows.push({ kind: "container", id: name, label: name, cpuPct, memBytes });
      }
      return { rows };
    } catch {
      return { rows: [], note: "Containers are left out: Docker did not answer." };
    }
  }
}

function run(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: READ_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout) => (err === null ? resolve(stdout) : reject(err)),
    );
  });
}
