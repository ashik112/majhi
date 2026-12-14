import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commandAt } from "./ssh.ts";
import { C1, C2, environment, GH, push, type Rig, rig } from "./testing/rig.ts";

describe("deploy", () => {
  let r: Rig;
  afterEach(async () => {
    await r.service.idle();
    await r.hosts.close();
    r.store.close();
  });

  describe("a plan of two environments", () => {
    beforeEach(async () => {
      r = await rig([environment("staging"), environment("production")]);
      push(r, C1);
    });

    const planBoth = () =>
      r.service.plan(
        {
          task: "ACM-1",
          steps: [
            { project: "storefront", env: "staging", runs: GH },
            { project: "storefront", env: "production", runs: GH },
          ],
        },
        "captain",
      );

    it("keeps the head out of a planned step until it runs, and does not deploy production before staging is live", async () => {
      const { records } = await planBoth();
      const [staging, production] = records;
      expect(records.map((x) => [x.env, x.state, x.seq])).toEqual([
        ["staging", "planned", 1],
        ["production", "planned", 2],
      ]);
      await expect(r.service.deploy({ record: production?.id ?? 0 }, "owner")).rejects.toThrow(
        /storefront staging is not live/,
      );
      const out = await r.service.deploy({ record: staging?.id ?? 0 }, "captain");
      expect(out.record.commit).toBe(C1);
      await r.service.idle();
      const next = await r.service.deploy({ record: production?.id ?? 0 }, "owner");
      expect(next.repeat).toBe(false);
      await r.service.idle();
      expect(r.store.deploys.get(production?.id ?? 0)).toMatchObject({ state: "live", commit: C1 });
    });

    it("opens one incident for a production deploy whose check fails, after staging went live, and tells the owner", async () => {
      const { records } = await planBoth();
      const [staging, production] = records;
      await r.service.deploy({ record: staging?.id ?? 0 }, "captain");
      await r.service.idle();
      r.health.status = 503;
      await r.service.deploy({ record: production?.id ?? 0 }, "captain");
      await r.service.idle();
      const failed = r.store.deploys.get(production?.id ?? 0);
      expect(failed?.state === "failed" || failed?.state === "rolled-back").toBe(true);
      expect(failed?.incident).toBe("ACM-77");
      expect(r.incidents.map((i) => [i.record.env, i.title])).toEqual([
        ["production", "Deploy of storefront to production failed at 1111111"],
      ]);
      expect(r.tell).toHaveLength(1);
    });
  });

  describe("a server command the owner wrote", () => {
    const runs = [{ kind: "ssh" as const, connection: "acme-host", command: "./deploy.sh {commit}" }];

    it("runs it with the commit, and goes back by running it again with the earlier one", async () => {
      r = await rig([environment("production", { check: "https://shop.acme.example/health" })]);
      push(r, C1);
      await r.service.deploy({ project: "storefront", env: "production", runs }, "owner");
      await r.service.idle();
      push(r, C2);
      r.health.status = 503;
      await r.service.deploy({ project: "storefront", env: "production", runs }, "owner");
      await r.service.idle();
      expect(r.remote.map((x) => [x.alias, x.command])).toEqual([
        ["deploy@203.0.113.7", `./deploy.sh ${C1}`],
        ["deploy@203.0.113.7", `./deploy.sh ${C2}`],
        ["deploy@203.0.113.7", `./deploy.sh ${C1}`],
      ]);
    });

    it("never rolls back an environment that is still healthy after a run failed, and says so in the incident", async () => {
      r = await rig([environment("production", { check: "https://shop.acme.example/health" })]);
      push(r, C1);
      await r.service.deploy({ project: "storefront", env: "production", runs }, "owner");
      await r.service.idle();
      push(r, C2);
      r.remoteRun.code = 1;
      await r.service.deploy({ project: "storefront", env: "production", runs }, "owner");
      await r.service.idle();
      // The failed run, and no run of the earlier commit after it.
      expect(r.remote.map((x) => x.command)).toEqual([`./deploy.sh ${C1}`, `./deploy.sh ${C2}`]);
      expect(r.incidents.at(-1)?.text).toMatch(/production is healthy \(.*\), so nothing was rolled back\./);
      expect(r.incidents.at(-1)?.text).not.toMatch(/by hand/);
    });

    it("puts nothing but a hex commit in a command", () => {
      expect(commandAt("./deploy.sh", "not a commit; rm -rf /")).toBe("./deploy.sh");
      expect(commandAt("./deploy.sh {commit}", C1)).toBe(`./deploy.sh ${C1}`);
      expect(() => commandAt("./deploy.sh {commit}", "abc1234; rm -rf /")).toThrow(/not a commit/);
      expect(() => commandAt("./deploy.sh {commit}", "$(id)")).toThrow(/not a commit/);
    });
  });
});
