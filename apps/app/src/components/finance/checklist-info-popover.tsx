// SPDX-License-Identifier: AGPL-3.0-only
// Hover + mobile tap (i) popover helper for plain-language accounting checklist examples (Wave 39-1, Refs #13829).
// Uses @ludy/ui Popover (Base UI) for Escape dismissal, outside click light-dismiss, focus return, and top-layer positioning.
// Hover only triggers on mouse pointers (e.pointerType === 'mouse') so touch taps never race with synthetic hover events.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Info } from 'lucide-react';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { cn } from '@ludy/ui/lib/utils';

export interface ChecklistInfoPopoverProps {
  readonly label: string;
  readonly title?: string | undefined;
  readonly children: ReactNode;
  readonly side?: 'top' | 'right' | 'bottom' | 'left' | undefined;
  readonly align?: 'start' | 'center' | 'end' | undefined;
  readonly className?: string | undefined;
  readonly testId?: string | undefined;
}

const HOVER_CLOSE_DELAY_MS = 120;

export function ChecklistInfoPopover({
  label,
  title,
  children,
  side = 'top',
  align = 'start',
  className,
  testId,
}: ChecklistInfoPopoverProps) {
  const [open, setOpen] = useState(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  useEffect(() => () => clearCloseTimer(), []);

  const scheduleClose = () => {
    clearCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      setOpen(false);
      closeTimerRef.current = null;
    }, HOVER_CLOSE_DELAY_MS);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        aria-label={label}
        data-slot="info-popover-trigger"
        data-testid={testId}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') {
            clearCloseTimer();
            setOpen(true);
          }
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') {
            scheduleClose();
          }
        }}
        className={cn(
          'ludy-tactile inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-safe:active:scale-95 md:min-h-7 md:min-w-7 pointer-coarse:min-h-11 pointer-coarse:min-w-11',
          open && 'bg-muted text-foreground',
          className,
        )}
      >
        <Info aria-hidden="true" className="size-4" />
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') {
            clearCloseTimer();
          }
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') {
            scheduleClose();
          }
        }}
        className="w-auto max-w-xs text-xs leading-relaxed sm:max-w-sm"
      >
        {title ? <PopoverTitle className="mb-1 text-xs font-semibold">{title}</PopoverTitle> : null}
        <div className="text-muted-foreground">{children}</div>
      </PopoverContent>
    </Popover>
  );
}
