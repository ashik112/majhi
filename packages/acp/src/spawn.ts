import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { resolveCommand, shellCommand, spawnEnv } from "./command.ts";
import { killTree } from "./exec.ts";
import type { AccountRuntime, Command } from "./index.ts";

/**
 * Where an agent session's process runs (SPEC 4.2, 6). The session code only sees this interface:
 * `localSpawner` starts the adapter next to majhi, `dockerSpawner` (runner/docker.ts) in its own
 * runner container that sees only what the run may use.
 */
export interface SpawnRequest {
  command: Command;
  /** The run's environment, built from scratch (env.ts). The only values the agent sees. */
  env: Record<string, string>;
  /** The task folder. */
  cwd: string;
  /** The account whose home the run mounts. Absent for a run that has none, like a task terminal. */
  account?: AccountRuntime | undefined;
  /**
   * `account.home` is the account's own folder (a probe, a login or a usage read, never an agent): a runner
   * mounts it as it is. Absent for a session, whose `account.home` must be its workspace's home.
   */
  accountFolder?: boolean;
  /** More paths the run needs, like each task repo's `.git`. */
  mounts?: RunMount[];
  /** `cwd` is a throwaway folder: a runner uses its own instead of mounting one. */
  scratch?: boolean;
  /**
   * The task this run belongs to, like `PRV-53`. A runner labels its container with it
   * (`majhi.task`) and joins the task's own networks, where its service containers run.
   */
  task?: string;
  /**
   * The name this run's container answers to on the task's network, so the agent's shell and the
   * task's other containers reach what the run serves (a dev server) by name. A runner only.
   */
  networkAlias?: string;
  /**
   * A throwaway reader of files, not an agent (the map's graphify extraction): no network at all, a read-only
   * root filesystem with a small scratch `/tmp`, and at most one writable mount. Only a runner container
   * can honor this; a local spawner refuses it.
   */
  isolated?: boolean;
  /** Resource caps for this run only, in place of the runner's own (a hand-off check is short and runs alone). */
  limits?: { cpus?: string; memory?: string; cpuShares?: string };
}

export interface RunMount {
  path: string;
  readOnly?: boolean;
  /**
   * Where the run sees `path`, when that is not the same path. Only `<cwd>/.claude/skills` is allowed,
   * read-only: a run's own skills, shown to Claude Code without touching a shared config home.
   */
  target?: string;
}

/** Where a run's cwd shows its skills to Claude Code (the Agent Skills project folder). */
export const SKILLS_OVERLAY_DIR = ".claude/skills";

export interface Spawned {
  child: ChildProcessWithoutNullStreams;
  /** The working directory the agent sees; the ACP session is opened there. */
  cwd: string;
  /** Stops the process and everything it started. Safe to call twice. */
  kill(): void;
}

export type Spawner = (request: SpawnRequest) => Promise<Spawned>;

/** Starts the adapter as a child of majhi, in its own process group. */
export const localSpawner: Spawner = async (req) => {
  if (req.isolated === true) throw new Error("An isolated run needs a runner container.");
  const env = spawnEnv(req.env);
  // `/bin/sh -c` (a process, a hand-off check) runs in the host's shell on Windows.
  const shell = shellCommand(req.command.command, req.command.args);
  const { command, args } = resolveCommand(shell.command, shell.args, env);
  // A scratch request names the POSIX `/tmp`, which Windows lacks: there a missing folder fails the start as ENOENT.
  const cwd = req.scratch === true && process.platform === "win32" ? tmpdir() : req.cwd;
  const child = spawn(command, args, {
    env,
    cwd,
    detached: true,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return { child, cwd, kill: () => killTree(child) };
};
