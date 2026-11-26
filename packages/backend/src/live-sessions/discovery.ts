/**
 * DiscoveryService —— 发现循环 + 差分 + jsonl byte-offset tail 订阅（T03 / AC-15）。
 *
 * - `bootstrapLiveSessions()` 先 `probe.runAll()` 再起定时器。
 * - 差分 → `session-patch` 单条增量（前端按 dedupeKey 就地 merge，不整表刷新）。
 * - `event-fragment` 两路：WorkBuddy jsonl tail（V 本地通道）/ Kilo export 全量快照
 *   在 sahai 侧按 message.id 差分；**storeTranscript=false 默认只推元信息、不落库**。
 * - stale 只标 `isStale=true`，**永不删行**（WorkBuddy 自身会 unlink 源文件）。
 * - 连续失败 → unreachable + health-update，保留最后快照。
 * - `stopWatching()` 只清订阅，UI 明示「非中止」，绝不影响外部进程。
 */
import type { ExternalSessionEvent } from "../../../shared/index.js";
import { buildDedupeKey } from "../../../shared/index.js";
import { getAdapter, listAdapters } from "./adapters/index";
import type { DiscoveredSession, RawEvent } from "./adapters/types.js";
import {
  CLAUDE_POLL_MS,
  FAILURE_THRESHOLD,
  HISTORICAL_STALE_MS,
  KILO_POLL_MS,
  OPENCODE_POLL_MS,
  STALE_THRESHOLD_MS,
  WB_FILE_POLL_MS,
} from "./config";
import {
  broadcastEvent,
  broadcastHealth,
  broadcastSessionPatch,
  broadcastSync,
} from "./events";
import { isolationGuard } from "./isolation";
import { probeService } from "./probe";
import { getCachedConfig, loadConfigs, redact } from "./secrets";
import { liveSessionStore } from "./store";
import { jsonlTailService } from "./transcript";

export function computeStale(
  session: {
    pid?: number | null;
    lastHeartbeat?: string | Date | null;
    raw?: Record<string, unknown>;
  } & ({ updatedAt: string } | { updatedAt: Date }),
): boolean {
  if (session.raw?.stale === true) {
    return true;
  }
  const pid = session.pid ?? null;
  if (pid !== null && pid > 0) {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      // EPERM 表示进程存在但无权探测（例如其他用户 / 受保护进程），仍应视为存活；
      // 只有 ESRCH 等“查无此进程”才继续用心跳 / 更新时间阈值判定。
      if ((error as { code?: string }).code === "EPERM") {
        return false;
      }
    }
  }
  const now = Date.now();
  if (session.lastHeartbeat) {
    const heartbeat = new Date(session.lastHeartbeat).getTime();
    if (Number.isFinite(heartbeat) && now - heartbeat <= STALE_THRESHOLD_MS) {
      return false;
    }
  }
  // 无存活 pid 且无近期心跳的历史会话：超过 24h（可配置）只标 stale，不删行
  const updated = new Date(session.updatedAt).getTime();
  if (Number.isFinite(updated)) {
    return now - updated > HISTORICAL_STALE_MS;
  }
  return true;
}

export class DiscoveryService {
  private readonly timers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly unsubscribers = new Map<string, () => void>();
  private readonly sessionIdByDedupeKey = new Map<string, string>();
  private readonly failureCounts = new Map<string, number>();
  private readonly stoppedKeys = new Set<string>();
  private started = false;

  isStarted(): boolean {
    return this.started;
  }

  /** 启动对账：既有库中无存活 pid 且超期的行只标 isStale，绝不 DELETE */
  private async reconcileHistoricalStale(): Promise<void> {
    const existing = await liveSessionStore.list();
    for (const session of existing) {
      if (!computeStale(session)) {
        continue;
      }
      if (!session.isStale) {
        await liveSessionStore.markStale(session.id, true);
      }
    }
  }

  /** 启动：先只读探测，再立即发现，最后起每源定时器 */
  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    await loadConfigs();
    await this.reconcileHistoricalStale();
    jsonlTailService.setStoreTranscript(
      getCachedConfig("workbuddy").storeTranscript,
    );
    await probeService.runAll();
    for (const adapter of listAdapters()) {
      await this.tick(adapter.id);
      const interval =
        adapter.id === "kilo"
          ? KILO_POLL_MS
          : adapter.id === "claude-code"
            ? CLAUDE_POLL_MS
            : adapter.id === "opencode"
              ? OPENCODE_POLL_MS
              : WB_FILE_POLL_MS;
      const timer = setInterval(() => {
        this.tick(adapter.id).catch((error: unknown) => {
          console.warn("[discovery] tick failed:", redact(String(error)));
        });
      }, interval);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.timers.set(adapter.id, timer);
    }
    // jsonl tail 由 WorkBuddyAdapter.subscribe() 内的 WB_TAIL_POLL_MS=1000ms
    // byte-offset 定时器承担（V 本地通道，优先于需凭证 /runs/{id}/stream）
    broadcastSync(true, new Date().toISOString());
  }

  stop(): void {
    for (const timer of this.timers.values()) {
      clearInterval(timer);
    }
    this.timers.clear();
    for (const unsubscribe of this.unsubscribers.values()) {
      unsubscribe();
    }
    this.unsubscribers.clear();
    this.sessionIdByDedupeKey.clear();
    this.failureCounts.clear();
    this.stoppedKeys.clear();
    this.started = false;
    broadcastSync(false, new Date().toISOString());
  }

  /** 单个源的一次发现 tick */
  async tick(source: string): Promise<void> {
    const adapter = getAdapter(source);
    if (!adapter) {
      return;
    }
    try {
      const discovered = await adapter.discover();
      this.failureCounts.set(source, 0);
      const capabilities = probeService.getCapabilities(source);
      const health = probeService.getHealth(source);
      const channel = health
        ? {
            readChannelState: health.readChannel.state,
            controlAuthState: health.controlChannel.authState,
            capabilityNotes: health.controlChannel.degradeReason,
          }
        : undefined;

      for (const item of discovered) {
        const dedupeKey = buildDedupeKey(item.source, item.externalSessionId);
        // D-A：发现阶段给每条会话打宿主交互会话标记
        const hostInteractive = isolationGuard.isHostInteractive(item);
        const stale = computeStale(item);
        const notes = [
          item.capabilityNotes,
          health?.controlChannel.degradeReason,
        ]
          .filter((value): value is string => Boolean(value))
          .join(" | ");
        const enriched: DiscoveredSession = {
          ...item,
          capabilityNotes: notes || null,
        };
        const stored = await liveSessionStore.upsert(
          enriched,
          capabilities,
          channel,
        );
        await liveSessionStore.markStale(stored.id, stale);
        // isStale / isHostInteractive 变化后重新读取，保证 patch 是最新的
        const refreshed = (await liveSessionStore.get(stored.id)) ?? stored;
        this.sessionIdByDedupeKey.set(dedupeKey, stored.id);
        if (hostInteractive) {
          isolationGuard.markHostDetected();
        }
        broadcastSessionPatch(refreshed);

        // 每个会话只订阅一次；stop-watching 后不再重新订阅
        if (
          !(
            this.unsubscribers.has(dedupeKey) || this.stoppedKeys.has(dedupeKey)
          )
        ) {
          const unsubscribe = adapter.subscribe(item, (event: RawEvent) => {
            this.onRawEvent(source, dedupeKey, stored.id, event).catch(
              (error: unknown) => {
                console.warn(
                  "[discovery] onRawEvent failed:",
                  redact(String(error)),
                );
              },
            );
          });
          this.unsubscribers.set(dedupeKey, unsubscribe);
        }
      }
      probeService.touchSync();
    } catch {
      const count = (this.failureCounts.get(source) ?? 0) + 1;
      this.failureCounts.set(source, count);
      if (count >= FAILURE_THRESHOLD) {
        try {
          await liveSessionStore.updateChannelStates(source, {
            readChannelState: "unreachable",
            controlAuthState: "unreachable",
            capabilityNotes: "连续发现失败，保留最后快照",
          });
        } catch (error) {
          console.warn(
            "[discovery] updateChannelStates failed:",
            redact(String(error)),
          );
        }
        const health = probeService.getHealth(source);
        if (health) {
          health.readChannel.state = "unreachable";
          health.readChannel.degradeReason = "连续发现失败，保留最后快照";
          health.controlChannel.authState = "unreachable";
          broadcastHealth(health);
        }
        broadcastSync(false, probeService.getHealthSnapshot().lastSyncedAt);
      }
    }
  }

  /**
   * 读取后即时推 SSE、不落库（D-C 默认）。
   * `insertEvent` 内部再按 storeTranscript 门控：默认只写状态事件、content=NULL。
   */
  private async onRawEvent(
    source: string,
    dedupeKey: string,
    sessionId: string,
    raw: RawEvent,
  ): Promise<void> {
    const config = getCachedConfig(source);
    const event: ExternalSessionEvent = {
      id: `exe_${crypto.randomUUID()}`,
      sessionId,
      dedupeKey: raw.dedupeKey,
      sourceRecordId: raw.sourceRecordId,
      parentId: raw.parentId,
      recordType: raw.recordType,
      role: raw.role,
      kind: raw.kind,
      // D-C 默认 false：正文不进 SSE 明文
      content: config.storeTranscript ? raw.content : null,
      cwd: raw.cwd,
      sourceTs: raw.sourceTs ? new Date(raw.sourceTs) : null,
      createdAt: new Date(),
    };
    try {
      await liveSessionStore.insertEvent(
        {
          sessionId,
          dedupeKey: raw.dedupeKey,
          sourceRecordId: raw.sourceRecordId,
          parentId: raw.parentId,
          recordType: raw.recordType,
          role: raw.role,
          kind: raw.kind,
          content: event.content,
          cwd: raw.cwd,
          sourceTs: raw.sourceTs,
        },
        config.storeTranscript,
      );
    } catch (error) {
      // D-C 默认正文不落库，SSE 才是主通道：写库失败不能丢事件
      console.warn(
        "[discovery] insertEvent failed, still broadcasting:",
        redact(String(error)),
      );
    }
    broadcastEvent(event, dedupeKey);
  }

  /** sahai 侧解除订阅；UI 明示「非中止」，不影响外部进程 */
  stopWatching(sessionId: string): { stopped: boolean; note: string } {
    for (const [key, id] of this.sessionIdByDedupeKey.entries()) {
      if (id !== sessionId) {
        continue;
      }
      this.stoppedKeys.add(key);
      const unsubscribe = this.unsubscribers.get(key);
      unsubscribe?.();
      this.unsubscribers.delete(key);
    }
    return {
      stopped: true,
      note: "已解除 sahai 侧订阅（停止监视），不影响外部进程；此动作不是中止",
    };
  }

  isWatching(sessionId: string): boolean {
    for (const [key, id] of this.sessionIdByDedupeKey.entries()) {
      if (id === sessionId) {
        return this.unsubscribers.has(key) && !this.stoppedKeys.has(key);
      }
    }
    return false;
  }
}

export const discoveryService = new DiscoveryService();

/** index.ts 在 runMigrations() 之后调用 */
export async function bootstrapLiveSessions(): Promise<void> {
  await discoveryService.start();
}
