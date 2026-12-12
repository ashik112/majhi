import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolNotInstalled } from "../../platform/errors.ts";
import { AgentClis, findClaude, findCodex, shimTarget } from "./agent-clis.ts";

const win = process.platform === "win32";
const exe = (name: string) => (win ? `${name}.exe` : name);

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "majhi-clis-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function program(path: string): Promise<string> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, "#!/bin/sh\n");
  await chmod(path, 0o755);
  return path;
}

describe("the installed agent CLIs", () => {
  it("finds Claude Code on PATH, else where its installer puts it, else nowhere", async () => {
    const home = join(root, "home");
    const bin = join(root, "bin");
    await mkdir(bin, { recursive: true });
    expect(await findClaude(bin, home)).toBeUndefined();
    const local = await program(join(home, ".local", "bin", exe("claude")));
    expect(await findClaude(bin, home)).toBe(local);
    const onPath = await program(join(bin, exe("claude")));
    expect(await findClaude(["relative", bin].join(delimiter), home)).toBe(onPath);
  });

  it("runs a native Codex as it is, and Node in front of it for a Codex given by hand", async () => {
    const bin = join(root, "bin");
    const node = await program(join(bin, exe("node")));
    expect(await findCodex(bin, root)).toBeUndefined();
    const codex = await program(join(bin, exe("codex")));
    expect(await findCodex(bin, root)).toEqual({ command: [codex], node, path: codex });
    const js = join(root, "fake-codex.mjs");
    expect(await findCodex(bin, root, { js })).toEqual({ command: [node, js], node, path: undefined });
  });

  it.skipIf(win)("runs npm's Codex, a link to its codex.js, with Node and never as the link", async () => {
    const pkg = join(root, "lib", "node_modules", "@openai", "codex");
    const js = await program(join(pkg, "bin", "codex.js"));
    const bin = join(root, "bin");
    const node = await program(join(bin, "node"));
    await symlink(js, join(bin, "codex"));
    expect(await findCodex(bin, root)).toEqual({ command: [node, js], node, path: join(bin, "codex") });
  });

  it("reads the script an npm .cmd shim runs on Windows", () => {
    const shim = join(root, "codex.cmd");
    const text = '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
    expect(shimTarget(shim, text)).toBe(join(root, "node_modules", "@openai", "codex", "bin", "codex.js"));
    expect(shimTarget(shim, "@ECHO off\r\n")).toBeUndefined();
  });

  it("refuses a missing CLI with a sentence, finds one installed meanwhile, and leaves a test's fake alone", async () => {
    const bin = join(root, "bin");
    await mkdir(bin, { recursive: true });
    let now = 0;
    const runtime: ConstructorParameters<typeof AgentClis>[0]["runtime"] = { base: { PATH: bin } };
    const clis = new AgentClis({ runtime, home: join(root, "home"), codex: {}, now: () => now });
    const missing = clis.env("claude");
    await expect(missing).rejects.toBeInstanceOf(ToolNotInstalled);
    await expect(missing).rejects.toThrow(
      "Claude Code is not installed on this computer. Install it, then try again.",
    );
    expect(await clis.installed("claude")).toBe(false);
    const claude = await program(join(bin, exe("claude")));
    now += 10_000;
    expect(await clis.env("claude")).toEqual({ CLAUDE_CODE_EXECUTABLE: claude });
    // A fake adapter starts no CLI: nothing to find, nothing to refuse.
    runtime.adapters = { codex: { command: "node", args: ["fake-agent.ts"] } };
    expect(await clis.env("codex")).toEqual({});
    expect(await clis.installed("codex")).toBe(true);
    // The desktop app's bundled adapter, named the same way, still starts the installed CLI.
    runtime.adapters = {
      claude: {
        command: "C:\\Programs\\majhi\\majhi.exe",
        args: ["server\\node_modules\\@agentclientprotocol\\claude-agent-acp\\dist\\index.js"],
      },
    };
    expect(await clis.env("claude")).toEqual({ CLAUDE_CODE_EXECUTABLE: claude });
  });
});
