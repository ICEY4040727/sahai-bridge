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
    console.warn("[db] busy_timeout PRAGMA unavailable, continuing with defaults");
  }
  try {
    connection.run("PRAGMA journal_mode = WAL");
  } catch {
    console.warn("[db] WAL PRAGMA unavailable, continuing with default journal");
  }
  try {
    connection.run("PRAGMA synchronous = NORMAL");
  } catch {
    console.warn("[db] synchronous PRAGMA unavailable, continuing with defaults");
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
  if (!SQLITE_SETTING_NAMES.has(name)) return null;
  const row = sqlite.query(`PRAGMA ${name}`).get() as
    | Record<string, unknown>
    | null;
  if (!row) return null;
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
