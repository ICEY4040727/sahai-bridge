/**
 * T009 服务层基础测试（services/session-links.ts）。
 *
 * 覆盖：
 * - 条件 UPDATE 竞态（同任务幂等 / 异任务 ALREADY_LINKED affected 精确）；
 * - upsert 保留 linkedTaskId（发现循环不冲掉弱引用）；
 * - listLinkedSessionsForTaskIds：人工优先 / 推断精确性 / stale 排序 / 同 id 去重 / mock 门控；
 * - ≤2 查询预算（对 store 两查询方法做计数 spy，不 mock 行为）；
 * - getLinkedTaskForSession：manual 优先、悬空即 null（§8.3 不回退）、多任务取 updatedAt 最新、mock 门控；
 * - resolveRepositoryMatch 三态（真实临时 git 仓库）+ link/unlink 用例（mismatch 零写入、unknown 放行、幂等解除）；
 * - toLinkedSessionSummary 九字段白名单。
 *
 * 清理纪律：只删本文件创建的行（id 前缀作用域），beforeEach 保证可重复运行；
 * 临时 git 仓库只建在 tmpdir 内，afterAll 兜底 rmSync。
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { eq, inArray } from "drizzle-orm";
import type { Capability, ExternalSession } from "../../../../shared/index.js";
import { db, runMigrations } from "../../db/client";
import {
  externalSessionEvents,
  externalSessionMessages,
  externalSessions,
  repositories,
  tasks,
} from "../../db/schema";
import {
  getLinkedTaskForSession,
  linkSessionToTask,
  listLinkedSessionsForTaskIds,
  resolveRepositoryMatch,
  toLinkedSessionSummary,
  unlinkSessionFromTask,
} from "../../services/session-links";
import { getTasksByRepositoryId } from "../../services/task";
import type { DiscoveredSession } from "../adapters/types";
import { liveSessionStore } from "../store";

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

const createdSessionIds: string[] = [];
const createdResourceIds: string[] = []; // repositories + tasks 的自建 id
const createdRepoPaths: string[] = []; // 临时 git 目录
const SAVED_MOCK = process.env.SAHAI_ENABLE_MOCK_SOURCE;

function nowIso(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function discovered(
  source: string,
  externalId: string,
  overrides: Partial<DiscoveredSession> = {},
): DiscoveredSession {
  return {
    source,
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

function capabilities(): Capability[] {
  return [
    { action: "message", state: "unknown", fallback: false },
    { action: "abort", state: "unknown", fallback: false },
  ];
}

async function newSession(
  source: string,
  externalId: string,
  overrides: Partial<DiscoveredSession> = {},
): Promise<ExternalSession> {
  const created = await liveSessionStore.upsert(
    discovered(source, externalId, overrides),
    capabilities(),
  );
  createdSessionIds.push(created.id);
  return created;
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
  createdRepoPaths.push(dir);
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

function taskSummary(
  id: string,
  repositoryId: string,
  repositoryName: string,
  status: "TODO" | "InProgress" | "InReview" | "Done" = "TODO",
) {
  return {
    id,
    title: `任务 ${id}`,
    status,
    repositoryId,
    repositoryName,
  };
}

async function newGitRepo(name: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), `slink-repo-${name}-`));
  await $`git init ${dir}`.quiet();
  await $`git -C ${dir} config user.email "{{EMAIL_fpywfr4i}}"`.quiet();
  await $`git -C ${dir} config user.name "SlinkTest"`.quiet();
  createdRepoPaths.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// Cleanup（id 作用域、可重复运行）
// ---------------------------------------------------------------------------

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
    // tasks 先于 repositories（无 FK 但顺序友好）；epics 不影响本测试
    await db.delete(tasks).where(inArray(tasks.id, createdResourceIds));
    await db
      .delete(repositories)
      .where(inArray(repositories.id, createdResourceIds));
  }
  createdSessionIds.length = 0;
  createdResourceIds.length = 0;
}

function restoreStreamEnv(): void {
  if (SAVED_MOCK === undefined) {
    delete process.env.SAHAI_ENABLE_MOCK_SOURCE;
  } else {
    process.env.SAHAI_ENABLE_MOCK_SOURCE = SAVED_MOCK;
  }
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

beforeAll(() => {
  runMigrations();
});

beforeEach(async () => {
  await cleanupCreatedRows();
});

afterEach(() => {
  restoreStreamEnv();
});

afterAll(async () => {
  await cleanupCreatedRows();
  removeTempRepos();
});

// ---------------------------------------------------------------------------
// 1) 条件 UPDATE 竞态 / upsert 保留弱引用
// ---------------------------------------------------------------------------

describe("T009 store 弱引用语义", () => {
  test("条件 UPDATE：同任务幂等、异任务 conflict（affected 精确）", async () => {
    const session = await newSession("slink-race", "race-1");
    await createRepo("repo-race", join(tmpdir(), "race"), "RaceRepo");
    await createTask({ id: "task-race-a", repositoryId: "repo-race" });
    await createTask({ id: "task-race-b", repositoryId: "repo-race" });

    const first = await liveSessionStore.linkTask(session.id, "task-race-a");
    expect(first.affected).toBe(1);
    expect(first.row?.linkedTaskId).toBe("task-race-a");

    const idem = await liveSessionStore.linkTask(session.id, "task-race-a");
    expect(idem.affected).toBe(1);
    expect(idem.row?.linkedTaskId).toBe("task-race-a");

    const conflict = await liveSessionStore.linkTask(session.id, "task-race-b");
    expect(conflict.affected).toBe(0);
    expect(conflict.row?.linkedTaskId).toBe("task-race-a");
  });

  test("upsert 保留 linkedTaskId（发现循环不冲掉弱引用）", async () => {
    const session = await newSession("slink-upkeep", "upkeep-1");
    await createRepo("repo-upkeep", join(tmpdir(), "upkeep"), "Upkeep");
    await createTask({ id: "task-upkeep-1", repositoryId: "repo-upkeep" });

    await liveSessionStore.linkTask(session.id, "task-upkeep-1");
    const reDiscovered = await newSession("slink-upkeep", "upkeep-1");
    expect(reDiscovered.id).toBe(session.id);
    expect(reDiscovered.linkedTaskId).toBe("task-upkeep-1");
  });
});

// ---------------------------------------------------------------------------
// 2) listLinkedSessionsForTaskIds：查询计数 / 人工优先 / 推断 / 排序 / mock 门控
// ---------------------------------------------------------------------------

describe("T009 listLinkedSessionsForTaskIds", () => {
  const origManual = liveSessionStore.listByLinkedTaskIds;
  const origInferred = liveSessionStore.listByExternalSessionIds;
  let manualCalls = 0;
  let inferredCalls = 0;

  beforeAll(() => {
    // 计数 spy：只数次数，转发到原实现（不改变行为）
    liveSessionStore.listByLinkedTaskIds = async (taskIds, opts) => {
      manualCalls++;
      return origManual(taskIds, opts);
    };
    liveSessionStore.listByExternalSessionIds = async (source, ids, opts) => {
      inferredCalls++;
      return origInferred(source, ids, opts);
    };
  });

  afterAll(() => {
    liveSessionStore.listByLinkedTaskIds = origManual;
    liveSessionStore.listByExternalSessionIds = origInferred;
  });

  beforeEach(() => {
    manualCalls = 0;
    inferredCalls = 0;
  });

  test("空任务 → 0 次查询", async () => {
    const result = await listLinkedSessionsForTaskIds([]);
    expect(manualCalls).toBe(0);
    expect(inferredCalls).toBe(0);
    expect(Object.keys(result)).toHaveLength(0);
  });

  test("精确推断：external_session_id 匹配任务 sessionId → 每任务一个推断摘要", async () => {
    const z = await newSession("claude-code", "zid", {});
    await createRepo("inf-repo", join(tmpdir(), "inf"), "Inf");
    await createTask({
      id: "inf-a",
      repositoryId: "inf-repo",
      sessionId: "zid",
    });
    await createTask({
      id: "inf-b",
      repositoryId: "inf-repo",
      sessionId: "zid",
    });
    // 干扰：同 dedupeKey 但不同源、不同 externalId → 不得被推断进来
    await newSession("slink-else", "zid", {});

    const result = await listLinkedSessionsForTaskIds([
      { id: "inf-a", sessionId: "zid" },
      { id: "inf-b", sessionId: "zid" },
    ]);
    for (const taskId of ["inf-a", "inf-b"]) {
      const list = result[taskId] ?? [];
      expect(list).toHaveLength(1);
      expect(list[0].id).toBe(z.id);
      expect(list[0].linkOrigin).toBe("inferred");
    }
    expect(manualCalls).toBe(1);
    expect(inferredCalls).toBe(1);
  });

  test("人工优先于推断；同一持有会话被人工关联后不再被推断到其他任务（全局优先）", async () => {
    const x = await newSession("claude-code", "shared", {});
    await createRepo("prio-repo", join(tmpdir(), "prio"), "Prio");
    await createTask({ id: "prio-p1", repositoryId: "prio-repo" });
    await createTask({
      id: "prio-p2",
      repositoryId: "prio-repo",
      sessionId: "shared",
    });
    await liveSessionStore.linkTask(x.id, "prio-p1");

    const result = await listLinkedSessionsForTaskIds([
      { id: "prio-p1", sessionId: null },
      { id: "prio-p2", sessionId: "shared" },
    ]);
    const p1 = result["prio-p1"] ?? [];
    const p2 = result["prio-p2"] ?? [];
    expect(p1).toHaveLength(1);
    expect(p1[0].id).toBe(x.id);
    expect(p1[0].linkOrigin).toBe("manual");
    expect(p2).toHaveLength(0);
  });

  test("人工关联到查询子集之外的任务 → 该会话不参与推断（全局优先，零额外查询）", async () => {
    const s = await newSession("claude-code", "subset-shared", {});
    await createRepo("subset-repo", join(tmpdir(), "subset"), "Subset");
    await createTask({ id: "subset-manual", repositoryId: "subset-repo" });
    await createTask({
      id: "subset-target",
      repositoryId: "subset-repo",
      sessionId: "subset-shared",
    });
    await liveSessionStore.linkTask(s.id, "subset-manual");

    // 查询子集只含 target：若按"子集内人工 id"排除，会误把 s 推断到 target
    const result = await listLinkedSessionsForTaskIds([
      { id: "subset-target", sessionId: "subset-shared" },
    ]);
    expect(result["subset-target"]).toHaveLength(0);
    expect(manualCalls).toBe(1);
    expect(inferredCalls).toBe(1);
  });

  test("推断包含 stale 会话（与人工侧一致，详情/看板不漂移）", async () => {
    const staleInferred = await newSession("claude-code", "stale-inf", {
      lastSeenAt: nowIso(-222),
    });
    await liveSessionStore.markStale(staleInferred.id, true);
    await createRepo("stale-inf-repo", join(tmpdir(), "stale-inf"), "StaleInf");
    await createTask({
      id: "stale-inf-task",
      repositoryId: "stale-inf-repo",
      sessionId: "stale-inf",
    });

    const result = await listLinkedSessionsForTaskIds([
      { id: "stale-inf-task", sessionId: "stale-inf" },
    ]);
    const list = result["stale-inf-task"] ?? [];
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe(staleInferred.id);
    expect(list[0].isStale).toBe(true);
    expect(list[0].linkOrigin).toBe("inferred");
  });

  test("排序：manual(isStale=false) 在前，stale 在尾；无 sessionId 只发 1 次查询", async () => {
    const fresh = await newSession("claude-code", "man-fresh", {
      lastSeenAt: nowIso(),
    });
    const stale = await newSession("slink-sort", "man-stale", {
      lastSeenAt: nowIso(-111),
    });
    await liveSessionStore.markStale(stale.id, true);
    await createRepo("sort-repo", join(tmpdir(), "sort"), "Sort");
    await createTask({ id: "sort-a", repositoryId: "sort-repo" });
    await liveSessionStore.linkTask(fresh.id, "sort-a");
    await liveSessionStore.linkTask(stale.id, "sort-a");

    const result = await listLinkedSessionsForTaskIds([
      { id: "sort-a", sessionId: null },
    ]);
    const list = result["sort-a"] ?? [];
    expect(list.map((s) => s.id)).toEqual([fresh.id, stale.id]);
    expect(list.every((s) => s.linkOrigin === "manual")).toBe(true);
    expect(manualCalls).toBe(1);
    expect(inferredCalls).toBe(0);
  });

  test("mock 门控：关闭时过滤 mock 摘要", async () => {
    const real = await newSession("claude-code", "mock-real", {});
    const mock = await newSession("mock", "mock-only", {});
    await createRepo("mock-repo", join(tmpdir(), "mock"), "Mock");
    await createTask({ id: "mock-task", repositoryId: "mock-repo" });
    await liveSessionStore.linkTask(real.id, "mock-task");
    await liveSessionStore.linkTask(mock.id, "mock-task");

    process.env.SAHAI_ENABLE_MOCK_SOURCE = "0";
    const off = await listLinkedSessionsForTaskIds([
      { id: "mock-task", sessionId: null },
    ]);
    const offIds = (off["mock-task"] ?? []).map((s) => s.id);
    expect(offIds).toContain(real.id);
    expect(offIds).not.toContain(mock.id);

    process.env.SAHAI_ENABLE_MOCK_SOURCE = "1";
    const on = await listLinkedSessionsForTaskIds([
      { id: "mock-task", sessionId: null },
    ]);
    const onIds = (on["mock-task"] ?? []).map((s) => s.id);
    expect(onIds).toContain(real.id);
    expect(onIds).toContain(mock.id);
  });
});

// ---------------------------------------------------------------------------
// 3) getLinkedTaskForSession
// ---------------------------------------------------------------------------

describe("T009 getLinkedTaskForSession", () => {
  test("推断命中；manual 优先；悬空 linkedTaskId → null（不回退推断）；无则 null", async () => {
    await createRepo("linked-repo", join(tmpdir(), "linked"), "Linked");
    await createTask({
      id: "linked-infer",
      repositoryId: "linked-repo",
      sessionId: "linked-infer-id",
    });

    const inferSession = await newSession("claude-code", "linked-infer-id", {});
    const inferred = await getLinkedTaskForSession(inferSession);
    expect(inferred?.id).toBe("linked-infer");
    expect(inferred?.linkOrigin).toBe("inferred");

    // manual 优先：手动绑到另一真实任务 → 重新取当前行（get 后的最新 linkedTaskId）
    await createTask({
      id: "linked-infer2",
      repositoryId: "linked-repo",
      sessionId: null,
    });
    await liveSessionStore.linkTask(inferSession.id, "linked-infer2");
    const afterLink = (await liveSessionStore.get(inferSession.id))!;
    expect(afterLink.linkedTaskId).toBe("linked-infer2");
    const manualResult = await getLinkedTaskForSession(afterLink);
    expect(manualResult?.id).toBe("linked-infer2");
    expect(manualResult?.linkOrigin).toBe("manual");

    // 悬空 linkedTaskId（任务已删，无匹配 task 行）→ §8.3：null，绝不回退推断
    // 即使该会话的 externalSessionId 能找到推断任务（linked-infer），也必须为 null
    await db
      .update(externalSessions)
      .set({ linkedTaskId: "ghost-deleted-task" })
      .where(eq(externalSessions.id, inferSession.id));
    const dangling = await getLinkedTaskForSession(
      (await liveSessionStore.get(inferSession.id))!,
    );
    expect(dangling).toBeNull();

    // 悬空 + 无推断依据（无匹配任务）→ null
    const none = await newSession("claude-code", "linked-none-id", {});
    await db
      .update(externalSessions)
      .set({ linkedTaskId: "ghost-deleted-task" })
      .where(eq(externalSessions.id, none.id));
    expect(
      await getLinkedTaskForSession((await liveSessionStore.get(none.id))!),
    ).toBeNull();
  });

  test("同一 external_session_id 命中多个任务 → 取 updatedAt 最新", async () => {
    await createRepo("multi-repo", join(tmpdir(), "multi"), "Multi");
    await createTask({
      id: "multi-old",
      repositoryId: "multi-repo",
      sessionId: "multi-shared",
      updatedAt: nowIso(-5000),
    });
    await createTask({
      id: "multi-new",
      repositoryId: "multi-repo",
      sessionId: "multi-shared",
      updatedAt: nowIso(),
    });
    const session = await newSession("claude-code", "multi-shared", {});
    const result = await getLinkedTaskForSession(session);
    expect(result?.id).toBe("multi-new");
  });

  test("mock 门控：source=mock 未启用 → null；启用 → manual", async () => {
    const mock = await newSession("mock", "mock-linked", {});
    await createRepo("mkl-repo", join(tmpdir(), "mkl"), "Mkl");
    await createTask({ id: "mkl-task", repositoryId: "mkl-repo" });
    await liveSessionStore.linkTask(mock.id, "mkl-task");

    process.env.SAHAI_ENABLE_MOCK_SOURCE = "0";
    expect(
      await getLinkedTaskForSession((await liveSessionStore.get(mock.id))!),
    ).toBeNull();

    process.env.SAHAI_ENABLE_MOCK_SOURCE = "1";
    const enabled = await getLinkedTaskForSession(
      (await liveSessionStore.get(mock.id))!,
    );
    expect(enabled?.id).toBe("mkl-task");
    expect(enabled?.linkOrigin).toBe("manual");
  });
});

// ---------------------------------------------------------------------------
// 4) resolveRepositoryMatch 三态 / link-unlink / 白名单
// ---------------------------------------------------------------------------

describe("T009 仓库一致性三态 + link/unlink + 白名单", () => {
  test("resolveRepositoryMatch：match / mismatch / unknown", async () => {
    const repoA = await newGitRepo("a");
    const repoB = await newGitRepo("b");
    expect(await resolveRepositoryMatch(repoA, repoA)).toBe("match");
    expect(await resolveRepositoryMatch(repoA, repoB)).toBe("mismatch");
    expect(await resolveRepositoryMatch(null, repoA)).toBe("unknown");
    expect(
      await resolveRepositoryMatch(join(tmpdir(), "no-such-live-dir"), repoA),
    ).toBe("unknown");
  });

  test("linkSessionToTask：match → ok；mismatch → 零写入；already → ALREADY_LINKED", async () => {
    const repoA = await newGitRepo("match");
    const repoB = await newGitRepo("other");
    // 注意：newGitRepo 只 push 到 createdRepoPaths；repos 记录用 createRepo
    await createRepo("repo-match", repoA, "MatchRepo");
    await createRepo("repo-other", repoB, "OtherRepo");
    await createTask({ id: "link-task", repositoryId: "repo-match" });
    await createTask({ id: "link-task2", repositoryId: "repo-match" });
    await createTask({ id: "link-other-task", repositoryId: "repo-other" });

    const sessionInA = await newSession("claude-code", "link-a", {
      cwd: repoA,
    });
    const summaryA = taskSummary("link-task", "repo-match", "MatchRepo");

    // match → ok；manual
    const okResult = await linkSessionToTask(sessionInA, summaryA, repoA);
    expect(okResult.ok).toBe(true);
    if (okResult.ok) {
      expect(okResult.linkedTask.linkOrigin).toBe("manual");
      expect(okResult.linkedTask.id).toBe("link-task");
    }
    // 同任务幂等
    const idem = await linkSessionToTask(sessionInA, summaryA, repoA);
    expect(idem.ok).toBe(true);
    // 已关联其他任务 → ALREADY_LINKED（附 existingTaskId）
    const summaryA2 = taskSummary("link-task2", "repo-match", "MatchRepo");
    const already = await linkSessionToTask(sessionInA, summaryA2, repoA);
    expect(already.ok).toBe(false);
    if (!already.ok && already.error.reason === "ALREADY_LINKED") {
      expect(already.error.existingTaskId).toBe("link-task");
    }

    // mismatch → REPOSITORY_MISMATCH，zero-write
    const sessionM = await newSession("claude-code", "link-m", { cwd: repoA });
    const summaryOther = taskSummary(
      "link-other-task",
      "repo-other",
      "OtherRepo",
    );
    const mismatch = await linkSessionToTask(sessionM, summaryOther, repoB);
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.error.reason).toBe("REPOSITORY_MISMATCH");
    }
    const after = await liveSessionStore.get(sessionM.id);
    expect(after?.linkedTaskId).toBeNull();
  });

  test("linkSessionToTask：事务内复核 → TASK_NOT_FOUND；会话行已删 → SESSION_NOT_FOUND", async () => {
    const repo = await newGitRepo("race-del");
    await createRepo("repo-race-del", repo, "RaceDel");
    const session = await newSession("claude-code", "race-del", { cwd: repo });

    // 任务不存在（等价于路由预检通过后、事务前被删除）
    const missingTask = await linkSessionToTask(
      session,
      taskSummary("ghost-task", "repo-race-del", "RaceDel"),
      repo,
    );
    expect(missingTask.ok).toBe(false);
    if (!missingTask.ok) {
      expect(missingTask.error.reason).toBe("TASK_NOT_FOUND");
    }
    // 零写入
    expect((await liveSessionStore.get(session.id))?.linkedTaskId).toBeNull();

    // 会话行不存在（等价于路由预检后被删除）→ 事务内读回 null
    await createTask({ id: "race-del-task", repositoryId: "repo-race-del" });
    const missingSession: ExternalSession = {
      ...session,
      id: "exs_missing_race_del",
    };
    const sessionGone = await linkSessionToTask(
      missingSession,
      taskSummary("race-del-task", "repo-race-del", "RaceDel"),
      repo,
    );
    expect(sessionGone.ok).toBe(false);
    if (!sessionGone.ok) {
      expect(sessionGone.error.reason).toBe("SESSION_NOT_FOUND");
    }
  });

  test("cwd 非 git（unknown）放行；unlink 幂等且不删行", async () => {
    await createRepo("unk-repo", join(tmpdir(), "unk"), "UnkRepo");
    await createTask({ id: "unk-task", repositoryId: "unk-repo" });

    const session = await newSession("claude-code", "unk-cwd", {
      cwd: join(tmpdir(), "definitely-missing-slk"),
    });
    const summary = taskSummary("unk-task", "unk-repo", "UnkRepo");
    const outcome = await linkSessionToTask(
      session,
      summary,
      join(tmpdir(), "unk"),
    );
    expect(outcome.ok).toBe(true);

    const first = await unlinkSessionFromTask(session);
    expect(first.unlinked).toBe(true);
    const second = await unlinkSessionFromTask(session);
    expect(second.unlinked).toBe(false);

    const after = await liveSessionStore.get(session.id);
    expect(after).not.toBeNull();
    expect(after?.linkedTaskId).toBeNull();
  });

  test("T031 每次关联尝试恰好一条 repositoryMatch 三态日志，无路径泄露", async () => {
    const repoA = await newGitRepo("log-a");
    const repoB = await newGitRepo("log-b");
    await createRepo("log-repo-a", repoA, "LogRepoA");
    await createRepo("log-repo-b", repoB, "LogRepoB");
    await createTask({ id: "log-task-a", repositoryId: "log-repo-a" });
    await createTask({ id: "log-task-b", repositoryId: "log-repo-b" });

    // 计数 spy：只捕获 console.log 文本，转发到原实现（不改变行为）
    const originalLog = console.log;
    const captured: string[] = [];
    console.log = (...args: unknown[]) => {
      captured.push(args.map((a) => String(a)).join(" "));
    };

    try {
      // match：会话 cwd 与任务仓库同根
      const sMatch = await newSession("claude-code", "log-match", {
        cwd: repoA,
      });
      const rMatch = await linkSessionToTask(
        sMatch,
        taskSummary("log-task-a", "log-repo-a", "LogRepoA"),
        repoA,
      );
      expect(rMatch.ok).toBe(true);

      // mismatch：会话 cwd 与任务仓库异根 → 零写入
      const sMismatch = await newSession("claude-code", "log-mismatch", {
        cwd: repoA,
      });
      const rMismatch = await linkSessionToTask(
        sMismatch,
        taskSummary("log-task-b", "log-repo-b", "LogRepoB"),
        repoB,
      );
      expect(rMismatch.ok).toBe(false);

      // unknown：cwd 不存在 → GitError → unknown 分支放行
      const sUnknown = await newSession("claude-code", "log-unknown", {
        cwd: join(tmpdir(), "definitely-missing-slk-log"),
      });
      const rUnknown = await linkSessionToTask(
        sUnknown,
        taskSummary("log-task-a", "log-repo-a", "LogRepoA"),
        repoA,
      );
      expect(rUnknown.ok).toBe(true);
    } finally {
      console.log = originalLog;
    }

    // 每次关联尝试恰好一条日志（match / mismatch / unknown 各一）
    expect(captured).toHaveLength(3);
    const [matchLog, mismatchLog, unknownLog] = captured;
    expect(matchLog).toContain("repositoryMatch=match");
    expect(mismatchLog).toContain("repositoryMatch=mismatch");
    expect(unknownLog).toContain("repositoryMatch=unknown");

    // 无路径泄露：不得出现任何仓库根 / cwd / sessionRoot / taskRoot
    for (const log of captured) {
      for (const token of [repoA, repoB, "sessionRoot", "taskRoot", "cwd"]) {
        expect(log).not.toContain(token);
      }
    }
  });

  test("toLinkedSessionSummary 白名单九字段（拒绝敏感字段）", async () => {
    const session = await newSession("claude-code", "wl-1", {
      cwd: "/secret/work",
      endpoint: "http://127.0.0.1:9",
      pid: 999,
    });
    const summary = toLinkedSessionSummary(session, "inferred");
    expect(Object.keys(summary).sort()).toEqual([
      "externalSessionId",
      "id",
      "isHostInteractive",
      "isStale",
      "lastSeenAt",
      "linkOrigin",
      "normalizedState",
      "source",
      "title",
    ]);
    expect(summary.linkOrigin).toBe("inferred");
  });
});

// ---------------------------------------------------------------------------
// 4) T020 载荷递归白名单 + 固定排序 + 推断源门控
// ---------------------------------------------------------------------------

describe("T020 任务载荷递归键扫描与排序", () => {
  /** LinkedSessionSummary 九字段白名单（contracts §9） */
  const SUMMARY_KEYS = new Set([
    "id",
    "source",
    "externalSessionId",
    "title",
    "normalizedState",
    "isStale",
    "isHostInteractive",
    "lastSeenAt",
    "linkOrigin",
  ]);

  /** 递归收集对象键（数组展开；Date/原始值跳过） */
  function collectKeys(
    value: unknown,
    acc: Set<string> = new Set(),
  ): Set<string> {
    if (Array.isArray(value)) {
      for (const item of value) {
        collectKeys(item, acc);
      }
      return acc;
    }
    if (value && typeof value === "object" && !(value instanceof Date)) {
      for (const [key, child] of Object.entries(value)) {
        acc.add(key);
        collectKeys(child, acc);
      }
    }
    return acc;
  }

  test("includeSessions 载荷递归扫描：linkedSessions 无敏感键；顶层 sessionId 为已知例外", async () => {
    const _session = await newSession("claude-code", "scan-x", {
      cwd: "D:/secret/repo",
      endpoint: "http://127.0.0.1:9",
      pid: 4242,
    });
    await createRepo("scan-repo", join(tmpdir(), "scan"), "Scan");
    await createTask({
      id: "scan-task",
      repositoryId: "scan-repo",
      sessionId: "scan-x",
    });

    const map = await listLinkedSessionsForTaskIds([
      { id: "scan-task", sessionId: "scan-x" },
    ]);
    // 模拟 attachLinkedSessions 的任务载荷形状
    const payload = {
      id: "scan-task",
      repositoryId: "scan-repo",
      title: "scan",
      status: "TODO",
      sessionId: "scan-x", // 顶层遗留 sessionId（已知例外）
      linkedSessions: map["scan-task"] ?? [],
    };

    // 1) linkedSessions 内（含嵌套）不得出现任何敏感键 / sessionId
    const linkedKeys = collectKeys(payload.linkedSessions);
    for (const banned of [
      "sessionId",
      "cwd",
      "endpoint",
      "pid",
      "capabilities",
      "raw",
      "transcript",
      "lastHeartbeat",
      "capabilityNotes",
      "sourceStatus",
      "readChannelState",
      "controlAuthState",
      "transcriptMode",
      "storeTranscript",
      "dedupeKey",
      "isolationVerified",
    ]) {
      expect(linkedKeys.has(banned)).toBe(false);
    }
    for (const key of linkedKeys) {
      expect(SUMMARY_KEYS.has(key)).toBe(true);
    }

    // 2) 整个载荷递归：cwd/endpoint/pid 等不得出现；sessionId 只允许顶层
    const allKeys = collectKeys(payload);
    expect(allKeys.has("cwd")).toBe(false);
    expect(allKeys.has("endpoint")).toBe(false);
    expect(allKeys.has("pid")).toBe(false);
    expect(allKeys.has("capabilities")).toBe(false);
    // 真正剥掉顶层 sessionId 键后再扫描（undefined 值仍会被 Object.entries 枚举）
    const { sessionId: _top, ...withoutTopSessionId } = payload;
    const nestedKeys = collectKeys(withoutTopSessionId);
    expect(nestedKeys.has("sessionId")).toBe(false);
  });

  test("T032 SC-005：100 条关联的 includeSessions 响应 < 64KB，仅摘要层截断 title", async () => {
    // 最坏情况：每条会话标题 300 个 CJK 字符（UTF-8 每字 3B，约 900B/条）。
    // 不截断时 100 条摘要约 90KB，必然突破 64KB；摘要层截断到 100 字符后
    // 每条约 490B，100 条约 49KB，留有余量。
    const LONG_TITLE = "长标题".repeat(100);
    await createRepo("size-repo", join(tmpdir(), "size"), "Size");
    await createTask({ id: "t-size-100", repositoryId: "size-repo" });

    const sessions: ExternalSession[] = [];
    for (let i = 0; i < 100; i++) {
      const session = await newSession("claude-code", `size-${i}`, {
        title: LONG_TITLE,
      });
      sessions.push(session);
      await liveSessionStore.linkTask(session.id, "t-size-100");
    }

    // 与路由一致：GET /v1/repositories/:id/tasks?includeSessions=true → c.json(result.data)
    const result = await getTasksByRepositoryId("size-repo", {
      includeSessions: true,
    });
    expect(result.data).toBeDefined();
    const payload = result.data ?? [];
    expect(payload).toHaveLength(1);
    expect(payload[0]?.id).toBe("t-size-100");
    expect(payload[0]?.linkedSessions).toHaveLength(100);

    const bytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
    expect(bytes).toBeLessThan(64 * 1024);

    // 摘要层截断：title ≤ 100 字符（99 字符 + 省略号），九字段白名单不变
    for (const summary of payload[0]?.linkedSessions ?? []) {
      expect(summary.title?.length ?? 0).toBeLessThanOrEqual(100);
      expect(summary.title?.endsWith("…")).toBe(true);
      expect(Object.keys(summary).sort()).toEqual([...SUMMARY_KEYS].sort());
    }

    // 源数据未改：库中会话标题仍是原始长标题（截断只发生在摘要载荷层）
    const firstSession = sessions[0];
    const stored = firstSession
      ? await liveSessionStore.get(firstSession.id)
      : null;
    expect(stored?.title).toBe(LONG_TITLE);
  });

  test("推断仅 claude-code + 完全相等 ID；他源同 UUID 不进摘要", async () => {
    await newSession("claude-code", "only-cc", {});
    await newSession("codex", "only-cc", {});
    await newSession("claude-code", "only-cc-suffix", {});
    await createRepo("cc-repo", join(tmpdir(), "cc"), "CC");
    await createTask({
      id: "cc-task",
      repositoryId: "cc-repo",
      sessionId: "only-cc",
    });

    const result = await listLinkedSessionsForTaskIds([
      { id: "cc-task", sessionId: "only-cc" },
    ]);
    const list = result["cc-task"] ?? [];
    expect(list).toHaveLength(1);
    expect(list[0].source).toBe("claude-code");
    expect(list[0].externalSessionId).toBe("only-cc");
    expect(list[0].linkOrigin).toBe("inferred");
  });

  test("固定排序不变量：manual 全先于 inferred；stale 殿后；同刻 id 升序", async () => {
    const tieAt = nowIso(-400);
    const mLate = await newSession("claude-code", "ord-late", {
      lastSeenAt: nowIso(-100),
    });
    const mEarly = await newSession("codex", "ord-early", {
      lastSeenAt: nowIso(-900),
    });
    const mStale = await newSession("gemini", "ord-stale", {
      lastSeenAt: nowIso(-50),
    });
    await liveSessionStore.markStale(mStale.id, true);
    // 同刻同 origin → id 升序
    const idB = await newSession("claude-code", "ord-tie-b", {
      lastSeenAt: tieAt,
    });
    const idA = await newSession("codex", "ord-tie-a", { lastSeenAt: tieAt });
    const inferred = await newSession("claude-code", "ord-inf", {
      lastSeenAt: nowIso(-10),
    });

    await createRepo("ord-repo", join(tmpdir(), "ord"), "Ord");
    await createTask({
      id: "ord-task",
      repositoryId: "ord-repo",
      sessionId: "ord-inf",
    });
    for (const session of [mLate, mEarly, mStale, idB, idA]) {
      await liveSessionStore.linkTask(session.id, "ord-task");
    }

    const result = await listLinkedSessionsForTaskIds([
      { id: "ord-task", sessionId: "ord-inf" },
    ]);
    const list = result["ord-task"] ?? [];
    // 1) 所有 manual 在所有 inferred 之前
    const firstInferred = list.findIndex((s) => s.linkOrigin === "inferred");
    expect(firstInferred).toBeGreaterThan(0);
    for (let i = 0; i < firstInferred; i++) {
      expect(list[i].linkOrigin).toBe("manual");
    }
    // 2) 非 stale 的 manual 内部 lastSeenAt 降序
    const freshManual = list.filter(
      (s) => s.linkOrigin === "manual" && !s.isStale,
    );
    for (let i = 1; i < freshManual.length; i++) {
      expect(freshManual[i - 1].lastSeenAt.getTime()).toBeGreaterThanOrEqual(
        freshManual[i].lastSeenAt.getTime(),
      );
    }
    // 3) 同刻 manual 对在列表中按 id 升序（行 id 是随机 UUID，不能假设 idA < idB）
    const pairInList = list.filter((s) => s.id === idA.id || s.id === idB.id);
    expect(pairInList).toHaveLength(2);
    expect(pairInList[0]?.id.localeCompare(pairInList[1]?.id)).toBeLessThan(0);
    // 4) stale manual 殿后于全部 fresh manual，但仍先于 inferred
    const staleIdx = list.findIndex((s) => s.isStale);
    expect(staleIdx).toBe(firstInferred - 1);
    // 5) 唯一 inferred 在末尾
    expect(list[list.length - 1].id).toBe(inferred.id);
    expect(list[list.length - 1].linkOrigin).toBe("inferred");
    expect(list).toHaveLength(6);
  });
});
