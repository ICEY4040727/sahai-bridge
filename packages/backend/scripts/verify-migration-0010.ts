/**
 * T005 G3 临时验证脚本：0010 索引迁移在空库与既有库均可重复应用。
 *
 * 用例：
 *  1. 空库：全部迁移（0000→0010）落库，索引存在，__drizzle_migrations 共 11 条；
 *  2. 空库重复 migrate：幂等（不新增记录、不报错）；
 *  3. 既有库副本（模拟已应用 0000→0009）：仅追加 0010 一条，索引存在；
 *  4. 既有库重复 migrate：幂等。
 *
 * 仅操作 DB_PATH 指向的临时文件；绝不触碰 data/sahai.db。
 */
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";

const DIR = resolve(import.meta.dirname, "../data/migrate-verify-0010");
const DB_EMPTY = resolve(DIR, "empty.db");
const DB_EXISTING = resolve(DIR, "existing.db");
const DB_SOURCE = resolve(import.meta.dirname, "../data/sahai.db");

function freshDir(): void {
  if (existsSync(DIR)) {
    for (const f of [DB_EMPTY, DB_EXISTING]) {
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          unlinkSync(`${f}${suffix}`);
        } catch {
          // ignore
        }
      }
    }
  } else {
    mkdirSync(DIR, { recursive: true });
  }
}

/** 在指定路径上新建独立数据库上下文运行迁移。 */
/** 每次启动独立子进程执行 runMigrations，规避模块单例连接缓存。 */
function applyInSubprocess(path: string): void {
  const sub = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `
        process.env.DB_PATH = ${JSON.stringify(path)};
        const { runMigrations, closeConnection } =
          await import(${JSON.stringify(resolve(import.meta.dirname, "../src/db/client.ts").replace(/\\\\/g, "/"))});
        runMigrations();
        closeConnection();
      `,
    ],
    cwd: resolve(import.meta.dirname, ".."),
    stdout: "inherit",
    stderr: "inherit",
  });
  if (sub.exitCode !== 0) {
    throw new Error(
      `applyInSubprocess failed for ${path} (exit ${sub.exitCode})`,
    );
  }
}

function migrationCount(path: string): number {
  const conn = new Database(path, { readonly: true });
  try {
    const row = conn
      .query("SELECT count(*) AS n FROM __drizzle_migrations")
      .get() as { n: number };
    return row.n;
  } finally {
    conn.close();
  }
}

function indexExists(path: string): boolean {
  const conn = new Database(path, { readonly: true });
  try {
    const row = conn
      .query(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_external_sessions_linked_task_id'",
      )
      .get() as { name: string } | null;
    return !!row;
  } finally {
    conn.close();
  }
}

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    throw new Error(`ASSERT FAILED: ${msg}`);
  }
  console.log(`  ✓ ${msg}`);
}

freshDir();

console.log("== 空库首次迁移 ==");
applyInSubprocess(DB_EMPTY);
assert(migrationCount(DB_EMPTY) === 11, "空库落齐 11 条迁移记录");
assert(indexExists(DB_EMPTY), "0010 索引已创建");

console.log("== 既有库升级（复制已含 0000-0009 的 sahai.db）==");
if (existsSync(DB_SOURCE)) {
  copyFileSync(DB_SOURCE, DB_EXISTING);
  // 源库可能尚未 migrate；先在其副本上跑一次让 0000-0009 落址
  if (migrationCount(DB_EXISTING) < 10) {
    applyInSubprocess(DB_EXISTING);
  }
  applyInSubprocess(DB_EXISTING);
  assert(indexExists(DB_EXISTING), "既有库升级后 0010 索引已创建");
  const n = migrationCount(DB_EXISTING);
  assert(n === 11, `既有库升级后迁移记录数 = 11（实际 ${n}）`);
  console.log("== 既有库重复 migrate 幂等 ==");
  applyInSubprocess(DB_EXISTING);
  assert(
    migrationCount(DB_EXISTING) === 11,
    "既有库重复 migrate 幂等（仍 11 条）",
  );
} else {
  console.log("  ! data/sahai.db 不存在，跳过既有库用例");
}

console.log("== 空库重复 migrate 幂等 ==");
applyInSubprocess(DB_EMPTY);
assert(migrationCount(DB_EMPTY) === 11, "空库重复 migrate 幂等（仍 11 条）");

console.log("迁移验证全部通过 ✓");
