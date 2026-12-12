import type { AccountConfig } from "@majhi/shared";
import { describe, expect, it } from "vitest";
import { homeRefusal } from "./homes.ts";

const privates: AccountConfig = { tool: "claude", org: "private", auth: "login" };
const acmes: AccountConfig = { tool: "claude", org: "acme", auth: "login" };

describe("natively, no two workspaces with different access, and no two clients, share an account's folder", () => {
  const check = (
    account: AccountConfig,
    org: string,
    session: "full" | "sandboxed",
    owner: "full" | "sandboxed",
  ) => homeRefusal({ accountId: "claude-x", account, org, session, owner, workspace: org });

  it("keeps a sandboxed client to its own account", () => {
    // On Private's account a client could leave a hook Private's agents run with the whole computer.
    expect(check(privates, "acme", "sandboxed", "full")).toMatch(/own Claude account/);
    expect(check(acmes, "acme", "sandboxed", "sandboxed")).toBeUndefined();
  });

  it("keeps full-access sessions off a sandboxed workspace's account", () => {
    expect(check(privates, "private", "full", "full")).toBeUndefined();
    expect(check(privates, "northwind", "full", "full")).toBeUndefined();
    // Private set to sandboxed: its account is then a sandboxed one.
    expect(check(privates, "northwind", "full", "sandboxed")).toMatch(/belongs to a sandboxed workspace/);
  });
});
