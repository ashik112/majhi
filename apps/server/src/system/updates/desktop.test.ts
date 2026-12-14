import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DESKTOP_INSTALL_FILE, DESKTOP_UPDATE_FILE } from "@majhi/shared";
import { afterEach, describe, expect, it } from "vitest";
import type { HostLink } from "../host/link.ts";
import { SystemService } from "./service.ts";

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function desktop(running: string) {
  const home = mkdtempSync(join(tmpdir(), "majhi-update-"));
  homes.push(home);
  // The desktop path never asks the helper: a link that is not connected is enough.
  const hostLink = { status: () => ({ connected: false }) } as unknown as HostLink;
  const system = new SystemService({ hostLink, commit: "dev", majhiHome: home, desktopVersion: running });
  return { system, home };
}

describe("the desktop app's update", () => {
  it("shows the version the app downloaded and asks the app to install it; nothing else updates", async () => {
    const { system, home } = desktop("0.81.0");
    // Nothing downloaded: no row, and Update says why instead of rebuilding anything.
    expect((await system.version()).updateReady).toBe(false);
    expect(await system.update("now")).toMatchObject({ state: "manual" });
    expect(existsSync(join(home, DESKTOP_INSTALL_FILE))).toBe(false);

    // The running version again (left from before the install): still nothing to do.
    writeFileSync(join(home, DESKTOP_UPDATE_FILE), JSON.stringify({ version: "0.81.0" }));
    expect((await system.version()).updateReady).toBe(false);

    writeFileSync(join(home, DESKTOP_UPDATE_FILE), JSON.stringify({ version: "0.82.0" }));
    const v = await system.version();
    expect(v).toMatchObject({ running: "0.81.0", onDisk: "0.82.0", updateReady: true, canUpdate: true });
    expect(v.changes).toEqual(["majhi 0.82.0"]);

    expect(await system.update("now")).toEqual({ state: "restarting" });
    expect(existsSync(join(home, DESKTOP_INSTALL_FILE))).toBe(true);
  });
});
