/**
 * T014 路由级关联测试（US1 HTTP 往返 + 删除清理 + includeSessions 门控）。
 *
 * 覆盖：
 * - POST /:id/link：合法 200、幂等 200、404（会话/任务区分）、400 非法 body、
 *   409 ALREADY_LINKED 零写入、409 REPOSITORY_MISMATCH 零写入、unknown cwd 放行；
 * - DELETE /:id/link：解除 200、幂等 200 {unlinked:false}、404 会话不存在；
 * - GET /:id：linkedTask manual / inferred / null 三态；
 * - 任务/仓库删除后 SQL 断言悬空 linked_task_id 计数为 0；
 * - 默认任务响应无 linkedSessions 键；includeSessions=1 与 true 等价、false/yes 不附加。
 *
 * 清理纪律：与 session-links.test.ts 相同，只删本文件创建的行（id 前缀作用域）。
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { $ } from "bun";
import { eq, inArray, sql } from "drizzle-orm";
import type { ExternalSession } from "../../../../shared/index.js";
import { db, runMigrations } from "../../db/client";
import {
  externalSessionEvents,
  externalSessionMessages,
  externalSessions,
  repositories,
  tasks,
} from "../../db/schema";
import type { DiscoveredSession } from "../../live-sessions/adapters/types";
import { liveSessionStore } from "../../live-sessions/store";
import externalSessionsApp from "../external-sessions";
import repositoriesApp from "../repositories";
import { taskById } from "../tasks";

const TEST_DB_PATH = resolve(import.meta.dirname, "../../../data/test.db");

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

const createdSessionIds: string[] = [];
const createdResourceIds: string[] = []; // repositories + tasks
const createdRepoPaths: string[] = [];

function nowIso(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function discovered(
  externalId: string,
  overrides: Partial<DiscoveredSession> = {},
): DiscoveredSession {
  return {
    source: "claude-code",
    externalSessionId: externalId,
    title: `会话 ${externalId}`,
    sourceStatus: "isolated",
    normalizedState: "idle" as const,
    cwd: null,
    endpoint: null,
    pid: null,
    startedAt: nowIso(),
    updatedAt: nowIso(),
    lastSeenAt: nowIso(),
    lastHeartbeat: null,
    capabilityNotes: null,
    readChannelState: "ok" as const,
    raw: { kind: "isolated" },
    ...overrides,
  };
}

async function newSession(
  externalId: string,
  overrides: Partial<DiscoveredSession> = {},
): Promise<ExternalSession> {
  const created = await liveSessionStore.upsert(
    discovered(externalId, overrides),
  );
  createdSessionIds.push(created.id);
  return created;
}

async function newGitRepo(name: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), `link-route-${name}-`));
  await $`git init ${dir}`.quiet();
  await $`git -C ${dir} config user.email "{{EMAIL_fpywfr4i}}"`.quiet();
  await $`git -C ${dir} config user.name "LinkRouteTest"`.quiet();
  createdRepoPaths.push(dir);
  return dir;
}

async function createRepo(
  id: string,
  dir: string,
  name: string,
): Promise<void> {
  const now = nowIso();
  await db.insert(repositories).values({
    id,
    name,
    description: null,
    path: dir,
    defaultBranch: "main",
    createdAt: now,
    updatedAt: now,
  });
  createdResourceIds.push(id);
}

async function createTask(input: {
  id: string;
  repositoryId: string;
  sessionId?: string | null;
  status?: "TODO" | "InProgress" | "InReview" | "Done";
  updatedAt?: string;
}): Promise<void> {
  const now = nowIso();
  await db.insert(tasks).values({
    id: input.id,
    repositoryId: input.repositoryId,
    epicId: null,
    title: `任务 ${input.id}`,
    description: null,
    status: input.status ?? "TODO",
    executor: "ClaudeCode",
    branchName: `feature/${input.id}`,
    baseBranch: "main",
    worktreePath: null,
    sessionId: input.sessionId ?? null,
    createdAt: now,
    updatedAt: input.updatedAt ?? now,
    startedAt: null,
    completedAt: null,
  });
  createdResourceIds.push(input.id);
}

async function cleanupCreatedRows(): Promise<void> {
  if (createdSessionIds.length > 0) {
    await db
      .delete(externalSessionEvents)
      .where(inArray(externalSessionEvents.sessionId, createdSessionIds));
    await db
      .delete(externalSessionMessages)
      .where(inArray(externalSessionMessages.sessionId, createdSessionIds));
    await db
      .delete(externalSessions)
      .where(inArray(externalSessions.id, createdSessionIds));
  }
  if (createdResourceIds.length > 0) {
    await db.delete(tasks).where(inArray(tasks.id, createdResourceIds));
    await db
      .delete(repositories)
      .where(inArray(repositories.id, createdResourceIds));
  }
  createdSessionIds.length = 0;
  createdResourceIds.length = 0;
}

function removeTempRepos(): void {
  for (const dir of createdRepoPaths) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  createdRepoPaths.length = 0;
}

async function postLink(sessionId: string, taskId: string) {
  return externalSessionsApp.request(`/${sessionId}/link`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ taskId }),
  });
}

async function deleteLink(sessionId: string) {
  return externalSessionsApp.request(`/${sessionId}/link`, {
    method: "DELETE",
  });
}

async function sessionRow(sessionId: string) {
  const rows = await db
    .select({ linkedTaskId: externalSessions.linkedTaskId })
    .from(externalSessions)
    .where(eq(externalSessions.id, sessionId));
  return rows[0] ?? null;
}

beforeAll(() => {
  runMigrations();
});

beforeEach(async () => {
  await cleanupCreatedRows();
});

afterAll(async () => {
  await cleanupCreatedRows();
  removeTempRepos();
  try {
    unlinkSync(TEST_DB_PATH);
  } catch {
    // ignore
  }
});

// ---------------------------------------------------------------------------
// 1) POST /:id/link 往返与冲突
// ---------------------------------------------------------------------------

describe("T014 POST /v1/external-sessions/:id/link", () => {
  test("同仓库关联成功且幂等（200 × 2）", async () => {
    const repoDir = await newGitRepo("ok");
    await createRepo("repo-link-ok", repoDir, "LinkOk");
    await createTask({ id: "task-link-ok", repositoryId: "repo-link-ok" });
    const session = await newSession("route-ok-1", { cwd: repoDir });

    const first = await postLink(session.id, "task-link-ok");
    expect(first.status).toBe(200);
    const body = (await first.json()) as {
      sessionId: string;
      linkedTask: { id: string; linkOrigin: string };
    };
    expect(body.sessionId).toBe(session.id);
    expect(body.linkedTask.id).toBe("task-link-ok");
    expect(body.linkedTask.linkOrigin).toBe("manual");

    const second = await postLink(session.id, "task-link-ok");
    expect(second.status).toBe(200);
    expect(
      ((await second.json()) as { linkedTask: { id: string } }).linkedTask.id,
    ).toBe("task-link-ok");
  });

  test("400：body 非法（空 taskId / 缺失）", async () => {
    const session = await newSession("route-bad-1");
    const res = await externalSessionsApp.request(`/${session.id}/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: "" }),
    });
    expect(res.status).toBe(400);
    const data = (await res.json()) as { error: { code: string } };
    expect(data.error.code).toBe("BAD_REQUEST");

    const resNoBody = await externalSessionsApp.request(`/${session.id}/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not-json",
    });
    expect(resNoBody.status).toBe(400);
  });

  test("404：会话不存在（message 区分）", async () => {
    const res = await postLink("exs-does-not-exist", "task-any");
    expect(res.status).toBe(404);
    const data = (await res.json()) as { error: { message: string } };
    expect(data.error.message).toBe("External session not found");
  });

  test("404：任务不存在（message 区分）", async () => {
    const session = await newSession("route-404-1");
    const res = await postLink(session.id, "task-does-not-exist");
    expect(res.status).toBe(404);
    const data = (await res.json()) as { error: { message: string } };
    expect(data.error.message).toBe("Task not found");
  });

  test("409 ALREADY_LINKED：已关联其他任务，零写入", async () => {
    const repoDir = await newGitRepo("conflict");
    await createRepo("repo-link-conflict", repoDir, "LinkConflict");
    await createTask({ id: "task-link-a", repositoryId: "repo-link-conflict" });
    await createTask({ id: "task-link-b", repositoryId: "repo-link-conflict" });
    const session = await newSession("route-conflict-1", { cwd: repoDir });

    const first = await postLink(session.id, "task-link-a");
    expect(first.status).toBe(200);

    const second = await postLink(session.id, "task-link-b");
    expect(second.status).toBe(409);
    const data = (await second.json()) as {
      error: {
        code: string;
        details: { reason: string; existingTaskId: string };
      };
    };
    expect(data.error.code).toBe("CONFLICT");
    expect(data.error.details.reason).toBe("ALREADY_LINKED");
    expect(data.error.details.existingTaskId).toBe("task-link-a");

    // 零写入：仍指向 task-link-a
    expect((await sessionRow(session.id))?.linkedTaskId).toBe("task-link-a");
  });

  test("409 REPOSITORY_MISMATCH：跨仓库零写入，details 含两根路径", async () => {
    const sessionDir = await newGitRepo("session-side");
    const taskDir = await newGitRepo("task-side");
    await createRepo("repo-mismatch", taskDir, "MismatchRepo");
    await createTask({ id: "task-mismatch", repositoryId: "repo-mismatch" });
    const session = await newSession("route-mismatch-1", { cwd: sessionDir });

    const res = await postLink(session.id, "task-mismatch");
    expect(res.status).toBe(409);
    const data = (await res.json()) as {
      error: {
        code: string;
        details: { reason: string; sessionRoot: string; taskRoot: string };
      };
    };
    expect(data.error.code).toBe("CONFLICT");
    expect(data.error.details.reason).toBe("REPOSITORY_MISMATCH");
    expect(data.error.details.sessionRoot).toBeTruthy();
    expect(data.error.details.taskRoot).toBeTruthy();
    expect(data.error.details.sessionRoot).not.toBe(
      data.error.details.taskRoot,
    );

    // 零写入
    expect((await sessionRow(session.id))?.linkedTaskId).toBeNull();
  });

  test("unknown cwd（null）放行：不做仓库拒绝", async () => {
    await createRepo(
      "repo-unknown",
      join(tmpdir(), "unknown-path"),
      "UnknownRepo",
    );
    await createTask({ id: "task-unknown", repositoryId: "repo-unknown" });
    const session = await newSession("route-unknown-1", { cwd: null });

    const res = await postLink(session.id, "task-unknown");
    expect(res.status).toBe(200);
    expect((await sessionRow(session.id))?.linkedTaskId).toBe("task-unknown");
  });

  test("stale 会话与宿主交互会话均可关联", async () => {
    const repoDir = await newGitRepo("stale");
    await createRepo("repo-stale", repoDir, "StaleRepo");
    await createTask({ id: "task-stale", repositoryId: "repo-stale" });
    const staleSession = await newSession("route-stale-1", { cwd: repoDir });
    await liveSessionStore.markStale(staleSession.id, true);

    const staleRes = await postLink(staleSession.id, "task-stale");
    expect(staleRes.status).toBe(200);

    const hostSession = await newSession("route-host-1", {
      cwd: repoDir,
      normalizedState: "idle",
    });
    await db
      .update(externalSessions)
      .set({ isHostInteractive: 1 })
      .where(eq(externalSessions.id, hostSession.id));
    const hostRes = await postLink(hostSession.id, "task-stale");
    expect(hostRes.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// 2) DELETE /:id/link 幂等解除
// ---------------------------------------------------------------------------

describe("T014 DELETE /v1/external-sessions/:id/link", () => {
  test("解除成功 → 幂等 {unlinked:false} → 行保留", async () => {
    await createRepo("repo-unlink", join(tmpdir(), "unlink"), "UnlinkRepo");
    await createTask({ id: "task-unlink", repositoryId: "repo-unlink" });
    const session = await newSession("route-unlink-1");
    await liveSessionStore.linkTask(session.id, "task-unlink");

    const first = await deleteLink(session.id);
    expect(first.status).toBe(200);
    expect(((await first.json()) as { unlinked: boolean }).unlinked).toBe(true);
    expect((await sessionRow(session.id))?.linkedTaskId).toBeNull();

    const second = await deleteLink(session.id);
    expect(second.status).toBe(200);
    expect(((await second.json()) as { unlinked: boolean }).unlinked).toBe(
      false,
    );

    // 会话行不被删除
    const stillThere = await db
      .select({ id: externalSessions.id })
      .from(externalSessions)
      .where(eq(externalSessions.id, session.id));
    expect(stillThere).toHaveLength(1);
  });

  test("404：会话不存在", async () => {
    const res = await deleteLink("exs-does-not-exist");
    expect(res.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// 3) GET /:id 详情 linkedTask 三态
// ---------------------------------------------------------------------------

describe("T014 GET /v1/external-sessions/:id linkedTask", () => {
  test("manual：人工关联后详情返回 manual", async () => {
    await createRepo("repo-det", join(tmpdir(), "det"), "DetRepo");
    await createTask({ id: "task-det-manual", repositoryId: "repo-det" });
    const session = await newSession("route-det-1");
    await liveSessionStore.linkTask(session.id, "task-det-manual");

    const res = await externalSessionsApp.request(`/${session.id}`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      linkedTask: { id: string; linkOrigin: string } | null;
    };
    expect(data.linkedTask?.id).toBe("task-det-manual");
    expect(data.linkedTask?.linkOrigin).toBe("manual");
  });

  test("inferred：claude-code + externalSessionId === tasks.session_id", async () => {
    await createRepo("repo-inf", join(tmpdir(), "inf"), "InfRepo");
    await createTask({
      id: "task-det-inferred",
      repositoryId: "repo-inf",
      sessionId: "route-inf-uuid",
    });
    const session = await newSession("route-inf-uuid");

    const res = await externalSessionsApp.request(`/${session.id}`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      linkedTask: { id: string; linkOrigin: string } | null;
    };
    expect(data.linkedTask?.id).toBe("task-det-inferred");
    expect(data.linkedTask?.linkOrigin).toBe("inferred");
  });

  test("null：无人工关联且不满足推断", async () => {
    await createRepo("repo-null", join(tmpdir(), "nullrepo"), "NullRepo");
    const session = await newSession("route-null-1");

    const res = await externalSessionsApp.request(`/${session.id}`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as { linkedTask: null };
    expect(data.linkedTask).toBeNull();
  });

  test("null：悬空 linkedTaskId（任务已删）即使可推断也返回 null（§8.3）", async () => {
    await createRepo("repo-dangle", join(tmpdir(), "dangle"), "DangleRepo");
    // 能推断命中的任务：sessionId 与会话 externalSessionId 精确相等
    await createTask({
      id: "task-dangle-infer",
      repositoryId: "repo-dangle",
      sessionId: "route-dangle-uuid",
    });
    const session = await newSession("route-dangle-uuid");
    // 直接写悬空引用（模拟任务已被外部删除）
    await db
      .update(externalSessions)
      .set({ linkedTaskId: "task-gone-forever" })
      .where(eq(externalSessions.id, session.id));

    const res = await externalSessionsApp.request(`/${session.id}`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as { linkedTask: null };
    // §8.3：悬空弱引用不参与自动修复，不回退推断
    expect(data.linkedTask).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4) 删除清理：任务/仓库删除后零悬空
// ---------------------------------------------------------------------------

describe("T014 删除清理（SC-003）", () => {
  test("任务删除后 linked_task_id 悬空计数为 0", async () => {
    const repoDir = await newGitRepo("del-task");
    await createRepo("repo-del-task", repoDir, "DelTaskRepo");
    await createTask({ id: "task-del-me", repositoryId: "repo-del-task" });
    const session = await newSession("route-del-1", { cwd: repoDir });

    const linkRes = await postLink(session.id, "task-del-me");
    expect(linkRes.status).toBe(200);

    const delRes = await taskById.request("/task-del-me", { method: "DELETE" });
    expect(delRes.status).toBe(200);

    const dangling = await db
      .select({ count: sql<number>`count(*)`.as("count") })
      .from(externalSessions)
      .where(eq(externalSessions.linkedTaskId, "task-del-me"));
    expect(Number(dangling[0]?.count ?? 0)).toBe(0);

    // 会话行保留，linkedTaskId 已清空 → 详情回推断/ null，HTTP 200
    const row = await sessionRow(session.id);
    expect(row?.linkedTaskId).toBeNull();
    const detail = await externalSessionsApp.request(`/${session.id}`);
    expect(detail.status).toBe(200);
  });

  test("仓库删除后所有任务的悬空计数为 0", async () => {
    const repoDir = await newGitRepo("del-repo");
    await createRepo("repo-del-repo", repoDir, "DelRepo");
    await createTask({ id: "task-repo-a", repositoryId: "repo-del-repo" });
    await createTask({ id: "task-repo-b", repositoryId: "repo-del-repo" });
    const sessionA = await newSession("route-repo-a", { cwd: repoDir });
    const sessionB = await newSession("route-repo-b", { cwd: repoDir });

    expect((await postLink(sessionA.id, "task-repo-a")).status).toBe(200);
    expect((await postLink(sessionB.id, "task-repo-b")).status).toBe(200);

    const delRes = await repositoriesApp.request("/repo-del-repo", {
      method: "DELETE",
    });
    expect(delRes.status).toBe(200);

    const dangling = await db
      .select({ count: sql<number>`count(*)`.as("count") })
      .from(externalSessions)
      .where(
        inArray(externalSessions.linkedTaskId, ["task-repo-a", "task-repo-b"]),
      );
    expect(Number(dangling[0]?.count ?? 0)).toBe(0);

    // 两个会话行都保留
    const kept = await db
      .select({ id: externalSessions.id })
      .from(externalSessions)
      .where(inArray(externalSessions.id, [sessionA.id, sessionB.id]));
    expect(kept).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 5) includeSessions 门控与默认响应兼容
// ---------------------------------------------------------------------------

describe("T014 includeSessions 查询参数", () => {
  test("默认响应无 linkedSessions 键（001 基线兼容）", async () => {
    await createRepo("repo-inc", join(tmpdir(), "inc"), "IncRepo");
    await createTask({ id: "task-inc-1", repositoryId: "repo-inc" });
    const session = await newSession("route-inc-1");
    await liveSessionStore.linkTask(session.id, "task-inc-1");

    const res = await taskById.request("/task-inc-1");
    expect(res.status).toBe(200);
    const data = (await res.json()) as Record<string, unknown>;
    expect(data).not.toHaveProperty("linkedSessions");
    // 顶层遗留 sessionId 键仍在（既有行为不变）
    expect(data).toHaveProperty("sessionId");
  });

  test("includeSessions=1 与 true 等价；false / yes 不附加", async () => {
    await createRepo("repo-inc2", join(tmpdir(), "inc2"), "IncRepo2");
    await createTask({ id: "task-inc-2", repositoryId: "repo-inc2" });
    const session = await newSession("route-inc-2");
    await liveSessionStore.linkTask(session.id, "task-inc-2");

    const asOne = await taskById.request("/task-inc-2?includeSessions=1");
    expect(asOne.status).toBe(200);
    const one = (await asOne.json()) as {
      linkedSessions?: Array<{ id: string; linkOrigin: string }>;
    };
    expect(one.linkedSessions).toHaveLength(1);
    expect(one.linkedSessions?.[0].id).toBe(session.id);
    expect(one.linkedSessions?.[0].linkOrigin).toBe("manual");

    const asTrue = await taskById.request("/task-inc-2?includeSessions=true");
    const truthy = (await asTrue.json()) as {
      linkedSessions?: Array<{ id: string }>;
    };
    expect(truthy.linkedSessions).toHaveLength(1);

    const asFalse = await taskById.request("/task-inc-2?includeSessions=false");
    expect(await asFalse.json()).not.toHaveProperty("linkedSessions");

    const asYes = await taskById.request("/task-inc-2?includeSessions=yes");
    expect(await asYes.json()).not.toHaveProperty("linkedSessions");
  });

  test("GET /v1/tasks 列表同样受门控", async () => {
    await createRepo("repo-list", join(tmpdir(), "list"), "ListRepo");
    await createTask({ id: "task-list-1", repositoryId: "repo-list" });
    const session = await newSession("route-list-1");
    await liveSessionStore.linkTask(session.id, "task-list-1");

    const plain = await taskById.request("/");
    expect(plain.status).toBe(200);
    const plainList = (await plain.json()) as Record<string, unknown>[];
    const plainTask = plainList.find((t) => t.id === "task-list-1");
    expect(plainTask).toBeDefined();
    expect(plainTask).not.toHaveProperty("linkedSessions");

    const enriched = await taskById.request("/?includeSessions=true");
    const enrichedList = (await enriched.json()) as Array<
      Record<string, unknown> & {
        linkedSessions?: Array<{ id: string }>;
      }
    >;
    const enrichedTask = enrichedList.find((t) => t.id === "task-list-1");
    expect(enrichedTask?.linkedSessions).toHaveLength(1);
    expect(enrichedTask?.linkedSessions?.[0].id).toBe(session.id);
  });
});
