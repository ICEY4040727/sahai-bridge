import {
  type BatchUpdatePositionsItem,
  type SpatialEvent,
  SpatialEventSchema,
  SpatialPositionsResponse,
  type TaskSpatialPosition,
  TaskSpatialPosition as TaskSpatialPositionSchema,
  type UpdateTaskPositionInput,
} from "shared";
import { API_BASE_URL, apiDelete, apiPut, fetcher } from "./client";

export type {
  BatchUpdatePositionsItem,
  SpatialEvent,
  TaskSpatialPosition,
  UpdateTaskPositionInput,
};

export interface DeleteSpatialPositionResponse {
  deleted: true;
  taskId: string;
}

/** Build the SWR / fetch path for GET /v1/spatial/positions. */
export function getSpatialPositionsPath(repositoryId?: string): string {
  if (repositoryId && repositoryId.trim().length > 0) {
    return `/spatial/positions?repositoryId=${encodeURIComponent(repositoryId)}`;
  }
  return "/spatial/positions";
}

/** GET /v1/spatial/positions — read-only persisted spatial positions snapshot. */
export async function getSpatialPositions(
  repositoryId?: string,
): Promise<TaskSpatialPosition[]> {
  const data = await fetcher<unknown>(getSpatialPositionsPath(repositoryId));
  return SpatialPositionsResponse.parse(data).positions;
}

/** PUT /v1/spatial/positions/:taskId — upsert one card's world coordinates. */
export async function upsertSpatialPosition(
  taskId: string,
  input: UpdateTaskPositionInput,
): Promise<TaskSpatialPosition> {
  const data = await apiPut<unknown>(
    `/spatial/positions/${encodeURIComponent(taskId)}`,
    input,
  );
  return TaskSpatialPositionSchema.parse(data);
}

/** PUT /v1/spatial/positions — atomic batch upsert for Auto-Arrange / bulk layout. */
export async function batchUpsertSpatialPositions(
  positions: readonly BatchUpdatePositionsItem[],
): Promise<TaskSpatialPosition[]> {
  const data = await apiPut<unknown>("/spatial/positions", {
    positions: [...positions],
  });
  return SpatialPositionsResponse.parse(data).positions;
}

/** DELETE /v1/spatial/positions/:taskId — reset a single card to default layout. */
export async function deleteSpatialPosition(
  taskId: string,
): Promise<DeleteSpatialPositionResponse> {
  const data = await apiDelete<DeleteSpatialPositionResponse>(
    `/spatial/positions/${encodeURIComponent(taskId)}`,
  );
  return data ?? { deleted: true, taskId };
}

/** SSE endpoint URL for GET /v1/spatial/stream. */
export function getSpatialStreamUrl(): string {
  return `${API_BASE_URL}/spatial/stream`;
}

/** Safely parse a SpatialEvent payload from SSE; returns null on malformed frames. */
export function parseSpatialEvent(data: string): SpatialEvent | null {
  try {
    const parsed = SpatialEventSchema.safeParse(JSON.parse(data));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
