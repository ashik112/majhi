import type { RoomItem } from "@majhi/shared";
import { afterEach, describe, expect, it } from "vitest";
import { type BossWorld, bossWorld } from "../../testing/boss.ts";
import type { Harness } from "../../testing/harness.ts";

let w: BossWorld | undefined;
let extra: Harness | undefined;
afterEach(async () => {
  if (extra !== undefined) {
    await extra.majhi.services.runs.closeAll();
    await extra.majhi.close();
    extra = undefined;
  }
  await w?.cleanup();
  w = undefined;
});

/** Above the sandbox (it removes something outside the task), harmless (the folder is not there), and it prints. */
const LINE = "echo ok-$(printf %s done) && rm -rf /tmp/acme-no-such-folder-9f3a";

describe("the captain in a workspace lane never waits on a card", () => {
  it("keeps one card and lets the approved operation retry in its own next turn, once", async () => {
    w = await bossWorld({ real: false });
    const { h } = w;
    const { services } = h.majhi;
    expect((await h.cmd("authority.set", { org: "acme", level: "routine" })).status).toBe(200);
    expect((await h.cmd("autonomy.start", { until: null })).status).toBe(200);
    const lane = await services.autonomy.laneChat("acme");
    if (lane === undefined) throw new Error("no lane for Acme");

    // The captain's first turn asks to run the command, as its own shell would, and goes on.
    let executions = 0;
    let outcome: string | undefined = "not asked";
    h.runtime.onSession = (session) => {
      session.script = async (turn) => {
        if (executions > 0) return "end_turn";
        if (
          JSON.stringify(turn.blocks).includes("run the check") ||
          JSON.stringify(turn.blocks).includes("The owner allowed")
        ) {
          outcome = await turn.ask({
            title: LINE,
            kind: "execute",
            command: LINE,
            toolCallId: "t1",
            options: [
              { id: "allow", name: "Allow", kind: "allow_once" },
              { id: "reject", name: "Deny", kind: "reject_once" },
            ],
          });
          if (outcome === "allow") {
            executions++;
            turn.emit({ type: "text", messageId: `done:${executions}`, text: "ok-done" });
          }
        }
        return "end_turn";
      };
    };
    services.runs.notify(lane, "boss", "run the check");
    await w.until(() => outcome !== "not asked", "the captain's call to be answered");
    // Answered at once with the refusal; no prompt holds the run.
    expect(outcome).toBe("reject");

    const items = async (): Promise<RoomItem[]> => (await w?.items(lane)) ?? [];
    const card = (await items()).find((i) => i.type === "permission");
    expect(card).toMatchObject({ state: "pending" });
    // The card is the owner's to answer, and the captain cannot.
    expect(() => services.tasks.answerPermission(lane, card?.id ?? "", "allow", "boss")).toThrow(/owner/);

    // The owner clicks Allow: the command runs in the lane's own sandbox through the real process manager.
    expect((await h.cmd("room.permission", { task: lane, item: card?.id, option: "allow" })).status).toBe(
      200,
    );
    await w.until(() => executions === 1, "the approved operation to retry once");
    expect(services.processes.list(lane)).toHaveLength(0);
    expect((await items()).find((i) => i.type === "permission")).toMatchObject({
      state: "answered",
      chosen: "allow",
    });

    const heard = JSON.stringify(h.runtime.sessions.map((s) => s.prompts));
    expect(heard).toContain("The owner allowed");
    expect(heard).not.toContain("could not start it for you");
    expect((await h.cmd("room.permission", { task: lane, item: card?.id, option: "allow" })).status).toBe(
      409,
    );
    expect(executions).toBe(1);
  });

  it("closes an expired card on its own, instead of when the owner clicks it", async () => {
    w = await bossWorld({ real: false });
    const { h } = w;
    const { services } = h.majhi;
    expect((await h.cmd("authority.set", { org: "acme", level: "routine" })).status).toBe(200);
    expect((await h.cmd("autonomy.start", { until: null })).status).toBe(200);
    const lane = await services.autonomy.laneChat("acme");
    if (lane === undefined) throw new Error("no lane for Acme");
    let asked = false;
    h.runtime.onSession = (session) => {
      session.script = async (turn) => {
        if (!asked && JSON.stringify(turn.blocks).includes("run the check")) {
          asked = true;
          await turn.ask({
            title: LINE,
            kind: "execute",
            command: LINE,
            toolCallId: "t1",
            options: [
              { id: "allow", name: "Allow", kind: "allow_once" },
              { id: "reject", name: "Deny", kind: "reject_once" },
            ],
          });
        }
        return "end_turn";
      };
    };
    services.runs.notify(lane, "boss", "run the check");
    await w.until(
      async () => (await w?.items(lane))?.some((i) => i.type === "permission") === true,
      "the captain's card",
    );
    const card = (await w.items(lane)).find((i) => i.type === "permission");
    if (card?.type !== "permission" || card.resume === undefined) throw new Error("no captain card");
    expect(services.runs.promptOpen(card)).toBe(true);

    // A day later: the card's time is up.
    const { id: _id, task: _task, seq: _seq, at: _at, ...rest } = card;
    services.room.post(card.task, card.id, { ...rest, resume: { ...card.resume, expiresAt: 1 } });
    expect(services.runs.promptOpen(card)).toBe(false);
    await services.inbox.list();
    expect((await w.items(lane)).find((i) => i.id === card.id)).toMatchObject({ state: "cancelled" });
    expect(services.store.room.pendingOfType(lane, "permission")).toEqual([]);
  });

  it("closes an open card at start when majhi's rules no longer ask for it, and tells the captain", async () => {
    w = await bossWorld({ real: false });
    const { h } = w;
    const { services } = h.majhi;
    expect((await h.cmd("authority.set", { org: "acme", level: "routine" })).status).toBe(200);
    expect((await h.cmd("autonomy.start", { until: null })).status).toBe(200);
    const lane = await services.autonomy.laneChat("acme");
    if (lane === undefined) throw new Error("no lane for Acme");
    // Above Routine (it merges to main), within Full.
    const merge = "git fetch && git push origin HEAD:main";
    let asked = false;
    h.runtime.onSession = (session) => {
      session.script = async (turn) => {
        if (!asked && JSON.stringify(turn.blocks).includes("merge it")) {
          asked = true;
          await turn.ask({
            title: merge,
            kind: "execute",
            command: merge,
            toolCallId: "t1",
            options: [
              { id: "allow", name: "Allow", kind: "allow_once" },
              { id: "reject", name: "Deny", kind: "reject_once" },
            ],
          });
        }
        return "end_turn";
      };
    };
    services.runs.notify(lane, "boss", "merge it");
    await w.until(
      async () => (await w?.items(lane))?.some((i) => i.type === "permission") === true,
      "the captain's card",
    );
    const card = (await w.items(lane)).find((i) => i.type === "permission");
    expect(card).toMatchObject({ state: "pending", resume: { exec: true } });

    // The owner raises the level, and majhi starts again: the card is no longer the owner's to answer.
    expect((await h.cmd("authority.set", { org: "acme", level: "full" })).status).toBe(200);
    extra = h.restart();
    const restarted = extra;
    const itemsAfter = async (): Promise<RoomItem[]> =>
      (await restarted.cmd("room.items", { task: lane, limit: 500 })).body.items as RoomItem[];
    await w.until(
      async () => {
        const now = (await itemsAfter()).find((i) => i.id === card?.id);
        return now?.type === "permission" && now.state === "auto";
      },
      "the card to close by the new rules",
    );
    expect(restarted.majhi.services.store.room.pendingOfType(lane, "permission")).toEqual([]);
    await w.until(
      () => JSON.stringify(h.runtime.sessions.map((s) => s.prompts)).includes("no longer needs the owner"),
      "the captain to hear it",
    );
  });

  it("preserves the approval through a server restart and executes the authorized retry once", async () => {
    w = await bossWorld({ real: false });
    const { h } = w;
    const { services } = h.majhi;
    expect((await h.cmd("authority.set", { org: "acme", level: "routine" })).status).toBe(200);
    expect((await h.cmd("autonomy.start", { until: null })).status).toBe(200);
    const lane = await services.autonomy.laneChat("acme");
    if (lane === undefined) throw new Error("no lane for Acme");
    let executions = 0;
    let outcome: string | undefined = "not asked";
    h.runtime.onSession = (session) => {
      session.script = async (turn) => {
        if (executions > 0) return "end_turn";
        if (
          JSON.stringify(turn.blocks).includes("run the check") ||
          JSON.stringify(turn.blocks).includes("The owner allowed")
        ) {
          outcome = await turn.ask({
            title: LINE,
            kind: "execute",
            command: LINE,
            toolCallId: "t1",
            options: [
              { id: "allow", name: "Allow", kind: "allow_once" },
              { id: "reject", name: "Deny", kind: "reject_once" },
            ],
          });
          if (outcome === "allow") {
            executions++;
            turn.emit({ type: "text", messageId: `done:${executions}`, text: "ok-done" });
          }
        }
        return "end_turn";
      };
    };
    services.runs.notify(lane, "boss", "run the check");
    await w.until(() => outcome !== "not asked", "the captain's call to be answered");
    expect((await w.items(lane)).find((i) => i.type === "permission")).toMatchObject({ state: "pending" });

    // majhi dies with the card open: a second server opens the same home.
    extra = h.restart();
    const page = await extra.cmd("room.items", { task: lane, limit: 500 });
    const card = (page.body.items as RoomItem[]).find((i) => i.type === "permission");
    expect(card).toMatchObject({ state: "pending" });
    expect((await extra.cmd("room.permission", { task: lane, item: card?.id, option: "allow" })).status).toBe(
      200,
    );
    await w.until(() => executions === 1, "the owner-approved operation after restart");
    await extra.majhi.services.runs.idle();
    const after = await extra.cmd("room.items", { task: lane, limit: 500 });
    expect(
      (after.body.items as RoomItem[]).filter((i) => i.type === "permission" && i.state !== "auto"),
    ).toHaveLength(1);
    expect((after.body.items as RoomItem[]).find((i) => i.id === card?.id)).toMatchObject({
      state: "answered",
    });
  });
});
