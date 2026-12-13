import { describe, expect, it } from "vitest";
import { type ContainerInfo, containersIn, inside, type ProcessInfo, processesIn, withDescendants } from "./match.ts";

const TASK = "D:\\Work\\.majhi\\acme-api\\fix-login";

describe("what belongs to a task's folder", () => {
  it("is inside the folder only, never a sibling with a longer name, never a whole drive", () => {
    expect(inside("D:\\Work\\.majhi\\acme-api\\fix-login\\web\\node_modules\\x.exe", TASK, true)).toBe(true);
    expect(inside("d:/work/.majhi/acme-api/fix-login", TASK, true)).toBe(true);
    expect(inside("D:\\Work\\.majhi\\acme-api\\fix-login-2\\x.exe", TASK, true)).toBe(false);
    expect(inside("D:\\Work\\acme-api\\x.exe", TASK, true)).toBe(false);
    expect(inside("D:\\anything", "D:\\", true)).toBe(false);
    expect(inside("/anything", "/", false)).toBe(false);
    // Case matters off Windows.
    expect(inside("/Users/owner/T/x", "/users/owner/t", false)).toBe(false);
  });

  it("finds a dev server's orphan by its program or command line, and keeps majhi's own", () => {
    const list: ProcessInfo[] = [
      { pid: 10, parent: 1, name: "esbuild.exe", exe: `${TASK}\\web\\node_modules\\@esbuild\\win32-x64\\esbuild.exe` },
      { pid: 11, parent: 1, name: "node.exe", exe: "C:\\Program Files\\nodejs\\node.exe", command: `node "${TASK}\\web\\node_modules\\vite\\bin\\vite.js" dev` },
      { pid: 12, parent: 1, name: "node.exe", exe: "C:\\Program Files\\nodejs\\node.exe", command: "node D:\\Work\\acme-api\\server.js" },
      { pid: 13, parent: 1, name: "majhi.exe", exe: "C:\\Programs\\majhi\\majhi.exe", command: `majhi.exe --cwd ${TASK}` },
      { pid: 14, parent: 1, name: "node.exe", command: `node ${TASK}-2\\x.js` },
    ];
    const found = processesIn(list, TASK, { windows: true, keep: new Set([13]) }).map((p) => p.pid);
    expect(found).toEqual([10, 11]);
  });

  it("finds containers by their compose folder or a mounted folder, never majhi's own or another folder's", () => {
    const list: ContainerInfo[] = [
      { id: "a", name: "api-db-1", running: true, composeDir: TASK, mounts: [], majhis: false },
      { id: "b", name: "web", running: true, mounts: [`${TASK}\\web`], majhis: false },
      { id: "c", name: "owner-db", running: true, composeDir: "D:\\Work\\acme-api", mounts: [], majhis: false },
      { id: "d", name: "majhi-acme-c-db", running: true, composeDir: TASK, mounts: [], majhis: true },
    ];
    expect(containersIn(list, TASK, true).map((c) => c.id)).toEqual(["a", "b"]);
  });

  it("takes the whole tree under a process, once each", () => {
    const list: ProcessInfo[] = [
      { pid: 1, parent: 0, name: "a" },
      { pid: 2, parent: 1, name: "b" },
      { pid: 3, parent: 2, name: "c" },
      { pid: 4, parent: 9, name: "d" },
    ];
    expect(withDescendants(list, [1, 2])).toEqual([1, 2, 3]);
  });
});
