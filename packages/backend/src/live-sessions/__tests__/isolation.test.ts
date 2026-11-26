/**
 * IsolationGuard 单测（D-A / AC-22）。
 * 严格只读：不启动进程、不注入消息、不取消任何 run。
 */
import { describe, expect, test } from "bun:test";
import type { DiscoveredSession } from "../adapters/types";
import { HOST_SESSION_MATCH } from "../config";
import { IsolationGuard, LiveFireBlockedError } from "../isolation";

function session(patch: Partial<DiscoveredSession> = {}): DiscoveredSession {
  const now = new Date().toISOString();
  return {
    source: "workbuddy",
    externalSessionId: "conversation:isolated-1",
    title: "隔离验证会话",
    sourceStatus: "isolated",
    normalizedState: "idle",
    cwd: "sahai-worktree",
    endpoint: "http://127.0.0.1:9999",
    pid: 4242,
    startedAt: now,
    updatedAt: now,
    lastSeenAt: now,
    lastHeartbeat: null,
    capabilityNotes: null,
    readChannelState: "ok",
    raw: { kind: "isolated" },
    ...patch,
  };
}

describe("IsolationGuard — 宿主交互会话默认永久禁实弹", () => {
  test("宿主 pid 命中宿主会话", () => {
    const guard = new IsolationGuard();
    const host = session({ pid: HOST_SESSION_MATCH.pid });
    expect(guard.isHostInteractive(host)).toBe(true);
    expect(guard.liveFireEnabled(host, true)).toBe(false);
    expect(() => guard.assertLiveFireAllowed(host, true)).toThrow(
      LiveFireBlockedError,
    );
  });

  test("共享回环网关 endpoint 的历史/隔离会话不得被误判为宿主会话", () => {
    const guard = new IsolationGuard();
    const historical = session({
      pid: null,
      endpoint: `http://${HOST_SESSION_MATCH.endpoint}`,
      sourceStatus: "historical",
      normalizedState: "ended",
      raw: { kind: "historical" },
    });
    const isolated = session();
    expect(guard.isHostInteractive(historical)).toBe(false);
    expect(guard.isHostInteractive(isolated)).toBe(false);
    expect(guard.liveFireEnabled(isolated, true)).toBe(true);
  });

  test("kind:interactive 命中宿主会话", () => {
    const guard = new IsolationGuard();
    const host = session({
      pid: 1,
      endpoint: "http://127.0.0.1:9999",
      sourceStatus: "interactive",
    });
    expect(guard.isHostInteractive(host)).toBe(true);
  });

  test("宿主会话即使用 isolationConfirmed=true 也不解禁，错误码 LIVE_FIRE_BLOCKED", () => {
    const guard = new IsolationGuard();
    try {
      guard.assertLiveFireAllowed(
        session({ pid: HOST_SESSION_MATCH.pid }),
        true,
      );
      expect.unreachable("宿主会话必须被拒绝");
    } catch (error) {
      expect(error).toBeInstanceOf(LiveFireBlockedError);
      expect((error as LiveFireBlockedError).code).toBe("LIVE_FIRE_BLOCKED");
      expect((error as LiveFireBlockedError).reason).toContain(
        "隔离验证前不实弹",
      );
    }
  });

  test("非宿主隔离会话：显式选中才允许实弹", () => {
    const guard = new IsolationGuard();
    const isolated = session();
    expect(guard.isHostInteractive(isolated)).toBe(false);
    expect(guard.liveFireEnabled(isolated, false)).toBe(false);
    expect(guard.liveFireEnabled(isolated, true)).toBe(true);
    expect(() => guard.assertLiveFireAllowed(isolated, false)).toThrow(
      LiveFireBlockedError,
    );
    expect(() => guard.assertLiveFireAllowed(isolated, true)).not.toThrow();
  });
});

describe("IsolationGuard — 诊断快照 / 隔离验证标记", () => {
  test("未验证 → 已隔离验证，hostSessionDetected 随探测更新", () => {
    const guard = new IsolationGuard();
    expect(guard.snapshot().isolationVerified).toBe(false);
    expect(guard.snapshot().note).toContain("未验证");
    guard.markIsolationVerified("workbuddy:conversation:isolated-1");
    expect(guard.isVerified("workbuddy:conversation:isolated-1")).toBe(true);
    expect(guard.snapshot().isolationVerified).toBe(true);
    expect(guard.snapshot().note).toBe("已隔离验证");
    guard.markHostDetected();
    expect(guard.snapshot().hostSessionDetected).toBe(true);
    guard.reset();
    expect(guard.snapshot().isolationVerified).toBe(false);
    expect(guard.snapshot().hostSessionDetected).toBe(false);
  });
});
