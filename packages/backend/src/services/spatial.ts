import { asc, eq, inArray, sql } from "drizzle-orm";
import {
  BatchUpdatePositionsInput,
  type BatchUpdatePositionsItem,
  SPATIAL_ZINDEX_MAX,
  type SpatialEvent,
  type TaskSpatialPosition,
  UpdateTaskPositionInput,
} from "../../../shared/index.js";
import { db, withExplicitTransaction } from "../db/client";
import { taskSpatialPositions, tasks } from "../db/schema";
import { createEventBus } from "../lib/sse";

export const spatialEventSubscriptionKey = "spatial";
const spatialEventBus = createEventBus<SpatialEvent>();

export function subscribeSpatialEvent(
  callback: (event: SpatialEvent) => void,
): () => void {
  return spatialEventBus.subscribe(spatialEventSubscriptionKey, callback);
}

export function broadcastSpatialEvent(event: SpatialEvent): void {
  spatialEventBus.broadcast(spatialEventSubscriptionKey, event);
}

export function broadcastSpatialPositionsDeleted(
  taskIds: readonly string[],
  deletedAt = new Date().toISOString(),
): void {
  if (taskIds.length === 0) {
    return;
  }
  broadcastSpatialEvent({
    type: "spatial-position-deleted",
    taskIds: [...taskIds],
    deletedAt,
  });
}

export type SpatialServiceErrorCode = "BAD_REQUEST" | "NOT_FOUND";

export type SpatialServiceResult<T> =
  | { data: T; error?: never }
  | {
      data?: never;
      error: { code: SpatialServiceErrorCode; message: string };
    };

class SpatialNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpatialNotFoundError";
  }
}

function formatValidationIssues(
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>,
): string {
  return issues
    .map((issue) => {
      const path = issue.path.map(String).join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

/**
 * 严格只读查询持久化空间坐标（单条 SQL，零推测写库）。
 */
export function listSpatialPositions(
  repositoryId?: string,
): TaskSpatialPosition[] {
  const trimmedRepoId = repositoryId?.trim();
  if (trimmedRepoId) {
    return db
      .select({
        taskId: taskSpatialPositions.taskId,
        x: taskSpatialPositions.x,
        y: taskSpatialPositions.y,
        zIndex: taskSpatialPositions.zIndex,
        updatedAt: taskSpatialPositions.updatedAt,
      })
      .from(taskSpatialPositions)
      .innerJoin(tasks, eq(taskSpatialPositions.taskId, tasks.id))
      .where(eq(tasks.repositoryId, trimmedRepoId))
      .orderBy(
        asc(taskSpatialPositions.zIndex),
        asc(taskSpatialPositions.taskId),
      )
      .all();
  }

  return db
    .select({
      taskId: taskSpatialPositions.taskId,
      x: taskSpatialPositions.x,
      y: taskSpatialPositions.y,
      zIndex: taskSpatialPositions.zIndex,
      updatedAt: taskSpatialPositions.updatedAt,
    })
    .from(taskSpatialPositions)
    .innerJoin(tasks, eq(taskSpatialPositions.taskId, tasks.id))
    .orderBy(asc(taskSpatialPositions.zIndex), asc(taskSpatialPositions.taskId))
    .all();
}

/**
 * 单条任务空间坐标 Upsert（D4 同步事务；绝不修改 tasks 表任何字段）。
 */
export function upsertSpatialPosition(
  taskId: string,
  rawInput: unknown,
): SpatialServiceResult<TaskSpatialPosition> {
  const normalizedTaskId = taskId.trim();
  if (!normalizedTaskId) {
    return {
      error: { code: "BAD_REQUEST", message: "taskId must be non-empty" },
    };
  }

  const parsed = UpdateTaskPositionInput.safeParse(rawInput);
  if (!parsed.success) {
    return {
      error: {
        code: "BAD_REQUEST",
        message: formatValidationIssues(parsed.error.issues),
      },
    };
  }

  const now = new Date().toISOString();

  try {
    const position = withExplicitTransaction((tx) => {
      const existingTask = tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, normalizedTaskId))
        .get();

      if (!existingTask) {
        throw new SpatialNotFoundError("Task not found");
      }

      let resolvedZIndex = parsed.data.zIndex;
      if (resolvedZIndex === undefined) {
        const maxRow = tx
          .select({
            maxZ: sql<number>`coalesce(max(${taskSpatialPositions.zIndex}), 0)`,
          })
          .from(taskSpatialPositions)
          .get();
        const currentMax = maxRow?.maxZ ?? 0;
        resolvedZIndex = Math.min(
          SPATIAL_ZINDEX_MAX,
          Math.max(0, currentMax + 1),
        );
      }

      const nextRow: TaskSpatialPosition = {
        taskId: normalizedTaskId,
        x: parsed.data.x,
        y: parsed.data.y,
        zIndex: resolvedZIndex,
        updatedAt: now,
      };

      tx.insert(taskSpatialPositions)
        .values(nextRow)
        .onConflictDoUpdate({
          target: taskSpatialPositions.taskId,
          set: {
            x: nextRow.x,
            y: nextRow.y,
            zIndex: nextRow.zIndex,
            updatedAt: nextRow.updatedAt,
          },
        })
        .run();

      return nextRow;
    });

    broadcastSpatialEvent({
      type: "spatial-position-updated",
      position,
    });

    return { data: position };
  } catch (error) {
    if (error instanceof SpatialNotFoundError) {
      return { error: { code: "NOT_FOUND", message: error.message } };
    }
    throw error;
  }
}

/**
 * 批量原子 Upsert 多张卡片空间坐标（D4 同步事务：任一 taskId 缺失则全量回滚且零广播）。
 */
export function batchUpsertSpatialPositions(
  items: readonly BatchUpdatePositionsItem[],
): SpatialServiceResult<TaskSpatialPosition[]> {
  const parsed = BatchUpdatePositionsInput.safeParse({ positions: items });
  if (!parsed.success) {
    return {
      error: {
        code: "BAD_REQUEST",
        message: formatValidationIssues(parsed.error.issues),
      },
    };
  }

  // 若数组内包含重复 taskId，按后写覆盖前写去重
  const deduped = new Map<string, BatchUpdatePositionsItem>();
  for (const item of parsed.data.positions) {
    const normalizedId = item.taskId.trim();
    if (!normalizedId) {
      return {
        error: { code: "BAD_REQUEST", message: "taskId must be non-empty" },
      };
    }
    if (deduped.has(normalizedId)) {
      deduped.delete(normalizedId);
    }
    deduped.set(normalizedId, { ...item, taskId: normalizedId });
  }

  const uniqueTaskIds = Array.from(deduped.keys());
  const now = new Date().toISOString();

  try {
    const positions = withExplicitTransaction((tx) => {
      const existingRows = tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(inArray(tasks.id, uniqueTaskIds))
        .all();

      const existingIds = new Set(existingRows.map((row) => row.id));
      const missingIds = uniqueTaskIds.filter((id) => !existingIds.has(id));
      if (missingIds.length > 0) {
        throw new SpatialNotFoundError(
          `Task not found: ${missingIds.join(", ")}`,
        );
      }

      let currentMaxZ = 0;
      const needsAutoZ = Array.from(deduped.values()).some(
        (item) => item.zIndex === undefined,
      );
      if (needsAutoZ) {
        const maxRow = tx
          .select({
            maxZ: sql<number>`coalesce(max(${taskSpatialPositions.zIndex}), 0)`,
          })
          .from(taskSpatialPositions)
          .get();
        currentMaxZ = maxRow?.maxZ ?? 0;
        for (const item of deduped.values()) {
          if (item.zIndex !== undefined && item.zIndex > currentMaxZ) {
            currentMaxZ = item.zIndex;
          }
        }
      }

      const persisted: TaskSpatialPosition[] = [];
      for (const item of deduped.values()) {
        let resolvedZIndex = item.zIndex;
        if (resolvedZIndex === undefined) {
          currentMaxZ = Math.min(
            SPATIAL_ZINDEX_MAX,
            Math.max(0, currentMaxZ + 1),
          );
          resolvedZIndex = currentMaxZ;
        } else if (resolvedZIndex > currentMaxZ) {
          currentMaxZ = resolvedZIndex;
        }

        const nextRow: TaskSpatialPosition = {
          taskId: item.taskId,
          x: item.x,
          y: item.y,
          zIndex: resolvedZIndex,
          updatedAt: now,
        };

        tx.insert(taskSpatialPositions)
          .values(nextRow)
          .onConflictDoUpdate({
            target: taskSpatialPositions.taskId,
            set: {
              x: nextRow.x,
              y: nextRow.y,
              zIndex: nextRow.zIndex,
              updatedAt: nextRow.updatedAt,
            },
          })
          .run();

        persisted.push(nextRow);
      }

      return persisted;
    });

    broadcastSpatialEvent({
      type: "spatial-positions-batch-updated",
      positions,
    });

    return { data: positions };
  } catch (error) {
    if (error instanceof SpatialNotFoundError) {
      return { error: { code: "NOT_FOUND", message: error.message } };
    }
    throw error;
  }
}

/**
 * 重置（删除）单张任务卡片的持久化空间坐标。
 */
export function deleteSpatialPosition(
  taskId: string,
): SpatialServiceResult<{ deleted: true; taskId: string }> {
  const normalizedTaskId = taskId.trim();
  if (!normalizedTaskId) {
    return {
      error: { code: "BAD_REQUEST", message: "taskId must be non-empty" },
    };
  }

  const deletedIds = withExplicitTransaction((tx) =>
    deleteSpatialPositionsSync(tx, [normalizedTaskId]),
  );

  if (deletedIds.length === 0) {
    return {
      error: { code: "NOT_FOUND", message: "Spatial position not found" },
    };
  }

  broadcastSpatialPositionsDeleted(deletedIds);
  return { data: { deleted: true, taskId: normalizedTaskId } };
}

/**
 * D4 同步事务内显式清理给定任务集合的空间坐标，返回实际被删除的 taskId 列表。
 */
export function deleteSpatialPositionsSync(
  tx: typeof db,
  taskIds: readonly string[],
): string[] {
  if (taskIds.length === 0) {
    return [];
  }

  const existing = tx
    .select({ taskId: taskSpatialPositions.taskId })
    .from(taskSpatialPositions)
    .where(inArray(taskSpatialPositions.taskId, [...taskIds]))
    .all();

  if (existing.length === 0) {
    return [];
  }

  const deletedIds = existing.map((row) => row.taskId);
  tx.delete(taskSpatialPositions)
    .where(inArray(taskSpatialPositions.taskId, deletedIds))
    .run();

  return deletedIds;
}
