import { Lock, ShieldCheck, ShieldOff, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ControlEvent, ControlTier } from "shared";
import { CONTROL_TIERS, getToolTier } from "shared";
import { useControlPolicy } from "../hooks/useControlPolicy";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select";

/** 档位展示名：read/write/manage/full 的稳定 UI 标签。 */
const TIER_LABELS: Record<ControlTier, string> = {
  read: "Read only",
  write: "Read + write",
  manage: "Up to manage",
  full: "Full control",
};

/** 一键收回后的横幅提示（含最近被拦截的工具）。 */
const BLOCKED_MESSAGES: Record<string, string> = {
  CONTROL_REVOKED: "Control taken back — only read tools are allowed",
  PERMISSION_DENIED: "Tool blocked by permission tier",
  APPROVAL_REQUIRED: "Tool blocked — approval required",
};

/**
 * R3：全局控制条（挂在 Layout 顶栏）。
 *
 * - 档位下拉（read/write/manage/full）→ PATCH /v1/control/policy
 * - "Take back control" ↔ 恢复按钮（locked 状态切换）
 * - 订阅 /v1/control/stream，SSE 推送策略变更即刷新，多标签页同步
 */
export function ControlBar() {
  const [blockedNotice, setBlockedNotice] = useState<string | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleBlocked = (event: ControlEvent) => {
    if (event.type !== "control-action-blocked") {
      return;
    }
    const toolTier = getToolTier(event.tool);
    const base =
      BLOCKED_MESSAGES[event.reason] ?? `Tool blocked: ${event.tool}`;
    setBlockedNotice(
      toolTier === "read" ? base : `${base} (${event.tool}, ${toolTier} tier)`,
    );
    if (noticeTimer.current) {
      clearTimeout(noticeTimer.current);
    }
    // 6 秒后自动消失；组件卸载时清理
    noticeTimer.current = setTimeout(() => setBlockedNotice(null), 6000);
  };

  useEffect(() => {
    return () => {
      if (noticeTimer.current) {
        clearTimeout(noticeTimer.current);
      }
    };
  }, []);

  const { policy, connected, setMaxTier, takeBack, unlock } =
    useControlPolicy(handleBlocked);

  const locked = policy?.locked ?? false;
  const maxTier = policy?.maxTier ?? "full";

  return (
    <div className="flex items-center gap-2">
      {locked ? (
        <span
          className="hidden sm:inline-flex items-center gap-1 rounded-full bg-red-100 px-2.5 py-1 text-xs font-medium text-red-700"
          role="status"
        >
          <Lock className="h-3 w-3" />
          Read only
        </span>
      ) : (
        <span
          className={cn(
            "hidden sm:inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium",
            connected
              ? "bg-emerald-100 text-emerald-700"
              : "bg-gray-100 text-gray-500",
          )}
          role="status"
        >
          <ShieldCheck className="h-3 w-3" />
          {connected ? "Agent control" : "Offline"}
        </span>
      )}

      <Select
        value={maxTier}
        onValueChange={(value) => {
          setMaxTier(value as ControlTier);
        }}
        disabled={locked}
      >
        <SelectTrigger
          className="h-8 w-[150px] text-xs"
          aria-label="Agent permission tier"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {CONTROL_TIERS.map((tier) => (
            <SelectItem key={tier} value={tier}>
              {TIER_LABELS[tier]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {locked ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            unlock();
          }}
        >
          <Undo2 className="h-4 w-4" />
          Restore
        </Button>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="destructive"
          onClick={() => {
            takeBack();
          }}
        >
          <ShieldOff className="h-4 w-4" />
          Take back control
        </Button>
      )}

      {blockedNotice && (
        <span
          className="hidden lg:inline-flex items-center rounded-md bg-amber-50 px-2.5 py-1 text-xs text-amber-800 border border-amber-200 max-w-[260px] truncate"
          role="alert"
        >
          {blockedNotice}
        </span>
      )}
    </div>
  );
}
