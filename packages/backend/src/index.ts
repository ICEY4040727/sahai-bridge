import { existsSync, realpathSync, statSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { cors } from "hono/cors";
import { runMigrations } from "./db/client";
import { bootstrapLiveSessions } from "./live-sessions/discovery";
import { redact } from "./live-sessions/secrets";
import control from "./routes/control";
import { epicById, projectEpics } from "./routes/epics";
import externalSessions from "./routes/external-sessions";
import filesystem from "./routes/filesystem";
import mcp from "./routes/mcp";
import projectRepositories from "./routes/project-repositories";
import projects from "./routes/projects";
import repositories from "./routes/repositories";
import settings from "./routes/settings";
import sounds from "./routes/sounds";
import spatial from "./routes/spatial";
import { repositoryTasks, taskById } from "./routes/tasks";

runMigrations();

const app = new Hono();
app.notFound((c) =>
  c.json(
    { error: { code: "NOT_FOUND", message: `Not found: ${c.req.path}` } },
    404,
  ),
);
const staticDir = process.env.SAHAI_STATIC_DIR;
const isProduction = !!staticDir;
const staticRoot = staticDir ? resolve(staticDir) : null;

function decodeRequestPath(requestPath: string): string | null {
  try {
    const decoded = decodeURIComponent(requestPath.split("?")[0]);
    return decoded.includes("\u0000") ? null : decoded;
  } catch {
    return null;
  }
}

/** 静态资源路径必须严格位于 resolve(staticDir) 内，阻断 .. 穿越与格式错误 */
function resolveStaticFile(requestPath: string): string | null {
  if (!staticRoot) {
    return null;
  }
  const decoded = decodeRequestPath(requestPath);
  if (decoded === null) {
    return null;
  }
  const candidate = resolve(staticRoot, `.${decoded}`);
  const rootPrefix = staticRoot.endsWith(sep)
    ? staticRoot
    : `${staticRoot}${sep}`;
  if (candidate !== staticRoot && !candidate.startsWith(rootPrefix)) {
    return null;
  }
  return candidate;
}

function isServableStaticFile(candidate: string): boolean {
  if (!(staticRoot && existsSync(candidate))) {
    return false;
  }
  try {
    if (!(realpathSync(candidate) && statSync(candidate).isFile())) {
      return false;
    }
    const realRoot = realpathSync(staticRoot);
    const realPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
    const realCandidate = realpathSync(candidate);
    const rel = relative(realRoot, realCandidate);
    return (
      realCandidate !== realRoot &&
      realCandidate.startsWith(realPrefix) &&
      rel !== "" &&
      !rel.startsWith("..") &&
      !rel.includes(`..${sep}`)
    );
  } catch {
    return false;
  }
}

const frontendPort = process.env.PORT || "49381";
// 开发态 CORS 需同时覆盖 localhost / 127.0.0.1 / [::1]：
// Windows 上 `localhost` 可能解析到 IPv6，而用户也常直接访问 127.0.0.1。
const devOrigins = [
  `http://localhost:${frontendPort}`,
  `http://127.0.0.1:${frontendPort}`,
  `http://[::1]:${frontendPort}`,
];
app.use(
  "*",
  cors({
    origin: isProduction ? "*" : devOrigins,
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
  }),
);

app.get("/v1/health", (c) => {
  return c.json({ status: "ok" });
});

app.route("/v1/projects", projects);
app.route("/v1/projects", projectRepositories);
app.route("/v1/projects", projectEpics);
app.route("/v1/repositories", repositories);
app.route("/v1/repositories", repositoryTasks);
app.route("/v1/tasks", taskById);
app.route("/v1/spatial", spatial);
app.route("/v1/control", control);
app.route("/v1/epics", epicById);
app.route("/v1/filesystem", filesystem);
app.route("/v1/settings", settings);
app.route("/v1/sounds", sounds);
app.route("/v1/mcp", mcp);
app.route("/v1/external-sessions", externalSessions);

// Serve static files in production mode
if (staticDir && staticRoot) {
  app.use(
    "/assets/*",
    serveStatic({
      root: staticRoot,
      rewriteRequestPath: (path) => path,
    }),
  );

  // 根级静态文件（favicon / 音频等）：显式白名单路径，严格边界校验。
  // 该路由必须放行无扩展名的 SPA 路由（如 /sessions），由后续 catch-all 回退 index.html。
  app.get("/:fileName", async (c, next) => {
    const candidate = resolveStaticFile(c.req.path);
    if (
      !candidate ||
      extname(candidate) === "" ||
      !isServableStaticFile(candidate)
    ) {
      return next();
    }
    const file = Bun.file(candidate);
    return new Response(file, {
      headers: { "Content-Type": file.type || "application/octet-stream" },
    });
  });

  // 非 /v1/* 未命中文件统一回退 index.html（含 /sessions 等无扩展名 SPA 路由）。
  // 含扩展名的畸形路径与 .. 穿越请求仍拒绝，避免把静态文件探测伪装成页面。
  app.get("*", async (c) => {
    const requested = decodeRequestPath(c.req.path);
    if (requested === null || resolveStaticFile(c.req.path) === null) {
      return c.notFound();
    }
    if (
      requested.includes("..") ||
      requested === "/v1" ||
      requested.startsWith("/v1/") ||
      requested.startsWith("/assets/") ||
      extname(requested) !== ""
    ) {
      return c.notFound();
    }
    const indexPath = join(staticRoot, "index.html");
    if (existsSync(indexPath)) {
      const html = await Bun.file(indexPath).text();
      return c.html(html);
    }
    return c.notFound();
  });
}

// 单进程模式（SAHAI_STATIC_DIR 已设置）必须由 CLI 的同一个公开端口同时提供
// 静态资源与 API；开发态仍允许 API_PORT 指向独立后端端口供 Vite 代理使用。
const portText = isProduction
  ? process.env.PORT || "49381"
  : process.env.API_PORT || "49382";
const parsedPort = Number.parseInt(portText, 10);
const port =
  Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
    ? parsedPort
    : isProduction
      ? 49381
      : 49382;
/**
 * 默认绑 `::`（IPv6 双栈），本机实测三种写法全通：
 *   127.0.0.1 ✅ / localhost ✅ / [::1] ✅
 * 若用默认的 `localhost`，Windows 只解析到 ::1，浏览器/curl 走 127.0.0.1
 * 就会 Connection refused —— 这是之前「页面打不开」的一层原因。
 */
const hostname = process.env.HOST || "::";

export const server = Bun.serve({
  port,
  hostname,
  // SSE 心跳周期为 30s 且 MCP ask 审批最长等待 60s，将 idleTimeout 设为 120s
  // （高于默认 10s，同时避免 0 导致空闲 REST 连接永不回收）。
  idleTimeout: 120,
  fetch: app.fetch,
});

// 注意：不要再导出 `export default { port, fetch }`。
// Bun 1.4 在 `bun run <entry>` 时会自动对符合 server config 的 default export
// 再调一次 Bun.serve()（日志 "Started development server" 即来自 bun:main），
// 与上面的显式 Bun.serve 抢同一端口，Windows 下会 double-bind 或直接 EADDRINUSE，
// 表现为端口在监听但请求随机落空 / 永不响应。此处只保留单一显式 serve。

// live_sessions_bridge：只读探测 + 发现循环（不阻塞 HTTP 服务启动）
bootstrapLiveSessions().catch((error: unknown) => {
  // 凭证与正文绝不落日志
  console.error("[live-sessions] bootstrap failed:", redact(String(error)));
});
