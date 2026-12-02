import { z } from "zod";

export const SPATIAL_COORD_MIN = -100000;
export const SPATIAL_COORD_MAX = 100000;
export const SPATIAL_ZINDEX_MIN = 0;
export const SPATIAL_ZINDEX_MAX = 1000000000;
export const SPATIAL_ZOOM_MIN = 0.25;
export const SPATIAL_ZOOM_MAX = 2.0;

export const SPATIAL_CARD_WIDTH = 280;
export const SPATIAL_CARD_ESTIMATED_HEIGHT = 180;
export const SPATIAL_LANE_GAP_X = 64;
export const SPATIAL_CARD_GAP_Y = 24;
export const SPATIAL_ORIGIN_X = 48;
export const SPATIAL_ORIGIN_Y = 48;
export const SPATIAL_COLLISION_DISTANCE = 40;
export const SPATIAL_BATCH_MAX_ITEMS = 500;

export const SPATIAL_STATUS_LANES = [
  "TODO",
  "InProgress",
  "InReview",
  "Done",
] as const;

export type SpatialStatusLane = (typeof SPATIAL_STATUS_LANES)[number];

export const BoardViewMode = z.enum(["kanban", "spatial"]);
export type BoardViewMode = z.infer<typeof BoardViewMode>;

export const SpatialCoordinate = z
  .number()
  .finite()
  .min(SPATIAL_COORD_MIN)
  .max(SPATIAL_COORD_MAX);

export const SpatialZIndex = z
  .number()
  .int()
  .min(SPATIAL_ZINDEX_MIN)
  .max(SPATIAL_ZINDEX_MAX);

export const TaskSpatialPosition = z.object({
  taskId: z.string().min(1),
  x: SpatialCoordinate,
  y: SpatialCoordinate,
  zIndex: SpatialZIndex,
  updatedAt: z.string(),
});
export type TaskSpatialPosition = z.infer<typeof TaskSpatialPosition>;

export const UpdateTaskPositionInput = z.object({
  x: SpatialCoordinate,
  y: SpatialCoordinate,
  zIndex: SpatialZIndex.optional(),
});
export type UpdateTaskPositionInput = z.infer<typeof UpdateTaskPositionInput>;

export const BatchUpdatePositionsItem = z.object({
  taskId: z.string().min(1),
  x: SpatialCoordinate,
  y: SpatialCoordinate,
  zIndex: SpatialZIndex.optional(),
});
export type BatchUpdatePositionsItem = z.infer<typeof BatchUpdatePositionsItem>;

export const BatchUpdatePositionsInput = z.object({
  positions: z
    .array(BatchUpdatePositionsItem)
    .min(1)
    .max(SPATIAL_BATCH_MAX_ITEMS),
});
export type BatchUpdatePositionsInput = z.infer<
  typeof BatchUpdatePositionsInput
>;

export const SpatialPositionsResponse = z.object({
  positions: z.array(TaskSpatialPosition),
});
export type SpatialPositionsResponse = z.infer<typeof SpatialPositionsResponse>;

export interface SpatialPoint {
  x: number;
  y: number;
}

export interface SpatialRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SpatialViewport {
  panX: number;
  panY: number;
  zoom: number;
}

export const SpatialViewportSchema = z.object({
  panX: z.number().finite(),
  panY: z.number().finite(),
  zoom: z.number().finite().min(SPATIAL_ZOOM_MIN).max(SPATIAL_ZOOM_MAX),
});

export const DEFAULT_SPATIAL_VIEWPORT: SpatialViewport = {
  panX: 0,
  panY: 0,
  zoom: 1,
};

export const SpatialPositionUpdatedEventSchema = z.object({
  type: z.literal("spatial-position-updated"),
  position: TaskSpatialPosition,
});
export type SpatialPositionUpdatedEvent = z.infer<
  typeof SpatialPositionUpdatedEventSchema
>;

export const SpatialPositionsBatchUpdatedEventSchema = z.object({
  type: z.literal("spatial-positions-batch-updated"),
  positions: z.array(TaskSpatialPosition),
});
export type SpatialPositionsBatchUpdatedEvent = z.infer<
  typeof SpatialPositionsBatchUpdatedEventSchema
>;

export const SpatialPositionDeletedEventSchema = z.object({
  type: z.literal("spatial-position-deleted"),
  taskIds: z.array(z.string().min(1)).min(1),
  deletedAt: z.string(),
});
export type SpatialPositionDeletedEvent = z.infer<
  typeof SpatialPositionDeletedEventSchema
>;

export const SpatialEventSchema = z.discriminatedUnion("type", [
  SpatialPositionUpdatedEventSchema,
  SpatialPositionsBatchUpdatedEventSchema,
  SpatialPositionDeletedEventSchema,
]);
export type SpatialEvent = z.infer<typeof SpatialEventSchema>;

export interface SpatialLayoutTaskInput {
  id: string;
  status: SpatialStatusLane;
  createdAt: Date | string | number;
}

export interface ComputedSpatialPosition {
  taskId: string;
  x: number;
  y: number;
  zIndex: number;
}

export interface ResolvedSpatialPosition extends ComputedSpatialPosition {
  isPersisted: boolean;
  updatedAt?: string;
}

export function clampSpatialZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) {
    return DEFAULT_SPATIAL_VIEWPORT.zoom;
  }
  return Math.min(SPATIAL_ZOOM_MAX, Math.max(SPATIAL_ZOOM_MIN, zoom));
}

export function getCardWorldRect(
  position: SpatialPoint,
  size?: { width?: number; height?: number },
): SpatialRect {
  const width =
    size?.width !== undefined && Number.isFinite(size.width) && size.width > 0
      ? size.width
      : SPATIAL_CARD_WIDTH;
  const height =
    size?.height !== undefined &&
    Number.isFinite(size.height) &&
    size.height > 0
      ? size.height
      : SPATIAL_CARD_ESTIMATED_HEIGHT;
  return {
    x: position.x,
    y: position.y,
    width,
    height,
  };
}

export function pointInRect(point: SpatialPoint, rect: SpatialRect): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

export function rectsIntersect(a: SpatialRect, b: SpatialRect): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

export function screenToWorld(
  point: SpatialPoint,
  viewport: SpatialViewport,
): SpatialPoint {
  const zoom = clampSpatialZoom(viewport.zoom);
  return {
    x: (point.x - viewport.panX) / zoom,
    y: (point.y - viewport.panY) / zoom,
  };
}

export function worldToScreen(
  point: SpatialPoint,
  viewport: SpatialViewport,
): SpatialPoint {
  const zoom = clampSpatialZoom(viewport.zoom);
  return {
    x: point.x * zoom + viewport.panX,
    y: point.y * zoom + viewport.panY,
  };
}

export function computeFitViewport(
  rects: readonly SpatialRect[],
  container: { width: number; height: number },
  padding = 48,
): SpatialViewport {
  if (
    rects.length === 0 ||
    !Number.isFinite(container.width) ||
    !Number.isFinite(container.height) ||
    container.width <= 0 ||
    container.height <= 0
  ) {
    return { ...DEFAULT_SPATIAL_VIEWPORT };
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const rect of rects) {
    if (rect.x < minX) {
      minX = rect.x;
    }
    if (rect.y < minY) {
      minY = rect.y;
    }
    if (rect.x + rect.width > maxX) {
      maxX = rect.x + rect.width;
    }
    if (rect.y + rect.height > maxY) {
      maxY = rect.y + rect.height;
    }
  }

  if (
    !(
      Number.isFinite(minX) &&
      Number.isFinite(minY) &&
      Number.isFinite(maxX) &&
      Number.isFinite(maxY)
    )
  ) {
    return { ...DEFAULT_SPATIAL_VIEWPORT };
  }

  const safePadding = Number.isFinite(padding) && padding >= 0 ? padding : 48;
  const boundsWidth = Math.max(1, maxX - minX);
  const boundsHeight = Math.max(1, maxY - minY);
  const availableWidth = Math.max(1, container.width - safePadding * 2);
  const availableHeight = Math.max(1, container.height - safePadding * 2);

  const rawZoom = Math.min(
    availableWidth / boundsWidth,
    availableHeight / boundsHeight,
    1,
  );
  const zoom = clampSpatialZoom(rawZoom);
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;

  return {
    panX: container.width / 2 - centerX * zoom,
    panY: container.height / 2 - centerY * zoom,
    zoom,
  };
}

function toTimestampMs(value: Date | string | number): number {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareTasksDeterministically(
  a: SpatialLayoutTaskInput,
  b: SpatialLayoutTaskInput,
): number {
  const diff = toTimestampMs(a.createdAt) - toTimestampMs(b.createdAt);
  if (diff !== 0) {
    return diff;
  }
  if (a.id < b.id) {
    return -1;
  }
  if (a.id > b.id) {
    return 1;
  }
  return 0;
}

function getRectCenter(rect: SpatialRect): SpatialPoint {
  return {
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
  };
}

function isCollidingWithOccupied(
  candidate: SpatialRect,
  occupiedRects: readonly SpatialRect[],
): boolean {
  const candidateCenter = getRectCenter(candidate);
  for (const occupied of occupiedRects) {
    const occupiedCenter = getRectCenter(occupied);
    const dx = candidateCenter.x - occupiedCenter.x;
    const dy = candidateCenter.y - occupiedCenter.y;
    const distance = Math.hypot(dx, dy);
    if (
      distance < SPATIAL_COLLISION_DISTANCE ||
      rectsIntersect(candidate, occupied)
    ) {
      return true;
    }
  }
  return false;
}

export function computeDefaultLayout(
  tasks: readonly SpatialLayoutTaskInput[],
): ComputedSpatialPosition[] {
  if (tasks.length === 0) {
    return [];
  }

  const buckets: Record<SpatialStatusLane, SpatialLayoutTaskInput[]> = {
    TODO: [],
    InProgress: [],
    InReview: [],
    Done: [],
  };

  for (const task of tasks) {
    const laneTasks = buckets[task.status] ?? buckets.TODO;
    laneTasks.push(task);
  }

  const results: ComputedSpatialPosition[] = [];
  let nextZIndex = 1;

  for (let laneIdx = 0; laneIdx < SPATIAL_STATUS_LANES.length; laneIdx += 1) {
    const lane = SPATIAL_STATUS_LANES[laneIdx];
    const sorted = [...buckets[lane]].sort(compareTasksDeterministically);
    const laneX =
      SPATIAL_ORIGIN_X + laneIdx * (SPATIAL_CARD_WIDTH + SPATIAL_LANE_GAP_X);

    for (let rowIdx = 0; rowIdx < sorted.length; rowIdx += 1) {
      const task = sorted[rowIdx];
      const rowY =
        SPATIAL_ORIGIN_Y +
        rowIdx * (SPATIAL_CARD_ESTIMATED_HEIGHT + SPATIAL_CARD_GAP_Y);
      results.push({
        taskId: task.id,
        x: laneX,
        y: rowY,
        zIndex: nextZIndex,
      });
      nextZIndex += 1;
    }
  }

  return results;
}

export function resolveTaskPositions(
  tasks: readonly SpatialLayoutTaskInput[],
  persisted:
    | ReadonlyMap<string, TaskSpatialPosition>
    | readonly TaskSpatialPosition[],
): Map<string, ResolvedSpatialPosition> {
  const persistedMap: ReadonlyMap<string, TaskSpatialPosition> =
    persisted instanceof Map
      ? persisted
      : new Map(
          (persisted as readonly TaskSpatialPosition[]).map((item) => [
            item.taskId,
            item,
          ]),
        );

  const resolved = new Map<string, ResolvedSpatialPosition>();
  if (tasks.length === 0) {
    return resolved;
  }

  const occupiedRects: SpatialRect[] = [];
  for (const task of tasks) {
    const existing = persistedMap.get(task.id);
    if (existing) {
      resolved.set(task.id, {
        taskId: existing.taskId,
        x: existing.x,
        y: existing.y,
        zIndex: existing.zIndex,
        isPersisted: true,
        updatedAt: existing.updatedAt,
      });
      occupiedRects.push(getCardWorldRect(existing));
    }
  }

  const defaults = computeDefaultLayout(tasks);
  const stepY = SPATIAL_CARD_ESTIMATED_HEIGHT + SPATIAL_CARD_GAP_Y;

  for (const defaultPos of defaults) {
    if (resolved.has(defaultPos.taskId)) {
      continue;
    }

    let candidateY = defaultPos.y;
    let candidateRect = getCardWorldRect({ x: defaultPos.x, y: candidateY });
    while (
      isCollidingWithOccupied(candidateRect, occupiedRects) &&
      candidateY + stepY <= SPATIAL_COORD_MAX
    ) {
      candidateY += stepY;
      candidateRect = getCardWorldRect({ x: defaultPos.x, y: candidateY });
    }

    resolved.set(defaultPos.taskId, {
      taskId: defaultPos.taskId,
      x: defaultPos.x,
      y: candidateY,
      zIndex: defaultPos.zIndex,
      isPersisted: false,
    });
    occupiedRects.push(candidateRect);
  }

  return resolved;
}
