import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeBitbucket, fakeBitbucket } from "../../testing/fake-bitbucket.ts";
import { git, tempDir } from "../../testing/fixtures.ts";
import { until } from "../../testing/until.ts";
import { taskWorld, type World } from "../../testing/world.ts";

/**
 * A task's whole road through a merge request, the way a real one went: the captain opens it, the base moves and
 * conflicts, the lead merges the base in, the owner sends it back and nothing changes, someone approves, the owner
 * marks it done, and merges it from majhi. Real git, a Bitbucket answered from the bare remote, the fake agent.
 * At every step the task, its cards, the merge request and the remote must say the same thing.
 */

const TOKEN = "workspace-token";

let w: World;
let bb: FakeBitbucket;
let cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await w?.cleanup();
  for (const c of cleanups) await c();
  cleanups = [];
});

const cmd = (name: string, body?: unknown) => w.h.cmd(name, body);
const task = async () => (await cmd("tasks.get", { id: "ACM-1" })).body;
const tip = (repo: string, ref: string) => git(repo, "rev-parse", ref);
const worktree = () => join(w.taskDir("ACM-1"), "acme-api");

/** What the lead does on its next turn. */
let turn: (dir: string) => Promise<void> = async () => undefined;

/**
 * Waits for everything majhi does after a turn or a click (the run, the hand-off check, the captain's ship chore)
 * until the task is `status`. When it never gets there, fails with what the room and the captain said.
 */
async function reach(status: string): Promise<void> {
  const s = w.h.majhi.services;
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    await s.runs.idle();
    await s.handoff.settled();
    await s.captain.settled();
    if ((await task()).status === status) {
      // One more round: what the new status starts (a card, a chore) is over too.
      await s.runs.idle();
      await s.captain.settled();
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  const raw = s.store.raw;
  const room = raw
    .prepare("select type, substr(payload, 1, 400) p from room_items where task = 'ACM-1' order by seq")
    .all();
  const actions = raw.prepare("select key, outcome, text, reason from captain_actions order by id").all();
  throw new Error(
    `ACM-1 is ${(await task()).status}, not ${status}.\nRoom: ${JSON.stringify(room, null, 1)}\nCaptain: ${JSON.stringify(actions, null, 1)}`,
  );
}

/** The pending cards of the task, by type. */
function pendingCards(): string[] {
  return (
    w.h.majhi.services.store.raw
      .prepare("select type from room_items where task = 'ACM-1' and pending = 1 order by seq")
      .all() as { type: string }[]
  ).map((r) => r.type);
}

async function world(): Promise<void> {
  // The remote is the bare repository on this machine; majhi takes it for a Bitbucket repo, which the fake answers.
  w = await taskWorld({
    mrHosts: { bitbucket: { fetch: (...a) => bb.fetch(...a) }, hostOf: () => "bitbucket" },
  });
  bb = fakeBitbucket({ slug: "remotes/api", bare: w.remote("api"), token: TOKEN });
  const saved = await w.h.majhi.services.secretService.save({ name: "acme-bitbucket", value: TOKEN });
  expect((await cmd("orgs.update", { id: "acme", mr_tokens: { bitbucket: saved.ref } })).status).toBe(200);
  // The captain: its ship chore runs majhi's own commands, no model.
  const captain = await cmd("agents.create", {
    id: "boss",
    frontmatter: { scope: "root", role: "Lead", account: "claude-acme", model: "sonnet", effort: "high", perms: [] },
    instructions: "You are the captain.\n",
  });
  expect(captain.status).toBe(200);
  expect((await cmd("boss.set", { id: "boss" })).status).toBe(200);
  // Routine: the captain pushes the task's branch and opens the merge request; merging is the owner's.
  expect((await cmd("authority.set", { org: "acme", level: "routine" })).status).toBe(200);
  w.h.runtime.onSession = (session) => {
    session.script = async (t) => {
      await turn(worktree());
      t.emit({ type: "text", messageId: `m${Date.now()}`, text: "Done." });
      return "end_turn";
    };
  };
}

describe("a task through its merge request", () => {
  it("opens, conflicts, takes the base in, goes back to it unchanged, and merges from majhi", async () => {
    await world();

    // 1. The lead commits a fix; the captain opens the pull request.
    turn = async (dir) => writeFile(join(dir, "fix.txt"), "fix\n");
    expect(
      (await cmd("tasks.create", { text: "fix api", repos: [{ project: "acme-api" }], start: true })).status,
    ).toBe(200);
    await reach("mr");
    let t = await task();
    expect(pendingCards()).toEqual([]);
    expect(bb.prs()).toHaveLength(1);
    const branch = t.repos[0].branch as string;
    expect(bb.pr(1)?.source).toBe(branch);
    expect(await tip(w.remote("api"), branch)).toBe(await tip(w.repo("api"), branch));

    // 2. Someone else lands a change to the same file on main: the pull request conflicts.
    await pushFromElsewhere("main", "fix.txt", "theirs\n");
    expect((await cmd("tasks.refreshMrs", { id: "ACM-1" })).status).toBe(200);
    t = await task();
    expect(t.status).toBe("mr");
    expect(t.repos[0].mr.mergeable).toBe("conflicts");

    // 3. The owner sends it back; the lead merges main in, keeping its own side, commits the merge, and pushes it
    //    in its own turn, as it was told to: its own turn is not "an agent is working" to it.
    let pushedInTurn: { status: number; body: unknown } | undefined;
    turn = async (dir) => {
      await git(dir, "fetch", "--quiet", "origin", "main");
      await git(dir, "merge", "--quiet", "-X", "ours", "origin/main", "-m", "Merge main into the fix");
      pushedInTurn = await w.h.cmd("tasks.push", { id: "ACM-1" }, { actor: { kind: "agent", id: "acme-builder" }, task: "ACM-1", approved: true });
    };
    await sendBack("@acme-builder main moved and conflicts. Merge it in and keep the fix.");
    await reach("mr");
    expect(pushedInTurn?.status, JSON.stringify(pushedInTurn?.body)).toBe(200);
    expect(pendingCards()).toEqual([]);
    // The pushed head keeps the merge: main is in it, so the pull request no longer conflicts.
    const pushed = await tip(w.remote("api"), branch);
    expect(pushed).toBe(await tip(w.repo("api"), branch));
    expect((await git(w.remote("api"), "rev-list", "--parents", "-n", "1", pushed)).split(" ")).toHaveLength(3);
    await git(w.remote("api"), "merge-base", "--is-ancestor", "main", pushed);
    expect((await cmd("tasks.refreshMrs", { id: "ACM-1" })).status).toBe(200);
    expect((await task()).repos[0].mr.mergeable).toBe("yes");
    expect(bb.prs()).toHaveLength(1);

    // 4. Sent back once more, the lead changes nothing: the task goes back to its pull request, not to review.
    turn = async () => undefined;
    const idle = idleCount();
    await sendBack("@acme-builder check it once more.");
    await until(() => idleCount() > idle, "the lead's turn ended");
    await reach("mr");
    expect(pendingCards()).toEqual([]);
    expect(await tip(w.remote("api"), branch)).toBe(pushed);
    expect(bb.prs()).toHaveLength(1);

    // 5. A reviewer approves and the pipeline passes.
    bb.approve(1, "Reviewer");
    bb.build(1, "SUCCESSFUL");
    expect((await cmd("tasks.refreshMrs", { id: "ACM-1" })).status).toBe(200);
    t = await task();
    expect(t.repos[0].mr.review.approved).toBe(true);
    expect(t.repos[0].mr.ci).toBe("passing");

    // 6. The owner marks it done while the pull request is still open.
    expect((await cmd("tasks.close", { id: "ACM-1" })).status).toBe(200);
    expect((await task()).status).toBe("done");

    // 7. ...and still merges it from majhi: Bitbucket merges it, and main has the work.
    const merged = await cmd("tasks.mergeMrs", { id: "ACM-1" });
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    expect(merged.body.merged).toEqual(["acme-api"]);
    expect(bb.pr(1)?.state).toBe("MERGED");
    await git(w.remote("api"), "merge-base", "--is-ancestor", pushed, "main");
    t = await task();
    expect(t.status).toBe("done");
    expect(t.repos[0].mr.state).toBe("merged");
    // It finishes as a task merged while open does: what landed is recorded for deploys, the worktree goes.
    expect(t.repos[0].landed?.commit).toBe(await tip(w.remote("api"), "main"));
    expect(t.repos[0].worktree).toBeUndefined();

    // Every call majhi made to Bitbucket signed in.
    expect(bb.refused).toBe(0);
  }, 120_000);
});

/** The owner's message to the lead, which sends the task back to work. */
async function sendBack(text: string): Promise<void> {
  const sent = await cmd("room.send", { task: "ACM-1", text });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
}

/** How many times the task's agents went idle. */
function idleCount(): number {
  const row = w.h.majhi.services.store.raw
    .prepare("select count(*) n from task_events where task = 'ACM-1' and event = 'agentsIdle'")
    .get() as { n: number };
  return row.n;
}

/** Someone else commits `file` on `ref` and pushes it to the remote. */
async function pushFromElsewhere(ref: string, file: string, text: string): Promise<void> {
  const t = await tempDir();
  cleanups.push(t.cleanup);
  const clone = join(t.dir, "other");
  await git(t.dir, "clone", "--quiet", w.remote("api"), clone);
  await git(clone, "checkout", "--quiet", "-B", ref, `origin/${ref}`);
  await writeFile(join(clone, file), text);
  await git(clone, "add", ".");
  await git(clone, "commit", "--quiet", "-m", "other");
  await git(clone, "push", "--quiet", "origin", `${ref}:${ref}`);
}
