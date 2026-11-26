/**
 * 0009 迁移与 AC-19 回归：三张独立表；tasks / 既有表一行不改。
 * 只读校验，不修改任何迁移文件、不触碰真实业务数据。
 */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runMigrations } from "../../db/client";

const BACKEND_ROOT = join(import.meta.dirname, "../../..");
const MIGRATIONS = join(BACKEND_ROOT, "drizzle");

async function text(path: string): Promise<string> {
  return await Bun.file(path).text();
}

describe("0009_live_sessions 迁移三件套", () => {
  test("SQL 只新建三张独立表与索引，不含 ALTER/DROP tasks", async () => {
    const sql = await text(join(MIGRATIONS, "0009_live_sessions.sql"));
    expect(sql).toContain("CREATE TABLE `external_sessions`");
    expect(sql).toContain("CREATE TABLE `external_session_messages`");
    expect(sql).toContain("CREATE TABLE `external_session_events`");
    expect(sql).toContain("`store_transcript` integer DEFAULT 0 NOT NULL");
    expect(sql).toContain("`is_host_interactive` integer DEFAULT 0 NOT NULL");
    expect(sql).not.toMatch(/ALTER\s+TABLE\s+`?tasks`?/i);
    expect(sql).not.toMatch(/DROP\s+TABLE\s+`?tasks`?/i);
    expect(sql).not.toMatch(/CREATE\s+TABLE\s+`?tasks`?/i);
    expect(sql).not.toMatch(/INSERT\s+INTO\s+`?tasks`?/i);
  });

  test("_journal.json idx:9、tag 0009_live_sessions、breakpoints=true", async () => {
    const journal = JSON.parse(
      await text(join(MIGRATIONS, "meta/_journal.json")),
    ) as {
      entries: Array<{ idx: number; tag: string; breakpoints: boolean }>;
    };
    const entry = journal.entries.find((item) => item.idx === 9);
    expect(entry).toBeDefined();
    expect(entry?.tag).toBe("0009_live_sessions");
    expect(entry?.breakpoints).toBe(true);
    expect(journal.entries.filter((item) => item.idx === 9)).toHaveLength(1);
  });

  test("0009_snapshot.json 链接 0008 且含全部既有表 + 三张新表", async () => {
    const prev = JSON.parse(
      await text(join(MIGRATIONS, "meta/0008_snapshot.json")),
    ) as { id: string; tables: Record<string, unknown> };
    const next = JSON.parse(
      await text(join(MIGRATIONS, "meta/0009_snapshot.json")),
    ) as { prevId: string; tables: Record<string, unknown> };
    expect(next.prevId).toBe(prev.id);
    for (const name of Object.keys(prev.tables)) {
      expect(next.tables[name]).toBeDefined();
    }
    expect(next.tables.external_sessions).toBeDefined();
    expect(next.tables.external_session_messages).toBeDefined();
    expect(next.tables.external_session_events).toBeDefined();
    expect(Object.keys(next.tables).length).toBe(
      Object.keys(prev.tables).length + 3,
    );
  });
});

describe("AC-19 — 迁移后 tasks 表结构与行数不变", () => {
  test("重复执行迁移，PRAGMA table_info(tasks) 与 COUNT(*) 完全一致", () => {
    const dbPath = process.env.DB_PATH ?? "data/test.db";
    const sqlite = new Database(dbPath);
    try {
      const before = sqlite.query("PRAGMA table_info(tasks)").all() as Array<{
        name: string;
      }>;
      const countBefore = sqlite
        .query("SELECT COUNT(*) AS n FROM tasks")
        .get() as { n: number };
      runMigrations();
      const after = sqlite.query("PRAGMA table_info(tasks)").all() as Array<{
        name: string;
      }>;
      const countAfter = sqlite
        .query("SELECT COUNT(*) AS n FROM tasks")
        .get() as { n: number };
      expect(after).toEqual(before);
      expect(countAfter.n).toBe(countBefore.n);
      const names = after.map((item) => item.name);
      expect(names).toContain("status");
      expect(names).toContain("executor");
      expect(names).not.toContain("is_host_interactive");
      expect(names).not.toContain("store_transcript");
    } finally {
      sqlite.close();
    }
  });
});
