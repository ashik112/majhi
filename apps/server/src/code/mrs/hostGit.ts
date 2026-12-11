import type { GitAuth } from "@majhi/shared";
import { editorPath } from "../../system/editor/allowed.ts";
import type { HostLink } from "../../system/host/link.ts";

/** Pushing takes longer than most host jobs. */
const HOST_PUSH_TIMEOUT_MS = 130_000;

/** Pushes https remotes from the owner's computer, where git's saved login lives. */
export interface HostGit {
  connected(): boolean;
  /** Pushes `branch` of the repo at `path` to `url`. Throws a message safe to show. */
  push(input: { path: string; url: string; branch: string; auth?: GitAuth | undefined }): Promise<void>;
}

/**
 * The host helper's `git.push`. The path must be inside a workspace root, the tasks folder or a
 * registered project (the helper sees the same absolute paths as the container). Agents never call this.
 */
export function createHostGit(link: HostLink, allowed: () => Promise<readonly string[]>): HostGit {
  return {
    connected: () => link.status().connected,
    push: async ({ path, url, branch, auth }) => {
      const safe = await editorPath(path, await allowed());
      await link.call(
        "git.push",
        { path: safe, url, branch, ...(auth === undefined ? {} : { auth }) },
        HOST_PUSH_TIMEOUT_MS,
      );
    },
  };
}
