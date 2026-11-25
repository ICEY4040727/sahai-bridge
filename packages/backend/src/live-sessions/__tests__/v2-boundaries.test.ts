/**
 * Live Sessions v2 — 安全边界与适配器单测。
 * 只读写仓库内 data/ 临时目录与隔离测试库；绝不打开 *.key / auth.json。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { SessionsSnapshot } from "../../../../shared/index.js";
import { ClaudeCodeAdapter } from "../adapters/claude-code";
import { OpenCodeAdapter } from "../adapters/opencode";
import { isMockSourceEnabled } from "../config";
import { computeStale } from "../discovery";
import {
  isAllowedJsonlFile,
  isPidSessionJson,
  readJsonlMetaWindow,
} from "../transcript";

const {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} = fs;

const TEST_ROOT = resolve(import.meta.dirname, "../../../data");
let fixtureRoot = "";

beforeAll(() => {
  fixtureRoot = mkdtempSync(join(TEST_ROOT, "v2-adapter-"));
});

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("ClaudeCodeAdapter — 凭据隔离与首尾窗口", () => {
  test("严格仅读 <pid>.json，同目录 .key 被白名单排除", async () => {
    const sessionsDir = join(fixtureRoot, "sessions");
    const projectsDir = join(fixtureRoot, "projects");
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(projectsDir, { recursive: true });
    const keyPath = join(sessionsDir, "12345.deadbeef.key");
    writeFileSync(keyPath, "SENSITIVE-NEVER-READ");
    writeFileSync(
      join(sessionsDir, "12345.json"),
      JSON.stringify({
        sessionId: "cc-live-1",
        pid: 12345,
        cwd: "repo/subdir",
        name: "live title",
        kind: "interactive",
        status: "running",
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(join(sessionsDir, "notes.json"), "{}"); // 非数字名，跳过

    // Bun 1.4 的 ESM namespace 绑定不可重新定义，无法用 defineProperty 监视
    // node:fs.openSync。白名单是读取前的强制门禁，这里直接验证门禁与发现结果。
    const sessions = await new ClaudeCodeAdapter(
      sessionsDir,
      projectsDir,
    ).discover();
    expect(sessions.map((item) => item.externalSessionId)).toEqual(["cc-live-1"]);
    expect(sessions[0].raw.kind).toBe("interactive");
    expect(isPidSessionJson("12345.deadbeef.key")).toBe(false);
    expect(
      isAllowedJsonlFile(join(projectsDir, "12345.deadbeef.key"), projectsDir),
    ).toBe(false);
    expect(statSync(keyPath).size).toBe(Buffer.byteLength("SENSITIVE-NEVER-READ"));
  });

  test("超大 .jsonl 仅首尾窗口读取并提取元信息", async () => {
    const projectsDir = join(fixtureRoot, "projects");
    const project = join(projectsDir, "repo-slug");
    mkdirSync(project, { recursive: true });
    const jsonlPath = join(project, "cc-history.jsonl");
    const head = `${JSON.stringify({ type: "session-meta", sessionId: "cc-history", cwd: "repo", slug: "history-title", gitBranch: "main", timestamp: new Date().toISOString() })}\n`;
    const middle = `x`.repeat(128 * 1024);
    const tail = `${JSON.stringify({ type: "message", sessionId: "cc-history", timestamp: new Date(Date.now() - 1000).toISOString() })}\n`;
    writeFileSync(jsonlPath, `${head}${middle}${tail}`);
    const meta = readJsonlMetaWindow(jsonlPath);
    expect(meta.sessionId).toBe("cc-history");
    expect(meta.cwd).toBe("repo");
    expect(meta.title).toBe("history-title");
    expect(meta.gitBranch).toBe("main");
    expect(meta.lastTs).not.toBeNull();

    const adapter = new ClaudeCodeAdapter(
      join(fixtureRoot, "empty-sessions"),
      projectsDir,
    );
    const discovered = await adapter.discover();
    expect(discovered.some((item) => item.externalSessionId === "cc-history")).toBe(true);
  });

  test("文件名白名单拒绝 .key 与非数字 json", () => {
    expect(isPidSessionJson("123.json")).toBe(true);
    expect(isPidSessionJson("123.deadbeef.key")).toBe(false);
    expect(isPidSessionJson("auth.json")).toBe(false);
  });
});

describe("OpenCodeAdapter — 缺失源干净降级", () => {
  test("CLI 与 DB 都不存在时 health=unreachable 且 discover=[]", async () => {
    const adapter = new OpenCodeAdapter(
      "sahai-nonexistent-opencode-command",
      join(fixtureRoot, "missing", "opencode.db"),
    );
    const health = await adapter.health();
    expect(health.readChannelState).toBe("unreachable");
    expect(health.readDegradeReason).toContain("OPENCODE_BIN");
    expect(await adapter.discover()).toEqual([]);
  });
});

describe("v2 共享契约与门控", () => {
  test("SessionsSnapshot 兼容旧调用并支持可选计数", () => {
    const now = new Date().toISOString();
    expect(
      SessionsSnapshot.parse({
        sessions: [],
        totalCount: 0,
        staleCount: 0,
      }),
    ).toEqual({ sessions: [], totalCount: 0, staleCount: 0 });
    expect(SessionsSnapshot.parse({ sessions: [] })).toEqual({ sessions: [] });
    void now;
  });

  test("isMockSourceEnabled 默认测试态开启，显式 0 关闭", () => {
    expect(isMockSourceEnabled()).toBe(true);
    const prior = process.env.SAHAI_ENABLE_MOCK_SOURCE;
    process.env.SAHAI_ENABLE_MOCK_SOURCE = "0";
    try {
      expect(isMockSourceEnabled()).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.SAHAI_ENABLE_MOCK_SOURCE;
      else process.env.SAHAI_ENABLE_MOCK_SOURCE = prior;
    }
  });

  test("无存活 pid 的历史会话超 24h 才 stale", () => {
    const base = {
      pid: null,
      lastHeartbeat: null,
    };
    expect(
      computeStale({
        ...base,
        updatedAt: new Date(Date.now() - 25 * 3600_000).toISOString(),
      }),
    ).toBe(true);
    expect(
      computeStale({
        ...base,
        updatedAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ).toBe(false);
  });
});
