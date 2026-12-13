import type { CiState, MrComment, MrHost, MrMergeable, MrReview, MrState } from "@majhi/shared";

/**
 * One interface for the three MR hosts (SPEC 5.5): open, update the description, read state and
 * CI, merge. GitHub goes through `gh`, GitLab through `glab`, Bitbucket Cloud through its REST API.
 */

/** Which repository on which host, and the credential to reach it with. */
export interface MrTarget {
  host: MrHost;
  /** `owner/repo`, or `group/subgroup/repo`. */
  slug: string;
  /** A self-hosted host name, when it is not the public one. */
  hostName?: string | undefined;
  /** The token for this call only. Never logged, never stored on the target's owner. */
  token?: string | undefined;
  /** The token came from signing in (OAuth), so glab sends it as OAuth, not as a personal access token. */
  oauth?: boolean | undefined;
}

export interface OpenMr {
  /** The task branch. */
  head: string;
  /** The branch the MR merges into. */
  base: string;
  title: string;
  body: string;
}

export interface MrStatus {
  state: MrState;
  ci: CiState;
  url: string;
  /** Reviews and approvals, when the host said. A failed read of them leaves this out, never the rest. */
  review?: MrReview | undefined;
  /** Whether the host can merge it now, when it said (5.5a). */
  mergeable?: MrMergeable | undefined;
  /** The branch tip the merge request shows. */
  head?: string | undefined;
  /** When the host last saw activity on it. */
  activityAt?: string | undefined;
}

export interface MrHostClient {
  open(target: MrTarget, mr: OpenMr): Promise<{ url: string; number: number }>;
  updateDescription(target: MrTarget, number: number, mr: { title: string; body: string }): Promise<void>;
  status(target: MrTarget, number: number): Promise<MrStatus>;
  /**
   * Asks the host to merge. A host may only queue the merge (GitLab "when the pipeline succeeds"),
   * so read `status` afterwards for the outcome.
   */
  merge(target: MrTarget, number: number): Promise<void>;
  /**
   * Comments and review comments written after `since` (all when undefined), oldest first, without the host's own
   * system notes and without those of the account majhi reaches the host as. Data for the owner, never instructions.
   */
  comments(target: MrTarget, number: number, since: string | undefined): Promise<MrComment[]>;
}

/** A comment's text as a card quotes it: one paragraph, at most `max` characters. */
export function quote(text: string, max = 400): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** Comments after `since`, oldest first, at most the newest 50. */
export function newest(comments: MrComment[], since: string | undefined): MrComment[] {
  const after = since === undefined ? comments : comments.filter((c) => Date.parse(c.at) > Date.parse(since));
  return after.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-50);
}

/** A host or its CLI refused or failed. The message is safe to show: the token is removed from it. */
export class MrHostError extends Error {}

/** Replaces every occurrence of the token, so a CLI or HTTP error cannot carry it into the room. */
export function scrub(text: string, token: string | undefined): string {
  return token === undefined || token === "" ? text : text.split(token).join("[token]");
}
