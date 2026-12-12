import { describe, expect, it } from "vitest";
import { collapseHome, isSystemFolder } from "./paths.ts";

describe("system folders", () => {
  it.each([
    ["/", true],
    ["/Users", true],
    ["/etc/ssh", true],
    ["/Users/owner/code", false],
    ["C:\\", true],
    ["c:/", true],
    ["C:\\Users", true],
    ["C:\\Users\\", true],
    ["C:\\Windows\\System32", true],
    ["c:/program files/Acme", true],
    ["D:\\Program Files (x86)", true],
    ["C:\\ProgramData\\Acme", true],
    ["C:\\Users\\owner\\..\\..", true],
    ["C:\\Users\\owner\\code", false],
    ["D:\\Work\\acme", false],
  ])("%s", (path, system) => {
    expect(isSystemFolder(path)).toBe(system);
  });
});

describe("collapseHome", () => {
  it("collapses either slash after a Windows home", () => {
    expect(collapseHome("C:\\Users\\owner\\code", "C:\\Users\\owner")).toBe("~\\code");
    expect(collapseHome("/Users/owner/code", "/Users/owner")).toBe("~/code");
    expect(collapseHome("C:\\Users\\owner2", "C:\\Users\\owner")).toBe("C:\\Users\\owner2");
  });
});
