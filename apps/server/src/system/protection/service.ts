import { execFile } from "node:child_process";
import { type ProtectionStatus, type ProtectionTurnOn, ProtectionTurnOnSchema } from "@majhi/shared";
import { z } from "zod";
import { UserError } from "../../platform/errors.ts";
import { lockArgs, type ProtectionLock } from "./roots.ts";

/**
 * Client protection on Windows (docs/DECISIONS.md, 2026-12-12): each client workspace's agents run as a hidden
 * Windows user of their own, made by majhi's service. The server asks the host helper (`majhi-host protection
 * status|on|ensure`), which it starts as a plain child: on Windows majhi runs on the owner's computer itself.
 * A client workspace's runs never start while the service is off; they wait until the owner turns it on.
 */

/** What `majhi-host protection status` prints. */
const HelperStatusSchema = z.object({
  installed: z.boolean(),
  running: z.boolean(),
  workspaces: z.array(z.string()).nullable().optional(),
  port: z.number().optional(),
  dry: z.boolean().optional(),
  sshAgent: z.enum(["running", "stopped", "absent"]).optional(),
  sshKeyLocked: z.boolean().optional(),
  unlocked: z
    .array(z.object({ path: z.string(), reason: z.string() }))
    .nullable()
    .optional(),
  network: z.string().optional(),
  /** The service's protocol version, and this helper's: an older service is installed again (one yes). */
  version: z.number().optional(),
  current: z.number().optional(),
  /** The network filters are in place. */
  filters: z.boolean().optional(),
  /** The one-time pass over majhi's folders is not done: client runs wait for it. */
  protecting: z.boolean().optional(),
  percent: z.number().optional(),
  eta: z.number().optional(),
});
type HelperStatus = z.infer<typeof HelperStatusSchema>;

/** On: the service answers, runs, and its network filters are in place (a dry service has none). */
function isOnStatus(s: HelperStatus): boolean {
  return s.running && s.network === undefined && (s.filters === true || s.dry === true);
}

/** How often a client run waiting for the first pass over the folders asks again. */
const PROTECTING_POLL_MS = 3_000;

export type HelperRun = (args: string[], timeoutMs: number) => Promise<{ code: number; stdout: string }>;

export interface ClientProtectionDeps {
  /** The host helper. Undefined: this majhi cannot protect client workspaces this way. */
  helper: string | undefined;
  /** Tests: a dry service's pipe. */
  pipe?: string | undefined;
  /** Windows with MAJHI_RUNNER=sandbox. */
  applies: boolean;
  /** majhi's port, the one local port client runs reach. */
  port: () => number | undefined;
  /** What protection locks while it is on: majhi's roots and tasks folder, and client projects (roots.ts). */
  lock?: () => Promise<ProtectionLock>;
  /** Runs the helper. Tests pass a fake. */
  run?: HelperRun;
  /** Waits between status checks. Tests pass a fake. */
  sleep?: (ms: number) => Promise<void>;
}

/** How long a running service is trusted before it is asked again. */
const ON_FOR_MS = 30_000;

function helperRun(helper: string): HelperRun {
  return (args, timeoutMs) =>
    new Promise((resolve) => {
      execFile(
        helper,
        args,
        {
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 1024 * 1024,
          // The helper only needs Windows' own folders and a temp folder, never majhi's settings.
          env: Object.fromEntries(
            ["SystemRoot", "windir", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA"].flatMap((k) => {
              const v = process.env[k];
              return v === undefined ? [] : [[k, v]];
            }),
          ),
        },
        (err, stdout) => {
          const code =
            err === null ? 0 : typeof (err as { code?: unknown }).code === "number" ? Number(err.code) : -1;
          resolve({ code, stdout: String(stdout) });
        },
      );
    });
}

function lastJson(stdout: string): unknown {
  const line = stdout.trim().split(/\r?\n/).pop() ?? "";
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export class ClientProtection {
  private readonly run: HelperRun | undefined;
  private onSince = 0;
  private turningOn: Promise<ProtectionTurnOn> | undefined;
  /** Client workspaces added, or whose runs were held back, while protection was off. */
  private readonly waiting = new Set<string>();
  /** Workspaces whose Windows user this server set up (ensure is idempotent; this only saves a call). */
  private readonly ensured = new Set<string>();
  /** The roots last locked, as the helper's arguments: locked again when they change. */
  private lockedRoots: string | undefined;

  constructor(private readonly deps: ClientProtectionDeps) {
    this.run = deps.run ?? (deps.helper === undefined ? undefined : helperRun(deps.helper));
  }

  supported(): boolean {
    return this.deps.applies && this.run !== undefined;
  }

  private args(...args: string[]): string[] {
    return this.deps.pipe === undefined ? args : [...args, "--dry", "--pipe", this.deps.pipe];
  }

  private async helperStatus(): Promise<HelperStatus> {
    const off: HelperStatus = { installed: false, running: false };
    if (this.run === undefined) return off;
    const res = await this.run(this.args("protection", "status"), 15_000);
    const parsed = HelperStatusSchema.safeParse(lastJson(res.stdout));
    const status = parsed.success ? parsed.data : off;
    this.onSince = isOnStatus(status) && status.protecting !== true ? Date.now() : 0;
    return status;
  }

  async status(): Promise<ProtectionStatus> {
    if (!this.supported()) {
      return {
        supported: false,
        on: false,
        installed: false,
        workspaces: [],
        waiting: [],
        sshAgentNeeded: false,
        unlocked: [],
        update: false,
      };
    }
    const s = await this.helperStatus();
    if (s.running) this.waiting.clear();
    return {
      supported: true,
      // A service whose network filters failed starts no client run: it is not on.
      on: isOnStatus(s),
      installed: s.installed,
      workspaces: s.workspaces ?? [],
      waiting: [...this.waiting],
      sshAgentNeeded: s.sshAgent === "stopped" && s.sshKeyLocked === true,
      unlocked: s.unlocked ?? [],
      ...(s.network === undefined ? {} : { problem: s.network }),
      update: s.running && s.version !== undefined && s.current !== undefined && s.version < s.current,
      ...(s.protecting === true ? { protecting: { percent: s.percent ?? 0, eta: s.eta ?? 0 } } : {}),
    };
  }

  /**
   * Whether the owner turned client protection on: the service is installed. It is opt-in, so off means client
   * runs start as the owner. Installed but not working means they are refused (`ready`), never quietly run as the
   * owner instead.
   */
  async optedIn(): Promise<boolean> {
    if (!this.supported()) return false;
    if (Date.now() - this.onSince < ON_FOR_MS) return true;
    return (await this.helperStatus()).installed;
  }

  private async isOn(): Promise<boolean> {
    if (Date.now() - this.onSince < ON_FOR_MS) return true;
    return isOnStatus(await this.helperStatus());
  }

  /** Asks Windows for the owner's yes and sets the service up. One at a time. */
  turnOn(): Promise<ProtectionTurnOn> {
    if (!this.supported() || this.run === undefined) return Promise.resolve({ state: "unsupported" });
    const run = this.run;
    this.turningOn ??= (async (): Promise<ProtectionTurnOn> => {
      const res = await run(this.args("protection", "on"), 6 * 60_000);
      const parsed = ProtectionTurnOnSchema.safeParse(lastJson(res.stdout));
      const result: ProtectionTurnOn = parsed.success
        ? parsed.data
        : { state: "failed", detail: "The host helper did not say how it went." };
      // The helper's word is checked with the service itself before anything relies on it.
      if (result.state === "on" && !isOnStatus(await this.helperStatus())) {
        return {
          state: "failed",
          detail: "The service was set up but does not answer as it should. Try again.",
        };
      }
      if (result.state === "on") {
        // The workspaces that waited get their users now, without another question.
        const waiting = [...this.waiting];
        this.waiting.clear();
        if (waiting.length === 0) void this.lockIfChanged();
        for (const org of waiting) void this.ensure(org);
      }
      return result;
    })().finally(() => {
      this.turningOn = undefined;
    });
    return this.turningOn;
  }

  private async rootArgs(): Promise<string[]> {
    return this.deps.lock === undefined ? [] : lockArgs(await this.deps.lock());
  }

  /** Lock timeout: the service answers at once; the pass over the folders runs in the background. */
  private static readonly LOCK_MS = 2 * 60_000;

  /**
   * Resolves once the one-time pass over majhi's folders is done: until then other workspaces' folders are not
   * closed to this run yet, so it waits (the run shows as starting, and the owner sees the progress).
   */
  private async untilProtected(): Promise<void> {
    for (;;) {
      const s = await this.helperStatus();
      if (!isOnStatus(s))
        throw new UserError("Client protection stopped, so the agents did not start. Turn it on again.", 409);
      if (s.protecting !== true) return;
      await (this.deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))(PROTECTING_POLL_MS);
    }
  }

  private async ensure(org: string): Promise<boolean> {
    if (this.run === undefined) return false;
    const port = this.deps.port();
    const roots = await this.rootArgs();
    const args = [
      "protection",
      "ensure",
      "--workspace",
      org,
      ...(port === undefined ? [] : ["--port", String(port)]),
      ...roots,
    ];
    const res = await this.run(this.args(...args), ClientProtection.LOCK_MS);
    if (res.code === 0) {
      this.lockedRoots = roots.join("\n");
      this.ensured.add(org);
    }
    return res.code === 0;
  }

  /** Locks the roots again when they changed since the last lock (a root, the tasks folder or a project moved). */
  private locking: Promise<void> | undefined;

  private lockIfChanged(): Promise<void> {
    this.locking ??= this.lockNow().finally(() => {
      this.locking = undefined;
    });
    return this.locking;
  }

  private async lockNow(): Promise<void> {
    if (this.run === undefined) return;
    const roots = await this.rootArgs();
    const now = roots.join("\n");
    if (roots.length === 0 || now === this.lockedRoots) return;
    const res = await this.run(this.args("protection", "lock", ...roots), ClientProtection.LOCK_MS);
    if (res.code === 0) this.lockedRoots = now;
  }

  /**
   * A client workspace was added, or a workspace set to sandboxed. With protection on, its Windows user is made
   * now; with it off, the workspace waits, and the owner is asked to turn protection on.
   */
  async workspaceAdded(org: string): Promise<void> {
    // Opt-in: with protection off, nothing waits and nothing asks.
    if (!(await this.optedIn())) return;
    if (await this.isOn()) {
      if (await this.ensure(org)) return;
    }
    this.waiting.add(org);
  }

  /**
   * Before a client workspace's run: resolves while protection is on. Off, the run never starts unprotected: it
   * is refused, and the workspace waits for the owner to turn protection on.
   */
  async ready(org: string, name = org): Promise<void> {
    if (!this.supported()) {
      throw new UserError(
        `${name}'s agents run as a Windows user of their own, which needs majhi's host helper. Start majhi from its app, or give ${name} full access in its settings.`,
        409,
      );
    }
    if (await this.isOn()) {
      // Opt-in: a workspace made while protection was off gets its Windows user at its first run after.
      if (!this.ensured.has(org)) {
        if (!(await this.ensure(org))) {
          throw new UserError(
            `majhi could not set up ${name}'s Windows user, so its agents did not start.`,
            409,
          );
        }
      }
      await this.lockIfChanged();
      await this.untilProtected();
      return;
    }
    this.waiting.add(org);
    throw new UserError(
      `Client protection is off, so ${name}'s agents did not start. Turn it on in ${name}'s settings, or give ${name} full access there.`,
      409,
    );
  }
}
