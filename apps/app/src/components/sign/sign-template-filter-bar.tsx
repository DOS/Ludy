// SPDX-License-Identifier: AGPL-3.0-only
// Compact filter bar for /sign/templates sidebar: instant Vietnamese diacritic-aware search,
// 1-row quick filter chips with counts, deterministic sort, empty-filter reset, and calm
// AI-off coworker quick-match chip (Slice 92, #8969).
import { COWORKER_ROSTER } from '@ludy/kernel-contract';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import {
  TEMPLATE_QUICK_FILTERS,
  TEMPLATE_SORT_MODES,
  type TemplateFilterableItem,
  type TemplateQuickFilter,
  type TemplateQuickMatchResult,
  type TemplateSortMode,
} from '../../lib/sign-template-filter.ts';

export interface SignTemplateFilterBarProps {
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly filter: TemplateQuickFilter;
  readonly onFilterChange: (next: TemplateQuickFilter) => void;
  readonly sort: TemplateSortMode;
  readonly onSortChange: (next: TemplateSortMode) => void;
  readonly counts: Readonly<Record<TemplateQuickFilter, number>>;
  readonly visibleCount: number;
  readonly totalCount: number;
  readonly quickMatch: TemplateQuickMatchResult<TemplateFilterableItem> | null;
  readonly onSelectQuickMatch: (templateId: string) => void;
  readonly onResetFilters: () => void;
  readonly coworkerName?: string | undefined;
  readonly resetKey?: string | undefined;
}

const CHIP_LABEL_KEY: Record<TemplateQuickFilter, 'chipAll' | 'chipActive' | 'chipDirectLink' | 'chipMultiDoc' | 'chipArchived'> = {
  all: 'chipAll',
  active: 'chipActive',
  direct_link: 'chipDirectLink',
  multi_doc: 'chipMultiDoc',
  archived: 'chipArchived',
};

const SORT_LABEL_KEY: Record<TemplateSortMode, 'sortNewest' | 'sortNameAsc' | 'sortRolesDesc'> = {
  newest: 'sortNewest',
  name_asc: 'sortNameAsc',
  roles_desc: 'sortRolesDesc',
};

export function SignTemplateFilterBar({
  query,
  onQueryChange,
  filter,
  onFilterChange,
  sort,
  onSortChange,
  counts,
  visibleCount,
  totalCount,
  quickMatch,
  onSelectQuickMatch,
  onResetFilters,
  coworkerName,
  resetKey,
}: SignTemplateFilterBarProps) {
  const t = useTranslations('sign.templateFilters');
  const searchId = useId();
  const sortId = useId();
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const interactedRef = useRef(false);
  const pendingResetAnnounceRef = useRef(false);
  const prevResetKeyRef = useRef(resetKey);
  const [announcement, setAnnouncement] = useState('');

  const resolvedCoworkerName = coworkerName?.trim() || COWORKER_ROSTER.gm;
  const hasActiveFilter = query.trim().length > 0 || filter !== 'all';

  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    interactedRef.current = false;
    pendingResetAnnounceRef.current = false;
    setAnnouncement('');
  }, [resetKey]);

  useEffect(() => {
    if (!interactedRef.current) return;
    if (pendingResetAnnounceRef.current) {
      pendingResetAnnounceRef.current = false;
      setAnnouncement(t('announceReset', { total: String(totalCount) }));
      return;
    }
    setAnnouncement(t('announceCount', { visible: String(visibleCount), total: String(totalCount) }));
  }, [query, filter, sort, visibleCount, totalCount, t]);

  const handleQueryChange = (next: string) => {
    interactedRef.current = true;
    onQueryChange(next);
  };

  const handleClearSearch = () => {
    interactedRef.current = true;
    onQueryChange('');
    searchInputRef.current?.focus();
  };

  const handleFilterChange = (next: TemplateQuickFilter) => {
    interactedRef.current = true;
    onFilterChange(next);
  };

  const handleSortChange = (next: TemplateSortMode) => {
    interactedRef.current = true;
    onSortChange(next);
  };

  const handleReset = () => {
    interactedRef.current = true;
    pendingResetAnnounceRef.current = true;
    onResetFilters();
    searchInputRef.current?.focus();
  };

  return (
    <div className="space-y-2" data-testid="sign-tpl-filter-bar">
      <div className="relative">
        <Label htmlFor={searchId} className="sr-only">
          {t('searchLabel')}
        </Label>
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="8" />
          <path d="m21 21-4.3-4.3" />
        </svg>
        <Input
          ref={searchInputRef}
          id={searchId}
          type="search"
          value={query}
          placeholder={t('searchPlaceholder')}
          onChange={(e) => handleQueryChange(e.target.value)}
          className={cn('min-h-11 pl-9 text-sm sm:min-h-9', query.length > 0 ? 'pr-11 sm:pr-9' : 'pr-3')}
          data-testid="sign-tpl-search-input"
        />
        {query.length > 0 ? (
          <button
            type="button"
            onClick={handleClearSearch}
            aria-label={t('clearSearch')}
            className="absolute top-1/2 right-0.5 inline-flex min-h-11 min-w-11 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 sm:min-w-8"
            data-testid="sign-tpl-search-clear-btn"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="size-3.5"
              aria-hidden="true"
            >
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        ) : null}
      </div>

      <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
        {TEMPLATE_QUICK_FILTERS.map((key) => {
          const active = filter === key;
          return (
            <button
              key={key}
              type="button"
              aria-pressed={active}
              onClick={() => handleFilterChange(key)}
              className={cn(
                'inline-flex min-h-11 shrink-0 items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 sm:min-h-7',
                active
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-card text-muted-foreground hover:bg-muted/60 hover:text-foreground',
              )}
              data-testid={`sign-tpl-filter-chip-${key}`}
            >
              <span>{t(CHIP_LABEL_KEY[key])}</span>
              <span
                className={cn(
                  'tabular-nums',
                  active ? 'text-primary-foreground/85' : 'text-muted-foreground',
                )}
              >
                {counts[key]}
              </span>
            </button>
          );
        })}
      </div>

      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground tabular-nums" data-testid="sign-tpl-filter-count">
          {t('resultCount', { visible: String(visibleCount), total: String(totalCount) })}
        </span>
        <div className="flex items-center gap-1.5">
          <Label htmlFor={sortId} className="sr-only">
            {t('sortLabel')}
          </Label>
          <NativeSelect
            id={sortId}
            value={sort}
            onChange={(e) => handleSortChange(e.target.value as TemplateSortMode)}
            className="min-h-11 w-auto py-1 text-xs sm:min-h-8"
            data-testid="sign-tpl-sort-select"
          >
            {TEMPLATE_SORT_MODES.map((mode) => (
              <NativeSelectOption key={mode} value={mode}>
                {t(SORT_LABEL_KEY[mode])}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>

      {quickMatch && query.trim().length > 0 ? (
        <button
          type="button"
          onClick={() => onSelectQuickMatch(quickMatch.template.id)}
          className="flex min-h-11 w-full items-center gap-1.5 rounded-md border border-primary/25 bg-primary/5 px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 sm:min-h-8"
          data-testid="sign-tpl-vy-quick-match"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="size-3.5 shrink-0 text-primary"
            aria-hidden="true"
          >
            <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
          </svg>
          <span className="min-w-0 flex-1 truncate">
            {t('quickMatchChip', { name: resolvedCoworkerName, title: quickMatch.template.title })}
          </span>
        </button>
      ) : null}

      {totalCount > 0 && visibleCount === 0 && hasActiveFilter ? (
        <div
          className="rounded-lg border border-dashed border-border bg-muted/20 px-3 py-4 text-center"
          data-testid="sign-tpl-filter-empty"
        >
          <p className="text-xs font-medium text-foreground">{t('emptyTitle')}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleReset}
            className="mt-2 min-h-11 sm:min-h-8"
            data-testid="sign-tpl-filter-reset-btn"
          >
            {t('resetButton')}
          </Button>
        </div>
      ) : null}

      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="sign-tpl-filter-live-region"
      >
        {announcement}
      </div>
    </div>
  );
}
