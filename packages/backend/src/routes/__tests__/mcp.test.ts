import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { eq } from "drizzle-orm";
import {
  type ApprovalRequest,
  ControlErrorCode,
  type SpatialEvent,
} from "../../../../shared/index.js";
import { db, runMigrations } from "../../db/client";
import {
  executionLogs,
  repositories,
  settings,
  taskSpatialPositions,
  tasks,
} from "../../db/schema";
import {
  CONTROL_POLICY_SETTING_KEY,
  resetControlPolicyCache,
  subscribeControlEvent,
  takeBackControl,
  updateControlPolicy,
} from "../../services/control-gate";
import { subscribeSpatialEvent } from "../../services/spatial";
import control from "../control";
import mcp from "../mcp";

const TEST_DB_PATH = resolve(import.meta.dirname, "../../../data/mcp-test.db");

beforeAll(() => {
  runMigrations();
});

beforeEach(async () => {
  db.delete(settings).where(eq(settings.key, CONTROL_POLICY_SETTING_KEY)).run();
  resetControlPolicyCache();
  await db.delete(taskSpatialPositions);
  await db.delete(executionLogs);
  await db.delete(tasks);
  await db.delete(repositories);
});

afterAll(() => {
  db.delete(settings).where(eq(settings.key, CONTROL_POLICY_SETTING_KEY)).run();
  resetControlPolicyCache();
  try {
    unlinkSync(TEST_DB_PATH);
  } catch {
    // ignore if file doesn't exist
  }
});

async function createRepository(id: string, name: string) {
  const now = new Date().toISOString();
  await db.insert(repositories).values({
    id,
    name,
    path: `/path/to/${name}`,
    defaultBranch: "main",
    createdAt: now,
    updatedAt: now,
  });
}

async function createTask(
  id: string,
  repositoryId: string,
  title: string,
  status: "TODO" | "InProgress" | "InReview" | "Done" = "TODO",
  worktreePath: string | null = null,
) {
  const now = new Date().toISOString();
  await db.insert(tasks).values({
    id,
    repositoryId,
    title,
    description: "Test description",
    status,
    executor: "ClaudeCode",
    branchName: `feature/${id}`,
    baseBranch: "main",
    worktreePath,
    createdAt: now,
    updatedAt: now,
    startedAt: status === "TODO" ? null : now,
    completedAt: status === "Done" ? now : null,
  });
}

async function createExecutionLog(
  id: string,
  taskId: string,
  content: string,
  logType: "stdout" | "stderr" | "system" = "stdout",
  createdAt?: string,
) {
  await db.insert(executionLogs).values({
    id,
    taskId,
    content,
    logType,
    createdAt: createdAt ?? new Date().toISOString(),
  });
}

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

describe("MCP POST / (JSON-RPC)", () => {
  describe("Session Management", () => {
    test("creates a new session on initialize request", async () => {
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

      expect(res.status).toBe(200);
      const sessionId = res.headers.get("mcp-session-id");
      expect(sessionId).toBeDefined();
      expect(sessionId).not.toBeNull();

      const data = (await res.json()) as JsonRpcResponse;
      expect(data.jsonrpc).toBe("2.0");
      expect(data.id).toBe(1);
      expect(data.result).toBeDefined();
      const result = data.result as {
        protocolVersion: string;
        capabilities: { tools: object };
        serverInfo: { name: string; version: string };
      };
      expect(result.protocolVersion).toBe("2024-11-05");
      expect(result.capabilities.tools).toBeDefined();
      expect(result.serverInfo.name).toBe("sahai");
    });

    test("returns error for missing session ID on non-initialize request", async () => {
      const res = await mcp.request("/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        }),
      });

      expect(res.status).toBe(400);
      const data = (await res.json()) as JsonRpcResponse;
      expect(data.error?.message).toBe("Missing session ID");
    });

    test("returns error for invalid session ID", async () => {
      const res = await mcp.request("/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "mcp-session-id": "invalid-session-id",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        }),
      });

      expect(res.status).toBe(404);
      const data = (await res.json()) as JsonRpcResponse;
      expect(data.error?.message).toBe("Invalid session ID");
    });

    test("accepts valid session ID", async () => {
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
        }),
      });

      expect(res.status).toBe(200);
    });
  });

  describe("notifications/initialized", () => {
    test("returns no response for initialized notification", async () => {
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }),
      });

      expect(res.status).toBe(200);
      // Notifications return undefined/null response, resulting in empty body
      const text = await res.text();
      expect(text === "" || text === "null" || text === "undefined").toBe(true);
    });
  });

  describe("tools/list", () => {
    test("returns list of available tools", async () => {
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      expect(data.result).toBeDefined();
      const result = data.result as {
        tools: Array<{
          name: string;
          description: string;
          inputSchema?: Record<string, unknown>;
        }>;
      };
      expect(result.tools).toBeArray();
      expect(result.tools).toHaveLength(10);

      const toolNames = result.tools.map((t) => t.name);
      expect(toolNames).toContain("create_task");
      expect(toolNames).toContain("start_task");
      expect(toolNames).toContain("resume_task");
      expect(toolNames).toContain("get_task");
      expect(toolNames).toContain("get_task_logs");
      expect(toolNames).toContain("list_repositories");
      expect(toolNames).toContain("update_task_status");
      expect(toolNames).toContain("assign_session_to_task");
      expect(toolNames).toContain("list_task_positions");
      expect(toolNames).toContain("update_task_position");

      const updateTool = result.tools.find(
        (t) => t.name === "update_task_status",
      );
      expect(updateTool).toBeDefined();
      expect(updateTool?.inputSchema).toBeDefined();

      const assignTool = result.tools.find(
        (t) => t.name === "assign_session_to_task",
      );
      expect(assignTool).toBeDefined();
      expect(assignTool?.inputSchema).toMatchObject({
        type: "object",
        required: ["taskId", "sessionId"],
      });

      const listSpatialTool = result.tools.find(
        (t) => t.name === "list_task_positions",
      );
      expect(listSpatialTool).toBeDefined();
      expect(listSpatialTool?.inputSchema).toMatchObject({
        type: "object",
      });

      const updateSpatialTool = result.tools.find(
        (t) => t.name === "update_task_position",
      );
      expect(updateSpatialTool).toBeDefined();
      expect(updateSpatialTool?.inputSchema).toMatchObject({
        type: "object",
        required: ["taskId", "x", "y"],
      });
    });
  });

  describe("tools/call - create_task", () => {
    test("creates a task successfully", async () => {
      await createRepository("repo-1", "Test Repository");
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
              title: "New MCP Task",
              description: "Task created via MCP",
              executor: "ClaudeCode",
              branchName: "feature/mcp-task",
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      expect(data.error).toBeUndefined();
      expect(data.result).toBeDefined();
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBeUndefined();
      expect(result.content).toHaveLength(1);
      expect(result.content[0].type).toBe("text");

      const taskData = JSON.parse(result.content[0].text);
      expect(taskData.title).toBe("New MCP Task");
      expect(taskData.description).toBe("Task created via MCP");
      expect(taskData.status).toBe("TODO");
      expect(taskData.executor).toBe("ClaudeCode");
      expect(taskData.branchName).toBe("feature/mcp-task");
      expect(taskData.baseBranch).toBe("main");
    });

    test("returns error for invalid executor", async () => {
      await createRepository("repo-1", "Test Repository");
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
              title: "New Task",
              executor: "InvalidExecutor",
              branchName: "feature/test",
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBe(true);
      const errorData = JSON.parse(result.content[0].text);
      expect(errorData.error).toBe("BAD_REQUEST");
      expect(errorData.message).toContain("Invalid executor");
    });

    test("returns error for non-existent repository", async () => {
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
              repositoryId: "non-existent",
              title: "New Task",
              executor: "ClaudeCode",
              branchName: "feature/test",
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBe(true);
      const errorData = JSON.parse(result.content[0].text);
      expect(errorData.error).toBe("NOT_FOUND");
      expect(errorData.message).toBe("Repository not found");
    });

    test("uses custom base branch when provided", async () => {
      await createRepository("repo-1", "Test Repository");
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
              title: "New Task",
              executor: "Gemini",
              branchName: "feature/test",
              baseBranch: "develop",
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
      };
      const taskData = JSON.parse(result.content[0].text);
      expect(taskData.baseBranch).toBe("develop");
    });
  });

  describe("tools/call - get_task", () => {
    test("returns task details", async () => {
      await createRepository("repo-1", "Test Repository");
      await createTask("task-1", "repo-1", "Test Task");
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
            name: "get_task",
            arguments: {
              taskId: "task-1",
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBeUndefined();
      const taskData = JSON.parse(result.content[0].text);
      expect(taskData.id).toBe("task-1");
      expect(taskData.title).toBe("Test Task");
      expect(taskData.status).toBe("TODO");
    });

    test("returns error for non-existent task", async () => {
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
            name: "get_task",
            arguments: {
              taskId: "non-existent",
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBe(true);
      const errorData = JSON.parse(result.content[0].text);
      expect(errorData.error).toBe("NOT_FOUND");
      expect(errorData.message).toBe("Task not found");
    });
  });

  describe("tools/call - start_task", () => {
    test("returns error for non-existent task", async () => {
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
            name: "start_task",
            arguments: {
              taskId: "non-existent",
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBe(true);
    });

    test("returns error for task not in TODO status", async () => {
      await createRepository("repo-1", "Test Repository");
      await createTask("task-1", "repo-1", "Test Task", "InProgress");
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
            name: "start_task",
            arguments: {
              taskId: "task-1",
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBe(true);
    });
  });

  describe("tools/call - update_task_status", () => {
    async function callUpdateTaskStatus(
      sessionId: string,
      args: Record<string, unknown>,
    ): Promise<{
      status: number;
      result: {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
    }> {
      const res = await mcp.request("/", {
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
            name: "update_task_status",
            arguments: args,
          },
        }),
      });
      const data = (await res.json()) as JsonRpcResponse;
      return {
        status: res.status,
        result: data.result as {
          content: Array<{ type: string; text: string }>;
          isError?: boolean;
        },
      };
    }

    test("returns VALIDATION_ERROR for missing status", async () => {
      const sessionId = await initializeSession();
      const { result } = await callUpdateTaskStatus(sessionId, {
        taskId: "task-1",
      });
      expect(result.isError).toBe(true);
      const errorData = JSON.parse(result.content[0].text);
      expect(errorData.error).toBe("VALIDATION_ERROR");
    });

    test("returns VALIDATION_ERROR for invalid status value", async () => {
      const sessionId = await initializeSession();
      const { result } = await callUpdateTaskStatus(sessionId, {
        taskId: "task-1",
        status: "Cancelled",
      });
      expect(result.isError).toBe(true);
      const errorData = JSON.parse(result.content[0].text);
      expect(errorData.error).toBe("VALIDATION_ERROR");
    });

    test("returns NOT_FOUND for non-existent task", async () => {
      const sessionId = await initializeSession();
      const { result } = await callUpdateTaskStatus(sessionId, {
        taskId: "non-existent",
        status: "InProgress",
      });
      expect(result.isError).toBe(true);
      const errorData = JSON.parse(result.content[0].text);
      expect(errorData.error).toBe("NOT_FOUND");
      expect(errorData.message).toBe("Task not found");
    });

    test("moves TODO → InProgress and stamps startedAt", async () => {
      await createRepository("repo-1", "Test Repository");
      await createTask("task-1", "repo-1", "Test Task", "TODO");
      const sessionId = await initializeSession();

      const { result } = await callUpdateTaskStatus(sessionId, {
        taskId: "task-1",
        status: "InProgress",
      });
      expect(result.isError).toBeUndefined();
      const taskData = JSON.parse(result.content[0].text);
      expect(taskData.status).toBe("InProgress");
      expect(taskData.startedAt).toBeDefined();
    });

    test("moves InReview → Done and stamps completedAt", async () => {
      await createRepository("repo-1", "Test Repository");
      await createTask("task-1", "repo-1", "Test Task", "InReview");
      const sessionId = await initializeSession();

      const { result } = await callUpdateTaskStatus(sessionId, {
        taskId: "task-1",
        status: "Done",
      });
      expect(result.isError).toBeUndefined();
      const taskData = JSON.parse(result.content[0].text);
      expect(taskData.status).toBe("Done");
      expect(taskData.completedAt).toBeDefined();
    });

    test("rejects same-status transition (TODO → TODO)", async () => {
      await createRepository("repo-1", "Test Repository");
      await createTask("task-1", "repo-1", "Test Task", "TODO");
      const sessionId = await initializeSession();

      const { result } = await callUpdateTaskStatus(sessionId, {
        taskId: "task-1",
        status: "TODO",
      });
      expect(result.isError).toBe(true);
      const errorData = JSON.parse(result.content[0].text);
      expect(errorData.error).toBe("INVALID_STATE_TRANSITION");
      expect(errorData.message).toContain("TODO");
    });

    test("rejects TODO → InReview", async () => {
      await createRepository("repo-1", "Test Repository");
      await createTask("task-1", "repo-1", "Test Task", "TODO");
      const sessionId = await initializeSession();

      const { result } = await callUpdateTaskStatus(sessionId, {
        taskId: "task-1",
        status: "InReview",
      });
      expect(result.isError).toBe(true);
      const errorData = JSON.parse(result.content[0].text);
      expect(errorData.error).toBe("INVALID_STATE_TRANSITION");
      expect(errorData.message).toContain("InProgress");
    });

    test("rejects InProgress → Done (executor lifecycle owns exit)", async () => {
      await createRepository("repo-1", "Test Repository");
      await createTask("task-1", "repo-1", "Test Task", "InProgress");
      const sessionId = await initializeSession();

      const { result } = await callUpdateTaskStatus(sessionId, {
        taskId: "task-1",
        status: "Done",
      });
      expect(result.isError).toBe(true);
      const errorData = JSON.parse(result.content[0].text);
      expect(errorData.error).toBe("INVALID_STATE_TRANSITION");
      expect(errorData.message).toContain("no manual transition");
    });

    test("rejects Done → InProgress", async () => {
      await createRepository("repo-1", "Test Repository");
      await createTask("task-1", "repo-1", "Test Task", "Done");
      const sessionId = await initializeSession();

      const { result } = await callUpdateTaskStatus(sessionId, {
        taskId: "task-1",
        status: "InProgress",
      });
      expect(result.isError).toBe(true);
      const errorData = JSON.parse(result.content[0].text);
      expect(errorData.error).toBe("INVALID_STATE_TRANSITION");
    });
  });

  describe("tools/call - resume_task", () => {
    test("returns error for non-existent task", async () => {
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
            name: "resume_task",
            arguments: {
              taskId: "non-existent",
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBe(true);
    });

    test("returns error for task in TODO status", async () => {
      await createRepository("repo-1", "Test Repository");
      await createTask("task-1", "repo-1", "Test Task", "TODO");
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
            name: "resume_task",
            arguments: {
              taskId: "task-1",
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBe(true);
    });

    test("returns error for task without worktree", async () => {
      await createRepository("repo-1", "Test Repository");
      await createTask("task-1", "repo-1", "Test Task", "InProgress", null);
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
            name: "resume_task",
            arguments: {
              taskId: "task-1",
              message: "Please continue",
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBe(true);
    });
  });

  describe("tools/call - get_task_logs", () => {
    test("returns logs for a task", async () => {
      await createRepository("repo-1", "Test Repository");
      await createTask("task-1", "repo-1", "Test Task");
      await createExecutionLog(
        "log-1",
        "task-1",
        "First log message",
        "stdout",
        "2024-01-01T00:00:00.000Z",
      );
      await createExecutionLog(
        "log-2",
        "task-1",
        "Second log message",
        "stderr",
        "2024-01-01T00:00:01.000Z",
      );
      await createExecutionLog(
        "log-3",
        "task-1",
        "Third log message",
        "system",
        "2024-01-01T00:00:02.000Z",
      );
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
            name: "get_task_logs",
            arguments: {
              taskId: "task-1",
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBeUndefined();

      const logsData = JSON.parse(result.content[0].text);
      expect(logsData.taskId).toBe("task-1");
      expect(logsData.logs).toHaveLength(3);
      // Logs should be in descending order (newest first)
      expect(logsData.logs[0].content).toBe("Third log message");
      expect(logsData.logs[0].logType).toBe("system");
      expect(logsData.logs[1].content).toBe("Second log message");
      expect(logsData.logs[2].content).toBe("First log message");
      expect(logsData.pagination.limit).toBe(100);
      expect(logsData.pagination.offset).toBe(0);
      expect(logsData.pagination.count).toBe(3);
    });

    test("returns empty logs array for task without logs", async () => {
      await createRepository("repo-1", "Test Repository");
      await createTask("task-1", "repo-1", "Test Task");
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
            name: "get_task_logs",
            arguments: {
              taskId: "task-1",
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBeUndefined();

      const logsData = JSON.parse(result.content[0].text);
      expect(logsData.taskId).toBe("task-1");
      expect(logsData.logs).toHaveLength(0);
    });

    test("respects limit and offset parameters", async () => {
      await createRepository("repo-1", "Test Repository");
      await createTask("task-1", "repo-1", "Test Task");
      // Create 5 logs
      for (let i = 0; i < 5; i++) {
        await createExecutionLog(
          `log-${i}`,
          "task-1",
          `Log message ${i}`,
          "stdout",
          `2024-01-01T00:00:0${i}.000Z`,
        );
      }
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
            name: "get_task_logs",
            arguments: {
              taskId: "task-1",
              limit: 2,
              offset: 1,
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
      };
      const logsData = JSON.parse(result.content[0].text);
      expect(logsData.logs).toHaveLength(2);
      expect(logsData.pagination.limit).toBe(2);
      expect(logsData.pagination.offset).toBe(1);
      expect(logsData.pagination.count).toBe(2);
      // Should skip the newest (index 4) and return 3 and 2
      expect(logsData.logs[0].content).toBe("Log message 3");
      expect(logsData.logs[1].content).toBe("Log message 2");
    });

    test("returns error for non-existent task", async () => {
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
            name: "get_task_logs",
            arguments: {
              taskId: "non-existent",
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBe(true);
      const errorData = JSON.parse(result.content[0].text);
      expect(errorData.error).toBe("NOT_FOUND");
      expect(errorData.message).toBe("Task not found");
    });
  });

  describe("tools/call - list_repositories", () => {
    test("returns list of repositories", async () => {
      await createRepository("repo-1", "First Repository");
      await createRepository("repo-2", "Second Repository");
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
            name: "list_repositories",
            arguments: {},
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBeUndefined();

      const repoData = JSON.parse(result.content[0].text);
      expect(repoData.count).toBe(2);
      expect(repoData.repositories).toHaveLength(2);

      const repoNames = repoData.repositories.map(
        (r: { name: string }) => r.name,
      );
      expect(repoNames).toContain("First Repository");
      expect(repoNames).toContain("Second Repository");

      // Verify repository structure
      const repo = repoData.repositories[0];
      expect(repo.id).toBeDefined();
      expect(repo.name).toBeDefined();
      expect(repo.path).toBeDefined();
      expect(repo.defaultBranch).toBeDefined();
      expect(repo.createdAt).toBeDefined();
      expect(repo.updatedAt).toBeDefined();
    });

    test("returns empty list when no repositories exist", async () => {
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
            name: "list_repositories",
            arguments: {},
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBeUndefined();

      const repoData = JSON.parse(result.content[0].text);
      expect(repoData.count).toBe(0);
      expect(repoData.repositories).toHaveLength(0);
    });
  });

  describe("tools/call - spatial canvas tools (list_task_positions & update_task_position)", () => {
    async function callMcpTool(
      sessionId: string,
      id: number,
      name: string,
      args: Record<string, unknown>,
    ): Promise<{
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    }> {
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
          params: {
            name,
            arguments: args,
          },
        }),
      });
      if (res.status !== 200) {
        throw new Error(`Expected HTTP 200 from MCP, got ${res.status}`);
      }
      const data = (await res.json()) as JsonRpcResponse;
      return data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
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

    test("update_task_position (auto) persists position, broadcasts SSE, preserves Task.status, and list_task_positions filters by repositoryId", async () => {
      await createRepository("repo-1", "Repo One");
      await createRepository("repo-2", "Repo Two");
      await createTask("task-r1", "repo-1", "Spatial Task 1", "TODO");
      await createTask("task-r2", "repo-2", "Spatial Task 2", "InProgress");
      const sessionId = await initializeSession();

      const spatialEvents: SpatialEvent[] = [];
      const disposeSpatial = subscribeSpatialEvent((ev) => {
        spatialEvents.push(ev);
      });

      try {
        // Initially empty and strictly read-only
        const initialList = await callMcpTool(
          sessionId,
          1,
          "list_task_positions",
          {},
        );
        expect(initialList.isError).toBeUndefined();
        expect(JSON.parse(initialList.content[0].text)).toEqual({
          positions: [],
        });

        // Update positions for tasks across two repos
        const update1 = await callMcpTool(
          sessionId,
          2,
          "update_task_position",
          { taskId: "task-r1", x: 420.5, y: 180 },
        );
        expect(update1.isError).toBeUndefined();
        const body1 = JSON.parse(update1.content[0].text);
        expect(body1.position).toMatchObject({
          taskId: "task-r1",
          x: 420.5,
          y: 180,
          zIndex: 1,
        });

        const update2 = await callMcpTool(
          sessionId,
          3,
          "update_task_position",
          { taskId: "task-r2", x: 760, y: 310, zIndex: 10 },
        );
        expect(update2.isError).toBeUndefined();
        const body2 = JSON.parse(update2.content[0].text);
        expect(body2.position).toMatchObject({
          taskId: "task-r2",
          x: 760,
          y: 310,
          zIndex: 10,
        });

        // Task status remains completely untouched
        const taskRow = db
          .select()
          .from(tasks)
          .where(eq(tasks.id, "task-r1"))
          .get();
        expect(taskRow?.status).toBe("TODO");

        // Broadcasted two spatial-position-updated events
        expect(spatialEvents).toHaveLength(2);
        expect(spatialEvents[0]).toMatchObject({
          type: "spatial-position-updated",
          position: { taskId: "task-r1", x: 420.5, y: 180, zIndex: 1 },
        });
        expect(spatialEvents[1]).toMatchObject({
          type: "spatial-position-updated",
          position: { taskId: "task-r2", x: 760, y: 310, zIndex: 10 },
        });

        // Unfiltered list returns both; repositoryId filter returns only repo-1
        const allList = await callMcpTool(
          sessionId,
          4,
          "list_task_positions",
          {},
        );
        expect(allList.isError).toBeUndefined();
        expect(JSON.parse(allList.content[0].text).positions).toHaveLength(2);

        const repo1List = await callMcpTool(
          sessionId,
          5,
          "list_task_positions",
          { repositoryId: "repo-1" },
        );
        expect(repo1List.isError).toBeUndefined();
        const repo1Positions = JSON.parse(repo1List.content[0].text).positions;
        expect(repo1Positions).toHaveLength(1);
        expect(repo1Positions[0].taskId).toBe("task-r1");
      } finally {
        disposeSpatial();
      }
    });

    test("maxTier=read allows list_task_positions and blocks update_task_position with PERMISSION_DENIED", async () => {
      await createRepository("repo-1", "Repo One");
      await createTask("task-read-gate", "repo-1", "Gated Task");
      updateControlPolicy({ maxTier: "read", mode: "auto", locked: false });
      const sessionId = await initializeSession();

      const spatialEvents: SpatialEvent[] = [];
      const disposeSpatial = subscribeSpatialEvent((ev) => {
        spatialEvents.push(ev);
      });

      try {
        const listed = await callMcpTool(
          sessionId,
          1,
          "list_task_positions",
          {},
        );
        expect(listed.isError).toBeUndefined();

        const blocked = await callMcpTool(
          sessionId,
          2,
          "update_task_position",
          { taskId: "task-read-gate", x: 300, y: 200 },
        );
        expect(blocked.isError).toBe(true);
        expect(JSON.parse(blocked.content[0].text).error).toBe(
          ControlErrorCode.PERMISSION_DENIED,
        );
        expect(db.select().from(taskSpatialPositions).all()).toHaveLength(0);
        expect(spatialEvents).toHaveLength(0);
      } finally {
        disposeSpatial();
      }
    });

    test("locked=true (Take back control) blocks update_task_position with CONTROL_REVOKED while list_task_positions remains allowed", async () => {
      await createRepository("repo-1", "Repo One");
      await createTask("task-locked", "repo-1", "Locked Task");
      updateControlPolicy({ maxTier: "full", mode: "auto", locked: false });
      takeBackControl();
      const sessionId = await initializeSession();

      const listed = await callMcpTool(sessionId, 1, "list_task_positions", {});
      expect(listed.isError).toBeUndefined();

      const blocked = await callMcpTool(sessionId, 2, "update_task_position", {
        taskId: "task-locked",
        x: 500,
        y: 250,
      });
      expect(blocked.isError).toBe(true);
      expect(JSON.parse(blocked.content[0].text).error).toBe(
        ControlErrorCode.CONTROL_REVOKED,
      );
      expect(db.select().from(taskSpatialPositions).all()).toHaveLength(0);
    });

    test("mode=ask suspends update_task_position; Approve persists + broadcasts SSE, Deny returns APPROVAL_DENIED with no side effects", async () => {
      await createRepository("repo-1", "Repo One");
      await createTask("task-ask", "repo-1", "Ask Mode Task");
      updateControlPolicy({ maxTier: "write", mode: "ask", locked: false });
      const sessionId = await initializeSession();

      const spatialEvents: SpatialEvent[] = [];
      const disposeSpatial = subscribeSpatialEvent((ev) => {
        spatialEvents.push(ev);
      });

      try {
        // Read tool bypasses ask approval immediately
        const listed = await callMcpTool(
          sessionId,
          1,
          "list_task_positions",
          {},
        );
        expect(listed.isError).toBeUndefined();

        // 1) Approve flow
        const approveReady = waitForNextApprovalRequested();
        const approvePromise = callMcpTool(
          sessionId,
          2,
          "update_task_position",
          { taskId: "task-ask", x: 640, y: 320 },
        );

        const pendingApprove = await approveReady;
        expect(pendingApprove.toolName).toBe("update_task_position");
        expect(pendingApprove.tier).toBe("write");
        // No persistence before decision
        expect(db.select().from(taskSpatialPositions).all()).toHaveLength(0);

        const approveRes = await control.request(
          `/approvals/${pendingApprove.id}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ decision: "approve" }),
          },
        );
        expect(approveRes.status).toBe(200);

        const approvedResult = await approvePromise;
        expect(approvedResult.isError).toBeUndefined();
        expect(
          JSON.parse(approvedResult.content[0].text).position,
        ).toMatchObject({
          taskId: "task-ask",
          x: 640,
          y: 320,
          zIndex: 1,
        });
        expect(spatialEvents).toHaveLength(1);

        // 2) Deny flow
        const denyReady = waitForNextApprovalRequested();
        const denyPromise = callMcpTool(sessionId, 3, "update_task_position", {
          taskId: "task-ask",
          x: 999,
          y: 999,
        });

        const pendingDeny = await denyReady;
        const denyRes = await control.request(`/approvals/${pendingDeny.id}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "deny", reason: "Keep layout" }),
        });
        expect(denyRes.status).toBe(200);

        const deniedResult = await denyPromise;
        expect(deniedResult.isError).toBe(true);
        expect(JSON.parse(deniedResult.content[0].text).error).toBe(
          ControlErrorCode.APPROVAL_DENIED,
        );
        // Coordinates stay at (640, 320), no additional SSE emitted
        const saved = db
          .select()
          .from(taskSpatialPositions)
          .where(eq(taskSpatialPositions.taskId, "task-ask"))
          .get();
        expect(saved?.x).toBe(640);
        expect(saved?.y).toBe(320);
        expect(spatialEvents).toHaveLength(1);
      } finally {
        disposeSpatial();
      }
    });

    test("returns BAD_REQUEST on invalid coordinates and NOT_FOUND on missing task", async () => {
      await createRepository("repo-1", "Repo One");
      await createTask("task-valid", "repo-1", "Valid Task");
      const sessionId = await initializeSession();

      // Out-of-bounds X coordinate
      const outOfBounds = await callMcpTool(
        sessionId,
        1,
        "update_task_position",
        { taskId: "task-valid", x: 250000, y: 100 },
      );
      expect(outOfBounds.isError).toBe(true);
      expect(JSON.parse(outOfBounds.content[0].text).error).toBe("BAD_REQUEST");

      // Non-integer zIndex
      const badZ = await callMcpTool(sessionId, 2, "update_task_position", {
        taskId: "task-valid",
        x: 100,
        y: 100,
        zIndex: 1.5,
      });
      expect(badZ.isError).toBe(true);
      expect(JSON.parse(badZ.content[0].text).error).toBe("BAD_REQUEST");

      // Non-existent task
      const missingTask = await callMcpTool(
        sessionId,
        3,
        "update_task_position",
        { taskId: "non-existent-task", x: 100, y: 100 },
      );
      expect(missingTask.isError).toBe(true);
      expect(JSON.parse(missingTask.content[0].text)).toEqual({
        error: "NOT_FOUND",
        message: "Task not found",
      });
    });
  });

  describe("tools/call - unknown tool", () => {
    test("returns error for unknown tool", async () => {
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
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
            name: "unknown_tool",
            arguments: {},
          },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      const result = data.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBe(true);
      const errorData = JSON.parse(result.content[0].text);
      expect(errorData.error).toBe("NOT_FOUND");
      expect(errorData.message).toBe("Unknown tool: unknown_tool");
    });
  });

  describe("Unknown method", () => {
    test("returns method not found error", async () => {
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "unknown/method",
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse;
      expect(data.error).toBeDefined();
      expect(data.error?.code).toBe(-32601);
      expect(data.error?.message).toBe("Method not found: unknown/method");
    });
  });

  describe("Batch requests", () => {
    test("handles batch requests", async () => {
      const sessionId = await initializeSession();

      const res = await mcp.request("/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify([
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { jsonrpc: "2.0", id: 2, method: "tools/list" },
        ]),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as JsonRpcResponse[];
      expect(data).toBeArray();
      expect(data).toHaveLength(2);
      expect(data[0].id).toBe(1);
      expect(data[1].id).toBe(2);
    });
  });
});

describe("MCP GET / (SSE)", () => {
  test("returns error for missing session ID", async () => {
    const res = await mcp.request("/", {
      method: "GET",
    });

    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toBe("Missing session ID");
  });

  test("returns error for invalid session ID", async () => {
    const res = await mcp.request("/", {
      method: "GET",
      headers: {
        "mcp-session-id": "invalid-session-id",
      },
    });

    expect(res.status).toBe(404);
    const text = await res.text();
    expect(text).toBe("Invalid session ID");
  });
});

describe("MCP DELETE / (Session termination)", () => {
  test("returns error for missing session ID", async () => {
    const res = await mcp.request("/", {
      method: "DELETE",
    });

    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toBe("Missing session ID");
  });

  test("returns error for invalid session ID", async () => {
    const res = await mcp.request("/", {
      method: "DELETE",
      headers: {
        "mcp-session-id": "invalid-session-id",
      },
    });

    expect(res.status).toBe(404);
    const text = await res.text();
    expect(text).toBe("Invalid session ID");
  });

  test("terminates a valid session", async () => {
    const sessionId = await initializeSession();

    const res = await mcp.request("/", {
      method: "DELETE",
      headers: {
        "mcp-session-id": sessionId,
      },
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toBe("Session terminated");

    // Verify session is no longer valid
    const checkRes = await mcp.request("/", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "mcp-session-id": sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      }),
    });

    expect(checkRes.status).toBe(404);
  });
});
