import { afterEach, describe, expect, it } from "vitest";
import { buildEnv } from "./env.ts";

const base = { PATH: "/usr/bin", TMPDIR: "/tmp", LANG: "C.UTF-8" };

describe("buildEnv", () => {
  afterEach(() => {
    delete process.env.MAJHI_TEST_SENTINEL;
    delete process.env.SSH_KEY_PATH;
  });

  it("never copies from process.env", () => {
    process.env.MAJHI_TEST_SENTINEL = "leak";
    process.env.SSH_KEY_PATH = "/home/me/.ssh/id_ed25519";
    const env = buildEnv({ tool: "claude", home: "/h/a" }, base);
    expect(env).toEqual({
      PATH: "/usr/bin",
      TMPDIR: "/tmp",
      LANG: "C.UTF-8",
      HOME: "/h/a",
      CLAUDE_CONFIG_DIR: "/h/a",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      CLAUDE_CODE_SKIP_PLUGIN_MCP_SERVERS: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "false",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "credential.interactive",
      GIT_CONFIG_VALUE_1: "false",
    });
    // No SSH variable, not even one the caller's base holds, so agents have no SSH access.
    const withSocket = { ...base, SSH_AUTH_SOCK: "/run/agent.sock" } as typeof base;
    const keyed = buildEnv({ tool: "claude", home: "/h", apiKey: "k" }, withSocket);
    expect(Object.keys(keyed).filter((k) => k === "NO_BROWSER" || k.startsWith("SSH_"))).toEqual([]);
  });

  // An agent's git never reaches a credential helper (the owner's GCM, or a workspace's GCM
  // namespace) and never prompts, also after the run's own git settings.
  it("turns git credential helpers off after the run's git settings", () => {
    process.env.GCM_NAMESPACE = "majhi-globex";
    try {
      const env = buildEnv({ tool: "claude", home: "/h" }, base, {
        author: { name: "Acme", email: "a@acme.test" },
        committer: { name: "Acme", email: "a@acme.test" },
        task: "ACM-1",
        hooks: "/hooks",
        excludesFile: "/x",
      });
      const count = Number(env.GIT_CONFIG_COUNT);
      const settings = Array.from({ length: count }, (_, i) => [
        env[`GIT_CONFIG_KEY_${i}`],
        env[`GIT_CONFIG_VALUE_${i}`],
      ]);
      expect(settings[0]).toEqual(["core.hooksPath", "/hooks"]);
      expect(settings).toContainEqual(["core.excludesFile", "/x"]);
      expect(settings.slice(-2)).toEqual([
        ["credential.helper", ""],
        ["credential.interactive", "false"],
      ]);
      expect(env.GCM_INTERACTIVE).toBe("false");
      expect(env.GIT_TERMINAL_PROMPT).toBe("0");
      expect(Object.keys(env).filter((k) => k.startsWith("GCM_") && k !== "GCM_INTERACTIVE")).toEqual([]);
    } finally {
      delete process.env.GCM_NAMESPACE;
    }
  });
});
