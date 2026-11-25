import {
  type CreateRepositoryInput,
  type CreateTaskInput,
  type OnboardRepositoryInput,
  OnboardRepositoryInput as OnboardRepositoryInputSchema,
  type OnboardRepositoryResponse,
  OnboardRepositoryResponse as OnboardRepositoryResponseSchema,
  Repository,
  type Repository as RepositoryType,
  type Status,
  Task,
  type Task as TaskType,
} from "shared";
import { apiDelete, apiPost, apiPut, fetcher } from "./client";

export type { CreateRepositoryInput, CreateTaskInput };

// Repository CRUD operations

export async function createRepository(
  input: CreateRepositoryInput,
): Promise<RepositoryType> {
  const data = await apiPost("/repositories", input);
  return Repository.parse(data);
}

export async function updateRepository(
  repositoryId: string,
  updates: {
    name?: string;
    description?: string;
    path?: string;
    defaultBranch?: string;
    // Lifecycle scripts
    setupScript?: string | null;
    startScript?: string | null;
    completeScript?: string | null;
    cleanupScript?: string | null;
    copyFiles?: string | null;
  },
): Promise<RepositoryType> {
  const data = await apiPut(`/repositories/${repositoryId}`, updates);
  return Repository.parse(data);
}

export async function deleteRepository(repositoryId: string): Promise<void> {
  await apiDelete(`/repositories/${repositoryId}`);
}

export async function getRepositoryBranches(
  repositoryId: string,
): Promise<string[]> {
  const data = await fetcher(`/repositories/${repositoryId}/branches`);
  if (typeof data === "object" && data !== null && "branches" in data) {
    return data.branches as string[];
  }
  return [];
}

// Task operations for repositories

export async function createTask(
  repositoryId: string,
  input: CreateTaskInput,
): Promise<TaskType> {
  const data = await apiPost(`/repositories/${repositoryId}/tasks`, input);
  return Task.parse(data);
}

export async function updateTaskStatus(
  taskId: string,
  status: Status,
): Promise<TaskType> {
  const data = await apiPut(`/tasks/${taskId}`, { status });
  return Task.parse(data);
}

// Quick actions

/** 只读解析会话 cwd 的主仓库根路径（worktree 归一），不创建看板记录 */
export async function resolveRepositoryPath(cwd: string): Promise<{
  cwd: string;
  resolvedRootPath: string;
  fromWorktree: boolean;
  defaultBranch: string;
}> {
  const query = new URLSearchParams({ cwd });
  return fetcher(`/repositories/resolve?${query.toString()}`);
}

/** 从会话 cwd 幂等纳管 Git 仓库（worktree 自动归一到主仓库） */
export async function onboardRepository(
  input: OnboardRepositoryInput,
): Promise<OnboardRepositoryResponse> {
  const data = await apiPost(
    "/repositories/onboard",
    OnboardRepositoryInputSchema.parse(input),
  );
  return OnboardRepositoryResponseSchema.parse(data);
}

export async function getRepositoryGitHubUrl(
  repositoryId: string,
): Promise<string | null> {
  const data = await fetcher(`/repositories/${repositoryId}/github-url`);
  if (typeof data === "object" && data !== null && "url" in data) {
    return data.url as string | null;
  }
  return null;
}

export async function openRepositoryInFinder(
  repositoryId: string,
): Promise<void> {
  await apiPost(`/repositories/${repositoryId}/open-finder`, {});
}

export async function openRepositoryInTerminal(
  repositoryId: string,
): Promise<void> {
  await apiPost(`/repositories/${repositoryId}/open-terminal`, {});
}
