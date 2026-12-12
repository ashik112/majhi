import { describe, expect, it } from "vitest";
import { ROOM_SERVER_NAME, TASKS_SERVER_NAME } from "./access.ts";
import { fullTaskTools, gateTools } from "./gating.ts";

describe("who gets majhi-tasks", () => {
  const ctx = {
    boss: "captain",
    teamSize: 1,
    soloLead: false,
    containersOn: false,
    serena: false,
    hasWorktrees: false,
  };
  const builder = { id: "acme-dev", role: "Builder" as const, scope: "acme", tools: [] as string[] };
  const lead = { ...builder, id: "acme-lead", role: "Lead" as const };

  it("gives every agent of a task the server, for its status lines", () => {
    expect(gateTools(builder, ctx)).toContain(TASKS_SERVER_NAME);
    expect(gateTools(lead, ctx)).toContain(TASKS_SERVER_NAME);
  });

  it("gives a builder only its status lines, and leads, ops agents or a listing agent every task tool", () => {
    expect(fullTaskTools(builder, {})).toBe(false);
    expect(fullTaskTools(lead, {})).toBe(true);
    expect(fullTaskTools(builder, { opsTask: true })).toBe(true);
    expect(fullTaskTools({ ...builder, tools: [TASKS_SERVER_NAME] }, {})).toBe(true);
  });

  it("keeps a builder in a chat without it, and the captain always", () => {
    expect(gateTools(builder, { ...ctx, chat: true })).not.toContain(TASKS_SERVER_NAME);
    expect(gateTools(lead, { ...ctx, chat: true })).toContain(TASKS_SERVER_NAME);
    expect(gateTools({ ...lead, id: "captain" }, ctx)).not.toContain(TASKS_SERVER_NAME);
  });

  it("gives every agent of an incident the tools its TASK.md names: ask, add_repo and the cause", () => {
    const tools = gateTools(builder, { ...ctx, incident: true });
    expect(tools).toContain(TASKS_SERVER_NAME);
    expect(tools).toContain(ROOM_SERVER_NAME);
    expect(fullTaskTools(builder, { incident: true })).toBe(true);
  });

  it("lets an agent turn it off", () => {
    expect(gateTools({ ...builder, tools: [`-${TASKS_SERVER_NAME}`] }, ctx)).not.toContain(TASKS_SERVER_NAME);
  });
});
