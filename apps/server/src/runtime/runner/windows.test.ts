import { type Spawned, type Spawner, type SpawnRequest, sandboxRunArgs } from "@majhi/acp";
import type { PcAccess } from "@majhi/shared";
import { describe, expect, it } from "vitest";
import { type NativeRunnerInput, windowsNativeSpawner } from "./sandbox.ts";

const req = (task?: string): SpawnRequest => ({
  command: { command: "claude-agent-acp", args: [] },
  env: { PATH: "C:\\Windows" },
  cwd: "C:\\Users\\owner\\majhi-tasks\\ACM-1",
  ...(task === undefined ? {} : { task }),
});

function input(workspaces: Record<string, { org: string; access: PcAccess }>): NativeRunnerInput {
  return {
    majhiHome: "C:\\Users\\owner\\.majhi",
    hostHome: "C:\\Users\\owner",
    secretsKeyFile: "C:\\Users\\owner\\.config\\majhi\\secrets.key",
    runtime: { base: { PATH: "" } },
    config: { load: async () => ({}) as never, sections: async () => ({}) as never },
    hide: [],
    read: [],
    codexGate: [],
    server: () => ({ host: "127.0.0.1", port: 7070 }),
    workspace: async (r) => (r.task === undefined ? undefined : workspaces[r.task]),
  };
}

describe("windows runs", () => {
  const started: string[] = [];
  const local: Spawner = async (r) => {
    started.push(r.task ?? "none");
    return {} as Spawned;
  };
  const broken = {
    helper: "C:\\majhi\\majhi-host.exe",
    ready: async () => Promise.reject(new Error("Client protection stopped")),
    on: async () => true,
  };

  it("starts a full-access workspace's run as the owner", async () => {
    const spawn = windowsNativeSpawner(input({ "PRV-1": { org: "private", access: "full" } }), broken, local);
    await spawn(req("PRV-1"));
    expect(started).toContain("PRV-1");
  });

  it("starts client runs as the owner while protection is off: it is opt-in", async () => {
    const off = { ...broken, on: async () => false };
    await windowsNativeSpawner(
      input({ "ACM-1": { org: "acme", access: "sandboxed" } }),
      off,
      local,
    )(req("ACM-1"));
    const noHelper = { helper: undefined, ready: async () => undefined, on: async () => true };
    await windowsNativeSpawner(
      input({ "ACM-2": { org: "acme", access: "sandboxed" } }),
      noHelper,
      local,
    )(req("ACM-2"));
    expect(started).toEqual(expect.arrayContaining(["ACM-1", "ACM-2"]));
  });

  it("once protection is on, never starts a client run as the owner when it does not work", async () => {
    const spawn = windowsNativeSpawner(
      input({ "ACM-3": { org: "acme", access: "sandboxed" } }),
      broken,
      local,
    );
    await expect(spawn(req("ACM-3"))).rejects.toThrow(/stopped/);
    // A run whose workspace majhi cannot tell is a client run too.
    await expect(spawn(req())).rejects.toThrow();
    expect(started).not.toContain("ACM-3");
    expect(started).not.toContain("none");
  });

  it("builds sandbox-run's arguments with the run after --", () => {
    expect(
      sandboxRunArgs({
        workspace: "acme",
        cwd: "D:\\acme\\ACM-1",
        write: ["D:\\acme\\ACM-1"],
        read: ["D:\\acme\\repo\\.git\\hooks"],
        tools: ["C:\\Program Files\\nodejs"],
        port: 7070,
        command: ["claude-agent-acp", "--", "--flag"],
      }),
    ).toEqual([
      "sandbox-run",
      "--workspace",
      "acme",
      "--cwd",
      "D:\\acme\\ACM-1",
      "--write",
      "D:\\acme\\ACM-1",
      "--read",
      "D:\\acme\\repo\\.git\\hooks",
      "--tool",
      "C:\\Program Files\\nodejs",
      "--port",
      "7070",
      "--",
      "claude-agent-acp",
      "--",
      "--flag",
    ]);
  });
});
