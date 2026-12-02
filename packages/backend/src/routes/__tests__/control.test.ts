/**
 * R2a / R3 门禁测试：单元判定 + /v1/control REST + MCP tools/call 端到端。
 *
 * 覆盖：
 *  - assertMcpToolAllowed 判定顺序（锁定 > 档位 > 审批 > 放行）
 *  - 七个工具在四档下的放行/拦截矩阵 + 未知工具 fail-closed
 *  - control-action-blocked / control-policy-changed 事件广播
 *  - REST：GET /policy、PATCH /policy（含 400）、POST /take-back（不动档位/模式）
 *  - MCP e2e：拦截先于业务副作用（无 DB 插入）、一键收回、恢复
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import {
  type ApprovalRequest,
  ApprovalRequest as ApprovalRequestSchema,
  CONTROL_TIER_RANK,
  ControlErrorCode,
  type ControlEvent,
  type ControlPolicy,
  type ControlPolicyInput,
  ControlPolicy as ControlPolicySchema,
  DEFAULT_CONTROL_POLICY,
  type ExternalSession,
  type LiveSessionEvent,
  MCP_TOOL_TIERS,
} from "../../../../shared/index.js";
import { db, runMigrations } from "../../db/client";
import {
  executionLogs,
  externalSessionEvents,
  externalSessionMessages,
  externalSessions,
  repositories,
  settings,
  tasks,
} from "../../db/schema";
import {
  SSE_SUBSCRIPTION_KEY,
  subscribeLiveSessions,
} from "../../live-sessions/events";
import { liveSessionStore } from "../../live-sessions/store";
import {
  assertMcpToolAllowed,
  CONTROL_POLICY_SETTING_KEY,
  getControlPolicy,
  listPendingApprovals,
  requestAsyncApproval,
  resetControlPolicyCache,
  resolveApproval,
  setApprovalTimeoutForTest,
  subscribeControlEvent,
  takeBackControl,
  updateControlPolicy,
} from "../../services/control-gate";
import { getLinkedTaskForSession } from "../../services/session-links";
import control from "../control";
import mcp from "../mcp";
import { subscribeTaskEvents } from "../tasks";

function resetState(): void {
  // settings 表中的 control.policy 不在既有测试的清理范围内，需显式清掉，
  // 并重置进程内缓存与挂起审批队列，避免用例间/跨文件泄漏。
  db.delete(settings).where(eq(settings.key, CONTROL_POLICY_SETTING_KEY)).run();
  resetControlPolicyCache();
  db.delete(externalSessionEvents).run();
  db.delete(externalSessionMessages).run();
  db.delete(externalSessions).run();
  db.delete(executionLogs).run();
  db.delete(tasks).run();
  db.delete(repositories).run();
}

beforeAll(() => {
  runMigrations();
});

beforeEach(() => {
  resetState();
});

afterAll(() => {
  resetState();
});

// ---------------------------------------------------------------------------
// 测试工具函数
// ---------------------------------------------------------------------------

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface McpToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

async function initializeSession(): Promise<string> {
  const res = await mcp.request("/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    }),
  });
  const sessionId = res.headers.get("mcp-session-id");
  if (!sessionId) {
    throw new Error("Failed to get session ID");
  }
  return sessionId;
}

async function callMcpTool(
  sessionId: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  const res = await mcp.request("/", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "mcp-session-id": sessionId,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  if (res.status !== 200) {
    throw new Error(`tools/call ${name} returned HTTP ${res.status}`);
  }
  const data = (await res.json()) as JsonRpcResponse;
  if (data.error) {
    throw new Error(
      `tools/call ${name} failed with ${data.error.code}: ${data.error.message}`,
    );
  }
  return data.result as McpToolResult;
}

/** 解析门禁拦截结果的内联错误负载。 */
function parseBlockedPayload(result: McpToolResult): {
  error: string;
  message: string;
} {
  if (result.isError !== true) {
    throw new Error("Expected MCP tool result to have isError=true");
  }
  if (result.content.length !== 1) {
    throw new Error(
      `Expected exactly 1 content block, got ${result.content.length}`,
    );
  }
  return JSON.parse(result.content[0].text);
}

/** 捕获下一次（同步回调）广播的控制事件。 */
function captureNextControlEvent(): {
  readonly event: ControlEvent | null;
  dispose: () => void;
} {
  let event: ControlEvent | null = null;
  const dispose = subscribeControlEvent((e) => {
    event = e;
  });
  return {
    get event() {
      return event;
    },
    dispose,
  };
}

function setPolicy(input: ControlPolicyInput): ControlPolicy {
  return updateControlPolicy(input).policy;
}

function seedRepository(id = "repo-1"): void {
  const now = new Date().toISOString();
  db.insert(repositories)
    .values({
      id,
      name: "Test Repository",
      path: "/path/to/test-repo",
      defaultBranch: "main",
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

function seedTask(id: string, repositoryId = "repo-1"): void {
  const now = new Date().toISOString();
  db.insert(tasks)
    .values({
      id,
      repositoryId,
      title: "Seeded Task",
      description: "Seeded for read check",
      status: "TODO",
      executor: "ClaudeCode",
      branchName: `feature/${id}`,
      baseBranch: "main",
      worktreePath: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      completedAt: null,
    })
    .run();
}

function countTasks(): number {
  return db.select().from(tasks).all().length;
}

// ---------------------------------------------------------------------------
// 单元测试：assertMcpToolAllowed 判定顺序
// ---------------------------------------------------------------------------

describe("control-gate unit: decision order", () => {
  test("defaults to permissive when no policy row exists", () => {
    const gate = assertMcpToolAllowed("start_task");
    expect(gate).toEqual({ allowed: true });
  });

  test("locked rejects non-read with CONTROL_REVOKED, even at maxTier=full", () => {
    setPolicy({ locked: true, maxTier: "full" });
    const gate = assertMcpToolAllowed("start_task");
    expect(gate).toEqual({
      allowed: false,
      code: "CONTROL_REVOKED",
      message: expect.stringContaining("only read tools are allowed"),
    });
  });

  test("locked keeps read tools allowed", () => {
    setPolicy({ locked: true });
    for (const tool of ["get_task", "get_task_logs", "list_repositories"]) {
      expect(assertMcpToolAllowed(tool)).toEqual({ allowed: true });
    }
  });

  test("tier check rejects tool above maxTier with PERMISSION_DENIED", () => {
    setPolicy({ maxTier: "read" });
    const gate = assertMcpToolAllowed("create_task");
    expect(gate).toEqual({
      allowed: false,
      code: "PERMISSION_DENIED",
      message: expect.stringContaining("maxTier is read"),
    });
  });

  test("tier check allows tool at or below maxTier", () => {
    setPolicy({ maxTier: "write" });
    expect(assertMcpToolAllowed("create_task")).toEqual({ allowed: true });
    expect(assertMcpToolAllowed("update_task_status")).toEqual({
      allowed: true,
    });
    // manage 档位在 write 上限下仍被拒
    expect(assertMcpToolAllowed("start_task")).toMatchObject({
      allowed: false,
      code: "PERMISSION_DENIED",
    });
  });

  test("ask mode defers non-read to APPROVAL_REQUIRED after tier pass", () => {
    setPolicy({ mode: "ask", maxTier: "full" });
    const gate = assertMcpToolAllowed("create_task");
    expect(gate).toEqual({
      allowed: false,
      code: "APPROVAL_REQUIRED",
      message: expect.stringContaining("Approval required"),
    });
  });

  test("ask mode never blocks read tools", () => {
    setPolicy({ mode: "ask" });
    expect(assertMcpToolAllowed("list_repositories")).toEqual({
      allowed: true,
    });
  });

  test("locked takes precedence over tier and ask (order ① > ② > ③)", () => {
    setPolicy({ locked: true, maxTier: "read", mode: "ask" });
    const gate = assertMcpToolAllowed("create_task");
    expect(gate).toMatchObject({ allowed: false, code: "CONTROL_REVOKED" });
  });

  test("tier outranks ask: manage tool blocked by PERMISSION_DENIED before APPROVAL_REQUIRED", () => {
    setPolicy({ maxTier: "write", mode: "ask" });
    const gate = assertMcpToolAllowed("start_task");
    expect(gate).toMatchObject({ allowed: false, code: "PERMISSION_DENIED" });
  });

  test("unknown tools default to full tier and are blocked below maxTier=full (fail-closed)", () => {
    setPolicy({ maxTier: "manage" });
    const gate = assertMcpToolAllowed("some_future_tool");
    expect(gate).toMatchObject({ allowed: false, code: "PERMISSION_DENIED" });
  });

  test("corrupted stored policy falls back to DEFAULT (service stays up)", () => {
    db.insert(settings)
      .values({
        key: CONTROL_POLICY_SETTING_KEY,
        value: "{not-json",
        updatedAt: new Date().toISOString(),
      })
      .run();
    resetControlPolicyCache();
    expect(getControlPolicy()).toEqual(DEFAULT_CONTROL_POLICY);
  });

  test("broadcasts control-action-blocked with policy snapshot on rejection", () => {
    const policy = setPolicy({ maxTier: "read" });
    const cap = captureNextControlEvent();
    assertMcpToolAllowed("create_task");
    cap.dispose();
    expect(cap.event).toEqual({
      type: "control-action-blocked",
      tool: "create_task",
      reason: "PERMISSION_DENIED",
      policy,
    });
  });
});

// ---------------------------------------------------------------------------
// 单元测试：MCP_TOOL_TIERS 全矩阵
// ---------------------------------------------------------------------------

describe("control-gate unit: tier matrix for all 10 tools", () => {
  const allTools = Object.keys(MCP_TOOL_TIERS);

  test("registry covers exactly the 10 MCP tools", () => {
    expect([...allTools].sort()).toEqual([
      "assign_session_to_task",
      "create_task",
      "get_task",
      "get_task_logs",
      "list_repositories",
      "list_task_positions",
      "resume_task",
      "start_task",
      "update_task_position",
      "update_task_status",
    ]);
  });

  for (const tier of ["read", "write", "manage", "full"] as const) {
    test(`maxTier=${tier}: allows at-or-below, blocks above`, () => {
      setPolicy({ maxTier: tier });
      for (const tool of allTools) {
        const toolTier = MCP_TOOL_TIERS[tool];
        const gate = assertMcpToolAllowed(tool);
        if (CONTROL_TIER_RANK[toolTier] <= CONTROL_TIER_RANK[tier]) {
          expect(gate).toEqual({ allowed: true });
        } else {
          expect(gate).toMatchObject({
            allowed: false,
            code: "PERMISSION_DENIED",
          });
        }
      }
    });
  }

  test("full tier with locked=false and auto mode allows everything", () => {
    setPolicy({ locked: false, maxTier: "full", mode: "auto" });
    for (const tool of allTools) {
      expect(assertMcpToolAllowed(tool)).toEqual({ allowed: true });
    }
  });
});

// ---------------------------------------------------------------------------
// REST：/v1/control/policy 与 /v1/control/take-back
// ---------------------------------------------------------------------------

describe("GET /v1/control/policy", () => {
  test("returns default policy when nothing persisted", async () => {
    const res = await control.request("/policy", { method: "GET" });
    expect(res.status).toBe(200);
    const policy = ControlPolicySchema.parse(await res.json());
    expect(policy).toEqual(DEFAULT_CONTROL_POLICY);
  });

  test("returns persisted policy after PATCH", async () => {
    await control.request("/policy", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ maxTier: "read" }),
    });

    const res = await control.request("/policy", { method: "GET" });
    expect(res.status).toBe(200);
    const policy = ControlPolicySchema.parse(await res.json());
    expect(policy.maxTier).toBe("read");
    expect(policy.locked).toBe(false);
  });
});

describe("PATCH /v1/control/policy", () => {
  test("updates a single field and returns the full policy (unwrapped)", async () => {
    const cap = captureNextControlEvent();
    const res = await control.request("/policy", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ maxTier: "write" }),
    });
    cap.dispose();

    expect(res.status).toBe(200);
    const policy = ControlPolicySchema.parse(await res.json());
    expect(policy.maxTier).toBe("write");
    expect(policy.locked).toBe(false);
    expect(policy.mode).toBe("auto");

    // 广播策略变更事件
    expect(cap.event).toMatchObject({
      type: "control-policy-changed",
      policy: { maxTier: "write" },
    });
  });

  test("rejects invalid maxTier with 400 BAD_REQUEST", async () => {
    const res = await control.request("/policy", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ maxTier: "admin" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: { code: string } };
    expect(body.error?.code).toBe("BAD_REQUEST");
  });

  test("rejects non-JSON body and invalid locked type with 400", async () => {
    const cases: [string, string][] = [
      ["not-json", "text/plain"],
      [JSON.stringify({ locked: "yes" }), "application/json"],
    ];
    for (const [body, contentType] of cases) {
      const res = await control.request("/policy", {
        method: "PATCH",
        headers: { "Content-Type": contentType },
        body,
      });
      expect(res.status).toBe(400);
    }
  });
});

describe("POST /v1/control/take-back", () => {
  test("sets locked=true without touching maxTier/mode", async () => {
    setPolicy({ maxTier: "write", mode: "auto" });

    const res = await control.request("/take-back", { method: "POST" });
    expect(res.status).toBe(200);
    const policy = ControlPolicySchema.parse(await res.json());
    expect(policy.locked).toBe(true);
    expect(policy.maxTier).toBe("write");
    expect(policy.mode).toBe("auto");
  });

  test("broadcasts control-policy-changed with locked=true", async () => {
    const cap = captureNextControlEvent();
    const res = await control.request("/take-back", { method: "POST" });
    cap.dispose();
    expect(res.status).toBe(200);
    expect(cap.event).toMatchObject({
      type: "control-policy-changed",
      policy: { locked: true },
    });
  });

  test("unlock via PATCH locked=false restores tier-based permissions", async () => {
    setPolicy({ maxTier: "write" });
    takeBackControl();

    const res = await control.request("/policy", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ locked: false }),
    });
    expect(res.status).toBe(200);
    const policy = ControlPolicySchema.parse(await res.json());
    expect(policy.locked).toBe(false);
    expect(policy.maxTier).toBe("write");
    expect(assertMcpToolAllowed("create_task")).toEqual({ allowed: true });
    expect(assertMcpToolAllowed("start_task")).toMatchObject({
      allowed: false,
      code: "PERMISSION_DENIED",
    });
  });
});

// ---------------------------------------------------------------------------
// MCP e2e：tools/call 与门禁
// ---------------------------------------------------------------------------

describe("MCP tools/call under control gate", () => {
  test("default policy lets write tools through and inserts the task", async () => {
    seedRepository();
    const sessionId = await initializeSession();

    const result = await callMcpTool(sessionId, 1, "create_task", {
      repositoryId: "repo-1",
      title: "Baseline task",
      executor: "ClaudeCode",
      branchName: "feature/baseline",
    });
    expect(result.isError).toBeUndefined();
    expect(countTasks()).toBe(1);
  });

  test("maxTier=read blocks create_task with PERMISSION_DENIED before any DB insert", async () => {
    seedRepository();
    setPolicy({ maxTier: "read" });
    const sessionId = await initializeSession();

    const result = await callMcpTool(sessionId, 1, "create_task", {
      repositoryId: "repo-1",
      title: "Should not persist",
      executor: "ClaudeCode",
      branchName: "feature/blocked",
    });

    const payload = parseBlockedPayload(result);
    expect(payload.error).toBe("PERMISSION_DENIED");
    expect(countTasks()).toBe(0);
  });

  test("tier matrix over tools/call: read allowed, write/manage blocked at maxTier=read", async () => {
    seedRepository();
    setPolicy({ maxTier: "read" });
    const sessionId = await initializeSession();

    // read 工具放行
    const list = await callMcpTool(sessionId, 1, "list_repositories", {});
    expect(list.isError).toBeUndefined();

    // write 工具被拒
    const created = await callMcpTool(sessionId, 2, "create_task", {
      repositoryId: "repo-1",
      title: "x",
      executor: "ClaudeCode",
      branchName: "feature/x",
    });
    expect(parseBlockedPayload(created).error).toBe("PERMISSION_DENIED");

    // manage 工具被拒
    const started = await callMcpTool(sessionId, 3, "start_task", {
      taskId: "task-1",
    });
    expect(parseBlockedPayload(started).error).toBe("PERMISSION_DENIED");
  });

  test("tier matrix: write allowed, manage blocked at maxTier=write", async () => {
    seedRepository();
    setPolicy({ maxTier: "write" });
    const sessionId = await initializeSession();

    const created = await callMcpTool(sessionId, 1, "create_task", {
      repositoryId: "repo-1",
      title: "Write-tier task",
      executor: "ClaudeCode",
      branchName: "feature/write",
    });
    expect(created.isError).toBeUndefined();

    const createdTaskId = JSON.parse(created.content[0].text).id as string;

    const started = await callMcpTool(sessionId, 2, "start_task", {
      taskId: createdTaskId,
    });
    expect(parseBlockedPayload(started).error).toBe("PERMISSION_DENIED");
  });

  test("take-back rejects every write/manage tool with CONTROL_REVOKED while read stays usable", async () => {
    seedRepository();
    seedTask("task-seed");
    setPolicy({ maxTier: "full" });
    takeBackControl();
    const sessionId = await initializeSession();

    // read 工具全部可用
    const list = await callMcpTool(sessionId, 1, "list_repositories", {});
    expect(list.isError).toBeUndefined();

    const got = await callMcpTool(sessionId, 2, "get_task", {
      taskId: "task-seed",
    });
    expect(got.isError).toBeUndefined();
    expect(JSON.parse(got.content[0].text).id).toBe("task-seed");

    const logs = await callMcpTool(sessionId, 3, "get_task_logs", {
      taskId: "task-seed",
    });
    expect(logs.isError).toBeUndefined();
    expect(JSON.parse(logs.content[0].text).taskId).toBe("task-seed");

    // write / manage 工具全部 CONTROL_REVOKED
    const blockedCalls: [number, string, Record<string, unknown>][] = [
      [
        4,
        "create_task",
        {
          repositoryId: "repo-1",
          title: "x",
          executor: "ClaudeCode",
          branchName: "feature/x",
        },
      ],
      [5, "update_task_status", { taskId: "task-seed", status: "InProgress" }],
      [6, "start_task", { taskId: "task-seed" }],
      [7, "resume_task", { taskId: "task-seed" }],
    ];
    for (const [id, tool, args] of blockedCalls) {
      const result = await callMcpTool(sessionId, id, tool, args);
      expect(parseBlockedPayload(result).error).toBe("CONTROL_REVOKED");
    }

    // 除了预置的 task-seed，没有新任务被插入
    expect(countTasks()).toBe(1);
  });

  test("unlocking restores pre-lock tier-based permissions", async () => {
    seedRepository();
    setPolicy({ maxTier: "write" });
    takeBackControl();
    updateControlPolicy({ locked: false });
    const sessionId = await initializeSession();

    const created = await callMcpTool(sessionId, 1, "create_task", {
      repositoryId: "repo-1",
      title: "After unlock",
      executor: "ClaudeCode",
      branchName: "feature/after-unlock",
    });
    expect(created.isError).toBeUndefined();
    expect(countTasks()).toBe(1);

    const createdTaskId = JSON.parse(created.content[0].text).id as string;

    const started = await callMcpTool(sessionId, 2, "start_task", {
      taskId: createdTaskId,
    });
    expect(parseBlockedPayload(started).error).toBe("PERMISSION_DENIED");
  });

  test("unknown tool blocked at maxTier=manage over tools/call (fail-closed)", async () => {
    setPolicy({ maxTier: "manage" });
    const sessionId = await initializeSession();

    const result = await callMcpTool(sessionId, 1, "not_a_registered_tool", {});
    const payload = parseBlockedPayload(result);
    expect(payload.error).toBe("PERMISSION_DENIED");
  });
});

// ---------------------------------------------------------------------------
// R2b 辅助函数：事件捕获 / 待审批等待 / 外部会话造数
// ---------------------------------------------------------------------------

function collectControlEvents(): {
  readonly events: ControlEvent[];
  dispose: () => void;
} {
  const events: ControlEvent[] = [];
  const dispose = subscribeControlEvent((event) => {
    events.push(event);
  });
  return { events, dispose };
}

function waitForNextApprovalRequested(): Promise<ApprovalRequest> {
  return new Promise((resolve) => {
    const dispose = subscribeControlEvent((event) => {
      if (event.type === "control-approval-requested") {
        dispose();
        resolve(event.request);
      }
    });
  });
}

function seedLiveSession(
  externalId: string,
  cwd: string | null = null,
): Promise<ExternalSession> {
  const now = new Date().toISOString();
  return liveSessionStore.upsert({
    source: "claude-code",
    externalSessionId: externalId,
    title: `Session ${externalId}`,
    sourceStatus: "running",
    normalizedState: "idle",
    cwd,
    endpoint: null,
    pid: null,
    startedAt: now,
    updatedAt: now,
    lastSeenAt: now,
    lastHeartbeat: null,
    capabilityNotes: null,
    readChannelState: "ok",
    raw: { kind: "test" },
  });
}

// ---------------------------------------------------------------------------
// R2b 单元测试：异步审批队列、脱敏、超时与锁定联动撤销
// ---------------------------------------------------------------------------

describe("control-gate unit: async approval queue (R2b)", () => {
  test("queues requests in FIFO order, resolves approve/deny, and broadcasts lifecycle events", async () => {
    const collector = collectControlEvents();

    const firstPromise = requestAsyncApproval(
      "req-1",
      "create_task",
      { title: "First" },
      "write",
      5000,
    );
    const secondPromise = requestAsyncApproval(
      "req-2",
      "start_task",
      { taskId: "task-1" },
      "manage",
      5000,
    );

    const pending = listPendingApprovals();
    expect(pending.map((item) => item.id)).toEqual(["req-1", "req-2"]);
    expect(pending[0]?.toolName).toBe("create_task");
    expect(pending[0]?.tier).toBe("write");
    expect(pending[1]?.toolName).toBe("start_task");
    expect(pending[1]?.tier).toBe("manage");

    expect(resolveApproval("req-1", "approve")).toBe(true);
    expect(resolveApproval("req-2", "deny", "Not now")).toBe(true);
    expect(resolveApproval("req-1", "deny")).toBe(false);

    expect(await firstPromise).toBe("approve");
    expect(await secondPromise).toBe("deny");
    expect(listPendingApprovals()).toEqual([]);

    collector.dispose();
    expect(collector.events).toEqual([
      expect.objectContaining({
        type: "control-approval-requested",
        request: expect.objectContaining({
          id: "req-1",
          toolName: "create_task",
        }),
      }),
      expect.objectContaining({
        type: "control-approval-requested",
        request: expect.objectContaining({
          id: "req-2",
          toolName: "start_task",
        }),
      }),
      {
        type: "control-approval-resolved",
        requestId: "req-1",
        decision: "approve",
      },
      {
        type: "control-approval-resolved",
        requestId: "req-2",
        decision: "deny",
        reason: "Not now",
      },
    ]);
  });

  test("times out pending approval with sub-second timeout and broadcasts APPROVAL_TIMEOUT", async () => {
    const collector = collectControlEvents();
    const outcome = await requestAsyncApproval(
      "req-timeout",
      "create_task",
      { title: "Will timeout" },
      "write",
      40,
    );
    collector.dispose();

    expect(outcome).toBe("timeout");
    expect(listPendingApprovals()).toEqual([]);
    expect(
      collector.events.some(
        (event) =>
          event.type === "control-approval-resolved" &&
          event.requestId === "req-timeout" &&
          event.decision === "deny" &&
          event.reason === ControlErrorCode.APPROVAL_TIMEOUT,
      ),
    ).toBe(true);
  });

  test("redacts sensitive argument keys in queue snapshot and SSE payload", async () => {
    const collector = collectControlEvents();
    const secretVal = "sk-live-super-secret-value";
    const promise = requestAsyncApproval(
      "req-redact",
      "create_task",
      {
        title: "Safe title",
        apiKey: secretVal,
        note: `Authorization: Bearer ${secretVal}`,
        nested: {
          accessToken: secretVal,
          password: "my-password",
          safe: "visible",
        },
        items: [{ authorization: `Bearer ${secretVal}` }],
      },
      "write",
      5000,
    );

    const snapshot = listPendingApprovals();
    expect(snapshot).toHaveLength(1);
    expect(JSON.stringify(snapshot)).not.toContain(secretVal);
    expect(JSON.stringify(snapshot)).not.toContain("my-password");
    expect(snapshot[0]?.arguments).toEqual({
      title: "Safe title",
      apiKey: "[REDACTED]",
      note: expect.not.stringContaining(secretVal),
      nested: {
        accessToken: "[REDACTED]",
        password: "[REDACTED]",
        safe: "visible",
      },
      items: [{ authorization: "[REDACTED]" }],
    });

    const requestedEvent = collector.events.find(
      (event) => event.type === "control-approval-requested",
    );
    expect(requestedEvent).toBeDefined();
    expect(JSON.stringify(requestedEvent)).not.toContain(secretVal);

    resolveApproval("req-redact", "deny");
    await promise;
    collector.dispose();
  });

  test("tightening maxTier while a request is pending revokes it and blocks approve", async () => {
    const collector = collectControlEvents();
    const pendingPromise = requestAsyncApproval(
      "req-tier-tighten",
      "create_task",
      {},
      "write",
      5000,
    );
    expect(listPendingApprovals()).toHaveLength(1);

    updateControlPolicy({ maxTier: "read" });
    expect(await pendingPromise).toBe("revoked");
    expect(listPendingApprovals()).toEqual([]);

    // 已撤销后再次 approve 不能复活请求。
    expect(resolveApproval("req-tier-tighten", "approve")).toBe(false);
    collector.dispose();
    expect(
      collector.events.some(
        (event) =>
          event.type === "control-approval-resolved" &&
          event.requestId === "req-tier-tighten" &&
          event.reason === ControlErrorCode.CONTROL_REVOKED,
      ),
    ).toBe(true);
  });

  test("takeBackControl and PATCH locked=true immediately revoke all pending approvals", async () => {
    const collector = collectControlEvents();

    const p1 = requestAsyncApproval(
      "req-lock-1",
      "create_task",
      {},
      "write",
      5000,
    );
    const p2 = requestAsyncApproval(
      "req-lock-2",
      "start_task",
      {},
      "manage",
      5000,
    );
    expect(listPendingApprovals()).toHaveLength(2);

    takeBackControl();

    expect(await p1).toBe("revoked");
    expect(await p2).toBe("revoked");
    expect(listPendingApprovals()).toEqual([]);

    // 已经处于 locked=true 时，新入队直接返回 revoked，不留挂起项
    const p3 = await requestAsyncApproval(
      "req-lock-3",
      "create_task",
      {},
      "write",
      5000,
    );
    expect(p3).toBe("revoked");
    expect(listPendingApprovals()).toEqual([]);

    collector.dispose();
    const resolvedEvents = collector.events.filter(
      (event) => event.type === "control-approval-resolved",
    );
    expect(resolvedEvents).toEqual([
      {
        type: "control-approval-resolved",
        requestId: "req-lock-1",
        decision: "deny",
        reason: ControlErrorCode.CONTROL_REVOKED,
      },
      {
        type: "control-approval-resolved",
        requestId: "req-lock-2",
        decision: "deny",
        reason: ControlErrorCode.CONTROL_REVOKED,
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// R2b REST：GET /v1/control/approvals & POST /v1/control/approvals/:id
// ---------------------------------------------------------------------------

describe("REST /v1/control/approvals (R2b)", () => {
  test("lists pending approvals in FIFO order and resolves via POST /:id", async () => {
    const emptyRes = await control.request("/approvals", { method: "GET" });
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual([]);

    const p1 = requestAsyncApproval(
      "rest-1",
      "create_task",
      { title: "One" },
      "write",
      5000,
    );
    const p2 = requestAsyncApproval(
      "rest-2",
      "update_task_status",
      { taskId: "t-1", status: "InProgress" },
      "write",
      5000,
    );

    const listRes = await control.request("/approvals", { method: "GET" });
    expect(listRes.status).toBe(200);
    const items = ApprovalRequestSchema.array().parse(await listRes.json());
    expect(items.map((item) => item.id)).toEqual(["rest-1", "rest-2"]);

    const approveRes = await control.request("/approvals/rest-1", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });
    expect(approveRes.status).toBe(200);
    expect(await approveRes.json()).toEqual({
      success: true,
      id: "rest-1",
      decision: "approve",
    });
    expect(await p1).toBe("approve");

    const denyRes = await control.request("/approvals/rest-2", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "deny", reason: "Rejected in UI" }),
    });
    expect(denyRes.status).toBe(200);
    expect(await p2).toBe("deny");

    // 重复提交已解决 ID 返回 404
    const duplicateRes = await control.request("/approvals/rest-1", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });
    expect(duplicateRes.status).toBe(404);
  });

  test("rejects invalid decision with 400 and unknown request with 404", async () => {
    const invalidRes = await control.request("/approvals/any-id", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "maybe" }),
    });
    expect(invalidRes.status).toBe(400);

    const malformedRes = await control.request("/approvals/any-id", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "not-json",
    });
    expect(malformedRes.status).toBe(400);

    const missingRes = await control.request("/approvals/does-not-exist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "deny" }),
    });
    expect(missingRes.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// R2b MCP e2e：ask 模式异步审批全路径（批准 / 拒绝 / 超时 / 锁定联动撤销）
// ---------------------------------------------------------------------------

describe("MCP e2e: ask mode async approval flow (R2b)", () => {
  test("tightening maxTier while a request is suspended revokes approval and blocks execution", async () => {
    seedRepository();
    setPolicy({ mode: "ask", maxTier: "write" });
    const sessionId = await initializeSession();

    const approvalReady = waitForNextApprovalRequested();
    const toolCallPromise = callMcpTool(sessionId, 1, "create_task", {
      repositoryId: "repo-1",
      title: "Revoked by tier tightening",
      executor: "ClaudeCode",
      branchName: "feature/revoked-tier-tighten",
    });
    const pending = await approvalReady;
    expect(countTasks()).toBe(0);

    const patchRes = await control.request("/policy", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ maxTier: "read" }),
    });
    expect(patchRes.status).toBe(200);

    // 审批者尝试 approve 时请求已被撤销；即使竞态通过，入口二次门禁也必须拦截。
    await control.request(`/approvals/${pending.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });
    const result = await toolCallPromise;
    expect(parseBlockedPayload(result).error).toBe(
      ControlErrorCode.CONTROL_REVOKED,
    );
    expect(countTasks()).toBe(0);
  });

  test("deleting the MCP session while approval is pending prevents tool execution", async () => {
    seedRepository();
    setPolicy({ mode: "ask", maxTier: "write" });
    const sessionId = await initializeSession();

    const approvalReady = waitForNextApprovalRequested();
    // 会话已删除时 tools/call 返回空响应体，且不应产生任何业务副作用。
    const deletedSessionCall = mcp.request("/", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "mcp-session-id": sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create_task",
          arguments: {
            repositoryId: "repo-1",
            title: "Session deleted during approval",
            executor: "ClaudeCode",
            branchName: "feature/session-deleted",
          },
        },
      }),
    });
    const pending = await approvalReady;

    await mcp.request("/", {
      method: "DELETE",
      headers: { "mcp-session-id": sessionId },
    });
    await control.request(`/approvals/${pending.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });

    const response = await deletedSessionCall;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(countTasks()).toBe(0);
  });

  test("read tools execute immediately in ask mode without queuing approvals", async () => {
    seedRepository();
    setPolicy({ mode: "ask", maxTier: "full" });
    const sessionId = await initializeSession();

    const list = await callMcpTool(sessionId, 1, "list_repositories", {});
    expect(list.isError).toBeUndefined();
    expect(listPendingApprovals()).toEqual([]);
  });

  test("suspends non-read tool in ask mode and executes after POST /approvals/:id approve", async () => {
    seedRepository();
    setPolicy({ mode: "ask", maxTier: "write" });
    const sessionId = await initializeSession();

    const approvalReady = waitForNextApprovalRequested();
    const toolCallPromise = callMcpTool(sessionId, 1, "create_task", {
      repositoryId: "repo-1",
      title: "Approved async task",
      executor: "ClaudeCode",
      branchName: "feature/approved-async",
    });

    const pending = await approvalReady;
    expect(pending.toolName).toBe("create_task");
    expect(pending.tier).toBe("write");
    expect(countTasks()).toBe(0);

    // GET /approvals 快照可见该请求（刷新页面可恢复）
    const snapshotRes = await control.request("/approvals", { method: "GET" });
    const snapshot = ApprovalRequestSchema.array().parse(
      await snapshotRes.json(),
    );
    expect(snapshot.map((item) => item.id)).toEqual([pending.id]);

    const decisionRes = await control.request(`/approvals/${pending.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });
    expect(decisionRes.status).toBe(200);

    const result = await toolCallPromise;
    expect(result.isError).toBeUndefined();
    expect(countTasks()).toBe(1);
    expect(listPendingApprovals()).toEqual([]);
  });

  test("returns APPROVAL_DENIED and performs zero DB writes when denied", async () => {
    seedRepository();
    setPolicy({ mode: "ask", maxTier: "write" });
    const sessionId = await initializeSession();

    const approvalReady = waitForNextApprovalRequested();
    const toolCallPromise = callMcpTool(sessionId, 1, "create_task", {
      repositoryId: "repo-1",
      title: "Denied task",
      executor: "ClaudeCode",
      branchName: "feature/denied",
    });

    const pending = await approvalReady;
    const decisionRes = await control.request(`/approvals/${pending.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "deny" }),
    });
    expect(decisionRes.status).toBe(200);

    const result = await toolCallPromise;
    expect(parseBlockedPayload(result).error).toBe(
      ControlErrorCode.APPROVAL_DENIED,
    );
    expect(countTasks()).toBe(0);
    expect(listPendingApprovals()).toEqual([]);
  });

  test("returns APPROVAL_TIMEOUT when approval expires under injected short timeout", async () => {
    seedRepository();
    setPolicy({ mode: "ask", maxTier: "write" });
    setApprovalTimeoutForTest(40);
    const sessionId = await initializeSession();
    const collector = collectControlEvents();

    const result = await callMcpTool(sessionId, 1, "create_task", {
      repositoryId: "repo-1",
      title: "Timed out task",
      executor: "ClaudeCode",
      branchName: "feature/timeout",
    });

    collector.dispose();
    expect(parseBlockedPayload(result).error).toBe(
      ControlErrorCode.APPROVAL_TIMEOUT,
    );
    expect(countTasks()).toBe(0);
    expect(listPendingApprovals()).toEqual([]);
    expect(
      collector.events.some(
        (event) =>
          event.type === "control-approval-resolved" &&
          event.reason === ControlErrorCode.APPROVAL_TIMEOUT,
      ),
    ).toBe(true);
  });

  test("POST /v1/control/take-back revokes suspended approval with CONTROL_REVOKED", async () => {
    seedRepository();
    setPolicy({ mode: "ask", maxTier: "write" });
    const sessionId = await initializeSession();
    const collector = collectControlEvents();

    const approvalReady = waitForNextApprovalRequested();
    const toolCallPromise = callMcpTool(sessionId, 1, "create_task", {
      repositoryId: "repo-1",
      title: "Revoked by take-back",
      executor: "ClaudeCode",
      branchName: "feature/revoked-take-back",
    });

    const pending = await approvalReady;
    const takeBackRes = await control.request("/take-back", { method: "POST" });
    expect(takeBackRes.status).toBe(200);

    const result = await toolCallPromise;
    collector.dispose();

    expect(parseBlockedPayload(result).error).toBe(
      ControlErrorCode.CONTROL_REVOKED,
    );
    expect(countTasks()).toBe(0);
    expect(listPendingApprovals()).toEqual([]);
    expect(
      collector.events.some(
        (event) =>
          event.type === "control-approval-resolved" &&
          event.requestId === pending.id &&
          event.reason === ControlErrorCode.CONTROL_REVOKED,
      ),
    ).toBe(true);
  });

  test("PATCH /v1/control/policy { locked: true } revokes suspended approval with CONTROL_REVOKED", async () => {
    seedRepository();
    setPolicy({ mode: "ask", maxTier: "write" });
    const sessionId = await initializeSession();
    const collector = collectControlEvents();

    const approvalReady = waitForNextApprovalRequested();
    const toolCallPromise = callMcpTool(sessionId, 1, "create_task", {
      repositoryId: "repo-1",
      title: "Revoked by PATCH locked",
      executor: "ClaudeCode",
      branchName: "feature/revoked-patch-lock",
    });

    const pending = await approvalReady;
    const patchRes = await control.request("/policy", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ locked: true }),
    });
    expect(patchRes.status).toBe(200);

    const result = await toolCallPromise;
    collector.dispose();

    expect(parseBlockedPayload(result).error).toBe(
      ControlErrorCode.CONTROL_REVOKED,
    );
    expect(countTasks()).toBe(0);
    expect(listPendingApprovals()).toEqual([]);
    expect(
      collector.events.some(
        (event) =>
          event.type === "control-approval-resolved" &&
          event.requestId === pending.id &&
          event.reason === ControlErrorCode.CONTROL_REVOKED,
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// R2b MCP e2e：assign_session_to_task 工具绑定 + SSE 广播 + 门禁拦截
// ---------------------------------------------------------------------------

describe("MCP e2e: assign_session_to_task (R2b)", () => {
  test("links session to task, updates external_sessions, and broadcasts session-patch", async () => {
    seedRepository();
    seedTask("task-link-1");
    const liveSession = await seedLiveSession("ext-link-1");
    setPolicy({ maxTier: "write", mode: "auto" });
    const mcpSessionId = await initializeSession();

    const liveEvents: LiveSessionEvent[] = [];
    const unsubscribe = subscribeLiveSessions(SSE_SUBSCRIPTION_KEY, (event) => {
      liveEvents.push(event);
    });
    const taskEvents: unknown[] = [];
    const unsubscribeTasks = subscribeTaskEvents((event) => {
      taskEvents.push(event);
    });

    const result = await callMcpTool(
      mcpSessionId,
      1,
      "assign_session_to_task",
      {
        taskId: "task-link-1",
        sessionId: liveSession.id,
      },
    );
    unsubscribe();
    unsubscribeTasks();

    expect(result.isError).toBeUndefined();
    const body = JSON.parse(result.content[0].text) as {
      sessionId: string;
      linkedTask: {
        id: string;
        title: string;
        status: string;
        repositoryId: string;
        repositoryName: string;
        linkOrigin: string;
      };
    };
    expect(body).toEqual({
      sessionId: liveSession.id,
      linkedTask: {
        id: "task-link-1",
        title: "Seeded Task",
        status: "TODO",
        repositoryId: "repo-1",
        repositoryName: "Test Repository",
        linkOrigin: "manual",
      },
    });

    const reloaded = await liveSessionStore.get(liveSession.id);
    expect(reloaded?.linkedTaskId).toBe("task-link-1");
    const resolvedLinkedTask = reloaded
      ? await getLinkedTaskForSession(reloaded)
      : null;
    expect(resolvedLinkedTask?.id).toBe("task-link-1");
    expect(resolvedLinkedTask?.linkOrigin).toBe("manual");

    const patchEvents = liveEvents.filter(
      (event) =>
        event.type === "session-patch" &&
        event.session.id === liveSession.id &&
        event.session.linkedTaskId === "task-link-1",
    );
    expect(patchEvents).toHaveLength(1);
    expect(
      taskEvents.some(
        (event) =>
          typeof event === "object" &&
          event !== null &&
          "type" in event &&
          (event as { type: string }).type === "task-created" &&
          "task" in event &&
          (event as { task: { id: string } }).task.id === "task-link-1",
      ),
    ).toBe(true);
  });

  test("validates arguments and surfaces NOT_FOUND / ALREADY_LINKED cleanly", async () => {
    seedRepository();
    seedTask("task-a");
    seedTask("task-b");
    const liveSession = await seedLiveSession("ext-link-errors");
    const mcpSessionId = await initializeSession();

    const invalid = await callMcpTool(
      mcpSessionId,
      1,
      "assign_session_to_task",
      { taskId: "", sessionId: liveSession.id },
    );
    expect(parseBlockedPayload(invalid).error).toBe("VALIDATION_ERROR");

    const missingSession = await callMcpTool(
      mcpSessionId,
      2,
      "assign_session_to_task",
      { taskId: "task-a", sessionId: "no-such-session" },
    );
    expect(parseBlockedPayload(missingSession).error).toBe("NOT_FOUND");

    const missingTask = await callMcpTool(
      mcpSessionId,
      3,
      "assign_session_to_task",
      { taskId: "no-such-task", sessionId: liveSession.id },
    );
    expect(parseBlockedPayload(missingTask).error).toBe("NOT_FOUND");

    const firstLink = await callMcpTool(
      mcpSessionId,
      4,
      "assign_session_to_task",
      { taskId: "task-a", sessionId: liveSession.id },
    );
    expect(firstLink.isError).toBeUndefined();

    const conflictLink = await callMcpTool(
      mcpSessionId,
      5,
      "assign_session_to_task",
      { taskId: "task-b", sessionId: liveSession.id },
    );
    expect(parseBlockedPayload(conflictLink).error).toBe("ALREADY_LINKED");
  });

  test("respects control gate: blocked at maxTier=read, revoked when locked, gated in ask mode", async () => {
    seedRepository();
    seedTask("task-gated");
    const liveSession = await seedLiveSession("ext-link-gated");
    const mcpSessionId = await initializeSession();

    // ① maxTier=read 拦截
    setPolicy({ maxTier: "read", mode: "auto" });
    const deniedTier = await callMcpTool(
      mcpSessionId,
      1,
      "assign_session_to_task",
      { taskId: "task-gated", sessionId: liveSession.id },
    );
    expect(parseBlockedPayload(deniedTier).error).toBe(
      ControlErrorCode.PERMISSION_DENIED,
    );
    expect(
      (await liveSessionStore.get(liveSession.id))?.linkedTaskId,
    ).toBeNull();

    // ② locked=true 拦截
    setPolicy({ maxTier: "write", mode: "auto", locked: true });
    const deniedLocked = await callMcpTool(
      mcpSessionId,
      2,
      "assign_session_to_task",
      { taskId: "task-gated", sessionId: liveSession.id },
    );
    expect(parseBlockedPayload(deniedLocked).error).toBe(
      ControlErrorCode.CONTROL_REVOKED,
    );
    expect(
      (await liveSessionStore.get(liveSession.id))?.linkedTaskId,
    ).toBeNull();

    // ③ ask 模式挂起，审批批准后完成绑定
    setPolicy({ maxTier: "write", mode: "ask", locked: false });
    const approvalReady = waitForNextApprovalRequested();
    const callPromise = callMcpTool(mcpSessionId, 3, "assign_session_to_task", {
      taskId: "task-gated",
      sessionId: liveSession.id,
    });

    const pending = await approvalReady;
    expect(pending.toolName).toBe("assign_session_to_task");
    expect(pending.tier).toBe("write");
    expect(
      (await liveSessionStore.get(liveSession.id))?.linkedTaskId,
    ).toBeNull();

    const approveRes = await control.request(`/approvals/${pending.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });
    expect(approveRes.status).toBe(200);

    const approvedResult = await callPromise;
    expect(approvedResult.isError).toBeUndefined();
    expect((await liveSessionStore.get(liveSession.id))?.linkedTaskId).toBe(
      "task-gated",
    );
  });
});
