import { expect, it } from "vitest";
import { type CheckContext, checkTools, type ToolCache } from "./checks.ts";

it("does not page for a slow CLI and retries it before the normal ten-minute cache expires", async () => {
  let time = 1000;
  let failure: string | undefined = "Timed out after 20s";
  let calls = 0;
  const cache: ToolCache = new Map();
  const ctx = {
    services: {
      accounts: { list: async () => [{ tool: "claude" }] },
      runtime: {
        toolInfos: () => [{ id: "claude", name: "Claude" }],
        cliVersion: async () => {
          calls++;
          if (failure) throw new Error(failure);
          return "1.0.0";
        },
      },
    },
    env: { install: "docker" },
    toolCache: cache,
    now: () => time,
  } as unknown as CheckContext;
  expect(await checkTools(ctx)).toMatchObject([
    { status: "warn", detail: expect.not.stringContaining("reinstall") },
  ]);
  time += 1000;
  await checkTools(ctx);
  expect(calls).toBe(1);
  time += 30_000;
  failure = undefined;
  expect(await checkTools(ctx)).toMatchObject([{ status: "pass" }]);
  expect(calls).toBe(2);
  cache.clear();
  failure = "CLI exited with code 1";
  expect(await checkTools(ctx)).toMatchObject([
    { status: "fail", detail: expect.stringContaining("reinstall") },
  ]);
});
