import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isBelow, isInside } from "./fs.ts";

describe("path containment", () => {
  const cases: Array<[string, string, string, boolean, boolean]> = [
    // [what, path, root, isInside, isBelow]
    ["the root itself", "/w/a", "/w/a", true, false],
    ["a file under the root", "/w/a/b/c.ts", "/w/a", true, true],
    ["a neighbour with the same prefix", "/w/ab", "/w/a", false, false],
    ["the parent of the root", "/w", "/w/a", false, false],
    ["a name that only starts with dots", "/w/a/..cache", "/w/a", true, true],
    ["a path that climbs out with ..", "/w/a/../b", "/w/a", false, false],
    ["a path that climbs out and back in", "/w/a/x/../y", "/w/a", true, true],
    ["an unrelated absolute path", "/etc/passwd", "/w/a", false, false],
  ];
  it.each(cases)("%s", (_what, path, root, inside, below) => {
    expect(isInside(path, root)).toBe(inside);
    expect(isBelow(path, root)).toBe(below);
  });

  const windows: Array<[string, string, string, boolean, boolean]> = [
    ["the root itself", "C:\\w\\a", "C:\\w\\a", true, false],
    ["a file under the root", "C:\\w\\a\\b\\c.ts", "C:\\w\\a", true, true],
    ["forward slashes", "C:/w/a/b", "C:\\w\\a", true, true],
    ["mixed slashes and a trailing one", "C:\\w/a\\b", "C:/w/a/", true, true],
    ["another case of letters", "c:\\W\\A\\b", "C:\\w\\a", true, true],
    ["a neighbour with the same prefix", "C:\\w\\ab", "C:\\w\\a", false, false],
    ["a path that climbs out with ..", "C:\\w\\a\\..\\b", "C:\\w\\a", false, false],
    ["a path that climbs out with ../ forward", "C:/w/a/../../secret", "C:\\w\\a", false, false],
    ["the same folder on another drive", "D:\\w\\a\\b", "C:\\w\\a", false, false],
    ["a share", "\\\\server\\share\\w\\a", "C:\\w\\a", false, false],
    ["a device path", "\\\\?\\C:\\w\\a\\b", "C:\\w\\a", false, false],
    ["a drive-relative path", "C:w\\a\\b", "C:\\w\\a", false, false],
    ["a bare drive as the path", "C:", "C:\\", false, false],
    ["a bare drive as the root", "C:\\w", "C:", false, false],
    ["anything under a drive root", "C:\\w", "C:\\", true, true],
  ];
  it.each(windows)("on Windows: %s", (_what, path, root, inside, below) => {
    expect(isInside(path, root, "win32")).toBe(inside);
    expect(isBelow(path, root, "win32")).toBe(below);
  });

  it("on Linux a backslash is part of a name, not a separator", () => {
    expect(isInside("/w/a/x\\..\\..\\etc", "/w/a", "linux")).toBe(true);
    expect(isInside("/w/ab", "/w/a", "linux")).toBe(false);
  });

  describe("a link that leads out", () => {
    let dir: string | undefined;
    afterEach(async () => {
      if (dir !== undefined) await rm(dir, { recursive: true, force: true });
      dir = undefined;
    });

    it("reads as inside as written and outside once both are resolved", async () => {
      dir = await realpath(await mkdtemp(join(tmpdir(), "majhi-inside-")));
      const root = join(dir, "work");
      const secret = join(dir, "secret");
      await mkdir(root);
      await mkdir(secret);
      // A junction on Windows, which needs no admin rights; other systems ignore the type.
      await symlink(secret, join(root, "link"), "junction");
      const viaLink = join(root, "link");
      expect(isInside(viaLink, root)).toBe(true);
      expect(isInside(await realpath(viaLink), await realpath(root))).toBe(false);
    });
  });
});
