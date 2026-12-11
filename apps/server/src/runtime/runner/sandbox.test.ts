import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { driveRoots, hiddenFolders, type NativeRunnerInput, packageRoot, toolFolders } from "./sandbox.ts";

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
