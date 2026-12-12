import { stat } from "node:fs/promises";
import { join } from "node:path";

/**
 * A project's manifest and the folders its installed packages land in. A worktree of a task starts
 * without them (they are not in git), so a check that runs a build there fails on a missing package,
 * not on the work. Read from the folder's shape, never from a message.
 */
const PROJECTS: readonly { manifest: string; installed: readonly string[] }[] = [
  { manifest: "package.json", installed: ["node_modules"] },
  { manifest: "pyproject.toml", installed: [".venv", "venv"] },
  { manifest: "requirements.txt", installed: [".venv", "venv"] },
  { manifest: "composer.json", installed: ["vendor"] },
];

async function exists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined)) !== undefined;
}

/** Lockfiles and the install each one asks for, in the order they are looked for. Fixed lines only. */
const LOCK_INSTALLS: readonly { lock: string; command: string }[] = [
  { lock: "pnpm-lock.yaml", command: "pnpm install --frozen-lockfile" },
  { lock: "yarn.lock", command: "yarn install --frozen-lockfile" },
  { lock: "package-lock.json", command: "npm ci" },
  { lock: "bun.lock", command: "bun install --frozen-lockfile" },
  { lock: "bun.lockb", command: "bun install --frozen-lockfile" },
  { lock: "uv.lock", command: "uv sync --frozen" },
  { lock: "poetry.lock", command: "poetry install --no-root" },
  { lock: "composer.lock", command: "composer install --no-interaction" },
];

/**
 * The install a project with no install command of its own needs, read from its lockfile, or undefined
 * when it has none majhi knows. Without it lint, typecheck and build fail on a missing tool, not on the work.
 */
export async function defaultInstall(worktree: string): Promise<string | undefined> {
  for (const { lock, command } of LOCK_INSTALLS) {
    if (await exists(join(worktree, lock))) return command;
  }
  return (await exists(join(worktree, "package.json"))) ? "npm install" : undefined;
}

/** True when a worktree has a manifest at its root whose packages are not installed. */
export async function dependenciesMissing(worktree: string): Promise<boolean> {
  for (const { manifest, installed } of PROJECTS) {
    if (!(await exists(join(worktree, manifest)))) continue;
    const present = await Promise.all(installed.map((dir) => exists(join(worktree, dir))));
    if (!present.some(Boolean)) return true;
  }
  return false;
}
