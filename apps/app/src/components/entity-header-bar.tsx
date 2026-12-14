// SPDX-License-Identifier: AGPL-3.0-only
// Sticky single-row entity header bar for record detail & workspace screens (#7771, Linear/Attio pattern).
import { cn } from '@ludy/ui/lib/utils';
import type { ReactNode } from 'react';

export interface EntityHeaderBarProps {
  back?: ReactNode;
  icon?: ReactNode;
  title: ReactNode;
  badge?: ReactNode;
  tabs?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

export function EntityHeaderBar({
  back,
  icon,
  title,
  badge,
  tabs,
  actions,
  className,
}: EntityHeaderBarProps) {
  return (
    <header
      data-slot="entity-header-bar"
      className={cn(
        'sticky top-0 z-20 flex min-h-14 flex-wrap items-center justify-between gap-3 border-b border-border bg-background/95 px-6 backdrop-blur-sm',
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        {back && <div className="shrink-0">{back}</div>}
        {icon && <div className="shrink-0 text-muted-foreground">{icon}</div>}
        <h1 className="truncate text-base font-semibold text-foreground">{title}</h1>
        {badge && <div className="shrink-0">{badge}</div>}
      </div>
      {tabs && <div className="flex min-w-0 flex-wrap items-center gap-1">{tabs}</div>}
      {actions && <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
