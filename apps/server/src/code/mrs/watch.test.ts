import { mrStanding, type RepoMr, type Task, type TaskRepo } from "@majhi/shared";
import { describe, expect, it } from "vitest";
import { mrWatchDecisions } from "./decisions.ts";
import { bitbucketComments, bitbucketMergeable } from "./hosts/bitbucket.ts";
import { githubComments, githubMergeable } from "./hosts/github.ts";
import { gitlabComments, gitlabMergeable } from "./hosts/gitlab.ts";
import { mergeComments, watchLines, watchNext } from "./watch.ts";

const NOW = new Date("2026-12-20T12:00:00Z");
const mr = (over: Partial<RepoMr> = {}): RepoMr => ({
  url: "https://gitlab.com/acme/api/-/merge_requests/7",
  number: 7,
  state: "open",
  ci: "pending",
  activityAt: "2026-12-19T12:00:00Z",
  ...over,
});
const repo = (m: RepoMr | undefined): TaskRepo =>
  ({ project: "acme-api", source: "/src", base: "main", branch: "feat/x", createdBranch: true, mr: m, pushedAt: "2026-12-18T12:00:00Z" }) as TaskRepo;
const task = (m: RepoMr | undefined, over: Partial<Task> = {}) =>
  ({ id: "ACME-1", title: "Fix login", status: "mr", repos: [repo(m)], team: ["lead"], updatedAt: "2026-12-18T12:00:00Z", ...over }) as Task;
const cards = (t: Task, ownerMerges = true) =>
  mrWatchDecisions([t], { now: NOW, staleDays: 7, ownerMerges: () => ownerMerges }).map((d) => d.id);

describe("what the hosts say, read the same on GitLab, GitHub and Bitbucket", () => {
  it("reads conflicts and a branch that must take in its base", () => {
    expect(gitlabMergeable({ detailed_merge_status: "conflict" })).toBe("conflicts");
    expect(gitlabMergeable({ detailed_merge_status: "need_rebase" })).toBe("behind");
    expect(gitlabMergeable({ detailed_merge_status: "not_approved" })).toBe("yes");
    expect(gitlabMergeable({ detailed_merge_status: "checking" })).toBe("unknown");
    expect(githubMergeable("CONFLICTING", "DIRTY")).toBe("conflicts");
    expect(githubMergeable("MERGEABLE", "BEHIND")).toBe("behind");
    expect(githubMergeable("MERGEABLE", "CLEAN")).toBe("yes");
    expect(bitbucketMergeable({ values: [{ status: "merge conflict" }] })).toBe("conflicts");
    expect(bitbucketMergeable({ values: [{ status: "modified" }] })).toBe("yes");
  });

  it("keeps people's comments, not the host's own lines, bots, or the account majhi uses", () => {
    expect(
      gitlabComments(
        [
          { body: "added 1 commit", system: true, created_at: "2026-12-19T10:00:00Z", author: { username: "ana" } },
          { body: "Please rename this", system: false, created_at: "2026-12-19T11:00:00Z", author: { username: "ana", name: "Ana" }, position: { new_path: "src/a.ts" } },
          { body: "mine", system: false, created_at: "2026-12-19T12:00:00Z", author: { username: "owner" } },
        ],
        "owner",
      ),
    ).toEqual([{ author: "Ana", body: "Please rename this", at: "2026-12-19T11:00:00Z", path: "src/a.ts" }]);
    expect(
      githubComments(
        [{ user: { login: "ana" }, body: "Looks good", created_at: "2026-12-19T11:00:00Z" }],
        [{ user: { login: "ci-bot", type: "Bot" }, body: "coverage", created_at: "2026-12-19T11:00:00Z" }],
        [{ user: { login: "bo" }, body: "", submitted_at: "2026-12-19T11:00:00Z" }],
        "owner",
      ).map((c) => c.author),
    ).toEqual(["ana"]);
    expect(
      bitbucketComments(
        [
          { content: { raw: "Fix the test" }, created_on: "2026-12-19T11:00:00Z", user: { display_name: "Ana", account_id: "a1" } },
          { content: { raw: "gone" }, deleted: true, created_on: "2026-12-19T11:00:00Z", user: { account_id: "a2" } },
          { content: { raw: "mine" }, created_on: "2026-12-19T11:00:00Z", user: { account_id: "me" } },
        ],
        "me",
      ).map((c) => c.body),
    ).toEqual(["Fix the test"]);
  });
});

describe("what majhi keeps and says between reads", () => {
  it("notes when it was closed, forgets it on a reopen, and says each change once", () => {
    const closed = watchNext(mr(), { state: "closed", ci: "none", url: "" }, NOW.toISOString());
    expect(closed.closedAt).toBe(NOW.toISOString());
    expect(watchLines("acme-api", mr(), closed).map((l) => l.text)).toEqual([
      "acme-api: !7 was closed without merging. It waits in Needs you.",
    ]);
    const reopened = watchNext(closed, { state: "open", ci: "pending", url: "" }, NOW.toISOString());
    expect(reopened.closedAt).toBeUndefined();
    expect(watchLines("acme-api", closed, reopened)[0]?.text).toContain("was reopened");
    const conflicted = watchNext(mr(), { state: "open", ci: "pending", url: "", mergeable: "conflicts" }, NOW.toISOString());
    expect(watchLines("acme-api", mr(), conflicted)[0]?.text).toContain("conflicts with its base");
    expect(watchLines("acme-api", conflicted, conflicted)).toEqual([]);
  });

  it("keeps each comment once", () => {
    const a = { author: "Ana", body: "x", at: "2026-12-19T11:00:00Z" };
    const b = { author: "Bo", body: "y", at: "2026-12-19T12:00:00Z" };
    expect(mergeComments([a], [a, b])).toEqual([a, b]);
  });
});

describe("the one line of a task waiting on its merge requests", () => {
  const line = (...mrs: RepoMr[]) =>
    mrStanding(mrs.map((m, i) => ({ project: `p${i}`, mr: m })));
  it("says the most urgent thing first, and what the host still needs otherwise", () => {
    expect(line(mr({ ci: "pending" }), mr({ number: 8, ci: "failing" }))).toEqual({ text: "Pipeline failed on p1 !8", needs: true });
    expect(line(mr({ mergeable: "conflicts", state: "closed" }))).toEqual({ text: "!7 was closed without merging", needs: true });
    expect(line(mr({ ci: "pending" }))).toEqual({ text: "Pipeline running on !7", needs: false });
    expect(line(mr({ ci: "passing", review: { approved: false, approvals: 0, changesRequested: false, pending: ["ana"] } }))).toEqual({
      text: "!7 waits for ana's approval",
      needs: false,
    });
    expect(line(mr({ ci: "passing" }))).toEqual({ text: "!7 is ready to merge", needs: false });
    expect(line(mr({ state: "merged" }))).toBeUndefined();
  });
});

describe("the cards of a task waiting on its merge request", () => {
  it("asks about a failed pipeline, conflicts and comments, each once", () => {
    expect(cards(task(mr({ ci: "failing" })))).toEqual(["mrci:ACME-1"]);
    expect(cards(task(mr({ mergeable: "conflicts" })))).toEqual(["mrw:update:ACME-1"]);
    expect(cards(task(mr({ comments: [{ author: "Ana", body: "x", at: "2026-12-19T11:00:00Z" }] })))).toEqual([
      "mrw:comments:ACME-1",
    ]);
    expect(cards(task(mr({ review: { approved: false, approvals: 0, changesRequested: true, pending: [] } })))).toEqual([
      "mrw:comments:ACME-1",
    ]);
  });

  it("offers Merge when it is green and approved, only where the owner merges", () => {
    const green = task(mr({ ci: "passing", mergeable: "yes", review: { approved: true, approvals: 1, changesRequested: false, pending: [] } }));
    expect(cards(green)).toEqual(["mrw:merge:ACME-1"]);
    expect(cards(green, false)).toEqual([]);
    const waiting = task(mr({ ci: "passing", mergeable: "yes", review: { approved: false, approvals: 0, approvalsNeeded: 1, changesRequested: false, pending: ["ana"] } }));
    expect(cards(waiting)).toEqual([]);
  });

  it("asks only Back to work or Mark done once it was closed", () => {
    expect(cards(task(mr({ state: "closed", ci: "failing", mergeable: "conflicts" })))).toEqual(["mrw:closed:ACME-1"]);
  });

  it("asks after a quiet week, and not again until Keep waiting runs out", () => {
    const quiet = mr({ activityAt: "2026-12-10T12:00:00Z" });
    const old = { updatedAt: "2026-12-10T12:00:00Z" };
    const t = task(quiet, old);
    t.repos[0] = { ...repo(quiet), pushedAt: "2026-12-09T12:00:00Z" } as TaskRepo;
    expect(cards(t)).toEqual(["mrw:quiet:ACME-1"]);
    const snoozed = task(mr({ activityAt: "2026-12-10T12:00:00Z", quietUntil: "2026-12-25T00:00:00Z" }), old);
    snoozed.repos[0] = { ...repo(snoozed.repos[0]?.mr), pushedAt: "2026-12-09T12:00:00Z" } as TaskRepo;
    expect(cards(snoozed)).toEqual([]);
  });

  it("asks nothing of a task that is not waiting on its merge request", () => {
    expect(cards(task(mr({ ci: "failing" }), { status: "review" }))).toEqual([]);
  });
});
