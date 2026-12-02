/**
 * 003-spatial-board Phase 2 后端契约与回归测试（T010）。
 *
 * 覆盖：
 *  - 0011_spatial_positions 迁移三件套与 tasks 表零侵入校验
 *  - GET /v1/spatial/positions 严格只读（零推测写库）及 repositoryId 过滤
 *  - PUT /v1/spatial/positions/:taskId 单条 Upsert、自动递增 zIndex、tasks.status 不变与 400/404 校验
 *  - PUT /v1/spatial/positions 批量原子 Upsert、去重后写覆盖与缺失 taskId 全量回滚（零落库零广播）
 *  - DELETE /v1/spatial/positions/:taskId 单卡重置与 404
 *  - deleteTask / DELETE /v1/repositories/:id 同步事务双清理（零孤儿记录）与删除事件广播
 *  - GET /v1/spatial/stream SSE 首包及三类实时事件广播
 */
import { Database } from "bun:sqlite";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  SPATIAL_BATCH_MAX_ITEMS,
  SPATIAL_COORD_MAX,
  type SpatialEvent,
  SpatialPositionsResponse,
  TaskSpatialPosition,
} from "../../../../shared/index.js";
import { db, runMigrations } from "../../db/client";
import {
  executionLogs,
  externalSessionEvents,
  externalSessionMessages,
  externalSessions,
  repositories,
  taskSpatialPositions,
  tasks,
} from "../../db/schema";
import {
  subscribeSpatialEvent,
  upsertSpatialPosition,
} from "../../services/spatial";
import { deleteTask } from "../../services/task";
import repositoriesRouter from "../repositories";
import spatialRouter from "../spatial";

const BACKEND_ROOT = join(import.meta.dirname, "../../..");
const MIGRATIONS_DIR = join(BACKEND_ROOT, "drizzle");

function resetState(): void {
  db.delete(taskSpatialPositions).run();
  db.delete(externalSessionEvents).run();
  db.delete(externalSessionMessages).run();
  db.delete(externalSessions).run();
  db.delete(executionLogs).run();
  db.delete(tasks).run();
  db.delete(repositories).run();
}

function seedRepository(id = "repo-spatial-1", name = "Spatial Repo"): void {
  const now = new Date().toISOString();
  db.insert(repositories)
    .values({
      id,
      name,
      description: null,
      path: `/tmp/${id}`,
      defaultBranch: "main",
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

function seedTask(
  id: string,
  repositoryId = "repo-spatial-1",
  status: "TODO" | "InProgress" | "InReview" | "Done" = "TODO",
): { updatedAt: string } {
  const now = "2026-12-02T10:00:00.000Z";
  db.insert(tasks)
    .values({
      id,
      repositoryId,
      title: `Task ${id}`,
      description: null,
      status,
      executor: "ClaudeCode",
      branchName: `feature/${id}`,
      baseBranch: "main",
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return { updatedAt: now };
}

function countSpatialRows(): number {
  return db.select().from(taskSpatialPositions).all().length;
}

async function readSseUntil(
  reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> },
  predicate: (buffer: string) => boolean,
  timeoutMs = 2000,
): Promise<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + timeoutMs;

  while (!predicate(buffer)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(
        `Timed out waiting for SSE payload. Received:\n${buffer}`,
      );
    }
    const readResult = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("SSE read timeout")), remaining),
      ),
    ]);
    if (readResult.done) {
      break;
    }
    buffer += decoder.decode(readResult.value, { stream: true });
  }
  return buffer;
}

beforeAll(() => {
  runMigrations();
});

beforeEach(() => {
  resetState();
});

afterAll(() => {
  resetState();
});

describe("0011_spatial_positions 迁移三件套与零侵入校验", () => {
  test("SQL 只新建 task_spatial_positions 旁路表，不触碰 tasks 表", async () => {
    const sqlText = await Bun.file(
      join(MIGRATIONS_DIR, "0011_spatial_positions.sql"),
    ).text();
    expect(sqlText).toContain("CREATE TABLE `task_spatial_positions`");
    expect(sqlText).toContain("`task_id` text PRIMARY KEY NOT NULL");
    expect(sqlText).toContain("`x` real NOT NULL");
    expect(sqlText).toContain("`y` real NOT NULL");
    expect(sqlText).toContain("`z_index` integer DEFAULT 0 NOT NULL");
    expect(sqlText).toContain("`updated_at` text NOT NULL");
    expect(sqlText).not.toMatch(/ALTER\s+TABLE\s+`?tasks`?/i);
    expect(sqlText).not.toMatch(/DROP\s+TABLE\s+`?tasks`?/i);
    expect(sqlText).not.toMatch(/CREATE\s+TABLE\s+`?tasks`?/i);
    expect(sqlText).not.toMatch(/INSERT\s+INTO\s+`?tasks`?/i);
  });

  test("_journal.json 包含 idx:11 (0011_spatial_positions) 且 0011_snapshot 链接 0010", async () => {
    const journal = JSON.parse(
      await Bun.file(join(MIGRATIONS_DIR, "meta/_journal.json")).text(),
    ) as {
      entries: Array<{ idx: number; tag: string; breakpoints: boolean }>;
    };
    const entry = journal.entries.find((item) => item.idx === 11);
    expect(entry).toBeDefined();
    expect(entry?.tag).toBe("0011_spatial_positions");
    expect(entry?.breakpoints).toBe(true);
    expect(journal.entries.filter((item) => item.idx === 11)).toHaveLength(1);

    const prev = JSON.parse(
      await Bun.file(join(MIGRATIONS_DIR, "meta/0010_snapshot.json")).text(),
    ) as { id: string; tables: Record<string, unknown> };
    const next = JSON.parse(
      await Bun.file(join(MIGRATIONS_DIR, "meta/0011_snapshot.json")).text(),
    ) as { prevId: string; tables: Record<string, unknown> };
    expect(next.prevId).toBe(prev.id);
    expect(next.tables.task_spatial_positions).toBeDefined();
    expect(Object.keys(next.tables).length).toBe(
      Object.keys(prev.tables).length + 1,
    );
  });

  test("tasks 表结构不含任何空间坐标列", () => {
    const dbPath = process.env.DB_PATH ?? join(BACKEND_ROOT, "data/sahai.db");
    const sqlite = new Database(dbPath);
    try {
      const columns = sqlite.query("PRAGMA table_info(tasks)").all() as Array<{
        name: string;
      }>;
      const names = columns.map((col) => col.name);
      expect(names).toContain("status");
      expect(names).toContain("title");
      expect(names).not.toContain("x");
      expect(names).not.toContain("y");
      expect(names).not.toContain("z_index");
    } finally {
      sqlite.close();
    }
  });
});

describe("GET /v1/spatial/positions — 严格只读查询与仓库过滤", () => {
  test("未摆放任务时返回空数组且不执行任何推测写库", async () => {
    seedRepository("repo-1");
    seedTask("task-1", "repo-1");
    seedTask("task-2", "repo-1");

    const res = await spatialRouter.request("/positions");
    expect(res.status).toBe(200);
    const body = SpatialPositionsResponse.parse(await res.json());
    expect(body.positions).toEqual([]);
    expect(countSpatialRows()).toBe(0);
  });

  test("支持 repositoryId 过滤并按 zIndex 升序返回", async () => {
    seedRepository("repo-a", "Repo A");
    seedRepository("repo-b", "Repo B");
    seedTask("task-a1", "repo-a");
    seedTask("task-a2", "repo-a");
    seedTask("task-b1", "repo-b");

    await spatialRouter.request("/positions/task-a1", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x: 120, y: 80, zIndex: 10 }),
    });
    await spatialRouter.request("/positions/task-a2", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x: 240, y: 160, zIndex: 5 }),
    });
    await spatialRouter.request("/positions/task-b1", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x: 360, y: 240, zIndex: 8 }),
    });

    const allRes = await spatialRouter.request("/positions");
    expect(allRes.status).toBe(200);
    const allBody = SpatialPositionsResponse.parse(await allRes.json());
    expect(allBody.positions.map((p) => p.taskId)).toEqual([
      "task-a2",
      "task-b1",
      "task-a1",
    ]);

    const repoARes = await spatialRouter.request(
      "/positions?repositoryId=repo-a",
    );
    expect(repoARes.status).toBe(200);
    const repoABody = SpatialPositionsResponse.parse(await repoARes.json());
    expect(repoABody.positions.map((p) => p.taskId)).toEqual([
      "task-a2",
      "task-a1",
    ]);
  });

  test("全局查询自动过滤无对应 tasks 记录的孤儿行", async () => {
    seedRepository("repo-1");
    seedTask("task-1", "repo-1");
    await spatialRouter.request("/positions/task-1", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x: 100, y: 200, zIndex: 2 }),
    });

    // 模拟绕过服务层的直接 SQL 删除遗留的孤儿行（PRAGMA foreign_keys=OFF）
    db.insert(taskSpatialPositions)
      .values({
        taskId: "orphan-task-999",
        x: 50,
        y: 60,
        zIndex: 9,
        updatedAt: "2026-12-02T10:00:00.000Z",
      })
      .run();

    const allRes = await spatialRouter.request("/positions");
    expect(allRes.status).toBe(200);
    const allBody = SpatialPositionsResponse.parse(await allRes.json());
    expect(allBody.positions.map((p) => p.taskId)).toEqual(["task-1"]);
  });
});

describe("PUT /v1/spatial/positions/:taskId — 单卡 Upsert 与不变式", () => {
  test("省略 zIndex 自动递增置顶，且绝不修改 tasks.status / tasks.updatedAt", async () => {
    seedRepository("repo-1");
    const seeded = seedTask("task-1", "repo-1", "InProgress");
    seedTask("task-2", "repo-1", "TODO");

    const firstRes = await spatialRouter.request("/positions/task-1", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x: 420.5, y: 180.25 }),
    });
    expect(firstRes.status).toBe(200);
    const first = TaskSpatialPosition.parse(await firstRes.json());
    expect(first.taskId).toBe("task-1");
    expect(first.x).toBe(420.5);
    expect(first.y).toBe(180.25);
    expect(first.zIndex).toBe(1);

    const secondRes = await spatialRouter.request("/positions/task-2", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x: 640, y: 200 }),
    });
    expect(secondRes.status).toBe(200);
    const second = TaskSpatialPosition.parse(await secondRes.json());
    expect(second.zIndex).toBe(2);

    // 再次更新 task-1，验证 upsert 覆盖坐标并自动置顶为 3
    const thirdRes = await spatialRouter.request("/positions/task-1", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x: -120, y: 310 }),
    });
    expect(thirdRes.status).toBe(200);
    const third = TaskSpatialPosition.parse(await thirdRes.json());
    expect(third.x).toBe(-120);
    expect(third.y).toBe(310);
    expect(third.zIndex).toBe(3);

    // 确认 tasks 表的 status 和 updatedAt 未受任何影响
    const taskRow = db.select().from(tasks).where(eq(tasks.id, "task-1")).get();
    expect(taskRow?.status).toBe("InProgress");
    expect(taskRow?.updatedAt).toBe(seeded.updatedAt);
  });

  test("不存在的 taskId 返回 404，非法坐标/层级返回 400 且不写库", async () => {
    seedRepository("repo-1");
    seedTask("task-1", "repo-1");

    const missingRes = await spatialRouter.request("/positions/nonexistent", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x: 100, y: 200 }),
    });
    expect(missingRes.status).toBe(404);
    const missingBody = (await missingRes.json()) as {
      error: { code: string };
    };
    expect(missingBody.error.code).toBe("NOT_FOUND");

    const invalidPayloads = [
      "{not-json",
      JSON.stringify({ x: SPATIAL_COORD_MAX + 1, y: 0 }),
      JSON.stringify({ x: 0, y: -SPATIAL_COORD_MAX - 1 }),
      JSON.stringify({ x: 10, y: 20, zIndex: -1 }),
      JSON.stringify({ x: 10, y: 20, zIndex: 1.5 }),
      JSON.stringify({ x: null, y: 20 }),
    ];

    for (const rawBody of invalidPayloads) {
      const res = await spatialRouter.request("/positions/task-1", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: rawBody,
      });
      expect(res.status).toBe(400);
      const errBody = (await res.json()) as { error: { code: string } };
      expect(errBody.error.code).toBe("BAD_REQUEST");
    }

    // 进程内直接传入 NaN / Infinity 也必须被拦截
    const nanResult = upsertSpatialPosition("task-1", {
      x: Number.NaN,
      y: 0,
    });
    expect(nanResult.error?.code).toBe("BAD_REQUEST");
    const infResult = upsertSpatialPosition("task-1", {
      x: Number.POSITIVE_INFINITY,
      y: 0,
    });
    expect(infResult.error?.code).toBe("BAD_REQUEST");

    expect(countSpatialRows()).toBe(0);
  });
});

describe("PUT /v1/spatial/positions — 批量原子 Upsert 与回滚", () => {
  test("全部 taskId 存在时单事务落库，重复 taskId 按后写覆盖，并广播一条批量事件", async () => {
    seedRepository("repo-1");
    seedTask("task-1", "repo-1");
    seedTask("task-2", "repo-1");

    const received: SpatialEvent[] = [];
    const unsubscribe = subscribeSpatialEvent((event) => received.push(event));
    try {
      const res = await spatialRouter.request("/positions", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          positions: [
            { taskId: "task-1", x: 10, y: 20, zIndex: 1 },
            { taskId: "task-2", x: 300, y: 40, zIndex: 2 },
            { taskId: "task-1", x: 50, y: 60, zIndex: 3 },
          ],
        }),
      });
      expect(res.status).toBe(200);
      const body = SpatialPositionsResponse.parse(await res.json());
      expect(body.positions).toHaveLength(2);
      expect(body.positions.find((p) => p.taskId === "task-1")).toMatchObject({
        x: 50,
        y: 60,
        zIndex: 3,
      });
      expect(countSpatialRows()).toBe(2);
      expect(received).toHaveLength(1);
      expect(received[0]?.type).toBe("spatial-positions-batch-updated");
    } finally {
      unsubscribe();
    }
  });

  test("任一 taskId 缺失时整批回滚（零落库、零广播）并返回 404", async () => {
    seedRepository("repo-1");
    seedTask("task-1", "repo-1");

    const received: SpatialEvent[] = [];
    const unsubscribe = subscribeSpatialEvent((event) => received.push(event));
    try {
      const res = await spatialRouter.request("/positions", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          positions: [
            { taskId: "task-1", x: 100, y: 100, zIndex: 1 },
            { taskId: "task-missing", x: 200, y: 200, zIndex: 2 },
          ],
        }),
      });
      expect(res.status).toBe(404);
      const body = (await res.json()) as {
        error: { code: string; message: string };
      };
      expect(body.error.code).toBe("NOT_FOUND");
      expect(body.error.message).toContain("task-missing");
      expect(countSpatialRows()).toBe(0);
      expect(received).toHaveLength(0);
    } finally {
      unsubscribe();
    }
  });

  test("空数组与超上限批量请求返回 400", async () => {
    const emptyRes = await spatialRouter.request("/positions", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ positions: [] }),
    });
    expect(emptyRes.status).toBe(400);

    const tooMany = Array.from(
      { length: SPATIAL_BATCH_MAX_ITEMS + 1 },
      (_, idx) => ({
        taskId: `task-${idx}`,
        x: idx,
        y: idx,
      }),
    );
    const overRes = await spatialRouter.request("/positions", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ positions: tooMany }),
    });
    expect(overRes.status).toBe(400);
  });

  test("混合省略与显式 zIndex 批量更新时，自动分配值不与同批后续显式 zIndex 冲突", async () => {
    seedRepository("repo-1");
    seedTask("task-1", "repo-1");
    seedTask("task-2", "repo-1");
    seedTask("task-3", "repo-1");

    await spatialRouter.request("/positions/task-3", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x: 10, y: 10, zIndex: 5 }),
    });

    const batchRes = await spatialRouter.request("/positions", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        positions: [
          { taskId: "task-1", x: 100, y: 120 },
          { taskId: "task-2", x: 200, y: 240, zIndex: 6 },
        ],
      }),
    });
    expect(batchRes.status).toBe(200);
    const body = SpatialPositionsResponse.parse(await batchRes.json());
    expect(body.positions.find((p) => p.taskId === "task-2")?.zIndex).toBe(6);
    expect(body.positions.find((p) => p.taskId === "task-1")?.zIndex).toBe(7);
  });
});

describe("DELETE /v1/spatial/positions/:taskId 与删除同步清理", () => {
  test("删除单卡持久化坐标返回 200 并广播删除事件，重复删除返回 404", async () => {
    seedRepository("repo-1");
    seedTask("task-1", "repo-1");
    await spatialRouter.request("/positions/task-1", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x: 80, y: 90 }),
    });

    const received: SpatialEvent[] = [];
    const unsubscribe = subscribeSpatialEvent((event) => received.push(event));
    try {
      const delRes = await spatialRouter.request("/positions/task-1", {
        method: "DELETE",
      });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({ deleted: true, taskId: "task-1" });
      expect(countSpatialRows()).toBe(0);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        type: "spatial-position-deleted",
        taskIds: ["task-1"],
      });

      const secondDelRes = await spatialRouter.request("/positions/task-1", {
        method: "DELETE",
      });
      expect(secondDelRes.status).toBe(404);
    } finally {
      unsubscribe();
    }
  });

  test("deleteTask 在同一 D4 事务内清理空间记录并广播 spatial-position-deleted", async () => {
    seedRepository("repo-1");
    seedTask("task-1", "repo-1");
    seedTask("task-2", "repo-1");
    await spatialRouter.request("/positions/task-1", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x: 150, y: 250 }),
    });

    const received: SpatialEvent[] = [];
    const unsubscribe = subscribeSpatialEvent((event) => received.push(event));
    try {
      // 删除有空间记录的 task-1
      const res1 = await deleteTask("task-1");
      expect(res1.error).toBeUndefined();
      expect(countSpatialRows()).toBe(0);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        type: "spatial-position-deleted",
        taskIds: ["task-1"],
      });

      // 删除无空间记录的 task-2，不应误发空删除广播
      const res2 = await deleteTask("task-2");
      expect(res2.error).toBeUndefined();
      expect(received).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  });

  test("DELETE /v1/repositories/:id 在同一 D4 事务内清理该仓库全部空间坐标并广播", async () => {
    seedRepository("repo-del", "To Delete");
    seedRepository("repo-keep", "To Keep");
    seedTask("task-d1", "repo-del");
    seedTask("task-d2", "repo-del");
    seedTask("task-k1", "repo-keep");

    await spatialRouter.request("/positions", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        positions: [
          { taskId: "task-d1", x: 10, y: 10 },
          { taskId: "task-d2", x: 20, y: 20 },
          { taskId: "task-k1", x: 30, y: 30 },
        ],
      }),
    });
    expect(countSpatialRows()).toBe(3);

    const received: SpatialEvent[] = [];
    const unsubscribe = subscribeSpatialEvent((event) => received.push(event));
    try {
      const res = await repositoriesRouter.request("/repo-del", {
        method: "DELETE",
      });
      expect(res.status).toBe(200);

      // 仅保留 repo-keep 的空间记录，repo-del 零孤儿
      const remaining = db.select().from(taskSpatialPositions).all();
      expect(remaining.map((row) => row.taskId)).toEqual(["task-k1"]);
      expect(received).toHaveLength(1);
      const evt = received[0];
      expect(evt?.type).toBe("spatial-position-deleted");
      if (evt?.type === "spatial-position-deleted") {
        expect([...evt.taskIds].sort()).toEqual(["task-d1", "task-d2"]);
      }
    } finally {
      unsubscribe();
    }
  });
});

describe("GET /v1/spatial/stream — SSE 实时流", () => {
  test("发送 connected 首包并实时推送 updated / batch-updated / deleted 事件", async () => {
    seedRepository("repo-sse");
    seedTask("task-sse-1", "repo-sse");
    seedTask("task-sse-2", "repo-sse");

    const controller = new AbortController();
    const streamRes = await spatialRouter.request("/stream", {
      signal: controller.signal,
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toContain(
      "text/event-stream",
    );
    const body = streamRes.body;
    expect(body).not.toBeNull();
    if (!body) {
      throw new Error("SSE stream body is null");
    }

    const reader = body.getReader();
    try {
      const connectedChunk = await readSseUntil(reader, (buf) =>
        buf.includes("event: connected"),
      );
      expect(connectedChunk).toContain('"scope":"spatial"');
      expect(connectedChunk).toContain('"status":"connected"');

      // 1. 单卡更新
      await spatialRouter.request("/positions/task-sse-1", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ x: 321, y: 123, zIndex: 7 }),
      });
      const updatedChunk = await readSseUntil(reader, (buf) =>
        buf.includes("event: spatial-position-updated"),
      );
      expect(updatedChunk).toContain('"taskId":"task-sse-1"');
      expect(updatedChunk).toContain('"x":321');

      // 2. 批量更新
      await spatialRouter.request("/positions", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          positions: [
            { taskId: "task-sse-1", x: 100, y: 100, zIndex: 1 },
            { taskId: "task-sse-2", x: 400, y: 100, zIndex: 2 },
          ],
        }),
      });
      const batchChunk = await readSseUntil(reader, (buf) =>
        buf.includes("event: spatial-positions-batch-updated"),
      );
      expect(batchChunk).toContain('"taskId":"task-sse-2"');

      // 3. 删除事件
      await spatialRouter.request("/positions/task-sse-1", {
        method: "DELETE",
      });
      const deletedChunk = await readSseUntil(reader, (buf) =>
        buf.includes("event: spatial-position-deleted"),
      );
      expect(deletedChunk).toContain('"taskIds":["task-sse-1"]');
    } finally {
      controller.abort();
      await reader.cancel();
    }
  });
});
