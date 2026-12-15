import { TASK_TRAILER } from "@majhi/shared";
import { git, gitOk } from "./git.ts";

/**
 * What leaves majhi in git carries no majhi bookkeeping. A task branch collects `wip(<task>):
 * checkpoint N` commits and `Majhi-Task` trailers while agents work. Before the branch is pushed,
 * or merged into its base here, the branch's own commits not yet published are made clean: each run
 * of commits between merges is collapsed into one commit when it holds a checkpoint, else rewritten
 * with the trailer removed. A merge commit stays a merge with all its parents, so a base merged into
 * the branch is still merged on the remote. Only the branch's own line (first parents) is rewritten:
 * commits that came in through a merge, and those the remote has, are never touched, so there is
 * never a force push.
 */

export interface Person {
  name: string;
  email: string;
}

export interface OutgoingRequest {
  /** The project's checkout. Its git folder is shared with the task's worktree. */
  source: string;
  branch: string;
  /** The base branch: the fork point is where the branch left it. */
  base: string;
  /** The commit a stacked branch sits on. The range starts there, not at the base. */
  stackCommit?: string | undefined;
  /** The commit the task branch was made from (often `origin/<base>`, newer than the local base). */
  startCommit?: string | undefined;
  /**
   * The remote-tracking ref of the branch when the branch was pushed before, else undefined. The
   * range starts at that tip, and a pushed branch whose ref is gone or has diverged is left alone.
   */
  published?: { ref: string } | undefined;
  taskId: string;
  /** The subject of the one commit that replaces a branch with checkpoints. */
  subject: string;
  /** Author and committer of that commit. */
  identity: Person;
}

export type OutgoingResult =
  | { changed: false }
  | { changed: true; how: "collapsed" | "stripped"; from: string; to: string };

/** The subject `wip(<task>): checkpoint N` that `commitCheckpoint` writes. */
export function isCheckpointSubject(subject: string, taskId: string): boolean {
  const prefix = `wip(${taskId}): checkpoint `;
  if (!subject.startsWith(prefix)) return false;
  const n = subject.slice(prefix.length);
  return n !== "" && Number.isInteger(Number(n));
}

/** The message without its `Majhi-Task` trailer lines. */
export function withoutTaskTrailer(message: string): string {
  const kept = message.split("\n").filter((line) => !line.startsWith(`${TASK_TRAILER}:`));
  return `${kept.join("\n").trimEnd()}\n`;
}

interface CommitRow {
  hash: string;
  tree: string;
  parents: string[];
  message: string;
  author: { name: string; email: string; date: string };
  committer: { name: string; email: string; date: string };
}

const FIELD = "\u001f";
const RECORD = "\u001e";

/** The branch's own commits in `base..tip`, oldest first: its first-parent line, not what a merge brought in. */
async function rows(source: string, base: string, tip: string): Promise<CommitRow[]> {
  const format = ["%H", "%T", "%P", "%an", "%ae", "%ad", "%cn", "%ce", "%cd", "%B"].join(FIELD);
  const out = await git(source, [
    "log",
    "--first-parent",
    "--reverse",
    "--date=raw",
    `--format=${format}${RECORD}`,
    `${base}..${tip}`,
  ]);
  return out
    .split(RECORD)
    .map((r) => r.replace(/^\n/, ""))
    .filter((r) => r.trim() !== "")
    .map((record) => {
      const [
        hash = "",
        tree = "",
        parents = "",
        an = "",
        ae = "",
        ad = "",
        cn = "",
        ce = "",
        cd = "",
        ...body
      ] = record.split(FIELD);
      return {
        hash,
        tree,
        parents: parents.split(" ").filter((p) => p !== ""),
        message: body.join(FIELD),
        author: { name: an, email: ae, date: ad },
        committer: { name: cn, email: ce, date: cd },
      };
    });
}

/** Where the unpublished commits start, or undefined when the branch must be left as it is. */
async function rangeBase(req: OutgoingRequest, tip: string): Promise<string | undefined> {
  if (req.published !== undefined) {
    const sha = await git(req.source, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${req.published.ref}^{commit}`,
    ]).then(
      (s) => s.trim(),
      () => undefined,
    );
    if (sha === undefined || !(await gitOk(req.source, ["merge-base", "--is-ancestor", sha, tip])))
      return undefined;
    return sha;
  }
  // The fork point is the newest of what the branch was made from: its stack, its start commit, and
  // where it left the base, locally or on any remote. The local base is often behind the remote one,
  // and a range from it would take other people's published commits as the task's.
  const remoteBases = (
    await git(req.source, ["for-each-ref", "--format=%(refname)", "refs/remotes"]).catch(() => "")
  )
    .split("\n")
    .filter((r) => r !== "" && r.split("/").slice(3).join("/") === req.base);
  const candidates: string[] = [];
  for (const c of [req.stackCommit, req.startCommit]) {
    if (c !== undefined && (await gitOk(req.source, ["merge-base", "--is-ancestor", c, tip])))
      candidates.push(c);
  }
  for (const b of [req.base, ...remoteBases]) {
    const fork = (await git(req.source, ["merge-base", tip, b]).catch(() => "")).trim();
    if (fork !== "") candidates.push(fork);
  }
  let best: { sha: string; ahead: number } | undefined;
  for (const sha of candidates) {
    const ahead = Number((await git(req.source, ["rev-list", "--count", `${sha}..${tip}`])).trim());
    if (best === undefined || ahead < best.ahead) best = { sha, ahead };
  }
  if (best === undefined) return undefined;
  // Never rewrite a commit that is already on a remote or on the local base: those belong to others.
  // Only the branch's own line is rewritten, so only it is counted: a merged base's commits are on a
  // remote and stay as they are.
  const all = await git(req.source, ["rev-list", "--first-parent", "--count", `${best.sha}..${tip}`]);
  const own = await git(req.source, [
    "rev-list",
    "--first-parent",
    "--count",
    tip,
    `^${best.sha}`,
    "--not",
    "--remotes",
    `refs/heads/${req.base}`,
  ]).catch(() => "");
  return own.trim() === all.trim() ? best.sha : undefined;
}

async function commitTree(
  source: string,
  row: { tree: string; parents: readonly string[]; message: string },
  author: { name: string; email: string; date?: string },
  committer: { name: string; email: string; date?: string },
): Promise<string> {
  const e = {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: committer.name,
    GIT_COMMITTER_EMAIL: committer.email,
    ...(author.date === undefined ? {} : { GIT_AUTHOR_DATE: author.date }),
    ...(committer.date === undefined ? {} : { GIT_COMMITTER_DATE: committer.date }),
  };
  const out = await git(
    source,
    [
      "-c",
      "commit.gpgsign=false",
      "commit-tree",
      row.tree,
      ...row.parents.flatMap((p) => ["-p", p]),
      "-m",
      row.message,
    ],
    { env: e },
  );
  return out.trim();
}

/**
 * Makes the branch's unpublished commits clean and moves the branch ref to the result, only if it
 * still points where it did (`update-ref` with the old value). The tree never changes, so the
 * worktree and its index stay in step.
 */
export async function cleanOutgoing(req: OutgoingRequest): Promise<OutgoingResult> {
  const ref = `refs/heads/${req.branch}`;
  const tip = (await git(req.source, ["rev-parse", "--verify", ref])).trim();
  const base = await rangeBase(req, tip);
  if (base === undefined || base === tip) return { changed: false };
  const commits = await rows(req.source, base, tip);
  if (commits.length === 0) return { changed: false };
  const checkpoint = (c: CommitRow) => isCheckpointSubject(firstLine(c.message), req.taskId);
  const collapse = commits.some(checkpoint);
  const dirty = commits.some((c) => c.message.split("\n").some((l) => l.startsWith(`${TASK_TRAILER}:`)));
  if (!collapse && !dirty) return { changed: false };

  // Old commit -> its rewrite. A parent never rewritten (the base, a merged branch's commit) stays as it is.
  const rewritten = new Map<string, string>();
  const parentOf = (hash: string) => rewritten.get(hash) ?? hash;
  for (let i = 0; i < commits.length; ) {
    const c = commits[i] as CommitRow;
    if (c.parents.length > 1) {
      // A merge keeps every parent: the branch's own (rewritten) first, then what it merged, untouched.
      const [first = "", ...merged] = c.parents;
      rewritten.set(
        c.hash,
        await commitTree(
          req.source,
          { tree: c.tree, parents: [parentOf(first), ...merged], message: withoutTaskTrailer(c.message) },
          c.author,
          c.committer,
        ),
      );
      i++;
      continue;
    }
    let end = i;
    while (end < commits.length && (commits[end] as CommitRow).parents.length <= 1) end++;
    const run = commits.slice(i, end);
    const from = parentOf(run[0]?.parents[0] ?? base);
    if (run.some(checkpoint)) {
      const last = run.at(-1) as CommitRow;
      rewritten.set(
        last.hash,
        await commitTree(
          req.source,
          { tree: last.tree, parents: [from], message: `${req.subject}\n` },
          req.identity,
          req.identity,
        ),
      );
    } else {
      let parent = from;
      for (const r of run) {
        parent = await commitTree(
          req.source,
          { tree: r.tree, parents: [parent], message: withoutTaskTrailer(r.message) },
          r.author,
          r.committer,
        );
        rewritten.set(r.hash, parent);
      }
    }
    i = end;
  }
  const to = parentOf(tip);
  if (to === tip) return { changed: false };
  await git(req.source, ["update-ref", ref, to, tip]);
  return { changed: true, how: collapse ? "collapsed" : "stripped", from: tip, to };
}

function firstLine(message: string): string {
  return message.split("\n")[0] ?? "";
}

/** The remote-tracking ref of a branch (`refs/remotes/origin/<branch>`) when a remote has it, else undefined. */
export async function trackingRefOf(source: string, branch: string): Promise<string | undefined> {
  const out = await git(source, ["for-each-ref", "--format=%(refname)", "refs/remotes"]).catch(() => "");
  return out.split("\n").find((ref) => ref.split("/").slice(3).join("/") === branch);
}
