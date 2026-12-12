import { execFile } from "node:child_process";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { dockerSpawner, type RunnerConfig, type RuntimeOptions, removeStaleRunners } from "@majhi/acp";
import type { ServerEnv } from "../../env.ts";
import { errorMessage } from "../../platform/errors.ts";
import { AgentClis } from "./agent-clis.ts";
import { dockerInspect, type Inspect, RunnerNetwork } from "./network.ts";
import {
  codexGate,
  type NativeRunnerInput,
  nativeSpawner,
  type WindowsProtection,
  windowsNativeSpawner,
} from "./sandbox.ts";

const run = promisify(execFile);

/** Share concurrent checks, but retry after either failure or a later image removal. Never pull an image. */
export function localRunnerReady(image: string, inspect: () => Promise<unknown>): () => Promise<void> {
  let checking: Promise<void> | undefined;
  return () => {
    checking ??= inspect()
      .then(() => undefined)
      .catch((err: unknown) => {
        throw new Error(
          `The local agent runner ${image} is unavailable. Use Rebuild majhi on Health to restore it. No agent was started. ${errorMessage(err)}`,
        );
      })
      .finally(() => {
        checking = undefined;
      });
    return checking;
  };
}

export interface Runner {
  network: RunnerNetwork;
  /** How every run container is started, and what it may mount. */
  config: RunnerConfig;
  /** Removes this majhi's runner containers that no live run holds. */
  prune(): Promise<string[]>;
  /** Names of the run containers this majhi's live runs hold. */
  live(): string[];
  /** Removes run containers no live run holds, left by a restart or crash. Returns their names. */
  sweep(): Promise<string[]>;
}

/**
 * Where agent sessions run. With MAJHI_RUNNER=container each session gets its own runner
 * container (Phase 2c); containers a previous majhi left are removed first, and none starts
 * before majhi knows the runner network, so its guard can tell runner requests apart.
 */
export function runnerSetup(
  env: ServerEnv,
  inspect: Inspect | undefined,
  /** The networks a run of a task joins besides the runner network. Bound late by the caller. */
  taskNetworks?: (task: string) => string[],
  /** The task networks' subnets, and where the server answers on the runner network, for netguard. */
  guard: Pick<RunnerConfig, "taskSubnets" | "server"> = {},
  /** With MAJHI_RUNNER=sandbox: majhi's config, for the folders to hide, and where it answers on loopback. */
  native?: Pick<NativeRunnerInput, "config" | "server" | "access" | "workspace"> & {
    /** On Windows: client protection, which starts every sandboxed run as its workspace's own Windows user. */
    protection?: Omit<WindowsProtection, "helper" | "pipe">;
  },
  platform: NodeJS.Platform = process.platform,
): { sessionOptions: RuntimeOptions; runner: Runner | undefined } {
  const r = env.runner;
  // Outside a runner container agents use the Claude Code and Codex the owner installed. `env.runtime` itself, not a
  // copy: what changes on it later (tests swap adapters) still counts.
  const clis =
    r.mode === "container"
      ? undefined
      : new AgentClis({ runtime: env.runtime, home: env.hostHome, codex: r.codex });
  if (r.mode === "sandbox") {
    if (native === undefined || clis === undefined)
      throw new Error("MAJHI_RUNNER=sandbox needs majhi's config and address.");
    const { protection, ...given } = native;
    const input: NativeRunnerInput = {
      majhiHome: env.majhiHome,
      hostHome: env.hostHome,
      secretsKeyFile: env.secretsKeyFile,
      runtime: env.runtime,
      hide: r.sandbox.hide,
      read: r.sandbox.read,
      codexGate: [
        r.codex.gate,
        // On Windows Codex starts through the host helper (MAJHI_CODEX_LAUNCHER), so a client's user must run it.
        ...[r.codex.js, r.codex.node, r.codex.launcher].flatMap((p) => (p === undefined ? [] : [dirname(p)])),
      ],
      clis,
      ...given,
    };
    // Windows has no sandbox-runtime: a client workspace's runs start as its own Windows user (client protection).
    const spawner =
      platform === "win32"
        ? windowsNativeSpawner(input, {
            helper: r.protect?.helper,
            pipe: r.protect?.pipe,
            ready:
              protection?.ready ??
              (async () => {
                throw new Error(
                  "Client protection is not set up in this majhi, so client agents do not start.",
                );
              }),
            // Opt-in: without the protection service, runs start as the owner.
            on: protection?.on ?? (async () => false),
          })
        : nativeSpawner(input);
    return {
      sessionOptions: { ...env.runtime, spawner, clis, codexGate: codexGate(clis, r.codex) },
      runner: undefined,
    };
  }
  // Next to majhi, Codex asks through the same hook. A runner's image installs it itself (docker/codex/).
  if (clis !== undefined) {
    // The same options object as before, not a copy: what changes on it later (tests swap adapters) still counts.
    env.runtime.clis = clis;
    env.runtime.codexGate = codexGate(clis, r.codex);
    return { sessionOptions: env.runtime, runner: undefined };
  }
  const network = new RunnerNetwork(r.network, inspect ?? dockerInspect(r.docker, r.cliEnv));
  const cleaned = removeStaleRunners({ docker: r.docker, cliEnv: r.cliEnv });
  const imageReady = localRunnerReady(r.image, () =>
    run(r.docker, ["image", "inspect", r.image], { env: r.cliEnv, timeout: 10_000, maxBuffer: 64 * 1024 }),
  );
  const config: RunnerConfig = {
    image: r.image,
    network: r.network,
    docker: r.docker,
    user: r.user,
    memory: r.memory,
    cpus: r.cpus,
    cliEnv: r.cliEnv,
    majhiHome: env.majhiHome,
    protectedPaths: [env.secretsKeyFile],
    taskNetworks,
    ...guard,
    ready: async () => {
      await cleaned;
      await imageReady();
      await network.ensure();
    },
  };
  void network.ensure().catch((err: unknown) => console.error(errorMessage(err)));
  const spawner = dockerSpawner(config);
  return {
    sessionOptions: { ...env.runtime, spawner },
    runner: {
      network,
      config,
      prune: () => spawner.prune(),
      live: () => spawner.live(),
      sweep: () => spawner.sweep(),
    },
  };
}
