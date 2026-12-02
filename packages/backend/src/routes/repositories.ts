import { basename } from "node:path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import {
  type OnboardRepositoryInput,
  OnboardRepositoryInput as OnboardRepositoryInputSchema,
  type OnboardRepositoryResponse,
  OnboardRepositoryResponse as OnboardRepositoryResponseSchema,
} from "../../../shared/index.js";
import { db, withExplicitTransaction } from "../db/client";
import { repositories, tasks } from "../db/schema";
import { notFound } from "../lib/errors";
import { openInFileExplorer, openInTerminal } from "../lib/shell";
import { liveSessionStore } from "../live-sessions/store";
import {
  convertToGitHubUrl,
  GitError,
  getRemoteUrl,
  listBranches,
  normalizeRepoPath,
  resolveMainRepoRoot,
} from "../services/git";
import {
  broadcastSpatialPositionsDeleted,
  deleteSpatialPositionsSync,
} from "../services/spatial";

const app = new Hono();

// GET /v1/repositories - List all repositories
app.get("/", async (c) => {
  const result = await db.select().from(repositories);
  return c.json(result);
});

// POST /v1/repositories - Create a new repository
app.post("/", async (c) => {
  const body = await c.req.json();
  const now = new Date().toISOString();
  const id = crypto.randomUUID();

  const newRepository = {
    id,
    name: body.name,
    description: body.description ?? null,
    path: body.path,
    defaultBranch: body.defaultBranch ?? "main",
    // Lifecycle scripts
    setupScript: body.setupScript ?? null,
    startScript: body.startScript ?? null,
    completeScript: body.completeScript ?? null,
    cleanupScript: body.cleanupScript ?? null,
    copyFiles: body.copyFiles ?? null,
    createdAt: now,
    updatedAt: now,
  };

  await db.insert(repositories).values(newRepository);
  return c.json(newRepository, 201);
});

// GET /v1/repositories/resolve - 只读解析会话 cwd 的主仓库根路径
// 必须在 /:id 之前注册；只做解析，不创建记录，供 /sessions 识别已纳管仓库。
app.get("/resolve", async (c) => {
  const cwd = c.req.query("cwd")?.trim();
  if (!cwd) {
    return c.json(
      { error: { code: "BAD_REQUEST", message: "cwd 不能为空" } },
      400,
    );
  }
  try {
    const resolved = await resolveMainRepoRoot(cwd);
    return c.json({
      cwd,
      resolvedRootPath: resolved.rootPath,
      fromWorktree: resolved.fromWorktree,
      defaultBranch: resolved.defaultBranch,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: { code: "BAD_REQUEST", message } }, 400);
  }
});

// POST /v1/repositories/onboard - 从会话 cwd 幂等纳管 Git 仓库（必须在 /:id 之前注册）
app.post("/onboard", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = OnboardRepositoryInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: {
          code: "BAD_REQUEST",
          message: "cwd 不能为空",
          details: {
            issues: parsed.error.issues.map((issue) => issue.message),
          },
        },
      },
      400,
    );
  }
  const input = parsed.data as OnboardRepositoryInput;
  try {
    const resolved = await resolveMainRepoRoot(input.cwd);
    const normalized = normalizeRepoPath(resolved.rootPath);
    const all = await db.select().from(repositories);
    const existing = all.find(
      (item) => normalizeRepoPath(item.path) === normalized,
    );
    const now = new Date().toISOString();
    const repository =
      existing ??
      (await (async () => {
        const created = {
          id: crypto.randomUUID(),
          name: input.name ?? basename(resolved.rootPath),
          description: input.description ?? null,
          path: resolved.rootPath,
          defaultBranch: resolved.defaultBranch,
          setupScript: null,
          startScript: null,
          completeScript: null,
          cleanupScript: null,
          copyFiles: null,
          createdAt: now,
          updatedAt: now,
        };
        await db.insert(repositories).values(created);
        return created;
      })());
    const response: OnboardRepositoryResponse =
      OnboardRepositoryResponseSchema.parse({
        repository,
        alreadyExists: Boolean(existing),
        resolvedRootPath: resolved.rootPath,
        fromWorktree: resolved.fromWorktree,
      });
    return c.json(response, existing ? 200 : 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      error instanceof GitError ||
      message.includes("Git") ||
      message.includes("目录")
    ) {
      return c.json({ error: { code: "BAD_REQUEST", message } }, 400);
    }
    return c.json({ error: { code: "INTERNAL_ERROR", message } }, 500);
  }
});

// GET /v1/repositories/:id - Get a repository by ID
app.get("/:id", async (c) => {
  const id = c.req.param("id");
  const result = await db
    .select()
    .from(repositories)
    .where(eq(repositories.id, id));

  if (result.length === 0) {
    return notFound(c, "Repository");
  }

  return c.json(result[0]);
});

// GET /v1/repositories/:id/branches - List branches in a repository
app.get("/:id/branches", async (c) => {
  const id = c.req.param("id");
  const result = await db
    .select()
    .from(repositories)
    .where(eq(repositories.id, id));

  if (result.length === 0) {
    return notFound(c, "Repository");
  }

  const repository = result[0];

  try {
    const branches = await listBranches(repository.path);
    return c.json({ branches });
  } catch (error) {
    return c.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to list branches",
      },
      500,
    );
  }
});

// PUT /v1/repositories/:id - Update a repository
app.put("/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json();
  const now = new Date().toISOString();

  const existing = await db
    .select()
    .from(repositories)
    .where(eq(repositories.id, id));

  if (existing.length === 0) {
    return notFound(c, "Repository");
  }

  const updated = {
    name: body.name ?? existing[0].name,
    description:
      body.description === undefined
        ? existing[0].description
        : body.description,
    path: body.path ?? existing[0].path,
    defaultBranch: body.defaultBranch ?? existing[0].defaultBranch,
    // Lifecycle scripts - allow null to clear values
    setupScript:
      body.setupScript === undefined
        ? existing[0].setupScript
        : body.setupScript,
    startScript:
      body.startScript === undefined
        ? existing[0].startScript
        : body.startScript,
    completeScript:
      body.completeScript === undefined
        ? existing[0].completeScript
        : body.completeScript,
    cleanupScript:
      body.cleanupScript === undefined
        ? existing[0].cleanupScript
        : body.cleanupScript,
    copyFiles:
      body.copyFiles === undefined ? existing[0].copyFiles : body.copyFiles,
    updatedAt: now,
  };

  await db.update(repositories).set(updated).where(eq(repositories.id, id));

  return c.json({ ...existing[0], ...updated });
});

// DELETE /v1/repositories/:id - Delete a repository
//
// 002：同一事务内先取该仓库任务 ID、清空 external_sessions.linked_task_id，
// 再删除仓库（任务由既有 FK ON DELETE CASCADE 删除），保证零悬空。
// 事务采用 D4 显式 BEGIN IMMEDIATE 方案（drizzle async transaction 不回滚）。
app.delete("/:id", async (c) => {
  const id = c.req.param("id");

  const existing = await db
    .select()
    .from(repositories)
    .where(eq(repositories.id, id));

  if (existing.length === 0) {
    return notFound(c, "Repository");
  }

  // D4：事务体必须完全同步——取任务 ID、清弱引用与空间旁路记录、删仓库之间不让出事件循环。
  const deletedSpatialIds = withExplicitTransaction((tx) => {
    const repoTaskIds = tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.repositoryId, id))
      .all()
      .map((row) => row.id);
    liveSessionStore.clearLinksForTaskIdsSync(tx, repoTaskIds);
    const removedSpatial = deleteSpatialPositionsSync(tx, repoTaskIds);
    tx.delete(repositories).where(eq(repositories.id, id)).run();
    return removedSpatial;
  });
  broadcastSpatialPositionsDeleted(deletedSpatialIds);
  return c.json({ message: "Repository deleted" });
});

// GET /v1/repositories/:id/github-url - Get GitHub URL for the repository
app.get("/:id/github-url", async (c) => {
  const id = c.req.param("id");
  const result = await db
    .select()
    .from(repositories)
    .where(eq(repositories.id, id));

  if (result.length === 0) {
    return notFound(c, "Repository");
  }

  const repository = result[0];

  const remoteUrl = await getRemoteUrl(repository.path);
  if (!remoteUrl) {
    return c.json({ url: null });
  }

  const githubUrl = convertToGitHubUrl(remoteUrl);
  return c.json({ url: githubUrl });
});

// POST /v1/repositories/:id/open-finder - Open repository in Finder
app.post("/:id/open-finder", async (c) => {
  const id = c.req.param("id");
  const result = await db
    .select()
    .from(repositories)
    .where(eq(repositories.id, id));

  if (result.length === 0) {
    return notFound(c, "Repository");
  }

  const repository = result[0];

  try {
    await openInFileExplorer(repository.path);
    return c.json({ success: true });
  } catch (error) {
    return c.json(
      {
        error: error instanceof Error ? error.message : "Failed to open Finder",
      },
      500,
    );
  }
});

// POST /v1/repositories/:id/open-terminal - Open repository in Terminal
app.post("/:id/open-terminal", async (c) => {
  const id = c.req.param("id");
  const result = await db
    .select()
    .from(repositories)
    .where(eq(repositories.id, id));

  if (result.length === 0) {
    return notFound(c, "Repository");
  }

  const repository = result[0];

  try {
    await openInTerminal(repository.path);
    return c.json({ success: true });
  } catch (error) {
    return c.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to open Terminal",
      },
      500,
    );
  }
});

export default app;
