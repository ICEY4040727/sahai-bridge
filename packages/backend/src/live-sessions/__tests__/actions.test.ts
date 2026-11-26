/**
 * ActionService 单测（AC-4 / AC-22 / D2 收口口径）。
 *
 * 全部写动作只打到进程内 fake 适配器的隔离会话，**不向任何真实宿主会话
 * 注入消息或取消 run**；宿主会话用例在出站前即被 IsolationGuard 拒绝。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import type { Capability } from "../../../../shared/index.js";
import { db, runMigrations } from "../../db/client";
import {
  externalSessionEvents,
  externalSessionMessages,
  externalSessions,
} from "../../db/schema";
import { actionService, SessionNotFoundError } from "../actions";
import { registerAdapter, unregisterAdapter } from "../adapters/index";
import type {
  ActionResult,
  AuthResult,
  DiscoveredSession,
  ObservableContext,
  ProbeResult,
  RawEvent,
  ResolvedConfig,
  SessionSourceAdapter,
} from "../adapters/types";
import { HOST_SESSION_MATCH } from "../config";
import { isolationGuard } from "../isolation";
import { liveSessionStore } from "../store";

const SOURCE = "test-actions";
const createdIds: string[] = [];

interface FakeCalls {
  send: number;
  abort: number;
  resume: number;
}

const calls: FakeCalls = { send: 0, abort: 0, resume: 0 };

function fakeObservable(session: DiscoveredSession): ObservableContext {
  return {
    provider: "mock",
    session,
    endpoint: null,
    authorization: null,
    runId: null,
    sourceAck: true,
    baseline: null,
    actionCreatedAt: new Date().toISOString(),
    content: null,
    kiloPrefix: "",
  };
}

class FakeAdapter implements SessionSourceAdapter {
  readonly id = SOURCE;
  readonly label = "Fake（测试隔离会话）";
  observableEnabled = true;
  resultOk = true;
  fallback = false;

  private result(session: DiscoveredSession): ActionResult {
    if (!this.resultOk) {
      return {
        ok: false,
        statusHint: "fake 模拟源侧拒绝",
        pathKind: "native",
        fallbackNote: null,
        errorCode: "TRANSPORT_ERROR",
        runId: null,
        sourceAck: false,
        observable: null,
      };
    }
    return {
      ok: true,
      statusHint: "fake 源侧受理信号",
      pathKind: this.fallback ? "fallback" : "native",
      fallbackNote: this.fallback ? "派生新会话（非原会话继续）" : null,
      errorCode: null,
      runId: null,
      sourceAck: true,
      observable: this.observableEnabled ? fakeObservable(session) : null,
    };
  }

  async discover(): Promise<DiscoveredSession[]> {
    return [];
  }

  subscribe(_s: DiscoveredSession, _cb: (event: RawEvent) => void): () => void {
    return () => {};
  }

  getCapabilities(): Capability[] {
    return [];
  }

  async send(session: DiscoveredSession): Promise<ActionResult> {
    calls.send += 1;
    return this.result(session);
  }

  async abort(session: DiscoveredSession): Promise<ActionResult> {
    calls.abort += 1;
    return this.result(session);
  }

  async resume(session: DiscoveredSession): Promise<ActionResult> {
    calls.resume += 1;
    this.fallback = true;
    return this.result(session);
  }

  async authenticate(_config: ResolvedConfig): Promise<AuthResult> {
    return {
      state: "unknown",
      reason: "该动作尚未验证",
      probedAt: new Date().toISOString(),
    };
  }

  async health(): Promise<ProbeResult> {
    return {
      readChannelState: "ok",
      controlAuthState: "unknown",
      readDegradeReason: null,
      controlDegradeReason: null,
      probedAt: new Date().toISOString(),
      version: "fake-1.0.0",
    };
  }
}

const adapter = new FakeAdapter();

function discovered(externalId: string, host: boolean): DiscoveredSession {
  const now = new Date().toISOString();
  return {
    source: SOURCE,
    externalSessionId: externalId,
    title: host ? "宿主交互会话（禁实弹）" : "一次性隔离会话",
    sourceStatus: host ? "interactive" : "isolated",
    normalizedState: "idle",
    cwd: "sahai-worktree",
    endpoint: host
      ? `http://${HOST_SESSION_MATCH.endpoint}`
      : "http://127.0.0.1:9999",
    pid: host ? HOST_SESSION_MATCH.pid : 4242,
    startedAt: now,
    updatedAt: now,
    lastSeenAt: now,
    lastHeartbeat: null,
    capabilityNotes: null,
    readChannelState: "ok",
    raw: { kind: host ? "interactive" : "isolated" },
  };
}

function capabilities(
  state: "verified" | "unknown" | "unsupported",
): Capability[] {
  return [
    {
      action: "message",
      state,
      reason: state === "unknown" ? "该动作尚未验证" : undefined,
      fallback: false,
    },
    {
      action: "abort",
      state,
      reason: state === "unknown" ? "该动作尚未验证" : undefined,
      fallback: false,
    },
    { action: "resume", state, reason: undefined, fallback: true },
  ];
}

async function insertSession(
  externalId: string,
  state: "verified" | "unknown" | "unsupported",
  host = false,
): Promise<string> {
  const created = await liveSessionStore.upsert(
    discovered(externalId, host),
    capabilities(state),
  );
  createdIds.push(created.id);
  return created.id;
}

beforeAll(() => {
  runMigrations();
  registerAdapter(adapter);
});

afterAll(async () => {
  unregisterAdapter(SOURCE);
  if (createdIds.length > 0) {
    await db
      .delete(externalSessionEvents)
      .where(inArray(externalSessionEvents.sessionId, createdIds));
    await db
      .delete(externalSessionMessages)
      .where(inArray(externalSessionMessages.sessionId, createdIds));
    await db
      .delete(externalSessions)
      .where(inArray(externalSessions.id, createdIds));
  }
});

describe("ActionService — D-A 隔离门控（出站前拒绝）", () => {
  test("宿主交互会话 send → unsupported + LIVE_FIRE_BLOCKED，适配器零调用", async () => {
    const id = await insertSession("act-host-send", "verified", true);
    const before = calls.send;
    const message = await actionService.dispatch(id, {
      actionType: "message",
      content: "不应被发送",
      isolationConfirmed: true,
    });
    expect(message.status).toBe("unsupported");
    expect(message.errorCode).toBe("LIVE_FIRE_BLOCKED");
    expect(message.fallbackNote).toContain("隔离验证前不实弹");
    expect(calls.send).toBe(before);
  });

  test("宿主交互会话 abort 同样被拒绝，适配器零调用", async () => {
    const id = await insertSession("act-host-abort", "verified", true);
    const before = calls.abort;
    const message = await actionService.dispatch(id, {
      actionType: "abort",
      confirmed: true,
      isolationConfirmed: true,
    });
    expect(message.errorCode).toBe("LIVE_FIRE_BLOCKED");
    expect(calls.abort).toBe(before);
  });

  test("非宿主但未显式选中隔离会话 → LIVE_FIRE_BLOCKED", async () => {
    const id = await insertSession("act-no-isolation", "verified");
    const message = await actionService.dispatch(id, {
      actionType: "message",
      content: "x",
      isolationConfirmed: false,
    });
    expect(message.errorCode).toBe("LIVE_FIRE_BLOCKED");
  });
});

describe("ActionService — 能力三态 / abort 二次确认", () => {
  test("abort 未二次确认 → unsupported，适配器零调用", async () => {
    const id = await insertSession("act-abort-unconfirmed", "verified");
    const before = calls.abort;
    const message = await actionService.dispatch(id, {
      actionType: "abort",
      isolationConfirmed: true,
    });
    expect(message.status).toBe("unsupported");
    expect(message.fallbackNote).toContain("二次确认");
    expect(calls.abort).toBe(before);
  });

  test("unknown 能力默认禁实弹；显式选中隔离会话才允许验证性实弹", async () => {
    adapter.resultOk = true;
    adapter.observableEnabled = true;
    adapter.fallback = false;
    const id = await insertSession("act-unknown", "unknown");
    const blocked = await actionService.dispatch(id, {
      actionType: "message",
      content: "x",
      isolationConfirmed: false,
    });
    // ⓪ IsolationGuard 先于能力门禁，未显式选中隔离会话一律 LIVE_FIRE_BLOCKED
    expect(blocked.errorCode).toBe("LIVE_FIRE_BLOCKED");
    // 显式选中一次性隔离会话后，unknown 允许一次「验证性实弹」，
    // 成功观测到源侧确认后由 ProbeService 把能力位升级为 verified。
    const verification = await actionService.dispatch(id, {
      actionType: "message",
      content: "x",
      isolationConfirmed: true,
    });
    expect(verification.status).toBe("delivered");
  });

  test("unsupported 能力 → 直接拒绝，不出站", async () => {
    const id = await insertSession("act-unsupported", "unsupported");
    const before = calls.send;
    const message = await actionService.dispatch(id, {
      actionType: "message",
      content: "x",
      isolationConfirmed: true,
    });
    expect(message.status).toBe("unsupported");
    expect(message.errorCode).toBe("UNSUPPORTED");
    expect(calls.send).toBe(before);
  });
});

describe("ActionService — 四态定型 / 可观测确认 / TIMEOUT", () => {
  test("verified + 隔离确认 + 源侧确认 → delivered（abort 与 send 同等）", async () => {
    adapter.resultOk = true;
    adapter.observableEnabled = true;
    adapter.fallback = false;
    const id = await insertSession("act-delivered", "verified");
    const message = await actionService.dispatch(id, {
      actionType: "message",
      content: "隔离会话验证消息",
      isolationConfirmed: true,
    });
    expect(message.status).toBe("delivered");
    expect(message.confirmationKind).toBe("source_ack");
    expect(message.pathKind).toBe("native");
    expect(isolationGuard.isVerified(id)).toBe(true);
  });

  test("abort 带二次确认 → delivered（不是「仅停止监视」）", async () => {
    adapter.resultOk = true;
    adapter.observableEnabled = true;
    adapter.fallback = false;
    const id = await insertSession("act-abort-delivered", "verified");
    const before = calls.abort;
    const message = await actionService.dispatch(id, {
      actionType: "abort",
      confirmed: true,
      isolationConfirmed: true,
    });
    expect(calls.abort).toBe(before + 1);
    expect(message.status).toBe("delivered");
  });

  test("fallback 派生新会话 → pathKind=fallback + 人话说明", async () => {
    adapter.resultOk = true;
    adapter.observableEnabled = true;
    adapter.fallback = false;
    const id = await insertSession("act-fallback", "verified");
    const message = await actionService.dispatch(id, {
      actionType: "resume",
      isolationConfirmed: true,
    });
    expect(message.pathKind).toBe("fallback");
    expect(message.fallbackNote).toContain("非原会话");
    adapter.fallback = false;
  });

  test("ok 但无可观测确认 → 保持 pending，10s 定时转 TIMEOUT", async () => {
    adapter.resultOk = true;
    adapter.observableEnabled = false;
    const id = await insertSession("act-timeout", "verified");
    const pending = await actionService.dispatch(id, {
      actionType: "message",
      content: "无确认",
      isolationConfirmed: true,
    });
    expect(pending.status).toBe("pending");
    const timedOut = await actionService.timeoutPending(-1000);
    const target = timedOut.find((item) => item.id === pending.id);
    expect(target?.status).toBe("failed");
    expect(target?.errorCode).toBe("TIMEOUT");
    adapter.observableEnabled = true;
  });

  test("适配器 ok=false → failed + TRANSPORT_ERROR", async () => {
    adapter.resultOk = false;
    const id = await insertSession("act-failed", "verified");
    const message = await actionService.dispatch(id, {
      actionType: "message",
      content: "x",
      isolationConfirmed: true,
    });
    expect(message.status).toBe("failed");
    expect(message.errorCode).toBe("TRANSPORT_ERROR");
    adapter.resultOk = true;
  });

  test("会话不存在 → SessionNotFoundError", async () => {
    await expect(
      actionService.dispatch("exs_does_not_exist", {
        actionType: "message",
        content: "x",
        isolationConfirmed: true,
      }),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
  });
});
