/**
 * US3 后端单测：validate-path 无 shell、repositories/onboard 幂等纳管。
 * 只在隔离测试库中读写；Git fixture 由临时 git init 创建。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { $ } from "bun";
import { eq } from "drizzle-orm";
import {
  OnboardRepositoryResponse,
  ValidatePathResponseSchema,
} from "../../../shared/index.js";
import { db, runMigrations } from "../db/client";
import { repositories } from "../db/schema";
import repositoriesApp from "../routes/repositories";
import settingsApp from "../routes/settings";
import { normalizeRepoPath } from "../services/git";

const TEST_ROOT = resolve(import.meta.dirname, "../../data");
mkdirSync(TEST_ROOT, { recursive: true });
const fixtureRoot = mkdtempSync(join(TEST_ROOT, "us3-"));
const createdRepoIds: string[] = [];

beforeAll(() => {
  runMigrations();
});

afterAll(async () => {
  for (const id of createdRepoIds) {
    await db.delete(repositories).where(eq(repositories.id, id));
  }
  rmSync(fixtureRoot, { recursive: true, force: true });
});

function post(app: typeof settingsApp, path: string, body: unknown) {
  return app.request(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /v1/settings/validate-path", () => {
  test("裸命令用 Bun.which 解析，特殊字符不进入 shell", async () => {
    const response = await post(settingsApp, "/validate-path", { path: "git" });
    expect(response.status).toBe(200);
    const body = ValidatePathResponseSchema.parse(await response.json());
    expect(body.valid).toBe(true);
    expect(body.executable).toBe(true);
    expect(body.resolvedPath).toBeTruthy();

    const injection = await post(settingsApp, "/validate-path", {
      path: "; calc",
    });
    expect(
      ValidatePathResponseSchema.parse(await injection.json()).valid,
    ).toBe(false);
  });

  test("绝对路径必须存在且是可执行文件", async () => {
    const filePath = join(fixtureRoot, "candidate.txt");
    writeFileSync(filePath, "x");
    const response = await post(settingsApp, "/validate-path", { path: filePath });
    const body = ValidatePathResponseSchema.parse(await response.json());
    expect(body.valid).toBe(false);
    expect(body.executable).toBe(false);

    const executableName =
      process.platform === "win32" ? "candidate.cmd" : "candidate-exec";
    const executablePath = join(fixtureRoot, executableName);
    writeFileSync(executablePath, "@echo off\r\n");
    if (process.platform !== "win32") {
      await $`chmod +x ${executablePath}`.quiet();
    }
    const validResponse = await post(settingsApp, "/validate-path", {
      path: executablePath,
    });
    const validBody = ValidatePathResponseSchema.parse(await validResponse.json());
    expect(validBody.valid).toBe(true);
    expect(validBody.executable).toBe(true);
    expect(validBody.resolvedPath).toBe(executablePath);
  });

  test("shell 元字符路径全部安全拒绝", async () => {
    for (const path of ["; calc", "& whoami", "git & calc"]) {
      const response = await post(settingsApp, "/validate-path", { path });
      expect(ValidatePathResponseSchema.parse(await response.json()).valid).toBe(false);
    }
  });
});

describe("GET /v1/repositories/resolve", () => {
  test("只读解析 worktree 为主仓库根路径，不创建记录", async () => {
    const repoRoot = join(fixtureRoot, "resolve-main");
    mkdirSync(repoRoot, { recursive: true });
    await $`git -C ${repoRoot} init -b main`.quiet();
    await $`git -C ${repoRoot} config user.email test@example.invalid`.quiet();
    await $`git -C ${repoRoot} config user.name Test`.quiet();
    writeFileSync(join(repoRoot, "README.md"), "test");
    await $`git -C ${repoRoot} add README.md`.quiet();
    await $`git -C ${repoRoot} commit -m init`.quiet();
    const worktree = join(fixtureRoot, "resolve-worktree");
    await $`git -C ${repoRoot} worktree add -b resolve-feature ${worktree}`.quiet();

    const before = await repositoriesApp.request("http://localhost/");
    const beforeCount = ((await before.json()) as unknown[]).length;
    const response = await repositoriesApp.request(
      `http://localhost/resolve?cwd=${encodeURIComponent(worktree)}`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      resolvedRootPath: string;
      fromWorktree: boolean;
    };
    expect(body.fromWorktree).toBe(true);
    expect(normalizeRepoPath(body.resolvedRootPath)).toBe(
      normalizeRepoPath(repoRoot),
    );
    const after = await repositoriesApp.request("http://localhost/");
    expect(((await after.json()) as unknown[]).length).toBe(beforeCount);
  });
});

describe("POST /v1/repositories/onboard", () => {
  test("worktree cwd 幂等归一到主仓库根路径", async () => {
    const repoRoot = join(fixtureRoot, "main-repo");
    mkdirSync(repoRoot, { recursive: true });
    await $`git -C ${repoRoot} init -b main`.quiet();
    await $`git -C ${repoRoot} config user.email test@example.invalid`.quiet();
    await $`git -C ${repoRoot} config user.name Test`.quiet();
    writeFileSync(join(repoRoot, "README.md"), "test");
    await $`git -C ${repoRoot} add README.md`.quiet();
    await $`git -C ${repoRoot} commit -m init`.quiet();
    const worktree = join(fixtureRoot, "worktree");
    await $`git -C ${repoRoot} worktree add -b feature ${worktree}`.quiet();

    const first = await post(repositoriesApp, "/onboard", { cwd: worktree });
    expect(first.status).toBe(201);
    const firstBody = OnboardRepositoryResponse.parse(await first.json());
    createdRepoIds.push(firstBody.repository.id);
    expect(firstBody.alreadyExists).toBe(false);
    expect(firstBody.fromWorktree).toBe(true);
    expect(normalizeRepoPath(firstBody.resolvedRootPath)).toBe(
      normalizeRepoPath(repoRoot),
    );

    const second = await post(repositoriesApp, "/onboard", { cwd: repoRoot });
    expect(second.status).toBe(200);
    const secondBody = OnboardRepositoryResponse.parse(await second.json());
    expect(secondBody.alreadyExists).toBe(true);
    expect(secondBody.fromWorktree).toBe(false);
    expect(secondBody.repository.id).toBe(firstBody.repository.id);
  });

  test("非 Git 目录返回 BAD_REQUEST", async () => {
    const response = await post(repositoriesApp, "/onboard", {
      cwd: join(fixtureRoot, "missing-dir"),
    });
    expect(response.status).toBe(400);
    const errorBody = (await response.json()) as {
      error: { code: string };
    };
    expect(errorBody.error.code).toBe("BAD_REQUEST");
  });
});
