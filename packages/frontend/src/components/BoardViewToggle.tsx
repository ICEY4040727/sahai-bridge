import { Columns3, LayoutGrid } from "lucide-react";
import type { BoardViewMode } from "shared";
import { cn } from "../lib/utils";

export interface BoardViewToggleProps {
  value: BoardViewMode;
  onChange: (mode: BoardViewMode) => void;
  className?: string;
}

const VIEW_OPTIONS: ReadonlyArray<{
  mode: BoardViewMode;
  label: string;
  icon: typeof Columns3;
  testId: string;
}> = [
  {
    mode: "kanban",
    label: "Kanban",
    icon: Columns3,
    testId: "board-view-kanban",
  },
  {
    mode: "spatial",
    label: "2D Canvas",
    icon: LayoutGrid,
    testId: "board-view-spatial",
  },
];

export function BoardViewToggle({
  value,
  onChange,
  className,
}: BoardViewToggleProps) {
  return (
    <fieldset
      aria-label="Board view mode"
      className={cn(
        "m-0 inline-flex items-center rounded-lg border border-gray-200 bg-gray-100/80 p-0.5",
        className,
      )}
    >
      {VIEW_OPTIONS.map((option) => {
        const Icon = option.icon;
        const active = value === option.mode;
        return (
          <button
            key={option.mode}
            type="button"
            data-testid={option.testId}
            aria-pressed={active}
            onClick={() => {
              if (!active) {
                onChange(option.mode);
              }
            }}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
              active
                ? "bg-white text-gray-900 shadow-sm"
                : "text-gray-600 hover:text-gray-900",
            )}
          >
            <Icon className="h-4 w-4" />
            <span>{option.label}</span>
          </button>
        );
      })}
    </fieldset>
  );
}
