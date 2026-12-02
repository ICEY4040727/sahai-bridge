import { Hono } from "hono";
import { z } from "zod";
import {
  ApprovalDecision,
  type ControlEvent,
  ControlPolicyInput,
} from "../../../shared/index.js";
import { badRequest, notFound } from "../lib/errors";
import { createSSEStream } from "../lib/sse";
import {
  controlEventSubscriptionKey,
  getControlPolicy,
  listPendingApprovals,
  resolveApproval,
  subscribeControlEvent,
  takeBackControl,
  updateControlPolicy,
} from "../services/control-gate";

const ResolveApprovalInput = z.object({
  decision: ApprovalDecision,
  reason: z.string().optional(),
});

const control = new Hono();

// GET /v1/control/policy - 当前策略
control.get("/policy", (c) => {
  return c.json(getControlPolicy());
});

// PATCH /v1/control/policy - 部分更新档位 / 锁定 / 审批模式
control.patch("/policy", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = ControlPolicyInput.safeParse(body);
  if (!parsed.success) {
    return badRequest(c, "Invalid control policy input");
  }
  return c.json(updateControlPolicy(parsed.data).policy);
});

// POST /v1/control/take-back - 一键收回（只改 locked，不动档位，并撤销所有挂起审批）
control.post("/take-back", (c) => {
  return c.json(takeBackControl().policy);
});

// GET /v1/control/approvals - 当前待审批队列快照（供前端首屏/刷新恢复）
control.get("/approvals", (c) => {
  return c.json(listPendingApprovals());
});

// POST /v1/control/approvals/:id - 提交审批决策
control.post("/approvals/:id", async (c) => {
  const requestId = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = ResolveApprovalInput.safeParse(body);
  if (!parsed.success) {
    return badRequest(c, "Invalid approval decision");
  }
  const resolved = resolveApproval(
    requestId,
    parsed.data.decision,
    parsed.data.reason,
  );
  if (!resolved) {
    return notFound(c, "Approval request");
  }
  return c.json({
    success: true,
    id: requestId,
    decision: parsed.data.decision,
  });
});

// GET /v1/control/stream - 策略变更 / 拦截 / 异步审批事件的全局 SSE
control.get("/stream", (c) => {
  return createSSEStream<ControlEvent>(c, {
    subscriptionKey: controlEventSubscriptionKey,
    subscribe: (_key, callback) => subscribeControlEvent(callback),
    getEventType: (event) => event.type,
    connectedData: { scope: "control" },
  });
});

export default control;
