import { GripHorizontal, RotateCcw } from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type ResolvedSpatialPosition,
  SPATIAL_CARD_WIDTH,
  SPATIAL_COORD_MAX,
  SPATIAL_COORD_MIN,
  type Status,
  type Task,
  type TaskWithRepository,
} from "shared";
import { cn } from "../lib/utils";
import { TaskCard } from "./TaskCard";

const DRAG_THRESHOLD_PX = 4;

const INTERACTIVE_TARGET_SELECTOR = [
  "a",
  "button",
  "input",
  "textarea",
  "select",
  '[role="menuitem"]',
  '[role="button"]',
  '[data-spatial-no-drag="true"]',
].join(", ");

const STATUS_BADGE_STYLES: Record<
  Status,
  { label: string; className: string }
> = {
  TODO: {
    label: "TODO",
    className: "bg-gray-100 text-gray-700 border-gray-200",
  },
  InProgress: {
    label: "In Progress",
    className: "bg-blue-50 text-blue-700 border-blue-200",
  },
  InReview: {
    label: "In Review",
    className: "bg-amber-50 text-amber-700 border-amber-200",
  },
  Done: {
    label: "Done",
    className: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
};

function clampCoord(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(SPATIAL_COORD_MIN, Math.min(SPATIAL_COORD_MAX, value));
}

export interface SpatialCardProps {
  task: Task | TaskWithRepository;
  position: ResolvedSpatialPosition;
  zoom: number;
  elevatedZIndex: number;
  isSpacePressed?: boolean;
  showRepository?: boolean;
  onTaskUpdate?: () => void;
  onDragStart: (taskId: string) => void;
  onDragEnd: (
    taskId: string,
    coords: { x: number; y: number },
  ) => Promise<unknown>;
  onDragCancel: (taskId: string) => void;
  onResetPosition?: (taskId: string) => Promise<unknown>;
}

interface DragSession {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  originX: number;
  originY: number;
  zoom: number;
  hasDragged: boolean;
  latestX: number;
  latestY: number;
  captureElement: HTMLDivElement | null;
}

export function SpatialCard({
  task,
  position,
  zoom,
  elevatedZIndex,
  isSpacePressed = false,
  showRepository,
  onTaskUpdate,
  onDragStart,
  onDragEnd,
  onDragCancel,
  onResetPosition,
}: SpatialCardProps) {
  const [isDragging, setIsDragging] = useState(false);
  const [dragCoords, setDragCoords] = useState<{ x: number; y: number } | null>(
    null,
  );
  const dragCoordsRef = useRef<{ x: number; y: number } | null>(null);
  dragCoordsRef.current = dragCoords;

  const dragSessionRef = useRef<DragSession | null>(null);
  const dragCommitIdRef = useRef(0);
  const mountedRef = useRef(true);

  const callbacksRef = useRef({
    onDragStart,
    onDragEnd,
    onDragCancel,
  });
  callbacksRef.current = { onDragStart, onDragEnd, onDragCancel };

  const taskIdRef = useRef(task.id);
  taskIdRef.current = task.id;

  const cleanupWindowListenersRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cleanupWindowListenersRef.current?.();
      cleanupWindowListenersRef.current = null;
      if (dragSessionRef.current?.hasDragged) {
        callbacksRef.current.onDragCancel(taskIdRef.current);
      }
      dragSessionRef.current = null;
    };
  }, []);

  const finishDragSession = useCallback(
    async (session: DragSession, cancelled: boolean) => {
      cleanupWindowListenersRef.current?.();
      cleanupWindowListenersRef.current = null;
      dragSessionRef.current = null;

      try {
        if (session.captureElement?.hasPointerCapture(session.pointerId)) {
          session.captureElement.releasePointerCapture(session.pointerId);
        }
      } catch {
        // Ignore if capture was already released or unsupported
      }

      if (!session.hasDragged) {
        return;
      }

      if (mountedRef.current) {
        setIsDragging(false);
      }

      if (cancelled) {
        if (mountedRef.current) {
          setDragCoords(null);
        }
        callbacksRef.current.onDragCancel(taskIdRef.current);
        return;
      }

      const finalCoords = {
        x: Math.round(clampCoord(session.latestX) * 100) / 100,
        y: Math.round(clampCoord(session.latestY) * 100) / 100,
      };

      const commitId = ++dragCommitIdRef.current;

      try {
        await callbacksRef.current.onDragEnd(taskIdRef.current, finalCoords);
      } finally {
        if (mountedRef.current && dragCommitIdRef.current === commitId) {
          setDragCoords(null);
        }
      }
    },
    [],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      // Ignore React portal events (e.g. Radix dropdown menus rendered under document.body)
      // that bubble through the React tree without originating inside this card's DOM.
      if (
        !(
          event.target instanceof Node &&
          event.currentTarget.contains(event.target)
        )
      ) {
        return;
      }

      // Allow Space+drag or non-primary buttons (e.g. middle-click pan) to reach the canvas
      if (event.button !== 0 || isSpacePressed) {
        return;
      }

      // Interactive elements (including SVG icons inside buttons/links) never initiate card drag
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(INTERACTIVE_TARGET_SELECTOR)) {
        return;
      }

      event.stopPropagation();

      const captureElement = event.currentTarget;
      const safeZoom = zoom > 0 && Number.isFinite(zoom) ? zoom : 1;
      const startOriginX = dragCoordsRef.current?.x ?? position.x;
      const startOriginY = dragCoordsRef.current?.y ?? position.y;
      const session: DragSession = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        originX: startOriginX,
        originY: startOriginY,
        zoom: safeZoom,
        hasDragged: false,
        latestX: startOriginX,
        latestY: startOriginY,
        captureElement,
      };

      dragSessionRef.current = session;

      try {
        captureElement.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events in tests may not support pointer capture
      }

      const handleWindowMove = (moveEvent: PointerEvent) => {
        const active = dragSessionRef.current;
        if (!active || active.pointerId !== moveEvent.pointerId) {
          return;
        }

        const screenDx = moveEvent.clientX - active.startClientX;
        const screenDy = moveEvent.clientY - active.startClientY;

        if (!active.hasDragged) {
          if (Math.hypot(screenDx, screenDy) < DRAG_THRESHOLD_PX) {
            return;
          }
          active.hasDragged = true;
          dragCommitIdRef.current += 1;
          setIsDragging(true);
          callbacksRef.current.onDragStart(taskIdRef.current);
        }

        const nextX = clampCoord(active.originX + screenDx / active.zoom);
        const nextY = clampCoord(active.originY + screenDy / active.zoom);
        active.latestX = nextX;
        active.latestY = nextY;
        setDragCoords({ x: nextX, y: nextY });
      };

      const handleWindowUp = (upEvent: PointerEvent) => {
        const active = dragSessionRef.current;
        if (!active || active.pointerId !== upEvent.pointerId) {
          return;
        }
        if (active.hasDragged) {
          const screenDx = upEvent.clientX - active.startClientX;
          const screenDy = upEvent.clientY - active.startClientY;
          active.latestX = clampCoord(active.originX + screenDx / active.zoom);
          active.latestY = clampCoord(active.originY + screenDy / active.zoom);
        }
        finishDragSession(active, false);
      };

      const handleWindowCancel = (cancelEvent: PointerEvent) => {
        const active = dragSessionRef.current;
        if (!active || active.pointerId !== cancelEvent.pointerId) {
          return;
        }
        finishDragSession(active, true);
      };

      window.addEventListener("pointermove", handleWindowMove);
      window.addEventListener("pointerup", handleWindowUp);
      window.addEventListener("pointercancel", handleWindowCancel);

      cleanupWindowListenersRef.current = () => {
        window.removeEventListener("pointermove", handleWindowMove);
        window.removeEventListener("pointerup", handleWindowUp);
        window.removeEventListener("pointercancel", handleWindowCancel);
      };
    },
    [finishDragSession, isSpacePressed, position.x, position.y, zoom],
  );

  const displayX = dragCoords ? dragCoords.x : position.x;
  const displayY = dragCoords ? dragCoords.y : position.y;
  const displayZIndex =
    isDragging || dragCoords !== null
      ? Math.max(position.zIndex, elevatedZIndex)
      : position.zIndex;

  const statusMeta = STATUS_BADGE_STYLES[task.status];

  return (
    <div
      data-spatial-card="true"
      data-task-id={task.id}
      data-task-status={task.status}
      data-world-x={Math.round(displayX * 100) / 100}
      data-world-y={Math.round(displayY * 100) / 100}
      data-z-index={displayZIndex}
      data-persisted={position.isPersisted ? "true" : "false"}
      onPointerDown={handlePointerDown}
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width: `${SPATIAL_CARD_WIDTH}px`,
        transform: `translate3d(${displayX}px, ${displayY}px, 0)`,
        zIndex: displayZIndex,
        touchAction: "none",
      }}
      className={cn(
        "group rounded-lg transition-shadow",
        isSpacePressed
          ? "cursor-grab"
          : isDragging
            ? "cursor-grabbing select-none ring-2 ring-blue-500/70 shadow-xl"
            : "cursor-grab hover:shadow-md",
      )}
    >
      {/* Slim status & drag-handle header (keeps TaskCard itself zero-intrusion) */}
      <div className="flex items-center justify-between rounded-t-lg border border-b-0 border-gray-200 bg-gray-50/95 px-2.5 py-1 text-[11px]">
        <div className="flex items-center gap-1.5">
          <GripHorizontal className="h-3.5 w-3.5 text-gray-400" />
          <span
            className={cn(
              "inline-flex items-center rounded border px-1.5 py-0.5 font-medium leading-none",
              statusMeta.className,
            )}
          >
            {statusMeta.label}
          </span>
        </div>
        {position.isPersisted && onResetPosition ? (
          <button
            type="button"
            data-spatial-no-drag="true"
            onClick={(e) => {
              e.stopPropagation();
              onResetPosition(task.id);
            }}
            className="rounded p-0.5 text-gray-400 opacity-0 transition-opacity hover:bg-gray-200/70 hover:text-gray-700 group-hover:opacity-100 focus:opacity-100"
            title="Reset card to default position"
            aria-label={`Reset position for ${task.title}`}
          >
            <RotateCcw className="h-3 w-3" />
          </button>
        ) : null}
      </div>

      {/* Existing TaskCard reused untouched; dragging never alters Task.status */}
      <div className="[&>div]:rounded-t-none">
        <TaskCard
          task={task}
          isDragging={isDragging}
          onTaskUpdate={onTaskUpdate}
          showRepository={showRepository}
        />
      </div>
    </div>
  );
}
