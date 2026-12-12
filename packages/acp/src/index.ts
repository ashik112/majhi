/**
 * majhi's side of the Agent Client Protocol: the tool registry, the per-run
 * environment, login commands, and checks that open an ACP session without
 * spending tokens (SPEC 5.1, 5.2, 5.8).
 *
 * This file is the public surface other packages code against. Keep it
 * stable; implementation lives in the modules it re-exports.
 */
import type { AccountModels, HealthCheck, ToolId, ToolInfo } from "@majhi/shared";
import type { Spawner } from "./spawn.ts";

/** A command to spawn: never a shell string. */
export interface Command {
  command: string;
  args: string[];
}

/**
 * The only host values a spawned agent may see. There is no SSH agent socket
 * here: agents have no SSH access, and only majhi's own git uses the socket.
 * The server fills this from its own environment once; nothing else from
 * `process.env` ever reaches an agent.
 */
export interface BaseEnv {
  PATH: string;
  TMPDIR?: string;
  LANG?: string;
  /** Where the image keeps Playwright's browsers, so agents can run browser tests. */
  PLAYWRIGHT_BROWSERS_PATH?: string;
  /**
   * `1` when majhi runs as the desktop app's binary with Electron run as Node. On Windows the app starts the
   * adapters as that binary (no sh wrapper sets it there), so every run carries it, as the wrapper's do elsewhere.
   */
  ELECTRON_RUN_AS_NODE?: string;
}

export interface RuntimeOptions {
  base: BaseEnv;
  /**
   * Replaces the ACP adapter command per tool. Tests point this at the fake
   * agent in `@majhi/acp/testing`; production leaves it empty and uses the
   * adapters installed in the image (`claude-agent-acp`, `codex-acp`).
   */
  adapters?: Partial<Record<ToolId, Command>>;
  /**
   * Replaces the command that reads Claude usage. Tests point this at the fake
   * agent. Codex usage goes through the adapter, so `adapters` covers it.
   */
  usage?: Partial<Record<ToolId, Command>>;
  /**
   * Where Codex's sign-in token is checked against OpenAI's published keys (`url`, and `fetch` to serve them).
   * Production leaves it empty; tests serve a key set of their own.
   */
  jwks?: { url?: string; fetch?: typeof fetch };
  /** Where Claude's sign-in profile is read (`url`, and `fetch` to answer it). Production leaves it empty; tests answer it. */
  claudeProfile?: { url?: string; fetch?: typeof fetch };
  /** Per-step timeout for probes. Default 20 s. */
  timeoutMs?: number;
  /**
   * Where agent sessions run. Default: next to majhi. The server sets `dockerSpawner` when
   * MAJHI_RUNNER=container, so each session runs in its own runner container. Probes, logins and
   * usage reads stay next to majhi: they touch only the account's home.
   */
  spawner?: Spawner;
  /**
   * The environment that makes a Codex session start through majhi's launcher with its PreToolUse hook
   * (`prepareCodexGate`, runner/codex-gate.ts). The server sets it wherever Codex runs outside a runner container,
   * whose image installs the hook itself. It throws when the hook cannot be made to load, and the session then
   * does not start.
   */
  codexGate?: () => Promise<Record<string, string>>;
  /**
   * The agent CLIs installed on this computer, which the adapters start. Set wherever agents run outside a runner
   * container (whose image carries its own); absent, each adapter starts the CLI it brings itself.
   */
  clis?: InstalledClis;
}

/** Finds each tool's installed CLI, looked up again after a few seconds, so an install needs no restart. */
export interface InstalledClis {
  /**
   * The variables that make the tool's adapter start the installed CLI (`CLAUDE_CODE_EXECUTABLE`, `CODEX_PATH`).
   * Rejects with a sentence for the owner when the CLI is not installed.
   */
  env(tool: ToolId): Promise<Record<string, string>>;
  installed(tool: ToolId): Promise<boolean>;
}

/** One account as the runtime needs it. */
export interface AccountRuntime {
  tool: ToolId;
  /**
   * Absolute path of the config home the process uses (`HOME` and the CLI's own variable). For a session this is
   * its workspace's home (`agentHomePath`); for a probe, a login and a usage read it is the account's own folder.
   * Created by the caller.
   */
  home: string;
  /**
   * The account's own folder, set on a session's account (`home` is then a workspace's home): where the sign-in
   * file is shared from and where a new home is seeded from. Absent for a probe, a login and a usage read.
   */
  accountHome?: string;
  /** Plain API key for `api-key` accounts, decrypted by the server just before use. Never logged. */
  apiKey?: string;
}

export interface ToolSpec {
  info: ToolInfo;
  /** `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. */
  configHomeVar: string;
  /**
   * The CLI's sign-in file inside its config home: `.credentials.json` or `auth.json`. The one file of an
   * account that every workspace's home shares, because the CLI rewrites it in place when it refreshes a token.
   */
  signInFile: string;
  /** `ANTHROPIC_API_KEY` or `CODEX_API_KEY`. */
  apiKeyVar: string;
  /**
   * File under the config home where the CLI caches the model list it got from its server, with
   * the models it has replaced. Absent when the tool has none (Claude).
   */
  modelCatalog?: string;
  /** Default adapter command, for example `claude-agent-acp`. */
  adapter: Command;
}

export interface LoginSpec extends Command {
  env: Record<string, string>;
  /** The command as shown to the owner, with env var names but no secrets. */
  display: string;
}

export interface AccountProbe {
  health: HealthCheck;
  /** Signed-in email or account name, when the CLI reports one. */
  signedInAs?: string;
  /** Present when the ACP step succeeded. The caller adds `account`. */
  models?: Omit<AccountModels, "account">;
}

export {
  AGENT_HOMES_DIR,
  agentHomePath,
  existingSignIn,
  INTERNAL_ORG,
  isHomeOrg,
  signInFileOf,
} from "./agent-home.ts";
export { isAuthFailure, looksSignedOut, SignInExpired } from "./auth-failure.ts";
export {
  hostShell,
  type ResolvedCommand,
  resolveCommand,
  CONTAINER_PATHS,
  shellCommand,
  spawnEnv,
} from "./command.ts";
export {
  buildEnv,
  type GitAttribution,
  type GitIdentity,
  RUN_GIT_CONFIG,
  withGitConfig,
  withToolsPath,
} from "./env.ts";
export { type ExecResult, exec, killTree } from "./exec.ts";
export { prepareHome } from "./home.ts";
export { readIdentity, signInExpiresAt } from "./identity.ts";
export { type LimitFailure, limitFailure, limitLine, parseReset } from "./limit-failure.ts";
export { loginCommand } from "./login.ts";
export { cliVersion, probeAccount } from "./probe.ts";
export {
  CODEX_HOOK_KEY,
  type CodexBinary,
  type CodexGateInput,
  type CodexProbe,
  codexGateArgs,
  codexHookCommand,
  prepareCodexGate,
  probeCodex,
} from "./runner/codex-gate.ts";
export {
  dockerRunArgs,
  dockerSpawner,
  dockerTty,
  MAJHI_HOOKS_DIR,
  MAJHI_RUN_CONNECTIONS_DIR,
  MountRefused,
  NETGUARD,
  NETGUARD_CAPS,
  orphanRuns,
  type RunnerConfig,
  type RunnerSpawner,
  removeStaleRunners,
  runMounts,
  type TtyLaunch,
} from "./runner/docker.ts";
export {
  baseConfig,
  PRIVATE_RANGES,
  type RunPolicy,
  runPolicy,
  type SandboxRunnerConfig,
  type SandboxSpawnerConfig,
  sandboxSpawner,
} from "./runner/sandbox.ts";
export { sandboxRunArgs, type WindowsSpawnerConfig, windowsSpawner } from "./runner/windows.ts";
export {
  type AgentSession,
  type McpServerSpec,
  type MediaBlock,
  type PermissionAsk,
  type PromptBlock,
  type SessionEvent,
  type SessionStart,
  type StdioServerSpec,
  startSession,
} from "./session.ts";
export {
  localSpawner,
  type RunMount,
  SKILLS_OVERLAY_DIR,
  type Spawned,
  type Spawner,
  type SpawnRequest,
} from "./spawn.ts";
export { mapClaudeUsage } from "./tools/claude.ts";
export { mapCodexRateLimits } from "./tools/codex.ts";
export { type AccountIdentity, getTool, toolInfos, tools } from "./tools/index.ts";
export type { ContextCap, LimitShapes } from "./tools/types.ts";
export { TurnMeter, type TurnUsage, type UsageMode } from "./turn-usage.ts";
export { readUsage } from "./usage.ts";
