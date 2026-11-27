/**
 * D4 显式同步事务助手测试（db/client.ts）。
 *
 * 覆盖：
 * - 同步回调：BEGIN IMMEDIATE → COMMIT，写入提交、返回值透传；
 * - 同步回调抛异常：ROLLBACK，写入零残留；
 * - async 回调（返回 thenable）：抛 TypeError 并立即 ROLLBACK，
 *   await 之前的写入被回滚；await 之后的语句落在事务外（显式失败，不静默半完成）；
 * - 回滚后连接仍可开启新事务（无 "transaction within a transaction" 残留）。
 *
 * 清理纪律：只删本文件创建的 repositories 行（id 前缀 tx002-）。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { db, runMigrations, withExplicitTransaction } from "../client";
import { repositories } from "../schema";

const createdIds: string[] = [];

function repoRow(id: string) {
  const now = new Date().toISOString();
  return {
    id,
    name: `tx ${id}`,
    description: null,
    path: `/tmp/${id}`,
    defaultBranch: "main",
    createdAt: now,
    updatedAt: now,
  };
}

function rowExists(id: string): boolean {
  return (
    db
      .select({ id: repositories.id })
      .from(repositories)
      .where(eq(repositories.id, id))
      .get() !== undefined
  );
}

beforeAll(() => {
  runMigrations();
});

afterAll(async () => {
  if (createdIds.length > 0) {
    await db.delete(repositories).where(inArray(repositories.id, createdIds));
  }
});

describe("T004 withExplicitTransaction（D4 同步事务）", () => {
  test("同步回调：COMMIT，写入可见，返回值透传", () => {
    const id = "tx002-commit";
    createdIds.push(id);
    const returned = withExplicitTransaction((tx) => {
      tx.insert(repositories).values(repoRow(id)).run();
      return "ok" as const;
    });
    expect(returned).toBe("ok");
    expect(rowExists(id)).toBe(true);
  });

  test("同步回调抛异常：ROLLBACK，写入零残留", () => {
    const id = "tx002-rollback";
    createdIds.push(id);
    expect(() =>
      withExplicitTransaction((tx) => {
        tx.insert(repositories).values(repoRow(id)).run();
        throw new Error("tx002 boom");
      }),
    ).toThrow("tx002 boom");
    expect(rowExists(id)).toBe(false);
  });

  test("async 回调：TypeError + 回滚，连接仍可用", async () => {
    const id = "tx002-async";
    createdIds.push(id);
    let afterAwait = 0;
    expect(() =>
      withExplicitTransaction(async (tx) => {
        tx.insert(repositories).values(repoRow(id)).run();
        await Promise.resolve();
        afterAwait += 1;
        return 1;
      }),
    ).toThrow(TypeError);
    // 异步回调 await 后的代码在微任务里继续执行（已在事务之外）
    await Promise.resolve();
    await Promise.resolve();
    expect(afterAwait).toBe(1);
    expect(rowExists(id)).toBe(false);

    // 回滚后连接干净：可立即开启下一个事务
    const next = "tx002-after";
    createdIds.push(next);
    withExplicitTransaction((tx) => {
      tx.insert(repositories).values(repoRow(next)).run();
    });
    expect(rowExists(next)).toBe(true);
  });
});
