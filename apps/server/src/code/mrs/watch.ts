import type { MrComment, RepoMr } from "@majhi/shared";
import type { MrStatus } from "./hosts/types.ts";

/**
 * What an open merge request shows, kept between reads (5.5a). Pure: the service reads the host, asks here what
 * to store and what to say, and stores it.
 */

/** The stored merge request after a read: the host's answer, with what majhi keeps itself (seen, closed, quiet). */
export function watchNext(was: RepoMr, status: MrStatus, now: string): RepoMr {
  const next: RepoMr = {
    url: status.url || was.url,
    number: was.number,
    state: status.state,
    ci: status.ci,
    ...(status.review === undefined ? {} : { review: status.review }),
    ...(status.mergeable === undefined ? {} : { mergeable: status.mergeable }),
    ...((status.head ?? was.head) === undefined ? {} : { head: status.head ?? was.head }),
    ...((status.activityAt ?? was.activityAt) === undefined ? {} : { activityAt: status.activityAt ?? was.activityAt }),
    ...(was.comments === undefined ? {} : { comments: was.comments }),
    ...(was.commentsSeenAt === undefined ? {} : { commentsSeenAt: was.commentsSeenAt }),
    ...(was.quietUntil === undefined ? {} : { quietUntil: was.quietUntil }),
  };
  // Closed: when majhi first saw it closed. Reopened or merged: no longer closed.
  if (status.state === "closed") next.closedAt = was.state === "closed" && was.closedAt !== undefined ? was.closedAt : now;
  return next;
}

/** The newest comment majhi has, or the time comments were last seen: the next read starts after it. */
export function latestCommentAt(mr: RepoMr): string | undefined {
  const times = [...(mr.comments ?? []).map((c) => c.at), ...(mr.commentsSeenAt === undefined ? [] : [mr.commentsSeenAt])];
  if (times.length === 0) return undefined;
  return times.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b));
}

/** Unseen comments with the fresh ones, each once, oldest first, at most the newest 50. */
export function mergeComments(known: readonly MrComment[], fresh: readonly MrComment[]): MrComment[] {
  const seen = new Set(known.map(key));
  const all = [...known, ...fresh.filter((c) => !seen.has(key(c)))];
  return all.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-50);
}

function key(c: MrComment): string {
  return `${c.at}|${c.author}|${c.body}`;
}

/** One room line for each change worth saying, once: merged, closed, reopened, checks failed, conflicts. */
export function watchLines(
  project: string,
  was: RepoMr,
  next: RepoMr,
): { text: string; level: "info" | "error" }[] {
  const out: { text: string; level: "info" | "error" }[] = [];
  const n = `!${next.number}`;
  if (next.state === "merged" && was.state !== "merged") out.push({ text: `${project}: ${n} was merged.`, level: "info" });
  if (next.state === "closed" && was.state !== "closed")
    out.push({ text: `${project}: ${n} was closed without merging. It waits in Needs you.`, level: "error" });
  if (next.state === "open" && was.state === "closed")
    out.push({ text: `${project}: ${n} was reopened. The task waits on it again.`, level: "info" });
  if (next.state === "open" && next.ci === "failing" && was.ci !== "failing")
    out.push({ text: `${project}: the pipeline of ${n} failed. Fix with agent waits in Needs you.`, level: "error" });
  if (next.state === "open" && next.ci === "passing" && was.ci !== "passing")
    out.push({ text: `${project}: the pipeline of ${n} passed.`, level: "info" });
  const blocked = (m: RepoMr) => m.mergeable === "conflicts" || m.mergeable === "behind";
  if (next.state === "open" && blocked(next) && !blocked(was))
    out.push({
      text: `${project}: ${n} ${next.mergeable === "conflicts" ? "conflicts with" : "is behind"} its base. Update with agent waits in Needs you.`,
      level: "error",
    });
  if (next.state === "open" && next.review?.changesRequested === true && was.review?.changesRequested !== true)
    out.push({ text: `${project}: changes were requested on ${n}.`, level: "error" });
  if (next.state === "open" && next.review?.approved === true && was.review?.approved !== true)
    out.push({ text: `${project}: ${n} was approved.`, level: "info" });
  return out;
}
