import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostShell, spawnEnv } from "@majhi/acp";
import { afterAll, describe, expect, it } from "vitest";
import { toolsFolder } from "./tools-folder.ts";

describe("where a run's tools keep their settings and logins", () => {
  const home = mkdtempSync(join(tmpdir(), "majhi-tools-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it("gives each workspace its own folders, inside its own tools folder", async () => {
    const acme = await toolsFolder(home, { org: "acme" });
    const globex = await toolsFolder(home, { org: "globex" });
    for (const name of ["XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA", "DOCKER_CONFIG", "GIT_CONFIG_GLOBAL"]) {
      expect(acme.settings[name]?.startsWith(join(home, "tools", "acme"))).toBe(true);
      expect(globex.settings[name]?.startsWith(join(home, "tools", "globex"))).toBe(true);
    }
    // The folders exist before any tool runs: some tools do not make a missing parent.
    expect(existsSync(acme.settings.DOCKER_CONFIG ?? "")).toBe(true);
    expect(existsSync(acme.settings.APPDATA ?? "")).toBe(true);
  });

  it("keeps a real tool's global setting in the workspace that made it", async () => {
    const acme = await toolsFolder(home, { org: "acme" });
    const globex = await toolsFolder(home, { org: "globex" });
    const git = (settings: Record<string, string>, ...args: string[]) =>
      execFileSync("git", args, {
        encoding: "utf8",
        env: spawnEnv({ PATH: process.env.PATH ?? "", HOME: join(home, "account"), ...settings }),
      }).trim();
    git(acme.settings, "config", "--global", "user.name", "Acme Bot");
    expect(readFileSync(acme.settings.GIT_CONFIG_GLOBAL ?? "", "utf8")).toContain("Acme Bot");
    // The other workspace sees none of it.
    expect(() => git(globex.settings, "config", "--global", "user.name")).toThrow();
  });

  it.runIf(process.platform === "win32" && hostShell().posix)(
    "has every bash on Windows hand docker its paths untouched, an agent CLI's own shell included",
    async () => {
      const acme = await toolsFolder(home, { org: "acme" });
      const out = execFileSync(hostShell().command, ["-c", "type docker"], {
        encoding: "utf8",
        env: spawnEnv({ PATH: process.env.PATH ?? "", ...acme.settings }),
      });
      expect(out).toContain("MSYS_NO_PATHCONV=1 command docker");
    },
  );
});
