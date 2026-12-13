import type { CiState, MrReview, MrState } from "@majhi/shared";
import { EtagCache, type Exec, runCli, splitHttp } from "./exec.ts";
import { firstLines } from "./github.ts";
import { type MrHostClient, MrHostError, type MrStatus, type MrTarget, scrub } from "./types.ts";

const REQUEST_TIMEOUT_MS = 30_000;

/**
 * GitLab through the `glab` CLI, logged in with `GITLAB_TOKEN` for the call. A token from signing in (OAuth)
 * goes to GitLab's API directly instead: glab takes one only with an expiry date from its own config, and
 * otherwise fails before it reaches GitLab ("could not parse "" as an expiry date").
 */
export class GitLabHost implements MrHostClient {
  private readonly etags = new EtagCache();
  private readonly api: GitLabApi;

  constructor(
    private readonly exec: Exec = runCli,
    private readonly bin = "glab",
    fetcher: typeof fetch = fetch,
  ) {
    this.api = new GitLabApi(fetcher);
  }

  async open(t: MrTarget, mr: { head: string; base: string; title: string; body: string }) {
    try {
      return await this.create(t, mr);
    } catch (err) {
      // An earlier try may have opened it even when it reported a failure: the open one for this branch is the one.
      if (!(err instanceof MrHostError) || !/already exists/i.test(err.message)) throw err;
      const found = await this.openFor(t, mr.head, mr.base).catch(() => undefined);
      if (found === undefined) throw err;
      return found;
    }
  }

  /** The open merge request from `head` into `base`, if there is one. */
  private async openFor(t: MrTarget, head: string, base: string) {
    const query = `merge_requests?state=opened&source_branch=${encodeURIComponent(head)}&target_branch=${encodeURIComponent(base)}`;
    let list: unknown;
    if (t.oauth === true) {
      list = await this.api.call(t, "GET", query);
    } else {
      const out = await this.glab(t, ["api", `projects/${encodeURIComponent(t.slug)}/${query}`]);
      list = JSON.parse(out);
    }
    const first = Array.isArray(list) ? (list[0] as { iid?: unknown; web_url?: unknown } | undefined) : undefined;
    if (first === undefined || typeof first.iid !== "number" || typeof first.web_url !== "string") return undefined;
    return { url: first.web_url, number: first.iid };
  }

  private async create(t: MrTarget, mr: { head: string; base: string; title: string; body: string }) {
    if (t.oauth === true) return this.api.open(t, mr);
    // The description goes in on stdin: `--description -` would open an editor, and a long one
    // does not belong on the command line.
    const out = await this.glab(
      t,
      [
        "mr",
        "create",
        "--repo",
        t.slug,
        "--source-branch",
        mr.head,
        "--target-branch",
        mr.base,
        "--title",
        mr.title,
        "--description-file",
        "-",
        "--yes",
      ],
      mr.body,
    );
    const url = out
      .split("\n")
      .reverse()
      .find((l) => /\/merge_requests\/\d+/.test(l))
      ?.trim();
    const number = url === undefined ? undefined : Number(/\/merge_requests\/(\d+)/.exec(url)?.[1]);
    if (url === undefined || number === undefined || Number.isNaN(number)) {
      throw new MrHostError("glab created a merge request but did not print its address.");
    }
    return { url: url.replace(/^.*?(https?:\/\/\S+).*$/, "$1"), number };
  }

  async updateDescription(t: MrTarget, number: number, mr: { title: string; body: string }) {
    if (t.oauth === true) return this.api.updateDescription(t, number, mr.body);
    await this.glab(
      t,
      ["mr", "update", String(number), "--repo", t.slug, "--description-file", "-"],
      mr.body,
    );
  }

  async status(t: MrTarget, number: number): Promise<MrStatus> {
    let data: MrData;
    if (t.oauth === true) {
      data = (await this.api.call(t, "GET", `merge_requests/${number}`)) as MrData;
    } else {
      const out = await this.glab(t, ["mr", "view", String(number), "--repo", t.slug, "--output", "json"]);
      try {
        data = JSON.parse(out) as MrData;
      } catch {
        throw new MrHostError("glab answered with something that is not JSON.");
      }
    }
    const pipeline = data.head_pipeline ?? data.pipeline;
    const state = stateOf(data.state);
    const review =
      state === "open"
        ? await this.approvals(t, number)
            .then((a) => gitlabReview(a, data))
            .catch(() => undefined)
        : undefined;
    return { state, ci: ciOf(pipeline?.status), url: data.web_url ?? "", ...(review ? { review } : {}) };
  }

  /** The approvals of the merge request: a GET that answers 304 while nothing changed. */
  private async approvals(t: MrTarget, number: number): Promise<unknown> {
    if (t.oauth === true) return this.api.call(t, "GET", `merge_requests/${number}/approvals`);
    const path = `projects/${encodeURIComponent(t.slug)}/merge_requests/${number}/approvals`;
    const key = `${t.hostName ?? ""}|${path}`;
    const known = this.etags.get(key);
    const args = ["api", "-i"];
    if (known !== undefined) args.push("-H", `If-None-Match: ${known.etag}`);
    args.push(path);
    const res = await this.run(t, args);
    const http = splitHttp(res.stdout);
    if (http.status === 304 && known !== undefined) return known.value;
    if (res.code !== 0 || http.status < 200 || http.status >= 300) {
      throw new MrHostError(
        `glab api failed: ${scrub(firstLines([res.stderr, res.stdout].filter((s) => s.trim() !== "").join("\n")), t.token)}`,
      );
    }
    const value: unknown = JSON.parse(http.body);
    this.etags.set(key, http.etag, value);
    return value;
  }

  async merge(t: MrTarget, number: number) {
    // The API merges now unless asked to wait for the pipeline: majhi decides when to merge.
    if (t.oauth === true) {
      await this.api.call(t, "PUT", `merge_requests/${number}/merge`, {});
      return;
    }
    // glab turns on auto-merge by default while a pipeline runs. majhi decides when to merge, so it
    // asks for the merge now.
    await this.glab(t, ["mr", "merge", String(number), "--repo", t.slug, "--yes", "--auto-merge=false"]);
  }

  private run(t: MrTarget, args: string[], input?: string) {
    const env: Record<string, string> = { GLAB_NO_PROMPT: "1", NO_COLOR: "1" };
    if (t.token !== undefined) env.GITLAB_TOKEN = t.token;
    // glab sends a GITLAB_TOKEN as a personal access token unless told; a signed-in token then gets 401.
    if (t.token !== undefined && t.oauth === true) env.GLAB_IS_OAUTH2 = "true";
    if (t.hostName !== undefined && t.hostName !== "gitlab.com") env.GITLAB_HOST = t.hostName;
    return this.exec(this.bin, args, { env, input });
  }

  private async glab(t: MrTarget, args: string[], input?: string): Promise<string> {
    const res = await this.run(t, args, input);
    if (res.code !== 0) {
      throw new MrHostError(
        `glab ${args.slice(0, 2).join(" ")} failed: ${scrub(glabReason([res.stderr, res.stdout].join("\n")), t.token)}`,
      );
    }
    return res.stdout;
  }
}

/** The fields of a merge request majhi reads, as GitLab's API and `glab mr view --output json` give them. */
interface MrData {
  state?: string;
  web_url?: string;
  head_pipeline?: { status?: string } | null;
  pipeline?: { status?: string } | null;
  reviewers?: { username?: string }[];
  blocking_discussions_resolved?: boolean | null;
}

/** GitLab's REST API with a bearer token: a signed-in (OAuth) token and a personal access token both work. */
export class GitLabApi {
  constructor(private readonly fetcher: typeof fetch) {}

  async open(t: MrTarget, mr: { head: string; base: string; title: string; body: string }) {
    const made = (await this.call(t, "POST", "merge_requests", {
      source_branch: mr.head,
      target_branch: mr.base,
      title: mr.title,
      description: mr.body,
    })) as { web_url?: string; iid?: number };
    if (typeof made.web_url !== "string" || typeof made.iid !== "number") {
      throw new MrHostError("GitLab created a merge request but did not say its address.");
    }
    return { url: made.web_url, number: made.iid };
  }

  async updateDescription(t: MrTarget, number: number, body: string) {
    await this.call(t, "PUT", `merge_requests/${number}`, { description: body });
  }

  /** One call on the project's API (`projects/<slug>/<path>`). GitLab's own message when it refuses. */
  async call(t: MrTarget, method: string, path: string, body?: unknown): Promise<unknown> {
    const host = t.hostName ?? "gitlab.com";
    const url = `https://${host}/api/v4/projects/${encodeURIComponent(t.slug)}/${path}`;
    let res: Response;
    try {
      res = await this.fetcher(url, {
        method,
        headers: {
          ...(t.token === undefined ? {} : { authorization: `Bearer ${t.token}` }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          accept: "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new MrHostError(`Could not reach ${host}: ${scrub(errorText(err), t.token)}`);
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text === "" ? {} : JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const said = (json as { message?: unknown; error?: unknown } | undefined) ?? {};
      const message = said.message ?? said.error ?? text.slice(0, 300);
      throw new MrHostError(
        `GitLab answered ${res.status}: ${scrub(
          typeof message === "string"
            ? message
            : Array.isArray(message)
              ? message.map(String).join(" ")
              : JSON.stringify(message),
          t.token,
        )}`,
      );
    }
    if (json === undefined) throw new MrHostError("GitLab answered with something that is not JSON.");
    return json;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * What GitLab said, from glab's output: without glab's own note about a recovery file and `--recover` (majhi
 * retries for the owner), its `ERROR` label and blank lines, which came first and hid the reason.
 */
export function glabReason(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !/^ERROR$/i.test(l) && !/^glab\s*:?$/i.test(l))
    .map((l) => l.replace(/\s*Created recovery file:.*$/i, "").replace(/\s*Run the command again with.*$/i, ""))
    .filter((l) => l !== "" && !/^Failed to create merge request\.?$/i.test(l));
  const text = lines.join(" ").slice(0, 600);
  return text === "" ? firstLines(output) : text;
}

/**
 * GitLab's approvals answer and the merge request itself: approved as the host counts it, the
 * approvals still missing, reviewers asked who have not approved, and an unresolved blocking
 * discussion as changes requested.
 */
export function gitlabReview(
  approvals: unknown,
  mr: { reviewers?: { username?: string }[]; blocking_discussions_resolved?: boolean | null },
): MrReview {
  const a = approvals as {
    approved?: boolean;
    approvals_left?: number;
    approved_by?: { user?: { username?: string } }[];
  };
  const by = (a.approved_by ?? []).map((x) => x.user?.username).filter((n): n is string => n !== undefined);
  const pending = (mr.reviewers ?? [])
    .map((r) => r.username)
    .filter((n): n is string => n !== undefined && !by.includes(n));
  return {
    approved: a.approved === true,
    approvals: (a.approved_by ?? []).length,
    ...(typeof a.approvals_left === "number" ? { approvalsNeeded: a.approvals_left } : {}),
    changesRequested: mr.blocking_discussions_resolved === false,
    pending,
  };
}

function stateOf(state: string | undefined): MrState {
  if (state === "merged") return "merged";
  if (state === "closed") return "closed";
  return "open";
}

/** GitLab's pipeline status as one CI state. No pipeline is `none`. */
export function ciOf(status: string | null | undefined): CiState {
  if (status === undefined || status === null || status === "") return "none";
  if (status === "success") return "passing";
  if (status === "skipped") return "none";
  if (status === "failed" || status === "canceled" || status === "canceling") return "failing";
  return "pending";
}
