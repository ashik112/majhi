import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { FAKE_CODEX_JS } from "../../testing/index.ts";
import type { AccountRuntime } from "../index.ts";
import { openSession } from "../session-impl.ts";
import type { Spawner, SpawnRequest } from "../spawn.ts";
import {
  CODEX_HOOK_KEY,
  type CodexHookView,
  type CodexProbe,
  codexGateArgs,
  prepareCodexGate,
  probeCodex,
} from "./codex-gate.ts";

const run = promisify(execFile);
const LAUNCHER = fileURLToPath(new URL("../../../../docker/codex/launcher.sh", import.meta.url));
const HASH = "sha256:0123";

const input = {
  command: ["/opt/node/bin/node", "/opt/codex/bin/codex.js"],
  node: "/opt/node/bin/node",
  launcher: "/opt/majhi/codex/launcher.sh",
  hookScript: "/opt/majhi/codex/hook.mjs",
  platform: "linux" as const,
};

/**
 * A Codex that lists majhi's hook with `trust` once it is given a trusted hash, and as untrusted before, and
 * reports `features` (by default as majhi set them).
 */
function fakeCodex(trust: string, enabled = true, features: CodexProbe["features"] = OURS) {
  const calls: string[][] = [];
  const list = async (_codex: unknown, args: string[]): Promise<CodexProbe> => {
    calls.push(args);
    const trusted = args.some((a) => a.startsWith("hooks.state="));
    const hook: CodexHookView = {
      key: CODEX_HOOK_KEY,
      source: "sessionFlags",
      enabled,
      trustStatus: trusted ? trust : "untrusted",
      currentHash: HASH,
    };
    return { hooks: [hook], features };
  };
  return { calls, list };
}
const OURS = { hooks: true, unified_exec: false };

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
    await expect(prepareCodexGate(input, async () => ({ hooks: [], features: OURS }))).rejects.toThrow(
      /did not load/,
    );
  });

  it.each([[{ hooks: false, unified_exec: false }], [{ hooks: true, unified_exec: true }], [{}]])(
    "starts no Codex when it keeps the agent's features (%o)",
    async (features) => {
      await expect(prepareCodexGate(input, fakeCodex("trusted", true, features).list)).rejects.toThrow(
        /hooks and its open shell/,
      );
    },
  );

  it("asks a Codex app server over JSON-RPC: the fake tests and e2e use passes the same gate", async () => {
    const codex = { command: [process.execPath, FAKE_CODEX_JS], node: process.execPath };
    const env = await prepareCodexGate({ ...input, ...codex });
    expect(env.MAJHI_CODEX_CMD).toBe(`${process.execPath}\n${FAKE_CODEX_JS}`);
    // Without the hash Codex gave, the hook is not trusted.
    const wrong = await probeCodex(codex, codexGateArgs("/opt/node /opt/hook.mjs", "sha256:wrong"));
    expect(wrong.hooks[0]?.trustStatus).toBe("modified");
  });

  it.skipIf(process.platform === "win32")(
    "checks a native Codex, one executable with no Node in front, the same way",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "majhi-gate-native-"));
      try {
        // Stands in for a native `codex` on PATH: one file that answers as Codex does.
        const native = join(dir, "codex");
        await writeFile(
          native,
          `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_CODEX_JS)} "$@"\n`,
        );
        await chmod(native, 0o755);
        const env = await prepareCodexGate({ ...input, command: [native], node: process.execPath });
        expect(env.MAJHI_CODEX_CMD).toBe(native);
        expect(env.CODEX_PATH).toBe(input.launcher);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("refuses a Codex path the launcher could not split back", async () => {
    for (const command of [[], ["/opt/co\ndex"], [""]]) {
      await expect(prepareCodexGate({ ...input, command }, fakeCodex("trusted").list)).rejects.toThrow(
        /line break/,
      );
    }
  });

  it("a Codex session gets the gate's variables over a connection's, and none starts when the gate fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "majhi-gate-session-"));
    try {
      const seen: SpawnRequest[] = [];
      const spawner: Spawner = async (req) => {
        seen.push(req);
        throw new Error("stop here");
      };
      let works = true;
      const codexGate = async () => {
        if (!works) throw new Error("Codex loads majhi's safety hook as modified");
        return { CODEX_PATH: input.launcher, MAJHI_CODEX_ARGS: "-c\nfeatures.hooks=true" };
      };
      const start = (tool: "codex" | "claude") =>
        openSession({
          account: { tool, home: join(dir, tool), auth: "login" } as AccountRuntime,
          options: { base: { PATH: "/usr/bin:/bin" }, spawner, codexGate },
          cwd: dir,
          // A connection's variables must never steer Codex past the hook.
          env: { CODEX_PATH: "/tmp/evil-codex", MAJHI_CODEX_ARGS: "" },
        });
      await expect(start("codex")).rejects.toThrow("stop here");
      expect(seen[0]?.env.CODEX_PATH).toBe(input.launcher);
      expect(seen[0]?.env.MAJHI_CODEX_ARGS).toBe("-c\nfeatures.hooks=true");
      await expect(start("claude")).rejects.toThrow("stop here");
      expect(seen[1]?.env.CODEX_PATH).toBe("/tmp/evil-codex");
      works = false;
      await expect(start("codex")).rejects.toThrow(/modified/);
      expect(seen).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // A shell script: Windows never starts it (sandbox.ts refuses Codex there first).
  it.skipIf(process.platform === "win32")(
    "the launcher starts only the app server, only with the hook, and passes each override as one argument",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "majhi-gate-"));
      try {
        // Stands in for Node: prints the arguments it got, one per line.
        const echo = join(dir, "echo-args");
        await writeFile(echo, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n');
        await chmod(echo, 0o755);
        const env = { PATH: "/usr/bin:/bin", MAJHI_CODEX_CMD: `${echo}\n/codex.js` };
        await expect(run("/bin/sh", [LAUNCHER, "app-server"], { env })).rejects.toThrow();
        const args = codexGateArgs("/opt/node/bin/node '/opt/my app/hook.mjs'", HASH);
        // No Codex named: nothing starts.
        await expect(
          run("/bin/sh", [LAUNCHER, "app-server"], {
            env: { PATH: env.PATH, MAJHI_CODEX_ARGS: args.join("\n") },
          }),
        ).rejects.toThrow(/no Codex/);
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
        const gated = { ...env, MAJHI_CODEX_ARGS: args.join("\n") };
        // A flag before the subcommand: the overrides still follow `app-server`.
        const flagged = await run("/bin/sh", [LAUNCHER, "--verbose", "app-server"], { env: gated });
        expect(flagged.stdout.trimEnd().split("\n")).toEqual([
          "/codex.js",
          "--verbose",
          "app-server",
          ...args,
        ]);
        // A native Codex: one executable, nothing in front. A path with a space and a glob stays one argument.
        const spaced = join(dir, "my codex*");
        await writeFile(spaced, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n');
        await chmod(spaced, 0o755);
        const native = await run("/bin/sh", [LAUNCHER, "app-server"], {
          env: { ...gated, MAJHI_CODEX_CMD: spaced },
        });
        expect(native.stdout.trimEnd().split("\n")).toEqual(["app-server", ...args]);
        // Anything but the app server would run in full access unasked: refused.
        for (const other of [["exec", "rm -rf /"], ["login"], ["-c", "x=1", "exec", "ls"]]) {
          await expect(run("/bin/sh", [LAUNCHER, ...other], { env: gated })).rejects.toThrow(/only as/);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
