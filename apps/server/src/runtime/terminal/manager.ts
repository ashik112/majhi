import { randomUUID } from "node:crypto";
import { resolveCommand, shellCommand, spawnEnv } from "@majhi/acp";
import type { HealthCheck, TerminalServerMessage } from "@majhi/shared";
import * as nodePty from "node-pty";

/** Output kept for late joiners. */
export const BUFFER_LIMIT_BYTES = 256 * 1024;
/** A terminal is removed this long after its command exits. */
export const REMOVE_AFTER_EXIT_MS = 60_000;
/** A command still running after this is killed. */
export const MAX_RUNTIME_MS = 15 * 60_000;

/** How long a command that printed its done line gets before it is ended. */
export const DONE_GRACE_MS = 2_000;

const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;

export interface TerminalSpec {
  /** One live terminal per key: starting a second one kills the first. */
  key: string;
  command: string;
  args: string[];
  /** The whole environment of the process. Nothing is added from the server's own. */
  env: Record<string, string>;
  cwd: string;
  /** Kills the command after this long. Default: `MAX_RUNTIME_MS`, or the manager's own cap. */
  maxRuntimeMs?: number;
  /** Runs when the terminal is killed, for what killing the pty does not reach (a container). */
  stop?: () => void;
  /**
   * What the command prints when it has done its job, though it may not exit (a sign-in that shows a notice and
   * waits). Seen in the output, the command is ended shortly after and counts as exiting with 0.
   */
  doneWhen?: RegExp;
  /** Runs after the command exits. What it returns is sent in the `exit` message. */
  onExit?: (code: number) => Promise<HealthCheck | undefined>;
}

export interface TerminalTimers {
  removeAfterExitMs?: number;
  maxRuntimeMs?: number;
}

type Listener = (message: TerminalServerMessage) => void;

/** One command in a pty, with its output buffer and the sockets watching it. */
export class Terminal {
  readonly id = randomUUID();
  private buffer = "";
  private exitMessage: TerminalServerMessage | undefined;
  private processEnded = false;
  private readonly listeners = new Set<Listener>();

  constructor(
    readonly key: string,
    private readonly pty: nodePty.IPty,
    private readonly stop?: () => void,
  ) {}

  /**
   * Whether the pty's process ended. Set the moment it does, before the exit's health check: a kill after that
   * would make node-pty on Windows look up a console that is gone (its helper crashes with "AttachConsole failed").
   */
  get exited(): boolean {
    return this.processEnded;
  }

  /** The shell's process id: what the owner runs in it is theirs, never a task's leftover. */
  get pid(): number {
    return this.pty.pid;
  }

  /** Sends the buffered output (and the exit, when it happened), then everything after. Returns a stop function. */
  subscribe(listener: Listener): () => void {
    if (this.buffer !== "") listener({ type: "output", data: this.buffer });
    if (this.exitMessage !== undefined) listener(this.exitMessage);
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  write(data: string): void {
    if (!this.exited) this.pty.write(data);
  }

  resize(cols: number, rows: number): void {
    if (!this.exited) this.pty.resize(cols, rows);
  }

  kill(): void {
    if (this.exited) return;
    this.pty.kill();
    this.stop?.();
  }

  /** @internal Called by the manager. */
  pushOutput(data: string): void {
    this.buffer += data;
    if (Buffer.byteLength(this.buffer) > BUFFER_LIMIT_BYTES) {
      // Keep the tail. Slicing by characters is close enough for a cap of this size.
      this.buffer = this.buffer.slice(-BUFFER_LIMIT_BYTES);
    }
    this.emit({ type: "output", data });
  }

  /** @internal Called by the manager when the pty's process ends. */
  ended(): void {
    this.processEnded = true;
  }

  /** @internal Called by the manager. */
  finish(message: TerminalServerMessage): void {
    this.exitMessage = message;
    this.emit(message);
  }

  private emit(message: TerminalServerMessage): void {
    for (const listener of this.listeners) listener(message);
  }
}

export class TerminalManager {
  private readonly terminals = new Map<string, Terminal>();
  private readonly removeAfterExitMs: number;
  private readonly maxRuntimeMs: number;

  constructor(timers: TerminalTimers = {}) {
    this.removeAfterExitMs = timers.removeAfterExitMs ?? REMOVE_AFTER_EXIT_MS;
    this.maxRuntimeMs = timers.maxRuntimeMs ?? MAX_RUNTIME_MS;
  }

  get(id: string): Terminal | undefined {
    return this.terminals.get(id);
  }

  /** The terminal with this key that is still running. */
  running(key: string): Terminal | undefined {
    for (const terminal of this.terminals.values())
      if (terminal.key === key && !terminal.exited) return terminal;
    return undefined;
  }

  /**
   * The running terminal with this key, or a new one when there is none (or it has exited). Unlike
   * `start`, a running terminal is left alone, so a page that reloads reattaches to it.
   */
  attach(spec: TerminalSpec): Terminal {
    return this.running(spec.key) ?? this.start(spec);
  }

  start(spec: TerminalSpec): Terminal {
    for (const old of this.terminals.values()) if (old.key === spec.key) old.kill();

    // On Windows the pty is a ConPTY: `/bin/sh -c` becomes the host's shell, a `.cmd` shim its own program,
    // and the system variables every Windows program needs are added. Elsewhere all three leave it as given.
    const env = spawnEnv({ TERM: "xterm-256color", ...spec.env });
    const shell = shellCommand(spec.command, spec.args);
    const { command, args } = resolveCommand(shell.command, shell.args, env);
    const pty = nodePty.spawn(command, args, {
      name: "xterm-256color",
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      cwd: spec.cwd,
      env,
    });
    const terminal = new Terminal(spec.key, pty, spec.stop);
    this.terminals.set(terminal.id, terminal);

    const limit = setTimeout(() => terminal.kill(), spec.maxRuntimeMs ?? this.maxRuntimeMs);
    limit.unref();
    let tail = "";
    let done = false;
    pty.onData((data) => {
      terminal.pushOutput(data);
      if (done || spec.doneWhen === undefined) return;
      tail = (tail + data).slice(-4096);
      if (!spec.doneWhen.test(tail)) return;
      done = true;
      // A moment for the tool to finish writing what it saves, then it ends: the job is done.
      setTimeout(() => terminal.kill(), DONE_GRACE_MS).unref();
    });
    pty.onExit(({ exitCode }) => {
      terminal.ended();
      clearTimeout(limit);
      void this.finish(terminal, done ? 0 : exitCode, spec.onExit);
    });
    return terminal;
  }

  /** Kills every running terminal. Called on shutdown. */
  closeAll(): void {
    for (const terminal of this.terminals.values()) terminal.kill();
  }

  /** The process ids of the terminals still open. */
  pids(): number[] {
    return [...this.terminals.values()].flatMap((t) => (t.exited ? [] : [t.pid]));
  }

  /** Kills the running terminal with this key, if any. */
  killKey(key: string): void {
    for (const terminal of this.terminals.values()) if (terminal.key === key) terminal.kill();
  }

  private async finish(terminal: Terminal, code: number, onExit: TerminalSpec["onExit"]): Promise<void> {
    let health: HealthCheck | undefined;
    try {
      health = await onExit?.(code);
    } catch {
      // The exit message still goes out without a health result.
    }
    terminal.finish(health === undefined ? { type: "exit", code } : { type: "exit", code, health });
    const remove = setTimeout(() => this.terminals.delete(terminal.id), this.removeAfterExitMs);
    remove.unref();
  }
}
