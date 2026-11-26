/**
 * 全局健康条 + 降级横幅（AC-11 / AC-21 / D-C）。
 *
 * - 只读链路（本地文件 / jsonl tail）与控制链路（受保护 HTTP）分离展示。
 * - 401 / AUTH_REQUIRED / 不可达 → 明确降级横幅 + 引导 `PUT /config`，
 *   **禁止静默空列表**。
 * - D-C/PM rev.2 第 2 点：本地正文窗口免鉴权，401 时**不连正文一起隐藏**，
 *   只隐藏受保护 HTTP 通道数据；横幅必须明确写出这一点。
 * - SSE 断连 → 「同步中」；能力三态来自运行时探针，不硬编码。
 */
import {
  Activity,
  RefreshCw,
  Settings2,
  Stethoscope,
  WifiOff,
} from "lucide-react";
import type { AdapterHealth } from "shared";

interface HealthBarProps {
  health: AdapterHealth[];
  connected: boolean;
  sseError: string | null;
  probing: boolean;
  onProbe: () => void;
  onOpenConfig: () => void;
  onOpenDiagnostics: () => void;
}

function stateClass(state: string): string {
  if (state === "ok" || state === "verified") {
    return "bg-green-100 text-green-800";
  }
  if (state === "auth_required" || state === "401" || state === "degraded") {
    return "bg-amber-100 text-amber-800";
  }
  if (state === "unreachable") {
    return "bg-red-100 text-red-800";
  }
  return "bg-gray-100 text-gray-700";
}

/** 判定是否存在需要「需凭证 / 不可达」横幅的控制链路降级 */
function degradedSources(health: AdapterHealth[]): AdapterHealth[] {
  return health.filter((item) => {
    const state = item.controlChannel.authState;
    if (state === "auth_required" || state === "unreachable") {
      return true;
    }
    const reason = item.controlChannel.degradeReason ?? "";
    return reason.includes("AUTH_REQUIRED") || reason.includes("401");
  });
}

export function HealthBar({
  health,
  connected,
  sseError,
  probing,
  onProbe,
  onOpenConfig,
  onOpenDiagnostics,
}: HealthBarProps) {
  const degraded = degradedSources(health);
  const readDegraded = health.filter((item) => item.readChannel.state !== "ok");

  return (
    <div className="space-y-2 rounded-md border border-gray-200 bg-white p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Activity className="h-4 w-4 text-gray-500" />
        <span className="text-sm font-semibold">全局健康条</span>
        <span
          className={`rounded px-1.5 py-0.5 text-[11px] ${
            connected
              ? "bg-green-100 text-green-800"
              : "bg-amber-100 text-amber-800"
          }`}
        >
          {connected ? "SSE 已连接" : "同步中：SSE 连接断开，正在重连"}
        </span>
        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            onClick={onProbe}
            disabled={probing}
            className="flex items-center gap-1 rounded-md border border-gray-300 px-2 py-1 text-xs disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${probing ? "animate-spin" : ""}`}
            />
            {probing ? "只读重探测中" : "只读重探测"}
          </button>
          <button
            type="button"
            onClick={onOpenConfig}
            className="flex items-center gap-1 rounded-md border border-gray-300 px-2 py-1 text-xs"
          >
            <Settings2 className="h-3.5 w-3.5" />
            设置 / 凭证
          </button>
          <button
            type="button"
            onClick={onOpenDiagnostics}
            className="flex items-center gap-1 rounded-md border border-gray-300 px-2 py-1 text-xs"
          >
            <Stethoscope className="h-3.5 w-3.5" />
            诊断面板
          </button>
        </div>
      </div>

      <div className="flex flex-wrap gap-2 text-[11px]">
        {health.length === 0 ? (
          <span className="text-gray-500">
            尚未取得健康快照。点击「只读重探测」获取（只发 GET / 只读 CLI）。
          </span>
        ) : (
          health.map((item) => (
            <div
              key={item.source}
              className="flex flex-wrap items-center gap-1 rounded border border-gray-200 px-2 py-1"
            >
              <span className="font-mono font-semibold">{item.source}</span>
              <span
                className={`rounded px-1 ${stateClass(item.readChannel.state)}`}
              >
                只读: {item.readChannel.state}
              </span>
              <span
                className={`rounded px-1 ${stateClass(item.controlChannel.authState)}`}
              >
                控制: {item.controlChannel.authState}
              </span>
              <span className="rounded bg-gray-100 px-1 text-gray-700">
                凭证: {item.credentialSource}
              </span>
              <span className="rounded bg-gray-100 px-1 text-gray-700">
                自动读取: {item.autoReadEnabled ? "开" : "关"}
              </span>
              <span className="text-gray-500">
                能力:{" "}
                {item.capabilities
                  .map((cap) => `${cap.action}=${cap.state}`)
                  .join(", ") || "—"}
              </span>
            </div>
          ))
        )}
      </div>

      {!connected && (
        <div className="flex items-center gap-2 rounded-md bg-amber-50 px-2 py-2 text-xs text-amber-800">
          <WifiOff className="h-4 w-4" />
          <span>
            同步中：SSE 连接断开，正在重连。列表保留最后快照，恢复后按
            session-patch 单条就地合并。
            {sseError ? `（${sseError}）` : ""}
          </span>
        </div>
      )}

      {degraded.map((item) => (
        <div
          key={`degraded-${item.source}`}
          className="rounded-md border border-amber-300 bg-amber-50 px-2 py-2 text-xs text-amber-900"
        >
          <div className="font-semibold">
            需凭证 / 控制链路降级：{item.source}（
            {item.controlChannel.authState}）
          </div>
          <div className="mt-1">
            {item.controlChannel.degradeReason ??
              "受保护 HTTP 通道需凭证，请通过 PUT /v1/external-sessions/config 手工配置 endpoint + 密码。"}
          </div>
          <div className="mt-1">
            仅隐藏该源的<strong>受保护 HTTP 通道</strong>数据；本地正文窗口
            （`projects/&lt;cwd-slug&gt;/&lt;conversationId&gt;.jsonl`
            tail）免鉴权， 401 / AUTH_REQUIRED
            时仍会显示，不连正文一起隐藏。禁止静默空列表。
          </div>
        </div>
      ))}

      {readDegraded.map((item) => (
        <div
          key={`read-${item.source}`}
          className="rounded-md border border-red-200 bg-red-50 px-2 py-2 text-xs text-red-900"
        >
          只读链路降级：{item.source}（{item.readChannel.state}）·{" "}
          {item.readChannel.degradeReason ?? "本地源文件不可达，保留最后快照"}
        </div>
      ))}

      <div className="text-[11px] text-gray-500">
        门禁状态：契约、鉴权与可观测确认通道已确认；写执行待用户点击授权后在隔离会话完成首次端到端验证，
        <strong>门禁尚未通过</strong>。能力由运行时只读探针 +
        隔离验证结果动态驱动。
      </div>
    </div>
  );
}
