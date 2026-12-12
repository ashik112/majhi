import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONTAINER_PATHS, type RunMount } from "@majhi/acp";
import { isId, type Task } from "@majhi/shared";
import { cacheOrgOf } from "./package-cache.ts";

/**
 * One persistent tools folder per workspace, `<majhiHome>/tools/<org>`. Agents install command-line
 * tools into its `bin` (release binaries, no sudo) and later runs of the same workspace find them
 * on PATH. A run mounts only its own workspace's folder, never `tools` itself.
 */

export function toolsRoot(majhiHome: string, org: string): string {
  if (!isId(org)) throw new Error(`Not a workspace id: ${org}`);
  return join(majhiHome, "tools", org);
}

/**
 * Where command-line tools keep their settings and logins in a run: the workspace's own folders, so a
 * `docker login`, `doctl auth init`, `npm login` or `git config --global` in one workspace is never seen
 * by another, and never touches the owner's own. Every workspace's runs share one AI account's home
 * (`HOME`), so without these the tools would write there. The agent CLI's own files stay in `HOME`.
 * These are defaults: a connection's own folders (a CLI login's profile) win over them.
 */
export function workspaceSettings(
  root: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const settings = join(root, "settings");
  return {
    // Every bash an agent starts on Windows (Git Bash), its CLI's own shell included, reads this first:
    // container tools get their paths untouched (CONTAINER_PATHS).
    ...(platform === "win32" ? { BASH_ENV: join(settings, BASH_ENV_FILE) } : {}),
    XDG_CONFIG_HOME: join(settings, "config"),
    XDG_DATA_HOME: join(settings, "data"),
    XDG_STATE_HOME: join(settings, "state"),
    // Windows programs look here, not in XDG: glab, gh, doctl, az and most Go and .NET tools.
    APPDATA: join(settings, "AppData", "Roaming"),
    LOCALAPPDATA: join(settings, "AppData", "Local"),
    DOCKER_CONFIG: join(settings, "docker"),
    GIT_CONFIG_GLOBAL: join(settings, "gitconfig"),
    NPM_CONFIG_USERCONFIG: join(settings, "npmrc"),
  };
}

const BASH_ENV_FILE = "bash-env.sh";
/** Variables of `workspaceSettings` that name a file, not a folder. */
const SETTING_FILES = new Set(["GIT_CONFIG_GLOBAL", "NPM_CONFIG_USERCONFIG", "BASH_ENV"]);

/** Folders `workspaceSettings` names, made before a run starts: a tool may not create a missing parent. */
function settingsFolders(settings: Record<string, string>): string[] {
  return Object.entries(settings)
    .filter(([name]) => !SETTING_FILES.has(name))
    .map(([, path]) => path);
}

/**
 * The mount and variables a run of `task` gets, with the folders made. `env` names the tools folder (the
 * runtime puts its `bin` first on PATH); `settings` are the defaults from `workspaceSettings`, to be laid
 * under every other variable of the run.
 */
export async function toolsFolder(
  majhiHome: string,
  task: Pick<Task, "org">,
): Promise<{ mounts: RunMount[]; env: Record<string, string>; settings: Record<string, string> }> {
  const root = toolsRoot(majhiHome, cacheOrgOf(task));
  await mkdir(join(root, "bin"), { recursive: true });
  const settings = workspaceSettings(root);
  for (const folder of settingsFolders(settings)) await mkdir(folder, { recursive: true, mode: 0o700 });
  if (settings.BASH_ENV !== undefined) await writeFile(settings.BASH_ENV, `${CONTAINER_PATHS}\n`);
  return { mounts: [{ path: root }], env: { MAJHI_TOOLS: root }, settings };
}
