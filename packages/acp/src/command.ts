import { readFileSync, statSync } from "node:fs";
import path from "node:path";

export interface ResolvedCommand {
  command: string;
  args: string[];
}

/** The script extensions a Windows shim may point at, run with Node. */
const NODE_SCRIPT = /\.(?:c|m)?js$/i;

/**
 * How to start `command` without a shell. On macOS and Linux it is the command as given. On Windows
 * npm and pnpm install CLIs as `.cmd` shims, which Node cannot start without `shell: true`, and a shell
 * would read the arguments as cmd.exe syntax. So a `.cmd` or `.bat` found on the run's PATH is read
 * for the program it starts: a `.exe` runs directly, a JS entry runs with Node (`execPath`). A shim
 * majhi cannot read is refused with a clear error. A command that is not found is left as it is, so
 * spawn reports it missing.
 */
export function resolveCommand(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
): ResolvedCommand {
  if (platform !== "win32") return { command, args: [...args] };
  const found = findOnPath(command, env);
  if (found === undefined) return { command, args: [...args] };
  const ext = path.win32.extname(found).toLowerCase();
  if (NODE_SCRIPT.test(found)) return { command: execPath, args: [found, ...args] };
  if (ext !== ".cmd" && ext !== ".bat") return { command: found, args: [...args] };
  const target = shimTarget(found, readText(found));
  if (target === undefined) {
    throw new Error(
      `${command} is a ${ext} script that majhi cannot start without a shell. Install it so a .exe or a .js entry is on PATH.`,
    );
  }
  return target.node
    ? { command: execPath, args: [target.path, ...args] }
    : { command: target.path, args: [...args] };
}

/**
 * Variables Windows programs need to start at all (Node, git and PowerShell fail without `SystemRoot`) or
 * to find system folders. They name system folders and settings only, never anything of an account.
 */
const WINDOWS_SYSTEM_ENV = [
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "TEMP",
  "TMP",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
];

/**
 * A run's environment, as Windows needs it. Run environments are built from scratch (env.ts), which on
 * Windows leaves out what every program needs to start: those system variables are added from `source`
 * when the run has none of its own. A run's `HOME` also becomes its `USERPROFILE`, where Windows programs
 * look for their home, so an agent never reads the owner's own profile. Elsewhere the environment is as given.
 */
export function spawnEnv(
  env: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
  source: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  if (platform !== "win32") return { ...env };
  const out: Record<string, string> = { ...env };
  for (const name of WINDOWS_SYSTEM_ENV) {
    if (envValue(out, name) !== undefined) continue;
    const value = envValue(source, name);
    if (value !== undefined && value !== "") out[name] = value;
  }
  const home = envValue(out, "HOME");
  if (home !== undefined) {
    for (const key of Object.keys(out)) if (key.toUpperCase() === "USERPROFILE") delete out[key];
    out.USERPROFILE = home;
  }
  return out;
}

/**
 * The shell a person or a script gets on this machine. On macOS and Linux bash when there is one, else
 * sh. On Windows Git Bash when git for Windows is installed (the scripts agents write expect a POSIX
 * shell), else Windows PowerShell. `exists` and `source` are for tests.
 */
export function hostShell(
  platform: NodeJS.Platform = process.platform,
  source: Readonly<Record<string, string | undefined>> = process.env,
  exists: (p: string) => boolean = isFile,
): { command: string; posix: boolean } {
  if (platform !== "win32") return { command: exists("/bin/bash") ? "/bin/bash" : "/bin/sh", posix: true };
  // Git for Windows' own folder: from a `git.exe` on PATH (in `cmd`, `bin`, `mingw64\bin` or `ucrt64\bin`),
  // else where its installer puts it.
  const gitHomes: string[] = [];
  for (const dir of (envValue(source, "PATH") ?? "").split(";")) {
    if (dir === "" || !path.win32.isAbsolute(dir) || !exists(path.win32.join(dir, "git.exe"))) continue;
    gitHomes.push(path.win32.dirname(dir), path.win32.dirname(path.win32.dirname(dir)));
  }
  for (const programs of [envValue(source, "PROGRAMFILES"), envValue(source, "PROGRAMW6432")]) {
    if (programs !== undefined && programs !== "") gitHomes.push(path.win32.join(programs, "Git"));
  }
  for (const home of gitHomes) {
    const bash = path.win32.join(home, "bin", "bash.exe");
    if (exists(bash)) return { command: bash, posix: true };
  }
  const root = envValue(source, "SYSTEMROOT") ?? "C:\\Windows";
  return {
    command: path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    posix: false,
  };
}

/**
 * `/bin/sh -c <script>` as this machine runs it. On Windows that is the host shell: `bash -c` under
 * Git Bash, else `powershell -NoProfile -NonInteractive -Command`. Any other command is left as it is.
 */
export function shellCommand(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  source: Readonly<Record<string, string | undefined>> = process.env,
  exists: (p: string) => boolean = isFile,
): ResolvedCommand {
  if (platform !== "win32" || command !== "/bin/sh" || args[0] !== "-c" || args.length < 2) {
    return { command, args: [...args] };
  }
  const shell = hostShell(platform, source, exists);
  return shell.posix
    ? { command: shell.command, args: ["-c", `${CONTAINER_PATHS}\n${args[1] ?? ""}`, ...args.slice(2)] }
    : { command: shell.command, args: ["-NoProfile", "-NonInteractive", "-Command", args[1] ?? ""] };
}

/**
 * Command-line tools whose path arguments may be paths on another machine (a container, a pod, a remote
 * host), never to be rewritten as paths on this one. Git Bash's own ssh, scp and sftp are left alone by
 * Git Bash already; Windows' OpenSSH, when it comes first on PATH, is not.
 */
const CONTAINER_TOOLS = [
  "docker",
  "docker-compose",
  "podman",
  "nerdctl",
  "kubectl",
  "ssh",
  "scp",
  "sftp",
] as const;

/**
 * Git Bash rewrites any argument that looks like a POSIX path before a Windows program gets it:
 * `-v "$(pwd)/app:/src"` reaches docker as `D:\x\app;C:\Program Files\Git\src` and `-w /app` as
 * `C:/Program Files/Git/app`. A container tool's paths are the container's, and docker on Windows reads
 * `/d/x` host paths itself, so its arguments go through untouched. Every other program keeps the rewrite.
 */
export const CONTAINER_PATHS: string = CONTAINER_TOOLS.map(
  (tool) => `${tool}() { MSYS_NO_PATHCONV=1 command ${tool} "$@"; }; export -f ${tool} 2>/dev/null;`,
).join(" ");

/** The value of `name` in a Windows environment, where names are not case-sensitive. */
function envValue(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/** Where Windows would find `command`: as a path when it has one, else in each PATH folder, with PATHEXT. */
export function findOnPath(
  command: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const exts = (envValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter((e) => e !== "")
    .map((e) => e.toLowerCase());
  // A name with an extension (`node.exe`) is tried as it is; a bare name (`codex-acp`) only with one,
  // since npm also puts an extensionless shell script there that Windows cannot run.
  const hasExt = exts.includes(path.win32.extname(command).toLowerCase()) || NODE_SCRIPT.test(command);
  const names = hasExt ? [command] : exts.map((e) => command + e);
  const candidates = /[\\/]/.test(command)
    ? names.map((n) => path.win32.resolve(n))
    : (envValue(env, "PATH") ?? "")
        .split(";")
        .filter((dir) => dir !== "" && path.win32.isAbsolute(dir))
        .flatMap((dir) => names.map((n) => path.win32.join(dir, n)));
  return candidates.find(isFile);
}

/**
 * The program a cmd-shim (npm, pnpm, npx) starts, from its text: the last quoted `%dp0%` or `%~dp0`
 * path on the line that passes `%*`, resolved against the shim's folder. `node` is true when the shim
 * runs it with Node (a JS entry, or an entry without an extension run through `%_prog%` or `node`).
 */
export function shimTarget(shim: string, text: string): { path: string; node: boolean } | undefined {
  const dir = path.win32.dirname(shim);
  for (const line of text.split(/\r?\n/).reverse()) {
    if (!line.includes("%*")) continue;
    const quoted = [...line.matchAll(/"(%~?dp0%?[^"]*)"/gi)].map((m) => m[1] ?? "");
    const entry = quoted.filter((q) => !/[\\/]node(?:\.exe)?$/i.test(q)).at(-1);
    if (entry === undefined) continue;
    const rel = entry.replace(/^%~?dp0%?[\\/]?/i, "");
    const full = path.win32.resolve(dir, rel);
    if (/\.exe$/i.test(full)) return { path: full, node: false };
    const viaNode = NODE_SCRIPT.test(full) || /"%_prog%"|"node(?:\.exe)?"/i.test(line);
    return viaNode ? { path: full, node: true } : undefined;
  }
  return undefined;
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function readText(p: string): string {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
}
