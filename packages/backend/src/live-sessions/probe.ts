/**
 * ProbeService —— 启动 / 手动重探测（**只发 GET / 只读 CLI**）。
 *
 * - 分别写 `readChannelState` / `controlAuthState` / `capabilities`；
 *   `controlAuthState` 初始 `unknown`，**不预填 ok**（AC-21）。
 * - `kiloAuthProbe()`：D-B 带凭证做一次 401→200 验收。
 * - `authenticateViaSahaiBoot()`：审查第 3 点，用 sahai 自身启动方式跑一次 authenticate()。
 * - `diagnostics()`：聚合写执行 / 隔离 / Kilo 401→200 / 凭证三路径状态。
 */
import type {
  AdapterHealth,
  Capability,
  Diagnostics,
} from "../../../shared/index.js";
import { getAdapter, listAdapters } from "./adapters/index";
import type { DiscoveredSession, ProbeResult } from "./adapters/types.js";
import { kiloAdapter } from "./adapters/kilo";
import { isolationGuard } from "./isolation";
import { adoptRunningKiloServes } from "./kilo-discovery";
import {
  authenticateViaSahaiBoot,
  credentialPaths,
  getCachedConfig,
  getConfigStatus,
  listConfiguredSources,
  loadConfigs,
  redact,
} from "./secrets";
import { broadcastHealth } from "./events";
import { liveSessionStore } from "./store";

function stubSession(source: string): DiscoveredSession {
  const now = new Date().toISOString();
  return {
    source,
    externalSessionId: "__probe_stub__",
    title: null,
    sourceStatus: null,
    normalizedState: "unknown",
    cwd: null,
    endpoint: null,
    pid: null,
    startedAt: null,
    updatedAt: now,
    lastSeenAt: now,
    lastHeartbeat: null,
    capabilityNotes: null,
    readChannelState: "ok",
    raw: {},
  };
}

/** 聚合全部已注册源的凭证三路径状态用于诊断面板（绝不返回凭证值） */
function mergedCredentialPaths(): Diagnostics["credentialPaths"] {
  const sources = listConfiguredSources();
  return (["env", "sahai-settings", "local-settings-json"] as const).map(
    (path) => {
      const entries = sources.map((source) => ({
        source,
        status: credentialPaths(source).find((item) => item.path === path),
      }));
      const available = entries.some((entry) => entry.status?.available === true);
      return {
        path,
        available,
        failureMode: available
          ? null
          : entries
              .map(
                (entry) =>
                  `${entry.source}: ${entry.status?.failureMode ?? "unavailable"}`,
              )
              .join(" | "),
      };
    },
  );
}

export class ProbeService {
  private readonly healthBySource = new Map<string, AdapterHealth>();
  private readonly capabilityOverrides = new Map<string, Capability[]>();
  private kiloAuthProbe: Diagnostics["kiloAuthProbe"] = "not-run";
  private writeExecution: Diagnostics["writeExecution"] = "unverified";
  private sahaiBootResult: string | null = null;
  private lastSyncedAt: string | null = null;

  touchSync(at?: string): void {
    this.lastSyncedAt = at ?? new Date().toISOString();
  }

  getHealthSnapshot(): { sources: AdapterHealth[]; lastSyncedAt: string | null } {
    return {
      sources: Array.from(this.healthBySource.values()),
      lastSyncedAt: this.lastSyncedAt,
    };
  }

  getHealth(source: string): AdapterHealth | null {
    return this.healthBySource.get(source) ?? null;
  }

  /** 只读链路与控制链路分离；controlAuthState 不预填 ok */
  async runAll(): Promise<AdapterHealth[]> {
    // sahai AUTO-TAKEOVER：探测前尝试采纳本机运行中的 Kilo serve。
    // 失败（helper 缺失 / 密码读取失败）只告警，绝不拖垮整个探针循环。
    try {
      await adoptRunningKiloServes();
    } catch (error) {
      console.warn(
        `[probe] adoptRunningKiloServes 失败（已忽略）：${redact(String(error))}`,
      );
    }
    await loadConfigs();
    const result: AdapterHealth[] = [];
    for (const adapter of listAdapters()) {
      const config = getCachedConfig(adapter.id);
      let probeResult: ProbeResult;
      try {
        probeResult = await adapter.health();
      } catch (error) {
        probeResult = {
          readChannelState: "unreachable",
          controlAuthState: "unreachable",
          readDegradeReason:
            error instanceof Error ? error.message : "health() 抛错",
          controlDegradeReason: null,
          probedAt: new Date().toISOString(),
          version: null,
        };
      }
      let controlAuthState = probeResult.controlAuthState;
      let controlDegradeReason = probeResult.controlDegradeReason;
      try {
        const authResult = await adapter.authenticate(config);
        if (authResult.state !== "unknown") {
          controlAuthState = authResult.state;
          controlDegradeReason = authResult.reason;
        }
      } catch (error) {
        controlAuthState = "unreachable";
        controlDegradeReason =
          error instanceof Error ? error.message : "authenticate() 抛错";
      }
      const capabilities =
        this.capabilityOverrides.get(adapter.id) ??
        adapter.getCapabilities(stubSession(adapter.id));
      const status = getConfigStatus(adapter.id);
      const health: AdapterHealth = {
        source: adapter.id,
        readChannel: {
          state: probeResult.readChannelState,
          lastSyncedAt: this.lastSyncedAt ? new Date(this.lastSyncedAt) : null,
          degradeReason: probeResult.readDegradeReason,
        },
        controlChannel: {
          authState: controlAuthState,
          lastProbedAt: new Date(probeResult.probedAt),
          degradeReason: controlDegradeReason,
        },
        credentialSource: status.credentialSource,
        autoReadEnabled: status.autoReadEnabled,
        capabilities,
      };
      this.healthBySource.set(adapter.id, health);
      // 同步到库里已有会话（新会话由 discovery 从 getHealth() 取）
      await liveSessionStore.updateChannelStates(adapter.id, {
        readChannelState: probeResult.readChannelState,
        controlAuthState,
        capabilityNotes: controlDegradeReason,
      });
      broadcastHealth(health);
      result.push(health);
    }

    // 审查第 3 点：用 sahai 自身启动方式跑一次 authenticate()
    const boot = await authenticateViaSahaiBoot("workbuddy");
    this.sahaiBootResult = boot.reason;
    // D-B：Kilo 401→200 验收（无凭证时直接 auth_required，不发请求）
    await this.runKiloAuthProbe();
    return result;
  }

  /** 带真实凭证做一次 401→200 验收（只发 GET） */
  async runKiloAuthProbe(): Promise<ProbeResult> {
    const result = await kiloAdapter.probeProtectedHttp();
    this.kiloAuthProbe = kiloAdapter.getHttpProbeStatus();
    // 重新聚合 Kilo 能力（未验证前保持 unknown 置灰）
    const health = this.healthBySource.get("kilo");
    if (health) {
      health.capabilities = kiloAdapter.getCapabilities(stubSession("kilo"));
      health.controlChannel.authState = result.controlAuthState;
      health.controlChannel.degradeReason = result.controlDegradeReason;
      broadcastHealth(health);
    }
    return result;
  }

  /** 单源重探测（POST /probe 用） */
  async reprobe(source: string): Promise<AdapterHealth | null> {
    const adapter = getAdapter(source);
    if (!adapter) return null;
    await loadConfigs();
    const config = getCachedConfig(source);
    const probeResult = await adapter.health();
    const authResult = await adapter.authenticate(config);
    const controlAuthState =
      authResult.state !== "unknown" ? authResult.state : probeResult.controlAuthState;
    const status = getConfigStatus(source);
    const health: AdapterHealth = {
      source,
      readChannel: {
        state: probeResult.readChannelState,
        lastSyncedAt: this.lastSyncedAt ? new Date(this.lastSyncedAt) : null,
        degradeReason: probeResult.readDegradeReason,
      },
      controlChannel: {
        authState: controlAuthState,
        lastProbedAt: new Date(probeResult.probedAt),
        degradeReason: authResult.reason ?? probeResult.controlDegradeReason,
      },
      credentialSource: status.credentialSource,
      autoReadEnabled: status.autoReadEnabled,
      capabilities:
        this.capabilityOverrides.get(source) ??
        adapter.getCapabilities(stubSession(source)),
    };
    this.healthBySource.set(source, health);
    broadcastHealth(health);
    return health;
  }

  /** 隔离会话首次实弹成功后：写执行状态升级 + 能力位升级为 verified */
  markCapabilityVerified(source: string, action: string): void {
    const adapter = getAdapter(source);
    if (!adapter) return;
    const current =
      this.capabilityOverrides.get(source) ??
      adapter.getCapabilities(stubSession(source));
    const next = current.map((capability) =>
      capability.action === action
        ? { ...capability, state: "verified" as const, reason: undefined }
        : capability,
    );
    this.capabilityOverrides.set(source, next);
    this.writeExecution = "isolated-verified";
    const health = this.healthBySource.get(source);
    if (health) {
      health.capabilities = next;
      broadcastHealth(health);
    }
  }

  getCapabilities(source: string): Capability[] {
    const adapter = getAdapter(source);
    if (!adapter) return [];
    return (
      this.capabilityOverrides.get(source) ??
      adapter.getCapabilities(stubSession(source))
    );
  }

  markWriteExecutionVerified(): void {
    this.writeExecution = "isolated-verified";
  }

  /** 诊断面板：绝不返回凭证值 */
  diagnostics(): Diagnostics {
    return {
      writeExecution: this.writeExecution,
      kiloAuthProbe: this.kiloAuthProbe,
      isolation: isolationGuard.snapshot(),
      credentialPaths: mergedCredentialPaths(),
      // 真实结果：bootstrap 内以 sahai 自身启动方式跑过一次 authenticate()
      sahaiBootAuthenticate: this.sahaiBootResult,
    };
  }

  getSahaiBootResult(): string | null {
    return this.sahaiBootResult;
  }
}

export const probeService = new ProbeService();
