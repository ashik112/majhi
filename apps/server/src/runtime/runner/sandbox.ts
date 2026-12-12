import { readFile, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import {
  localSpawner,
  prepareCodexGate,
  type RuntimeOptions,
  type Spawner,
  type SpawnRequest,
  sandboxSpawner,
  tools,
  windowsSpawner,
} from "@majhi/acp";
import type { PcAccess, ToolId } from "@majhi/shared";
import { resolvePath } from "../../platform/config/load.ts";
import type { ConfigService } from "../../platform/config/service.ts";
import { UserError } from "../../platform/errors.ts";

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
  /**
   * The folder with Codex's launcher and hook (MAJHI_CODEX_GATE), and those of a Codex and Node set by hand
   * (MAJHI_CODEX_JS, MAJHI_CODEX_NODE): every run may read them, none may write them.
   */
  codexGate: string[];
  /** Where majhi answers on loopback, once it listens. */
  server: () => { host: string; port: number } | undefined;
  /**
   * How much of the computer a run of this task may use (`pcAccess` of its workspace). A run with no task (a probe,
   * a login, a usage read) is sandboxed. Absent: every run is sandboxed.
   */
  access?: (task: string) => Promise<PcAccess>;
  /**
   * On Windows: the workspace a run is for and its access, from its task, or for a run with none (a probe, a
   * sign-in, a usage read) from its account. Undefined when majhi cannot tell: such a run is sandboxed.
   */
  workspace?: (req: SpawnRequest) => Promise<{ org: string; access: PcAccess } | undefined>;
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

/** Where Codex's launcher and hook are, and when given, which Codex and which Node (MAJHI_CODEX_*). */
export interface CodexPlaces {
  gate: string;
  js?: string | undefined;
  node?: string | undefined;
}

/**
 * Node and `@openai/codex`'s `bin/codex.js`: the Codex codex-acp would start itself. The given ones (MAJHI_CODEX_JS,
 * MAJHI_CODEX_NODE) win; otherwise Codex is the one codex-acp's own package resolves, found from the `codex-acp` on
 * PATH, and Node the first on PATH.
 */
export async function codexBinary(
  path: string,
  adapter: string,
  given: Pick<CodexPlaces, "js" | "node"> = {},
): Promise<{ node: string; codexJs: string }> {
  const node = given.node ?? (await which("node", path)) ?? (await which("node.exe", path));
  if (node === undefined) throw new Error("Node is not on PATH, so Codex cannot start.");
  if (given.js !== undefined) return { node, codexJs: given.js };
  const found = await which(adapter, path);
  const root = found === undefined ? undefined : packageRoot(await realpath(found).catch(() => found));
  if (root === undefined) throw new Error(`Cannot find Codex beside ${adapter}: set MAJHI_CODEX_JS.`);
  return { node, codexJs: createRequire(join(root, "package.json")).resolve("@openai/codex/bin/codex.js") };
}

/**
 * What the gate's check depends on: where Codex and Node really are, and Codex's package as installed (its version
 * and when it was written). An update of either changes it, and the hook's trust is checked again.
 */
async function codexFingerprint(binary: { node: string; codexJs: string }): Promise<string> {
  const js = await realpath(binary.codexJs).catch(() => binary.codexJs);
  const node = await realpath(binary.node).catch(() => binary.node);
  const pkg = join(dirname(dirname(js)), "package.json");
  const [info, text] = await Promise.all([
    stat(pkg).catch(() => undefined),
    readFile(pkg, "utf8").catch(() => ""),
  ]);
  const version = /"version"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? "";
  return [js, node, version, info?.mtimeMs ?? 0, info?.size ?? 0].join("\u0000");
}

/**
 * A run of a workspace with full PC access starts as a plain child of majhi, with no sandbox: the owner chose this
 * for their own work and the root agent (DECISIONS 2026-12-11). Its environment is still built from scratch. Every
 * other run, and any run whose workspace cannot be read, is sandboxed.
 */
export function nativeSpawner(
  input: NativeRunnerInput,
  local: Spawner = localSpawner,
  sandboxed: Spawner = sandboxedSpawner(input),
): Spawner {
  const access = input.access;
  return async (req) => {
    const full =
      access !== undefined &&
      req.task !== undefined &&
      req.isolated !== true &&
      (await access(req.task).catch(() => "sandboxed" as const)) === "full";
    return full ? local(req) : sandboxed(req);
  };
}

/**
 * Every Codex session outside a runner container (MAJHI_RUNNER=sandbox or local, full access or sandboxed) starts
 * through majhi's launcher with its PreToolUse hook (packages/acp/src/runner/codex-gate.ts): codex-acp starts Codex
 * in full access, so the hook is what asks majhi. Checked again whenever Codex or Node changes (an update while majhi
 * runs may change how Codex trusts the hook); a failure is tried again by the next session, which does not start
 * until the hook loads.
 */
export function codexGate(
  runtime: Pick<RuntimeOptions, "base" | "adapters">,
  codex: CodexPlaces,
  prepare: typeof prepareCodexGate = prepareCodexGate,
  platform = process.platform,
): () => Promise<Record<string, string>> {
  let cached: { fingerprint: string; gate: Promise<Record<string, string>> } | undefined;
  return async () => {
    // The launcher is a shell script: Windows cannot start it, and Codex without it would not ask majhi.
    if (platform === "win32") {
      throw new UserError(
        "Codex runs only in the runner container on Windows, so its tool calls ask majhi. Set MAJHI_RUNNER=container, or give the agent a Claude account.",
        409,
      );
    }
    const binary = await codexBinary(
      runtime.base.PATH,
      runtime.adapters?.codex?.command ?? tools.codex.adapter.command,
      codex,
    );
    const fingerprint = await codexFingerprint(binary);
    if (cached?.fingerprint !== fingerprint) {
      const gate = prepare({
        ...binary,
        launcher: join(codex.gate, "launcher.sh"),
        hookScript: join(codex.gate, "hook.mjs"),
      });
      const entry = { fingerprint, gate };
      cached = entry;
      gate.catch(() => {
        if (cached === entry) cached = undefined;
      });
    }
    return cached.gate;
  };
}

/**
 * The folders a run must read to start `commands` on Windows, where a command is found with PATHEXT: npm's
 * `.cmd` shims sit in the folder that also holds their packages, so that folder is the one to read.
 */
export async function windowsToolFolders(
  commands: string[],
  path: string,
  pathext: string,
): Promise<string[]> {
  const exts = pathext.split(";").filter((e) => e !== "");
  const folders: string[] = [];
  for (const command of commands) {
    for (const dir of path.split(";")) {
      const clean = dir.trim().replace(/^"(.*)"$/, "$1");
      if (clean === "" || !win32.isAbsolute(clean)) continue;
      const candidates = [command, ...exts.map((e) => command + e)].map((c) => win32.join(clean, c));
      const found = (
        await Promise.all(candidates.map(async (c) => ((await isFile(c)) ? c : undefined)))
      ).find((c) => c !== undefined);
      if (found === undefined) continue;
      const real = await realpath(found).catch(() => found);
      folders.push(win32.dirname(found), packageRoot(real) ?? win32.dirname(real));
      break;
    }
  }
  return [...new Set(folders)];
}

const isFile = (path: string) =>
  stat(path).then(
    (s) => s.isFile(),
    () => false,
  );

/** Where client protection's spawner gets the workspace's readiness from (system/protection). */
export interface WindowsProtection {
  helper: string | undefined;
  pipe?: string | undefined;
  ready: (org: string) => Promise<void>;
}

/**
 * Runs on Windows with MAJHI_RUNNER=sandbox. A run of a full-access workspace (Private, by default) starts as the
 * owner, as `nativeSpawner`'s do. Every other run starts as its client workspace's own Windows user, through the
 * client protection service; while it is off, such a run is refused and never starts unprotected.
 */
export function windowsNativeSpawner(
  input: NativeRunnerInput,
  protection: WindowsProtection,
  local: Spawner = localSpawner,
): Spawner {
  const base = input.runtime.base;
  const helper = protection.helper;
  const sandboxed =
    helper === undefined
      ? undefined
      : windowsSpawner({
          helper,
          ...(protection.pipe === undefined ? {} : { pipe: protection.pipe }),
          majhiHome: input.majhiHome,
          protectedPaths: [input.secretsKeyFile],
          readable: async () => [
            ...(await windowsToolFolders(
              [...agentCommands(input.runtime.adapters), "git", "bash"],
              base.PATH,
              process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
            )),
            ...input.codexGate,
            ...input.read,
          ],
          server: input.server,
          workspace: async (req) => (await input.workspace?.(req))?.org,
          ready: protection.ready,
        });
  return async (req) => {
    const ws = req.isolated === true ? undefined : await input.workspace?.(req).catch(() => undefined);
    if (ws?.access === "full") return local(req);
    if (sandboxed === undefined) {
      throw new UserError(
        "Client workspaces' agents run as a Windows user of their own, which needs majhi's host helper. Start majhi from its app.",
        409,
      );
    }
    return sandboxed(req);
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
      ...input.codexGate,
      ...input.read,
    ],
    server: input.server,
  });
}
