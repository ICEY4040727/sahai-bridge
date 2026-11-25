/**
 * Live Sessions 独立 Jotai atoms（AC-15 / 隔离铁律）。
 * 与现有 Tasks / Kanban 数据层完全隔离，不复用任何既有 atom。
 */
import { atom } from "jotai";
import type {
  AdapterHealth,
  ConfigStatus,
  Diagnostics,
  ExternalSession,
  ExternalSessionEvent,
  ExternalSessionMessage,
} from "shared";

/** 按 dedupeKey 就地 merge，绝不整表刷新；保留滚动 / 展开态 */
export const sessionsAtom = atom<Map<string, ExternalSession>>(new Map());

export interface LiveSessionFilters {
  source: string;
  search: string;
  includeStale: boolean;
}

export const filtersAtom = atom<LiveSessionFilters>({
  source: "all",
  search: "",
  includeStale: false,
});

/** 首屏快照统计（含隐藏 stale 数），由 GET /v1/external-sessions 返回 */
export const snapshotCountsAtom = atom<{
  totalCount: number | null;
  staleCount: number | null;
}>({ totalCount: null, staleCount: null });

export const selectedIdAtom = atom<string | null>(null);

/** 只读 / 控制分离的健康条 */
export const healthAtom = atom<AdapterHealth[]>([]);

/** D-C：正文内存环形窗口（N=200），刷新后不保留 */
export const transcriptAtom = atom<Map<string, ExternalSessionEvent[]>>(
  new Map(),
);

/** AC-24：状态 / 元信息事件单独分区，不混入正文实时窗口 */
export const statusEventsAtom = atom<Map<string, ExternalSessionEvent[]>>(
  new Map(),
);

/** 进入正文窗口的 kind（与后端 JsonlTailService.WINDOW_KINDS 对齐） */
export const TRANSCRIPT_KINDS: ReadonlySet<string> = new Set([
  "message",
  "reasoning",
  "tool_call",
  "tool_result",
]);

export interface SyncState {
  connected: boolean;
  lastSyncedAt: Date | null;
  error: string | null;
}

export const syncAtom = atom<SyncState>({
  connected: false,
  lastSyncedAt: null,
  error: null,
});

export const configAtom = atom<ConfigStatus[]>([]);
export const diagnosticsAtom = atom<Diagnostics | null>(null);

/** 内联常驻动作回执，按 sessionId 分组 */
export const receiptsAtom = atom<Map<string, ExternalSessionMessage[]>>(
  new Map(),
);

/** D-A：用户显式选中隔离会话的授权标记（默认 false） */
export const isolationConfirmedAtom = atom<boolean>(false);

/** 配置 / 诊断面板开合 */
export const settingsOpenAtom = atom<boolean>(false);
export const diagnosticsOpenAtom = atom<boolean>(false);

/** 正文窗口上限（与后端 RING_BUFFER_N 对齐） */
export const TRANSCRIPT_WINDOW_N = 200;
