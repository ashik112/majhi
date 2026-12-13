import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { collect, KILL_GRACE_MS } from "./exec.ts";

describe("waiting on a probe process", () => {
  it("ends after its time limit even when the kill does not close the output", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: ["pipe", "pipe", "pipe"] });
    const started = Date.now();
    try {
      // The kill reaches nothing, as when the CLI started a process of its own that holds the output.
      const result = await collect(child, () => undefined, "acme-cli", 200);
      expect(result).toMatchObject({ code: null, error: "Timed out after 0s" });
      expect(Date.now() - started).toBeLessThan(200 + KILL_GRACE_MS + 2_000);
    } finally {
      child.kill();
    }
  }, 15_000);
});
