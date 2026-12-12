import { describe, expect, it } from "vitest";
import { lockArgs, protectionLock } from "./roots.ts";

describe("protection lock", () => {
  it("closes every root and the tasks folder, and opens each client project to its own workspace only", () => {
    const lock = protectionLock({
      roots: ["D:\\Work\\acme", "D:\\Work\\personal", "d:\\work\\ACME"],
      tasksDir: "D:\\Work\\tasks",
      projects: [
        { path: "D:\\Work\\acme\\api", org: "acme" },
        { path: "D:\\Work\\personal\\notes", org: "private" },
        { path: "D:\\Work\\personal\\northwind", org: "northwind" },
        { path: "D:\\Work\\globex\\app", org: "globex" },
      ],
      clients: new Set(["acme", "globex"]),
    });
    expect(lock).toEqual({
      roots: ["D:\\Work\\acme", "D:\\Work\\personal", "D:\\Work\\tasks"],
      projects: [
        { path: "D:\\Work\\acme\\api", workspace: "acme" },
        { path: "D:\\Work\\globex\\app", workspace: "globex" },
      ],
    });
    expect(
      lockArgs({ roots: ["D:\\Work"], projects: [{ path: "D:\\Work\\acme\\api", workspace: "acme" }] }),
    ).toEqual(["--root", "D:\\Work", "--project", "acme|D:\\Work\\acme\\api"]);
  });

  it("does not list the tasks folder twice when it is a root", () => {
    const lock = protectionLock({
      roots: ["D:\\Work"],
      tasksDir: "d:\\work\\",
      projects: [],
      clients: new Set(),
    });
    expect(lock.roots).toEqual(["D:\\Work"]);
  });
});
