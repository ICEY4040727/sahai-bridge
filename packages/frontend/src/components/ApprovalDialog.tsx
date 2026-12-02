import { Clock, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApprovalDecision, ApprovalRequest, ControlTier } from "shared";
import { ApiError } from "../api/client";
import {
  getControlStreamUrl,
  getPendingApprovals,
  parseControlEvent,
  resolveApprovalRequest,
} from "../api/control";
import type { EventHandler } from "../hooks/useEventSource";
import { useEventSource } from "../hooks/useEventSource";
import { cn } from "../lib/utils";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog";

const MAX_TRACKED_RESOLVED_IDS = 500;

const TIER_BADGE_STYLES: Record<ControlTier, string> = {
  read: "border-emerald-200 bg-emerald-50 text-emerald-700",
  write: "border-amber-200 bg-amber-50 text-amber-800",
  manage: "border-orange-200 bg-orange-50 text-orange-800",
  full: "border-red-200 bg-red-50 text-red-700",
};

function computeRemainingSeconds(expiresAt: string, nowMs: number): number {
  const remainingMs = Date.parse(expiresAt) - nowMs;
  if (!Number.isFinite(remainingMs)) {
    return 0;
  }
  return Math.max(0, Math.ceil(remainingMs / 1000));
}

/**
 * R2b：ask 模式异步审批弹窗（挂在 Layout 顶层，跨页面生效）。
 *
 * - 首屏与 SSE 重连时拉取 `GET /v1/control/approvals` 恢复队列，支持刷新不丢单；
 * - 订阅 `/v1/control/stream` 的 `control-approval-requested` / `control-approval-resolved`
 *   事件并按 id 去重，以 FIFO 顺序逐条展示；
 * - 复用 `@radix-ui/react-alert-dialog`：受控模式禁止点击遮罩或 Esc 静默跳过，默认焦点落在 Deny。
 */
export function ApprovalDialog() {
  const [requests, setRequests] = useState<ApprovalRequest[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [submittingDecision, setSubmittingDecision] =
    useState<ApprovalDecision | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const resolvedIdsRef = useRef<Set<string>>(new Set());
  const hydrateSeqRef = useRef(0);
  const isHydratingRef = useRef(false);
  const arrivedDuringHydrateRef = useRef<ApprovalRequest[]>([]);
  const hadConnectionDropRef = useRef(false);
  const prevConnectedRef = useRef(false);

  const currentRequest = requests[0] ?? null;

  const markResolved = useCallback((requestId: string) => {
    const resolvedIds = resolvedIdsRef.current;
    resolvedIds.add(requestId);
    if (resolvedIds.size > MAX_TRACKED_RESOLVED_IDS) {
      const oldest = resolvedIds.values().next().value;
      if (oldest !== undefined) {
        resolvedIds.delete(oldest);
      }
    }
  }, []);

  const hydrateApprovals = useCallback(async () => {
    const seq = ++hydrateSeqRef.current;
    isHydratingRef.current = true;
    arrivedDuringHydrateRef.current = [];
    try {
      const snapshot = await getPendingApprovals();
      if (seq !== hydrateSeqRef.current) {
        return;
      }
      isHydratingRef.current = false;
      const seen = new Set<string>();
      const merged: ApprovalRequest[] = [];
      for (const req of [...snapshot, ...arrivedDuringHydrateRef.current]) {
        if (seen.has(req.id) || resolvedIdsRef.current.has(req.id)) {
          continue;
        }
        seen.add(req.id);
        merged.push(req);
      }
      arrivedDuringHydrateRef.current = [];
      setRequests(merged);
    } catch {
      if (seq === hydrateSeqRef.current) {
        isHydratingRef.current = false;
      }
    }
  }, []);

  useEffect(() => {
    hydrateApprovals();
  }, [hydrateApprovals]);

  const handleApprovalRequested = useCallback((raw: string) => {
    const event = parseControlEvent(raw);
    if (event?.type !== "control-approval-requested") {
      return;
    }
    const { request } = event;
    if (resolvedIdsRef.current.has(request.id)) {
      return;
    }
    if (isHydratingRef.current) {
      arrivedDuringHydrateRef.current.push(request);
    }
    setRequests((prev) =>
      prev.some((existing) => existing.id === request.id)
        ? prev
        : [...prev, request],
    );
  }, []);

  const handleApprovalResolved = useCallback(
    (raw: string) => {
      const event = parseControlEvent(raw);
      if (event?.type !== "control-approval-resolved") {
        return;
      }
      markResolved(event.requestId);
      setRequests((prev) => prev.filter((req) => req.id !== event.requestId));
    },
    [markResolved],
  );

  const eventHandlers: EventHandler[] = useMemo(
    () => [
      { event: "control-approval-requested", handler: handleApprovalRequested },
      { event: "control-approval-resolved", handler: handleApprovalResolved },
    ],
    [handleApprovalRequested, handleApprovalResolved],
  );

  const { connected, error: streamError } = useEventSource(
    { url: getControlStreamUrl() },
    eventHandlers,
  );

  // SSE 断线重连后重新水合快照，清理断线期间已超时或在其他标签页解决的条目
  useEffect(() => {
    if (streamError || (prevConnectedRef.current && !connected)) {
      hadConnectionDropRef.current = true;
    }
    if (connected && hadConnectionDropRef.current) {
      hadConnectionDropRef.current = false;
      hydrateApprovals();
    }
    prevConnectedRef.current = connected;
  }, [connected, streamError, hydrateApprovals]);

  // 仅在存在待审批请求时驱动倒计时刷新
  const activeRequestId = currentRequest?.id ?? null;
  useEffect(() => {
    setSubmittingDecision(null);
    setSubmitError(null);
    if (!activeRequestId) {
      return;
    }
    setNowMs(Date.now());
    const interval = setInterval(() => {
      setNowMs(Date.now());
    }, 500);
    return () => clearInterval(interval);
  }, [activeRequestId]);

  const formattedArgs = useMemo(() => {
    if (!currentRequest) {
      return "";
    }
    try {
      return JSON.stringify(currentRequest.arguments, null, 2);
    } catch {
      return "{}";
    }
  }, [currentRequest]);

  const remainingSeconds = currentRequest
    ? computeRemainingSeconds(currentRequest.expiresAt, nowMs)
    : 0;

  const handleDecision = async (decision: ApprovalDecision) => {
    if (!currentRequest || submittingDecision !== null) {
      return;
    }
    const requestId = currentRequest.id;
    setSubmittingDecision(decision);
    setSubmitError(null);
    try {
      await resolveApprovalRequest(requestId, decision);
      markResolved(requestId);
      setRequests((prev) => prev.filter((req) => req.id !== requestId));
    } catch (err) {
      // 404 表示该请求已在超时、收回或另一标签页中解决，直接移出本地队列
      if (err instanceof ApiError && err.status === 404) {
        markResolved(requestId);
        setRequests((prev) => prev.filter((req) => req.id !== requestId));
      } else {
        setSubmitError(
          err instanceof Error
            ? err.message
            : "Failed to submit approval decision",
        );
      }
    } finally {
      setSubmittingDecision(null);
    }
  };

  return (
    <AlertDialog open={Boolean(currentRequest)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <div className="flex items-center justify-between gap-2">
            <AlertDialogTitle className="flex items-center gap-2">
              <ShieldAlert className="h-5 w-5 text-amber-600" />
              Tool Approval Required
            </AlertDialogTitle>
            {requests.length > 1 && (
              <span className="inline-flex items-center rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-700">
                1 of {requests.length} pending
              </span>
            )}
          </div>
          <AlertDialogDescription asChild>
            <div className="space-y-2 text-sm text-gray-600">
              <p>An MCP client requested execution of a gated tool:</p>
              {currentRequest && (
                <div className="flex flex-wrap items-center gap-2">
                  <code className="rounded bg-gray-100 px-2 py-0.5 font-mono text-xs font-semibold text-gray-900">
                    {currentRequest.toolName}
                  </code>
                  <span
                    className={cn(
                      "inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium uppercase tracking-wide",
                      TIER_BADGE_STYLES[currentRequest.tier],
                    )}
                    data-tier={currentRequest.tier}
                  >
                    {currentRequest.tier}
                  </span>
                  <span
                    className={cn(
                      "ml-auto inline-flex items-center gap-1 text-xs font-medium tabular-nums",
                      remainingSeconds <= 10 ? "text-red-600" : "text-gray-500",
                    )}
                    role="timer"
                  >
                    <Clock className="h-3.5 w-3.5" />
                    {remainingSeconds > 0
                      ? `${remainingSeconds}s remaining`
                      : "Expiring..."}
                  </span>
                </div>
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>

        <div className="space-y-1.5">
          <div className="text-xs font-medium text-gray-500">Arguments</div>
          <pre className="max-h-60 overflow-auto rounded-md border border-gray-200 bg-gray-50 p-3 font-mono text-xs text-gray-800">
            {formattedArgs}
          </pre>
        </div>

        {submitError && (
          <p
            className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
            role="alert"
          >
            {submitError}
          </p>
        )}

        <AlertDialogFooter>
          <AlertDialogCancel
            disabled={submittingDecision !== null}
            onClick={(event) => {
              event.preventDefault();
              handleDecision("deny");
            }}
          >
            {submittingDecision === "deny" ? "Denying..." : "Deny"}
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={submittingDecision !== null}
            onClick={(event) => {
              event.preventDefault();
              handleDecision("approve");
            }}
          >
            {submittingDecision === "approve" ? "Approving..." : "Approve"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
