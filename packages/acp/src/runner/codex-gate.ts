import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * majhi's PreToolUse hook for Codex in a native run (no runner container). In a runner the hook is managed:
 * `/etc/codex/requirements.toml` (docker/codex/). On the owner's computer Codex takes managed hooks only from
 * `/etc/codex` or device management, so the hook goes in as `-c` overrides through a launcher named in CODEX_PATH
 * (docker/codex/launcher.sh). That "session flags" layer outranks the agent's own config.toml, and no file the
 * agent can write holds it.
 *
 * A hook that is not managed runs only when trusted: Codex compares `hooks.state.<key>.trusted_hash` with the hash
 * it computes. Its recipe is not documented and changes between versions, so majhi asks Codex itself (`hooks/list`)
 * once, passes that hash in the same layer, and asks again to see the hook load trusted and enabled. If it does
 * not, no Codex session starts natively: Codex in full access would run every call without asking.
 */

/** The hook's key in the session flags layer: its one PreToolUse group and handler. */
export const CODEX_HOOK_KEY = "/<session-flags>/config.toml:pre_tool_use:0:0";

/** Seconds. As in docker/codex/requirements.toml: longer than the hook script's own deadline, which denies first. */
const HOOK_TIMEOUT_S = 3600;
const PROBE_TIMEOUT_MS = 30_000;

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

/** Where Codex is: Node and `@openai/codex`'s `bin/codex.js`, both absolute. */
export interface CodexBinary {
  node: string;
  codexJs: string;
}

export interface CodexHookView {
  key: string;
  source: string;
  enabled: boolean;
  trustStatus: string;
  currentHash: string;
}

/**
 * What `codex app-server` started with `args` lists as hooks, in an empty CODEX_HOME. Answers the JSON-RPC
 * `hooks/list` once and ends the server.
 */
export async function listCodexHooks(codex: CodexBinary, args: string[]): Promise<CodexHookView[]> {
  const home = await mkdtemp(join(tmpdir(), "majhi-codex-gate-"));
  const work = join(home, "work");
  try {
    await mkdir(work);
    return await new Promise<CodexHookView[]>((resolve, reject) => {
      const child = spawn(codex.node, [codex.codexJs, "app-server", ...args], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, CODEX_HOME: home },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stderr = "";
      let buffer = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("Codex did not list its hooks in time."));
      }, PROBE_TIMEOUT_MS);
      const finish = (error: Error | undefined, hooks?: CodexHookView[]) => {
        clearTimeout(timer);
        child.kill();
        if (error !== undefined) reject(error);
        else resolve(hooks ?? []);
      };
      const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-2000);
      });
      child.once("error", (err) => finish(err));
      child.once("exit", (code) =>
        finish(new Error(`Codex stopped (exit ${code}) before it listed its hooks. ${stderr.trim()}`)),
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
          if (message.id === 1) {
            send({ jsonrpc: "2.0", method: "initialized" });
            send({ jsonrpc: "2.0", id: 2, method: "hooks/list", params: { cwds: [work] } });
          } else if (message.id === 2) {
            if (message.error !== undefined) {
              finish(
                new Error(`Codex could not list its hooks: ${message.error.message ?? "no reason given"}`),
              );
              return;
            }
            const data = (message.result as { data?: { hooks?: CodexHookView[] }[] } | undefined)?.data ?? [];
            finish(
              undefined,
              data.flatMap((d) => d.hooks ?? []),
            );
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
 * Asks Codex for the hook's hash, then checks that with it the hook loads trusted and enabled. Throws, with a
 * sentence for the owner, when it does not. `list` is for tests.
 */
export async function prepareCodexGate(
  input: CodexGateInput,
  list: (codex: CodexBinary, args: string[]) => Promise<CodexHookView[]> = listCodexHooks,
): Promise<Record<string, string>> {
  const command = codexHookCommand(input.node, input.hookScript);
  const ours = (hooks: CodexHookView[]) => hooks.find((h) => h.key === CODEX_HOOK_KEY);
  const first = ours(await list(input, codexGateArgs(command)));
  if (first === undefined || first.currentHash === "") {
    throw new Error("Codex did not load majhi's safety hook, so no Codex session starts here.");
  }
  const args = codexGateArgs(command, first.currentHash);
  const second = ours(await list(input, args));
  if (second?.trustStatus !== "trusted" || second.enabled !== true) {
    throw new Error(
      `Codex loads majhi's safety hook as ${second?.trustStatus ?? "missing"}, not trusted, so no Codex session starts here.`,
    );
  }
  return {
    CODEX_PATH: input.launcher,
    MAJHI_CODEX_NODE: input.node,
    MAJHI_CODEX_JS: input.codexJs,
    MAJHI_CODEX_ARGS: args.join("\n"),
  };
}
