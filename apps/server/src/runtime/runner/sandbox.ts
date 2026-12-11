import { readFile, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import {
  localSpawner,
  prepareCodexGate,
  type RuntimeOptions,
  type Spawner,
  sandboxSpawner,
  tools,
} from "@majhi/acp";
import type { PcAccess, ToolId } from "@majhi/shared";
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
  /** The folder with Codex's launcher and hook (MAJHI_CODEX_GATE), and `codex.js` when given (MAJHI_CODEX_JS). */
  codexGate: string;
  codexJs?: string | undefined;
  /** Where majhi answers on loopback, once it listens. */
  server: () => { host: string; port: number } | undefined;
  /**
   * How much of the computer a run of this task may use (`pcAccess` of its workspace). A run with no task (a probe,
   * a login, a usage read) is sandboxed. Absent: every run is sandboxed.
   */
  access?: (task: string) => Promise<PcAccess>;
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

/**
 * Node and `@openai/codex`'s `bin/codex.js`: the Codex codex-acp would start itself. `given` (MAJHI_CODEX_JS) wins;
 * otherwise it is the one codex-acp's own package resolves, found from the `codex-acp` on PATH.
 */
export async function codexBinary(
  path: string,
  adapter: string,
  given?: string,
): Promise<{ node: string; codexJs: string }> {
  const node = await which("node", path);
  if (node === undefined) throw new Error("Node is not on PATH, so Codex cannot start.");
  if (given !== undefined) return { node, codexJs: given };
  const found = await which(adapter, path);
  const root = found === undefined ? undefined : packageRoot(await realpath(found).catch(() => found));
  if (root === undefined) throw new Error(`Cannot find Codex beside ${adapter}: set MAJHI_CODEX_JS.`);
  return { node, codexJs: createRequire(join(root, "package.json")).resolve("@openai/codex/bin/codex.js") };
}

/**
 * A run of a workspace with full PC access starts as a plain child of majhi, with no sandbox: the owner chose this
 * for their own work and the root agent (DECISIONS 2026-12-11). Its environment is still built from scratch. Every
 * other run, and any run whose workspace cannot be read, is sandboxed.
 *
 * A Codex session, sandboxed or not, starts through majhi's launcher with its PreToolUse hook (`codexGate`, see
 * packages/acp/src/runner/codex-gate.ts): codex-acp starts Codex in full access, so the hook is what asks majhi.
 * When the hook cannot be made to load, the session does not start.
 */
export function nativeSpawner(
  input: NativeRunnerInput,
  local: Spawner = localSpawner,
  sandboxed: Spawner = sandboxedSpawner(input),
  codexGate: () => Promise<Record<string, string>> = codexGateOnce(input),
): Spawner {
  const access = input.access;
  return async (asked) => {
    const session = asked.account?.tool === "codex" && asked.account.accountHome !== undefined;
    const req = session ? { ...asked, env: { ...asked.env, ...(await codexGate()) } } : asked;
    const full =
      access !== undefined &&
      req.task !== undefined &&
      req.isolated !== true &&
      (await access(req.task).catch(() => "sandboxed" as const)) === "full";
    return full ? local(req) : sandboxed(req);
  };
}

/** Builds the gate's environment once per server; a failure is tried again by the next session. */
function codexGateOnce(input: NativeRunnerInput): () => Promise<Record<string, string>> {
  let gate: Promise<Record<string, string>> | undefined;
  return () => {
    gate ??= codexBinary(
      input.runtime.base.PATH,
      input.runtime.adapters?.codex?.command ?? tools.codex.adapter.command,
      input.codexJs,
    )
      .then((codex) =>
        prepareCodexGate({
          ...codex,
          launcher: join(input.codexGate, "launcher.sh"),
          hookScript: join(input.codexGate, "hook.mjs"),
        }),
      )
      .catch((err: unknown) => {
        gate = undefined;
        throw err;
      });
    return gate;
  };
}

function sandboxedSpawner(input: NativeRunnerInput): Spawner {
  return sandboxSpawner({
    majhiHome: input.majhiHome,
    protectedPaths: [input.secretsKeyFile],
    hidden: () => hiddenFolders(input),
    readable: async () => [
      ...(await toolFolders(agentCommands(input.runtime.adapters), input.runtime.base.PATH)),
      // Codex's launcher and hook. Readable, never writable: no run may change what asks majhi.
      input.codexGate,
      ...input.read,
    ],
    server: input.server,
  });
}
