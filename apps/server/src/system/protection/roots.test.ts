import { describe, expect, it } from "vitest";
import { protectionRoots, rootArgs } from "./roots.ts";

const clients = new Set(["acme", "globex"]);

describe("protection roots", () => {
  it("gives a root to a client workspace only when it holds that workspace's projects alone", () => {
    const roots = protectionRoots({
      roots: [
        "D:\\Work\\acme",
        "D:\\Work\\globex",
        "D:\\Work\\personal",
        "D:\\Work\\mixed",
        "D:\\Work\\empty",
      ],
      tasksDir: "D:\\Work\\tasks",
      projects: [
        { path: "D:\\Work\\acme\\api", org: "acme" },
        { path: "d:\\work\\ACME\\web", org: "acme" },
        { path: "D:\\Work\\globex\\app", org: "globex" },
        { path: "D:\\Work\\personal\\notes", org: "private" },
        { path: "D:\\Work\\mixed\\a", org: "acme" },
        { path: "D:\\Work\\mixed\\b", org: "globex" },
        // Starts like a root but is not inside it.
        { path: "D:\\Work\\emptyish\\x", org: "acme" },
      ],
      clients,
    });
    expect(roots).toEqual([
      { path: "D:\\Work\\acme", workspace: "acme" },
      { path: "D:\\Work\\globex", workspace: "globex" },
      { path: "D:\\Work\\personal" },
      { path: "D:\\Work\\mixed" },
      { path: "D:\\Work\\empty" },
      { path: "D:\\Work\\tasks" },
    ]);
  });

  it("keeps a full-access workspace's root and a root holding the tasks folder to the owner", () => {
    const roots = protectionRoots({
      roots: ["D:\\Work\\northwind", "D:\\Work\\acme"],
      tasksDir: "D:\\Work\\acme\\.majhi",
      projects: [
        { path: "D:\\Work\\northwind\\api", org: "northwind" },
        { path: "D:\\Work\\acme\\api", org: "acme" },
      ],
      clients,
    });
    expect(roots).toEqual([
      { path: "D:\\Work\\northwind" },
      { path: "D:\\Work\\acme" },
      { path: "D:\\Work\\acme\\.majhi" },
    ]);
    expect(rootArgs(roots.slice(0, 1))).toEqual(["--root", "|D:\\Work\\northwind"]);
  });
});
