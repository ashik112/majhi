/**
 * The desktop app's rules, kept free of Electron so they can be tested: which addresses the window may
 * load, what the server is started with, and how the login shell's PATH and the server's start are read.
 */
import { posix, win32 } from "node:path";

/** The system the app runs on, as `process.platform` names it. */
export type Platform = NodeJS.Platform;

/** What differs between Windows and macOS or Linux, for one system. */
export interface PlatformRules {
  /** What separates folders in PATH and in majhi's PATH-style lists. */
  delimiter: string;
  /** The host helper's file name. */
  helper: string;
  /**
   * Whether the server is stopped by closing its stdin (Windows, where no signal reaches a child) rather than
   * by SIGTERM. A crashed app closes it too, so the server never outlives the app there.
   */
  stopByStdin: boolean;
  /** Whether the adapters start as the app's own binary with their JS (Windows), not through sh commands. */
  adaptersAsJson: boolean;
  join: (...parts: string[]) => string;
}

export function platformRules(platform: Platform): PlatformRules {
  if (platform === "win32") {
    return {
      delimiter: ";",
      helper: "majhi-host.exe",
      stopByStdin: true,
      adaptersAsJson: true,
      join: win32.join,
    };
  }
  return {
    delimiter: ":",
    helper: "majhi-host",
    stopByStdin: false,
    adaptersAsJson: false,
    join: posix.join,
  };
}

/** The command that prints a process's command line (empty or failing once it is gone). */
export function commandLineQuery(platform: Platform, pid: number): { command: string; args: string[] } {
  if (platform === "win32") {
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Math.trunc(pid)}').CommandLine`,
      ],
    };
  }
  return { command: "ps", args: ["-o", "command=", "-p", String(pid)] };
}

/** Windows: ends a process and everything it started, at once. */
export function forceKillTree(pid: number): { command: string; args: string[] } {
  return { command: "taskkill", args: ["/PID", String(Math.trunc(pid)), "/T", "/F"] };
}

/** The bundled adapters' JS entries, by bin name (`stage/majhi/bin/adapters/adapters.json`, Windows only). */
export const ADAPTER_TOOLS: Record<string, "claude" | "codex"> = {
  "claude-agent-acp": "claude",
  "codex-acp": "codex",
};

/**
 * Windows: the adapters as JSON commands for MAJHI_ADAPTER_CLAUDE and MAJHI_ADAPTER_CODEX, the app's own binary
 * running each adapter's JS (ELECTRON_RUN_AS_NODE is in every run's environment). Windows cannot start the sh
 * commands macOS and Linux use, and Node cannot start a `.cmd` without a shell.
 */
export function adapterCommands(
  execPath: string,
  entries: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [bin, js] of Object.entries(entries)) {
    const tool = ADAPTER_TOOLS[bin];
    if (tool !== undefined) env[`MAJHI_ADAPTER_${tool.toUpperCase()}`] = JSON.stringify([execPath, js]);
  }
  return env;
}

/** The address majhi listens on. Only loopback: the app never opens majhi to the network. */
export const LOOPBACK = "127.0.0.1";

/** majhi's usual port. The app takes the next free one when another program holds it. */
export const DEFAULT_PORT = 7070;

export function originOf(port: number): string {
  return `http://${LOOPBACK}:${port}`;
}

/** Whether the window may show this address itself: majhi's own origin and nothing else. */
export function isMajhiUrl(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/** Whether a link that leaves majhi may go to the owner's browser or mail app. Anything else is dropped. */
export function opensOutside(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === "https:" || protocol === "http:" || protocol === "mailto:";
  } catch {
    return false;
  }
}

/** Where the bundled server, web build and commands are, for one start. */
export interface Bundle {
  /** The server's entry, `server/dist/main.js`. */
  serverMain: string;
  /** The web build the server serves. */
  webDist: string;
  /** The folder with the ACP adapters' commands, first on PATH. */
  adapters: string;
  /** The folder with the bundled `node` (Electron run as Node), last on PATH. */
  node: string;
  /** The host helper, `majhi-host`: sign-ins, the keychain, folders, alerts, the editor. */
  helper: string;
  /** Codex's launcher and majhi's hook for it, `codex/` (docker/codex). */
  codexGate: string;
  /** Folders agent runs must be able to read inside the sandbox: the app's own files. */
  read: readonly string[];
  /** Windows: each adapter's JS entry by bin name, run by the app's own binary (see `adapterCommands`). */
  adapterEntries?: Readonly<Record<string, string>>;
}

/** The secrets key, under the owner's home: where `make up` and the host helper keep it too. */
export const SECRETS_KEY = ".config/majhi/secrets.key";

/**
 * The server's environment. It starts from the app's own (the server picks what agents get, never all of
 * it), drops Electron's variables, runs Electron as Node, and pins majhi to loopback, the sandbox runner and
 * the bundle. PATH is the login shell's: the bundled adapters first, the bundled `node` last, so a
 * project's own Node and tools win. `hostToken` is this launch's: only the app's own helper has it.
 */
export function serverEnv(input: {
  base: Readonly<Record<string, string | undefined>>;
  shellPath: string;
  port: number;
  bundle: Bundle;
  version: string;
  home: string;
  hostToken: string;
  platform: Platform;
  /** The app's own binary (`process.execPath`), which runs the adapters on Windows. */
  execPath: string;
}): Record<string, string> {
  const rules = platformRules(input.platform);
  const env = ownEnv(input.base, input.platform);
  const origin = originOf(input.port);
  const own = new Set([input.bundle.adapters, input.bundle.node]);
  const shell = [...new Set(input.shellPath.split(rules.delimiter))].filter((p) => p !== "" && !own.has(p));
  const path = [input.bundle.adapters, ...shell, input.bundle.node];
  return {
    ...env,
    PATH: path.join(rules.delimiter),
    ELECTRON_RUN_AS_NODE: "1",
    MAJHI_RUNNER: "sandbox",
    MAJHI_HOST: LOOPBACK,
    MAJHI_PORT: String(input.port),
    MAJHI_ORIGIN: origin,
    MAJHI_BROWSER_ORIGIN: origin,
    MAJHI_WEB_DIST: input.bundle.webDist,
    MAJHI_SANDBOX_READ: input.bundle.read.join(rules.delimiter),
    // No MAJHI_CODEX_JS: the app ships no Codex, the server finds the one the owner installed.
    MAJHI_CODEX_GATE: input.bundle.codexGate,
    // The app's own Node runs Codex and its hook: the owner's may be too old. On Windows the host helper is Codex's
    // launcher (launcher.sh is a shell script), and Codex runs with the Node it was installed with.
    ...(input.platform === "win32"
      ? { MAJHI_CODEX_LAUNCHER: input.bundle.helper }
      : { MAJHI_CODEX_NODE: `${input.bundle.node}/node` }),
    ...(rules.adaptersAsJson ? adapterCommands(input.execPath, input.bundle.adapterEntries ?? {}) : {}),
    ...(rules.stopByStdin ? { MAJHI_STDIN_STOP: "on" } : {}),
    MAJHI_VERSION: input.version,
    MAJHI_INSTALL: "desktop",
    MAJHI_SECRETS_KEY_FILE: rules.join(input.home, SECRETS_KEY),
    MAJHI_HOST_TOKEN: input.hostToken,
    // Windows: the helper whose service runs client workspaces' agents as their own Windows users.
    ...(input.platform === "win32" ? { MAJHI_HOST_BIN: input.bundle.helper } : {}),
    // The app's server is the owner's real majhi, so it reads chat apps. A Docker majhi on 7070 is opened instead.
    MAJHI_CHATS: "on",
  };
}

/**
 * The app's environment without Electron's or majhi's own settings, which the app sets itself. On Windows, where
 * names are case-blind, PATH is dropped in any spelling (`Path`), so the one the app sets is the only one.
 */
function ownEnv(
  base: Readonly<Record<string, string | undefined>>,
  platform: Platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || key.startsWith("ELECTRON_") || key.startsWith("MAJHI_")) continue;
    if (platform === "win32" && key.toUpperCase() === "PATH") continue;
    env[key] = value;
  }
  return env;
}

/**
 * The host helper's environment: the owner's, the login shell's PATH, the server it serves and this launch's
 * token. No `MAJHI_REPO`, so the helper never rebuilds or replaces anything (that is Docker majhi's update).
 */
export function helperEnv(input: {
  base: Readonly<Record<string, string | undefined>>;
  shellPath: string;
  origin: string;
  hostToken: string;
  platform: Platform;
}): Record<string, string> {
  return {
    ...ownEnv(input.base, input.platform),
    PATH: input.shellPath,
    MAJHI_URL: input.origin,
    MAJHI_HOST_TOKEN: input.hostToken,
  };
}

/** Markers around the PATH a login shell prints, so whatever its startup files print is ignored. */
export const PATH_MARK = "__MAJHI_PATH__";

/**
 * The login shell command that prints PATH between the markers: plain commands and `;`, which sh, bash, zsh and
 * fish all read alike (fish's own `$PATH` is a list, so `printenv` prints the exported one, colon-joined).
 */
export const PRINT_PATH = `echo ${PATH_MARK}; printenv PATH; echo ${PATH_MARK}`;

/** The same for Windows PowerShell, which runs the owner's profile first (where `fnm env` puts Node on PATH). */
export const PRINT_PATH_POWERSHELL = `'${PATH_MARK}' + $env:Path + '${PATH_MARK}'`;

/** The PATH between the markers, or undefined when the shell printed none or not a colon-joined list. */
export function parseShellPath(output: string): string | undefined {
  const start = output.indexOf(PATH_MARK);
  if (start === -1) return undefined;
  const end = output.indexOf(PATH_MARK, start + PATH_MARK.length);
  if (end === -1) return undefined;
  const path = output.slice(start + PATH_MARK.length, end).trim();
  if (path === "" || path.includes("\n") || (path.includes(" ") && !path.includes(":"))) return undefined;
  return path;
}

/** The folders tools usually live in, added when the login shell could not be read. */
export const COMMON_PATHS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/** Whether a server log line says majhi is listening (see `apps/server/src/app/main.ts`). */
export function isListeningLine(line: string): boolean {
  return /^majhi \S+ listening on http:\/\//.test(line);
}

/** Whether a `/health` answer is majhi's. */
export function isMajhiHealth(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { status?: unknown }).status === "ok" &&
    typeof (body as { version?: unknown }).version === "string"
  );
}
