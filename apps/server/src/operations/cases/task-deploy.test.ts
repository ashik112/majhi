import type { Task } from "@majhi/shared";
import { describe, expect, it } from "vitest";
import { waitingDeployDecisions } from "../deploy/decisions.ts";
import { DeployPlanner } from "../deploy/plan.ts";
import { gitlabWorld, portsOf } from "../deploy/testing/gitlab-shop.ts";
import { C2, push as pushTo, type Rig } from "../deploy/testing/rig.ts";
import { CaseDeployer } from "./deploy.ts";
import { TaskDeploy, toRun } from "./task-deploy.ts";

/**
 * A finished task's deploy to three targets of a project whose deploy is GitLab jobs (the fake GitLab and hosts of the
 * case deploy's own test): the plan is one decision for the owner, and one click runs every target in order.
 */

const task = {
  id: "ACM-1",
  title: "Globex cannot print slips",
  repos: [
    {
      project: "storefront",
      branch: "fix/slips",
      landed: { commit: C2, into: "main", at: "2026-10-23T09:00:00.000Z" },
    },
  ],
} as unknown as Task;

/** The task merged on GitHub (base at C2); GitLab, which deploys, still has the first commit. Its plan is written. */
async function plannedWorld(): Promise<Rig> {
  const r = await gitlabWorld();
  pushTo(r, C2);
  // The captain names the target the task is about; majhi adds every other production target of the project.
  await r.service.plan({ task: "ACM-1", steps: [{ project: "storefront", env: "globex" }] }, "captain");
  return r;
}

function deployOf(r: Rig) {
  const running: Promise<void>[] = [];
  const notes: string[] = [];
  const deployer = new CaseDeployer({
    ...portsOf(r, ["backend/app/slips.py"]),
    // The task merged already: nothing lands, and nothing asks the hand-off checks again.
    land: async () => {
      throw new Error("a finished task lands nothing");
    },
    // As the app wires it: the owner's click asks again for a target that failed at this commit.
    deploy: async (input, actor, hint) => {
      const out = await r.service.deploy(
        actor === "owner" ? { ...input, retry: true } : input,
        actor,
        undefined,
        hint,
      );
      taskDeploy.recorded(out.record);
      return out;
    },
  });
  const asked: string[][] = [];
  const taskDeploy: TaskDeploy = new TaskDeploy({
    deployer,
    tasks: { get: (id) => (id === task.id ? task : undefined) },
    hasRecipe: async (project, env) =>
      r.project.environments.find((e) => e.env === env && project === r.project.id)?.recipe !== undefined,
    repo: r.store.deploys,
    note: (_task, _key, _level, text) => void notes.push(text),
    ask: async (_task, _key, questions) => void asked.push(questions.map((q) => q.id)),
    background: (run) => void running.push(run()),
  });
  return { taskDeploy, notes, asked, settled: () => Promise.all(running) };
}

const played = (r: Rig) => r.hosts.played.map((p) => [p.job, p.variables] as const);
const sent = (target: string, version: string) => ({
  TARGET: target,
  CONFIRM_TARGET: target,
  COMPONENTS: "backend",
  VERSION: version,
});

describe("a finished task's deploy", () => {
  it("is one decision for the owner, and one click pushes the commit, then builds, deploys and checks each target in order", async () => {
    const r = await plannedWorld();
    try {
      // One card for the whole task, naming every target, though the commit is not on the host that deploys yet.
      const planner = new DeployPlanner({
        service: r.service,
        repo: r.store.deploys,
        ship: async () =>
          ({
            steps: { deployStaging: "owner", deployProduction: "owner" },
            rest: undefined,
            facts: {},
          }) as never,
        environments: async () => r.project.environments,
      });
      const steps = (await planner.stepsOf(task)).map(({ task: _task, ...step }) => step);
      expect(steps.map((s) => [s.env, s.state])).toEqual([
        ["globex", "waits-for-owner"],
        ["acme", "waits-for-previous"],
        ["initech", "waits-for-previous"],
      ]);
      const cards = waitingDeployDecisions([{ task: task.id, steps }], () => ({
        title: task.title,
        updatedAt: "2026-10-23T09:00:00.000Z",
      }));
      expect(cards.map((c) => [c.title, c.options.map((o) => o.label)])).toEqual([
        ["Deploy to production: Globex cannot print slips", ["Deploy"]],
      ]);
      expect(cards[0]?.sentence).toContain("storefront globex, storefront acme and storefront initech");
      expect(r.hosts.played).toEqual([]);
      expect(r.published).toEqual([]);

      // The click: nothing more is asked of the owner.
      const { taskDeploy, notes, settled } = deployOf(r);
      const first = await taskDeploy.start(task.id, "owner");
      expect(first?.record).toMatchObject({ env: "globex", task: "ACM-1" });
      await settled();

      expect(r.store.deploys.ofTask("ACM-1").map((d) => [d.env, d.state, d.by])).toEqual([
        ["globex", "live", "owner"],
        ["acme", "live", "owner"],
        ["initech", "live", "owner"],
      ]);
      // GitLab was sent the merged commit once, by the owner's click, before anything was played.
      expect(r.published).toEqual([{ remote: "gitlab", commit: C2, actor: "owner" }]);
      expect(played(r)).toEqual([
        ["image:build:globex", { VERSION: "globex-2.0.4" }],
        ["app:deploy:globex", sent("globex", "globex-2.0.4")],
        ["app:status:globex", { TARGET: "globex" }],
        ["image:build:production", { VERSION: "1.4.8" }],
        ["app:deploy:acme", sent("acme", "1.4.8")],
        ["app:status:acme", { TARGET: "acme" }],
        ["app:deploy:initech", sent("initech", "1.4.8")],
        ["app:status:initech", { TARGET: "initech" }],
      ]);
      expect(notes.filter((n) => n.endsWith("is live at 2222222."))).toHaveLength(3);
    } finally {
      await r.service.idle();
      await r.hosts.close();
      r.store.close();
    }
  });

  it("deploys a target whose image another target built from the version that build made, on a click per target", async () => {
    const r = await plannedWorld();
    try {
      const records = r.store.deploys.ofTask("ACM-1");
      const idOf = (env: string) => records.find((d) => d.env === env)?.id ?? 0;
      // The Run of the plan card: each planned target by its record, one after the other.
      for (const env of ["globex", "acme", "initech"]) {
        await r.service.deploy({ record: idOf(env), retry: true }, "owner");
        await r.service.idle();
      }
      expect(r.store.deploys.ofTask("ACM-1").map((d) => [d.env, d.state, d.version])).toEqual([
        ["globex", "live", "globex-2.0.4"],
        ["acme", "live", "1.4.8"],
        ["initech", "live", "1.4.8"],
      ]);
      // The production image is built once; initech gets the version that build made.
      expect(played(r).filter(([job]) => job === "image:build:production")).toHaveLength(1);
      expect(played(r).find(([job]) => job === "app:deploy:initech")?.[1]).toMatchObject({
        VERSION: "1.4.8",
      });
    } finally {
      await r.service.idle();
      await r.hosts.close();
      r.store.close();
    }
  });

  it("tries a failed target again with the version it should deploy, not the one its failed job was sent", async () => {
    const r = await plannedWorld();
    try {
      const records = r.store.deploys.ofTask("ACM-1");
      const idOf = (env: string) => records.find((d) => d.env === env)?.id ?? 0;
      // initech's deploy job fails the first time it is played, and works after.
      r.hosts.jobOutcomes.set("app:deploy:initech", ["failed"]);
      for (const env of ["globex", "acme", "initech"]) {
        await r.service.deploy({ record: idOf(env), retry: true }, "owner");
        await r.service.idle();
      }
      expect(r.store.deploys.get(idOf("initech"))?.state).not.toBe("live");
      const before = r.hosts.played.length;
      await r.service.deploy({ record: idOf("initech"), retry: true }, "owner");
      await r.service.idle();
      expect(r.store.deploys.get(idOf("initech"))).toMatchObject({ state: "live", version: "1.4.8" });
      // Played again with this attempt's variables, in a pipeline of its own: a GitLab retry would send the old ones.
      const again = r.hosts.played.slice(before).find((p) => p.job === "app:deploy:initech");
      expect(again?.variables).toMatchObject({ TARGET: "initech", VERSION: "1.4.8" });
      expect(r.hosts.played.filter((p) => p.job === "image:build:production")).toHaveLength(1);
    } finally {
      await r.service.idle();
      await r.hosts.close();
      r.store.close();
    }
  });

  it("leaves out a step whose environment the owner took off the project", async () => {
    const r = await plannedWorld();
    try {
      const planner = new DeployPlanner({
        service: r.service,
        repo: r.store.deploys,
        ship: async () =>
          ({
            steps: { deployStaging: "owner", deployProduction: "owner" },
            rest: undefined,
            facts: {},
          }) as never,
        environments: async () => r.project.environments,
      });
      expect((await planner.stepsOf(task)).map((s) => s.env)).toEqual(["globex", "acme", "initech"]);
      // initech's server is gone, and the owner removed the environment: the plan has two steps, its history keeps three.
      r.project.environments = r.project.environments.filter((e) => e.env !== "initech");
      expect((await planner.stepsOf(task)).map((s) => s.env)).toEqual(["globex", "acme"]);
      expect(r.store.deploys.ofTask("ACM-1")).toHaveLength(3);
    } finally {
      await r.service.idle();
      await r.hosts.close();
      r.store.close();
    }
  });

  it("puts the target that failed back and does not start the next", async () => {
    const r = await plannedWorld();
    try {
      r.hosts.jobOutcomes.set("app:deploy:acme", ["failed"]);
      // globex's check is green; acme is down when its job fails (a healthy one is never rolled back), then green again.
      r.health.queue = [200, 503];
      const { taskDeploy, notes, settled } = deployOf(r);
      await taskDeploy.start(task.id, "owner");
      await settled();

      expect(r.store.deploys.ofTask("ACM-1").map((d) => [d.env, d.state])).toEqual([
        ["globex", "live"],
        ["acme", "rolled-back"],
        // Never started: its row stays as it was planned.
        ["initech", "planned"],
      ]);
      expect(played(r)).toEqual([
        ["image:build:globex", { VERSION: "globex-2.0.4" }],
        ["app:deploy:globex", sent("globex", "globex-2.0.4")],
        ["app:status:globex", { TARGET: "globex" }],
        ["image:build:production", { VERSION: "1.4.8" }],
        ["app:deploy:acme", sent("acme", "1.4.8")],
        ["app:deploy:acme", sent("acme", "1.4.7")],
        ["app:status:acme", { TARGET: "acme" }],
      ]);
      expect(r.incidents.map((i) => i.record.env)).toEqual(["acme"]);
      expect(notes.some((n) => n.includes("acme did not go live"))).toBe(true);
    } finally {
      await r.service.idle();
      await r.hosts.close();
      r.store.close();
    }
  });

  it("runs the targets not live yet again on the owner's Retry, from their recipe, and never on the captain's", async () => {
    const r = await plannedWorld();
    try {
      r.hosts.jobOutcomes.set("app:deploy:acme", ["failed"]);
      r.health.queue = [200, 503];
      const first = deployOf(r);
      await first.taskDeploy.start(task.id, "owner");
      await first.settled();
      expect(r.store.deploys.ofTask("ACM-1").map((d) => [d.env, d.state])).toEqual([
        ["globex", "live"],
        ["acme", "rolled-back"],
        ["initech", "planned"],
      ]);
      // The captain does not try a failed deploy again by itself: only the planned target is its to start.
      expect(toRun(r.store.deploys.ofTask("ACM-1"), "captain").map((d) => d.env)).toEqual(["initech"]);
      expect(toRun(r.store.deploys.ofTask("ACM-1"), "owner").map((d) => d.env)).toEqual(["acme", "initech"]);

      const again = deployOf(r);
      await again.taskDeploy.start(task.id, "owner");
      await again.settled();
      const last = new Map(r.store.deploys.ofTask("ACM-1").map((d) => [d.env, d.state]));
      expect([...last]).toEqual([
        ["globex", "live"],
        ["acme", "live"],
        ["initech", "live"],
      ]);
      expect(again.asked).toEqual([]);
    } finally {
      await r.service.idle();
      await r.hosts.close();
      r.store.close();
    }
  });

  it("plans an environment that has a recipe by its recipe, whatever runs the plan names", async () => {
    const r = await gitlabWorld();
    try {
      const named = [
        { kind: "github-workflow" as const, remote: "origin", workflow: "release.yml", ref: "base" as const },
      ];
      await r.service.plan(
        { task: "ACM-1", steps: [{ project: "storefront", env: "globex", runs: named }] },
        "captain",
      );
      const globex = r.store.deploys.ofTask("ACM-1").find((d) => d.env === "globex");
      const recipe = r.project.environments.find((e) => e.env === "globex")?.recipe;
      expect(globex?.runs).toEqual(recipe?.deploy);
    } finally {
      await r.service.idle();
      await r.hosts.close();
      r.store.close();
    }
  });
});
