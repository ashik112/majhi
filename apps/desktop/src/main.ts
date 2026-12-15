import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { app, BrowserWindow, dialog, Menu, nativeImage, session, shell, Tray } from "electron";
import electronUpdater from "electron-updater";
import {
  type Bundle,
  COMMON_PATHS,
  commandLineQuery,
  DEFAULT_PORT,
  forceKillTree,
  helperEnv,
  isListeningLine,
  isMajhiHealth,
  isMajhiUrl,
  LOOPBACK,
  opensOutside,
  originOf,
  PRINT_PATH,
  PRINT_PATH_POWERSHELL,
  parseShellPath,
  platformRules,
  serverEnv,
} from "./rules.ts";

const platform = platformRules(process.platform);
// electron-updater is CommonJS: its default export holds the updater.
const { autoUpdater } = electronUpdater;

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
    helper: join(root, "bin", platform.helper),
    codexGate: join(root, "codex"),
    // The bundled `node` runs the app's own binary, so runs must read the whole app, not just its resources.
    read: [app.isPackaged ? dirname(process.resourcesPath) : root],
    ...(platform.adaptersAsJson ? { adapterEntries: adapterEntries(root) } : {}),
  };
}

/** Windows: the adapters' JS entries stage.mjs recorded, as absolute paths. */
function adapterEntries(root: string): Record<string, string> {
  try {
    const listed: unknown = JSON.parse(readFileSync(join(root, "bin", "adapters", "adapters.json"), "utf8"));
    const entries: Record<string, string> = {};
    if (typeof listed === "object" && listed !== null) {
      for (const [bin, file] of Object.entries(listed)) {
        if (typeof file === "string") entries[bin] = join(root, file);
      }
    }
    return entries;
  } catch (err) {
    log(`Could not read the adapters list: ${err instanceof Error ? err.message : String(err)}`);
    return {};
  }
}

/** majhi's icon, for the window and the taskbar where the system does not take it from the app. */
function windowIcon(): string {
  return app.isPackaged
    ? join(process.resourcesPath, "icon.png")
    : join(app.getAppPath(), "build", "icon.png");
}

/**
 * The PATH of the owner's own shell, startup files included: an app opened from the Finder, a launcher or the Start
 * menu gets one without what a version manager adds there (Node from fnm on Windows lives only in the PowerShell
 * profile). If the shell does not answer, the app's own PATH.
 */
function shellPath(): Promise<string> {
  const win = process.platform === "win32";
  const fallback = win
    ? (process.env.PATH ?? "")
    : [...(process.env.PATH ?? "").split(":"), ...COMMON_PATHS].filter(Boolean).join(":");
  const sh = win
    ? "powershell.exe"
    : process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
  const args = win
    ? ["-NoLogo", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", PRINT_PATH_POWERSHELL]
    : ["-ilc", PRINT_PATH];
  return new Promise((resolve) => {
    execFile(
      sh,
      args,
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
  const query = commandLineQuery(process.platform, pid);
  return new Promise((resolve) => {
    execFile(query.command, query.args, { timeout: 10_000, windowsHide: true }, (err, stdout) =>
      resolve(err ? undefined : String(stdout).trim() || undefined),
    );
  });
}

/**
 * Windows: whether majhi's installer runs (an update, or one started by hand). It replaces the app's files for a minute
 * or two, and a server started meanwhile finds half its packages. The installer opens majhi itself when it is done.
 */
function installerRuns(): Promise<boolean> {
  if (process.platform !== "win32") return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(
      "tasklist.exe",
      ["/fi", "IMAGENAME eq majhi-setup*", "/fo", "csv", "/nh"],
      { timeout: 10_000, windowsHide: true },
      (err, stdout) => resolve(!err && String(stdout).toLowerCase().includes("majhi-setup")),
    );
  });
}

/** Windows: ends a process and all it started, with no grace (Windows has no SIGTERM for a child). */
function killTree(pid: number): Promise<void> {
  const kill = forceKillTree(pid);
  return new Promise((resolve) => {
    execFile(kill.command, kill.args, { timeout: 10_000, windowsHide: true }, () => resolve());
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
    // On Windows the server stopped itself when the app's end closed its stdin; what is left gets no grace.
    if (process.platform === "win32") {
      await killTree(pid);
      continue;
    }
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
      platform: process.platform,
    }),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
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
    platform: process.platform,
    execPath: process.execPath,
  });
  // On Windows the server stops when its stdin closes (see stopChild); elsewhere SIGTERM stops it.
  const child = spawn(process.execPath, [files.serverMain], {
    env,
    stdio: [platform.stopByStdin ? "pipe" : "ignore", "pipe", "pipe"],
    windowsHide: true,
  });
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

/**
 * Stops a child, giving it STOP_GRACE_MS. On Windows no signal reaches a child (kill() ends it at once): the
 * server is asked to stop by closing its stdin, and whatever is left after the grace, with all it started,
 * is ended by taskkill. The helper has nothing to finish there and is ended at once.
 */
function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const windows = process.platform === "win32";
  return new Promise((resolve) => {
    const forceKill = () => {
      if (windows && child.pid !== undefined) return killTree(child.pid);
      child.kill("SIGKILL");
      return Promise.resolve();
    };
    const force = setTimeout(() => void forceKill().then(resolve), STOP_GRACE_MS);
    child.once("exit", () => {
      clearTimeout(force);
      resolve();
    });
    if (!windows) child.kill("SIGTERM");
    else if (child.stdin !== null) child.stdin.end();
    else {
      clearTimeout(force);
      void forceKill().then(resolve);
    }
  });
}

/** The argument a sign-in start passes, so majhi starts in the tray without a window. */
const HIDDEN_ARG = "--hidden";

// Updates -------------------------------------------------------------------------------------------------

/** How often majhi looks for a new version, as the owner picked it in the tray. */
const UPDATE_EVERY = {
  "1h": { label: "Every hour", ms: 60 * 60_000 },
  "6h": { label: "Every 6 hours", ms: 6 * 60 * 60_000 },
  "24h": { label: "Every day", ms: 24 * 60 * 60_000 },
  never: { label: "Never", ms: 0 },
} as const;
type UpdateEvery = keyof typeof UPDATE_EVERY;
// 2026-12-14: was "6h", so a release could wait six hours before it was offered.
const DEFAULT_UPDATE_EVERY: UpdateEvery = "1h";
const SETTINGS_FILE = join(homedir(), ".majhi", "desktop.json");
/**
 * The update waiting for a restart, for majhi's own "Update ready" row; and the request majhi writes when the owner
 * presses its Update button. Same names as DESKTOP_UPDATE_FILE and DESKTOP_INSTALL_FILE in packages/shared.
 */
const UPDATE_READY_FILE = join(homedir(), ".majhi", "desktop-update.json");
const UPDATE_INSTALL_FILE = join(homedir(), ".majhi", "desktop-install.json");
/** How often the app looks for majhi's install request. */
const INSTALL_POLL_MS = 2_000;

let updateEvery: UpdateEvery = DEFAULT_UPDATE_EVERY;
let updateTimer: NodeJS.Timeout | undefined;
/** The version downloaded and waiting for a restart, once there is one. */
let updateReady: string | undefined;
let updateChecking = false;

/** Only an installed app updates itself: not a run from source, and not on Linux (an AppImage is replaced by hand). */
function updatesWork(): boolean {
  return app.isPackaged && (process.platform === "win32" || process.platform === "darwin");
}

function readUpdateEvery(): UpdateEvery {
  try {
    const value = (JSON.parse(readFileSync(SETTINGS_FILE, "utf8")) as { updateEvery?: unknown }).updateEvery;
    return typeof value === "string" && value in UPDATE_EVERY ? (value as UpdateEvery) : DEFAULT_UPDATE_EVERY;
  } catch {
    return DEFAULT_UPDATE_EVERY;
  }
}

function saveUpdateEvery(every: UpdateEvery): void {
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(readFileSync(SETTINGS_FILE, "utf8")) as Record<string, unknown>;
  } catch {
    // No file yet.
  }
  mkdirSync(dirname(SETTINGS_FILE), { recursive: true });
  writeFileSync(SETTINGS_FILE, `${JSON.stringify({ ...settings, updateEvery: every }, null, 2)}\n`);
}

/** Looks for a new version now. A found one downloads in the background and installs on restart or quit. */
async function checkForUpdate(byOwner: boolean): Promise<void> {
  // A version already downloaded does not stop the looking: a newer release replaces it.
  // 2026-12-14: was `if (updateChecking || updateReady !== undefined) return;`, so the first download stopped all checks.
  if (updateChecking) return;
  updateChecking = true;
  makeTrayMenu();
  try {
    const result = await autoUpdater.checkForUpdates();
    if (byOwner && (result === null || !result.isUpdateAvailable)) {
      tray?.displayBalloon({
        iconType: "info",
        title: "majhi is up to date",
        content: `You have ${app.getVersion()}.`,
      });
    }
  } catch (err) {
    log(`update check failed: ${err instanceof Error ? err.message : String(err)}`);
    if (byOwner) {
      tray?.displayBalloon({
        iconType: "warning",
        title: "Could not check for updates",
        content: "Try again later.",
      });
    }
  } finally {
    updateChecking = false;
    makeTrayMenu();
  }
}

/** Checks on the owner's schedule: once soon after the start, then every interval. "Never" stops it. */
function scheduleUpdates(): void {
  if (updateTimer !== undefined) clearInterval(updateTimer);
  updateTimer = undefined;
  const ms = UPDATE_EVERY[updateEvery].ms;
  if (ms === 0) return;
  setTimeout(() => void checkForUpdate(false), 30_000);
  updateTimer = setInterval(() => void checkForUpdate(false), ms);
}

function setupUpdates(): void {
  if (!updatesWork()) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  const say = (message: unknown) => log(`update: ${String(message)}`);
  autoUpdater.logger = { info: say, warn: say, error: say, debug: () => undefined };
  // What the last run left is not this run's: the updater says again what it has once it looks.
  rmSync(UPDATE_READY_FILE, { force: true });
  rmSync(UPDATE_INSTALL_FILE, { force: true });
  setInterval(() => {
    if (!existsSync(UPDATE_INSTALL_FILE)) return;
    rmSync(UPDATE_INSTALL_FILE, { force: true });
    if (updateReady !== undefined) installUpdate();
  }, INSTALL_POLL_MS);
  autoUpdater.on("update-downloaded", (info) => {
    const fresh = updateReady !== info.version;
    updateReady = info.version;
    try {
      mkdirSync(dirname(UPDATE_READY_FILE), { recursive: true });
      writeFileSync(UPDATE_READY_FILE, `${JSON.stringify({ version: info.version })}\n`);
    } catch (err) {
      log(`could not note the update for majhi: ${err instanceof Error ? err.message : String(err)}`);
    }
    makeTrayMenu();
    // Each check finds the same download again: say it once.
    if (!fresh) return;
    tray?.displayBalloon({
      iconType: "info",
      title: `majhi ${info.version} is ready`,
      content: "Press Update in majhi, or restart it from this icon. It also updates the next time majhi quits.",
    });
  });
  updateEvery = readUpdateEvery();
  scheduleUpdates();
}

/** Installs the downloaded version: the server stops first (before-quit), then the installer runs and opens majhi again. */
function installUpdate(): void {
  if (stopping) return;
  stopping = true;
  void stopServer().finally(() => autoUpdater.quitAndInstall(true, true));
}

function updateMenuItems(): Electron.MenuItemConstructorOptions[] {
  const items: Electron.MenuItemConstructorOptions[] = [];
  if (updateReady !== undefined) {
    items.push({
      label: `Restart to update to ${updateReady}`,
      click: installUpdate,
    });
  }
  items.push(
    {
      label: updateChecking ? "Checking for updates…" : "Check for updates now",
      enabled: !updateChecking,
      click: () => void checkForUpdate(true),
    },
    {
      label: "Check for updates",
      submenu: (Object.keys(UPDATE_EVERY) as UpdateEvery[]).map((every) => ({
        label: UPDATE_EVERY[every].label,
        type: "radio" as const,
        checked: updateEvery === every,
        click: () => {
          updateEvery = every;
          saveUpdateEvery(every);
          scheduleUpdates();
          makeTrayMenu();
        },
      })),
    },
    { label: `Version ${app.getVersion()}`, enabled: false },
  );
  return items;
}
let tray: Tray | undefined;
let toldInTray = false;

/** Started by the system at sign-in, not by the owner: no window until it is opened. */
function startedHidden(): boolean {
  if (process.argv.includes(HIDDEN_ARG)) return true;
  return process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin === true;
}

/** Opens the window, or brings the open one forward. */
function showWindow(): void {
  if (window === undefined || window.isDestroyed()) {
    void open();
    return;
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/** Whether majhi starts when the owner signs in (Windows and macOS; Linux has no such setting in Electron). */
function startsAtSignIn(): boolean {
  return app.getLoginItemSettings({ args: [HIDDEN_ARG] }).openAtLogin;
}

function setStartsAtSignIn(on: boolean): void {
  app.setLoginItemSettings({ openAtLogin: on, args: [HIDDEN_ARG] });
  makeTrayMenu();
}

function makeTrayMenu(): void {
  if (tray === undefined) return;
  const items: Electron.MenuItemConstructorOptions[] = [{ label: "Open majhi", click: showWindow }];
  if (process.platform === "win32" || process.platform === "darwin") {
    items.push({
      label: process.platform === "win32" ? "Start with Windows" : "Open at login",
      type: "checkbox",
      checked: startsAtSignIn(),
      click: (item) => setStartsAtSignIn(item.checked),
    });
  }
  if (updatesWork()) items.push({ type: "separator" }, ...updateMenuItems());
  items.push({ type: "separator" }, { label: "Quit majhi", click: () => app.quit() });
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

/** majhi's icon by the clock: majhi runs while its window is closed, and this is how to reach it. */
function makeTray(): void {
  if (tray !== undefined || !existsSync(windowIcon())) return;
  const size = process.platform === "darwin" ? 18 : 16;
  tray = new Tray(nativeImage.createFromPath(windowIcon()).resize({ width: size, height: size }));
  tray.setToolTip("majhi");
  tray.on("click", showWindow);
  makeTrayMenu();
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
    async () => {
      if (await installerRuns()) {
        log("majhi's installer is running: not starting until it is done");
        dialog.showMessageBoxSync({
          type: "info",
          title: "majhi is updating",
          message: "majhi is installing an update.",
          detail: "It opens by itself when the update is done.",
        });
        app.quit();
        return;
      }
      limitPermissions();
      makeTray();
      setupUpdates();
      // Started at sign-in: majhi runs in the tray, with no window, until it is opened.
      if (startedHidden()) {
        void startMajhi()
          .then((at) => {
            origin = at;
          })
          .catch((err: unknown) => log(err instanceof Error ? err.message : String(err)));
      } else void open();
    },
    (err: unknown) => {
      dialog.showErrorBox("majhi could not start", err instanceof Error ? err.message : String(err));
      app.quit();
    },
  );

  // Closing the window leaves majhi running, so agents go on working: the tray icon (the Dock on macOS) opens
  // it again, and Quit majhi in its menu ends it.
  app.on("window-all-closed", () => {
    if (tray === undefined) {
      if (process.platform !== "darwin") app.quit();
      return;
    }
    if (process.platform === "win32" && !toldInTray) {
      toldInTray = true;
      tray.displayBalloon({
        iconType: "info",
        title: "majhi is still running",
        content: "Your agents keep working. Open majhi from this icon, or quit it from its menu.",
      });
    }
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
