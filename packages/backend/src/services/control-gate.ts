import { eq } from "drizzle-orm";
import {
  type ApprovalDecision,
  type ApprovalRequest,
  CONTROL_TIER_RANK,
  ControlErrorCode,
  type ControlEvent,
  type ControlPolicy,
  type ControlPolicyInput,
  ControlPolicy as ControlPolicySchema,
  type ControlTier,
  DEFAULT_CONTROL_POLICY,
  getToolTier,
} from "../../../shared/index.js";
import { db } from "../db/client";
import { settings } from "../db/schema";
import { createEventBus } from "../lib/sse";
import { redact } from "../live-sessions/secrets";

/** settings 表中的私有键；不进入 SETTING_KEYS / 前端 Settings 契约。 */
export const CONTROL_POLICY_SETTING_KEY = "control.policy";

/** 默认异步审批超时（60 秒）；单测/e2e 可通过注入缩短至亚秒级。 */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 60_000;

export type ApprovalOutcome = "approve" | "deny" | "timeout" | "revoked";

type PendingApprovalEntry = {
  request: ApprovalRequest;
  resolve: (outcome: ApprovalOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
};

const SENSITIVE_ARG_KEY_PATTERN =
  /(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|credential|private[_-]?key)/i;

function sanitizeApprovalValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeApprovalValue);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_ARG_KEY_PATTERN.test(k)
        ? "[REDACTED]"
        : sanitizeApprovalValue(v);
    }
    return out;
  }
  if (typeof value === "string") {
    return redact(value);
  }
  return value;
}

function sanitizeApprovalArguments(
  args: Record<string, unknown>,
): Record<string, unknown> {
  return sanitizeApprovalValue(args) as Record<string, unknown>;
}

/** 独立事件总线：与 TaskEvent 解耦，控制条与审批弹窗订阅 /v1/control/stream。 */
const controlEventBus = createEventBus<ControlEvent>();

export const controlEventSubscriptionKey = "__control__";

export function subscribeControlEvent(
  callback: (event: ControlEvent) => void,
): () => void {
  return controlEventBus.subscribe(controlEventSubscriptionKey, callback);
}

function broadcastControlEvent(event: ControlEvent): void {
  controlEventBus.broadcast(controlEventSubscriptionKey, event);
}

let cachedPolicy: ControlPolicy | null = null;
let approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS;

/** 异步审批请求队列（进程内内存，按插入顺序 FIFO）。 */
const approvalQueue = new Map<string, PendingApprovalEntry>();

function revokeApprovals(
  predicate?: (entry: PendingApprovalEntry) => boolean,
): void {
  if (approvalQueue.size === 0) {
    return;
  }
  const entries = Array.from(approvalQueue.entries()).filter(
    ([, pending]) => predicate?.(pending) ?? true,
  );
  for (const [requestId, pending] of entries) {
    approvalQueue.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve("revoked");
    broadcastControlEvent({
      type: "control-approval-resolved",
      requestId,
      decision: "deny",
      reason: ControlErrorCode.CONTROL_REVOKED,
    });
  }
}

function revokeAllPendingApprovals(): void {
  revokeApprovals();
}

function readStoredPolicy(): ControlPolicy {
  const rows = db
    .select()
    .from(settings)
    .where(eq(settings.key, CONTROL_POLICY_SETTING_KEY))
    .all();
  const row = rows[0];
  if (!row) {
    return DEFAULT_CONTROL_POLICY;
  }
  try {
    return ControlPolicySchema.parse(JSON.parse(row.value));
  } catch {
    // 损坏的手写配置不应把 MCP 整体打挂：回退到默认策略以保持服务可用。
    return DEFAULT_CONTROL_POLICY;
  }
}

/** 读取当前策略（同步，进程内缓存 + 首次从 SQLite 初始化）。 */
export function getControlPolicy(): ControlPolicy {
  if (cachedPolicy === null) {
    cachedPolicy = readStoredPolicy();
  }
  return cachedPolicy;
}

function persistPolicy(policy: ControlPolicy): void {
  const updatedAt = policy.updatedAt;
  db.insert(settings)
    .values({
      key: CONTROL_POLICY_SETTING_KEY,
      value: JSON.stringify(policy),
      updatedAt,
    })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: JSON.stringify(policy), updatedAt },
    })
    .run();
  cachedPolicy = policy;
}

export type UpdateControlPolicyResult = { policy: ControlPolicy };

/** 部分更新策略并广播 `control-policy-changed`；若进入锁定态则立即撤销所有挂起审批。 */
export function updateControlPolicy(
  input: ControlPolicyInput,
): UpdateControlPolicyResult {
  const current = getControlPolicy();
  const next: ControlPolicy = {
    ...current,
    ...input,
    updatedAt: new Date().toISOString(),
  };
  persistPolicy(next);
  broadcastControlEvent({ type: "control-policy-changed", policy: next });
  if (next.locked) {
    revokeAllPendingApprovals();
  } else {
    // 收紧档位时撤销已不再符合权限的挂起审批（例如 write 请求等待时 maxTier 降到 read）。
    revokeApprovals(
      ({ request }) =>
        CONTROL_TIER_RANK[request.tier] > CONTROL_TIER_RANK[next.maxTier],
    );
  }
  return { policy: next };
}

/** 一键收回：仅将 locked 置为 true，其余档位/模式保持不变，并联动撤销所有待审批请求。 */
export function takeBackControl(): UpdateControlPolicyResult {
  return updateControlPolicy({ locked: true });
}

export type GateDecision =
  | { allowed: true }
  | { allowed: false; code: string; message: string };

/**
 * 判断工具是否允许执行；不抛异常，由调用方决定如何编码到 MCP 结果里。
 * 注意：未知工具档位为 full，默认会被 maxTier 拦截（fail-closed）。
 */
export function assertMcpToolAllowed(toolName: string): GateDecision {
  const policy = getControlPolicy();
  const toolTier = getToolTier(toolName);

  // ① 一键收回后只保留 read
  if (policy.locked && toolTier !== "read") {
    const event: ControlEvent = {
      type: "control-action-blocked",
      tool: toolName,
      reason: "CONTROL_REVOKED",
      policy,
    };
    broadcastControlEvent(event);
    return {
      allowed: false,
      code: "CONTROL_REVOKED",
      message: "Control has been taken back; only read tools are allowed",
    };
  }

  // ② 档位越界
  if (CONTROL_TIER_RANK[toolTier] > CONTROL_TIER_RANK[policy.maxTier]) {
    const event: ControlEvent = {
      type: "control-action-blocked",
      tool: toolName,
      reason: "PERMISSION_DENIED",
      policy,
    };
    broadcastControlEvent(event);
    return {
      allowed: false,
      code: "PERMISSION_DENIED",
      message: `Tool ${toolName} requires ${toolTier} tier, but maxTier is ${policy.maxTier}`,
    };
  }

  // ③ 审批模式：由 MCP 入口进入异步审批流；read 不受影响
  if (policy.mode === "ask" && toolTier !== "read") {
    const event: ControlEvent = {
      type: "control-action-blocked",
      tool: toolName,
      reason: "APPROVAL_REQUIRED",
      policy,
    };
    broadcastControlEvent(event);
    return {
      allowed: false,
      code: "APPROVAL_REQUIRED",
      message: `Approval required before running ${toolName}`,
    };
  }

  return { allowed: true };
}

/** 返回当前所有待审批请求快照（按到达顺序 FIFO）。 */
export function listPendingApprovals(): ApprovalRequest[] {
  return Array.from(approvalQueue.values(), (entry) => entry.request);
}

/** 挂起非 read 工具调用，广播 `control-approval-requested` 并等待决策、超时或锁定撤销。 */
export function requestAsyncApproval(
  requestId: string,
  toolName: string,
  args: Record<string, unknown>,
  tier: ControlTier,
  timeoutMs: number = approvalTimeoutMs,
): Promise<ApprovalOutcome> {
  if (getControlPolicy().locked) {
    return Promise.resolve("revoked");
  }

  const now = Date.now();
  const request: ApprovalRequest = {
    id: requestId,
    toolName,
    tier,
    arguments: sanitizeApprovalArguments(args),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + timeoutMs).toISOString(),
  };

  return new Promise<ApprovalOutcome>((resolve) => {
    const timer = setTimeout(() => {
      const pending = approvalQueue.get(requestId);
      if (!pending) {
        return;
      }
      approvalQueue.delete(requestId);
      pending.resolve("timeout");
      broadcastControlEvent({
        type: "control-approval-resolved",
        requestId,
        decision: "deny",
        reason: ControlErrorCode.APPROVAL_TIMEOUT,
      });
    }, timeoutMs);

    approvalQueue.set(requestId, { request, resolve, timer });

    broadcastControlEvent({
      type: "control-approval-requested",
      request,
    });
  });
}

/** 解决单条挂起审批；请求已不再满足当前策略时按 CONTROL_REVOKED 撤销。 */
export function resolveApproval(
  requestId: string,
  decision: ApprovalDecision,
  reason?: string,
): boolean {
  const pending = approvalQueue.get(requestId);
  if (!pending) {
    return false;
  }
  const policy = getControlPolicy();
  if (
    policy.locked ||
    CONTROL_TIER_RANK[pending.request.tier] > CONTROL_TIER_RANK[policy.maxTier]
  ) {
    revokeApprovals((entry) => entry === pending);
    return true;
  }
  clearTimeout(pending.timer);
  approvalQueue.delete(requestId);
  pending.resolve(decision);

  broadcastControlEvent({
    type: "control-approval-resolved",
    requestId,
    decision,
    ...(reason === undefined ? {} : { reason }),
  });
  return true;
}

/** 仅供测试：覆盖默认异步审批超时（传空恢复 60s 默认值）。 */
export function setApprovalTimeoutForTest(ms?: number): void {
  approvalTimeoutMs = ms ?? DEFAULT_APPROVAL_TIMEOUT_MS;
}

/** 仅供测试：重置内存缓存、挂起审批队列与超时配置，使下一次读取重新查 settings 表。 */
export function resetControlPolicyCache(): void {
  for (const pending of approvalQueue.values()) {
    clearTimeout(pending.timer);
  }
  approvalQueue.clear();
  approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS;
  cachedPolicy = null;
}
