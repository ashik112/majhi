import type { TerminalServerMessage } from "@majhi/shared";
import { afterEach, describe, expect, it } from "vitest";
import { TerminalManager } from "./manager.ts";

const managers: TerminalManager[] = [];
afterEach(() => {
  for (const m of managers.splice(0)) m.closeAll();
});

/** A sign-in that says it worked and then waits, as the Claude CLI does when it shows an organization notice. */
const SIGNS_IN_AND_WAITS = "console.log('Login successful.'); console.log('A notice.'); setTimeout(() => {}, 60000);";

describe("a terminal command that is done but does not exit", () => {
  it("ends once it prints its done line, and counts as a success", async () => {
    const manager = new TerminalManager();
    managers.push(manager);
    const seen: string[] = [];
    const terminal = manager.start({
      key: "login:acme",
      command: process.execPath,
      args: ["-e", SIGNS_IN_AND_WAITS],
      env: { PATH: process.env.PATH ?? "" },
      cwd: process.cwd(),
      doneWhen: /Login successful/i,
      onExit: async (code) => {
        seen.push(`onExit ${code}`);
        return undefined;
      },
    });
    const exit = await new Promise<TerminalServerMessage>((resolve) =>
      terminal.subscribe((m) => m.type === "exit" && resolve(m)),
    );
    expect(exit).toMatchObject({ type: "exit", code: 0 });
    expect(seen).toEqual(["onExit 0"]);
  }, 20_000);
});
