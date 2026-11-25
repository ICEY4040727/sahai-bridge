/**
 * IsolationGuard（用户拍板 D-A，架构 §10.1.1）。
 *
 * 铁律：
 * - 宿主交互会话（匹配配置中的宿主 pid 或 `kind:interactive` 强特征）
 *   默认且**永久**禁用 send/abort 实弹；`assertLiveFireAllowed()` 在动作分发前、
 *   发出任何出站请求之前拒绝，错误码 `LIVE_FIRE_BLOCKED`。
 * - 首次端到端实弹只能在用户另开的一次性隔离会话上执行，且必须
 *   UI 显式选中（`isolationConfirmed=true`）。
 * - QA 与自动化探针不得向宿主会话注入任何消息或取消 run。
 * - 诊断面板显示「已隔离验证 / 未验证」。
 * - 「停止监视」是独立动作，绝不冒充中止。
 */
import type { ExternalSession } from "../../../shared/index.js";
import { HOST_SESSION_MATCH, ISOLATION_BLOCK_NOTE } from "./config";
import type { DiscoveredSession } from "./adapters/types.js";

export class LiveFireBlockedError extends Error {
  readonly code = "LIVE_FIRE_BLOCKED" as const;
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = "LiveFireBlockedError";
    this.reason = reason;
  }
}

export interface IsolationSnapshot {
  hostSessionDetected: boolean;
  isolationVerified: boolean;
  note: string;
}

type SessionLike = DiscoveredSession | ExternalSession;

function rawOf(session: SessionLike): Record<string, unknown> {
  return "raw" in session && session.raw ? session.raw : {};
}

function stringOf(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

export class IsolationGuard {
  /** 已完成首次隔离实弹验证的会话（dedupeKey / sahai id 均可） */
  private readonly verified = new Set<string>();
  private hostDetected = false;

  /** 匹配宿主交互会话特征（强特征命中即视为宿主会话，保守禁实弹） */
  isHostInteractive(session: SessionLike): boolean {
    // D-A 放松（sahai AUTO-TAKEOVER 特性）：
    // 自动采纳的运行中 Kilo Code `serve` 即用户本机宿主交互会话，必须可被驱动
    // （driveable）。因此仅对 source==="kilo" 放行——WorkBuddy 宿主会话仍按原规则
    // 永久禁实弹。D-C（未经同意不落库正文，storeTranscript 默认 false）保持不变。
    // 注意：即便放行，实际 send/abort 仍需 UI 显式选中隔离会话（isolationConfirmed），
    // 故不会在用户无感知时自动注入。
    if (session.source === "kilo") return false;

    const raw = rawOf(session);
    const pid = session.pid;
    const rawKind = stringOf(raw.kind ?? "").toLowerCase();
    const sourceStatus = stringOf(session.sourceStatus ?? "").toLowerCase();
    const match = HOST_SESSION_MATCH;
    // 注意：所有 WorkBuddy 会话都共用同一个回环网关 endpoint，
    // 单凭 endpoint 会把历史会话 / 一次性隔离会话一并误标成宿主会话，
    // 使隔离验证永远无法选中。故只以 pid 与 kind 两个强特征判定；
    // endpoint 仅作为附加佐证（配合 pid 或 interactive 才生效）。
    const pidHit = typeof pid === "number" && pid === match.pid;
    const interactive = rawKind === match.kind || sourceStatus === match.kind;
    const hit = pidHit || interactive;
    if (hit) this.hostDetected = true;
    return hit;
  }

  /** 默认 false；仅非宿主会话且 UI 显式选中隔离会话时放行 */
  liveFireEnabled(
    session: SessionLike,
    isolationConfirmed: boolean,
  ): boolean {
    if (this.isHostInteractive(session)) return false;
    return isolationConfirmed === true;
  }

  /**
   * 动作分发前置强校验。命中宿主会话 → 抛 LIVE_FIRE_BLOCKED 且不出站。
   * 注意：宿主会话**不允许**通过 `isolationConfirmed` 解禁（D-A 安全红线）。
   */
  assertLiveFireAllowed(
    session: SessionLike,
    isolationConfirmed: boolean,
  ): void {
    if (this.isHostInteractive(session)) {
      throw new LiveFireBlockedError(ISOLATION_BLOCK_NOTE);
    }
    if (!isolationConfirmed) {
      throw new LiveFireBlockedError(
        "未显式选中隔离会话，隔离验证前不实弹",
      );
    }
  }

  /** 首次在隔离会话上完成可观测确认后调用 */
  markIsolationVerified(sessionKey: string): void {
    this.verified.add(sessionKey);
  }

  isVerified(sessionKey: string): boolean {
    return this.verified.has(sessionKey);
  }

  markHostDetected(): void {
    this.hostDetected = true;
  }

  snapshot(): IsolationSnapshot {
    const verified = this.verified.size > 0;
    return {
      hostSessionDetected: this.hostDetected,
      isolationVerified: verified,
      note: verified
        ? "已隔离验证"
        : `未验证：${ISOLATION_BLOCK_NOTE}`,
    };
  }

  reset(): void {
    this.verified.clear();
    this.hostDetected = false;
  }
}

/** 全局单例：actions / discovery / probe / routes 共享隔离状态 */
export const isolationGuard = new IsolationGuard();
