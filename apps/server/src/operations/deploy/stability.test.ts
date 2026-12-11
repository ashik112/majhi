import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { git, makeRepo, tempDir } from "../../testing/fixtures.ts";
import { deployGit } from "./git.ts";
import { C1, C2, environment, GH, push, type Rig, rig } from "./testing/rig.ts";

let r: Rig;
afterEach(async () => {
  if (r) {
    await r.service.idle();
    await r.hosts.close();
    r.store.close();
  }
});

it("accepts a real merge commit with the checked tree and rejects a later code change", async () => {
  const temp = await tempDir();
  try {
    await makeRepo(temp.dir, { branch: "main", commit: true });
    await git(temp.dir, "checkout", "-b", "checked");
    await writeFile(join(temp.dir, "feature.txt"), "verified content");
    await git(temp.dir, "add", ".");
    await git(temp.dir, "commit", "-m", "Checked change");
    const checked = (await git(temp.dir, "rev-parse", "HEAD")).trim();
    await git(temp.dir, "checkout", "main");
    await git(temp.dir, "merge", "--no-ff", "checked", "-m", "Merge checked change");
    const merge = (await git(temp.dir, "rev-parse", "HEAD")).trim();
    expect(merge).not.toBe(checked);
    r = await rig([environment("production")], "github", {}, { path: temp.dir, git: deployGit });
    r.landed.clear();
    r.landed.add(checked);
    push(r, merge);
    const request = { project: "storefront", env: "production", runs: GH };
    expect(await r.service.evaluate(request, "owner")).toMatchObject({ ok: true });
    await writeFile(join(temp.dir, "feature.txt"), "unverified content");
    await git(temp.dir, "add", ".");
    await git(temp.dir, "commit", "-m", "Unverified change");
    expect(await r.service.evaluate(request, "owner")).toMatchObject({ ok: false, kind: "unverified" });
  } finally {
    await temp.cleanup();
  }
});

it.each([200, 503])(
  "reconciles only a checked observed deployment with healthy status %s",
  async (status) => {
    r = await rig([
      environment("production", {
        recipe: { from: { file: "deploy.yml" }, deploy: GH, asks: [], answers: {} },
      }),
    ]);
    push(r, C1);
    const { records } = await r.service.plan(
      { task: "ACM-1", steps: [{ project: "storefront", env: "production", runs: GH }] },
      "captain",
    );
    const record = records[0];
    if (!record) throw new Error("missing plan");
    vi.spyOn(r.service, "current").mockResolvedValue({ from: "ci", commit: C1, version: "1.2.3" });
    r.health.status = status;
    r.service.reconcilePlanned(record);
    await r.service.idle();
    expect(r.store.deploys.get(record.id)?.state).toBe(status === 200 ? "live" : "planned");
    if (status === 200)
      expect(r.store.deploys.get(record.id)).toMatchObject({
        commit: C1,
        version: "1.2.3",
        check: { ok: true },
      });
    expect(r.remote).toHaveLength(0);
    expect(r.incidents).toHaveLength(0);
    expect(r.hosts.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  },
);

it("prefers the target's observed deployment over an older live record", async () => {
  r = await rig(
    [
      environment("production", {
        recipe: {
          from: { file: ".gitlab-ci.yml" },
          deploy: GH,
          asks: [],
          answers: {},
          live: { kind: "gitlab-environment", remote: "origin", name: "production" },
        },
      }),
    ],
    "gitlab",
  );
  const old = r.store.deploys.create({
    org: "acme",
    project: "storefront",
    env: "production",
    commit: C1,
    state: "queued",
    by: "owner",
    at: new Date().toISOString(),
  });
  if (!old) throw new Error("missing record");
  r.store.deploys.move(old.id, "queued", "running", new Date().toISOString());
  r.store.deploys.move(old.id, "running", "verifying", new Date().toISOString());
  r.store.deploys.move(old.id, "verifying", "live", new Date().toISOString(), { version: "1.0.0" });
  vi.spyOn(r.providers["gitlab-job"], "liveVersion").mockResolvedValue({ version: "1.2.3", commit: C2 });
  expect(await r.service.current("storefront", "production")).toMatchObject({
    from: "ci",
    version: "1.2.3",
    commit: C2,
  });
});
