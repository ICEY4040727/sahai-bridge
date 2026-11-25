/**
 * SessionSourceAdapter 接口与适配层全部数据类型。
 *
 * 接口签名严格遵循架构 v1.2 §5.5，不改名、不改参数。
 * 全部跨文件共享的模型均从 `shared` 契约推导，避免后端自定义重复类型。
 */
import type {
  ActionStatus,
  AdapterHealth as AdapterHealthModel,
  AuthState,
  Capability as CapabilityModel,
  ConfirmationKind,
  CredentialSource,
  ErrorCodeAction,
  NormalizedState,
  PathKind,
  ReadChannelState,
  TranscriptMode,
} from "../../../../shared/index.js";

export type { AdapterHealthModel as AdapterHealth };
export type { CapabilityModel as Capability };

/** 发现阶段产出的会话快照（尚未落库、未分配 sahai 内部 id） */
export interface DiscoveredSession {
  source: string;
  externalSessionId: string;
  title: string | null;
  /** 源侧原始状态串，保留不映射 Kanban */
  sourceStatus: string | null;
  normalizedState: NormalizedState;
  cwd: string | null;
  endpoint: string | null;
  pid: number | null;
  startedAt: string | null;
  updatedAt: string;
  lastSeenAt: string;
  lastHeartbeat: string | null;
  capabilityNotes: string | null;
  readChannelState: ReadChannelState;
  /** 源侧附加信息（conversationId / kind / runId / sessionId 等），不进 SSE 明文 */
  raw: Record<string, unknown>;
}

/** 凭证解析结果（仅在后端进程内流转，绝不写日志 / SSE / 响应） */
export interface ResolvedConfig {
  source: string;
  endpoint: string | null;
  password: string | null;
  username: string | null;
  autoReadEnabled: boolean;
  credentialSource: CredentialSource;
  storeTranscript: boolean;
  transcriptMode: TranscriptMode;
}

/** 只读鉴权校验结果 */
export interface AuthResult {
  state: AuthState;
  reason: string | null;
  probedAt: string;
}

/** 只读健康探测结果（只读/控制分离） */
export interface ProbeResult {
  readChannelState: ReadChannelState;
  controlAuthState: AuthState;
  readDegradeReason: string | null;
  controlDegradeReason: string | null;
  probedAt: string;
  version: string | null;
}

/** jsonl 逐行记录 / Kilo 差分产出的原始事件片段 */
export interface RawTranscriptRecord {
  /** source + sessionId + id + parentId */
  dedupeKey: string;
  sourceRecordId: string;
  parentId: string | null;
  recordType: string;
  kind: string;
  role: string | null;
  /** 默认 null：正文不落库、不进 SSE 明文 */
  content: string | null;
  cwd: string | null;
  sourceTs: string | null;
}

/** 适配器 subscribe() 回调载荷（与 tail 记录同形） */
export type RawEvent = RawTranscriptRecord;

/** 一次 tail 的结果状态 */
export interface TailResult {
  records: RawTranscriptRecord[];
  status: "ok" | "not_ready" | "error";
  reason: string | null;
}

/**
 * 动作执行的原始结果。
 *
 * `ok` 只表示「已获得源侧受理信号」；**「命令没抛异常」不得映射为 ok:true**，
 * 最终 `delivered` 必须由 ConfirmationWatcher 在 ≤2s 内观测到确认后判定。
 */
export interface ActionResult {
  ok: boolean;
  statusHint: string | null;
  pathKind: PathKind;
  fallbackNote: string | null;
  errorCode: ErrorCodeAction | null;
  runId: string | null;
  sourceAck: boolean;
  observable: ObservableContext | null;
}

/** ConfirmationWatcher 观测上下文（authorization 仅进程内持有） */
export interface ObservableContext {
  /** 开放 source 语义：新增适配器无需改这里（AC-15） */
  provider: string;
  session: DiscoveredSession;
  endpoint: string | null;
  /** 绝不写日志 / SSE / 响应 */
  authorization: string | null;
  runId: string | null;
  sourceAck: boolean;
  baseline: Record<string, unknown> | null;
  actionCreatedAt: string;
  content: string | null;
  /** Kilo 受保护端点实际生效的前缀（"" 或 "/api"） */
  kiloPrefix: string;
}

/** 动作最终定型所需的补丁 */
export interface ActionFinalPatch {
  status: ActionStatus;
  errorCode?: ErrorCodeAction | null;
  pathKind?: PathKind;
  fallbackNote?: string | null;
  confirmationKind?: ConfirmationKind | null;
  deliveredAt?: string | null;
}

/** 适配器运行时健康（供 ProbeService 聚合为 shared.AdapterHealth） */
export interface AdapterRuntimeHealth {
  source: string;
  readChannelState: ReadChannelState;
  controlAuthState: AuthState;
  readDegradeReason: string | null;
  controlDegradeReason: string | null;
  credentialSource: CredentialSource;
  autoReadEnabled: boolean;
  capabilities: CapabilityModel[];
  lastSyncedAt: string | null;
  lastProbedAt: string | null;
}

/**
 * 会话源适配器（Ports & Adapters）。
 *
 * 新增源 = 一个实现文件 + `adapters/index.ts` 一行注册；
 * 核心 / 数据模型 / 视图零改动（AC-3 / AC-15）。
 */
export interface SessionSourceAdapter {
  readonly id: string;
  readonly label: string;

  /** 只读发现：绝不产生写副作用 */
  discover(): Promise<DiscoveredSession[]>;

  /**
   * 订阅增量事件。
   * - WorkBuddy：同时挂 sessions/*.json mtime 与 jsonl byte-offset tail（§5.7）
   * - Kilo：export --sanitize 全量快照按 message.id 在 sahai 侧差分（源侧非增量）
   */
  subscribe(
    session: DiscoveredSession,
    onEvent: (event: RawEvent) => void,
  ): () => void;

  /** 动作级能力三态，由运行时只读探针填充 */
  getCapabilities(session: DiscoveredSession): CapabilityModel[];

  send(session: DiscoveredSession, text: string): Promise<ActionResult>;

  /** abort 与 send 同等实现；仍受 IsolationGuard 约束 */
  abort(session: DiscoveredSession): Promise<ActionResult>;

  resume(session: DiscoveredSession, text?: string): Promise<ActionResult>;

  /** 只读校验：只发 GET，绝不写 */
  authenticate(config: ResolvedConfig): Promise<AuthResult>;

  /** 只读健康探测（凭证由适配器内部向 SecretResolver 解析） */
  health(): Promise<ProbeResult>;

  /** jsonl 追加写正文 tail（WorkBuddy 必须实现） */
  tailTranscript?(
    session: DiscoveredSession,
    onRecord: (record: RawTranscriptRecord) => void,
  ): () => void;
}
