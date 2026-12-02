import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  clampSpatialZoom,
  computeFitViewport,
  DEFAULT_SPATIAL_VIEWPORT,
  SPATIAL_ZOOM_MAX,
  SPATIAL_ZOOM_MIN,
  type SpatialRect,
  type SpatialViewport,
  screenToWorld,
} from "shared";

const VIEWPORT_STORAGE_PREFIX = "sahai.spatial.viewport.";
const ZOOM_BUTTON_STEP = 0.25;
const WHEEL_SENSITIVITY = 0.0015;
const MAX_WHEEL_DELTA = 240;

const INTERACTIVE_OR_CARD_SELECTOR = [
  '[data-spatial-card="true"]',
  '[data-spatial-toolbar="true"]',
  '[data-spatial-no-pan="true"]',
  "a",
  "button",
  "input",
  "textarea",
  "select",
  '[role="menuitem"]',
  '[role="button"]',
].join(", ");

function getViewportStorageKey(scope: string): string {
  return `${VIEWPORT_STORAGE_PREFIX}${scope}`;
}

function readStoredViewport(scope: string): SpatialViewport {
  if (typeof window === "undefined") {
    return DEFAULT_SPATIAL_VIEWPORT;
  }
  try {
    const raw = window.localStorage.getItem(getViewportStorageKey(scope));
    if (!raw) {
      return DEFAULT_SPATIAL_VIEWPORT;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return DEFAULT_SPATIAL_VIEWPORT;
    }
    const candidate = parsed as Partial<SpatialViewport>;
    const panX =
      typeof candidate.panX === "number" && Number.isFinite(candidate.panX)
        ? candidate.panX
        : DEFAULT_SPATIAL_VIEWPORT.panX;
    const panY =
      typeof candidate.panY === "number" && Number.isFinite(candidate.panY)
        ? candidate.panY
        : DEFAULT_SPATIAL_VIEWPORT.panY;
    const zoom =
      typeof candidate.zoom === "number" && Number.isFinite(candidate.zoom)
        ? clampSpatialZoom(candidate.zoom)
        : DEFAULT_SPATIAL_VIEWPORT.zoom;
    return { panX, panY, zoom };
  } catch {
    return DEFAULT_SPATIAL_VIEWPORT;
  }
}

function writeStoredViewport(scope: string, viewport: SpatialViewport): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(
      getViewportStorageKey(scope),
      JSON.stringify({
        panX: Math.round(viewport.panX * 100) / 100,
        panY: Math.round(viewport.panY * 100) / 100,
        zoom: Math.round(clampSpatialZoom(viewport.zoom) * 1000) / 1000,
      }),
    );
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

/**
 * Guard Space-key panning so text inputs, selects, contenteditable nodes,
 * and open Radix dialogs (e.g. ApprovalDialog / New Task dialog) are never hijacked.
 */
function shouldIgnoreSpacePanShortcut(target: EventTarget | null): boolean {
  if (typeof document === "undefined") {
    return true;
  }
  if (document.querySelector('[role="dialog"], [role="alertdialog"]')) {
    return true;
  }

  const active =
    target instanceof Element
      ? target
      : document.activeElement instanceof Element
        ? document.activeElement
        : null;

  if (!active) {
    return false;
  }

  const tag = active.tagName;
  if (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    tag === "BUTTON" ||
    tag === "A" ||
    (active instanceof HTMLElement && active.isContentEditable)
  ) {
    return true;
  }

  if (
    active.closest(
      '[role="dialog"], [role="alertdialog"], [role="textbox"], [role="combobox"], [role="listbox"], [role="menu"], [role="button"], [role="link"]',
    )
  ) {
    return true;
  }

  return false;
}

export interface UseSpatialViewportOptions {
  /** Scope identifier, e.g. "all" or `repo:${repositoryId}` */
  scope: string;
  /** Container ref for measuring bounding rect & attaching non-passive wheel listener */
  containerRef: RefObject<HTMLDivElement | null>;
  /** Optional ref holding the currently dragged card taskId to lock wheel zoom mid-drag */
  activeDragTaskIdRef?: RefObject<string | null>;
}

export function useSpatialViewport({
  scope,
  containerRef,
  activeDragTaskIdRef,
}: UseSpatialViewportOptions) {
  const [viewport, setViewport] = useState<SpatialViewport>(() =>
    readStoredViewport(scope),
  );
  const [isPanning, setIsPanning] = useState(false);
  const [isSpacePressed, setIsSpacePressed] = useState(false);

  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const isSpacePressedRef = useRef(isSpacePressed);
  isSpacePressedRef.current = isSpacePressed;

  const panSessionRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    originPanX: number;
    originPanY: number;
  } | null>(null);

  const scopeRef = useRef(scope);
  const prevScopeRef = useRef(scope);

  // Reload viewport when switching between scopes (e.g. /tasks -> /repositories/:id)
  useEffect(() => {
    scopeRef.current = scope;
    if (prevScopeRef.current !== scope) {
      prevScopeRef.current = scope;
      const loaded = readStoredViewport(scope);
      viewportRef.current = loaded;
      setViewport(loaded);
    }
  }, [scope]);

  // Persist viewport updates to localStorage with a short debounce, plus flush on unmount/pagehide
  useEffect(() => {
    const timer = window.setTimeout(() => {
      writeStoredViewport(scope, viewport);
    }, 80);
    return () => {
      window.clearTimeout(timer);
    };
  }, [scope, viewport]);

  useEffect(() => {
    const flush = () => {
      writeStoredViewport(scopeRef.current, viewportRef.current);
    };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, []);

  // Spacebar shortcut for hand-pan mode (with input/dialog focus guard)
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.code !== "Space" && event.key !== " ") {
        return;
      }
      if (shouldIgnoreSpacePanShortcut(event.target)) {
        return;
      }
      event.preventDefault();
      if (!isSpacePressedRef.current) {
        isSpacePressedRef.current = true;
        setIsSpacePressed(true);
      }
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.code !== "Space" && event.key !== " ") {
        return;
      }
      if (isSpacePressedRef.current) {
        isSpacePressedRef.current = false;
        setIsSpacePressed(false);
      }
    };

    const handleBlur = () => {
      if (isSpacePressedRef.current) {
        isSpacePressedRef.current = false;
        setIsSpacePressed(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", handleBlur);
    };
  }, []);

  // Zoom anchored at a screen-space point inside the canvas container
  const zoomAtScreenPoint = useCallback(
    (screenX: number, screenY: number, nextZoomRaw: number) => {
      setViewport((prev) => {
        const nextZoom = clampSpatialZoom(nextZoomRaw);
        if (Math.abs(nextZoom - prev.zoom) < 0.0001) {
          return prev;
        }
        const anchorWorld = screenToWorld({ x: screenX, y: screenY }, prev);
        return {
          panX: screenX - anchorWorld.x * nextZoom,
          panY: screenY - anchorWorld.y * nextZoom,
          zoom: nextZoom,
        };
      });
    },
    [],
  );

  // Non-passive wheel listener so browser zoom / page scroll is cleanly prevented
  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    const handleWheel = (event: WheelEvent) => {
      // Allow wheel scrolling inside open menus/dialogs if any overlap
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[role="menu"], [role="listbox"], [role="dialog"]')) {
        return;
      }

      event.preventDefault();

      // Avoid mid-drag zoom drift while a card is actively being dragged
      if (activeDragTaskIdRef?.current != null) {
        return;
      }

      const rect = container.getBoundingClientRect();
      const cursorX = event.clientX - rect.left;
      const cursorY = event.clientY - rect.top;

      // Normalize line/page scroll modes to pixel deltas
      let deltaY = event.deltaY;
      if (event.deltaMode === 1) {
        deltaY *= 16;
      } else if (event.deltaMode === 2) {
        deltaY *= 120;
      }
      const clampedDelta = Math.max(
        -MAX_WHEEL_DELTA,
        Math.min(MAX_WHEEL_DELTA, deltaY),
      );
      const factor = Math.exp(-clampedDelta * WHEEL_SENSITIVITY);
      const nextZoom = clampSpatialZoom(viewportRef.current.zoom * factor);
      zoomAtScreenPoint(cursorX, cursorY, nextZoom);
    };

    container.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      container.removeEventListener("wheel", handleWheel);
    };
  }, [activeDragTaskIdRef, containerRef, zoomAtScreenPoint]);

  const zoomAtContainerCenter = useCallback(
    (computeNextZoom: (currentZoom: number) => number) => {
      const container = containerRef.current;
      const rect = container?.getBoundingClientRect();
      const centerX = rect ? rect.width / 2 : 0;
      const centerY = rect ? rect.height / 2 : 0;
      const nextZoom = computeNextZoom(viewportRef.current.zoom);
      zoomAtScreenPoint(centerX, centerY, nextZoom);
    },
    [containerRef, zoomAtScreenPoint],
  );

  const zoomIn = useCallback(() => {
    zoomAtContainerCenter((current) => {
      const stepped =
        Math.floor((current + 0.0001) / ZOOM_BUTTON_STEP) * ZOOM_BUTTON_STEP +
        ZOOM_BUTTON_STEP;
      return clampSpatialZoom(Math.min(SPATIAL_ZOOM_MAX, stepped));
    });
  }, [zoomAtContainerCenter]);

  const zoomOut = useCallback(() => {
    zoomAtContainerCenter((current) => {
      const stepped =
        Math.ceil((current - 0.0001) / ZOOM_BUTTON_STEP) * ZOOM_BUTTON_STEP -
        ZOOM_BUTTON_STEP;
      return clampSpatialZoom(Math.max(SPATIAL_ZOOM_MIN, stepped));
    });
  }, [zoomAtContainerCenter]);

  const resetZoom = useCallback(() => {
    zoomAtContainerCenter(() => 1);
  }, [zoomAtContainerCenter]);

  const fitToRects = useCallback(
    (rects: readonly SpatialRect[], padding = 64) => {
      const container = containerRef.current;
      if (!container) {
        return;
      }
      const rect = container.getBoundingClientRect();
      const next = computeFitViewport(
        rects,
        { width: rect.width, height: rect.height },
        padding,
      );
      viewportRef.current = next;
      setViewport(next);
      writeStoredViewport(scopeRef.current, next);
    },
    [containerRef],
  );

  // Canvas pointer handlers for blank-canvas drag, middle-click drag, and Space-drag pan
  const handleCanvasPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      // Ignore React portal events (e.g. Radix dropdowns/dialogs under document.body)
      if (
        !(
          event.target instanceof Node &&
          event.currentTarget.contains(event.target)
        )
      ) {
        return;
      }

      const target = event.target instanceof Element ? event.target : null;
      // Never start panning from toolbar controls
      if (target?.closest('[data-spatial-toolbar="true"]')) {
        return;
      }

      const isMiddleClick = event.button === 1;
      const isPrimaryClick = event.button === 0;
      const spaceActive = isSpacePressedRef.current;

      if (!(isMiddleClick || isPrimaryClick)) {
        return;
      }

      if (isPrimaryClick && !spaceActive) {
        if (target?.closest(INTERACTIVE_OR_CARD_SELECTOR)) {
          return;
        }
      }

      event.preventDefault();
      event.stopPropagation();

      panSessionRef.current = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        originPanX: viewportRef.current.panX,
        originPanY: viewportRef.current.panY,
      };
      setIsPanning(true);

      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore if synthetic pointer event cannot be captured
      }
    },
    [],
  );

  const handleCanvasPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const session = panSessionRef.current;
      if (!session || session.pointerId !== event.pointerId) {
        return;
      }
      const dx = event.clientX - session.startClientX;
      const dy = event.clientY - session.startClientY;
      setViewport((prev) => ({
        ...prev,
        panX: session.originPanX + dx,
        panY: session.originPanY + dy,
      }));
    },
    [],
  );

  const endPanSession = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const session = panSessionRef.current;
      if (!session || session.pointerId !== event.pointerId) {
        return;
      }
      panSessionRef.current = null;
      setIsPanning(false);
      writeStoredViewport(scopeRef.current, viewportRef.current);

      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore if capture was already released
      }
    },
    [],
  );

  return {
    viewport,
    isPanning,
    isSpacePressed,
    zoomIn,
    zoomOut,
    resetZoom,
    fitToRects,
    canvasPointerHandlers: {
      onPointerDown: handleCanvasPointerDown,
      onPointerMove: handleCanvasPointerMove,
      onPointerUp: endPanSession,
      onPointerCancel: endPanSession,
    },
  };
}
