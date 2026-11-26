/**
 * SessionSourceAdapter 注册表 / 三态能力单测（AC-3 / AC-9 / AC-15 / D2 口径）。
 * 不发任何出站请求，不启动进程。
 */
import { describe, expect, test } from "bun:test";
import {
  getAdapter,
  listAdapterIds,
  registerAdapter,
  unregisterAdapter,
} from "../adapters/index";
import { kiloAdapter } from "../adapters/kilo";
import { mockAdapter } from "../adapters/mock";
import type {
  ActionResult,
  AuthResult,
  DiscoveredSession,
  ProbeResult,
  RawEvent,
  ResolvedConfig,
  SessionSourceAdapter,
} from "../adapters/types";
import { workbuddyAdapter } from "../adapters/workbuddy";
import { KILO_HTTP_ENDPOINTS, KILO_HTTP_PREFIX_CANDIDATES } from "../config";

function session(): DiscoveredSession {
  const now = new Date().toISOString();
  return {
    source: "test-extra",
    externalSessionId: "test-extra:1",
    title: null,
    sourceStatus: "isolated",
    normalizedState: "idle",
    cwd: null,
    endpoint: null,
    pid: null,
    startedAt: now,
    updatedAt: now,
    lastSeenAt: now,
    lastHeartbeat: null,
    capabilityNotes: null,
    readChannelState: "ok",
    raw: {},
  };
}

function fakeAdapter(id: string): SessionSourceAdapter {
  const failure = (): ActionResult => ({
    ok: false,
    statusHint: "test fake adapter 不发任何出站请求",
    pathKind: "native",
    fallbackNote: null,
    errorCode: "UNSUPPORTED",
    runId: null,
    sourceAck: false,
    observable: null,
  });
  return {
    id,
    label: `Fake ${id}`,
    discover: async () => [],
    subscribe:
      (_s: DiscoveredSession, _cb: (event: RawEvent) => void) => () => {},
    getCapabilities: () => [],
    send: async () => failure(),
    abort: async () => failure(),
    resume: async () => failure(),
    authenticate: async (_config: ResolvedConfig): Promise<AuthResult> => ({
      state: "unknown",
      reason: null,
      probedAt: new Date().toISOString(),
    }),
    health: async (): Promise<ProbeResult> => ({
      readChannelState: "ok",
      controlAuthState: "unknown",
      readDegradeReason: null,
      controlDegradeReason: null,
      probedAt: new Date().toISOString(),
      version: "fake-1.0.0",
    }),
  };
}

describe("AdapterRegistry — 开放 source（AC-15）", () => {
  test("默认注册 kilo / workbuddy / mock 三实现", () => {
    const ids = listAdapterIds();
    expect(ids).toContain("kilo");
    expect(ids).toContain("workbuddy");
    expect(ids).toContain("mock");
    expect(getAdapter("kilo")).toBe(kiloAdapter);
    expect(getAdapter("mock")).toBe(mockAdapter);
  });

  test("新增一个适配器只需注册一行，核心 / 契约零改动", async () => {
    const extra = fakeAdapter("test-extra");
    registerAdapter(extra);
    try {
      expect(getAdapter("test-extra")).toBe(extra);
      expect(listAdapterIds()).toContain("test-extra");
      await expect(extra.discover()).resolves.toEqual([]);
    } finally {
      unregisterAdapter("test-extra");
    }
    expect(getAdapter("test-extra")).toBeUndefined();
    expect(listAdapterIds()).not.toContain("test-extra");
  });
});

describe("能力三态 — 未验证不隐藏、不硬编码 unsupported（D2 已收口）", () => {
  test("WorkBuddy send / abort 同为 unknown，abort 不是 unsupported / 不是永久禁用", () => {
    const caps = workbuddyAdapter.getCapabilities(session());
    const send = caps.find((item) => item.action === "message");
    const abort = caps.find((item) => item.action === "abort");
    expect(send?.state).toBe("unknown");
    expect(abort?.state).toBe("unknown");
    expect(abort?.reason).toContain("尚未验证");
    expect(caps.find((item) => item.action === "attach")?.state).toBe(
      "unsupported",
    );
  });

  test("Kilo send / abort 401→200 前 unknown 置灰「需凭证且尚未验证」", () => {
    expect(kiloAdapter.isHttpVerified()).toBe(false);
    const caps = kiloAdapter.getCapabilities(session());
    const send = caps.find((item) => item.action === "message");
    const abort = caps.find((item) => item.action === "abort");
    expect(send?.state).toBe("unknown");
    expect(abort?.state).toBe("unknown");
    expect(abort?.reason).toContain("需凭证且尚未验证");
  });

  test("mock 源 abort 与 send 同等实现，均不是硬编码 unsupported", () => {
    const caps = mockAdapter.getCapabilities(session());
    expect(caps.find((item) => item.action === "abort")?.state).toBe("unknown");
    expect(caps.find((item) => item.action === "message")?.state).toBe(
      "unknown",
    );
  });
});

describe("Kilo 受保护 HTTP 静态契约（S 级 / 未实弹）", () => {
  test("端点字符串与 shipped SDK 定位一致，前缀不写死", () => {
    expect(KILO_HTTP_ENDPOINTS.listSessions).toBe("/session");
    expect(KILO_HTTP_ENDPOINTS.sessionStatus).toBe("/session/status");
    expect(KILO_HTTP_ENDPOINTS.getMessages("s1")).toBe("/session/s1/message");
    expect(KILO_HTTP_ENDPOINTS.injectMessage("s1")).toBe("/session/s1/message");
    expect(KILO_HTTP_ENDPOINTS.promptAsync("s1")).toBe(
      "/session/s1/prompt_async",
    );
    expect(KILO_HTTP_ENDPOINTS.abort("s1")).toBe("/session/s1/abort");
    expect(KILO_HTTP_ENDPOINTS.globalHealth).toBe("/global/health");
    expect(KILO_HTTP_ENDPOINTS.events).toBe("/event");
    expect(KILO_HTTP_PREFIX_CANDIDATES).toEqual(["", "/api"]);
  });

  test("session delete 只删记录不停进程，绝不顶替 abort", () => {
    expect(KILO_HTTP_ENDPOINTS.deleteSession("s1")).toBe("/session/s1");
    expect(KILO_HTTP_ENDPOINTS.deleteSession("s1")).not.toBe(
      KILO_HTTP_ENDPOINTS.abort("s1"),
    );
  });
});
