import { win32 } from "node:path";

/**
 * What client protection locks (docs/DECISIONS.md, 2026-12-12). majhi only adds entries for its own group and
 * users: every workspace root and the tasks folder get a deny entry for the group of workspace users, and each
 * client project folder an allow entry (read) for its own workspace's user. Nothing else on the owner's folders
 * changes. A client run reaches its task and repo folders through the allow entries the service adds there.
 */

export interface ProtectionLock {
  /** Workspace roots and the tasks folder. */
  roots: string[];
  /** Client workspaces' project folders, each for its own workspace's user. */
  projects: { path: string; workspace: string }[];
}

export interface LockInput {
  roots: readonly string[];
  tasksDir: string;
  projects: readonly { path: string; org: string }[];
  /** Workspaces whose agents run as a Windows user of their own (sandboxed, not Private). */
  clients: ReadonlySet<string>;
}

function key(p: string): string {
  return win32.resolve(p).toLowerCase();
}

export function protectionLock(input: LockInput): ProtectionLock {
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const root of [...input.roots, input.tasksDir]) {
    if (seen.has(key(root))) continue;
    seen.add(key(root));
    roots.push(root);
  }
  const projects = input.projects
    .filter((p) => input.clients.has(p.org))
    .map((p) => ({ path: p.path, workspace: p.org }));
  return { roots, projects };
}

/** The helper's command-line form: `--root <path>` and `--project <workspace>|<path>`. */
export function lockArgs(lock: ProtectionLock): string[] {
  return [
    ...lock.roots.flatMap((r) => ["--root", r]),
    ...lock.projects.flatMap((p) => ["--project", `${p.workspace}|${p.path}`]),
  ];
}
