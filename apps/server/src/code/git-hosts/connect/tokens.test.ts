import { GCM_CLIENT_ID, type OAuthGrant, type OrgConfig } from "@majhi/shared";
import { describe, expect, it } from "vitest";
import { GCM_TOKEN_LIFETIME_MS, GitTokens } from "./tokens.ts";

const NOW = Date.parse("2026-12-01T10:00:00.000Z");

function world(expiresAt: string, gcmToken?: (org: string, username: string) => Promise<string>) {
  const grant: OAuthGrant = {
    v: 1,
    kind: "bitbucket",
    host: "bitbucket.org",
    clientId: GCM_CLIENT_ID,
    gcm: { org: "acme", username: "acme-dev" },
    expiresAt,
  };
  const secrets = new Map<string, string>([
    ["acme-bb-token", "old-token"],
    ["acme-bb-oauth", JSON.stringify(grant)],
    ["globex-bb-token", "globex-token"],
  ]);
  const orgs = {
    acme: {
      git_accounts: [
        {
          host: "bitbucket.org",
          account: "Acme Dev",
          token: "secret:acme-bb-token",
          oauth: "secret:acme-bb-oauth",
        },
      ],
    },
    globex: {
      git_accounts: [{ host: "bitbucket.org", account: "Globex Dev", token: "secret:globex-bb-token" }],
    },
  } as unknown as Record<string, OrgConfig>;
  const asked: [string, string][] = [];
  const tokens = new GitTokens({
    orgs: async () => orgs,
    secrets: {
      get: async (name) => secrets.get(name),
      set: async (name, value) => void secrets.set(name, value),
    },
    fetch: async () => {
      throw new Error("no network in this test");
    },
    now: () => NOW,
    ...(gcmToken === undefined
      ? {}
      : {
          gcmToken: async (org: string, username: string) => {
            asked.push([org, username]);
            return gcmToken(org, username);
          },
        }),
  });
  return { tokens, secrets, asked };
}

describe("GitTokens with a Git Credential Manager sign-in", () => {
  it("asks the helper for the grant's own workspace only, and keeps the new token", async () => {
    const { tokens, secrets, asked } = world(new Date(NOW + 60_000).toISOString(), async () => "new-token");
    expect(await tokens.value("secret:acme-bb-token")).toBe("new-token");
    expect(asked).toEqual([["acme", "acme-dev"]]);
    expect(secrets.get("acme-bb-token")).toBe("new-token");
    const grant = JSON.parse(secrets.get("acme-bb-oauth") ?? "{}") as OAuthGrant;
    expect(grant.gcm).toEqual({ org: "acme", username: "acme-dev" });
    expect(Date.parse(grant.expiresAt)).toBe(NOW + GCM_TOKEN_LIFETIME_MS);
    // Another workspace's token is never refreshed through acme's GCM store.
    expect(await tokens.value("secret:globex-bb-token")).toBe("globex-token");
    expect(asked).toHaveLength(1);
  });

  it("uses the saved token while it has time left", async () => {
    const { tokens, asked } = world(new Date(NOW + GCM_TOKEN_LIFETIME_MS).toISOString(), async () => "new");
    expect(await tokens.value("secret:acme-bb-token")).toBe("old-token");
    expect(asked).toEqual([]);
  });

  it("answers refused when GCM cannot refresh, so the owner signs in again", async () => {
    const { tokens, secrets } = world(new Date(NOW).toISOString(), async () => {
      throw new Error("Bitbucket needs a new sign-in for this workspace.");
    });
    const use = await tokens.withToken("acme", "bitbucket", "bitbucket.org", async (t) => t);
    expect(use.state).toBe("refused");
    expect(secrets.get("acme-bb-token")).toBe("old-token");
  });
});
