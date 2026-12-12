/**
 * The parts of majhi's markdown that need no renderer: which targets become links or images, and how
 * code is colored. The viewer and the document export share them, so a downloaded document links to
 * what the viewer links to and nothing else. The plugin list is `@majhi/shared/markdown`.
 */

import { PAGE_PATH } from "../system/screens.ts";

/** Options of rehype-highlight. `detect: false`: a fence without a language stays plain. */
export const HIGHLIGHT_OPTIONS = { detect: false } as const;

const WEB_HREF = /^(https?:\/\/|mailto:)/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

export function isWebHref(href: string): boolean {
  return WEB_HREF.test(href);
}

/**
 * A target the room can use: a web or mail link, or a path to a file in the task folder (relative,
 * or absolute under the folder). Anything else (javascript:, data:, other schemes, `//host`) is
 * dropped and the text stays plain.
 */
export function safeHref(href: string): string | undefined {
  if (WEB_HREF.test(href)) return href;
  if (HAS_SCHEME.test(href) && !/^file:\/\//i.test(href)) return undefined;
  if (href.startsWith("//") || href.startsWith("#") || href === "") return undefined;
  return href;
}

/** The first segments of majhi's own pages, from the one page table. */
const APP_PAGE_PATHS: ReadonlySet<string> = new Set(Object.values(PAGE_PATH).filter((p) => p !== "/"));

/**
 * A link to one of majhi's own pages (`/settings/connections?org=acme&add=digitalocean`, `/t/ACME-4`),
 * or undefined. The page opens inside majhi; anything else that starts with `/` is not one.
 */
export function appPageHref(href: string): string | undefined {
  if (!href.startsWith("/") || href.startsWith("//")) return undefined;
  const path = (href.split(/[?#]/)[0] ?? "").replace(/\/+$/, "");
  if (APP_PAGE_PATHS.has(path) || /^\/t\/[A-Z][A-Z0-9]{0,9}-[1-9][0-9]*$/.test(path)) return href;
  return undefined;
}

/**
 * The path of a file inside the task folder, relative to it, or undefined when the target is not
 * one: a web link, a path outside the folder, or one that climbs out of it.
 *
 * `baseDir` is the folder of the document the target is written in (relative to the task folder),
 * so `../media/a.png` in `docs/plan.md` is `media/a.png`. Without it, `..` is never accepted.
 */
export function taskPathOf(target: string, folder: string | undefined, baseDir = ""): string | undefined {
  if (WEB_HREF.test(target)) return undefined;
  let path = target.replace(/^file:\/\//i, "").split(/[?#]/)[0] ?? "";
  try {
    path = decodeURIComponent(path);
  } catch {
    return undefined;
  }
  let base: string[] = [];
  if (path.startsWith("/")) {
    const root = folder?.replace(/\/+$/, "");
    if (root === undefined || root === "" || !path.startsWith(`${root}/`)) return undefined;
    path = path.slice(root.length + 1);
  } else {
    base = baseDir.split("/").filter((seg) => seg !== "" && seg !== ".");
  }
  const out = [...base];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (base.length === 0 || out.length === 0) return undefined;
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return out.length === 0 ? undefined : out.join("/");
}

/** The folder part of a task-relative path: "docs/a.md" gives "docs", "a.md" gives "". */
export function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}
