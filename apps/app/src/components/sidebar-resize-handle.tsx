// SPDX-License-Identifier: AGPL-3.0-only
// Accessible desktop drag-to-resize separator handle for secondary sidebars (#14472).
// Hit area >= 8px with subtle primary hover/focus/drag indicator matching Ludy design tokens.
import { cn } from '@ludy/ui/lib/utils';
import type { ResizableSidebarController } from '../lib/resizable-sidebar.ts';

export interface SidebarResizeHandleProps {
  controller: ResizableSidebarController;
  label: string;
  breakpoint?: 'md' | 'lg' | undefined;
  testId?: string | undefined;
  className?: string | undefined;
}

export function SidebarResizeHandle({
  controller,
  label,
  breakpoint = 'md',
  testId,
  className,
}: SidebarResizeHandleProps) {
  const { width, minWidth, maxWidth, side, isDragging, onPointerDown, onDoubleClick, onKeyDown } = controller;

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={minWidth}
      aria-valuemax={maxWidth}
      aria-valuenow={width}
      tabIndex={0}
      data-testid={testId ?? `sidebar-resize-handle-${controller.id}`}
      data-dragging={isDragging ? 'true' : undefined}
      onPointerDown={onPointerDown}
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
      className={cn(
        'group/resize absolute top-0 bottom-0 z-30 hidden w-2 cursor-col-resize touch-none select-none items-center justify-center focus-visible:outline-none',
        side === 'left' ? '-right-1' : '-left-1',
        breakpoint === 'lg' ? 'lg:flex' : 'md:flex',
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'h-full w-0.5 rounded-full transition-colors motion-reduce:transition-none',
          isDragging
            ? 'bg-primary'
            : 'bg-transparent group-hover/resize:bg-primary/50 group-focus-visible/resize:bg-primary',
        )}
      />
    </div>
  );
}
