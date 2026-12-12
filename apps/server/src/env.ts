import { homedir } from "node:os";
import { delimiter, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RuntimeOptions } from "@majhi/acp";
import { DEFAULT_MAJHI_ORIGIN, expandHome, isAbsolutePath } from "@majhi/shared";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import { formatIssues } from "./platform/errors.ts";
import { defaultHandoffMemory } from "./work/handoff/limits.ts";

/** `apps/web/dist`, found from `apps/server/src` (tsx) and `apps/server/dist` (bundle) alike. */
const DEFAULT_WEB_DIST = fileURLToPath(new URL("../../web/dist", import.meta.url));
/** The repo's `docker/codex`, found the same way: Codex's launcher and hook for native runs. */
const DEFAULT_CODEX_GATE = fileURLToPath(new URL("../../../docker/codex", import.meta.url));

const AbsolutePath = z
  .string()
  .trim()
  .min(1)
  .refine((p) => isAbsolute(p), { message: "Use an absolute path" });

/** A command as a JSON array, `["node","/path/fake-adapter.js"]`, for MAJHI_ADAPTER_CLAUDE and MAJHI_ADAPTER_CODEX. */
const JsonCommand = z
  .string()
  .transform((text, ctx) => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      ctx.addIssue({ code: "custom", message: 'Use a JSON array like ["command","arg"]' });
      return z.NEVER;
    }
  })
  .pipe(z.tuple([z.string().min(1)], z.string()))
  .transform(([command, ...args]) => ({ command, args }));

const EnvSchema = z.object({
  MAJHI_HOST: z.string().trim().min(1).default("127.0.0.1"),
  MAJHI_PORT: z.coerce.number().int().min(1).max(65535).default(7070),
  HOST_HOME: AbsolutePath.optional(),
  MAJHI_HOME: z.string().trim().min(1).optional(),
  MAJHI_WEB_DIST: AbsolutePath.optional(),
  MAJHI_VERSION: z.string().trim().min(1).optional(),
  /** Git commit the image was built from, baked in by the Dockerfile. */
  MAJHI_COMMIT: z.string().trim().min(1).optional(),
  MAJHI_SECRETS_KEY_FILE: AbsolutePath.default("/run/secrets/majhi_key"),
  /** How majhi was installed: `docker` (`make up`, the default) or `desktop` (the app, apps/desktop). */
  MAJHI_INSTALL: z.enum(["docker", "desktop"]).default("docker"),
  /**
   * `on`: the server stops, as on SIGTERM, when its stdin closes. The desktop app on Windows sets it: no signal
   * reaches a child there, and an app that crashes closes the pipe too.
   */
  MAJHI_STDIN_STOP: z.enum(["on", "off"]).default("off"),
  /**
   * The host helper's token, when the process that started this server gave one to it and its helper (the desktop
   * app does, fresh at each launch). Then `host.token` is not read, so no other helper can poll this server.
   */
  MAJHI_HOST_TOKEN: z.string().trim().min(32).optional(),
  /** The SSH agent socket gen-override gave the server, or `off` (DECISIONS). Only `off` is read here. */
  MAJHI_SSH_AGENT: z.string().trim().min(1).optional(),
  MAJHI_ADAPTER_CLAUDE: JsonCommand.optional(),
  MAJHI_ADAPTER_CODEX: JsonCommand.optional(),
  /** Replaces the Claude usage helper, for tests. */
  MAJHI_USAGE_CLAUDE: JsonCommand.optional(),
  /** Offline detection: `http` (default), `off`, or `file:<path>` (offline while the file exists, for tests). */
  MAJHI_NET_PROBE: z
    .string()
    .trim()
    .regex(/^(http|off|file:\/.+)$/, "Use http, off, or file:/absolute/path")
    .optional(),
  /** How often the network probe runs, in ms. Default 20000. */
  MAJHI_NET_PROBE_MS: z.coerce.number().int().min(100).optional(),
  /** Laya in Docker (laya-serve), for machines without the native one. */
  MAJHI_LAYA_URL: z.url().optional(),
  /** Its container, which majhi starts on the first question and stops when idle. */
  MAJHI_LAYA_CONTAINER: z.string().trim().min(1).optional(),
  /**
   * Where agent sessions run: `container` (a runner container per run, the default), `sandbox` (an OS sandbox
   * per run, no Docker: macOS and Linux, see docs/briefs/native-runtime.md) or `local` (next to majhi, with
   * majhi's own file access: only for tests and development, and only when set).
   */
  MAJHI_RUNNER: z.enum(["local", "container", "sandbox"]).default("container"),
  /** With MAJHI_RUNNER=sandbox: more folders no run may read, besides the home, roots and drives. PATH-style list. */
  MAJHI_SANDBOX_HIDE: z.string().optional(),
  /** With MAJHI_RUNNER=sandbox: more folders every run may read, like a tool installed outside PATH. PATH-style list. */
  MAJHI_SANDBOX_READ: z.string().optional(),
  /** On Windows, with MAJHI_RUNNER=sandbox: the host helper, `majhi-host.exe`, whose service runs client workspaces' agents. */
  MAJHI_HOST_BIN: AbsolutePath.optional(),
  /** Tests only: the pipe of a dry client protection service (`majhi-host service run --dry`), in place of the real one. */
  MAJHI_PROTECT_PIPE: z.string().optional(),
  /**
   * With MAJHI_RUNNER=sandbox or local: the folder holding Codex's launcher and hook (`launcher.sh`, `hook.mjs`,
   * from docker/codex). Default: the repo's docker/codex. The desktop app passes its own copy.
   */
  MAJHI_CODEX_GATE: AbsolutePath.optional(),
  /**
   * With MAJHI_RUNNER=sandbox or local: `@openai/codex`'s bin/codex.js. Default: the one beside the codex-acp on
   * PATH. The desktop app passes the Codex it carries; tests a fake one.
   */
  MAJHI_CODEX_JS: AbsolutePath.optional(),
  /** With MAJHI_RUNNER=sandbox or local: the Node that runs Codex and its hook. Default: the first `node` on PATH. */
  MAJHI_CODEX_NODE: AbsolutePath.optional(),
  /**
   * Windows: the host helper, which is Codex's launcher there (MAJHI_CODEX_LAUNCH=1; docker/codex/launcher.sh is a
   * shell script). Without it no Codex session starts on Windows.
   */
  MAJHI_CODEX_LAUNCHER: AbsolutePath.optional(),
  MAJHI_RUNNER_IMAGE: z.string().trim().min(1).default("majhi-runner:dev"),
  /** The image of a workspace's browser container (Chromium), started when a run first needs it. */
  MAJHI_BROWSER_IMAGE: z.string().trim().min(1).default("majhi-browser:dev"),
  /** The image of a workspace's test browser (a Playwright server for a repo's own tests). */
  MAJHI_TEST_BROWSER_IMAGE: z.string().trim().min(1).default("majhi-testbrowser:dev"),
  MAJHI_RUNNER_NETWORK: z.string().trim().min(1).default("majhi-runners"),
  /** `uid:gid` agents run as, the owner's. */
  MAJHI_RUNNER_USER: z
    .string()
    .trim()
    .regex(/^\d+:\d+$/, "Use uid:gid, like 501:20")
    .optional(),
  /** The name runners reach majhi at on their network. */
  MAJHI_RUNNER_MCP_HOST: z.string().trim().min(1).default("majhi-server"),
  /**
   * majhi's address as the owner's browser reaches it, for OAuth callbacks. Compose passes
   * `http://127.0.0.1:${MAJHI_PORT}`, the host-side port, which the server itself cannot see.
   */
  MAJHI_ORIGIN: z.url({ protocol: /^https?$/, error: "Use an http:// URL" }).optional(),
  /** The development frontend may use a separate origin; it never changes OAuth callbacks. */
  MAJHI_BROWSER_ORIGIN: z.url({ protocol: /^https?$/, error: "Use an http:// URL" }).optional(),
  /**
   * Whether this server reads chat apps (Telegram long polling). One reader per bot token: only the real server does,
   * so a preview or a test server never takes the owner's messages. Default: on when agents run in containers.
   */
  MAJHI_CHATS: z.enum(["on", "off"]).optional(),
  /**
   * Windows: `on` offers client protection (a Windows user per client workspace). Off by default until its
   * end-to-end test passes; client runs then start as the owner.
   */
  MAJHI_CLIENT_PROTECTION: z.enum(["on", "off"]).default("off"),
  /** Where Telegram's Bot API is. Only a test or a trial against a fake bot server sets it. */
  MAJHI_TELEGRAM_API: z.url({ protocol: /^https?$/, error: "Use an http:// URL" }).optional(),
  /** Where a Claude sign-in's token is asked who it belongs to. Only for walks with a fake: default Anthropic's own. */
  MAJHI_CLAUDE_PROFILE_URL: z.url({ protocol: /^https?$/, error: "Use an http:// URL" }).optional(),
  /** Where Slack's Web API is. Only a test or a trial against a fake Slack sets it. */
  MAJHI_SLACK_API: z.url({ protocol: /^https?$/, error: "Use an http:// URL" }).optional(),
  /** Memory cap per run, when the owner has not set one in Settings. Unset: a share of the machine (see defaultHandoffMemory). */
  MAJHI_RUNNER_MEMORY: z
    .string()
    .trim()
    .regex(/^\d+[kmg]$/, "Use a size like 4g")
    .optional(),
  /** CPU cap per run: cores one agent run may use. */
  MAJHI_RUNNER_CPUS: z
    .string()
    .trim()
    .regex(/^\d+(\.\d+)?$/, "Use a number of cores like 1")
    .default("1"),
});

export interface ServerEnv {
  host: string;
  port: number;
  /** The owner's home on the host. `~` in majhi.yaml expands against it. */
  hostHome: string;
  /** The config folder holding majhi.yaml. */
  majhiHome: string;
  webDist: string;
  version: string;
  /** Git commit the running image was built from, or `dev` when unknown. */
  commit: string;
  /** File holding the age identity that protects `secrets.age`. It may not exist. */
  secretsKeyFile: string;
  /** `MAJHI_INSTALL`: Docker (`make up`) or the desktop app. Decides what majhi can fix itself and what it advises. */
  install: "docker" | "desktop";
  /** `MAJHI_STDIN_STOP=on`: stop when stdin closes. */
  stdinStop?: boolean;
  /** `MAJHI_HOST_TOKEN`: the helper's token from the environment, used instead of `host.token`. */
  hostToken?: string;
  /** `MAJHI_SSH_AGENT=off`: the owner turned off the SSH agent for majhi's git. */
  sshAgentOff: boolean;
  /** How agent CLIs are started: the only host values they see, and adapter overrides for tests. */
  runtime: RuntimeOptions;
  /** `MAJHI_NET_PROBE`: how majhi checks it is online. */
  netProbe?: string;
  /** `MAJHI_NET_PROBE_MS`. */
  netProbeMs?: number;
  /** Runner isolation (Phase 2c). */
  runner: RunnerEnv;
  /** Laya in Docker (Phase 3), when configured. */
  laya?: { url: string; container?: string };
  /** `MAJHI_ORIGIN` without a trailing slash: where the browser reaches majhi. */
  origin: string;
  browserOrigin?: string;
  /** Chat apps: whether this server reads them, and where Telegram's API is when it is not Telegram's own. */
  chats?: { polling: boolean; telegramApi?: string; slackApi?: string };
}

export interface RunnerEnv {
  mode: "local" | "container" | "sandbox";
  /** With `sandbox`: folders to hide from every run, and to let every run read, besides the ones majhi finds. */
  sandbox: { hide: string[]; read: string[] };
  /** On Windows, with `sandbox`: the host helper that starts client workspaces' runs (client protection), and a test pipe. */
  protect?: { helper: string; pipe?: string };
  /**
   * With `sandbox` and `local`: where Codex's launcher and hook are (`gate`), and Codex itself (`js`) when it is
   * not the one beside codex-acp. Every Codex session there starts through them.
   */
  codex: { gate: string; js?: string; node?: string; launcher?: string };
  image: string;
  /** The browser container's image. */
  browserImage: string;
  /** The test browser container's image. */
  testBrowserImage: string;
  network: string;
  user?: string;
  mcpHost: string;
  memory: string;
  cpus: string;
  /** The docker CLI. */
  docker: string;
  /** PATH and DOCKER_HOST for the docker CLI. Never passed to an agent. */
  cliEnv: Record<string, string>;
}

/** Reads the server settings from environment variables. Throws with one line per bad variable. */
export function parseEnv(source: NodeJS.ProcessEnv = process.env): ServerEnv {
  const result = EnvSchema.safeParse(emptyToUndefined(source));
  if (!result.success) {
    throw new Error(`Invalid environment:\n${formatIssues(result.error).join("\n")}`);
  }
  const env = result.data;
  const hostHome = resolve(env.HOST_HOME ?? homedir());
  const majhiHome = expandHome(env.MAJHI_HOME ?? `${hostHome}/.majhi`, hostHome);
  if (!isAbsolutePath(majhiHome)) {
    throw new Error("Invalid environment:\nMAJHI_HOME: Use an absolute path, or one starting with ~/");
  }
  const adapters: NonNullable<RuntimeOptions["adapters"]> = {};
  if (env.MAJHI_ADAPTER_CLAUDE !== undefined) adapters.claude = env.MAJHI_ADAPTER_CLAUDE;
  if (env.MAJHI_ADAPTER_CODEX !== undefined) adapters.codex = env.MAJHI_ADAPTER_CODEX;
  const usage: NonNullable<RuntimeOptions["usage"]> = {};
  if (env.MAJHI_USAGE_CLAUDE !== undefined) usage.claude = env.MAJHI_USAGE_CLAUDE;
  const claudeProfile =
    env.MAJHI_CLAUDE_PROFILE_URL === undefined
      ? {}
      : { claudeProfile: { url: env.MAJHI_CLAUDE_PROFILE_URL } };
  return {
    host: env.MAJHI_HOST,
    port: env.MAJHI_PORT,
    hostHome,
    majhiHome: resolve(majhiHome),
    webDist: env.MAJHI_WEB_DIST ?? DEFAULT_WEB_DIST,
    version: env.MAJHI_VERSION ?? pkg.version,
    commit: env.MAJHI_COMMIT ?? "dev",
    secretsKeyFile: env.MAJHI_SECRETS_KEY_FILE,
    install: env.MAJHI_INSTALL,
    stdinStop: env.MAJHI_STDIN_STOP === "on",
    ...(env.MAJHI_HOST_TOKEN === undefined ? {} : { hostToken: env.MAJHI_HOST_TOKEN }),
    sshAgentOff: env.MAJHI_SSH_AGENT === "off",
    runtime: { base: baseEnv(source), adapters, usage, ...claudeProfile },
    ...(env.MAJHI_NET_PROBE === undefined ? {} : { netProbe: env.MAJHI_NET_PROBE }),
    ...(env.MAJHI_NET_PROBE_MS === undefined ? {} : { netProbeMs: env.MAJHI_NET_PROBE_MS }),
    ...(env.MAJHI_LAYA_URL === undefined
      ? {}
      : {
          laya: {
            url: env.MAJHI_LAYA_URL,
            ...(env.MAJHI_LAYA_CONTAINER === undefined ? {} : { container: env.MAJHI_LAYA_CONTAINER }),
          },
        }),
    origin: (env.MAJHI_ORIGIN ?? DEFAULT_MAJHI_ORIGIN).replace(/\/+$/, ""),
    browserOrigin: (env.MAJHI_BROWSER_ORIGIN ?? env.MAJHI_ORIGIN ?? DEFAULT_MAJHI_ORIGIN).replace(/\/+$/, ""),
    chats: {
      polling: (env.MAJHI_CHATS ?? (env.MAJHI_RUNNER === "container" ? "on" : "off")) === "on",
      ...(env.MAJHI_TELEGRAM_API === undefined
        ? {}
        : { telegramApi: env.MAJHI_TELEGRAM_API.replace(/\/+$/, "") }),
      ...(env.MAJHI_SLACK_API === undefined ? {} : { slackApi: env.MAJHI_SLACK_API.replace(/\/+$/, "") }),
    },
    runner: {
      mode: env.MAJHI_RUNNER,
      sandbox: { hide: pathList(env.MAJHI_SANDBOX_HIDE), read: pathList(env.MAJHI_SANDBOX_READ) },
      // Client protection is not offered yet (docs/DECISIONS.md): it needs MAJHI_CLIENT_PROTECTION=on.
      ...(env.MAJHI_HOST_BIN === undefined || env.MAJHI_CLIENT_PROTECTION !== "on"
        ? {}
        : {
            protect: {
              helper: env.MAJHI_HOST_BIN,
              ...(env.MAJHI_PROTECT_PIPE === undefined ? {} : { pipe: env.MAJHI_PROTECT_PIPE }),
            },
          }),
      codex: {
        gate: env.MAJHI_CODEX_GATE ?? DEFAULT_CODEX_GATE,
        ...(env.MAJHI_CODEX_JS === undefined ? {} : { js: env.MAJHI_CODEX_JS }),
        ...(env.MAJHI_CODEX_NODE === undefined ? {} : { node: env.MAJHI_CODEX_NODE }),
        ...(env.MAJHI_CODEX_LAUNCHER === undefined ? {} : { launcher: env.MAJHI_CODEX_LAUNCHER }),
      },
      image: env.MAJHI_RUNNER_IMAGE,
      browserImage: env.MAJHI_BROWSER_IMAGE,
      testBrowserImage: env.MAJHI_TEST_BROWSER_IMAGE,
      network: env.MAJHI_RUNNER_NETWORK,
      ...(env.MAJHI_RUNNER_USER === undefined ? {} : { user: env.MAJHI_RUNNER_USER }),
      mcpHost: env.MAJHI_RUNNER_MCP_HOST,
      memory: env.MAJHI_RUNNER_MEMORY ?? defaultHandoffMemory(),
      cpus: env.MAJHI_RUNNER_CPUS,
      docker: "docker",
      cliEnv: {
        PATH: source.PATH || "/usr/local/bin:/usr/bin:/bin",
        ...(source.DOCKER_HOST ? { DOCKER_HOST: source.DOCKER_HOST } : {}),
      },
    },
  };
}

/**
 * PATH, TMPDIR, LANG, PLAYWRIGHT_BROWSERS_PATH and ELECTRON_RUN_AS_NODE from the server's environment, and nothing else. SSH_AUTH_SOCK is
 * left out on purpose: only the server's own git uses it, never an agent run (SPEC 4.5).
 */
export function baseEnv(source: NodeJS.ProcessEnv): RuntimeOptions["base"] {
  const base: RuntimeOptions["base"] = { PATH: source.PATH || "/usr/local/bin:/usr/bin:/bin" };
  if (source.TMPDIR) base.TMPDIR = source.TMPDIR;
  if (source.LANG) base.LANG = source.LANG;
  if (source.PLAYWRIGHT_BROWSERS_PATH) base.PLAYWRIGHT_BROWSERS_PATH = source.PLAYWRIGHT_BROWSERS_PATH;
  // The desktop app runs the adapters with its own binary (apps/desktop/src/rules.ts): without this it would start a
  // second copy of the app instead of running the adapter's JS.
  if (source.ELECTRON_RUN_AS_NODE) base.ELECTRON_RUN_AS_NODE = source.ELECTRON_RUN_AS_NODE;
  return base;
}

/** A PATH-style list of absolute folders. A relative entry means nothing safe here, so it is left out. */
function pathList(value: string | undefined): string[] {
  return (value ?? "").split(delimiter).filter((p) => p !== "" && isAbsolute(p));
}

/** Compose passes unset variables from `.env` as empty strings. Treat them as unset. */
function emptyToUndefined(source: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const key of Object.keys(EnvSchema.shape)) {
    const value = source[key];
    out[key] = value === undefined || value.trim() === "" ? undefined : value;
  }
  return out;
}
