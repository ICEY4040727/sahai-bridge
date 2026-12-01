/**
 * MCP 反向控制门禁（R2a）——单入口判定逻辑。
 *
 * 只有 `routes/mcp.ts` 的 `tools/call` 分支调用 `assertMcpToolAllowed`；
 * 各工具 handler 内不散落权限判断。判定顺序固定：
 *   ① locked && 非 read → CONTROL_REVOKED
 *   ② 工具档位 > maxTier → PERMISSION_DENIED
 *   ③ mode==="ask" && 非 read → APPROVAL_REQUIRED（R2b 弹窗预留）
 *   ④ 放行
 *
 * 策略存在 `settings` 表的私有键 `control.policy`，不改 tasks 表、不加迁移。
 */
import { eq } from "drizzle-orm";
import {
  CONTROL_TIER_RANK,
  type ControlEvent,
  type ControlPolicy,
  type ControlPolicyInput,
  ControlPolicy as ControlPolicySchema,
  DEFAULT_CONTROL_POLICY,
  getToolTier,
} from "../../../shared/index.js";
import { db } from "../db/client";
import { settings } from "../db/schema";
import { createEventBus } from "../lib/sse";

/** settings 表中的私有键；不进入 SETTING_KEYS / 前端 Settings 契约。 */
export const CONTROL_POLICY_SETTING_KEY = "control.policy";

/** 独立事件总线：与 TaskEvent 解耦，控制条订阅 /v1/control/stream。 */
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

/** 部分更新策略并广播 `control-policy-changed`。 */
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
  return { policy: next };
}

/** 一键收回：仅将 locked 置为 true，其余档位/模式保持不变。 */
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

  // ③ 审批模式：R2b 弹窗预留；read 不受影响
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

/** 仅供测试：重置内存缓存，使下一次读取重新查 settings 表。 */
export function resetControlPolicyCache(): void {
  cachedPolicy = null;
}
