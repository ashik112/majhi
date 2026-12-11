import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Spawner, SpawnRequest } from "@majhi/acp";
import { PRIVATE, pcAccess } from "@majhi/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  driveRoots,
  hiddenFolders,
  type NativeRunnerInput,
  nativeSpawner,
  packageRoot,
  toolFolders,
} from "./sandbox.ts";

describe("PC access per workspace", () => {
  const request = (extra: Partial<SpawnRequest>) =>
    ({ command: { command: "node", args: [] }, env: {}, cwd: "/tmp", ...extra }) as SpawnRequest;
  const pick = (access: NativeRunnerInput["access"]) => {
    const used: string[] = [];
    const mark =
      (name: string): Spawner =>
      async () => {
        used.push(name);
        return undefined as never;
      };
    const spawn = nativeSpawner({ access } as NativeRunnerInput, mark("full"), mark("sandboxed"));
    return { used, spawn };
  };

  it("runs a full-access workspace's task unsandboxed and every other run sandboxed", async () => {
    const { used, spawn } = pick(async (task) => (task === "PRV-1" ? "full" : "sandboxed"));
    await spawn(request({ task: "PRV-1" }));
    await spawn(request({ task: "ACM-1" }));
    // A probe or a login has no task; an isolated reader always needs the sandbox.
    await spawn(request({}));
    await spawn(request({ task: "PRV-1", isolated: true }));
    expect(used).toEqual(["full", "sandboxed", "sandboxed", "sandboxed"]);
  });

  it("starts every Codex session, full or sandboxed, through majhi's hook, and none when the hook cannot load", async () => {
    const envs: Record<string, string>[] = [];
    const keep: Spawner = async (req) => {
      envs.push(req.env);
      return undefined as never;
    };
    let gateWorks = true;
    const gate = async () => {
      if (!gateWorks) throw new Error("Codex loads majhi's safety hook as untrusted");
      return { CODEX_PATH: "/opt/majhi/codex/launcher.sh" };
    };
    const spawn = nativeSpawner(
      { access: async (task: string) => (task === "PRV-1" ? "full" : "sandboxed") } as NativeRunnerInput,
      keep,
      keep,
      gate,
    );
    const codex = { tool: "codex", home: "/h/ws", accountHome: "/h/acct" } as SpawnRequest["account"];
    await spawn(request({ task: "PRV-1", account: codex }));
    await spawn(request({ task: "ACM-1", account: codex }));
    // A sign-in or a probe uses the account's own folder: no session, so Codex there runs no tools.
    await spawn(request({ account: { tool: "codex", home: "/h/acct" } as SpawnRequest["account"] }));
    await spawn(request({ task: "ACM-1", account: { ...codex, tool: "claude" } as SpawnRequest["account"] }));
    expect(envs.map((e) => e.CODEX_PATH)).toEqual([
      "/opt/majhi/codex/launcher.sh",
      "/opt/majhi/codex/launcher.sh",
      undefined,
      undefined,
    ]);
    gateWorks = false;
    await expect(spawn(request({ task: "PRV-1", account: codex }))).rejects.toThrow(/untrusted/);
    expect(envs).toHaveLength(4);
  });

  it("gives Private full access and sandboxes clients, unless a workspace says otherwise", () => {
    expect(pcAccess(PRIVATE, undefined)).toBe("full");
    expect(pcAccess("acme", { name: "Acme" })).toBe("sandboxed");
    expect(pcAccess("acme", { name: "Acme", pc_access: "full" })).toBe("full");
    expect(pcAccess(PRIVATE, { name: "Private", pc_access: "sandboxed" })).toBe("sandboxed");
  });

  it("sandboxes when the workspace cannot be read, or no access rule is given", async () => {
    const broken = pick(async () => {
      throw new Error("config unreadable");
    });
    await broken.spawn(request({ task: "PRV-1" }));
    const none = pick(undefined);
    await none.spawn(request({ task: "PRV-1" }));
    expect([...broken.used, ...none.used]).toEqual(["sandboxed", "sandboxed"]);
  });
});

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "majhi-native-folders-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe("native runner folders", () => {
  it("hides other drives, and on WSL the Windows drives wherever they are mounted", async () => {
    expect(await driveRoots("darwin")).toEqual(["/Volumes"]);
    const wsl = "[boot]\nsystemd=true\n[automount]\nenabled = true\nroot = /windows/ # drives\n";
    expect(await driveRoots("linux", async () => wsl)).toEqual(["/mnt", "/media", "/run/media", "/windows"]);
    // A root in another section is not where drives are.
    expect(await driveRoots("linux", async () => "[other]\nroot=/x\n")).toEqual([
      "/mnt",
      "/media",
      "/run/media",
    ]);
  });

  it("hides the home, the roots, the tasks folder and the projects, read from majhi's settings", async () => {
    const home = join(root, "Users", "owner");
    const clients = join(root, "Clients");
    const project = join(root, "Northwind", "api");
    for (const dir of [home, clients, project, join(home, "tasks")]) await mkdir(dir, { recursive: true });
    const input = {
      hostHome: home,
      hide: [join(root, "Archive"), join(root, "missing")],
      config: {
        load: async () => ({
          state: { status: "loaded", config: { workspaces: [clients], tasksDir: join(home, "tasks") } },
        }),
        sections: async () => ({ projects: { api: { org: "northwind", path: project } } }),
      },
    } as unknown as NativeRunnerInput;
    await mkdir(join(root, "Archive"));
    const hidden = await hiddenFolders(input, "win32");
    expect(hidden).toEqual([home, join(root, "Archive"), clients, join(home, "tasks"), project]);
  });

  it("lets a run read the package an adapter on PATH really is, and the folder PATH finds it in", async () => {
    const pkg = join(root, "prefix", "lib", "node_modules", "@acme", "agent-acp");
    const bin = join(root, "prefix", "bin");
    await mkdir(join(pkg, "dist"), { recursive: true });
    await mkdir(bin, { recursive: true });
    await writeFile(join(pkg, "dist", "index.js"), "");
    expect(packageRoot(join(pkg, "dist", "index.js"))).toBe(pkg);
    expect(packageRoot(join(root, "bin", "tool"))).toBeUndefined();
    if (process.platform === "win32") return; // links need rights Windows does not give a test
    await symlink(join(pkg, "dist", "index.js"), join(bin, "agent-acp"));
    expect(await toolFolders(["agent-acp", "not-installed"], ["relative", bin].join(":"))).toEqual([
      bin,
      pkg,
    ]);
  });
});
