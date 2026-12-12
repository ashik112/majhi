import type { AccountConfig } from "@majhi/shared";
import { describe, expect, it } from "vitest";
import { homeRefusal } from "./homes.ts";

const own: AccountConfig = { tool: "claude", org: "private", auth: "login" };
const forClients: AccountConfig = { ...own, clients: true };
const acmes: AccountConfig = { tool: "codex", org: "acme", auth: "login" };

describe("full-access and sandboxed sessions never share an account's folder natively", () => {
  const check = (account: AccountConfig, session: "full" | "sandboxed", owner: "full" | "sandboxed") =>
    homeRefusal({ accountId: "claude-x", account, session, owner, workspace: "Acme" });

  it("keeps Private's own sign-in from sandboxed clients, and a clients' sign-in from Private", () => {
    // A client on the owner's own account could leave a hook that Private's agents run with the whole computer.
    expect(check(own, "sandboxed", "full")).toMatch(/cannot share/);
    expect(check(forClients, "full", "full")).toMatch(/kept for client workspaces/);
  });

  it("lets each side use its own", () => {
    expect(check(own, "full", "full")).toBeUndefined();
    expect(check(forClients, "sandboxed", "full")).toBeUndefined();
    // A client's own account serves only that client: its access is the client's.
    expect(check(acmes, "sandboxed", "sandboxed")).toBeUndefined();
    expect(check(acmes, "full", "full")).toBeUndefined();
  });
});
