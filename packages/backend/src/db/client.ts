import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import * as schema from "./schema";

const DB_PATH =
  process.env.DB_PATH ?? resolve(import.meta.dirname, "../../data/sahai.db");
const MIGRATIONS_PATH = resolve(import.meta.dirname, "../../drizzle");

function ensureDbDirectory(): void {
  const dir = dirname(DB_PATH);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

function createConnection(): Database {
  ensureDbDirectory();
  const connection = new Database(DB_PATH);
  // 并发写加固：锁竞争时让 SQLite 在库层等待而非立刻返回 SQLITE_BUSY；
  // WAL 读写分离，synchronous=NORMAL 是 WAL 下的标准配置。
  // 每条独立 try-catch：只读介质 / 网络盘上 WAL 可能失败，必须能降级到默认 journal 继续跑。
  try {
    connection.run("PRAGMA busy_timeout = 3000");
  } catch {
    console.warn(
      "[db] busy_timeout PRAGMA unavailable, continuing with defaults",
    );
  }
  try {
    connection.run("PRAGMA journal_mode = WAL");
  } catch {
    console.warn(
      "[db] WAL PRAGMA unavailable, continuing with default journal",
    );
  }
  try {
    connection.run("PRAGMA synchronous = NORMAL");
  } catch {
    console.warn(
      "[db] synchronous PRAGMA unavailable, continuing with defaults",
    );
  }
  return connection;
}

const sqlite = createConnection();
export const db = drizzle(sqlite, { schema });

const SQLITE_SETTING_NAMES = new Set([
  "busy_timeout",
  "journal_mode",
  "synchronous",
]);

/** 供 QA / 诊断读回当前连接上 PRAGMA 的实际值；白名单防注入。 */
export function readSqliteSetting(name: string): unknown {
  if (!SQLITE_SETTING_NAMES.has(name)) {
    return null;
  }
  const row = sqlite.query(`PRAGMA ${name}`).get() as Record<
    string,
    unknown
  > | null;
  if (!row) {
    return null;
  }
  // PRAGMA 结果列名未必等于 PRAGMA 名（如 busy_timeout 的列名是 timeout），
  // 单行单列直接取首个值，避免依赖列名假设。
  return Object.values(row)[0] ?? null;
}

export function runMigrations(): void {
  migrate(db, { migrationsFolder: MIGRATIONS_PATH });
}

export function closeConnection(): void {
  sqlite.close();
}

/**
 * D4 显式同步事务：BEGIN IMMEDIATE / COMMIT / ROLLBACK。
 *
 * drizzle 0.44 + bun:sqlite 的 `db.transaction(async cb)` 在回调抛异常时不会回滚
 * （已由 T004 探针证实：写入落库、零原子性）。本会话内任何需要多语句原子性的
 * 路径（删除清理、关联复核等）必须使用显式 BEGIN IMMEDIATE / COMMIT / ROLLBACK。
 *
 * 事务体必须**完全同步**：全局只有一条 `bun:sqlite` 连接，回调里任何 `await`
 * 都会让出微任务——其他请求的语句会加入本事务，或在 BEGIN 与 COMMIT 之间再发
 * 一条 BEGIN IMMEDIATE（"cannot start a transaction within a transaction"）。
 * 因此：
 * - 回调内只用 drizzle 的 `.get() / .all() / .run()`（bun:sqlite 为同步驱动）；
 * - 返回 thenable 视为编程错误：先 ROLLBACK 再抛 TypeError，绝不把未提交事务
 *   留在共享连接上（异步回调在让出后继续执行的语句会落到事务外，故必须立即
 *   以显式错误暴露，而不是静默半完成）。
 *
 * 回调内使用传入的 `tx`（即全局同一 drizzle 实例）：其语句经同一底层连接执行，
 * 自动加入当前事务。异常时 ROLLBACK 后原样重抛，绝不吞错。
 */
export function withExplicitTransaction<T>(fn: (tx: typeof db) => T): T {
  sqlite.run("BEGIN IMMEDIATE");
  try {
    const result = fn(db);
    const isThenable =
      result !== null &&
      result !== undefined &&
      (typeof result === "object" || typeof result === "function") &&
      typeof (result as { then?: unknown }).then === "function";
    if (isThenable) {
      throw new TypeError(
        "withExplicitTransaction: callback must be synchronous (D4)",
      );
    }
    sqlite.run("COMMIT");
    return result;
  } catch (error) {
    try {
      sqlite.run("ROLLBACK");
    } catch {
      // 回调内部越权结束后台事务等罕见情况：保留原始错误，回滚失败不再掩盖
    }
    throw error;
  }
}
