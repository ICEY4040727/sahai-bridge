/**
 * 会话列表：源徽标 / 原始状态 / cwd / 更新时间 / stale 置灰不删除 /
 * 只读·控制双鉴权徽标 / 能力标签 / 宿主交互会话徽标（D-A）。
 */
import { AlertTriangle, Radio, ShieldAlert } from "lucide-react";
import type { ExternalSession } from "shared";
import type { LiveSessionFilters } from "../../state/liveSessions";

interface SessionListProps {
  sessions: ExternalSession[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  filters: LiveSessionFilters;
  onFiltersChange: (filters: LiveSessionFilters) => void;
  totalCount?: number | null;
  staleCount?: number | null;
}

function formatTime(value: Date | null | undefined): string {
  if (!value) {
    return "—";
  }
  return new Date(value).toLocaleTimeString("zh-CN", { hour12: false });
}

/**
 * 列表可见性判定：源 / 是否含 stale / 搜索。
 * 页面级选中逻辑也复用该函数，避免详情区展示列表中被过滤掉的会话。
 */
export function filterLiveSessions(
  sessions: ExternalSession[],
  filters: LiveSessionFilters,
): ExternalSession[] {
  return sessions.filter((session) => {
    if (filters.source !== "all" && session.source !== filters.source) {
      return false;
    }
    if (!filters.includeStale && session.isStale) {
      return false;
    }
    if (filters.search) {
      const haystack = [
        session.title,
        session.externalSessionId,
        session.cwd,
        session.sourceStatus,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(filters.search.toLowerCase())) {
        return false;
      }
    }
    return true;
  });
}

export function SessionList({
  sessions,
  selectedId,
  onSelect,
  filters,
  onFiltersChange,
  totalCount,
  staleCount,
}: SessionListProps) {
  const sources = Array.from(new Set(sessions.map((item) => item.source)));
  const filtered = filterLiveSessions(sessions, filters);

  return (
    <div className="flex h-full flex-col">
      <div className="space-y-2 border-b border-gray-200 p-3">
        <div className="flex items-center gap-2">
          <Radio className="h-4 w-4 text-gray-500" />
          <span className="text-sm font-semibold">Live Sessions</span>
          <span className="ml-auto text-xs text-gray-500">
            {filtered.length} / {sessions.length}
          </span>
        </div>
        {(totalCount != null || staleCount != null) && (
          <div className="text-[11px] text-gray-500">
            快照共 {totalCount ?? "—"} 条，其中 stale {staleCount ?? "—"} 条
            （隐藏 stale 不删行）
          </div>
        )}
        <input
          type="text"
          value={filters.search}
          onChange={(event) =>
            onFiltersChange({ ...filters, search: event.target.value })
          }
          placeholder="搜索标题 / ID / 工作目录"
          className="w-full rounded-md border border-gray-200 px-2 py-1 text-sm"
          aria-label="搜索会话"
        />
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select
            value={filters.source}
            onChange={(event) =>
              onFiltersChange({ ...filters, source: event.target.value })
            }
            className="rounded-md border border-gray-200 px-2 py-1"
            aria-label="按源筛选"
          >
            <option value="all">全部源</option>
            {sources.map((source) => (
              <option key={source} value={source}>
                {source}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-1 text-gray-600">
            <input
              type="checkbox"
              checked={filters.includeStale}
              onChange={(event) =>
                onFiltersChange({
                  ...filters,
                  includeStale: event.target.checked,
                })
              }
            />
            显示 stale
          </label>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto">
        {filtered.length === 0 ? (
          <div className="p-4 text-sm text-gray-500">
            暂无会话。若源需要凭证或不可达，请查看右侧降级横幅与诊断面板（禁止静默空列表）。
          </div>
        ) : (
          filtered.map((session) => (
            <button
              key={session.dedupeKey}
              type="button"
              onClick={() => onSelect(session.id)}
              className={`w-full border-b border-gray-100 px-3 py-2 text-left transition-colors hover:bg-gray-50 ${
                selectedId === session.id ? "bg-blue-50" : ""
              } ${session.isStale ? "opacity-60" : ""}`}
            >
              <div className="flex items-center gap-2">
                <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] font-mono text-gray-700">
                  {session.source}
                </span>
                <span className="truncate text-sm font-medium">
                  {session.title ?? session.externalSessionId}
                </span>
                {session.isHostInteractive && (
                  <span className="flex items-center gap-1 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] text-amber-800">
                    <ShieldAlert className="h-3 w-3" />
                    宿主交互会话
                  </span>
                )}
                {session.isStale && (
                  <span className="text-[10px] text-gray-500">stale</span>
                )}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-gray-500">
                <span>
                  状态: {session.sourceStatus ?? session.normalizedState}
                </span>
                <span className="truncate">cwd: {session.cwd ?? "—"}</span>
                <span>{formatTime(session.updatedAt)}</span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px]">
                <span
                  className={`rounded px-1.5 py-0.5 ${
                    session.readChannelState === "ok"
                      ? "bg-green-100 text-green-800"
                      : "bg-amber-100 text-amber-800"
                  }`}
                >
                  只读: {session.readChannelState}
                </span>
                <span
                  className={`rounded px-1.5 py-0.5 ${
                    session.controlAuthState === "ok"
                      ? "bg-green-100 text-green-800"
                      : session.controlAuthState === "auth_required"
                        ? "bg-amber-100 text-amber-800"
                        : "bg-gray-100 text-gray-700"
                  }`}
                >
                  控制: {session.controlAuthState}
                </span>
                {session.capabilities.slice(0, 3).map((capability) => (
                  <span
                    key={capability.action}
                    className="rounded bg-gray-100 px-1.5 py-0.5 text-gray-600"
                  >
                    {capability.action}: {capability.state}
                    {capability.fallback ? " · fallback" : ""}
                  </span>
                ))}
                {session.isHostInteractive && (
                  <span className="flex items-center gap-1 text-amber-700">
                    <AlertTriangle className="h-3 w-3" />
                    默认禁实弹
                  </span>
                )}
              </div>
            </button>
          ))
        )}
      </div>
    </div>
  );
}
