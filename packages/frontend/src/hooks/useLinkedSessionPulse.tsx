/**
 * 002-session-board-bridge T022：看板单连接实时脉冲（D9）。
 *
 * - 全页仅一个 `session-patch` EventSource；不为每张卡片建连；
 * - 只认当前关联集合内的 `session.id`（ref 持有，任务刷新不重连）；
 * - `SessionPatchEvent.safeParse` 校验；非法 / 未关联 patch 直接丢弃；
 * - `useLinkedSessionLive(summary)` 返回合并值；无 provider 时退回静态摘要；
 * - 卸载由 `useEventSource` cleanup 关闭连接；禁止轮询定时器。
 */
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type ExternalSession,
  type LinkedSessionSummary,
  SessionPatchEvent,
} from "shared";
import { getLiveSessionsStreamUrl } from "../api/externalSessions";
import { useEventSource } from "./useEventSource";

interface PulseContextValue {
  live: Map<string, ExternalSession>;
}

const LinkedSessionPulseContext = createContext<PulseContextValue | null>(null);

/**
 * 脉冲 reducer（导出供测试）：仅当 patch 的会话 id 在关联集合内才写入。
 * 返回新 Map（不可变更新）；未关联返回原引用（不触发重渲染）。
 */
export function applySessionPatch(
  prev: Map<string, ExternalSession>,
  event: SessionPatchEvent,
  tracked: ReadonlySet<string>,
): Map<string, ExternalSession> {
  if (!tracked.has(event.session.id)) {
    return prev;
  }
  const next = new Map(prev);
  next.set(event.session.id, event.session);
  return next;
}

/**
 * 关联集合变化后的剪枝（导出供测试）：不再被跟踪的 patch 已无意义，
 * 必须从 live 中剔除，否则卡片解除/改绑后会短暂沿用旧会话状态。
 * 无变化时返回原引用（React 据此跳过重渲染）。
 */
export function pruneLiveSessions(
  prev: Map<string, ExternalSession>,
  tracked: ReadonlySet<string>,
): Map<string, ExternalSession> {
  let next: Map<string, ExternalSession> | null = null;
  for (const id of prev.keys()) {
    if (!tracked.has(id)) {
      next ??= new Map(prev);
      next.delete(id);
    }
  }
  return next ?? prev;
}

interface LinkedSessionPulseProviderProps {
  /** 任意带 linkedSessions 的任务载荷（Task / TaskWithRepository） */
  tasks: ReadonlyArray<{ linkedSessions?: LinkedSessionSummary[] }>;
  children: ReactNode;
}

export function LinkedSessionPulseProvider({
  tasks,
  children,
}: LinkedSessionPulseProviderProps) {
  const [live, setLive] = useState<Map<string, ExternalSession>>(new Map());

  // 最新关联集合放 ref：任务列表刷新只更新 ref，不重连 SSE（D9）
  const trackedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const next = new Set<string>();
    for (const task of tasks) {
      for (const summary of task.linkedSessions ?? []) {
        next.add(summary.id);
      }
    }
    trackedRef.current = next;
    // 关联解除/任务删除后剔除旧 patch（D9：只保留当前关联集合的状态）
    setLive((prev) => pruneLiveSessions(prev, next));
  }, [tasks]);

  const handlePatch = useCallback((raw: string) => {
    let event: SessionPatchEvent | null = null;
    try {
      const parsed = SessionPatchEvent.safeParse(JSON.parse(raw));
      if (parsed.success) {
        event = parsed.data;
      }
    } catch {
      return;
    }
    if (!event) {
      return;
    }
    setLive((prev) => applySessionPatch(prev, event, trackedRef.current));
  }, []);

  const eventHandlers = useMemo(
    () => [{ event: "session-patch", handler: handlePatch }],
    [handlePatch],
  );
  // 单连接：组件卸载时 useEventSource 自动 close
  useEventSource({ url: getLiveSessionsStreamUrl() }, eventHandlers);

  const value = useMemo(() => ({ live }), [live]);

  return (
    <LinkedSessionPulseContext.Provider value={value}>
      {children}
    </LinkedSessionPulseContext.Provider>
  );
}

/**
 * 摘要与实时 patch 的合并（导出供测试）：按 `lastSeenAt` 新者为准。
 * SSE patch 可能早于最近一次 `/tasks` 快照（任务刷新晚于 patch 到达时），
 * 此时保留摘要，避免旧 patch 长时间覆盖新快照；patch 较新或同刻才覆盖。
 * patch 不携带 `linkOrigin`，覆盖时始终保留摘要的关系来源。
 */
export function mergeLiveSummary(
  summary: LinkedSessionSummary,
  patched: ExternalSession | undefined,
): LinkedSessionSummary {
  if (!patched || patched.lastSeenAt.getTime() < summary.lastSeenAt.getTime()) {
    return summary;
  }
  return {
    id: patched.id,
    source: patched.source,
    externalSessionId: patched.externalSessionId,
    title: patched.title,
    normalizedState: patched.normalizedState,
    isStale: patched.isStale,
    isHostInteractive: patched.isHostInteractive,
    lastSeenAt: patched.lastSeenAt,
    linkOrigin: summary.linkOrigin,
  };
}

/**
 * 徽章读取合并值：patch 命中同 id 且不旧于摘要时以 patch 为准；
 * 无 provider（独立测试 / 非看板页）退回静态摘要。
 */
export function useLinkedSessionLive(
  summary: LinkedSessionSummary | null | undefined,
): LinkedSessionSummary | null {
  const ctx = useContext(LinkedSessionPulseContext);
  if (!summary) {
    return null;
  }
  return mergeLiveSummary(summary, ctx?.live.get(summary.id));
}
