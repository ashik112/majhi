import type { CommandContext, CommandHandlers } from "../../app/commands/handlers.ts";
import { UserError } from "../../platform/errors.ts";
import type { ClientChat } from "./service.ts";

type ChatCommand =
  | "chat.list"
  | "chat.link"
  | "chat.ignore"
  | "chat.unlink"
  | "chat.unignore"
  | "chat.channels"
  | "chat.groups"
  | "chat.channelLink"
  | "chat.channelIgnore"
  | "chat.holder"
  | "chat.send"
  | "chat.editReply"
  | "chat.samePerson"
  | "chat.whoIs"
  | "chat.confirmWebhook"
  | "chat.markUs"
  | "chat.settings"
  | "chat.settingsSet"
  | "chat.keepCount"
  | "chat.person"
  | "chat.sendAs"
  | "chat.userToken"
  | "chat.reply"
  | "chat.history"
  | "chat.openIncident"
  | "chat.startTask"
  | "chat.makeTask"
  | "chat.retryReply"
  | "contacts.list"
  | "contacts.merge"
  | "contacts.undoMerge";

/** Client chats are the owner's: what the clients wrote and who they are never reaches an agent's tools. */
function ownerOnly(ctx: CommandContext): void {
  if (ctx.meta.actor.kind === "agent") {
    throw new UserError(
      `${ctx.command} is the owner's. Client chats are never read or changed by an agent.`,
      409,
    );
  }
}

/** The captain's call from its lane: who it is and which lane chat it comes from. */
function captainCaller(ctx: CommandContext): { agent: string; task: string } {
  if (ctx.meta.actor.kind !== "agent" || ctx.meta.task === undefined) {
    throw new UserError("Only the captain writes to a client chat, from its workspace lane.", 409);
  }
  return { agent: ctx.meta.actor.id, task: ctx.meta.task };
}

/** The `chat.*` and `contacts.*` commands (docs/briefs/client-chats.md). */
export function chatHandlers(chat: ClientChat): Pick<CommandHandlers, ChatCommand> {
  return {
    "chat.list": async (_input, ctx) => {
      ownerOnly(ctx);
      return chat.list();
    },
    "chat.link": async (input, ctx) => {
      ownerOnly(ctx);
      return chat.link(input.room, input.org);
    },
    "chat.ignore": async (input, ctx) => {
      ownerOnly(ctx);
      chat.ignore(input.room);
      return { ok: true as const };
    },
    "chat.unlink": async (input, ctx) => {
      ownerOnly(ctx);
      return { ok: true as const, ...(await chat.unlink(input.room)) };
    },
    "chat.unignore": async (input, ctx) => {
      ownerOnly(ctx);
      chat.unignore(input.room);
      return { ok: true as const };
    },
    "chat.channels": async (input, ctx) => {
      ownerOnly(ctx);
      return chat.channels(input.connection, input.refresh === true);
    },
    "chat.groups": async (input, ctx) => {
      ownerOnly(ctx);
      return chat.groups(input.connection);
    },
    "chat.channelLink": async (input, ctx) => {
      ownerOnly(ctx);
      return chat.channelLink(input.connection, input.channel, input.org);
    },
    "chat.channelIgnore": async (input, ctx) => {
      ownerOnly(ctx);
      await chat.channelIgnore(input.connection, input.channel);
      return { ok: true as const };
    },
    "chat.holder": async (input, ctx) => {
      ownerOnly(ctx);
      return chat.holder(input.room, input.holder);
    },
    "chat.send": async (input, ctx) => {
      ownerOnly(ctx);
      const out = await chat.send(input.room, input.text, input.replyTo);
      return { draft: out.draft, state: out.state === "held" ? ("held" as const) : out.state };
    },
    "chat.editReply": async (input, ctx) => {
      ownerOnly(ctx);
      chat.editReply(input.draft, input.text);
      return { ok: true as const };
    },
    "chat.samePerson": async (input, ctx) => {
      ownerOnly(ctx);
      chat.samePerson(input.room, input.item, input.answer);
      return { ok: true as const };
    },
    "chat.whoIs": async (input, ctx) => {
      ownerOnly(ctx);
      await chat.whoIs(input.room, input.item, input.answer);
      return { ok: true as const };
    },
    "chat.confirmWebhook": async (input, ctx) => {
      ownerOnly(ctx);
      await chat.confirmWebhook(input.connection);
      return { ok: true as const };
    },
    "chat.markUs": async (input, ctx) => {
      ownerOnly(ctx);
      chat.markUs(input.room, input.item, input.us);
      return { ok: true as const };
    },
    "chat.sendAs": async (input, ctx) => {
      ownerOnly(ctx);
      await chat.setSendAs(input.room, input.sendAs);
      return { ok: true as const };
    },
    "chat.userToken": async (input, ctx) => {
      ownerOnly(ctx);
      await chat.setUserToken(input.connection, input.userToken, ctx.meta);
      return { ok: true as const };
    },
    "chat.settings": async (input, ctx) => {
      ownerOnly(ctx);
      return chat.settingsOf(input.room);
    },
    "chat.settingsSet": async (input, ctx) => {
      ownerOnly(ctx);
      return chat.setSettings(input);
    },
    "chat.keepCount": async (input, ctx) => {
      ownerOnly(ctx);
      return chat.keepCount(input.room, input.keep);
    },
    "chat.person": async (input, ctx) => {
      ownerOnly(ctx);
      chat.setPerson(input.room, input.sender, input.role);
      return { ok: true as const };
    },
    "chat.reply": async (input, ctx) => {
      return chat.reply(input, captainCaller(ctx));
    },
    "chat.history": async (input, ctx) => chat.history(input, captainCaller(ctx)),
    "chat.openIncident": async (input, ctx) => chat.openIncident(input, captainCaller(ctx)),
    "chat.startTask": async (input, ctx) => chat.startTask(input, captainCaller(ctx)),
    "chat.makeTask": async (input, ctx) => {
      ownerOnly(ctx);
      return chat.makeTask(input);
    },
    "chat.retryReply": async (input, ctx) => {
      ownerOnly(ctx);
      return chat.retryReply(input);
    },
    "contacts.list": async (input, ctx) => {
      ownerOnly(ctx);
      return chat.contacts(input.org);
    },
    "contacts.merge": async (input, ctx) => {
      ownerOnly(ctx);
      return chat.merge(input.keep, input.merge);
    },
    "contacts.undoMerge": async (input, ctx) => {
      ownerOnly(ctx);
      chat.undoMerge(input.merge);
      return { ok: true as const };
    },
  };
}
