import { existsSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { type ApiError, type CaptainPlace, COMMAND_META_HEADER, type Health } from "@majhi/shared";
import { Hono } from "hono";
import { type DecideMcpDeps, decideMcpRoutes } from "../../autopilot/decisions/mcp.ts";
import { connectRoutes } from "../../integrations/connections/connect/routes.ts";
import type { ConnectService } from "../../integrations/connections/connect/service.ts";
import type { PhoneChannel } from "../../operations/ops/phone.ts";
import { opsPhoneRoutes } from "../../operations/ops/routes.ts";
import { errorMessage } from "../../platform/errors.ts";
import { isOwnerOrigin } from "../../platform/http/origin.ts";
import { type HostRoutesDeps, hostRoutes } from "../../system/host/routes.ts";
import { mcpRoutes } from "../../team/admin/mcp.ts";
import type { AdminService } from "../../team/admin/service.ts";
import type { AdminCaller, AdminTokens } from "../../team/admin/tokens.ts";
import { type RoomMcpDeps, roomMcpRoutes } from "../../work/rooms/mcp.ts";
import { uploadRoutes } from "../../work/uploads/routes.ts";
import type { UploadStore } from "../../work/uploads/store.ts";
import type { Dispatch } from "../commands/dispatch.ts";
import { type TaskFilesDeps, taskFileRoutes } from "./taskFiles.ts";
import { type WikiFilesDeps, wikiFileRoutes } from "./wikiFiles.ts";

export interface AppDeps {
  version: string;
  origin?: string;
  /** Git commit the image was built from. `/health` reports it so a browser can tell a new server from the old one. */
  commit?: string;
  /** Id of the web bundle served from `webDist`. `/health` reports it so an open tab can tell it is out of date. */
  build?: (() => string | undefined) | undefined;
  /** Built web app. When it has no index.html, `/` explains that instead. */
  webDist: string;
  dispatch: Dispatch;
  /** The host helper link, served at `/api/host`. */
  host: HostRoutesDeps;
  /** Serves `POST /api/uploads`. */
  uploads: UploadStore;
  /** Serves `GET /api/tasks/<id>/files/<path>`. */
  taskFiles: TaskFilesDeps;
  /** Serves `GET /api/wiki/<org>/<project>/<commit>/files/<path>`. */
  wikiFiles: WikiFilesDeps;
  /** `GET /oauth/callback`, where services send the owner back after Connect's consent page. */
  connect?: ConnectService;
  /** The phone's action links at `/ops/phone/...` (single-use signed tokens). */
  phone?: PhoneChannel;
  /** The majhi-admin MCP server at `/mcp`. */
  mcp?: { tokens: AdminTokens; admin: AdminService; placeOf: (caller: AdminCaller) => CaptainPlace };
  /** The majhi-decide MCP server at `/mcp/decide`. */
  decideMcp?: DecideMcpDeps;
  /** majhi-room at `/mcp/room` and majhi-tasks at `/mcp/tasks`. */
  roomMcp?: RoomMcpDeps;
  /** True for a request from an agent's runner container: it may reach only `/mcp` (Phase 2c). */
  isRunner?: (remoteAddress: string | undefined) => boolean;
}

const NOT_BUILT =
  "majhi is running, but the web app is not built.\n" +
  "Run `pnpm build`, or run `pnpm dev` and open the Vite URL.\n";

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  app.use("/api/*", async (c, next) => {
    const origin = c.req.header("origin");
    if (
      (origin !== undefined && !isOwnerOrigin(origin, deps.origin)) ||
      (origin === undefined && c.req.header("sec-fetch-site") === "cross-site")
    ) {
      return c.json({ error: "Only majhi's own pages can access this API" } satisfies ApiError, 403);
    }
    await next();
  });

  // Agent runs share a network with majhi so they can reach their MCP tools. Everything else,
  // the commands above all, answers only the owner.
  const isRunner = deps.isRunner;
  if (isRunner !== undefined) {
    app.use("*", async (c, next) => {
      const path = c.req.path;
      if (isRunner(remoteAddress(c.env)) && path !== "/mcp" && !path.startsWith("/mcp/")) {
        return c.json({ error: "Agent runs can only reach majhi's MCP tools" } satisfies ApiError, 403);
      }
      await next();
    });
  }

  app.get("/health", (c) => {
    // Read on each ask: the page files can be replaced under a running server.
    const build = deps.build?.();
    return c.json({
      status: "ok",
      version: deps.version,
      commit: deps.commit ?? "dev",
      ...(build === undefined ? {} : { build }),
    } satisfies Health);
  });

  app.post("/api/cmd/:name", async (c) => {
    // JSON requires a preflight across origins; the API guard above enforces the configured origin.
    if (c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
      return c.json({ error: "Commands require application/json" } satisfies ApiError, 415);
    }
    const body = await c.req.text();
    let input: unknown = {};
    if (body.trim() !== "") {
      try {
        input = JSON.parse(body);
      } catch {
        return c.json({ error: "The request body is not valid JSON" } satisfies ApiError, 400);
      }
    }
    const result = await deps.dispatch(
      c.req.param("name"),
      input,
      withoutTask(c.req.header(COMMAND_META_HEADER)),
    );
    return result.ok ? c.json(result.output) : c.json(result.error, result.status);
  });

  if (deps.connect !== undefined) app.route("/", connectRoutes(deps.connect));
  if (deps.phone !== undefined) app.route("/", opsPhoneRoutes({ phone: deps.phone }));
  if (deps.mcp !== undefined) app.route("/", mcpRoutes(deps.mcp));
  if (deps.decideMcp !== undefined) app.route("/", decideMcpRoutes(deps.decideMcp));
  if (deps.roomMcp !== undefined) app.route("/", roomMcpRoutes(deps.roomMcp));
  app.route("/api/host", hostRoutes(deps.host));
  app.route("/api/uploads", uploadRoutes(deps.uploads));
  app.route("/api/tasks", taskFileRoutes(deps.taskFiles));
  app.route("/api/wiki", wikiFileRoutes(deps.wikiFiles));

  app.all("/api/*", (c) =>
    c.json({ error: `Not found: ${c.req.method} ${c.req.path}` } satisfies ApiError, 404),
  );

  const index = join(deps.webDist, "index.html");
  if (existsSync(index)) {
    // The build leaves .br and .gz next to the text files; hashed files never change, the page does.
    const serveIndex = serveStatic({ path: index, precompressed: true });
    app.get("*", async (c, next) => {
      await next();
      if (c.res.status !== 200) return;
      c.res.headers.set(
        "Cache-Control",
        c.req.path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      );
    });
    app.get("*", serveStatic({ root: deps.webDist, precompressed: true }));
    // Client-side routes get the app. Missing files, like `/assets/old.js`, stay 404.
    app.get("*", (c, next) => (/\.[a-z0-9]+$/i.test(c.req.path) ? next() : serveIndex(c, next)));
  } else {
    app.get("*", (c) => c.text(NOT_BUILT));
  }

  app.notFound((c) => c.json({ error: `Not found: ${c.req.method} ${c.req.path}` } satisfies ApiError, 404));
  app.onError((err, c) => c.json({ error: errorMessage(err) } satisfies ApiError, 500));
  return app;
}

export { isLoopbackOrigin } from "../../platform/http/origin.ts";

/** The peer address of a request served by @hono/node-server; undefined in tests that call `app.request`. */
function remoteAddress(env: unknown): string | undefined {
  if (typeof env !== "object" || env === null) return undefined;
  const incoming = (env as { incoming?: { socket?: { remoteAddress?: unknown } } }).incoming;
  const address = incoming?.socket?.remoteAddress;
  return typeof address === "string" ? address : undefined;
}

/**
 * The meta header without a `task`. Only majhi sets the calling task, on the MCP and admin paths,
 * so a call over HTTP has none and cannot attach files by path.
 */
export function withoutTask(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  try {
    const meta: unknown = JSON.parse(header);
    if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return header;
    // `approved` is majhi's own mark for a call the owner approved on its card: never taken from a header.
    const { task: _task, approved: _approved, ...rest } = meta as Record<string, unknown>;
    return JSON.stringify(rest);
  } catch {
    return header;
  }
}
