import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killTree } from "../exec.ts";
import type { Spawned, Spawner, SpawnRequest } from "../spawn.ts";
import { runPolicy } from "./sandbox.ts";

/**
 * Sandboxed runs on Windows (docs/DECISIONS.md, 2026-12-12). Each client workspace has a hidden Windows user of
 * its own, which majhi's service (`majhi-host service run`) made; the run starts as that user through
 * `majhi-host sandbox-run`, an ordinary child of majhi that relays the run's stdio. The policy is the macOS and
 * Linux one (`runPolicy`, from the same mounts): the run's writable mounts become folders the user may change,
 * its read-only mounts folders it may read, both made private to the owner and that user, and the tool folders
 * readable by every workspace user. What the user is not given it cannot read: the owner's profile is private.
 */
export interface WindowsSpawnerConfig {
  /** majhi's host helper, `majhi-host.exe`. */
  helper: string;
  majhiHome: string;
  protectedPaths: string[];
  /** Folders every run may read: where the agent CLIs, git and Node are. Read again for each run. */
  readable: () => Promise<string[]>;
  /** Where majhi answers on loopback: the one local port a run reaches. */
  server: () => { host: string; port: number } | undefined;
  /** The workspace a run is for: its task's, or for a probe, a sign-in or a usage read, its account's. */
  workspace: (req: SpawnRequest) => Promise<string | undefined>;
  /** Resolves when the workspace's runs can start; throws, in plain words, when client protection is off. */
  ready: (workspace: string) => Promise<void>;
  /** Tests: the dry service's pipe (`majhi-host service run --dry`). */
  pipe?: string;
}

/** `sandbox-run`'s arguments for one run. */
export function sandboxRunArgs(input: {
  workspace: string;
  cwd: string;
  write: string[];
  read: string[];
  tools: string[];
  port?: number | undefined;
  pipe?: string | undefined;
  command: string[];
}): string[] {
  const args = ["sandbox-run", "--workspace", input.workspace, "--cwd", input.cwd];
  for (const p of input.write) args.push("--write", p);
  for (const p of input.read) args.push("--read", p);
  for (const p of input.tools) args.push("--tool", p);
  if (input.port !== undefined) args.push("--port", String(input.port));
  if (input.pipe !== undefined) args.push("--dry", "--pipe", input.pipe);
  return [...args, "--", ...input.command];
}

export function windowsSpawner(cfg: WindowsSpawnerConfig): Spawner {
  // Every run's temp folder sits in this one; each run's own is one of the folders its user is given.
  let runsTemp: Promise<string> | undefined;
  return async (asked): Promise<Spawned> => {
    const workspace = await cfg.workspace(asked);
    if (workspace === undefined) {
      throw new Error("majhi cannot tell which workspace this run is for, so it did not start.");
    }
    await cfg.ready(workspace);
    runsTemp ??= mkdtemp(join(tmpdir(), "majhi-runs-")).catch((err: unknown) => {
      runsTemp = undefined;
      throw err;
    });
    const tmp = await mkdtemp(join(await runsTemp, "run-"));
    const removeTmp = () => void rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    try {
      const req: SpawnRequest = {
        ...asked,
        ...(asked.account !== undefined && asked.account.accountHome === undefined
          ? { accountFolder: true }
          : {}),
        ...(asked.scratch === true ? { cwd: tmp } : {}),
        mounts: [...(asked.mounts ?? []), { path: tmp }],
      };
      const readable = await cfg.readable();
      const policy = runPolicy(req, { ...cfg, hidden: [], readable });
      const args = sandboxRunArgs({
        workspace,
        cwd: req.cwd,
        write: policy.filesystem.allowWrite,
        read: policy.filesystem.denyWrite,
        tools: readable,
        port: cfg.server()?.port,
        pipe: cfg.pipe,
        command: [req.command.command, ...req.command.args],
      });
      // sandbox-run passes its whole environment to the run: the run's own, nothing of majhi's.
      const child = spawn(cfg.helper, args, {
        env: { ...req.env, TEMP: tmp, TMP: tmp },
        cwd: req.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      child.once("exit", removeTmp);
      child.once("error", removeTmp);
      // Ending sandbox-run ends the run: the service stops it when its connection closes.
      return { child, cwd: req.cwd, kill: () => killTree(child) };
    } catch (err) {
      removeTmp();
      throw err;
    }
  };
}
