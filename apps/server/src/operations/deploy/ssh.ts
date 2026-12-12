import { scrubSecrets } from "./scrub.ts";
import {
  type DeployContext,
  DeployProblem,
  type DeployProvider,
  type ProviderDeps,
  type RunHandle,
} from "./types.ts";

/**
 * Deploy by running the owner's fixed command on one of the workspace's ssh hosts, through the same
 * connection majhi runs host commands with (its own agent, BatchMode, stdin closed). The command is the
 * string the owner wrote in the run: nothing is added to it, and no task text reaches it. The captain never plans one.
 */

const LOG_LINES = 40;

/** The last lines of a command's output, for the record and an incident. Secrets in it are replaced. */
export function tailOf(output: string): string {
  const lines = output.split("\n").filter((l) => l.trim() !== "");
  return scrubSecrets(lines.slice(-LOG_LINES).join("\n"));
}

export async function runCommand(
  ctx: DeployContext,
  deps: ProviderDeps,
  connection: string,
  command: string,
): Promise<RunHandle> {
  const host = await deps.credentials.ssh(ctx.org, connection);
  if ("problem" in host) throw new DeployProblem(host.problem);
  const done = await deps.remote(host.alias, command, host.key);
  if (done.code === 0) return { id: "ssh", outcome: { state: "success" } };
  const why =
    done.code === null ? "ssh could not run it or it ran out of time" : `it exited with ${done.code}`;
  return {
    id: "ssh",
    outcome: { state: "failed", detail: `The command failed: ${why}\n${tailOf(done.output)}` },
  };
}

/**
 * The owner's command with `{commit}` replaced by the commit being deployed, the one thing majhi puts in it. A commit is
 * hex only, so nothing else can reach the command; anything else is refused.
 */
export function commandAt(command: string, commit: string): string {
  if (!command.includes("{commit}")) return command;
  if (!/^[0-9a-f]{7,64}$/.test(commit))
    throw new DeployProblem(`${commit} is not a commit majhi can put in a command.`);
  return command.split("{commit}").join(commit);
}

export function createSshProvider(deps: ProviderDeps): DeployProvider {
  const run = (ctx: DeployContext, step: Parameters<DeployProvider["start"]>[1]) => {
    if (step.kind !== "ssh") throw new DeployProblem("This run is not an ssh command.");
    return runCommand(ctx, deps, step.connection, commandAt(step.command, ctx.commit));
  };
  return {
    preflight: async () => undefined,
    start: run,
    // Going back runs the same command at the commit the environment ran before: a command that deploys `{commit}`
    // puts that one back.
    redeploy: run,
    async poll(_ctx, _step, handle) {
      // The command ended before `start` returned; asking again gives the same answer.
      return handle.outcome ?? { state: "failed", detail: "majhi restarted while the command ran" };
    },
  };
}
