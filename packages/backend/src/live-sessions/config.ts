/**
 * live_sessions_bridge 非机密常量。
 *
 * 本文件不得包含任何凭证值。所有凭证只由 `secrets.ts` 在进程内解析，
 * 绝不写日志、绝不进 SSE、绝不返回前端。
 * 本机 WorkBuddy 数据目录一律只读；代码与数据库只落在项目仓库内。
 * 涉及本机环境的常量均支持 `process.env.*` 覆盖，未配置时使用中性默认值。
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// ---------------------------------------------------------------------------
// 轮询 / 超时 / 窗口
// ---------------------------------------------------------------------------

export const KILO_POLL_MS = 3000;
export const WB_FILE_POLL_MS = 5000;
/** jsonl 追加写正文 tail 轮询（V 本地通道，优先于需凭证的 /runs/{id}/stream） */
export const WB_TAIL_POLL_MS = 1000;
/** U7：120000ms，仅对 manual-*.json 生效；<pid>.json 用 pid 存活性 */
export const STALE_THRESHOLD_MS = 120000;
/** ConfirmationWatcher 观测窗口 */
export const CONFIRM_WINDOW_MS = 2000;
/** pending → failed + TIMEOUT，不允许无限挂起 */
export const ACTION_TIMEOUT_MS = 10000;
/** 内存环形窗口大小 */
export const RING_BUFFER_N = 200;
/** AC-21：自动读取本机凭证默认关闭，必须用户显式开启 */
export const AUTO_READ_CREDENTIAL_DEFAULT = false;
/** D-C：正文默认不落库 */
export const STORE_TRANSCRIPT_DEFAULT = false;
export const TRANSCRIPT_MODE_DEFAULT = "memory" as const;
/** 连续失败多少次后标记 unreachable（保留最后快照） */
export const FAILURE_THRESHOLD = 3;
export const SSE_HEARTBEAT_MS = 15000;

// ---------------------------------------------------------------------------
// 本机工具链 / 只读路径（均可由 env 覆盖；默认值不含任何机器特征）
// ---------------------------------------------------------------------------

/** kilo CLI 名称或绝对路径；裸名称由 kiloCommand() 经 PATH 解析 */
export const KILO_BIN = process.env.KILO_BIN ?? "kilo";
/** 只作参考常量：新 server 是否共享该库属 U，不臆断；运行逻辑不消费此路径 */
export const KILO_DB_PATH =
  process.env.KILO_DB_PATH ?? join(homedir(), ".local", "share", "kilo", "kilo.db");

/** Live Sessions v2：Claude Code 本地会话根目录（只读，严禁扫描 *.key） */
export const CLAUDE_HOME = process.env.CLAUDE_HOME ?? resolve(homedir(), ".claude");
export const CLAUDE_SESSIONS_DIR = join(CLAUDE_HOME, "sessions");
export const CLAUDE_PROJECTS_DIR = join(CLAUDE_HOME, "projects");
export const CLAUDE_POLL_MS = 5000;
export const CLAUDE_MAX_RECENT_FILES = 50;

/** Live Sessions v2：OpenCode CLI / 只读 SQLite 兜底 */
export const OPENCODE_BIN = process.env.OPENCODE_BIN ?? "opencode";
export const OPENCODE_DB_PATH =
  process.env.OPENCODE_DB_PATH ??
  join(
    process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"),
    "opencode",
    "opencode.db",
  );
export const OPENCODE_POLL_MS = 5000;

/**
 * mock 隔离测试源门控：默认仅测试态 / 显式开关可用。
 * 隐藏历史 mock 行只发生在查询层，绝不 DELETE 数据库行。
 */
export function isMockSourceEnabled(): boolean {
  if (process.env.SAHAI_ENABLE_MOCK_SOURCE === "1") return true;
  if (process.env.SAHAI_ENABLE_MOCK_SOURCE === "0") return false;
  return (
    process.env.NODE_ENV === "test" || process.env.BUN_TEST === "true"
  );
}

/** 无存活 pid 的历史会话陈旧阈值（默认 24h），仅标记 isStale、不删行 */
export const HISTORICAL_STALE_MS = (() => {
  const raw = Number(process.env.HISTORICAL_STALE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 86400000;
})();

/** WorkBuddy 只读数据根目录；默认取当前用户 home 下的 .workbuddy */
export const WB_ROOT = process.env.WB_ROOT ?? resolve(homedir(), ".workbuddy");
export const WB_SESSIONS_DIR = join(WB_ROOT, "sessions");
export const WB_APP_SESSIONS = join(WB_ROOT, "app", "sessions.json");
export const WB_PROJECTS_DIR = join(WB_ROOT, "projects");
/** U11：任务清单目录，显式排除，永不作为正文 */
export const WB_TASKS_DIR = join(WB_ROOT, "tasks");
/** 可选只读本机配置（当前实测无 gateway 键） */
export const WB_SETTINGS_JSON = join(WB_ROOT, "settings.json");
/**
 * WorkBuddy 网关回环端点兜底值。默认只给中性回环地址，
 * 真实端口请用 `WB_DEFAULT_ENDPOINT` 注入用户自启网关的实际地址。
 */
export const WB_DEFAULT_ENDPOINT =
  process.env.WB_DEFAULT_ENDPOINT ?? "http://127.0.0.1";

/**
 * D-A：宿主交互会话特征。
 * 命中即默认禁用实弹；QA 与自动化探针不得向该会话注入消息或取消 run。
 * `pid` / `endpoint` 为中性哨兵，默认不匹配任何真实宿主会话；
 * 需按本机实际特征判定时用 `HOST_SESSION_PID` / `HOST_SESSION_ENDPOINT` 注入。
 * `kind` 保持通用强特征 "interactive"。
 */
export const HOST_SESSION_MATCH = {
  pid: Number(process.env.HOST_SESSION_PID ?? -1),
  endpoint: process.env.HOST_SESSION_ENDPOINT ?? "127.0.0.1:1",
  kind: "interactive",
} as const;

export const ISOLATION_BLOCK_NOTE = "当前交互会话，隔离验证前不实弹";
export const SSE_KEY = "live-sessions";

// ---------------------------------------------------------------------------
// 凭证相关 key（sahai settings 表；不在 SETTING_KEYS 白名单内 → GET /v1/settings 不回显）
// ---------------------------------------------------------------------------

export function settingKey(source: string, field: string): string {
  return `liveSessions.${source}.${field}`;
}

export const CONFIG_FIELDS = {
  password: "password",
  username: "username",
  endpoint: "endpoint",
  autoReadEnabled: "autoReadEnabled",
  storeTranscript: "storeTranscript",
  transcriptMode: "transcriptMode",
} as const;

// ---------------------------------------------------------------------------
// WorkBuddy 网关端点（1.14：真实前缀 /api/v1；S 级契约，写路由未实弹）
// ---------------------------------------------------------------------------

export const WB_HTTP_ENDPOINTS = {
  health: "/api/v1/health",
  status: "/api/v1/status",
  sessions: "/api/v1/sessions",
  sessionsLive: "/api/v1/sessions/live",
  /** 「不占用 ACP writer」→ 原生作用于当前活跃会话 */
  reply: (sessionId: string): string =>
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/reply`,
  runs: "/api/v1/runs",
  run: (runId: string): string =>
    `/api/v1/runs/${encodeURIComponent(runId)}`,
  /** D2：中止作用于 run，未证明等同终止用户交互会话 */
  cancelRun: (runId: string): string =>
    `/api/v1/runs/${encodeURIComponent(runId)}/cancel`,
  runStream: (runId: string): string =>
    `/api/v1/runs/${encodeURIComponent(runId)}/stream`,
} as const;

// ---------------------------------------------------------------------------
// Kilo 受保护 HTTP 端点（1.15：从 shipped SDK 客户端资产实地定位，S 级 / 未实弹）
// 前缀存在 /session/* 与 /api/session/* 二义性（U），以 401→200 实跑为准，不硬编码猜测。
// ---------------------------------------------------------------------------

export const KILO_HTTP_PREFIX_CANDIDATES = ["", "/api"] as const;

export const KILO_HTTP_ENDPOINTS = {
  /** GET 会话列表 */
  listSessions: "/session",
  /** GET 会话状态 */
  sessionStatus: "/session/status",
  /** GET 消息读取（确认观测） */
  getMessages: (sessionId: string): string =>
    `/session/${encodeURIComponent(sessionId)}/message`,
  /** POST 注入消息 */
  injectMessage: (sessionId: string): string =>
    `/session/${encodeURIComponent(sessionId)}/message`,
  /** POST 异步注入 */
  promptAsync: (sessionId: string): string =>
    `/session/${encodeURIComponent(sessionId)}/prompt_async`,
  /** POST 中止（U13 静态候选，仍受 IsolationGuard 约束） */
  abort: (sessionId: string): string =>
    `/session/${encodeURIComponent(sessionId)}/abort`,
  /** DELETE = 删记录不停进程，绝不顶替 abort */
  deleteSession: (sessionId: string): string =>
    `/session/${encodeURIComponent(sessionId)}`,
  /** SSE 事件流 */
  events: "/event",
  /** 健康 / 401→200 验收 */
  globalHealth: "/global/health",
  project: "/project",
  apiHealth: "/api/health",
} as const;

/** Kilo basic auth 默认用户名（1.15：jt() `an(t.username)||"kilo"`） */
export const KILO_DEFAULT_USERNAME = "kilo";

/**
 * 是否允许 Kilo resume 派生新 OS 进程。默认 false：
 * 探针/实现/测试纪律要求不得启动新进程或向活跃会话写注入。
 */
export const KILO_ALLOW_PROCESS_SPAWN = false;
