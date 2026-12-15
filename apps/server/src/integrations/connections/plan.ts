import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { McpServerSpec, StdioServerSpec } from "@majhi/acp";
import {
  activeLists,
  CLI_PROFILE_DIR,
  type ConnectionConfig,
  type ConnectionListKey,
  type ConnectionType,
  cliRunEnv,
  cliTool,
  GLOBAL_CONNECTIONS,
  hostPorts,
  type ServiceProduct,
  serviceByUrl,
  textValue,
  words,
} from "@majhi/shared";
import type { SecretStore } from "../../platform/secrets/store.ts";
import type { HeldConnection } from "./access.ts";
import { browserServer } from "./browser.ts";
import type { GateConnection } from "./gate.ts";
import { cutKubeconfig, KubeconfigError, kubeconfigSecrets, mergeKubeconfigs } from "./kubeconfig.ts";

/** How an agent uses one of its connections: what TASK.md and majhi-connections list show. Never a value. */
export interface ConnectionUse {
  id: string;
  org: string;
  name: string;
  type: ConnectionType;
  description: string;
  /** One line: the variables, the kubectl context, the MCP server, the ssh tool. */
  use: string;
}

/** What one run gets from its connections (SPEC 5.14). */
export interface RunPlan {
  /** Variables the run starts with. */
  env: Record<string, string>;
  /** Files of the run's own folder, by name: the kubeconfig, file values. */
  files: { name: string; data: string | Buffer }[];
  /** MCP servers on the session. */
  servers: (McpServerSpec | StdioServerSpec)[];
  /** What the gate checks against. */
  gate: GateConnection[];
  /** Every secret value, by `<connection>.<field>`, to replace in what the run shows. */
  secrets: { name: string; value: string }[];
  uses: ConnectionUse[];
  /** Browser profiles, mounted read-write into this run only. */
  profiles: string[];
  /** Connections left out, and why, for the room. */
  problems: string[];
  /** Services on this computer the run reaches as `<id>.host`: majhi starts their forwarder before the run. */
  hostServices: HostService[];
}

/** One service on the owner's computer a run may reach: the connection id gives the name `<id>.host`. */
export interface HostService {
  id: string;
  ports: number[];
}

/** The name agents reach a service on this computer by, on the task's network. */
export const hostAlias = (id: string): string => `${id}.host`;

export interface PlanDeps {
  secrets: Pick<SecretStore, "get">;
  /** The folder of a connection's own files: ~/.majhi/connections/<id>/. */
  connectionDir: (id: string) => string;
  /** PLAYWRIGHT_BROWSERS_PATH of runs, for browser servers. */
  browsersPath?: string | undefined;
  /**
   * Where a browser connection's browser runs: the workspace's browser container, started when asked. Absent
   * without a runner (tests and development): the MCP server then starts its own browser on the profile.
   */
  browser?:
    | ((org: string, connection: string) => Promise<{ endpoint: string } | { problem: string }>)
    | undefined;
  /**
   * The bearer token of a connection signed in with OAuth (Connect, 5.14), renewed when it ends soon.
   * The run gets it as a header at session start; the refresh token never leaves majhi.
   */
  oauth?: ((connection: string) => Promise<{ token: string } | { problem: string }>) | undefined;
  /** What an MCP connection's server said about its tools at its last Test, by tool name. The gate reads it. */
  toolAnnotations?: ((connection: string) => GateConnection["toolAnnotations"]) | undefined;
  /** Whether a connection's one state is `connected`. A service on this computer is offered only then. */
  connected?: ((connection: string) => boolean) | undefined;
  /** The workspace's own git sign-in for a host, renewed when it ends soon (a `git` connection). */
  gitToken?:
    | ((
        org: string,
        provider: GitProvider,
        host: string,
      ) => Promise<{ token: string; oauth?: boolean } | { problem: string }>)
    | undefined;
}

export type GitProvider = "gitlab" | "github" | "bitbucket";

const PUBLIC_HOST: Record<GitProvider, string> = {
  github: "github.com",
  gitlab: "gitlab.com",
  bitbucket: "bitbucket.org",
};

/**
 * A `git` connection's service, host and CLI, with the public host when none is set. Bitbucket has
 * no CLI. `privateNetwork` is the owner's confirmation that a self-hosted server is on their own network.
 */
export function gitTarget(c: ConnectionConfig): {
  provider: GitProvider;
  host: string;
  cli: "glab" | "gh" | undefined;
  privateNetwork: boolean;
} {
  const chosen = textValue(c, "provider");
  const provider: GitProvider =
    chosen === "github" ? "github" : chosen === "bitbucket" ? "bitbucket" : "gitlab";
  const host = textValue(c, "host") ?? PUBLIC_HOST[provider];
  return {
    provider,
    host,
    cli: provider === "github" ? "gh" : provider === "gitlab" ? "glab" : undefined,
    privateNetwork: textValue(c, "private_network") === "yes",
  };
}

const SECRET = "secret:";
const FILE = "file:";

/** Builds a run's plan. `dir` is the run's own folder, where `files` will be written. */
export async function planConnections(
  held: readonly HeldConnection[],
  dir: string,
  deps: PlanDeps,
): Promise<RunPlan> {
  const plan: RunPlan = {
    env: {},
    files: [],
    servers: [],
    gate: [],
    secrets: [],
    uses: [],
    profiles: [],
    problems: [],
    hostServices: [],
  };
  const setBy = new Map<string, string>();
  /**
   * Sets a variable and answers the name it got. With `spare`, a name another connection already
   * set goes to the spare instead, so two sign-ins to one service both reach the run.
   */
  const setVar = (owner: string, name: string, value: string, spare?: string): string | undefined => {
    const first = setBy.get(name);
    if (first !== undefined && first !== owner) {
      if (spare !== undefined && spare !== name) return setVar(owner, spare, value);
      plan.problems.push(
        `${name} is set by ${first} and ${owner}; the run gets ${first}'s. Rename the variable on one of them in Connections.`,
      );
      return undefined;
    }
    setBy.set(name, owner);
    plan.env[name] = value;
    return name;
  };
  const secretOf = async (
    owner: string,
    field: string,
    ref: string | undefined,
  ): Promise<string | undefined> => {
    if (ref === undefined || !ref.startsWith(SECRET)) return undefined;
    const value = await deps.secrets.get(ref.slice(SECRET.length));
    if (value !== undefined) plan.secrets.push({ name: `${owner}.${field}`, value });
    return value;
  };
  const fileOf = async (owner: string, ref: string | undefined): Promise<Buffer | undefined> => {
    if (ref === undefined || !ref.startsWith(FILE)) return undefined;
    return readFile(join(deps.connectionDir(owner), ref.slice(FILE.length))).catch(() => undefined);
  };
  /** The entries of a list as variables. A file entry becomes the path of its copy in `dir`. */
  const entries = async (h: HeldConnection, key: ConnectionListKey): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const [name, entry] of Object.entries(h.connection[key] ?? {})) {
      if (entry.kind === "text" && entry.value !== undefined) out[name] = entry.value;
      if (entry.kind === "secret") {
        const value = await secretOf(h.id, name, entry.value);
        if (value !== undefined) out[name] = value;
      }
      if (entry.kind === "file") {
        const data = await fileOf(h.id, entry.value);
        if (data === undefined) continue;
        const file = `${h.id}-${name}`;
        plan.files.push({ name: file, data });
        out[name] = join(dir, file);
      }
    }
    return out;
  };
  const use = (h: HeldConnection, line: string) =>
    plan.uses.push({
      id: h.id,
      org: h.org,
      name: h.connection.name,
      type: h.connection.type,
      description: h.connection.description ?? "",
      use: line,
    });
  const gate = (h: HeldConnection, extra: Partial<GateConnection> = {}) => {
    const toolAnnotations = deps.toolAnnotations?.(h.id);
    plan.gate.push({
      id: h.id,
      type: h.connection.type,
      allow: h.connection.allow ?? [],
      ...(toolAnnotations === undefined ? {} : { toolAnnotations }),
      ...extra,
    });
  };

  // Every kubectl connection is one context of one kubeconfig, named after the connection.
  const kube: { id: string; text: string; context: string; namespace?: string | undefined }[] = [];
  for (const h of held.filter((c) => c.connection.type === "kubectl")) {
    const context = textValue(h.connection, "context");
    const text = (await fileOf(h.id, h.connection.fields?.kubeconfig))?.toString("utf8");
    if (context === undefined || text === undefined) {
      plan.problems.push(`${h.id} is not set up, so the run does not get it.`);
      continue;
    }
    const namespace = textValue(h.connection, "namespace");
    try {
      cutKubeconfig(text, context, namespace);
    } catch (err) {
      if (!(err instanceof KubeconfigError)) throw err;
      plan.problems.push(`${h.id}: ${err.message}`);
      continue;
    }
    kube.push({ id: h.id, text, context, namespace });
  }
  if (kube.length > 0) {
    const merged = mergeKubeconfigs(kube);
    plan.files.push({ name: "kubeconfig", data: merged });
    plan.env.KUBECONFIG = join(dir, "kubeconfig");
    for (const value of kubeconfigSecrets(merged)) {
      const owner = kube.find((k) => k.text.includes(value))?.id ?? kube[0]?.id ?? "kubectl";
      plan.secrets.push({ name: `${owner}.kubeconfig`, value });
    }
    kube.forEach((k, i) => {
      const h = held.find((c) => c.id === k.id);
      if (h === undefined) return;
      gate(h, { context: k.id });
      use(h, useLine(h, i === 0));
    });
  }

  for (const h of held) {
    const c = h.connection;
    switch (c.type) {
      case "kubectl":
        break;
      case "chat":
        // A chat app's token is majhi's alone: no run gets it, and nothing says the connection exists.
        break;
      case "env": {
        const vars = await entries(h, "vars");
        for (const [name, value] of Object.entries(vars)) setVar(h.id, name, value);
        const clis = words(textValue(c, "clis"));
        gate(h, { clis });
        use(h, useLine(h));
        break;
      }
      case "mail": {
        if (textValue(c, "mode") === "mcp") {
          await mcpServer(h, plan, entries, gate, use, deps.oauth, setVar);
          break;
        }
        const values: [string, string | undefined][] = [
          ["MAIL_IMAP_HOST", textValue(c, "imap_host")],
          ["MAIL_IMAP_PORT", textValue(c, "imap_port") ?? "993"],
          ["MAIL_SMTP_HOST", textValue(c, "smtp_host")],
          [
            "MAIL_SMTP_PORT",
            textValue(c, "smtp_host") === undefined ? undefined : (textValue(c, "smtp_port") ?? "465"),
          ],
          ["MAIL_USER", textValue(c, "user")],
          ["MAIL_PASSWORD", await secretOf(h.id, "password", c.fields?.password)],
        ];
        for (const [name, value] of values) if (value !== undefined) setVar(h.id, name, value);
        gate(h);
        use(h, useLine(h));
        break;
      }
      case "mcp":
        await mcpServer(h, plan, entries, gate, use, deps.oauth, setVar);
        break;
      case "browser": {
        const server = browserServer(textValue(c, "server"));
        const profile = join(deps.connectionDir(h.id), "profile");
        if (deps.browser === undefined) {
          plan.profiles.push(profile);
          plan.servers.push({
            type: "stdio",
            name: h.id,
            command: server.command,
            args: [...server.args(profile)],
            env: deps.browsersPath === undefined ? {} : { PLAYWRIGHT_BROWSERS_PATH: deps.browsersPath },
          });
        } else {
          // A browser belongs to one workspace: a connection of no workspace has no browser container to live in.
          if (h.org === GLOBAL_CONNECTIONS) {
            plan.problems.push(
              `${h.id} belongs to no workspace, so it has no browser of its own. Make it a connection of one workspace.`,
            );
            break;
          }
          const answer = await deps.browser(h.org, h.id);
          if ("problem" in answer) {
            plan.problems.push(`${h.id}: ${answer.problem} The run does not get it.`);
            break;
          }
          plan.servers.push({
            type: "stdio",
            name: h.id,
            command: server.command,
            args: [...server.attach(answer.endpoint)],
            env: {},
          });
        }
        gate(h, {
          server: h.id,
          readTools: [...server.reads, ...words(textValue(c, "read_tools"))],
          writeTools: words(textValue(c, "write_tools")),
        });
        use(h, useLine(h));
        break;
      }
      case "ssh":
        gate(h);
        use(h, useLine(h));
        break;
      case "host": {
        // Plain network access, so nothing for the gate to classify. Offered only while its check passes.
        const ports = hostPorts(c.fields?.ports);
        if (ports.length === 0 || deps.connected?.(h.id) !== true) {
          plan.problems.push(
            `${h.id} is not connected, so the run does not get it. Check it on the Connections page.`,
          );
          break;
        }
        plan.hostServices.push({ id: h.id, ports });
        use(h, useLine(h));
        break;
      }
      case "api": {
        // The owner's sign-in for this workspace, as a short-lived token in one variable. The
        // refresh token never leaves majhi.
        const name = textValue(c, "token_var");
        const answer =
          deps.oauth === undefined || name === undefined
            ? { problem: "It has no sign-in." }
            : await deps.oauth(h.id);
        if ("problem" in answer || name === undefined) {
          plan.problems.push(
            `${h.id}: ${"problem" in answer ? answer.problem : "It has no variable."} The run does not get it.`,
          );
          break;
        }
        setVar(h.id, name, answer.token);
        plan.secrets.push({ name: `${h.id}.oauth`, value: answer.token });
        gate(h, { clis: [] });
        use(h, useLine(h));
        break;
      }
      case "git": {
        // The workspace's own sign-in for the host, fresh at session start. The CLI reads it from
        // its variable; its refresh token never leaves majhi.
        const { provider, host, cli } = gitTarget(c);
        const answer =
          deps.gitToken === undefined
            ? { problem: "It has no sign-in." }
            : await deps.gitToken(h.org, provider, host);
        if ("problem" in answer) {
          plan.problems.push(`${h.id}: ${answer.problem} The run does not get it.`);
          break;
        }
        // The CLI's settings live in the run's own folder, never the owner's: gh and glab write their
        // settings file wherever they look, and the owner's own login must stay untouched.
        if (provider === "github") {
          setVar(h.id, "GH_TOKEN", answer.token);
          if (host !== "github.com") setVar(h.id, "GH_HOST", host);
          plan.files.push({ name: "gh/config.yml", data: "git_protocol: https\n" });
          setVar(h.id, "GH_CONFIG_DIR", join(dir, "gh"));
        } else if (provider === "gitlab") {
          setVar(h.id, "GITLAB_TOKEN", answer.token);
          setVar(h.id, "GITLAB_HOST", host);
          // glab sends GITLAB_TOKEN as a personal access token unless told: a signed-in one got 401. Told,
          // it will not start without an expiry date for the token in its settings.
          if (answer.oauth === true) setVar(h.id, "GLAB_IS_OAUTH2", "true");
          plan.files.push({ name: "glab/config.yml", data: glabConfig(host, answer.oauth === true) });
          setVar(h.id, "GLAB_CONFIG_DIR", join(dir, "glab"));
        } else {
          // A Bitbucket Cloud token is saved as `email:token`; Server's access token has no email.
          const at = answer.token.indexOf(":");
          if (at !== -1) setVar(h.id, "BITBUCKET_EMAIL", answer.token.slice(0, at));
          setVar(h.id, "BITBUCKET_API_TOKEN", at === -1 ? answer.token : answer.token.slice(at + 1));
          if (host !== "bitbucket.org") setVar(h.id, "BITBUCKET_HOST", host);
          plan.secrets.push({
            name: `${h.id}.api-token`,
            value: at === -1 ? answer.token : answer.token.slice(at + 1),
          });
        }
        plan.secrets.push({ name: `${h.id}.token`, value: answer.token });
        gate(h, { clis: cli === undefined ? [] : [cli] });
        // Bitbucket has no CLI: the line says how this token signs in, or the run guesses and gets 401.
        use(
          h,
          provider === "bitbucket" ? bitbucketLine(host, answer.token.includes(":")) : useLine(h),
        );
        break;
      }
      case "cli": {
        const tool = cliTool(textValue(c, "tool") ?? "");
        if (tool === undefined) {
          plan.problems.push(`${h.id} names no known tool, so the run does not get it.`);
          break;
        }
        // Only this connection's folder, and only the tool's own variables pointing into it.
        const profile = join(deps.connectionDir(h.id), CLI_PROFILE_DIR);
        for (const [name, value] of Object.entries(cliRunEnv(tool, profile))) setVar(h.id, name, value);
        plan.profiles.push(profile);
        gate(h, { clis: [tool.binary] });
        use(h, useLine(h));
        break;
      }
    }
  }
  return plan;
}

/** A remote server with its headers, or a local command with its environment. */
async function mcpServer(
  h: HeldConnection,
  plan: RunPlan,
  entries: (h: HeldConnection, key: ConnectionListKey) => Promise<Record<string, string>>,
  gate: (h: HeldConnection, extra?: Partial<GateConnection>) => void,
  use: (h: HeldConnection, line: string) => void,
  oauth: PlanDeps["oauth"],
  setVar: (owner: string, name: string, value: string, spare?: string) => string | undefined,
): Promise<void> {
  let tokenName: string | undefined;
  const c: ConnectionConfig = h.connection;
  const lists = activeLists(c.type, c.fields ?? {}).map((l) => l.key);
  if (textValue(c, "transport") === "local") {
    const command = textValue(c, "command");
    if (command === undefined) {
      plan.problems.push(`${h.id} has no command, so the run does not get it.`);
      return;
    }
    const env = lists.includes("env") ? await entries(h, "env") : {};
    plan.servers.push({ type: "stdio", name: h.id, command: "sh", args: ["-c", `exec ${command}`], env });
  } else {
    const url = textValue(c, "url");
    if (url === undefined) {
      plan.problems.push(`${h.id} has no URL, so the run does not get it.`);
      return;
    }
    const headers = lists.includes("headers") ? await entries(h, "headers") : {};
    if (textValue(c, "auth") === "oauth") {
      // The owner's sign-in for this workspace's connection, as a header. majhi always supplies it,
      // so the agent CLI never starts a sign-in of its own.
      const answer = oauth === undefined ? { problem: "It has no sign-in." } : await oauth(h.id);
      if ("problem" in answer) {
        plan.problems.push(`${h.id}: ${answer.problem} The run does not get it.`);
        return;
      }
      headers.Authorization = `Bearer ${answer.token}`;
      plan.secrets.push({ name: `${h.id}.oauth`, value: answer.token });
      // The service's own command-line tool reads the same sign-in from a variable.
      const tokenVar = serviceByUrl(url)?.tokenVar;
      if (tokenVar !== undefined) tokenName = setVar(h.id, tokenVar, answer.token, spareVar(tokenVar, h.id));
    }
    const type = textValue(c, "protocol") === "sse" ? "sse" : "http";
    const products = productsOf(c);
    if (products.length > 0) {
      // Each product is its own server on the same sign-in.
      for (const product of products) {
        const name = `${h.id}-${product.id}`;
        plan.servers.push({ type, name, url: product.mcpUrl, headers });
        gate(h, {
          server: name,
          readTools: words(textValue(c, "read_tools")),
          writeTools: words(textValue(c, "write_tools")),
          ...cliGate(c),
        });
      }
      use(h, useLine(h, false, tokenName));
      return;
    }
    plan.servers.push({ type, name: h.id, url, headers });
  }
  gate(h, {
    server: h.id,
    readTools: words(textValue(c, "read_tools")),
    writeTools: words(textValue(c, "write_tools")),
    ...cliGate(c),
  });
  use(h, useLine(h, false, tokenName));
}

/**
 * glab's settings for a run: its host, HTTPS for git, no update check, and for a signed-in token an
 * expiry date glab needs before it starts. The token itself stays in GITLAB_TOKEN, never in the file.
 */
export function glabConfig(host: string, oauth: boolean, now: Date = new Date()): string {
  // A run's token is fresh at session start; glab only needs a date it can read, not the true one.
  const expiry = new Date(now.getTime() + 2 * 60 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  return [
    "git_protocol: https",
    "check_update: false",
    "telemetry: false",
    `host: ${host}`,
    "hosts:",
    `  ${host}:`,
    `    api_host: ${host}`,
    "    api_protocol: https",
    "    git_protocol: https",
    ...(oauth ? ["    is_oauth2: true", `    oauth2_expiry_date: ${expiry}`] : []),
    "",
  ].join("\n");
}

/**
 * The variable a second sign-in to the same service gets: the connection's id before the usual
 * name, so it still ends like a credential and the gate still guards it.
 */
export function spareVar(name: string, id: string): string {
  return `${id
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")}_${name}`;
}

/** The command-line tools of a signed-in service that gives its token as a variable, for the gate. */
function cliGate(c: ConnectionConfig): Partial<GateConnection> {
  if (textValue(c, "auth") !== "oauth") return {};
  const service = serviceByUrl(textValue(c, "url") ?? "");
  return service?.tokenVar === undefined ? {} : { clis: service.clis ?? [] };
}

/** The products a remote MCP connection turned on, as its service lists them. */
export function productsOf(c: ConnectionConfig): ServiceProduct[] {
  const picked = words(textValue(c, "products"));
  if (picked.length === 0) return [];
  const service = serviceByUrl(textValue(c, "url") ?? "");
  return (service?.products ?? []).filter((p) => picked.includes(p.id));
}

/**
 * How an agent uses one connection, in one line, from its definition alone: never a value. `current`
 * marks the kubectl context a run's kubeconfig starts in.
 */
/**
 * How a run signs in to Bitbucket's API with the workspace's token. A Cloud API token comes with its email and
 * goes as Basic; a signed-in (OAuth) token or a Server access token has no email and goes as Bearer, the way
 * majhi itself sends it. `undefined` when the token is not known yet: both ways are named.
 */
export function bitbucketLine(host: string, withEmail: boolean | undefined): string {
  const api = host === "bitbucket.org" ? "https://api.bitbucket.org/2.0" : `https://${host}/rest/api/1.0`;
  const bearer = 'the header "Authorization: Bearer $BITBUCKET_API_TOKEN"';
  const basic = "Basic auth with BITBUCKET_EMAIL as the user and BITBUCKET_API_TOKEN as the password";
  const how =
    withEmail === true
      ? basic
      : withEmail === false
        ? `${bearer} (there is no email: Basic auth fails with 401)`
        : `${bearer}, or ${basic} when BITBUCKET_EMAIL is set`;
  return `Variable BITBUCKET_API_TOKEN holds this workspace's sign-in to ${host}. Call ${api} with ${how}. majhi already reads each merge request's state, checks and reviews: tasks.get has them. Anything that changes something asks the owner first.`;
}

export function useLine(h: HeldConnection, current = false, tokenName?: string): string {
  const c = h.connection;
  switch (c.type) {
    case "kubectl": {
      const namespace = textValue(c, "namespace");
      return `kubectl --context ${h.id}${current ? " (the current context)" : ""}${namespace ? `, namespace ${namespace}` : ""}.`;
    }
    case "env": {
      const names = Object.keys(c.vars ?? {});
      const clis = words(textValue(c, "clis"));
      return `${names.length === 0 ? "No variables." : `Variables ${names.join(", ")}.`}${clis.length > 0 ? ` For ${clis.join(", ")}.` : ""}`;
    }
    case "mail":
      return textValue(c, "mode") === "mcp"
        ? `MCP server ${h.id}. Sending mail asks the owner first.`
        : "Variables MAIL_IMAP_HOST, MAIL_IMAP_PORT, MAIL_SMTP_HOST, MAIL_SMTP_PORT, MAIL_USER and MAIL_PASSWORD. Sending mail asks the owner first.";
    case "mcp": {
      const products = productsOf(c);
      const servers =
        products.length === 0
          ? `MCP server ${h.id}.`
          : `MCP servers ${products.map((p) => `${h.id}-${p.id} (${p.name})`).join(", ")}.`;
      const service = textValue(c, "auth") === "oauth" ? serviceByUrl(textValue(c, "url") ?? "") : undefined;
      if (service?.tokenVar === undefined) return servers;
      const clis = service.clis ?? [];
      const tools = clis.length > 0 ? ` for ${clis.join(", ")}` : "";
      const held =
        tokenName === undefined || tokenName === service.tokenVar
          ? `Variable ${service.tokenVar} holds the sign-in${tools}.`
          : `Variable ${tokenName} holds this account's sign-in${tools}: give it to the command as ${service.tokenVar}.`;
      return `${servers} ${held} Commands that change something ask the owner first.`;
    }
    case "browser":
      return `MCP server ${h.id} (${browserServer(textValue(c, "server")).label}), with its own browser profile.`;
    case "api":
      return `Variable ${textValue(c, "token_var") ?? "ACCESS_TOKEN"} holds a short-lived token for ${c.name}. Anything that changes something asks the owner first.`;
    case "git": {
      const { host, cli, provider } = gitTarget(c);
      return cli === undefined && provider === "bitbucket"
        ? bitbucketLine(host, undefined)
        : `${cli ?? "The CLI"} is signed in to ${host} as this workspace. Commands that change something ask the owner first.`;
    }
    case "cli": {
      const tool = cliTool(textValue(c, "tool") ?? "");
      return `${tool?.binary ?? "The tool"} is signed in for this workspace only${textValue(c, "account") === undefined ? "" : ` as ${textValue(c, "account")}`}. Commands that change something ask the owner first.`;
    }
    case "host": {
      const ports = hostPorts(c.fields?.ports);
      return `${hostAlias(h.id)}: ports ${ports.join(", ")}. Reach it at ${hostAlias(h.id)}:${ports[0] ?? "<port>"}. Nothing else on the owner's computer is reachable.`;
    }
    case "ssh":
      return `Run a command on it with the majhi-connections ssh tool (connection ${h.id}). Commands that change something wait for the owner.`;
    case "chat":
      return "Only majhi reads this chat app. Runs do not get it.";
  }
}
