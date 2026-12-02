/**
 * MCP 反向控制门禁的共享契约（R2a / R3）。
 *
 * 前后端共用同一份档位映射、策略 schema 与 SSE 事件 schema，
 * 避免在 MCP 端点、REST 路由、控制条里各写一份权限判断。
 */

import { z } from "zod";

/** 权限档位，从低到高排列；顺序即 `CONTROL_TIER_RANK` 的来源。 */
export const CONTROL_TIERS = ["read", "write", "manage", "full"] as const;
export const ControlTier = z.enum(CONTROL_TIERS);
export type ControlTier = z.infer<typeof ControlTier>;

/** 审批模式：auto 直接放行（仍受档位/lock 约束），ask 预留给 R2b 审批弹窗。 */
export const ApprovalMode = z.enum(["auto", "ask"]);
export type ApprovalMode = z.infer<typeof ApprovalMode>;

/** 单入口门禁策略；写入 settings 表的私有键 `control.policy`。 */
export const ControlPolicy = z.object({
  locked: z.boolean(),
  maxTier: ControlTier,
  mode: ApprovalMode,
  updatedAt: z.string(),
});
export type ControlPolicy = z.infer<typeof ControlPolicy>;

/** PATCH /v1/control/policy 的部分更新输入。 */
export const ControlPolicyInput = ControlPolicy.pick({
  locked: true,
  maxTier: true,
  mode: true,
}).partial();
export type ControlPolicyInput = z.infer<typeof ControlPolicyInput>;

/** 默认策略：不锁定、放开全部档位、自动放行 —— 与 R2a 之前的行为一致。 */
export const DEFAULT_CONTROL_POLICY: ControlPolicy = {
  locked: false,
  maxTier: "full",
  mode: "auto",
  updatedAt: "1970-01-01T00:00:00.000Z",
};

/** 档位序号：read=0 < write=1 < manage=2 < full=3。 */
export const CONTROL_TIER_RANK: Record<ControlTier, number> = {
  read: 0,
  write: 1,
  manage: 2,
  full: 3,
};

const MCP_TOOL_TIER_ENTRIES: readonly (readonly [string, ControlTier])[] = [
  ["get_task", "read"],
  ["get_task_logs", "read"],
  ["list_repositories", "read"],
  ["create_task", "write"],
  ["update_task_status", "write"],
  ["start_task", "manage"],
  ["resume_task", "manage"],
  ["assign_session_to_task", "write"],
  ["list_task_positions", "read"],
  ["update_task_position", "write"],
];

/** MCP 工具 → 所需最低档位（静态映射，唯一真源）。 */
export const MCP_TOOL_TIERS: Record<string, ControlTier> = Object.fromEntries(
  MCP_TOOL_TIER_ENTRIES,
);

/**
 * 查询工具所需档位。未知工具一律 `full`：新增工具未登记时默认不放行，
 * 避免"忘记登记 = 低权限敞开"的失效模式。
 */
export function getToolTier(toolName: string): ControlTier {
  return MCP_TOOL_TIERS[toolName] ?? "full";
}

/** 门禁拒绝码（MCP 工具结果内联返回；不进共享 ErrorCode 枚举）。 */
export const ControlErrorCode = {
  CONTROL_REVOKED: "CONTROL_REVOKED",
  PERMISSION_DENIED: "PERMISSION_DENIED",
  APPROVAL_REQUIRED: "APPROVAL_REQUIRED",
  APPROVAL_DENIED: "APPROVAL_DENIED",
  APPROVAL_TIMEOUT: "APPROVAL_TIMEOUT",
} as const;
export type ControlErrorCode =
  (typeof ControlErrorCode)[keyof typeof ControlErrorCode];

export const ApprovalDecision = z.enum(["approve", "deny"]);
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;

export const ApprovalRequest = z.object({
  id: z.string(),
  toolName: z.string(),
  tier: ControlTier,
  arguments: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;

/** 策略变更事件：控制条收到后 mutate SWR 快照。 */
export const ControlPolicyChangedEventSchema = z.object({
  type: z.literal("control-policy-changed"),
  policy: ControlPolicy,
});
export type ControlPolicyChangedEvent = z.infer<
  typeof ControlPolicyChangedEventSchema
>;

/** 工具被拦截事件：用于 UI 提示 / 后续审计。 */
export const ControlActionBlockedEventSchema = z.object({
  type: z.literal("control-action-blocked"),
  tool: z.string(),
  reason: z.string(),
  policy: ControlPolicy,
});
export type ControlActionBlockedEvent = z.infer<
  typeof ControlActionBlockedEventSchema
>;

/** 异步审批请求事件。 */
export const ControlApprovalRequestedEventSchema = z.object({
  type: z.literal("control-approval-requested"),
  request: ApprovalRequest,
});
export type ControlApprovalRequestedEvent = z.infer<
  typeof ControlApprovalRequestedEventSchema
>;

/** 异步审批解决事件。 */
export const ControlApprovalResolvedEventSchema = z.object({
  type: z.literal("control-approval-resolved"),
  requestId: z.string(),
  decision: ApprovalDecision.optional(),
  reason: z.string().optional(),
});
export type ControlApprovalResolvedEvent = z.infer<
  typeof ControlApprovalResolvedEventSchema
>;

export const ControlEventSchema = z.discriminatedUnion("type", [
  ControlPolicyChangedEventSchema,
  ControlActionBlockedEventSchema,
  ControlApprovalRequestedEventSchema,
  ControlApprovalResolvedEventSchema,
]);
export type ControlEvent = z.infer<typeof ControlEventSchema>;
