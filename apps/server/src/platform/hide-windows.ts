import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

/**
 * On Windows, every program majhi starts runs without a console window of its own. The desktop app runs the
 * server with its own executable, which has no console, so Windows would give each console program it starts
 * (git, docker, PowerShell) a new window that flashes on screen. Node shows them unless `windowsHide` is set on
 * every call; here it is the default, and a call can still pass `windowsHide: false`. Imported first by main.
 */
export function hideChildWindows(platform: NodeJS.Platform = process.platform): void {
  if (platform !== "win32") return;
  const cp = childProcess as unknown as Record<string, unknown>;
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]) {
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
