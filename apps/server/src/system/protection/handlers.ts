import { UserError } from "../../platform/errors.ts";
import type { CommandHandlers } from "../../platform/rpc/command.ts";
import type { ClientProtection } from "./service.ts";

/** The `protection.*` commands. Turning it on shows Windows' prompt on the owner's screen: the owner's click only. */
export function protectionHandlers(
  protection: ClientProtection,
): Pick<CommandHandlers, "protection.status" | "protection.turnOn"> {
  return {
    "protection.status": () => protection.status(),
    "protection.turnOn": (_input, ctx) => {
      if (ctx.meta.actor.kind !== "owner") {
        throw new UserError("Only the owner turns client protection on.", 409);
      }
      return protection.turnOn();
    },
  };
}
