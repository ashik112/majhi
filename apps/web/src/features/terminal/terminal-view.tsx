import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef } from "react";
import { closeSocket, wsUrl } from "@/lib/events-model";
import { inputMessage, parseTerminalMessage, resizeMessage, type TerminalEvent } from "./terminal-model";

/** Opens a web link from the terminal in the browser (the desktop app opens it outside). Other schemes are not opened. */
function openLink(uri: string): void {
  if (/^https?:\/\//i.test(uri)) window.open(uri, "_blank", "noopener,noreferrer");
}

/**
 * A terminal: xterm.js connected to `/api/term/<terminalId>`. Output is written as it
 * arrives, key presses are sent as input, and the size follows the container. `onEvent` gets
 * every parsed message, so the parent can react to the exit.
 * Esc goes to the tool, not to the dialog around the terminal.
 */
export function TerminalView({
  terminalId,
  onEvent,
  label,
  className,
}: {
  terminalId: string;
  onEvent: (event: TerminalEvent) => void;
  /** The accessible name of the terminal. */
  label: string;
  /** The size: a fixed height, or `min-h-0 flex-1` to fill the pane. */
  className: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const handler = useRef(onEvent);
  handler.current = onEvent;

  useEffect(() => {
    const container = host.current;
    if (!container) return;

    const term = new Terminal({
      fontFamily: '"IBM Plex Mono", ui-monospace, Menlo, monospace',
      fontSize: 13,
      cursorBlink: true,
      convertEol: false,
      theme: { background: "#0e0f11", foreground: "#ecedef", cursor: "#f0b455" },
      // A link the tool prints (a sign-in page) opens in the browser at once: xterm's own handler asks first,
      // in a dialog that calls it dangerous.
      linkHandler: { activate: (_event, uri) => openLink(uri) },
    });
    // Ctrl+C with text selected copies it, as in any terminal app; without a selection it stops the tool.
    // Ctrl+V pastes (the code a sign-in asks for). Both on Windows and Linux; Cmd does this on a Mac already.
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown" || !event.ctrlKey || event.altKey || event.metaKey) return true;
      const key = event.key.toLowerCase();
      if (key === "c" && term.hasSelection()) {
        void navigator.clipboard.writeText(term.getSelection()).catch(() => undefined);
        term.clearSelection();
        return false;
      }
      // The browser's own paste event writes the text to the tool.
      if (key === "v") return false;
      return true;
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container);
    fit.fit();

    const socket = new WebSocket(wsUrl(`/api/term/${encodeURIComponent(terminalId)}`, window.location));
    const send = (text: string) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(text);
    };
    socket.onopen = () => send(resizeMessage(term.cols, term.rows));
    socket.onmessage = (message) => {
      const event = parseTerminalMessage(message.data);
      if (event.kind === "output") term.write(event.data);
      if (event.kind !== "ignored") handler.current(event);
    };

    const input = term.onData((data) => send(inputMessage(data)));
    const size = term.onResize(({ cols, rows }) => send(resizeMessage(cols, rows)));
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(container);
    const stopEsc = (event: KeyboardEvent) => {
      // Bubble phase: xterm has already sent the key to the tool by the time it gets here.
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    container.addEventListener("keydown", stopEsc);
    term.focus();

    return () => {
      container.removeEventListener("keydown", stopEsc);
      observer.disconnect();
      input.dispose();
      size.dispose();
      closeSocket(socket);
      term.dispose();
    };
  }, [terminalId]);

  return (
    <section
      ref={host}
      aria-label={label}
      className={`overflow-hidden rounded-md border border-line-strong bg-sunken p-2 ${className}`}
    />
  );
}
