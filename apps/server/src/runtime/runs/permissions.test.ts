import { describe, expect, it } from "vitest";
import { isCliBackgroundWork } from "./permissions.ts";

const options = [{ id: "allow", name: "Allow", kind: "allow_once" as const }];

/**
 * The CLI's own background shell and Monitor are refused: majhi cannot see that work, nothing wakes the agent
 * when it ends, and the step then looks finished or stalled.
 */
describe("the CLI's own background work", () => {
  it("is a shell run in the background, or the Monitor tool", () => {
    expect(
      isCliBackgroundWork({
        title: "docker run --rm acme-app:test",
        kind: "execute",
        input: { command: "docker run --rm acme-app:test", run_in_background: true },
        options,
      }),
    ).toBe(true);
    expect(isCliBackgroundWork({ title: "Monitor", input: { task: "b1" }, options })).toBe(true);
  });

  it("is not a shell run in the foreground, or majhi's own process tool", () => {
    expect(
      isCliBackgroundWork({
        title: "pnpm test",
        kind: "execute",
        input: { command: "pnpm test", run_in_background: false },
        options,
      }),
    ).toBe(false);
    expect(
      isCliBackgroundWork({
        title: "mcp__majhi-processes__start",
        input: { command: "pnpm test", wait: true },
        options,
      }),
    ).toBe(false);
  });
});
