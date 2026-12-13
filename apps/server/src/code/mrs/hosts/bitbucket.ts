import type { CiState, MrComment, MrMergeable, MrReview, MrState } from "@majhi/shared";
import { EtagCache } from "./exec.ts";
import {
  type MrHostClient,
  MrHostError,
  type MrStatus,
  type MrTarget,
  newest,
  quote,
  scrub,
} from "./types.ts";

export const BITBUCKET_API = "https://api.bitbucket.org/2.0";
const REQUEST_TIMEOUT_MS = 30_000;

export interface BitbucketOptions {
  /** Replaces the network, so tests never reach Bitbucket. */
  fetch?: typeof fetch;
  api?: string;
}

/**
 * Bitbucket Cloud through its REST API. The token is `email:api-token` (an Atlassian API token, basic auth), or a
 * workspace or repository access token (bearer), whichever the owner saved.
 */
export class BitbucketHost implements MrHostClient {
  private readonly fetch: typeof fetch;
  private readonly api: string;
  private readonly etags = new EtagCache();

  constructor(options: BitbucketOptions = {}) {
    this.fetch = options.fetch ?? fetch;
    this.api = (options.api ?? BITBUCKET_API).replace(/\/+$/, "");
  }

  async open(t: MrTarget, mr: { head: string; base: string; title: string; body: string }) {
    const data = await this.call(t, "POST", `/repositories/${t.slug}/pullrequests`, {
      title: mr.title,
      description: mr.body,
      source: { branch: { name: mr.head } },
      destination: { branch: { name: mr.base } },
    });
    const number = Number(data.id);
    const url = (data.links as { html?: { href?: string } } | undefined)?.html?.href;
    if (!Number.isInteger(number) || typeof url !== "string") {
      throw new MrHostError("Bitbucket created a pull request but did not say which.");
    }
    return { url, number };
  }

  async updateDescription(t: MrTarget, number: number, mr: { title: string; body: string }) {
    await this.call(t, "PUT", `/repositories/${t.slug}/pullrequests/${number}`, {
      title: mr.title,
      description: mr.body,
    });
  }

  async status(t: MrTarget, number: number): Promise<MrStatus> {
    const path = `/repositories/${t.slug}/pullrequests/${number}`;
    const pr = await this.call(t, "GET", path);
    const state = stateOf(String(pr.state ?? ""));
    const url = (pr.links as { html?: { href?: string } } | undefined)?.html?.href ?? "";
    const head = (pr.source as { commit?: { hash?: string } } | undefined)?.commit?.hash;
    const activity = typeof pr.updated_on === "string" ? pr.updated_on : undefined;
    const extra = {
      ...(typeof head === "string" ? { head } : {}),
      ...(activity === undefined ? {} : { activityAt: activity }),
    };
    // Checks only matter while the MR is open, so a merged one costs one request.
    if (state !== "open") return { state, ci: "none", url, ...extra };
    const [statuses, diffstat] = await Promise.all([
      this.call(t, "GET", `${path}/statuses`),
      this.call(t, "GET", `${path}/diffstat?pagelen=500`).catch(() => undefined),
    ]);
    // The reviews ride on the pull request already read: no extra request.
    return {
      state,
      ci: ciOf(statuses.values),
      url,
      review: bitbucketReview(pr),
      mergeable: bitbucketMergeable(diffstat),
      ...extra,
    };
  }

  async comments(t: MrTarget, number: number, since: string | undefined): Promise<MrComment[]> {
    const path = `/repositories/${t.slug}/pullrequests/${number}/comments?pagelen=100&sort=-created_on`;
    const [page, me] = await Promise.all([this.call(t, "GET", path), this.me(t)]);
    return newest(bitbucketComments(page.values, me), since);
  }

  private readonly accounts = new Map<string, string | undefined>();
  private async me(t: MrTarget): Promise<string | undefined> {
    const key = t.token ?? "";
    if (this.accounts.has(key)) return this.accounts.get(key);
    // A repository or workspace access token has no user: nothing to leave out then.
    const user = await this.call(t, "GET", "/user").catch(() => undefined);
    const id = typeof user?.account_id === "string" ? user.account_id : undefined;
    this.accounts.set(key, id);
    return id;
  }

  async merge(t: MrTarget, number: number) {
    await this.call(t, "POST", `/repositories/${t.slug}/pullrequests/${number}/merge`, {
      type: "pullrequest",
      merge_strategy: "merge_commit",
    });
  }

  private async call(
    t: MrTarget,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    if (t.token === undefined) {
      throw new MrHostError(
        "No Bitbucket credentials are set for this project. Save a token and add it to the org's mr_tokens or the remote's token.",
      );
    }
    const auth = t.token.includes(":")
      ? `Basic ${Buffer.from(t.token).toString("base64")}`
      : `Bearer ${t.token}`;
    const cacheKey = `${t.slug}|${path}`;
    const known = method === "GET" ? this.etags.get(cacheKey) : undefined;
    let res: Response;
    try {
      res = await this.fetch(`${this.api}${path}`, {
        method,
        headers: {
          authorization: auth,
          accept: "application/json",
          ...(known === undefined ? {} : { "if-none-match": known.etag }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new MrHostError(
        scrub(`Could not reach Bitbucket: ${err instanceof Error ? err.message : String(err)}`, t.token),
      );
    }
    if (res.status === 304 && known !== undefined) return known.value as Record<string, unknown>;
    const text = await res.text();
    if (!res.ok) {
      throw new MrHostError(scrub(`Bitbucket answered ${res.status}: ${errorText(text)}`, t.token));
    }
    if (text === "") return {};
    try {
      const value = JSON.parse(text) as Record<string, unknown>;
      if (method === "GET") this.etags.set(cacheKey, res.headers.get("etag") ?? undefined, value);
      return value;
    } catch {
      throw new MrHostError("Bitbucket answered with something that is not JSON.");
    }
  }
}

/** The participants of a pull request: who approved, who asked for changes, who was asked and is silent. */
export function bitbucketReview(pr: Record<string, unknown>): MrReview {
  const people = Array.isArray(pr.participants)
    ? (pr.participants as {
        role?: string;
        approved?: boolean;
        state?: string | null;
        user?: { display_name?: string; nickname?: string };
      }[])
    : [];
  const name = (p: (typeof people)[number]): string => p.user?.display_name ?? p.user?.nickname ?? "someone";
  const approvals = people.filter((p) => p.approved === true).length;
  const changesRequested = people.some((p) => p.state === "changes_requested");
  const pending = people
    .filter((p) => p.role === "REVIEWER" && p.approved !== true && p.state !== "changes_requested")
    .map(name);
  return { approved: approvals > 0 && !changesRequested, approvals, changesRequested, pending };
}

/** Bitbucket marks a file that conflicts with the destination in the pull request's diffstat. */
export function bitbucketMergeable(diffstat: Record<string, unknown> | undefined): MrMergeable {
  if (diffstat === undefined || !Array.isArray(diffstat.values)) return "unknown";
  const conflicts = (diffstat.values as { status?: string }[]).some((v) => /conflict/i.test(v.status ?? ""));
  return conflicts ? "conflicts" : "yes";
}

/** Bitbucket's comments: not deleted ones, not majhi's account. */
export function bitbucketComments(values: unknown, me: string | undefined): MrComment[] {
  if (!Array.isArray(values)) return [];
  return (
    values as {
      deleted?: boolean;
      created_on?: string;
      content?: { raw?: string };
      user?: { display_name?: string; account_id?: string };
      inline?: { path?: string } | null;
      links?: { html?: { href?: string } };
    }[]
  ).flatMap((c) => {
    const body = c.content?.raw;
    if (c.deleted === true || typeof body !== "string" || body.trim() === "" || typeof c.created_on !== "string") return [];
    if (me !== undefined && c.user?.account_id === me) return [];
    return [
      {
        author: c.user?.display_name ?? "someone",
        body: quote(body),
        at: c.created_on,
        ...(typeof c.links?.html?.href === "string" ? { url: c.links.html.href } : {}),
        ...(typeof c.inline?.path === "string" ? { path: c.inline.path } : {}),
      },
    ];
  });
}

function errorText(text: string): string {
  try {
    const message = (JSON.parse(text) as { error?: { message?: string } }).error?.message;
    if (typeof message === "string") return message.slice(0, 300);
  } catch {
    // Not JSON: fall through to the raw start.
  }
  return text.trim().slice(0, 300);
}

function stateOf(state: string): MrState {
  if (state === "MERGED") return "merged";
  if (state === "DECLINED" || state === "SUPERSEDED") return "closed";
  return "open";
}

/** Build statuses of a pull request as one CI state. */
export function ciOf(values: unknown): CiState {
  if (!Array.isArray(values) || values.length === 0) return "none";
  let pending = false;
  for (const item of values as { state?: string }[]) {
    if (item.state === "FAILED" || item.state === "STOPPED") return "failing";
    if (item.state !== "SUCCESSFUL") pending = true;
  }
  return pending ? "pending" : "passing";
}
