import type {
  ApprovalDecision,
  ApprovalRequest,
  ControlEvent,
  ControlPolicy,
  ControlPolicyInput,
} from "shared";
import {
  ApprovalRequest as ApprovalRequestSchema,
  ControlEventSchema,
  ControlPolicy as ControlPolicySchema,
} from "shared";
import { API_BASE_URL, apiPatch, apiPost, fetcher } from "./client";

export type {
  ApprovalDecision,
  ApprovalRequest,
  ControlEvent,
  ControlPolicy,
  ControlPolicyInput,
};

/** 全局控制事件 SSE（策略变更 / 工具被拦截 / 异步审批）。 */
export function getControlStreamUrl(): string {
  return `${API_BASE_URL}/control/stream`;
}

/** 解析 SSE 中的控制事件载荷（校验失败或坏数据返回 null，不抛进事件循环）。 */
export function parseControlEvent(data: string): ControlEvent | null {
  try {
    const parsed = ControlEventSchema.safeParse(JSON.parse(data));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** GET /v1/control/policy —— 当前门禁策略。 */
export async function getControlPolicy(): Promise<ControlPolicy> {
  const data = await fetcher("/control/policy");
  return ControlPolicySchema.parse(data);
}

/** PATCH /v1/control/policy —— 部分更新档位 / 锁定 / 审批模式。 */
export async function updateControlPolicy(
  input: ControlPolicyInput,
): Promise<ControlPolicy> {
  const data = await apiPatch("/control/policy", input);
  return ControlPolicySchema.parse(data);
}

/** POST /v1/control/take-back —— 一键收回（只置 locked，不动档位，并撤销挂起审批）。 */
export async function takeBackControl(): Promise<ControlPolicy> {
  const data = await apiPost("/control/take-back", {});
  return ControlPolicySchema.parse(data);
}

/** 解除收回：PATCH locked=false，恢复 take-back 之前的档位/模式。 */
export async function unlockControl(): Promise<ControlPolicy> {
  const data = await apiPatch("/control/policy", { locked: false });
  return ControlPolicySchema.parse(data);
}

/** GET /v1/control/approvals —— 当前挂起的审批队列快照（按到达顺序 FIFO）。 */
export async function getPendingApprovals(): Promise<ApprovalRequest[]> {
  const data = await fetcher("/control/approvals");
  return ApprovalRequestSchema.array().parse(data);
}

export interface ResolveApprovalResponse {
  success: boolean;
  id: string;
  decision: ApprovalDecision;
}

/** POST /v1/control/approvals/:id —— 提交单条挂起审批决策。 */
export function resolveApprovalRequest(
  requestId: string,
  decision: ApprovalDecision,
  reason?: string,
): Promise<ResolveApprovalResponse> {
  return apiPost<ResolveApprovalResponse>(
    `/control/approvals/${encodeURIComponent(requestId)}`,
    reason === undefined ? { decision } : { decision, reason },
  );
}
