/**
 * `/v1/external-sessions` Hono 路由（架构 §5.3）。
 *
 * 响应格式沿用仓库约定：成功 = 裸数据（对象/数组），
 * 失败 = `{error:{code,message,details?}}`（lib/errors.ts）。
 * 凭证值绝不出现在任何响应 / 日志 / SSE；`GET /config` 只回状态。
 */
import { Hono } from "hono";
import {
  type CreateActionInput,
  type UpdateConfigInput,
  CreateActionInput as CreateActionInputSchema,
  UpdateConfigInput as UpdateConfigInputSchema,
  type Diagnostics,
  type LiveSessionEvent,
} from "../../../shared/index.js";
import {
  SSE_HEARTBEAT_MS,
  SSE_KEY,
  isMockSourceEnabled,
} from "../live-sessions/config";
import {
  SSE_SUBSCRIPTION_KEY,
  subscribeLiveSessions,
} from "../live-sessions/events";
import { createSSEStream } from "../lib/sse";
import {
  badRequest,
  createErrorResponse,
  internalError,
  notFound,
} from "../lib/errors";
import { kiloAdapter } from "../live-sessions/adapters/kilo";
import { listAdapterIds } from "../live-sessions/adapters/index";
import {
  ActionValidationError,
  SessionNotFoundError,
  actionService,
} from "../live-sessions/actions";
import { discoveryService } from "../live-sessions/discovery";
import { adoptRunningKiloServes } from "../live-sessions/kilo-discovery";
import { probeService } from "../live-sessions/probe";
import {
  LoopbackRejectionError,
  getConfigStatus,
  getConfigStatuses,
  loadConfigs,
  redact,
  updateConfig,
} from "../live-sessions/secrets";
import { liveSessionStore } from "../live-sessions/store";
import { jsonlTailService } from "../live-sessions/transcript";

const app = new Hono();

// ---------------------------------------------------------------------------
// 静态端点（必须先于 /:id 注册）
// ---------------------------------------------------------------------------

/** GET / — 初始快照；无凭证字段 */
app.get("/", async (c) => {
  const includeStaleRaw = c.req.query("includeStale");
  const includeStale =
    includeStaleRaw === undefined
      ? undefined
      : includeStaleRaw === "true"
        ? true
        : includeStaleRaw === "false"
          ? false
          : undefined;
  const limitRaw = Number.parseInt(c.req.query("limit") ?? "", 10);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined;
  const source = c.req.query("source") || undefined;
  const excludeSources = isMockSourceEnabled() ? [] : ["mock"];
  const { sessions, totalCount, staleCount } =
    await liveSessionStore.listWithCounts({
      includeStale,
      limit,
      source,
      excludeSources,
    });
  return c.json({ sessions, totalCount, staleCount });
});

/** GET /health — 只读 / 控制分离的健康条 */
app.get("/health", (c) => {
  const snapshot = probeService.getHealthSnapshot();
  if (isMockSourceEnabled()) return c.json(snapshot);
  return c.json({
    ...snapshot,
    sources: snapshot.sources.filter((item) => item.source !== "mock"),
  });
});

/** GET /config — 仅状态，绝不回显凭证值；开放 source 包含运行时注册的新适配器 */
app.get("/config", (c) => {
  const sources = getConfigStatuses().filter(
    (item) => isMockSourceEnabled() || item.source !== "mock",
  );
  for (const id of listAdapterIds()) {
    if (!sources.some((item) => item.source === id)) {
      sources.push(getConfigStatus(id));
    }
  }
  return c.json({ sources });
});

/** PUT /config — 非 loopback → 400 NON_LOOPBACK_REJECTED 且不出站 */
app.put("/config", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = UpdateConfigInputSchema.safeParse(body);
  if (!parsed.success) {
    return badRequest(c, "Invalid config payload", {
      issues: parsed.error.issues.map((issue) => issue.message),
    });
  }
  try {
    const result = await updateConfig(parsed.data as UpdateConfigInput);
    // 配置变更后刷新 Kilo HTTP 分支（避免持有旧凭证）与正文落库门控
    if (parsed.data.source === "kilo") kiloAdapter.refreshHttpBranch();
    if (parsed.data.storeTranscript !== undefined) {
      jsonlTailService.setStoreTranscript(parsed.data.storeTranscript);
    }
    return c.json(result);
  } catch (error) {
    if (error instanceof LoopbackRejectionError) {
      return c.json(
        createErrorResponse("NON_LOOPBACK_REJECTED", redact(error.message)),
        400,
      );
    }
    return internalError(c, redact(String(error)));
  }
});

/** POST /probe — 手动重探测（只发 GET）；含 Kilo 401→200 + sahai-boot authenticate() */
app.post("/probe", async (c) => {
  try {
    await loadConfigs();
    const sources = await probeService.runAll();
    return c.json({ sources });
  } catch (error) {
    return internalError(c, redact(String(error)));
  }
});

/**
 * POST /discover — 手动触发 AUTO-TAKEOVER：发现并采纳本机运行中的 Kilo serve。
 * 响应不含任何密码明文（仅 reason / pid / port 元信息）。
 */
app.post("/discover", async (c) => {
  try {
    const result = await adoptRunningKiloServes();
    return c.json(result);
  } catch (error) {
    return internalError(c, redact(String(error)));
  }
});

/** GET /diagnostics — 诊断面板（D-A / D-B）；绝不返回凭证值 */
app.get("/diagnostics", (c) => {
  const diagnostics: Diagnostics = probeService.diagnostics();
  return c.json(diagnostics);
});

/** GET /stream — SSE text/event-stream，全局键 live-sessions */
app.get("/stream", (c) => {
  return createSSEStream<LiveSessionEvent>(c, {
    subscriptionKey: SSE_KEY,
    subscribe: subscribeLiveSessions,
    getEventType: (event) => event.type,
    connectedData: { subscriptionKey: SSE_SUBSCRIPTION_KEY },
    heartbeatInterval: SSE_HEARTBEAT_MS,
  });
});

// ---------------------------------------------------------------------------
// 会话级端点
// ---------------------------------------------------------------------------

/** GET /:id/transcript — 内存窗口（默认不落库全文） */
app.get("/:id/transcript", async (c) => {
  const id = c.req.param("id");
  const session = await liveSessionStore.get(id);
  if (!session) return notFound(c, "External session");
  const rawLimit = Number.parseInt(c.req.query("limit") ?? "200", 10);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 200;
  const window = jsonlTailService.windowAsEvents(
    session.id,
    limit,
    session.externalSessionId,
  );
  // storeTranscript=true 时内存窗口可能已淘汰，回退到库中的元信息事件
  let records = window.records;
  if (records.length === 0 && session.storeTranscript) {
    records = await liveSessionStore.listEvents(id, limit);
  }
  return c.json({
    records,
    mode: session.transcriptMode,
    truncated: window.truncated,
  });
});

/** GET /:id/actions — 动作回执 */
app.get("/:id/actions", async (c) => {
  const id = c.req.param("id");
  const session = await liveSessionStore.get(id);
  if (!session) return notFound(c, "External session");
  const messages = await liveSessionStore.listMessages(id);
  return c.json({ messages });
});

/** POST /:id/actions — D-A 前置隔离门控；202 { message }（pending） */
app.post("/:id/actions", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = CreateActionInputSchema.safeParse(body);
  if (!parsed.success) {
    return badRequest(c, "Invalid action payload", {
      issues: parsed.error.issues.map((issue) => issue.message),
    });
  }
  try {
    const message = await actionService.dispatch(
      id,
      parsed.data as CreateActionInput,
    );
    return c.json({ message }, 202);
  } catch (error) {
    if (error instanceof SessionNotFoundError) {
      return notFound(c, "External session");
    }
    if (error instanceof ActionValidationError) {
      return badRequest(c, error.message);
    }
    return internalError(c, redact(String(error)));
  }
});

/** POST /:id/stop-watching — 仅解除 sahai 订阅，UI 明示「非中止」 */
app.post("/:id/stop-watching", (c) => {
  const id = c.req.param("id");
  const result = discoveryService.stopWatching(id);
  return c.json(result);
});

/** GET /:id — 详情；events 为元信息事件 */
app.get("/:id", async (c) => {
  const id = c.req.param("id");
  const session = await liveSessionStore.get(id);
  if (!session) return notFound(c, "External session");
  const events = await liveSessionStore.listEvents(id);
  const messages = await liveSessionStore.listMessages(id);
  return c.json({ session, events, messages });
});

export default app;
