import { join } from "node:path";
import { expect, it } from "vitest";
import { Store } from "../../platform/store/index.ts";
import { tempDir } from "../../testing/fixtures.ts";
import { flow } from "./permission-flow.fixture.ts";

it("replays a request and restart without losing approval, broadening it or executing it twice", async () => {
  const temp = await tempDir();
  let store = new Store(join(temp.dir, "test.db"));
  try {
    store.raw
      .prepare(
        "INSERT INTO tasks (id,title,brief,kind,org,status,folder,team,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        "CAP-1",
        "Captain",
        "Captain lane",
        "chat",
        "acme",
        "running",
        "/tasks/CAP-1",
        '["acme-claude"]',
        "2026-10-04",
        "2026-10-04",
      );
    const t = flow(undefined, {
      grantOnce: (...args) => store.permissions.grantOnce(...args),
      takeOnce: (...args) => store.permissions.takeOnce(...args),
    });
    const signal = new AbortController().signal;
    const run = (task: string, extra: object = {}) => Object.assign(t.held(task), extra);
    const ask = (target: string) =>
      t.ask("mcp__acme-obs__restart_service", { input: { target, version: "1.2.3" } });
    expect(await t.permissions.ask(run("CAP-1"), ask("staging"), signal)).toBe("no");
    const resumed = t.restart();
    resumed.recover();
    expect(await resumed.ask(run("CAP-1", { runId: 5 }), ask("staging"), signal)).toBe("no");
    expect([...t.items.values()].filter((i) => i.type === "permission")).toHaveLength(1);
    resumed.answer(undefined, "CAP-1", "perm:4:1", "once");
    store.close();
    store = new Store(join(temp.dir, "test.db"));
    const twice = t.restart();
    twice.recover();
    expect(await twice.ask(run("CAP-1", { runId: 6 }), ask("production"), signal)).toBe("no");
    const otherAgent = run("CAP-1", { runId: 7, agent: "acme-other" });
    const otherAsk = twice.ask(otherAgent, ask("staging"), signal);
    await new Promise((r) => setTimeout(r, 0));
    expect(otherAgent.pending.size).toBe(1);
    twice.cancelAll(otherAgent);
    expect(await otherAsk).toBeUndefined();
    expect(await twice.ask(run("CAP-2", { runId: 8 }), ask("staging"), signal)).toBe("no");
    expect(await twice.ask(run("CAP-1", { runId: 9 }), ask("staging"), signal)).toBe("once");
    expect(await twice.ask(run("CAP-1", { runId: 10 }), ask("staging"), signal)).toBe("no");
    expect(t.launched.ran).toEqual([]);
    // Argument values are not persisted as part of the approval grant.
    expect(store.raw.prepare("SELECT * FROM permission_grants").all()).toEqual([]);
    store.permissions.grantOnce("CAP-1", "acme-claude", "expired", 1, 0);
    expect(store.permissions.takeOnce("CAP-1", "acme-claude", "expired", 2)).toBe(false);
  } finally {
    store.close();
    await temp.cleanup();
  }
});
