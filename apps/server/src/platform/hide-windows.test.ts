import { describe, expect, it } from "vitest";
import { withHidden } from "./hide-windows.ts";

describe("programs started on Windows get no window of their own", () => {
  const cb = () => undefined;

  it.each([
    [["git", ["status"]], ["git", ["status"], { windowsHide: true }]],
    [["git"], ["git", { windowsHide: true }]],
    [["git", ["status"], cb], ["git", ["status"], { windowsHide: true }, cb]],
    [["dir", cb], ["dir", { windowsHide: true }, cb]],
    [["git", ["status"], { cwd: "/w" }], ["git", ["status"], { cwd: "/w", windowsHide: true }]],
    [["git", { cwd: "/w" }, cb], ["git", { cwd: "/w", windowsHide: true }, cb]],
  ])("%j", (args, expected) => {
    expect(withHidden(args)).toEqual(expected);
  });

  it("keeps a call's own choice", () => {
    expect(withHidden(["git", [], { windowsHide: false }])).toEqual(["git", [], { windowsHide: false }]);
  });
});
