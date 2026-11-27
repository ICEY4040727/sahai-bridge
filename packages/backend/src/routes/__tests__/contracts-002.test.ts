import { describe, expect, test } from "bun:test";
import {
  LinkedSessionSummary,
  LinkSessionTaskInput,
  LinkSessionTaskResponse,
  SessionDetailWithLink,
  Task,
  UnlinkSessionTaskResponse,
} from "shared";

/**
 * T003 契约单测：共享 Zod 契约对形状的唯一真源。
 *
 * - Task.parse 无 `linkedSessions` 成功（默认响应兼容 001）；有数组时保留 `Date`。
 * - `SessionDetailWithLink` 接受 `linkedTask: null` 与完整对象。
 * - link 输入拒绝空 `taskId`。
 */
describe("002 共享契约", () => {
  const baseTask = {
    id: "task_1",
    repositoryId: "repo_1",
    title: "Bridge",
    description: null,
    status: "TODO",
    executor: "ClaudeCode",
    branchName: "feature/bridge",
    baseBranch: "main",
    worktreePath: null,
    createdAt: "2026-11-27T00:00:00.000Z",
    updatedAt: "2026-11-27T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
  };

  test("Task.parse 无 linkedSessions 时成功（001 默认响应兼容）", () => {
    const parsed = Task.parse(baseTask);
    expect(parsed).toBeDefined();
    expect(parsed.linkedSessions).toBeUndefined();
    expect(parsed.createdAt).toBeInstanceOf(Date);
  });

  test("Task.parse 有 linkedSessions 数组时保留 Date", () => {
    const input = {
      ...baseTask,
      linkedSessions: [
        {
          id: "exs_1",
          source: "claude-code",
          externalSessionId: "8f2c",
          title: "Fix flow",
          normalizedState: "running",
          isStale: false,
          isHostInteractive: false,
          lastSeenAt: "2026-11-27T08:12:31.000Z",
          linkOrigin: "inferred" as const,
        },
      ],
    };
    const parsed = Task.parse(input);
    expect(parsed.linkedSessions).toHaveLength(1);
    expect(parsed.linkedSessions?.[0].lastSeenAt).toBeInstanceOf(Date);
    expect(parsed.linkedSessions?.[0].linkOrigin).toBe("inferred");
  });

  test("LinkedSessionSummary 拒绝敏感字段与未知 linkOrigin", () => {
    const summary = LinkedSessionSummary.safeParse({
      id: "exs_1",
      source: "claude-code",
      externalSessionId: "8f2c",
      title: null,
      normalizedState: "ended",
      isStale: true,
      isHostInteractive: false,
      lastSeenAt: new Date(),
      linkOrigin: "manual",
      cwd: "/secret",
    });
    // 多属性 schema 默认 strip 未知键；白名单只允许九字段字面量 → cwd 被丢弃
    expect(summary.success).toBe(true);
    if (summary.success) {
      expect(summary.data).not.toHaveProperty("cwd");
      expect(Object.keys(summary.data).sort()).toEqual([
        "externalSessionId",
        "id",
        "isHostInteractive",
        "isStale",
        "lastSeenAt",
        "linkOrigin",
        "normalizedState",
        "source",
        "title",
      ]);
    }
    expect(
      LinkedSessionSummary.safeParse({
        ...summary.data,
        linkOrigin: "random",
      }),
    ).toHaveProperty("success", false);
  });

  test("SessionDetailWithLink 接受 linkedTask: null 与完整对象", () => {
    const detail = {
      session: {
        id: "exs_1",
        source: "claude-code",
        externalSessionId: "8f2c",
        dedupeKey: "claude-code:8f2c",
        normalizedState: "idle",
        cwd: "C:/workspaces/example",
        updatedAt: "2026-11-27T00:00:00.000Z",
        lastSeenAt: "2026-11-27T00:00:00.000Z",
        capabilities: [],
        authState: "ok",
        readChannelState: "ok",
        controlAuthState: "ok",
        isStale: false,
        transcriptMode: "memory",
        storeTranscript: false,
        isHostInteractive: false,
        isolationVerified: false,
        createdAt: "2026-11-27T00:00:00.000Z",
      },
      events: [],
      messages: [],
      linkedTask: null,
    };
    expect(SessionDetailWithLink.parse(detail).linkedTask).toBeNull();

    const withTask = {
      ...detail,
      linkedTask: {
        id: "task_1",
        title: "Bridge",
        status: "InProgress",
        repositoryId: "repo_1",
        repositoryName: "sahai",
        linkOrigin: "manual",
      },
    };
    const parsed = SessionDetailWithLink.parse(withTask);
    expect(parsed.linkedTask?.linkOrigin).toBe("manual");
    expect(parsed.linkedTask?.repositoryName).toBe("sahai");
  });

  test("LinkSessionTaskInput 拒绝空 taskId 与缺失 body", () => {
    expect(LinkSessionTaskInput.safeParse({}).success).toBe(false);
    expect(LinkSessionTaskInput.safeParse({ taskId: "" }).success).toBe(false);
    expect(LinkSessionTaskInput.safeParse({ taskId: "task_1" }).success).toBe(
      true,
    );
  });

  test("LinkSessionTaskResponse / UnlinkSessionTaskResponse 契约形状", () => {
    const ok = LinkSessionTaskResponse.parse({
      sessionId: "exs_1",
      linkedTask: {
        id: "task_1",
        title: "Bridge",
        status: "TODO",
        repositoryId: "repo_1",
        repositoryName: "sahai",
        linkOrigin: "manual",
      },
    });
    expect(ok.sessionId).toBe("exs_1");

    const unlink = UnlinkSessionTaskResponse.parse({
      sessionId: "exs_1",
      unlinked: true,
    });
    expect(unlink.unlinked).toBe(true);
  });
});
