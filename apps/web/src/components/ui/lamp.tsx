import { cn } from "@/lib/cn";

/**
 * The five task and agent states, one lamp color each, the same everywhere (board, rooms, sidebar).
 * Nothing else uses these colors. The color never carries the meaning alone: words always sit beside it.
 */
export type LampState = "working" | "needs" | "paused" | "done" | "idle";

/** Text in the lamp's color. Idle text uses the faint text color, since the idle lamp is too dim to read. */
export const LAMP_TEXT: Record<LampState, string> = {
  working: "text-lamp-working",
  needs: "text-lamp-needs",
  paused: "text-lamp-paused",
  done: "text-lamp-done",
  idle: "text-fg-faint",
};

export const LAMP_BG: Record<LampState, string> = {
  working: "bg-lamp-working",
  needs: "bg-lamp-needs",
  paused: "bg-lamp-paused",
  done: "bg-lamp-done",
  idle: "bg-lamp-idle",
};

const LAMP_COLOR: Record<LampState, string> = {
  working: "text-lamp-working",
  needs: "text-lamp-needs",
  paused: "text-lamp-paused",
  done: "text-lamp-done",
  idle: "text-lamp-idle",
};

/**
 * A round status lamp. In Mission, working breathes and needs-you and paused glow steady; in the flat
 * themes every lamp is a still dot (the halo and the breathing are theme tokens). Done is a plain lit
 * dot, idle is an unlit ring. `dim` keeps the state's color but unlit, for a count of zero.
 */
export function Lamp({
  state,
  size = 8,
  dim = false,
  ring = false,
  className,
}: {
  state: LampState;
  size?: number;
  dim?: boolean;
  /** An unfilled ring in the state's color: "your call" outside an incident, as Work draws it. */
  ring?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size }}
      className={cn(
        "inline-block shrink-0 rounded-full",
        LAMP_COLOR[state],
        state === "idle" || ring ? "border-[1.5px] border-current" : "bg-current",
        dim && "opacity-35",
        !dim && state === "working" && "animate-lamp",
        !dim && (state === "needs" || state === "paused") && "shadow-[var(--lamp-halo)]",
        className,
      )}
    />
  );
}
