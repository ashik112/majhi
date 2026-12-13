import { getTool, type RuntimeOptions, type SpawnRequest, type TtyLaunch } from "@majhi/acp";
import type { HealthCheck } from "@majhi/shared";
import { UserError } from "../../platform/errors.ts";
import type { AcpRuntime } from "../../platform/runtime.ts";
import type { TerminalManager } from "../../runtime/terminal/manager.ts";
import { accountRuntime } from "./homes.ts";
import type { SignInGuard } from "./identity.ts";
import type { AccountService } from "./service.ts";

export interface LoginDeps {
  majhiHome: string;
  accounts: AccountService;
  /** Pins the account to whoever signed in, when the login ends. */
  identity: SignInGuard;
  terminals: TerminalManager;
  runtime: AcpRuntime;
  options: RuntimeOptions;
  /** Told when a login ends, so the account list can refresh. */
  onFinished: () => void;
  /**
   * Starts the login in a runner container that mounts only this account's home: the server image holds no agent
   * CLI. Absent without a runner (MAJHI_RUNNER=local): the login runs next to majhi.
   */
  tty?: ((req: SpawnRequest) => Promise<TtyLaunch>) | undefined;
}

/**
 * On this computer, the installed CLI's own login, started straight in the terminal: through the adapter, which
 * majhi's own executable runs, Windows opens the CLI in a console window of its own and the terminal stays empty.
 * Not in a runner container, where the adapter starts the CLI of the image. Not for a script (`.js`), which needs
 * the adapter's Node.
 */
function direct(
  tool: Parameters<typeof getTool>[0],
  cli: Record<string, string> | undefined,
  local: boolean,
): { command: string; args: string[] } | Record<string, never> {
  const login = getTool(tool).cliLogin;
  const path = login === undefined ? undefined : cli?.[login.executableVar];
  if (!local || login === undefined || path === undefined || /\.[cm]?js$/i.test(path)) return {};
  return { command: path, args: login.args };
}

/** Starts the tool's own login for a login account in a terminal. */
export async function startLogin(
  deps: LoginDeps,
  id: string,
): Promise<{ terminalId: string; command: string }> {
  const config = await deps.accounts.require(id);
  if (config.auth !== "login") throw new UserError(`${id} uses an API key, so it has no login.`);
  // The installed CLI signs in. None installed: refused, with the tool named so the screen links its install page.
  const cli = await deps.options.clis?.env(config.tool);
  const account = accountRuntime(deps.majhiHome, id, config);
  await deps.runtime.prepareHome(account);
  const login = deps.runtime.loginCommand(account, deps.options);
  const spec = { ...login, env: { ...login.env, ...cli }, ...direct(config.tool, cli, deps.tty === undefined) };
  const launch =
    deps.tty === undefined
      ? undefined
      : await deps.tty({
          command: { command: spec.command, args: spec.args },
          env: { TERM: "xterm-256color", ...spec.env },
          cwd: account.home,
          scratch: true,
          account,
          accountFolder: true,
        });
  const terminal = deps.terminals.start({
    key: `login:${id}`,
    command: launch?.command ?? spec.command,
    args: launch?.args ?? spec.args,
    env: launch?.env ?? spec.env,
    cwd: account.home,
    ...(launch === undefined ? {} : { stop: launch.stop }),
    // The login can say it signed in and then wait on a notice: that is the end of it.
    ...(getTool(config.tool).loginDone === undefined ? {} : { doneWhen: getTool(config.tool).loginDone }),
    onExit: async (code): Promise<HealthCheck | undefined> => {
      try {
        if (code !== 0) return undefined;
        // The owner just signed in: the account now belongs to whoever did (identity.ts), before the check reads it.
        await deps.identity.pin(id, config).catch(() => undefined);
        return (await deps.accounts.health(id, true)).health;
      } finally {
        deps.onFinished();
      }
    },
  });
  return { terminalId: terminal.id, command: spec.display };
}
