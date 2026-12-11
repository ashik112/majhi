import { describe, expect, it } from "vitest";
import {
  helperEnv,
  isListeningLine,
  isMajhiUrl,
  opensOutside,
  originOf,
  parseShellPath,
  serverEnv,
} from "./rules.ts";

const origin = originOf(7070);

describe("what the window may show", () => {
  it("shows majhi's own origin only", () => {
    expect(isMajhiUrl("http://127.0.0.1:7070/t/ACM-1", origin)).toBe(true);
    expect(isMajhiUrl("http://127.0.0.1:7071/", origin)).toBe(false);
    expect(isMajhiUrl("http://localhost:7070/", origin)).toBe(false);
    expect(isMajhiUrl("https://127.0.0.1:7070/", origin)).toBe(false);
    expect(isMajhiUrl("http://127.0.0.1:7070.example.com/", origin)).toBe(false);
    expect(isMajhiUrl("file:///etc/passwd", origin)).toBe(false);
    expect(isMajhiUrl("not a url", origin)).toBe(false);
  });

  it("sends only web and mail links to other apps", () => {
    expect(opensOutside("https://example.com/acme")).toBe(true);
    expect(opensOutside("mailto:owner@example.com")).toBe(true);
    expect(opensOutside("file:///Users/owner/.ssh/id_ed25519")).toBe(false);
    expect(opensOutside("javascript:alert(1)")).toBe(false);
    expect(opensOutside("smb://server/share")).toBe(false);
  });
});

describe("the server's environment", () => {
  const bundle = {
    serverMain: "/Applications/majhi.app/Contents/Resources/majhi/server/dist/main.js",
    webDist: "/Applications/majhi.app/Contents/Resources/majhi/web",
    adapters: "/Applications/majhi.app/Contents/Resources/majhi/bin/adapters",
    node: "/Applications/majhi.app/Contents/Resources/majhi/bin/node",
    helper: "/Applications/majhi.app/Contents/Resources/majhi/bin/majhi-host",
    codexGate: "/Applications/majhi.app/Contents/Resources/majhi/codex",
    codexJs:
      "/Applications/majhi.app/Contents/Resources/majhi/server/node_modules/@openai/codex/bin/codex.js",
    read: ["/Applications/majhi.app/Contents"],
  };
  const env = serverEnv({
    base: {
      HOME: "/Users/owner",
      PATH: "/usr/bin:/bin",
      SSH_AUTH_SOCK: "/private/tmp/agent.sock",
      ELECTRON_NO_ATTACH_CONSOLE: "1",
      MAJHI_RUNNER: "local",
      MAJHI_HOST: "0.0.0.0",
      MAJHI_HOST_TOKEN: "from-outside",
      MAJHI_SECRETS_KEY_FILE: "/tmp/elsewhere.key",
    },
    shellPath: `/opt/homebrew/bin:/usr/bin:/opt/homebrew/bin:${bundle.node}:/bin`,
    port: 7071,
    bundle,
    version: "1.2.3",
    home: "/Users/owner",
    hostToken: "launch-token",
  });

  it("pins majhi to loopback and the sandbox, whatever the app was started with", () => {
    expect(env.MAJHI_HOST).toBe("127.0.0.1");
    expect(env.MAJHI_RUNNER).toBe("sandbox");
    expect(env.MAJHI_PORT).toBe("7071");
    expect(env.MAJHI_ORIGIN).toBe("http://127.0.0.1:7071");
    expect(env.MAJHI_SANDBOX_READ).toBe("/Applications/majhi.app/Contents");
  });

  it("answers only this launch's helper and keeps the secrets key where make up does", () => {
    expect(env.MAJHI_HOST_TOKEN).toBe("launch-token");
    expect(env.MAJHI_INSTALL).toBe("desktop");
    expect(env.MAJHI_SECRETS_KEY_FILE).toBe("/Users/owner/.config/majhi/secrets.key");
  });

  it("runs Electron as Node and passes on no other Electron setting", () => {
    expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(env.ELECTRON_NO_ATTACH_CONSOLE).toBeUndefined();
  });

  it("keeps the owner's home and SSH agent", () => {
    expect(env.HOME).toBe("/Users/owner");
    expect(env.SSH_AUTH_SOCK).toBe("/private/tmp/agent.sock");
  });

  it("puts the adapters first and the bundled node last, so a project's own Node wins", () => {
    expect(env.PATH).toBe(`${bundle.adapters}:/opt/homebrew/bin:/usr/bin:/bin:${bundle.node}`);
  });
});

describe("the host helper's environment", () => {
  it("serves the app's server and drops the app's own settings", () => {
    const env = helperEnv({
      base: {
        HOME: "/Users/owner",
        ELECTRON_RUN_AS_NODE: "1",
        MAJHI_URL: "http://10.0.0.5:7070",
        MAJHI_REPO: "/Users/owner/majhi",
      },
      shellPath: "/opt/homebrew/bin:/usr/bin",
      origin: "http://127.0.0.1:7071",
      hostToken: "launch-token",
    });
    // No MAJHI_REPO: the helper never runs Docker majhi's update from the app.
    expect(env).toEqual({
      HOME: "/Users/owner",
      PATH: "/opt/homebrew/bin:/usr/bin",
      MAJHI_URL: "http://127.0.0.1:7071",
      MAJHI_HOST_TOKEN: "launch-token",
    });
  });
});

describe("reading the shell and the server", () => {
  it("takes the PATH between the markers and ignores what startup files print", () => {
    expect(parseShellPath("Welcome!\n__MAJHI_PATH__/opt/homebrew/bin:/usr/bin__MAJHI_PATH__")).toBe(
      "/opt/homebrew/bin:/usr/bin",
    );
    expect(parseShellPath("no markers")).toBeUndefined();
    expect(parseShellPath("__MAJHI_PATH____MAJHI_PATH__")).toBeUndefined();
    // What `printenv` prints, between the lines `echo` prints, in any shell.
    expect(parseShellPath("motd\n__MAJHI_PATH__\n/usr/local/bin:/usr/bin\n__MAJHI_PATH__\n")).toBe(
      "/usr/local/bin:/usr/bin",
    );
    // fish's list joined with spaces is not a PATH: the app falls back rather than lose every tool.
    expect(parseShellPath("__MAJHI_PATH__/usr/local/bin /usr/bin__MAJHI_PATH__")).toBeUndefined();
  });

  it("knows the line the server prints when it listens", () => {
    expect(isListeningLine("majhi 1.2.3 listening on http://127.0.0.1:7071")).toBe(true);
    expect(isListeningLine("agent says majhi 1.2.3 listening on http://evil")).toBe(false);
  });
});
