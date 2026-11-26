/**
 * KiloAdapter + KiloProtectedHttp（D-B）。
 *
 * - CLI 分支：`kilo session list --format json --all` 免鉴权只读发现（V）。
 * - `subscribe()`：`kilo export --sanitize <id>` 是 **全量快照**，
 *   源侧没有增量通道；这里只是**在 sahai 侧按 message.id / time 差分**
 *   产出增量 patch（U4/U8 V，审查第 5 点）。切勿把 sahai 侧差分写成源侧增量。
 * - D-B 受保护 HTTP 分支：端点全部来自 1.15 的 shipped SDK 客户端字符串
 *   （`KILO_HTTP_ENDPOINTS`），**S 级 / 未实弹**；前缀 `/session/*` 与
 *   `/api/session/*` 二义性以带凭证 401→200 实跑为准，不硬编码猜测。
 * - 拿到密码并实跑 401→200 之前，send/abort 一律 `unknown` 置灰
 *   （原因「需凭证且尚未验证」），绝不提前写成 verified/可用。
 * - `DELETE /session/{id}` = 删记录不停进程，**绝不顶替 abort**（U6 V）。
 */
import { existsSync } from "node:fs";
import type { Capability } from "../../../../shared/index.js";
import { buildEventDedupeKey } from "../../../../shared/index.js";
import {
  KILO_ALLOW_PROCESS_SPAWN,
  KILO_BIN,
  KILO_HTTP_ENDPOINTS,
  KILO_HTTP_PREFIX_CANDIDATES,
  KILO_POLL_MS,
} from "../config";
import {
  assertLoopback,
  getCachedConfig,
  kiloBasicAuth,
  redact,
  safeGet,
} from "../secrets";
import type {
  ActionResult,
  AuthResult,
  DiscoveredSession,
  ProbeResult,
  RawEvent,
  ResolvedConfig,
  SessionSourceAdapter,
} from "./types.js";

// ---------------------------------------------------------------------------
// CLI 只读封装
// ---------------------------------------------------------------------------

/**
 * 解析可执行 kilo CLI 路径。
 *
 * Windows 注意：npm 全局装的 `kilo`（无扩展名）是 `#!/bin/sh` 脚本，
 * Windows 下 `CreateProcess` / `Bun.spawnSync` 无法直接 exec（ENOENT）。
 * 必须经 `.cmd` 包装器（或显式 `cmd /c`）才能跑。故 Windows 优先 `.cmd`。
 *
 * `KILO_BIN` 默认值为裸命令名 `kilo`：此时用 `Bun.which()` 从 PATH 解析出
 * 真实可执行文件（Windows 上返回 `.cmd` 包装器），再按平台补扩展名候选；
 * 显式配置绝对路径（env KILO_BIN）时保持原有「路径 + 扩展名」语义。
 */
function kiloCommand(): string {
  const configured = KILO_BIN;
  const isBareName = !(configured.includes("/") || configured.includes("\\"));
  const resolved = isBareName
    ? (Bun.which(configured) ?? configured)
    : configured;
  // Windows：裸 `kilo`（无扩展名 shim）存在但 CreateProcess/Bun.spawnSync 无法直接 exec
  // （ENOENT），故必须把可执行的 .cmd / .exe 放在裸路径之前优先返回。
  const base =
    process.platform === "win32"
      ? resolved.replace(/\.(cmd|exe|ps1)$/i, "")
      : resolved;
  const candidates =
    process.platform === "win32"
      ? [`${base}.cmd`, `${base}.exe`, `${base}.ps1`, resolved]
      : [resolved, `${resolved}.sh`];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return resolved;
}

interface CliResult {
  stdout: string;
  exitCode: number;
}

/**
 * `kilo.cmd` 单次约 3.5s（Windows 经 cmd.exe 启动）。绝不能用 Bun.spawnSync：
 * 它会同步堵死 Bun 的单线程事件循环，Bun.serve 的 fetch 永远排不上队，
 * 表现为「HTTP 连接建立但永不响应」。必须异步非阻塞 + 超时兜底。
 */
const KILO_CLI_TIMEOUT_MS = 10000;

async function runKilo(args: string[]): Promise<CliResult | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const proc = Bun.spawn([kiloCommand(), ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // 已退出，忽略
        }
        resolve(null);
      }, KILO_CLI_TIMEOUT_MS);
    });
    const work = (async (): Promise<CliResult> => {
      // stderr 必须排空，否则管道写满会反向卡住子进程
      const [stdout, , exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, exitCode };
    })();
    return await Promise.race([work, timeout]);
  } catch {
    return null;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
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

function asString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function nowIso(): string {
  return new Date().toISOString();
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

// ---------------------------------------------------------------------------
// HTTP 请求工具（写端点只在用户显式于隔离会话点击时调用；探针全程只读 GET）
// ---------------------------------------------------------------------------

interface HttpResult {
  status: number;
  ok: boolean;
  body: unknown;
}

async function postJson(
  rawUrl: string,
  authorization: string,
  body: unknown,
): Promise<HttpResult> {
  assertLoopback(rawUrl);
  try {
    const response = await fetch(rawUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: authorization,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    return { status: response.status, ok: response.ok, body: parsed };
  } catch {
    return { status: 0, ok: false, body: null };
  }
}

async function deleteJson(
  rawUrl: string,
  authorization: string,
): Promise<HttpResult> {
  assertLoopback(rawUrl);
  try {
    const response = await fetch(rawUrl, {
      method: "DELETE",
      headers: { Authorization: authorization },
      signal: AbortSignal.timeout(3000),
    });
    return { status: response.status, ok: response.ok, body: null };
  } catch {
    return { status: 0, ok: false, body: null };
  }
}

// ---------------------------------------------------------------------------
// KiloProtectedHttp（端点全部来自 1.15 实地定位，S 级 / 未实弹）
// ---------------------------------------------------------------------------

export type KiloProbeStatus = "not-run" | "401" | "200" | "auth_required";

export class KiloProtectedHttp {
  /** 真实 server 暴露哪套前缀由 401→200 实跑结果决定，初始 "" 不写死 */
  private prefix = "";
  private verified = false;
  private lastProbe: KiloProbeStatus = "not-run";
  private readonly config: ResolvedConfig;

  constructor(config: ResolvedConfig) {
    this.config = config;
  }

  get isVerified(): boolean {
    return this.verified;
  }

  get probeStatus(): KiloProbeStatus {
    return this.lastProbe;
  }

  get effectivePrefix(): string {
    return this.prefix;
  }

  private base(): string {
    return (this.config.endpoint ?? "").replace(/\/$/, "");
  }

  /** 非 loopback 直接抛错且不出站 */
  private buildUrl(path: string, prefix = this.prefix): string {
    const url = `${this.base()}${prefix}${path}`;
    assertLoopback(url);
    return url;
  }

  private basicHeader(): string {
    if (!this.config.password) {
      throw new Error("Kilo 未配置凭证，不能构造 Basic 鉴权头");
    }
    return kiloBasicAuth(this.config.password, this.config.username);
  }

  private getAuth(): string | null {
    return this.config.password
      ? kiloBasicAuth(this.config.password, this.config.username)
      : null;
  }

  /**
   * D-B 实现期验收：带真实凭证做一次 401 → 200 验证（**只发 GET**）。
   * 依次尝试 `/session/*` 与 `/api/session/*` 两套前缀，以实跑结果为准。
   * 无凭证 / 401 / 不可达 → 明确降级，绝不静默空列表。
   */
  async authProbe401To200(): Promise<ProbeResult> {
    const probedAt = nowIso();
    if (!(this.config.password && this.config.endpoint)) {
      this.verified = false;
      this.lastProbe = "auth_required";
      return {
        readChannelState: "ok",
        controlAuthState: "auth_required",
        readDegradeReason: null,
        controlDegradeReason:
          "需凭证：KILO_SERVER_PASSWORD UNSET / settings 表未配置 endpoint+password（401→200 未验收）",
        probedAt,
        version: null,
      };
    }
    let saw401 = false;
    for (const prefix of KILO_HTTP_PREFIX_CANDIDATES) {
      let url: string;
      try {
        url = this.buildUrl(KILO_HTTP_ENDPOINTS.globalHealth, prefix);
      } catch {
        this.lastProbe = "auth_required";
        this.verified = false;
        return {
          readChannelState: "ok",
          controlAuthState: "auth_required",
          readDegradeReason: null,
          controlDegradeReason:
            "非 loopback 端点被拒绝，已阻止出站（NON_LOOPBACK_REJECTED）",
          probedAt,
          version: null,
        };
      }
      const anonymous = await safeGet(url, null);
      if (anonymous.status === 401) {
        saw401 = true;
      }
      const authenticated = await safeGet(url, this.getAuth());
      if (authenticated.status === 200) {
        this.prefix = prefix;
        this.verified = true;
        this.lastProbe = "200";
        return {
          readChannelState: "ok",
          controlAuthState: "ok",
          readDegradeReason: null,
          controlDegradeReason: null,
          probedAt,
          version: prefix === "" ? "/session" : "/api/session",
        };
      }
      if (authenticated.status === 401) {
        saw401 = true;
      }
    }
    this.verified = false;
    this.lastProbe = saw401 ? "401" : "auth_required";
    return {
      readChannelState: "ok",
      controlAuthState: saw401 ? "auth_required" : "unreachable",
      readDegradeReason: null,
      controlDegradeReason: saw401
        ? "AUTH_REQUIRED：凭证无效或缺失，请通过 PUT /config 手工配置"
        : "Kilo 受保护端点不可达（未观测到 401/200）",
      probedAt,
      version: null,
    };
  }

  /** GET /session（受保护发现；S 级，401→200 前为 unknown） */
  async listSessions(): Promise<HttpResult> {
    const auth = this.getAuth();
    if (!auth) {
      return { status: 401, ok: false, body: null };
    }
    const result = await safeGet(
      this.buildUrl(KILO_HTTP_ENDPOINTS.listSessions),
      auth,
    );
    return { status: result.status, ok: result.ok, body: result.body };
  }

  /** GET /session/status */
  async sessionStatus(): Promise<HttpResult> {
    const auth = this.getAuth();
    if (!auth) {
      return { status: 401, ok: false, body: null };
    }
    const result = await safeGet(
      this.buildUrl(KILO_HTTP_ENDPOINTS.sessionStatus),
      auth,
    );
    return { status: result.status, ok: result.ok, body: result.body };
  }

  /** GET /session/{id}/message（确认观测 / 正文读取） */
  async getMessages(sessionId: string): Promise<HttpResult> {
    const auth = this.getAuth();
    if (!auth) {
      return { status: 401, ok: false, body: null };
    }
    const result = await safeGet(
      this.buildUrl(KILO_HTTP_ENDPOINTS.getMessages(sessionId)),
      auth,
    );
    return { status: result.status, ok: result.ok, body: result.body };
  }

  /** POST /session/{id}/message —— D-B send 候选（S 级 / 未实弹） */
  async injectMessage(
    sessionId: string,
    parts: unknown[],
  ): Promise<HttpResult> {
    return postJson(
      this.buildUrl(KILO_HTTP_ENDPOINTS.injectMessage(sessionId)),
      this.basicHeader(),
      { parts },
    );
  }

  /** POST /session/{id}/prompt_async —— 异步注入候选 */
  async promptAsync(sessionId: string, parts: unknown[]): Promise<HttpResult> {
    return postJson(
      this.buildUrl(KILO_HTTP_ENDPOINTS.promptAsync(sessionId)),
      this.basicHeader(),
      { parts },
    );
  }

  /** POST /session/{id}/abort —— U13 静态候选，仍受 IsolationGuard 约束 */
  async abortSession(sessionId: string): Promise<HttpResult> {
    return postJson(
      this.buildUrl(KILO_HTTP_ENDPOINTS.abort(sessionId)),
      this.basicHeader(),
      {},
    );
  }

  /**
   * DELETE /session/{id} = `kilo session delete` = **删记录不停进程**（U6 V）。
   * 仅作为独立的记录清理能力存在，**绝不顶替 abort**。
   */
  async deleteSessionRecord(sessionId: string): Promise<HttpResult> {
    return deleteJson(
      this.buildUrl(KILO_HTTP_ENDPOINTS.deleteSession(sessionId)),
      this.basicHeader(),
    );
  }

  /** SSE GET /event（或 /api/event），只读事件流 */
  subscribeEvents(onData: (data: string) => void): () => void {
    const controller = new AbortController();
    const auth = this.getAuth();
    if (!auth) {
      // 无 Basic 凭证时不建立 SSE；返回空退订器保持签名一致
      return () => undefined;
    }
    const url = this.buildUrl(KILO_HTTP_ENDPOINTS.events);
    (async () => {
      try {
        const response = await fetch(url, {
          method: "GET",
          headers: {
            Authorization: auth,
            Accept: "text/event-stream",
          },
          signal: controller.signal,
        });
        if (!response.body) {
          return;
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            const dataLine = frame
              .split("\n")
              .find((line) => line.startsWith("data:"));
            if (dataLine) {
              onData(dataLine.slice(5).trim());
            }
          }
        }
      } catch {
        // 连接被主动终止或 server 不可达：不抛给上层，由 health 探测表达降级
      }
    })();
    return () => controller.abort();
  }
}

// ---------------------------------------------------------------------------
// KiloAdapter
// ---------------------------------------------------------------------------

export class KiloAdapter implements SessionSourceAdapter {
  readonly id = "kilo";
  readonly label = "Kilo CLI";

  /** sahai 侧按 message.id 差分（源侧 export 是全量快照，非增量） */
  private readonly seenMessageIds = new Map<string, Set<string>>();
  private httpBranch: KiloProtectedHttp | null = null;
  private httpVerified = false;

  /** 凭证就绪才实例化受保护 HTTP 分支 */
  getHttpBranch(): KiloProtectedHttp {
    if (!this.httpBranch) {
      this.httpBranch = new KiloProtectedHttp(getCachedConfig(this.id));
    }
    return this.httpBranch;
  }

  /** 配置变更后重建分支，避免持有旧凭证 */
  refreshHttpBranch(): void {
    this.httpBranch = new KiloProtectedHttp(getCachedConfig(this.id));
    this.httpVerified = false;
  }

  isHttpVerified(): boolean {
    return this.httpVerified;
  }

  getHttpProbeStatus(): KiloProbeStatus {
    return this.httpBranch?.probeStatus ?? "not-run";
  }

  /** probe.ts 调用：带凭证做一次 401→200 验收（只发 GET） */
  async probeProtectedHttp(): Promise<ProbeResult> {
    const result = await this.getHttpBranch().authProbe401To200();
    this.httpVerified = this.getHttpBranch().isVerified;
    return result;
  }

  async discover(): Promise<DiscoveredSession[]> {
    const result = await runKilo([
      "session",
      "list",
      "--format",
      "json",
      "--all",
    ]);
    if (!result || result.exitCode !== 0) {
      return [];
    }
    const parsed = parseJson(result.stdout);
    const list: unknown[] = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as { sessions?: unknown[] } | null)?.sessions)
        ? (parsed as { sessions: unknown[] }).sessions
        : [];
    const now = nowIso();
    const endpoint = getCachedConfig(this.id).endpoint;
    const sessions: DiscoveredSession[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const record = item as Record<string, unknown>;
      const id = asString(record.id);
      if (!id) {
        continue;
      }
      const statusObj = record.status as Record<string, unknown> | undefined;
      const statusType =
        asString(statusObj?.type) ?? asString(record.status) ?? "unknown";
      // 保守推导：CLI status.type 全 idle（V 实测），绝不臆造 running
      const normalizedState = statusType === "idle" ? "idle" : "unknown";
      const updated = toIso(record.updated) ?? now;
      sessions.push({
        source: this.id,
        externalSessionId: id,
        title: asString(record.title),
        sourceStatus: statusType,
        normalizedState,
        cwd: asString(record.directory),
        endpoint,
        pid: null,
        startedAt: toIso(record.created),
        updatedAt: updated,
        lastSeenAt: now,
        lastHeartbeat: null,
        capabilityNotes: null,
        readChannelState: "ok",
        raw: {
          projectId: asString(record.projectId),
          statusType,
        },
      });
    }
    return sessions;
  }

  /**
   * `export --sanitize` 是**全量快照**（U4/U8 V），源侧没有增量通道。
   * 本方法在 sahai 侧按 `message.id` 差分产出增量 patch。
   */
  async diffExport(
    session: DiscoveredSession,
    onEvent: (event: RawEvent) => void,
  ): Promise<RawEvent[]> {
    const result = await runKilo([
      "export",
      session.externalSessionId,
      "--sanitize",
    ]);
    if (!result || result.exitCode !== 0) {
      return [];
    }
    const parsed = parseJson(result.stdout) as {
      messages?: Array<Record<string, unknown>>;
    } | null;
    const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
    let seen = this.seenMessageIds.get(session.externalSessionId);
    if (!seen) {
      seen = new Set<string>();
      this.seenMessageIds.set(session.externalSessionId, seen);
    }
    const emitted: RawEvent[] = [];
    for (const message of messages) {
      const info = (message.info ?? {}) as Record<string, unknown>;
      const messageId = asString(info.id) ?? asString(message.id);
      if (!messageId || seen.has(messageId)) {
        continue;
      }
      seen.add(messageId);
      const event: RawEvent = {
        dedupeKey: buildEventDedupeKey(
          this.id,
          session.externalSessionId,
          messageId,
          null,
        ),
        sourceRecordId: messageId,
        parentId: null,
        recordType: "message",
        kind: "message",
        role: asString(info.role),
        // D-C 默认 false：正文不落库、不进 SSE 明文
        content: null,
        cwd: session.cwd,
        sourceTs: toIso(info.time ?? message.time),
      };
      emitted.push(event);
      onEvent(event);
    }
    return emitted;
  }

  /**
   * 所有会话共享一个串行轮询器。
   *
   * 旧实现给每个会话各挂一个 KILO_POLL_MS 定时器；discover() 能返回 55 个会话时
   * 就是 55 个定时器 × 每 3s 各跑一次 3.5s 的 `kilo export`，把事件循环与进程表
   * 一起打满。这里改为单个定时器 + 单飞串行：任意时刻最多一个 diff 在跑。
   */
  private readonly subscriptions = new Map<
    string,
    { session: DiscoveredSession; onEvent: (event: RawEvent) => void }
  >();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight = false;

  subscribe(
    session: DiscoveredSession,
    onEvent: (event: RawEvent) => void,
  ): () => void {
    const key = session.externalSessionId;
    this.subscriptions.set(key, { session, onEvent });
    this.ensurePollTimer();
    return () => {
      this.subscriptions.delete(key);
      if (this.subscriptions.size === 0 && this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
    };
  }

  private ensurePollTimer(): void {
    if (this.pollTimer) {
      return;
    }
    this.pollTimer = setInterval(() => {
      this.pollAll().catch((error: unknown) => {
        console.warn("[kilo] pollAll failed:", redact(String(error)));
      });
    }, KILO_POLL_MS);
    (this.pollTimer as unknown as { unref?: () => void }).unref?.();
  }

  /** 串行遍历订阅会话；上一轮未结束则整轮跳过，绝不堆积 CLI 子进程。 */
  private async pollAll(): Promise<void> {
    if (this.pollInFlight || this.subscriptions.size === 0) {
      return;
    }
    this.pollInFlight = true;
    try {
      for (const { session, onEvent } of this.subscriptions.values()) {
        try {
          await this.diffExport(session, onEvent);
        } catch (error) {
          // 单条会话失败不中断整轮订阅
          console.warn(
            "[kilo] diffExport failed, continuing:",
            redact(String(error)),
          );
        }
      }
    } finally {
      this.pollInFlight = false;
    }
  }

  getCapabilities(_session: DiscoveredSession): Capability[] {
    const state = this.httpVerified ? "verified" : "unknown";
    const reason = this.httpVerified
      ? undefined
      : "需凭证且尚未验证（401→200 未实弹，Kilo 受保护 HTTP 为 S 级静态契约）";
    return [
      {
        action: "message",
        state,
        reason,
        fallback: false,
      },
      {
        action: "abort",
        state,
        reason,
        fallback: false,
      },
      {
        action: "resume",
        state: "unknown",
        reason: "该动作尚未验证；派生新进程 / 新会话（非原会话继续）",
        fallback: true,
        fallbackNote: "已创建新进程 / 新会话（非原会话继续）",
      },
      {
        action: "attach",
        state: "unsupported",
        reason: "kilo attach 为交互式 TUI，会争抢 stdin，架构不采用",
        fallback: false,
      },
    ];
  }

  /** Kilo 会话 id 为原始 ses_...，无需转换 */
  private static toSessionId(session: DiscoveredSession): string {
    return session.externalSessionId;
  }

  async send(session: DiscoveredSession, text: string): Promise<ActionResult> {
    if (!this.httpVerified) {
      return failedResult(
        "PROBE_UNKNOWN",
        "需凭证且尚未验证：Kilo 受保护 HTTP 401→200 未通过，send 保持 unknown 置灰",
      );
    }
    const http = this.getHttpBranch();
    const response = await http.injectMessage(
      KiloAdapter.toSessionId(session),
      [{ type: "text", text }],
    );
    if (!response.ok) {
      return failedResult(
        response.status === 401 ? "AUTH_REQUIRED" : "TRANSPORT_ERROR",
        `Kilo 消息注入未获受理（HTTP ${response.status}）`,
      );
    }
    return {
      ok: true,
      statusHint: "Kilo 源侧受理信号（POST /session/{id}/message）",
      pathKind: "native",
      fallbackNote: null,
      errorCode: null,
      runId: null,
      sourceAck: true,
      observable: {
        provider: "kilo",
        session,
        endpoint: getCachedConfig(this.id).endpoint,
        authorization: null,
        runId: null,
        sourceAck: true,
        baseline: null,
        actionCreatedAt: nowIso(),
        content: text,
        kiloPrefix: http.effectivePrefix,
      },
    };
  }

  async abort(session: DiscoveredSession): Promise<ActionResult> {
    if (!this.httpVerified) {
      return failedResult(
        "PROBE_UNKNOWN",
        "需凭证且尚未验证：Kilo 受保护 HTTP 401→200 未通过，abort 保持 unknown 置灰",
      );
    }
    const http = this.getHttpBranch();
    const response = await http.abortSession(KiloAdapter.toSessionId(session));
    if (!response.ok) {
      return failedResult(
        response.status === 401 ? "AUTH_REQUIRED" : "TRANSPORT_ERROR",
        `Kilo 中止未获受理（HTTP ${response.status}）`,
      );
    }
    return {
      ok: true,
      statusHint: "Kilo 源侧受理信号（POST /session/{id}/abort）",
      pathKind: "native",
      fallbackNote: null,
      errorCode: null,
      runId: null,
      sourceAck: true,
      observable: {
        provider: "kilo",
        session,
        endpoint: getCachedConfig(this.id).endpoint,
        authorization: null,
        runId: null,
        sourceAck: true,
        baseline: null,
        actionCreatedAt: nowIso(),
        content: null,
        kiloPrefix: http.effectivePrefix,
      },
    };
  }

  async resume(
    session: DiscoveredSession,
    _text?: string,
  ): Promise<ActionResult> {
    // 派生新进程属写动作且有副作用；默认隔离策略下不启用（KILO_ALLOW_PROCESS_SPAWN=false）
    if (!KILO_ALLOW_PROCESS_SPAWN) {
      return {
        ok: false,
        statusHint: "派生新进程已被隔离策略禁用",
        pathKind: "fallback",
        fallbackNote: "已创建新进程 / 新会话（非原会话继续）；默认未启用派生",
        errorCode: "UNSUPPORTED",
        runId: null,
        sourceAck: false,
        observable: null,
      };
    }
    const result = await runKilo([
      "run",
      "--session",
      KiloAdapter.toSessionId(session),
      "--format",
      "json",
    ]);
    return {
      ok: result?.exitCode === 0,
      statusHint:
        result?.exitCode === 0
          ? "kilo run --session 已派生新进程"
          : "kilo run --session 启动失败",
      pathKind: "fallback",
      fallbackNote: "已创建新进程 / 新会话（非原会话继续）",
      errorCode: result?.exitCode === 0 ? null : "TRANSPORT_ERROR",
      runId: null,
      sourceAck: false,
      observable: null,
    };
  }

  /** CLI 免鉴权 → 只读通道 V ok；控制通道需凭证（当前 auth_required） */
  async authenticate(config: ResolvedConfig): Promise<AuthResult> {
    if (!config.password) {
      return {
        state: "auth_required",
        reason:
          "需凭证：KILO_SERVER_PASSWORD UNSET / settings 表未配置（401→200 未验收）",
        probedAt: nowIso(),
      };
    }
    return {
      state: this.httpVerified ? "ok" : "unknown",
      reason: this.httpVerified
        ? null
        : "凭证已配置但 401→200 尚未验收，控制能力保持 unknown",
      probedAt: nowIso(),
    };
  }

  async health(): Promise<ProbeResult> {
    // 并发跑两条只读 CLI（均为异步非阻塞），把 ~3.7s 的墙钟时间压到一次
    const [version, list] = await Promise.all([
      runKilo(["--version"]),
      runKilo(["session", "list", "--format", "json", "--all"]),
    ]);
    const cliOk = list !== null && list.exitCode === 0;
    const config = getCachedConfig(this.id);
    let controlState: ProbeResult["controlAuthState"] = config.password
      ? "unknown"
      : "auth_required";
    let controlReason: string | null = config.password
      ? "凭证已配置，待 POST /probe 触发 401→200 验收"
      : "需凭证：Kilo 受保护通道 401，未配置 endpoint + password";
    if (this.httpVerified) {
      controlState = "ok";
      controlReason = null;
    }
    return {
      // 只读发现走本地 CLI，恒 ok（不依赖 401 网关）
      readChannelState: cliOk ? "ok" : "unreachable",
      controlAuthState: controlState,
      readDegradeReason: cliOk ? null : "kilo session list 不可达",
      controlDegradeReason: controlReason,
      probedAt: nowIso(),
      version: version?.stdout.trim() || null,
    };
  }
}

export const kiloAdapter = new KiloAdapter();
