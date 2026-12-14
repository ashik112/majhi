import { describe, expect, it } from "vitest";
import { flow } from "./permission-flow.fixture.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));
const signal = new AbortController().signal;

describe("what the level lets through without a card", () => {
  /** [the request, whether it asks at Ask me, whether it asks at Routine, whether it asks at Full] */
  const table: [string, boolean, boolean, boolean][] = [
    ["cd api && pnpm test", false, false, false],
    ["pnpm install && pnpm build", false, false, false],
    ["docker pull postgres:16-alpine", false, false, false],
    ["git commit -am 'fix login'", false, false, false],
    ["git push origin fix/login", true, false, false],
    ["git push -u origin HEAD", true, false, false],
    ["gh pr create --draft --fill", true, false, false],
    ["gh pr create --fill", true, true, true],
    ["git push origin main", true, true, false],
    ["gh pr merge 12", true, true, false],
    ["git push origin --delete fix/login", true, true, true],
    ["rm -rf /Users/owner/Documents", true, true, true],
    ["cat /Users/owner/.ssh/id_ed25519", true, true, true],
  ];

  it.each(table)(
    "%s asks at Ask me: %s, at Routine: %s, at Full: %s",
    async (line, atAsk, atRoutine, atFull) => {
      const outcome = async (level: string) => {
        const t = flow({ acme: level });
        const run = t.runOf("ACM-8");
        void t.permissions.ask(run, t.shell(line), signal);
        await tick();
        return run.pending.size === 1;
      };
      expect([await outcome("ask"), await outcome("routine"), await outcome("full")]).toEqual([
        atAsk,
        atRoutine,
        atFull,
      ]);
    },
  );
});

describe("Always", () => {
  const push = "git push origin main";

  it("keeps one rule for the workspace and the kind, and covers the next task there and no other workspace", async () => {
    const t = flow();
    const first = t.runOf("ACM-8");
    const asking = t.permissions.ask(first, t.shell(push), signal);
    await tick();
    expect(t.items.get("perm:4:1")).toMatchObject({
      state: "pending",
      risk: "merge-main",
      options: [{ id: "once" }, { id: "majhi:task" }, { id: "majhi:always" }, { id: "no" }],
    });
    // The captain never answers it: a card is there because the level does not cover it.
    expect(() => t.permissions.answer(first, "ACM-8", "perm:4:1", "majhi:always", true)).toThrow(/owner/);
    t.permissions.answer(first, "ACM-8", "perm:4:1", "majhi:always");
    expect(await asking).toBe("once");
    await tick();
    expect(t.rules).toEqual([{ org: "acme", kind: "merge-main" }]);

    // The next task of the same workspace goes ahead.
    const next = t.runOf("ACM-9");
    expect(await t.permissions.ask(next, t.shell(push), signal)).toBe("once");
    expect(t.items.get("perm:4:1")).toMatchObject({ state: "auto" });

    // Another workspace asks, and so does another kind of action in this one.
    const other = t.runOf("GLX-1");
    void t.permissions.ask(other, t.shell(push), signal);
    await tick();
    expect(other.pending.size).toBe(1);
    const message = t.runOf("ACM-10");
    void t.permissions.ask(message, t.shell("gh pr create --fill"), signal);
    await tick();
    expect(message.pending.size).toBe(1);
  });
});

describe("a card whose prompt is gone", () => {
  it("keeps the original card for a replacement session and lets the owner answer it", async () => {
    const t = flow();
    const first = t.runOf("ACM-8");
    void t.permissions.ask(first, t.shell("git push origin main"), signal);
    await tick();
    const next = t.runOf("ACM-8", { runId: 5 });
    t.permissions.dropOrphans(next);
    expect(t.items.get("perm:4:1")).toMatchObject({ state: "pending" });
    const asking = t.permissions.ask(next, t.shell("git push origin main"), signal);
    await tick();
    t.permissions.answer(next, "ACM-8", "perm:4:1", "once");
    expect(await asking).toBe("once");
    expect([...t.items.values()].filter((i) => i.type === "permission")).toHaveLength(1);
  });
});

describe("the captain never waits on a card", () => {
  it.each(["CAP-1", "ROOT-1"])(
    "%s is refused at once and told why, keeps the card for the owner, and an Allow runs the command and wakes it",
    async (task) => {
      const t = flow();
      const run = t.runOf(task);
      const line = "git push origin main";

      // The call is answered now with the reject option; no prompt holds the run.
      expect(await t.permissions.ask(run, t.shell(line), signal)).toBe("no");
      expect(run.pending.size).toBe(0);
      expect(t.items.get("perm:4:1")).toMatchObject({ state: "pending", risk: "merge-main" });
      // The captain's next majhi call says why, and a task agent in the same spot would still wait.
      expect(t.deferred.take(task, "acme-claude")).toEqual([
        `\`${line}\` needs the owner, so it did not run. The owner was asked with a card, and you are woken with their answer. Go on with whatever does not need it; do not ask for it again until then.`,
      ]);
      const agent = t.runOf("ACM-8", { runId: 5 });
      void t.permissions.ask(agent, t.shell(line), signal);
      await tick();
      expect(agent.pending.size).toBe(1);

      // A new session does not take the card away, and the captain cannot answer it.
      t.permissions.dropOrphans(t.runOf(task));
      expect(t.items.get("perm:4:1")).toMatchObject({ state: "pending" });
      expect(() => t.permissions.answer(undefined, task, "perm:4:1", "once", true)).toThrow(/owner/);

      // The owner's Allow runs that very command in the captain's sandbox; its end wakes the captain with the output.
      t.permissions.answer(undefined, task, "perm:4:1", "once");
      await tick();
      expect(t.items.get("perm:4:1")).toMatchObject({ state: "answered", chosen: "once" });
      expect(t.launched.ran).toEqual([]);
      expect(t.woken).toEqual([
        `The owner allowed \`${line}\`. Make the call again now: it goes ahead once without asking.`,
      ]);
      expect(await t.permissions.ask(t.runOf(task), t.shell(line), signal)).toBe("once");

      // When majhi cannot start it there, the captain is woken and the same command goes through once when it asks again.
      t.launched.fails = true;
      const second = t.runOf(task, { runId: 6 });
      expect(await t.permissions.ask(second, t.shell("git push origin release"), signal)).toBe("no");
      t.permissions.answer(undefined, task, "perm:6:1", "once");
      await tick();
      expect(t.woken).toEqual([
        `The owner allowed \`${line}\`. Make the call again now: it goes ahead once without asking.`,
        "The owner allowed `git push origin release`. Make the call again now: it goes ahead once without asking.",
      ]);
      expect(await t.permissions.ask(t.runOf(task), t.shell("git push origin release"), signal)).toBe("once");
      expect(await t.permissions.ask(t.runOf(task), t.shell("git push origin release"), signal)).toBe("no");
    },
  );

  it("is refused at once on a gated connection write too, keeps the card, and an Allow lets that call through once", async () => {
    const t = flow();
    const call = () => t.ask("mcp__acme-obs__restart_service");
    expect(await t.permissions.ask(t.held("CAP-1"), call(), signal)).toBe("no");
    expect(t.items.get("perm:4:1")).toMatchObject({ state: "pending", risk: "client-server-write" });
    expect(t.deferred.take("CAP-1", "acme-claude")).toHaveLength(1);

    t.permissions.answer(undefined, "CAP-1", "perm:4:1", "once");
    await tick();
    expect(t.items.get("perm:4:1")).toMatchObject({ state: "answered", chosen: "once" });
    // An MCP tool call has no command line for majhi to run, so the captain makes it again and it goes through once.
    expect(t.woken).toEqual([
      "The owner allowed `mcp__acme-obs__restart_service`. Make the call again now: it goes ahead once without asking.",
    ]);
    expect(await t.permissions.ask(t.held("CAP-1"), call(), signal)).toBe("once");
    expect(await t.permissions.ask(t.held("CAP-1"), call(), signal)).toBe("no");
  });
});

describe("Allow a connection in this task", () => {
  it("lets every later write to that connection in the task through, but never one that destroys, nor another task", async () => {
    const t = flow();
    expect(await t.permissions.ask(t.held("CAP-1"), t.ask("mcp__acme-obs__restart_service"), signal)).toBe("no");
    expect(t.items.get("perm:4:1")).toMatchObject({
      options: [
        { id: "once" },
        { id: "majhi:task", name: "Allow Acme Observability in this task" },
        { id: "majhi:always" },
        { id: "majhi:reads" },
        { id: "no" },
      ],
    });
    // Answered after a restart, from what the card itself keeps.
    const restarted = t.restart();
    restarted.recover();
    restarted.answer(undefined, "CAP-1", "perm:4:1", "majhi:task");
    // Another tool on the same connection goes ahead without a card.
    expect(await restarted.ask(t.held("CAP-1"), t.ask("mcp__acme-obs__scale_service"), signal)).toBe("once");
    // A destructive one still asks, and so does the same write in another task.
    expect(await restarted.ask(t.held("CAP-1"), t.ask("mcp__acme-obs__delete_service"), signal)).toBe("no");
    expect(await restarted.ask(t.held("CAP-2"), t.ask("mcp__acme-obs__scale_service"), signal)).toBe("no");
  });
});

describe("permission recovery", () => {
  it("preserves task and captain cards across replacement and restart", async () => {
    const t = flow();
    await t.permissions.ask(t.runOf("CAP-1"), t.shell("git push origin main"), signal);
    void t.permissions.ask(t.runOf("ACM-8", { runId: 5 }), t.shell("git push origin main"), signal);
    await tick();
    const restarted = t.restart();
    restarted.recover();
    restarted.wakeAfterRestart();
    expect(t.items.get("perm:4:1")).toMatchObject({ state: "pending" });
    expect(t.items.get("perm:5:1")).toMatchObject({ state: "pending" });
    expect(t.woken).toEqual([]);
    restarted.answer(undefined, "CAP-1", "perm:4:1", "once");
    expect(await restarted.ask(t.runOf("CAP-1", { runId: 6 }), t.shell("git push origin main"), signal)).toBe(
      "once",
    );
  });
});
