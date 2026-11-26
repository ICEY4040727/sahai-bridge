/**
 * ActionService —— 动作分发 / 四态定型 / 隔离门控 / 可观测回执（架构 §5.3、T03）。
 *
 * 顺序（不可调换）：
 * ⓪ `IsolationGuard.assertLiveFireAllowed()`（D-A 前置，命中宿主会话 → unsupported
 *    + LIVE_FIRE_BLOCKED，且**不发任何出站请求**）
 * ① 能力门禁（unknown 仅在「UI 显式选中隔离会话」时允许验证性实弹；
 *    unsupported → 直接拒绝；abort 要求 confirmed 二次确认）
 * ② insertMessage(pending) + SSE
 * ③ 调适配器（Kilo 按凭证走 KiloProtectedHttp 或 CLI fallback）
 * ④ ConfirmationWatcher.observe() ≤2s
 * ⑤ 命中 → delivered（标记 isolationVerified）；未命中 → pending + 10s TIMEOUT
 * ⑥ pathKind / fallbackNote 如实落库
 */
import type {
  ActionStatus,
  CreateActionInput,
  ExternalSession,
  ExternalSessionMessage,
} from "../../../shared/index.js";
import { getAdapter } from "./adapters/index";
import type { ActionResult, DiscoveredSession } from "./adapters/types.js";
import { ACTION_TIMEOUT_MS } from "./config";
import { observe } from "./confirmation";
import { broadcastActionResult } from "./events";
import { isolationGuard, LiveFireBlockedError } from "./isolation";
import { probeService } from "./probe";
import { redact } from "./secrets";
import { liveSessionStore } from "./store";

export class SessionNotFoundError extends Error {
  constructor(id: string) {
    super(`外部会话不存在：${id}`);
    this.name = "SessionNotFoundError";
  }
}

export class ActionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionValidationError";
  }
}

function iso(date: Date | null | undefined): string | null {
  return date ? date.toISOString() : null;
}

/** 把落库模型转回适配器需要的发现快照 */
function toDiscovered(session: ExternalSession): DiscoveredSession {
  const conversationId = session.externalSessionId.startsWith("conversation:")
    ? session.externalSessionId.slice("conversation:".length)
    : session.externalSessionId;
  return {
    source: session.source,
    externalSessionId: session.externalSessionId,
    title: session.title ?? null,
    sourceStatus: session.sourceStatus ?? null,
    normalizedState: session.normalizedState,
    cwd: session.cwd ?? null,
    endpoint: session.endpoint ?? null,
    pid: session.pid ?? null,
    startedAt: iso(session.startedAt),
    updatedAt: session.updatedAt.toISOString(),
    lastSeenAt: session.lastSeenAt.toISOString(),
    lastHeartbeat: iso(session.lastHeartbeat),
    capabilityNotes: session.capabilityNotes ?? null,
    readChannelState: session.readChannelState,
    raw: {
      conversationId,
      sessionId: conversationId,
      kind: session.sourceStatus,
      runId: null,
    },
  };
}

export class ActionService {
  /**
   * D2 已由主理人收口（用户最初选择的双向控制包含中止）：
   * abort 与 send 同等实现，不再额外降级为「仅停止监视」或强制禁用。
   * 仍完整保留该断言入口，且**始终受 IsolationGuard 约束**。
   */
  private assertAbortGatedByD2(_session: ExternalSession): void {
    // no-op：D2 已收口；停止监视是另一个明确命名的独立动作
  }

  async dispatch(
    sessionId: string,
    input: CreateActionInput,
  ): Promise<ExternalSessionMessage> {
    const session = await liveSessionStore.get(sessionId);
    if (!session) {
      throw new SessionNotFoundError(sessionId);
    }

    const actionType = input.actionType;
    const isolationConfirmed = input.isolationConfirmed === true;

    // ⓪ D-A：宿主会话 → LIVE_FIRE_BLOCKED，动作分发前拒绝、不出站
    try {
      isolationGuard.assertLiveFireAllowed(session, isolationConfirmed);
    } catch (error) {
      if (error instanceof LiveFireBlockedError) {
        const blocked = await liveSessionStore.insertMessage({
          sessionId,
          actionType,
          direction: "outbound",
          content: input.content ?? null,
          status: "unsupported",
          errorCode: "LIVE_FIRE_BLOCKED",
          pathKind: "native",
          fallbackNote: error.reason,
        });
        broadcastActionResult(blocked);
        return blocked;
      }
      throw error;
    }

    // abort 二次确认（能力启用后强制）
    if (actionType === "abort" && input.confirmed !== true) {
      const unconfirmed = await liveSessionStore.insertMessage({
        sessionId,
        actionType,
        direction: "outbound",
        content: null,
        status: "unsupported",
        errorCode: "UNSUPPORTED",
        pathKind: "native",
        fallbackNote: "中止需二次确认（confirmed=true）",
      });
      broadcastActionResult(unconfirmed);
      return unconfirmed;
    }

    if (
      actionType === "message" &&
      (!input.content || input.content.length === 0)
    ) {
      throw new ActionValidationError("message 动作必须提供 content");
    }

    // ① 能力门禁：未探测通过一律拒绝；unknown 仅允许隔离会话的验证性实弹
    const capability = session.capabilities.find(
      (item) => item.action === actionType,
    );
    const state = capability?.state ?? "unknown";
    if (state === "unsupported") {
      const unsupported = await liveSessionStore.insertMessage({
        sessionId,
        actionType,
        direction: "outbound",
        content: input.content ?? null,
        status: "unsupported",
        errorCode: "UNSUPPORTED",
        pathKind: "native",
        fallbackNote: capability?.reason ?? "该动作不受支持",
      });
      broadcastActionResult(unsupported);
      return unsupported;
    }
    if (state === "unknown" && !isolationConfirmed) {
      const unknown = await liveSessionStore.insertMessage({
        sessionId,
        actionType,
        direction: "outbound",
        content: input.content ?? null,
        status: "failed",
        errorCode: "PROBE_UNKNOWN",
        pathKind: "native",
        fallbackNote: "该动作尚未验证（能力未探测通过）",
      });
      broadcastActionResult(unknown);
      return unknown;
    }

    this.assertAbortGatedByD2(session);

    // ② pending 落库 + SSE
    const pending = await liveSessionStore.insertMessage({
      sessionId,
      actionType,
      direction: "outbound",
      content: input.content ?? null,
      status: "pending",
      pathKind: "native",
    });
    broadcastActionResult(pending);

    // ③ 调适配器
    const adapter = getAdapter(session.source);
    if (!adapter) {
      return this.finalize(pending.id, "failed", {
        errorCode: "PROBE_UNKNOWN",
        fallbackNote: `未注册适配器：${session.source}`,
      });
    }
    const discovered = toDiscovered(session);
    let result: ActionResult;
    try {
      if (actionType === "message") {
        result = await adapter.send(discovered, input.content ?? "");
      } else if (actionType === "abort") {
        this.assertAbortGatedByD2(session);
        result = await adapter.abort(discovered);
      } else if (actionType === "resume") {
        result = await adapter.resume(discovered, input.content);
      } else {
        result = {
          ok: false,
          statusHint: "attach 不受支持",
          pathKind: "native",
          fallbackNote: null,
          errorCode: "UNSUPPORTED",
          runId: null,
          sourceAck: false,
          observable: null,
        };
      }
    } catch (error) {
      result = {
        ok: false,
        statusHint: redact(
          error instanceof Error ? error.message : String(error ?? "unknown"),
        ),
        pathKind: "native",
        fallbackNote: null,
        errorCode: "TRANSPORT_ERROR",
        runId: null,
        sourceAck: false,
        observable: null,
      };
    }

    if (!result.ok) {
      return this.finalize(pending.id, "failed", {
        errorCode: result.errorCode ?? "TRANSPORT_ERROR",
        pathKind: result.pathKind,
        fallbackNote: result.fallbackNote ?? result.statusHint,
      });
    }

    // ④ ≤2s 可观测确认；适配器 ok 不等于 delivered
    const kind = await observe(
      result.observable,
      pending.createdAt.toISOString(),
      input.content ?? null,
      session.externalSessionId,
    );
    if (kind === "none") {
      // ⑤ 保持 pending，注册 10s 定时转 failed+TIMEOUT
      this.scheduleTimeout(pending.id);
      return pending;
    }

    // 命中 → delivered（标记隔离验证）
    const delivered = await this.finalize(pending.id, "delivered", {
      pathKind: result.pathKind,
      fallbackNote: result.fallbackNote,
      confirmationKind: kind,
      deliveredAt: new Date().toISOString(),
    });
    isolationGuard.markIsolationVerified(session.dedupeKey);
    isolationGuard.markIsolationVerified(session.id);
    await liveSessionStore.markIsolationVerified(session.id);
    probeService.markCapabilityVerified(session.source, actionType);
    probeService.markWriteExecutionVerified();
    if (kind === "transcript_echo") {
      await liveSessionStore.updateChannelStates(session.source, {
        capabilityNotes: "依赖正文回显，需人工确认归属",
      });
    }
    return delivered;
  }

  private async finalize(
    messageId: string,
    status: ActionStatus,
    patch: {
      errorCode?: ExternalSessionMessage["errorCode"];
      pathKind?: ExternalSessionMessage["pathKind"];
      fallbackNote?: string | null;
      confirmationKind?: ExternalSessionMessage["confirmationKind"];
      deliveredAt?: string | null;
    },
  ): Promise<ExternalSessionMessage> {
    let finalized: ExternalSessionMessage | null = null;
    try {
      finalized = await liveSessionStore.finalizeAction(messageId, {
        status,
        ...patch,
      });
    } catch (error) {
      // 写库失败走下方已有的 fallback 回执，绝不抛给路由
      console.warn(
        "[actions] finalizeAction failed, using fallback receipt:",
        redact(String(error)),
      );
    }
    const message = finalized ?? {
      // 极端情况下记录丢失：构造一个最小可用回执，绝不抛给路由
      id: messageId,
      sessionId: "",
      actionType: "message",
      direction: "outbound" as const,
      content: null,
      status,
      errorCode: patch.errorCode ?? null,
      pathKind: patch.pathKind ?? "native",
      fallbackNote: patch.fallbackNote ?? null,
      confirmationKind: patch.confirmationKind ?? null,
      createdAt: new Date(),
      deliveredAt: patch.deliveredAt ? new Date(patch.deliveredAt) : null,
    };
    broadcastActionResult(message);
    return message;
  }

  private scheduleTimeout(messageId: string): void {
    const timer = setTimeout(() => {
      this.timeoutOne(messageId).catch((error: unknown) => {
        console.warn("[actions] timeoutOne failed:", redact(String(error)));
      });
    }, ACTION_TIMEOUT_MS);
    // 不阻塞进程退出（测试环境尤其重要）
    (timer as unknown as { unref?: () => void }).unref?.();
  }

  /** 单个 pending 超时定型（仅当仍为 pending 时生效） */
  async timeoutOne(messageId: string): Promise<ExternalSessionMessage | null> {
    const messages = await liveSessionStore.findPendingOlderThan(0);
    const target = messages.find((item) => item.id === messageId);
    if (!target) {
      return null;
    }
    return this.finalize(messageId, "failed", {
      errorCode: "TIMEOUT",
      fallbackNote: "10s 内未观测到源侧确认（ConfirmationWatcher none）",
    });
  }

  /** 批量处理过期 pending（可由路由 / 测试主动触发） */
  async timeoutPending(
    olderThanMs = ACTION_TIMEOUT_MS,
  ): Promise<ExternalSessionMessage[]> {
    const stale = await liveSessionStore.findPendingOlderThan(olderThanMs);
    const results: ExternalSessionMessage[] = [];
    for (const message of stale) {
      results.push(
        await this.finalize(message.id, "failed", {
          errorCode: "TIMEOUT",
          fallbackNote: "10s 内未观测到源侧确认（ConfirmationWatcher none）",
        }),
      );
    }
    return results;
  }
}

export const actionService = new ActionService();
