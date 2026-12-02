import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { BoardViewMode } from "shared";

const VIEW_STORAGE_PREFIX = "sahai.board.view.";

function parseViewMode(raw: string | null | undefined): BoardViewMode | null {
  if (!raw) {
    return null;
  }
  const parsed = BoardViewMode.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function readStoredViewMode(scope: string): BoardViewMode | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return parseViewMode(
      window.localStorage.getItem(`${VIEW_STORAGE_PREFIX}${scope}`),
    );
  } catch {
    return null;
  }
}

function writeStoredViewMode(scope: string, mode: BoardViewMode): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(`${VIEW_STORAGE_PREFIX}${scope}`, mode);
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

function resolveInitialViewMode(
  urlView: BoardViewMode | null,
  defaultView: BoardViewMode | undefined,
  scope: string,
): BoardViewMode {
  if (urlView) {
    return urlView;
  }
  if (defaultView) {
    return defaultView;
  }
  return readStoredViewMode(scope) ?? "kanban";
}

export interface UseBoardViewModeOptions {
  /** Scope identifier, e.g. "all" or `repo:${repositoryId}` */
  scope: string;
  /** Route-level default view (e.g. "spatial" for /spatial); omit on /tasks so localStorage persists */
  defaultView?: BoardViewMode;
}

/**
 * Board view mode switcher state (`kanban` | `spatial`).
 * Priority: URL `?view=` > route `defaultView` > `localStorage["sahai.board.view.<scope>"]` > `"kanban"`.
 */
export function useBoardViewMode({
  scope,
  defaultView,
}: UseBoardViewModeOptions) {
  const [searchParams, setSearchParams] = useSearchParams();
  const urlView = parseViewMode(searchParams.get("view"));

  const [viewMode, setViewModeState] = useState<BoardViewMode>(() =>
    resolveInitialViewMode(urlView, defaultView, scope),
  );

  // Keep state aligned when navigating between routes/scopes or changing `?view=`
  useEffect(() => {
    setViewModeState(resolveInitialViewMode(urlView, defaultView, scope));
  }, [urlView, defaultView, scope]);

  const setViewMode = useCallback(
    (nextMode: BoardViewMode) => {
      setViewModeState(nextMode);
      writeStoredViewMode(scope, nextMode);

      if (searchParams.has("view")) {
        const nextParams = new URLSearchParams(searchParams);
        nextParams.set("view", nextMode);
        setSearchParams(nextParams, { replace: true });
      }
    },
    [scope, searchParams, setSearchParams],
  );

  return {
    viewMode,
    setViewMode,
    isSpatial: viewMode === "spatial",
  };
}
