import { expect, it } from "vitest";
import { localRunnerReady } from "./setup.ts";

it("shares readiness checks, refuses a missing runner and recovers when its image returns", async () => {
  let calls = 0;
  let available = false;
  const ready = localRunnerReady("majhi-runner:dev", async () => {
    calls++;
    if (!available) throw new Error("No such image");
  });
  const failed = await Promise.allSettled([ready(), ready()]);
  expect(failed.every((r) => r.status === "rejected")).toBe(true);
  expect(calls).toBe(1);
  await expect(ready()).rejects.toThrow("Use Rebuild majhi on Health");
  available = true;
  await expect(ready()).resolves.toBeUndefined();
  available = false;
  await expect(ready()).rejects.toThrow("No agent was started");
});
