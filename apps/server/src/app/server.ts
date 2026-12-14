import { totalmem } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";
import { RepoScanner } from "../code/scan/scanner.ts";
import type { ServerEnv } from "../env.ts";
import { wikiExportOf } from "../knowledge/wiki/export.ts";
import { wikiEnabledFrom } from "../knowledge/wiki/switch.ts";
import { eventLoopLag, LIMITS, SelfChecks, startSelfWatch } from "../operations/ops/self.ts";
import { UserError } from "../platform/errors.ts";
import { topicsFor } from "../platform/events/hub.ts";
import { DB_FILE_NAME } from "../platform/store/index.ts";
import { destinationOf } from "../system/backup/state.ts";
import { HealthService } from "../system/health/service.ts";
import { HostLink } from "../system/host/link.ts";
import { SshHostProbe, sshTargets } from "../system/ssh/hosts.ts";
import { SystemService } from "../system/updates/service.ts";
import { WAITING_TEXT } from "../team/admin/service.ts";
import { createDispatcher } from "./commands/dispatch.ts";
import { createHandlers, requestRemount } from "./commands/handlers.ts";
import { createApp } from "./http/app.ts";
import { readBuildId } from "./http/build-id.ts";
import { createServices, type ServiceOptions, type Services } from "./services.ts";
import { attachSockets, type UpgradeSource } from "./sockets.ts";

/** Unused uploads are looked for this often. */
const UPLOAD_SWEEP_MS = 60 * 60 * 1000;

export interface MajhiAppOptions extends ServiceOptions {
  /** Passed in by `main.ts` so shutdown can end the helper's poll, and by tests to shorten timeouts. */
  hostLink?: HostLink;
}

export interface Majhi {
  app: Hono;
  services: Services;
  /** Starts the file watcher and serves the WebSocket channels on `server`. */
  attach(server: UpgradeSource): void;
  /** Kills login terminals, stops the watcher and sockets, ends every agent process and closes the database. */
  close(): Promise<void>;
}

/** Loading keys runs ssh-add a few times on the host; allow for a slow Keychain or keyring. */
const SSH_RELOAD_TIMEOUT_MS = 40_000;

/** Wires the config, accounts, agents, live channels, the host helper link and the commands together. */
export function createMajhi(env: ServerEnv, options: MajhiAppOptions = {}): Majhi {
  const hostLink = options.hostLink ?? new HostLink();
  const services = createServices(env, {
    ...options,
    hostLink,
    reloadKeys: async () => {
      if (!hostLink.status().connected) return false;
      hostLink.noteSsh(await hostLink.call("ssh.reload", {}, SSH_RELOAD_TIMEOUT_MS));
      return true;
    },
  });
  const config = services.config;
  const sshHosts = new SshHostProbe(async () => sshTargets((await config.load()).projectPaths));
  const health = new HealthService({
    env,
    services,
    config,
    hostLink,
    sshHosts,
    events: services.events,
    remount: (unmounted) => requestRemount(hostLink, unmounted),
    // `system` is made below; the fix only runs later, from a request.
    rebuild: () => system.update("idle"),
  });
  const system = new SystemService({
    hostLink,
    commit: env.commit,
    majhiHome: env.majhiHome,
    ...(env.install === "desktop" ? { desktopVersion: env.version } : {}),
    working: () => services.workInFlight(),
    beforeUpdate: () => services.backup.before("before-update"),
    openTasks: () =>
      [...services.store.tasks.statuses()].flatMap(([id, status]) => (status === "done" ? [] : [id])),
  });
  // An "Update when they finish" from before a restart goes on waiting.
  void system.restore().catch(() => undefined);
  const dispatch = createDispatcher(
    createHandlers({
      config,
      scanner: new RepoScanner(),
      hostLink,
      services,
      sshHosts,
      health,
      system,
    }),
    (name) => services.events.emit(topicsFor(name)),
  );
  services.admin.bind(dispatch);
  services.bindCaptain(dispatch);
  // Read on each ask: the page files can be replaced under a running server, and a stale id makes every tab reload.
  const build = () => readBuildId(env.webDist);
  const app = createApp({
    origin: env.browserOrigin ?? env.origin,
    version: env.version,
    commit: env.commit,
    webDist: env.webDist,
    build,
    dispatch,
    host: {
      link: hostLink,
      majhiHome: env.majhiHome,
      ...(env.hostToken === undefined ? {} : { token: env.hostToken }),
    },
    uploads: services.uploads,
    phone: services.ops.phone,
    connect: services.connect,
    taskFiles: {
      folderOf: (id) => services.store.tasks.get(id)?.folder,
      reposOf: (id) => services.store.tasks.get(id)?.repos,
      pdf: services.pdfPrinter,
    },
    wikiFiles: {
      pdf: services.pdfPrinter,
      exportOf: wikiExportOf({
        config,
        enabled: wikiEnabledFrom(config),
        tasksDir: async () => {
          const loaded = await config.load();
          if (loaded.state.status !== "loaded") throw new UserError("Pick workspace roots first.", 409);
          return loaded.state.config.tasksDir;
        },
      }),
    },
    mcp: { tokens: services.adminTokens, admin: services.admin, placeOf: services.placeOf },
    decideMcp: { tokens: services.decideTokens, decisions: services.decisions },
    roomMcp: {
      tasks: services.tasks,
      access: services.roomAccess,
      coordinator: services.coordinator,
      crew: services.tasks.crew,
      admin: services.admin,
      config,
      room: services.room,
      store: services.store,
      agents: services.agentStore,
      projects: services.projects,
      processes: services.processes,
      handoff: services.handoff,
      captainStarts: (org) => services.autonomy.mayStartReacting(org ?? "private"),
      codexHook: { decide: (caller, payload, signal) => services.runs.askCodexHook(caller, payload, signal) },
      ...(services.containers.available()
        ? {
            containers: {
              containers: services.containers,
              askImage: async (caller: { task: string; agent: string }, image: string, service?: string) => {
                // Allowed for the task's workspace, not everywhere: the owner's list says which workspace may run what.
                const org = services.store.tasks.get(caller.task)?.org ?? "private";
                const result = await services.admin.request(
                  caller,
                  "containers.images.allow",
                  { image, org, ...(service === undefined ? {} : { service }) },
                  `${service === undefined ? "A container" : `The container ${service}`} of ${caller.task} needs the image ${image}.`,
                );
                if (result.isError) throw new UserError(result.text);
                return result.text === WAITING_TEXT ? ("pending" as const) : ("allowed" as const);
              },
            },
          }
        : {}),
      codeGraph: services.codeGraph,
      memory: {
        memory: services.memory,
        scopeOf: (task) => services.memoryScopes.agent(task),
        receipts: services.store.usageEvents,
        wiki: services.wikiTools,
      },
      skills: {
        forRun: async (caller) => {
          const mine = services.runs.skillsOf(caller.task, caller.agent);
          return mine === undefined ? undefined : { dir: mine.dir, skills: mine.items };
        },
      },
      connections: {
        runs: services.runs,
        config,
        store: services.store,
        room: services.room,
        agents: services.agentStore,
        refreshBriefs: (task) => services.tasks.refreshBriefs([task]),
        hostHome: config.paths.hostHome,
        deferred: services.deferred,
        cases: services.cases,
        ...(options.connectionsRemote === undefined ? {} : { remote: options.connectionsRemote }),
      },
    },
    ...(services.runner === undefined
      ? {}
      : { isRunner: (address: string | undefined) => services.runner?.network.isRunner(address) ?? false }),
  });
  // majhi watches itself: Health's checks and a few measurements of its own become incidents in Private.
  const selfChecks = new SelfChecks({
    health: async () =>
      (await health.checks()).map((c) => ({
        id: c.id,
        name: c.name,
        status: c.status,
        detail: c.detail,
        fix: c.fix,
        org: c.org,
      })),
    disks: async () => [
      { label: "majhi data", path: env.majhiHome },
      { label: "backups", path: (await destinationOf(env.majhiHome)).path },
    ],
    dbPath: () => join(env.majhiHome, DB_FILE_NAME),
    trees: async () => {
      const loaded = await config.load();
      return [
        ...(loaded.state.status === "loaded"
          ? [
              {
                id: "self-tasks-size",
                label: "Task worktrees",
                path: loaded.state.config.tasksDir,
                failBytes: LIMITS.worktreesFailBytes,
              },
            ]
          : []),
      ];
    },
    queueStall: () => services.autonomy.queueStall(),
    laya: async () => {
      const laya = hostLink.status().info?.laya;
      return laya === undefined ? undefined : { state: laya.state, detail: laya.detail ?? "Laya" };
    },
    lagMs: eventLoopLag(),
    memory: () => ({ rss: process.memoryUsage.rss(), total: totalmem() }),
    recall: {
      get: (key) => services.ops.repo.setting(key),
      set: (key, value) => services.ops.repo.setSetting(key, value),
    },
    now: () => new Date(),
  });
  let stopSelfWatch: (() => void) | undefined;
  let sockets: { close: () => void } | undefined;
  let sweeper: NodeJS.Timeout | undefined;
  return {
    app,
    services,
    attach(server) {
      services.watcher.start();
      services.usageSweeper.start();
      services.mrPoller.start();
      services.cards.start();
      services.resilience.start();
      services.automation.scheduler.start();
      services.autonomy.startSweep();
      services.captain.startSweep();
      services.deploy.service.resume();
      services.startConnectionChecks();
      stopSelfWatch = startSelfWatch(services.ops.watch, selfChecks);
      sockets = attachSockets(server, {
        origin: env.browserOrigin ?? env.origin,
        isRunner: (address) => services.runner?.network.isRunner(address) ?? false,
        events: services.events,
        build,
        terminals: services.terminals,
        ...(services.testBrowser === undefined
          ? {}
          : {
              testBrowser: {
                caller: (token) => services.roomAccess.testBrowser.lookup(token),
                open: (caller, req, socket, head) =>
                  services.testBrowser?.open(caller, req, socket, head) ?? Promise.resolve(),
              },
            }),
        rooms: {
          snapshot: (id) => services.tasks.snapshot(id),
          subscribe: (id, fn) => services.room.subscribe(id, fn),
        },
      });
      void services.uploads.sweep().catch(() => undefined);
      sweeper = setInterval(() => void services.uploads.sweep().catch(() => undefined), UPLOAD_SWEEP_MS);
      sweeper.unref();
    },
    close() {
      services.watcher.stop();
      services.usageSweeper.stop();
      services.mrPoller.stop();
      services.connectionHealth.stop();
      system.close();
      services.terminals.closeAll();
      stopSelfWatch?.();
      sockets?.close();
      if (sweeper !== undefined) clearInterval(sweeper);
      return services.close().catch(() => undefined);
    },
  };
}

/** The HTTP app alone, for tests that do not need sockets. */
export function createMajhiApp(env: ServerEnv, options: MajhiAppOptions = {}): Hono {
  return createMajhi(env, options).app;
}
