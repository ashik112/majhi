import { type ChildProcess, spawn } from "node:child_process";
import { type ResolvedCommand, resolveCommand, spawnEnv } from "./command.ts";

export interface ExecResult {
  /** Exit code, or null when the process did not start or was killed by the timeout. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Set when the process did not start, or timed out. */
  error?: string;
}

const MAX_OUTPUT = 64 * 1024;
/** How long a killed process may take to close its output before the wait ends without it. */
export const KILL_GRACE_MS = 3_000;

/**
 * Kills a child started with `detached: true` and everything it spawned.
 * Adapters start the real CLI as their own child, so killing only the
 * adapter would leave the CLI running.
 */
export function killTree(child: ChildProcess, platform: NodeJS.Platform = process.platform): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (platform === "win32") {
    // Windows has no process groups or signals: taskkill ends the process and every child it started.
    // It walks the tree from the parent, so the parent is killed by it, not before it.
    const taskkill = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const fallback = () => {
      if (child.exitCode === null) child.kill();
    };
    taskkill.on("error", fallback);
    taskkill.on("close", (code) => code !== 0 && fallback());
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/** Runs a command to completion with a timeout. Never rejects and never uses a shell. */
export function exec(
  command: string,
  args: string[],
  given: Record<string, string>,
  timeoutMs: number,
): Promise<ExecResult> {
  const env = spawnEnv(given);
  let resolved: ResolvedCommand;
  try {
    resolved = resolveCommand(command, args, env);
  } catch (err) {
    return Promise.resolve({ code: null, stdout: "", stderr: "", error: (err as Error).message });
  }
  const child = spawn(resolved.command, resolved.args, {
    env,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return collect(child, () => killTree(child), command, timeoutMs);
}

/**
 * Waits for a started process to end, with a timeout, and gathers what it printed. Never rejects.
 * `kill` stops it (and, for a runner container, removes the container). `name` is what a missing
 * program is called in the message.
 */
export function collect(
  child: ChildProcess,
  kill: () => void,
  name: string,
  timeoutMs: number,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let error: string | undefined;
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(error ? { code, stdout, stderr, error } : { code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      error = `Timed out after ${Math.round(timeoutMs / 1000)}s`;
      kill();
      // A process the kill did not reach (on Windows, one the CLI started on its own) can keep the output open,
      // and `close` never comes: the wait ends anyway.
      setTimeout(() => finish(null), KILL_GRACE_MS).unref();
    }, timeoutMs);
    child.stdin?.end();
    child.stdout?.on("data", (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += d.toString();
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += d.toString();
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      error = err.code === "ENOENT" ? `Command not found: ${name}` : err.message;
      finish(null);
    });
    child.on("close", (code) => finish(error ? null : code));
  });
}
