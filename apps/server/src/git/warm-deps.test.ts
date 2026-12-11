import { cp, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Clone, warmDependencies } from "./warm-deps.ts";

let root: string;
let source: string;
let worktree: string;
const cloned: string[] = [];
/** A stand-in for a copy-on-write clone: a plain copy, recorded. */
const clone: Clone = async (from, to) => {
  cloned.push(to);
  await cp(from, to, { recursive: true });
};
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

async function project(dir: string, lock: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), '{"name":"acme-api"}\n');
  await writeFile(join(dir, "package-lock.json"), lock);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "majhi-warm-"));
  source = join(root, "Users", "owner", "Work", "acme-api");
  worktree = join(root, "tasks", "ACM-1", "acme-api");
  cloned.length = 0;
  await project(source, "lock-1");
  await mkdir(join(source, "node_modules", "left-pad"), { recursive: true });
  await writeFile(join(source, "node_modules", ".package-lock.json"), "{}");
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe("a new worktree's dependencies", () => {
  it("are taken from the owner's checkout when the manifest and lockfile are the same and the install finished", async () => {
    await project(worktree, "lock-1");
    expect(await warmDependencies(source, worktree, clone)).toEqual(["node_modules"]);
    expect(await exists(join(worktree, "node_modules", "left-pad"))).toBe(true);
  });

  it("are not taken when the lockfile differs, is missing, or the install is not finished", async () => {
    await project(worktree, "lock-2");
    expect(await warmDependencies(source, worktree, clone)).toEqual([]);

    await rm(join(worktree, "package-lock.json"));
    await rm(join(source, "package-lock.json"));
    expect(await warmDependencies(source, worktree, clone)).toEqual([]);

    await project(source, "lock-1");
    await project(worktree, "lock-1");
    await rm(join(source, "node_modules", ".package-lock.json"));
    expect(await warmDependencies(source, worktree, clone)).toEqual([]);
    expect(cloned).toEqual([]);
  });

  it("never replace a folder the worktree already has", async () => {
    await project(worktree, "lock-1");
    await mkdir(join(worktree, "node_modules", "own"), { recursive: true });
    expect(await warmDependencies(source, worktree, clone)).toEqual([]);
    expect(await exists(join(worktree, "node_modules", "own"))).toBe(true);
  });

  it("leave nothing half copied when the disk cannot clone, and copy nothing where cloning is not possible", async () => {
    await project(worktree, "lock-1");
    const failing: Clone = async (_from, to) => {
      await mkdir(join(to, "partial"), { recursive: true });
      throw new Error("cp: --reflink: Operation not supported");
    };
    expect(await warmDependencies(source, worktree, failing)).toEqual([]);
    expect(await exists(join(worktree, "node_modules"))).toBe(false);
    expect(await warmDependencies(source, worktree, undefined)).toEqual([]);
  });
});
