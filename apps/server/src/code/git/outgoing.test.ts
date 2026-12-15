import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { git, gitOk } from "./git.ts";
import { cleanOutgoing } from "./outgoing.ts";

const who = { name: "Owner", email: "owner@example.com" };
const TASK = "t-1";
let root: string;
let repo: string;
let n = 0;

async function commit(file: string, text: string, message?: string): Promise<string> {
  await writeFile(join(repo, file), text);
  await git(repo, ["add", file]);
  await git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", message ?? `${file}: ${text}`]);
  return tip("HEAD");
}
const checkpoint = (file: string, text: string) => commit(file, text, `wip(${TASK}): checkpoint ${++n}`);
const tip = async (ref: string) => (await git(repo, ["rev-parse", ref])).trim();
const subjects = async (range: string) =>
  (await git(repo, ["log", "--first-parent", "--format=%s", range])).trim().split("\n").filter(Boolean);
const isAncestor = (a: string, b: string) => gitOk(repo, ["merge-base", "--is-ancestor", a, b]);

/** Merges `ref` into the checked-out branch, the way an agent brings the base in. */
async function mergeIn(ref: string): Promise<string> {
  await git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "-m", `Merge ${ref}`, ref]);
  return tip("HEAD");
}

const clean = (published?: string) =>
  cleanOutgoing({
    source: repo,
    branch: "feat/x",
    base: "staging",
    published: published === undefined ? undefined : { ref: published },
    taskId: TASK,
    subject: "feat: x",
    identity: who,
  });

beforeEach(async () => {
  n = 0;
  root = await mkdtemp(join(tmpdir(), "majhi-outgoing-"));
  const remote = join(root, "remote.git");
  repo = join(root, "repo");
  await git(root, ["init", "-q", "--bare", "-b", "staging", remote]);
  await git(root, ["init", "-q", "-b", "staging", repo]);
  await git(repo, ["remote", "add", "origin", remote]);
  await commit("a.txt", "one");
  await git(repo, ["push", "-q", "origin", "staging"]);
  await git(repo, ["checkout", "-q", "-b", "feat/x"]);
});
afterEach(() => rm(root, { recursive: true, force: true }));

/** Someone else's commit on the remote's staging, which the task then merges in. */
async function stagingMoves(): Promise<string> {
  await git(repo, ["checkout", "-q", "staging"]);
  const theirs = await commit("s.txt", "staging work");
  await git(repo, ["push", "-q", "origin", "staging"]);
  await git(repo, ["checkout", "-q", "feat/x"]);
  return theirs;
}

describe("cleanOutgoing", () => {
  it("keeps a merge of the base on a pushed branch, so the remote sees the base as merged", async () => {
    await commit("b.txt", "task work", "feat: task work");
    await git(repo, ["push", "-q", "origin", "feat/x"]);
    const pushed = await tip("feat/x");
    const theirs = await stagingMoves();
    const merge = await mergeIn("origin/staging");
    await checkpoint("b.txt", "after the merge");
    const before = await tip("feat/x");

    const out = await clean("refs/remotes/origin/feat/x");
    const head = await tip("feat/x");

    expect(out).toMatchObject({ changed: true, how: "collapsed" });
    // The base is still merged in, the pushed commit is still the start, and nothing is forced.
    expect(await isAncestor(theirs, head)).toBe(true);
    expect(await isAncestor(pushed, head)).toBe(true);
    expect(await tip(`${head}^{tree}`)).toBe(await tip(`${before}^{tree}`));
    // The merge stays a merge, unchanged; the checkpoint after it becomes one clean commit.
    expect(await tip(`${head}^`)).toBe(merge);
    expect(await subjects(`${pushed}..${head}`)).toEqual(["feat: x", "Merge origin/staging"]);
    expect(await tip(`${head}^^2`)).toBe(theirs);
  });

  it("collapses checkpoints on each side of a merge and never rewrites the merged commits", async () => {
    await checkpoint("b.txt", "one");
    await checkpoint("b.txt", "two");
    const theirs = await stagingMoves();
    await mergeIn("origin/staging");
    await checkpoint("c.txt", "three");
    const before = await tip("feat/x");

    const out = await clean();
    const head = await tip("feat/x");

    expect(out).toMatchObject({ changed: true, how: "collapsed" });
    expect(await isAncestor(theirs, head)).toBe(true);
    expect(await tip(`${head}^{tree}`)).toBe(await tip(`${before}^{tree}`));
    const own = await subjects(`origin/staging..${head}`);
    expect(own).toEqual(["feat: x", "Merge origin/staging", "feat: x"]);
    expect(own.some((s) => s.startsWith("wip("))).toBe(false);
    // The merged side is the remote's own commit, not a copy.
    expect(await tip(`${head}^^2`)).toBe(theirs);
  });

  it("still folds plain checkpoints into one commit on the fork point", async () => {
    await checkpoint("b.txt", "one");
    await checkpoint("b.txt", "two");
    const fork = await tip("staging");

    const out = await clean();
    const head = await tip("feat/x");

    expect(out).toMatchObject({ changed: true, how: "collapsed" });
    expect(await tip(`${head}^`)).toBe(fork);
    expect(await subjects(`${fork}..${head}`)).toEqual(["feat: x"]);
  });

  it("leaves a clean branch with a merge exactly as it is", async () => {
    await commit("b.txt", "task work", "feat: task work");
    await stagingMoves();
    await mergeIn("origin/staging");
    const before = await tip("feat/x");

    expect(await clean()).toEqual({ changed: false });
    expect(await tip("feat/x")).toBe(before);
  });
});
