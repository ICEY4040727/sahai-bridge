/**
 * T021：SessionBadge 渲染 + DnD 冒泡隔离（D11）。
 *
 * - 无关联 → TaskCard 徽章区不渲染；
 * - 有关联 → 徽章可见、计数、stale / 宿主 / 人工 可判定 class / 文本；
 * - click 与 pointerdown 均不冒泡到包裹层（dnd-kit listeners 挂包裹层）。
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { LinkedSessionSummary, Task } from "shared";
import { TaskCard } from "../../../components/TaskCard";
import { SessionBadge, sessionLabel } from "../SessionBadge";

// happy-dom（仓根 bunfig preload 不影响纯前端测试；这里只补 DOM 全局）
const happyDomWindow = new (require("happy-dom").Window)();
if (typeof globalThis.document === "undefined") {
  globalThis.document = happyDomWindow.document as unknown as Document;
  globalThis.window = happyDomWindow as unknown as Window & typeof globalThis;
  globalThis.navigator = happyDomWindow.navigator as unknown as Navigator;
}

const originalFetch = globalThis.fetch;

function summary(
  overrides: Partial<LinkedSessionSummary> = {},
): LinkedSessionSummary {
  return {
    id: "exs_badge_1",
    source: "claude-code",
    externalSessionId: "8f2c1111-2222-3333-4444-555566667777",
    title: "修复看板徽章",
    normalizedState: "running",
    isStale: false,
    isHostInteractive: false,
    lastSeenAt: new Date("2026-11-27T08:00:00.000Z"),
    linkOrigin: "manual",
    ...overrides,
  };
}

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "task_badge",
    repositoryId: "repo_badge",
    title: "看板徽章任务",
    description: null,
    status: "TODO",
    executor: "ClaudeCode",
    branchName: "feature/badge",
    baseBranch: "main",
    worktreePath: null,
    createdAt: new Date("2026-11-27T00:00:00.000Z"),
    updatedAt: new Date("2026-11-27T00:00:00.000Z"),
    startedAt: null,
    completedAt: null,
    ...overrides,
  } as Task;
}

describe("T021 SessionBadge", () => {
  test("空标题回退 source:externalId 前 8 位", () => {
    const s = summary({ title: null });
    expect(sessionLabel(s)).toBe("claude-code:8f2c1111");
  });

  test("有标题用标题", () => {
    expect(sessionLabel(summary())).toBe("修复看板徽章");
  });

  test("stale → line-through + gray；宿主 → amber；人工 → 手 标签", () => {
    const { container } = render(
      <SessionBadge session={summary({ isStale: true })} />,
    );
    const staleBtn = container.querySelector("button");
    expect(staleBtn?.className).toContain("line-through");
    expect(staleBtn?.className).toContain("bg-gray-100");
    expect(staleBtn?.textContent).toContain("修复看板徽章");

    const host = render(
      <SessionBadge session={summary({ isHostInteractive: true })} />,
    );
    expect(host.container.querySelector("button")?.className).toContain(
      "bg-amber-100",
    );

    const manual = render(
      <SessionBadge session={summary({ linkOrigin: "manual" })} />,
    );
    expect(manual.container.querySelector("button")?.textContent).toContain(
      "手",
    );

    const inferred = render(
      <SessionBadge session={summary({ linkOrigin: "inferred" })} />,
    );
    expect(
      inferred.container.querySelector("button")?.textContent,
    ).not.toContain("手");
  });

  test("点击回调携带 session.id；click 与 pointerdown 都不冒泡", () => {
    const onClick = mock((_id: string) => undefined);
    const wrapperClick = mock((_e: unknown) => undefined);
    const wrapperPointer = mock((_e: unknown) => undefined);

    const { container } = render(
      // biome-ignore lint/a11y/noStaticElementInteractions: 测试桩模拟 dnd-kit 包裹层
      // biome-ignore lint/a11y/useKeyWithClickEvents: 同上，非生产 DOM
      <div
        onClick={wrapperClick}
        onPointerDown={wrapperPointer}
        data-testid="dnd-wrapper"
      >
        <SessionBadge session={summary()} onClick={onClick} />
      </div>,
    );
    const badge = container.querySelector("button") as HTMLButtonElement;
    expect(badge).not.toBeNull();

    fireEvent.click(badge);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClick.mock.calls[0]?.[0]).toBe("exs_badge_1");
    // stopPropagation → 包裹层 click 不触发
    expect(wrapperClick).not.toHaveBeenCalled();

    fireEvent.pointerDown(badge);
    expect(wrapperPointer).not.toHaveBeenCalled();
  });

  test("无 onClick 时不可交互：点击不抛、cursor-default", () => {
    const { container } = render(<SessionBadge session={summary()} />);
    const badge = container.querySelector("button") as HTMLButtonElement;
    expect(badge.className).toContain("cursor-default");
    expect(() => fireEvent.click(badge)).not.toThrow();
  });
});

describe("T021 TaskCard LinkedSessionBadge", () => {
  beforeEach(() => {
    globalThis.fetch = mock(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ count: 0 }),
      } as Response),
    ) as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });

  test("无 linkedSessions → 徽章不渲染", () => {
    const { container } = render(
      <MemoryRouter>
        <TaskCard task={task()} />
      </MemoryRouter>,
    );
    // 徽章是 button；无关联时 TaskCard 内不应有 SessionBadge 按钮
    // （菜单按钮存在但不含手/状态点）
    expect(container.querySelectorAll("button")).toHaveLength(1); // 仅菜单
  });

  test("有一个关联 → 渲染徽章；多个 → 追加计数 pill", () => {
    const one = render(
      <MemoryRouter>
        <TaskCard task={task({ linkedSessions: [summary()] })} />
      </MemoryRouter>,
    );
    expect(one.container.textContent).toContain("修复看板徽章");
    expect(one.container.textContent).not.toContain("2");
    one.unmount();

    const many = render(
      <MemoryRouter>
        <TaskCard
          task={task({
            linkedSessions: [summary(), summary({ id: "exs_badge_2" })],
          })}
        />
      </MemoryRouter>,
    );
    expect(many.container.textContent).toContain("修复看板徽章");
    expect(many.container.textContent).toContain("2");
  });
});
