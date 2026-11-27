/**
 * 002-session-board-bridge：会话—任务人工关联 mutation hook（T015）。
 *
 * - link/unlink 调用 /external-sessions/:id/link；
 * - 成功后失效全局 `/tasks` 前缀（含 ?includeSessions=true 变体），看板徽章
 *   与任务详情面板随之刷新；
 * - 错误读取 ApiError.details.reason（ALREADY_LINKED / REPOSITORY_MISMATCH），
 *   供 UI 映射可读文案。
 */
import { useCallback } from "react";
import type { LinkSessionTaskInput } from "shared";
import { useSWRConfig } from "swr";
import { linkSessionTask, unlinkSessionTask } from "../api/externalSessions";

/** 全局失效任务相关 SWR 缓存（link/unlink 成功后调用） */
export function useInvalidateTaskLinks(): () => void {
  const { mutate } = useSWRConfig();
  return useCallback(() => {
    // 过滤器命中所有任务相关 key：
    // - /tasks...（useTask / useAllTasks 及子资源）
    // - /repositories/:id/tasks...（useRepositoryTasks / 看板列表）
    mutate(
      (key: unknown) =>
        typeof key === "string" &&
        (key.startsWith("/tasks") || /\/repositories\/[^/]+\/tasks/.test(key)),
      undefined,
      { revalidate: true },
    ).catch(() => {
      // 失效失败不阻塞 link/unlink 成功路径；下次 SWR 聚焦仍会重验
    });
  }, [mutate]);
}

export interface UseSessionLinksResult {
  link: (
    sessionId: string,
    input: LinkSessionTaskInput,
  ) => ReturnType<typeof linkSessionTask>;
  unlink: (sessionId: string) => ReturnType<typeof unlinkSessionTask>;
}

/**
 * link/unlink mutation + 成功后全局失效 /tasks 前缀。
 * 页面级 hook：LiveSessions 详情区与 TaskDetail 面板共用。
 */
export function useSessionLinks(): UseSessionLinksResult {
  const invalidateTasks = useInvalidateTaskLinks();

  const link = useCallback(
    async (sessionId: string, input: LinkSessionTaskInput) => {
      const result = await linkSessionTask(sessionId, input);
      invalidateTasks();
      return result;
    },
    [invalidateTasks],
  );

  const unlink = useCallback(
    async (sessionId: string) => {
      const result = await unlinkSessionTask(sessionId);
      invalidateTasks();
      return result;
    },
    [invalidateTasks],
  );

  return { link, unlink };
}
