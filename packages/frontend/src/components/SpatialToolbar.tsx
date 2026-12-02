import { LayoutGrid, Loader2, Maximize2, Minus, Plus } from "lucide-react";
import { SPATIAL_ZOOM_MAX, SPATIAL_ZOOM_MIN } from "shared";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";

export interface SpatialToolbarProps {
  zoom: number;
  taskCount: number;
  isArranging: boolean;
  streamConnected: boolean;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetZoom: () => void;
  onFitToView: () => void;
  onAutoArrange: () => void;
}

export function SpatialToolbar({
  zoom,
  taskCount,
  isArranging,
  streamConnected,
  onZoomIn,
  onZoomOut,
  onResetZoom,
  onFitToView,
  onAutoArrange,
}: SpatialToolbarProps) {
  const zoomPercent = Math.round(zoom * 100);
  const canZoomOut = zoom > SPATIAL_ZOOM_MIN + 0.001;
  const canZoomIn = zoom < SPATIAL_ZOOM_MAX - 0.001;

  return (
    <div
      data-spatial-toolbar="true"
      data-testid="spatial-toolbar"
      onPointerDown={(e) => e.stopPropagation()}
      className="absolute bottom-4 left-1/2 z-20 flex -translate-x-1/2 flex-wrap items-center gap-1 rounded-xl border border-gray-200 bg-white/95 px-2 py-1.5 shadow-md backdrop-blur supports-[backdrop-filter]:bg-white/85"
    >
      {/* Zoom controls */}
      <div className="flex items-center gap-0.5">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          onClick={onZoomOut}
          disabled={!canZoomOut}
          aria-label="Zoom out"
          title="Zoom out"
          data-testid="spatial-zoom-out"
        >
          <Minus className="h-4 w-4" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 min-w-[3.5rem] px-2 font-mono text-xs tabular-nums"
          onClick={onResetZoom}
          title="Reset zoom to 100%"
          data-testid="spatial-zoom-reset"
        >
          {zoomPercent}%
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          onClick={onZoomIn}
          disabled={!canZoomIn}
          aria-label="Zoom in"
          title="Zoom in"
          data-testid="spatial-zoom-in"
        >
          <Plus className="h-4 w-4" />
        </Button>
      </div>

      <div className="mx-1 h-5 w-px bg-gray-200" aria-hidden="true" />

      {/* Viewport & layout actions */}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-8 gap-1.5 px-2.5 text-xs"
        onClick={onFitToView}
        disabled={taskCount === 0}
        data-testid="spatial-fit-view"
      >
        <Maximize2 className="h-3.5 w-3.5" />
        <span>Fit to View</span>
      </Button>

      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-8 gap-1.5 px-2.5 text-xs"
        onClick={onAutoArrange}
        disabled={taskCount === 0 || isArranging}
        data-testid="spatial-auto-arrange"
      >
        {isArranging ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <LayoutGrid className="h-3.5 w-3.5" />
        )}
        <span>Auto-Arrange</span>
      </Button>

      <div className="mx-1 h-5 w-px bg-gray-200" aria-hidden="true" />

      {/* Live SSE sync status pill */}
      <div
        data-testid="spatial-sync-status"
        className={cn(
          "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium",
          streamConnected
            ? "bg-emerald-50 text-emerald-700"
            : "bg-amber-50 text-amber-700",
        )}
        title={
          streamConnected
            ? "Connected to real-time spatial sync stream"
            : "Reconnecting to spatial sync stream..."
        }
      >
        <span
          className={cn(
            "h-2 w-2 rounded-full",
            streamConnected ? "bg-emerald-500" : "bg-amber-500 animate-pulse",
          )}
        />
        <span>{streamConnected ? "Live" : "Syncing"}</span>
      </div>
    </div>
  );
}
