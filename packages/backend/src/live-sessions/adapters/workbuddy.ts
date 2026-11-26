/**
 * WorkBuddyAdapter。
 *
 * - `discover()`：只读 `sessions/*.json` + `app/sessions.json`（**不经过 401 网关**，
 *   readChannelState 恒 ok）；`sessions/<pid>.json.sessionId` 与
 *   `app/sessions.json[].conversationId` 与 `<conversationId>.jsonl` 是同一 UUID，
 *   统一以 `conversation:<id>` 命名空间 merge，`pid:<pid>` 仅用于存活判定（U7）。
 * - `subscribe()` **必须同时挂两路**（§5.7）：
 *   ① `sessions/*.json` 目录 mtime（发现/存活）
 *   ② `projects/<cwd-slug>/<conversationId>.jsonl` 追加写 byte-offset tail（V 本地正文通道，
 *      优先于需凭证的 `/api/v1/runs/{runId}/stream`）。
 * - 控制类出站强制 `assertLoopback()` + Bearer；只读发现不带凭证。
 * - `send()` → `POST /api/v1/sessions/{id}/reply {text}`（「不占用 ACP writer」，S 级契约）；
 *   `abort()` → `POST /api/v1/runs/{runId}/cancel`（与 send 同等实现，仍受隔离门控）；
 *   `resume()` → unsupported（派生新 run 属 fallback，未经隔离验证不启用）。
 * - 显式排除 `tasks/<id>/1.json`（任务清单），由 JsonlTailService 保证。
 */
import {
  existsSync,
  type FSWatcher,
  readdirSync,
  readFileSync,
  watch,
} from "node:fs";
import { join } from "node:path";
import type { Capability } from "../../../../shared/index.js";
import {
  STALE_THRESHOLD_MS,
  WB_APP_SESSIONS,
  WB_DEFAULT_ENDPOINT,
  WB_FILE_POLL_MS,
  WB_HTTP_ENDPOINTS,
  WB_SESSIONS_DIR,
  WB_TAIL_POLL_MS,
} from "../config";
import { bearerAuth, resolveSecret, safeGet } from "../secrets";
import { jsonlTailService } from "../transcript";
import type {
  ActionResult,
  AuthResult,
  DiscoveredSession,
  ProbeResult,
  RawEvent,
  RawTranscriptRecord,
  ResolvedConfig,
  SessionSourceAdapter,
} from "./types.js";

function readJsonFile(path: string): unknown | null {
  if (!existsSync(path)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}

function asString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function toIso(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === "string") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function nowIso(): string {
  return new Date().toISOString();
}

/** U7：非 manual（<pid>.json）用 pid 存活性判定 */
function isPidAlive(pid: number | null): boolean {
  if (pid === null || !Number.isFinite(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 表示进程存在但属于另一权限域，不能当作进程已退出；
    // 与 discovery.computeStale 的判定保持一致。
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function failedResult(
  errorCode: ActionResult["errorCode"],
  hint: string,
): ActionResult {
  return {
    ok: false,
    statusHint: hint,
    pathKind: "native",
    fallbackNote: null,
    errorCode,
    runId: null,
    sourceAck: false,
    observable: null,
  };
}

interface HistoricalSession {
  conversationId: string;
  workDir: string | null;
  startedAt: string | null;
}

function readHistoricalSessions(): Map<string, HistoricalSession> {
  const map = new Map<string, HistoricalSession>();
  const data = readJsonFile(WB_APP_SESSIONS) as {
    sessions?: Array<Record<string, unknown>>;
  } | null;
  const list = Array.isArray(data?.sessions) ? data.sessions : [];
  for (const item of list) {
    const conversationId = asString(item.conversationId);
    if (!conversationId) {
      continue;
    }
    map.set(conversationId, {
      conversationId,
      workDir: asString(item.workDir),
      startedAt: toIso(item.startedAt),
    });
  }
  return map;
}

/** 从 `conversation:<uuid>` / raw 中提取同一 UUID */
function conversationIdOf(session: DiscoveredSession): string | null {
  const raw = session.raw ?? {};
  const candidate =
    asString(raw.conversationId) ??
    asString(raw.sessionId) ??
    (session.externalSessionId.startsWith("conversation:")
      ? session.externalSessionId.slice("conversation:".length)
      : null);
  return candidate;
}

async function fetchJson(
  url: string,
  authorization: string,
  init: RequestInit,
): Promise<{
  status: number;
  ok: boolean;
  body: Record<string, unknown> | null;
}> {
  // 出站前强制 loopback 守卫（非 loopback 直接抛错，不发请求）
  assertLoopbackChecked(url);
  try {
    const response = await fetch(url, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: authorization,
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(3000),
    });
    let body: Record<string, unknown> | null = null;
    try {
      body = (await response.json()) as Record<string, unknown>;
    } catch {
      body = null;
    }
    return { status: response.status, ok: response.ok, body };
  } catch {
    return { status: 0, ok: false, body: null };
  }
}

function assertLoopbackChecked(url: string): void {
  const parsed = new URL(url);
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const allowed =
    host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!allowed) {
    throw new Error("NON_LOOPBACK_REJECTED：非 loopback 端点已阻止出站");
  }
}

export class WorkBuddyAdapter implements SessionSourceAdapter {
  readonly id = "workbuddy";
  readonly label = "WorkBuddy 本地会话";

  /** sessions 目录 mtime 上次发出的心跳快照，避免重复 meta 事件刷屏 */
  private readonly lastMetaBySession = new Map<string, string>();

  async discover(): Promise<DiscoveredSession[]> {
    const now = nowIso();
    const historical = readHistoricalSessions();
    const sessions: DiscoveredSession[] = [];
    const seen = new Set<string>();
    let sessionFiles: string[] = [];
    try {
      sessionFiles = readdirSync(WB_SESSIONS_DIR).filter((name) =>
        name.endsWith(".json"),
      );
    } catch {
      // 目录不可读：仍可返回历史会话（保留最后快照，不静默空列表由 health 表达）
      sessionFiles = [];
    }

    for (const file of sessionFiles) {
      const data = readJsonFile(join(WB_SESSIONS_DIR, file));
      if (!data || typeof data !== "object") {
        continue;
      }
      const record = data as Record<string, unknown>;
      const pid =
        typeof record.pid === "number"
          ? record.pid
          : Number.parseInt(file.replace(/\.json$/, ""), 10);
      const sessionId = asString(record.sessionId);
      const conversationId = sessionId ?? `pid-${pid}`;
      const history = historical.get(conversationId);
      const cwd = asString(record.cwd) ?? history?.workDir ?? null;
      const kind = asString(record.kind) ?? "unknown";
      const endpoint = asString(record.endpoint) ?? WB_DEFAULT_ENDPOINT;
      const lastHeartbeat = toIso(record.lastHeartbeat);
      const pidAlive = isPidAlive(pid);
      const heartbeatExpired =
        lastHeartbeat !== null &&
        Date.now() - new Date(lastHeartbeat).getTime() > STALE_THRESHOLD_MS;
      const stale = !pidAlive && (lastHeartbeat === null || heartbeatExpired);
      // 保守推导：不臆造 running；有存活 pid 才视为 running
      const normalizedState = pidAlive
        ? "running"
        : stale
          ? "ended"
          : "unknown";
      // 同一 UUID merge 到 conversation:<id>；pid 文件只用于存活判定
      const externalSessionId = `conversation:${conversationId}`;
      seen.add(conversationId);
      sessions.push({
        source: this.id,
        externalSessionId,
        title: history?.conversationId
          ? `WorkBuddy 会话 ${conversationId.slice(0, 8)}`
          : `WorkBuddy 会话 ${conversationId.slice(0, 8)}`,
        sourceStatus: kind,
        normalizedState,
        cwd,
        endpoint,
        pid: Number.isFinite(pid) ? pid : null,
        startedAt: history?.startedAt ?? null,
        updatedAt: lastHeartbeat ?? now,
        lastSeenAt: now,
        lastHeartbeat,
        capabilityNotes: stale ? "源文件已 stale，保留最后快照" : null,
        readChannelState: "ok",
        raw: {
          conversationId,
          sessionId,
          kind,
          mode: asString(record.mode),
          pid,
          sessionFile: file,
          stale,
          runId: asString(record.runId),
        },
      });
    }

    // 历史会话（app/sessions.json 中没有对应实时 pid 文件）→ 保留快照、标 stale
    for (const history of historical.values()) {
      if (seen.has(history.conversationId)) {
        continue;
      }
      sessions.push({
        source: this.id,
        externalSessionId: `conversation:${history.conversationId}`,
        title: `WorkBuddy 会话 ${history.conversationId.slice(0, 8)}`,
        sourceStatus: "historical",
        normalizedState: "ended",
        cwd: history.workDir,
        endpoint: WB_DEFAULT_ENDPOINT,
        pid: null,
        startedAt: history.startedAt,
        updatedAt: history.startedAt ?? now,
        lastSeenAt: now,
        lastHeartbeat: null,
        capabilityNotes: "历史会话（无实时 pid 文件），保留最后快照",
        readChannelState: "ok",
        raw: {
          conversationId: history.conversationId,
          sessionId: history.conversationId,
          kind: "historical",
          stale: true,
        },
      });
    }
    return sessions;
  }

  /**
   * 同时挂两路：
   * ① sessions/*.json 目录 mtime（发现/存活）
   * ② projects/<cwd-slug>/<conversationId>.jsonl byte-offset tail（V 本地正文通道）
   */
  subscribe(
    session: DiscoveredSession,
    onEvent: (event: RawEvent) => void,
  ): () => void {
    const timers: ReturnType<typeof setInterval>[] = [];
    let watcher: FSWatcher | null = null;

    const emitMeta = (): void => {
      const now = nowIso();
      const key = session.externalSessionId;
      // 只在秒级心跳变化时发一条状态事件，避免刷屏
      const bucket = now.slice(0, 16);
      if (this.lastMetaBySession.get(key) === bucket) {
        return;
      }
      this.lastMetaBySession.set(key, bucket);
      onEvent({
        dedupeKey: `workbuddy:${key}:sessions-watch:${bucket}`,
        sourceRecordId: `sessions-watch-${bucket}`,
        parentId: null,
        recordType: "sahai-watch",
        kind: "meta",
        role: null,
        content: null,
        cwd: session.cwd,
        sourceTs: now,
      });
    };

    try {
      watcher = watch(WB_SESSIONS_DIR, () => emitMeta());
    } catch {
      watcher = null; // fs.watch 不可用时回退到纯轮询
    }
    timers.push(setInterval(emitMeta, WB_FILE_POLL_MS));

    // jsonl 追加写正文 tail：确定性可用的本地只读通道（≤2s）
    timers.push(
      setInterval(() => {
        jsonlTailService.tail(session, (record) => onEvent(record));
      }, WB_TAIL_POLL_MS),
    );
    // 立即执行一次，避免首个 1s 空窗
    jsonlTailService.tail(session, (record) => onEvent(record));

    return () => {
      for (const timer of timers) {
        clearInterval(timer);
      }
      watcher?.close();
    };
  }

  /** 委托 JsonlTailService 的 byte-offset 增量 tail */
  tailTranscript(
    session: DiscoveredSession,
    onRecord: (record: RawTranscriptRecord) => void,
  ): () => void {
    const timer = setInterval(() => {
      jsonlTailService.tail(session, onRecord);
    }, WB_TAIL_POLL_MS);
    jsonlTailService.tail(session, onRecord);
    return () => clearInterval(timer);
  }

  getCapabilities(_session: DiscoveredSession): Capability[] {
    // S 级静态契约、写执行未实弹 → 一律 unknown 置灰（AC-9）
    return [
      {
        action: "message",
        state: "unknown",
        reason: "该动作尚未验证（S 级静态契约，写执行未在隔离会话实弹）",
        fallback: false,
      },
      {
        action: "abort",
        state: "unknown",
        reason: "该动作尚未验证（S 级静态契约，写执行未在隔离会话实弹）",
        fallback: false,
      },
      {
        action: "resume",
        state: "unknown",
        reason: "该动作尚未验证（POST /runs 会派生新 run，属 fallback）",
        fallback: true,
        fallbackNote: "已创建新 run（非原会话继续）",
      },
      {
        action: "attach",
        state: "unsupported",
        reason: "WorkBuddy 未提供程序化 attach 通道",
        fallback: false,
      },
    ];
  }

  /** 只读 GET /api/v1/status（仅在凭证就绪时；未配置 → auth_required，绝不静默） */
  async authenticate(config: ResolvedConfig): Promise<AuthResult> {
    const resolved = resolveSecret(this.id);
    if (!resolved.password) {
      return {
        state: "auth_required",
        reason:
          "需凭证：未配置且自动读取未开启（AC-21）。请通过 PUT /v1/external-sessions/config 手工配置",
        probedAt: nowIso(),
      };
    }
    const endpoint =
      config.endpoint ?? resolved.endpoint ?? WB_DEFAULT_ENDPOINT;
    const url = `${endpoint.replace(/\/$/, "")}${WB_HTTP_ENDPOINTS.status}`;
    try {
      const result = await safeGet(url, bearerAuth(resolved.password));
      if (result.status === 401) {
        return {
          state: "auth_required",
          reason: "AUTH_REQUIRED：凭证无效或缺失，请通过 PUT /config 手工配置",
          probedAt: nowIso(),
        };
      }
      if (result.status === 200) {
        return { state: "ok", reason: null, probedAt: nowIso() };
      }
      return {
        state: "unreachable",
        reason: `控制链路不可达：${result.error ?? `HTTP ${result.status}`}`,
        probedAt: nowIso(),
      };
    } catch (error) {
      return {
        state: "unreachable",
        reason:
          error instanceof Error
            ? error.message
            : "控制链路探测失败（已阻止出站）",
        probedAt: nowIso(),
      };
    }
  }

  async health(): Promise<ProbeResult> {
    const config = resolveSecret(this.id);
    const endpoint = config.endpoint ?? WB_DEFAULT_ENDPOINT;
    const filesOk = existsSync(WB_SESSIONS_DIR) || existsSync(WB_APP_SESSIONS);
    let controlAuthState: ProbeResult["controlAuthState"] = "auth_required";
    let controlDegradeReason: string | null =
      "需凭证：未配置且自动读取未开启（AC-21），只读发现不受影响";
    if (config.password) {
      try {
        const result = await safeGet(
          `${endpoint.replace(/\/$/, "")}${WB_HTTP_ENDPOINTS.health}`,
          bearerAuth(config.password),
        );
        if (result.status === 200) {
          controlAuthState = "ok";
          controlDegradeReason = null;
        } else if (result.status === 401) {
          controlAuthState = "auth_required";
          controlDegradeReason =
            "AUTH_REQUIRED：凭证无效，请通过 PUT /config 手工配置";
        } else {
          controlAuthState = "unreachable";
          controlDegradeReason = `控制链路不可达：HTTP ${result.status}`;
        }
      } catch (error) {
        controlAuthState = "unreachable";
        controlDegradeReason =
          error instanceof Error ? error.message : "控制链路探测失败";
      }
    }
    return {
      // 只读发现走本地文件，恒 ok，不依赖 401 网关
      readChannelState: filesOk ? "ok" : "unreachable",
      controlAuthState,
      readDegradeReason: filesOk ? null : "本地 sessions 目录不可达",
      controlDegradeReason,
      probedAt: nowIso(),
      version: null,
    };
  }

  /** 原生注入当前活跃会话：POST /api/v1/sessions/{id}/reply {text}（不占用 ACP writer） */
  async send(session: DiscoveredSession, text: string): Promise<ActionResult> {
    const config = resolveSecret(this.id);
    if (!config.password) {
      return failedResult(
        "AUTH_REQUIRED",
        "需凭证：WorkBuddy 控制通道需要 Bearer 凭证",
      );
    }
    const conversationId = conversationIdOf(session);
    if (!conversationId) {
      return failedResult("PROBE_UNKNOWN", "未解析到 conversationId，拒绝出站");
    }
    const endpoint = config.endpoint ?? WB_DEFAULT_ENDPOINT;
    const url = `${endpoint.replace(/\/$/, "")}${WB_HTTP_ENDPOINTS.reply(conversationId)}`;
    let response: {
      status: number;
      ok: boolean;
      body: Record<string, unknown> | null;
    };
    try {
      response = await fetchJson(url, bearerAuth(config.password), {
        method: "POST",
        body: JSON.stringify({ text }),
      });
    } catch (error) {
      return failedResult(
        "TRANSPORT_ERROR",
        error instanceof Error ? error.message : "出站被拒绝",
      );
    }
    if (response.status === 401) {
      return failedResult("AUTH_REQUIRED", "AUTH_REQUIRED：凭证无效或缺失");
    }
    if (response.status === 409) {
      // 409「不是当前活跃会话」→ failed；不自动派生 /runs（避免静默 fallback）
      return failedResult(
        "TRANSPORT_ERROR",
        "非当前活跃会话（HTTP 409），未派生新 run",
      );
    }
    if (!response.ok) {
      return failedResult(
        "TRANSPORT_ERROR",
        `注入未获受理（HTTP ${response.status}）`,
      );
    }
    const delivered = response.body?.delivered === true;
    if (!delivered) {
      // 「命令没抛异常」不得判成功：源侧未给 delivered:true
      return failedResult(
        "TRANSPORT_ERROR",
        "源侧未返回 delivered:true，不判成功",
      );
    }
    return {
      ok: true,
      statusHint: "源侧 delivered:true（POST /api/v1/sessions/{id}/reply）",
      pathKind: "native",
      fallbackNote: null,
      errorCode: null,
      runId: null,
      sourceAck: true,
      observable: {
        provider: "workbuddy",
        session,
        endpoint,
        authorization: bearerAuth(config.password),
        runId: null,
        sourceAck: true,
        baseline: { replyDelivered: true },
        actionCreatedAt: nowIso(),
        content: text,
        kiloPrefix: "",
      },
    };
  }

  /**
   * D2 收口：abort 与 send 同等实现。
   * `POST /api/v1/runs/{runId}/cancel` 作用于 run；runId 从源侧 `/api/v1/status`
   * 的活跃 run 字段或会话 raw 解析，找不到则拒绝出站（不臆造、不误取消）。
   */
  async abort(session: DiscoveredSession): Promise<ActionResult> {
    const config = resolveSecret(this.id);
    if (!config.password) {
      return failedResult(
        "AUTH_REQUIRED",
        "需凭证：WorkBuddy 控制通道需要 Bearer 凭证",
      );
    }
    const endpoint = config.endpoint ?? WB_DEFAULT_ENDPOINT;
    const authorization = bearerAuth(config.password);
    let runId = asString(session.raw?.runId);
    if (!runId) {
      try {
        const status = await safeGet(
          `${endpoint.replace(/\/$/, "")}${WB_HTTP_ENDPOINTS.status}`,
          authorization,
        );
        const body = status.body as Record<string, unknown> | null;
        runId =
          asString(body?.activeRunId) ??
          asString(body?.runId) ??
          asString(body?.activeSessionId);
      } catch {
        runId = null;
      }
    }
    if (!runId) {
      return failedResult(
        "PROBE_UNKNOWN",
        "未找到可取消的 runId（/api/v1/runs/{runId}/cancel 作用于 run），拒绝出站",
      );
    }
    const url = `${endpoint.replace(/\/$/, "")}${WB_HTTP_ENDPOINTS.cancelRun(runId)}`;
    let response: {
      status: number;
      ok: boolean;
      body: Record<string, unknown> | null;
    };
    try {
      response = await fetchJson(url, authorization, {
        method: "POST",
        body: JSON.stringify({}),
      });
    } catch (error) {
      return failedResult(
        "TRANSPORT_ERROR",
        error instanceof Error ? error.message : "出站被拒绝",
      );
    }
    if (response.status === 401) {
      return failedResult("AUTH_REQUIRED", "AUTH_REQUIRED：凭证无效或缺失");
    }
    if (!response.ok) {
      return failedResult(
        "TRANSPORT_ERROR",
        `取消未获受理（HTTP ${response.status}）`,
      );
    }
    const status = asString(response.body?.status);
    if (status && status !== "cancelled") {
      return failedResult(
        "TRANSPORT_ERROR",
        `源侧未确认 cancelled（status=${status}）`,
      );
    }
    return {
      ok: true,
      statusHint: `源侧确认 cancelled（POST /api/v1/runs/${runId}/cancel）`,
      pathKind: "native",
      fallbackNote: null,
      errorCode: null,
      runId,
      sourceAck: true,
      observable: {
        provider: "workbuddy",
        session,
        endpoint,
        authorization,
        runId,
        sourceAck: true,
        baseline: { runId },
        actionCreatedAt: nowIso(),
        content: null,
        kiloPrefix: "",
      },
    };
  }

  /** 派生新 run 属 fallback 且效果 U；未经隔离验证不启用 */
  async resume(
    _session: DiscoveredSession,
    _text?: string,
  ): Promise<ActionResult> {
    return {
      ok: false,
      statusHint:
        "WorkBuddy resume 会派生新 run（fallback），未经隔离验证不启用",
      pathKind: "fallback",
      fallbackNote: "已创建新 run（非原会话继续）",
      errorCode: "UNSUPPORTED",
      runId: null,
      sourceAck: false,
      observable: null,
    };
  }
}

export const workbuddyAdapter = new WorkBuddyAdapter();
