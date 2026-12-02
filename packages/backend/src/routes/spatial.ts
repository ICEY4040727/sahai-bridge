import { Hono } from "hono";
import {
  BatchUpdatePositionsInput,
  type SpatialEvent,
} from "../../../shared/index.js";
import { badRequest, createErrorResponse } from "../lib/errors";
import { createSSEStream } from "../lib/sse";
import {
  batchUpsertSpatialPositions,
  deleteSpatialPosition,
  listSpatialPositions,
  spatialEventSubscriptionKey,
  subscribeSpatialEvent,
  upsertSpatialPosition,
} from "../services/spatial";

const spatial = new Hono();

// GET /v1/spatial/positions - Strictly read-only spatial positions query
spatial.get("/positions", (c) => {
  const repositoryId = c.req.query("repositoryId");
  const positions = listSpatialPositions(repositoryId);
  return c.json({ positions });
});

// PUT /v1/spatial/positions - Atomic batch upsert of spatial positions
spatial.put("/positions", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return badRequest(c, "Invalid JSON body");
  }

  const parsed = BatchUpdatePositionsInput.safeParse(body);
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => {
        const path = issue.path.map(String).join(".");
        return path ? `${path}: ${issue.message}` : issue.message;
      })
      .join("; ");
    return badRequest(c, message);
  }

  const result = batchUpsertSpatialPositions(parsed.data.positions);
  if (result.error) {
    if (result.error.code === "NOT_FOUND") {
      return c.json(
        createErrorResponse("NOT_FOUND", result.error.message),
        404,
      );
    }
    return badRequest(c, result.error.message);
  }

  return c.json({ positions: result.data });
});

// PUT /v1/spatial/positions/:taskId - Upsert single card spatial position
spatial.put("/positions/:taskId", async (c) => {
  const taskId = c.req.param("taskId");
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return badRequest(c, "Invalid JSON body");
  }

  const result = upsertSpatialPosition(taskId, body);
  if (result.error) {
    if (result.error.code === "NOT_FOUND") {
      return c.json(
        createErrorResponse("NOT_FOUND", result.error.message),
        404,
      );
    }
    return badRequest(c, result.error.message);
  }

  return c.json(result.data);
});

// DELETE /v1/spatial/positions/:taskId - Reset single card spatial position
spatial.delete("/positions/:taskId", (c) => {
  const taskId = c.req.param("taskId");
  const result = deleteSpatialPosition(taskId);
  if (result.error) {
    if (result.error.code === "NOT_FOUND") {
      return c.json(
        createErrorResponse("NOT_FOUND", result.error.message),
        404,
      );
    }
    return badRequest(c, result.error.message);
  }

  return c.json(result.data);
});

// GET /v1/spatial/stream - Real-time spatial position SSE stream
spatial.get("/stream", (c) => {
  return createSSEStream<SpatialEvent>(c, {
    subscriptionKey: spatialEventSubscriptionKey,
    subscribe: (_key, callback) => subscribeSpatialEvent(callback),
    getEventType: (event) => event.type,
    connectedData: { scope: "spatial" },
  });
});

export default spatial;
