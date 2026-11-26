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
import { useAtom, useAtomValue } from "jotai";
import { AlertTriangle, Loader2, Radio } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import type {
  CreateActionInput,
  ExternalSessionMessage,
  Repository as RepositoryType,
  UpdateConfigInput,
} from "shared";
import { onboardRepository, resolveRepositoryPath } from "../api/repositories";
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
import {
  configAtom,
  diagnosticsAtom,
  diagnosticsOpenAtom,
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

  // 选中项从「列表可见集合」派生：stale / 源 / 搜索过滤后，
  // 详情区不会停留在用户已隐藏的会话上。
  const visibleSessions = useMemo(
    () => filterLiveSessions(sessions, liveSessionFilters),
    [sessions, liveSessionFilters],
  );
  const selected = useMemo(
    () =>
      visibleSessions.find((session) => session.id === selectedId) ??
      visibleSessions[0] ??
      null,
    [visibleSessions, selectedId],
  );
  const selectedKey = selected?.id ?? null;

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
            onSelect={setSelectedId}
            filters={liveSessionFilters}
            onFiltersChange={setLiveSessionFilters}
            totalCount={snapshotCounts.totalCount}
            staleCount={snapshotCounts.staleCount}
          />
        </div>

        <div className="min-h-0 space-y-3 overflow-y-auto pr-1">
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
          ) : (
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
    </div>
  );
}
