/**
 * MockAdapter —— AC-3 / AC-15 验收：新增一个适配器即可出现在源筛选与健康条。
 * 全部写动作测试使用 mock 隔离会话 + fake 端点，绝不连真实宿主会话（D-A）。
 */
import type { Capability } from "../../../../shared/index.js";
import type {
  ActionResult,
  AuthResult,
  DiscoveredSession,
  ProbeResult,
  RawEvent,
  ResolvedConfig,
  SessionSourceAdapter,
} from "./types.js";

const ALL_ACTIONS = ["message", "abort", "resume", "attach"] as const;

function defaultCapabilities(): Capability[] {
  return ALL_ACTIONS.map((action) => ({
    action,
    state: "unknown" as const,
    reason: "该动作尚未验证（mock 源）",
    fallback: action === "resume",
    fallbackNote:
      action === "resume" ? "派生新进程 / 新会话（非原会话继续）" : undefined,
  }));
}

function nowIso(): string {
  return new Date().toISOString();
}

export class MockAdapter implements SessionSourceAdapter {
  readonly id = "mock";
  readonly label = "Mock（隔离验证用）";

  private capabilitiesOverride: Capability[] | null = null;
  private nextResult: "ok" | "fail" = "ok";

  setCapabilities(capabilities: Capability[] | null): void {
    this.capabilitiesOverride = capabilities;
  }

  setNextResult(result: "ok" | "fail"): void {
    this.nextResult = result;
  }

  reset(): void {
    this.capabilitiesOverride = null;
    this.nextResult = "ok";
  }

  async discover(): Promise<DiscoveredSession[]> {
    const now = nowIso();
    return [
      {
        source: this.id,
        externalSessionId: "mock:isolated-1",
        title: "隔离验证会话 A",
        sourceStatus: "isolated",
        normalizedState: "idle",
        cwd: "sahai-worktree",
        endpoint: "http://127.0.0.1:1",
        pid: null,
        startedAt: now,
        updatedAt: now,
        lastSeenAt: now,
        lastHeartbeat: null,
        capabilityNotes: "一次性隔离会话，可用于首次实弹验证",
        readChannelState: "ok",
        raw: { kind: "isolated", conversationId: "mock-isolated-1" },
      },
      {
        source: this.id,
        externalSessionId: "mock:isolated-2",
        title: "隔离验证会话 B",
        sourceStatus: "isolated",
        normalizedState: "idle",
        cwd: "sahai-worktree",
        endpoint: "http://127.0.0.1:1",
        pid: null,
        startedAt: now,
        updatedAt: now,
        lastSeenAt: now,
        lastHeartbeat: null,
        capabilityNotes: "一次性隔离会话，可用于首次实弹验证",
        readChannelState: "ok",
        raw: { kind: "isolated", conversationId: "mock-isolated-2" },
      },
    ];
  }

  subscribe(
    _session: DiscoveredSession,
    _onEvent: (event: RawEvent) => void,
  ): () => void {
    // mock 源不产生外部事件；返回可用的一次性 unsubscriber
    return () => {};
  }

  getCapabilities(_session: DiscoveredSession): Capability[] {
    return this.capabilitiesOverride ?? defaultCapabilities();
  }

  private result(session: DiscoveredSession): ActionResult {
    if (this.nextResult === "fail") {
      return {
        ok: false,
        statusHint: "mock 模拟失败",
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
      statusHint: "mock 源侧受理信号",
      pathKind: "native",
      fallbackNote: null,
      errorCode: null,
      runId: null,
      sourceAck: true,
      observable: {
        provider: "mock",
        session,
        endpoint: null,
        authorization: null,
        runId: null,
        sourceAck: true,
        baseline: null,
        actionCreatedAt: nowIso(),
        content: null,
        kiloPrefix: "",
      },
    };
  }

  async send(
    session: DiscoveredSession,
    _text: string,
  ): Promise<ActionResult> {
    return this.result(session);
  }

  async abort(session: DiscoveredSession): Promise<ActionResult> {
    return this.result(session);
  }

  async resume(
    session: DiscoveredSession,
    _text?: string,
  ): Promise<ActionResult> {
    const base = this.result(session);
    return {
      ...base,
      pathKind: "fallback",
      fallbackNote: "已创建新进程 / 新会话（非原会话继续）",
    };
  }

  async authenticate(_config: ResolvedConfig): Promise<AuthResult> {
    return {
      state: "unknown",
      reason: "mock 源控制动作尚未验证",
      probedAt: nowIso(),
    };
  }

  async health(): Promise<ProbeResult> {
    return {
      readChannelState: "ok",
      controlAuthState: "unknown",
      readDegradeReason: null,
      controlDegradeReason: "mock 源不提供真实控制通道",
      probedAt: nowIso(),
      version: "mock-1.0.0",
    };
  }
}

export const mockAdapter = new MockAdapter();
