/**
 * Moves source folders or files and rewrites every relative import that points at them or out of them.
 *
 *   pnpm exec tsx scripts/move-modules.ts apps/server/src/rooms=apps/server/src/work/rooms [...more]
 *   add --dry to only print what would change.
 *
 * Imports are found in `from "..."`, `import("...")`, `vi.mock("...")`, `require("...")` and
 * `new URL("...", import.meta.url)`. Only specifiers that start with "." are touched. Files move with
 * `git mv`, so history follows them.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const SKIP = new Set(["node_modules", "dist", ".git", "build", "coverage", ".turbo"]);
const SOURCE = /\.(ts|tsx|mts|cts|js|mjs)$/;
const SPEC =
  /(\bfrom\s*|\bimport\s*\(\s*|\bvi\.mock\(\s*|\brequire\(\s*|\bnew URL\(\s*)(["'])(\.{1,2}\/[^"']*)\2/g;

const args = process.argv.slice(2);
const dry = args.includes("--dry");
// `@list.txt` reads one `from=to` per line, for more moves than a command line holds.
const moves = args
  .filter((a) => a !== "--dry")
  .flatMap((a) =>
    a.startsWith("@")
      ? readFileSync(a.slice(1), "utf8")
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l !== "")
      : [a],
  )
  .map((a) => {
    const [from, to] = a.split("=");
    if (from === undefined || to === undefined) throw new Error(`Not from=to: ${a}`);
    return { from: resolve(ROOT, from), to: resolve(ROOT, to) };
  });
if (moves.length === 0) throw new Error("Nothing to move.");
for (const m of moves) {
  if (!existsSync(m.from)) throw new Error(`Missing: ${m.from}`);
  if (existsSync(m.to)) throw new Error(`Already there: ${m.to}`);
}

const posix = (p: string) => p.split(sep).join("/");

/** Where a path is after the moves, or the same path. */
function moved(path: string): string {
  for (const m of moves) {
    if (path === m.from) return m.to;
    if (path.startsWith(m.from + sep)) return m.to + path.slice(m.from.length);
  }
  return path;
}

function walk(dir: string, out: string[]): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (SOURCE.test(entry.name)) out.push(path);
  }
  return out;
}

/** Files that name source paths as plain text from the repo root: configs, scripts, docs and comments. */
const TEXT = /\.(ts|tsx|mts|cts|js|mjs|json|sh|md|ya?ml|go)$|^(Dockerfile|Makefile)$|\.Dockerfile$/;
const NOT_TEXT = new Set(["pnpm-lock.yaml"]);

/** Repo-relative path prefixes, longest first: `apps/server/src/spend/budgets/` -> `apps/server/src/spend/budgets/`. */
const prefixes = moves
  .map((m) => {
    const dir = statSync(m.from).isDirectory();
    const from = posix(relative(ROOT, m.from)) + (dir ? "/" : "");
    const to = posix(relative(ROOT, m.to)) + (dir ? "/" : "");
    return { from, to };
  })
  .sort((a, b) => b.from.length - a.from.length);

function renamePaths(text: string): string {
  let out = text;
  for (const p of prefixes) {
    // Not inside a longer path: `x/apps/server/src/disk/` is someone else's.
    out = out.replace(
      new RegExp(`(^|[^\\w/.-])${literal(p.from)}`, "gm"),
      (_m, lead: string) => `${lead}${p.to}`,
    );
  }
  return out;
}

function literal(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function walkText(dir: string, out: string[]): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name) || NOT_TEXT.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkText(path, out);
    else if (TEXT.test(entry.name)) out.push(path);
  }
  return out;
}

const files = walk(ROOT, []);
const rewrites = new Map<string, string>();
let changed = 0;
for (const file of walkText(ROOT, [])) {
  const text = readFileSync(file, "utf8");
  const next = renamePaths(text);
  if (next !== text) {
    rewrites.set(file, next);
    changed++;
  }
}
for (const file of files) {
  const text = rewrites.get(file) ?? readFileSync(file, "utf8");
  const here = moved(file);
  const next = text.replace(SPEC, (whole, lead: string, quote: string, spec: string) => {
    const target = resolve(dirname(file), spec);
    const there = moved(target);
    if (here === file && there === target) return whole;
    let rel = posix(relative(dirname(here), there));
    if (!rel.startsWith(".")) rel = `./${rel}`;
    if (spec.endsWith("/") && !rel.endsWith("/")) rel += "/";
    if (rel === spec) return whole;
    changed++;
    return `${lead}${quote}${rel}${quote}`;
  });
  if (next !== rewrites.get(file) && next !== text) rewrites.set(file, next);
}

console.log(`${moves.length} moves, ${rewrites.size} files with ${changed} import changes.`);
if (dry) {
  for (const f of rewrites.keys()) console.log(`  ${posix(relative(ROOT, f))}`);
  process.exit(0);
}
for (const [file, text] of rewrites) writeFileSync(file, text);
for (const m of moves) {
  mkdirSync(dirname(m.to), { recursive: true });
  execFileSync("git", ["mv", "--", m.from, m.to], { cwd: ROOT, stdio: "inherit" });
  // An untracked file stays behind with git mv: move what is left by hand.
  if (existsSync(m.from)) renameSync(m.from, m.to);
}
