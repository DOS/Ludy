// SPDX-License-Identifier: AGPL-3.0-only
// Compact dismissible active filter chips strip rendered below the 1-line project header
// only when at least one filter or sort is active (Wave 14B Slice 2, #6947).
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { ProjectIcon } from '@ludy/ui/components/project-icon';

export interface ActiveProjectFilterChip {
  key: string;
  label: string;
  leading?: ReactNode;
  onDismiss: () => void;
}

export function ProjectActiveFilterChips({
  chips,
  onAddFilter,
  onClearAll,
}: {
  chips: readonly ActiveProjectFilterChip[];
  onAddFilter: () => void;
  onClearAll: () => void;
}) {
  const t = useTranslations('projects');

  if (chips.length === 0) return null;

  return (
    <div
      data-testid="project-active-filters-strip"
      role="region"
      aria-label={t('filterPopover.activeFiltersLabel')}
      className="flex flex-wrap items-center gap-1.5 border-b border-border bg-muted/25 px-3 py-1.5 md:px-4"
    >
      <ul className="flex flex-wrap items-center gap-1.5" aria-label={t('filterPopover.activeFiltersLabel')}>
        {chips.map((chip) => (
          <li
            key={chip.key}
            data-testid={`active-filter-chip-${chip.key}`}
            className="inline-flex items-center gap-1 rounded-full border border-border bg-background py-0.5 pr-1 pl-2.5 text-xs text-foreground"
          >
            {chip.leading}
            <span className="max-w-52 truncate">{chip.label}</span>
            <button
              type="button"
              onClick={chip.onDismiss}
              data-testid={`active-filter-dismiss-${chip.key}`}
              aria-label={t('filterPopover.removeChip', { filter: chip.label })}
              className="grid size-11 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-5"
            >
              <ProjectIcon name="remove" className="size-3" />
            </button>
          </li>
        ))}
      </ul>

      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={onAddFilter}
        data-testid="active-filters-add-button"
        className="h-auto min-h-11 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground md:min-h-6"
      >
        <ProjectIcon name="plus" className="size-3" />
        <span>{t('filterPopover.addFilter')}</span>
      </Button>

      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={onClearAll}
        data-testid="project-filters-clear-all"
        className="h-auto min-h-11 px-2 text-xs text-muted-foreground hover:text-foreground md:min-h-6"
      >
        {t('filterPopover.clearAll')}
      </Button>
    </div>
  );
}
