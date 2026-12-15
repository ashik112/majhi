import { join, normalize } from "node:path";
import type { ConnectionConfig } from "@majhi/shared";
import { describe, expect, it } from "vitest";
import { runConnections } from "../access.ts";
import { planConnections } from "../plan.ts";
import { connectionDir } from "../service.ts";

describe("what a run of one workspace gets of a tool's sign-in", () => {
  const home = "/Users/owner/.majhi";
  const cli = (tool: string, account: string): ConnectionConfig => ({
    type: "cli",
    name: tool,
    fields: { tool, account },
  });
  const orgs = {
    acme: { connections: { vercel: cli("vercel", "ops@acme.example"), aws: cli("aws", "acme-prod") } },
    globex: { connections: { "vercel-2": cli("vercel", "dev@globex.example") } },
  };
  const deps = (
    oauth: (id: string) => Promise<{ token: string } | { problem: string }> = async () => ({
      problem: "none",
    }),
  ) => ({
    secrets: { get: async () => undefined },
    connectionDir: (id: string) => connectionDir(home, id),
    oauth,
  });

  it("gives a run in workspace A only A's folders and the tool's own variables", async () => {
    const held = runConnections({
      agent: { id: "acme-dev", scope: "acme" },
      task: { org: "acme", connections: [] },
      orgs,
    });
    const plan = await planConnections(held, "/run", deps());
    const text = JSON.stringify(plan);
    expect(plan.profiles.sort()).toEqual([
      join(home, "connections/aws/profile"),
      join(home, "connections/vercel/profile"),
    ]);
    expect(normalize(plan.env.XDG_DATA_HOME ?? "")).toBe(join(home, "connections/vercel/profile/xdg/data"));
    expect(normalize(plan.env.AWS_CONFIG_FILE ?? "")).toBe(join(home, "connections/aws/profile/aws/config"));
    // Nothing of workspace B, and nothing that moves the agent's own home.
    expect(text).not.toContain("vercel-2");
    expect(plan.env.HOME).toBeUndefined();
    expect(Object.keys(plan.env).sort()).toEqual([
      "AWS_CONFIG_FILE",
      "AWS_SHARED_CREDENTIALS_FILE",
      "XDG_DATA_HOME",
    ]);
    // Its changes ask first.
    expect(plan.gate.find((g) => g.id === "vercel")?.clis).toEqual(["vercel"]);
  });

  it("gives a GitLab run its own glab settings, never the owner's", async () => {
    const held = runConnections({
      agent: { id: "acme-dev", scope: "acme" },
      task: { org: "acme", connections: [] },
      orgs: {
        acme: {
          connections: { "gitlab-acme": { type: "git", name: "GitLab", fields: { provider: "gitlab" } } },
        },
      },
    });
    const plan = await planConnections(held, "/run", {
      ...deps(),
      gitToken: async () => ({ token: "token-of-acme", oauth: true }),
    });
    expect(normalize(plan.env.GLAB_CONFIG_DIR ?? "")).toBe(join("/run", "glab"));
    const config = plan.files.find((f) => f.name === "glab/config.yml");
    expect(String(config?.data)).toContain("is_oauth2: true");
    expect(String(config?.data)).toMatch(/oauth2_expiry_date: \d{4}-\d\d-\d\dT/);
    // The token reaches glab through its variable only.
    expect(String(config?.data)).not.toContain("token-of-acme");
  });

  it("tells a Bitbucket run how its token signs in: Bearer when signed in, Basic with an email", async () => {
    const held = runConnections({
      agent: { id: "acme-dev", scope: "acme" },
      task: { org: "acme", connections: [] },
      orgs: {
        acme: {
          connections: { "bitbucket-acme": { type: "git", name: "Bitbucket", fields: { provider: "bitbucket" } } },
        },
      },
    });
    const line = async (token: string, oauth: boolean) =>
      (
        await planConnections(held, "/run", { ...deps(), gitToken: async () => ({ token, oauth }) })
      ).uses.find((u) => u.id === "bitbucket-acme")?.use ?? "";
    const signedIn = await line("oauth-of-acme", true);
    expect(signedIn).toContain("Authorization: Bearer $BITBUCKET_API_TOKEN");
    expect(signedIn).toContain("Basic auth fails");
    const apiToken = await line("owner@acme.example:token-of-acme", false);
    expect(apiToken).toContain("Basic auth with BITBUCKET_EMAIL");
    expect(apiToken).not.toContain("Bearer");
  });

  it("gives two sign-ins to one service each their own variable, both guarded", async () => {
    const signedIn = (name: string): ConnectionConfig => ({
      type: "mcp",
      name,
      fields: { transport: "remote", url: "https://accounts.mcp.digitalocean.com/mcp", auth: "oauth" },
    });
    const held = runConnections({
      agent: { id: "acme-dev", scope: "acme" },
      task: { org: "acme", connections: [] },
      orgs: { acme: { connections: { digitalocean: signedIn("One"), "digitalocean-2": signedIn("Two") } } },
    });
    const plan = await planConnections(
      held,
      "/run",
      deps(async (id: string) => ({ token: `token-of-${id}` })),
    );
    expect(plan.problems).toEqual([]);
    const vars = Object.keys(plan.env).filter((k) => k.endsWith("DIGITALOCEAN_ACCESS_TOKEN"));
    expect(vars.sort()).toEqual(["DIGITALOCEAN_2_DIGITALOCEAN_ACCESS_TOKEN", "DIGITALOCEAN_ACCESS_TOKEN"]);
    expect(new Set(vars.map((k) => plan.env[k])).size).toBe(2);
    const two = plan.uses.find((u) => u.id === "digitalocean-2");
    expect(JSON.stringify(two)).toContain("DIGITALOCEAN_2_DIGITALOCEAN_ACCESS_TOKEN");
  });
});
