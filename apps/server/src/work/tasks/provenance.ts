import type { GateOrigin, StoredOrigin, TaskId } from "@majhi/shared";
import { PRIVATE } from "@majhi/shared";
import { UserError } from "../../platform/errors.ts";

/**
 * What a creator tells `TaskService.create` about where the new task came from. Every creator says,
 * so no task is made without an origin by accident:
 *  - `owner` and `captain`: made by hand or by the captain, with its reason.
 *  - `ref`: made from something that lives in a workspace (a finding, a watch, a schedule, a deploy). The
 *    workspace is the one the creator found the thing in; the task must be in the same one.
 *  - `child`: made under a parent (`input.parent`); its origin is that link, never stored twice.
 *  - `chat`: a chat has no origin and no type.
 *  - `in-chat`: made by an agent in a chat with the owner; the origin names that chat.
 */
export type Provenance =
  | { kind: "owner" }
  | { kind: "captain"; reason: string }
  | {
      kind: "ref";
      origin: Extract<StoredOrigin, { kind: "finding" | "watch" | "schedule" | "deploy" | "client" }>;
      workspace: string;
    }
  | { kind: "child" }
  | { kind: "chat" }
  /** Made in a chat with an agent: a separate task (`room` is that chat), or the chat itself promoted (`room` is its own id). */
  | { kind: "in-chat"; room: TaskId };

/**
 * The origin to store for a new task, or undefined when it stores none (a child, a chat). Refuses
 * a reference into another workspace, and a child with no parent.
 */
export function originFor(
  provenance: Provenance,
  task: { org: string | undefined; parent: string | undefined },
): StoredOrigin | undefined {
  switch (provenance.kind) {
    case "owner":
      return { kind: "owner" };
    case "captain":
      return { kind: "captain", reason: provenance.reason };
    case "ref": {
      const own = task.org ?? PRIVATE;
      if (provenance.workspace !== own) {
        throw new UserError(
          `This task is in ${own}, but its ${provenance.origin.kind} is in ${provenance.workspace}. A task only points at things in its own workspace.`,
          409,
        );
      }
      return provenance.origin;
    }
    case "child":
      if (task.parent === undefined) throw new UserError("A child task names its parent.");
      return undefined;
    case "chat":
      return undefined;
    case "in-chat":
      return { kind: "chat", room: provenance.room };
  }
}

/**
 * Who the gate treats the maker of a task as, from where it came from. A reference made by a scan or
 * a watch is a finding or an incident; a child or a task made in a chat is an agent's. An agent's own
 * call is a `captain` provenance too, so the command that took it says which it was.
 */
export function gateOf(provenance: Provenance): GateOrigin {
  switch (provenance.kind) {
    case "owner":
    case "chat":
      return "owner";
    case "captain":
      return "captain";
    case "child":
    case "in-chat":
      return "agent";
    case "ref":
      switch (provenance.origin.kind) {
        case "finding":
          return "finding";
        case "schedule":
          return "schedule";
        case "client":
          return "client-chat";
        case "watch":
        case "deploy":
          return "incident";
      }
  }
}
