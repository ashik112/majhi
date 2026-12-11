import type { OwnerDecision } from "@majhi/shared";
import { describe, expect, it } from "vitest";
import { fitDecision } from "./build.ts";

/**
 * Needs you is one list checked as a whole. An agent's card with a sentence over the limit once failed the whole
 * list: Needs you showed nothing and the top bar said 0 while dozens of cards waited.
 */
const decision = (over: Partial<OwnerDecision>): OwnerDecision => ({
  id: "room:ACM-1:i1",
  kind: "approval",
  task: "ACM-1",
  title: "Add project acme-api",
  options: [{ id: "approve", label: "Approve", primary: true, effect: "approve" }],
  at: "2026-12-11T09:00:00.000Z",
  link: { kind: "task", id: "ACM-1", item: "i1" },
  ...over,
});

describe("a decision as the list sends it", () => {
  it("fits long text to its limits and gives an empty title words", () => {
    const [fitted] = fitDecision(
      decision({ title: " ", sentence: "x".repeat(2000), blocked: "y".repeat(400) }),
    );
    expect(fitted?.title).toBe("Needs your answer");
    expect(fitted?.sentence).toHaveLength(500);
    expect(fitted?.sentence?.endsWith("...")).toBe(true);
    expect(fitted?.blocked).toHaveLength(300);
  });

  it("leaves out only the one decision that cannot be sent, never the list", () => {
    const bad = decision({ id: "" });
    const good = decision({ id: "room:ACM-1:i2" });
    expect([bad, good].flatMap(fitDecision).map((d) => d.id)).toEqual(["room:ACM-1:i2"]);
  });
});
