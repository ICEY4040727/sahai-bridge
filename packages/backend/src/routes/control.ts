/**
 * `/v1/control` —— 控制条 REST 端点 + 全局控制事件 SSE。
 *
 * 与任务 SSE 同构（routes/tasks.ts），但使用独立事件总线：
 * TaskEvent 的 discriminatedUnion 不被控制事件污染，保持低耦合。
 */
import { Hono } from "hono";
import {
  type ControlEvent,
  ControlPolicyInput,
} from "../../../shared/index.js";
import { badRequest } from "../lib/errors";
import { createSSEStream } from "../lib/sse";
import {
  controlEventSubscriptionKey,
  getControlPolicy,
  subscribeControlEvent,
  takeBackControl,
  updateControlPolicy,
} from "../services/control-gate";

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

// POST /v1/control/take-back - 一键收回（只改 locked，不动档位）
control.post("/take-back", (c) => {
  return c.json(takeBackControl().policy);
});

// GET /v1/control/stream - 策略变更 / 拦截事件的全局 SSE
control.get("/stream", (c) => {
  return createSSEStream<ControlEvent>(c, {
    subscriptionKey: controlEventSubscriptionKey,
    subscribe: (_key, callback) => subscribeControlEvent(callback),
    getEventType: (event) => event.type,
    connectedData: { scope: "control" },
  });
});

export default control;
