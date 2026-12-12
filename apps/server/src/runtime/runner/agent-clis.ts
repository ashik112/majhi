import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, sep } from "node:path";
import type { InstalledClis, RuntimeOptions } from "@majhi/acp";
import type { ToolId } from "@majhi/shared";
import { ToolNotInstalled } from "../../platform/errors.ts";

/**
 * The agent CLIs the owner installed (DECISIONS 2026-12-12): majhi carries none outside a runner container. Each is
 * looked up on the server's PATH, then where its maker's installer puts it, and looked up again after a few
 * seconds, so installing one while majhi runs needs no restart.
 */

async function runnable(path: string, platform: NodeJS.Platform): Promise<boolean> {
  const info = await stat(path).catch(() => undefined);
  if (info?.isFile() !== true) return false;
  if (platform === "win32") return true;
  return access(path, constants.X_OK).then(
    () => true,
    () => false,
  );
}

/** The first of `names` in a folder of `path`, in PATH order, as written there. */
export async function onPath(
  names: string[],
  path: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  for (const dir of path.split(delimiter)) {
    if (dir === "" || !isAbsolute(dir)) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (await runnable(candidate, platform)) return candidate;
    }
  }
  return undefined;
}

/**
 * The installed Claude Code: `claude` on PATH, else the native installer's `~/.local/bin/claude`. On Windows
 * `claude.exe`, or the binary an npm install keeps beside its `claude.cmd`.
 */
export async function findClaude(
  path: string,
  home: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const exe = platform === "win32" ? "claude.exe" : "claude";
  const found = await onPath([exe], path, platform);
  if (found !== undefined) return found;
  if (platform === "win32") {
    const shim = await onPath(["claude.cmd"], path, platform);
    const beside =
      shim === undefined
        ? undefined
        : join(dirname(shim), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    if (beside !== undefined && (await runnable(beside, platform))) return beside;
  }
  const local = join(home, ".local", "bin", exe);
  return (await runnable(local, platform)) ? local : undefined;
}

/** The installed Codex: how to start it, and what to name in CODEX_PATH for codex-acp's own `cli` and `login`. */
export interface CodexInstall {
  /** A native executable alone, or Node and `@openai/codex`'s `bin/codex.js`. */
  command: string[];
  /** Node, for majhi's hook script. Undefined when none is on PATH. */
  node: string | undefined;
  /** One file codex-acp can start as Codex: the PATH entry. Undefined for a Codex set by hand. */
  path: string | undefined;
}

const isScript = (file: string) => /\.[cm]?js$/i.test(file);

/** The JS file an npm `.cmd` shim runs: `"%dp0%\node_modules\@openai\codex\bin\codex.js"`. */
export function shimTarget(shim: string, text: string): string | undefined {
  const rel = /"%~?dp0%?\\([^"]+?\.[cm]?js)"/i.exec(text)?.[1];
  return rel === undefined ? undefined : join(dirname(shim), ...rel.split("\\"));
}

/**
 * Finds Codex. Given ones win (MAJHI_CODEX_JS, MAJHI_CODEX_NODE). Then `codex` on PATH: a native executable (OpenAI's
 * installer, Homebrew, the Windows installer) runs as it is; npm's shim runs its `codex.js` with Node, never through
 * a shell. Then `~/.local/bin`.
 */
export async function findCodex(
  path: string,
  home: string,
  given: { js?: string | undefined; node?: string | undefined } = {},
  platform: NodeJS.Platform = process.platform,
): Promise<CodexInstall | undefined> {
  const win = platform === "win32";
  const node = given.node ?? (await onPath([win ? "node.exe" : "node"], path, platform));
  if (given.js !== undefined) {
    return node === undefined ? undefined : { command: [node, given.js], node, path: undefined };
  }
  const exe = win ? "codex.exe" : "codex";
  const found =
    (await onPath([exe], path, platform)) ??
    (win ? await onPath(["codex.cmd"], path, platform) : undefined) ??
    ((await runnable(join(home, ".local", "bin", exe), platform))
      ? join(home, ".local", "bin", exe)
      : undefined);
  if (found === undefined) return undefined;
  if (win && found.toLowerCase().endsWith(".cmd")) {
    const js = shimTarget(found, await readFile(found, "utf8").catch(() => ""));
    if (js === undefined || node === undefined || !(await runnable(js, platform))) return undefined;
    return { command: [node, js], node, path: found };
  }
  const real = await realpath(found).catch(() => found);
  if (isScript(real)) {
    return node === undefined ? undefined : { command: [node, real], node, path: found };
  }
  return { command: [found], node, path: found };
}

/**
 * What a check of Codex depends on: the files that really run (Codex, its script, Node), each with its size and
 * time, and the version of Codex's npm package when it is one. An update changes it, and the check runs again.
 */
export async function codexFingerprint(codex: CodexInstall): Promise<string> {
  const parts: string[] = [];
  for (const file of [...codex.command, ...(codex.node === undefined ? [] : [codex.node])]) {
    const real = await realpath(file).catch(() => file);
    const info = await stat(real).catch(() => undefined);
    parts.push(real, String(info?.size ?? 0), String(info?.mtimeMs ?? 0));
    if (isScript(real)) {
      const text = await readFile(join(dirname(dirname(real)), "package.json"), "utf8").catch(() => "");
      parts.push(/"version"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? "");
    }
  }
  return parts.join("\u0000");
}

/** How long a lookup holds. Short: an install shows up on the next check. */
const LOOKUP_MS = 5_000;

export interface AgentClisInput {
  /** The server's runtime PATH (`base.PATH`), and the adapters, read at each lookup: tests swap them. */
  runtime: Pick<RuntimeOptions, "base" | "adapters">;
  /** The owner's home, for the installers' own folders. */
  home: string;
  /** A Codex and a Node set by hand (MAJHI_CODEX_JS, MAJHI_CODEX_NODE). */
  codex: { js?: string | undefined; node?: string | undefined };
  platform?: NodeJS.Platform;
  now?: () => number;
}

export class AgentClis implements InstalledClis {
  private readonly cache = new Map<ToolId, { at: number; found: Promise<unknown> }>();

  constructor(private readonly input: AgentClisInput) {}

  private lookup<T>(tool: ToolId, find: () => Promise<T>): Promise<T> {
    const now = (this.input.now ?? Date.now)();
    const hit = this.cache.get(tool);
    if (hit !== undefined && now - hit.at < LOOKUP_MS) return hit.found as Promise<T>;
    const found = find();
    this.cache.set(tool, { at: now, found });
    return found;
  }

  claude(): Promise<string | undefined> {
    const { runtime, home, platform } = this.input;
    return this.lookup("claude", () => findClaude(runtime.base.PATH, home, platform));
  }

  codex(): Promise<CodexInstall | undefined> {
    const { runtime, home, codex, platform } = this.input;
    return this.lookup("codex", () => findCodex(runtime.base.PATH, home, codex, platform));
  }

  /** A tool whose adapter is replaced (a test's fake agent) starts no CLI of its own. */
  /**
   * A test or fake adapter that starts no CLI. The desktop app on Windows also names the bundled adapters this way
   * (apps/desktop/src/rules.ts): those still start the installed CLI, so they are not replacements.
   */
  private replaced(tool: ToolId): boolean {
    const adapter = this.input.runtime.adapters?.[tool];
    if (adapter === undefined) return false;
    const bundled = tool === "claude" ? "claude-agent-acp" : "codex-acp";
    return ![adapter.command, ...adapter.args].some((part) => part.replaceAll("\\", "/").includes(`/${bundled}/`));
  }

  async installed(tool: ToolId): Promise<boolean> {
    if (this.replaced(tool)) return true;
    return (tool === "claude" ? await this.claude() : await this.codex()) !== undefined;
  }

  async env(tool: ToolId): Promise<Record<string, string>> {
    if (this.replaced(tool)) return {};
    if (tool === "claude") {
      const claude = await this.claude();
      if (claude === undefined) throw new ToolNotInstalled(tool);
      return { CLAUDE_CODE_EXECUTABLE: claude };
    }
    const codex = await this.codex();
    if (codex === undefined) throw new ToolNotInstalled(tool);
    return codex.path === undefined ? {} : { CODEX_PATH: codex.path };
  }

  /** The folders a sandboxed run must read to start the installed CLIs: where each is found, and where it really is. */
  async folders(): Promise<string[]> {
    const files = [await this.claude(), ...((await this.codex())?.command ?? [])];
    const folders: string[] = [];
    for (const file of files) {
      if (file === undefined) continue;
      const real = await realpath(file).catch(() => file);
      folders.push(dirname(file), dirname(real));
      // An npm package's script needs its whole package: `<pkg>/bin/codex.js` runs `<pkg>/vendor/...`.
      if (isScript(real)) folders.push(dirname(dirname(real)));
    }
    return [...new Set(folders.filter((f) => f !== sep))];
  }
}
