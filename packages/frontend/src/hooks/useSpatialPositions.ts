import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type BatchUpdatePositionsItem,
  computeDefaultLayout,
  resolveTaskPositions,
  SPATIAL_BATCH_MAX_ITEMS,
  SPATIAL_ZINDEX_MAX,
  type SpatialEvent,
  type SpatialLayoutTaskInput,
  type TaskSpatialPosition,
} from "shared";
import useSWR from "swr";
import {
  batchUpsertSpatialPositions,
  deleteSpatialPosition,
  getSpatialPositions,
  getSpatialPositionsPath,
  getSpatialStreamUrl,
  parseSpatialEvent,
  upsertSpatialPosition,
} from "../api/spatial";
import { type EventHandler, useEventSource } from "./useEventSource";

function upsertInList(
  list: readonly TaskSpatialPosition[],
  entry: TaskSpatialPosition,
): TaskSpatialPosition[] {
  const idx = list.findIndex((item) => item.taskId === entry.taskId);
  if (idx === -1) {
    return [...list, entry];
  }
  const next = [...list];
  next[idx] = entry;
  return next;
}

function upsertManyInList(
  list: readonly TaskSpatialPosition[],
  entries: readonly TaskSpatialPosition[],
  suppressedTaskId: string | null,
): TaskSpatialPosition[] {
  if (entries.length === 0) {
    return [...list];
  }
  const map = new Map<string, TaskSpatialPosition>();
  for (const item of list) {
    map.set(item.taskId, item);
  }
  let changed = false;
  for (const entry of entries) {
    if (suppressedTaskId && entry.taskId === suppressedTaskId) {
      continue;
    }
    map.set(entry.taskId, entry);
    changed = true;
  }
  return changed ? Array.from(map.values()) : [...list];
}

function removeFromList(
  list: readonly TaskSpatialPosition[],
  taskIds: readonly string[],
): TaskSpatialPosition[] {
  if (taskIds.length === 0) {
    return [...list];
  }
  const toRemove = new Set(taskIds);
  let removed = false;
  const next = list.filter((item) => {
    if (toRemove.has(item.taskId)) {
      removed = true;
      return false;
    }
    return true;
  });
  return removed ? next : [...list];
}

function getNextOptimisticZIndex(list: readonly TaskSpatialPosition[]): number {
  let maxZ = 0;
  for (const item of list) {
    if (item.zIndex > maxZ) {
      maxZ = item.zIndex;
    }
  }
  return Math.min(SPATIAL_ZINDEX_MAX, maxZ + 1);
}

function extractErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return fallback;
}

export interface UseSpatialPositionsOptions {
  tasks: readonly SpatialLayoutTaskInput[];
  repositoryId?: string;
  enabled?: boolean;
}

/**
 * Spatial positions state manager:
 * - SWR snapshot for `GET /v1/spatial/positions` (strictly read-only, zero speculative DB writes)
 * - Deterministic in-memory fallback via `resolveTaskPositions`
 * - Optimistic single/batch persistence with targeted per-card rollback & error reporting
 * - Incremental SSE sync via `GET /v1/spatial/stream` with `activeDragTaskId` echo suppression
 */
export function useSpatialPositions({
  tasks,
  repositoryId,
  enabled = true,
}: UseSpatialPositionsOptions) {
  const swrKey = enabled ? getSpatialPositionsPath(repositoryId) : null;
  const swrKeyRef = useRef<string | null>(swrKey);
  swrKeyRef.current = swrKey;

  // Echo suppression & concurrency control seams:
  // - activeDragTaskIdRef: card currently dragged by pointer
  // - pendingSaveCountByTaskIdRef: ref-counted in-flight writes per task (handles overlapping saves)
  // - saveSeqByTaskIdRef / confirmedSeqByTaskIdRef: per-task monotonic write sequence numbers
  // - confirmedByTaskIdRef: last server-confirmed snapshot per task for safe targeted rollback
  const activeDragTaskIdRef = useRef<string | null>(null);
  const pendingSaveCountByTaskIdRef = useRef<Map<string, number>>(new Map());
  const saveSeqByTaskIdRef = useRef<Map<string, number>>(new Map());
  const confirmedSeqByTaskIdRef = useRef<Map<string, number>>(new Map());
  const confirmedByTaskIdRef = useRef<Map<string, TaskSpatialPosition>>(
    new Map(),
  );
  const hasHydratedRef = useRef(false);

  const fetchPositions = useCallback(async () => {
    const requestedKey = getSpatialPositionsPath(repositoryId);
    const seqBeforeFetch = new Map(confirmedSeqByTaskIdRef.current);
    const result = await getSpatialPositions(repositoryId);
    if (swrKeyRef.current !== requestedKey) {
      return result;
    }
    const resultById = new Map<string, TaskSpatialPosition>();
    for (const item of result) {
      resultById.set(item.taskId, item);
    }

    const nextConfirmed = new Map<string, TaskSpatialPosition>();
    for (const [taskId, item] of resultById) {
      const currentConfirmedSeq =
        confirmedSeqByTaskIdRef.current.get(taskId) ?? 0;
      const beforeSeq = seqBeforeFetch.get(taskId) ?? 0;
      if (currentConfirmedSeq > beforeSeq) {
        const newer = confirmedByTaskIdRef.current.get(taskId);
        if (newer) {
          nextConfirmed.set(taskId, newer);
        }
      } else {
        nextConfirmed.set(taskId, item);
      }
    }
    for (const [taskId, item] of confirmedByTaskIdRef.current) {
      if (!resultById.has(taskId)) {
        const currentConfirmedSeq =
          confirmedSeqByTaskIdRef.current.get(taskId) ?? 0;
        const beforeSeq = seqBeforeFetch.get(taskId) ?? 0;
        if (currentConfirmedSeq > beforeSeq) {
          nextConfirmed.set(taskId, item);
        }
      }
    }

    confirmedByTaskIdRef.current = nextConfirmed;
    hasHydratedRef.current = true;
    return Array.from(nextConfirmed.values());
  }, [repositoryId]);

  const { data, isLoading, mutate } = useSWR<TaskSpatialPosition[]>(
    swrKey,
    fetchPositions,
    {
      suspense: false,
      revalidateOnFocus: false,
    },
  );

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isArranging, setIsArranging] = useState(false);

  const dataRef = useRef<TaskSpatialPosition[] | undefined>(data);
  dataRef.current = data;

  const persistedPositions = data ?? [];
  const persistedRef = useRef<TaskSpatialPosition[]>(persistedPositions);
  persistedRef.current = persistedPositions;

  // Reset/seed hydration and confirmed snapshot when switching SWR key (e.g. scope/repo change)
  const prevSwrKeyRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const isKeyChange =
      prevSwrKeyRef.current !== undefined && prevSwrKeyRef.current !== swrKey;
    prevSwrKeyRef.current = swrKey;

    if (isKeyChange) {
      pendingSaveCountByTaskIdRef.current.clear();
      confirmedByTaskIdRef.current = new Map();
      hasHydratedRef.current = false;
    }

    const cached = dataRef.current;
    if (cached !== undefined && !hasHydratedRef.current) {
      const nextConfirmed = new Map<string, TaskSpatialPosition>();
      for (const item of cached) {
        nextConfirmed.set(item.taskId, item);
      }
      confirmedByTaskIdRef.current = nextConfirmed;
      hasHydratedRef.current = true;
    }
  }, [swrKey]);

  // Track mutate via ref so useEventSource listeners never read a stale closure
  const mutateRef = useRef(mutate);
  mutateRef.current = mutate;

  // Track whether repository-scoped filtering applies to incoming SSE updates
  const repositoryIdRef = useRef(repositoryId);
  repositoryIdRef.current = repositoryId;

  const taskIdSetRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    taskIdSetRef.current = new Set(tasks.map((t) => t.id));
  }, [tasks]);

  const setActiveDragTaskId = useCallback((taskId: string | null) => {
    activeDragTaskIdRef.current = taskId;
  }, []);

  const beginPendingSave = useCallback((taskId: string): number => {
    const nextSeq = (saveSeqByTaskIdRef.current.get(taskId) ?? 0) + 1;
    saveSeqByTaskIdRef.current.set(taskId, nextSeq);
    const nextCount =
      (pendingSaveCountByTaskIdRef.current.get(taskId) ?? 0) + 1;
    pendingSaveCountByTaskIdRef.current.set(taskId, nextCount);
    return nextSeq;
  }, []);

  const endPendingSave = useCallback((taskId: string) => {
    const prev = pendingSaveCountByTaskIdRef.current.get(taskId) ?? 0;
    if (prev <= 1) {
      pendingSaveCountByTaskIdRef.current.delete(taskId);
    } else {
      pendingSaveCountByTaskIdRef.current.set(taskId, prev - 1);
    }
  }, []);

  const isSuppressedTask = useCallback((taskId: string): boolean => {
    return (
      activeDragTaskIdRef.current === taskId ||
      (pendingSaveCountByTaskIdRef.current.get(taskId) ?? 0) > 0
    );
  }, []);

  const applySpatialEvent = useCallback(
    (event: SpatialEvent) => {
      if (event.type === "spatial-position-updated") {
        const pos = event.position;
        if (isSuppressedTask(pos.taskId)) {
          return;
        }
        if (
          repositoryIdRef.current &&
          !taskIdSetRef.current.has(pos.taskId) &&
          !persistedRef.current.some((item) => item.taskId === pos.taskId)
        ) {
          return;
        }
        if (!hasHydratedRef.current) {
          mutateRef.current();
          return;
        }
        confirmedByTaskIdRef.current.set(pos.taskId, pos);
        mutateRef.current(
          (current) =>
            current === undefined ? current : upsertInList(current, pos),
          { revalidate: false },
        );
        return;
      }

      if (event.type === "spatial-positions-batch-updated") {
        const incoming = repositoryIdRef.current
          ? event.positions.filter(
              (pos) =>
                taskIdSetRef.current.has(pos.taskId) ||
                persistedRef.current.some((item) => item.taskId === pos.taskId),
            )
          : event.positions;
        if (incoming.length === 0) {
          return;
        }
        const filtered = incoming.filter(
          (pos) => !isSuppressedTask(pos.taskId),
        );
        if (filtered.length === 0) {
          return;
        }
        if (!hasHydratedRef.current) {
          mutateRef.current();
          return;
        }
        for (const pos of filtered) {
          confirmedByTaskIdRef.current.set(pos.taskId, pos);
        }
        mutateRef.current(
          (current) =>
            current === undefined
              ? current
              : upsertManyInList(current, filtered, null),
          { revalidate: false },
        );
        return;
      }

      if (event.type === "spatial-position-deleted") {
        if (!hasHydratedRef.current) {
          mutateRef.current();
          return;
        }
        const unsuppressedIds = event.taskIds.filter(
          (id) => !isSuppressedTask(id),
        );
        if (unsuppressedIds.length === 0) {
          return;
        }
        for (const id of unsuppressedIds) {
          confirmedByTaskIdRef.current.delete(id);
        }
        mutateRef.current(
          (current) =>
            current === undefined
              ? current
              : removeFromList(current, unsuppressedIds),
          { revalidate: false },
        );
      }
    },
    [isSuppressedTask],
  );

  const applyEventRef = useRef(applySpatialEvent);
  applyEventRef.current = applySpatialEvent;

  const handleRawEvent = useCallback((raw: string) => {
    const event = parseSpatialEvent(raw);
    if (event) {
      applyEventRef.current(event);
    }
  }, []);

  const eventHandlers: EventHandler[] = useMemo(
    () => [
      { event: "spatial-position-updated", handler: handleRawEvent },
      { event: "spatial-positions-batch-updated", handler: handleRawEvent },
      { event: "spatial-position-deleted", handler: handleRawEvent },
    ],
    [handleRawEvent],
  );

  const { connected: streamConnected } = useEventSource(
    { url: getSpatialStreamUrl(), enabled },
    eventHandlers,
  );

  // Revalidate snapshot when SSE reconnects after a drop so missed events are caught up
  const hasConnectedOnceRef = useRef(false);
  const prevStreamConnectedRef = useRef(false);
  useEffect(() => {
    if (!enabled) {
      hasConnectedOnceRef.current = false;
      prevStreamConnectedRef.current = false;
      return;
    }

    if (streamConnected && !prevStreamConnectedRef.current) {
      if (hasConnectedOnceRef.current) {
        mutateRef.current();
      } else {
        hasConnectedOnceRef.current = true;
      }
    }
    prevStreamConnectedRef.current = streamConnected;
  }, [enabled, streamConnected]);

  const resolvedPositions = useMemo(
    () => resolveTaskPositions(tasks, persistedPositions),
    [tasks, persistedPositions],
  );

  const savePosition = useCallback(
    async (
      taskId: string,
      coords: { x: number; y: number; zIndex?: number },
    ) => {
      setErrorMessage(null);
      const roundedX = Math.round(coords.x * 100) / 100;
      const roundedY = Math.round(coords.y * 100) / 100;

      const wasUnhydrated = !hasHydratedRef.current;
      const currentSnapshot = persistedRef.current;

      const optimisticEntry: TaskSpatialPosition = {
        taskId,
        x: roundedX,
        y: roundedY,
        zIndex: coords.zIndex ?? getNextOptimisticZIndex(currentSnapshot),
        updatedAt: new Date().toISOString(),
      };

      const seq = beginPendingSave(taskId);
      // Optimistically update only this task's position in SWR cache
      await mutate((current) => upsertInList(current ?? [], optimisticEntry), {
        revalidate: false,
      });

      try {
        const saved = await upsertSpatialPosition(taskId, {
          x: roundedX,
          y: roundedY,
          ...(coords.zIndex === undefined ? {} : { zIndex: coords.zIndex }),
        });

        const prevConfirmedSeq =
          confirmedSeqByTaskIdRef.current.get(taskId) ?? 0;
        const isOutOfOrder = seq < prevConfirmedSeq;
        if (seq >= prevConfirmedSeq) {
          confirmedSeqByTaskIdRef.current.set(taskId, seq);
          confirmedByTaskIdRef.current.set(taskId, saved);
        }

        const isLatest = saveSeqByTaskIdRef.current.get(taskId) === seq;
        if (isLatest) {
          await mutate((current) => upsertInList(current ?? [], saved), {
            revalidate: wasUnhydrated,
          });
        } else if (
          isOutOfOrder &&
          (pendingSaveCountByTaskIdRef.current.get(taskId) ?? 0) <= 1
        ) {
          mutate();
        }
        return saved;
      } catch (error) {
        const isLatest = saveSeqByTaskIdRef.current.get(taskId) === seq;
        if (isLatest) {
          // Targeted rollback to last server-confirmed state without clobbering sibling updates
          const confirmedEntry =
            confirmedByTaskIdRef.current.get(taskId) ?? null;
          await mutate(
            (current) =>
              confirmedEntry
                ? upsertInList(current ?? [], confirmedEntry)
                : removeFromList(current ?? [], [taskId]),
            { revalidate: wasUnhydrated },
          );
          setErrorMessage(
            extractErrorMessage(
              error,
              "Failed to save card position. Reverted to previous position.",
            ),
          );
        }
        return null;
      } finally {
        endPendingSave(taskId);
      }
    },
    [beginPendingSave, endPendingSave, mutate],
  );

  const autoArrange = useCallback(async () => {
    if (tasks.length === 0) {
      return [];
    }

    setErrorMessage(null);
    setIsArranging(true);

    const wasUnhydrated = !hasHydratedRef.current;
    const layoutItems: BatchUpdatePositionsItem[] = computeDefaultLayout(tasks);
    const affectedIds = layoutItems.map((item) => item.taskId);

    const nowIso = new Date().toISOString();
    const optimisticPositions: TaskSpatialPosition[] = layoutItems.map(
      (item, index) => ({
        taskId: item.taskId,
        x: item.x,
        y: item.y,
        zIndex: item.zIndex ?? index + 1,
        updatedAt: nowIso,
      }),
    );

    const seqByTaskId = new Map<string, number>();
    for (const id of affectedIds) {
      seqByTaskId.set(id, beginPendingSave(id));
    }

    await mutate(
      (current) => upsertManyInList(current ?? [], optimisticPositions, null),
      { revalidate: false },
    );

    const savedAll: TaskSpatialPosition[] = [];
    try {
      for (let i = 0; i < layoutItems.length; i += SPATIAL_BATCH_MAX_ITEMS) {
        const chunk = layoutItems.slice(i, i + SPATIAL_BATCH_MAX_ITEMS);
        const savedChunk = await batchUpsertSpatialPositions(chunk);
        savedAll.push(...savedChunk);
      }

      const latestSaved: TaskSpatialPosition[] = [];
      for (const saved of savedAll) {
        const seq = seqByTaskId.get(saved.taskId) ?? 0;
        const prevConfirmedSeq =
          confirmedSeqByTaskIdRef.current.get(saved.taskId) ?? 0;
        if (seq >= prevConfirmedSeq) {
          confirmedSeqByTaskIdRef.current.set(saved.taskId, seq);
          confirmedByTaskIdRef.current.set(saved.taskId, saved);
        }
        if (saveSeqByTaskIdRef.current.get(saved.taskId) === seq) {
          latestSaved.push(saved);
        }
      }

      if (latestSaved.length > 0 || wasUnhydrated) {
        await mutate(
          (current) => upsertManyInList(current ?? [], latestSaved, null),
          { revalidate: wasUnhydrated },
        );
      }
      return savedAll;
    } catch (error) {
      for (const saved of savedAll) {
        const seq = seqByTaskId.get(saved.taskId) ?? 0;
        const prevConfirmedSeq =
          confirmedSeqByTaskIdRef.current.get(saved.taskId) ?? 0;
        if (seq >= prevConfirmedSeq) {
          confirmedSeqByTaskIdRef.current.set(saved.taskId, seq);
          confirmedByTaskIdRef.current.set(saved.taskId, saved);
        }
      }

      if (savedAll.length > 0 || wasUnhydrated) {
        // Reconcile from server when partial chunks already persisted or cache was unhydrated
        await mutate();
      } else {
        const rollbackIds = affectedIds.filter(
          (id) => saveSeqByTaskIdRef.current.get(id) === seqByTaskId.get(id),
        );
        const restoreEntries: TaskSpatialPosition[] = [];
        for (const id of rollbackIds) {
          const confirmed = confirmedByTaskIdRef.current.get(id);
          if (confirmed) {
            restoreEntries.push(confirmed);
          }
        }
        if (rollbackIds.length > 0) {
          await mutate(
            (current) => {
              const withoutAffected = removeFromList(
                current ?? [],
                rollbackIds,
              );
              return upsertManyInList(withoutAffected, restoreEntries, null);
            },
            { revalidate: false },
          );
        }
      }
      setErrorMessage(
        extractErrorMessage(
          error,
          "Failed to auto-arrange cards. Restored previous layout.",
        ),
      );
      return null;
    } finally {
      for (const id of affectedIds) {
        endPendingSave(id);
      }
      setIsArranging(false);
    }
  }, [beginPendingSave, endPendingSave, tasks, mutate]);

  const resetPosition = useCallback(
    async (taskId: string) => {
      setErrorMessage(null);
      const wasUnhydrated = !hasHydratedRef.current;
      const seq = beginPendingSave(taskId);

      await mutate((current) => removeFromList(current ?? [], [taskId]), {
        revalidate: false,
      });

      try {
        await deleteSpatialPosition(taskId);
        const prevConfirmedSeq =
          confirmedSeqByTaskIdRef.current.get(taskId) ?? 0;
        if (seq >= prevConfirmedSeq) {
          confirmedSeqByTaskIdRef.current.set(taskId, seq);
          confirmedByTaskIdRef.current.delete(taskId);
        }
        if (wasUnhydrated) {
          await mutate();
        }
      } catch (error) {
        if (saveSeqByTaskIdRef.current.get(taskId) === seq) {
          const confirmedEntry =
            confirmedByTaskIdRef.current.get(taskId) ?? null;
          if (confirmedEntry) {
            await mutate(
              (current) => upsertInList(current ?? [], confirmedEntry),
              { revalidate: wasUnhydrated },
            );
          } else if (wasUnhydrated) {
            await mutate();
          }
          setErrorMessage(
            extractErrorMessage(error, "Failed to reset card position."),
          );
        }
      } finally {
        endPendingSave(taskId);
      }
    },
    [beginPendingSave, endPendingSave, mutate],
  );

  const dismissError = useCallback(() => {
    setErrorMessage(null);
  }, []);

  return {
    persistedPositions,
    resolvedPositions,
    isLoading,
    isArranging,
    streamConnected,
    errorMessage,
    dismissError,
    activeDragTaskIdRef,
    setActiveDragTaskId,
    savePosition,
    autoArrange,
    resetPosition,
    mutatePositions: mutate,
  };
}
