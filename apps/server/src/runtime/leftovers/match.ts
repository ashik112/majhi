/**
 * What a task left running (5.5a, 5.15): a process or container belongs to a task when it runs from inside the
 * task's folder, whoever started it (an agent's shell, `docker compose up`, a dev server's child). Pure: the
 * listing comes from `list.ts`, the stopping from `service.ts`. Nothing outside a task folder ever matches.
 */

/** One process as the system lists it. */
export interface ProcessInfo {
  pid: number;
  parent: number;
  name: string;
  /** The program file, when the system says. */
  exe?: string | undefined;
  command?: string | undefined;
  /** The working folder, where the system can say (Linux). */
  cwd?: string | undefined;
}

/** One container as `docker inspect` gives it. */
export interface ContainerInfo {
  id: string;
  name: string;
  running: boolean;
  /** `com.docker.compose.project.working_dir`. */
  composeDir?: string | undefined;
  /** Host folders mounted into it. */
  mounts: string[];
  /** It carries majhi's own labels: majhi's container code handles it, not this. */
  majhis: boolean;
}

/** A path in one form for comparing: forward slashes, no trailing slash, lower case on Windows. */
export function normal(path: string, windows: boolean): string {
  let p = path.trim().replace(/\\/g, "/");
  // `\\?\D:\x` and `/d/x` style prefixes are not used by the processes majhi sees; a drive letter is kept as is.
  while (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return windows ? p.toLowerCase() : p;
}

/** `path` is `folder` or inside it. Never a prefix match on a name: `/t/a` is not inside `/t/ab`. */
export function inside(path: string, folder: string, windows: boolean): boolean {
  const p = normal(path, windows);
  const f = normal(folder, windows);
  if (f === "" || f === "/" || /^[a-z]:$/i.test(f)) return false;
  return p === f || p.startsWith(`${f}/`);
}

/** The folder paths a command line names: quoted or bare, absolute ones only. */
function pathsIn(command: string, windows: boolean): string[] {
  const out: string[] = [];
  const re = windows ? /"([a-zA-Z]:[\\/][^"]*)"|([a-zA-Z]:[\\/][^\s"]*)/g : /"(\/[^"]*)"|'(\/[^']*)'|(\/[^\s"']*)/g;
  for (const m of command.matchAll(re)) {
    const hit = m[1] ?? m[2] ?? m[3];
    if (hit !== undefined) out.push(hit);
  }
  return out;
}

/** The processes running from inside `folder`, without majhi's own and those it was told to keep. */
export function processesIn(
  list: readonly ProcessInfo[],
  folder: string,
  opts: { windows: boolean; keep: ReadonlySet<number> },
): ProcessInfo[] {
  const { windows, keep } = opts;
  return list.filter((p) => {
    if (keep.has(p.pid) || p.pid <= 4) return false;
    if (p.exe !== undefined && inside(p.exe, folder, windows)) return true;
    if (p.cwd !== undefined && inside(p.cwd, folder, windows)) return true;
    if (p.command === undefined) return false;
    return pathsIn(p.command, windows).some((path) => inside(path, folder, windows));
  });
}

/** The containers started from inside `folder` or mounting it, not majhi's own. */
export function containersIn(list: readonly ContainerInfo[], folder: string, windows: boolean): ContainerInfo[] {
  return list.filter(
    (c) =>
      !c.majhis &&
      ((c.composeDir !== undefined && c.composeDir !== "" && inside(c.composeDir, folder, windows)) ||
        c.mounts.some((m) => inside(m, folder, windows))),
  );
}

/** The pids of `roots` and every descendant of them, roots first. */
export function withDescendants(list: readonly ProcessInfo[], roots: readonly number[]): number[] {
  const children = new Map<number, number[]>();
  for (const p of list) {
    if (p.parent === p.pid) continue;
    const siblings = children.get(p.parent) ?? [];
    siblings.push(p.pid);
    children.set(p.parent, siblings);
  }
  const out: number[] = [];
  const seen = new Set<number>();
  const queue = [...roots];
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return out;
}
