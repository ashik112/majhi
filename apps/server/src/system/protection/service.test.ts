import { describe, expect, it } from "vitest";
import { ClientProtection, type HelperRun } from "./service.ts";

function fakeHelper(state: {
  running: boolean;
  turnOn?: string;
  network?: string;
  filters?: boolean;
  /** Status answers that still report the first pass over the folders as running. */
  protecting?: number;
}) {
  const calls: string[][] = [];
  const run: HelperRun = async (args) => {
    calls.push(args);
    if (args[1] === "status") {
      if (state.protecting !== undefined && state.protecting > 0) state.protecting -= 1;
      return {
        code: 0,
        stdout: JSON.stringify({
          installed: state.running,
          running: state.running,
          workspaces: [],
          filters: state.running && state.filters !== false,
          ...(state.network === undefined ? {} : { network: state.network }),
          ...((state.protecting ?? 0) > 0 ? { protecting: true, percent: 40, eta: 30 } : {}),
        }),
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

  it("does not count a service whose network rules failed as on", async () => {
    const helper = fakeHelper({ running: true, network: "Windows did not take majhi's network rules" });
    const protection = make(helper.run);
    const status = await protection.status();
    expect(status.on).toBe(false);
    expect(status.problem).toMatch(/network rules/);
    await expect(protection.ready("acme")).rejects.toThrow(/Client protection is off/);
  });

  it("does not count a service without its network filters as on", async () => {
    const protection = make(fakeHelper({ running: true, filters: false }).run);
    expect((await protection.status()).on).toBe(false);
    await expect(protection.ready("acme")).rejects.toThrow(/Client protection is off/);
  });

  it("holds a client run until the first pass over the folders is done, and shows its progress", async () => {
    const helper = fakeHelper({ running: true, protecting: 4 });
    const slept: number[] = [];
    const protection = new ClientProtection({
      helper: "C:\\majhi\\majhi-host.exe",
      applies: true,
      port: () => 7070,
      run: helper.run,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    expect((await protection.status()).protecting).toEqual({ percent: 40, eta: 30 });
    await expect(protection.ready("acme")).resolves.toBeUndefined();
    expect(slept.length).toBeGreaterThan(0);
    expect((await protection.status()).protecting).toBeUndefined();
  });

  it("locks majhi's roots before a client run, and again only when they change", async () => {
    const helper = fakeHelper({ running: true });
    let lock = {
      roots: ["D:\\Work\\acme", "D:\\Work\\.majhi"],
      projects: [{ path: "D:\\Work\\acme\\api", workspace: "acme" }],
    };
    const protection = new ClientProtection({
      helper: "C:\\majhi\\majhi-host.exe",
      applies: true,
      port: () => 7070,
      run: helper.run,
      lock: async () => lock,
    });
    await protection.ready("acme");
    await protection.ready("acme");
    // The first run sets the workspace up, with the roots: nothing to lock again until they change.
    const sent = helper.calls.filter((c) => c[1] === "lock" || c[1] === "ensure");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual(
      expect.arrayContaining(["--root", "D:\\Work\\.majhi", "--project", "acme|D:\\Work\\acme\\api"]),
    );
    lock = { roots: ["D:\\Work\\acme"], projects: [] };
    await protection.ready("acme");
    expect(helper.calls.filter((c) => c[1] === "lock")).toHaveLength(1);
  });
});
