import { execFile } from "node:child_process";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * A task's new worktree starts with the dependencies the owner's checkout already installed, when they are the
 * same ones: same manifest, same lockfile, a finished install. They are cloned copy-on-write (APFS on macOS,
 * reflinks on Linux), which takes no time and no disk until a file changes. Where the disk cannot clone, nothing
 * is copied and the task installs as before. Python environments are not copied: they name the folder they
 * were made in.
 */
export interface Installed {
  manifest: string;
  /** The files that pin what gets installed. All that exist must be the same in both folders. */
  locks: readonly string[];
  /** The folder the packages land in. */
  folder: string;
  /** Files one of which an install writes when it finishes: a folder without them may be half done. */
  finished: readonly string[];
}

export const INSTALLED: readonly Installed[] = [
  {
    manifest: "package.json",
    locks: [
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "bun.lock",
      "bun.lockb",
      "npm-shrinkwrap.json",
    ],
    folder: "node_modules",
    finished: [".package-lock.json", ".modules.yaml", ".yarn-integrity", ".yarn-state.yml"],
  },
  { manifest: "composer.json", locks: ["composer.lock"], folder: "vendor", finished: ["autoload.php"] },
];

const read = (path: string) => readFile(path).catch(() => undefined);
const exists = async (path: string) => (await stat(path).catch(() => undefined)) !== undefined;

async function same(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([read(a), read(b)]);
  return x === undefined ? y === undefined : y !== undefined && x.equals(y);
}

/** Copies `from` to `to` copy-on-write, or throws. Never a full copy. */
export type Clone = (from: string, to: string) => Promise<void>;

export function cloneFor(platform: NodeJS.Platform): Clone | undefined {
  if (platform === "darwin") return async (from, to) => void (await run("cp", ["-c", "-R", from, to]));
  if (platform === "linux")
    return async (from, to) => void (await run("cp", ["-R", "--reflink=always", from, to]));
  return undefined;
}

/** The dependency folders `worktree` may take from `source`: what is installed there, unchanged, and missing here. */
export async function warmable(source: string, worktree: string): Promise<string[]> {
  const folders: string[] = [];
  for (const kind of INSTALLED) {
    if (!(await exists(join(worktree, kind.manifest)))) continue;
    if (!(await same(join(source, kind.manifest), join(worktree, kind.manifest)))) continue;
    const locks = await Promise.all(kind.locks.map((l) => same(join(source, l), join(worktree, l))));
    if (!locks.every(Boolean)) continue;
    // No lockfile at all: nothing pins the packages, so an older install may not be what this one needs.
    if (!(await Promise.all(kind.locks.map((l) => exists(join(worktree, l))))).some(Boolean)) continue;
    const from = join(source, kind.folder);
    if (await exists(join(worktree, kind.folder))) continue;
    const done = await Promise.all(kind.finished.map((f) => exists(join(from, f))));
    if (done.some(Boolean)) folders.push(kind.folder);
  }
  return folders;
}

/** Clones what `warmable` allows. Never fails a task: a folder that does not clone is removed and left to install. */
export async function warmDependencies(
  source: string,
  worktree: string,
  clone: Clone | undefined = cloneFor(process.platform),
): Promise<string[]> {
  if (clone === undefined) return [];
  const cloned: string[] = [];
  for (const folder of await warmable(source, worktree).catch(() => [])) {
    const to = join(worktree, folder);
    try {
      await clone(join(source, folder), to);
      cloned.push(folder);
    } catch {
      await rm(to, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return cloned;
}
