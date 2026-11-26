/**
 * 诊断面板（D-A / D-B / 三路径凭证 / 门禁状态）。
 *
 * 绝不把 static 契约写成「已实弹」，绝不把 unverified 写成「已支持」：
 * - `writeExecution=unverified` → 「契约已定位 · 写执行待隔离实弹 · 门禁尚未通过」
 * - `kiloAuthProbe != 200` → Kilo send/abort 一律 unknown 置灰「需凭证且尚未验证」
 * - isolation.isolationVerified=false → 「未验证」
 */
import { ShieldAlert, X } from "lucide-react";
import type { Diagnostics } from "shared";

interface DiagnosticsPanelProps {
  diagnostics: Diagnostics | null;
  onRefresh: () => void;
  onClose: () => void;
}

const KILO_PROBE_LABEL: Record<Diagnostics["kiloAuthProbe"], string> = {
  "not-run": "未运行（401→200 验收未执行）",
  "401": "观测到 401，带凭证未达 200",
  "200": "401→200 验收通过（受保护通道已实跑）",
  auth_required: "需凭证且尚未验证",
};

const PATH_LABEL: Record<string, string> = {
  env: "① 进程 env（KILO_SERVER_PASSWORD / CODEBUDDY_GATEWAY_PASSWORD）",
  "sahai-settings":
    "② sahai settings 表（PUT /v1/external-sessions/config 手工写入）",
  "local-settings-json": "③ 只读本机 settings.json（当前实测无 gateway 键）",
};

export function DiagnosticsPanel({
  diagnostics,
  onRefresh,
  onClose,
}: DiagnosticsPanelProps) {
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4">
      <div className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-lg bg-white p-5 shadow-xl">
        <div className="flex items-center gap-2">
          <ShieldAlert className="h-4 w-4 text-amber-600" />
          <h2 className="text-sm font-semibold">
            诊断面板（D-A 隔离 / D-B Kilo 启用）
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="ml-auto rounded p-1 text-gray-500 hover:bg-gray-100"
            aria-label="关闭诊断面板"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {diagnostics ? (
          <div className="mt-4 space-y-3 text-xs">
            <section className="rounded-md border border-gray-200 p-3">
              <div className="font-semibold">门禁状态（写执行）</div>
              <div className="mt-1">
                <span
                  className={`rounded px-1.5 py-0.5 ${
                    diagnostics.writeExecution === "isolated-verified"
                      ? "bg-green-100 text-green-800"
                      : "bg-amber-100 text-amber-800"
                  }`}
                >
                  {diagnostics.writeExecution === "isolated-verified"
                    ? "已隔离验证"
                    : "unverified · 未验证"}
                </span>
              </div>
              <p className="mt-2 text-gray-600">
                {diagnostics.writeExecution === "isolated-verified"
                  ? "已在一次性隔离会话上完成首次可观测确认实弹；宿主交互会话仍永久禁实弹。"
                  : "契约、鉴权与可观测确认通道已确认；写执行待用户点击授权后完成首次端到端验证，门禁尚未通过。端点为随产品发布的 static 契约，未经 401→200 / 隔离实弹不得写成可用。"}
              </p>
            </section>

            <section className="rounded-md border border-gray-200 p-3">
              <div className="font-semibold">D-A 隔离验证</div>
              <div className="mt-1 flex flex-wrap gap-2">
                <span className="rounded bg-gray-100 px-1.5 py-0.5">
                  宿主会话已识别:{" "}
                  {diagnostics.isolation.hostSessionDetected ? "是" : "否"}
                </span>
                <span
                  className={`rounded px-1.5 py-0.5 ${
                    diagnostics.isolation.isolationVerified
                      ? "bg-green-100 text-green-800"
                      : "bg-amber-100 text-amber-800"
                  }`}
                >
                  {diagnostics.isolation.isolationVerified
                    ? "已隔离验证"
                    : "未验证"}
                </span>
              </div>
              <p className="mt-2 text-gray-600">{diagnostics.isolation.note}</p>
              <p className="mt-1 text-gray-600">
                宿主交互会话（匹配宿主 pid 或 kind:interactive 等强特征）默认禁
                send/abort 实弹，错误码
                LIVE_FIRE_BLOCKED；首次实弹只能在用户另开的 一次性隔离会话上、UI
                显式选中后执行。「停止监视」是独立动作，不影响外部进程。
              </p>
            </section>

            <section className="rounded-md border border-gray-200 p-3">
              <div className="font-semibold">
                D-B Kilo 受保护 HTTP（401→200）
              </div>
              <div className="mt-1">
                <span
                  className={`rounded px-1.5 py-0.5 ${
                    diagnostics.kiloAuthProbe === "200"
                      ? "bg-green-100 text-green-800"
                      : "bg-amber-100 text-amber-800"
                  }`}
                >
                  {diagnostics.kiloAuthProbe} ·{" "}
                  {KILO_PROBE_LABEL[diagnostics.kiloAuthProbe]}
                </span>
              </div>
              <p className="mt-2 text-gray-600">
                端点（GET /session、/session/status、/session/{"{id}"}
                /message、POST /session/{"{id}"}
                /message、/prompt_async、/abort、GET /event、/global/health）
                均由 shipped SDK 资产实地定位，属{" "}
                <strong>static 契约、未实弹</strong>； 前缀 /session/* 与
                /api/session/* 二义性以 401→200 实跑为准，不写死。
                拿到密码并实跑 401→200 之前，Kilo send / abort 一律 unknown 置灰
                「需凭证且尚未验证」。session delete 只删记录不停进程，不得顶替
                abort。
              </p>
            </section>

            <section className="rounded-md border border-gray-200 p-3">
              <div className="font-semibold">
                凭证三条回退路径（绝不回显值）
              </div>
              <ul className="mt-2 space-y-1">
                {diagnostics.credentialPaths.map((entry) => (
                  <li key={entry.path} className="rounded bg-gray-50 px-2 py-1">
                    <div className="flex items-center gap-2">
                      <span className="font-medium">
                        {PATH_LABEL[entry.path] ?? entry.path}
                      </span>
                      <span
                        className={`ml-auto rounded px-1.5 py-0.5 ${
                          entry.available
                            ? "bg-green-100 text-green-800"
                            : "bg-gray-100 text-gray-700"
                        }`}
                      >
                        {entry.available ? "available" : "unavailable"}
                      </span>
                    </div>
                    {!entry.available && entry.failureMode && (
                      <div className="mt-1 text-gray-600">
                        {entry.failureMode}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-gray-600">
                sahai 独立启动不继承探针 shell 的环境变量；若 401，UI
                显示「需凭证」 并引导 PUT
                /config，绝不静默空列表。凭证不回显、不写日志、不进 SSE。
              </p>
              {diagnostics.sahaiBootAuthenticate && (
                <div className="mt-2 rounded bg-amber-50 px-2 py-1 text-amber-900">
                  <div className="font-medium">
                    sahai 自身启动方式 authenticate() 实测结果
                  </div>
                  <div className="mt-1 break-all">
                    {diagnostics.sahaiBootAuthenticate}
                  </div>
                </div>
              )}
            </section>
          </div>
        ) : (
          <div className="mt-4 text-xs text-gray-500">
            暂无诊断数据，点击「刷新」从 GET /v1/external-sessions/diagnostics
            拉取。
          </div>
        )}

        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onRefresh}
            className="rounded-md border border-gray-300 px-3 py-1 text-xs"
          >
            刷新诊断
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md bg-gray-900 px-3 py-1 text-xs text-white"
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
