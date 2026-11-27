/**
 * 002-session-board-bridge 会话—任务关联服务（T008）。
 *
 * 只读桥接核心：人工关联 + 读取期精确推断的组合、仓库一致性三态、
 * 九字段白名单映射、mock 源门控、≤2 查询预算。
 *
 * 关键不变量（contracts/api-deltas.md §1）：
 * - 人工优先：会话一旦有 `linkedTaskId`，不再参与任何任务上的推断；
 * - 推断永不写库；写库仅发生在 link / unlink / delete-cleanup 三条路径；
 * - 会话行永不因关联/解除/任务删除而删除。
 */
import { desc, eq } from "drizzle-orm";
import type {
  ExternalSession,
  LinkedSessionSummary,
  LinkedTaskSummary,
  LinkOrigin,
} from "../../../shared/index.js";
import { db, withExplicitTransaction } from "../db/client";
import { repositories, tasks } from "../db/schema";
import { isMockSourceEnabled } from "../live-sessions/config";
import { liveSessionStore } from "../live-sessions/store";
import { GitError, normalizeRepoPath, resolveMainRepoRoot } from "./git";

// ---------------------------------------------------------------------------
// 白名单映射
// ---------------------------------------------------------------------------

/**
 * SC-005 载荷边界：100 条关联的 `includeSessions` 响应必须 < 64KB。
 * 会话标题可任意长（真实标题常为长句）；每条摘要的固定 ASCII 开销约 227B，
 * 最坏情况（全 CJK）每字符 3B，故摘要层对 `title` 设 100 字符上限：
 * 100 × (227 + 300) ≈ 53KB，留有余量。仅影响摘要载荷，不触碰源数据，
 * 九字段白名单保持不变。
 */
const MAX_LINKED_SESSION_SUMMARY_TITLE = 100;

/** 超长标题截断为「前缀…」；null / undefined 原样保留 */
function capSummaryTitle(
  title: string | null | undefined,
): string | null | undefined {
  if (
    typeof title === "string" &&
    title.length > MAX_LINKED_SESSION_SUMMARY_TITLE
  ) {
    return `${title.slice(0, MAX_LINKED_SESSION_SUMMARY_TITLE - 1)}…`;
  }
  return title;
}

/**
 * 九字段白名单映射（contracts §9）：闭环对象，绝不携带 cwd / endpoint / pid /
 * capabilities / transcript / 凭据等敏感字段。
 */
export function toLinkedSessionSummary(
  session: ExternalSession,
  origin: LinkOrigin,
): LinkedSessionSummary {
  return {
    id: session.id,
    source: session.source,
    externalSessionId: session.externalSessionId,
    title: capSummaryTitle(session.title),
    normalizedState: session.normalizedState,
    isStale: session.isStale,
    isHostInteractive: session.isHostInteractive,
    lastSeenAt: session.lastSeenAt,
    linkOrigin: origin,
  };
}

// ---------------------------------------------------------------------------
// 任务 enrichment（≤2 查询）
// ---------------------------------------------------------------------------

interface TaskLinkRow {
  id: string;
  /** shared Task.sessionId 为 optional；调用方传入完整任务行时兼容 undefined */
  sessionId: string | null | undefined;
}

/** 人工优先 → isStale=false 优先 → lastSeenAt 降序 → id 升序（contracts §5.2） */
function compareLinkedSessions(
  a: LinkedSessionSummary,
  b: LinkedSessionSummary,
): number {
  if (a.linkOrigin !== b.linkOrigin) {
    return a.linkOrigin === "manual" ? -1 : 1;
  }
  if (a.isStale !== b.isStale) {
    return a.isStale ? 1 : -1;
  }
  const diff = b.lastSeenAt.getTime() - a.lastSeenAt.getTime();
  return diff === 0 ? a.id.localeCompare(b.id) : diff;
}

/**
 * 为一批任务计算 `linkedSessions`（仅 includeSessions 开启时调用）。
 *
 * - Query 1（人工）：`linked_task_id IN taskIds`，包含 stale（徽章需显示灰色）；
 * - Query 2（推断）：仅当存在非空 sessionId 的任务时执行，
 *   `source = claude-code && external_session_id IN sessionIds`，含 stale
 *   （与 Query 1 对齐，排序把 stale 置后；否则详情/看板两处会不一致）；
 * - 内存合并、按会话 DB `id` 去重；已有人工关联的会话被整体排除出推断（人工全局优先）。
 *
 * 返回 `Record<taskId, LinkedSessionSummary[]>`；无关联任务得到空数组。
 */
export async function listLinkedSessionsForTaskIds(
  taskRows: TaskLinkRow[],
): Promise<Record<string, LinkedSessionSummary[]>> {
  const result: Record<string, LinkedSessionSummary[]> = {};
  if (taskRows.length === 0) {
    return result;
  }
  for (const row of taskRows) {
    result[row.id] = [];
  }

  const taskIds = taskRows.map((row) => row.id);

  // ---- Query 1：人工关联 ----
  const manuallyLinked = await liveSessionStore.listByLinkedTaskIds(taskIds);
  const manualByTask = new Map<string, ExternalSession[]>();
  for (const session of manuallyLinked) {
    // mock 门控：非测试态未启用的 mock 摘要一律过滤（保留库行，只挡摘要）
    if (session.source === "mock" && !isMockSourceEnabled()) {
      continue;
    }
    if (session.linkedTaskId) {
      const list = manualByTask.get(session.linkedTaskId) ?? [];
      list.push(session);
      manualByTask.set(session.linkedTaskId, list);
    }
  }

  // ---- Query 2：精确推断（仅当存在 session_id）----
  const sessionIds = Array.from(
    new Set(taskRows.flatMap((row) => (row.sessionId ? [row.sessionId] : []))),
  );
  if (sessionIds.length > 0) {
    const inferredRows = await liveSessionStore.listByExternalSessionIds(
      "claude-code",
      sessionIds,
      { includeStale: true },
    );
    const inferredByTask = new Map<string, ExternalSession[]>();
    for (const session of inferredRows) {
      // 人工已关联任意任务（不限本次 taskIds 子集）→ 绝不作为推断出现在别的任务。
      // 直接看会话行本身即可，无需额外查询。
      if (session.linkedTaskId !== null) {
        continue;
      }
      // 精确匹配：任务 sessionId === session.externalSessionId；按任务收集
      for (const row of taskRows) {
        if (row.sessionId === session.externalSessionId) {
          const list = inferredByTask.get(row.id) ?? [];
          list.push(session);
          inferredByTask.set(row.id, list);
        }
      }
    }
    for (const [taskId, sessions] of inferredByTask) {
      result[taskId] = sessions.map((s) =>
        toLinkedSessionSummary(s, "inferred"),
      );
    }
  }

  // 人工摘要并入（覆盖推断结果：人工优先、同 id 覆盖）
  for (const [taskId, sessions] of manualByTask) {
    const inferred = result[taskId] ?? [];
    const seen = new Set<string>();
    const merged: LinkedSessionSummary[] = [
      ...sessions.map((s) => toLinkedSessionSummary(s, "manual")),
      ...inferred,
    ].filter((s) => (seen.has(s.id) ? false : (seen.add(s.id), true)));
    result[taskId] = merged.sort(compareLinkedSessions);
  }

  // 纯推断任务也要走固定排序
  for (const taskId of Object.keys(result)) {
    if (!manualByTask.has(taskId)) {
      result[taskId].sort(compareLinkedSessions);
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// link 路由辅助：任务查找（含仓库路径，供一致性比较）
// ---------------------------------------------------------------------------

/** 路由层 link 用：任务 + 仓库信息（repositoryPath 供仓库一致性比较） */
export interface LinkableTask {
  id: string;
  title: string;
  status: LinkedTaskSummary["status"];
  repositoryId: string;
  repositoryName: string;
  repositoryPath: string;
}

/**
 * 按 id 查找可关联的任务（innerJoin 仓库必须存在）。
 * 路由层用其区分 404（任务不存在）并取得 `repositories.path`。
 */
export async function findLinkableTask(
  taskId: string,
): Promise<LinkableTask | null> {
  const rows = await db
    .select({
      id: tasks.id,
      title: tasks.title,
      status: tasks.status,
      repositoryId: tasks.repositoryId,
      repositoryName: repositories.name,
      repositoryPath: repositories.path,
    })
    .from(tasks)
    .innerJoin(repositories, eq(tasks.repositoryId, repositories.id))
    .where(eq(tasks.id, taskId));
  return rows.length > 0 ? (rows[0] as LinkableTask) : null;
}

// ---------------------------------------------------------------------------
// 会话详情 → linkedTask
// ---------------------------------------------------------------------------

interface TaskWithRepositoryRow {
  id: string;
  title: string;
  status: string;
  repositoryId: string;
  repositoryName: string;
  updatedAt: string;
}

async function findTaskWithRepositoryById(
  taskId: string,
): Promise<TaskWithRepositoryRow | null> {
  const rows = await db
    .select({
      id: tasks.id,
      title: tasks.title,
      status: tasks.status,
      repositoryId: tasks.repositoryId,
      repositoryName: repositories.name,
      updatedAt: tasks.updatedAt,
    })
    .from(tasks)
    .innerJoin(repositories, eq(tasks.repositoryId, repositories.id))
    .where(eq(tasks.id, taskId));
  return rows.length > 0 ? (rows[0] as TaskWithRepositoryRow) : null;
}

/** 同一 external_session_id 命中多个任务（数据异常）→ 取 updatedAt 最新（contracts §4） */
async function findLatestTaskBySessionId(
  externalSessionId: string,
): Promise<TaskWithRepositoryRow | null> {
  const rows = await db
    .select({
      id: tasks.id,
      title: tasks.title,
      status: tasks.status,
      repositoryId: tasks.repositoryId,
      repositoryName: repositories.name,
      updatedAt: tasks.updatedAt,
    })
    .from(tasks)
    .innerJoin(repositories, eq(tasks.repositoryId, repositories.id))
    .where(eq(tasks.sessionId, externalSessionId))
    .orderBy(desc(tasks.updatedAt))
    .limit(1);
  return rows.length > 0 ? (rows[0] as TaskWithRepositoryRow) : null;
}

function toLinkedTaskSummary(
  task: TaskWithRepositoryRow,
  origin: LinkOrigin,
): LinkedTaskSummary {
  return {
    id: task.id,
    title: task.title,
    status: task.status as LinkedTaskSummary["status"],
    repositoryId: task.repositoryId,
    repositoryName: task.repositoryName,
    linkOrigin: origin,
  };
}

/**
 * 会话详情的 linkedTask 解析（contracts §4 / §8.3）：
 * 人工有效优先 → 否则精确推断 → 皆无则 null。
 * - linkedTaskId 有效 → manual；
 * - linkedTaskId 悬空（任务已删除）→ **null**：§8.3 明确悬空弱引用不参与自动
 *   修复、也不回退推断，HTTP 仍 200；
 * - linkedTaskId 为空 → 精确推断（仅 claude-code、external_session_id 精确匹配）；
 * - mock 源遵循 isMockSourceEnabled() 门控（未启用视为无关联）。
 */
export async function getLinkedTaskForSession(
  session: ExternalSession,
): Promise<LinkedTaskSummary | null> {
  if (session.source === "mock" && !isMockSourceEnabled()) {
    return null;
  }
  if (session.linkedTaskId) {
    const manualTask = await findTaskWithRepositoryById(session.linkedTaskId);
    // 悬空即终态：不推断回退（§8.3）
    return manualTask ? toLinkedTaskSummary(manualTask, "manual") : null;
  }
  if (session.source === "claude-code" && session.externalSessionId) {
    const inferredTask = await findLatestTaskBySessionId(
      session.externalSessionId,
    );
    if (inferredTask) {
      return toLinkedTaskSummary(inferredTask, "inferred");
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 仓库一致性三态
// ---------------------------------------------------------------------------

export type RepositoryMatch = "match" | "mismatch" | "unknown";

interface RepositoryMatchResult {
  match: RepositoryMatch;
  /** mismatch 时提供本次比较所需的两个根路径（contracts §2 错误详情） */
  sessionRoot?: string;
  taskRoot?: string;
}

async function resolveRepositoryMatchInternal(
  sessionCwd: string | null | undefined,
  repositoryPath: string,
): Promise<RepositoryMatchResult> {
  if (!sessionCwd) {
    return { match: "unknown" };
  }
  try {
    const sessionResolution = await resolveMainRepoRoot(sessionCwd);
    const sessionRoot = normalizeRepoPath(sessionResolution.rootPath);
    const taskRoot = normalizeRepoPath(repositoryPath);
    return {
      match: sessionRoot === taskRoot ? "match" : "mismatch",
      sessionRoot,
      taskRoot,
    };
  } catch (error) {
    // GitError（目录不存在 / 非 git 工作树）→ unknown，不拒绝关联
    if (error instanceof GitError) {
      return { match: "unknown" };
    }
    throw error;
  }
}

/**
 * 会话 cwd 主仓库根（worktree 感知）与任务仓库 path 的归一比较。
 * 返回 `match | mismatch | unknown`；无法解析（非 git 工作树等）视为 unknown。
 */
export async function resolveRepositoryMatch(
  sessionCwd: string | null | undefined,
  repositoryPath: string,
): Promise<RepositoryMatch> {
  return (await resolveRepositoryMatchInternal(sessionCwd, repositoryPath))
    .match;
}

// ---------------------------------------------------------------------------
// link / unlink 用例
// ---------------------------------------------------------------------------

export type LinkFailure =
  | { reason: "ALREADY_LINKED"; existingTaskId: string | null }
  | { reason: "REPOSITORY_MISMATCH"; sessionRoot: string; taskRoot: string }
  | { reason: "TASK_NOT_FOUND" }
  | { reason: "SESSION_NOT_FOUND" };

export type LinkSessionOutcome =
  | { ok: true; linkedTask: LinkedTaskSummary }
  | { ok: false; error: LinkFailure };

/**
 * 人工关联会话到任务。用例：幂等、ALREADY_LINKED、REPOSITORY_MISMATCH。
 *
 * `task` 取 LinkedTaskSummary 去掉 linkOrigin 的形状：linkOrigin 由本函数的
 * 成功结果决定（必定 manual），调用方无须也*不该*预填。
 *
 * 流程（contracts §2）：
 * 1. 会话/任务存在性由路由层预检（404）；
 * 2. 仓库一致性：mismatch → 409 REPOSITORY_MISMATCH，零写入；
 * 3. 事务内复核任务仍存在（预检与写入之间的删除窗口）→ 已删则 TASK_NOT_FOUND（404）；
 * 4. 条件 UPDATE `WHERE id = :id AND (linked_task_id IS NULL OR linked_task_id = :taskId)`，
 *    同一同步事务内读回会话行：
 *   - 行已不存在 → SESSION_NOT_FOUND（404）；
 *   - `linked_task_id === taskId` → 成功（新关联或同任务幂等重复）；
 *   - 否则 → 已关联其他任务 → ALREADY_LINKED（附 existingTaskId）。
 */
export async function linkSessionToTask(
  session: ExternalSession,
  task: Omit<LinkedTaskSummary, "linkOrigin">,
  repositoryPath: string,
): Promise<LinkSessionOutcome> {
  const repo = await resolveRepositoryMatchInternal(
    session.cwd,
    repositoryPath,
  );
  // US1/AC5：每次关联尝试恰好一条 repositoryMatch 三态日志。
  // 仅记录三态值（match/mismatch/unknown），绝不记录 sessionRoot / taskRoot /
  // cwd / repositoryPath 等任何路径字段。
  console.log(`[session-links] repositoryMatch=${repo.match}`);
  if (repo.match === "mismatch" && repo.sessionRoot && repo.taskRoot) {
    return {
      ok: false,
      error: {
        reason: "REPOSITORY_MISMATCH",
        sessionRoot: repo.sessionRoot,
        taskRoot: repo.taskRoot,
      },
    };
  }

  // 异步 git 解析完成后才开事务：事务体完全同步（D4），复核 + UPDATE + 读回
  // 之间不让出事件循环，杜绝"任务刚被删/会话刚被删"的竞态误判。
  const linked = withExplicitTransaction((tx) => {
    const taskRow = tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, task.id))
      .get();
    if (!taskRow) {
      return { taskMissing: true as const };
    }
    return {
      taskMissing: false as const,
      result: liveSessionStore.linkTaskSync(tx, session.id, task.id),
    };
  });
  if (linked.taskMissing) {
    return { ok: false, error: { reason: "TASK_NOT_FOUND" } };
  }
  const row = linked.result.row;
  if (!row) {
    return { ok: false, error: { reason: "SESSION_NOT_FOUND" } };
  }
  if (row.linkedTaskId !== task.id) {
    return {
      ok: false,
      error: {
        reason: "ALREADY_LINKED",
        // linkedTaskId 在 schema 中可选：未链接与 null 同义
        existingTaskId: row.linkedTaskId ?? null,
      },
    };
  }
  return {
    ok: true,
    linkedTask: { ...task, linkOrigin: "manual" },
  };
}

/** 幂等解除：只清空 linked_task_id，不删除会话、不影响推断。 */
export async function unlinkSessionFromTask(
  session: ExternalSession,
): Promise<{ unlinked: boolean }> {
  return liveSessionStore.unlinkTask(session.id);
}
