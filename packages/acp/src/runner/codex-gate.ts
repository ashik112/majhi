import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * majhi's PreToolUse hook for Codex outside a runner container. In a runner the hook is managed:
 * `/etc/codex/requirements.toml` (docker/codex/). On the owner's computer Codex takes managed hooks only from
 * `/etc/codex` or device management, so the hook goes in as `-c` overrides through a launcher named in CODEX_PATH
 * (docker/codex/launcher.sh). That "session flags" layer outranks the agent's own config.toml, and no file the
 * agent can write holds it.
 *
 * A hook that is not managed runs only when trusted: Codex compares `hooks.state.<key>.trusted_hash` with the hash
 * it computes. Its recipe is not documented and changes between versions, so majhi asks Codex itself (`hooks/list`)
 * once, passes that hash in the same layer, and asks again, against a config.toml that tries to turn it all off,
 * to see the hook load trusted and enabled with hooks on and unified_exec off. If it does not, no Codex session
 * starts: Codex in full access would run every call without asking. Codex is the one the owner installed, so the
 * check runs again whenever it changes (apps/server/src/runtime/runner/sandbox.ts).
 */

/** The hook's key in the session flags layer: its one PreToolUse group and handler. */
export const CODEX_HOOK_KEY = "/<session-flags>/config.toml:pre_tool_use:0:0";

/** Seconds. As in docker/codex/requirements.toml: longer than the hook script's own deadline, which denies first. */
const HOOK_TIMEOUT_S = 3600;
const PROBE_TIMEOUT_MS = 30_000;

/** What an agent could write into its own config.toml to get past the hook. The overrides must beat all of it. */
const HOSTILE_CONFIG = `[features]
hooks = false
unified_exec = true

[hooks.state.${JSON.stringify(CODEX_HOOK_KEY)}]
enabled = false
trusted_hash = "sha256:0"
`;

/** A path as one shell word: bare when it is plain, single-quoted otherwise. */
function shellWord(path: string): string {
  return /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`;
}

/** The hook's command line: Node running majhi's hook script, both absolute. */
export function codexHookCommand(node: string, hookScript: string): string {
  return `${shellWord(node)} ${shellWord(hookScript)}`;
}

/**
 * The `-c` overrides, flat: `-c`, value, `-c`, value. `trustedHash` is Codex's own hash of the hook (absent on the
 * first ask). `features.hooks` and `features.unified_exec` are pinned as in requirements.toml: without
 * `unified_exec` off, `write_stdin` would type into an open shell with no hook.
 */
export function codexGateArgs(hookCommand: string, trustedHash?: string): string[] {
  // A TOML basic string: JSON's escapes are valid TOML.
  const command = JSON.stringify(hookCommand);
  const args = [
    `hooks={PreToolUse=[{matcher=".*",hooks=[{type="command",command=${command},timeout=${HOOK_TIMEOUT_S}}]}]}`,
    "features.hooks=true",
    "features.unified_exec=false",
  ];
  if (trustedHash !== undefined) {
    // One inline table: Codex splits a `-c` key on every dot, even inside quotes. `enabled` wins over the agent's.
    args.push(
      `hooks.state={${JSON.stringify(CODEX_HOOK_KEY)}={trusted_hash=${JSON.stringify(trustedHash)},enabled=true}}`,
    );
  }
  for (const arg of args) {
    if (arg.includes("\n")) throw new Error("A Codex override cannot hold a line break.");
  }
  return args.flatMap((arg) => ["-c", arg]);
}

/**
 * The installed Codex, as an argv prefix: a native executable alone, or Node and `@openai/codex`'s `bin/codex.js`.
 * All absolute. `node` runs majhi's hook script either way.
 */
export interface CodexBinary {
  command: string[];
  node: string;
}

export interface CodexHookView {
  key: string;
  source: string;
  enabled: boolean;
  trustStatus: string;
  currentHash: string;
}

/** What a Codex app server reports: its hooks, and the two features the hook relies on. */
export interface CodexProbe {
  hooks: CodexHookView[];
  features: { hooks?: unknown; unified_exec?: unknown };
}

/**
 * What `codex app-server` started with `args` reports, in a CODEX_HOME of its own whose config.toml tries to turn
 * the hook off (`HOSTILE_CONFIG`). Asks `hooks/list` and `config/read` once, then ends the server.
 */
export async function probeCodex(codex: CodexBinary, args: string[]): Promise<CodexProbe> {
  const home = await mkdtemp(join(tmpdir(), "majhi-codex-gate-"));
  const work = join(home, "work");
  try {
    await mkdir(work);
    await writeFile(join(home, "config.toml"), HOSTILE_CONFIG);
    return await new Promise<CodexProbe>((resolve, reject) => {
      const [file = "", ...prefix] = codex.command;
      const child = spawn(file, [...prefix, "app-server", ...args], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, CODEX_HOME: home },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stderr = "";
      let buffer = "";
      let hooks: CodexHookView[] | undefined;
      let done = false;
      const timer = setTimeout(() => {
        finish(new Error("Codex did not answer majhi's hook check in time."));
      }, PROBE_TIMEOUT_MS);
      function finish(error: Error | undefined, probe?: CodexProbe) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.kill("SIGKILL");
        if (error !== undefined || probe === undefined) reject(error ?? new Error("Codex gave no answer."));
        else resolve(probe);
      }
      const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
      child.stdin.on("error", () => undefined);
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-2000);
      });
      child.once("error", (err) => finish(err));
      child.once("exit", (code) =>
        finish(
          new Error(`Codex stopped (exit ${code}) before it answered majhi's hook check. ${stderr.trim()}`),
        ),
      );
      child.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 1);
          let message: { id?: unknown; result?: unknown; error?: { message?: string } };
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          if (message.error !== undefined && (message.id === 2 || message.id === 3)) {
            finish(
              new Error(`Codex could not answer majhi's hook check: ${message.error.message ?? "no reason"}`),
            );
            return;
          }
          if (message.id === 1) {
            send({ jsonrpc: "2.0", method: "initialized" });
            send({ jsonrpc: "2.0", id: 2, method: "hooks/list", params: { cwds: [work] } });
          } else if (message.id === 2) {
            const data = (message.result as { data?: { hooks?: CodexHookView[] }[] } | undefined)?.data ?? [];
            hooks = data.flatMap((d) => d.hooks ?? []);
            send({ jsonrpc: "2.0", id: 3, method: "config/read", params: { cwd: work } });
          } else if (message.id === 3) {
            const result = message.result as { config?: { features?: CodexProbe["features"] } } | undefined;
            finish(undefined, { hooks: hooks ?? [], features: result?.config?.features ?? {} });
          }
        }
      });
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "majhi", version: "1" } },
      });
    });
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The environment a native Codex session gets so codex-acp starts Codex through the launcher, with the hook. */
export interface CodexGateInput extends CodexBinary {
  /** docker/codex/launcher.sh, wherever it is installed. */
  launcher: string;
  /** docker/codex/hook.mjs, wherever it is installed. */
  hookScript: string;
}

/**
 * Asks Codex for the hook's hash, then checks that with it the hook loads trusted and enabled, with hooks on and
 * unified_exec off, over an agent config that says otherwise. Throws, with a sentence for the owner, when it does
 * not. `probe` is for tests.
 */
export async function prepareCodexGate(
  input: CodexGateInput,
  probe: (codex: CodexBinary, args: string[]) => Promise<CodexProbe> = probeCodex,
): Promise<Record<string, string>> {
  if (input.command.length === 0 || input.command.some((part) => part === "" || part.includes("\n"))) {
    // The launcher reads the command one argument per line.
    throw new Error("Codex's path is empty or holds a line break, so no Codex session starts here.");
  }
  const command = codexHookCommand(input.node, input.hookScript);
  const ours = (p: CodexProbe) => p.hooks.find((h) => h.key === CODEX_HOOK_KEY);
  const first = ours(await probe(input, codexGateArgs(command)));
  if (first === undefined || first.currentHash === "") {
    throw new Error("Codex did not load majhi's safety hook, so no Codex session starts here.");
  }
  const args = codexGateArgs(command, first.currentHash);
  const checked = await probe(input, args);
  const hook = ours(checked);
  if (hook?.trustStatus !== "trusted" || hook.enabled !== true) {
    throw new Error(
      `Codex loads majhi's safety hook as ${hook?.trustStatus ?? "missing"}, not trusted, so no Codex session starts here.`,
    );
  }
  if (checked.features.hooks !== true || checked.features.unified_exec !== false) {
    throw new Error(
      "Codex does not take majhi's settings for hooks and its open shell, so no Codex session starts here.",
    );
  }
  return {
    CODEX_PATH: input.launcher,
    MAJHI_CODEX_CMD: input.command.join("\n"),
    MAJHI_CODEX_ARGS: args.join("\n"),
  };
}
