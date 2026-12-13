import { describe, expect, it } from "vitest";
import type { ContainerInfo, ProcessInfo } from "./match.ts";
import { type LeftoverTask, TaskLeftovers } from "./service.ts";

const FOLDER = "/tasks/acme-api/fix-login";

function setup(status: string, opts: { terminals?: number[]; tasksDir?: string } = {}) {
  const tasks: LeftoverTask[] = [{ id: "ACME-1", folder: FOLDER, status }];
  const killed: number[] = [];
  const boxes: { ids: string[]; remove: boolean }[] = [];
  const notes: string[] = [];
  const processes: ProcessInfo[] = [
    { pid: 500, parent: 1, name: "vite", command: `node ${FOLDER}/web/node_modules/.bin/vite` },
    { pid: 501, parent: 500, name: "esbuild", command: `${FOLDER}/web/node_modules/esbuild --service` },
    { pid: 600, parent: 1, name: "bash", cwd: FOLDER },
    { pid: 700, parent: 1, name: "node", command: "node /home/owner/acme-api/server.js" },
  ];
  const containers: ContainerInfo[] = [
    { id: "c1", name: "api-db-1", running: true, composeDir: FOLDER, mounts: [], majhis: false },
    { id: "c2", name: "old-1", running: false, composeDir: FOLDER, mounts: [], majhis: false },
    { id: "c3", name: "owner-db", running: true, composeDir: "/home/owner/acme-api", mounts: [], majhis: false },
  ];
  const leftovers = new TaskLeftovers({
    tasks: () => tasks,
    task: (id) => tasks.find((t) => t.id === id),
    tasksDir: async () => opts.tasksDir ?? "/tasks",
    terminalPids: () => opts.terminals ?? [],
    note: (_t, text) => notes.push(text),
    platform: "linux",
    list: { processes: async () => processes, containers: async () => containers },
    stop: {
      processes: async (pids) => void killed.push(...pids),
      containers: async (ids, remove) => void boxes.push({ ids: [...ids], remove }),
    },
  });
  return { leftovers, killed, boxes, notes, tasks };
}

describe("what a task left running", () => {
  it("is stopped when the task waits, and only what runs from its folder", async () => {
    const { leftovers, killed, boxes, notes } = setup("mr");
    await leftovers.settle("ACME-1");
    expect(killed.sort()).toEqual([500, 501, 600]);
    expect(boxes).toEqual([{ ids: ["c1"], remove: false }]);
    expect(notes[0]).toContain("Stopped what this task left running");
  });

  it("removes its containers when it is done, stopped ones too", async () => {
    const { leftovers, boxes } = setup("done");
    await leftovers.settle("ACME-1");
    expect(boxes).toEqual([{ ids: ["c1", "c2"], remove: true }]);
  });

  it("never touches a running task", async () => {
    const { leftovers, killed, boxes, notes } = setup("running");
    await leftovers.sweep();
    expect(killed).toEqual([]);
    expect(boxes).toEqual([]);
    expect(notes).toEqual([]);
  });

  it("never sweeps a task folder outside the tasks folder", async () => {
    const { leftovers, killed, boxes } = setup("mr", { tasksDir: "/elsewhere" });
    await leftovers.settle("ACME-1");
    expect(killed).toEqual([]);
    expect(boxes).toEqual([]);
  });

  it("keeps the owner's open terminal and what runs in it", async () => {
    const { leftovers, killed } = setup("review", { terminals: [600] });
    await leftovers.settle("ACME-1");
    expect(killed.sort()).toEqual([500, 501]);
  });
});
