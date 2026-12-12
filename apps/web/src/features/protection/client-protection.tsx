import { PROTECTION_WHY, type ProtectionStatus, type ProtectionTurnOn, SSH_AGENT_WHY } from "@majhi/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { type ApiRequestError, cmd } from "@/lib/api";
import { cn } from "@/lib/cn";
import { describeError } from "@/lib/errors";
import { GLASS } from "@/lib/glass";

const KEY = ["protection"] as const;

/**
 * Client protection's state. Looked at again every few seconds while it is off, so a held-back run shows, and
 * while the first pass over the folders runs, so its progress moves.
 */
export function useProtection() {
  return useQuery<ProtectionStatus, ApiRequestError>({
    queryKey: KEY,
    queryFn: () => cmd("protection.status", {}),
    refetchInterval: (q) => {
      const s = q.state.data;
      if (s?.supported !== true) return false;
      return !s.on || s.protecting !== undefined ? 5_000 : false;
    },
  });
}

/** The first pass over majhi's folders, in one line. */
export function protectingLine(p: NonNullable<ProtectionStatus["protecting"]>): string {
  const left =
    p.eta >= 90 ? `, about ${Math.round(p.eta / 60)} min left` : p.eta > 0 ? ", under 2 min left" : "";
  return `Protecting your folders: ${p.percent}% (one time${left})`;
}

/** On a client workspace's task while the first pass runs: its agents start when it is done. */
export function ProtectionProgress() {
  const p = useProtection().data?.protecting;
  if (p === undefined) return null;
  return (
    <p role="status" className="text-sm text-fg-faint">
      {protectingLine(p)}. Client agents start when it is done.
    </p>
  );
}

export function useTurnOnProtection() {
  const client = useQueryClient();
  return useMutation<ProtectionTurnOn, ApiRequestError, void>({
    mutationFn: () => cmd("protection.turnOn", {}),
    onSettled: () => client.invalidateQueries({ queryKey: KEY }),
  });
}

/** What a turn-on answer means for the owner, in one line. Undefined when it is on. */
function outcomeLine(
  result: ProtectionTurnOn | undefined,
  error: ApiRequestError | null,
): string | undefined {
  if (error !== null) return describeError(error);
  if (result === undefined || result.state === "on") return undefined;
  if (result.state === "declined")
    return "Client protection is off. Client agents do not start until it is on.";
  if (result.state === "unsupported") return "This majhi cannot turn client protection on.";
  return `Client protection could not be turned on: ${result.detail ?? "no reason given"}.`;
}

const DISMISSED = "majhi.protection.dismissed";
/** The dismissed entry of the SSH agent line, beside the workspace ids. */
const SSH_KEY = "ssh-agent";
/** The dismissed entry of the update line. */
const UPDATE_KEY = "update";

const UPDATE_WHY =
  "majhi has a newer client protection service. Windows will ask once so majhi can install it.";

function dismissedSet(): Set<string> {
  try {
    return new Set(JSON.parse(sessionStorage.getItem(DISMISSED) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

/**
 * The strip that asks for client protection: shown when a client workspace was added, or its agents were held
 * back, while protection is off. Turn on shows Windows' own prompt; Not now hides it until another workspace waits.
 */
export function ProtectionPrompt() {
  const status = useProtection().data;
  const turnOn = useTurnOnProtection();
  const [dismissed, setDismissed] = useState(dismissedSet);
  if (status === undefined || !status.supported) return null;
  if (status.on && status.protecting !== undefined) {
    return (
      <section
        aria-label="Client protection"
        className={cn("mb-3 flex shrink-0 items-center gap-3 rounded-xl px-4 py-2", GLASS)}
      >
        <ShieldCheck aria-hidden="true" className="size-4 shrink-0 text-fg-muted" />
        <p role="status" className="min-w-0 flex-1 text-base text-fg-soft">
          {protectingLine(status.protecting)}
        </p>
      </section>
    );
  }
  const update = status.update && !dismissed.has(UPDATE_KEY);
  const waiting = status.on ? [] : status.waiting.filter((id) => !dismissed.has(id));
  // A key with a passphrase and Windows' agent stopped: the same yes turns the agent on.
  const ssh = status.sshAgentNeeded && !dismissed.has(SSH_KEY);
  const outcome = outcomeLine(turnOn.data, turnOn.error);
  if (waiting.length === 0 && !ssh && !update && outcome === undefined) return null;
  const dismiss = () => {
    const next = new Set([
      ...dismissed,
      ...status.waiting,
      ...(status.sshAgentNeeded ? [SSH_KEY] : []),
      ...(status.update ? [UPDATE_KEY] : []),
    ]);
    sessionStorage.setItem(DISMISSED, JSON.stringify([...next]));
    setDismissed(next);
    turnOn.reset();
  };
  return (
    <section
      aria-label="Client protection"
      className={cn("mb-3 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-xl px-4 py-2", GLASS)}
    >
      <ShieldCheck aria-hidden="true" className="size-4 shrink-0 text-fg-muted" />
      <p
        className="min-w-0 flex-1 text-base text-fg-soft"
        role={outcome === undefined ? undefined : "status"}
      >
        {outcome ?? (waiting.length > 0 ? PROTECTION_WHY : update ? UPDATE_WHY : SSH_AGENT_WHY)}
      </p>
      <Button size="sm" variant="primary" disabled={turnOn.isPending} onClick={() => turnOn.mutate()}>
        {turnOn.isPending ? "Waiting for Windows" : update && waiting.length === 0 ? "Update" : "Turn on"}
      </Button>
      <Button size="sm" variant="ghost" onClick={dismiss}>
        Not now
      </Button>
    </section>
  );
}

/** Under a sandboxed workspace's Computer access: whether its agents can start, and the button that turns it on. */
export function ProtectionState() {
  const status = useProtection().data;
  const turnOn = useTurnOnProtection();
  if (status === undefined || !status.supported) return null;
  if (status.on) {
    return (
      <div className="flex flex-col gap-1">
        <p className="text-sm text-fg-faint">
          Client protection is on: this workspace's agents run as their own Windows user.
        </p>
        {status.protecting !== undefined && (
          <p role="status" className="text-sm text-fg-faint">
            {protectingLine(status.protecting)}. Client agents start when it is done.
          </p>
        )}
        {status.unlocked.length > 0 && (
          <div role="status" className="text-sm text-red text-pretty">
            <p>majhi could not lock these folders, so other workspaces' agents may still read them:</p>
            <ul className="list-disc pl-5">
              {status.unlocked.map((u) => (
                <li key={u.path}>
                  {u.path}: {u.reason}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  }
  const outcome = status.problem ?? outcomeLine(turnOn.data, turnOn.error);
  return (
    <div className="flex flex-col gap-2 rounded-md border border-line px-3 py-2">
      <p className="text-base text-fg-soft">Client protection is off</p>
      <p className="text-sm text-fg-faint text-pretty">{PROTECTION_WHY}</p>
      {outcome !== undefined && (
        <p role="status" className="text-sm text-red text-pretty">
          {outcome}
        </p>
      )}
      <div>
        <Button size="sm" variant="primary" disabled={turnOn.isPending} onClick={() => turnOn.mutate()}>
          {turnOn.isPending ? "Waiting for Windows" : "Turn on"}
        </Button>
      </div>
    </div>
  );
}
