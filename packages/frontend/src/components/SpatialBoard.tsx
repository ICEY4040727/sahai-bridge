import { AlertCircle, ClipboardList, X } from "lucide-react";
import { useCallback, useMemo, useRef } from "react";
import {
  getCardWorldRect,
  SPATIAL_ZINDEX_MAX,
  type SpatialRect,
  type Task,
  type TaskWithRepository,
} from "shared";
import { LinkedSessionPulseProvider } from "../hooks/useLinkedSessionPulse";
import { useSpatialPositions } from "../hooks/useSpatialPositions";
import { useSpatialViewport } from "../hooks/useSpatialViewport";
import { cn } from "../lib/utils";
import { SpatialCard } from "./SpatialCard";
import { SpatialToolbar } from "./SpatialToolbar";

const BASE_GRID_SIZE = 24;

export interface SpatialBoardProps {
  tasks: Array<Task | TaskWithRepository>;
  repositoryId?: string;
  showRepository?: boolean;
  onTaskUpdate?: () => void;
}

export function SpatialBoard({
  tasks,
  repositoryId,
  showRepository,
  onTaskUpdate,
}: SpatialBoardProps) {
  const scope = repositoryId ? `repo:${repositoryId}` : "all";
  const containerRef = useRef<HTMLDivElement | null>(null);

  const {
    resolvedPositions,
    isArranging,
    streamConnected,
    errorMessage,
    dismissError,
    activeDragTaskIdRef,
    setActiveDragTaskId,
    savePosition,
    autoArrange,
    resetPosition,
  } = useSpatialPositions({
    tasks,
    repositoryId,
    enabled: true,
  });

  const {
    viewport,
    isPanning,
    isSpacePressed,
    zoomIn,
    zoomOut,
    resetZoom,
    fitToRects,
    canvasPointerHandlers,
  } = useSpatialViewport({
    scope,
    containerRef,
    activeDragTaskIdRef,
  });

  const elevatedZIndex = useMemo(() => {
    let maxZ = 0;
    for (const pos of resolvedPositions.values()) {
      if (pos.zIndex > maxZ) {
        maxZ = pos.zIndex;
      }
    }
    return Math.min(SPATIAL_ZINDEX_MAX, maxZ + 1);
  }, [resolvedPositions]);

  const handleDragStart = useCallback(
    (taskId: string) => {
      setActiveDragTaskId(taskId);
    },
    [setActiveDragTaskId],
  );

  const handleDragCancel = useCallback(
    (taskId: string) => {
      if (activeDragTaskIdRef.current === taskId) {
        setActiveDragTaskId(null);
      }
    },
    [activeDragTaskIdRef, setActiveDragTaskId],
  );

  const handleDragEnd = useCallback(
    async (taskId: string, coords: { x: number; y: number }) => {
      const savePromise = savePosition(taskId, {
        x: coords.x,
        y: coords.y,
        zIndex: elevatedZIndex,
      });
      // savePosition synchronously increments its per-task pending counter before
      // its first await, so clearing activeDragTaskId here keeps SSE echo suppression
      // unbroken while allowing wheel zoom or a rapid follow-up drag immediately.
      if (activeDragTaskIdRef.current === taskId) {
        setActiveDragTaskId(null);
      }
      await savePromise;
    },
    [activeDragTaskIdRef, elevatedZIndex, savePosition, setActiveDragTaskId],
  );

  const handleFitToView = useCallback(() => {
    if (tasks.length === 0) {
      return;
    }

    const sizeByTaskId = new Map<string, { width: number; height: number }>();
    const container = containerRef.current;
    if (container) {
      const cardElements = container.querySelectorAll<HTMLElement>(
        '[data-spatial-card="true"]',
      );
      for (const el of cardElements) {
        const taskId = el.dataset.taskId;
        if (taskId && el.offsetWidth > 0 && el.offsetHeight > 0) {
          sizeByTaskId.set(taskId, {
            width: el.offsetWidth,
            height: el.offsetHeight,
          });
        }
      }
    }

    const rects: SpatialRect[] = [];
    for (const task of tasks) {
      const pos = resolvedPositions.get(task.id);
      if (pos) {
        rects.push(getCardWorldRect(pos, sizeByTaskId.get(task.id)));
      }
    }

    fitToRects(rects);
  }, [fitToRects, resolvedPositions, tasks]);

  const handleAutoArrange = useCallback(() => {
    autoArrange();
  }, [autoArrange]);

  const gridStep = BASE_GRID_SIZE * viewport.zoom;
  const dotRadius = Math.max(1, Math.min(2, viewport.zoom * 1.25));

  return (
    <LinkedSessionPulseProvider tasks={tasks}>
      <div
        ref={containerRef}
        data-testid="spatial-canvas"
        data-scope={scope}
        data-pan-x={Math.round(viewport.panX * 100) / 100}
        data-pan-y={Math.round(viewport.panY * 100) / 100}
        data-zoom={Math.round(viewport.zoom * 1000) / 1000}
        {...canvasPointerHandlers}
        style={{
          height: "calc(100vh - 14rem)",
          minHeight: "520px",
          touchAction: "none",
          backgroundImage: `radial-gradient(circle, rgba(148, 163, 184, 0.45) ${dotRadius}px, transparent ${dotRadius}px)`,
          backgroundSize: `${gridStep}px ${gridStep}px`,
          backgroundPosition: `${viewport.panX}px ${viewport.panY}px`,
        }}
        className={cn(
          "relative w-full overflow-hidden rounded-xl border border-gray-200 bg-slate-50/90 select-none",
          isPanning
            ? "cursor-grabbing"
            : isSpacePressed
              ? "cursor-grab"
              : "cursor-default",
        )}
      >
        {/* Subtle viewport hint (non-interactive) */}
        <div className="pointer-events-none absolute left-3 top-3 z-10 flex items-center gap-2 rounded-lg border border-gray-200/80 bg-white/85 px-2.5 py-1 text-xs text-gray-500 shadow-xs backdrop-blur-xs">
          <span className="font-medium text-gray-700">
            {tasks.length} {tasks.length === 1 ? "task" : "tasks"}
          </span>
          <span aria-hidden="true">·</span>
          <span className="hidden sm:inline">
            Drag blank area or hold Space to pan · Scroll to zoom
          </span>
          <span className="sm:hidden">Drag to pan · Use buttons to zoom</span>
        </div>

        {/* Rollback / API error banner */}
        {errorMessage ? (
          <div
            role="alert"
            data-testid="spatial-error-banner"
            data-spatial-no-pan="true"
            onPointerDown={(e) => e.stopPropagation()}
            className="absolute left-1/2 top-3 z-30 flex max-w-md -translate-x-1/2 items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-700 shadow-sm"
          >
            <AlertCircle className="h-4 w-4 shrink-0 text-red-600" />
            <span className="flex-1">{errorMessage}</span>
            <button
              type="button"
              onClick={dismissError}
              className="rounded p-0.5 text-red-500 hover:bg-red-100 hover:text-red-700"
              aria-label="Dismiss spatial error"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : null}

        {/* Empty canvas state */}
        {tasks.length === 0 ? (
          <div
            data-testid="spatial-empty-state"
            className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center p-6 text-center"
          >
            <div className="rounded-2xl border border-gray-200/80 bg-white/90 px-6 py-5 shadow-xs backdrop-blur-xs">
              <ClipboardList className="mx-auto mb-3 h-10 w-10 text-gray-400" />
              <p className="text-sm font-medium text-gray-700">
                No tasks on the 2D canvas yet
              </p>
              <p className="mt-1 text-xs text-gray-500">
                Create a task to arrange it freely across the spatial workspace.
              </p>
            </div>
          </div>
        ) : (
          /* World layer: isolated CSS stacking context via transform */
          <div
            data-testid="spatial-world"
            style={{
              transform: `translate3d(${viewport.panX}px, ${viewport.panY}px, 0) scale(${viewport.zoom})`,
              transformOrigin: "0 0",
            }}
            className="absolute left-0 top-0 will-change-transform"
          >
            {tasks.map((task) => {
              const pos = resolvedPositions.get(task.id);
              if (!pos) {
                return null;
              }
              return (
                <SpatialCard
                  key={task.id}
                  task={task}
                  position={pos}
                  zoom={viewport.zoom}
                  elevatedZIndex={elevatedZIndex}
                  isSpacePressed={isSpacePressed}
                  showRepository={showRepository}
                  onTaskUpdate={onTaskUpdate}
                  onDragStart={handleDragStart}
                  onDragEnd={handleDragEnd}
                  onDragCancel={handleDragCancel}
                  onResetPosition={resetPosition}
                />
              );
            })}
          </div>
        )}

        {/* Floating viewport & layout toolbar */}
        <SpatialToolbar
          zoom={viewport.zoom}
          taskCount={tasks.length}
          isArranging={isArranging}
          streamConnected={streamConnected}
          onZoomIn={zoomIn}
          onZoomOut={zoomOut}
          onResetZoom={resetZoom}
          onFitToView={handleFitToView}
          onAutoArrange={handleAutoArrange}
        />
      </div>
    </LinkedSessionPulseProvider>
  );
}
