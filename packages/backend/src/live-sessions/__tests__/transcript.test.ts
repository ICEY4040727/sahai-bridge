/**
 * WorkBuddy 正文 tail 单测（架构 §5.7 / AC-20 / AC-23 / AC-24）。
 * 全程只读写项目内临时目录，不触碰系统临时目录、不碰任何真实会话文件。
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { JsonlTailService } from "../transcript";
import { WB_TASKS_DIR } from "../config";
import type { DiscoveredSession, RawTranscriptRecord } from "../adapters/types";

const TEST_ROOT = resolve(import.meta.dirname, "../../../data");
const CWD = "Sahai\\Worktree\\Backend";
const CWD_SLUG = "sahai-worktree-backend";
const CONVERSATION_ID = "conv-tail-1";

let tempDir = "";
let jsonlPath = "";

function session(): DiscoveredSession {
  const now = new Date().toISOString();
  return {
    source: "workbuddy",
    externalSessionId: `conversation:${CONVERSATION_ID}`,
    title: "正文 tail 测试",
    sourceStatus: "idle",
    normalizedState: "idle",
    cwd: CWD,
    endpoint: null,
    pid: null,
    startedAt: now,
    updatedAt: now,
    lastSeenAt: now,
    lastHeartbeat: null,
    capabilityNotes: null,
    readChannelState: "ok",
    raw: { conversationId: CONVERSATION_ID },
  };
}

function line(type: string, id: string, content: string): string {
  return `${JSON.stringify({
    id,
    type,
    role: "user",
    content,
    sessionId: CONVERSATION_ID,
    timestamp: Date.now(),
  })}\n`;
}

beforeAll(() => {
  mkdirSync(TEST_ROOT, { recursive: true });
  tempDir = mkdtempSync(join(TEST_ROOT, "tail-test-"));
  mkdirSync(join(tempDir, CWD_SLUG), {
    recursive: true,
  });
  jsonlPath = join(
    tempDir,
    CWD_SLUG,
    `${CONVERSATION_ID}.jsonl`,
  );
});

afterAll(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("JsonlTailService — 路径映射 / 任务清单排除 / 类型映射", () => {
  test("cwd → slug → <conversationId>.jsonl，同一 UUID 映射", () => {
    const tail = new JsonlTailService({ projectsDir: tempDir });
    expect(tail.resolveSlug(CWD)).toBe(CWD_SLUG);
    // 保留「冒号去除」分支覆盖：中性占位输入同样按规则转换
    expect(tail.resolveSlug("Sahai:Worktree\\Backend")).toBe(
      "sahaiworktree-backend",
    );
    expect(tail.resolveJsonlPath(CWD, CONVERSATION_ID)).toBe(jsonlPath);
    expect(tail.conversationIdFromSession(session())).toBe(CONVERSATION_ID);
  });

  test("tasks/<id>/1.json 显式排除，projects/*.jsonl 不误判", () => {
    const tail = new JsonlTailService({ projectsDir: tempDir });
    expect(
      tail.isTasksOneJson(join(WB_TASKS_DIR, "abc", "1.json")),
    ).toBe(true);
    expect(tail.isTasksOneJson(jsonlPath)).toBe(false);
  });

  test("七类记录类型映射", () => {
    const tail = new JsonlTailService({ projectsDir: tempDir });
    expect(tail.mapRecordTypeToKind("message")).toBe("message");
    expect(tail.mapRecordTypeToKind("reasoning")).toBe("reasoning");
    expect(tail.mapRecordTypeToKind("function_call")).toBe("tool_call");
    expect(tail.mapRecordTypeToKind("function_call_result")).toBe("tool_result");
    expect(tail.mapRecordTypeToKind("session-meta")).toBe("meta");
    expect(tail.mapRecordTypeToKind("ai-title")).toBe("title");
    expect(tail.mapRecordTypeToKind("file-history-snapshot")).toBe("snapshot");
    expect(tail.mapRecordTypeToKind("other")).toBe("unknown");
  });

  test("正文文件未找到 → not_ready「正文文件未就绪」，不空白", () => {
    const tail = new JsonlTailService({ projectsDir: tempDir });
    const result = tail.tail(
      session(),
      () => undefined,
    );
    expect(result.status).toBe("not_ready");
    expect(result.reason).toContain("正文文件未就绪");
  });
});

describe("JsonlTailService — byte-offset 增量 / 半行保留 / 截断回退 / 去重", () => {
  test("半行保留不丢字节，下次追加后完整解析", () => {
    writeFileSync(jsonlPath, "", "utf8");
    const tail = new JsonlTailService({ projectsDir: tempDir });
    const collected: RawTranscriptRecord[] = [];
    const first = line("message", "m1", "第一条");
    const half = '{"id":"m2","type":"message","role":"user","content":"第二条"';
    writeFileSync(jsonlPath, first + half, "utf8");

    const r1 = tail.tail(session(), (record) => collected.push(record));
    expect(r1.status).toBe("ok");
    expect(r1.records).toHaveLength(1);
    expect(r1.records[0].sourceRecordId).toBe("m1");
    expect(tail.getByteOffset(session().externalSessionId)).toBe(
      Buffer.byteLength(first + half, "utf8"),
    );

    appendFileSync(
      jsonlPath,
      `,"sessionId":"${CONVERSATION_ID}"}\n` + line("message", "m3", "第三条"),
      "utf8",
    );
    const r2 = tail.tail(session(), (record) => collected.push(record));
    expect(r2.status).toBe("ok");
    const ids = r2.records.map((item) => item.sourceRecordId);
    expect(ids).toContain("m2");
    expect(ids).toContain("m3");
    expect(ids).not.toContain("m1");
    expect(tail.getDedupeCount(session().externalSessionId)).toBe(3);
    expect(collected).toHaveLength(3);
  });

  test("size<offset 截断/重写 → 回退全量 + 重写状态事件 + 去重不重复", () => {
    writeFileSync(
      jsonlPath,
      line("message", "r1", "A") + line("message", "r2", "B"),
      "utf8",
    );
    const tail = new JsonlTailService({ projectsDir: tempDir });
    const first = tail.tail(session());
    expect(first.records).toHaveLength(2);
    const offsetBefore = tail.getByteOffset(session().externalSessionId);
    expect(offsetBefore).toBeGreaterThan(0);

    writeFileSync(jsonlPath, line("message", "r1", "A"), "utf8");
    const second = tail.tail(session());
    expect(second.status).toBe("ok");
    expect(second.records.map((item) => item.sourceRecordId)).not.toContain("r1");
    expect(
      second.records.some((item) => item.recordType === "sahai-rewrite"),
    ).toBe(true);
    expect(tail.getByteOffset(session().externalSessionId)).toBeLessThan(
      offsetBefore,
    );
  });

  test("重复行按 id+parentId 去重", () => {
    writeFileSync(jsonlPath, "", "utf8");
    const tail = new JsonlTailService({ projectsDir: tempDir });
    const raw = line("message", "dup-1", "X");
    writeFileSync(jsonlPath, raw, "utf8");
    expect(tail.tail(session()).records).toHaveLength(1);
    appendFileSync(jsonlPath, raw, "utf8");
    expect(tail.tail(session()).records).toHaveLength(0);
    expect(tail.getDedupeCount(session().externalSessionId)).toBe(1);
  });

  test("内存环形窗口 N=3，truncated=true", () => {
    writeFileSync(jsonlPath, "", "utf8");
    const tail = new JsonlTailService({ projectsDir: tempDir, ringN: 3 });
    const payload =
      line("message", "w1", "1") +
      line("message", "w2", "2") +
      line("message", "w3", "3") +
      line("message", "w4", "4") +
      line("message", "w5", "5");
    writeFileSync(jsonlPath, payload, "utf8");
    tail.tail(session());
    const win = tail.window(session().externalSessionId, 200);
    expect(win.records).toHaveLength(3);
    expect(win.records.map((item) => item.sourceRecordId)).toEqual([
      "w3",
      "w4",
      "w5",
    ]);
    expect(win.truncated).toBe(true);
  });

  test("storeTranscript=false 默认 content=NULL；true 才带正文", () => {
    writeFileSync(jsonlPath, line("message", "c1", "敏感正文"), "utf8");
    const defaultTail = new JsonlTailService({ projectsDir: tempDir });
    const defaultRecords = defaultTail.tail(session()).records;
    expect(defaultRecords).toHaveLength(1);
    expect(defaultRecords[0].content).toBeNull();
    expect(
      defaultTail.windowAsEvents(session().externalSessionId, 200).records[0]
        .content,
    ).toBeNull();
    // 查询键（externalSessionId）与输出 sessionId（sahai 内部 id）可分离
    const separated = defaultTail.windowAsEvents(
      "exs_internal_1",
      200,
      session().externalSessionId,
    );
    expect(separated.records).toHaveLength(1);
    expect(separated.records[0].sessionId).toBe("exs_internal_1");

    writeFileSync(jsonlPath, "", "utf8");
    const persistTail = new JsonlTailService({
      projectsDir: tempDir,
      storeTranscript: true,
    });
    writeFileSync(jsonlPath, line("message", "c1", "敏感正文"), "utf8");
    const persistRecords = persistTail.tail(session()).records;
    expect(persistRecords[0].content).toBe("敏感正文");
    expect(persistTail.isStoreTranscript()).toBe(true);
  });
});
