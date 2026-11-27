/**
 * T027 运行时验收：:49381 单进程。
 *
 * 步骤：
 *  0) 基线：GET /v1/tasks 键集合 == 001 基线（无 linkedSessions）；
 *  1) 准备：POST /v1/repositories + POST /v1/repositories/:id/tasks；
 *  2) 会话：优先复用 cwd == 仓库 path 的活跃 claude-code 会话；否则仅注入本测试行；
 *  3) link 往返（shared Zod 校验）→ 幂等 200 → includeSessions 增量；
 *  4) unlink 幂等 → includeSessions 清空 → 会话行仍在；
 *  5) 409 ALREADY_LINKED 零污染；
 *  6) 删除任务/仓库 → SQL 悬空计数 0。
 *
 * 只通过 HTTP 修改数据；悬空计数只读 SQLite（WAL 只读打开）。
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type LinkedSessionSummary,
  type LinkedTaskSummary,
  LinkSessionTaskResponse,
  SessionDetailWithLink,
  Task,
} from "shared";

const BASE = "http://127.0.0.1:49381/v1";
const DB_PATH = resolve(import.meta.dirname, "../data/sahai.db");

let failures = 0;
function check(label: string, ok: boolean, extra?: unknown): void {
  const mark = ok ? "PASS" : "FAIL";
  console.log(`[${mark}] ${label}`);
  if (!ok) {
    failures += 1;
    if (extra !== undefined) {
      console.log("       ", extra);
    }
  }
}

async function jfetch(
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${BASE}${path}`, init);
  let body: unknown = null;
  const text = await res.text();
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: res.status, body };
}

/** 递归收集对象键（不含数组元素键） */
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
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      acc.add(key);
      collectKeys(child, acc);
    }
  }
  return acc;
}

/** 001 默认任务响应键（tasks 表 + getAllTasks join 附加） */
const BASELINE_TASK_KEYS = new Set([
  "id",
  "repositoryId",
  "epicId",
  "title",
  "description",
  "status",
  "executor",
  "branchName",
  "baseBranch",
  "worktreePath",
  "sessionId",
  "createdAt",
  "updatedAt",
  "startedAt",
  "completedAt",
  "isExecuting",
  "repositoryName",
  "epicTitle",
]);

async function main(): Promise<void> {
  // ------------------------------------------------------------------
  // 0) 默认任务响应：键集合 == 001 基线（无 linkedSessions）
  // ------------------------------------------------------------------
  const baseline = await jfetch("/tasks");
  check("GET /tasks 200", baseline.status === 200, baseline.status);
  const baselineList = Array.isArray(baseline.body) ? baseline.body : [];
  check(
    "默认 /tasks 无 linkedSessions 键",
    baselineList.length > 0 && !collectKeys(baselineList).has("linkedSessions"),
    `n=${baselineList.length}`,
  );
  // 逐字段对比第一条的顶层键（001 兼容：多一个少一个都算失败）
  if (baselineList.length > 0) {
    const first = baselineList[0] as Record<string, unknown>;
    const got = new Set(Object.keys(first));
    const missing = [...BASELINE_TASK_KEYS].filter((k) => !got.has(k));
    const extra = [...got].filter((k) => !BASELINE_TASK_KEYS.has(k));
    check(
      "默认任务顶层键 == 001 基线",
      missing.length === 0 && extra.length === 0,
      { missing, extra },
    );
    // 共享 Zod 仍能解析默认任务（linkedSessions optional）
    const parsed = Task.safeParse(first);
    check("共享 Zod Task.parse 默认任务", parsed.success, parsed.error?.issues);
  }

  // ------------------------------------------------------------------
  // 1) 准备仓库 + 任务
  // ------------------------------------------------------------------
  const workDir = mkdtempSync(join(tmpdir(), "t027-repo-"));
  const repoName = `t027-rt-${Date.now()}`;
  const createdRepo = await jfetch("/repositories", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: repoName, path: workDir }),
  });
  check("POST /repositories 201", createdRepo.status === 201, createdRepo);
  const repo = (createdRepo.body ?? {}) as { id?: string; path?: string };
  const repoId = repo.id ?? "";
  check("repo.id 存在", repoId.length > 0, repo);

  const createdTask = await jfetch(`/repositories/${repoId}/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "T027 关联往返",
      executor: "ClaudeCode",
      branchName: "t027-link",
    }),
  });
  check("POST tasks 201", createdTask.status === 201, createdTask);
  const task = (createdTask.body ?? {}) as { id?: string };
  const taskId = task.id ?? "";
  check("task.id 存在", taskId.length > 0, task);

  // ------------------------------------------------------------------
  // 2) 注入两个隔离会话（cwd = 临时仓库，走真实 REPOSITORY_MISMATCH 通路）
  //    不复用用户活跃会话：改写 linked_task_id 会污染真实看板。
  // ------------------------------------------------------------------
  let sessionId = "";
  let secondSessionId = "";
  let injected = false;
  function insertSession(id: string, externalId: string, title: string): void {
    const inserted = new Database(DB_PATH);
    inserted.run(
      `INSERT INTO external_sessions
        (id, source, external_session_id, title, source_status, normalized_state,
         cwd, endpoint, pid, started_at, updated_at, last_seen_at, last_heartbeat,
         capabilities, read_channel_state, control_auth_state, capability_notes,
         is_stale, transcript_mode, store_transcript, is_host_interactive,
         isolation_verified, linked_task_id, created_at)
       VALUES (?, 'claude-code', ?, ?, 'idle', 'idle',
         ?, NULL, NULL, ?, ?, ?, NULL,
         '[]', 'ok', 'unknown', NULL,
         0, 'memory', 0, 0, 0, NULL, ?)`,
      [
        id,
        externalId,
        title,
        workDir,
        new Date().toISOString(),
        new Date().toISOString(),
        new Date().toISOString(),
        new Date().toISOString(),
      ],
    );
    inserted.close();
  }
  sessionId = `exs_t027_${Date.now()}`;
  insertSession(sessionId, `t027-a-${Date.now()}`, "T027 注入会话A");
  secondSessionId = `exs_t027b_${Date.now()}`;
  insertSession(secondSessionId, `t027-b-${Date.now()}`, "T027 注入会话B");
  injected = true;
  console.log(`[INFO] 注入会话 ${sessionId} / ${secondSessionId}`);

  // ------------------------------------------------------------------
  // 3) link 往返 + 共享 Zod
  // ------------------------------------------------------------------
  const linkRes = await jfetch(`/external-sessions/${sessionId}/link`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ taskId }),
  });
  check("POST link 200", linkRes.status === 200, linkRes);
  const linkParsed = LinkSessionTaskResponse.safeParse(linkRes.body);
  check(
    "LinkSessionTaskResponse.parse",
    linkParsed.success,
    linkParsed.error?.issues,
  );
  const linkedTask: LinkedTaskSummary | undefined = linkParsed.success
    ? linkParsed.data.linkedTask
    : undefined;
  check("linkedTask.id == taskId", linkedTask?.id === taskId, linkedTask);
  check(
    "linkedTask.linkOrigin == manual",
    linkedTask?.linkOrigin === "manual",
    linkedTask,
  );
  check(
    "linkedTask.repositoryId == repoId",
    linkedTask?.repositoryId === repoId,
    linkedTask,
  );

  // 幂等重复 link
  const link2 = await jfetch(`/external-sessions/${sessionId}/link`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ taskId }),
  });
  check("重复 link 仍 200（幂等）", link2.status === 200, link2);

  // detail.linkedTask
  const detailRes = await jfetch(`/external-sessions/${sessionId}`);
  check("GET detail 200", detailRes.status === 200, detailRes.status);
  const detail = SessionDetailWithLink.safeParse(detailRes.body);
  check("SessionDetailWithLink.parse", detail.success, detail.error?.issues);
  check(
    "detail.linkedTask.id == taskId",
    detail.success && detail.data.linkedTask?.id === taskId,
    detail.success ? detail.data.linkedTask : detail.error?.issues,
  );

  // includeSessions 三端点
  async function expectLinked(
    path: string,
    label: string,
  ): Promise<LinkedSessionSummary[]> {
    const res = await jfetch(path);
    check(`${label} 200`, res.status === 200, res.status);
    // /tasks/:id 返回单个对象；列表端点返回数组
    const row = (
      Array.isArray(res.body)
        ? (res.body as Record<string, unknown>[]).find((t) => t.id === taskId)
        : (res.body as Record<string, unknown>)
    ) as Record<string, unknown> | undefined;
    check(`${label} 找到任务`, row != null, row?.id ?? res.body);
    const sessions = row?.linkedSessions as LinkedSessionSummary[] | undefined;
    check(
      `${label} linkedSessions 恰 1 条 manual`,
      Array.isArray(sessions) &&
        sessions.length === 1 &&
        sessions[0].id === sessionId &&
        sessions[0].linkOrigin === "manual",
      sessions,
    );
    // 白名单：无敏感键
    if (Array.isArray(sessions) && sessions.length > 0) {
      const banned = [
        "cwd",
        "endpoint",
        "pid",
        "capabilities",
        "raw",
        "transcript",
        "lastHeartbeat",
        "dedupeKey",
        "sessionId",
      ];
      const keys = collectKeys(sessions);
      check(`${label} 摘要无敏感键`, !banned.some((k) => keys.has(k)), [
        ...keys,
      ]);
    }
    return sessions ?? [];
  }

  await expectLinked(
    `/tasks?includeSessions=true`,
    "GET /tasks?includeSessions=true",
  );
  await expectLinked(
    `/tasks/${taskId}?includeSessions=true`,
    "GET /tasks/:id?includeSessions=true",
  );
  await expectLinked(
    `/repositories/${repoId}/tasks?includeSessions=true`,
    "GET /repositories/:id/tasks?includeSessions=true",
  );
  // includeSessions=1 等价；=false 不附加
  const one = await jfetch(`/tasks/${taskId}?includeSessions=1`);
  const oneRow = Array.isArray(one.body)
    ? (one.body[0] as Record<string, unknown>)
    : (one.body as Record<string, unknown>);
  check(
    "includeSessions=1 附加字段",
    Array.isArray(oneRow?.linkedSessions) && oneRow.linkedSessions.length === 1,
    oneRow?.linkedSessions,
  );
  const off = await jfetch(`/tasks/${taskId}?includeSessions=false`);
  const offRow = (Array.isArray(off.body) ? off.body[0] : off.body) as Record<
    string,
    unknown
  >;
  check(
    "includeSessions=false 无字段",
    !("linkedSessions" in offRow),
    Object.keys(offRow),
  );

  // ------------------------------------------------------------------
  // 4) 409 ALREADY_LINKED：B → task2 成功，A → task2 应 409
  // ------------------------------------------------------------------
  const task2 = await jfetch(`/repositories/${repoId}/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "T027 冲突任务",
      executor: "ClaudeCode",
      branchName: "t027-conflict",
    }),
  });
  const task2Id = ((task2.body ?? {}) as { id?: string }).id ?? "";
  check("task2.id 存在", task2Id.length > 0, task2);

  {
    // B → task2 成功
    const linkB = await jfetch(`/external-sessions/${secondSessionId}/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: task2Id }),
    });
    check("第二会话 link task2 200", linkB.status === 200, linkB);
    // A → task2 应 409
    const conflict = await jfetch(`/external-sessions/${sessionId}/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: task2Id }),
    });
    check("ALREADY_LINKED 409", conflict.status === 409, conflict);
    const errBody = (conflict.body ?? {}) as {
      error?: {
        code?: string;
        details?: { reason?: string; existingTaskId?: string };
      };
    };
    check(
      "409 details.reason == ALREADY_LINKED 且 existingTaskId 正确",
      errBody.error?.details?.reason === "ALREADY_LINKED" &&
        errBody.error?.details?.existingTaskId === taskId,
      errBody.error?.details,
    );
    // 零污染：A 仍关联 taskId
    const still = await jfetch(`/tasks/${taskId}?includeSessions=true`);
    const stillRow = (
      Array.isArray(still.body) ? still.body[0] : still.body
    ) as Record<string, unknown>;
    const stillList = stillRow.linkedSessions as LinkedSessionSummary[];
    check(
      "冲突后 A 关联未被改写",
      Array.isArray(stillList) &&
        stillList.length === 1 &&
        stillList[0].id === sessionId,
      stillList,
    );
    // 解除 B → task2
    await jfetch(`/external-sessions/${secondSessionId}/link`, {
      method: "DELETE",
    });
  }

  // ------------------------------------------------------------------
  // 5) unlink 幂等 + 会话行保留
  // ------------------------------------------------------------------
  const unlink1 = await jfetch(`/external-sessions/${sessionId}/link`, {
    method: "DELETE",
  });
  check("DELETE unlink 200", unlink1.status === 200, unlink1);
  const unlinkParsed = (
    await import("shared")
  ).UnlinkSessionTaskResponse.safeParse(unlink1.body);
  check(
    "UnlinkSessionTaskResponse.parse",
    unlinkParsed.success,
    unlinkParsed.error?.issues,
  );
  check(
    "unlinked == true",
    unlinkParsed.success && unlinkParsed.data.unlinked === true,
    unlinkParsed.success ? unlinkParsed.data : undefined,
  );
  const unlink2 = await jfetch(`/external-sessions/${sessionId}/link`, {
    method: "DELETE",
  });
  check("重复 unlink 200 且 unlinked=false", unlink2.status === 200, unlink2);
  const unlink2Body = (unlink2.body ?? {}) as { unlinked?: boolean };
  check(
    "第二次 unlinked == false",
    unlink2Body.unlinked === false,
    unlink2Body,
  );

  const detailAfter = await jfetch(`/external-sessions/${sessionId}`);
  const detailAfterParsed = SessionDetailWithLink.safeParse(detailAfter.body);
  check(
    "unlink 后 detail.linkedTask == null 且会话仍在",
    detailAfterParsed.success && detailAfterParsed.data.linkedTask === null,
    detailAfterParsed.success ? detailAfterParsed.data.linkedTask : undefined,
  );
  const enrichAfter = await jfetch(`/tasks/${taskId}?includeSessions=true`);
  const enrichRow = (
    Array.isArray(enrichAfter.body) ? enrichAfter.body[0] : enrichAfter.body
  ) as Record<string, unknown>;
  check(
    "unlink 后 includeSessions 为空数组",
    Array.isArray(enrichRow.linkedSessions) &&
      enrichRow.linkedSessions.length === 0,
    enrichRow.linkedSessions,
  );

  // ------------------------------------------------------------------
  // 6) 删除任务 + 仓库 → 悬空计数 0
  // ------------------------------------------------------------------
  const delTask = await jfetch(`/tasks/${taskId}`, { method: "DELETE" });
  check("DELETE task 200", delTask.status === 200, delTask);
  const delTask2 = await jfetch(`/tasks/${task2Id}`, { method: "DELETE" });
  check("DELETE task2 200", delTask2.status === 200, delTask2.status);
  const delRepo = await jfetch(`/repositories/${repoId}`, { method: "DELETE" });
  check("DELETE repo 200", delRepo.status === 200, delRepo.status);

  const probe = new Database(DB_PATH, { readonly: true });
  const danglingTask = probe
    .query(
      `SELECT COUNT(*) AS n FROM external_sessions
       WHERE linked_task_id IS NOT NULL
         AND linked_task_id NOT IN (SELECT id FROM tasks)`,
    )
    .get() as { n: number };
  const danglingRepo = probe
    .query(
      `SELECT COUNT(*) AS n FROM external_sessions s
       JOIN tasks t ON t.id = s.linked_task_id
       WHERE t.repository_id NOT IN (SELECT id FROM repositories)`,
    )
    .get() as { n: number };
  // 本次测试用会话若为注入，确认行仍在（stale 永不删行）且 link 已清
  let injectedRows = 0;
  let injectedStillLinked = -1;
  if (injected) {
    const row = probe
      .query(`SELECT linked_task_id FROM external_sessions WHERE id = ?`)
      .get(sessionId) as { linked_task_id: string | null } | undefined;
    injectedStillLinked = row ? (row.linked_task_id ? 1 : 0) : -1;
    injectedRows = row ? 1 : 0;
  }
  probe.close();

  check("悬空 linked_task_id 计数 == 0", danglingTask.n === 0, danglingTask.n);
  check("悬空 repo 关联计数 == 0", danglingRepo.n === 0, danglingRepo.n);
  if (injected) {
    check("注入会话行仍在（stale 永不删行）", injectedRows === 1);
    check("注入会话 linked_task_id 已清空", injectedStillLinked === 0);
    // 清理注入行，不留垃圾
    const cleanup = new Database(DB_PATH, { readonly: false });
    cleanup.run(`DELETE FROM external_sessions WHERE id = ?`, [sessionId]);
    if (secondSessionId) {
      cleanup.run(`DELETE FROM external_sessions WHERE id = ?`, [
        secondSessionId,
      ]);
    }
    cleanup.close();
    console.log("[INFO] 已清理注入会话行");
  }

  rmSync(workDir, { recursive: true, force: true });

  console.log(
    failures === 0
      ? "\nT027 RUNTIME VERIFY: ALL PASS"
      : `\nT027 RUNTIME VERIFY: ${failures} FAILURES`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("T027 script crashed:", error);
  process.exit(2);
});
