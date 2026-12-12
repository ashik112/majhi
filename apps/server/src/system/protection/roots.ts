import { win32 } from "node:path";

/**
 * Which of majhi's folders client protection locks, and for whom (docs/DECISIONS.md, 2026-12-12). Every
 * workspace root and the tasks folder get a protected DACL: the owner's only, except a root that holds only one
 * client workspace's projects, which that workspace's Windows user may also change. A client run reaches its own
 * project and task folders through rights the service gives those folders, never through the root.
 */

export interface ProtectionRoot {
  path: string;
  /** The client workspace whose user may change the root. Absent: the owner's only. */
  workspace?: string;
}

export interface RootsInput {
  roots: readonly string[];
  tasksDir: string;
  projects: readonly { path: string; org: string }[];
  /** Workspaces whose agents run as a Windows user of their own (sandboxed, not Private). */
  clients: ReadonlySet<string>;
}

function key(p: string): string {
  return win32.resolve(p).toLowerCase();
}

/** Whether p is dir or inside it, as Windows compares paths. */
export function insideWin(p: string, dir: string): boolean {
  const rel = win32.relative(key(dir), key(p));
  return rel === "" || (!rel.startsWith("..") && !win32.isAbsolute(rel));
}

export function protectionRoots(input: RootsInput): ProtectionRoot[] {
  const out: ProtectionRoot[] = [];
  const seen = new Set<string>();
  const tasks = key(input.tasksDir);
  for (const root of input.roots) {
    const k = key(root);
    if (seen.has(k)) continue;
    seen.add(k);
    const orgs = new Set(input.projects.filter((p) => insideWin(p.path, root)).map((p) => p.org));
    const only = orgs.size === 1 ? [...orgs][0] : undefined;
    // A root that holds the tasks folder holds every workspace's tasks: the owner's only.
    const holdsTasks = insideWin(input.tasksDir, root);
    out.push(
      only !== undefined && input.clients.has(only) && !holdsTasks
        ? { path: root, workspace: only }
        : { path: root },
    );
  }
  if (!seen.has(tasks)) out.push({ path: input.tasksDir });
  return out;
}

/** The helper's command-line form of each root: `<workspace>|<path>`. */
export function rootArgs(roots: readonly ProtectionRoot[]): string[] {
  return roots.flatMap((r) => ["--root", `${r.workspace ?? ""}|${r.path}`]);
}
