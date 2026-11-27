/**
 * 002-session-board-bridge：任务详情的关联会话面板（T016）。
 *
 * - 人工关联可解除（可选 onUnlink）；推断只标注不可解除；
 * - 空态文案；徽标点击深链 /sessions?session=<id>；
 * - 会话行永不删除，stale 灰显。
 */
import type { LinkedSessionSummary } from "shared";
import { cn } from "../../lib/utils";
import { SessionBadge, sessionLabel } from "./SessionBadge";

interface LinkedSessionsPanelProps {
  sessions: LinkedSessionSummary[];
  /** 人工关联的解除回调；缺省则面板整体只读（推断面板） */
  onUnlink?: (sessionId: string) => void;
  /** 解除操作进行中（禁用按钮防抖） */
  unlinking?: boolean;
  /** 深链导航：徽标/行点击跳转 /sessions?session=<id> */
  onNavigateToSession?: (sessionId: string) => void;
}

export function LinkedSessionsPanel({
  sessions,
  onUnlink,
  unlinking = false,
  onNavigateToSession,
}: LinkedSessionsPanelProps) {
  if (sessions.length === 0) {
    return (
      <div className="rounded-md border border-dashed border-gray-300 p-3 text-xs text-gray-400">
        暂无关联会话（人工关联或 claude-code 自动匹配将显示在此）
      </div>
    );
  }

  return (
    <ul className="space-y-1.5" data-testid="linked-sessions-list">
      {sessions.map((session) => (
        <li
          key={session.id}
          className={cn(
            "flex items-center gap-2 rounded-md border border-gray-200 px-2 py-1.5",
            session.isStale && "bg-gray-50 opacity-70",
          )}
        >
          <SessionBadge session={session} onClick={onNavigateToSession} />
          <span className="text-[11px] text-gray-400">
            {session.linkOrigin === "manual" ? "人工" : "自动"}
            {session.isStale ? " · stale" : ""}
            {session.isHostInteractive ? " · 宿主交互" : ""}
          </span>
          <span
            className="ml-auto text-[11px] text-gray-400"
            title={new Date(session.lastSeenAt).toLocaleString("zh-CN", {
              hour12: false,
            })}
          >
            {new Date(session.lastSeenAt).toLocaleTimeString("zh-CN", {
              hour12: false,
            })}
          </span>
          {session.linkOrigin === "manual" && onUnlink && (
            <button
              type="button"
              className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-red-500 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={unlinking}
              onClick={(event) => {
                event.stopPropagation();
                onUnlink(session.id);
              }}
            >
              解除
            </button>
          )}
          {/* 推断条目：仅标注，不可解除（推断是读取期派生，无存储可删） */}
          {session.linkOrigin === "inferred" && (
            <span
              className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-400"
              title={`${sessionLabel(session)} 为自动匹配，无法解除`}
            >
              推断
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}
