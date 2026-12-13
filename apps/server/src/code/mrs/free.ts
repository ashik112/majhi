import { cp, lstat, mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { REBUILDABLE, REBUILDABLE_IF_IGNORED } from "../../work/tasks/folder-sweep.ts";
import { git, uncommitted } from "../git/git.ts";
import { removeWorktree } from "../git/worktrees.ts";

/** How long after the push a waiting task keeps its worktree (5.5a, `mrs.free_after_hours`). */
export const FREE_AFTER_MS = 24 * 3_600_000;

/** At most this much of ignored files is set aside; more, and the worktree stays. */
export const KEEP_LIMIT_BYTES = 50 * 1024 * 1024;

/** Where a task's ignored files wait while its worktree is gone: `<task folder>/.majhi-kept/<project>`. */
export function keptDir(taskFolder: string, project: string): string {
  return join(taskFolder, ".majhi-kept", project);
}

/** Folders anything can rebuild, ignored by git: never set aside. */
const REBUILD = new Set<string>([
  ...REBUILDABLE,
  ...REBUILDABLE_IF_IGNORED,
  ".cache",
  ".parcel-cache",
  ".nuxt",
  ".output",
  ".svelte-kit",
  ".gradle",
  "coverage",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  "venv",
  "vendor",
]);

export type FreeOutcome =
  | { freed: true; kept: number }
  /** Kept, and the reason in plain words, for the room. `quiet`: not worth saying (too soon, already gone). */
  | { freed: false; why: string; quiet: boolean };

/**
 * Removes the worktree of a task waiting on its merge request when nothing in it would be lost (5.5a): no change
 * of any kind (untracked files count), on the task branch, and that branch is exactly what the host's merge request
 * shows. Files git ignores that cannot be rebuilt (a `.env`, local settings) are set aside in the task folder first
 * and come back with the worktree. The branch stays, here and on the host, and majhi makes the worktree again when
 * work starts.
 */
export async function freeWaitingWorktree(input: {
  source: string;
  worktree: string;
  branch: string;
  /** The task's folder: ignored files wait in it. */
  taskFolder: string;
  project: string;
  /** The head commit the host's merge request shows. */
  hostHead: string | undefined;
  pushedAt: string | undefined;
  now: Date;
}): Promise<FreeOutcome> {
  const { source, worktree, branch } = input;
  const quiet = (why: string): FreeOutcome => ({ freed: false, why, quiet: true });
  const loud = (why: string): FreeOutcome => ({ freed: false, why, quiet: false });
  if (input.pushedAt === undefined || input.now.getTime() - Date.parse(input.pushedAt) < FREE_AFTER_MS)
    return quiet("pushed less than a day ago");
  if (input.hostHead === undefined) return quiet("the host has not said which commit it has");
  const changes = await uncommitted(worktree).catch(() => undefined);
  if (changes === undefined) return quiet("the worktree could not be read");
  if (changes.length > 0)
    return loud(
      `it has ${changes.length === 1 ? "a change" : `${changes.length} changes`} that ${changes.length === 1 ? "is" : "are"} not committed`,
    );
  const at = await git(worktree, ["symbolic-ref", "--quiet", "--short", "HEAD"]).then(
    (s) => s.trim(),
    () => "",
  );
  if (at !== branch) return loud(`it is not on ${branch}`);
  const head = await git(worktree, ["rev-parse", "HEAD"]).then(
    (s) => s.trim(),
    () => undefined,
  );
  if (head === undefined) return quiet("the worktree could not be read");
  // Bitbucket names the head by a short hash (12 characters); GitLab and GitHub give the full one.
  const hostHead = input.hostHead.toLowerCase();
  const same = head === hostHead || (hostHead.length >= 7 && head.startsWith(hostHead));
  if (!same) {
    const hostHasMore = await git(worktree, ["merge-base", "--is-ancestor", head, input.hostHead]).then(
      () => true,
      () => false,
    );
    return hostHasMore
      ? quiet("the host has newer commits; they come in when work starts")
      : loud("it has commits the host does not have");
  }
  const ignored = await keepable(worktree).catch(() => undefined);
  if (ignored === undefined) return quiet("the worktree could not be read");
  const size = await sizeOf(ignored.map((p) => join(worktree, p)));
  if (size > KEEP_LIMIT_BYTES)
    return loud(
      `it has ${Math.round(size / 1024 / 1024)} MB of files git ignores that are not a cache (${ignored.slice(0, 3).join(", ")})`,
    );
  const kept = keptDir(input.taskFolder, input.project);
  for (const rel of ignored) {
    const to = join(kept, rel);
    await mkdir(dirname(to), { recursive: true });
    await cp(join(worktree, rel), to, { recursive: true, force: true, verbatimSymlinks: true });
  }
  await removeWorktree(source, worktree, false);
  return { freed: true, kept: ignored.length };
}

/** Puts files set aside back into the worktree made again; what the worktree already has wins. */
export async function restoreKept(taskFolder: string, project: string, worktree: string): Promise<number> {
  const kept = keptDir(taskFolder, project);
  const entries = await readdir(kept).catch(() => [] as string[]);
  if (entries.length === 0) return 0;
  await cp(kept, worktree, { recursive: true, force: false, errorOnExist: false, verbatimSymlinks: true });
  await rm(kept, { recursive: true, force: true });
  return entries.length;
}

/** The ignored files and folders of a worktree that no build makes again. Paths relative to it. */
async function keepable(worktree: string): Promise<string[]> {
  const out = await git(worktree, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
  return out
    .split("\0")
    .filter((p) => p !== "")
    .map((p) => p.replace(/\/$/, ""))
    .filter((p) => !p.split("/").some((part) => REBUILD.has(part)));
}

/** Bytes under these paths, without following links. Stops counting past the limit. */
async function sizeOf(paths: readonly string[]): Promise<number> {
  let total = 0;
  const walk = async (p: string): Promise<void> => {
    if (total > KEEP_LIMIT_BYTES) return;
    const s = await lstat(p).catch(() => undefined);
    if (s === undefined || s.isSymbolicLink()) return;
    if (s.isFile()) {
      total += s.size;
      return;
    }
    if (!s.isDirectory()) return;
    for (const name of await readdir(p).catch(() => [] as string[])) await walk(join(p, name));
  };
  for (const p of paths) await walk(p);
  return total;
}

/** Whether a path is there, for callers that only need to know. */
export async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}
