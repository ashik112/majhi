import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { BlockList, isIP, isIPv6 } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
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
 *
 * The network is the runner container's (netguard): the public internet, majhi's own port, and no private,
 * LAN, VPN, link-local or loopback address. A run that must have no network needs a runner container.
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
  /** A folder's entries. Tests pass their own. */
  list?: ((dir: string) => string[]) | undefined;
}

/** The part of sandbox-runtime's config that differs per run. The network is the same for every run. */
export interface RunPolicy {
  filesystem: { allowWrite: string[]; denyWrite: string[]; denyRead: string[]; allowRead: string[] };
}

/**
 * The private ranges netguard refuses (docker/netguard.mjs) that sandbox-runtime does not refuse on its own.
 * It already refuses loopback, `0.0.0.0/8`, link-local, this machine's own addresses and IPv4 carried in IPv6.
 */
export const PRIVATE_RANGES = ["10.0.0.0/8", "100.64.0.0/10", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"];

/**
 * Where nothing is allowed by name. sandbox-runtime turns the network off for an empty list, so without
 * majhi's port the list holds a name that never resolves.
 */
const NOWHERE = "majhi.invalid";

/**
 * The setup every run shares: majhi's own port, the only local address a run reaches (sandbox-runtime exempts
 * a loopback address from its checks only when it is listed here), and no private range.
 */
export function baseConfig(server: { host: string; port: number } | undefined): SandboxRuntimeConfig {
  return {
    network: {
      allowedDomains: server === undefined ? [NOWHERE] : [`${server.host}:${server.port}`],
      deniedDomains: [],
      deniedResolvedAddresses: PRIVATE_RANGES,
    },
    filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
  };
}

/** Never public: what sandbox-runtime refuses for a name, which it does not check for an address. */
const LOCAL_RANGES = [
  "0.0.0.0/8",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "::/128",
  "::1/128",
  "fe80::/10",
  "ff00::/8",
];

/**
 * Asked about every host no list decides: any public host is allowed, as in a runner container
 * (sandbox-runtime refuses an allow list of `*`). A name that resolves to a private address is refused by
 * sandbox-runtime after this answer; an address given as such is refused here, as is this machine's own.
 */
export function allowPublicHost(ownAddresses: string[]): (target: { host: string }) => Promise<boolean> {
  const blocked = new BlockList();
  for (const range of [...LOCAL_RANGES, ...PRIVATE_RANGES]) {
    const [net, prefix] = range.split("/");
    if (net !== undefined) blocked.addSubnet(net, Number(prefix), isIPv6(net) ? "ipv6" : "ipv4");
  }
  for (const address of ownAddresses) blocked.addAddress(address, isIPv6(address) ? "ipv6" : "ipv4");
  return async ({ host }) => {
    const address = host.replace(/^\[(.*)\]$/, "$1").replace(/%.*$/, "");
    const family = isIP(address);
    // sandbox-runtime does not check what `localhost` resolves to.
    if (family === 0) return !/(^|\.)localhost\.?$/i.test(address);
    // IPv4 carried in IPv6. Not a range in the list: BlockList would match every IPv4 address against it.
    if (family === 6 && /^::ffff:/i.test(address)) return false;
    return !blocked.check(address, family === 6 ? "ipv6" : "ipv4");
  };
}

/** This machine's addresses: a run reaches none of them, as from a runner container. */
function machineAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((i) => i.address));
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
 * Which paths a run may write and which it may only read. Docker lets a deeper mount win, so a writable
 * `.git` can hold a read-only `worktrees` that holds the run's own writable entry again. sandbox-runtime
 * does not: a write denial always wins, and on Linux a read-only path is bound over the writable ones inside
 * it. So no granted path may hold one of the other kind. A mount that holds a mount of the other kind is
 * split into its entries, each taking the mount's kind unless it is a mount itself, down to where nothing
 * of the other kind is inside. A file that appears later right inside a split folder is neither.
 * The same path mounted both ways is read-only. Every mount is granted itself, also inside another of its kind:
 * a hidden folder between the two (the owner's home, majhi's) would hide it, and the grant brings it back.
 */
function fileRules(mounts: RunMount[], list: (dir: string) => string[]) {
  const writable = new Map<string, boolean>();
  for (const m of mounts) {
    const path = resolve(m.path);
    writable.set(path, (writable.get(path) ?? true) && m.readOnly !== true);
  }
  const paths = [...writable.keys()];
  const allowWrite: string[] = [];
  const readOnly: string[] = [];
  const place = (path: string, inherited: boolean): void => {
    const own = writable.get(path) ?? inherited;
    if (!paths.some((p) => strictlyInside(p, path) && writable.get(p) !== own)) {
      (own ? allowWrite : readOnly).push(path);
      return;
    }
    for (const entry of list(path)) place(join(path, entry), own);
  };
  for (const path of paths) place(path, writable.get(path) === true);
  return { allowWrite: unique(allowWrite), readOnly: unique(readOnly) };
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
 * when it needs what only a runner container gives: a mount shown at another path, or no network at all.
 */
export function runPolicy(req: SpawnRequest, cfg: SandboxRunnerConfig): RunPolicy {
  // Every run shares sandbox-runtime's one proxy, which cannot tell one run from another when it allows a
  // host. The isolated readers (the map's extraction, PDF export) also run tools of majhi's own image.
  if (req.isolated === true) {
    throw new MountRefused(
      "This step runs in a runner container, with no network: turn the container runner on.",
    );
  }
  const checked = runMounts(req, cfg);
  for (const m of checked) {
    if (m.target !== undefined && resolve(m.target) !== resolve(m.path)) {
      throw new MountRefused(
        `A native run cannot show ${m.path} at ${m.target}: that needs a runner container.`,
      );
    }
  }
  // A scratch run's folder is a throwaway one of its own (the spawner makes it), used in place.
  const mounts = req.scratch === true ? [{ path: req.cwd }, ...checked] : checked;
  const secret = unique([cfg.majhiHome, ...cfg.protectedPaths]);
  for (const r of cfg.readable) {
    const path = resolve(r);
    if (secret.some((s) => inside(s, path) || inside(path, s))) {
      throw new MountRefused(`A run cannot read ${path}: it holds or is inside majhi's own files.`);
    }
  }
  const { allowWrite, readOnly } = fileRules(mounts, cfg.list ?? listDir);
  return {
    filesystem: {
      // Writable paths are readable too: sandbox-runtime binds them back over the hidden folders.
      allowWrite,
      denyWrite: readOnly,
      denyRead: unique([...cfg.hidden, ...secret]),
      allowRead: unique([...readOnly, ...cfg.readable]),
    },
  };
}

/** One argument for `/bin/sh`, quoted. */
const shellQuote = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

/**
 * Runs `$3...` with its own temp folder `$2` as TMPDIR, and with `$1` (majhi's host, or nothing) taken out of
 * NO_PROXY. sandbox-runtime lists loopback there, so clients would call majhi's port directly, which the sandbox
 * cannot reach (Linux gives it its own loopback, macOS refuses local ports): through the proxy, majhi's one port
 * is allowed. NO_PROXY's other entries stay as sandbox-runtime set them.
 */
const RUN_PRELUDE = [
  "set -f",
  "drop=$1; TMPDIR=$2; export TMPDIR; shift 2",
  'if [ -n "$drop" ]; then',
  '  kept=""; IFS=,',
  '  for h in ${NO_PROXY-}; do [ "$h" = "$drop" ] || kept=${kept:+$kept,}$h; done',
  "  NO_PROXY=$kept; no_proxy=$kept; export NO_PROXY no_proxy",
  "fi",
  'exec "$@"',
].join("\n");

/** The command line a run starts with inside the sandbox. */
export function runLine(command: string[], server: { host: string } | undefined, tmp: string): string {
  const argv = command.map(shellQuote).join(" ");
  return `/bin/sh -c ${shellQuote(RUN_PRELUDE)} sh ${shellQuote(server?.host ?? "")} ${shellQuote(tmp)} ${argv}`;
}

/** What the spawner needs of sandbox-runtime. Tests pass a fake. */
export interface SandboxRuntime {
  initialize(config: SandboxRuntimeConfig, ask?: ReturnType<typeof allowPublicHost>): Promise<void>;
  wrapWithSandbox(
    command: string,
    binShell?: string,
    customConfig?: Partial<SandboxRuntimeConfig>,
  ): Promise<string>;
}

/** The spawner's settings: the folders are read again for each run, so a new workspace root is hidden at once. */
export interface SandboxSpawnerConfig extends Omit<SandboxRunnerConfig, "hidden" | "readable"> {
  hidden: () => Promise<string[]>;
  readable: () => Promise<string[]>;
  /** Where majhi answers on this machine, read once, when the first run starts. */
  server: () => { host: string; port: number } | undefined;
}

/**
 * Starts each run in its own sandbox. The sandbox is set up once (`baseConfig`); each run then passes its own
 * file rules. macOS and Linux only: on Windows, sandbox-runtime cannot vary the file rules per command yet.
 *
 * A container has its own `/tmp`; a native run has the machine's, which it may not write. So each run gets an
 * empty temp folder of its own, as TMPDIR, removed when it ends. A scratch run (a probe, a sign-in, a usage read)
 * names a folder like `/tmp` to work in: it works in that temp folder instead.
 */
export function sandboxSpawner(cfg: SandboxSpawnerConfig, runtime: SandboxRuntime = SandboxManager): Spawner {
  let ready: Promise<void> | undefined;
  let server: { host: string; port: number } | undefined;
  // Every run's temp folder sits in this one, which runs may not read: each gets its own back, writable, and
  // never another's (the machine's temp folder is open to anything the user runs).
  let runsTemp: Promise<string> | undefined;
  return async (asked): Promise<Spawned> => {
    if (process.platform === "win32") {
      throw new Error("The native runner does not run on Windows yet.");
    }
    runsTemp ??= mkdtemp(join(tmpdir(), "majhi-runs-")).catch((err: unknown) => {
      runsTemp = undefined;
      throw err;
    });
    const parent = await runsTemp;
    const tmp = await mkdtemp(join(parent, "run-"));
    const removeTmp = () => void rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    const req: SpawnRequest = {
      ...asked,
      // A session's home is its account's own folder, as next to majhi (`sessionRuntime`): it gets that folder
      // and nothing else of majhi's. `runMounts` still refuses any other account's folder.
      ...(asked.account !== undefined && asked.account.accountHome === undefined
        ? { accountFolder: true }
        : {}),
      ...(asked.scratch === true ? { cwd: tmp } : {}),
      mounts: [...(asked.mounts ?? []), { path: tmp }],
    };
    try {
      return await start(req, tmp, removeTmp, parent);
    } catch (err) {
      removeTmp();
      throw err;
    }
  };

  async function start(
    req: SpawnRequest,
    tmp: string,
    removeTmp: () => void,
    runs: string,
  ): Promise<Spawned> {
    const [hidden, readable] = await Promise.all([cfg.hidden(), cfg.readable()]);
    const policy = runPolicy(req, { ...cfg, hidden: [...hidden, runs], readable });
    if (ready === undefined) {
      server = cfg.server();
      // A failed setup is tried again by the next run.
      ready = runtime
        .initialize(baseConfig(server), allowPublicHost(machineAddresses()))
        .catch((err: unknown) => {
          ready = undefined;
          throw err;
        });
    }
    await ready;
    const line = runLine([req.command.command, ...req.command.args], server, tmp);
    const wrapped = await runtime.wrapWithSandbox(line, undefined, policy);
    const child = spawn(wrapped, {
      shell: true,
      env: { ...req.env, TMPDIR: tmp },
      cwd: req.cwd,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.once("exit", removeTmp);
    child.once("error", removeTmp);
    return { child, cwd: req.cwd, kill: () => killTree(child) };
  }
}
