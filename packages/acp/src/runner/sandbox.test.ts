import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SpawnRequest } from "../spawn.ts";
import { MountRefused } from "./docker.ts";
import {
  allowPublicHost,
  baseConfig,
  runLine,
  runPolicy,
  type SandboxRunnerConfig,
  sandboxSpawner,
} from "./sandbox.ts";

let root: string;
let home: string;
let majhiHome: string;
let work: string;
let cfg: SandboxRunnerConfig;

const accountFolder = (id: string) => join(majhiHome, "accounts", id);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "majhi-sandbox-"));
  home = join(root, "Users", "owner");
  majhiHome = join(home, ".majhi");
  work = join(home, "Work");
  await mkdir(accountFolder("claude-acme"), { recursive: true });
  await mkdir(join(work, ".majhi", "ACM-1"), { recursive: true });
  const git = join(work, "api", ".git");
  for (const dir of [
    "hooks",
    "objects",
    "logs",
    "worktrees/ACM-1",
    "worktrees/OTHER",
    "refs/heads/task",
    "refs/remotes",
    "refs/tags",
  ]) {
    await mkdir(join(git, dir), { recursive: true });
  }
  await writeFile(join(git, "config"), "[core]\n");
  await writeFile(join(git, "HEAD"), "ref: refs/heads/main\n");
  await mkdir(join(root, "keys"), { recursive: true });
  await writeFile(join(root, "keys", "secrets.key"), "AGE-SECRET-KEY-1TEST\n");
  cfg = {
    majhiHome,
    protectedPaths: [join(root, "keys", "secrets.key")],
    hidden: [home, join(root, "Clients")],
    readable: [join(home, ".local", "bin")],
  };
});
afterEach(() => rm(root, { recursive: true, force: true }));

/** A task run's request, with the repo mounts `repoMounts` and `guardMounts` give an agent. */
function request(extra: Partial<SpawnRequest> = {}): SpawnRequest {
  const git = join(work, "api", ".git");
  return {
    command: { command: "claude-agent-acp", args: [] },
    env: { PATH: "/usr/bin", HOME: accountFolder("claude-acme") },
    cwd: join(work, ".majhi", "ACM-1"),
    account: { tool: "claude", home: accountFolder("claude-acme") },
    accountFolder: true,
    mounts: [
      { path: git },
      { path: join(git, "config"), readOnly: true },
      { path: join(git, "hooks"), readOnly: true },
      { path: join(git, "worktrees"), readOnly: true },
      { path: join(git, "worktrees", "ACM-1") },
      { path: join(git, "refs", "heads"), readOnly: true },
      { path: join(git, "refs", "heads", "task") },
      { path: join(git, "refs", "remotes"), readOnly: true },
      { path: join(git, "refs", "tags"), readOnly: true },
    ],
    ...extra,
  };
}

describe("native run policy", () => {
  it("writes only the task folder, the account home and the repo's own parts; config, hooks, other worktrees and other refs stay read-only", () => {
    const git = join(work, "api", ".git");
    const { allowWrite, denyWrite, allowRead } = runPolicy(request(), cfg).filesystem;
    expect(allowWrite.sort()).toEqual(
      [
        join(work, ".majhi", "ACM-1"),
        accountFolder("claude-acme"),
        join(git, "HEAD"),
        join(git, "logs"),
        join(git, "objects"),
        join(git, "worktrees", "ACM-1"),
        join(git, "refs", "heads", "task"),
      ].sort(),
    );
    // Read-only pieces hold nothing writable: a write denial always wins in sandbox-runtime, and on
    // Linux a read-only path is bound over what is inside it.
    const readOnly = [
      join(git, "config"),
      join(git, "hooks"),
      join(git, "worktrees", "OTHER"),
      join(git, "refs", "remotes"),
      join(git, "refs", "tags"),
    ].sort();
    expect(denyWrite.sort()).toEqual(readOnly);
    expect(allowRead.filter((p) => p.startsWith(git)).sort()).toEqual(readOnly);
    for (const path of [git, join(git, "worktrees"), join(git, "refs"), join(git, "refs", "heads")]) {
      expect(allowWrite).not.toContain(path);
      expect(allowRead).not.toContain(path);
    }
  });

  it("grants a mount itself inside another of its kind, so a hidden folder between them does not hide it", () => {
    // A probe whose scratch folder holds the owner's home, which holds the account folder.
    const probe = request({ cwd: root, scratch: true, mounts: [] });
    const { allowWrite, denyRead } = runPolicy(probe, cfg).filesystem;
    expect(allowWrite).toEqual(expect.arrayContaining([root, accountFolder("claude-acme")]));
    expect(denyRead).toContain(home);
  });

  it("hides the owner's home, the workspace roots, majhi's folder and the key, and lets back in only the run's mounts and the tool folders", () => {
    const { denyRead, allowRead } = runPolicy(request(), cfg).filesystem;
    expect(denyRead).toEqual(
      expect.arrayContaining([home, join(root, "Clients"), majhiHome, join(root, "keys", "secrets.key")]),
    );
    expect(allowRead).toContain(join(home, ".local", "bin"));
    // Nothing that holds or sits inside majhi's folder, but the run's own account folder.
    for (const path of allowRead) {
      if (path === accountFolder("claude-acme")) continue;
      expect(path.startsWith(majhiHome)).toBe(false);
      expect(majhiHome.startsWith(`${path}/`) || majhiHome.startsWith(`${path}\\`)).toBe(false);
    }
  });

  it("refuses the mounts a container refuses, like majhi's own folder", () => {
    expect(() => runPolicy(request({ mounts: [{ path: majhiHome, readOnly: true }] }), cfg)).toThrow(
      MountRefused,
    );
    expect(() => runPolicy(request({ mounts: [{ path: join(root, "keys") }] }), cfg)).toThrow(MountRefused);
  });

  it("refuses a tool folder that holds majhi's files", () => {
    expect(() => runPolicy(request(), { ...cfg, readable: [home] })).toThrow(MountRefused);
  });

  it("refuses a mount shown at another path, which only a container can do", () => {
    const skills = join(majhiHome, "tools", "acme");
    expect(() =>
      runPolicy(
        request({
          mounts: [
            { path: skills, readOnly: true, target: join(work, ".majhi", "ACM-1", ".claude", "skills") },
          ],
        }),
        cfg,
      ),
    ).toThrow(MountRefused);
  });

  it("leaves a run that must have no network to a runner container", () => {
    expect(() => runPolicy(request({ isolated: true }), cfg)).toThrow(MountRefused);
  });

  it("reaches majhi's one port and public hosts, never a private, local or own address", async () => {
    const base = baseConfig({ host: "127.0.0.1", port: 7070 }).network;
    expect(base.allowedDomains).toEqual(["127.0.0.1:7070"]);
    expect(base.deniedResolvedAddresses).toEqual(expect.arrayContaining(["10.0.0.0/8", "192.168.0.0/16"]));
    // An empty list would turn the network off for every run.
    expect(baseConfig(undefined).network.allowedDomains).toEqual(["majhi.invalid"]);
    const ask = allowPublicHost(["203.0.113.7"]);
    for (const host of ["api.anthropic.com", "93.184.215.14", "[2606:4700::1]"]) {
      expect(await ask({ host }), host).toBe(true);
    }
    for (const host of [
      "127.0.0.1",
      "localhost",
      "api.LOCALHOST.",
      "0.0.0.0",
      "[::1]",
      "::ffff:127.0.0.1",
      "169.254.169.254",
      "10.1.2.3",
      "172.20.0.1",
      "192.168.1.1",
      "100.100.1.1",
      "fd00::1",
      "fe80::1%eth0",
      "203.0.113.7",
    ]) {
      expect(await ask({ host }), host).toBe(false);
    }
  });
});

describe("native spawner", () => {
  it.skipIf(process.platform === "win32")(
    "sets the sandbox up once and passes each run its own policy",
    async () => {
      const calls: { init: number; configs: unknown[]; lines: string[]; asks: boolean[] } = {
        init: 0,
        configs: [],
        lines: [],
        asks: [],
      };
      const spawnerCfg = {
        ...cfg,
        hidden: async () => cfg.hidden,
        readable: async () => cfg.readable,
        server: () => ({ host: "127.0.0.1", port: 7070 }),
      };
      const spawner = sandboxSpawner(spawnerCfg, {
        initialize: async (_config, ask) => {
          calls.init += 1;
          calls.asks.push((await ask?.({ host: "api.anthropic.com" })) === true);
        },
        wrapWithSandbox: async (line, _shell, custom) => {
          calls.lines.push(line);
          calls.configs.push(custom);
          return "true";
        },
      });
      const req = request({ command: { command: "node", args: ["adapter.js", "it's"] } });
      for (let i = 0; i < 2; i++) {
        const run = await spawner(req);
        await new Promise((r) => run.child.on("exit", r));
      }
      expect(calls.init).toBe(1);
      // A public host no list names is allowed, as in a runner container.
      expect(calls.asks).toEqual([true]);
      // Each run has a temp folder of its own, writable, as TMPDIR, and gone after it. The folder that holds
      // every run's is hidden: a run never reads another's.
      const policy = calls.configs[0] as { filesystem: { allowWrite: string[]; denyRead: string[] } };
      const tmp = policy.filesystem.allowWrite.find((p) => p.includes("majhi-runs-"));
      expect(tmp).toBeDefined();
      const parent = dirname(tmp ?? "");
      expect(policy.filesystem.denyRead).toContain(parent);
      expect(calls.lines[0]).toBe(runLine(["node", "adapter.js", "it's"], { host: "127.0.0.1" }, tmp ?? ""));
      expect(calls.lines[0]?.endsWith(` '127.0.0.1' '${tmp}' 'node' 'adapter.js' 'it'\\''s'`)).toBe(true);
      expect(calls.configs[0]).toEqual(
        runPolicy(
          { ...req, mounts: [...(req.mounts ?? []), { path: tmp ?? "" }] },
          { ...cfg, hidden: [...cfg.hidden, parent] },
        ),
      );
      expect(calls.configs[1]).not.toEqual(calls.configs[0]);
      await until(() => !existsSync(tmp ?? ""));
    },
  );

  it.skipIf(process.platform === "win32")(
    "gives a scratch run an empty folder of its own, never the machine's /tmp, and removes it after",
    async () => {
      const configs: { filesystem: { allowWrite: string[] } }[] = [];
      const spawner = sandboxSpawner(
        {
          ...cfg,
          hidden: async () => cfg.hidden,
          readable: async () => cfg.readable,
          server: () => undefined,
        },
        {
          initialize: async () => undefined,
          wrapWithSandbox: async (_line, _shell, custom) => {
            configs.push(custom as (typeof configs)[number]);
            return "true";
          },
        },
      );
      const run = await spawner(request({ cwd: "/tmp", scratch: true, mounts: [] }));
      expect(run.cwd).not.toBe("/tmp");
      expect(configs[0]?.filesystem.allowWrite).toContain(run.cwd);
      expect(configs[0]?.filesystem.allowWrite).not.toContain("/tmp");
      await new Promise((r) => run.child.on("exit", r));
      await until(() => !existsSync(run.cwd));
    },
  );
});

describe("native session home", () => {
  it.skipIf(process.platform === "win32")(
    "gives a session its own account folder as home, and never another account's",
    async () => {
      const configs: { filesystem: { allowWrite: string[] } }[] = [];
      const spawner = sandboxSpawner(
        {
          ...cfg,
          hidden: async () => cfg.hidden,
          readable: async () => cfg.readable,
          server: () => undefined,
        },
        {
          initialize: async () => undefined,
          wrapWithSandbox: async (_line, _shell, custom) => {
            configs.push(custom as (typeof configs)[number]);
            return "true";
          },
        },
      );
      const session = (id: string) =>
        request({ accountFolder: false, account: { tool: "claude", home: accountFolder(id) } });
      const run = await spawner(session("claude-acme"));
      await new Promise((r) => run.child.on("exit", r));
      expect(configs[0]?.filesystem.allowWrite).toContain(accountFolder("claude-acme"));
      // Not an account's folder: a session cannot name majhi's own folder, or anything else in it, as its home.
      await expect(
        spawner(request({ accountFolder: false, account: { tool: "claude", home: majhiHome } })),
      ).rejects.toThrow(MountRefused);
      await expect(
        spawner(
          request({ accountFolder: false, account: { tool: "claude", home: join(majhiHome, "agents") } }),
        ),
      ).rejects.toThrow(MountRefused);
    },
  );
});

async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(ok()).toBe(true);
}
