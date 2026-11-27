/**
 * 002-session-board-bridge：会话摘要徽标（T016）。
 *
 * 任务卡/面板共用。状态色映射 normalizedState；stale 灰、宿主琥珀；
 * 来源标签 manual（人工）/ inferred（自动匹配）；空标题回退 source + id 前缀。
 */

import type { LinkedSessionSummary } from "shared";
import { cn } from "../../lib/utils";

interface SessionBadgeProps {
  session: LinkedSessionSummary;
  /** 点击深链到 /sessions?session=<id>；默认无动作（静态展示） */
  onClick?: (id: string) => void;
}

/** normalizedState → 视觉状态 */
const STATE_CLASS: Record<string, string> = {
  running: "bg-green-100 text-green-800 border-green-300",
  idle: "bg-slate-100 text-slate-700 border-slate-300",
  ended: "bg-gray-100 text-gray-500 border-gray-300",
  error: "bg-red-100 text-red-700 border-red-300",
};

/** 标题回退：空标题 → source + id 前缀（contracts §9 白名单内字段） */
export function sessionLabel(session: LinkedSessionSummary): string {
  if (session.title && session.title.trim().length > 0) {
    return session.title;
  }
  const idPrefix = session.externalSessionId.slice(0, 8);
  return `${session.source}:${idPrefix}`;
}

export function SessionBadge({ session, onClick }: SessionBadgeProps) {
  const interactive = typeof onClick === "function";
  const stateClass = STATE_CLASS[session.normalizedState] ?? STATE_CLASS.idle;

  return (
    <button
      type="button"
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium transition-colors",
        session.isStale
          ? "border-gray-300 bg-gray-100 text-gray-400 line-through"
          : stateClass,
        session.isHostInteractive &&
          !session.isStale &&
          "border-amber-300 bg-amber-100 text-amber-800",
        interactive && "cursor-pointer hover:opacity-80",
        !interactive && "cursor-default",
      )}
      onClick={(event) => {
        if (!interactive) {
          return;
        }
        event.stopPropagation();
        event.preventDefault();
        onClick(session.id);
      }}
      onPointerDown={(event) => {
        if (!interactive) {
          return;
        }
        // D11：dnd-kit listeners 挂在卡片包裹层，徽章必须阻断 pointerdown 冒泡
        event.stopPropagation();
      }}
      title={`${sessionLabel(session)} · ${session.linkOrigin === "manual" ? "人工关联" : "自动匹配"}`}
    >
      {/* 排序后首会话徽标：state 色点 */}
      <span
        aria-hidden
        className={cn(
          "inline-block h-1.5 w-1.5 rounded-full",
          session.isStale
            ? "bg-gray-300"
            : session.normalizedState === "running"
              ? "animate-pulse bg-green-500"
              : "bg-slate-400",
        )}
      />
      <span className="truncate">{sessionLabel(session)}</span>
      {session.linkOrigin === "manual" && (
        <span className="shrink-0 text-[10px] text-gray-500">手</span>
      )}
    </button>
  );
}
