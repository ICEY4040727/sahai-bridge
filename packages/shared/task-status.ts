/**
 * 任务看板手动状态机（唯一真源）。
 *
 * 仅允许人工拖拽 / MCP 显式变更的流转：
 * - TODO → InProgress：开始处理
 * - InReview → Done：审核通过
 * 其余流转（InProgress → InReview / InProgress → Done 等）由执行器生命周期
 * （startTask / finishTask / pauseTask / resumeTask）自动驱动，禁止人工直改。
 *
 * 前后端均从此导入；禁止在 KanbanBoard 或 MCP 内复制第二份映射。
 */
import type { Status } from "./index";

export const VALID_TRANSITIONS: Record<Status, Status[]> = {
  TODO: ["InProgress"],
  InProgress: [],
  InReview: ["Done"],
  Done: [],
};

/**
 * 判断 from → to 是否为合法人工流转。
 * 同状态（from === to）视为不合法：无变化不应产生一次“更新”。
 */
export function canTransition(from: Status, to: Status): boolean {
  if (from === to) {
    return false;
  }
  return VALID_TRANSITIONS[from].includes(to);
}

/**
 * 生成与 errors.ts invalidStateTransition 同构的提示语，
 * 供 MCP / HTTP 层直接复用，避免文案漂移。
 */
export function describeIllegalTransition(
  action: string,
  from: Status,
  to: Status,
): string {
  const allowed = VALID_TRANSITIONS[from];
  const allowedText =
    allowed.length > 0 ? allowed.join(" or ") : "none (no manual transition)";
  return `Cannot ${action}: task is in ${from} status, but must be in ${allowedText} status (requested: ${to})`;
}
