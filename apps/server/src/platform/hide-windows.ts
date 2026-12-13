import childProcess from "node:child_process";
import { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

/**
 * This file as its own script in the build (`dist/preload/hide-windows.js`), or undefined when there is none
 * (development). Loaded with `--import` into each Node process majhi starts with its own executable: an agent's
 * adapter starts the CLI, and without it there the CLI would get a console window of its own.
 */
function preloadUrl(): string | undefined {
  const url = new URL("./preload/hide-windows.js", import.meta.url);
  return existsSync(fileURLToPath(url)) ? url.href : undefined;
}

/**
 * On Windows, every program majhi starts runs without a console window of its own. The desktop app runs the
 * server with its own executable, which has no console, so Windows would give each console program it starts
 * (git, docker, PowerShell) a new window that flashes on screen. Node shows them unless `windowsHide` is set on
 * every call; here it is the default, and a call can still pass `windowsHide: false`. Imported first by main.
 */
export function hideChildWindows(platform: NodeJS.Platform = process.platform): void {
  if (platform !== "win32") return;
  const preload = preloadUrl();
  const cp = childProcess as unknown as Record<string, unknown>;
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "fork"]) {
    const original = cp[name];
    if (typeof original !== "function") continue;
    // biome-ignore lint/suspicious/noExplicitAny: forwards each function's own overloads unchanged.
    const call = original as (...args: any[]) => unknown;
    cp[name] = function hidden(this: unknown, ...args: unknown[]) {
      return call.apply(this, withHidden(withPreload(args, process.execPath, preload)));
    };
  }
  for (const name of ["exec", "execSync"]) {
    const original = cp[name];
    if (typeof original !== "function") continue;
    // biome-ignore lint/suspicious/noExplicitAny: forwards each function's own overloads unchanged.
    const call = original as (...args: any[]) => unknown;
    cp[name] = function hidden(this: unknown, ...args: unknown[]) {
      return call.apply(this, withHidden(args));
    };
  }
  // `import { spawn } from "node:child_process"` reads the patched functions too.
  syncBuiltinESMExports();
}

/**
 * A start of majhi's own executable (`spawn(execPath, [script, ...])`) with `--import <preload>` first, so the Node
 * process it becomes hides the windows of what it starts too. Any other program, or no preload: unchanged.
 */
export function withPreload(args: readonly unknown[], execPath: string, preload: string | undefined): unknown[] {
  const [file, list] = args;
  if (preload === undefined || typeof file !== "string" || file.toLowerCase() !== execPath.toLowerCase()) {
    return [...args];
  }
  const given = Array.isArray(list) ? (list as unknown[]) : [];
  if (given.includes(preload)) return [...args];
  // The app's own executable is Node only with ELECTRON_RUN_AS_NODE; a plain node.exe always is.
  const options = args.find((a, i) => i > 0 && a !== null && typeof a === "object" && !Array.isArray(a)) as
    | { env?: Record<string, string | undefined> }
    | undefined;
  const env = options?.env ?? process.env;
  if (!/(^|[\\/])node(\.exe)?$/i.test(execPath) && env.ELECTRON_RUN_AS_NODE === undefined) return [...args];
  const rest = Array.isArray(list) ? args.slice(2) : args.slice(1);
  return [file, ["--import", preload, ...given], ...rest];
}

/** The arguments with `windowsHide: true` in the options object, added where the call gave none. */
export function withHidden(args: readonly unknown[]): unknown[] {
  const out = [...args];
  // The options are the first plain object after the command (and its argument list).
  const at = out.findIndex((a, i) => i > 0 && a !== null && typeof a === "object" && !Array.isArray(a));
  if (at === -1) {
    // No options: put them before a callback, or at the end.
    const callback = out.findIndex((a) => typeof a === "function");
    out.splice(callback === -1 ? out.length : callback, 0, { windowsHide: true });
    return out;
  }
  const options = out[at] as Record<string, unknown>;
  if (options.windowsHide === undefined) out[at] = { ...options, windowsHide: true };
  return out;
}

hideChildWindows();
