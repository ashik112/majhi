import type { ConnectionType, ToolAnnotations } from "@majhi/shared";
import { cliVerb, KUBECTL_READ_PAIRS, KUBECTL_READS, programReads } from "./read-only.ts";
import { classifyRemoteCommand } from "./remote-command.ts";
import { parseLine, ShellParseError, type SimpleCommand } from "./shell.ts";

/**
 * The connection gate (SPEC 5.14). Pure: it classifies a shell command line or an MCP tool call
 * against the connections a run holds. A line made only of connection reads runs without asking; a
 * connection write always asks the owner, unless the connection's `allow` holds that exact action.
 * A destructive write (it deletes or destroys something) always waits for the owner's own click,
 * whatever `allow` holds. What the gate cannot read counts as a write. The real guard stays the credential: a script that
 * calls kubectl inside it is not seen here.
 */

/** What the gate knows of one connection a run holds. */
export interface GateConnection {
  id: string;
  type: ConnectionType;
  /** kubectl: the context name in the run's kubeconfig. */
  context?: string | undefined;
  /** env, or a signed-in MCP service that gives its token as a variable: the CLIs it is for. */
  clis?: readonly string[] | undefined;
  /** mcp, browser, a mail MCP server: the name of its MCP server on the session. */
  server?: string | undefined;
  /** Tool names that read, whatever their names say. */
  readTools?: readonly string[] | undefined;
  /** Tool names that write, whatever their names say. */
  writeTools?: readonly string[] | undefined;
  /** What the server said about its tools in tools/list, by tool name (last Test). Below the owner's own lists. */
  toolAnnotations?: Readonly<Record<string, ToolAnnotations>> | undefined;
  /** The exact actions the org allows without asking. */
  allow: readonly string[];
}

export interface GateWrite {
  /** The connection written to. Undefined when the gate could not tell which. */
  connection: string | undefined;
  /** The action as the owner allows it: a command (`kubectl rollout restart deployment/api`) or a tool name. */
  action: string;
  /** Why it counts as a write, in a few words. */
  why: string;
  /** It deletes or destroys data or infrastructure: only the owner's own click approves it. */
  destructive: boolean;
  /** The word that made it destructive (`delete`, `kill`, `push --force`), for the owner's card. */
  destroys?: string;
  /** Runs without asking: the connection's `allow` holds this exact action and it is not destructive. */
  allowed: boolean;
  /** Set for a call of an MCP tool: the tool's name, which `allow` and `readTools` hold. */
  tool?: string;
  /** A restart of one service or container on the same image and config: a case lets it through once. */
  recovery?: { target: string; action: string };
}

/** Words of a command or tool name that delete or destroy what they act on. */
const DESTROY_WORDS = new Set([
  "delete",
  "del",
  "destroy",
  "drop",
  "dropdb",
  "purge",
  "terminate",
  "truncate",
  "rm",
  "rmi",
  "rmdir",
  "remove",
  "wipe",
  "erase",
  "prune",
  "uninstall",
  "shred",
  "mkfs",
  "flushall",
  "flushdb",
]);

/**
 * Whether a write deletes or destroys something, by its action text: a command line
 * (`kubectl delete pod api`, `psql -c "DROP TABLE x"`, `rm -rf /srv`) or an MCP tool name
 * (`droplet-delete`, `deleteCluster`). Paths, URLs and assignments are not read, so
 * `s3://acme/remove-later.csv` does not count. A forced push and `reset --hard` count too. Errs toward true.
 */
export function destructive(action: string): boolean {
  return destroyWord(action) !== undefined;
}

/** The word that makes an action destructive, as the owner reads it (`delete`, `push --force`), or undefined. */
export function destroyWord(action: string): string | undefined {
  // A quoted `key=value` (`-f "description=Registry prune, weekly"`) is a value, like an unquoted one below.
  const tokens = action
    .replace(/(["'])[^"'\s=]+=(?:(?!\1).)*\1/g, " ")
    .split(/[\s"'`;|&()]+/).filter((t) => t !== "");
  const words = tokens.filter((t) => !/[/=]/.test(t)).flatMap(toolWords);
  const word = words.find((w) => DESTROY_WORDS.has(w));
  if (word !== undefined) return word;
  const has = (t: string) => tokens.includes(t);
  const forced =
    has("push") &&
    tokens.some(
      (t) =>
        /^(?:-f|--force|--force-with-lease(?:=.*)?|--force-if-includes|--mirror)$/.test(t) || /^\+\S/.test(t),
    );
  if (forced) return "push --force";
  return has("reset") && has("--hard") ? "reset --hard" : undefined;
}

/**
 * The few words of the action around the first place it says `word`, on one line: what the owner reads to judge it
 * (`$p.Kill()`, `delete header.preview_id`, `kubectl delete pod api`). The word itself when it is not found as written.
 */
export function wordsAround(action: string, word: string): string {
  const first = word.split(" ")[0] ?? word;
  const at = action.search(new RegExp(`(?<![A-Za-z0-9])${first}`, "i"));
  if (at === -1) return word;
  // From the start of its statement (`kubectl delete`), or of its own word when the statement starts far before,
  // to the end of the statement or line: at most 60 characters.
  const statement = Math.max(...[";", "\n", "{", "|", "&"].map((c) => action.lastIndexOf(c, at - 1) + 1));
  const start =
    at - statement <= 24 ? statement : Math.max(...[" ", "\t", "("].map((c) => action.lastIndexOf(c, at - 1) + 1));
  const rest = action.slice(start, start + 60);
  const end = rest.search(/[;\n}]|$/);
  const text = rest.slice(0, end).trim();
  return text === "" ? word : text;
}

/** One write, with `allowed` and `destructive` worked out the one way every caller needs. */
function gateWrite(
  connection: string | undefined,
  action: string,
  why: string,
  allow: readonly string[],
  /** The server flagged the tool as destructive (`destructiveHint`), whatever its name says. */
  flagged = false,
): GateWrite {
  const found = flagged ? undefined : destroyWord(action);
  const word = found === undefined ? undefined : wordsAround(action, found);
  const destroys = flagged || word !== undefined;
  return {
    connection,
    action,
    why: destroys && connection !== undefined ? "it deletes or destroys something" : why,
    destructive: destroys,
    ...(word === undefined ? {} : { destroys: word }),
    allowed: !destroys && allow.includes(action),
  };
}

export type GateVerdict =
  /** Not about a connection: the usual permission rules decide. */
  | { kind: "other" }
  /** Only reads of connections: runs without asking. */
  | { kind: "read"; connections: string[] }
  /** Changes a connection: asks the owner unless every write is allowed. */
  | { kind: "write"; writes: GateWrite[] };

/** A pipe into these keeps a line of reads a read. */
const FILTERS = new Set(["grep", "egrep", "fgrep", "head", "tail", "wc", "sort", "uniq", "jq", "cut"]);

/** Commands that only start another command, and how many of their own words to skip. */
const WRAPPERS = new Set([
  "env",
  "command",
  "exec",
  "nohup",
  "nice",
  "time",
  "timeout",
  "stdbuf",
  "ionice",
  "sudo",
  "xargs",
]);

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

/** Global flags that take a value, so the word after them is not the subcommand. */
const KUBECTL_VALUE_FLAGS = new Set([
  "-n",
  "--namespace",
  "--context",
  "--request-timeout",
  "-v",
  "--v",
  "--cache-dir",
  "-o",
  "--output",
]);
/** Flags that would reach the cluster as someone or somewhere else than the connection says. */
const KUBECTL_IDENTITY_FLAGS = new Set([
  "--kubeconfig",
  "--token",
  "--as",
  "--as-group",
  "--as-uid",
  "-s",
  "--server",
  "--cluster",
  "--user",
  "--username",
  "--password",
  "--certificate-authority",
  "--client-certificate",
  "--client-key",
  "--insecure-skip-tls-verify",
  "--tls-server-name",
]);

/**
 * MCP tool names (SPEC 5.14): one with a read verb in it is a read, unless a write verb is in it too.
 * The verb can come after the object (`droplet-list`, `db-cluster-get`), so every word counts.
 */
const TOOL_READ_VERBS = new Set([
  "get",
  "list",
  "search",
  "query",
  "describe",
  "fetch",
  "read",
  "show",
  "find",
  "count",
]);
const TOOL_WRITE_VERBS = new Set([
  "create",
  "update",
  "delete",
  "send",
  "post",
  "restart",
  "run",
  "execute",
  "write",
  "set",
  "mute",
  "ack",
  "close",
  "add",
  "remove",
  "edit",
  "modify",
  "patch",
  "put",
  "apply",
  "replace",
  "rename",
  "move",
  "copy",
  "upload",
  "import",
  "attach",
  "detach",
  "assign",
  "unassign",
  "enable",
  "disable",
  "start",
  "stop",
  "reboot",
  "shutdown",
  "power",
  "resize",
  "scale",
  "rebuild",
  "restore",
  "deploy",
  "rollback",
  "cancel",
  "approve",
  "merge",
  "upgrade",
  "install",
  "uninstall",
  "kill",
  "terminate",
  "destroy",
  "purge",
  "reset",
  "rotate",
  "revoke",
  "grant",
  "tag",
  "untag",
  "promote",
  "migrate",
  "trigger",
  "invoke",
  "snooze",
  "resolve",
  "reply",
  "comment",
  "publish",
  "transfer",
]);

/** Mail senders, for a run that holds a mail connection: sending mail is a write. */
const MAIL_SENDERS = new Set(["sendmail", "mail", "mailx", "msmtp", "swaks", "mutt"]);

/** The words of a tool name: `listAlertPolicies` and `list_alert_policies` both give list, alert, policies. */
export function toolWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_.\-/:]+/)
    .map((w) => w.toLowerCase())
    .filter((w) => w !== "");
}

/**
 * How an MCP tool call of one of the run's connection servers counts. Three voices, in this order:
 * the owner's own `writeTools` and `readTools` on the connection, then what the server says in its
 * tool annotations (`readOnlyHint` makes a read, `destructiveHint` a destructive write), then the
 * tool's name. Only an explicit `true` counts: the spec's defaults (not read-only, destructive) are
 * not a statement by the server.
 */
export function classifyTool(server: string, tool: string, held: readonly GateConnection[]): GateVerdict {
  const connection = held.find((c) => c.server !== undefined && c.server === server);
  if (connection === undefined) return { kind: "other" };
  const hints = connection.toolAnnotations?.[tool];
  let why = "its name does not say it only reads";
  let flagged = false;
  let read: boolean;
  if (connection.writeTools?.includes(tool)) read = false;
  else if (connection.readTools?.includes(tool)) read = true;
  else if (hints?.readOnlyHint === true) read = true;
  else if (hints?.destructiveHint === true) {
    read = false;
    flagged = true;
  } else {
    const words = toolWords(tool);
    read = words.some((w) => TOOL_READ_VERBS.has(w)) && !words.some((w) => TOOL_WRITE_VERBS.has(w));
    if (!read && hints?.readOnlyHint === false) why = "the server says this tool changes data";
  }
  if (read) return { kind: "read", connections: [connection.id] };
  return {
    kind: "write",
    writes: [{ ...gateWrite(connection.id, tool, why, connection.allow, flagged), tool }],
  };
}

/**
 * A PowerShell literal here-string (`@'` ... `'@`): its body is text in PowerShell and a single-quoted word in a
 * POSIX shell, never run by either. A script written to a file this way holds code words (`fromBase64`, `exec`,
 * backticks) that are no command of the line.
 */
const LITERAL_HERE_STRING = /@'\r?\n?([\s\S]*?)\r?\n?'@/g;
/** What feeds the text to a shell, which would run it. */
const PIPED_TO_SHELL = /^\s*\|\s*(?:iex|invoke-expression|powershell|pwsh|cmd|bash|sh|zsh)\b/i;

/**
 * The line with the body of each literal here-string left out, unless the body is piped to a shell or names one of
 * the held connections' programs or credentials: then what it says still counts.
 */
export function withoutLiteralText(line: string, held: readonly GateConnection[]): string {
  return line.replace(LITERAL_HERE_STRING, (whole: string, body: string, at: number) => {
    const after = line.slice(at + whole.length);
    if (PIPED_TO_SHELL.test(after) || namesConnection(body, held)) return whole;
    return "@''@";
  });
}

/**
 * `Start-Process` (or `saps`) given a plain program name, by `-FilePath` or first: it runs that program, which the
 * line names. Rewritten to the program itself, so it is judged by name. A program held in a value still asks.
 */
function namedStarts(line: string): string {
  return line.replace(
    /\b(?:start-process|saps)\s+(?:-FilePath\s+)?(["']?)([A-Za-z0-9_.:\\/-]+)\1(?=\s|;|$)/gi,
    (_whole, _quote: string, program: string) => program,
  );
}

/** How a command line counts against the run's connections. */
export function classifyCommand(raw: string, held: readonly GateConnection[]): GateVerdict {
  if (held.length === 0) return { kind: "other" };
  const line = namedStarts(withoutLiteralText(raw, held));
  const result = new LineResult();
  result.signedIn = usesCredential(raw);
  const powershell = isPowerShell(line);
  if (OPAQUE_RUN.test(line)) {
    result.write(undefined, oneLine(line), "it runs a command hidden in encoded text", held);
    return result.verdict();
  }
  try {
    readLine(line, held, result, 0);
  } catch (err) {
    if (!(err instanceof ShellParseError)) throw err;
    // A line in another shell's syntax (PowerShell's backtick escapes, script blocks) cannot be parsed. It is
    // a connection use only when it names a held connection's program or hides what it runs.
    if (!mayUseConnection(line, held)) return { kind: "other" };
    const fresh = new LineResult();
    fresh.write(undefined, oneLine(line), "majhi cannot read the command line", held);
    return fresh.verdict();
  }
  // PowerShell runs a program only by its name, or by `&`, `.`, Invoke-Expression, Start-Process and the like. A
  // piece the POSIX reader cannot place (`$t`, `$x[0],$x[1]`, `"$PWD/$p"`) is a value there, never a program: it asks
  // only when it names a connection's program or credential, or the line runs something it does not name.
  // majhi is not told which shell runs the line, so what a POSIX shell would run from it still counts: a command in a
  // substitution is read on its own like any other, and a substitution used as the program (`$(which glab) mr merge`)
  // asks below as it does in bash. Claude Code starts each shell command fresh, so a plain `$x` there holds only what
  // majhi put in the run's environment.
  if (powershell) {
    if (POWERSHELL_HIDDEN_RUN.test(line) && mayUseConnection(line, held)) {
      result.write(undefined, oneLine(line), "it runs a command the line does not name", held);
      return result.verdict();
    }
    for (const action of result.unseenPrograms) {
      const substituted = /^(?:\$\(|`)/.test(action.trim()) && mayUseConnection(line, held);
      if (substituted || mayUseConnection(action, held, true)) {
        result.write(undefined, action, "majhi cannot tell which program it runs", held);
      }
    }
    return result.verdict();
  }
  // A command whose program the gate cannot see (`$?`, `$x.Name`, `$KUBECTL`) asks only when the line could
  // reach a connection at all: it names a held connection's program or variable, or hides what it runs. The
  // same rule as a line that cannot be parsed, so no shell's own syntax asks the owner.
  // Asked per piece, not per line: a piece asks only when it could start a connection's program itself, so a value
  // left over from PowerShell syntax (`$d =`, `,$_.created_at`) never asks because glab appears elsewhere on the line.
  for (const action of result.unseenPrograms) {
    if (
      mayUseConnection(action, held) ||
      (runsLineVariable(action, line) && mayUseConnection(line, held)) ||
      (HELD_PROGRAM.test(action.trim()) && mayUseConnection(line, held))
    ) {
      result.write(undefined, action, "majhi cannot tell which program it runs", held);
    }
  }
  return result.verdict();
}

/**
 * A program that may hold any other: a plain variable (`$tool`, `${TOOL}`, `$env:TOOL`, set by an earlier command) or
 * a substitution (`$(which glab)`), possibly in a path. A property of a value (`$_.Name`, `$d.items[0]`) is not one.
 */
const HELD_PROGRAM = /^(?:\$\{?(?:env:)?[A-Za-z_]\w*\}?|\$\([^)]*\)|`[^`]*`)(?:[/\\][^\s]*)?(?:\s|$)/;

/**
 * Whether a command's program is a variable the line itself sets (`x=kubectl; $x delete pod`, `$k = "kubectl"; & $k`,
 * `for x in ...`): what it runs was chosen on the line, so it may be any program, a connection's too.
 */
export function runsLineVariable(action: string, line: string): boolean {
  const name = /^\$\{?(?:env:)?([A-Za-z_]\w*)/.exec(action.trim())?.[1];
  if (name === undefined) return false;
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    String.raw`(?:^|[\s;&|(])(?:\$(?:env:)?${n}\s*[-+*/]?=[^=]|${n}=|(?:export|local|declare|readonly|set|read)\s+(?:-\w+\s+)*${n}\b|for\s+${n}\s+in\b|foreach\s*\(\s*\$${n}\s+in\b)`,
    "i",
  ).test(line);
}

/** Git subcommands that work on the local repo only: none reaches a remote or runs a configured program by name. */
const GIT_LOCAL = new Set([
  "status",
  "log",
  "diff",
  "show",
  "merge-base",
  "rev-parse",
  "rev-list",
  "cat-file",
  "ls-files",
  "ls-tree",
  "blame",
  "shortlog",
  "describe",
  "show-ref",
  "for-each-ref",
  "name-rev",
  "grep",
  "branch",
  "tag",
  "add",
  "commit",
  "checkout",
  "switch",
  "restore",
  "reset",
  "stash",
  "merge",
  "rebase",
  "cherry-pick",
  "revert",
  "worktree",
  "init",
  "mv",
  "rm",
  "clean",
  "apply",
  "am",
  "format-patch",
  "reflog",
  "range-diff",
  "check-ignore",
  "count-objects",
  "version",
  "help",
  "symbolic-ref",
  "hash-object",
  "merge-tree",
  "diff-tree",
  "diff-index",
  "diff-files",
  "whatchanged",
  "cherry",
]);
/** Git's options before the subcommand that take the next word as their value. */
const GIT_VALUED = new Set(["-C", "--git-dir", "--work-tree", "--namespace"]);

/**
 * Whether a git command line works on the local repo only: its subcommand is a local one and no option sets
 * config (`-c`, `--config-env`), which could point it at another program or credential. An alias is not local.
 */
function gitLocal(args: readonly string[]): boolean {
  let i = 0;
  while (i < args.length && (args[i] ?? "").startsWith("-")) {
    const a = args[i] ?? "";
    if (a === "-c" || a.startsWith("--config-env") || a.startsWith("--exec-path")) return false;
    i += GIT_VALUED.has(a) ? 2 : 1;
  }
  const sub = args[i];
  return sub !== undefined && GIT_LOCAL.has(sub);
}

/**
 * Whether a line is PowerShell: it has syntax no POSIX shell has (`$env:X`, `[IO.File]::`, `$x = ...`, `@(...)`,
 * `foreach (`, `-match`, a cmdlet like `Select-Object`). Agents on Windows write it, and it is read by its own rules.
 */
export function isPowerShell(line: string): boolean {
  return (
    /\$env:\w|\[[\w.]+\]::|(?:^|[;{(\s])\$[A-Za-z_][\w.[\]'"]*\s+[-+*/]?=\s|@[({]|\bforeach\s*\(|\s-(?:match|notmatch|like|notlike|replace|join|split|contains|in)\s|\b(?:Get|Set|New|Remove|Select|Where|ForEach|Format|ConvertFrom|ConvertTo|Out|Write|Test|Join|Split|Copy|Move|Measure|Sort|Group|Invoke|Start|Stop|Add|Resolve)-[A-Z][A-Za-z]+\b/.test(
      line,
    ) || /(?:^|[;{(\s])\$[A-Za-z_]\w*=(?!=)/.test(line)
  );
}

/**
 * How PowerShell runs a program the line does not name: the call and dot operators on a value, evaluated strings,
 * script blocks, encoded commands, new processes. A backtick is PowerShell's escape character, not a command.
 */
const POWERSHELL_HIDDEN_RUN =
  /\b(?:iex|invoke-expression|invoke-command|invoke-item|start-process|saps|start-job|start-threadjob)\b|&\s*[$("'{[]|(?:^|[;|{(]\s*)\.\s+[$("'{]|\[scriptblock\]|\.invoke\s*\(|-enc(?:odedcommand)?\b|(?:^|[;|{(&\s])(?:powershell|pwsh|cmd|bash|sh)(?:\.exe)?\s+[-/]|frombase64|\[diagnostics\.process\]|system\.diagnostics\.process/i;

/** Ways to run a command the line does not name: evaluated strings, invoked variables, encoded scripts. */
// 2026-12-14: unused since a hidden run alone no longer asks (see mayUseConnection).
// const HIDDEN_RUN =
//   /\b(?:iex|invoke-expression|invoke-command|invoke-item|start-process|saps|eval|exec|xargs)\b|&\s*[$("'{[]|(?:^|[;|&]\s*)\.\s+[$("']|\[scriptblock\]|-enc(?:odedcommand)?\b|\b(?:powershell|pwsh)\b[^;|]*\s-e\b|frombase64|`/i;

/**
 * Whether a line majhi cannot parse may use one of the run's connections: it names one's program (kubectl,
 * a CLI of an env, cli, git or MCP connection, a mail sender), or runs something it does not name.
 */
export function mayUseConnection(line: string, held: readonly GateConnection[], _powershell = false): boolean {
  // 2026-12-14: a hidden run alone (`& $bash`, `sh -c`, `iex`) no longer asks. It asked the owner for every local
  // script and docker run on Windows. Claude Code starts each command fresh, so a variable holds only what majhi put
  // there or what the line itself sets, and the line is read here: only a line that names a connection's program or
  // credential can reach one. A line built to be unreadable (an encoded command, base64) still asks.
  // if (namesConnection(line, held)) return true;
  // if (powershell) return POWERSHELL_HIDDEN_RUN.test(line);
  // return HIDDEN_RUN.test(line.replace(/`[tnr0"'`$]/g, ""));
  return namesConnection(line, held) || OPAQUE_RUN.test(line);
}

/** A command built so nothing can read it: an encoded PowerShell command, or text decoded from base64 and run. */
const OPAQUE_RUN = /\s-enc(?:odedcommand)?\b|frombase64|\bbase64\s+(?:-d|--decode)\b/i;

/** Whether text names a held connection's program (kubectl, an env's CLI, a mail sender) or a credential variable. */
function namesConnection(line: string, held: readonly GateConnection[]): boolean {
  const words = new Set(
    line
      .toLowerCase()
      .split(/[^a-z0-9_.-]+/)
      .map((w) => w.replace(/\.(?:exe|cmd|bat|ps1)$/, ""))
      .filter((w) => w !== ""),
  );
  const programs = new Set<string>();
  for (const c of held) {
    if (c.type === "kubectl") programs.add("kubectl");
    if (c.type === "env" || c.type === "cli" || c.type === "git" || c.type === "mcp") {
      for (const cli of c.clis ?? []) programs.add(cli.toLowerCase());
    }
    if (c.type === "mail") {
      for (const sender of MAIL_SENDERS) programs.add(sender);
      if (/MAIL_SMTP|smtps?:\/\/|smtplib|nodemailer|send-mailmessage/i.test(line)) return true;
    }
  }
  if ([...programs].some((p) => words.has(p))) return true;
  // A token or host in a variable can reach a connection without its program, like a raw HTTP call.
  for (const m of line.matchAll(/\$(?:env:)?\{?([A-Za-z_][A-Za-z0-9_]*)/g)) {
    if (sensitiveVariable(m[1] ?? "")) return true;
  }
  return false;
}

/**
 * How a command an agent wants to run over SSH counts, read by `remote-command.ts`: a read runs, a recovery
 * (a restart of one service or container on the same image and config) is a write that carries its `recovery`
 * so a case can let it through once, and everything else is a write.
 */
export function classifyRemote(command: string, connection: GateConnection): GateVerdict {
  const action = oneLine(command);
  const verdict = classifyRemoteCommand(command);
  if (verdict.kind === "read") return { kind: "read", connections: [connection.id] };
  if (verdict.kind === "recovery") {
    return {
      kind: "write",
      writes: [
        {
          ...gateWrite(connection.id, action, `it restarts ${verdict.target}`, connection.allow),
          recovery: { target: verdict.target, action: verdict.action },
        },
      ],
    };
  }
  return { kind: "write", writes: [gateWrite(connection.id, action, verdict.why, connection.allow)] };
}

class LineResult {
  private readonly reads = new Set<string>();
  private readonly writes: GateWrite[] = [];
  /** A command that is neither a connection read nor a filter, or a read into a file. */
  private others = false;

  read(connection: string): void {
    this.reads.add(connection);
  }

  write(connection: string | undefined, action: string, why: string, held: readonly GateConnection[]): void {
    const allow = connection === undefined ? [] : (held.find((c) => c.id === connection)?.allow ?? []);
    this.writes.push(gateWrite(connection, action, why, allow));
  }

  other(): void {
    this.others = true;
  }

  /** The line names a credential variable, so a web request on it may carry a sign-in. */
  signedIn = false;

  /** Commands whose program the gate cannot see. */
  readonly unseenPrograms: string[] = [];

  unseen(action: string): void {
    this.unseenPrograms.push(action);
    this.others = true;
  }

  /** Variables set earlier on the line for the commands after them: `export NAME=x;` or PowerShell `$env:NAME = x;`. */
  readonly lineVariables = new Set<string>();

  verdict(): GateVerdict {
    if (this.writes.length > 0) return { kind: "write", writes: this.writes };
    if (this.reads.size > 0 && !this.others) return { kind: "read", connections: [...this.reads] };
    return { kind: "other" };
  }
}

const MAX_DEPTH = 8;

/** Words that start the body of a POSIX loop or branch, followed by the command they run. */
const SHELL_KEYWORDS = new Set(["do", "then", "else", "elif", "!", "time"]);

function readLine(line: string, held: readonly GateConnection[], result: LineResult, depth: number): void {
  if (depth > MAX_DEPTH) throw new ShellParseError("Too many nested commands.");
  const parsed = parseLine(line);
  for (const inner of parsed.substitutions) readLine(inner, held, result, depth + 1);
  for (const cmd of parsed.commands) readCommand(cmd, held, result, depth);
}

function readCommand(
  cmd: SimpleCommand,
  held: readonly GateConnection[],
  result: LineResult,
  depth: number,
): void {
  const { words, assigned } = unwrap(cmd.words);
  const [program, ...args] = words;
  if (program === undefined) return;
  // A shell keyword that starts the body of a loop or a branch (`do $g mr merge`, `then glab ...`): the command is
  // what follows it.
  if (SHELL_KEYWORDS.has(program) && args.length > 0) {
    readCommand({ words: args, redirects: cmd.redirects }, held, result, depth + 1);
    return;
  }
  const name = basename(program);
  const intoFile = cmd.redirects.some(isFileWrite);
  // A word with spaces in it (a description, a message) keeps its quotes, so it reads as one value and not as words.
  const text = oneLine(words.map((w) => (/\s/.test(w) ? `"${w.replace(/"/g, '\\"')}"` : w)).join(" "));

  // Agents on Windows write PowerShell. A variable set for the rest of the line (`$env:NAME = "x"`, or
  // `export NAME=x` in a POSIX shell) is no command itself: it counts against the commands after it.
  const setsVariable = lineVariable(program, args);
  if (setsVariable !== undefined) {
    if (setsVariable !== "") result.lineVariables.add(setsVariable);
    return;
  }
  // PowerShell `$result = <command>` runs the command, whatever it is stored in (`$h['Auth'] = ...`,
  // `$o.Name += ...`).
  if (new RegExp(`^${PS_TARGET}$`).test(program) && PS_ASSIGN.test(args[0] ?? "")) {
    // `$d = (glab api ...)`: the value in brackets is read as its own command, so the assignment itself runs nothing.
    // Nor does one value made of variables (`$pair = "$($env:A):$($env:B)"`): its `$(...)` parts were read on their own.
    if (args.length === 1 || assignedValue(args.slice(1))) result.other();
    else readCommand({ words: args.slice(1), redirects: cmd.redirects }, held, result, depth + 1);
    return;
  }
  // What is left of a PowerShell argument list after a call in it (`-f $_.a,$_.b.Substring(0,12),$_.c`): no shell
  // runs a program whose name starts with a comma.
  if (program.startsWith(",")) {
    result.other();
    return;
  }
  // A PowerShell expression (`$env:X -eq 'true'`, `$n -gt 3`, `$a -and $b`) is a value, not a program.
  if (new RegExp(`^(?:\\[[\\w.]+\\])*${PS_VALUE}$`).test(program) && PS_OPERATOR.test(args[0] ?? "")) {
    result.other();
    return;
  }
  // PowerShell `$x=<command>` (no spaces) is the same: what follows the `=` is read as the command, and a
  // plain value (`$k='C:\src'`) runs nothing.
  const set = new RegExp(`^${PS_TARGET}[+\\-*/]?=(.*)$`, "s").exec(program);
  if (set !== undefined && set !== null) {
    const words = [set[1] ?? "", ...args].filter((w) => w !== "");
    if (words.length > 0 && !assignedValue(words)) readCommand({ words, redirects: cmd.redirects }, held, result, depth + 1);
    else result.other();
    return;
  }
  // A value on its own, like PowerShell's `$j.sha` (block braces around it are no arguments): it can act on
  // no connection, in any shell.
  const rest = args.filter((a) => !/^[{}()]+$/.test(a));
  // ...and a loop variable (`foreach($n in 47,41)`, `for $n in`) is no program either. So is a shell's own
  // value (`$?`, `$$`, `$^`) and a PowerShell cast of a value (`[bool]$t`, `[int]$x.Count`).
  if (
    /^(?:\[[\w.]+\])*\$(?:[?$^]|[A-Za-z_][\w.[\]:]*)$/.test(program) &&
    (rest.length === 0 || rest[0] === "in") &&
    cmd.redirects.length === 0
  ) {
    result.other();
    return;
  }
  // A word whose own text has a space or `=` (a printed string, `"a=$LASTEXITCODE"`) names no program, so
  // no connection's: its `$(...)` parts were read on their own.
  if (
    /[$`]/.test(program) &&
    /[\s=]/.test(program.replace(/\$\([^)]*\)|\$\{[^}]*\}|\$[A-Za-z_][\w.:]*/g, ""))
  ) {
    result.other();
    return;
  }
  // A program the gate cannot see, like `$KUBECTL` or `$(which kubectl)`: classifyCommand decides from the
  // whole line whether it could be a connection's.
  if (/[$`]/.test(program)) {
    result.unseen(text);
    return;
  }
  // A web request on a line with a sign-in (`curl -H "PRIVATE-TOKEN: $GITLAB_TOKEN"`, PowerShell's
  // Invoke-RestMethod with a header built from one) reaches the service as the workspace: one that only
  // asks (GET or HEAD, nothing sent) is free, one that sends or changes something asks the owner.
  const client = HTTP_CLIENTS.has(name.toLowerCase()) ? name.toLowerCase() : undefined;
  if (client !== undefined && result.signedIn) {
    const sends = httpSends(client, args);
    if (sends === undefined) result.other();
    else result.write(undefined, text, `it ${sends} with a sign-in`, held);
    return;
  }
  if (SHELLS.has(name) || name === "eval") {
    const script = name === "eval" ? args.join(" ") : shellScript(args);
    if (script !== undefined) {
      readLine(script, held, result, depth + 1);
      return;
    }
  }
  if (name === "watch") {
    readLine(watchCommand(args), held, result, depth + 1);
    return;
  }
  if (name === "find") {
    for (const nested of findExecs(args))
      readCommand({ words: nested, redirects: [] }, held, result, depth + 1);
  }

  // A connection command run with a variable that changes who it acts as, where it reaches or what runs
  // (set in front, or earlier on the line) is a write, whatever its verb.
  const sensitive = [...assigned, ...result.lineVariables].find(sensitiveVariable);

  const kubectl = held.filter((c) => c.type === "kubectl");
  if (name === "kubectl" && kubectl.length > 0) {
    if (sensitive !== undefined) {
      result.write(kubectl[0]?.id, text, `${sensitive} can reach the cluster as someone else`, held);
      return;
    }
    readKubectl(args, text, intoFile, kubectl, held, result);
    return;
  }
  const env = held.find(
    (c) =>
      (c.type === "env" || c.type === "cli" || c.type === "git" || c.type === "mcp") &&
      c.clis?.includes(name),
  );
  // A git connection is access to the remote: git working on the local repo never uses it.
  if (env?.type === "git" && name === "git" && sensitive === undefined && gitLocal(args)) {
    result.other();
    return;
  }
  if (env !== undefined && sensitive !== undefined) {
    result.write(env.id, text, `${sensitive} can make ${name} act as someone else`, held);
    return;
  }
  if (env !== undefined) {
    const verb = programReads(name, args) ?? cliVerb(args);
    if (verb === "read" && !intoFile) result.read(env.id);
    else if (verb === "read") result.other();
    else
      result.write(
        env.id,
        text,
        verb === "write"
          ? `${[name, ...args.filter((a) => /^[a-z][\w-]*$/.test(a)).slice(0, 2)].join(" ")} changes something`
          : `majhi cannot tell what this ${name} command does`,
        held,
      );
    return;
  }
  const mail = held.find((c) => c.type === "mail");
  if (
    mail !== undefined &&
    (MAIL_SENDERS.has(name) || /MAIL_SMTP|smtps?:\/\/|smtplib|nodemailer/i.test(text))
  ) {
    result.write(mail.id, text, "it sends mail", held);
    return;
  }
  if (FILTERS.has(name) && !intoFile) return;
  result.other();
}

function readKubectl(
  args: readonly string[],
  text: string,
  intoFile: boolean,
  kubectl: readonly GateConnection[],
  held: readonly GateConnection[],
  result: LineResult,
): void {
  // The first kubectl connection is the current context; --context picks another one the run holds.
  let connection = kubectl[0];
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const [flag, inline] =
      arg.startsWith("--") && arg.includes("=")
        ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
        : [arg, undefined];
    if (KUBECTL_IDENTITY_FLAGS.has(flag)) {
      result.write(connection?.id, text, `${flag} reaches the cluster as someone else`, held);
      return;
    }
    if (flag === "--context") {
      const name = inline ?? args[i + 1];
      if (inline === undefined) i++;
      const named = kubectl.find((c) => c.context === name);
      if (named === undefined) {
        result.write(connection?.id, text, `the run holds no context ${name ?? ""}`.trim(), held);
        return;
      }
      connection = named;
      continue;
    }
    if (arg.startsWith("-")) {
      if (inline === undefined && KUBECTL_VALUE_FLAGS.has(flag)) i++;
      continue;
    }
    positional.push(arg);
  }
  const id = connection?.id;
  const [sub, second] = positional;
  const read =
    sub === undefined ||
    KUBECTL_READS.has(sub) ||
    (second !== undefined && (KUBECTL_READ_PAIRS[sub]?.includes(second) ?? false));
  if (!read) {
    result.write(id, text, `kubectl ${[sub, second].filter(Boolean).join(" ")} changes the cluster`, held);
    return;
  }
  if (intoFile || id === undefined) result.other();
  else result.read(id);
}

/**
 * Leaves out what only starts another command: variable assignments in front, and wrappers like
 * `timeout 30 kubectl ...` or `env KUBECONFIG=x kubectl ...`. `assigned` names the variables set on the way.
 */
function unwrap(input: readonly string[]): { words: string[]; assigned: string[] } {
  let rest = [...input];
  const assigned: string[] = [];
  const takeAssignments = () => {
    while (rest[0] !== undefined && isAssignment(rest[0])) {
      assigned.push(rest[0].slice(0, rest[0].indexOf("=")));
      rest = rest.slice(1);
    }
  };
  takeAssignments();
  for (let guard = 0; guard < 8; guard++) {
    const name = basename(rest[0] ?? "");
    if (!WRAPPERS.has(name)) break;
    rest = rest.slice(1);
    // Their own options, and for env its assignments. timeout and nice take a number first.
    while (rest[0] !== undefined && (rest[0].startsWith("-") || (name === "env" && isAssignment(rest[0])))) {
      const option = rest[0];
      if (isAssignment(option)) assigned.push(option.slice(0, option.indexOf("=")));
      rest = rest.slice(1);
      if (
        /^-[nuICLsPk]$|^--(?:signal|kill-after|max-args|max-procs|delimiter|arg-file|user|group)$/.test(
          option,
        )
      ) {
        rest = rest.slice(1);
      }
    }
    if ((name === "timeout" || name === "nice") && /^\d/.test(rest[0] ?? "")) rest = rest.slice(1);
    takeAssignments();
  }
  return { words: rest, assigned };
}

/** The script of `sh -c '<script>'`, or undefined when the shell runs a file instead. */
function shellScript(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (/^-[a-z]*c[a-z]*$/.test(arg)) return args[i + 1] ?? "";
    if (!arg.startsWith("-")) return undefined;
  }
  return undefined;
}

/** `watch [options] <command>`: the command, read as a shell line. */
function watchCommand(args: readonly string[]): string {
  const rest = [...args];
  while (rest[0]?.startsWith("-")) {
    const option = rest.shift() ?? "";
    if (/^-[nd]$|^--(?:interval|differences)$/.test(option)) rest.shift();
  }
  return rest.join(" ");
}

/** The commands of `find ... -exec <command> ;`. */
function findExecs(args: readonly string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < args.length; i++) {
    if (!/^-(?:exec|execdir|ok|okdir)$/.test(args[i] ?? "")) continue;
    const nested: string[] = [];
    for (i++; i < args.length && args[i] !== ";" && args[i] !== "+"; i++) nested.push(args[i] ?? "");
    out.push(nested);
  }
  return out;
}

/** A PowerShell variable a value is stored in: `$x`, `$h['Auth']`, `$o.Name`, `$a[0].b`. Not `$env:`. */
const PS_TARGET = String.raw`\$[A-Za-z_]\w*(?:\[[^\]]*\]|\.\w+)*`;
/** A PowerShell value: a variable with its parts, `$env:NAME`, or the shell's own `$?`. */
const PS_VALUE = String.raw`\$(?:[?$^]|(?:env:)?[A-Za-z_]\w*(?:\[[^\]]*\]|\.\w+)*)`;
const PS_ASSIGN = /^[+\-*/]?=$/;
/** PowerShell's comparison and logic operators, after which a variable is an expression's left side. */
const PS_OPERATOR =
  /^-(?:c|i)?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|replace|split|is|isnot|as)$|^-(?:and|or|xor|not|band|bor|bxor|join|f)$/i;

/** Programs that send a web request. */
const HTTP_CLIENTS = new Set([
  "curl",
  "curl.exe",
  "wget",
  "http",
  "https",
  "invoke-restmethod",
  "invoke-webrequest",
  "irm",
  "iwr",
]);

/**
 * What a web request sends beyond asking, in a few words, or undefined when it only asks: GET or HEAD,
 * no body, no form, no upload. An option it does not know counts as sending.
 */
function httpSends(client: string, args: readonly string[]): string | undefined {
  const lower = args.map((a) => a.toLowerCase());
  const method = (i: number) => {
    const value = (lower[i + 1] ?? "").toUpperCase();
    return value === "GET" || value === "HEAD" ? undefined : `sends a ${value || "request"}`;
  };
  if (client === "curl" || client === "curl.exe") {
    for (let i = 0; i < lower.length; i++) {
      const a = lower[i] ?? "";
      if (a === "-x" && args[i] === "-X") {
        const sent = method(i);
        if (sent !== undefined) return sent;
      } else if (a === "--request") {
        const sent = method(i);
        if (sent !== undefined) return sent;
      } else if (/^-(?:d|f|t)$/i.test(args[i] ?? "") && args[i] !== "-f") return "sends data";
      else if (/^--(?:data|data-[\w-]+|form|form-string|upload-file|json|post\d*)/.test(a))
        return "sends data";
    }
    return undefined;
  }
  if (client === "wget") {
    return lower.some(
      (a) => /^--(?:method|post-data|post-file|body-data|body-file)/.test(a) && !/=(?:get|head)$/.test(a),
    )
      ? "sends data"
      : undefined;
  }
  if (client === "http" || client === "https") {
    const first = (args[0] ?? "").toUpperCase();
    if (/^[A-Z]+$/.test(first) && first !== "GET" && first !== "HEAD") return `sends a ${first}`;
    return args.some((a) => /^[^-][^=:@]*(?::=|=|@)/.test(a)) ? "sends data" : undefined;
  }
  // PowerShell: -Method (or any unambiguous start of it), -Body, -InFile, -Form.
  for (let i = 0; i < lower.length; i++) {
    const a = lower[i] ?? "";
    if (/^-(?:me|met|meth|metho|method|customm\w*)$/.test(a)) {
      const sent = method(i);
      if (sent !== undefined) return sent;
    } else if (/^-(?:b|bo|bod|body|inf\w*|fo|for|form)$/.test(a)) return "sends data";
  }
  return undefined;
}

/** Whether a line names a credential variable: `$GITLAB_TOKEN`, `${API_KEY}`, `$env:GITLAB_TOKEN`. */
function usesCredential(line: string): boolean {
  for (const m of line.matchAll(/\$(?:\{)?(?:env:)?([A-Za-z_]\w*)/gi)) {
    if (/(?:TOKEN|KEY|SECRET|PASSWORD|PASS|CREDENTIALS?|OAUTH2?)$/i.test(m[1] ?? "")) return true;
  }
  return false;
}

/**
 * PowerShell stores one value built of variables and substitutions (`"$($env:A):$($env:B)"`, `$(Get-Date)`) and
 * runs nothing from it: only a bare name (`$r = glab`) or more words (`$r = & $t mr merge`) run a program.
 */
function assignedValue(words: readonly string[]): boolean {
  return words.length === 1 && /[$`]/.test(words[0] ?? "");
}

function isAssignment(word: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

/**
 * The name a command sets for the rest of the line, "" for one that sets nothing a later command reads
 * (`export -p`), or undefined when it is no such command. PowerShell: `$env:NAME="x"`, `$env:NAME = "x"`.
 * POSIX: `export NAME=x`.
 */
function lineVariable(program: string, args: readonly string[]): string | undefined {
  const ps = /^\$env:([A-Za-z_][A-Za-z0-9_]*)(=.*)?$/i.exec(program);
  if (ps !== null && (ps[2] !== undefined || args[0]?.startsWith("=") === true)) {
    return (ps[1] ?? "").toUpperCase();
  }
  if (program === "export" && args.length > 0 && args.every((a) => isAssignment(a) || a.startsWith("-"))) {
    const named = args.filter(isAssignment).map((a) => a.slice(0, a.indexOf("=")));
    // Several names: the most sensitive one is the one that matters.
    return named.find(sensitiveVariable) ?? named[0] ?? "";
  }
  return undefined;
}

/**
 * A variable that changes who a tool acts as, where it reaches, or which program or code runs: any
 * credential, host, config or profile, and the variables the shell and runtimes start programs by.
 */
function sensitiveVariable(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    /(?:TOKEN|KEY|SECRET|PASSWORD|PASS|HOST|HOSTNAME|CONFIG|CONFIG_DIR|CREDENTIALS?|PROFILE|URL|EMAIL|USER|ACCOUNT|CONTEXT|ENDPOINT|OAUTH2?)$/.test(
      upper,
    ) ||
    /^(?:LD_|DYLD_|BASH_|PYTHON|NODE_|GIT_|SSH_|AWS_|KUBE|GOOGLE_|AZURE_|DOCKER_)/.test(upper) ||
    [
      "PATH",
      "PATHEXT",
      "PSMODULEPATH",
      "IFS",
      "ENV",
      "SHELL",
      "HOME",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
    ].includes(upper)
  );
}

/** A redirect that writes a file. /dev/null and descriptors do not count. */
function isFileWrite(redirect: { op: string; target: string }): boolean {
  if (!/>/.test(redirect.op)) return false;
  return redirect.target !== "/dev/null" && !redirect.target.startsWith("&");
}

function basename(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
