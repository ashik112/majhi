import type { ServerEnv } from "../env.ts";

/** How majhi was installed (`MAJHI_INSTALL`). */
export type Install = ServerEnv["install"];

/**
 * The one step that sets majhi up again: `make up` for Docker majhi, which builds the image, starts the host
 * helper and mounts the roots; for the desktop app, opening it again, which starts the server and the helper.
 */
export function setupStep(install: Install): string {
  return install === "desktop" ? "Quit majhi and open it again." : "Run make up in the majhi folder once.";
}

/** What a job that needs the host helper says when none is connected. */
export function helperOffline(install: Install): string {
  return install === "desktop"
    ? "The host helper is not connected. Quit majhi and open it again to start it."
    : "The host helper is not connected. Run `make up` in the majhi folder to start it.";
}

/** How to get back a CLI majhi carries. The app carries the adapters and their CLIs inside it. */
export function reinstallStep(install: Install): string {
  return install === "desktop"
    ? "Install the majhi app again to put it back."
    : "Update majhi to reinstall it.";
}

/** Where majhi's own tools come from, for a check that finds one missing. */
export function toolsHome(install: Install): string {
  return install === "desktop" ? "this computer" : "the majhi image";
}
