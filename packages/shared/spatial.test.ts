import { describe, expect, test } from "bun:test";
import { getToolTier } from "./control-gate";
import {
  BatchUpdatePositionsInput,
  computeDefaultLayout,
  computeFitViewport,
  DEFAULT_SPATIAL_VIEWPORT,
  getCardWorldRect,
  pointInRect,
  rectsIntersect,
  resolveTaskPositions,
  SPATIAL_BATCH_MAX_ITEMS,
  SPATIAL_CARD_ESTIMATED_HEIGHT,
  SPATIAL_CARD_GAP_Y,
  SPATIAL_CARD_WIDTH,
  SPATIAL_COORD_MAX,
  SPATIAL_COORD_MIN,
  SPATIAL_LANE_GAP_X,
  SPATIAL_ORIGIN_X,
  SPATIAL_ORIGIN_Y,
  SPATIAL_ZINDEX_MAX,
  SPATIAL_ZOOM_MAX,
  SPATIAL_ZOOM_MIN,
  SpatialCoordinate,
  SpatialEventSchema,
  type SpatialLayoutTaskInput,
  SpatialZIndex,
  screenToWorld,
  type TaskSpatialPosition,
  UpdateTaskPositionInput,
  worldToScreen,
} from "./spatial";

describe("shared/spatial Zod 契约与边界校验", () => {
  test("SpatialCoordinate 接受合法有限浮点数，拒绝 NaN/Infinity/越界", () => {
    expect(SpatialCoordinate.safeParse(0).success).toBe(true);
    expect(SpatialCoordinate.safeParse(-420.75).success).toBe(true);
    expect(SpatialCoordinate.safeParse(SPATIAL_COORD_MIN).success).toBe(true);
    expect(SpatialCoordinate.safeParse(SPATIAL_COORD_MAX).success).toBe(true);

    expect(SpatialCoordinate.safeParse(Number.NaN).success).toBe(false);
    expect(SpatialCoordinate.safeParse(Number.POSITIVE_INFINITY).success).toBe(
      false,
    );
    expect(SpatialCoordinate.safeParse(Number.NEGATIVE_INFINITY).success).toBe(
      false,
    );
    expect(SpatialCoordinate.safeParse(SPATIAL_COORD_MIN - 0.01).success).toBe(
      false,
    );
    expect(SpatialCoordinate.safeParse(SPATIAL_COORD_MAX + 0.01).success).toBe(
      false,
    );
  });

  test("SpatialZIndex 仅接受合法非负有限整数", () => {
    expect(SpatialZIndex.safeParse(0).success).toBe(true);
    expect(SpatialZIndex.safeParse(42).success).toBe(true);
    expect(SpatialZIndex.safeParse(SPATIAL_ZINDEX_MAX).success).toBe(true);

    expect(SpatialZIndex.safeParse(-1).success).toBe(false);
    expect(SpatialZIndex.safeParse(1.5).success).toBe(false);
    expect(SpatialZIndex.safeParse(Number.NaN).success).toBe(false);
    expect(SpatialZIndex.safeParse(SPATIAL_ZINDEX_MAX + 1).success).toBe(false);
  });

  test("UpdateTaskPositionInput 与 BatchUpdatePositionsInput 校验单条和批量上界", () => {
    expect(UpdateTaskPositionInput.safeParse({ x: 120, y: 240 }).success).toBe(
      true,
    );
    expect(
      UpdateTaskPositionInput.safeParse({ x: 120, y: 240, zIndex: 5 }).success,
    ).toBe(true);

    expect(BatchUpdatePositionsInput.safeParse({ positions: [] }).success).toBe(
      false,
    );

    const tooMany = Array.from(
      { length: SPATIAL_BATCH_MAX_ITEMS + 1 },
      (_, idx) => ({
        taskId: `task-${idx}`,
        x: 10,
        y: 20,
      }),
    );
    expect(
      BatchUpdatePositionsInput.safeParse({ positions: tooMany }).success,
    ).toBe(false);
  });

  test("SpatialEventSchema 解析三种实时事件", () => {
    expect(
      SpatialEventSchema.safeParse({
        type: "spatial-position-updated",
        position: {
          taskId: "t1",
          x: 100,
          y: 200,
          zIndex: 3,
          updatedAt: "2026-12-02T12:00:00.000Z",
        },
      }).success,
    ).toBe(true);

    expect(
      SpatialEventSchema.safeParse({
        type: "spatial-positions-batch-updated",
        positions: [],
      }).success,
    ).toBe(true);

    expect(
      SpatialEventSchema.safeParse({
        type: "spatial-position-deleted",
        taskIds: ["t1"],
        deletedAt: "2026-12-02T12:00:00.000Z",
      }).success,
    ).toBe(true);
  });

  test("control-gate 正确登记 list_task_positions(read) 与 update_task_position(write)", () => {
    expect(getToolTier("list_task_positions")).toBe("read");
    expect(getToolTier("update_task_position")).toBe("write");
  });
});

describe("shared/spatial 确定性排布与无副作用冲突规避", () => {
  test("computeDefaultLayout 按状态泳道与 createdAt/id 升序稳定生成无重叠网格", () => {
    const input: SpatialLayoutTaskInput[] = [
      {
        id: "task-b",
        status: "TODO",
        createdAt: "2026-12-02T10:00:00.000Z",
      },
      {
        id: "task-a",
        status: "TODO",
        createdAt: "2026-12-02T10:00:00.000Z",
      },
      {
        id: "task-ip",
        status: "InProgress",
        createdAt: "2026-12-02T09:00:00.000Z",
      },
      {
        id: "task-done",
        status: "Done",
        createdAt: "2026-12-02T11:00:00.000Z",
      },
    ];
    const snapshot = structuredClone(input);

    const first = computeDefaultLayout(input);
    const second = computeDefaultLayout([...input].reverse());

    expect(first).toEqual(second);
    expect(input).toEqual(snapshot);

    const stepX = SPATIAL_CARD_WIDTH + SPATIAL_LANE_GAP_X;
    const stepY = SPATIAL_CARD_ESTIMATED_HEIGHT + SPATIAL_CARD_GAP_Y;

    expect(first).toEqual([
      {
        taskId: "task-a",
        x: SPATIAL_ORIGIN_X,
        y: SPATIAL_ORIGIN_Y,
        zIndex: 1,
      },
      {
        taskId: "task-b",
        x: SPATIAL_ORIGIN_X,
        y: SPATIAL_ORIGIN_Y + stepY,
        zIndex: 2,
      },
      {
        taskId: "task-ip",
        x: SPATIAL_ORIGIN_X + stepX,
        y: SPATIAL_ORIGIN_Y,
        zIndex: 3,
      },
      {
        taskId: "task-done",
        x: SPATIAL_ORIGIN_X + stepX * 3,
        y: SPATIAL_ORIGIN_Y,
        zIndex: 4,
      },
    ]);
  });

  test("resolveTaskPositions 保留已持久化坐标，并为新未落位任务避让冲突且不修改原输入", () => {
    const tasks: SpatialLayoutTaskInput[] = [
      {
        id: "persisted-task",
        status: "InReview",
        createdAt: "2026-12-02T08:00:00.000Z",
      },
      {
        id: "new-todo-task",
        status: "TODO",
        createdAt: "2026-12-02T09:00:00.000Z",
      },
    ];
    // persisted-task 被手动拖到了 TODO 第一格附近 (52, 55)，占用默认槽位 (48, 48)
    const persisted: TaskSpatialPosition[] = [
      {
        taskId: "persisted-task",
        x: 52,
        y: 55,
        zIndex: 10,
        updatedAt: "2026-12-02T10:00:00.000Z",
      },
    ];

    const resolved = resolveTaskPositions(tasks, persisted);
    const persistedResolved = resolved.get("persisted-task");
    const newTodoResolved = resolved.get("new-todo-task");

    expect(persistedResolved).toEqual({
      taskId: "persisted-task",
      x: 52,
      y: 55,
      zIndex: 10,
      isPersisted: true,
      updatedAt: "2026-12-02T10:00:00.000Z",
    });

    const stepY = SPATIAL_CARD_ESTIMATED_HEIGHT + SPATIAL_CARD_GAP_Y;
    if (!(persistedResolved && newTodoResolved)) {
      throw new Error("Expected both tasks to resolve spatial positions");
    }
    expect(newTodoResolved.isPersisted).toBe(false);
    expect(newTodoResolved.x).toBe(SPATIAL_ORIGIN_X);
    expect(newTodoResolved.y).toBe(SPATIAL_ORIGIN_Y + stepY);
    expect(
      rectsIntersect(
        getCardWorldRect(persistedResolved),
        getCardWorldRect(newTodoResolved),
      ),
    ).toBe(false);
  });
});

describe("shared/spatial 视口换算与 Phase A2 几何辅助", () => {
  test("screenToWorld 与 worldToScreen 在不同缩放比下互逆", () => {
    const viewport = { panX: -120, panY: 85, zoom: 1.5 };
    const worldPoint = { x: 340.5, y: 192.25 };
    const screenPoint = worldToScreen(worldPoint, viewport);
    const roundtrip = screenToWorld(screenPoint, viewport);

    expect(roundtrip.x).toBeCloseTo(worldPoint.x, 6);
    expect(roundtrip.y).toBeCloseTo(worldPoint.y, 6);
  });

  test("computeFitViewport 处理空数组、单卡与超宽画布缩放钳制", () => {
    expect(computeFitViewport([], { width: 1200, height: 800 })).toEqual(
      DEFAULT_SPATIAL_VIEWPORT,
    );

    const single = computeFitViewport(
      [{ x: 100, y: 100, width: 280, height: 180 }],
      { width: 1200, height: 800 },
    );
    expect(single.zoom).toBe(1);
    // 中心点 (240, 190) 应对齐容器中心 (600, 400)
    expect(single.panX).toBeCloseTo(600 - 240, 5);
    expect(single.panY).toBeCloseTo(400 - 190, 5);

    const huge = computeFitViewport(
      [
        { x: 0, y: 0, width: 280, height: 180 },
        { x: 20000, y: 15000, width: 280, height: 180 },
      ],
      { width: 800, height: 600 },
    );
    expect(huge.zoom).toBeGreaterThanOrEqual(SPATIAL_ZOOM_MIN);
    expect(huge.zoom).toBeLessThanOrEqual(SPATIAL_ZOOM_MAX);
  });

  test("getCardWorldRect / pointInRect / rectsIntersect 几何判定准确", () => {
    const rectA = getCardWorldRect({ x: 100, y: 200 });
    expect(rectA).toEqual({
      x: 100,
      y: 200,
      width: SPATIAL_CARD_WIDTH,
      height: SPATIAL_CARD_ESTIMATED_HEIGHT,
    });

    expect(pointInRect({ x: 150, y: 250 }, rectA)).toBe(true);
    expect(pointInRect({ x: 99, y: 250 }, rectA)).toBe(false);

    const rectOverlap = getCardWorldRect({ x: 350, y: 300 });
    const rectTouchingEdge = getCardWorldRect({
      x: 100 + SPATIAL_CARD_WIDTH,
      y: 200,
    });
    expect(rectsIntersect(rectA, rectOverlap)).toBe(true);
    expect(rectsIntersect(rectA, rectTouchingEdge)).toBe(false);
  });
});
