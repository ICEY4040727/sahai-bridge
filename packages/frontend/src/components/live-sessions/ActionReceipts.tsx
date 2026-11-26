/**
 * 内联常驻动作回执条（AC-10）：status + errorCode + 人话原因 + 重试 + 查诊断。
 * `LIVE_FIRE_BLOCKED` 明示「当前交互会话，隔离验证前不实弹」。
 * fallback 标「非原生路径」，不 toast 一闪而过。
 */
import { AlertTriangle, RotateCcw } from "lucide-react";
import type { ExternalSessionMessage } from "shared";

interface ActionReceiptsProps {
  messages: ExternalSessionMessage[];
  onRetry?: (message: ExternalSessionMessage) => void;
  onOpenDiagnostics: () => void;
}

const STATUS_LABEL: Record<string, string> = {
  pending: "待确认",
  delivered: "已送达",
  failed: "失败",
  unsupported: "不支持",
};

const ERROR_REASON: Record<string, string> = {
  LIVE_FIRE_BLOCKED:
    "当前交互会话，隔离验证前不实弹（动作分发前已拒绝，未发出任何出站请求）",
  TIMEOUT: "10 秒内未观测到源侧确认，已超时",
  AUTH_REQUIRED: "需要凭证：请在设置中手工配置（PUT /config）",
  UNSUPPORTED: "该动作不受支持或需二次确认",
  PROBE_UNKNOWN: "能力未探测通过，禁止实弹",
  TRANSPORT_ERROR: "传输失败或源侧未受理",
};

export function ActionReceipts({
  messages,
  onRetry,
  onOpenDiagnostics,
}: ActionReceiptsProps) {
  return (
    <div className="space-y-2 rounded-md border border-gray-200 p-3">
      <div className="flex items-center justify-between">
        <span className="text-sm font-semibold">控制动作回执</span>
        <button
          type="button"
          onClick={onOpenDiagnostics}
          className="text-xs text-blue-600 underline"
        >
          查看诊断
        </button>
      </div>
      {messages.length === 0 ? (
        <div className="text-xs text-gray-500">
          暂无动作回执。所有动作都会落一条可追溯记录（pending / delivered /
          failed / unsupported）。
        </div>
      ) : (
        messages.map((message) => {
          const blocked = message.errorCode === "LIVE_FIRE_BLOCKED";
          return (
            <div
              key={message.id}
              className={`rounded-md border px-2 py-2 text-xs ${
                blocked
                  ? "border-amber-300 bg-amber-50 text-amber-900"
                  : message.status === "delivered"
                    ? "border-green-200 bg-green-50 text-green-900"
                    : message.status === "failed"
                      ? "border-red-200 bg-red-50 text-red-900"
                      : "border-gray-200 bg-gray-50 text-gray-700"
              }`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">
                  {STATUS_LABEL[message.status] ?? message.status}
                </span>
                <span>{message.actionType}</span>
                {message.errorCode && (
                  <span className="font-mono">{message.errorCode}</span>
                )}
                {message.pathKind === "fallback" && (
                  <span className="rounded bg-amber-100 px-1 text-amber-800">
                    非原生路径 · 替代路径
                  </span>
                )}
                <span className="ml-auto font-mono text-[10px]">
                  {new Date(message.createdAt).toLocaleTimeString("zh-CN", {
                    hour12: false,
                  })}
                </span>
              </div>
              <div className="mt-1 flex items-start gap-1">
                {blocked && <AlertTriangle className="mt-0.5 h-3.5 w-3.5" />}
                <span>
                  {message.errorCode
                    ? (ERROR_REASON[message.errorCode] ??
                      message.fallbackNote ??
                      message.errorCode)
                    : message.confirmationKind
                      ? `可观测确认：${message.confirmationKind}`
                      : (message.fallbackNote ?? "—")}
                </span>
              </div>
              {message.fallbackNote && !message.errorCode && (
                <div className="mt-1 text-[11px]">{message.fallbackNote}</div>
              )}
              {message.deliveredAt && (
                <div className="mt-1 text-[11px]">
                  送达时间：
                  {new Date(message.deliveredAt).toLocaleString("zh-CN")}
                </div>
              )}
              {onRetry && (message.status === "failed" || blocked) && (
                <button
                  type="button"
                  onClick={() => onRetry(message)}
                  className="mt-1 flex items-center gap-1 rounded border border-gray-300 px-2 py-0.5 text-[11px]"
                >
                  <RotateCcw className="h-3 w-3" />
                  重试 / 去设置
                </button>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
