/**
 * 三态能力条（AC-9）+ D-A 隔离门控 + D-B Kilo 置灰 + Radix 二次确认。
 *
 * - `verified` 可用 / `unsupported` 禁用含原因 / `unknown` 禁用「该动作尚未验证」。
 * - 宿主交互会话（isHostInteractive）默认禁用实弹按钮并标注
 *   「当前交互会话，隔离验证前不实弹」，除非 UI 显式选中隔离会话。
 * - Kilo `send` / `abort` 标「需凭证且尚未验证」置灰（401→200 实跑前不得写成可用）。
 * - abort 与 send 同等实现（D2 已由主理人收口），首次实弹同样只在隔离会话执行；
 *   abort 额外要求二次确认。
 * - fallback 一律标「替代路径 · 非原会话」。
 * - 「停止监视」是独立动作，绝不冒充中止。
 */
import * as AlertDialogPrimitive from "@radix-ui/react-alert-dialog";
import {
  AlertTriangle,
  RotateCcw,
  Send,
  ShieldAlert,
  Square,
} from "lucide-react";
import { useState } from "react";
import type {
  Capability,
  CreateActionInput,
  ExternalSession,
  ExternalSessionMessage,
} from "shared";

const HOST_BLOCK_NOTE = "当前交互会话，隔离验证前不实弹";
const UNVERIFIED_NOTE = "该动作尚未验证";
const KILO_UNVERIFIED_NOTE = "需凭证且尚未验证";

interface CapabilityBarProps {
  session: ExternalSession;
  isolationConfirmed: boolean;
  onIsolationConfirmedChange: (value: boolean) => void;
  dispatchAction: (
    sessionId: string,
    input: CreateActionInput,
  ) => Promise<ExternalSessionMessage>;
  onStopWatching: () => void;
}

function actionLabel(action: string): string {
  switch (action) {
    case "message":
      return "发送消息";
    case "abort":
      return "中止（abort）";
    case "resume":
      return "继续（resume）";
    default:
      return action;
  }
}

function ActionIcon({ action }: { action: string }) {
  if (action === "abort") {
    return <Square className="h-3.5 w-3.5" />;
  }
  if (action === "resume") {
    return <RotateCcw className="h-3.5 w-3.5" />;
  }
  return <Send className="h-3.5 w-3.5" />;
}

export function CapabilityBar({
  session,
  isolationConfirmed,
  onIsolationConfirmedChange,
  dispatchAction,
  onStopWatching,
}: CapabilityBarProps) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [abortOpen, setAbortOpen] = useState(false);
  const hostBlocked = session.isHostInteractive;

  const reasonFor = (capability: Capability): string => {
    if (hostBlocked) {
      return HOST_BLOCK_NOTE;
    }
    if (capability.state === "unsupported") {
      return capability.reason ?? "该动作不受支持";
    }
    if (capability.state === "unknown") {
      if (session.source === "kilo") {
        return KILO_UNVERIFIED_NOTE;
      }
      return capability.reason ?? UNVERIFIED_NOTE;
    }
    return capability.reason ?? "";
  };

  const isEnabled = (capability: Capability): boolean => {
    if (hostBlocked) {
      return false;
    }
    if (capability.state === "verified") {
      return true;
    }
    // 隔离会话显式选中后允许「验证性实弹」，用于完成首次端到端验证
    if (capability.state === "unknown") {
      return isolationConfirmed;
    }
    return false;
  };

  const run = async (
    capability: Capability,
    extra: Partial<CreateActionInput> = {},
  ): Promise<void> => {
    if (!isEnabled(capability)) {
      return;
    }
    if (capability.action === "message" && !text.trim()) {
      return;
    }
    setBusy(true);
    try {
      await dispatchAction(session.id, {
        actionType: capability.action,
        content: capability.action === "message" ? text.trim() : undefined,
        isolationConfirmed,
        ...extra,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 rounded-md border border-gray-200 p-3">
      <div className="flex items-center justify-between">
        <span className="text-sm font-semibold">控制能力（三态）</span>
        <span className="text-xs text-gray-500">
          中止与发送同等实现；首次实弹只在隔离会话执行
        </span>
      </div>

      {hostBlocked && (
        <div className="flex items-center gap-2 rounded-md bg-amber-50 px-2 py-2 text-xs text-amber-800">
          <ShieldAlert className="h-4 w-4" />
          <span>
            {HOST_BLOCK_NOTE}
            ：此会话被识别为宿主交互会话，实弹按钮默认禁用且不会发出任何出站请求。
          </span>
        </div>
      )}

      <label className="flex items-start gap-2 rounded-md border border-dashed border-gray-300 px-2 py-2 text-xs">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={isolationConfirmed}
          disabled={hostBlocked}
          onChange={(event) => onIsolationConfirmedChange(event.target.checked)}
          aria-label="显式选中隔离会话"
        />
        <span>
          我已显式选中<strong>一次性隔离会话</strong>
          ，允许在此会话上做首次实弹验证。
          {hostBlocked && "（宿主交互会话不可勾选）"}
        </span>
      </label>

      <div className="flex items-center gap-2">
        <input
          type="text"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="要发送的消息文本"
          className="flex-1 rounded-md border border-gray-200 px-2 py-1 text-sm"
          aria-label="消息文本"
        />
      </div>

      <div className="flex flex-wrap gap-2">
        {session.capabilities.map((capability) => {
          const enabled = isEnabled(capability) && !busy;
          const reason = reasonFor(capability);
          const isAbort = capability.action === "abort";
          return (
            <div key={capability.action} className="flex flex-col gap-1">
              {isAbort ? (
                <AlertDialogPrimitive.Root
                  open={abortOpen}
                  onOpenChange={setAbortOpen}
                >
                  <AlertDialogPrimitive.Trigger asChild>
                    <button
                      type="button"
                      disabled={!enabled}
                      className="flex items-center gap-1 rounded-md border border-gray-300 px-2 py-1 text-xs font-medium disabled:cursor-not-allowed disabled:bg-gray-100 disabled:text-gray-400"
                    >
                      <ActionIcon action={capability.action} />
                      {actionLabel(capability.action)}
                    </button>
                  </AlertDialogPrimitive.Trigger>
                  <AlertDialogPrimitive.Portal>
                    <AlertDialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50" />
                    <AlertDialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 w-full max-w-md -translate-x-1/2 -translate-y-1/2 rounded-lg bg-white p-5 shadow-lg">
                      <AlertDialogPrimitive.Title className="text-sm font-semibold">
                        确认中止该隔离会话？
                      </AlertDialogPrimitive.Title>
                      <AlertDialogPrimitive.Description className="mt-2 text-xs text-gray-600">
                        中止与发送同等实现，将向源侧发出
                        abort/cancel。首次实弹只在被显式选中的隔离会话上执行；此动作不是「停止监视」。
                      </AlertDialogPrimitive.Description>
                      <div className="mt-4 flex justify-end gap-2">
                        <AlertDialogPrimitive.Cancel asChild>
                          <button
                            type="button"
                            className="rounded-md border border-gray-300 px-3 py-1 text-xs"
                          >
                            取消
                          </button>
                        </AlertDialogPrimitive.Cancel>
                        <AlertDialogPrimitive.Action asChild>
                          <button
                            type="button"
                            className="rounded-md bg-red-600 px-3 py-1 text-xs text-white"
                            onClick={() => {
                              run(capability, { confirmed: true });
                            }}
                          >
                            确认中止
                          </button>
                        </AlertDialogPrimitive.Action>
                      </div>
                    </AlertDialogPrimitive.Content>
                  </AlertDialogPrimitive.Portal>
                </AlertDialogPrimitive.Root>
              ) : (
                <button
                  type="button"
                  disabled={!enabled}
                  onClick={() => run(capability)}
                  className="flex items-center gap-1 rounded-md border border-gray-300 px-2 py-1 text-xs font-medium disabled:cursor-not-allowed disabled:bg-gray-100 disabled:text-gray-400"
                >
                  <ActionIcon action={capability.action} />
                  {actionLabel(capability.action)}
                  {capability.state === "unknown" &&
                  isolationConfirmed &&
                  !hostBlocked
                    ? "（隔离验证）"
                    : ""}
                </button>
              )}
              <span className="max-w-[220px] text-[10px] text-gray-500">
                {capability.state}
                {capability.fallback ? " · 替代路径 · 非原会话" : ""}
                {reason ? ` · ${reason}` : ""}
              </span>
            </div>
          );
        })}
      </div>

      <div className="flex items-center justify-between border-t border-gray-100 pt-2 text-xs">
        <span className="flex items-center gap-1 text-gray-500">
          <AlertTriangle className="h-3.5 w-3.5" />
          停止监视只解除 sahai 订阅，不影响外部进程，非中止
        </span>
        <button
          type="button"
          onClick={onStopWatching}
          className="rounded-md border border-gray-300 px-2 py-1 text-xs"
        >
          停止监视
        </button>
      </div>
    </div>
  );
}
