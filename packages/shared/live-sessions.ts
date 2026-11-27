/**
 * Live Sessions 数据契约（shared）。
 *
 * 本文件是 `live_sessions_bridge` 前后端唯一的 Zod 契约来源：
 * - `source` 使用开放 `z.string()`，新增适配器无需修改契约（AC-3/AC-15）。
 * - 成功响应 = 裸数据（对象/数组）；失败响应 = `{error:{code,message,details?}}`。
 * - 时间统一 ISO 8601 UTC 存储，前端用 `z.coerce.date()` 解析为 Date。
 * - 凭证值绝不出现在任何 schema / SSE / 日志 / 响应中，仅暴露 `configured:boolean`
 *   与 `credentialSource` 类型。
 */
import { z } from "zod";

// ---------------------------------------------------------------------------
// 基础枚举
// ---------------------------------------------------------------------------

/** 会话源标识开放字符串：新增源 = 一个适配器文件 + 注册表一行 */
export const SessionSource = z.string();
export type SessionSource = z.infer<typeof SessionSource>;

/** 控制链路鉴权状态；初始 unknown，绝不预填 ok（AC-21） */
export const AuthState = z.enum([
  "ok",
  "auth_required",
  "unreachable",
  "unknown",
]);
export type AuthState = z.infer<typeof AuthState>;

/** 只读链路状态：本地文件判定，恒 ok（除非文件不可达），不经过 401 网关 */
export const ReadChannelState = z.enum(["ok", "degraded", "unreachable"]);
export type ReadChannelState = z.infer<typeof ReadChannelState>;

/** 归一化的会话状态；保守推导，绝不臆造 running */
export const NormalizedState = z.enum(["running", "idle", "ended", "unknown"]);
export type NormalizedState = z.infer<typeof NormalizedState>;

export const ActionType = z.enum(["message", "abort", "resume", "attach"]);
export type ActionType = z.infer<typeof ActionType>;

/** 动作四态；pending 不允许无限挂起，10s 转 failed+TIMEOUT */
export const ActionStatus = z.enum([
  "pending",
  "delivered",
  "failed",
  "unsupported",
]);
export type ActionStatus = z.infer<typeof ActionStatus>;

/** 任何派生新进程/新 run/新会话必须标 fallback 且 UI 明示「非原会话」 */
export const PathKind = z.enum(["native", "fallback"]);
export type PathKind = z.infer<typeof PathKind>;

/** 按钮三态：未探测通过一律 unknown 置灰，不隐藏、不点击后才报错 */
export const CapabilityState = z.enum(["verified", "unknown", "unsupported"]);
export type CapabilityState = z.infer<typeof CapabilityState>;

/** 正文模式：默认 memory（仅内存实时窗口，不落库） */
export const TranscriptMode = z.enum(["off", "memory", "persist"]);
export type TranscriptMode = z.infer<typeof TranscriptMode>;

/** 只显示凭证来源类型，绝不显示值 */
export const CredentialSource = z.enum(["none", "auto-read", "manual"]);
export type CredentialSource = z.infer<typeof CredentialSource>;

/** 动作层错误码（会落到 external_session_messages.error_code） */
export const ErrorCodeAction = z.enum([
  "AUTH_REQUIRED",
  "TIMEOUT",
  "UNSUPPORTED",
  "PROBE_UNKNOWN",
  "TRANSPORT_ERROR",
  "LIVE_FIRE_BLOCKED",
]);
export type ErrorCodeAction = z.infer<typeof ErrorCodeAction>;

/** 可观测确认种类；`ok` 不等于 delivered */
export const ConfirmationKind = z.enum([
  "source_ack",
  "state_changed",
  "run_started",
  "transcript_echo",
  "none",
]);
export type ConfirmationKind = z.infer<typeof ConfirmationKind>;

// ---------------------------------------------------------------------------
// 复合模型
// ---------------------------------------------------------------------------

export const Capability = z.object({
  action: ActionType,
  state: CapabilityState,
  reason: z.string().optional(),
  fallback: z.boolean(),
  fallbackNote: z.string().optional(),
  /** abort 专用门控标记（保留字段；D2 已由主理人收口，不再强制禁用） */
  gatedByDecision: z.enum(["D2"]).nullable().optional(),
});
export type Capability = z.infer<typeof Capability>;

export const ExternalSession = z.object({
  id: z.string(),
  source: SessionSource,
  externalSessionId: z.string(),
  dedupeKey: z.string(),
  title: z.string().nullable().optional(),
  sourceStatus: z.string().nullable().optional(),
  normalizedState: NormalizedState,
  cwd: z.string().nullable().optional(),
  endpoint: z.string().nullable().optional(),
  pid: z.number().nullable().optional(),
  startedAt: z.coerce.date().nullable().optional(),
  updatedAt: z.coerce.date(),
  lastSeenAt: z.coerce.date(),
  lastHeartbeat: z.coerce.date().nullable().optional(),
  capabilities: z.array(Capability),
  /** 与 controlAuthState 同源，驱动控制按钮与 AC-11 控制横幅 */
  authState: AuthState,
  /** 只读链路：本地文件判定，恒 ok（除非不可达） */
  readChannelState: ReadChannelState,
  /** 控制链路：受 401 / AUTH_REQUIRED 影响 */
  controlAuthState: AuthState,
  capabilityNotes: z.string().nullable().optional(),
  /** stale 只标记，永不删行（WorkBuddy 自身会 unlink 源文件） */
  isStale: z.boolean(),
  transcriptMode: TranscriptMode,
  /** D-C：默认 false（正文仅实时内存窗口、不落库） */
  storeTranscript: z.boolean(),
  /** D-A：宿主会话特征（宿主 pid / kind:interactive / 回环网关）匹配 */
  isHostInteractive: z.boolean(),
  /** D-A：诊断面板「已隔离验证 / 未验证」 */
  isolationVerified: z.boolean(),
  linkedTaskId: z.string().nullable().optional(),
  createdAt: z.coerce.date(),
});
export type ExternalSession = z.infer<typeof ExternalSession>;

export const ExternalSessionMessage = z.object({
  id: z.string(),
  sessionId: z.string(),
  actionType: ActionType,
  direction: z.enum(["outbound", "inbound"]),
  content: z.string().nullable().optional(),
  status: ActionStatus,
  errorCode: ErrorCodeAction.nullable().optional(),
  pathKind: PathKind,
  fallbackNote: z.string().nullable().optional(),
  confirmationKind: ConfirmationKind.nullable().optional(),
  createdAt: z.coerce.date(),
  deliveredAt: z.coerce.date().nullable().optional(),
});
export type ExternalSessionMessage = z.infer<typeof ExternalSessionMessage>;

export const ExternalSessionEvent = z.object({
  id: z.string(),
  sessionId: z.string(),
  dedupeKey: z.string(),
  sourceRecordId: z.string().nullable().optional(),
  parentId: z.string().nullable().optional(),
  recordType: z.string(),
  role: z.string().nullable().optional(),
  kind: z.string(),
  /** 默认 memory/off 模式为 null：正文不落库、不进 SSE 明文 */
  content: z.string().nullable().optional(),
  cwd: z.string().nullable().optional(),
  sourceTs: z.coerce.date().nullable().optional(),
  createdAt: z.coerce.date(),
});
export type ExternalSessionEvent = z.infer<typeof ExternalSessionEvent>;

/** 只读 / 控制链路分离表达，不把整卡降级 */
export const AdapterHealth = z.object({
  source: SessionSource,
  readChannel: z.object({
    state: ReadChannelState,
    lastSyncedAt: z.coerce.date().nullable().optional(),
    degradeReason: z.string().nullable().optional(),
  }),
  controlChannel: z.object({
    authState: AuthState,
    lastProbedAt: z.coerce.date().nullable().optional(),
    degradeReason: z.string().nullable().optional(),
  }),
  credentialSource: CredentialSource,
  autoReadEnabled: z.boolean(),
  capabilities: z.array(Capability),
});
export type AdapterHealth = z.infer<typeof AdapterHealth>;

/** GET /config：绝不返回凭证值 */
export const ConfigStatus = z.object({
  source: SessionSource,
  configured: z.boolean(),
  autoReadEnabled: z.boolean(),
  credentialSource: CredentialSource,
  endpoint: z.string().nullable().optional(),
  loopback: z.boolean(),
  storeTranscript: z.boolean(),
});
export type ConfigStatus = z.infer<typeof ConfigStatus>;

/** 诊断面板（D-A / D-B）；绝不返回凭证值 */
export const Diagnostics = z.object({
  /** 门禁写执行状态：契约已确认 / 实弹未验证 */
  writeExecution: z.enum(["unverified", "isolated-verified"]),
  /** D-B Kilo 401→200 验收结果 */
  kiloAuthProbe: z.enum(["not-run", "401", "200", "auth_required"]),
  isolation: z.object({
    hostSessionDetected: z.boolean(),
    isolationVerified: z.boolean(),
    note: z.string(),
  }),
  /** 三条凭证回退路径各自失败表现（审查第 3 点） */
  credentialPaths: z.array(
    z.object({
      path: z.enum(["env", "sahai-settings", "local-settings-json"]),
      available: z.boolean(),
      failureMode: z.string().nullable().optional(),
    }),
  ),
  /**
   * 实现期验收：用 sahai 自身启动方式（`bin/sahai.ts` → `src/index.ts`）在
   * bootstrap 内执行 `authenticate()` 的真实结果文本。绝不臆造、绝不含凭证值。
   */
  sahaiBootAuthenticate: z.string().nullable().optional(),
});
export type Diagnostics = z.infer<typeof Diagnostics>;

// ---------------------------------------------------------------------------
// 请求输入
// ---------------------------------------------------------------------------

export const CreateActionInput = z.object({
  actionType: ActionType,
  content: z.string().min(1).optional(),
  /** abort 启用后强制二次确认 */
  confirmed: z.boolean().optional(),
  /** D-A：UI 显式选中隔离会话的授权标记 */
  isolationConfirmed: z.boolean().optional(),
});
export type CreateActionInput = z.infer<typeof CreateActionInput>;

export const UpdateConfigInput = z.object({
  source: SessionSource,
  password: z.string().optional(),
  endpoint: z.string().optional(),
  /** D-B：Kilo basic auth username，默认 kilo */
  username: z.string().optional(),
  /** AC-21：必须用户显式开启，默认 false */
  autoReadEnabled: z.boolean().optional(),
  /** AC-20：默认 memory */
  transcriptMode: TranscriptMode.optional(),
  /** D-C：默认 false；true 才落库 content */
  storeTranscript: z.boolean().optional(),
});
export type UpdateConfigInput = z.infer<typeof UpdateConfigInput>;

// ---------------------------------------------------------------------------
// API 响应（成功 = 裸数据）
// ---------------------------------------------------------------------------

export const SessionsSnapshot = z.object({
  sessions: z.array(ExternalSession),
  /** 当前已启用源下的会话总行数（含 stale）；可选，旧调用方零影响 */
  totalCount: z.number().int().nonnegative().optional(),
  /** 当前已启用源下的 stale 会话行数；可选，旧调用方零影响 */
  staleCount: z.number().int().nonnegative().optional(),
});
export type SessionsSnapshot = z.infer<typeof SessionsSnapshot>;

export const HealthSnapshot = z.object({
  sources: z.array(AdapterHealth),
  lastSyncedAt: z.coerce.date().nullable().optional(),
});
export type HealthSnapshot = z.infer<typeof HealthSnapshot>;

export const ConfigSnapshot = z.object({
  sources: z.array(ConfigStatus),
});
export type ConfigSnapshot = z.infer<typeof ConfigSnapshot>;

export const ConfigUpdateResponse = z.object({
  source: SessionSource,
  configured: z.boolean(),
  autoReadEnabled: z.boolean(),
  credentialSource: CredentialSource,
  storeTranscript: z.boolean(),
});
export type ConfigUpdateResponse = z.infer<typeof ConfigUpdateResponse>;

export const ProbeResponse = z.object({
  sources: z.array(AdapterHealth),
});
export type ProbeResponse = z.infer<typeof ProbeResponse>;

export const SessionDetailResponse = z.object({
  session: ExternalSession,
  events: z.array(ExternalSessionEvent),
  messages: z.array(ExternalSessionMessage),
});
export type SessionDetailResponse = z.infer<typeof SessionDetailResponse>;

export const TranscriptResponse = z.object({
  records: z.array(ExternalSessionEvent),
  mode: TranscriptMode,
  truncated: z.boolean(),
});
export type TranscriptResponse = z.infer<typeof TranscriptResponse>;

export const ActionListResponse = z.object({
  messages: z.array(ExternalSessionMessage),
});
export type ActionListResponse = z.infer<typeof ActionListResponse>;

export const ActionResponse = z.object({
  message: ExternalSessionMessage,
});
export type ActionResponse = z.infer<typeof ActionResponse>;

export const StopWatchingResponse = z.object({
  stopped: z.boolean(),
  note: z.string(),
});
export type StopWatchingResponse = z.infer<typeof StopWatchingResponse>;

// ---------------------------------------------------------------------------
// SSE 事件（discriminatedUnion）；connected / heartbeat 由 createSSEStream 内建
// ---------------------------------------------------------------------------

export const SessionPatchEvent = z.object({
  type: z.literal("session-patch"),
  session: ExternalSession,
});
export type SessionPatchEvent = z.infer<typeof SessionPatchEvent>;

export const ActionResultEvent = z.object({
  type: z.literal("action-result"),
  message: ExternalSessionMessage,
});
export type ActionResultEvent = z.infer<typeof ActionResultEvent>;

export const HealthUpdateEvent = z.object({
  type: z.literal("health-update"),
  health: AdapterHealth,
});
export type HealthUpdateEvent = z.infer<typeof HealthUpdateEvent>;

export const EventFragment = z.object({
  type: z.literal("event-fragment"),
  event: ExternalSessionEvent,
});
export type EventFragment = z.infer<typeof EventFragment>;

export const SyncStatusEvent = z.object({
  type: z.literal("sync-status"),
  connected: z.boolean(),
  lastSyncedAt: z.coerce.date().nullable().optional(),
});
export type SyncStatusEvent = z.infer<typeof SyncStatusEvent>;

export const LiveSessionEvent = z.discriminatedUnion("type", [
  SessionPatchEvent,
  ActionResultEvent,
  HealthUpdateEvent,
  EventFragment,
  SyncStatusEvent,
]);
export type LiveSessionEvent = z.infer<typeof LiveSessionEvent>;

/** 安全解析单个 SSE 载荷；非法载荷返回 null，绝不抛给渲染层 */
export function parseLiveSessionEvent(data: string): LiveSessionEvent | null {
  try {
    return LiveSessionEvent.parse(JSON.parse(data));
  } catch {
    return null;
  }
}

/** isStale 只标记、永不删行；此谓词供前端列表置灰使用 */
export function isSessionStale(session: ExternalSession): boolean {
  return session.isStale === true;
}

/** 生成会话级去重键 */
export function buildDedupeKey(
  source: string,
  externalSessionId: string,
): string {
  return `${source}:${externalSessionId}`;
}

/** 生成事件级去重键（source + sessionId + id + parentId） */
export function buildEventDedupeKey(
  source: string,
  sessionId: string,
  id: string,
  parentId?: string | null,
): string {
  return `${source}:${sessionId}:${id}:${parentId ?? ""}`;
}

// ---------------------------------------------------------------------------
// 002-session-board-bridge：会话—任务关联契约（仅依赖 zod，禁止 import ./index）
// ---------------------------------------------------------------------------

/** 关系来源：人工写入 vs 读取期精确推断 */
export const LinkOrigin = z.enum(["manual", "inferred"]);
export type LinkOrigin = z.infer<typeof LinkOrigin>;

/** 面向任务载荷的会话摘要白名单；严禁加入 cwd/endpoint/pid/capabilities/transcript/凭据 */
export const LinkedSessionSummary = z.object({
  id: z.string(),
  source: SessionSource,
  externalSessionId: z.string(),
  title: z.string().nullable().optional(),
  normalizedState: NormalizedState,
  isStale: z.boolean(),
  isHostInteractive: z.boolean(),
  lastSeenAt: z.coerce.date(),
  linkOrigin: LinkOrigin,
});
export type LinkedSessionSummary = z.infer<typeof LinkedSessionSummary>;
