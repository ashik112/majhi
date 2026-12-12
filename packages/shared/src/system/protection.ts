import { z } from "zod";

/**
 * Client protection on Windows: each sandboxed (client) workspace's agents run as a hidden Windows user of
 * their own, made by majhi's service. Turning it on asks Windows for an administrator's yes once.
 */
export const ProtectionStatusSchema = z.object({
  /** This majhi can protect client workspaces this way: Windows, with sandboxed runs. */
  supported: z.boolean(),
  /** The service runs: client workspaces' agents can start. */
  on: z.boolean(),
  /** The service is set up, though it may not run. */
  installed: z.boolean(),
  /** The workspaces that have their own Windows user. */
  workspaces: z.array(z.string()),
  /** Client workspaces added, or whose agents could not start, while protection is off. */
  waiting: z.array(z.string()),
  /**
   * The owner has an SSH key with a passphrase and Windows' SSH agent is stopped: the same yes from Windows turns
   * the agent on, so the key stays unlocked. Keys without a passphrase need no agent.
   */
  sshAgentNeeded: z.boolean(),
  /** majhi's folders the service could not lock: other workspaces' agents may still read them. */
  unlocked: z.array(z.object({ path: z.string(), reason: z.string() })),
  /** Why the service runs but client agents cannot start (its network rules failed). */
  problem: z.string().optional(),
  /** The service is older than this majhi: turning protection on again (one yes) installs the new one. */
  update: z.boolean(),
  /**
   * The one-time pass that closes majhi's folders to client workspaces is running: client agents wait for it.
   * Percent done, and seconds left (0: not known yet).
   */
  protecting: z.object({ percent: z.number(), eta: z.number() }).optional(),
});
export type ProtectionStatus = z.infer<typeof ProtectionStatusSchema>;

export const ProtectionTurnOnSchema = z.object({
  /** on: it runs. declined: the owner said No to Windows. failed: see detail. unsupported: not on this computer. */
  state: z.enum(["on", "declined", "failed", "unsupported"]),
  detail: z.string().optional(),
});
export type ProtectionTurnOn = z.infer<typeof ProtectionTurnOnSchema>;

/** What majhi says before Windows asks. */
export const PROTECTION_WHY =
  "Optional. Client agents run as you, with majhi's approvals and the workspace's own accounts. Turn this on to give each client workspace its own private Windows user, so its agents cannot see your files or other clients'. Windows asks once.";

/** What majhi says before Windows asks, when only the SSH agent needs it. */
export const SSH_AGENT_WHY =
  "Your SSH key has a passphrase. Windows will ask once so majhi can keep it unlocked.";
