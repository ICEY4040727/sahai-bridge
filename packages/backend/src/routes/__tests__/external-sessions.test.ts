/**
 * `/v1/external-sessions` 路由单测（架构 §5.3 / AC-11 / AC-22）。
 * 全部为只读 GET + 明确被门控拒绝的 POST，绝不向真实宿主会话发写请求。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray, like } from "drizzle-orm";
import { db, runMigrations } from "../../db/client";
import {
  externalSessionEvents,
  externalSessionMessages,
  externalSessions,
  settings,
} from "../../db/schema";
import type { DiscoveredSession } from "../../live-sessions/adapters/types";
import { HOST_SESSION_MATCH } from "../../live-sessions/config";
import { liveSessionStore } from "../../live-sessions/store";
import externalSessionsApp from "../external-sessions";

const SOURCE = "test-route";
const createdIds: string[] = [];

function hostSession(): DiscoveredSession {
  const now = new Date().toISOString();
  return {
    source: SOURCE,
    externalSessionId: "route-host-1",
    title: "宿主交互会话（禁实弹）",
    sourceStatus: "interactive",
    normalizedState: "idle",
    cwd: "sahai-worktree",
    endpoint: `http://${HOST_SESSION_MATCH.endpoint}`,
    pid: HOST_SESSION_MATCH.pid,
    startedAt: now,
    updatedAt: now,
    lastSeenAt: now,
    lastHeartbeat: null,
    capabilityNotes: null,
    readChannelState: "ok",
    raw: { kind: "interactive" },
  };
}

beforeAll(async () => {
  runMigrations();
  const created = await liveSessionStore.upsert(hostSession(), [
    { action: "message", state: "verified", fallback: false },
    { action: "abort", state: "verified", fallback: false },
  ]);
  createdIds.push(created.id);
});

afterAll(async () => {
  await db
    .delete(settings)
    .where(like(settings.key, `liveSessions.${SOURCE}.%`));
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

describe("GET 只读端点", () => {
  test("GET /health → 只读 / 控制分离健康快照", async () => {
    const response = await externalSessionsApp.request("/health");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      sources: unknown[];
      lastSyncedAt: unknown;
    };
    expect(Array.isArray(body.sources)).toBe(true);
    expect("lastSyncedAt" in body).toBe(true);
  });

  test("GET / → 会话快照，无任何凭证字段", async () => {
    const response = await externalSessionsApp.request("/");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { sessions: unknown[] };
    expect(Array.isArray(body.sessions)).toBe(true);
    expect(JSON.stringify(body)).not.toContain("password");
  });

  test("GET /config → 只回状态（configured:boolean），不回显凭证", async () => {
    const response = await externalSessionsApp.request("/config");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      sources: Array<Record<string, unknown>>;
    };
    expect(Array.isArray(body.sources)).toBe(true);
    expect(body.sources.length).toBeGreaterThan(0);
    for (const item of body.sources) {
      expect(typeof item.configured).toBe("boolean");
      expect("password" in item).toBe(false);
    }
    expect(JSON.stringify(body)).not.toContain("unit-test-route-secret");
  });

  test("GET /diagnostics → D-A / D-B / 三路径凭证，绝不返回凭证值", async () => {
    const response = await externalSessionsApp.request("/diagnostics");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      writeExecution: "unverified" | "isolated-verified";
      kiloAuthProbe: "not-run" | "401" | "200" | "auth_required";
      isolation: Record<string, unknown>;
      credentialPaths: unknown[];
    };
    expect(["unverified", "isolated-verified"]).toContain(body.writeExecution);
    expect(["not-run", "401", "200", "auth_required"]).toContain(
      body.kiloAuthProbe,
    );
    expect(body.isolation).toBeDefined();
    expect(Array.isArray(body.credentialPaths)).toBe(true);
    expect(JSON.stringify(body)).not.toContain("unit-test-route-secret");
  });

  test("GET /:id → 详情；不存在 → 404 NOT_FOUND", async () => {
    const ok = await externalSessionsApp.request(`/${createdIds[0]}`);
    expect(ok.status).toBe(200);
    const detail = (await ok.json()) as {
      session: Record<string, unknown>;
      events: unknown[];
      messages: unknown[];
    };
    expect(detail.session.isHostInteractive).toBe(true);
    expect(Array.isArray(detail.events)).toBe(true);
    expect(Array.isArray(detail.messages)).toBe(true);

    const missing = await externalSessionsApp.request("/exs_not_found");
    expect(missing.status).toBe(404);
    const error = (await missing.json()) as { error: { code: string } };
    expect(error.error.code).toBe("NOT_FOUND");
  });

  test("GET /:id/transcript → 默认内存窗口（刷新后为空、不从历史恢复）", async () => {
    const response = await externalSessionsApp.request(
      `/${createdIds[0]}/transcript?limit=200`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      records: unknown[];
      mode: string;
      truncated: boolean;
    };
    expect(Array.isArray(body.records)).toBe(true);
    expect(body.mode).toBe("memory");
    expect(body.truncated).toBe(false);
  });
});

describe("PUT /config — loopback 守卫 / 开放 source", () => {
  test("非 loopback → 400 NON_LOOPBACK_REJECTED 且不出站", async () => {
    const response = await externalSessionsApp.request("/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: SOURCE,
        endpoint: "http://example.com:1234",
      }),
    });
    expect(response.status).toBe(400);
    const error = (await response.json()) as { error: { code: string } };
    expect(error.error.code).toBe("NON_LOOPBACK_REJECTED");
  });

  test("loopback + 手工凭证 → configured=true，响应不含凭证值", async () => {
    const response = await externalSessionsApp.request("/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: SOURCE,
        endpoint: "http://127.0.0.1:9999",
        password: "unit-test-route-secret",
        autoReadEnabled: false,
        storeTranscript: false,
        transcriptMode: "memory",
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.configured).toBe(true);
    expect(JSON.stringify(body)).not.toContain("unit-test-route-secret");
    expect("password" in body).toBe(false);
  });

  test("非法 payload → 400 BAD_REQUEST", async () => {
    const response = await externalSessionsApp.request("/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: 123 }),
    });
    expect(response.status).toBe(400);
    const error = (await response.json()) as { error: { code: string } };
    expect(error.error.code).toBe("BAD_REQUEST");
  });
});

describe("POST 动作 — D-A 前置门控 / 停止监视非中止", () => {
  test("宿主交互会话 send → 202 但 unsupported + LIVE_FIRE_BLOCKED（无出站）", async () => {
    const response = await externalSessionsApp.request(
      `/${createdIds[0]}/actions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actionType: "message",
          content: "不应被发送",
          isolationConfirmed: true,
        }),
      },
    );
    expect(response.status).toBe(202);
    const body = (await response.json()) as {
      message: { status: string; errorCode: string; fallbackNote: string };
    };
    expect(body.message.status).toBe("unsupported");
    expect(body.message.errorCode).toBe("LIVE_FIRE_BLOCKED");
    expect(body.message.fallbackNote).toContain("隔离验证前不实弹");
  });

  test("宿主交互会话 abort 同样被门控拒绝", async () => {
    const response = await externalSessionsApp.request(
      `/${createdIds[0]}/actions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actionType: "abort",
          confirmed: true,
          isolationConfirmed: true,
        }),
      },
    );
    expect(response.status).toBe(202);
    const body = (await response.json()) as {
      message: { errorCode: string };
    };
    expect(body.message.errorCode).toBe("LIVE_FIRE_BLOCKED");
  });

  test("非法动作 payload → 400 BAD_REQUEST", async () => {
    const response = await externalSessionsApp.request(
      `/${createdIds[0]}/actions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ actionType: "unknown-action" }),
      },
    );
    expect(response.status).toBe(400);
  });

  test("停止监视是独立动作，明示「不影响外部进程 / 非中止」", async () => {
    const response = await externalSessionsApp.request(
      `/${createdIds[0]}/stop-watching`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { stopped: boolean; note: string };
    expect(body.stopped).toBe(true);
    expect(body.note).toContain("不是中止");
    expect(body.note).toContain("不影响外部进程");
  });

  test("GET /:id/actions 回执可读（含被门控拒绝的记录）", async () => {
    const response = await externalSessionsApp.request(
      `/${createdIds[0]}/actions`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      messages: Array<{ errorCode: string }>;
    };
    expect(
      body.messages.some((item) => item.errorCode === "LIVE_FIRE_BLOCKED"),
    ).toBe(true);
  });
});
