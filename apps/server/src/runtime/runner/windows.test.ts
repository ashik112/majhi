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
  const off = {
    helper: "C:\\majhi\\majhi-host.exe",
    ready: async () => Promise.reject(new Error("Client protection is off")),
  };

  it("starts a full-access workspace's run as the owner", async () => {
    const spawn = windowsNativeSpawner(input({ "PRV-1": { org: "private", access: "full" } }), off, local);
    await spawn(req("PRV-1"));
    expect(started).toContain("PRV-1");
  });

  it("never starts a client run unprotected", async () => {
    const spawn = windowsNativeSpawner(input({ "ACM-1": { org: "acme", access: "sandboxed" } }), off, local);
    await expect(spawn(req("ACM-1"))).rejects.toThrow(/protection is off/);
    // A run whose workspace majhi cannot tell is a client run too.
    await expect(spawn(req())).rejects.toThrow();
    // Without the host helper, client runs are refused as well.
    const noHelper = windowsNativeSpawner(
      input({ "ACM-1": { org: "acme", access: "sandboxed" } }),
      { helper: undefined, ready: async () => undefined },
      local,
    );
    await expect(noHelper(req("ACM-1"))).rejects.toThrow(/host helper/);
    expect(started).not.toContain("ACM-1");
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
