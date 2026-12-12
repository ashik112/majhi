// Builds stage/majhi, everything the desktop app carries besides itself, for this machine's system and
// processor (native modules are built here):
//   server/  the bundled server, its native modules rebuilt for Electron, the ACP adapters, the sandbox's seccomp helper
//   web/     the web build
//   bin/adapters/  one command per adapter, first on the server's PATH
//   bin/node/node  Electron run as Node, last on PATH, for machines with no Node of their own
//   codex/   Codex's launcher and majhi's hook for it (docker/codex), so Codex asks majhi before each tool call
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
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform === "win32") {
  console.error(
    "stage: build the desktop app on macOS or Linux. majhi's server does not run on Windows yet.",
  );
  process.exit(1);
}

const desktop = dirname(dirname(fileURLToPath(import.meta.url)));
const repo = join(desktop, "..", "..");
const out = join(desktop, "stage", "majhi");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: "inherit" });

const app = readJson(join(desktop, "package.json"));
const serverPkg = readJson(join(repo, "apps", "server", "package.json"));

console.log("stage: building the web app and the server");
run("pnpm", ["--filter", "@majhi/web", "build"], repo);
run("pnpm", ["--filter", "@majhi/server", "build"], repo);

rmSync(join(desktop, "stage"), { recursive: true, force: true });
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
// `pinned`: what the adapters depend on by a range, held at one exact version (no command on PATH). Codex is one:
// majhi's hook for it was checked with this version (below), and a new one ships only once that check passes.
Object.assign(dependencies, app.bundled, app.pinned);
writeFileSync(
  join(out, "server", "package.json"),
  `${JSON.stringify({ name: "majhi-server", private: true, type: "module", dependencies }, null, 2)}\n`,
);

// The adapters bring their own CLIs as optional dependencies: never install with --omit=optional.
console.log("stage: installing", Object.keys(dependencies).join(", "));
run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--no-package-lock"], join(out, "server"));

const electron = app.devDependencies.electron;
console.log(`stage: rebuilding native modules for Electron ${electron}`);
run(
  join(desktop, "node_modules", ".bin", "electron-rebuild"),
  ["--version", electron, "--module-dir", join(out, "server"), "--force"],
  desktop,
);

// node-pty's prebuilds ship spawn-helper without the execute bit (see scripts/fix-node-pty.mjs).
const pty = join(out, "server", "node_modules", "node-pty");
for (const dir of [join(pty, "build", "Release"), ...subdirs(join(pty, "prebuilds"))]) {
  const helper = join(dir, "spawn-helper");
  if (existsSync(helper)) chmodSync(helper, 0o755);
}

// Codex's voice host is never started by an ACP session (as in the Dockerfile's runner image).
for (const file of findFiles(
  join(out, "server", "node_modules", "@agentclientprotocol"),
  "codex-voice-host",
)) {
  rmSync(file);
}

// onnxruntime-node (memory search) ships every system's build; keep this machine's only.
const onnx = join(out, "server", "node_modules", "onnxruntime-node", "bin");
for (const napi of subdirs(onnx)) {
  for (const os of subdirs(napi)) {
    if (!os.endsWith(`/${process.platform}`)) rmSync(os, { recursive: true, force: true });
    else
      for (const arch of subdirs(os))
        if (!arch.endsWith(`/${process.arch}`)) rmSync(arch, { recursive: true, force: true });
  }
}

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

// One command per adapter bin, run with the app's own Node: the owner's may be too old for the adapters.
for (const name of Object.keys(app.bundled)) {
  const root = join(out, "server", "node_modules", name);
  const pkg = readJson(join(root, "package.json"));
  const bins = typeof pkg.bin === "string" ? { [name.split("/").pop()]: pkg.bin } : (pkg.bin ?? {});
  for (const [bin, target] of Object.entries(bins)) {
    const from = relative(join(out, "bin", "adapters"), join(root, target));
    writeScript(
      join(out, "bin", "adapters", bin),
      `#!/bin/sh\nd=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$d/../node/node" "$d/${from}" "$@"\n`,
    );
  }
}

// Codex's launcher and PreToolUse hook (docker/codex): a native Codex session starts through them.
mkdirSync(join(out, "codex"), { recursive: true });
for (const file of ["launcher.sh", "hook.mjs"]) {
  cpSync(join(repo, "docker", "codex", file), join(out, "codex", file));
}
chmodSync(join(out, "codex", "launcher.sh"), 0o755);
const codexJs = join(out, "server", "node_modules", "@openai", "codex", "bin", "codex.js");
if (!existsSync(codexJs)) throw new Error(`stage: Codex is not where codex-acp finds it (${codexJs}).`);
for (const [name, version] of Object.entries(app.pinned)) {
  // One copy, at the pinned version: codex-acp must not have taken a newer one of its own.
  const copies = [
    join(out, "server", "node_modules", name),
    ...subdirs(join(out, "server", "node_modules", "@agentclientprotocol")).map((d) =>
      join(d, "node_modules", name),
    ),
  ].filter((p) => existsSync(join(p, "package.json")));
  const versions = copies.map((p) => readJson(join(p, "package.json")).version);
  if (versions.length !== 1 || versions[0] !== version) {
    throw new Error(`stage: ${name} must be ${version} once, found ${versions.join(", ") || "none"}.`);
  }
}
// The app's Codex must load majhi's hook trusted, with hooks on and unified_exec off. Otherwise no Codex session
// could start in the app: fail the build instead, so a Codex that breaks the gate never ships.
console.log("stage: checking majhi's hook with the bundled Codex");
run(
  process.execPath,
  [
    "--experimental-strip-types",
    "--no-warnings",
    join(desktop, "scripts", "check-codex-gate.mts"),
    process.execPath,
    codexJs,
    join(out, "codex"),
  ],
  desktop,
);

// The host helper, built as the Dockerfile builds it, for this machine.
const go = findGo();
console.log(`stage: building the host helper with ${go}`);
execFileSync(go, ["build", "-trimpath", "-ldflags=-s -w", "-o", join(out, "bin", "majhi-host"), "."], {
  cwd: join(repo, "apps", "host"),
  stdio: "inherit",
  env: { ...process.env, CGO_ENABLED: "0" },
});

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

console.log(`stage: done, ${out}`);

function findGo() {
  const candidates = [
    process.env.GOROOT && join(process.env.GOROOT, "bin", "go"),
    join(process.env.HOME ?? "", ".local", "go", "bin", "go"),
    "/usr/local/go/bin/go",
  ];
  for (const dir of (process.env.PATH ?? "").split(":")) candidates.push(join(dir, "go"));
  const found = candidates.find((c) => c && existsSync(c));
  if (found === undefined) {
    throw new Error("stage: Go is needed to build the host helper (see apps/host/go.mod for the version).");
  }
  return found;
}

function writeScript(path, text) {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

function subdirs(dir) {
  return existsSync(dir) ? readdirSync(dir).map((d) => join(dir, d)) : [];
}

function findFiles(dir, name) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name === name)
    .map((e) => join(e.parentPath, e.name));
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
