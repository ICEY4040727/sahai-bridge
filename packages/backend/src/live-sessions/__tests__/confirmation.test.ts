/**
 * ConfirmationWatcher 单测（AC-4）：适配器 ok ≠ delivered。
 * 全部为纯内存测试，不发任何出站请求。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { ObservableContext, RawTranscriptRecord } from "../adapters/types";
import {
  observe,
  resetConsumedEchoKeys,
  validateTranscriptEcho,
} from "../confirmation";

function record(patch: Partial<RawTranscriptRecord> = {}): RawTranscriptRecord {
  return {
    dedupeKey: "workbuddy:conv-1:msg-1:",
    sourceRecordId: "msg-1",
    parentId: null,
    recordType: "message",
    kind: "message",
    role: "user",
    content: "hello",
    cwd: "sahai-worktree",
    sourceTs: new Date(Date.now() + 1000).toISOString(),
    ...patch,
  };
}

function observable(patch: Partial<ObservableContext> = {}): ObservableContext {
  return {
    provider: "mock",
    session: {
      source: "mock",
      externalSessionId: "mock:isolated-1",
      title: null,
      sourceStatus: "isolated",
      normalizedState: "idle",
      cwd: null,
      endpoint: null,
      pid: null,
      startedAt: null,
      updatedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      lastHeartbeat: null,
      capabilityNotes: null,
      readChannelState: "ok",
      raw: {},
    },
    endpoint: null,
    authorization: null,
    runId: null,
    sourceAck: true,
    baseline: null,
    actionCreatedAt: new Date().toISOString(),
    content: "hello",
    kiloPrefix: "",
    ...patch,
  };
}

beforeEach(() => {
  resetConsumedEchoKeys();
});

describe("observe — ≤2s 可观测确认", () => {
  test("observable=null → none（命令不抛异常也绝不判 delivered）", async () => {
    expect(await observe(null, new Date().toISOString(), "x", "conv-1")).toBe(
      "none",
    );
  });

  test("mock provider 有源侧受理信号 → source_ack", async () => {
    const kind = await observe(
      observable(),
      new Date().toISOString(),
      "hello",
      "conv-1",
      { deadlineMs: 0, sleep: async () => undefined },
    );
    expect(kind).toBe("source_ack");
  });

  test("无源侧信号 → none（10s 后由 ActionService 转 TIMEOUT）", async () => {
    const kind = await observe(
      observable({ sourceAck: false }),
      new Date().toISOString(),
      "hello",
      "conv-1",
      { deadlineMs: 0, sleep: async () => undefined },
    );
    expect(kind).toBe("none");
  });
});

describe("validateTranscriptEcho — 严格归属六条", () => {
  test("满足全部条件 → true，且同一 dedupeKey 不可被二次消费", () => {
    const echo = record();
    const target = {
      targetExternalSessionId: "conv-1",
      content: "hello",
      actionCreatedAt: new Date(Date.now() - 5000).toISOString(),
      hasIndependentSignal: true,
    };
    expect(validateTranscriptEcho(echo, target)).toBe(true);
    expect(validateTranscriptEcho(echo, target)).toBe(false);
  });

  test("D-C 默认 content=NULL → 不计入回显判据", () => {
    expect(
      validateTranscriptEcho(record({ content: null }), {
        targetExternalSessionId: "conv-1",
        content: "hello",
        actionCreatedAt: new Date(Date.now() - 5000).toISOString(),
        hasIndependentSignal: true,
      }),
    ).toBe(false);
  });

  test("role 非 user / 时间不晚于动作 / 文本不匹配 / 会话不匹配 → 全部 false", () => {
    const target = {
      targetExternalSessionId: "conv-1",
      content: "hello",
      actionCreatedAt: new Date(Date.now() - 5000).toISOString(),
      hasIndependentSignal: true,
    };
    expect(validateTranscriptEcho(record({ role: "assistant" }), target)).toBe(
      false,
    );
    expect(
      validateTranscriptEcho(
        record({ sourceTs: new Date(Date.now() - 10000).toISOString() }),
        target,
      ),
    ).toBe(false);
    expect(validateTranscriptEcho(record({ content: "other" }), target)).toBe(
      false,
    );
    expect(
      validateTranscriptEcho(
        record({ dedupeKey: "workbuddy:other:msg-1:" }),
        target,
      ),
    ).toBe(false);
    expect(
      validateTranscriptEcho(record({ recordType: "reasoning" }), target),
    ).toBe(false);
  });
});
