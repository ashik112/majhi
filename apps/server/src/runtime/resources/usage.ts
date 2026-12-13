/**
 * The arithmetic of the Resources card: which OS processes belong to a root (an agent's CLI, a background
 * process), and how much CPU they used between two readings of the process table. No I/O here.
 */

export interface ProcRow {
  pid: number;
  ppid: number;
  /** CPU time used since the process started, in ms. */
  cpuMs: number;
  memBytes: number;
}

export interface ProcTable {
  /** When it was read, in ms. */
  at: number;
  rows: ReadonlyMap<number, ProcRow>;
}

/** The root and every process below it. A parent id the OS reused can point anywhere, so each pid is seen once. */
export function treeOf(table: ProcTable, root: number): ProcRow[] {
  const children = new Map<number, number[]>();
  for (const row of table.rows.values()) {
    if (row.pid === row.ppid) continue;
    const list = children.get(row.ppid) ?? [];
    list.push(row.pid);
    children.set(row.ppid, list);
  }
  const seen = new Set<number>();
  const out: ProcRow[] = [];
  const todo = [root];
  for (let pid = todo.pop(); pid !== undefined; pid = todo.pop()) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    const row = table.rows.get(pid);
    if (row === undefined) continue;
    out.push(row);
    todo.push(...(children.get(pid) ?? []));
  }
  return out;
}

/**
 * What the tree under `root` uses: memory now, and CPU as a share of the whole machine between `prev` and `cur`.
 * A process that was not in `prev`, or whose time went down (its pid was reused), counts from the next reading.
 */
export function treeUsage(
  cur: ProcTable,
  prev: ProcTable | undefined,
  root: number,
  cores: number,
): { cpuPct: number; memBytes: number; processes: number } {
  const tree = treeOf(cur, root);
  const memBytes = tree.reduce((sum, r) => sum + r.memBytes, 0);
  const span = prev === undefined ? 0 : cur.at - prev.at;
  let cpuMs = 0;
  if (prev !== undefined && span > 0) {
    for (const row of tree) {
      const before = prev.rows.get(row.pid);
      if (before !== undefined && row.cpuMs >= before.cpuMs) cpuMs += row.cpuMs - before.cpuMs;
    }
  }
  const cpuPct = span > 0 && cores > 0 ? Math.min(100, (cpuMs / (span * cores)) * 100) : 0;
  return { cpuPct, memBytes, processes: tree.length };
}

/**
 * `Get-CimInstance Win32_Process` lines: pid, parent pid, kernel plus user time in 100 ns units, working set in
 * bytes, tab-separated.
 */
export function parseWindowsTable(out: string, at: number): ProcTable {
  const rows = new Map<number, ProcRow>();
  for (const line of out.split(/\r?\n/)) {
    const [pid, ppid, ticks, mem] = line.trim().split("\t").map(Number);
    if (pid === undefined || ppid === undefined || ticks === undefined || mem === undefined) continue;
    if (![pid, ppid, ticks, mem].every(Number.isFinite)) continue;
    rows.set(pid, { pid, ppid, cpuMs: ticks / 10_000, memBytes: mem });
  }
  return { at, rows };
}

/** `ps -A -o pid=,ppid=,time=,rss=` lines: CPU time as `[dd-]hh:mm:ss` or `m:ss.cc`, resident memory in KiB. */
export function parsePsTable(out: string, at: number): ProcTable {
  const rows = new Map<number, ProcRow>();
  for (const line of out.split("\n")) {
    const [pidText, ppidText, time, rssText] = line.trim().split(/\s+/);
    const pid = Number(pidText);
    const ppid = Number(ppidText);
    const rss = Number(rssText);
    const cpuMs = time === undefined ? Number.NaN : psTimeMs(time);
    if (![pid, ppid, rss, cpuMs].every(Number.isFinite)) continue;
    rows.set(pid, { pid, ppid, cpuMs, memBytes: rss * 1024 });
  }
  return { at, rows };
}

function psTimeMs(text: string): number {
  const [days, rest] = text.includes("-") ? text.split("-") : ["0", text];
  const parts = (rest ?? "").split(":").map(Number);
  if (parts.length === 0 || parts.some((n) => !Number.isFinite(n))) return Number.NaN;
  const seconds = parts.reduce((sum, n) => sum * 60 + n, 0);
  return (Number(days) * 86_400 + seconds) * 1000;
}

/** A path as one spelling: forward slashes, no trailing slash, and on Windows one case. */
export function samePath(path: string, windows: boolean): string {
  const forward = path.replaceAll("\\", "/").replace(/\/+$/, "");
  return windows ? forward.toLowerCase() : forward;
}

/** Whether `path` is `folder` or inside it. */
export function insideFolder(path: string, folder: string, windows: boolean): boolean {
  const p = samePath(path, windows);
  const f = samePath(folder, windows);
  return f !== "" && (p === f || p.startsWith(`${f}/`));
}
