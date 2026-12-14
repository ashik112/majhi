import { readFileSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type CommandOutput,
  DESKTOP_INSTALL_FILE,
  DESKTOP_UPDATE_FILE,
  DesktopUpdateSchema,
  OPEN_TASKS_FILE,
  UPDATE_STATUS_FILE,
  type UpdateStatus,
  UpdateStatusSchema,
} from "@majhi/shared";
import { z } from "zod";
import { HostJobError, type HostLink, HostOfflineError } from "../host/link.ts";
import { isUpdateReady } from "./version.ts";

export interface SystemDeps {
  hostLink: HostLink;
  /** The commit the running image was built from. */
  commit: string;
  majhiHome: string;
  /** Agents in the middle of a turn right now. Default: none. */
  working?: () => number;
  /**
   * Runs just before the helper rebuilds majhi. A failed safety backup blocks the update.
   */
  beforeUpdate?: () => Promise<unknown>;
  /** Ids of tasks that are not done. The helper keeps their preview images after the update. */
  openTasks?: () => string[];
  /** How often a waiting update looks again. Default 2 s. */
  waitPollMs?: number;
  /**
   * Set when majhi runs as the desktop app: its version. The app downloads updates itself; this server shows the
   * one waiting and asks the app to install it (DESKTOP_UPDATE_FILE, DESKTOP_INSTALL_FILE).
   */
  desktopVersion?: string;
}

/**
 * "Update when they finish", kept on disk so a restart (a crash, `make up`) does not forget it.
 * Written by majhi only; the helper never reads it.
 */
export const UPDATE_WAIT_FILE = "update-wait.json";
const UpdateWaitSchema = z.object({ requestedAt: z.string() });
/** A wait older than this is dropped at startup: the owner has long moved on. */
const WAIT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const NO_HELPER =
  "The host helper is not connected, so majhi cannot rebuild itself from here. Run `make up` in the majhi folder.";
const NO_DOCKER =
  "The host helper cannot run Docker here, so majhi cannot rebuild itself from here. Run `make up` in the majhi folder.";

/** `system.version` and `system.update`: compare the running commit with the checkout, and rebuild through the helper. */
export class SystemService {
  private waiter: NodeJS.Timeout | undefined;

  constructor(private readonly deps: SystemDeps) {}

  /** True while an update waits for the working agents to finish. */
  get waiting(): boolean {
    return this.waiter !== undefined;
  }

  /** Stops watching, for shutdown. A waiting update stays on disk and is picked up again by `restore`. */
  close(): void {
    if (this.waiter !== undefined) clearInterval(this.waiter);
    this.waiter = undefined;
  }

  /** At startup: goes on waiting when an "Update when they finish" was pending. Returns whether it was. */
  async restore(now: Date = new Date()): Promise<boolean> {
    let requestedAt: string;
    try {
      const raw: unknown = JSON.parse(await readFile(this.waitFile, "utf8"));
      requestedAt = UpdateWaitSchema.parse(raw).requestedAt;
    } catch {
      return false;
    }
    const age = now.getTime() - Date.parse(requestedAt);
    if (!(age >= 0 && age < WAIT_MAX_AGE_MS)) {
      await this.dropWait();
      return false;
    }
    this.watch();
    return true;
  }

  private get waitFile(): string {
    return join(this.deps.majhiHome, UPDATE_WAIT_FILE);
  }

  private async dropWait(): Promise<void> {
    await rm(this.waitFile, { force: true }).catch(() => undefined);
  }

  /** Starts the update once no agent is working and the helper can run it (after a restart it reconnects late). */
  private watch(): void {
    if (this.waiter !== undefined) return;
    this.waiter = setInterval(() => {
      if ((this.deps.working?.() ?? 0) > 0 || this.blocked() !== undefined) return;
      this.close();
      void this.start().catch(() => undefined);
    }, this.deps.waitPollMs ?? 2000);
    this.waiter.unref();
  }

  /** The desktop app's downloaded version when it is newer than this one, or undefined. */
  private desktopReady(): string | undefined {
    const running = this.deps.desktopVersion;
    if (running === undefined) return undefined;
    try {
      const raw: unknown = JSON.parse(readFileSync(join(this.deps.majhiHome, DESKTOP_UPDATE_FILE), "utf8"));
      const parsed = DesktopUpdateSchema.safeParse(raw);
      return parsed.success && parsed.data.version !== running ? parsed.data.version : undefined;
    } catch {
      return undefined;
    }
  }

  async version(): Promise<CommandOutput<"system.version">> {
    const { hostLink, commit, desktopVersion } = this.deps;
    if (desktopVersion !== undefined) {
      const ready = this.desktopReady();
      return {
        running: desktopVersion,
        ...(ready === undefined ? {} : { onDisk: ready }),
        updateReady: ready !== undefined,
        changes: ready === undefined ? [] : [`majhi ${ready}`],
        canUpdate: ready !== undefined,
        working: this.deps.working?.() ?? 0,
        waiting: this.waiting,
      };
    }
    const status = hostLink.status();
    const info = status.connected ? status.info : undefined;
    const onDisk = info?.commit;
    const update = await this.readUpdate();
    const out: CommandOutput<"system.version"> = {
      running: commit,
      updateReady: isUpdateReady(commit, onDisk),
      changes: [],
      canUpdate: status.connected && info?.canRemount === true,
      working: this.deps.working?.() ?? 0,
      waiting: this.waiting,
    };
    if (onDisk !== undefined) out.onDisk = onDisk;
    if (info?.dirty !== undefined) out.dirty = info.dirty;
    if (update !== undefined) out.update = update;
    if (out.updateReady && /^[0-9a-f]{7,64}$/.test(commit)) {
      try {
        const result = await hostLink.call("version.changes", { from: commit });
        out.changes = result.changes;
        out.dirty = result.dirty;
      } catch {
        // The list is a courtesy. The update itself does not need it.
      }
    }
    return out;
  }

  /**
   * `now` starts the rebuild at once; turns in flight are cut and resume after the restart.
   * `idle` waits until no agent is working, then starts it. Either way the helper must be able to.
   */
  async update(when: "now" | "idle" = "now"): Promise<CommandOutput<"system.update">> {
    const blocked = this.blocked();
    if (blocked !== undefined) return blocked;
    if (when === "now" || (this.deps.working?.() ?? 0) === 0) {
      this.close();
      return this.start();
    }
    await writeFile(this.waitFile, `${JSON.stringify({ requestedAt: new Date().toISOString() })}\n`);
    this.watch();
    return { state: "waiting" };
  }

  /** Why the helper cannot run the update, or undefined when it can. */
  private blocked(): CommandOutput<"system.update"> | undefined {
    if (this.deps.desktopVersion !== undefined) {
      return this.desktopReady() === undefined
        ? { state: "manual", reason: "No new version is downloaded yet. majhi looks for one every hour." }
        : undefined;
    }
    const status = this.deps.hostLink.status();
    if (!status.connected) return { state: "manual", reason: NO_HELPER };
    if (status.info?.canRemount !== true) return { state: "manual", reason: NO_DOCKER };
    return undefined;
  }

  private async start(): Promise<CommandOutput<"system.update">> {
    const { hostLink } = this.deps;
    // The helper may have gone away while the update waited.
    const blocked = this.blocked();
    // Whatever happens next, the wait is over: the server is replaced, or the owner sees why not.
    await this.dropWait();
    if (blocked !== undefined) return blocked;
    try {
      try {
        await this.deps.beforeUpdate?.();
      } catch (err) {
        return {
          state: "manual",
          reason: `Update blocked: the safety backup failed. Check Backups and free disk space, then retry. ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (this.deps.desktopVersion !== undefined) {
        // The app sees this, stops this server and runs the installer, which opens majhi again.
        await writeFile(
          join(this.deps.majhiHome, DESKTOP_INSTALL_FILE),
          `${JSON.stringify({ requestedAt: new Date().toISOString() })}\n`,
        );
        return { state: "restarting" };
      }
      if (this.deps.openTasks !== undefined) {
        await writeFile(
          join(this.deps.majhiHome, OPEN_TASKS_FILE),
          `${JSON.stringify({ tasks: this.deps.openTasks() })}\n`,
        ).catch(() => undefined);
      }
      await hostLink.call("update", {});
      return { state: "restarting" };
    } catch (err) {
      if (err instanceof HostOfflineError) return { state: "manual", reason: NO_HELPER };
      if (err instanceof HostJobError) return { state: "manual", reason: err.message };
      throw err;
    }
  }

  /** What the helper wrote to `update.json`. Missing or unreadable means no update has run. */
  readUpdate(): Promise<UpdateStatus | undefined> {
    return readUpdateStatus(this.deps.majhiHome);
  }
}

/** The helper's status file in majhi's home, read and checked. */
export async function readUpdateStatus(majhiHome: string): Promise<UpdateStatus | undefined> {
  try {
    const text = await readFile(join(majhiHome, UPDATE_STATUS_FILE), "utf8");
    const parsed = UpdateStatusSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
