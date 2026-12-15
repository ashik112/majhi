import { git } from "./fixtures.ts";

/**
 * Bitbucket Cloud's pull request API, answered from a real bare repository: what a pull request shows (its
 * head, whether it conflicts) and what a merge does are git's own answers, never a test's guess. Only the
 * workspace's token signs in, sent the way majhi sends it (`Bearer`); anything else gets 401. Reviews and
 * build statuses are what the test sets, as people and pipelines would.
 */

interface Pr {
  id: number;
  title: string;
  description: string;
  source: string;
  destination: string;
  state: "OPEN" | "MERGED" | "DECLINED";
  approvedBy: string[];
  build: "SUCCESSFUL" | "FAILED" | "INPROGRESS" | undefined;
}

export interface FakeBitbucket {
  fetch: typeof fetch;
  /** The pull request with this number, or undefined. */
  pr(id: number): Pr | undefined;
  /** Every pull request, in the order they were opened. */
  prs(): Pr[];
  approve(id: number, who: string): void;
  build(id: number, state: Pr["build"]): void;
  /** Requests that were refused for their sign-in. */
  refused: number;
}

/** `slug` is `workspace/repo`; `bare` is the repository the remote URL leads to. */
export function fakeBitbucket(opts: { slug: string; bare: string; token: string }): FakeBitbucket {
  const prs = new Map<number, Pr>();
  const state = { refused: 0 };
  const html = (id: number) => `https://bitbucket.org/${opts.slug}/pull-requests/${id}`;
  const tip = (branch: string) =>
    git(opts.bare, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).catch(() => "");

  /** git's merge of the source into the destination: the tree, or the files that conflict. */
  async function mergeTree(pr: Pr): Promise<{ tree: string } | { conflicts: string[] }> {
    try {
      const out = await git(opts.bare, "merge-tree", "--write-tree", "--name-only", pr.destination, pr.source);
      return { tree: out.split("\n")[0] ?? "" };
    } catch (err) {
      // Exit 1: the first line is the tree, then the conflicting files, then the messages after a blank line.
      const stdout = String((err as { stdout?: string }).stdout ?? "");
      const [files = ""] = stdout.split("\n\n");
      return { conflicts: files.split("\n").slice(1).filter((f) => f !== "") };
    }
  }

  async function view(pr: Pr): Promise<Record<string, unknown>> {
    return {
      id: pr.id,
      title: pr.title,
      description: pr.description,
      state: pr.state,
      source: { branch: { name: pr.source }, commit: { hash: await tip(pr.source) } },
      destination: { branch: { name: pr.destination } },
      links: { html: { href: html(pr.id) } },
      participants: pr.approvedBy.map((name) => ({
        role: "REVIEWER",
        approved: true,
        state: "approved",
        user: { display_name: name },
      })),
      updated_on: new Date().toISOString(),
    };
  }

  async function answer(method: string, path: string, body: unknown): Promise<[number, unknown]> {
    if (method === "GET" && path === "/2.0/user") return [200, { account_id: "majhi" }];
    // Any repository path: a local remote's slug is its folder, which differs by machine.
    const route = /^\/2\.0\/repositories\/.+?\/pullrequests(.*)$/.exec(path);
    if (route === null) return [404, { error: { message: `No route ${path}` } }];
    const rest = (route[1] ?? "").split("?")[0] ?? "";
    const input = (body ?? {}) as Record<string, unknown>;
    if (method === "POST" && rest === "") {
      const source = (input.source as { branch?: { name?: string } } | undefined)?.branch?.name ?? "";
      const destination = (input.destination as { branch?: { name?: string } } | undefined)?.branch?.name ?? "";
      if ((await tip(source)) === "") return [400, { error: { message: `There is no branch ${source}.` } }];
      if ([...prs.values()].some((p) => p.state === "OPEN" && p.source === source && p.destination === destination)) {
        return [400, { error: { message: "There is already an open pull request for this branch." } }];
      }
      const pr: Pr = {
        id: prs.size + 1,
        title: String(input.title ?? ""),
        description: String(input.description ?? ""),
        source,
        destination,
        state: "OPEN",
        approvedBy: [],
        build: undefined,
      };
      prs.set(pr.id, pr);
      return [201, await view(pr)];
    }
    const match = /^\/(\d+)(\/[a-z]+)?$/.exec(rest);
    const pr = match === null ? undefined : prs.get(Number(match[1]));
    if (pr === undefined) return [404, { error: { message: "No such pull request." } }];
    const sub = match?.[2] ?? "";
    if (method === "GET" && sub === "") return [200, await view(pr)];
    if (method === "PUT" && sub === "") {
      pr.title = String(input.title ?? pr.title);
      pr.description = String(input.description ?? pr.description);
      return [200, await view(pr)];
    }
    if (method === "GET" && sub === "/statuses") {
      return [200, { values: pr.build === undefined ? [] : [{ state: pr.build }] }];
    }
    if (method === "GET" && sub === "/diffstat") {
      const merged = await mergeTree(pr);
      const values =
        "conflicts" in merged
          ? merged.conflicts.map((f) => ({ status: "merge conflict", new: { path: f } }))
          : [{ status: "modified" }];
      return [200, { values }];
    }
    if (method === "GET" && sub === "/comments") return [200, { values: [] }];
    if (method === "POST" && sub === "/merge") {
      if (pr.state !== "OPEN") return [400, { error: { message: "The pull request is not open." } }];
      const merged = await mergeTree(pr);
      if ("conflicts" in merged) return [400, { error: { message: "The pull request has conflicts." } }];
      const into = await tip(pr.destination);
      const from = await tip(pr.source);
      const commit = await git(
        opts.bare,
        "commit-tree",
        merged.tree,
        "-p",
        into,
        "-p",
        from,
        "-m",
        `Merged in ${pr.source} (pull request #${pr.id})`,
      );
      await git(opts.bare, "update-ref", `refs/heads/${pr.destination}`, commit, into);
      pr.state = "MERGED";
      return [200, await view(pr)];
    }
    return [405, { error: { message: `${method} ${path} is not supported here.` } }];
  }

  const fake: FakeBitbucket = {
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const target = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
      const headers = new Headers(init?.headers);
      if (headers.get("authorization") !== `Bearer ${opts.token}`) {
        state.refused += 1;
        return new Response(JSON.stringify({ error: { message: "Unauthorized" } }), { status: 401 });
      }
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
      const [status, out] = await answer(init?.method ?? "GET", target.pathname + target.search, body);
      return new Response(JSON.stringify(out), { status, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
    pr: (id) => prs.get(id),
    prs: () => [...prs.values()],
    approve(id, who) {
      prs.get(id)?.approvedBy.push(who);
    },
    build(id, s) {
      const pr = prs.get(id);
      if (pr !== undefined) pr.build = s;
    },
    get refused() {
      return state.refused;
    },
  };
  return fake;
}
