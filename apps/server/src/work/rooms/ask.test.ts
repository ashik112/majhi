import { roomDecisionId } from "@majhi/shared";
import { afterEach, describe, expect, it } from "vitest";
import { bossWorld } from "../../testing/boss.ts";
import { taskWorld, type World } from "../../testing/world.ts";

let w: World;
afterEach(async () => {
  await w?.cleanup();
});

const postAskCard = async (
  taskId: string,
  questions: Array<{
    id: string;
    question: string;
    options: Array<{ id: string; label: string }>;
    default?: string;
    freeText: boolean;
  }>,
  agent?: string,
) => {
  const coordinator = w.h.majhi.services.coordinator;
  const task = w.h.majhi.services.store.tasks.get(taskId);
  if (!task) throw new Error(`Task ${taskId} not found`);
  const actualAgent = agent || task.team[0];
  if (!actualAgent) throw new Error("No agent found");
  const card = await coordinator.postAskCard(taskId, actualAgent, questions);
  if (card.type !== "ask") throw new Error("Expected ask card");
  return card;
};

describe("room.answerAsk routing", () => {
  it("rejects answering twice on the same card", async () => {
    w = await taskWorld();
    const res = await w.h.cmd("tasks.create", {
      text: "ACM api",
      repos: [{ project: "acme-api" }],
      start: true,
    });
    const taskId = res.body.id;

    const card = await postAskCard(taskId, [
      {
        id: "q1",
        question: "Pick",
        options: [{ id: "opt", label: "Option" }],
        freeText: false,
      },
    ]);

    const first = await w.h.cmd("room.answerAsk", {
      task: taskId,
      item: card.id,
      answers: { q1: "opt" },
    });

    expect(first.status).toBe(200);

    const second = await w.h.cmd("room.answerAsk", {
      task: taskId,
      item: card.id,
      answers: { q1: "opt" },
    });

    expect(second.status).toBe(409);
  });

  it("leaves the card open when the answer cannot reach the agent, and it can be answered again", async () => {
    w = await taskWorld();
    const taskId = (
      await w.h.cmd("tasks.create", { text: "ACM api", repos: [{ project: "acme-api" }], start: true })
    ).body.id;
    const card = await postAskCard(taskId, [
      { id: "q1", question: "Pick", options: [{ id: "opt", label: "Option" }], freeText: false },
    ]);
    const tasks = w.h.majhi.services.tasks;
    const send = tasks.send.bind(tasks);
    tasks.send = async () => {
      throw new Error("the task cannot start");
    };
    const failed = await w.h.cmd("room.answerAsk", { task: taskId, item: card.id, answers: { q1: "opt" } });
    expect(failed.status).not.toBe(200);
    expect(w.h.majhi.services.room.get(taskId, card.id)).toMatchObject({ state: "pending" });

    tasks.send = send;
    const again = await w.h.cmd("room.answerAsk", { task: taskId, item: card.id, answers: { q1: "opt" } });
    expect(again.status).toBe(200);
    expect(w.h.majhi.services.room.get(taskId, card.id)).toMatchObject({ state: "answered" });
  });

  it("keeps a task the owner paused paused when the captain answers its question, and the card open for the owner", async () => {
    const b = await bossWorld({ real: false });
    w = b;
    const taskId = (
      await w.h.cmd("tasks.create", { text: "ACM api", repos: [{ project: "acme-api" }], start: true })
    ).body.id;
    const card = await postAskCard(taskId, [
      { id: "q1", question: "Pick", options: [{ id: "opt", label: "Option" }], freeText: false },
    ]);
    expect((await w.h.cmd("tasks.stop", { id: taskId })).status).toBe(200);

    // An answer held only in memory would be lost with a restart while the card said answered: refused instead.
    await expect(
      w.h.majhi.services.tasks.answerAsk(taskId, card.id, { q1: "opt" }, "boss"),
    ).rejects.toThrow();
    expect(w.h.majhi.services.store.tasks.get(taskId)?.status).toBe("paused");
    expect(w.h.majhi.services.room.get(taskId, card.id)).toMatchObject({ state: "pending" });
    // The owner's own answer resumes the task.
    expect(
      (await w.h.cmd("room.answerAsk", { task: taskId, item: card.id, answers: { q1: "opt" } })).status,
    ).toBe(200);
    expect(w.h.majhi.services.room.get(taskId, card.id)).toMatchObject({ state: "answered" });
  });

  it("holds the room's answer under the card's decision id, so Needs you and the room share one Undo", async () => {
    w = await taskWorld();
    const taskId = (
      await w.h.cmd("tasks.create", { text: "ACM api", repos: [{ project: "acme-api" }], start: true })
    ).body.id;
    const card = await postAskCard(taskId, [
      { id: "q1", question: "Pick", options: [{ id: "opt", label: "Option" }], freeText: false },
    ]);
    const held = await w.h.cmd("room.answerAsk", {
      task: taskId,
      item: card.id,
      answers: { q1: "opt" },
      holdMs: 15_000,
    });
    expect(held.status).toBe(200);
    const undo = await w.h.cmd("answers.cancelHeld", { key: roomDecisionId(taskId, card.id) });
    expect(undo.body).toEqual({ cancelled: true });
    expect(w.h.majhi.services.room.get(taskId, card.id)).toMatchObject({ state: "pending" });
  });
});
