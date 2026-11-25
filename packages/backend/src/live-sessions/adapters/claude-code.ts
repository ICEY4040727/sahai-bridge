/**
 * ClaudeCodeAdapter —— 只读发现本机 Claude Code 会话。
 *
 * 数据面：
 * - `sessions/<pid>.json`：严格 /^\d+\.json$/，同目录 *.key / auth.json 一律不读；
 *   `pid` 存活 → running/idle，退出 → ended + stale。
 * - `projects/<name>/<id>.jsonl`：按 mtime 降序取前 N 个，首尾各 16KB 窗口提取元信息，
 *   绝不整文件读入；按 sessionId 与进程元数据去重（进程元数据优先）。
 * - `subscribe()`：byte-offset tail 对应 `.jsonl`，content 默认 null（内存窗口 / 不落库）。
 *
 * 控制面诚实分级：无公开 HTTP 网关 → send/abort `unsupported`，
 * resume `unknown + fallback:true`（派生新进程，非原会话继续）。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { join } from "node:path";
import type { Capability } from "../../../../shared/index.js";
import {
  CLAUDE_MAX_RECENT_FILES,
  CLAUDE_PROJECTS_DIR,
  CLAUDE_SESSIONS_DIR,
  HISTORICAL_STALE_MS,
} from "../config";
import {
  isAllowedJsonlFile,
  isPidSessionJson,
  jsonlTailService,
  readJsonlMetaWindow,
} from "../transcript";
import type {
  ActionResult,
  AuthResult,
  DiscoveredSession,
  ProbeResult,
  RawEvent,
  RawTranscriptRecord,
  ResolvedConfig,
  SessionSourceAdapter,
} from "./types.js";

function nowIso(): string {
  return new Date().toISOString();
}

function asString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function toIso(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function isPidAlive(pid: number | null): boolean {
  if (pid === null || !Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 表示进程存在但属于另一权限域，不能当作进程已退出
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readSessionJson(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function unsupportedAction(kind: string): ActionResult {
  return {
    ok: false,
    statusHint: `Claude Code 本地只读会话不提供 ${kind} 控制通道`,
    pathKind: "native",
    fallbackNote: null,
    errorCode: "UNSUPPORTED",
    runId: null,
    sourceAck: false,
    observable: null,
  };
}

/** 可注入根目录的适配器实例（测试用隔离 fixture，不碰真实用户目录） */
export class ClaudeCodeAdapter implements SessionSourceAdapter {
  readonly id = "claude-code";
  readonly label = "Claude Code（本地只读发现）";

  constructor(
    private readonly sessionsDir: string = CLAUDE_SESSIONS_DIR,
    private readonly projectsDir: string = CLAUDE_PROJECTS_DIR,
  ) {
    jsonlTailService.allowRoot(projectsDir);
  }

  async discover(): Promise<DiscoveredSession[]> {
    const active: DiscoveredSession[] = [];
    let sessionJsonNames: string[] = [];
    try {
      sessionJsonNames = readdirSync(this.sessionsDir);
    } catch {
      // 目录不存在 = 本机暂无活跃进程会话，不算错误
    }

    for (const name of sessionJsonNames) {
      if (!isPidSessionJson(name)) continue; // 严格白名单：绝不打开 *.key
      const pid = Number.parseInt(name.slice(0, -5), 10);
      const meta = readSessionJson(join(this.sessionsDir, name));
      if (!meta) continue;
      const sessionId = asString(meta.sessionId) ?? asString(meta.id) ?? String(pid);
      const alive = isPidAlive(pid);
      const status = asString(meta.status) ?? "unknown";
      const startedAt = toIso(meta.startedAt);
      const jsonPath = join(this.sessionsDir, name);
      let modifiedAt = nowIso();
      try {
        modifiedAt = new Date(statSync(jsonPath).mtimeMs).toISOString();
      } catch {
        // 文件在扫描期间被轮转时保留当前时间，不让单个文件击穿整轮发现
      }
      const updatedAt =
        toIso(meta.updatedAt) ?? toIso(meta.lastHeartbeat) ?? modifiedAt;
      active.push({
        source: this.id,
        externalSessionId: sessionId,
        title: asString(meta.name) ?? asString(meta.title) ?? null,
        sourceStatus: status,
        normalizedState: alive
          ? status === "running" || status === "busy"
            ? "running"
            : "idle"
          : "ended",
        cwd: asString(meta.cwd),
        endpoint: null,
        pid: alive ? pid : null,
        startedAt,
        updatedAt,
        lastSeenAt: updatedAt,
        lastHeartbeat: toIso(meta.lastHeartbeat),
        capabilityNotes:
          "Claude Code 本地只读通道；控制动作无公开网关，未验证不标 verified",
        readChannelState: "ok",
        raw: {
          kind: asString(meta.kind),
          entrypoint: asString(meta.entrypoint),
          sourceFile: jsonPath,
          stale: !alive,
        },
      });
    }

    const byId = new Map(active.map((session) => [session.externalSessionId, session]));
    const recentJsonl: { path: string; mtimeMs: number }[] = [];
    try {
      for (const project of readdirSync(this.projectsDir, { withFileTypes: true })) {
        if (!project.isDirectory()) continue;
        const projectDir = join(this.projectsDir, project.name);
        let files: Dirent[];
        try {
          files = readdirSync(projectDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const file of files) {
          if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
          const full = join(projectDir, file.name);
          if (!isAllowedJsonlFile(full, this.projectsDir)) continue;
          try {
            recentJsonl.push({ path: full, mtimeMs: statSync(full).mtimeMs });
          } catch {
            // 单文件轮转中：跳过，不影响其它会话
          }
        }
      }
    } catch {
      // projects 目录不存在时仅保留进程会话
    }
    recentJsonl.sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const { path: filePath, mtimeMs } of recentJsonl.slice(
      0,
      CLAUDE_MAX_RECENT_FILES,
    )) {
      const meta = readJsonlMetaWindow(filePath);
      if (!meta.sessionId) continue;
      const updatedAt = meta.lastTs ?? new Date(mtimeMs).toISOString();
      const raw = {
        kind: "history",
        gitBranch: meta.gitBranch,
        jsonlPath: filePath,
        stale: Date.now() - new Date(updatedAt).getTime() > HISTORICAL_STALE_MS,
      };
      const existing = byId.get(meta.sessionId);
      if (existing) {
        // 活跃进程元数据优先；只补回 jsonl tail 所需路径与缺失的历史元信息
        const existingRaw = (existing.raw ?? {}) as Record<string, unknown>;
        existing.raw = { ...raw, ...existingRaw, jsonlPath: filePath };
        existing.title ??= meta.title;
        existing.cwd ??= meta.cwd;
        continue;
      }
      byId.set(meta.sessionId, {
        source: this.id,
        externalSessionId: meta.sessionId,
        title: meta.title,
        sourceStatus: "jsonl-history",
        normalizedState: "ended",
        cwd: meta.cwd,
        endpoint: null,
        pid: null,
        startedAt: null,
        updatedAt,
        lastSeenAt: updatedAt,
        lastHeartbeat: null,
        capabilityNotes: "近期 JSONL 历史会话（首尾窗口元信息，正文不落库）",
        readChannelState: "ok",
        raw,
      });
    }
    return Array.from(byId.values());
  }

  subscribe(
    session: DiscoveredSession,
    onEvent: (event: RawEvent) => void,
  ): () => void {
    const tick = (): void => {
      jsonlTailService.tail(session, (record: RawTranscriptRecord) => onEvent(record));
    };
    const timer = setInterval(tick, 1000);
    (timer as unknown as { unref?: () => void }).unref?.();
    tick();
    return () => clearInterval(timer);
  }

  getCapabilities(_session: DiscoveredSession): Capability[] {
    return [
      {
        action: "message",
        state: "unsupported",
        reason: "Claude Code 本地文件为只读通道，无公开消息注入网关",
        fallback: false,
      },
      {
        action: "abort",
        state: "unsupported",
        reason: "无法安全地中止用户正在使用的宿主会话",
        fallback: false,
      },
      {
        action: "resume",
        state: "unknown",
        reason: "恢复需派生新进程，属于非原会话的 fallback，未隔离验证",
        fallback: true,
        fallbackNote: "将创建新进程 / 新会话，不是原会话继续",
      },
      {
        action: "attach",
        state: "unsupported",
        reason: "未提供程序化 attach 通道",
        fallback: false,
      },
    ];
  }

  async send(): Promise<ActionResult> {
    return unsupportedAction("message");
  }

  async abort(): Promise<ActionResult> {
    return unsupportedAction("abort");
  }

  async resume(): Promise<ActionResult> {
    return {
      ok: false,
      statusHint: "恢复需派生新进程，未完成隔离验证前不执行",
      pathKind: "fallback",
      fallbackNote: "将创建新进程 / 新会话，不是原会话继续",
      errorCode: "PROBE_UNKNOWN",
      runId: null,
      sourceAck: false,
      observable: null,
    };
  }

  async authenticate(_config: ResolvedConfig): Promise<AuthResult> {
    return {
      state: "unreachable",
      reason: "Claude Code 本地文件发现为只读通道，无控制面鉴权；控制按钮保持 unsupported/unknown",
      probedAt: nowIso(),
    };
  }

  async health(): Promise<ProbeResult> {
    let readable = false;
    for (const dir of [this.sessionsDir, this.projectsDir]) {
      try {
        readable = readable || existsSync(dir);
      } catch {
        // ignore
      }
    }
    return {
      readChannelState: readable ? "ok" : "unreachable",
      controlAuthState: "unreachable",
      readDegradeReason: readable
        ? null
        : "未检测到 Claude Code 会话目录（可通过 CLAUDE_HOME 指定）",
      controlDegradeReason: "本地文件只读通道，无控制面",
      probedAt: nowIso(),
      version: null,
    };
  }
}

export const claudeCodeAdapter = new ClaudeCodeAdapter();
