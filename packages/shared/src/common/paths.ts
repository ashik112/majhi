/**
 * Whether a path is absolute on any system majhi runs on: `/Users/owner` on macOS and Linux, `C:\Users\owner` or
 * `C:/Users/owner` on Windows. Read by the browser too, so it does not depend on the server's own system.
 */
export function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

/** Expands a leading `~` (`~/` or, on Windows, `~\`) against `home`. Leaves absolute paths alone. */
export function expandHome(path: string, home: string): string {
  const trimmed = path.trim();
  if (trimmed === "~") return stripTrailingSlash(home);
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return stripTrailingSlash(`${stripTrailingSlash(home)}/${trimmed.slice(2)}`);
  }
  return stripTrailingSlash(trimmed);
}

/** Replaces a leading `home` with `~` for display. */
export function collapseHome(path: string, home: string): string {
  const base = stripTrailingSlash(home);
  if (path === base) return "~";
  if (path.startsWith(`${base}/`) || path.startsWith(`${base}\\`)) return `~${path.slice(base.length)}`;
  return path;
}

function stripTrailingSlash(p: string): string {
  // `C:\` and `/` are roots and keep theirs.
  if (/^[A-Za-z]:[\\/]$/.test(p)) return p;
  return p.length > 1 && /[\\/]$/.test(p) ? p.replace(/[\\/]+$/, "") : p;
}

/** Folders that hold the operating system, never project folders. */
const SYSTEM_ROOTS = [
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/lib",
  "/lib64",
  "/proc",
  "/sbin",
  "/sys",
  "/usr",
  "/var",
  "/System",
  "/Library",
  "/Applications",
  "/private",
];

/**
 * Whether an absolute path is `/`, the folder of every user, or a system folder. These are refused as
 * project folders. `/var/folders` and `/private/tmp` style temporary folders are not blocked here.
 */
export function isSystemFolder(path: string): boolean {
  if (/^[A-Za-z]:/.test(path)) return isWindowsSystemFolder(path);
  const clean = path.replace(/\/+$/, "") || "/";
  if (clean === "/" || clean === "/Users" || clean === "/home") return true;
  if (
    clean.startsWith("/private/tmp") ||
    clean.startsWith("/private/var/folders") ||
    clean.startsWith("/var/folders")
  ) {
    return false;
  }
  return SYSTEM_ROOTS.some((root) => clean === root || clean.startsWith(`${root}/`));
}

/** Windows folders that hold the system or installed programs, below a drive root, in lower case. */
const WINDOWS_SYSTEM_ROOTS = [
  "windows",
  "program files",
  "program files (x86)",
  "programdata",
  "$recycle.bin",
];

/**
 * The Windows form of `isSystemFolder`: a drive root (`C:\`), `C:\Users`, or a folder in or under
 * Windows, Program Files or ProgramData, on any drive. Either slash; letters compare without case.
 */
function isWindowsSystemFolder(path: string): boolean {
  const parts = path
    .slice(2)
    .split(/[\\/]+/)
    .filter((p) => p !== "" && p !== ".")
    .map((p) => p.toLowerCase());
  if (parts.includes("..")) return true;
  const [first] = parts;
  if (first === undefined) return true;
  if (first === "users" && parts.length === 1) return true;
  return WINDOWS_SYSTEM_ROOTS.includes(first);
}

export type ProtectedFolder = "Documents" | "Desktop" | "Downloads" | "iCloud Drive";

/**
 * The macOS-protected folder `path` is in, or is, when there is one. macOS asks the owner once
 * whether Docker may read these, and without a yes the container sees an empty folder.
 * `path` may start with `~`. Matching is case-insensitive, as the default macOS volume is.
 */
export function protectedFolder(path: string, home: string): ProtectedFolder | undefined {
  const full = expandHome(path, home).toLowerCase();
  const base = stripTrailingSlash(home).toLowerCase();
  const table: readonly [string, ProtectedFolder][] = [
    ["documents", "Documents"],
    ["desktop", "Desktop"],
    ["downloads", "Downloads"],
    ["library/mobile documents", "iCloud Drive"],
  ];
  for (const [folder, name] of table) {
    const root = `${base}/${folder}`;
    if (full === root || full.startsWith(`${root}/`)) return name;
  }
  return undefined;
}
