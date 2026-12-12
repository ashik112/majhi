import { join } from "node:path";
import { type AccountRuntime, agentHomePath, INTERNAL_ORG } from "@majhi/acp";
import { type AccountConfig, type PcAccess, PRIVATE, type Task } from "@majhi/shared";

/** `<majhi home>/accounts/<id>`: the account's own folder. Ids cannot contain slashes or dots. Sign-in, probes and usage reads only. */
export function accountHome(majhiHome: string, id: string): string {
  return join(majhiHome, "accounts", id);
}

/**
 * The account as a probe, a login and a usage read use it: its own folder is the config home. Never for an
 * agent session (`sessionRuntime`): no run mounts this folder.
 */
export function accountRuntime(
  majhiHome: string,
  id: string,
  config: AccountConfig,
  apiKey?: string,
): AccountRuntime {
  const account: AccountRuntime = { tool: config.tool, home: accountHome(majhiHome, id) };
  if (apiKey !== undefined) account.apiKey = apiKey;
  return account;
}

/**
 * The account as an agent session uses it. In a runner (`isolated`): its workspace's own home,
 * `agent-homes/<org>/<account>`, with the account's folder only as the source of its sign-in file and of what a
 * new home is seeded with. Next to majhi (`MAJHI_RUNNER=local`) agents have no isolation at all, so a workspace
 * home would add nothing, and Claude refuses the link that would share the sign-in: the account folder stays the
 * home, as it always was there.
 */
export function sessionRuntime(
  majhiHome: string,
  id: string,
  config: AccountConfig,
  org: string,
  isolated: boolean,
  apiKey?: string,
): AccountRuntime {
  if (!isolated) return accountRuntime(majhiHome, id, config, apiKey);
  const account: AccountRuntime = {
    tool: config.tool,
    home: agentHomePath(majhiHome, org, id),
    accountHome: accountHome(majhiHome, id),
  };
  if (apiKey !== undefined) account.apiKey = apiKey;
  return account;
}

/**
 * Where majhi runs agents natively (MAJHI_RUNNER=sandbox, the desktop app), why a session may not use this
 * account, or undefined when it may. There every session on an account shares the account's folder as its home,
 * and a sandboxed agent can write in it (a hook, an MCP server, CLAUDE.md) what a full-access session would then
 * run with the whole computer. So the two never share an account: a full-access session refuses a Private account
 * kept for clients, and a sandboxed one refuses an account of a full-access workspace (Private's own, unless kept
 * for clients). A workspace's own account serves only that workspace, so it is the workspace's own access.
 */
export function homeRefusal(input: {
  accountId: string;
  account: AccountConfig;
  /** The session's workspace's access. */
  session: PcAccess;
  /** The access of the workspace that owns the account. */
  owner: PcAccess;
  /** The session's workspace's name, for the sentence. */
  workspace: string;
}): string | undefined {
  const forClients =
    input.account.org === PRIVATE ? input.account.clients === true : input.owner === "sandboxed";
  if (input.session === "full" && forClients) {
    return `${input.accountId} is kept for client workspaces, so ${input.workspace}'s agents, which may use this whole computer, cannot run on it. Give ${input.workspace} its own account in Accounts.`;
  }
  if (input.session === "sandboxed" && !forClients) {
    return `${input.workspace}'s agents are sandboxed and cannot share ${input.accountId}'s sign-in with agents that may use this whole computer. In Accounts, add a ${input.account.tool === "codex" ? "Codex" : "Claude"} account for Private, sign in, and keep it for client workspaces; then give ${input.workspace}'s agents that account.`;
  }
  return undefined;
}

/**
 * Whose home a task's sessions use. A workspace's task: that workspace's. A chat with no workspace (the
 * captain across all workspaces, the autonomy chat): the internal home, which no workspace's agent ever gets.
 * Any other task with no org (a LOCAL task is an arbitrary agent on arbitrary code): the Private workspace's,
 * never the captain's, so what it plants cannot reach a session that holds the admin tools.
 */
export function taskHomeOrg(task: Pick<Task, "org" | "kind">): string {
  if (task.org !== undefined) return task.org;
  return task.kind === "chat" ? INTERNAL_ORG : PRIVATE;
}

/** The secret name behind `key: secret:<name>`. */
export function secretName(ref: string): string {
  return ref.replace(/^secret:/, "");
}
