import { describe, expect, it } from "vitest";
import { GitLabHost } from "./gitlab.ts";
import type { MrTarget } from "./types.ts";

const target: MrTarget = { host: "gitlab", slug: "acme/api", token: "tok-123", oauth: true };

function fakeFetch(answer: { status: number; body: unknown }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  }) as typeof fetch;
  return { fn, calls };
}

const noGlab = async () => {
  throw new Error("glab must not run for a signed-in token");
};

describe("GitLab with a signed-in (OAuth) token", () => {
  it("opens the merge request through GitLab's API, never glab", async () => {
    const net = fakeFetch({ status: 201, body: { iid: 7, web_url: "https://gitlab.com/acme/api/-/merge_requests/7" } });
    const host = new GitLabHost(noGlab, "glab", net.fn);
    const made = await host.open(target, { head: "feat/x", base: "main", title: "Add x", body: "Why" });
    expect(made).toEqual({ url: "https://gitlab.com/acme/api/-/merge_requests/7", number: 7 });
    expect(net.calls[0]?.url).toBe("https://gitlab.com/api/v4/projects/acme%2Fapi/merge_requests");
    expect(net.calls[0]?.init.method).toBe("POST");
    expect((net.calls[0]?.init.headers as Record<string, string>).authorization).toBe("Bearer tok-123");
    expect(JSON.parse(String(net.calls[0]?.init.body))).toEqual({
      source_branch: "feat/x",
      target_branch: "main",
      title: "Add x",
      description: "Why",
    });
  });

  it("shows GitLab's own reason when it refuses, without the token", async () => {
    const net = fakeFetch({
      status: 409,
      body: { message: ["Another open merge request already exists for this source branch: !3 tok-123"] },
    });
    const host = new GitLabHost(noGlab, "glab", net.fn);
    const err = await host.open(target, { head: "feat/x", base: "main", title: "t", body: "b" }).catch((e: Error) => e);
    expect(String(err)).toContain("GitLab answered 409");
    expect(String(err)).toContain("Another open merge request already exists");
    expect(String(err)).not.toContain("tok-123");
  });

  it("takes over the open merge request an earlier try already made for the branch", async () => {
    const calls: string[] = [];
    const fn = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push(`${init?.method} ${String(url)}`);
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ message: ["Another open merge request already exists for this source branch: !49"] }), { status: 409 });
      }
      return new Response(JSON.stringify([{ iid: 49, web_url: "https://gitlab.com/acme/api/-/merge_requests/49" }]), { status: 200 });
    }) as typeof fetch;
    const host = new GitLabHost(noGlab, "glab", fn);
    const made = await host.open(target, { head: "feat/x", base: "main", title: "t", body: "b" });
    expect(made).toEqual({ url: "https://gitlab.com/acme/api/-/merge_requests/49", number: 49 });
    expect(calls[1]).toBe(
      "GET https://gitlab.com/api/v4/projects/acme%2Fapi/merge_requests?state=opened&source_branch=feat%2Fx&target_branch=main",
    );
  });

  it("reads the state and pipeline of a merge request through the API", async () => {
    const net = fakeFetch({
      status: 200,
      body: { state: "merged", web_url: "https://gitlab.com/acme/api/-/merge_requests/7", head_pipeline: { status: "success" } },
    });
    const host = new GitLabHost(noGlab, "glab", net.fn);
    const s = await host.status(target, 7);
    expect(s).toMatchObject({ state: "merged", ci: "passing" });
  });
});
