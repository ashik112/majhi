import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { app, BrowserWindow, dialog, session, shell } from "electron";
import {
  type Bundle,
  COMMON_PATHS,
  DEFAULT_PORT,
  helperEnv,
  isListeningLine,
  isMajhiHealth,
  isMajhiUrl,
  LOOPBACK,
  opensOutside,
  originOf,
  PRINT_PATH,
  parseShellPath,
  serverEnv,
} from "./rules.ts";

/** How long the server may take to start before the window says so. A first start migrates the database. */
const START_TIMEOUT_MS = 120_000;
/** How long the server gets to end its agent runs when the app quits. */
const STOP_GRACE_MS = 10_000;
const SHELL_TIMEOUT_MS = 5_000;
/** How long to wait before starting the host helper again after it stopped on its own. */
const HELPER_RESTART_MS = 5_000;
/** Seconds a held but silent port 7070 gets to answer as majhi (a Docker majhi starting) before the app starts its own. */
const HELD_PORT_TRIES = 20;

const LOG_DIR = join(homedir(), ".majhi", "logs");
const LOG_FILE = join(LOG_DIR, "desktop.log");

/** The server this app started, if it started one (it reuses a majhi that already runs). */
let server: ChildProcess | undefined;
/** The host helper this app started next to its server. */
let helper: ChildProcess | undefined;
let pathForRuns: string | undefined;
let origin: string | undefined;
let window: BrowserWindow | undefined;
let stopping = false;
const recent: string[] = [];
/** This launch's host token: the server answers only the helper started below, never one `make up` installed. */
const hostToken = randomBytes(32).toString("hex");

function log(line: string): void {
  recent.push(line);
  if (recent.length > 40) recent.shift();
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Without a log folder the lines still reach the error page.
  }
}

/** The bundle: inside the app when packaged, the repo's builds when run from source. */
function bundle(): Bundle {
  const root = app.isPackaged
    ? join(process.resourcesPath, "majhi")
    : join(app.getAppPath(), "stage", "majhi");
  return {
    serverMain: join(root, "server", "dist", "main.js"),
    webDist: join(root, "web"),
    adapters: join(root, "bin", "adapters"),
    node: join(root, "bin", "node"),
    helper: join(root, "bin", "majhi-host"),
    codexGate: join(root, "codex"),
    codexJs: join(root, "server", "node_modules", "@openai", "codex", "bin", "codex.js"),
    // The bundled `node` runs the app's own binary, so runs must read the whole app, not just its resources.
    read: [app.isPackaged ? dirname(process.resourcesPath) : root],
  };
}

/** majhi's icon, for the window and the taskbar where the system does not take it from the app. */
function windowIcon(): string {
  return app.isPackaged
    ? join(process.resourcesPath, "icon.png")
    : join(app.getAppPath(), "build", "icon.png");
}

/** The login shell's PATH: an app opened from the Finder or a launcher gets a bare one. */
function shellPath(): Promise<string> {
  const fallback = [...(process.env.PATH ?? "").split(":"), ...COMMON_PATHS].filter(Boolean).join(":");
  const sh = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
  return new Promise((resolve) => {
    execFile(
      sh,
      ["-ilc", PRINT_PATH],
      { timeout: SHELL_TIMEOUT_MS, env: { ...process.env, TERM: "dumb" } },
      (_err, stdout) => resolve(parseShellPath(String(stdout)) ?? fallback),
    );
  });
}

/** What answers on a port: majhi (the Docker one, or a copy started by hand), another web server, or nothing yet. */
async function answerAt(port: number): Promise<"majhi" | "other" | "silent"> {
  try {
    const res = await fetch(`${originOf(port)}/health`, { signal: AbortSignal.timeout(1_500) });
    const body: unknown = await res.json().catch(() => undefined);
    return res.ok && isMajhiHealth(body) ? "majhi" : "other";
  } catch {
    return "silent";
  }
}

/**
 * Whether majhi runs on its usual port. A port that is held but does not answer yet may be a Docker majhi still
 * starting: it gets a while, so the app does not start a second majhi on the same files next to it. Another web
 * server there is not majhi, and the app moves on at once.
 */
async function majhiRuns(): Promise<boolean> {
  for (let i = 0; i <= HELD_PORT_TRIES; i++) {
    const answer = await answerAt(DEFAULT_PORT);
    if (answer !== "silent") return answer === "majhi";
    if (await portFree(DEFAULT_PORT)) return false;
    await new Promise((r) => setTimeout(r, 1_000));
  }
  return false;
}

/** What this app started, by process id: a crash or a forced quit leaves them, and the next launch ends them. */
const STATE_FILE = join(homedir(), ".majhi", "desktop.json");

function recordStarted(): void {
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify({ server: server?.pid, helper: helper?.pid }));
  } catch (err) {
    log(
      `Could not record the processes this app started: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** The command line of a running process, or undefined when it is gone. */
function commandOf(pid: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("ps", ["-o", "command=", "-p", String(pid)], { timeout: 5_000 }, (err, stdout) =>
      resolve(err ? undefined : String(stdout).trim() || undefined),
    );
  });
}

/** Ends the server and helper a previous launch of this app left running, so this one starts clean. */
async function endLeftovers(): Promise<void> {
  let left: { server?: unknown; helper?: unknown };
  try {
    left = JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {
    return;
  }
  const files = bundle();
  const ours = [
    { pid: left.server, mark: files.serverMain },
    { pid: left.helper, mark: files.helper },
  ];
  for (const { pid, mark } of ours) {
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) continue;
    // Only a process that is still this app's: a process id is reused once its process is gone.
    if (!(await commandOf(pid))?.includes(mark)) continue;
    log(`Ending the majhi process ${pid} an earlier launch left running.`);
    try {
      process.kill(pid, "SIGTERM");
      for (let i = 0; i < STOP_GRACE_MS / 250 && (await commandOf(pid)) !== undefined; i++) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if ((await commandOf(pid)) !== undefined) process.kill(pid, "SIGKILL");
    } catch {
      // Gone meanwhile.
    }
  }
  rmSync(STATE_FILE, { force: true });
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, LOOPBACK, () => probe.close(() => resolve(true)));
  });
}

/** majhi's usual port, or the next free one when another program holds it. */
async function freePort(): Promise<number> {
  for (let port = DEFAULT_PORT; port < DEFAULT_PORT + 20; port++) if (await portFree(port)) return port;
  throw new Error(`No free port from ${DEFAULT_PORT} to ${DEFAULT_PORT + 19}.`);
}

/**
 * Starts the host helper next to the server this app started, and again whenever it stops on its own, as
 * its login service would. It does the jobs on this computer the server asks for: sign-ins, the keychain,
 * folders, alerts, the editor.
 */
function startHelper(at: string): void {
  const files = bundle();
  if (stopping || !existsSync(files.helper)) {
    if (!existsSync(files.helper))
      log(`No host helper at ${files.helper}; sign-ins and folder picking will not work.`);
    return;
  }
  const child = spawn(files.helper, [], {
    env: helperEnv({
      base: process.env,
      shellPath: pathForRuns ?? process.env.PATH ?? "",
      origin: at,
      hostToken,
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  helper = child;
  recordStarted();
  readLines(child, (line) => log(`host: ${line}`));
  child.once("error", (err) => log(`host helper could not start: ${err.message}`));
  child.once("exit", (code, signal) => {
    if (helper === child) helper = undefined;
    // With the server gone there is nothing to help: it starts again with the next server.
    if (stopping || server === undefined) return;
    log(`host helper stopped (${signal ?? `exit ${code}`}); starting it again.`);
    setTimeout(() => startHelper(at), HELPER_RESTART_MS).unref();
  });
}

/** Starts the bundled server and resolves once it listens. */
async function startServer(port: number): Promise<void> {
  const files = bundle();
  if (!existsSync(files.serverMain))
    throw new Error(`The app is missing majhi's server (${files.serverMain}).`);
  pathForRuns = await shellPath();
  const env = serverEnv({
    base: process.env,
    shellPath: pathForRuns,
    port,
    bundle: files,
    version: app.getVersion(),
    home: homedir(),
    hostToken,
  });
  const child = spawn(process.execPath, [files.serverMain], { env, stdio: ["ignore", "pipe", "pipe"] });
  server = child;
  recordStarted();
  let ready = false;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      // A late start would hold the port with no window on it: end it.
      void stopChild(child);
      reject(new Error("majhi did not start within two minutes."));
    }, START_TIMEOUT_MS);
    readLines(child, (line) => {
      log(line);
      if (isListeningLine(line)) {
        ready = true;
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      // A server that timed out may end after the next start began: that one's helper stays.
      const current = server === child || server === undefined;
      if (server === child) server = undefined;
      if (!stopping) {
        const why = `majhi stopped (${signal ?? `exit ${code}`}).`;
        // Its helper has nothing left to do.
        if (current) void stopChild(helper);
        // Before it was ready, the start's own error page says so; after, the window says it stopped, and a
        // window opened again starts majhi anew rather than loading the stopped one.
        if (ready) {
          log(why);
          if (current) starting = undefined;
          void showProblem(why);
        } else reject(new Error(why));
      }
    });
  });
}

/** Calls `each` with every whole line a child prints, however its output is cut into chunks. */
function readLines(child: ChildProcess, each: (line: string) => void): void {
  for (const stream of [child.stdout, child.stderr]) {
    if (stream === null) continue;
    createInterface({ input: stream }).on("line", (line) => {
      if (line.trim() !== "") each(line);
    });
  }
}

function page(title: string, body: string): string {
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>majhi</title>
<style>body{margin:0;height:100vh;display:grid;place-items:center;background:#161617;color:#d8d8da;font:14px system-ui}
main{max-width:640px;padding:24px}h1{font-size:16px;font-weight:600}pre{white-space:pre-wrap;color:#9a9aa0;font:12px ui-monospace,monospace;max-height:50vh;overflow:auto}</style>
</head><body><main><h1>${title}</h1>${body}</main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);
}

async function showProblem(message: string): Promise<void> {
  if (window === undefined || window.isDestroyed()) return;
  const lines = escapeHtml(recent.slice(-20).join("\n"));
  await window.loadURL(
    page(
      escapeHtml(message),
      `<p>Quit majhi and open it again. If it keeps happening, the log is at ${escapeHtml(LOG_FILE)}.</p><pre>${lines}</pre>`,
    ),
  );
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: "#161617",
    title: "majhi",
    // majhi has its own top bar: the File/Edit menu stays out of sight (Alt shows it), its shortcuts still work.
    autoHideMenuBar: true,
    // Windows and macOS take the icon from the app itself; a Linux window has to be given it.
    ...(process.platform === "linux" && existsSync(windowIcon()) ? { icon: windowIcon() } : {}),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true },
  });
  // A link that leaves majhi opens in the browser; the window only ever shows majhi.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (origin !== undefined && isMajhiUrl(url, origin)) return { action: "allow" };
    if (opensOutside(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (url.startsWith("data:") || (origin !== undefined && isMajhiUrl(url, origin))) return;
    event.preventDefault();
    if (opensOutside(url)) void shell.openExternal(url);
  });
  win.on("closed", () => {
    if (window === win) window = undefined;
  });
  return win;
}

/** Only majhi's own page may ask for anything, and only for alerts and the clipboard. */
function limitPermissions(): void {
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => {
    const ok = origin !== undefined && isMajhiUrl(contents.getURL(), origin);
    callback(ok && (permission === "notifications" || permission === "clipboard-sanitized-write"));
  });
}

/** Finds or starts majhi, once: a window opened again while it starts waits for the same start. */
let starting: Promise<string> | undefined;

function startMajhi(): Promise<string> {
  starting ??= (async () => {
    await endLeftovers();
    if (await majhiRuns()) {
      log(`majhi already runs on ${DEFAULT_PORT}; opening it.`);
      return originOf(DEFAULT_PORT);
    }
    const port = await freePort();
    await startServer(port);
    const at = originOf(port);
    startHelper(at);
    return at;
  })().catch((err: unknown) => {
    starting = undefined;
    throw err;
  });
  return starting;
}

async function open(): Promise<void> {
  window = createWindow();
  await window.loadURL(page("Starting majhi", "<p>One moment.</p>"));
  try {
    origin = await startMajhi();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(message);
    await showProblem(message);
    return;
  }
  if (window !== undefined && !window.isDestroyed()) await window.loadURL(origin);
}

/** Ends the helper and the server this app started, giving agent runs time to stop. */
async function stopServer(): Promise<void> {
  stopping = true;
  await Promise.all([stopChild(helper), stopChild(server)]);
  rmSync(STATE_FILE, { force: true });
}

function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const force = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, STOP_GRACE_MS);
    child.once("exit", () => {
      clearTimeout(force);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (window === undefined || window.isDestroyed()) {
      void open();
      return;
    }
    if (window.isMinimized()) window.restore();
    window.focus();
  });

  app.whenReady().then(
    () => {
      limitPermissions();
      void open();
    },
    (err: unknown) => {
      dialog.showErrorBox("majhi could not start", err instanceof Error ? err.message : String(err));
      app.quit();
    },
  );

  // On macOS majhi keeps running with no window, so agents go on working; the Dock icon opens it again.
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  app.on("activate", () => {
    if (window === undefined || window.isDestroyed()) void open();
  });

  let stopped = false;
  app.on("before-quit", (event) => {
    if (stopped || (server === undefined && helper === undefined)) return;
    event.preventDefault();
    void stopServer().finally(() => {
      stopped = true;
      app.quit();
    });
  });
}
