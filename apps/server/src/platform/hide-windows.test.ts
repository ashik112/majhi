import { describe, expect, it } from "vitest";
import { withHidden, withPreload } from "./hide-windows.ts";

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

describe("majhi's own executable, started as Node, hides the windows of what it starts", () => {
  const exe = "C:\\Program Files\\Acme\\majhi.exe";
  const pre = "file:///C:/Program%20Files/Acme/dist/preload/hide-windows.js";
  const asNode = { env: { ELECTRON_RUN_AS_NODE: "1" } };

  it("loads the preload first", () => {
    expect(withPreload([exe, ["adapter.js", "--x"], asNode], exe, pre)).toEqual([
      exe,
      ["--import", pre, "adapter.js", "--x"],
      asNode,
    ]);
  });

  it.each([
    ["another program", ["git", ["status"], asNode], exe, pre],
    ["no preload built", [exe, ["adapter.js"], asNode], exe, undefined],
    ["not run as Node", [exe, ["adapter.js"], { env: {} }], exe, pre],
  ])("leaves it alone: %s", (_why, args, execPath, preload) => {
    expect(withPreload(args, execPath as string, preload as string | undefined)).toEqual(args);
  });
});
