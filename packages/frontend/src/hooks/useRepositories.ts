import { Repository, RepositoryArray, TaskArray } from "shared";
import useSWR from "swr";
import { fetcher } from "../api/client";

export function useRepositories() {
  const { data, mutate } = useSWR("/repositories", fetcher, {
    suspense: true,
  });
  return {
    repositories: RepositoryArray.parse(data),
    mutate,
  };
}

export function useRepository(id: string) {
  const { data, mutate } = useSWR(`/repositories/${id}`, fetcher, {
    suspense: true,
  });
  return {
    repository: Repository.parse(data),
    mutate,
  };
}

export function useRepositoryTasks(repositoryId: string) {
  // 002：稳定 SWR key（恒带 includeSessions）
  const { data, mutate } = useSWR(
    `/repositories/${repositoryId}/tasks?includeSessions=true`,
    fetcher,
    { suspense: true },
  );
  return {
    tasks: TaskArray.parse(data),
    mutate,
  };
}
