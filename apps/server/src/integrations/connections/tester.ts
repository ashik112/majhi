import { randomBytes } from "node:crypto";
import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BaseEnv, Command, Spawner, SpawnRequest } from "@majhi/acp";
import {
  activeLists,
  type ConnectionConfig,
  type ConnectionFailure,
  type ConnectionListKey,
  type ConnectionTestResult,
  type ConnectionType,
  connectionType,
  FAILURE_LINE,
  type FieldKind,
  failureFromError,
  failureFromExit,
  hostPorts,
  serviceByUrl,
  sshTargetArgs,
  textValue,
} from "@majhi/shared";
import type { GitCheck } from "../../code/git-hosts/connect/check.ts";
import { sshConfigHosts } from "../../code/scan/sshConfig.ts";
import { type ChatProbe, ChatSendError } from "../../messaging/chat/adapter.ts";
import { SlackError } from "../../messaging/chat/slack/api.ts";
import { TelegramError } from "../../messaging/chat/telegram/api.ts";
import { errorCode, errorMessage, UserError } from "../../platform/errors.ts";
import type { SecretStore } from "../../platform/secrets/store.ts";
import { classifyProbe, runSsh, type SshRunFn } from "../../system/ssh/hosts.ts";
import { type BrowserServer, browserServer } from "./browser.ts";
import { type PortAnswer, probePort } from "./host-probe.ts";
import { cutKubeconfig, KubeconfigError } from "./kubeconfig.ts";
import { imapLogin, MailError, smtpGreeting } from "./mail.ts";
import {
  annotationsOf,
  callTool,
  type ListedTool,
  listTools,
  remoteTransport,
  SpawnedTransport,
} from "./mcp-client.ts";
import { gitTarget, productsOf } from "./plan.ts";
import { type ConnectionService, ownerOnlyDir } from "./service.ts";

const KUBECTL_TIMEOUT_MS = 45_000;
const COMMAND_TIMEOUT_MS = 60_000;
const MCP_TIMEOUT_MS = 30_000;
/** A first start may download the server from npm. */
const BROWSER_TIMEOUT_MS = 180_000;
const MAIL_TIMEOUT_MS = 15_000;
const MAX_OUTPUT = 256 * 1024;
/** A scratch folder older than this belongs to a Test that never cleaned up, like one cut short by a restart. */
const SCRATCH_MAX_AGE_MS = 60 * 60_000;
const SCRATCH_PREFIX = "test-";

export interface TesterDeps {
  connections: ConnectionService;
  secrets: SecretStore;
  /** The spawner of agent sessions: a Test's programs run where an agent's would. */
  spawner: Spawner;
  /** PATH and LANG of runs. Never majhi's own environment. */
  base: BaseEnv;
  /** Where a Test's scratch folders go: in the tasks folder, which a runner can mount. */
  scratchRoot: () => Promise<string>;
  /** Whose ~/.ssh/config holds the aliases. */
  hostHome: string;
  ssh?: SshRunFn;
  /**
   * The command of a browser MCP server. Default: `npx -y` at the pinned version. The runner image has
   * the servers, and tests replace it, so neither downloads one.
   */
  browserCommand?: (server: BrowserServer) => Command;
  now?: () => Date;
  /**
   * The check of a `git` connection: a real call to the host's API with the workspace's sign-in, as a
   * typed result. `privateNetwork` is the owner's confirmation for a self-hosted server.
   */
  gitCheck?: (
    org: string,
    provider: "gitlab" | "github" | "bitbucket",
    host: string,
    privateNetwork: boolean,
  ) => Promise<GitCheck | { problem: "signed-out" }>;
  /**
   * Where the owner's computer answers from here: `host.docker.internal` when majhi runs in Docker (the same
   * address its forwarders use), else this machine. A test gives its own probe.
   */
  hostProbe?: ((port: number) => Promise<PortAnswer>) | undefined;
  /**
   * Asks a chat app about the connection's bot (who it is, what keeps it from reading the linked chats), with the
   * permissions the app refused a call for. Throws the app's refusal. Without it a chat Test only checks that a token is saved.
   */
  chatProbe?: ((id: string) => Promise<{ probe: ChatProbe; needed: string[] }>) | undefined;
  /** Told how every check ended, so the connection's one state follows it. */
  health?: { observe(id: string, result: ConnectionTestResult): void } | undefined;
  /** The Test of a connection signed in through Connect (5.14). */
  oauth?:
    | {
        test(id: string): Promise<ConnectionTestResult>;
        bearer?(id: string): Promise<{ token: string } | { problem: string }>;
      }
    | undefined;
}

interface Outcome {
  ok: boolean;
  detail: string;
  /** An MCP server's tool names. */
  tools?: string[];
  /** The hints the server gave about them. */
  toolAnnotations?: ConnectionTestResult["toolAnnotations"];
  warnings: string[];
  /** Why it failed, read from a status, an error code or an exit code. */
  failure?: ConnectionFailure;
  /** What a pass did, one sentence each. */
  checked?: string[];
  /** A pass that still needs the owner. */
  attention?: ConnectionFailure;
  /** Who the service says the credential belongs to. */
  account?: string;
}

/** A failure raised in a check, with the typed reason the caller reads. */
class CheckFailed extends Error {
  constructor(
    message: string,
    readonly failure: ConnectionFailure,
  ) {
    super(message);
  }
}

interface Entry {
  name: string;
  kind: FieldKind;
  /** A text value, or a secret's value. */
  value?: string;
  /** A file's contents. */
  file?: Buffer;
}

/** A connection's values, read for one Test and dropped after it. */
interface Values {
  /** Text values (a choice field's default included) and secret values, by field key. */
  fields: Record<string, string>;
  files: Record<string, Buffer>;
  /** The entries of the lists that count, like the headers of a remote MCP server. */
  lists: Partial<Record<ConnectionListKey, Entry[]>>;
  /** Every secret value with its name, so no Test says one. */
  secrets: { name: string; value: string }[];
}

interface RunResult {
  /** Null when the program did not start or was stopped at the timeout. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** The program does not exist where it ran. */
  missing: boolean;
}

/**
 * The Test of each connection type (SPEC 5.14). A Test spends no tokens. Programs (kubectl, an
 * env test command, a local or browser MCP server) start through the sessions' spawner, so with
 * runner containers they run in one, never in majhi; they get PATH, LANG, a throwaway HOME and the
 * connection's own values, never majhi's environment. Files go in a scratch folder only the owner
 * can open, removed when the Test ends. SSH runs from majhi the way its git does; mail and remote
 * MCP servers are reached from majhi. No secret value ever reaches a result.
 */
/** How long a product server's tool list is trusted before it is asked again. */
const PRODUCT_TOOLS_TTL_MS = 10 * 60_000;

export class ConnectionTester {
  /** Each product server's tool names, by `<connection> <product>`. */
  private readonly productTools = new Map<string, { at: number; names: Set<string> }>();

  constructor(private readonly deps: TesterDeps) {}

  /** The Test, and the one place its result moves the connection's state. */
  async test(id: string): Promise<ConnectionTestResult> {
    const result = await this.testOnce(id);
    this.deps.health?.observe(id, result);
    return result;
  }

  private async testOnce(id: string): Promise<ConnectionTestResult> {
    const started = Date.now();
    const view = await this.deps.connections.get(id);
    const found = await this.deps.connections.find(id);
    if (found === undefined) throw new UserError(`There is no connection ${id}.`, 404);
    if (
      this.deps.oauth !== undefined &&
      ((found.connection.type === "mcp" && textValue(found.connection, "auth") === "oauth") ||
        found.connection.type === "api" ||
        found.connection.type === "cli" ||
        (found.connection.type === "env" && found.connection.fields?.service !== undefined))
    ) {
      // Signed in through Connect: the token is majhi's to renew and send, not a header of the form.
      const result = await this.deps.oauth.test(id);
      this.deps.connections.recordTest(id, result);
      return result;
    }
    let outcome: Outcome;
    let secrets: Values["secrets"] = [];
    if (found.connection.type === "git") {
      const { provider, host, cli, privateNetwork } = gitTarget(found.connection);
      const at = (this.deps.now?.() ?? new Date()).toISOString();
      const checked = (await this.deps.gitCheck?.(found.org, provider, host, privateNetwork)) ?? {
        ok: false as const,
        failure: { reason: "unexpected" as const },
      };
      let result: ConnectionTestResult;
      if ("problem" in checked) {
        result = {
          ok: false,
          detail: `This workspace is not signed in to ${host}.`,
          warnings: [],
          at,
          durationMs: Date.now() - started,
          failure: {
            reason: "no-credential",
            fix: `Sign this workspace in to ${host} again.`,
          },
        };
      } else if (checked.ok) {
        result = {
          ok: true,
          detail: `${cli ?? provider} works on ${host} as ${checked.account}.`,
          warnings: [],
          at,
          durationMs: Date.now() - started,
          checked: checked.checked,
          account: checked.account,
        };
      } else {
        result = {
          ok: false,
          detail: `${host} did not pass the check.`,
          warnings: [],
          at,
          durationMs: Date.now() - started,
          failure: checked.failure,
        };
      }
      this.deps.connections.recordTest(id, result);
      return result;
    }
    if (view.problems.length > 0) {
      outcome = {
        ok: false,
        detail: `${view.problems.join(". ")}.`,
        warnings: [],
        failure: { reason: "no-credential", fix: `${view.problems.join(". ")}.` },
      };
    } else {
      try {
        const values = await this.resolve(id, found.connection);
        secrets = values.secrets;
        outcome = await this.run(id, found.connection.type, values);
      } catch (err) {
        // The error's type and code decide, never its words. A raw error is shown as its reason's plain line.
        const failure: ConnectionFailure =
          err instanceof CheckFailed
            ? err.failure
            : err instanceof MailError
              ? { reason: err.reason, fix: err.fix }
              : { reason: failureFromError(err) };
        outcome = {
          ok: false,
          detail:
            err instanceof CheckFailed || err instanceof MailError
              ? firstLine(errorMessage(err))
              : `${FAILURE_LINE[failure.reason]}.`,
          warnings: [],
          failure,
        };
      }
    }
    const result: ConnectionTestResult = {
      ok: outcome.ok,
      detail: redact(outcome.detail, id, secrets),
      ...(outcome.tools === undefined ? {} : { tools: outcome.tools.map((t) => redact(t, id, secrets)) }),
      ...(outcome.toolAnnotations === undefined ? {} : { toolAnnotations: outcome.toolAnnotations }),
      warnings: outcome.warnings.map((w) => redact(w, id, secrets)),
      at: (this.deps.now?.() ?? new Date()).toISOString(),
      durationMs: Math.max(0, Date.now() - started),
      ...(outcome.ok || outcome.failure === undefined ? {} : { failure: outcome.failure }),
      ...(outcome.ok && outcome.checked !== undefined ? { checked: outcome.checked } : {}),
      ...(outcome.ok && outcome.attention !== undefined ? { attention: outcome.attention } : {}),
      ...(outcome.ok && outcome.account !== undefined ? { account: outcome.account } : {}),
    };
    this.deps.connections.recordTest(id, result);
    return result;
  }

  /**
   * Calls one tool of a remote MCP connection and returns its JSON answer, for the ops watch's monitoring
   * read. Remote servers only (a local one would start a program on every look). Throws with a sentence.
   */
  async callRemoteTool(
    id: string,
    tool: string,
    args: Record<string, unknown>,
    timeoutMs = MCP_TIMEOUT_MS,
  ): Promise<unknown> {
    const found = await this.deps.connections.find(id);
    if (found === undefined || found.connection.type !== "mcp") throw new Error("not an MCP connection");
    const headers: Record<string, string> = {};
    if (textValue(found.connection, "auth") === "oauth") {
      const bearer = await this.deps.oauth?.bearer?.(id);
      if (bearer === undefined || "problem" in bearer) throw new Error("the connection is not signed in");
      if (tool.startsWith("GET "))
        return readApi(found.connection, tool.slice(4).trim(), args, bearer.token, timeoutMs);
      headers.Authorization = `Bearer ${bearer.token}`;
      const protocol = textValue(found.connection, "protocol") === "sse" ? "sse" : "http";
      const url =
        (await this.productServer(id, found.connection, tool, headers, protocol)) ??
        textValue(found.connection, "url") ??
        "";
      return callTool(remoteTransport(url, headers, protocol), tool, args, timeoutMs);
    }
    const values = await this.resolve(id, found.connection);
    if ((values.fields.transport ?? "remote") !== "remote") throw new Error("only remote servers are read");
    for (const e of values.lists.headers ?? []) if (e.value !== undefined) headers[e.name] = e.value;
    const protocol = values.fields.protocol === "sse" ? "sse" : "http";
    return callTool(remoteTransport(values.fields.url ?? "", headers, protocol), tool, args, timeoutMs);
  }

  /**
   * For a connection with products (DigitalOcean), the product server that has the tool: each
   * product is its own server, and the connection's own address is only the one it signs in with.
   * The tool lists are kept a few minutes. Undefined for a connection without products.
   */
  private async productServer(
    id: string,
    connection: ConnectionConfig,
    tool: string,
    headers: Record<string, string>,
    protocol: "http" | "sse",
  ): Promise<string | undefined> {
    const products = productsOf(connection);
    if (products.length === 0) return undefined;
    const now = Date.now();
    for (const product of products) {
      const key = `${id} ${product.id}`;
      let known = this.productTools.get(key);
      if (known === undefined || now - known.at > PRODUCT_TOOLS_TTL_MS) {
        const names = (
          await listTools(remoteTransport(product.mcpUrl, headers, protocol), MCP_TIMEOUT_MS).catch(
            () => [] as ListedTool[],
          )
        ).map((t) => t.name);
        known = { at: now, names: new Set(names) };
        this.productTools.set(key, known);
      }
      if (known.names.has(tool)) return product.mcpUrl;
    }
    throw new Error(
      `majhi problem: no picked product of ${connection.name} has the tool ${tool}. Pick the product on the connection, or majhi routes it wrong.`,
    );
  }

  /**
   * What the watches need of a connection: its text values and, for a Variables connection, the values of its
   * variables (secrets read from secrets.age). Held only for one look: the caller never stores or logs them.
   */
  async valuesForWatch(id: string): Promise<
    | {
        org: string;
        type: string;
        name: string;
        fields: Record<string, string>;
        vars: Record<string, string>;
      }
    | undefined
  > {
    const found = await this.deps.connections.find(id);
    if (found === undefined) return undefined;
    const { connection } = found;
    if (connection.type !== "env") {
      const fields: Record<string, string> = {};
      for (const [k, v] of Object.entries(connection.fields ?? {}))
        if (!v.startsWith("secret:") && !v.startsWith("file:")) fields[k] = v;
      return { org: found.org, type: connection.type, name: connection.name, fields, vars: {} };
    }
    const values = await this.resolve(id, connection);
    const vars: Record<string, string> = {};
    for (const e of values.lists.vars ?? []) {
      if (e.value !== undefined && e.kind !== "file") vars[e.name] = e.value;
    }
    return { org: found.org, type: connection.type, name: connection.name, fields: values.fields, vars };
  }

  private run(id: string, type: ConnectionType, values: Values): Promise<Outcome> {
    switch (type) {
      case "kubectl":
        return this.kubectl(values);
      case "mcp":
        return this.mcp(values);
      case "ssh":
        return this.ssh(values);
      case "env":
        return this.env(values);
      case "mail":
        return values.fields.mode === "mcp" ? this.mcp(values) : this.mail(values);
      case "browser":
        return this.browser(values);
      case "api":
      case "cli":
        return Promise.resolve(
          fail("This connection is checked through Connect.", { reason: "no-credential" }),
        );
      case "git":
        return Promise.resolve(
          fail("This connection is checked with the workspace's sign-in.", { reason: "no-credential" }),
        );
      case "host":
        return this.host(values);
      case "chat":
        return this.chat(id, values);
    }
  }

  /**
   * A chat bot: its token is saved, the app accepts it, and nothing keeps it from reading the linked chats. What the
   * app answers is read as typed facts. A bot that works but cannot read is needs-attention, with the exact fix.
   */
  private async chat(id: string, v: Values): Promise<Outcome> {
    const saved = (v.lists.vars ?? []).filter((e) => e.value !== undefined).length;
    if (saved === 0)
      return fail("The bot token is not saved. Set the app up again.", { reason: "no-credential" });
    if (this.deps.chatProbe === undefined) {
      return {
        ok: true,
        detail: "The bot token is saved.",
        warnings: [],
        checked: ["Checked that the bot token is set"],
      };
    }
    let found: Awaited<ReturnType<NonNullable<TesterDeps["chatProbe"]>>>;
    try {
      found = await this.deps.chatProbe(id);
    } catch (err) {
      const refused =
        (err instanceof TelegramError && err.code === 401) ||
        (err instanceof SlackError && err.badToken) ||
        (err instanceof ChatSendError && err.kind === "needs-token");
      if (refused) throw new CheckFailed(`${FAILURE_LINE.rejected}.`, { reason: "rejected", status: 401 });
      throw err;
    }
    const { probe, needed } = found;
    const bot = `@${probe.bot}`;
    const base = { ok: true as const, warnings: [], account: bot };
    if (probe.app === "telegram") {
      const checked = [
        `Asked Telegram who ${bot} is`,
        "Checked the bot's group privacy",
        "Checked that no webhook is set",
      ];
      const attention = (failure: ConnectionFailure, detail: string): Outcome => ({
        ...base,
        detail,
        checked,
        attention: failure,
      });
      if (probe.webhook !== undefined) {
        return attention(
          { reason: "webhook-set", fix: "Remove the webhook so majhi can read messages." },
          `${bot} has a webhook set, so majhi cannot read it.`,
        );
      }
      if (!probe.readsAllGroupMessages) {
        return attention(
          {
            reason: "privacy-on",
            fix: `In Telegram, message @BotFather, send /setprivacy, pick ${bot}, choose Disable, then remove the bot from each group and add it back. Until then it only sees messages that mention ${bot}.`,
          },
          `${bot} only sees messages that mention it in groups.`,
        );
      }
      return { ...base, detail: `${bot} can read every message in its groups.`, checked };
    }
    const checked = [`Asked Slack who ${bot} is`, "Checked the bot's membership of each linked channel"];
    if (needed.length > 0) {
      return {
        ...base,
        detail: `Slack refused ${bot} a permission.`,
        checked,
        attention: {
          reason: "insufficient-scope",
          fix: `In the Slack app, add ${needed.join(", ")} under OAuth & Permissions, then reinstall it to the workspace.`,
        },
      };
    }
    if (probe.notIn.length > 0) {
      const names = probe.notIn.map((c) => `#${c.name}`).join(", ");
      return {
        ...base,
        detail: `${bot} is not in ${names}.`,
        checked,
        attention: {
          reason: "not-in-channel",
          fix: `Invite ${bot} to ${names}: type /invite ${bot} in ${probe.notIn.length === 1 ? "the channel" : "each channel"}.`,
        },
      };
    }
    return { ...base, detail: `${bot} is in every linked channel.`, checked };
  }

  /** Opens a TCP connection to each listed port of the owner's computer: connected only when every one answers. */
  private async host(v: Values): Promise<Outcome> {
    const ports = hostPorts(v.fields.ports);
    if (ports.length === 0) {
      return fail("No port is listed.", { reason: "setup-needed", fix: "List at least one port." });
    }
    const probe = this.deps.hostProbe ?? ((port: number) => probePort("127.0.0.1", port));
    for (const port of ports) {
      const answer = await probe(port);
      if (answer === "open") continue;
      const reason = answer === "timeout" ? "timeout" : "unreachable";
      return fail(`Nothing answers on port ${port} of this computer.`, {
        reason,
        fix: `Start the service that listens on port ${port}, then check again.`,
      });
    }
    return {
      ok: true,
      detail:
        ports.length === 1
          ? `Port ${ports[0]} of this computer answers.`
          : `Ports ${ports.join(", ")} of this computer answer.`,
      warnings: [],
      checked: ports.map((p) => `Opened a connection to port ${p} of this computer`),
    };
  }

  /** `kubectl auth can-i --list` against a copy that holds only the context, and two checks for writes. */
  private async kubectl(v: Values): Promise<Outcome> {
    const context = v.fields.context ?? "";
    const namespace = v.fields.namespace;
    let cut: string;
    try {
      cut = cutKubeconfig(v.files.kubeconfig?.toString("utf8") ?? "", context, namespace);
    } catch (err) {
      if (err instanceof KubeconfigError) {
        return fail(err.message, { reason: "no-credential", fix: err.message });
      }
      throw err;
    }
    return this.scratch(async (dir) => {
      const kubeconfig = join(dir, "kubeconfig");
      await writeFile(kubeconfig, cut, { mode: 0o600 });
      const env = this.runEnv(dir, { KUBECONFIG: kubeconfig });
      const kubectl = (...args: string[]) =>
        this.runOnce(
          { command: { command: "kubectl", args: [...args, "--request-timeout=15s"] }, env, cwd: dir },
          KUBECTL_TIMEOUT_MS,
        );
      const [list, del, patch] = await Promise.all([
        kubectl("auth", "can-i", "--list"),
        kubectl("auth", "can-i", "delete", "pods"),
        kubectl("auth", "can-i", "patch", "deployments"),
      ]);
      if (notInstalled(list))
        return fail("kubectl is not installed where agents run.", {
          reason: "tool-missing",
          fix: "Install kubectl where agents run, then check again.",
        });
      if (list.code !== 0) {
        const reason = failureFromExit(list.code, false) ?? "unexpected";
        return fail(`kubectl could not read the cluster: ${firstLine(list.stderr || list.stdout)}`, {
          reason: reason === "not-signed-in" ? "rejected" : reason,
          fix: "Check that the kubeconfig's credentials still work and that the cluster is reachable.",
        });
      }
      const rules = Math.max(0, list.stdout.split("\n").filter((l) => l.trim() !== "").length - 1);
      const warnings: string[] = [];
      for (const [run, what] of [
        [del, "delete pods"],
        [patch, "patch deployments"],
      ] as const) {
        if (firstLine(run.stdout) === "yes") {
          warnings.push(`This identity can ${what}. Use a read-only one, like a viewer role.`);
        }
      }
      const where = namespace ? `context ${context}, namespace ${namespace}` : `context ${context}`;
      return {
        ok: true,
        detail: `kubectl reads ${where}: ${rules} permission rules.`,
        warnings,
        checked: [`Ran kubectl auth can-i --list against ${where}`],
      };
    });
  }

  /** Connects to the server, remote or local, and lists its tools. */
  private async mcp(v: Values): Promise<Outcome> {
    if ((v.fields.transport ?? "remote") === "remote") {
      const headers: Record<string, string> = {};
      for (const e of v.lists.headers ?? []) if (e.value !== undefined) headers[e.name] = e.value;
      const protocol = v.fields.protocol === "sse" ? "sse" : "http";
      return toolsOutcome(
        await listTools(remoteTransport(v.fields.url ?? "", headers, protocol), MCP_TIMEOUT_MS),
      );
    }
    return this.scratch(async (dir) => {
      const env = this.runEnv(dir, await this.variables(dir, v.lists.env));
      // The owner's command line, as a shell reads it, in the run's sandbox.
      const command = { command: "sh", args: ["-c", `exec ${v.fields.command ?? ""}`] };
      return toolsOutcome(await this.stdioTools({ command, env, cwd: dir }, MCP_TIMEOUT_MS));
    });
  }

  /** `ssh -o BatchMode=yes <alias> true`, from majhi, the way its git reaches hosts. */
  private async ssh(v: Values): Promise<Outcome> {
    const alias = v.fields.alias ?? "";
    const hosts = await sshConfigHosts(this.deps.hostHome);
    // A name without user, address or dot must be a Host of ~/.ssh/config; anything else ssh resolves itself.
    if (/^[A-Za-z0-9_-]+$/.test(alias) && !hosts.some((h) => h.alias === alias)) {
      return fail(`~/.ssh/config has no Host ${alias}. Use user@address, like root@203.0.113.10.`, {
        reason: "not-found",
        fix: `~/.ssh/config has no Host ${alias}. Use user@address, like root@203.0.113.10.`,
      });
    }
    const run = await (this.deps.ssh ?? runSsh)([
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=5",
      ...sshTargetArgs(
        alias,
        v.fields.key === undefined || v.fields.key === "" ? undefined : { pub: v.fields.key },
      ),
      "true",
    ]);
    if (run.code === 0) {
      return {
        ok: true,
        detail: `Signed in to ${alias} and ran a command.`,
        warnings: [],
        checked: [`Signed in to ${alias} over SSH and ran a command`],
      };
    }
    if (run.code === null) return fail(classifyProbe(run).detail, { reason: "timeout" });
    if (run.code !== 255) {
      return fail(`${alias} took the key but did not run a command (exit ${run.code}).`, {
        reason: "unexpected",
        fix: "The host took the key but would not run a command. Check that the account may run commands.",
      });
    }
    const probe = classifyProbe(run);
    if (probe.state === "auth-failed") {
      return fail(`${alias} answered but refused every key.`, {
        reason: "rejected",
        fix: "Add this computer's public key to the host's authorized keys, or choose the key it expects.",
      });
    }
    return fail(probe.detail, {
      reason: "unreachable",
      fix: "Check the host name and port, then check again.",
    });
  }

  /** The required values are set; with a test command, it runs with them. */
  private async env(v: Values): Promise<Outcome> {
    const vars = v.lists.vars ?? [];
    const test = v.fields.test;
    if (test === undefined) {
      return {
        ok: true,
        detail: `${vars.length} ${vars.length === 1 ? "variable" : "variables"} set.`,
        warnings: ["There is no test command, so majhi only checked that the values are set."],
        checked: [`Checked that ${vars.length} ${vars.length === 1 ? "value is" : "values are"} set`],
      };
    }
    return this.scratch(async (dir) => {
      const env = this.runEnv(dir, await this.variables(dir, vars));
      const run = await this.runOnce(
        { command: { command: "sh", args: ["-c", test] }, env, cwd: dir },
        COMMAND_TIMEOUT_MS,
      );
      if (run.code === 0) {
        const said = oneLine(run.stdout).slice(0, 160);
        return {
          ok: true,
          detail: said === "" ? `${test} works.` : `${test} works: ${said}`,
          warnings: [],
          checked: [`Ran ${test} with the values, exit 0`],
        };
      }
      const reason = failureFromExit(run.code, run.missing) ?? "unexpected";
      if (reason === "tool-missing") {
        return fail(`${firstWord(test)} is not installed where agents run.`, {
          reason,
          fix: `Install ${firstWord(test)} where agents run, then check again.`,
        });
      }
      const why = firstLine(run.stderr || run.stdout);
      const exit = run.code === null ? "did not finish" : `failed with exit ${run.code}`;
      return fail(`${test} ${exit}${why ? `: ${why}` : "."}`, {
        // A test command that exits non-zero with these values means the values are not accepted.
        reason: reason === "not-signed-in" ? "rejected" : reason,
        ...(run.code === null ? {} : { status: run.code }),
        fix: "The test command failed with these values. Check them, then check again.",
      });
    });
  }

  /** An IMAP login over TLS and the SMTP greeting. */
  private async mail(v: Values): Promise<Outcome> {
    const host = v.fields.imap_host ?? "";
    await imapLogin({
      host,
      port: Number(v.fields.imap_port ?? "993"),
      user: v.fields.user ?? "",
      password: v.fields.password ?? "",
      timeoutMs: MAIL_TIMEOUT_MS,
    });
    const smtpHost = v.fields.smtp_host;
    if (smtpHost === undefined) {
      return {
        ok: true,
        detail: `Signed in to ${host}. There is no SMTP host, so it only reads.`,
        warnings: [],
        checked: [`Logged in to ${host} over IMAP`],
      };
    }
    await smtpGreeting({
      host: smtpHost,
      port: Number(v.fields.smtp_port ?? "465"),
      timeoutMs: MAIL_TIMEOUT_MS,
    });
    return {
      ok: true,
      detail: `Signed in to ${host}, and ${smtpHost} answers.`,
      warnings: [],
      checked: [`Logged in to ${host} over IMAP`, `Got ${smtpHost}'s SMTP greeting`],
    };
  }

  /** The browser MCP server starts and lists its tools. */
  private async browser(v: Values): Promise<Outcome> {
    const server = browserServer(v.fields.server);
    const command = this.deps.browserCommand?.(server) ?? {
      command: "npx",
      args: ["-y", `${server.package}@${server.version}`],
    };
    return this.scratch(async (dir) => {
      const listed = await this.stdioTools({ command, env: this.runEnv(dir), cwd: dir }, BROWSER_TIMEOUT_MS);
      const tools = toolsOutcome(listed);
      return {
        ...tools,
        detail: `${server.label} starts. ${tools.detail}`,
        checked: [`Started ${server.label}`, ...(tools.checked ?? [])],
      };
    });
  }

  /** What a Test's programs start with: PATH and LANG of runs, a throwaway HOME, and `extra`. */
  private runEnv(dir: string, extra: Record<string, string> = {}): Record<string, string> {
    const { base } = this.deps;
    const env: Record<string, string> = { PATH: base.PATH, HOME: join(dir, "home") };
    if (base.LANG) env.LANG = base.LANG;
    if (base.PLAYWRIGHT_BROWSERS_PATH) env.PLAYWRIGHT_BROWSERS_PATH = base.PLAYWRIGHT_BROWSERS_PATH;
    return { ...env, ...extra };
  }

  /** The entries as variables. A file entry becomes the path of a copy in the scratch folder. */
  private async variables(dir: string, entries: readonly Entry[] = []): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const entry of entries) {
      if (entry.file !== undefined) {
        const files = join(dir, "files");
        await ownerOnlyDir(files);
        const path = join(files, entry.name);
        await writeFile(path, entry.file, { mode: 0o600 });
        out[entry.name] = path;
      } else if (entry.value !== undefined) {
        out[entry.name] = entry.value;
      }
    }
    return out;
  }

  private async stdioTools(request: SpawnRequest, timeoutMs: number): Promise<ListedTool[]> {
    const spawned = await this.deps.spawner(request);
    const transport = new SpawnedTransport(spawned);
    try {
      return await listTools(transport, timeoutMs);
    } catch (err) {
      const why = firstLine(transport.stderr);
      const reason = failureFromError(err);
      throw new CheckFailed(`${firstLine(errorMessage(err))}${why ? `: ${why}` : ""}`, {
        // A program that starts and then closes has a problem of its own, not the network's.
        reason: reason === "unreachable" ? "mcp-error" : reason,
      });
    } finally {
      spawned.kill();
    }
  }

  /** Runs a program to the end through the spawner, with stdin closed. Never rejects. */
  private async runOnce(request: SpawnRequest, timeoutMs: number): Promise<RunResult> {
    let spawned: Awaited<ReturnType<Spawner>>;
    try {
      spawned = await this.deps.spawner(request);
    } catch (err) {
      return { code: null, stdout: "", stderr: errorMessage(err), missing: errorCode(err) === "ENOENT" };
    }
    const { child } = spawned;
    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT) stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < MAX_OUTPUT) stderr += chunk.toString();
      });
      child.stdin.end();
      let done = false;
      const finish = (result: RunResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        spawned.kill();
        finish({
          code: null,
          stdout,
          stderr: `${stderr}\nStopped after ${timeoutMs / 1000} s.`,
          missing: false,
        });
      }, timeoutMs);
      child.once("error", (err) =>
        finish({ code: null, stdout, stderr: errorMessage(err), missing: errorCode(err) === "ENOENT" }),
      );
      child.once("close", (code) => finish({ code, stdout, stderr, missing: false }));
    });
  }

  /** A folder for one Test's files, owner-only, removed when `use` ends. Clears old leftovers first. */
  private async scratch<T>(use: (dir: string) => Promise<T>): Promise<T> {
    const root = await this.deps.scratchRoot();
    await ownerOnlyDir(root);
    await sweep(root);
    const dir = join(root, `${SCRATCH_PREFIX}${randomBytes(6).toString("hex")}`);
    await ownerOnlyDir(dir);
    await ownerOnlyDir(join(dir, "home"));
    try {
      return await use(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Reads secret values and files for one Test. Only for a connection with no problems. */
  private async resolve(id: string, connection: ConnectionConfig): Promise<Values> {
    const values: Values = { fields: {}, files: {}, lists: {}, secrets: [] };
    const dir = this.deps.connections.dir(id);
    const secret = async (name: string, ref: string) => {
      const value = await this.deps.secrets.get(ref.slice("secret:".length));
      if (value !== undefined) values.secrets.push({ name, value });
      return value;
    };
    const file = (ref: string) => readFile(join(dir, ref.slice("file:".length)));
    for (const field of connectionType(connection.type).fields) {
      const stored = connection.fields?.[field.key];
      if (field.kind === "text") {
        const value = textValue(connection, field.key);
        if (value !== undefined) values.fields[field.key] = value;
      } else if (stored !== undefined && field.kind === "secret") {
        const value = await secret(field.key, stored);
        if (value !== undefined) values.fields[field.key] = value;
      } else if (stored !== undefined) {
        values.files[field.key] = await file(stored);
      }
    }
    for (const list of activeLists(connection.type, connection.fields ?? {})) {
      const entries: Entry[] = [];
      for (const [name, entry] of Object.entries(connection[list.key] ?? {})) {
        if (entry.value === undefined) entries.push({ name, kind: entry.kind });
        else if (entry.kind === "text") entries.push({ name, kind: entry.kind, value: entry.value });
        else if (entry.kind === "file")
          entries.push({ name, kind: entry.kind, file: await file(entry.value) });
        else {
          const value = await secret(name, entry.value);
          entries.push(value === undefined ? { name, kind: entry.kind } : { name, kind: entry.kind, value });
        }
      }
      values.lists[list.key] = entries;
    }
    return values;
  }
}

function fail(detail: string, failure: ConnectionFailure): Outcome {
  return { ok: false, detail, warnings: [], failure };
}

function toolsOutcome(listed: readonly ListedTool[]): Outcome {
  const names = listed.map((t) => t.name);
  const toolAnnotations = annotationsOf(listed);
  if (names.length === 0)
    return {
      ok: true,
      detail: "It answers, with no tools.",
      tools: [],
      warnings: ["The server lists no tools."],
      checked: ["Initialized the MCP server", "Listed its tools (none)"],
    };
  const shown = names.slice(0, 5).join(", ");
  const more = names.length > 5 ? `, and ${names.length - 5} more` : "";
  return {
    ok: true,
    detail: `${names.length} ${names.length === 1 ? "tool" : "tools"}: ${shown}${more}.`,
    tools: [...names],
    ...(toolAnnotations === undefined ? {} : { toolAnnotations }),
    warnings: [],
    checked: [
      "Initialized the MCP server",
      `Listed ${names.length} ${names.length === 1 ? "tool" : "tools"}`,
    ],
  };
}

function notInstalled(run: RunResult): boolean {
  return run.missing || run.code === 127;
}

/** Replaces each secret value with `[secret <connection>.<field>]`, longest first. */
function redact(text: string, id: string, secrets: readonly { name: string; value: string }[]): string {
  let out = text;
  for (const { name, value } of [...secrets].sort((a, b) => b.value.length - a.value.length)) {
    if (value.length >= 4) out = out.split(value).join(`[secret ${id}.${name}]`);
  }
  return out;
}

function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l !== "") ?? ""
  );
}

function firstWord(text: string): string {
  return text.trim().split(/\s+/, 1)[0] ?? text;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Removes scratch folders of Tests that never cleaned up. */
async function sweep(root: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch (err) {
    if (errorCode(err) === "ENOENT") return;
    throw err;
  }
  const cutoff = Date.now() - SCRATCH_MAX_AGE_MS;
  for (const name of names) {
    if (!name.startsWith(SCRATCH_PREFIX)) continue;
    const path = join(root, name);
    const info = await stat(path).catch(() => undefined);
    if (info !== undefined && info.mtimeMs < cutoff) await rm(path, { recursive: true, force: true });
  }
}

/**
 * A watch's read of the service's own REST API with the connection's sign-in: `GET <url>`, the arguments
 * as query values. `{{now}}` and `{{minutesAgo:N}}` become Unix seconds at each look, so a window moves
 * with the clock. The token goes only to the service's own API hosts.
 */
export async function readApi(
  connection: ConnectionConfig,
  address: string,
  args: Record<string, unknown>,
  token: string,
  timeoutMs: number,
  now: () => number = Date.now,
  fetchFn: typeof fetch = fetch,
): Promise<unknown> {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new Error("that is not a web address");
  }
  const hosts = serviceByUrl(textValue(connection, "url") ?? "")?.apiHosts ?? [];
  if (url.protocol !== "https:" || !hosts.includes(url.host)) {
    throw new Error(
      hosts.length === 0
        ? `${connection.name}'s sign-in is not used for API reads`
        : `${connection.name}'s sign-in only goes to ${hosts.join(", ")}`,
    );
  }
  const seconds = Math.floor(now() / 1000);
  for (const [name, raw] of Object.entries(args)) {
    const value = String(raw)
      .replace(/\{\{now\}\}/g, String(seconds))
      .replace(/\{\{minutesAgo:(\d{1,5})\}\}/g, (_, m: string) => String(seconds - Number(m) * 60));
    url.searchParams.set(name, value);
  }
  const res = await fetchFn(url, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`the API answered ${res.status}`);
  }
  return (await res.json()) as unknown;
}
