import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isId } from "@majhi/shared";
import { AGENT_HOMES_DIR, existingSignIn, isHomeOrg } from "../agent-home.ts";
import { killTree } from "../exec.ts";
import {
  type RunMount,
  SKILLS_OVERLAY_DIR,
  type Spawned,
  type Spawner,
  type SpawnRequest,
} from "../spawn.ts";

/**
 * Runner isolation (SPEC 4.2, 6, Phase 2c). Each agent session runs in its own container from the
 * runner image, which mounts only the task folder, the task repos' `.git` folders and its own
 * workspace's agent home (`agent-homes/<org>/<account>`) with the account's sign-in file inside it, at the
 * same absolute paths as on the host. majhi's config folder, the secrets key, the account folders, other
 * workspaces' homes and the Docker socket are never mounted. Secrets reach the run only through its
 * environment, passed by name so they never show in a process list.
 */
export interface RunnerConfig {
  /** The runner image, like `majhi-runner:dev`. */
  image: string;
  /** The Docker network runners join. From it, majhi answers only `/mcp`. */
  network: string;
  /** `uid:gid` the agent runs as: the owner's, so files it writes belong to them. */
  user?: string | undefined;
  /** Memory cap per run, like `4g`. */
  memory?: string | undefined;
  /** CPU cap per run, like `2`: one heavy run (a whole test suite) must not take the machine. */
  cpus?: string | undefined;
  /** Process cap per run. */
  pidsLimit?: number | undefined;
  /** The docker CLI. Default `docker`. */
  docker?: string | undefined;
  /** Environment of the docker CLI itself (PATH, DOCKER_HOST). Never reaches the agent. */
  cliEnv: Record<string, string>;
  /** majhi's config folder. Never mounted; inside it only the run's own agent home and its sign-in file are. */
  majhiHome: string;
  /** Never mounted, and no folder that holds them: the secrets key file, for one. */
  protectedPaths: string[];
  /**
   * Called before each start. Rejects when majhi cannot yet tell runner requests from the
   * owner's, so no runner starts that could reach majhi's API.
   */
  ready?: (() => Promise<void>) | undefined;
  /**
   * Extra networks a run of this task joins when it starts, like the one its service containers
   * run on. Needs Docker Engine 25 (API 1.44), which accepts `--network` more than once.
   */
  taskNetworks?: ((task: string) => string[]) | undefined;
  /**
   * The IPv4 subnets of those task networks, like `192.168.171.0/24`: the only private addresses
   * besides majhi's own server that a run may reach (netguard).
   */
  taskSubnets?: ((task: string) => string[]) | undefined;
  /** Where majhi answers on the runner network: the one private address and port a run may reach. */
  server?: (() => { host: string; port: number } | undefined) | undefined;
}

/** Folders that no run may see, whatever the config says. */
const ALWAYS_PROTECTED = [
  "/var/run/docker.sock",
  "/run/docker.sock",
  "/run/secrets",
  "/proc",
  "/sys",
  "/dev",
  "/etc",
];

export class MountRefused extends Error {}

/**
 * majhi's own git hooks, under its config folder (`<majhiHome>/git-hooks`). They hold only majhi's
 * scripts, no secret, so a run may mount exactly this folder, and only read-only.
 */
export const MAJHI_HOOKS_DIR = "git-hooks";

/**
 * A run's connection files (SPEC 5.14), one folder per run under `<majhiHome>/run/connections`. A run
 * may mount a folder right under it, and only read-only: the server passes only the run's own.
 */
export const MAJHI_RUN_CONNECTIONS_DIR = "run/connections";

/** Each connection's own files, `<majhiHome>/connections/<id>`. Only a browser's `profile` folder is ever mounted. */
const CONNECTIONS_DIR = "connections";

/** Package stores, `<majhiHome>/cache/<org>`. A run mounts only its own workspace's folder, never `cache` itself. */
export const MAJHI_CACHE_DIR = "cache";
const CACHE_ORG = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Command-line tools agents install, `<majhiHome>/tools/<org>`. Same rule as the package store. */
export const MAJHI_TOOLS_DIR = "tools";

/**
 * A project's environment (its installed dependencies), `<majhiHome>/envs/<org>/<project>/<key>`: a run mounts
 * only the one folder of its own workspace and project, read-only. The build of it mounts it writable.
 */
export const MAJHI_ENVS_DIR = "envs";
const isEnvKey = (name: string): boolean =>
  name.length === 16 && [...name].every((c) => (c >= "0" && c <= "9") || (c >= "a" && c <= "f"));

function inside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** The path and, when it exists, where its symlinks lead: both must pass. */
function realForms(path: string): string[] {
  const forms = [resolve(path)];
  try {
    const real = realpathSync(path);
    if (real !== forms[0]) forms.push(real);
  } catch {
    // Missing: Docker would create an empty folder, which exposes nothing.
  }
  return forms;
}

/**
 * The mounts of one run, checked. Throws `MountRefused` when any would expose majhi's config
 * folder (other than the run's own agent home, the account's sign-in file inside it and, read-only,
 * majhi's git hooks), a protected path, or a folder holding one.
 *
 * A session's `account.home` must be `agent-homes/<org>/<account>`. Only a probe, a login or a usage
 * read (`accountFolder`) mounts `accounts/<account>`, and no session ever does. The one file of an
 * account's folder a session gets is its sign-in file, mounted by this function from `account.accountHome`
 * (read-write, because the CLI refreshes tokens in place), never named by a caller's `mounts`.
 */
export function runMounts(
  req: SpawnRequest,
  // Only these two are read; callers may pass a whole runner config.
  cfg: Pick<RunnerConfig, "majhiHome" | "protectedPaths"> & Partial<RunnerConfig>,
): RunMount[] {
  const mounts: RunMount[] = [];
  // The folder itself is mounted writable, unless the run names it in `mounts` (a clean export, read-only).
  const cwdNamed = (req.mounts ?? []).some(
    (m) => m.target === undefined && resolve(m.path) === resolve(req.cwd),
  );
  if (!req.scratch && !cwdNamed) mounts.push({ path: req.cwd });
  if (req.account !== undefined) mounts.push({ path: req.account.home });
  for (const m of req.mounts ?? []) mounts.push(m);

  // Protected paths in both forms too: a symlink into the config folder resolves to its real path,
  // which only matches when the config folder's own path is resolved the same way.
  const majhiHomes = realForms(cfg.majhiHome);
  const accountsDirs = majhiHomes.map((h) => resolve(h, "accounts"));
  const ownHomes = req.account === undefined ? [] : realForms(req.account.home);
  const protectedPaths = [...majhiHomes, ...cfg.protectedPaths.flatMap(realForms), ...ALWAYS_PROTECTED];

  const agentHomesDirs = majhiHomes.map((h) => resolve(h, AGENT_HOMES_DIR));
  // `agent-homes/<org>/<account>`, with ids that cannot climb out: the folder of one workspace and account.
  const isAgentHome = (path: string) =>
    agentHomesDirs.includes(dirname(dirname(path))) &&
    isHomeOrg(basename(dirname(path))) &&
    isId(basename(path));
  const isOwnHome = (path: string) =>
    ownHomes.includes(path) &&
    (req.accountFolder === true ? accountsDirs.includes(dirname(path)) : isAgentHome(path));
  const hooksDirs = majhiHomes.map((h) => resolve(h, MAJHI_HOOKS_DIR));
  const isHooks = (path: string, m: RunMount) => m.readOnly === true && hooksDirs.includes(path);
  const runFolders = majhiHomes.map((h) => resolve(h, MAJHI_RUN_CONNECTIONS_DIR));
  const isRunFolder = (path: string, m: RunMount) =>
    m.readOnly === true && runFolders.includes(dirname(path));
  // A browser connection's profile, read-write: its logins persist, and nothing else of the connection shows.
  const connectionDirs = majhiHomes.map((h) => resolve(h, CONNECTIONS_DIR));
  const isProfile = (path: string) =>
    basename(path) === "profile" && connectionDirs.includes(dirname(dirname(path)));
  // One workspace's package store, read-write: a folder right under `cache`, nothing above or beside it.
  const cacheDirs = majhiHomes.map((h) => resolve(h, MAJHI_CACHE_DIR));
  const isCache = (path: string, m: RunMount) =>
    m.readOnly !== true && cacheDirs.includes(dirname(path)) && CACHE_ORG.test(basename(path));
  const toolsDirs = majhiHomes.map((h) => resolve(h, MAJHI_TOOLS_DIR));
  const isTools = (path: string, m: RunMount) =>
    m.readOnly !== true && toolsDirs.includes(dirname(path)) && CACHE_ORG.test(basename(path));
  // One environment of one project of one workspace: `envs/<org>/<project>/<key>`, with ids that cannot climb out.
  const envsDirs = majhiHomes.map((h) => resolve(h, MAJHI_ENVS_DIR));
  const isEnv = (path: string) =>
    isEnvKey(basename(path)) &&
    envsDirs.includes(dirname(dirname(dirname(path)))) &&
    CACHE_ORG.test(basename(dirname(dirname(path)))) &&
    CACHE_ORG.test(basename(dirname(path)));
  for (const m of mounts) {
    if (!isAbsolute(m.path)) throw new MountRefused(`A run can only mount absolute paths, not ${m.path}.`);
    if (
      m.target !== undefined &&
      (m.readOnly !== true || resolve(m.target) !== resolve(req.cwd, SKILLS_OVERLAY_DIR))
    ) {
      throw new MountRefused(
        `A run can only show a read-only mount at ${SKILLS_OVERLAY_DIR} of its folder, not ${m.target}.`,
      );
    }
    // What a refusal names, in plain words: majhi's own folder, or a protected file like its secrets key.
    const what = (p: string) => (majhiHomes.includes(p) ? "majhi's own folder" : "a file majhi protects");
    for (const path of realForms(m.path)) {
      if (path === "/") throw new MountRefused("An agent cannot be given the whole disk.");
      for (const p of protectedPaths) {
        if (inside(p, path))
          throw new MountRefused(`An agent cannot be given ${path}: it holds ${what(p)} (${p}).`);
        const allowed =
          isOwnHome(path) ||
          isHooks(path, m) ||
          isRunFolder(path, m) ||
          isProfile(path) ||
          isCache(path, m) ||
          isTools(path, m) ||
          isEnv(path);
        if (inside(path, p) && !(majhiHomes.includes(p) && allowed)) {
          throw new MountRefused(`An agent cannot be given ${path}: it is inside ${what(p)} (${p}).`);
        }
      }
    }
  }
  // The account's sign-in file, on its own: the exact file of the account's folder, under its own name inside
  // the run's own agent home, and only when it is a plain file there. An API-key account has none.
  const account = req.account;
  // A probe, a login or a usage read gets the file on its own too, over itself inside the folder. Claude writes
  // its sign-in to a temp file and renames it over the old one when it can, and a renamed file is a new one:
  // every running session keeps the file it mounted, with the refresh token that refresh used up. Over a mount
  // the rename fails and the CLI writes the same file in place, as it does in a session.
  const ownSignIn =
    account === undefined || req.accountFolder !== true
      ? undefined
      : existingSignIn({ ...account, accountHome: account.home });
  if (account !== undefined && ownSignIn !== undefined) {
    if (!realForms(account.home).every((f) => accountsDirs.includes(dirname(f)))) {
      throw new MountRefused(`Only an account's own folder holds its sign-in file, not ${account.home}.`);
    }
    mounts.push({ path: resolve(ownSignIn.source), target: resolve(ownSignIn.source) });
  }
  const signIn = account === undefined || req.accountFolder === true ? undefined : existingSignIn(account);
  if (account !== undefined && account.accountHome !== undefined && signIn !== undefined) {
    const folder = resolve(account.accountHome);
    const homeOk = realForms(account.home).every(isAgentHome) && basename(folder) === basename(account.home);
    const folderOk = realForms(folder).every((f) => accountsDirs.includes(dirname(f)));
    if (!homeOk || !folderOk) {
      throw new MountRefused(`A run can only get the sign-in file of its own account, not ${signIn.source}.`);
    }
    mounts.push({ path: resolve(signIn.source), target: join(resolve(account.home), signIn.name) });
  }
  // Same path twice (a repo inside the task folder) is one mount.
  const seen = new Set<string>();
  return mounts.filter((m) => {
    const key = `${resolve(m.path)}:${m.readOnly === true}:${m.target ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Variables the docker CLI reads for itself. A run's own values for them are passed by value. */
const CLI_OWNED = new Set([
  "PATH",
  "HOME",
  "DOCKER_HOST",
  "DOCKER_CONFIG",
  "DOCKER_CONTEXT",
  "DOCKER_CERT_PATH",
  "DOCKER_TLS_VERIFY",
]);

/** The entry of every run (docker/majhi-netguard in the runner image). */
export const NETGUARD = "majhi-netguard";

/**
 * What the entry needs while it works, dropped before the agent starts: iptables rules, and the
 * switch to the owner's uid with an empty capability set.
 */
export const NETGUARD_CAPS = ["NET_ADMIN", "SETUID", "SETGID", "SETPCAP"];

/**
 * What the entry (majhi-netguard) is told besides the owner's uid: the task's own network subnets,
 * majhi's server and port. Everything else private stays refused.
 */
export function guardArgs(
  subnets: readonly string[],
  server: { host: string; port: number } | undefined,
): string[] {
  return [
    ...subnets.flatMap((s) => ["--allow", s]),
    ...(server === undefined ? [] : ["--server", `${server.host}:${server.port}`]),
  ];
}

/** A network alias of a run: a host name. Part of a comma separated `--network` value, so nothing else gets through. */
const NETWORK_ALIAS = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The only writable place of an isolated run besides its one output mount. */
export const ISOLATED_TMP = "/tmp:rw,noexec,nosuid,nodev,size=512m,mode=1777";

/** The `docker run` arguments for one run. Environment values are passed by name only. */
export function dockerRunArgs(
  req: SpawnRequest,
  cfg: RunnerConfig,
  name: string,
  options: { tty?: boolean; spawner?: string } = {},
): string[] {
  if (req.networkAlias !== undefined && !NETWORK_ALIAS.test(req.networkAlias)) {
    throw new MountRefused(`A run's network name is a host name, not ${req.networkAlias}.`);
  }
  const args = [
    "run",
    options.tty === true ? "-it" : "-i",
    "--rm",
    "--pull=never",
    "--init",
    "--name",
    name,
    "--label",
    "majhi.runner=1",
    ...(options.spawner === undefined ? [] : ["--label", `${SPAWNER_LABEL}=${options.spawner}`]),
    ...(req.task === undefined ? [] : ["--label", `majhi.task=${req.task}`]),
    // An isolated run has no network at all, so neither the runner network nor a task's is joined.
    "--network",
    req.isolated === true ? "none" : cfg.network,
    ...(req.task === undefined || req.isolated === true
      ? []
      : (cfg.taskNetworks?.(req.task) ?? []).flatMap((n) => [
          "--network",
          req.networkAlias === undefined ? n : `name=${n},alias=${req.networkAlias}`,
        ])),
    ...(req.isolated === true ? ["--read-only", "--tmpfs", ISOLATED_TMP] : []),
    "--cap-drop",
    "ALL",
    ...NETGUARD_CAPS.flatMap((c) => ["--cap-add", c]),
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(cfg.pidsLimit ?? 2048),
    "--memory",
    req.limits?.memory ?? cfg.memory ?? "4g",
    "--cpus",
    req.limits?.cpus ?? cfg.cpus ?? "1",
    // A lower weight than the default 1024 when the machine is busy (hand-off checks).
    ...(req.limits?.cpuShares === undefined ? [] : ["--cpu-shares", req.limits.cpuShares]),
  ];
  args.push("--workdir", req.scratch ? "/tmp" : req.cwd);
  const mounts = runMounts(req, cfg);
  if (req.isolated === true && mounts.filter((m) => m.readOnly !== true).length > 1) {
    throw new MountRefused("An isolated run may write to one folder only.");
  }
  for (const m of mounts) {
    const p = resolve(m.path);
    const target = m.target === undefined ? p : resolve(m.target);
    args.push("--mount", `type=bind,source=${p},target=${target}${m.readOnly ? ",readonly" : ""}`);
  }
  for (const key of Object.keys(req.env).sort()) {
    // The CLI needs its own PATH and HOME, so these go by value. They are never secrets.
    args.push("--env", CLI_OWNED.has(key) ? `${key}=${req.env[key]}` : key);
  }
  // The run starts as root only inside majhi-netguard, which closes the route to the owner's own
  // computer and every private network but the task's own, and drops to the owner's uid with no
  // capabilities before the agent starts.
  const subnets = req.task === undefined || req.isolated === true ? [] : (cfg.taskSubnets?.(req.task) ?? []);
  args.push(
    cfg.image,
    NETGUARD,
    cfg.user ?? "0:0",
    ...guardArgs(subnets, req.isolated === true ? undefined : cfg.server?.()),
    "--",
    req.command.command,
    ...req.command.args,
  );
  return args;
}

/** The run's variables the CLI passes on by name. */
function secretValues(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !CLI_OWNED.has(key)));
}

/** Labels each runner container with the spawner that started it, so a prune never touches another majhi's. */
export const SPAWNER_LABEL = "majhi.spawner";

/** The environment of the docker CLI: the CLI's own, with a config folder it can write. */
function cliEnvOf(cfg: Pick<RunnerConfig, "cliEnv">): Record<string, string> {
  return { ...cfg.cliEnv, DOCKER_CONFIG: cfg.cliEnv.DOCKER_CONFIG ?? "/tmp/majhi-docker" };
}

/** How long one docker call of the cleanup may take before it is given up on. */
const CLEANUP_TIMEOUT_MS = 20_000;

/** `docker rm -f`, quietly: the container may be gone already. A hung CLI is killed, not waited for. */
function removeContainers(cfg: Pick<RunnerConfig, "docker" | "cliEnv">, names: string[]): Promise<void> {
  return new Promise((done) => {
    if (names.length === 0) return done();
    const rm = spawn(cfg.docker ?? "docker", ["rm", "-f", ...names], {
      env: cliEnvOf(cfg),
      stdio: "ignore",
      timeout: CLEANUP_TIMEOUT_MS,
    });
    rm.on("error", () => done());
    rm.on("close", () => done());
  });
}

/**
 * Names of runner containers, running or not, with every label in `labels`. Rejects when docker
 * cannot be read (daemon down or restarting, a hung CLI), so a caller can tell that from "none".
 */
function listRunners(cfg: Pick<RunnerConfig, "docker" | "cliEnv">, labels: string[]): Promise<string[]> {
  return new Promise((done, fail) => {
    const filters = ["majhi.runner=1", ...labels].flatMap((l) => ["--filter", `label=${l}`]);
    const ps = spawn(cfg.docker ?? "docker", ["ps", "-a", ...filters, "--format", "{{.Names}}"], {
      env: cliEnvOf(cfg),
      stdio: ["ignore", "pipe", "ignore"],
      timeout: CLEANUP_TIMEOUT_MS,
    });
    let out = "";
    ps.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    ps.on("error", fail);
    ps.on("close", (code) =>
      code === 0 ? done(out.split(/\s+/).filter(Boolean)) : fail(new Error(`docker ps exited with ${code}`)),
    );
  });
}

/** A container a spawner of majhi started for a run: `majhi-run-` and 12 hex digits. Checks and terminals have other names. */
const RUN_CONTAINER = /^majhi-run-[0-9a-f]{12}$/;

/** The names `sweep` would remove: run containers that none of `live` holds. */
export function orphanRuns(names: readonly string[], live: readonly string[]): string[] {
  return names.filter((n) => RUN_CONTAINER.test(n) && !live.includes(n));
}

/** A spawner of runner containers that knows which of them still belong to a live run. */
export interface RunnerSpawner extends Spawner {
  /** Containers of runs that are still live. */
  live(): string[];
  /**
   * Removes this spawner's containers that no live run holds: one whose `docker run` CLI died,
   * or that the daemon created after a kill. Returns their names.
   */
  prune(): Promise<string[]>;
  /**
   * Removes run containers that no live run holds, whichever majhi started them: the ones a
   * restart or crash left behind, which keep burning CPU while majhi counts no run. Checks and
   * terminals are left alone. Returns their names; docker being unreadable returns none.
   */
  sweep(): Promise<string[]>;
}

/**
 * Starts each run in its own runner container, and removes the container when the run is killed
 * or its docker CLI exits, so no container outlives its run.
 */
export function dockerSpawner(cfg: RunnerConfig): RunnerSpawner {
  const id = randomBytes(6).toString("hex");
  const live = new Set<string>();
  const spawner = async (req: SpawnRequest): Promise<Spawned> => {
    await cfg.ready?.();
    const name = `majhi-run-${randomBytes(6).toString("hex")}`;
    const args = dockerRunArgs(req, cfg, name, { spawner: id });
    live.add(name);
    // The CLI reads the values of `--env NAME` from its own environment.
    const child = spawn(cfg.docker ?? "docker", args, {
      env: { ...secretValues(req.env), ...cliEnvOf(cfg) },
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let removed = false;
    const remove = () => {
      live.delete(name);
      if (removed) return;
      removed = true;
      // Killing the CLI does not stop the container; removing it does.
      void removeContainers(cfg, [name]);
    };
    // The CLI died (a crash, a lost daemon connection): the container may still run.
    child.once("close", remove);
    child.once("error", remove);
    return {
      child,
      cwd: req.scratch ? "/tmp" : req.cwd,
      kill() {
        killTree(child);
        remove();
      },
    };
  };
  return Object.assign(spawner, {
    live: () => [...live],
    async prune(): Promise<string[]> {
      const listed = await listRunners(cfg, [`${SPAWNER_LABEL}=${id}`]).catch(() => []);
      const stale = listed.filter((n) => !live.has(n));
      await removeContainers(cfg, stale);
      return stale;
    },
    async sweep(): Promise<string[]> {
      const orphans = orphanRuns(await listRunners(cfg, []).catch(() => []), [...live]);
      await removeContainers(cfg, orphans);
      return orphans;
    },
  });
}

/** A shell for a person in a runner container: the command for a pty, and how to stop it. */
export interface TtyLaunch {
  command: string;
  args: string[];
  /** The environment of the docker CLI in the pty. The container's own comes from the arguments. */
  env: Record<string, string>;
  /** Removes the container. Killing the CLI does not stop it. Safe to call twice. */
  stop(): void;
}

/**
 * How a terminal starts in a runner container: the same image, network, user, limits and mount
 * rules as a run, with a tty. `req.account` is normally absent, so no account home is mounted.
 */
export function dockerTty(cfg: RunnerConfig): (req: SpawnRequest) => Promise<TtyLaunch> {
  const docker = cfg.docker ?? "docker";
  return async (req) => {
    await cfg.ready?.();
    const name = `majhi-term-${randomBytes(6).toString("hex")}`;
    let removed = false;
    return {
      command: docker,
      args: dockerRunArgs(req, cfg, name, { tty: true }),
      env: { ...secretValues(req.env), ...cliEnvOf(cfg) },
      stop() {
        if (removed) return;
        removed = true;
        void removeContainers(cfg, [name]);
      },
    };
  };
}

/**
 * Removes runner containers a previous majhi left behind (a crash, a restart). At start majhi
 * runs nothing yet, so every runner container is stale. Docker may not answer yet while the
 * machine or the daemon is coming back, so an unreadable docker is tried again a few times
 * before giving up (the sweep of the machine sensor then catches what is left).
 */
export async function removeStaleRunners(
  cfg: Pick<RunnerConfig, "docker" | "cliEnv">,
  retry: { attempts?: number; waitMs?: number } = {},
): Promise<void> {
  const attempts = retry.attempts ?? 4;
  for (let i = 1; i <= attempts; i++) {
    try {
      await removeContainers(cfg, await listRunners(cfg, []));
      return;
    } catch (err) {
      if (i === attempts) {
        console.error(`Could not remove runner containers left by a previous majhi: ${String(err)}`);
        return;
      }
      await new Promise((r) => setTimeout(r, (retry.waitMs ?? 3_000) * i));
    }
  }
}
