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
  CONTROL_TIER_RANK,
  type ControlEvent,
  type ControlPolicy,
  type ControlPolicyInput,
  ControlPolicy as ControlPolicySchema,
  DEFAULT_CONTROL_POLICY,
  MCP_TOOL_TIERS,
} from "../../../../shared/index.js";
import { db, runMigrations } from "../../db/client";
import { executionLogs, repositories, settings, tasks } from "../../db/schema";
import {
  assertMcpToolAllowed,
  CONTROL_POLICY_SETTING_KEY,
  getControlPolicy,
  resetControlPolicyCache,
  subscribeControlEvent,
  takeBackControl,
  updateControlPolicy,
} from "../../services/control-gate";
import control from "../control";
import mcp from "../mcp";

function resetState(): void {
  // settings 表中的 control.policy 不在既有测试的清理范围内，需显式清掉，
  // 并重置进程内缓存，避免用例间/跨文件泄漏。
  db.delete(settings).where(eq(settings.key, CONTROL_POLICY_SETTING_KEY)).run();
  resetControlPolicyCache();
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

describe("control-gate unit: tier matrix for all 7 tools", () => {
  const allTools = Object.keys(MCP_TOOL_TIERS);

  test("registry covers exactly the 7 MCP tools", () => {
    expect([...allTools].sort()).toEqual([
      "create_task",
      "get_task",
      "get_task_logs",
      "list_repositories",
      "resume_task",
      "start_task",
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
