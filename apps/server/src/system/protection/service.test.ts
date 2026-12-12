import { describe, expect, it } from "vitest";
import { ClientProtection, type HelperRun } from "./service.ts";

function fakeHelper(state: { running: boolean; turnOn?: string }) {
  const calls: string[][] = [];
  const run: HelperRun = async (args) => {
    calls.push(args);
    if (args[1] === "status") {
      return {
        code: 0,
        stdout: JSON.stringify({ installed: state.running, running: state.running, workspaces: [] }),
      };
    }
    if (args[1] === "on") {
      const answer = state.turnOn ?? "on";
      if (answer === "on") state.running = true;
      return { code: answer === "on" ? 0 : 1, stdout: JSON.stringify({ state: answer }) };
    }
    return { code: state.running ? 0 : 78, stdout: "{}" };
  };
  return { run, calls };
}

const make = (run: HelperRun) =>
  new ClientProtection({ helper: "C:\\majhi\\majhi-host.exe", applies: true, port: () => 7070, run });

describe("client protection", () => {
  it("never lets a client run start while the service is off", async () => {
    const helper = fakeHelper({ running: false });
    const protection = make(helper.run);
    await expect(protection.ready("acme")).rejects.toThrow(/Client protection is off/);
    expect((await protection.status()).waiting).toEqual(["acme"]);
  });

  it("lets runs start once the owner says yes, and sets up the waiting workspaces", async () => {
    const helper = fakeHelper({ running: false });
    const protection = make(helper.run);
    await protection.workspaceAdded("globex");
    expect(await protection.turnOn()).toEqual({ state: "on" });
    await expect(protection.ready("globex")).resolves.toBeUndefined();
    expect(helper.calls).toContainEqual(["protection", "ensure", "--workspace", "globex", "--port", "7070"]);
    expect((await protection.status()).waiting).toEqual([]);
  });

  it("keeps runs refused when the owner says no", async () => {
    const helper = fakeHelper({ running: false, turnOn: "declined" });
    const protection = make(helper.run);
    expect((await protection.turnOn()).state).toBe("declined");
    await expect(protection.ready("acme")).rejects.toThrow(/did not start/);
  });

  it("treats a helper that answers nonsense as off", async () => {
    const protection = make(async () => ({ code: 0, stdout: "not json" }));
    await expect(protection.ready("acme")).rejects.toThrow(/Client protection is off/);
  });

  it("refuses client runs where it cannot protect them", async () => {
    const protection = new ClientProtection({ helper: undefined, applies: true, port: () => undefined });
    expect((await protection.status()).supported).toBe(false);
    await expect(protection.ready("acme")).rejects.toThrow(/host helper/);
  });
});
