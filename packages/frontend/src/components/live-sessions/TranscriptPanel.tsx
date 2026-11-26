/**
 * 正文窗口（D-C / 用户核心诉求）。
 *
 * - 必须提示「正文仅实时窗口、刷新后不保留」，别让用户误以为能回看历史。
 * - 默认「最近 N 条 · 内存窗口 · 未落库」；`storeTranscript=false` 说明不落库。
 * - 不显示「正文通道未确认」（U11 已 V）；找不到 .jsonl 显示「正文文件未就绪」不空白。
 * - `tasks/<id>/1.json` 是任务清单，永不混入正文流。
 */
import { Database, FileWarning } from "lucide-react";
import type {
  ExternalSessionEvent,
  ReadChannelState,
  TranscriptMode,
} from "shared";

interface TranscriptPanelProps {
  /** 正文实时窗口：仅 message / reasoning / tool_call / tool_result */
  records: ExternalSessionEvent[];
  /** AC-24 分区：状态 / 元信息事件（meta / title / snapshot / sahai-*） */
  statusRecords: ExternalSessionEvent[];
  mode: TranscriptMode;
  storeTranscript: boolean;
  readChannelState: ReadChannelState;
  truncated: boolean;
}

const KIND_LABEL: Record<string, string> = {
  message: "消息",
  reasoning: "推理",
  tool_call: "工具调用",
  tool_result: "工具结果",
  meta: "元信息",
  title: "标题",
  snapshot: "快照",
  fork_notice: "分支提示",
  unknown: "未知类型",
};

function formatTs(value: Date | null | undefined): string {
  if (!value) {
    return "—";
  }
  return new Date(value).toLocaleTimeString("zh-CN", { hour12: false });
}

export function TranscriptPanel({
  records,
  statusRecords,
  mode,
  storeTranscript,
  readChannelState,
  truncated,
}: TranscriptPanelProps) {
  const notReady = records.length === 0;
  return (
    <div className="space-y-2 rounded-md border border-gray-200 p-3">
      <div className="flex items-center gap-2">
        <Database className="h-4 w-4 text-gray-500" />
        <span className="text-sm font-semibold">会话正文 / 实时事件窗口</span>
        <span className="ml-auto text-[11px] text-gray-500">
          最近 {records.length} 条 · 内存窗口 · {mode}
        </span>
      </div>

      <div className="rounded-md bg-blue-50 px-2 py-2 text-xs text-blue-800">
        <strong>正文仅实时窗口、刷新后不保留。</strong> 读取后即时推送 SSE；{" "}
        {storeTranscript
          ? "当前已开启落库（storeTranscript=true），正文会写入本地库。"
          : "默认不落库（storeTranscript=false），只保留最近 N 条内存窗口。"}
      </div>
      <div className="text-[11px] text-gray-500">
        U11
        已定位本地正文通道（`projects/&lt;cwd-slug&gt;/&lt;conversationId&gt;.jsonl`
        追加写 tail）； `tasks/&lt;id&gt;/1.json`
        是任务清单，已显式排除、不混入正文流。 默认只推元信息（recordType / id /
        timestamp / role / cwd / sessionId），不粘贴正文内容。
      </div>

      {truncated && (
        <div className="text-[11px] text-amber-700">
          更早的正文记录已从内存窗口淘汰（truncated=true）。
        </div>
      )}

      {notReady ? (
        <div className="flex items-center gap-2 rounded-md border border-dashed border-gray-300 px-2 py-4 text-xs text-gray-600">
          <FileWarning className="h-4 w-4" />
          {readChannelState === "degraded" || readChannelState === "unreachable"
            ? "正文文件未就绪（只读链路降级），其它元信息仍会显示，不空白。"
            : "正文文件未就绪：暂无新增事件，或正文文件尚未生成。其它元信息仍会显示，不空白。"}
        </div>
      ) : (
        <div className="max-h-72 space-y-1 overflow-y-auto">
          {records.map((record) => (
            <div
              key={record.id}
              className="rounded border border-gray-100 px-2 py-1 font-mono text-[11px]"
            >
              <div className="flex flex-wrap items-center gap-2 text-gray-700">
                <span className="rounded bg-gray-100 px-1">
                  {KIND_LABEL[record.kind] ?? record.kind}
                </span>
                <span>{record.recordType}</span>
                {record.role && <span>role={record.role}</span>}
                <span>{formatTs(record.sourceTs ?? record.createdAt)}</span>
                {record.parentId && (
                  <span>parent={record.parentId.slice(0, 8)}</span>
                )}
              </div>
              <div className="text-gray-400">
                id={record.sourceRecordId ?? record.id}
                {record.cwd ? ` · cwd=${record.cwd}` : ""}
              </div>
              {record.content ? (
                <div className="mt-1 whitespace-pre-wrap break-all text-gray-600">
                  {record.content}
                </div>
              ) : (
                <div className="text-gray-400">
                  （正文不落库，仅元信息；开启 storeTranscript 后才显示内容）
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* AC-24：状态 / 元信息事件与正文窗口分区，绝不混排 */}
      <div className="border-t border-gray-100 pt-2">
        <div className="flex items-center gap-2 text-[11px] font-medium text-gray-600">
          状态 / 元信息事件流（独立分区）
          <span className="ml-auto text-gray-400">
            最近 {statusRecords.length} 条 · 同样仅内存窗口
          </span>
        </div>
        {statusRecords.length === 0 ? (
          <div className="mt-1 text-[11px] text-gray-400">
            暂无状态事件（sessions/*.json
            mtime、正文文件重写、ai-title、file-history-snapshot 等）。
          </div>
        ) : (
          <div className="mt-1 max-h-32 space-y-1 overflow-y-auto">
            {statusRecords.map((record) => (
              <div
                key={record.id}
                className="rounded border border-gray-100 px-2 py-1 font-mono text-[10px] text-gray-600"
              >
                <span className="rounded bg-gray-100 px-1">
                  {KIND_LABEL[record.kind] ?? record.kind}
                </span>{" "}
                {record.recordType} · id=
                {record.sourceRecordId ?? record.id} ·{" "}
                {formatTs(record.sourceTs ?? record.createdAt)}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
