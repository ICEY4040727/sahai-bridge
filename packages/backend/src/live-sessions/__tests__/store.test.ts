/**
 * LiveSessionStore 单测（架构 §5.1 / AC-19 / AC-23）。
 * 只清理本文件创建的行，绝不触碰 tasks / epics / 既有 Kanban 数据。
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
import type { DiscoveredSession } from "../adapters/types";
import { liveSessionStore } from "../store";

const SOURCE = "test-store";
const createdIds: string[] = [];

function discovered(id: string): DiscoveredSession {
  const now = new Date().toISOString();
  return {
    source: SOURCE,
    externalSessionId: `store-${id}`,
    title: `会话 ${id}`,
    sourceStatus: "isolated",
    normalizedState: "idle",
    cwd: "sahai-worktree",
    endpoint: "http://127.0.0.1:9999",
    pid: 4321,
    startedAt: now,
    updatedAt: now,
    lastSeenAt: now,
    lastHeartbeat: null,
    capabilityNotes: null,
    readChannelState: "ok",
    raw: { kind: "isolated" },
  };
}

function capabilities(): Capability[] {
  return [
    {
      action: "message",
      state: "unknown",
      reason: "该动作尚未验证",
      fallback: false,
    },
    {
      action: "abort",
      state: "unknown",
      reason: "该动作尚未验证",
      fallback: false,
    },
  ];
}

beforeAll(() => {
  runMigrations();
});

afterAll(async () => {
  if (createdIds.length === 0) {
    return;
  }
  await db
    .delete(externalSessionEvents)
    .where(inArray(externalSessionEvents.sessionId, createdIds));
  await db
    .delete(externalSessionMessages)
    .where(inArray(externalSessionMessages.sessionId, createdIds));
  await db
    .delete(externalSessions)
    .where(inArray(externalSessions.id, createdIds));
});

describe("LiveSessionStore — upsert by dedupeKey / stale 不删行", () => {
  test("首次 upsert 默认不落库、控制鉴权 unknown、非宿主", async () => {
    const created = await liveSessionStore.upsert(
      discovered("a"),
      capabilities(),
    );
    createdIds.push(created.id);
    expect(created.dedupeKey).toBe(`${SOURCE}:store-a`);
    expect(created.controlAuthState).toBe("unknown");
    expect(created.authState).toBe("unknown");
    expect(created.storeTranscript).toBe(false);
    expect(created.transcriptMode).toBe("memory");
    expect(created.isStale).toBe(false);
    expect(created.isHostInteractive).toBe(false);
    expect(created.capabilities).toHaveLength(2);
  });

  test("同 dedupeKey 再次 upsert → 同一 id，不产生重复行", async () => {
    const first = await liveSessionStore.upsert(
      discovered("b"),
      capabilities(),
    );
    createdIds.push(first.id);
    const second = await liveSessionStore.upsert(
      discovered("b"),
      capabilities(),
    );
    expect(second.id).toBe(first.id);
    const rows = (await liveSessionStore.list()).filter(
      (item) => item.dedupeKey === `${SOURCE}:store-b`,
    );
    expect(rows).toHaveLength(1);
  });

  test("markStale 只标 isStale=true，行永不删除", async () => {
    const created = await liveSessionStore.upsert(
      discovered("c"),
      capabilities(),
    );
    createdIds.push(created.id);
    await liveSessionStore.markStale(created.id, true);
    const stale = await liveSessionStore.get(created.id);
    expect(stale).not.toBeNull();
    expect(stale?.isStale).toBe(true);
    await liveSessionStore.markStale(created.id, false);
    expect((await liveSessionStore.get(created.id))?.isStale).toBe(false);
  });

  test("listWithCounts 的 totalCount/staleCount 不受 includeStale 与 limit 影响", async () => {
    const active = await liveSessionStore.upsert(
      discovered("count-active"),
      capabilities(),
    );
    const stale = await liveSessionStore.upsert(
      discovered("count-stale"),
      capabilities(),
    );
    createdIds.push(active.id, stale.id);
    await liveSessionStore.markStale(stale.id, true);

    const full = await liveSessionStore.listWithCounts({ source: SOURCE });
    const activeIds = new Set(full.sessions.map((session) => session.id));
    expect(activeIds.has(active.id)).toBe(true);
    expect(activeIds.has(stale.id)).toBe(true);
    expect(full.totalCount).toBeGreaterThanOrEqual(2);
    expect(full.staleCount).toBeGreaterThanOrEqual(1);

    const limited = await liveSessionStore.listWithCounts({
      source: SOURCE,
      includeStale: false,
      limit: 1,
    });
    expect(limited.sessions).toHaveLength(1);
    expect(limited.sessions[0].isStale).toBe(false);
    expect(limited.totalCount).toBe(full.totalCount);
    expect(limited.staleCount).toBe(full.staleCount);
    expect(limited.staleCount).toBeGreaterThanOrEqual(1);
  });

  test("setCapabilities / updateChannelStates 读写链路分离", async () => {
    const created = await liveSessionStore.upsert(
      discovered("d"),
      capabilities(),
    );
    createdIds.push(created.id);
    await liveSessionStore.setCapabilities(created.id, [
      { action: "message", state: "verified", fallback: false },
    ]);
    expect(
      (await liveSessionStore.get(created.id))?.capabilities[0].state,
    ).toBe("verified");
    await liveSessionStore.updateChannelStates(SOURCE, {
      readChannelState: "ok",
      controlAuthState: "auth_required",
      capabilityNotes: "需凭证",
    });
    const refreshed = await liveSessionStore.get(created.id);
    expect(refreshed?.readChannelState).toBe("ok");
    expect(refreshed?.controlAuthState).toBe("auth_required");
    expect(refreshed?.capabilityNotes).toBe("需凭证");
  });
});

describe("LiveSessionStore — D-C 默认不落库正文", () => {
  test("storeTranscript=false：正文事件不入库，状态事件 content=NULL", async () => {
    const created = await liveSessionStore.upsert(
      discovered("e"),
      capabilities(),
    );
    createdIds.push(created.id);
    const transcript = await liveSessionStore.insertEvent(
      {
        sessionId: created.id,
        dedupeKey: "workbuddy:store-e:msg-1:",
        sourceRecordId: "msg-1",
        recordType: "message",
        role: "user",
        kind: "message",
        content: "敏感正文",
      },
      false,
    );
    expect(transcript).toBeNull();
    const stateEvent = await liveSessionStore.insertEvent(
      {
        sessionId: created.id,
        dedupeKey: "workbuddy:store-e:meta-1:",
        recordType: "session-meta",
        kind: "meta",
        content: "仍然强制为 NULL",
      },
      false,
    );
    expect(stateEvent).not.toBeNull();
    expect(stateEvent?.content).toBeNull();
    const events = await liveSessionStore.listEvents(created.id);
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe("meta");
  });

  test("storeTranscript=true：显式开启后才落 content", async () => {
    const created = await liveSessionStore.upsert(
      discovered("f"),
      capabilities(),
    );
    createdIds.push(created.id);
    const stored = await liveSessionStore.insertEvent(
      {
        sessionId: created.id,
        dedupeKey: "workbuddy:store-f:msg-1:",
        sourceRecordId: "msg-1",
        recordType: "message",
        role: "user",
        kind: "message",
        content: "显式开启后落库",
      },
      true,
    );
    expect(stored?.content).toBe("显式开启后落库");
  });

  test("事件按 (sessionId, dedupeKey) 去重", async () => {
    const created = await liveSessionStore.upsert(
      discovered("g"),
      capabilities(),
    );
    createdIds.push(created.id);
    const input = {
      sessionId: created.id,
      dedupeKey: "workbuddy:store-g:meta-1:",
      recordType: "session-meta",
      kind: "meta",
      content: null,
    };
    await liveSessionStore.insertEvent(input, true);
    await liveSessionStore.insertEvent(input, true);
    expect(await liveSessionStore.listEvents(created.id)).toHaveLength(1);
  });
});

describe("LiveSessionStore — 动作四态 / 10s TIMEOUT 基础", () => {
  test("insertMessage(pending) → finalizeAction(delivered)", async () => {
    const created = await liveSessionStore.upsert(
      discovered("h"),
      capabilities(),
    );
    createdIds.push(created.id);
    const pending = await liveSessionStore.insertMessage({
      sessionId: created.id,
      actionType: "message",
      direction: "outbound",
      content: "hello",
      status: "pending",
      pathKind: "native",
    });
    expect(pending.status).toBe("pending");
    const pendingList = await liveSessionStore.findPendingOlderThan(-1000);
    expect(pendingList.some((item) => item.id === pending.id)).toBe(true);
    const delivered = await liveSessionStore.finalizeAction(pending.id, {
      status: "delivered",
      confirmationKind: "source_ack",
      deliveredAt: new Date().toISOString(),
      pathKind: "native",
    });
    expect(delivered?.status).toBe("delivered");
    expect(delivered?.confirmationKind).toBe("source_ack");
    expect(
      (await liveSessionStore.findPendingOlderThan(-1000)).some(
        (item) => item.id === pending.id,
      ),
    ).toBe(false);
    expect(await liveSessionStore.listMessages(created.id)).toHaveLength(1);
  });

  test("finalizeAction(failed, TIMEOUT) 定型", async () => {
    const created = await liveSessionStore.upsert(
      discovered("i"),
      capabilities(),
    );
    createdIds.push(created.id);
    const pending = await liveSessionStore.insertMessage({
      sessionId: created.id,
      actionType: "abort",
      direction: "outbound",
      status: "pending",
      pathKind: "native",
    });
    const failed = await liveSessionStore.finalizeAction(pending.id, {
      status: "failed",
      errorCode: "TIMEOUT",
      fallbackNote: "10s 内未观测到源侧确认",
    });
    expect(failed?.status).toBe("failed");
    expect(failed?.errorCode).toBe("TIMEOUT");
  });
});
