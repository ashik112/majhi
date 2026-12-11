import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { exec, killTree, type Spawned } from "@majhi/acp";
import { SqlNameSchema } from "@majhi/shared";
import { errorMessage } from "../../platform/errors.ts";
import {
  assertNoHostPaths,
  assertSafe,
  ContainerRefused,
  type DockerParts,
  dockerArgv,
  GUARD_SCRIPT,
  type HostPaths,
  isIpv4Cidr,
  type Safety,
  takeEnv,
} from "./args.ts";
import { LABEL } from "./names.ts";
import { writePrivateFile } from "./private-file.ts";
import { assertTaskArgv } from "./task-docker.ts";

/** A short call, like `docker ps`, waits this long at most. */
const EXEC_TIMEOUT_MS = 30_000;

/** Names majhi removes or connects by name: its own containers, networks, volumes, builders and images. */
const OWN_NAME = /^majhi-[a-z0-9][a-z0-9-]*$/;

export interface DockerCliOptions extends HostPaths {
  /** The docker CLI. Default `docker`. */
  docker?: string | undefined;
  /** PATH and DOCKER_HOST, from `env.runner.cliEnv`. Never the agent's environment. */
  cliEnv: Record<string, string>;
}

/** What a task's own `docker` call printed, and how it ended. `code` is null when it was killed at the timeout. */
export interface TaskCallResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** The most of a task call's output kept, from the end: a failed build says why last. */
const TASK_OUTPUT_KEEP = 256 * 1024;

/** A task's own call (a build, a test run in a container) waits this long at most. */
const TASK_CALL_TIMEOUT_MS = 20 * 60_000;

/** The result of a short call. */
export interface DockerResult {
  stdout: string;
  stderr: string;
}

/** The guard script of the runner image, which `guard` runs as root in a container that holds NET_ADMIN. */
const GUARD_NODE = "/usr/local/bin/node";

/** What netguard `--hold` prints once its rules are set. */
const GUARD_READY = "majhi-netguard ready";
const HOLD_WAIT_MS = 30_000;
const GUARD_TIMEOUT_MS = 60_000;
const HOLD_POLL_MS = 120;

const CONTAINER_ID = /^[0-9a-f]{12,64}$/;

/** Calls that only read. */
const READ_VERBS = new Set([
  "ps",
  "port",
  "inspect",
  "image inspect",
  "image ls",
  "volume inspect",
  "volume ls",
  "network inspect",
  "network ls",
  "buildx inspect",
  "buildx ls",
  "system df",
]);
/** Calls that remove what majhi made: only `majhi-` names and container ids, and these flags. */
const REMOVE_VERBS = new Set([
  "rm",
  "image rm",
  "volume rm",
  "network rm",
  "network disconnect",
  "buildx rm",
  "buildx stop",
]);
const REMOVE_FLAGS = new Set(["-f", "--force", "-v"]);

function verbOf(args: readonly string[]): string {
  const first = args[0] ?? "";
  return ["ps", "port", "inspect", "rm", "logs"].includes(first) ? first : `${first} ${args[1] ?? ""}`.trim();
}

/** The age filter of a build cache prune, in hours. */
const PRUNE_UNTIL = /^until=[1-9][0-9]{0,4}h$/;

/** Throws unless the call only reads, or only removes what majhi made. Creating goes through `create` and `attached`. */
export function assertReadOrRemove(args: readonly string[]): void {
  const verb = verbOf(args);
  if (READ_VERBS.has(verb)) return;
  if (verb === "logs") {
    // The end of the output of a majhi container: a holder says when its guard is set.
    const [, tailFlag, tail = "", name = "", ...rest] = args;
    if (tailFlag !== "--tail" || !/^[0-9]{1,4}$/.test(tail) || !OWN_NAME.test(name) || rest.length > 0) {
      throw new ContainerRefused("Only the last lines of a majhi container's output can be read.");
    }
    return;
  }
  if (verb === "buildx prune") {
    // Exactly one shape: the cache of a majhi builder, by age. Never the default builder, never --all.
    const [, , builderFlag, builder = "", force, filterFlag, filter = "", ...rest] = args;
    if (
      builderFlag !== "--builder" ||
      !OWN_NAME.test(builder) ||
      force !== "--force" ||
      filterFlag !== "--filter" ||
      !PRUNE_UNTIL.test(filter) ||
      rest.length > 0
    ) {
      throw new ContainerRefused("Only the old build cache of a majhi builder can be pruned.");
    }
    return;
  }
  if (!REMOVE_VERBS.has(verb)) throw new ContainerRefused(`The docker command ${verb} is not allowed.`);
  const rest = args.slice(verb.split(" ").length);
  for (const arg of rest) {
    if (arg.startsWith("-")) {
      if (!REMOVE_FLAGS.has(arg)) throw new ContainerRefused(`The docker flag ${arg} is not allowed.`);
    } else if (!OWN_NAME.test(arg) && !CONTAINER_ID.test(arg)) {
      throw new ContainerRefused(`${arg} is not something of majhi's to remove.`);
    }
  }
}

/**
 * The docker CLI as majhi's server uses it for agents' containers. The environment is the CLI's own
 * (`cliEnv`) plus a config folder in `<majhiHome>/cache/docker`, where buildx keeps the metadata of the
 * task builders across restarts. Every argument of every call is scanned for host paths that no
 * container may see. Three doors, so no caller can send a call nobody checked:
 * - `exec`: reads and removals of `majhi-` things and container or image ids, and the old cache of a `majhi-` builder.
 * - `connect`: a container to a task's own network.
 * - `create` and `attached`: take `DockerParts` and run `assertSafe` themselves.
 */
export class DockerCli {
  private readonly docker: string;
  private readonly env: Record<string, string>;
  private readonly configDir: string;
  /** Removals in flight by container name: a new start with the same name waits for its removal. */
  private readonly removals = new Map<string, Promise<void>>();

  constructor(private readonly options: DockerCliOptions) {
    this.docker = options.docker ?? "docker";
    this.configDir = join(options.majhiHome, "cache", "docker");
    this.env = { ...options.cliEnv, DOCKER_CONFIG: this.configDir };
  }

  /** A read (`ps`, `inspect`, `port`, `ls`) or a removal of majhi's own things. */
  exec(args: readonly string[], options: { timeoutMs?: number } = {}): Promise<DockerResult> {
    assertReadOrRemove(args);
    return this.raw(args, options.timeoutMs);
  }

  /**
   * A call from a task's own script (`docker run`, `exec`, `logs`, `rm` and a few more, see
   * `task-docker.ts`), after `assertTaskArgv`. A call that fails still returns: the script wants its
   * exit code and output.
   */
  task(
    args: readonly string[],
    safety: Safety,
    allowedImages: readonly string[],
    options: { timeoutMs?: number } = {},
  ): Promise<TaskCallResult> {
    assertTaskArgv(args, safety, allowedImages);
    assertNoHostPaths(args, this.options);
    return this.tail(args, options.timeoutMs ?? TASK_CALL_TIMEOUT_MS);
  }

  /**
   * Starts the holder of a task container (detached) and returns when its network guard says it is
   * set. The container then starts in the holder's network namespace, so it never runs a moment
   * without the guard. A holder that does not come up is removed and the reason is thrown.
   */
  async hold(parts: DockerParts, safety: Safety, options: { waitMs?: number } = {}): Promise<void> {
    if (parts.verb.join(" ") !== "run" || !parts.flags.includes("majhi.container=taskhold")) {
      throw new ContainerRefused("hold starts the holder of a task container only.");
    }
    assertSafe(parts, safety);
    const name = parts.flags[parts.flags.indexOf("--name") + 1] ?? "";
    await this.removals.get(name);
    await this.raw(dockerArgv(parts));
    const deadline = Date.now() + (options.waitMs ?? HOLD_WAIT_MS);
    let said = "";
    try {
      while (Date.now() < deadline) {
        said = await this.raw(["logs", "--tail", "20", name]).then(
          (out) => out.stdout + out.stderr,
          (err: unknown) => errorMessage(err),
        );
        if (said.includes(GUARD_READY)) return;
        const running = await this.raw(["inspect", "--format", "{{.State.Running}}", name]).then(
          (out) => out.stdout.trim() === "true",
          () => false,
        );
        if (!running) break;
        await new Promise((done) => setTimeout(done, HOLD_POLL_MS));
      }
    } catch (err) {
      this.remove(name);
      throw err;
    }
    this.remove(name);
    throw new ContainerRefused(
      `The network guard of ${name} did not start.${said.trim() === "" ? "" : ` ${said.trim().split("\n").slice(-3).join(" ")}`}`,
    );
  }

  /**
   * Sets netguard's rules in the network namespace of a task's builder, where the `RUN` steps of a
   * build run: a one-shot container shares that namespace, applies the rules and exits. The call is
   * fixed (`builderGuardRunArgs`); only the task and the id in its name vary.
   */
  async guardBuilder(parts: DockerParts, safety: Safety): Promise<void> {
    if (parts.verb.join(" ") !== "run" || !parts.flags.includes("majhi.container=builderguard")) {
      throw new ContainerRefused("guardBuilder runs a builder guard only.");
    }
    assertSafe(parts, safety);
    await this.raw(dockerArgv(parts), GUARD_TIMEOUT_MS);
  }

  /** Puts a container on the network of its task. Nothing else can be connected. */
  async connect(network: string, container: string): Promise<DockerResult> {
    if (!OWN_NAME.test(network)) throw new ContainerRefused(`${network} is not a network of majhi's.`);
    if (!OWN_NAME.test(container) && !CONTAINER_ID.test(container)) {
      throw new ContainerRefused(`${container} cannot be connected.`);
    }
    // Only a project's environment network, found by its label: never the runners' network or a preview's.
    const kind = (
      await this.raw(["network", "inspect", "--format", `{{index .Labels "${LABEL.container}"}}`, network])
    ).stdout.trim();
    if (kind !== "network") throw new ContainerRefused(`${network} is not the network of a project.`);
    return this.raw(["network", "connect", network, container]);
  }

  /**
   * Makes or drops a task's copy of a project's database inside one of majhi's Postgres containers
   * (`branch-db.ts`). The statement is fixed here; only the container, the role and two database names
   * vary, and each is checked.
   */
  copyDatabase(
    container: string,
    action: { user: string; database: string } & ({ template: string } | { drop: true }),
  ): Promise<DockerResult> {
    if (!OWN_NAME.test(container)) throw new ContainerRefused(`${container} is not a container of majhi's.`);
    const user = SqlNameSchema.parse(action.user);
    const database = SqlNameSchema.parse(action.database);
    const sql =
      "template" in action
        ? `CREATE DATABASE "${database}" TEMPLATE "${SqlNameSchema.parse(action.template)}"`
        : `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`;
    return this.raw(
      ["exec", container, "psql", "-U", user, "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", sql],
      EXEC_TIMEOUT_MS,
    );
  }

  /**
   * Sets the network guard of a running runner or preview holder again (docker/netguard.mjs
   * `--refresh`): the task network it joined after it started is the one private network it may
   * reach. The command is fixed; only the container, the subnets and majhi's own address vary.
   */
  guard(
    container: string,
    subnets: readonly string[],
    server: { host: string; port: number } | undefined,
  ): Promise<DockerResult> {
    if (!OWN_NAME.test(container) && !CONTAINER_ID.test(container)) {
      throw new ContainerRefused(`${container} has no network guard of majhi's.`);
    }
    if (!subnets.every(isIpv4Cidr)) throw new ContainerRefused("A guard takes IPv4 subnets only.");
    if (server !== undefined && (!OWN_NAME.test(server.host) || !Number.isInteger(server.port))) {
      throw new ContainerRefused("A guard names majhi's own server only.");
    }
    return this.raw([
      "exec",
      "--user",
      "0",
      container,
      GUARD_NODE,
      GUARD_SCRIPT,
      "--refresh",
      ...subnets.flatMap((cidr) => ["--allow", cidr]),
      ...(server === undefined ? [] : ["--server", `${server.host}:${server.port}`]),
    ]);
  }

  /** Makes a builder, a network or a volume, after `assertSafe`. */
  create(parts: DockerParts, safety: Safety, options: { timeoutMs?: number } = {}): Promise<DockerResult> {
    if (!["buildx create", "network create", "volume create"].includes(parts.verb.join(" "))) {
      throw new ContainerRefused(`${parts.verb.join(" ")} is not a create call.`);
    }
    assertSafe(parts, safety);
    return this.raw(dockerArgv(parts), options.timeoutMs);
  }

  /**
   * Starts a `docker run` or `docker buildx build` that runs attached (no `-d`): its output is the
   * process's output. `kill()` stops the CLI and removes the container of a run (a build has none),
   * and a new start with the same name waits for that removal.
   */
  async attached(parts: DockerParts, safety: Safety, options: { cwd?: string } = {}): Promise<Spawned> {
    const verb = parts.verb.join(" ");
    if (verb !== "run" && verb !== "buildx build") throw new ContainerRefused(`${verb} cannot run attached.`);
    assertSafe(parts, safety);
    const at = parts.flags.indexOf("--name");
    const name = verb === "run" ? parts.flags[at + 1] : undefined;
    await mkdir(this.configDir, { recursive: true });
    if (name !== undefined) await this.removals.get(name);
    // The values of `--env NAME=value` go in a file docker reads, not on its command line and not in its environment.
    const moved = takeEnv(parts);
    const envFile = moved.text === "" ? undefined : await writePrivateFile("majhi-env-", "env", moved.text);
    const argv = dockerArgv(
      envFile === undefined
        ? moved.parts
        : { ...moved.parts, flags: ["--env-file", envFile.file, ...moved.parts.flags] },
    );
    const child = spawn(this.docker, argv, {
      env: this.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    // The CLI reads the file as it starts; it goes when the CLI ends, or never started.
    child.once("exit", () => void envFile?.cleanup());
    child.once("error", () => void envFile?.cleanup());
    let killed = false;
    return {
      child,
      cwd: options.cwd ?? "/",
      kill: () => {
        killTree(child);
        if (killed) return;
        killed = true;
        // Killing the CLI does not stop the container; removing it does. Its anonymous volume goes too.
        if (name !== undefined) this.remove(name);
      },
    };
  }

  private async tail(args: readonly string[], timeoutMs: number): Promise<TaskCallResult> {
    await mkdir(this.configDir, { recursive: true });
    return await new Promise<TaskCallResult>((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const keep = (text: string) =>
        text.length > TASK_OUTPUT_KEEP * 2 ? text.slice(-TASK_OUTPUT_KEEP) : text;
      const child = spawn(this.docker, [...args], {
        env: this.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutMs);
      child.stdout.on("data", (d: Buffer) => {
        stdout = keep(stdout + d.toString());
      });
      child.stderr.on("data", (d: Buffer) => {
        stderr = keep(stderr + d.toString());
      });
      const done = (code: number | null, extra = "") => {
        clearTimeout(timer);
        resolve({
          code: timedOut ? null : code,
          stdout: stdout.slice(-TASK_OUTPUT_KEEP),
          stderr: (stderr + extra).slice(-TASK_OUTPUT_KEEP),
        });
      };
      child.on("error", (err) => done(null, err.message));
      child.on("close", (code) => done(code));
    });
  }

  private async raw(args: readonly string[], timeoutMs: number = EXEC_TIMEOUT_MS): Promise<DockerResult> {
    assertNoHostPaths(args, this.options);
    await mkdir(this.configDir, { recursive: true });
    const result = await exec(this.docker, [...args], this.env, timeoutMs);
    if (result.error !== undefined || result.code !== 0) {
      const detail = result.error ?? (result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`);
      throw new Error(
        `docker ${args.slice(0, 2).join(" ")} failed: ${detail.split("\n").slice(-3).join(" ")}`,
      );
    }
    return { stdout: result.stdout, stderr: result.stderr };
  }

  /** `docker rm -f -v <name>`, and what a start of the same name waits for. */
  private remove(name: string): void {
    const removal = this.exec(["rm", "-f", "-v", name]).then(
      () => undefined,
      (err: unknown) => {
        // A container that ended by itself is already gone (--rm).
        if (!errorMessage(err).includes("No such container")) console.error(errorMessage(err));
      },
    );
    const tracked = removal.finally(() => {
      if (this.removals.get(name) === tracked) this.removals.delete(name);
    });
    this.removals.set(name, tracked);
  }
}
