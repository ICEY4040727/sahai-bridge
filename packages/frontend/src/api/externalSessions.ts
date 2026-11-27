/**
 * `/v1/external-sessions` 前端 API 客户端 + SSE URL + 事件 parser。
 * 全部响应经 shared Zod 契约校验；凭证值绝不从后端返回，也不在此文件构造。
 */
import {
  ActionListResponse,
  ActionResponse,
  ConfigSnapshot,
  ConfigUpdateResponse,
  type CreateActionInput,
  Diagnostics,
  HealthSnapshot,
  type LinkSessionTaskInput,
  LinkSessionTaskResponse,
  type LiveSessionEvent,
  ProbeResponse,
  parseLiveSessionEvent,
  SessionDetailWithLink,
  SessionsSnapshot,
  StopWatchingResponse,
  TranscriptResponse,
  UnlinkSessionTaskResponse,
  type UpdateConfigInput,
} from "shared";
import { API_BASE_URL, apiDelete, apiPost, apiPut, fetcher } from "./client";

export type { LiveSessionEvent };
export { parseLiveSessionEvent };

const BASE = "/external-sessions";

export interface LiveSessionsQuery {
  includeStale?: boolean;
  limit?: number;
  source?: string;
}

export async function getLiveSessions(
  query: LiveSessionsQuery = {},
): Promise<SessionsSnapshot> {
  const params = new URLSearchParams();
  if (query.includeStale !== undefined) {
    params.set("includeStale", String(query.includeStale));
  }
  if (query.limit !== undefined) {
    params.set("limit", String(query.limit));
  }
  if (query.source) {
    params.set("source", query.source);
  }
  const suffix = params.toString();
  return SessionsSnapshot.parse(
    await fetcher(suffix ? `${BASE}?${suffix}` : BASE),
  );
}

export async function getLiveSessionHealth(): Promise<HealthSnapshot> {
  return HealthSnapshot.parse(await fetcher(`${BASE}/health`));
}

export async function getLiveSessionConfig(): Promise<ConfigSnapshot> {
  return ConfigSnapshot.parse(await fetcher(`${BASE}/config`));
}

export async function updateLiveSessionConfig(
  input: UpdateConfigInput,
): Promise<ConfigUpdateResponse> {
  return ConfigUpdateResponse.parse(await apiPut(`${BASE}/config`, input));
}

export async function probeLiveSessions(): Promise<ProbeResponse> {
  return ProbeResponse.parse(await apiPost(`${BASE}/probe`, {}));
}

export async function getLiveSessionDiagnostics(): Promise<Diagnostics> {
  return Diagnostics.parse(await fetcher(`${BASE}/diagnostics`));
}

/** 002：详情改为 SessionDetailWithLink（附加 linkedTask，可为 null） */
export async function getLiveSessionDetail(
  id: string,
): Promise<SessionDetailWithLink> {
  return SessionDetailWithLink.parse(await fetcher(`${BASE}/${id}`));
}

/** 002：人工关联会话到任务；409 时 ApiError.details.reason 区分冲突原因 */
export async function linkSessionTask(
  id: string,
  input: LinkSessionTaskInput,
): Promise<LinkSessionTaskResponse> {
  return LinkSessionTaskResponse.parse(
    await apiPost(`${BASE}/${id}/link`, input),
  );
}

/** 002：幂等解除人工关联 */
export async function unlinkSessionTask(
  id: string,
): Promise<UnlinkSessionTaskResponse> {
  return UnlinkSessionTaskResponse.parse(
    await apiDelete<unknown>(`${BASE}/${id}/link`),
  );
}

export async function getLiveSessionTranscript(
  id: string,
  limit = 200,
): Promise<TranscriptResponse> {
  return TranscriptResponse.parse(
    await fetcher(`${BASE}/${id}/transcript?limit=${limit}`),
  );
}

export async function getLiveSessionActions(
  id: string,
): Promise<ActionListResponse> {
  return ActionListResponse.parse(await fetcher(`${BASE}/${id}/actions`));
}

/** 控制动作；`isolationConfirmed` 由 UI 显式选中隔离会话时置 true（D-A） */
export async function dispatchLiveSessionAction(
  id: string,
  input: CreateActionInput,
): Promise<ActionResponse> {
  return ActionResponse.parse(await apiPost(`${BASE}/${id}/actions`, input));
}

/** 停止监视是独立动作，UI 明示「非中止」 */
export async function stopWatchingLiveSession(
  id: string,
): Promise<StopWatchingResponse> {
  return StopWatchingResponse.parse(
    await apiPost(`${BASE}/${id}/stop-watching`, {}),
  );
}

export function getLiveSessionsStreamUrl(): string {
  return `${API_BASE_URL}${BASE}/stream`;
}
