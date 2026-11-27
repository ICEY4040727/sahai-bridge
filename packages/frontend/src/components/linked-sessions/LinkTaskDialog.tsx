/**
 * 002-session-board-bridge：会话 → 任务人工关联对话框（T017）。
 *
 * - 任务搜索 + 同仓库置顶（页面计算 sameRepositoryIds，仓库路径归一比较）；
 * - 409 文案映射：ALREADY_LINKED / REPOSITORY_MISMATCH（读 ApiError.details.reason）；
 * - 提交成功回调（页面负责 mutateDetail + 失效 /tasks）。
 */

import { Loader2, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Task } from "shared";
import { ApiError } from "../../api/client";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";

interface LinkTaskDialogProps {
  open: boolean;
  onClose: () => void;
  /** 候选任务（全量）；对话框内部做搜索过滤 */
  tasks: Task[];
  /** 会话主仓库根路径下的任务 id 集合（页面归一比较后传入） */
  sameRepositoryIds: Set<string>;
  /** 已关联任务 id（禁再次选择） */
  currentLinkedTaskId: string | null;
  linking: boolean;
  /** 409 等错误文案（由页面翻译 ApiError 后传入） */
  error: string | null;
  onLink: (taskId: string) => void;
}

/** 409 reason → 可读文案（contracts §7 文案建议） */
export function describeLinkError(error: unknown): string | null {
  if (error instanceof ApiError && error.details?.reason) {
    const reason = error.details.reason as string;
    if (reason === "ALREADY_LINKED") {
      const existing = error.details.existingTaskId as string | null;
      return `该会话已关联任务${existing ? `「${existing}」` : ""}，请先解除`;
    }
    if (reason === "REPOSITORY_MISMATCH") {
      return "会话与任务不在同一仓库，无法关联";
    }
  }
  return error instanceof Error ? error.message : String(error);
}

export function LinkTaskDialog({
  open,
  onClose,
  tasks,
  sameRepositoryIds,
  currentLinkedTaskId,
  linking,
  error,
  onLink,
}: LinkTaskDialogProps) {
  const [search, setSearch] = useState("");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);

  // 每次打开都从干净状态开始：上一次的搜索词/选中项不应泄漏到新会话
  useEffect(() => {
    if (open) {
      setSearch("");
      setSelectedTaskId(null);
    }
  }, [open]);

  const candidates = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    const filtered = keyword
      ? tasks.filter(
          (task) =>
            task.title.toLowerCase().includes(keyword) ||
            task.id.toLowerCase().includes(keyword),
        )
      : tasks;
    // 同仓库置顶（页面的归一比较结果），其余按原顺序
    return [...filtered].sort((a, b) => {
      const aSame = sameRepositoryIds.has(a.id) ? 0 : 1;
      const bSame = sameRepositoryIds.has(b.id) ? 0 : 1;
      return aSame - bSame;
    });
  }, [tasks, search, sameRepositoryIds]);

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>关联到看板任务</DialogTitle>
        </DialogHeader>

        <div className="relative">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-gray-400" />
          <input
            type="text"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="搜索任务标题 / ID"
            className="w-full rounded-md border border-gray-200 py-2 pl-8 pr-3 text-sm"
            aria-label="搜索任务"
          />
        </div>

        <ul
          className="max-h-64 space-y-1 overflow-y-auto"
          data-testid="link-task-candidates"
        >
          {candidates.length === 0 && (
            <li className="rounded-md border border-dashed border-gray-300 p-3 text-xs text-gray-400">
              没有匹配的任务
            </li>
          )}
          {candidates.map((task) => {
            const isSameRepo = sameRepositoryIds.has(task.id);
            const isSelected = selectedTaskId === task.id;
            return (
              <li key={task.id}>
                <button
                  type="button"
                  disabled={task.id === currentLinkedTaskId}
                  data-selected={isSelected}
                  data-same-repo={isSameRepo}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left",
                    isSelected
                      ? "border-blue-600 bg-blue-50"
                      : "border-gray-200 bg-white hover:bg-gray-50",
                    task.id === currentLinkedTaskId &&
                      "cursor-not-allowed opacity-50",
                  )}
                  onClick={() => setSelectedTaskId(task.id)}
                >
                  <span className="truncate text-sm">{task.title}</span>
                  {isSameRepo && (
                    <span className="ml-auto rounded bg-green-100 px-1.5 py-0.5 text-[10px] text-green-800">
                      同仓库
                    </span>
                  )}
                  <span className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-600">
                    {task.status}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>

        {error && (
          <div
            role="alert"
            className="rounded-md border border-red-200 bg-red-50 px-2 py-1.5 text-xs text-red-800"
            data-testid="link-task-error"
          >
            {error}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={linking}>
            取消
          </Button>
          <Button
            onClick={() => selectedTaskId && onLink(selectedTaskId)}
            // 会话可能在对话框打开期间被别处改绑：选中项等于当前关联任务时禁提交
            disabled={
              !selectedTaskId ||
              linking ||
              selectedTaskId === currentLinkedTaskId
            }
          >
            {linking && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
            关联
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
