import { describe, expect, test } from "bun:test";
import { canTransition, VALID_TRANSITIONS } from "./task-status";

/**
 * R1-2：手动状态机唯一真源单测。
 * 与 KanbanBoard 拖拽 / MCP update_task_status 共用同一映射。
 */
describe("shared/task-status 状态机", () => {
  test("VALID_TRANSITIONS 仅允许 TODO→InProgress 与 InReview→Done", () => {
    expect(VALID_TRANSITIONS).toEqual({
      TODO: ["InProgress"],
      InProgress: [],
      InReview: ["Done"],
      Done: [],
    });
  });

  test("canTransition 合法流转", () => {
    expect(canTransition("TODO", "InProgress")).toBe(true);
    expect(canTransition("InReview", "Done")).toBe(true);
  });

  test("canTransition 同状态不合法", () => {
    expect(canTransition("TODO", "TODO")).toBe(false);
    expect(canTransition("InProgress", "InProgress")).toBe(false);
    expect(canTransition("InReview", "InReview")).toBe(false);
    expect(canTransition("Done", "Done")).toBe(false);
  });

  test("canTransition 其余跨状态全部拒绝", () => {
    expect(canTransition("TODO", "InReview")).toBe(false);
    expect(canTransition("TODO", "Done")).toBe(false);
    expect(canTransition("InProgress", "TODO")).toBe(false);
    expect(canTransition("InProgress", "InReview")).toBe(false);
    expect(canTransition("InProgress", "Done")).toBe(false);
    expect(canTransition("InReview", "TODO")).toBe(false);
    expect(canTransition("InReview", "InProgress")).toBe(false);
    expect(canTransition("Done", "TODO")).toBe(false);
    expect(canTransition("Done", "InProgress")).toBe(false);
    expect(canTransition("Done", "InReview")).toBe(false);
  });
});
