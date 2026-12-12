import { describe, expect, it } from "vitest";
import { baseEnv } from "./env.ts";

describe("baseEnv", () => {
  it("passes on only what agent runs need", () => {
    const base = baseEnv({
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      ELECTRON_RUN_AS_NODE: "1",
      MAJHI_SECRETS_KEY: "never",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      HOME: "/Users/owner",
    });
    expect(base).toEqual({ PATH: "/usr/bin", LANG: "C.UTF-8", ELECTRON_RUN_AS_NODE: "1" });
  });
});
