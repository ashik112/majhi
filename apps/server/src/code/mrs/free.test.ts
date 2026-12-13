import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeRepo, tempDir } from "../../testing/fixtures.ts";
import { exists, freeWaitingWorktree, keptDir, restoreKept } from "./free.ts";

const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("freeing the worktree of a task that waits on its merge request", () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  let source: string;
  let folder: string;
  let worktree: string;
  const now = new Date("2026-12-10T12:00:00Z");
  const pushedAt = "2026-12-08T12:00:00Z";

  beforeEach(async () => {
    ({ dir, cleanup } = await tempDir());
    source = join(dir, "acme-api");
    folder = join(dir, "tasks", "ACME-1");
    worktree = join(folder, "acme-api");
    await makeRepo(source, { commit: true });
    run(source, "config", "user.email", "owner@example.com");
    run(source, "config", "user.name", "Owner");
    await writeFile(join(source, ".gitignore"), "node_modules/\n.env\n");
    run(source, "add", ".gitignore");
    run(source, "commit", "--quiet", "-m", "ignore");
    await mkdir(folder, { recursive: true });
    run(source, "worktree", "add", "--quiet", "-b", "feat/login", worktree);
    await writeFile(join(worktree, "login.ts"), "export {};\n");
    run(worktree, "add", "login.ts");
    run(worktree, "commit", "--quiet", "-m", "login");
  });
  afterEach(() => cleanup());

  const free = (hostHead: string | undefined, at = pushedAt) =>
    freeWaitingWorktree({ source, worktree, branch: "feat/login", taskFolder: folder, project: "acme-api", hostHead, pushedAt: at, now });

  it("removes a clean worktree the host has, keeps the branch, and sets aside what git ignores but cannot rebuild", async () => {
    await mkdir(join(worktree, "node_modules", "x"), { recursive: true });
    await writeFile(join(worktree, "node_modules", "x", "i.js"), "1");
    await writeFile(join(worktree, ".env"), "API_URL=http://localhost\n");
    const head = run(worktree, "rev-parse", "HEAD");
    const out = await free(head);
    expect(out).toEqual({ freed: true, kept: 1 });
    expect(await exists(worktree)).toBe(false);
    expect(run(source, "rev-parse", "feat/login")).toBe(head);
    expect(await readFile(join(keptDir(folder, "acme-api"), ".env"), "utf8")).toContain("API_URL");
    expect(await exists(join(keptDir(folder, "acme-api"), "node_modules"))).toBe(false);

    // Made again later: the set-aside file comes back.
    run(source, "worktree", "add", "--quiet", worktree, "feat/login");
    expect(await restoreKept(folder, "acme-api", worktree)).toBe(1);
    expect(await readFile(join(worktree, ".env"), "utf8")).toContain("API_URL");
    expect(await exists(keptDir(folder, "acme-api"))).toBe(false);
  });

  it("takes the short head hash Bitbucket gives as the same commit", async () => {
    const out = await free(run(worktree, "rev-parse", "HEAD").slice(0, 12));
    expect(out).toEqual({ freed: true, kept: 0 });
  });

  it("keeps a worktree with a change that is not committed, untracked files too", async () => {
    await writeFile(join(worktree, "notes.md"), "draft\n");
    const out = await free(run(worktree, "rev-parse", "HEAD"));
    expect(out).toMatchObject({ freed: false, quiet: false });
    expect(await exists(join(worktree, "notes.md"))).toBe(true);
  });

  it("keeps a worktree with commits the host does not have", async () => {
    const hostHead = run(worktree, "rev-parse", "HEAD");
    await writeFile(join(worktree, "more.ts"), "export {};\n");
    run(worktree, "add", "more.ts");
    run(worktree, "commit", "--quiet", "-m", "more");
    const out = await free(hostHead);
    expect(out).toMatchObject({ freed: false, why: "it has commits the host does not have" });
    expect(await exists(worktree)).toBe(true);
  });

  it("waits a day after the push, and needs the host to say which commit it has", async () => {
    const head = run(worktree, "rev-parse", "HEAD");
    expect(await free(head, "2026-12-10T06:00:00Z")).toMatchObject({ freed: false, quiet: true });
    expect(await free(undefined)).toMatchObject({ freed: false, quiet: true });
    expect(await exists(worktree)).toBe(true);
  });
});
