/**
 * useLiveSessions —— SWR 初始快照 + useEventSource 增量 merge + 动作调用。
 *
 * AC-15：列表只发 `session-patch` 单条快照，按 dedupeKey 就地 merge，
 * 不整表 `mutate()`，保留滚动与展开态；SSE 断连显示「同步中」。
 * D-C：正文只进内存环形窗口（N=200），刷新后不保留。
 */
import { useAtom, useSetAtom } from "jotai";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type {
  CreateActionInput,
  ExternalSessionMessage,
  UpdateConfigInput,
} from "shared";
import useSWR from "swr";
import {
  dispatchLiveSessionAction,
  getLiveSessionActions,
  getLiveSessionConfig,
  getLiveSessionDiagnostics,
  getLiveSessionHealth,
  getLiveSessions,
  getLiveSessionsStreamUrl,
  getLiveSessionTranscript,
  parseLiveSessionEvent,
  probeLiveSessions,
  stopWatchingLiveSession,
  updateLiveSessionConfig,
} from "../api/externalSessions";
import {
  configAtom,
  diagnosticsAtom,
  filtersAtom,
  healthAtom,
  receiptsAtom,
  sessionsAtom,
  settingsOpenAtom,
  snapshotCountsAtom,
  statusEventsAtom,
  syncAtom,
  TRANSCRIPT_KINDS,
  TRANSCRIPT_WINDOW_N,
  transcriptAtom,
} from "../state/liveSessions";
import type { EventHandler } from "./useEventSource";
import { useEventSource } from "./useEventSource";

function mergeReceipt(
  prev: Map<string, ExternalSessionMessage[]>,
  message: ExternalSessionMessage,
): Map<string, ExternalSessionMessage[]> {
  const next = new Map(prev);
  const list = next.get(message.sessionId) ?? [];
  const index = list.findIndex((item) => item.id === message.id);
  if (index >= 0) {
    const copy = [...list];
    copy[index] = message;
    next.set(message.sessionId, copy);
  } else {
    next.set(message.sessionId, [...list, message]);
  }
  return next;
}

export function useLiveSessions() {
  const [sessionMap, setSessions] = useAtom(sessionsAtom);
  const setSnapshotCounts = useSetAtom(snapshotCountsAtom);
  const [filters, setFilters] = useAtom(filtersAtom);
  const setHealth = useSetAtom(healthAtom);
  const setTranscripts = useSetAtom(transcriptAtom);
  const setStatusEvents = useSetAtom(statusEventsAtom);
  const setReceipts = useSetAtom(receiptsAtom);
  const setSync = useSetAtom(syncAtom);
  const setConfig = useSetAtom(configAtom);
  const setDiagnostics = useSetAtom(diagnosticsAtom);

  // 首屏默认只拉非 stale 会话；勾选“显示 stale”后不再截断，才能看到完整历史列表。
  const sourceParam = filters.source === "all" ? undefined : filters.source;
  const limit = filters.includeStale ? undefined : 100;
  const swrKey = `/external-sessions?includeStale=${filters.includeStale}${limit ? `&limit=${limit}` : ""}${sourceParam ? `&source=${encodeURIComponent(sourceParam)}` : ""}`;
  const { data, error: loadError, isLoading, mutate } = useSWR(
    swrKey,
    () =>
      getLiveSessions({
        includeStale: filters.includeStale,
        limit,
        source: sourceParam,
      }),
    {
      revalidateOnFocus: false,
      // 默认错误退避会指数拉长到十几分钟，后端恢复后页面仍卡在
      // 「初始快照加载失败」。把上限压到 8s，配合下方 SSE 重连的主动刷新。
      onErrorRetry: (_error, _key, _config, revalidate, opts) => {
        const delay = Math.min(1000 * 2 ** Math.min(opts.retryCount, 3), 8000);
        setTimeout(() => void revalidate(opts), delay);
      },
    },
  );

  // 初始快照：与已有 SSE patch 就地合并（不丢弃较新的增量）
  useEffect(() => {
    if (!data) return;
    setSnapshotCounts({
      totalCount: data.totalCount ?? null,
      staleCount: data.staleCount ?? null,
    });
    setSessions((prev) => {
      const next = new Map(prev);
      for (const session of data.sessions) {
        const existing = next.get(session.dedupeKey);
        if (
          !existing ||
          existing.updatedAt.getTime() <= session.updatedAt.getTime()
        ) {
          next.set(session.dedupeKey, session);
        }
      }
      return next;
    });
  }, [data, setSessions, setSnapshotCounts]);

  const handleSessionPatch = useCallback(
    (raw: string) => {
      const event = parseLiveSessionEvent(raw);
      if (!event || event.type !== "session-patch") return;
      const session = event.session;
      setSessions((prev) => {
        const next = new Map(prev);
        next.set(session.dedupeKey, session);
        return next;
      });
    },
    [setSessions],
  );

  const handleActionResult = useCallback(
    (raw: string) => {
      const event = parseLiveSessionEvent(raw);
      if (!event || event.type !== "action-result") return;
      setReceipts((prev) => mergeReceipt(prev, event.message));
    },
    [setReceipts],
  );

  const handleHealth = useCallback(
    (raw: string) => {
      const event = parseLiveSessionEvent(raw);
      if (!event || event.type !== "health-update") return;
      setHealth((prev) => {
        const others = prev.filter((item) => item.source !== event.health.source);
        return [...others, event.health];
      });
    },
    [setHealth],
  );

  /** AC-24：正文窗口与状态 / 元信息事件流严格分区，互不混排 */
  const handleFragment = useCallback(
    (raw: string) => {
      const event = parseLiveSessionEvent(raw);
      if (!event || event.type !== "event-fragment") return;
      const fragment = event.event;
      const setter = TRANSCRIPT_KINDS.has(fragment.kind)
        ? setTranscripts
        : setStatusEvents;
      setter((prev) => {
        const next = new Map(prev);
        const list = [...(next.get(fragment.sessionId) ?? [])];
        list.push(fragment);
        while (list.length > TRANSCRIPT_WINDOW_N) list.shift();
        next.set(fragment.sessionId, list);
        return next;
      });
    },
    [setTranscripts, setStatusEvents],
  );

  const handleSync = useCallback(
    (raw: string) => {
      const event = parseLiveSessionEvent(raw);
      if (!event || event.type !== "sync-status") return;
      setSync({
        connected: event.connected,
        lastSyncedAt: event.lastSyncedAt ?? null,
        error: event.connected ? null : "同步中：SSE 连接断开，正在重连",
      });
    },
    [setSync],
  );

  const eventHandlers: EventHandler[] = useMemo(
    () => [
      { event: "session-patch", handler: handleSessionPatch },
      { event: "action-result", handler: handleActionResult },
      { event: "health-update", handler: handleHealth },
      { event: "event-fragment", handler: handleFragment },
      { event: "sync-status", handler: handleSync },
    ],
    [
      handleSessionPatch,
      handleActionResult,
      handleHealth,
      handleFragment,
      handleSync,
    ],
  );

  const { connected, error: sseError, reconnect } = useEventSource(
    { url: getLiveSessionsStreamUrl() },
    eventHandlers,
  );

  useEffect(() => {
    setSync((prev) => ({
      connected,
      lastSyncedAt: prev.lastSyncedAt,
      error: connected ? null : sseError ?? prev.error,
    }));
  }, [connected, sseError, setSync]);

  const refreshConfig = useCallback(async () => {
    const snapshot = await getLiveSessionConfig();
    setConfig(snapshot.sources);
    return snapshot.sources;
  }, [setConfig]);

  const refreshDiagnostics = useCallback(async () => {
    const value = await getLiveSessionDiagnostics();
    setDiagnostics(value);
    return value;
  }, [setDiagnostics]);

  const refreshHealth = useCallback(async () => {
    const snapshot = await getLiveSessionHealth();
    setHealth(snapshot.sources);
    return snapshot.sources;
  }, [setHealth]);

  /**
   * SSE 重连成功（false -> true 边沿）视为后端恢复：主动重新拉一次初始快照、
   * 健康 / 配置 / 诊断。首屏那组 useEffect 只跑一次且失败被静默吞掉，
   * 光靠 SWR 退避或 SSE patch 补不齐断线期间丢失的快照与诊断。
   * 这里不整表清空，快照仍按 dedupeKey 就地 merge（AC-15）。
   */
  const wasConnected = useRef<boolean | null>(null);
  useEffect(() => {
    const recovered = connected && wasConnected.current === false;
    wasConnected.current = connected;
    if (!recovered) return;
    void mutate().catch(() => undefined);
    void refreshConfig().catch(() => undefined);
    void refreshDiagnostics().catch(() => undefined);
    void refreshHealth().catch(() => undefined);
  }, [connected, mutate, refreshConfig, refreshDiagnostics, refreshHealth]);

  const runProbe = useCallback(async () => {
    const response = await probeLiveSessions();
    setHealth(response.sources);
    await Promise.all([refreshConfig(), refreshDiagnostics()]);
    return response.sources;
  }, [setHealth, refreshConfig, refreshDiagnostics]);

  const saveConfig = useCallback(
    async (input: UpdateConfigInput) => {
      const result = await updateLiveSessionConfig(input);
      await Promise.all([refreshConfig(), refreshDiagnostics(), refreshHealth()]);
      return result;
    },
    [refreshConfig, refreshDiagnostics, refreshHealth],
  );

  const dispatchAction = useCallback(
    async (sessionId: string, input: CreateActionInput) => {
      const response = await dispatchLiveSessionAction(sessionId, input);
      setReceipts((prev) => mergeReceipt(prev, response.message));
      return response.message;
    },
    [setReceipts],
  );

  const loadReceipts = useCallback(
    async (sessionId: string) => {
      const response = await getLiveSessionActions(sessionId);
      setReceipts((prev) => {
        const next = new Map(prev);
        next.set(sessionId, response.messages);
        return next;
      });
      return response.messages;
    },
    [setReceipts],
  );

  const loadTranscript = useCallback(
    async (sessionId: string, limit = TRANSCRIPT_WINDOW_N) => {
      const response = await getLiveSessionTranscript(sessionId, limit);
      setTranscripts((prev) => {
        const next = new Map(prev);
        next.set(sessionId, response.records);
        return next;
      });
      return response;
    },
    [setTranscripts],
  );

  const stopWatching = useCallback(
    async (sessionId: string) => stopWatchingLiveSession(sessionId),
    [],
  );

  const sessions = useMemo(
    () => Array.from(sessionMap.values()),
    [sessionMap],
  );

  const setFiltersFromUi = useCallback(
    (next: { includeStale: boolean; source: string }) =>
      setFilters((prev) => ({ ...prev, ...next })),
    [setFilters],
  );

  return {
    sessions,
    filters,
    setFilters: setFiltersFromUi,
    isLoading,
    loadError: loadError ? String(loadError) : null,
    connected,
    sseError,
    reconnect,
    mutate,
    dispatchAction,
    loadReceipts,
    loadTranscript,
    stopWatching,
    refreshConfig,
    refreshDiagnostics,
    refreshHealth,
    runProbe,
    saveConfig,
  };
}
