// Builds stage/majhi, everything the desktop app carries besides itself, for this machine's system and
// processor (native modules are built here):
//   server/  the bundled server, its native modules rebuilt for Electron, the ACP adapters, the sandbox's seccomp helper
//   web/     the web build
//   bin/adapters/  macOS, Linux: one command per adapter, first on the server's PATH.
//                  Windows: adapters.json, each adapter's JS, which the app's own binary runs
//   bin/node/      Electron run as Node (`node`, or `node.cmd` on Windows), last on PATH, for machines with no Node
//   bin/majhi-host the host helper (`majhi-host.exe` on Windows)
//   codex/   Codex's launcher and majhi's hook for it (docker/codex), so the owner's Codex asks majhi before each tool call
// The app ships no agent CLI: the owner installs Claude Code and Codex, and majhi uses those (DECISIONS 2026-12-12).
// Versions come from the packages: the server's externals and dependencies, the app's Electron and `bundled` list.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const windows = process.platform === "win32";
const desktop = dirname(dirname(fileURLToPath(import.meta.url)));
const repo = join(desktop, "..", "..");
const out = join(desktop, "stage", "majhi");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
// On Windows pnpm, npm and electron-rebuild are .cmd files, which only a shell starts.
const run = (cmd, args, cwd) =>
  execFileSync(windows ? quote(cmd) : cmd, windows ? args.map(quote) : args, {
    cwd,
    stdio: "inherit",
    shell: windows,
  });

const app = readJson(join(desktop, "package.json"));
const serverPkg = readJson(join(repo, "apps", "server", "package.json"));

// `--keep-install`: keep the installed modules of the last stage (a slow step) and redo everything else.
const keepInstall =
  process.argv.includes("--keep-install") && existsSync(join(out, "server", "node_modules"));

console.log("stage: building the web app and the server");
run("pnpm", ["--filter", "@majhi/web", "build"], repo);
run("pnpm", ["--filter", "@majhi/server", "build"], repo);

if (keepInstall) {
  for (const dir of ["bin", "codex", "web", join("server", "dist")]) {
    rmSync(join(out, dir), { recursive: true, force: true });
  }
} else rmSync(join(desktop, "stage"), { recursive: true, force: true });
mkdirSync(join(out, "bin", "adapters"), { recursive: true });
mkdirSync(join(out, "bin", "node"), { recursive: true });
cpSync(join(repo, "apps", "server", "dist"), join(out, "server", "dist"), { recursive: true });
cpSync(join(repo, "apps", "web", "dist"), join(out, "web"), { recursive: true });

// The server's build leaves its native modules out (`--external:`); they are installed beside it.
const externals = [...serverPkg.scripts.build.matchAll(/--external:(\S+)/g)].map((m) => m[1]);
const dependencies = {};
for (const name of externals) {
  const version = serverPkg.dependencies?.[name];
  if (version === undefined)
    throw new Error(`stage: ${name} is external in the server build but not a dependency.`);
  dependencies[name] = version;
}
Object.assign(dependencies, app.bundled);
writeFileSync(
  join(out, "server", "package.json"),
  `${JSON.stringify({ name: "majhi-server", private: true, type: "module", dependencies }, null, 2)}\n`,
);

const electron = app.devDependencies.electron;
if (keepInstall) {
  console.log("stage: keeping the installed modules (--keep-install)");
} else {
  console.log("stage: installing", Object.keys(dependencies).join(", "));
  run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--no-package-lock"], join(out, "server"));
}
if (keepInstall) {
  // Built for Electron by the last stage.
} else if (windows) {
  // node-pty and better-sqlite3 ship Node-API builds for Windows, which Electron loads as they are; rebuilding
  // would need Visual Studio. The load check below proves they work.
  console.log("stage: using the native modules' own Windows builds (Node-API)");
} else {
  console.log(`stage: rebuilding native modules for Electron ${electron}`);
  run(
    join(desktop, "node_modules", ".bin", "electron-rebuild"),
    ["--version", electron, "--module-dir", join(out, "server"), "--force"],
    desktop,
  );
}

// node-pty's prebuilds ship spawn-helper without the execute bit (see scripts/fix-node-pty.mjs).
const modules = join(out, "server", "node_modules");
const pty = join(modules, "node-pty");
for (const dir of [join(pty, "build", "Release"), ...subdirs(join(pty, "prebuilds"))]) {
  const helper = join(dir, "spawn-helper");
  if (existsSync(helper)) chmodSync(helper, 0o755);
}

const staged = sizeOf(out);
trim();
console.log(`stage: ${mb(staged)} installed, ${mb(sizeOf(out))} after trimming`);

// What was trimmed must not be missed: Electron, run as Node, loads the native modules and the models' runtime.
console.log("stage: loading the native modules and transformers with Electron");
execFileSync(
  createRequire(join(desktop, "package.json"))("electron"),
  [
    "-e",
    [
      'const r = require("node:module").createRequire(process.argv[1]);',
      'for (const m of ["better-sqlite3", "node-pty", "sqlite-vec", "onnxruntime-node"]) r(m);',
      'new (r("better-sqlite3"))(":memory:").close();',
      'import(require("node:url").pathToFileURL(r.resolve("@huggingface/transformers")).href)',
      '  .then(() => console.log("stage: modules load"), (e) => { console.error(e); process.exit(1); });',
    ].join("\n"),
    join(out, "server", "package.json"),
  ],
  { stdio: "inherit", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } },
);

// On Linux the sandbox finds its seccomp helper next to the bundle: server/vendor/seccomp. A Mac needs none, and
// Linux binaries in a Mac app would only trouble its signing.
if (process.platform === "linux") {
  const acp = createRequire(join(repo, "packages", "acp", "package.json"));
  const srt = packageRoot(acp.resolve("@anthropic-ai/sandbox-runtime"));
  cpSync(join(srt, "vendor", "seccomp"), join(out, "server", "vendor", "seccomp"), {
    recursive: true,
    filter: (src) => !src.endsWith(".ts"),
  });
}

// The adapters, run with the app's own Node: the owner's may be too old for them. macOS and Linux get one sh
// command per bin. Windows cannot start those, and Node cannot start a .cmd without a shell: there the app starts
// each adapter as its own binary with the JS listed here (MAJHI_ADAPTER_CLAUDE, MAJHI_ADAPTER_CODEX).
const entries = {};
for (const name of Object.keys(app.bundled)) {
  const root = join(modules, name);
  const pkg = readJson(join(root, "package.json"));
  const bins = typeof pkg.bin === "string" ? { [name.split("/").pop()]: pkg.bin } : (pkg.bin ?? {});
  for (const [bin, target] of Object.entries(bins)) {
    if (windows) {
      entries[bin] = relative(out, join(root, target));
      continue;
    }
    const from = relative(join(out, "bin", "adapters"), join(root, target));
    writeScript(
      join(out, "bin", "adapters", bin),
      `#!/bin/sh\nd=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$d/../node/node" "$d/${from}" "$@"\n`,
    );
  }
}
if (windows) {
  writeFileSync(join(out, "bin", "adapters", "adapters.json"), `${JSON.stringify(entries, null, 2)}\n`);
}

// Codex's launcher and PreToolUse hook (docker/codex): the owner's Codex starts through them on macOS and Linux.
// Windows has no gate yet, and the server refuses a native Codex session there.
mkdirSync(join(out, "codex"), { recursive: true });
for (const file of ["launcher.sh", "hook.mjs"]) {
  cpSync(join(repo, "docker", "codex", file), join(out, "codex", file));
}
if (!windows) chmodSync(join(out, "codex", "launcher.sh"), 0o755);

buildHelper(join(out, "bin", windows ? "majhi-host.exe" : "majhi-host"));

if (windows) {
  // Electron run as Node, for agents' shells: <app>\resources\majhi\bin\node\node.cmd -> <app>\majhi.exe. Run from
  // source (stage\ has no app around it), the Node on PATH.
  writeFileSync(
    join(out, "bin", "node", "node.cmd"),
    [
      "@echo off",
      "setlocal",
      'set "e=%~dp0..\\..\\..\\..\\majhi.exe"',
      'if exist "%e%" (',
      "  set ELECTRON_RUN_AS_NODE=1",
      '  "%e%" %*',
      ") else (",
      "  node.exe %*",
      ")",
      "exit /b %errorlevel%",
      "",
    ].join("\r\n"),
  );
} else {
  // Electron run as Node. The app's binary is two folders up from Resources on macOS and Linux alike:
  // majhi.app/Contents/Resources/majhi/bin/node -> Contents/MacOS/majhi; <app>/resources/majhi/bin/node -> <app>/majhi.
  writeScript(
    join(out, "bin", "node", "node"),
    [
      "#!/bin/sh",
      'd=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
      'for e in "$d/../../../../MacOS/majhi" "$d/../../../../majhi"; do',
      '  if [ -x "$e" ]; then ELECTRON_RUN_AS_NODE=1 exec "$e" "$@"; fi',
      "done",
      "# Run from source (stage/ has no app around it): another Node on PATH, never this one, however PATH spells it.",
      'self=$(cd -- "$d" && pwd -P)',
      "IFS=:",
      "for p in $PATH; do",
      '  [ -x "$p/node" ] || continue',
      '  [ "$(cd -- "$p" 2>/dev/null && pwd -P)" = "$self" ] && continue',
      '  exec "$p/node" "$@"',
      "done",
      'echo "majhi: cannot find the app to run as node" >&2',
      "exit 127",
      "",
    ].join("\n"),
  );
}

console.log(`stage: done, ${out} (${mb(sizeOf(out))})`);

/**
 * Takes out what the app never uses: other systems' and processors' builds, GPU providers (majhi runs its
 * models on the CPU), and agent CLIs, which the owner installs (the adapters are pointed at those).
 */
function trim() {
  const here = `${process.platform}-${process.arch}`;
  const systems = /^(darwin|linux|linuxmusl|win32|android|freebsd|openbsd|sunos|aix)(-|$)/;

  // Codex's voice host is never started by an ACP session (as in the Dockerfile's runner image).
  for (const file of findFiles(join(modules, "@agentclientprotocol"), (name) => /^codex-voice-host/.test(name))) {
    rmSync(file);
  }

  // onnxruntime-node (memory search) ships every system's build; keep this machine's, without GPU providers.
  // DirectML stays: the Windows build of onnxruntime links it.
  const onnx = join(modules, "onnxruntime-node", "bin");
  for (const napi of subdirs(onnx)) {
    for (const os of subdirs(napi)) {
      if (basename(os) !== process.platform) rmSync(os, { recursive: true, force: true });
      else
        for (const arch of subdirs(os))
          if (basename(arch) !== process.arch) rmSync(arch, { recursive: true, force: true });
    }
  }
  for (const file of findFiles(onnx, (name) => /providers_(cuda|tensorrt)/i.test(name))) rmSync(file);
  // @huggingface/transformers' Node build carries its own copy of onnxruntime-web and loads onnxruntime-node.
  for (const dir of findDirs(modules, (name) => name === "onnxruntime-web")) {
    rmSync(dir, { recursive: true, force: true });
  }

  // Prebuilt binaries for other systems: folders (node-pty's prebuilds/win32-x64/) and files (better-sqlite3's
  // prebuilds/win32-x64.node), in any package laid out the same way.
  for (const dir of findDirs(modules, (name) => name === "prebuilds")) {
    for (const build of readdirSync(dir)) {
      if (systems.test(build) && !build.startsWith(`${here}.`) && build !== here && !build.startsWith(`${here}-`))
        rmSync(join(dir, build), { recursive: true, force: true });
    }
  }

  // No agent CLI ships: Claude Code's platform binary packages and Codex, wherever npm put them.
  for (const dir of findDirs(modules, (name, parent) =>
    (basename(parent) === "@anthropic-ai" && /^claude-agent-sdk-/.test(name)) ||
    (basename(parent) === "@openai" && /^codex(-|$)/.test(name)),
  )) {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The host helper, built as the Dockerfile builds it. On Windows without Go, cross-built in WSL. */
function buildHelper(target) {
  const source = join(repo, "apps", "host");
  const go = findGo();
  if (go !== undefined) {
    console.log(`stage: building the host helper with ${go}`);
    execFileSync(go, ["build", "-trimpath", "-ldflags=-s -w", "-o", target, "."], {
      cwd: source,
      stdio: "inherit",
      env: { ...process.env, CGO_ENABLED: "0" },
    });
    return;
  }
  if (!windows || !wslRuns()) {
    throw new Error(
      windows
        ? "stage: Go is needed to build the host helper: install Go for Windows, or Go in WSL (see apps/host/go.mod for the version)."
        : "stage: Go is needed to build the host helper (see apps/host/go.mod for the version).",
    );
  }
  console.log("stage: building the host helper for Windows with Go in WSL");
  // A script file and paths through WSLENV (/p turns them into WSL paths): quotes on wsl.exe's command line do
  // not reach bash intact.
  const script = join(dirname(target), "build-host.sh");
  writeFileSync(
    script,
    [
      'export PATH="$PATH:$HOME/.local/go/bin:/usr/local/go/bin"',
      'command -v go >/dev/null || { echo "stage: Go is not installed in WSL (see apps/host/go.mod for the version)" >&2; exit 1; }',
      'cd "$MAJHI_HOST_SRC"',
      `GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "$MAJHI_HOST_OUT/${basename(target)}" .`,
      "",
    ].join("\n"),
  );
  try {
    execFileSync("wsl.exe", ["--cd", dirname(target), "-e", "bash", "-l", basename(script)], {
      stdio: "inherit",
      env: {
        ...process.env,
        MAJHI_HOST_SRC: source,
        MAJHI_HOST_OUT: dirname(target),
        WSLENV: [process.env.WSLENV, "MAJHI_HOST_SRC/p", "MAJHI_HOST_OUT/p"].filter(Boolean).join(":"),
      },
    });
  } finally {
    rmSync(script, { force: true });
  }
}

function findGo() {
  const exe = windows ? "go.exe" : "go";
  const candidates = [
    process.env.GOROOT && join(process.env.GOROOT, "bin", exe),
    !windows && join(process.env.HOME ?? "", ".local", "go", "bin", "go"),
    !windows && "/usr/local/go/bin/go",
    windows && join("C:\\", "Program Files", "Go", "bin", exe),
  ];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) if (dir) candidates.push(join(dir, exe));
  return candidates.find((c) => c && existsSync(c));
}

function wslRuns() {
  try {
    execFileSync("wsl.exe", ["-e", "true"], { stdio: "ignore", timeout: 60_000 });
    return true;
  } catch {
    return false;
  }
}

function quote(arg) {
  return /[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

function writeScript(path, text) {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

function subdirs(dir) {
  return existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => join(dir, e.name))
    : [];
}

function findFiles(dir, match) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && match(e.name))
    .map((e) => join(e.parentPath, e.name));
}

/** Folders under `dir` whose name matches, not looking inside a match (it may be removed). */
function findDirs(dir, match) {
  const found = [];
  const walk = (at) => {
    for (const e of readdirSync(at, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const path = join(at, e.name);
      if (match(e.name, at)) found.push(path);
      else walk(path);
    }
  };
  if (existsSync(dir)) walk(dir);
  return found;
}

function sizeOf(dir) {
  let total = 0;
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (e.isFile()) total += statSync(join(e.parentPath, e.name)).size;
  }
  return total;
}

function mb(bytes) {
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

function packageRoot(file) {
  let dir = dirname(file);
  while (!existsSync(join(dir, "package.json")) || readJson(join(dir, "package.json")).name === undefined) {
    const up = dirname(dir);
    if (up === dir) throw new Error(`stage: no package root above ${file}`);
    dir = up;
  }
  return dir;
}
