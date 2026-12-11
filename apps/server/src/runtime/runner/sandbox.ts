import { readFile, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { type RuntimeOptions, type Spawner, sandboxSpawner, tools } from "@majhi/acp";
import type { ToolId } from "@majhi/shared";
import { resolvePath } from "../../platform/config/load.ts";
import type { ConfigService } from "../../platform/config/service.ts";

/**
 * Folders and commands for the native runner (MAJHI_RUNNER=sandbox, docs/briefs/native-runtime.md). A sandboxed
 * run reads everything it is not denied, so what a runner container never sees is hidden here: the owner's home,
 * the workspace roots, the tasks folder, the registered projects and the other drives. The agent tools are let
 * back in: Node and the adapters, wherever PATH finds them.
 */

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** Where Linux and macOS mount other drives. On WSL, where Windows drives are (`[automount] root`). */
export async function driveRoots(
  platform: NodeJS.Platform,
  read: (path: string) => Promise<string> = (p) => readFile(p, "utf8"),
): Promise<string[]> {
  if (platform === "darwin") return ["/Volumes"];
  if (platform !== "linux") return [];
  const roots = ["/mnt", "/media", "/run/media"];
  const conf = await read("/etc/wsl.conf").catch(() => "");
  let section = "";
  for (const raw of conf.split(/\r?\n/)) {
    const line = raw.replace(/[#;].*$/, "").trim();
    const header = /^\[(.+)\]$/.exec(line);
    if (header?.[1] !== undefined) section = header[1].trim().toLowerCase();
    const root = /^root\s*=\s*(.+)$/i.exec(line)?.[1]?.trim();
    if (section === "automount" && root !== undefined && isAbsolute(root))
      roots.push(root.replace(/\/+$/, "") || "/");
  }
  return roots;
}

/** The installed package a file is part of: the folder right under `node_modules` (or `node_modules/@scope`). */
export function packageRoot(file: string): string | undefined {
  let dir = dirname(file);
  while (dirname(dir) !== dir) {
    const parent = dirname(dir);
    if (basename(parent) === "node_modules") return dir;
    if (basename(parent).startsWith("@") && basename(dirname(parent)) === "node_modules") return dir;
    dir = parent;
  }
  return undefined;
}

/** Where `command` is on PATH, as written there. */
async function which(command: string, path: string): Promise<string | undefined> {
  if (isAbsolute(command)) return (await exists(command)) ? command : undefined;
  for (const dir of path.split(delimiter)) {
    if (dir === "" || !isAbsolute(dir)) continue;
    const candidate = join(dir, command);
    if (await exists(candidate)) return candidate;
  }
  return undefined;
}

/**
 * The folders a run must read to start `commands`: each one's folder on PATH, and the package or folder it
 * really is in. A command PATH does not find adds nothing; starting it then fails as it would anyway.
 */
export async function toolFolders(commands: string[], path: string): Promise<string[]> {
  const folders: string[] = [];
  for (const command of commands) {
    const found = await which(command, path);
    if (found === undefined) continue;
    const real = await realpath(found).catch(() => found);
    folders.push(dirname(found), packageRoot(real) ?? dirname(real));
  }
  return [...new Set(folders)];
}

/** The commands a run starts: each tool's adapter (or its replacement) and the Node they run on. */
export function agentCommands(adapters: RuntimeOptions["adapters"]): string[] {
  const ids = Object.keys(tools) as ToolId[];
  return [...ids.map((id) => adapters?.[id]?.command ?? tools[id].adapter.command), "node"];
}

export interface NativeRunnerInput {
  majhiHome: string;
  hostHome: string;
  secretsKeyFile: string;
  runtime: RuntimeOptions;
  config: Pick<ConfigService, "load" | "sections">;
  /** Extra folders to hide and to let back in (MAJHI_SANDBOX_HIDE, MAJHI_SANDBOX_READ). */
  hide: string[];
  read: string[];
  /** Where majhi answers on loopback, once it listens. */
  server: () => { host: string; port: number } | undefined;
}

/** The folders a run may not read, but for its own mounts. Read again for each run. */
export async function hiddenFolders(
  input: NativeRunnerInput,
  platform = process.platform,
): Promise<string[]> {
  const hidden = [input.hostHome, ...input.hide, ...(await driveRoots(platform))];
  const loaded = await input.config.load();
  if (loaded.state.status === "loaded") {
    hidden.push(...loaded.state.config.workspaces, loaded.state.config.tasksDir);
    const sections = await input.config.sections().catch(() => undefined);
    for (const p of Object.values(sections?.projects ?? {})) hidden.push(resolvePath(p.path, input.hostHome));
  }
  const present = await Promise.all(hidden.map(async (p) => ((await exists(p)) ? resolve(p) : undefined)));
  return [...new Set(present.filter((p) => p !== undefined))];
}

export function nativeSpawner(input: NativeRunnerInput): Spawner {
  return sandboxSpawner({
    majhiHome: input.majhiHome,
    protectedPaths: [input.secretsKeyFile],
    hidden: () => hiddenFolders(input),
    readable: async () => [
      ...(await toolFolders(agentCommands(input.runtime.adapters), input.runtime.base.PATH)),
      ...input.read,
    ],
    server: input.server,
  });
}
