/**
 * JsonlTailService —— WorkBuddy 会话正文 byte-offset 增量 tail（架构 §5.7，U11 已 V）。
 *
 * 路径：`~/.workbuddy/projects/<cwd-slug>/<conversationId>.jsonl`
 * 映射：sessions/<pid>.json.sessionId ↔ app/sessions.json[].conversationId ↔ <id>.jsonl
 * 记录类型 → ExternalSessionEvent.kind 映射、byte offset 增量（半行保留不丢字节）、
 * 截断/重写回退全量、按 id+parentId 去重、内存环形窗口 N=200、
 * content 默认不落库/不打印。显式排除 tasks/<id>/1.json（任务清单，非正文）。
 *
 * 这是 V 级本地只读通道，优先级高于需凭证的 /api/v1/runs/{runId}/stream。
 */
import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import {
  buildEventDedupeKey,
  type ExternalSessionEvent,
} from "../../../shared/index.js";
import {
  RING_BUFFER_N,
  WB_PROJECTS_DIR,
  WB_TASKS_DIR,
} from "./config";
import type {
  DiscoveredSession,
  RawTranscriptRecord,
  TailResult,
} from "./adapters/types.js";

/** 逐行 jsonl type → ExternalSessionEvent.kind（U11 实测 keys_by_type） */
const RECORD_TYPE_TO_KIND: Record<string, string> = {
  message: "message",
  reasoning: "reasoning",
  function_call: "tool_call",
  function_call_result: "tool_result",
  "session-meta": "meta",
  "ai-title": "title",
  "file-history-snapshot": "snapshot",
  "resend-fork-notice": "fork_notice",
};

/** 进入正文实时窗口的 kind（状态事件只进 event-fragment 状态流，不占正文窗口） */
const WINDOW_KINDS = new Set([
  "message",
  "reasoning",
  "tool_call",
  "tool_result",
]);

/** 把源侧 epoch ms / ISO 串统一为 ISO 8601 UTC */
function toIso(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === "string") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function asString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

/**
 * 从 JSONL 首尾各 16KB 窗口提取元信息，绝不整文件读入。
 * 半行与坏 JSON 行静默跳过；窗口之间可能丢字段，因此返回的都是 best-effort。
 */
export interface JsonlMetaWindow {
  sessionId: string | null;
  cwd: string | null;
  title: string | null;
  gitBranch: string | null;
  lastTs: string | null;
}

export function readJsonlMetaWindow(filePath: string): JsonlMetaWindow {
  const result: JsonlMetaWindow = {
    sessionId: null,
    cwd: null,
    title: null,
    gitBranch: null,
    lastTs: null,
  };
  const WINDOW = 16 * 1024;
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return result;
  }
  try {
    const size = statSync(filePath).size;
    const headSize = Math.min(WINDOW, size);
    const tailStart = Math.max(headSize, size - WINDOW);
    const tailSize = size - tailStart;
    const chunks: Buffer[] = [];
    if (headSize > 0) {
      const head = Buffer.alloc(headSize);
      readSync(fd, head, 0, headSize, 0);
      chunks.push(head, Buffer.from("\n"));
    }
    if (tailSize > 0) {
      const tail = Buffer.alloc(tailSize);
      readSync(fd, tail, 0, tailSize, tailStart);
      chunks.push(Buffer.from("\n"), tail);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue; // 半行 / 坏行静默跳过
      }
      const ts = toIso(parsed.timestamp);
      if (ts && (!result.lastTs || ts > result.lastTs)) result.lastTs = ts;
      if (!result.sessionId) result.sessionId = asString(parsed.sessionId);
      if (!result.cwd) {
        result.cwd =
          asString(parsed.cwd) ?? asString((parsed.context as Record<string, unknown> | undefined)?.cwd);
      }
      if (!result.title) {
        result.title =
          asString(parsed.title) ??
          asString(parsed.slug) ??
          asString((parsed.summary as Record<string, unknown> | undefined)?.title);
      }
      if (!result.gitBranch) result.gitBranch = asString(parsed.gitBranch);
    }
  } catch {
    // 单文件损坏不影响其它会话发现
  } finally {
    closeSync(fd);
  }
  return result;
}

/** 文件名白名单：仅接受 <digits>.json，天然排除同目录 *.key */
export function isPidSessionJson(fileName: string): boolean {
  return /^\d+\.json$/.test(fileName);
}

/** 路径白名单：所有发现路径必须严格位于 allowedRoot 内（防 .. 穿越 / 凭据目录） */
export function isPathWithin(filePath: string, allowedRoot: string): boolean {
  const resolvedFile = resolve(filePath);
  const resolvedRoot = resolve(allowedRoot);
  if (resolvedFile === resolvedRoot) return true;
  const relative = resolvedFile.slice(resolvedRoot.length);
  return relative.startsWith(sep) && !relative.includes(`..${sep}`);
}

/** 仅允许普通 .jsonl 文件；显式拒绝 *.key / auth.json / 其它后缀 */
export function isAllowedJsonlFile(filePath: string, allowedRoot: string): boolean {
  return (
    extname(filePath).toLowerCase() === ".jsonl" &&
    isPathWithin(filePath, allowedRoot)
  );
}

export interface JsonlTailOptions {
  projectsDir?: string;
  ringN?: number;
  storeTranscript?: boolean;
}

export class JsonlTailService {
  private readonly byteOffsets = new Map<string, number>();
  /** 显式路径根白名单：未命中者永不作为正文源 */
  private readonly allowedRoots: string[];
  /** 上次解析残留的半行（字节），下次与新 chunk 合并，保证不丢字节 */
  private readonly halfLines = new Map<string, Buffer>();
  private readonly ringBuffers = new Map<string, RawTranscriptRecord[]>();
  private readonly dedupeSets = new Map<string, Set<string>>();
  private readonly truncatedFlags = new Map<string, boolean>();
  private projectsDir: string;
  private readonly ringN: number;
  private storeTranscript: boolean;

  constructor(options: JsonlTailOptions = {}) {
    this.projectsDir = options.projectsDir ?? WB_PROJECTS_DIR;
    this.allowedRoots = [this.projectsDir];
    this.ringN = options.ringN ?? RING_BUFFER_N;
    this.storeTranscript = options.storeTranscript ?? false;
  }

  /** 测试注入：把正文根目录指向项目内临时目录 */
  setProjectsDir(dir: string): void {
    this.projectsDir = dir;
    this.allowedRoots[0] = dir;
    this.resetAll();
  }

  /** 追加一个允许的只读正文根目录（如 CLAUDE_HOME/projects） */
  allowRoot(root: string): void {
    const normalized = resolve(root);
    if (!this.allowedRoots.includes(normalized)) this.allowedRoots.push(normalized);
  }

  /** 绝对路径直接定位 .jsonl；必须命中 allowedRoots 白名单 */
  resolveAbsoluteJsonlPath(filePath: string): string | null {
    const resolved = resolve(filePath);
    return this.allowedRoots.some((root) => isPathWithin(resolved, root))
      ? resolved
      : null;
  }

  /** D-C：仅用户显式开启后才允许 content 进入 SSE / 落库 */
  setStoreTranscript(enabled: boolean): void {
    this.storeTranscript = enabled;
  }

  isStoreTranscript(): boolean {
    return this.storeTranscript;
  }

  resetAll(): void {
    this.byteOffsets.clear();
    this.halfLines.clear();
    this.ringBuffers.clear();
    this.dedupeSets.clear();
    this.truncatedFlags.clear();
  }

  reset(sessionKey: string): void {
    this.byteOffsets.delete(sessionKey);
    this.halfLines.delete(sessionKey);
    this.ringBuffers.delete(sessionKey);
    this.dedupeSets.delete(sessionKey);
    this.truncatedFlags.delete(sessionKey);
  }

  getByteOffset(sessionKey: string): number {
    return this.byteOffsets.get(sessionKey) ?? 0;
  }

  getDedupeCount(sessionKey: string): number {
    return this.dedupeSets.get(sessionKey)?.size ?? 0;
  }

  /**
   * cwd → slug（U11 V 实样，中性示例）：
   * `Sahai\Worktree\Backend`
   *   → `sahai-worktree-backend`
   * 规则：反斜杠→连字符、冒号去除、转小写、空格保留。
   */
  resolveSlug(cwd: string): string {
    return cwd.replace(/\\/g, "-").replace(/:/g, "").toLowerCase();
  }

  /** 正文路径解析；绝不返回 tasks/<id>/1.json */
  resolveJsonlPath(cwd: string, conversationId: string): string {
    return join(this.projectsDir, this.resolveSlug(cwd), `${conversationId}.jsonl`);
  }

  /**
   * 显式排除 `~/.workbuddy/tasks/<id>/1.json`（任务清单，U11 / AC-20）。
   * 该路径永不作为正文源。
   */
  isTasksOneJson(path: string): boolean {
    const normalized = path.replace(/\//g, sep);
    const tasksDir = WB_TASKS_DIR.replace(/\//g, sep);
    return normalized.startsWith(tasksDir) && basename(normalized) === "1.json";
  }

  mapRecordTypeToKind(type: string): string {
    return RECORD_TYPE_TO_KIND[type] ?? "unknown";
  }

  /** 从会话快照提取 conversationId（同一 UUID 映射） */
  conversationIdFromSession(session: DiscoveredSession): string | null {
    const raw = session.raw ?? {};
    const candidate =
      raw.conversationId ??
      raw.sessionId ??
      (session.externalSessionId.startsWith("conversation:")
        ? session.externalSessionId.slice("conversation:".length)
        : null);
    return candidate ? String(candidate) : null;
  }

  /** 截断 / 重写回退全量：offset 归 0、清半行，靠 dedupe 去重避免重复事件 */
  fullRescanOnTruncate(sessionKey: string): void {
    this.byteOffsets.set(sessionKey, 0);
    this.halfLines.set(sessionKey, Buffer.alloc(0));
  }

  dedupe(sessionKey: string, id: string, parentId: string | null, source = "workbuddy"): string {
    return buildEventDedupeKey(source, sessionKey, id, parentId);
  }

  /** 隐私：返回仅含元信息的副本，绝不携带 content 明文 */
  redactContent(record: RawTranscriptRecord): RawTranscriptRecord {
    return { ...record, content: null };
  }

  /** 内存环形窗口（最近 N 条）；truncated=true 表示更早内容已淘汰 */
  window(
    sessionKey: string,
    limit: number,
  ): { records: RawTranscriptRecord[]; truncated: boolean } {
    const buffer = this.ringBuffers.get(sessionKey) ?? [];
    const safeLimit = limit > 0 ? Math.min(limit, buffer.length) : buffer.length;
    const records = buffer.slice(buffer.length - safeLimit);
    return {
      records,
      truncated:
        this.truncatedFlags.get(sessionKey) === true ||
        safeLimit < buffer.length,
    };
  }

  /**
   * 把内存窗口记录转成 API 用的 ExternalSessionEvent（content 默认 null）。
   * `lookupKey` 是 tail 使用的 externalSessionId，`sessionId` 是 sahai 内部 id；
   * 两者不同但必须分别填对，前端才能按内部 id 就地 merge。
   */
  windowAsEvents(
    sessionId: string,
    limit: number,
    lookupKey: string = sessionId,
  ): { records: ExternalSessionEvent[]; truncated: boolean } {
    const { records, truncated } = this.window(lookupKey, limit);
    const now = new Date().toISOString();
    return {
      records: records.map((record, index) => ({
        id: `exe_window_${sessionId}_${index}_${record.sourceRecordId}`,
        sessionId,
        dedupeKey: record.dedupeKey,
        sourceRecordId: record.sourceRecordId,
        parentId: record.parentId,
        recordType: record.recordType,
        role: record.role,
        kind: record.kind,
        content: this.storeTranscript ? record.content : null,
        cwd: record.cwd,
        sourceTs: record.sourceTs ? new Date(record.sourceTs) : null,
        createdAt: new Date(now),
      })),
      truncated,
    };
  }

  /**
   * 执行一次增量 tail。
   *
   * - size > offset：只从 offset 读到末尾，逐行 JSON.parse；
   *   末尾半行以字节形式保留到下次，不解析、不丢字节。
   * - size < offset（截断/重写/rotate）：回退全量，靠 dedupe 去重，
   *   并记录一条 snapshot 级「正文文件重写」状态事件。
   * - size == offset：无新增，跳过。
   */
  tail(
    session: DiscoveredSession,
    onRecord?: (record: RawTranscriptRecord) => void,
  ): TailResult {
    const sessionKey = session.externalSessionId;
    const conversationId = this.conversationIdFromSession(session);
    const cwd = session.cwd ?? asString(session.raw?.workDir) ?? "";
    if (!conversationId || !cwd) {
      return {
        records: [],
        status: "not_ready",
        reason: "正文文件未就绪（缺少 conversationId 或 cwd）",
      };
    }
    const rawPath = session.raw?.jsonlPath;
    const path =
      typeof rawPath === "string" && rawPath.length > 0
        ? this.resolveAbsoluteJsonlPath(rawPath)
        : this.resolveJsonlPath(cwd, conversationId);
    if (
      !path ||
      !this.allowedRoots.some((root) => isAllowedJsonlFile(path, root))
    ) {
      return {
        records: [],
        status: "error",
        reason: "正文路径不在只读白名单内，已拒绝",
      };
    }
    if (this.isTasksOneJson(path)) {
      return {
        records: [],
        status: "error",
        reason: "tasks/<id>/1.json 是任务清单，显式排除，不作为正文",
      };
    }
    if (!existsSync(path)) {
      return {
        records: [],
        status: "not_ready",
        reason: "正文文件未就绪",
      };
    }

    const records: RawTranscriptRecord[] = [];
    let rewriteDetected = false;
    try {
      const stat = statSync(path);
      const size = stat.size;
      let offset = this.byteOffsets.get(sessionKey) ?? 0;
      if (size < offset) {
        // 文件被截断 / 重写：回退全量
        this.fullRescanOnTruncate(sessionKey);
        offset = 0;
        rewriteDetected = true;
      }
      if (size === offset) {
        return { records: [], status: "ok", reason: null };
      }
      const bytesToRead = size - offset;
      const fd = openSync(path, "r");
      const chunk = Buffer.alloc(bytesToRead);
      try {
        readSync(fd, chunk, 0, bytesToRead, offset);
      } finally {
        closeSync(fd);
      }

      // 半行以「字节」保留，合并后再整体解码，避免切断 UTF-8 多字节字符
      const carry = this.halfLines.get(sessionKey) ?? Buffer.alloc(0);
      const combined = Buffer.concat([carry, chunk]);
      const lastNewline = combined.lastIndexOf(0x0a);
      if (lastNewline < 0) {
        this.halfLines.set(sessionKey, Buffer.from(combined));
        this.byteOffsets.set(sessionKey, size);
        return { records: [], status: "ok", reason: null };
      }
      const complete = combined.subarray(0, lastNewline + 1);
      const rest = combined.subarray(lastNewline + 1);
      this.halfLines.set(sessionKey, Buffer.from(rest));
      // offset 推进到本次已读取的文件末尾；半行只在内存 carry 中，下次不重读
      this.byteOffsets.set(sessionKey, size);

      const text = complete.toString("utf8");
      let lineIndex = 0;
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        lineIndex += 1;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          // 坏行跳过：不抛错、不粘贴内容
          continue;
        }
        const type = asString(parsed.type) ?? "unknown";
        const id = asString(parsed.id) ?? `${type}-${lineIndex}-${size}`;
        const parentId = asString(parsed.parentId);
        const recordSessionId =
          asString(parsed.sessionId) ?? conversationId;
        const dedupeKey = buildEventDedupeKey(
          session.source,
          recordSessionId,
          id,
          parentId,
        );
        let seen = this.dedupeSets.get(sessionKey);
        if (!seen) {
          seen = new Set<string>();
          this.dedupeSets.set(sessionKey, seen);
        }
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const record: RawTranscriptRecord = {
          dedupeKey,
          sourceRecordId: id,
          parentId,
          recordType: type,
          kind: this.mapRecordTypeToKind(type),
          role: asString(parsed.role),
          // D-C 默认 false：正文不落库、不进 SSE 明文
          content: this.storeTranscript
            ? asString(parsed.content)
            : null,
          cwd: asString(parsed.cwd) ?? session.cwd,
          sourceTs: toIso(parsed.timestamp),
        };
        records.push(record);
        this.pushToWindow(sessionKey, record);
        onRecord?.(record);
      }

      if (rewriteDetected) {
        // 状态事件：正文文件重写（仅元信息，不占正文窗口）
        const rewriteRecord: RawTranscriptRecord = {
          dedupeKey: buildEventDedupeKey(
            session.source,
            conversationId,
            `rewrite-${size}`,
            null,
          ),
          sourceRecordId: `rewrite-${size}`,
          parentId: null,
          recordType: "sahai-rewrite",
          kind: "snapshot",
          role: null,
          content: null,
          cwd: session.cwd,
          sourceTs: null,
        };
        records.push(rewriteRecord);
        onRecord?.(rewriteRecord);
      }
      return { records, status: "ok", reason: null };
    } catch (error) {
      return {
        records: [],
        status: "error",
        reason:
          error instanceof Error ? error.message : String(error ?? "unknown"),
      };
    }
  }

  private pushToWindow(sessionKey: string, record: RawTranscriptRecord): void {
    if (!WINDOW_KINDS.has(record.kind)) return;
    let buffer = this.ringBuffers.get(sessionKey);
    if (!buffer) {
      buffer = [];
      this.ringBuffers.set(sessionKey, buffer);
    }
    buffer.push(record);
    while (buffer.length > this.ringN) {
      buffer.shift();
      this.truncatedFlags.set(sessionKey, true);
    }
  }
}

/** 全局单例；discovery / workbuddy 适配器 / 路由共享同一窗口与 offset */
export const jsonlTailService = new JsonlTailService();
