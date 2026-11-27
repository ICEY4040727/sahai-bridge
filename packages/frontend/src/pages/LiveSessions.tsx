/**
 * `/sessions` 一级导航页面（与 Tasks 平级，共享 Layout / 主题）。
 *
 * - 左：会话列表（源 / 状态 / cwd / stale 置灰不删除 / 宿主交互徽标）。
 * - 右：全局健康条、三态能力条（send 与 abort 同等实现 + 隔离门控）、
 *   正文实时窗口、动作回执、诊断 / 设置面板。
 * - 数据层：独立 Jotai atoms + SWR 初始快照 + SSE `session-patch` 单条就地 merge
 *   （不整表刷新、保留滚动与展开态）。
 * - D-C：正文只进内存环形窗口，刷新后不保留；401 时正文窗口照常显示。
 * - D-A：宿主交互会话默认禁实弹；隔离会话需 UI 显式勾选，首次实弹只在此执行。
 */
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { AlertTriangle, Eye, Loader2, Radio } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import type {
  CreateActionInput,
  ExternalSession,
  ExternalSessionMessage,
  Repository as RepositoryType,
  Task,
  UpdateConfigInput,
} from "shared";
import { TaskArray } from "shared";
import useSWR from "swr";
import { ApiError, fetcher } from "../api/client";
import { getLiveSessionDetail } from "../api/externalSessions";
import { onboardRepository, resolveRepositoryPath } from "../api/repositories";
import {
  describeLinkError,
  LinkTaskDialog,
} from "../components/linked-sessions";
import {
  ActionReceipts,
  CapabilityBar,
  ConfigPanel,
  DiagnosticsPanel,
  filterLiveSessions,
  HealthBar,
  SessionList,
  TranscriptPanel,
} from "../components/live-sessions";
import { useLiveSessions } from "../hooks/useLiveSessions";
import { useSessionLinks } from "../hooks/useSessionLinks";
import {
  configAtom,
  diagnosticsAtom,
  diagnosticsOpenAtom,
  filtersAtom,
  healthAtom,
  isolationConfirmedAtom,
  receiptsAtom,
  selectedIdAtom,
  settingsOpenAtom,
  snapshotCountsAtom,
  statusEventsAtom,
  syncAtom,
  transcriptAtom,
} from "../state/liveSessions";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "unknown");
}

/** T024 resolveSelectedSession 的入参与出参（D10） */
export interface ResolveSelectedSessionInput {
  visibleSessions: ExternalSession[];
  requestedId: string | null;
  deepLinkId: string | null;
  /**
   * 三态：`undefined` = 详情请求在途；`null` = 请求已落定但无此会话（或失败）；
   * 对象 = 命中（可能不在当前过滤可见集合内）。
   */
  fetchedSession?: ExternalSession | null;
  /**
   * 详情请求是否以 404 落定。仅用于区分「会话不存在」（notFound）与
   * 网络/服务错误（loadError）——两者同为 fetchedSession === null。
   */
  fetchedNotFound?: boolean;
  /**
   * 会话列表快照是否已就绪。列表探测本身较慢：未就绪时无法判断目标是
   * 「可见」还是「被筛选隐藏」，因此不得渲染 hiddenByFilter 横幅。
   */
  listReady?: boolean;
}

export interface ResolveSelectedSessionResult {
  session: ExternalSession | null;
  hiddenByFilter: boolean;
  notFound: boolean;
  loading: boolean;
  /** 详情加载失败（非 404）：可重试，绝不冒充「会话不存在」 */
  loadError: boolean;
}

/**
 * D10 深链解析（纯函数，供单测）：
 * 1. visible 命中 → 直接用快照；
 * 2. fetchedSession.id === requestedId → 用详情（深链场景 hiddenByFilter = true）；
 * 3. 无深链：详情已落定未命中（atom 指向已删会话）→ 回退 visible[0]，
 *    绝不显示 404 / 加载错误；
 * 4. 有深链且详情在途 → loading；已落定未命中 → 404（fetchedNotFound）或
 *    loadError，绝不回退 visible[0]。
 */
export function resolveSelectedSession({
  visibleSessions,
  requestedId,
  deepLinkId,
  fetchedSession,
  fetchedNotFound = false,
  listReady = true,
}: ResolveSelectedSessionInput): ResolveSelectedSessionResult {
  const idle: ResolveSelectedSessionResult = {
    session: visibleSessions[0] ?? null,
    hiddenByFilter: false,
    notFound: false,
    loading: false,
    loadError: false,
  };
  if (!requestedId) {
    return idle;
  }
  const visible = visibleSessions.find((item) => item.id === requestedId);
  if (visible) {
    return {
      session: visible,
      hiddenByFilter: false,
      notFound: false,
      loading: false,
      loadError: false,
    };
  }
  const hasDeepLink = Boolean(deepLinkId?.trim());
  if (fetchedSession && fetchedSession.id === requestedId) {
    return {
      session: fetchedSession,
      // 列表未就绪时无法证明目标“被筛选隐藏”，先不渲染横幅
      hiddenByFilter: hasDeepLink && listReady,
      notFound: false,
      loading: false,
      loadError: false,
    };
  }
  if (!hasDeepLink) {
    // atom 残留指向已删/被过滤会话且无 URL 深链：容忍回退首条
    return idle;
  }
  if (fetchedSession === undefined) {
    // 详情仍在途：只显示加载态，不渲染 404，也不回退首条
    return {
      session: null,
      hiddenByFilter: false,
      notFound: false,
      loading: true,
      loadError: false,
    };
  }
  // 详情已落定且未命中：404 才是「不存在」；其余错误是加载失败
  return {
    session: null,
    hiddenByFilter: false,
    notFound: fetchedNotFound,
    loading: false,
    loadError: !fetchedNotFound,
  };
}

export function LiveSessions() {
  const {
    sessions,
    isLoading,
    loadError,
    connected,
    sseError,
    reconnect,
    dispatchAction,
    loadReceipts,
    loadTranscript,
    stopWatching,
    refreshConfig,
    refreshDiagnostics,
    refreshHealth,
    runProbe,
    saveConfig,
    setFilters: setLiveSessionFilters,
    filters: liveSessionFilters,
  } = useLiveSessions();

  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [repositories, setRepositories] = useState<RepositoryType[]>([]);
  const [onboarding, setOnboarding] = useState(false);

  const [selectedId, setSelectedId] = useAtom(selectedIdAtom);
  const [isolationConfirmed, setIsolationConfirmed] = useAtom(
    isolationConfirmedAtom,
  );
  const [settingsOpen, setSettingsOpen] = useAtom(settingsOpenAtom);
  const [diagnosticsOpen, setDiagnosticsOpen] = useAtom(diagnosticsOpenAtom);
  const health = useAtomValue(healthAtom);
  const diagnostics = useAtomValue(diagnosticsAtom);
  const transcripts = useAtomValue(transcriptAtom);
  const statusEvents = useAtomValue(statusEventsAtom);
  const receipts = useAtomValue(receiptsAtom);
  const sync = useAtomValue(syncAtom);
  const configs = useAtomValue(configAtom);
  const snapshotCounts = useAtomValue(snapshotCountsAtom);

  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);

  // 002：人工关联对话框 + link/unlink mutation（成功后失效 /tasks 前缀）
  const { link, unlink } = useSessionLinks();
  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  const [linking, setLinking] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);

  // 002：候选任务列表（对话框）。打开时才请求；解析失败按空列表处理。
  const { data: candidateTasks, mutate: mutateCandidates } = useSWR(
    linkDialogOpen ? "/tasks" : null,
    () => fetcher<unknown>("/tasks").then((raw) => TaskArray.parse(raw)),
    { revalidateOnFocus: false },
  );

  // SSE 重连成功 = 后端恢复。清掉断线期间留下的操作错误提示；
  // 数据层由 useLiveSessions 在 connected 边沿主动重新拉取。
  const wasConnected = useRef<boolean | null>(null);
  useEffect(() => {
    const recovered = connected && wasConnected.current === false;
    wasConnected.current = connected;
    if (!recovered) {
      return;
    }
    setActionError(null);
    setConfigError(null);
  }, [connected]);

  useEffect(() => {
    fetch("/v1/repositories")
      .then((response) => response.json())
      .then((data: unknown) => {
        if (Array.isArray(data)) {
          setRepositories(data as RepositoryType[]);
        }
      })
      .catch(() => undefined);
  }, []);

  // 首屏只读 GET：健康 / 配置状态 / 诊断（不触发任何写动作）
  useEffect(() => {
    refreshConfig().catch(() => undefined);
    refreshDiagnostics().catch(() => undefined);
    refreshHealth().catch(() => undefined);
  }, [refreshConfig, refreshDiagnostics, refreshHealth]);

  const visibleSessions = useMemo(
    () => filterLiveSessions(sessions, liveSessionFilters),
    [sessions, liveSessionFilters],
  );

  // D10 深链：URL `?session=<id>` 优先于 atom；空参数才回退 visible[0]。
  // 空串 / 纯空白（?session=）不算深链，避免进入无意义的 404 态。
  const deepLinkId = searchParams.get("session")?.trim() || null;
  const requestedId = useMemo(
    () => deepLinkId ?? selectedId ?? visibleSessions[0]?.id ?? null,
    [deepLinkId, selectedId, visibleSessions],
  );

  // 002：详情（SessionDetailWithLink，含 linkedTask）。requestedId 变化即重取；
  // 404 与其它错误必须区分：前者是「会话不存在」，后者是可重试的加载失败。
  const detailKey = requestedId ? `/external-sessions/${requestedId}` : null;
  const {
    data: detail,
    mutate: mutateDetail,
    error: detailError,
  } = useSWR(detailKey, () => getLiveSessionDetail(requestedId as string), {
    revalidateOnFocus: false,
    shouldRetryOnError: false,
  });

  const detailNotFound =
    detailError instanceof ApiError && detailError.status === 404;

  // 无深链时 atom 可能残留指向已删除会话（详情 404）：清空 atom，让
  // requestedId 回退到 visible[0]，详情与关联面板才能跟随实际展示的会话。
  // 有深链时不回退：404 由 notFound 空态显式呈现（FR-015）。
  useEffect(() => {
    if (!deepLinkId && selectedId && detailNotFound) {
      setSelectedId(null);
    }
  }, [deepLinkId, selectedId, detailNotFound, setSelectedId]);

  const resolved = useMemo(
    () =>
      resolveSelectedSession({
        visibleSessions,
        requestedId,
        deepLinkId,
        fetchedSession: detailError ? null : detail?.session,
        fetchedNotFound: detailNotFound,
        listReady: !isLoading,
      }),
    [
      visibleSessions,
      requestedId,
      deepLinkId,
      detail,
      detailError,
      isLoading,
      detailNotFound,
    ],
  );

  const selected = resolved.session;
  const selectedKey = selected?.id ?? null;

  // 详情只对「当前展示的会话」生效：atom 残留指向已删会话时 requestedId 可能
  // 与回退后的 selected 不一致，绝不能让详情/关联面板错配到别的会话。
  const activeDetail =
    selectedKey && detail?.session.id === selectedKey ? detail : undefined;
  const linkedTask = activeDetail?.linkedTask ?? null;

  // 展示会话变化：关闭关联对话框并清掉上一次的 409 文案
  const previousSelectedKey = useRef<string | null>(null);
  useEffect(() => {
    if (previousSelectedKey.current === selectedKey) {
      return;
    }
    previousSelectedKey.current = selectedKey;
    setLinkError(null);
    setLinkDialogOpen(false);
  }, [selectedKey]);

  const onLinkTask = useCallback(
    async (taskId: string) => {
      if (!selectedKey) {
        return;
      }
      setLinking(true);
      setLinkError(null);
      try {
        await link(selectedKey, { taskId });
        setLinkDialogOpen(false);
        mutateDetail().catch(() => {
          // 重验失败不阻塞链接成功路径；SWR 聚焦时会再次尝试
        });
        mutateCandidates().catch(() => {
          // 同上
        });
      } catch (error) {
        setLinkError(describeLinkError(error));
      } finally {
        setLinking(false);
      }
    },
    [selectedKey, link, mutateDetail, mutateCandidates],
  );

  const onUnlinkTask = useCallback(async () => {
    if (!selectedKey) {
      return;
    }
    setUnlinking(true);
    setLinkError(null);
    try {
      await unlink(selectedKey);
      mutateDetail().catch(() => {
        // 重验失败不阻塞解除成功路径
      });
    } catch (error) {
      setLinkError(describeLinkError(error));
    } finally {
      setUnlinking(false);
    }
  }, [selectedKey, unlink, mutateDetail]);

  // 手动选择：写 atom，并清除深链参数（replace 不留历史）
  const handleSelectSession = useCallback(
    (id: string) => {
      setSelectedId(id);
      if (searchParams.has("session")) {
        const next = new URLSearchParams(searchParams);
        next.delete("session");
        setSearchParams(next, { replace: true });
      }
    },
    [searchParams, setSelectedId, setSearchParams],
  );

  // 显示历史会话：清 source / search 并勾选 includeStale，让隐藏目标回到可见集合
  const setFiltersAtom = useSetAtom(filtersAtom);
  const revealHiddenSession = useCallback(() => {
    if (!deepLinkId) {
      return;
    }
    setFiltersAtom({
      source: "all",
      search: "",
      includeStale: true,
    });
  }, [deepLinkId, setFiltersAtom]);

  const normalizedCwd = useMemo(() => {
    const cwd = selected?.cwd;
    if (!cwd) {
      return null;
    }
    return cwd.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }, [selected?.cwd]);
  const findRepositoryByPath = useCallback(
    (path: string) =>
      repositories.find(
        (repo) =>
          repo.path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() ===
          path,
      ) ?? null,
    [repositories],
  );
  // 只读预检查：resolve 会把 worktree 子目录归一到主仓库根路径，不会创建记录。
  // 用它识别“会话 cwd 所在主仓库已纳管”，避免前端重复实现 git worktree 解析。
  const [resolvedRootPath, setResolvedRootPath] = useState<string | null>(null);
  useEffect(() => {
    setResolvedRootPath(null);
    const cwd = selected?.cwd;
    if (!cwd) {
      return;
    }
    let active = true;
    resolveRepositoryPath(cwd)
      .then((result) => {
        if (active) {
          setResolvedRootPath(result.resolvedRootPath);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [selected?.cwd]);
  const linkedRepository = useMemo(() => {
    if (!normalizedCwd) {
      return null;
    }
    const direct = findRepositoryByPath(normalizedCwd);
    if (direct) {
      return direct;
    }
    if (!resolvedRootPath) {
      return null;
    }
    return findRepositoryByPath(
      resolvedRootPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase(),
    );
  }, [findRepositoryByPath, normalizedCwd, resolvedRootPath]);

  // 002：同仓库任务 id 集合（对话框置顶用）。优先用会话详情的 linkedTask
  // 所在仓库；否则用 cwd 解析出的主仓库。归一比较已在 resolveRepositoryPath
  // 完成，这里只需按 repositoryId 匹配。
  const sameRepositoryIds = useMemo(() => {
    const repoId = linkedTask?.repositoryId ?? linkedRepository?.id ?? null;
    if (!(repoId && candidateTasks)) {
      return new Set<string>();
    }
    return new Set(
      candidateTasks
        .filter((task) => task.repositoryId === repoId)
        .map((task) => task.id),
    );
  }, [linkedTask?.repositoryId, linkedRepository?.id, candidateTasks]);

  const onOnboardRepository = useCallback(async () => {
    if (!selected?.cwd) {
      return;
    }
    setOnboarding(true);
    setActionError(null);
    try {
      const result = await onboardRepository({ cwd: selected.cwd });
      setRepositories((prev) => [
        result.repository,
        ...prev.filter((item) => item.id !== result.repository.id),
      ]);
      navigate(`/repositories/${result.repository.id}`);
    } catch (error) {
      setActionError(`纳管到看板失败：${errorMessage(error)}`);
    } finally {
      setOnboarding(false);
    }
  }, [selected?.cwd, navigate]);

  // 切换会话时拉取回执与内存窗口（刷新后窗口为空，不从历史恢复）
  useEffect(() => {
    if (!selectedKey) {
      return;
    }
    loadReceipts(selectedKey).catch(() => undefined);
    loadTranscript(selectedKey)
      .then((response) => setTruncated(response.truncated))
      .catch(() => undefined);
  }, [selectedKey, loadReceipts, loadTranscript]);

  const records = selectedKey ? (transcripts.get(selectedKey) ?? []) : [];
  const statusRecords = selectedKey
    ? (statusEvents.get(selectedKey) ?? [])
    : [];
  const messages = selectedKey ? (receipts.get(selectedKey) ?? []) : [];

  const onProbe = useCallback(async () => {
    setProbing(true);
    setActionError(null);
    try {
      await runProbe();
    } catch (error) {
      setActionError(`只读重探测失败：${errorMessage(error)}`);
    } finally {
      setProbing(false);
    }
  }, [runProbe]);

  const onRefreshDiagnostics = useCallback(async () => {
    try {
      await refreshDiagnostics();
      setActionError(null);
    } catch (error) {
      setActionError(`诊断刷新失败：${errorMessage(error)}`);
    }
  }, [refreshDiagnostics]);

  const onSaveConfig = useCallback(
    async (input: UpdateConfigInput) => {
      setSaving(true);
      setConfigError(null);
      try {
        await saveConfig(input);
      } catch (error) {
        setConfigError(errorMessage(error));
      } finally {
        setSaving(false);
      }
    },
    [saveConfig],
  );

  /**
   * 包装 dispatchAction：网络 / 校验错误不抛给按钮（避免未处理的 rejection），
   * 而是构造一条本地 failed 回执，保证四态回执始终可见。
   */
  const onDispatch = useCallback(
    async (
      sessionId: string,
      input: CreateActionInput,
    ): Promise<ExternalSessionMessage> => {
      setActionError(null);
      try {
        return await dispatchAction(sessionId, input);
      } catch (error) {
        const detail = errorMessage(error);
        setActionError(`动作请求失败：${detail}`);
        return {
          id: `local_${crypto.randomUUID()}`,
          sessionId,
          actionType: input.actionType,
          direction: "outbound",
          content: input.content ?? null,
          status: "failed",
          errorCode: "TRANSPORT_ERROR",
          pathKind: "native",
          fallbackNote: `请求失败：${detail}`,
          confirmationKind: null,
          createdAt: new Date(),
          deliveredAt: null,
        };
      }
    },
    [dispatchAction],
  );

  const onRetry = useCallback(
    (message: ExternalSessionMessage): void => {
      if (!selectedKey) {
        return;
      }
      onDispatch(selectedKey, {
        actionType: message.actionType,
        content:
          message.content && message.content.length > 0
            ? message.content
            : undefined,
        confirmed: message.actionType === "abort" ? true : undefined,
        isolationConfirmed,
      });
    },
    [selectedKey, onDispatch, isolationConfirmed],
  );

  const onStopWatching = useCallback(async () => {
    if (!selectedKey) {
      return;
    }
    try {
      await stopWatching(selectedKey);
      setActionError(null);
    } catch (error) {
      setActionError(`停止监视失败：${errorMessage(error)}`);
    }
  }, [selectedKey, stopWatching]);

  return (
    <div className="flex h-[calc(100vh-3.5rem)] flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Radio className="h-5 w-5 text-gray-600" />
        <h1 className="text-lg font-semibold">本机会话发现与双向控制</h1>
        <span className="rounded bg-gray-100 px-2 py-0.5 text-[11px] text-gray-600">
          Live Sessions
        </span>
        {isLoading && (
          <Loader2 className="h-4 w-4 animate-spin text-gray-400" />
        )}
        <button
          type="button"
          onClick={() => reconnect()}
          className="ml-auto rounded-md border border-gray-300 px-2 py-1 text-xs"
        >
          重连 SSE
        </button>
      </div>

      <HealthBar
        health={health}
        connected={connected}
        sseError={sseError ?? sync.error}
        probing={probing}
        onProbe={() => onProbe()}
        onOpenConfig={() => {
          setConfigError(null);
          setSettingsOpen(true);
        }}
        onOpenDiagnostics={() => setDiagnosticsOpen(true)}
      />

      {loadError && (
        <div className="flex items-center gap-2 rounded-md border border-red-200 bg-red-50 px-2 py-2 text-xs text-red-800">
          <AlertTriangle className="h-4 w-4" />
          初始快照加载失败：{loadError}
          （禁止静默空列表，请检查健康条与诊断面板）
        </div>
      )}
      {actionError && (
        <div className="flex items-center gap-2 rounded-md border border-red-200 bg-red-50 px-2 py-2 text-xs text-red-800">
          <AlertTriangle className="h-4 w-4" />
          {actionError}
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[340px_1fr]">
        <div className="min-h-0 overflow-hidden rounded-md border border-gray-200 bg-white">
          <SessionList
            sessions={sessions}
            selectedId={selected?.id ?? null}
            onSelect={handleSelectSession}
            filters={liveSessionFilters}
            onFiltersChange={setLiveSessionFilters}
            totalCount={snapshotCounts.totalCount}
            staleCount={snapshotCounts.staleCount}
          />
        </div>

        <div className="min-h-0 space-y-3 overflow-y-auto pr-1">
          {/* D10：深链命中但被当前过滤隐藏 → 横幅 + 一键显示，绝不回退首条 */}
          {resolved.hiddenByFilter && selected && (
            <div
              className="flex flex-wrap items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-2 py-2 text-xs text-amber-800"
              data-testid="session-hidden-banner"
            >
              <Eye className="h-4 w-4" />
              <span>
                深链会话被当前筛选隐藏（stale / 源 / 搜索），详情仍展示：
                {selected.title ?? selected.externalSessionId}
              </span>
              <button
                type="button"
                onClick={revealHiddenSession}
                className="ml-auto rounded border border-amber-300 px-2 py-0.5 text-amber-800 hover:bg-amber-100"
              >
                显示历史会话
              </button>
            </div>
          )}
          {resolved.notFound && (
            <div
              className="rounded-md border border-dashed border-gray-300 bg-white p-6 text-sm text-gray-600"
              data-testid="session-not-found"
            >
              会话不存在或已被移除。请从左侧列表选择其他会话。
            </div>
          )}
          {/* 非 404 的详情加载失败：可重试，绝不冒充「会话不存在」 */}
          {resolved.loadError && (
            <div
              className="flex flex-wrap items-center gap-2 rounded-md border border-red-200 bg-red-50 px-2 py-2 text-xs text-red-800"
              data-testid="session-load-error"
            >
              <AlertTriangle className="h-4 w-4" />
              <span>会话详情加载失败（网络或服务错误）。</span>
              <button
                type="button"
                onClick={() => {
                  mutateDetail().catch(() => undefined);
                }}
                className="ml-auto rounded border border-red-300 px-2 py-0.5 text-red-800 hover:bg-red-100"
              >
                重试
              </button>
            </div>
          )}
          {/* 深链详情在途：只显示加载态，不渲染 404 / 不回退首条 */}
          {resolved.loading && (
            <div
              className="flex items-center gap-2 rounded-md border border-gray-200 bg-white p-4 text-sm text-gray-500"
              data-testid="session-loading"
            >
              <Loader2 className="h-4 w-4 animate-spin" />
              正在加载会话详情…
            </div>
          )}
          {selected ? (
            <>
              <div className="rounded-md border border-gray-200 bg-white p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded bg-gray-100 px-1.5 py-0.5 font-mono text-[11px]">
                    {selected.source}
                  </span>
                  <span className="text-sm font-semibold">
                    {selected.title ?? selected.externalSessionId}
                  </span>
                  {selected.isHostInteractive && (
                    <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] text-amber-800">
                      宿主交互会话 · 默认禁实弹
                    </span>
                  )}
                  {selected.isStale && (
                    <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-600">
                      stale（只标记，永不删行）
                    </span>
                  )}
                  {selected.isolationVerified && (
                    <span className="rounded bg-green-100 px-1.5 py-0.5 text-[11px] text-green-800">
                      已隔离验证
                    </span>
                  )}
                </div>
                <div className="mt-2 grid grid-cols-2 gap-1 text-[11px] text-gray-600 md:grid-cols-3">
                  <span>externalId: {selected.externalSessionId}</span>
                  <span>
                    原始状态:{" "}
                    {selected.sourceStatus ?? selected.normalizedState}
                  </span>
                  <span>cwd: {selected.cwd ?? "—"}</span>
                  <span>pid: {selected.pid ?? "—"}</span>
                  <span>只读: {selected.readChannelState}</span>
                  <span>控制: {selected.controlAuthState}</span>
                  <span>正文模式: {selected.transcriptMode}</span>
                  <span>
                    落库: {selected.storeTranscript ? "开" : "关（默认）"}
                  </span>
                  <span>
                    最后更新:{" "}
                    {new Date(selected.updatedAt).toLocaleString("zh-CN")}
                  </span>
                </div>
                {selected.capabilityNotes && (
                  <div className="mt-2 text-[11px] text-amber-700">
                    {selected.capabilityNotes}
                  </div>
                )}
                <div className="mt-2 text-[11px] text-gray-500">
                  dedupeKey={selected.dedupeKey} · SSE 仅按该键单条 patch
                  就地合并，不整表刷新、保留滚动与展开态。
                </div>
                {selected.cwd && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-gray-100 pt-2 text-[11px]">
                    {linkedRepository ? (
                      <>
                        <span className="text-green-700">
                          已纳管 · 打开看板
                        </span>
                        <Link
                          to={`/repositories/${linkedRepository.id}`}
                          className="rounded border border-green-300 px-2 py-0.5 text-green-800 hover:bg-green-50"
                        >
                          {linkedRepository.name}
                        </Link>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={onboarding}
                        onClick={() => onOnboardRepository()}
                        className="rounded border border-blue-300 px-2 py-0.5 text-blue-700 hover:bg-blue-50 disabled:opacity-50"
                      >
                        {onboarding ? "纳管中…" : "一键纳管到看板"}
                      </button>
                    )}
                  </div>
                )}
                {/* 002：会话 → 任务 关联面板（详情接口 linkedTask；人工可解除） */}
                <div className="mt-2 border-t border-gray-100 pt-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11px] font-medium text-gray-600">
                      关联任务
                    </span>
                    {linkedTask ? (
                      <>
                        <Link
                          to={`/tasks/${linkedTask.id}`}
                          className="rounded border border-blue-300 px-2 py-0.5 text-blue-800 hover:bg-blue-50"
                        >
                          {linkedTask.title}
                        </Link>
                        <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-500">
                          {linkedTask.linkOrigin === "manual" ? "人工" : "推断"}
                        </span>
                        {linkedTask.linkOrigin === "manual" ? (
                          <button
                            type="button"
                            disabled={unlinking}
                            onClick={() => onUnlinkTask()}
                            className="rounded px-1.5 py-0.5 text-[11px] text-red-500 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {unlinking ? "解除中…" : "解除"}
                          </button>
                        ) : (
                          // 推断关联可被人工关联覆盖（D5 全局优先，无需先解除）
                          <button
                            type="button"
                            onClick={() => {
                              setLinkError(null);
                              setLinkDialogOpen(true);
                            }}
                            className="rounded border border-blue-300 px-2 py-0.5 text-[11px] text-blue-700 hover:bg-blue-50"
                          >
                            人工关联 / 改绑
                          </button>
                        )}
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setLinkError(null);
                          setLinkDialogOpen(true);
                        }}
                        className="rounded border border-blue-300 px-2 py-0.5 text-blue-700 hover:bg-blue-50"
                      >
                        关联到看板任务
                      </button>
                    )}
                    {linkError && (
                      <span
                        role="alert"
                        className="text-[11px] text-red-700"
                        data-testid="link-task-error"
                      >
                        {linkError}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <CapabilityBar
                session={selected}
                isolationConfirmed={isolationConfirmed}
                onIsolationConfirmedChange={setIsolationConfirmed}
                dispatchAction={onDispatch}
                onStopWatching={() => onStopWatching()}
              />

              <TranscriptPanel
                records={records}
                statusRecords={statusRecords}
                mode={selected.transcriptMode}
                storeTranscript={selected.storeTranscript}
                readChannelState={selected.readChannelState}
                truncated={truncated}
              />

              <ActionReceipts
                messages={messages}
                onRetry={onRetry}
                onOpenDiagnostics={() => setDiagnosticsOpen(true)}
              />
            </>
          ) : resolved.notFound ||
            resolved.loading ||
            resolved.loadError ? null : (
            <div className="rounded-md border border-dashed border-gray-300 bg-white p-6 text-sm text-gray-600">
              暂无会话可读。若源需要凭证或不可达，上方健康条会显示「需凭证 /
              控制链路降级」 横幅并引导 PUT /config；本地正文窗口免鉴权，不受
              401 影响。 禁止静默空列表。
            </div>
          )}
        </div>
      </div>

      {settingsOpen && (
        <ConfigPanel
          configs={configs}
          busy={saving}
          error={configError}
          onSave={onSaveConfig}
          onClose={() => setSettingsOpen(false)}
        />
      )}
      {diagnosticsOpen && (
        <DiagnosticsPanel
          diagnostics={diagnostics}
          onRefresh={() => onRefreshDiagnostics()}
          onClose={() => setDiagnosticsOpen(false)}
        />
      )}

      {/* 002：会话 → 任务人工关联对话框（T017） */}
      <LinkTaskDialog
        open={linkDialogOpen}
        onClose={() => setLinkDialogOpen(false)}
        tasks={(candidateTasks ?? []) as Task[]}
        sameRepositoryIds={sameRepositoryIds}
        currentLinkedTaskId={linkedTask?.id ?? null}
        linking={linking}
        error={linkError}
        onLink={(taskId) => onLinkTask(taskId)}
      />
    </div>
  );
}
