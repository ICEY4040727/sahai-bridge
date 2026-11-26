/**
 * 设置 / 凭证面板（AC-21 / D-B / D-C）。
 *
 * - 凭证只写不回显：密码框永远为空，只显示 `configured:boolean`；
 *   不写日志、不进 SSE；GET /v1/settings 白名单不含这些键。
 * - 非 loopback endpoint → 400 NON_LOOPBACK_REJECTED 且不出站（后端 assertLoopback）。
 * - `autoReadEnabled` 默认 false，必须用户显式开启；
 *   `storeTranscript` 默认 false，开启后正文才落库。
 * - Kilo：用户自启受控 server（KILO_SERVER_PASSWORD=<secret> kilo serve --port <p>）
 *   后填写 endpoint + 密码；401→200 实跑前 send/abort 仍 unknown 置灰。
 */
import { KeyRound, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { ConfigStatus, TranscriptMode, UpdateConfigInput } from "shared";

interface ConfigPanelProps {
  configs: ConfigStatus[];
  busy: boolean;
  error: string | null;
  onSave: (input: UpdateConfigInput) => Promise<void>;
  onClose: () => void;
}

interface Draft {
  endpoint: string;
  password: string;
  username: string;
  autoReadEnabled: boolean;
  storeTranscript: boolean;
  transcriptMode: TranscriptMode;
}

function draftFrom(config: ConfigStatus | undefined): Draft {
  return {
    endpoint: config?.endpoint ?? "",
    password: "",
    username: "",
    autoReadEnabled: config?.autoReadEnabled ?? false,
    storeTranscript: config?.storeTranscript ?? false,
    transcriptMode: "memory",
  };
}

export function ConfigPanel({
  configs,
  busy,
  error,
  onSave,
  onClose,
}: ConfigPanelProps) {
  const [source, setSource] = useState<string>(
    configs[0]?.source ?? "workbuddy",
  );
  const [draft, setDraft] = useState<Draft>(() =>
    draftFrom(
      configs.find(
        (item) => item.source === (configs[0]?.source ?? "workbuddy"),
      ),
    ),
  );

  useEffect(() => {
    setDraft(draftFrom(configs.find((item) => item.source === source)));
  }, [source, configs]);

  const current = configs.find((item) => item.source === source);

  const save = async (): Promise<void> => {
    const input: UpdateConfigInput = {
      source,
      autoReadEnabled: draft.autoReadEnabled,
      storeTranscript: draft.storeTranscript,
      transcriptMode: draft.transcriptMode,
    };
    if (draft.endpoint.trim().length > 0) {
      input.endpoint = draft.endpoint.trim();
    }
    if (draft.password.length > 0) {
      input.password = draft.password;
    }
    if (source === "kilo" && draft.username.trim().length > 0) {
      input.username = draft.username.trim();
    }
    await onSave(input);
    setDraft((prev) => ({ ...prev, password: "" }));
  };

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4">
      <div className="max-h-[85vh] w-full max-w-xl overflow-y-auto rounded-lg bg-white p-5 shadow-xl">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-gray-600" />
          <h2 className="text-sm font-semibold">Live Sessions 设置 / 凭证</h2>
          <button
            type="button"
            onClick={onClose}
            className="ml-auto rounded p-1 text-gray-500 hover:bg-gray-100"
            aria-label="关闭设置面板"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 space-y-3 text-xs">
          <label className="block">
            <span className="font-medium">源</span>
            <select
              value={source}
              onChange={(event) => setSource(event.target.value)}
              className="mt-1 w-full rounded-md border border-gray-200 px-2 py-1"
              aria-label="选择源"
            >
              {configs.map((item) => (
                <option key={item.source} value={item.source}>
                  {item.source}
                </option>
              ))}
              {configs.length === 0 && (
                <option value="workbuddy">workbuddy</option>
              )}
            </select>
          </label>

          <div className="rounded-md bg-gray-50 px-2 py-2 text-gray-600">
            <div>
              当前状态：configured={current?.configured ? "true" : "false"} ·
              credentialSource={current?.credentialSource ?? "none"} · loopback=
              {current?.loopback ? "true" : "false"} · storeTranscript=
              {current?.storeTranscript ? "true" : "false"}
            </div>
            <div className="mt-1">
              密码<strong>永不回显</strong>。留空表示不修改；仅回
              configured:boolean。非 loopback 地址会被拒绝且不会发出任何出站请求
              （400 NON_LOOPBACK_REJECTED）。
            </div>
          </div>

          <label className="block">
            <span className="font-medium">Endpoint（仅 loopback）</span>
            <input
              type="text"
              value={draft.endpoint}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, endpoint: event.target.value }))
              }
              placeholder="http://127.0.0.1:8080"
              className="mt-1 w-full rounded-md border border-gray-200 px-2 py-1 font-mono"
            />
          </label>

          <label className="block">
            <span className="font-medium">
              密码（写入 settings 表，不回显）
            </span>
            <input
              type="password"
              value={draft.password}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, password: event.target.value }))
              }
              placeholder="留空表示不修改"
              autoComplete="new-password"
              className="mt-1 w-full rounded-md border border-gray-200 px-2 py-1"
            />
          </label>

          {source === "kilo" && (
            <label className="block">
              <span className="font-medium">
                Basic auth 用户名（默认 kilo）
              </span>
              <input
                type="text"
                value={draft.username}
                onChange={(event) =>
                  setDraft((prev) => ({
                    ...prev,
                    username: event.target.value,
                  }))
                }
                placeholder="kilo"
                className="mt-1 w-full rounded-md border border-gray-200 px-2 py-1 font-mono"
              />
              <span className="mt-1 block text-gray-500">
                自启受控 server：KILO_SERVER_PASSWORD=&lt;secret&gt; kilo serve
                --port &lt;p&gt;，然后在此填 endpoint + 密码。401→200 实跑前
                send / abort 仍 unknown 置灰。
              </span>
            </label>
          )}

          <label className="flex items-start gap-2 rounded-md border border-gray-200 px-2 py-2">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={draft.autoReadEnabled}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  autoReadEnabled: event.target.checked,
                }))
              }
            />
            <span>
              自动读取本机凭证（默认关，AC-21）。sahai 独立启动不继承探针 shell
              的 env；`~/.workbuddy/settings.json` 当前实测无 gateway 键。
              三条回退路径各自失败表现见诊断面板。
            </span>
          </label>

          <label className="flex items-start gap-2 rounded-md border border-gray-200 px-2 py-2">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={draft.storeTranscript}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  storeTranscript: event.target.checked,
                }))
              }
            />
            <span>
              落库正文（默认关）。关闭时 `external_session_events`
              只存状态事件且 content=NULL；Kilo export 与 WorkBuddy jsonl tail
              读取后即时推 SSE、 只保留最近 N=200 条内存窗口，刷新后不保留。
            </span>
          </label>

          <label className="block">
            <span className="font-medium">正文模式</span>
            <select
              value={draft.transcriptMode}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  transcriptMode: event.target.value as TranscriptMode,
                }))
              }
              className="mt-1 w-full rounded-md border border-gray-200 px-2 py-1"
            >
              <option value="memory">memory（默认 · 内存实时窗口）</option>
              <option value="off">off（不读取正文）</option>
              <option value="persist">persist（配合落库开关）</option>
            </select>
          </label>

          {error && (
            <div className="rounded-md border border-red-200 bg-red-50 px-2 py-2 text-red-800">
              {error}
            </div>
          )}
        </div>

        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-gray-300 px-3 py-1 text-xs"
          >
            取消
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => save()}
            className="rounded-md bg-gray-900 px-3 py-1 text-xs text-white disabled:opacity-50"
          >
            {busy ? "保存中" : "保存（PUT /config）"}
          </button>
        </div>
      </div>
    </div>
  );
}
