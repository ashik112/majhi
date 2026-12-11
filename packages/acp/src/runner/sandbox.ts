import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { killTree } from "../exec.ts";
import type { RunMount, Spawned, Spawner, SpawnRequest } from "../spawn.ts";
import { MountRefused, runMounts } from "./docker.ts";

/**
 * Native runner (docs/briefs/native-runtime.md). Each run is a plain process inside Anthropic's
 * sandbox-runtime (Seatbelt on macOS, bubblewrap on Linux), with a policy built from the same mounts a
 * runner container gets, checked by the same `runMounts`.
 *
 * A container sees nothing but its mounts. A sandboxed process can read everything it is not denied, so
 * the policy denies the owner's home, every workspace root, majhi's config folder and the protected
 * paths, then lets the run's own mounts and the folders of the agent tools back in. Writes are denied
 * everywhere but the run's writable mounts.
 */
export interface SandboxRunnerConfig {
  /** majhi's config folder. Never readable, but for the mounts `runMounts` allows inside it. */
  majhiHome: string;
  /** Never readable, and no folder that holds them: the secrets key file, for one. */
  protectedPaths: string[];
  /** Folders a run may not read but where one of its mounts is: the owner's home and every workspace root. */
  hidden: string[];
  /** Folders every run may read: where the agent CLIs, their adapters and Node are installed. */
  readable: string[];
  /** Domains every run that has a network may reach: the AI providers. */
  allowedDomains: string[];
  /** Where majhi answers on this machine. A run may reach this one local port, and no other. */
  server?: (() => { host: string; port: number } | undefined) | undefined;
  /** A folder's entries. Tests pass their own. */
  list?: ((dir: string) => string[]) | undefined;
}

/** The part of sandbox-runtime's config that differs per run. */
export interface RunPolicy {
  filesystem: { allowWrite: string[]; denyWrite: string[]; denyRead: string[]; allowRead: string[] };
  network: { allowedDomains: string[]; deniedDomains: string[] };
}

function inside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

const strictlyInside = (child: string, parent: string) => child !== parent && inside(child, parent);

function unique(paths: string[]): string[] {
  return [...new Set(paths.map((p) => resolve(p)))];
}

/**
 * Which paths a run may write. Docker lets a deeper mount win, so a writable `.git` can hold a read-only
 * `worktrees` that holds the run's own writable entry again. In sandbox-runtime a write denial always wins,
 * so a read-only mount that holds a writable one cannot be denied. Instead, each writable folder that holds
 * such a mount is split into its entries, and that mount's entries are never granted: only the writable
 * mounts inside it are. A file that appears later right inside a split folder is not writable.
 */
function writeRules(mounts: RunMount[], list: (dir: string) => string[]) {
  const writable = unique(mounts.filter((m) => m.readOnly !== true).map((m) => m.path));
  const readOnly = unique(mounts.filter((m) => m.readOnly === true).map((m) => m.path));
  // Read-only mounts with a writable mount inside: they cannot be denied, so they must never be granted.
  const holding = readOnly.filter((r) => writable.some((w) => strictlyInside(w, r)));
  const allowWrite: string[] = [];
  const grant = (dir: string): void => {
    if (!holding.some((h) => strictlyInside(h, dir))) {
      allowWrite.push(dir);
      return;
    }
    for (const entry of list(dir)) {
      const path = join(dir, entry);
      if (holding.includes(path) || readOnly.includes(path)) continue;
      grant(path);
    }
  };
  // A writable mount is never inside a read-only one that holds nothing writable: that one would be holding it.
  for (const w of writable) grant(w);
  return {
    allowWrite: unique(allowWrite),
    denyWrite: readOnly.filter((r) => !holding.includes(r)),
  };
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * The sandbox policy of one run. Throws `MountRefused` when the run's mounts are refused (`runMounts`), or
 * when it needs what only a runner container gives: a mount shown at another path.
 */
export function runPolicy(req: SpawnRequest, cfg: SandboxRunnerConfig): RunPolicy {
  const checked = runMounts(req, cfg);
  for (const m of checked) {
    if (m.target !== undefined && resolve(m.target) !== resolve(m.path)) {
      throw new MountRefused(
        `A native run cannot show ${m.path} at ${m.target}: that needs a runner container.`,
      );
    }
  }
  // A scratch run's folder is a throwaway one of its own: a native run uses it in place.
  const mounts = req.scratch === true ? [{ path: req.cwd }, ...checked] : checked;
  const secret = unique([cfg.majhiHome, ...cfg.protectedPaths]);
  for (const r of cfg.readable) {
    const path = resolve(r);
    if (secret.some((s) => inside(s, path) || inside(path, s))) {
      throw new MountRefused(`A run cannot read ${path}: it holds or is inside majhi's own files.`);
    }
  }
  const { allowWrite, denyWrite } = writeRules(mounts, cfg.list ?? listDir);
  const server = req.isolated === true ? undefined : cfg.server?.();
  return {
    filesystem: {
      allowWrite,
      denyWrite,
      denyRead: unique([...cfg.hidden, ...secret]),
      allowRead: unique([...mounts.map((m) => m.path), ...cfg.readable]),
    },
    network: {
      allowedDomains:
        req.isolated === true
          ? []
          : [...cfg.allowedDomains, ...(server === undefined ? [] : [`${server.host}:${server.port}`])],
      deniedDomains: [],
    },
  };
}

/** One argument for `/bin/sh`, quoted. */
const shellQuote = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

/** What the spawner needs of sandbox-runtime. Tests pass a fake. */
export interface SandboxRuntime {
  initialize(config: SandboxRuntimeConfig): Promise<void>;
  wrapWithSandbox(
    command: string,
    binShell?: string,
    customConfig?: Partial<SandboxRuntimeConfig>,
  ): Promise<string>;
}

/**
 * Starts each run in its own sandbox. The sandbox is set up once, with nothing allowed; each run then
 * passes its own policy. macOS and Linux only: on Windows, sandbox-runtime cannot vary the file rules per
 * command yet.
 */
export function sandboxSpawner(cfg: SandboxRunnerConfig, runtime: SandboxRuntime = SandboxManager): Spawner {
  let ready: Promise<void> | undefined;
  return async (req): Promise<Spawned> => {
    if (process.platform === "win32") {
      throw new Error("The native runner does not run on Windows yet.");
    }
    const policy = runPolicy(req, cfg);
    ready ??= runtime.initialize({
      network: { allowedDomains: [], deniedDomains: [] },
      filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
    });
    await ready;
    const line = [req.command.command, ...req.command.args].map(shellQuote).join(" ");
    const wrapped = await runtime.wrapWithSandbox(line, undefined, policy);
    const child = spawn(wrapped, {
      shell: true,
      env: req.env,
      cwd: req.cwd,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { child, cwd: req.cwd, kill: () => killTree(child) };
  };
}
