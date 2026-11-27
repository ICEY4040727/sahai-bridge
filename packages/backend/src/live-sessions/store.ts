/**
 * LiveSessionStore —— 3 张独立表（架构 §5.1 / D-C 默认不落库 / stale 不删）。
 *
 * - `upsert()` by dedupeKey（UNIQUE(source, externalSessionId)），onConflictDoUpdate，
 *   **永不 DELETE stale 行**（WorkBuddy 自身会 unlink 源文件）。
 * - `insertEvent(ev, storeTranscript)`：D-C 默认 false → 默认只写状态事件、
 *   `content=NULL`，对话正文读取后即时推 SSE、不落库；库里保留控制动作与回执。
 * - `finalizeAction()` 四态定型；`findPendingOlderThan()` 支撑 10s TIMEOUT。
 */

/** bun:sqlite 驱动返回 { changes, lastInsertRowid }；drizzle 0.44 builder.run() 类型擦除为 void */
import type { Changes } from "bun:sqlite";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  type SQL,
} from "drizzle-orm";
import {
  type ActionStatus,
  type ActionType,
  type AuthState,
  buildDedupeKey,
  type Capability,
  type ErrorCodeAction,
  type ExternalSession,
  type ExternalSessionEvent,
  type ExternalSessionMessage,
  type NormalizedState,
  type PathKind,
  type ReadChannelState,
  type TranscriptMode,
} from "../../../shared/index.js";
import { db, withExplicitTransaction } from "../db/client";
import {
  externalSessionEvents,
  externalSessionMessages,
  externalSessions,
} from "../db/schema";
import type { ActionFinalPatch, DiscoveredSession } from "./adapters/types.js";
import { isMockSourceEnabled } from "./config";
import { isolationGuard } from "./isolation";
import { getCachedConfig } from "./secrets";

type SessionRow = typeof externalSessions.$inferSelect;
type MessageRow = typeof externalSessionMessages.$inferSelect;
type EventRow = typeof externalSessionEvents.$inferSelect;

/** 条件关联 UPDATE 结果：affected = 命中行数；row 为更新后的会话行（未命中即 null）。 */
export interface LinkTaskResult {
  affected: number;
  row: ExternalSession | null;
}

export interface ListSessionsOptions {
  /** false 只返回非 stale；未传保持向后兼容返回全部 */
  includeStale?: boolean;
  /** 正整数上限（1..500），默认不截断 */
  limit?: number;
  /** 按 source 精确过滤 */
  source?: string;
  /** 显式排除的 source 列表 */
  excludeSources?: string[];
}

export interface ListSessionsResult {
  sessions: ExternalSession[];
  totalCount: number;
  staleCount: number;
}

/** 对话正文记录 kind（D-C 默认不落库） */
const TRANSCRIPT_KINDS = new Set([
  "message",
  "reasoning",
  "tool_call",
  "tool_result",
]);

function safeCapabilities(raw: string): Capability[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as Capability[]) : [];
  } catch {
    return [];
  }
}

function toSessionModel(row: SessionRow): ExternalSession {
  const dedupeKey = buildDedupeKey(row.source, row.externalSessionId);
  return {
    id: row.id,
    source: row.source,
    externalSessionId: row.externalSessionId,
    dedupeKey,
    title: row.title,
    sourceStatus: row.sourceStatus,
    normalizedState: row.normalizedState as NormalizedState,
    cwd: row.cwd,
    endpoint: row.endpoint,
    pid: row.pid,
    startedAt: row.startedAt ? new Date(row.startedAt) : null,
    updatedAt: new Date(row.updatedAt),
    lastSeenAt: new Date(row.lastSeenAt),
    lastHeartbeat: row.lastHeartbeat ? new Date(row.lastHeartbeat) : null,
    capabilities: safeCapabilities(row.capabilities),
    authState: row.controlAuthState as AuthState,
    readChannelState: row.readChannelState as ReadChannelState,
    controlAuthState: row.controlAuthState as AuthState,
    capabilityNotes: row.capabilityNotes,
    isStale: row.isStale === 1,
    transcriptMode: row.transcriptMode as TranscriptMode,
    storeTranscript: row.storeTranscript === 1,
    isHostInteractive: row.isHostInteractive === 1,
    isolationVerified:
      row.isolationVerified === 1 ||
      isolationGuard.isVerified(dedupeKey) ||
      isolationGuard.isVerified(row.id),
    linkedTaskId: row.linkedTaskId,
    createdAt: new Date(row.createdAt),
  };
}

function toMessageModel(row: MessageRow): ExternalSessionMessage {
  return {
    id: row.id,
    sessionId: row.sessionId,
    actionType: row.actionType as ActionType,
    direction: row.direction as "outbound" | "inbound",
    content: row.content,
    status: row.status as ActionStatus,
    errorCode: (row.errorCode as ErrorCodeAction | null) ?? null,
    pathKind: row.pathKind as PathKind,
    fallbackNote: row.fallbackNote,
    confirmationKind:
      (row.confirmationKind as ExternalSessionMessage["confirmationKind"]) ??
      null,
    createdAt: new Date(row.createdAt),
    deliveredAt: row.deliveredAt ? new Date(row.deliveredAt) : null,
  };
}

function toEventModel(row: EventRow): ExternalSessionEvent {
  return {
    id: row.id,
    sessionId: row.sessionId,
    dedupeKey: row.dedupeKey,
    sourceRecordId: row.sourceRecordId,
    parentId: row.parentId,
    recordType: row.recordType,
    role: row.role,
    kind: row.kind,
    content: row.content,
    cwd: row.cwd,
    sourceTs: row.sourceTs ? new Date(row.sourceTs) : null,
    createdAt: new Date(row.createdAt),
  };
}

export interface EventInsertInput {
  sessionId: string;
  dedupeKey: string;
  sourceRecordId?: string | null;
  parentId?: string | null;
  recordType: string;
  role?: string | null;
  kind: string;
  content?: string | null;
  cwd?: string | null;
  sourceTs?: string | null;
}

export interface MessageInsertInput {
  sessionId: string;
  actionType: ActionType;
  direction: "outbound" | "inbound";
  content?: string | null;
  status: ActionStatus;
  errorCode?: ErrorCodeAction | null;
  pathKind: PathKind;
  fallbackNote?: string | null;
  confirmationKind?: ExternalSessionMessage["confirmationKind"] | null;
}

export class LiveSessionStore {
  /** 按 dedupeKey upsert；stale 只由 markStale 标记，绝不删除行 */
  async upsert(
    session: DiscoveredSession,
    capabilities?: Capability[],
    channel?: {
      readChannelState?: ReadChannelState;
      controlAuthState?: AuthState;
      capabilityNotes?: string | null;
    },
  ): Promise<ExternalSession> {
    const now = new Date().toISOString();
    const dedupeKey = buildDedupeKey(session.source, session.externalSessionId);
    const existingRows = await db
      .select()
      .from(externalSessions)
      .where(
        and(
          eq(externalSessions.source, session.source),
          eq(externalSessions.externalSessionId, session.externalSessionId),
        ),
      );
    const existing = existingRows.length > 0 ? existingRows[0] : null;
    const id = existing?.id ?? `exs_${crypto.randomUUID()}`;
    const config = getCachedConfig(session.source);
    const hostInteractive = isolationGuard.isHostInteractive(session);
    const isolationVerified =
      existing?.isolationVerified === 1 ||
      isolationGuard.isVerified(dedupeKey) ||
      isolationGuard.isVerified(id);

    const values = {
      id,
      source: session.source,
      externalSessionId: session.externalSessionId,
      title: session.title,
      sourceStatus: session.sourceStatus,
      normalizedState: session.normalizedState,
      cwd: session.cwd,
      endpoint: session.endpoint,
      pid: session.pid,
      startedAt: session.startedAt,
      updatedAt: session.updatedAt || now,
      lastSeenAt: session.lastSeenAt || now,
      lastHeartbeat: session.lastHeartbeat,
      capabilities: JSON.stringify(
        capabilities ??
          (existing ? safeCapabilities(existing.capabilities) : []),
      ),
      readChannelState: channel?.readChannelState ?? session.readChannelState,
      // 控制鉴权初始 unknown，绝不预填 ok；后续由 ProbeService 更新
      controlAuthState:
        channel?.controlAuthState ?? existing?.controlAuthState ?? "unknown",
      capabilityNotes: channel?.capabilityNotes ?? session.capabilityNotes,
      isStale: existing?.isStale ?? 0,
      transcriptMode: config.transcriptMode,
      storeTranscript: config.storeTranscript ? 1 : 0,
      isHostInteractive: hostInteractive ? 1 : 0,
      isolationVerified: isolationVerified ? 1 : 0,
      linkedTaskId: existing?.linkedTaskId ?? null,
      createdAt: existing?.createdAt ?? now,
    };

    await db
      .insert(externalSessions)
      .values(values)
      .onConflictDoUpdate({
        target: [externalSessions.source, externalSessions.externalSessionId],
        // 不覆盖 id / createdAt / isolationVerified / isStale（保留快照与验证标记）
        set: {
          title: values.title,
          sourceStatus: values.sourceStatus,
          normalizedState: values.normalizedState,
          cwd: values.cwd,
          endpoint: values.endpoint,
          pid: values.pid,
          startedAt: values.startedAt,
          updatedAt: values.updatedAt,
          lastSeenAt: values.lastSeenAt,
          lastHeartbeat: values.lastHeartbeat,
          capabilities: values.capabilities,
          readChannelState: values.readChannelState,
          capabilityNotes: values.capabilityNotes,
          transcriptMode: values.transcriptMode,
          storeTranscript: values.storeTranscript,
          isHostInteractive: values.isHostInteractive,
        },
      });

    const rows = await db
      .select()
      .from(externalSessions)
      .where(eq(externalSessions.id, id));
    return toSessionModel(rows[0]);
  }

  async list(options: ListSessionsOptions = {}): Promise<ExternalSession[]> {
    return (await this.listWithCounts(options)).sessions;
  }

  /**
   * 零删行过滤：mock / 未启用源只在查询层隐藏，数据库历史行完整保留。
   * 计数基于过滤后的已启用源全集（不受 includeStale / limit 影响）。
   */
  async listWithCounts(
    options: ListSessionsOptions = {},
  ): Promise<ListSessionsResult> {
    const filters: SQL[] = [];
    if (options.source !== undefined) {
      filters.push(eq(externalSessions.source, options.source));
    }
    const excluded = Array.from(
      new Set<string>([
        ...(options.excludeSources ?? []),
        ...(isMockSourceEnabled() ? [] : ["mock"]),
      ]),
    );
    if (excluded.length > 0) {
      filters.push(notInArray(externalSessions.source, excluded));
    }
    const where = filters.length > 0 ? and(...filters) : undefined;

    const allRows = await db
      .select()
      .from(externalSessions)
      .where(where)
      .orderBy(asc(externalSessions.isStale), desc(externalSessions.updatedAt));
    const allSessions = allRows.map(toSessionModel);
    const filteredSessions =
      options.includeStale === false
        ? allSessions.filter((session) => !session.isStale)
        : allSessions;
    const limit =
      options.limit === undefined
        ? undefined
        : Math.min(500, Math.max(1, Math.trunc(options.limit)));
    return {
      sessions:
        limit === undefined
          ? filteredSessions
          : filteredSessions.slice(0, limit),
      totalCount: allSessions.length,
      staleCount: allSessions.filter((session) => session.isStale).length,
    };
  }

  async get(id: string): Promise<ExternalSession | null> {
    const rows = await db
      .select()
      .from(externalSessions)
      .where(eq(externalSessions.id, id));
    return rows.length > 0 ? toSessionModel(rows[0]) : null;
  }

  async getByDedupeKey(key: string): Promise<ExternalSession | null> {
    const sessions = await this.list();
    return sessions.find((session) => session.dedupeKey === key) ?? null;
  }

  async setCapabilities(id: string, capabilities: Capability[]): Promise<void> {
    await db
      .update(externalSessions)
      .set({ capabilities: JSON.stringify(capabilities) })
      .where(eq(externalSessions.id, id));
  }

  /** 只读 / 控制链路状态分离更新（AC-11 收窄：不把整卡降级） */
  async updateChannelStates(
    source: string,
    patch: {
      readChannelState?: ReadChannelState;
      controlAuthState?: AuthState;
      capabilityNotes?: string | null;
    },
  ): Promise<void> {
    const set: Record<string, unknown> = {};
    if (patch.readChannelState !== undefined) {
      set.readChannelState = patch.readChannelState;
    }
    if (patch.controlAuthState !== undefined) {
      set.controlAuthState = patch.controlAuthState;
    }
    if (patch.capabilityNotes !== undefined) {
      set.capabilityNotes = patch.capabilityNotes;
    }
    if (Object.keys(set).length === 0) {
      return;
    }
    await db
      .update(externalSessions)
      .set(set)
      .where(eq(externalSessions.source, source));
  }

  /** stale 只标记，永不删行 */
  async markStale(id: string, stale: boolean): Promise<void> {
    await db
      .update(externalSessions)
      .set({ isStale: stale ? 1 : 0 })
      .where(eq(externalSessions.id, id));
  }

  async markIsolationVerified(id: string): Promise<void> {
    await db
      .update(externalSessions)
      .set({ isolationVerified: 1 })
      .where(eq(externalSessions.id, id));
  }

  async insertMessage(
    input: MessageInsertInput,
  ): Promise<ExternalSessionMessage> {
    const id = `exm_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    await db.insert(externalSessionMessages).values({
      id,
      sessionId: input.sessionId,
      actionType: input.actionType,
      direction: input.direction,
      content: input.content ?? null,
      status: input.status,
      errorCode: input.errorCode ?? null,
      pathKind: input.pathKind,
      fallbackNote: input.fallbackNote ?? null,
      confirmationKind: input.confirmationKind ?? null,
      createdAt: now,
      deliveredAt: null,
    });
    const rows = await db
      .select()
      .from(externalSessionMessages)
      .where(eq(externalSessionMessages.id, id));
    return toMessageModel(rows[0]);
  }

  async finalizeAction(
    id: string,
    patch: ActionFinalPatch,
  ): Promise<ExternalSessionMessage | null> {
    const set: Record<string, unknown> = { status: patch.status };
    if (patch.errorCode !== undefined) {
      set.errorCode = patch.errorCode;
    }
    if (patch.pathKind !== undefined) {
      set.pathKind = patch.pathKind;
    }
    if (patch.fallbackNote !== undefined) {
      set.fallbackNote = patch.fallbackNote;
    }
    if (patch.confirmationKind !== undefined) {
      set.confirmationKind = patch.confirmationKind;
    }
    if (patch.deliveredAt !== undefined) {
      set.deliveredAt = patch.deliveredAt;
    }
    await db
      .update(externalSessionMessages)
      .set(set)
      .where(eq(externalSessionMessages.id, id));
    const rows = await db
      .select()
      .from(externalSessionMessages)
      .where(eq(externalSessionMessages.id, id));
    return rows.length > 0 ? toMessageModel(rows[0]) : null;
  }

  async findPendingOlderThan(ms: number): Promise<ExternalSessionMessage[]> {
    const cutoff = new Date(Date.now() - ms).toISOString();
    const rows = await db
      .select()
      .from(externalSessionMessages)
      .where(
        and(
          eq(externalSessionMessages.status, "pending"),
          lt(externalSessionMessages.createdAt, cutoff),
        ),
      );
    return rows.map(toMessageModel);
  }

  async listMessages(sessionId: string): Promise<ExternalSessionMessage[]> {
    const rows = await db
      .select()
      .from(externalSessionMessages)
      .where(eq(externalSessionMessages.sessionId, sessionId))
      .orderBy(desc(externalSessionMessages.createdAt));
    return rows.map(toMessageModel);
  }

  /**
   * D-C 门控：
   * - `storeTranscript=false`（默认）：对话正文记录**不落库**（调用方即时推 SSE），
   *   只写状态事件且 `content=NULL`；库里保留控制动作与回执。
   * - `storeTranscript=true`：才落 `content`。
   */
  async insertEvent(
    ev: EventInsertInput,
    storeTranscript: boolean,
  ): Promise<ExternalSessionEvent | null> {
    const isTranscript = TRANSCRIPT_KINDS.has(ev.kind);
    if (isTranscript && !storeTranscript) {
      return null;
    }
    const id = `exe_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    await db
      .insert(externalSessionEvents)
      .values({
        id,
        sessionId: ev.sessionId,
        dedupeKey: ev.dedupeKey,
        sourceRecordId: ev.sourceRecordId ?? null,
        parentId: ev.parentId ?? null,
        recordType: ev.recordType,
        role: ev.role ?? null,
        kind: ev.kind,
        // 状态事件永远 content=NULL；只有显式开启才落正文
        content: storeTranscript ? (ev.content ?? null) : null,
        cwd: ev.cwd ?? null,
        sourceTs: ev.sourceTs ?? null,
        createdAt: now,
      })
      .onConflictDoNothing();
    const rows = await db
      .select()
      .from(externalSessionEvents)
      .where(
        and(
          eq(externalSessionEvents.sessionId, ev.sessionId),
          eq(externalSessionEvents.dedupeKey, ev.dedupeKey),
        ),
      );
    return rows.length > 0 ? toEventModel(rows[0]) : null;
  }

  async listEvents(
    sessionId: string,
    limit = 200,
  ): Promise<ExternalSessionEvent[]> {
    const rows = await db
      .select()
      .from(externalSessionEvents)
      .where(eq(externalSessionEvents.sessionId, sessionId))
      .orderBy(desc(externalSessionEvents.createdAt))
      .limit(limit);
    return rows.map(toEventModel);
  }

  // ---------------------------------------------------------------------------
  // 002-session-board-bridge（T007）：会话—任务弱关联的查询与写入
  // 全部为单语句、参数化、经 drizzle 表达式（无字符串拼接），无 returning() 依赖。
  // ---------------------------------------------------------------------------

  /**
   * 按 linked_task_id 反查会话（enrichment 人工关联侧）。
   * `includeStale === false` 时过滤 stale 行；默认返回全部。
   */
  async listByLinkedTaskIds(
    taskIds: string[],
    opts: { includeStale?: boolean } = {},
  ): Promise<ExternalSession[]> {
    if (taskIds.length === 0) {
      return [];
    }
    const filters: SQL[] = [inArray(externalSessions.linkedTaskId, taskIds)];
    if (opts.includeStale === false) {
      filters.push(eq(externalSessions.isStale, 0));
    }
    const rows = await db
      .select()
      .from(externalSessions)
      .where(and(...filters));
    return rows.map(toSessionModel);
  }

  /**
   * 按 source + externalSessionId 反查（推断侧：claude-code 会话按任务 session_id 精确匹配）。
   * 默认过滤 stale 行（推断只针对活跃会话）；`includeStale` 覆盖。
   */
  async listByExternalSessionIds(
    source: string,
    ids: string[],
    opts: { includeStale?: boolean } = {},
  ): Promise<ExternalSession[]> {
    if (ids.length === 0) {
      return [];
    }
    const filters: SQL[] = [
      eq(externalSessions.source, source),
      inArray(externalSessions.externalSessionId, ids),
    ];
    if (opts.includeStale !== true) {
      filters.push(eq(externalSessions.isStale, 0));
    }
    const rows = await db
      .select()
      .from(externalSessions)
      .where(and(...filters));
    return rows.map(toSessionModel);
  }

  /**
   * 幂等人工关联的同步内核（供显式事务调用：D4 回调内必须完全同步）。
   * 条件 `WHERE id = :id AND (linked_task_id IS NULL OR linked_task_id = :taskId)`。
   * - 同一任务重复 relink → changes=1（幂等 200）；
   * - 已关联其他任务 → changes=0（调用方据此返回 409 ALREADY_LINKED）；
   * - 任何情况不删除会话行。返回 .run().changes 与同一事务内读回的会话行。
   */
  linkTaskSync(
    tx: typeof db,
    sessionId: string,
    taskId: string,
  ): LinkTaskResult {
    // drizzle 0.44 的 builder.run() 类型为 void，但 bun:sqlite 运行时返回
    // { changes, lastInsertRowid }（T004 探针已证实）。在类型边界显式断言，
    // 保持 SQL 完全参数化、单语句、无 returning() 依赖。
    const result = tx
      .update(externalSessions)
      .set({ linkedTaskId: taskId })
      .where(
        and(
          eq(externalSessions.id, sessionId),
          or(
            isNull(externalSessions.linkedTaskId),
            eq(externalSessions.linkedTaskId, taskId),
          ),
        ),
      )
      .run() as unknown as Changes;
    const row = tx
      .select()
      .from(externalSessions)
      .where(eq(externalSessions.id, sessionId))
      .get();
    return {
      affected: result.changes,
      row: row ? toSessionModel(row) : null,
    };
  }

  /** UPDATE 与读回在同一显式事务内完成，中间不让出事件循环。 */
  async linkTask(sessionId: string, taskId: string): Promise<LinkTaskResult> {
    return withExplicitTransaction((tx) =>
      this.linkTaskSync(tx, sessionId, taskId),
    );
  }

  /**
   * 幂等解除：单条条件 UPDATE 只清空 linked_task_id，不删除会话。
   * `linked_task_id IS NOT NULL` 让"是否真正解除了关联"由 changes 原子判定，
   * 避免先读后写之间的竞态。
   */
  async unlinkTask(sessionId: string): Promise<{ unlinked: boolean }> {
    const result = (await db
      .update(externalSessions)
      .set({ linkedTaskId: null })
      .where(
        and(
          eq(externalSessions.id, sessionId),
          isNotNull(externalSessions.linkedTaskId),
        ),
      )
      .run()) as unknown as Changes;
    return { unlinked: result.changes === 1 };
  }

  /** 删除清理的同步内核：把指向给定任务 id 的弱引用置空（D4 事务内调用）。 */
  clearLinksForTaskIdsSync(tx: typeof db, taskIds: string[]): void {
    if (taskIds.length === 0) {
      return;
    }
    tx.update(externalSessions)
      .set({ linkedTaskId: null })
      .where(inArray(externalSessions.linkedTaskId, taskIds))
      .run();
  }

  /** 仅供测试清理新表数据，绝不触碰 tasks 等既有表 */
  async clearAll(): Promise<void> {
    await db.delete(externalSessionEvents);
    await db.delete(externalSessionMessages);
    await db.delete(externalSessions);
  }
}

export const liveSessionStore = new LiveSessionStore();
