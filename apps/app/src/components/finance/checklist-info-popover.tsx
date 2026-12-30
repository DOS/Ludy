// SPDX-License-Identifier: AGPL-3.0-only
// Hover + mobile tap (i) popover helper for plain-language accounting checklist examples (Wave 39-1, Refs #13829).
// Uses @ludy/ui Popover (Base UI) native openOnHover + closeDelay so mouse hover never steals keyboard focus,
// while tap/click/Enter/Space and Escape dismissal work natively with focus return.
import { type ReactNode } from 'react';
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
  return (
    <Popover>
      <PopoverTrigger
        type="button"
        openOnHover
        closeDelay={HOVER_CLOSE_DELAY_MS}
        aria-label={label}
        data-slot="info-popover-trigger"
        data-testid={testId}
        className={cn(
          'ludy-tactile inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-safe:active:scale-95 md:min-h-7 md:min-w-7 pointer-coarse:min-h-11 pointer-coarse:min-w-11',
          className,
        )}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="size-4"
        >
          <circle cx="12" cy="12" r="10" />
          <path d="M12 16v-4" />
          <path d="M12 8h.01" />
        </svg>
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        className="w-auto max-w-xs text-xs leading-relaxed sm:max-w-sm"
      >
        {title ? <PopoverTitle className="mb-1 text-xs font-semibold">{title}</PopoverTitle> : null}
        <div className="text-muted-foreground">{children}</div>
      </PopoverContent>
    </Popover>
  );
}
