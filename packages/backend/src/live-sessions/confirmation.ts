/**
 * ConfirmationWatcher —— ≤2s 可观测确认（AC-4 / 架构 §5.5 / 主理人指令第 5 点）。
 *
 * 铁律：适配器 `ok` **不等于** delivered；必须在 CONFIRM_WINDOW_MS 内
 * 观测到 `source_ack` / `state_changed` / `run_started` / 通过严格归属校验的
 * `transcript_echo` 之一，否则保持 pending（10s 后转 failed+TIMEOUT）。
 * 正文回显不得作为唯一或必需判据。
 */

import type { ConfirmationKind } from "../../../shared/index.js";
import { kiloAdapter } from "./adapters/kilo";
import type {
  ObservableContext,
  RawTranscriptRecord,
} from "./adapters/types.js";
import { CONFIRM_WINDOW_MS, WB_HTTP_ENDPOINTS } from "./config";
import { safeGet } from "./secrets";

/** 已被其它动作消费过的 transcript_echo dedupeKey */
const consumedEchoKeys = new Set<string>();

export function resetConsumedEchoKeys(): void {
  consumedEchoKeys.clear();
}

export interface TranscriptEchoTarget {
  /** 目标会话的 externalSessionId（派生新会话 / 新 run 的 id 不算） */
  targetExternalSessionId: string;
  content: string | null;
  actionCreatedAt: string;
  /** 该动作之前是否已观测到至少一种非正文确认 */
  hasIndependentSignal: boolean;
}

/**
 * `transcript_echo` 严格归属校验六条（架构 §5.5）：
 * 1. type === message 且 role === user
 * 2. 记录 sessionId 严格等于目标 externalSessionId（派生新会话不算）
 * 3. 记录 timestamp 晚于动作 createdAt
 * 4. 文本与动作 content 精确匹配（D-C 默认 content=NULL → 无法满足，如实不计入）
 * 5. 同 dedupeKey 未被其它动作消费过
 * 6. 不得作为唯一/必需判据（由 hasIndependentSignal / ActionService 标注把关）
 */
export function validateTranscriptEcho(
  record: RawTranscriptRecord,
  target: TranscriptEchoTarget,
): boolean {
  if (record.recordType !== "message" || record.kind !== "message") {
    return false;
  }
  if (record.role !== "user") {
    return false;
  }
  if (!record.sourceTs) {
    return false;
  }
  if (
    new Date(record.sourceTs).getTime() <=
    new Date(target.actionCreatedAt).getTime()
  ) {
    return false;
  }
  // D-C 默认不落库 / 不进 SSE 明文 → content 为 null，无法满足精确文本匹配
  if (record.content === null || target.content === null) {
    return false;
  }
  if (record.content !== target.content) {
    return false;
  }
  if (consumedEchoKeys.has(record.dedupeKey)) {
    return false;
  }

  const targetId = target.targetExternalSessionId.startsWith("conversation:")
    ? target.targetExternalSessionId.slice("conversation:".length)
    : target.targetExternalSessionId;
  if (!record.dedupeKey.includes(`:${targetId}:`)) {
    return false;
  }

  consumedEchoKeys.add(record.dedupeKey);
  return true;
}

interface Observation {
  kind: ConfirmationKind;
  detail: string;
}

function priority(kind: ConfirmationKind): number {
  switch (kind) {
    case "source_ack":
      return 4;
    case "run_started":
      return 3;
    case "state_changed":
      return 2;
    case "transcript_echo":
      return 1;
    default:
      return 0;
  }
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** 单次只读观测（只发 GET，绝不写） */
async function pollOnce(
  observable: ObservableContext,
  baseline: Record<string, unknown> | null,
): Promise<Observation | null> {
  if (observable.provider === "mock") {
    return observable.sourceAck
      ? { kind: "source_ack", detail: "mock 隔离会话源侧受理信号" }
      : null;
  }
  if (observable.provider === "workbuddy") {
    const endpoint = (observable.endpoint ?? "").replace(/\/$/, "");
    const auth = observable.authorization;
    if (!(endpoint && auth)) {
      return null;
    }
    try {
      const status = await safeGet(
        `${endpoint}${WB_HTTP_ENDPOINTS.status}`,
        auth,
      );
      if (
        status.status === 200 &&
        status.body &&
        typeof status.body === "object"
      ) {
        const body = status.body as Record<string, unknown>;
        const signature = JSON.stringify({
          busy: body.busy,
          runStatus: body.runStatus,
          lastCompletedAt: body.lastCompletedAt,
          activeSessionId: body.activeSessionId,
        });
        if (baseline && baseline.statusSignature !== signature) {
          return { kind: "state_changed", detail: "/api/v1/status 状态变化" };
        }
        if (observable.sourceAck) {
          return {
            kind: "source_ack",
            detail: "/api/v1/status 200 + 源侧 delivered:true",
          };
        }
      }
      const sessions = await safeGet(
        `${endpoint}${WB_HTTP_ENDPOINTS.sessions}`,
        auth,
      );
      if (sessions.status === 200) {
        const list = Array.isArray(sessions.body)
          ? (sessions.body as Array<Record<string, unknown>>)
          : [];
        const total = list.reduce(
          (sum, item) =>
            sum +
            (typeof item.messageCount === "number" ? item.messageCount : 0),
          0,
        );
        if (
          baseline &&
          typeof baseline.messageCountTotal === "number" &&
          total > baseline.messageCountTotal
        ) {
          return {
            kind: "state_changed",
            detail: "/api/v1/sessions messageCount 增加",
          };
        }
      }
      if (observable.runId) {
        const run = await safeGet(
          `${endpoint}${WB_HTTP_ENDPOINTS.run(observable.runId)}`,
          auth,
        );
        if (run.status === 200) {
          const body = run.body as Record<string, unknown> | null;
          if (body?.active === true) {
            return { kind: "run_started", detail: "新 runId active:true" };
          }
        }
      }
    } catch {
      // 探测失败由 health 表达降级，不静默抛给动作层
      return null;
    }
    return null;
  }
  // Kilo：GET /session/{id}/message + /session/status + SSE GET /event（S 级）
  try {
    const http = kiloAdapter.getHttpBranch();
    const messages = await http.getMessages(
      observable.session.externalSessionId,
    );
    if (messages.status === 200 && observable.sourceAck) {
      return {
        kind: "source_ack",
        detail: "GET /session/{id}/message 200 + 源侧受理信号",
      };
    }
    const status = await http.sessionStatus();
    if (
      status.status === 200 &&
      baseline &&
      baseline.kiloStatus !== JSON.stringify(status.body)
    ) {
      return { kind: "state_changed", detail: "GET /session/status 状态变化" };
    }
  } catch {
    return null;
  }
  return null;
}

export interface ObserveOptions {
  deadlineMs?: number;
  /** 供测试注入的正文记录（D-C 默认 content=NULL，通常不满足回显判据） */
  records?: RawTranscriptRecord[];
  sleep?: (ms: number) => Promise<void>;
}

/**
 * 在 ≤2s 窗口内并发观测；命中返回 ConfirmationKind，否则 "none"。
 * `ok` 但不满足观测 → 绝不判 delivered。
 */
export async function observe(
  observable: ObservableContext | null,
  actionCreatedAt: string,
  content: string | null,
  targetExternalSessionId: string,
  options: ObserveOptions = {},
): Promise<ConfirmationKind> {
  if (!observable) {
    return "none";
  }
  const deadlineMs = options.deadlineMs ?? CONFIRM_WINDOW_MS;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = Date.now() + deadlineMs;
  let best: ConfirmationKind = "none";
  let baseline: Record<string, unknown> | null = observable.baseline;

  // 首轮建立 baseline（只读 GET）
  if (
    observable.provider === "workbuddy" &&
    observable.endpoint &&
    observable.authorization
  ) {
    try {
      const status = await safeGet(
        `${observable.endpoint.replace(/\/$/, "")}${WB_HTTP_ENDPOINTS.status}`,
        observable.authorization,
      );
      if (
        status.status === 200 &&
        status.body &&
        typeof status.body === "object"
      ) {
        const body = status.body as Record<string, unknown>;
        baseline = {
          ...(baseline ?? {}),
          statusSignature: JSON.stringify({
            busy: body.busy,
            runStatus: body.runStatus,
            lastCompletedAt: body.lastCompletedAt,
            activeSessionId: body.activeSessionId,
          }),
        };
      }
    } catch {
      // 忽略：baseline 缺省时仍可依赖 sourceAck
    }
  }

  const records = options.records ?? [];
  for (;;) {
    const observation = await pollOnce(observable, baseline);
    if (observation && priority(observation.kind) > priority(best)) {
      best = observation.kind;
    }
    // 正文回显严格归属校验（不得作为唯一/必需判据）
    if (records.length > 0 && priority("transcript_echo") > priority(best)) {
      const hasIndependentSignal = best !== "none";
      for (const record of records) {
        if (
          validateTranscriptEcho(record, {
            targetExternalSessionId,
            content,
            actionCreatedAt,
            hasIndependentSignal,
          })
        ) {
          best = "transcript_echo";
          break;
        }
      }
    }
    if (
      best === "source_ack" ||
      best === "run_started" ||
      best === "state_changed"
    ) {
      return best;
    }
    if (Date.now() >= deadline) {
      break;
    }
    await sleep(Math.min(200, Math.max(0, deadline - Date.now())));
  }
  return best;
}
