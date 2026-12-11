import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { CODEX_HOOK_KEY, type CodexHookView, codexGateArgs, prepareCodexGate } from "./codex-gate.ts";

const run = promisify(execFile);
const LAUNCHER = fileURLToPath(new URL("../../../../docker/codex/launcher.sh", import.meta.url));
const HASH = "sha256:0123";

const input = {
  node: "/opt/node/bin/node",
  codexJs: "/opt/codex/bin/codex.js",
  launcher: "/opt/majhi/codex/launcher.sh",
  hookScript: "/opt/majhi/codex/hook.mjs",
};

/** A Codex that lists majhi's hook with `trust` once it is given a trusted hash, and as untrusted before. */
function fakeCodex(trust: string, enabled = true) {
  const calls: string[][] = [];
  const list = async (_codex: unknown, args: string[]): Promise<CodexHookView[]> => {
    calls.push(args);
    const trusted = args.some((a) => a.startsWith("hooks.state="));
    return [
      {
        key: CODEX_HOOK_KEY,
        source: "sessionFlags",
        enabled,
        trustStatus: trusted ? trust : "untrusted",
        currentHash: HASH,
      },
    ];
  };
  return { calls, list };
}

describe("Codex's hook in a native run", () => {
  it("passes the hook, its features and Codex's own hash, once Codex shows the hook trusted", async () => {
    const codex = fakeCodex("trusted");
    const env = await prepareCodexGate(input, codex.list);
    expect(env.CODEX_PATH).toBe(input.launcher);
    const args = (env.MAJHI_CODEX_ARGS ?? "").split("\n");
    expect(args).toEqual(codexGateArgs("/opt/node/bin/node /opt/majhi/codex/hook.mjs", HASH));
    expect(args).toContain("features.unified_exec=false");
    expect(args.find((a) => a.startsWith("hooks.state="))).toContain(`trusted_hash="${HASH}",enabled=true`);
    // Asked twice: for the hash, then to see it trusted with it.
    expect(codex.calls).toHaveLength(2);
  });

  it.each([
    ["untrusted", true],
    ["modified", true],
    ["trusted", false],
  ])("starts no Codex when the hook loads %s (enabled %s)", async (trust, enabled) => {
    await expect(prepareCodexGate(input, fakeCodex(trust, enabled).list)).rejects.toThrow(
      /no Codex session starts/,
    );
  });

  it("starts no Codex when Codex does not list the hook at all", async () => {
    await expect(prepareCodexGate(input, async () => [])).rejects.toThrow(/did not load/);
  });

  it("the launcher refuses to start the app server without the hook, and passes each override as one argument", async () => {
    const dir = await mkdtemp(join(tmpdir(), "majhi-gate-"));
    try {
      // Stands in for Node: prints the arguments it got, one per line.
      const echo = join(dir, "echo-args");
      await writeFile(echo, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n');
      await chmod(echo, 0o755);
      const env = { PATH: "/usr/bin:/bin", MAJHI_CODEX_NODE: echo, MAJHI_CODEX_JS: "/codex.js" };
      await expect(run("/bin/sh", [LAUNCHER, "app-server"], { env })).rejects.toThrow();
      const args = codexGateArgs("/opt/node/bin/node '/opt/my app/hook.mjs'", HASH);
      const { stdout } = await run("/bin/sh", [LAUNCHER, "app-server", "--listen", "stdio://"], {
        env: { ...env, MAJHI_CODEX_ARGS: args.join("\n") },
      });
      expect(stdout.trimEnd().split("\n")).toEqual([
        "/codex.js",
        "app-server",
        ...args,
        "--listen",
        "stdio://",
      ]);
      // Other commands (a login) pass through untouched.
      const login = await run("/bin/sh", [LAUNCHER, "login", "--device-auth"], { env });
      expect(login.stdout.trimEnd().split("\n")).toEqual(["/codex.js", "login", "--device-auth"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
