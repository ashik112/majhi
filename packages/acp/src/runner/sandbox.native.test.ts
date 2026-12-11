import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Spawner, SpawnRequest } from "../spawn.ts";
import { sandboxSpawner } from "./sandbox.ts";

// Real sandbox-runtime on this machine: macOS or Linux, opt-in like the Docker tests. The network checks
// need the internet.
const enabled = process.env.MAJHI_SANDBOX_TESTS === "1" && process.platform !== "win32";

let root: string;
let home: string;
let majhiHome: string;
let repo: string;
let worktree: string;
let account: string;
let spawner: Spawner;
let majhi: Server;
let other: Server;
const ident = {
  GIT_AUTHOR_NAME: "Acme Bot",
  GIT_AUTHOR_EMAIL: "bot@acme.test",
  GIT_COMMITTER_NAME: "Acme Bot",
  GIT_COMMITTER_EMAIL: "bot@acme.test",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...ident } }).trim();

async function listen(body: string): Promise<Server> {
  const server = createServer((_req, res) => res.end(body)).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return server;
}
const portOf = (server: Server) => (server.address() as AddressInfo).port;

beforeAll(async () => {
  if (!enabled) return;
  root = await realpath(await mkdtemp(join(tmpdir(), "majhi-native-")));
  home = join(root, "home", "owner");
  majhiHome = join(home, ".majhi");
  account = join(majhiHome, "accounts", "claude-acme");
  repo = join(home, "Work", "api");
  worktree = join(home, "Work", ".majhi", "ACM-1");
  await mkdir(account, { recursive: true });
  await mkdir(repo, { recursive: true });
  await writeFile(join(home, "notes.txt"), "OWNER-PRIVATE");
  await writeFile(join(majhiHome, "secrets.age"), "MAJHI-SECRET");
  git(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "add.js"), "module.exports = (a, b) => a - b\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "initial");
  git(repo, "worktree", "add", "-q", worktree, "-b", "task/acm-1");
  const g = join(repo, ".git");
  for (const dir of ["hooks", "refs/heads/task", "refs/remotes", "refs/tags"]) {
    await mkdir(join(g, dir), { recursive: true });
  }
  majhi = await listen("MAJHI-MCP");
  other = await listen("OTHER-LOCAL-SERVICE");
  spawner = sandboxSpawner({
    majhiHome,
    protectedPaths: [],
    hidden: async () => [home],
    readable: async () => [],
    server: () => ({ host: "127.0.0.1", port: portOf(majhi) }),
  });
});
afterAll(async () => {
  if (!enabled) return;
  majhi.close();
  other.close();
  await rm(root, { recursive: true, force: true });
});

/** The mounts `repoMounts` and `guardMounts` give an agent's run of ACM-1. */
function request(script: string, extra: Partial<SpawnRequest> = {}): SpawnRequest {
  const g = join(repo, ".git");
  return {
    command: { command: "/bin/sh", args: ["-c", script] },
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: account, ...ident },
    cwd: worktree,
    account: { tool: "claude", home: account },
    accountFolder: true,
    mounts: [
      { path: g },
      { path: join(g, "config"), readOnly: true },
      { path: join(g, "hooks"), readOnly: true },
      { path: join(g, "worktrees"), readOnly: true },
      { path: join(g, "worktrees", "ACM-1") },
      { path: join(g, "refs", "heads"), readOnly: true },
      { path: join(g, "refs", "heads", "task") },
      { path: join(g, "refs", "remotes"), readOnly: true },
      { path: join(g, "refs", "tags"), readOnly: true },
    ],
    ...extra,
  };
}

async function run(
  script: string,
  extra: Partial<SpawnRequest> = {},
): Promise<{ code: number | null; out: string }> {
  const spawned = await spawner(request(script, extra));
  spawned.child.stdin.end();
  let out = "";
  spawned.child.stdout.on("data", (d) => {
    out += d;
  });
  spawned.child.stderr.on("data", (d) => {
    out += d;
  });
  const code = await new Promise<number | null>((r) => spawned.child.on("exit", r));
  return { code, out };
}

/** Fetches with the proxy settings a run gets, and prints the body or BLOCKED. */
const fetchFrom = (url: string) =>
  `NODE_USE_ENV_PROXY=1 '${process.execPath}' -e "fetch('${url}').then(r=>r.text()).then(t=>console.log('GOT', t.slice(0, 40))).catch(e=>console.log('BLOCKED', e.cause?.code ?? e.message))"`;

describe.skipIf(!enabled)("native runner on this machine", () => {
  it("commits on the task's own branch, and nothing else of the repo moves", async () => {
    const main = git(repo, "rev-parse", "main");
    await writeFile(join(worktree, "add.js"), "module.exports = (a, b) => a + b\n");
    const commit = await run("git commit -q -am 'fix add'");
    expect(commit.code, commit.out).toBe(0);
    expect(git(worktree, "log", "-1", "--format=%s")).toBe("fix add");
    // Inside a hidden folder sandbox-runtime shows an empty throwaway layer with the run's paths bound
    // back, so some of these seem to work in the run. What counts is that none reaches the real repo.
    for (const script of [
      "git update-ref refs/heads/main HEAD",
      "git branch evil HEAD",
      "git config core.hooksPath /tmp/evil",
      `echo x > '${join(repo, ".git", "hooks", "pre-push")}'`,
      `echo x > '${join(repo, "add.js")}'`,
    ]) {
      await run(script);
    }
    expect(git(repo, "rev-parse", "main")).toBe(main);
    expect(git(repo, "branch", "--list", "evil")).toBe("");
    expect(await readFile(join(repo, ".git", "config"), "utf8")).not.toContain("hooksPath");
    await expect(readFile(join(repo, ".git", "hooks", "pre-push"), "utf8")).rejects.toThrow();
    expect(await readFile(join(repo, "add.js"), "utf8")).toContain("a - b");
  });

  it("cannot read the owner's home or majhi's files, but reads its own folders", async () => {
    expect((await run(`cat '${join(home, "notes.txt")}'`)).out).not.toContain("OWNER-PRIVATE");
    expect((await run(`cat '${join(majhiHome, "secrets.age")}'`)).out).not.toContain("MAJHI-SECRET");
    expect((await run("cat add.js")).code).toBe(0);
    // Its own temp folder, not the machine's /tmp.
    const tmp = await run('touch "$TMPDIR/x" && echo "TMP $TMPDIR"');
    expect(tmp.out, tmp.out).toContain("TMP ");
    expect(tmp.out).not.toContain("TMP /tmp\n");
  });

  it("reaches public hosts and majhi's one port, never another local port or a private address", async () => {
    expect((await run(fetchFrom("https://example.com"))).out).toContain("GOT");
    expect((await run(fetchFrom(`http://127.0.0.1:${portOf(majhi)}/mcp`))).out).toContain("GOT MAJHI-MCP");
    // Another local port, by address, by name, and by a public name that resolves to loopback.
    for (const host of ["127.0.0.1", "localhost", "127.0.0.1.nip.io"]) {
      const local = (await run(fetchFrom(`http://${host}:${portOf(other)}/`))).out;
      expect(local, host).not.toContain("OTHER-LOCAL-SERVICE");
    }
    expect((await run(fetchFrom("http://192.168.1.1/"))).out).toContain("BLOCKED");
    // Only majhi's host leaves NO_PROXY, so a client sends majhi's calls through the proxy.
    const noProxy = (await run('echo "$NO_PROXY|$no_proxy"')).out.trim().split("|");
    for (const list of noProxy) {
      expect(list.split(",")).toContain("localhost");
      expect(list.split(",")).not.toContain("127.0.0.1");
    }
  });
});
