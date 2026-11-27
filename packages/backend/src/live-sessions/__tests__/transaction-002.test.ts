/**
 * T004 事务行为探针（plan D4 门禁）：
 * 验证 `bun:sqlite` + drizzle 0.44 的 `db.transaction((tx) => ...)` 行为：
 * 1. 回调返回值透传；
 * 2. 条件 UPDATE 的 `.run().changes` 可用；
 * 3. 回调异常回滚。
 *
 * 结论写入 tasks.md Gate Evidence G2；本文件保留为可重复运行的回归单测。
 *
 * 注意：本测试绝不刷新全局迁移状态，只在本测试文件内自建/清理表。
 */

import { type Changes, Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

const DB_PATH = resolve(
  import.meta.dirname,
  "../../../data/transaction-002.db",
);

const probeTable = sqliteTable("tx_probe", {
  id: text("id").primaryKey(),
  value: text("value"),
});

let connection: Database;
let probeDb: ReturnType<
  typeof drizzle<{
    tx_probe: typeof probeTable;
  }>
>;

beforeAll(() => {
  connection = new Database(DB_PATH);
  connection.run("PRAGMA busy_timeout = 3000");
  connection.run("PRAGMA journal_mode = WAL");
  probeDb = drizzle(connection, { schema: { tx_probe: probeTable } });
  connection.run(
    `CREATE TABLE IF NOT EXISTS tx_probe (id TEXT PRIMARY KEY, value TEXT)`,
  );
  // 清理上次运行的残留（含崩溃遗留的 WAL 重放），保证幂等
  connection.run(`DELETE FROM tx_probe`);
});

afterAll(() => {
  connection.close();
  try {
    unlinkSync(DB_PATH);
  } catch {
    // ignore
  }
  try {
    unlinkSync(`${DB_PATH}-wal`);
  } catch {
    // ignore
  }
  try {
    unlinkSync(`${DB_PATH}-shm`);
  } catch {
    // ignore
  }
});

describe("T004 drizzle sqlite transaction 探针", () => {
  test("异步回调返回值透传", async () => {
    const value = await probeDb.transaction(async (tx) => {
      await tx.insert(probeTable).values({ id: "t1", value: "a" });
      return "returned";
    });
    expect(value).toBe("returned");
    const rows = await probeDb.select().from(probeTable);
    expect(rows.some((r) => r.id === "t1")).toBe(true);
  });

  test("条件 UPDATE 的 .run().changes 反映受影响行数", async () => {
    const inserted = (await probeDb.transaction((tx) => {
      return tx
        .update(probeTable)
        .set({ value: "b" })
        .where(sql`${probeTable.id} = 't1'`)
        .run();
    })) as unknown as Changes;
    expect(inserted.changes).toBe(1);

    // 条件不匹配 → changes = 0
    const noop = (await probeDb
      .update(probeTable)
      .set({ value: "c" })
      .where(sql`${probeTable.id} = 'nonexistent'`)
      .run()) as unknown as Changes;
    expect(noop.changes).toBe(0);
  });

  test("已证实限制：异步回调异常不自动回滚（D4 触发原因）", async () => {
    await probeDb.insert(probeTable).values({ id: "t2", value: "keep" });
    await expect(
      probeDb.transaction(async (tx) => {
        await tx
          .insert(probeTable)
          .values({ id: "t4", value: "not-rolled-back" });
        throw new Error("boom-async");
      }),
    ).rejects.toThrow("boom-async");
    // bun:sqlite 同步驱动下 transaction(async) 无法提供原子性：
    // 行已落库，说明我们绝不能依赖该模式（见 Gate Evidence G2）。
    const after = await probeDb.select().from(probeTable);
    expect(after.some((r) => r.id === "t4")).toBe(true);
    expect(after.some((r) => r.id === "t2")).toBe(true);
  });

  test("D4 回退方案已验证：显式 BEGIN IMMEDIATE / ROLLBACK 原子性成立", async () => {
    await probeDb.insert(probeTable).values({ id: "t5", value: "keep" });
    // 直接对同一连接发显式事务，drizzle 语句经同一连接自动加入事务
    connection.run("BEGIN IMMEDIATE");
    let threw = false;
    try {
      await probeDb
        .insert(probeTable)
        .values({ id: "t6", value: "rollback-me" });
      throw new Error("boom-explicit");
    } catch (_error) {
      threw = true;
      connection.run("ROLLBACK");
    }
    expect(threw).toBe(true);
    const after = await probeDb.select().from(probeTable);
    expect(after.some((r) => r.id === "t6")).toBe(false);
    expect(after.some((r) => r.id === "t5")).toBe(true);
  });

  test("D4 回退方案验证：显式 BEGIN IMMEDIATE / COMMIT 提交成立", async () => {
    connection.run("BEGIN IMMEDIATE");
    await probeDb.insert(probeTable).values({ id: "t7", value: "committed" });
    connection.run("COMMIT");
    const rows = await probeDb
      .select()
      .from(probeTable)
      .where(eq(probeTable.id, "t7"));
    expect(rows).toHaveLength(1);
  });

  test("drizzle eq 条件 + .run().changes 参数化", async () => {
    const result = (await probeDb
      .update(probeTable)
      .set({ value: "d" })
      .where(eq(probeTable.id, "t1"))
      .run()) as unknown as Changes;
    expect(result.changes).toBe(1);
    const rows = await probeDb
      .select()
      .from(probeTable)
      .where(eq(probeTable.id, "t1"));
    expect(rows[0]?.value).toBe("d");
  });
});
