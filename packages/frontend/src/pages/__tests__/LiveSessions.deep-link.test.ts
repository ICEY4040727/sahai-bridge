/**
 * T025：深链解析多态 + 脉冲 reducer/剪枝 + URL 参数清除路径。
 *
 * - resolveSelectedSession：可见命中 / 隐藏命中（深链横幅，列表就绪后才成立）/ 404 /
 *   非 404 加载失败 / 详情在途 loading / 无深链回退 visible[0]（绝不显示 404 或 loading）；
 * - applySessionPatch：忽略未关联 patch；命中写入新 Map；
 * - pruneLiveSessions：剔除解除关联后的旧 patch；
 * - URL 清除：纯函数从 URLSearchParams 删 session，replace 语义由调用方保证。
 */
import { describe, expect, test } from "bun:test";
import type {
  ExternalSession,
  LinkedSessionSummary,
  SessionPatchEvent,
} from "shared";
import {
  applySessionPatch,
  mergeLiveSummary,
  pruneLiveSessions,
} from "../../hooks/useLinkedSessionPulse";
import {
  type ResolveSelectedSessionInput,
  resolveSelectedSession,
} from "../../pages/LiveSessions";

function extSession(overrides: Partial<ExternalSession> = {}): ExternalSession {
  return {
    id: "exs_target",
    source: "claude-code",
    externalSessionId: "uuid-1",
    dedupeKey: "claude-code:uuid-1",
    title: "目标会话",
    sourceStatus: null,
    normalizedState: "running",
    cwd: null,
    endpoint: null,
    pid: null,
    startedAt: null,
    updatedAt: new Date("2026-11-27T08:00:00.000Z"),
    lastSeenAt: new Date("2026-11-27T08:00:00.000Z"),
    lastHeartbeat: null,
    capabilityNotes: null,
    readChannelState: "ok",
    controlAuthState: "unknown",
    transcriptMode: "memory",
    storeTranscript: false,
    isHostInteractive: false,
    isolationVerified: false,
    isStale: false,
    linkedTaskId: null,
    createdAt: new Date("2026-11-27T00:00:00.000Z"),
    ...overrides,
  } as ExternalSession;
}

function visibleList(): ExternalSession[] {
  return [
    extSession({
      id: "exs_first",
      externalSessionId: "uuid-first",
      title: "第一条",
    }),
    extSession({
      id: "exs_second",
      externalSessionId: "uuid-second",
      title: "第二条",
    }),
  ];
}

function resolve(
  overrides: Partial<ResolveSelectedSessionInput> = {},
): ReturnType<typeof resolveSelectedSession> {
  return resolveSelectedSession({
    visibleSessions: visibleList(),
    requestedId: null,
    deepLinkId: null,
    fetchedSession: undefined,
    ...overrides,
  });
}

describe("T025 resolveSelectedSession 四态", () => {
  test("可见命中：requestedId 在 visibleSessions → session + 非 hidden 非 404", () => {
    const r = resolve({
      requestedId: "exs_second",
      deepLinkId: "exs_second",
    });
    expect(r.session?.id).toBe("exs_second");
    expect(r.hiddenByFilter).toBe(false);
    expect(r.notFound).toBe(false);
    expect(r.loading).toBe(false);
  });

  test("隐藏命中：不在 visible 但 fetchedSession.id === requestedId → hiddenByFilter", () => {
    const hidden = extSession({
      id: "exs_hidden",
      externalSessionId: "uuid-hidden",
      title: "被过滤",
      isStale: true,
    });
    const r = resolve({
      visibleSessions: visibleList(),
      requestedId: "exs_hidden",
      deepLinkId: "exs_hidden",
      fetchedSession: hidden,
    });
    expect(r.session?.id).toBe("exs_hidden");
    expect(r.hiddenByFilter).toBe(true);
    expect(r.notFound).toBe(false);
    expect(r.loading).toBe(false);
  });

  test("404：deepLinkId 非空且 fetchedSession === null + fetchedNotFound → notFound，绝不回退 visible[0]", () => {
    const r = resolve({
      requestedId: "exs_gone",
      deepLinkId: "exs_gone",
      fetchedSession: null,
      fetchedNotFound: true,
    });
    expect(r.session).toBeNull();
    expect(r.notFound).toBe(true);
    expect(r.loadError).toBe(false);
    expect(r.hiddenByFilter).toBe(false);
    expect(r.loading).toBe(false);
  });

  test("加载失败（非 404）：deepLinkId 非空且 fetchedSession === null 但 fetchedNotFound 为假 → loadError 而非 notFound", () => {
    const r = resolve({
      requestedId: "exs_unreachable",
      deepLinkId: "exs_unreachable",
      fetchedSession: null,
      fetchedNotFound: false,
    });
    expect(r.session).toBeNull();
    expect(r.notFound).toBe(false);
    expect(r.loadError).toBe(true);
    expect(r.loading).toBe(false);
    expect(r.hiddenByFilter).toBe(false);
  });

  test("无深链时详情在途：不回退 visible[0] 之外的加载态（loading 仅属于深链）", () => {
    // 无深链、atom 指向不可见会话、详情在途 → 不显示 loading，先回退首条
    const r = resolve({
      requestedId: "exs_pending",
      deepLinkId: null,
      fetchedSession: undefined,
    });
    expect(r.session?.id).toBe("exs_first");
    expect(r.loading).toBe(false);
    expect(r.notFound).toBe(false);
    expect(r.loadError).toBe(false);
  });

  test("隐藏命中但无深链（atom 选中后被过滤）：不显示深链横幅", () => {
    const hidden = extSession({ id: "exs_hidden2", title: "被过滤" });
    const r = resolve({
      requestedId: "exs_hidden2",
      deepLinkId: null,
      fetchedSession: hidden,
    });
    expect(r.session?.id).toBe("exs_hidden2");
    expect(r.hiddenByFilter).toBe(false);
    expect(r.notFound).toBe(false);
  });

  test("列表快照未就绪：详情命中也不得断言「被筛选隐藏」；就绪后才显示横幅", () => {
    // 列表加载中 visibleSessions 暂时为空，与「被筛选隐藏」形状相同：
    // listReady=false 时必须先不渲染横幅，否则会误报
    const hidden = extSession({ id: "exs_hidden3", title: "被过滤" });
    const pending = resolve({
      requestedId: "exs_hidden3",
      deepLinkId: "exs_hidden3",
      fetchedSession: hidden,
      listReady: false,
    });
    expect(pending.session?.id).toBe("exs_hidden3");
    expect(pending.hiddenByFilter).toBe(false);
    expect(pending.notFound).toBe(false);

    const ready = resolve({
      requestedId: "exs_hidden3",
      deepLinkId: "exs_hidden3",
      fetchedSession: hidden,
      listReady: true,
    });
    expect(ready.hiddenByFilter).toBe(true);
  });

  test("无深链回退：requestedId 为空 → visible[0]；requestedId 指向已删会话且无深链也回退", () => {
    const fallback = resolve({ requestedId: null, deepLinkId: null });
    expect(fallback.session?.id).toBe("exs_first");
    expect(fallback.notFound).toBe(false);

    // atom 残留指向已删会话（无 URL 深链）→ 回退第一条而不是 404
    const staleAtom = resolve({
      requestedId: "exs_gone",
      deepLinkId: null,
      fetchedSession: null,
    });
    expect(staleAtom.session?.id).toBe("exs_first");
    expect(staleAtom.notFound).toBe(false);
  });

  test("详情在途：requestedId 有值且 fetchedSession undefined → loading", () => {
    const r = resolve({
      requestedId: "exs_loading",
      deepLinkId: "exs_loading",
      fetchedSession: undefined,
    });
    expect(r.loading).toBe(true);
    expect(r.session).toBeNull();
    expect(r.notFound).toBe(false);
  });

  test("空串深链不算深链：视为 requestedId 空 → 回退 visible[0]", () => {
    // searchParams.get("session") 对 ?session= 返回 ""，!"" 为真 → 不算 requestedId
    const r = resolve({
      requestedId: null,
      deepLinkId: "",
    });
    expect(r.session?.id).toBe("exs_first");
  });
});

describe("T025 applySessionPatch reducer", () => {
  function patchEvent(id: string, title: string): SessionPatchEvent {
    return {
      type: "session-patch",
      session: extSession({ id, title, externalSessionId: `uuid-${id}` }),
    };
  }

  test("未关联 id → 返回原 Map 引用（不重渲染）", () => {
    const prev = new Map<string, ExternalSession>();
    const next = applySessionPatch(
      prev,
      patchEvent("exs_other", "无关"),
      new Set(["exs_target"]),
    );
    expect(next).toBe(prev);
  });

  test("关联 id 命中 → 新 Map，旧值被替换", () => {
    const prev = new Map<string, ExternalSession>([
      ["exs_target", extSession({ title: "旧标题" })],
    ]);
    const next = applySessionPatch(
      prev,
      patchEvent("exs_target", "新标题"),
      new Set(["exs_target"]),
    );
    expect(next).not.toBe(prev);
    expect(next.get("exs_target")?.title).toBe("新标题");
    expect(prev.get("exs_target")?.title).toBe("旧标题");
  });

  test("空 tracked 集合 → 一律忽略", () => {
    const prev = new Map<string, ExternalSession>();
    const next = applySessionPatch(
      prev,
      patchEvent("exs_target", "任意"),
      new Set(),
    );
    expect(next).toBe(prev);
  });
});

describe("T022 pruneLiveSessions", () => {
  test("剔除不再被跟踪的 patch；保留引用未变时的原 Map", () => {
    const tracked = extSession({ id: "exs_keep" });
    const dropped = extSession({ id: "exs_drop" });
    const prev = new Map<string, ExternalSession>([
      [tracked.id, tracked],
      [dropped.id, dropped],
    ]);

    const same = pruneLiveSessions(prev, new Set(["exs_keep"]));
    expect(same.size).toBe(1);
    expect(same.has("exs_drop")).toBe(false);
    expect(same.get("exs_keep")).toBe(tracked);
    // 输入 Map 未被就地修改
    expect(prev.size).toBe(2);

    // 全部仍被跟踪 → 返回原引用（React 跳过重渲染）
    const untouched = pruneLiveSessions(
      prev,
      new Set(["exs_keep", "exs_drop"]),
    );
    expect(untouched).toBe(prev);
  });

  test("空 live 或空 tracked 集合", () => {
    const empty = new Map<string, ExternalSession>();
    expect(pruneLiveSessions(empty, new Set())).toBe(empty);

    const prev = new Map<string, ExternalSession>([
      ["exs_a", extSession({ id: "exs_a" })],
    ]);
    const cleared = pruneLiveSessions(prev, new Set());
    expect(cleared.size).toBe(0);
  });
});

describe("T022 mergeLiveSummary 时间戳守卫", () => {
  function linkedSummary(
    overrides: Partial<LinkedSessionSummary> = {},
  ): LinkedSessionSummary {
    return {
      id: "exs_target",
      source: "claude-code",
      externalSessionId: "uuid-1",
      title: "摘要标题",
      normalizedState: "idle",
      isStale: false,
      isHostInteractive: false,
      lastSeenAt: new Date("2026-11-27T08:00:00.000Z"),
      linkOrigin: "manual",
      ...overrides,
    } as LinkedSessionSummary;
  }

  test("无 patch → 返回原摘要引用", () => {
    const summary = linkedSummary();
    expect(mergeLiveSummary(summary, undefined)).toBe(summary);
  });

  test("patch 较旧 → 保留摘要（旧 patch 不覆盖较新的任务快照）", () => {
    const summary = linkedSummary({
      lastSeenAt: new Date("2026-11-27T08:00:10.000Z"),
    });
    const older = extSession({
      title: "旧 patch",
      normalizedState: "running",
      lastSeenAt: new Date("2026-11-27T08:00:05.000Z"),
    });
    expect(mergeLiveSummary(summary, older)).toBe(summary);
  });

  test("patch 较新或同刻 → patch 状态覆盖，linkOrigin 保留摘要值", () => {
    for (const stamp of [
      "2026-11-27T08:00:00.000Z",
      "2026-11-27T08:00:20.000Z",
    ]) {
      const summary = linkedSummary({ linkOrigin: "inferred" });
      const patched = extSession({
        title: "新 patch",
        normalizedState: "running",
        isStale: true,
        lastSeenAt: new Date(stamp),
      });
      const merged = mergeLiveSummary(summary, patched);
      expect(merged.title).toBe("新 patch");
      expect(merged.normalizedState).toBe("running");
      expect(merged.isStale).toBe(true);
      expect(merged.lastSeenAt).toEqual(patched.lastSeenAt);
      expect(merged.linkOrigin).toBe("inferred");
    }
  });
});

describe("T025 URL 参数清除路径", () => {
  test("手动选择：从 URLSearchParams 删除 session，保留其它参数", () => {
    const params = new URLSearchParams("tab=health&session=exs_target&x=1");
    params.delete("session");
    expect(params.toString()).toBe("tab=health&x=1");
    expect(params.has("session")).toBe(false);
  });

  test("无 session 参数时 delete 为幂等 no-op", () => {
    const params = new URLSearchParams("tab=health");
    params.delete("session");
    expect(params.toString()).toBe("tab=health");
  });
});
