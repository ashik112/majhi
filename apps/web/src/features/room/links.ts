import {
  appPageHref,
  isWebHref,
  safeHref,
  taskFileReference,
  type ViewerKind,
  viewerKindOfPath,
} from "@majhi/shared";

/** Which markdown targets become links or images, and what they point at. The rules live in shared, for the export too. */
export { dirOf, isWebHref, safeHref, taskPathOf } from "@majhi/shared";

export type LinkTarget =
  | { type: "web"; href: string }
  | { type: "app"; href: string }
  | { type: "file"; path: string; kind: ViewerKind; task?: string }
  | { type: "none" };

/** What a markdown target points at: a web address, a page of majhi, a file of the task folder, or nothing usable. */
export function classifyTarget(target: string, folder: string | undefined, baseDir = ""): LinkTarget {
  const safe = safeHref(target);
  if (safe === undefined) return { type: "none" };
  if (isWebHref(safe)) return { type: "web", href: safe };
  const page = appPageHref(safe);
  if (page !== undefined) return { type: "app", href: page };
  const ref = taskFileReference(safe, folder, baseDir);
  return ref === undefined ? { type: "none" } : { type: "file", ...ref, kind: viewerKindOfPath(ref.path) };
}

/**
 * How a link to a task file shows. Inside a sentence it is always a plain inline link, so the line
 * height never changes. Alone on its own line it may be a card, or a player for a clip.
 */
export function presentFileLink(kind: ViewerKind, ownLine: boolean): "inline" | "card" | "player" {
  if (!ownLine) return "inline";
  return kind === "video" || kind === "audio" ? "player" : "card";
}

// A page path in plain text: `/settings/connections`, with its `?query`, not inside a word or a longer path.
const PAGE_IN_TEXT = /(?<![\w/.:-])\/[a-z][a-z0-9-]*(?:\/[A-Za-z0-9_.-]+)*(?:\?[A-Za-z0-9_=&%.,-]+)?/g;

interface MdNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
}

function splitPages(text: string): MdNode[] {
  const parts: MdNode[] = [];
  let last = 0;
  for (const match of text.matchAll(PAGE_IN_TEXT)) {
    const href = appPageHref(match[0].replace(/[.,]+$/, ""));
    if (href === undefined) continue;
    if (match.index > last) parts.push({ type: "text", value: text.slice(last, match.index) });
    parts.push({ type: "link", url: href, children: [{ type: "text", value: href }] });
    last = match.index + href.length;
  }
  if (last < text.length) parts.push({ type: "text", value: text.slice(last) });
  return parts;
}

function walk(node: MdNode): void {
  if (node.children === undefined || node.type === "link" || node.type === "linkReference") return;
  node.children = node.children.flatMap((child): MdNode[] => {
    if (child.type === "text" && child.value !== undefined) return splitPages(child.value);
    // `/settings/connections` in backticks is still the page.
    if (child.type === "inlineCode" && child.value !== undefined && appPageHref(child.value) !== undefined) {
      return [{ type: "link", url: child.value, children: [child] }];
    }
    walk(child);
    return [child];
  });
}

/** A remark plugin: paths of majhi's own pages in the text become links that open them. */
export function remarkAppLinks() {
  return (tree: MdNode) => walk(tree);
}
