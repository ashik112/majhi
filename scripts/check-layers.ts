/**
 * The server's layers point one way: `platform/` (store, config, events, secrets, rpc, http basics) imports
 * no area, and no area imports `app/` (wiring and entry points). Tests and `testing/` are exempt.
 *
 *   pnpm exec tsx scripts/check-layers.ts            lists the crossings
 *   pnpm exec tsx scripts/check-layers.ts --check    fails on a crossing not in scripts/layers-baseline.json
 *   pnpm exec tsx scripts/check-layers.ts --write    writes today's crossings as the baseline
 *
 * The baseline only shrinks: remove a crossing, then write it again.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const SRC = join(ROOT, "apps", "server", "src");
const BASELINE = join(ROOT, "scripts", "layers-baseline.json");
const SPEC = /\bfrom\s*["'](\.{1,2}\/[^"']+)["']/g;

const posix = (p: string) => p.split(sep).join("/");
const areaOf = (file: string) => posix(relative(SRC, file)).split("/")[0] ?? "";

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

function crossings(): string[] {
  const found = new Set<string>();
  for (const file of walk(SRC)) {
    const from = areaOf(file);
    if (from === "testing") continue;
    for (const m of readFileSync(file, "utf8").matchAll(SPEC)) {
      const target = resolve(dirname(file), m[1] ?? "");
      if (!target.startsWith(SRC + sep)) continue;
      const to = areaOf(target);
      const upward = (from === "platform" && to !== "platform") || (from !== "app" && to === "app");
      if (upward && to !== "testing")
        found.add(`${posix(relative(SRC, file))} -> ${posix(relative(SRC, target))}`);
    }
  }
  return [...found].sort();
}

const now = crossings();
if (process.argv.includes("--write")) {
  writeFileSync(BASELINE, `${JSON.stringify(now, null, 2)}\n`);
  console.log(`layers: wrote ${now.length} known crossings`);
} else if (process.argv.includes("--check")) {
  const known = new Set(JSON.parse(readFileSync(BASELINE, "utf8")) as string[]);
  const added = now.filter((c) => !known.has(c));
  const gone = [...known].filter((c) => !now.includes(c));
  for (const c of added) console.error(`layers: new crossing ${c}`);
  if (gone.length > 0)
    console.log(`layers: ${gone.length} known crossings are gone; run --write to shrink the baseline`);
  console.log(`layers: ${now.length} crossings, ${added.length} new`);
  if (added.length > 0) process.exit(1);
} else {
  for (const c of now) console.log(c);
  console.log(`${now.length} crossings`);
}
