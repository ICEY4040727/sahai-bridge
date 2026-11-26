/**
 * OpenCodeAdapter —— 双通道只读发现 + 优雅降级。
 *
 * ① `OPENCODE_BIN session list --format json`：异步 Bun.spawn + 超时，
 *    Windows 优先解析 .cmd/.exe 包装器（绝不执行 auth.json 等凭据文件）。
 * ② `OPENCODE_DB_PATH` 本地 SQLite：只读打开，仅查会话元信息列。
 * ③ 二者均不存在：health() 返回可读 unreachable，discover() 返回 []，不影响其它源。
 *
 * 控制面：未完成 loopback 鉴权验证前一律 unknown，绝不伪造 verified。
 */
import { existsSync } from "node:fs";
import type { Capability } from "../../../../shared/index.js";
import { OPENCODE_BIN, OPENCODE_DB_PATH } from "../config";
import type {
  ActionResult,
  AuthResult,
  DiscoveredSession,
  ProbeResult,
  RawEvent,
  ResolvedConfig,
  SessionSourceAdapter,
} from "./types.js";

const SPAWN_TIMEOUT_MS = 10000;

function nowIso(): string {
  return new Date().toISOString();
}

function asString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function toIso(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    // 兼容 CLI/SQLite 可能给出的 10 位 epoch 秒
    const ms = value > 0 && value < 1e11 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

/** Windows 下裸 .cmd shim 可能触发 ENOENT，优先解析实际包装器 */
function resolveCommand(bin: string): string {
  if (bin.includes("/") || bin.includes("\\")) {
    return bin;
  }
  const resolved = Bun.which(bin);
  if (!resolved) {
    return bin;
  }
  if (process.platform !== "win32") {
    return resolved;
  }
  if (/\.(cmd|exe|bat)$/i.test(resolved)) {
    return resolved;
  }
  for (const ext of [".cmd", ".exe", ".bat"]) {
    if (existsSync(`${resolved}${ext}`)) {
      return `${resolved}${ext}`;
    }
  }
  return resolved;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nestedTime(raw: Record<string, unknown>): Record<string, unknown> {
  return asRecord(raw.time) ?? {};
}

function fromApiSession(value: unknown): DiscoveredSession | null {
  const raw = asRecord(value);
  if (!raw) {
    return null;
  }
  const id =
    asString(raw.id) ?? asString(raw.sessionID) ?? asString(raw.sessionId);
  if (!id) {
    return null;
  }
  const time = nestedTime(raw);
  const updatedAt =
    toIso(raw.time_updated) ??
    toIso(time.updated) ??
    toIso(raw.updatedAt) ??
    toIso(raw.updated) ??
    toIso(raw.time_created) ??
    toIso(time.created) ??
    toIso(raw.createdAt) ??
    toIso(raw.created) ??
    nowIso();
  return {
    source: "opencode",
    externalSessionId: id,
    title: asString(raw.title) ?? null,
    sourceStatus: asString(raw.status) ?? "unknown",
    normalizedState: "idle",
    cwd: asString(raw.directory) ?? asString(raw.cwd),
    endpoint: null,
    pid: null,
    startedAt:
      toIso(raw.time_created) ??
      toIso(time.created) ??
      toIso(raw.createdAt) ??
      toIso(raw.created),
    updatedAt,
    lastSeenAt: updatedAt,
    lastHeartbeat: null,
    capabilityNotes:
      "OpenCode 只读发现；控制动作未做 401→200 验收，保持 unknown",
    readChannelState: "ok",
    raw: { id },
  };
}

/** 可注入命令与 DB 路径的适配器实例（测试用隔离 fixture） */
export class OpenCodeAdapter implements SessionSourceAdapter {
  readonly id = "opencode";
  readonly label = "OpenCode（只读发现）";

  constructor(
    private readonly bin: string = OPENCODE_BIN,
    private readonly dbPath: string = OPENCODE_DB_PATH,
  ) {}

  private commandAvailable(): boolean {
    if (this.bin.includes("/") || this.bin.includes("\\")) {
      return existsSync(this.bin);
    }
    return Boolean(Bun.which(this.bin));
  }

  async discover(): Promise<DiscoveredSession[]> {
    if (this.commandAvailable()) {
      const cli = await this.discoverViaCli();
      if (cli !== null) {
        return cli;
      }
    }
    if (existsSync(this.dbPath)) {
      return this.discoverViaDb();
    }
    return [];
  }

  private async discoverViaCli(): Promise<DiscoveredSession[] | null> {
    const command = resolveCommand(this.bin);
    try {
      const child = Bun.spawn(
        [command, "session", "list", "--format", "json"],
        {
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const timer = setTimeout(() => child.kill(), SPAWN_TIMEOUT_MS);
      const [stdout, stderr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      clearTimeout(timer);
      const exitCode = await child.exited;
      if (exitCode !== 0) {
        throw new Error(`CLI exit ${exitCode}: ${stderr.slice(0, 200)}`);
      }
      const parsed = JSON.parse(stdout) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(asRecord(parsed)?.sessions)
          ? (asRecord(parsed)?.sessions as unknown[])
          : [];
      return list
        .map((item) => fromApiSession(item))
        .filter((item): item is DiscoveredSession => item !== null);
    } catch {
      return null; // CLI 失败 → 继续走 DB 兜底
    }
  }

  private discoverViaDb(): DiscoveredSession[] {
    try {
      const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
      const db = new Database(this.dbPath, { readonly: true });
      try {
        const tables = db
          .query("SELECT name FROM sqlite_master WHERE type='table'")
          .all() as { name: string }[];
        if (!tables.some((table) => table.name === "session")) {
          return [];
        }
        const rows = db
          .query(
            "SELECT id, title, directory, time_created, time_updated FROM session ORDER BY time_updated DESC LIMIT 200",
          )
          .all() as Record<string, unknown>[];
        return rows
          .map((row) => fromApiSession(row))
          .filter((item): item is DiscoveredSession => item !== null);
      } finally {
        db.close();
      }
    } catch {
      return [];
    }
  }

  subscribe(
    _session: DiscoveredSession,
    _onEvent: (event: RawEvent) => void,
  ): () => void {
    // OpenCode 的事件由轮询（opencode.db / CLI）产生，无推送通道可退订
    return () => undefined;
  }

  getCapabilities(_session: DiscoveredSession): Capability[] {
    const pending = (
      action: Capability["action"],
      fallback = false,
    ): Capability => ({
      action,
      state: "unknown",
      reason:
        "OpenCode 控制面未完成 loopback 401→200 鉴权验证，保持 unknown 置灰",
      fallback,
      fallbackNote: fallback ? "可能派生新会话（非原会话继续）" : undefined,
    });
    return [
      pending("message"),
      pending("abort"),
      pending("resume", true),
      pending("attach"),
    ];
  }

  async send(): Promise<ActionResult> {
    return this.unverified("message");
  }

  async abort(): Promise<ActionResult> {
    return this.unverified("abort");
  }

  async resume(): Promise<ActionResult> {
    return this.unverified("resume");
  }

  private unverified(action: string): ActionResult {
    return {
      ok: false,
      statusHint: `OpenCode ${action} 控制面未验证，已拒绝执行`,
      pathKind: "native",
      fallbackNote: null,
      errorCode: "PROBE_UNKNOWN",
      runId: null,
      sourceAck: false,
      observable: null,
    };
  }

  async authenticate(_config: ResolvedConfig): Promise<AuthResult> {
    return {
      state: "unknown",
      reason: "OpenCode 控制面未完成 loopback 401→200 验证，不预置 ok",
      probedAt: nowIso(),
    };
  }

  async health(): Promise<ProbeResult> {
    const cli = this.commandAvailable();
    const db = existsSync(this.dbPath);
    return {
      readChannelState: cli || db ? "ok" : "unreachable",
      controlAuthState: "unknown",
      readDegradeReason:
        cli || db
          ? null
          : "本机未检测到 opencode CLI 或本地会话库（可通过 OPENCODE_BIN / OPENCODE_DB_PATH 指定）",
      controlDegradeReason: "控制面未完成 loopback 鉴权验证，保持 unknown",
      probedAt: nowIso(),
      version: null,
    };
  }
}

export const openCodeAdapter = new OpenCodeAdapter();
