import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * What agents are told to call must exist. Every "majhi-<server> <tool> tool" in the texts agents read
 * names a tool that majhi's own servers define. Who gets which server is gating's (gating.test.ts).
 */
describe("tools named in agents' instructions", () => {
  const src = (path: string) => readFileSync(join(import.meta.dirname, "..", "..", path), "utf8");
  const texts = ["work/tasks/brief.ts", "messaging/chat/incidents.ts"].map(src).join("\n");
  const servers = src("work/rooms/mcp.ts") + src("knowledge/memory/mcp.ts") + src("integrations/connections/mcp.ts");
  const defined = new Set([...servers.matchAll(/\bname: "([a-z_]+)"/g)].map((m) => m[1]));

  it("names only tools that exist", () => {
    const named = [...texts.matchAll(/majhi-(?:tasks|room|memory|connections) ([a-z_]+) tool/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((n) => !defined.has(n))).toEqual([]);
  });

  it("never sends an agent to a tool only the owner or the captain has", () => {
    expect(texts).not.toMatch(/with the chat tool|majhi_incident_cause/);
  });
});
