/**
 * SseHub —— createEventBus<LiveSessionEvent>() + 全局键 / 每会话键 broadcast 封装。
 * connected / heartbeat 由 createSSEStream 内建；这里只负责 5 类业务事件。
 */
import type {
  AdapterHealth,
  ExternalSession,
  ExternalSessionEvent,
  ExternalSessionMessage,
  LiveSessionEvent,
} from "../../../shared/index.js";
import { createEventBus } from "../lib/sse";
import { SSE_KEY } from "./config";

const bus = createEventBus<LiveSessionEvent>();

/** 供 createSSEStream 使用（全局键 live-sessions） */
export function subscribeLiveSessions(
  key: string,
  callback: (event: LiveSessionEvent) => void,
): () => void {
  return bus.subscribe(key, callback);
}

function emit(event: LiveSessionEvent, sessionKey?: string): void {
  bus.broadcast(SSE_KEY, event);
  if (sessionKey) {
    bus.broadcast(sessionKey, event);
  }
}

/** 增量 patch：单条会话快照，前端按 dedupeKey 就地 merge，不整表刷新 */
export function broadcastSessionPatch(session: ExternalSession): void {
  emit({ type: "session-patch", session }, session.dedupeKey);
}

/** pending → delivered / failed / unsupported */
export function broadcastActionResult(message: ExternalSessionMessage): void {
  emit({ type: "action-result", message }, message.sessionId);
}

/** 只读 / 控制分离状态变化；401 → controlChannel.authState=auth_required */
export function broadcastHealth(health: AdapterHealth): void {
  emit({ type: "health-update", health });
}

/** 两路增量正文片段（默认只推元信息、content=NULL） */
export function broadcastEvent(
  event: ExternalSessionEvent,
  sessionKey?: string,
): void {
  emit({ type: "event-fragment", event }, sessionKey ?? event.sessionId);
}

/** SSE 断连 → 前端「同步中」 */
export function broadcastSync(
  connected: boolean,
  lastSyncedAt: string | null,
): void {
  emit({
    type: "sync-status",
    connected,
    lastSyncedAt: lastSyncedAt ? new Date(lastSyncedAt) : null,
  });
}

export const SSE_SUBSCRIPTION_KEY = SSE_KEY;
