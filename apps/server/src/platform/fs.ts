import { randomUUID } from "node:crypto";
import { rename, rm, stat, writeFile } from "node:fs/promises";
import { posix, win32 } from "node:path";

/**
 * The one path containment rule: true when `path` is `root` or lies inside it. It reads the paths as
 * written (no symlinks), so a caller that must stop links resolves both with `realpath` first. A name
 * that only starts with dots (`..cache`) is inside; `..` and `../x` are not.
 *
 * On Windows both slashes count, drive letters and names compare without case (as NTFS does), a path
 * on another drive or share is outside, and a drive-relative path (`C:` or `C:x`, which means the
 * current folder of that drive) is never inside anything.
 */
export function isInside(path: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  const p = platform === "win32" ? win32 : posix;
  if (platform === "win32" && (DRIVE_RELATIVE.test(path) || DRIVE_RELATIVE.test(root))) return false;
  const rel = p.relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
}

/** `C:` or `C:x`: a drive letter with no separator after it. */
const DRIVE_RELATIVE = /^[A-Za-z]:(?![\\/])/;

/** True when `path` lies inside `root` and is not `root` itself. Same reading rules as `isInside`. */
export function isBelow(path: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  const p = platform === "win32" ? win32 : posix;
  return isInside(path, root, platform) && p.relative(root, path) !== "";
}

/** True when `path` is a folder the server can see. Follows symlinks. */
export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Writes a file through a temporary file and a rename, so a reader sees the old text or the new
 * one, never an empty or half-written file, even when two writes overlap.
 */
export async function writeFileAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, text);
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/**
 * What identifies the contents of a file on disk: a write, a hand edit or a rename over it changes
 * one of these (the times to the nanosecond). Throws like `stat` when the file is not there.
 */
export async function fileSignature(path: string): Promise<string> {
  const s = await stat(path, { bigint: true });
  return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}
