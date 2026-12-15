// SPDX-License-Identifier: AGPL-3.0-only
// Unified Filters popover (Priority, Project, Tags, Smart Filters) and active-filter chips for My Work (#9018).
import { useTranslations } from 'use-intl';
import {
  TODO_PRIORITIES,
  type TodoFilterSummary,
  type TodoPriority,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import type { MyWorkProjectOption } from '../../lib/my-work.ts';
import { BUILTIN_SMART_FILTERS } from '../../lib/my-work-smart-filters.ts';
import { MyWorkSmartFiltersStrip, type ActiveSmartFilter } from './my-work-smart-filters.tsx';

export interface MyWorkFiltersPopoverProps {
  priorityFilter: TodoPriority | null;
  onPriorityFilterChange: (priority: TodoPriority | null) => void;
  showProjectFilter: boolean;
  projectOptions: readonly MyWorkProjectOption[];
  effectiveProjectFilter: string;
  onProjectFilterChange: (projectId: string) => void;
  tagChips: ReadonlyArray<{ tag: string; count: number }>;
  tagFilter: string;
  onToggleTagFilter: (tag: string) => void;
  onClearTagFilter: () => void;
  showSmartFilters?: boolean | undefined;
  savedSmartFilters?: readonly TodoFilterSummary[] | undefined;
  activeSmartFilter?: ActiveSmartFilter | undefined;
  onSelectSmartFilter?: ((next: ActiveSmartFilter) => void) | undefined;
  writer?: boolean | undefined;
  smartFilterPending?: boolean | undefined;
  onOpenCreateSmartFilter?: (() => void) | undefined;
  onOpenEditSmartFilter?: ((filter: TodoFilterSummary) => void) | undefined;
  onTogglePinSmartFilter?: ((filter: TodoFilterSummary) => void) | undefined;
  onClearFilters: () => void;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
}

export function countActiveMyWorkFilters({
  priorityFilter,
  effectiveProjectFilter,
  tagFilter,
  activeSmartFilter,
}: {
  priorityFilter: TodoPriority | null;
  effectiveProjectFilter: string;
  tagFilter: string;
  activeSmartFilter?: ActiveSmartFilter | undefined;
}): number {
  let count = 0;
  if (priorityFilter !== null) count += 1;
  if (effectiveProjectFilter !== '') count += 1;
  if (tagFilter !== '') count += 1;
  if (activeSmartFilter) count += 1;
  return count;
}

export function MyWorkFiltersPanel({
  priorityFilter,
  onPriorityFilterChange,
  showProjectFilter,
  projectOptions,
  effectiveProjectFilter,
  onProjectFilterChange,
  tagChips,
  tagFilter,
  onToggleTagFilter,
  onClearTagFilter,
  showSmartFilters = false,
  savedSmartFilters = [],
  activeSmartFilter = null,
  onSelectSmartFilter,
  writer = false,
  smartFilterPending = false,
  onOpenCreateSmartFilter,
  onOpenEditSmartFilter,
  onTogglePinSmartFilter,
  onClearFilters,
  headingAsPopoverTitle = false,
}: Omit<MyWorkFiltersPopoverProps, 'open' | 'onOpenChange'> & {
  headingAsPopoverTitle?: boolean | undefined;
}) {
  const t = useTranslations('myWork');
  const activeCount = countActiveMyWorkFilters({
    priorityFilter,
    effectiveProjectFilter,
    tagFilter,
    activeSmartFilter,
  });

  return (
    <div className="space-y-3" data-testid="my-work-filters-panel">
      <div className="flex items-center justify-between gap-2">
        {headingAsPopoverTitle ? (
          <PopoverTitle className="text-xs font-semibold">{t('filters.title')}</PopoverTitle>
        ) : (
          <h2 className="text-xs font-semibold text-foreground">{t('filters.title')}</h2>
        )}
        {activeCount > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={onClearFilters}
            data-testid="my-work-filters-panel-clear"
            className="h-auto px-2 text-xs text-muted-foreground hover:text-foreground max-md:min-h-11"
          >
            {t('clearFilters')}
          </Button>
        )}
      </div>

      <div className="space-y-2.5 border-t border-border pt-2.5">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="my-work-priority-filter" className="shrink-0 text-xs text-muted-foreground">
            {t('priorityFilter')}
          </Label>
          <NativeSelect
            id="my-work-priority-filter"
            aria-label={t('priorityFilter')}
            data-testid="my-work-priority-filter"
            value={priorityFilter === null ? '' : String(priorityFilter)}
            onChange={(e) => onPriorityFilterChange(e.target.value ? (Number(e.target.value) as TodoPriority) : null)}
            className="w-40 text-xs [&>select]:max-md:min-h-11 md:[&>select]:min-h-8"
          >
            <NativeSelectOption value="">{t('allPriorities')}</NativeSelectOption>
            {TODO_PRIORITIES.map((p) => (
              <NativeSelectOption key={p} value={String(p)}>
                {t(`priorities.p${p}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        {showProjectFilter && projectOptions.length > 0 && (
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="my-work-project-filter" className="shrink-0 text-xs text-muted-foreground">
              {t('projectFilter')}
            </Label>
            <NativeSelect
              id="my-work-project-filter"
              aria-label={t('projectFilter')}
              data-testid="my-work-project-filter"
              value={effectiveProjectFilter}
              onChange={(e) => onProjectFilterChange(e.target.value)}
              className="w-40 text-xs [&>select]:max-md:min-h-11 md:[&>select]:min-h-8"
            >
              <NativeSelectOption value="">{t('allProjects')}</NativeSelectOption>
              {projectOptions.map((project) => (
                <NativeSelectOption key={project.id} value={project.id}>
                  {project.name}
                </NativeSelectOption>
              ))}
              <NativeSelectOption value="none">{t('noProject')}</NativeSelectOption>
            </NativeSelect>
          </div>
        )}
      </div>

      {tagChips.length > 0 && (
        <div className="space-y-1.5 border-t border-border pt-2.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-muted-foreground">{t('filters.tagsHeading')}</p>
            {tagFilter && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={onClearTagFilter}
                className="h-auto px-1.5 py-0.5 text-xs text-muted-foreground max-md:min-h-11"
              >
                {t('clearTagFilter', { tag: tagFilter })}
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5" data-testid="my-work-tag-bar">
            {tagChips.map(({ tag, count }) => (
              <Button
                key={tag}
                type="button"
                size="xs"
                variant={tagFilter === tag ? 'secondary' : 'outline'}
                data-testid={`tag-filter-${tag}`}
                aria-pressed={tagFilter === tag}
                onClick={() => onToggleTagFilter(tag)}
                className="h-auto rounded-full px-2.5 py-0.5 text-xs max-md:min-h-11"
              >
                #{tag} ({count})
              </Button>
            ))}
          </div>
        </div>
      )}

      {showSmartFilters && onSelectSmartFilter && (
        <div className="space-y-1.5 border-t border-border pt-2.5">
          <p className="text-xs font-medium text-muted-foreground">{t('filters.smartHeading')}</p>
          <MyWorkSmartFiltersStrip
            embedded
            savedFilters={savedSmartFilters}
            activeFilter={activeSmartFilter}
            onSelectFilter={onSelectSmartFilter}
            writer={writer}
            pending={smartFilterPending}
            onOpenCreateDialog={onOpenCreateSmartFilter ?? (() => {})}
            onOpenEditDialog={onOpenEditSmartFilter ?? (() => {})}
            onTogglePin={onTogglePinSmartFilter}
          />
        </div>
      )}
    </div>
  );
}

export function MyWorkFiltersPopover({
  open,
  onOpenChange,
  ...panelProps
}: MyWorkFiltersPopoverProps) {
  const t = useTranslations('myWork');
  const activeCount = countActiveMyWorkFilters({
    priorityFilter: panelProps.priorityFilter,
    effectiveProjectFilter: panelProps.effectiveProjectFilter,
    tagFilter: panelProps.tagFilter,
    activeSmartFilter: panelProps.activeSmartFilter,
  });

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant={activeCount > 0 ? 'secondary' : 'outline'}
            data-testid="my-work-filters-trigger"
            className="gap-1.5 max-md:min-h-11"
          />
        }
      >
        <ProjectIcon name="filters" className="size-3.5" />
        <span>
          {activeCount > 0
            ? t('filters.buttonCount', { count: String(activeCount) })
            : t('filters.button')}
        </span>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        data-testid="my-work-filters-popover"
        className="w-80 max-w-[calc(100vw-2rem)] p-3"
      >
        <MyWorkFiltersPanel {...panelProps} headingAsPopoverTitle />
      </PopoverContent>
    </Popover>
  );
}

export interface MyWorkActiveFilterChipsProps {
  priorityFilter: TodoPriority | null;
  onClearPriorityFilter: () => void;
  effectiveProjectFilter: string;
  projectOptions: readonly MyWorkProjectOption[];
  onClearProjectFilter: () => void;
  tagFilter: string;
  onClearTagFilter: () => void;
  activeSmartFilter?: ActiveSmartFilter | undefined;
  savedSmartFilters?: readonly TodoFilterSummary[] | undefined;
  onClearSmartFilter?: (() => void) | undefined;
  hasAnyFilter: boolean;
  onClearFilters: () => void;
}

export function MyWorkActiveFilterChips({
  priorityFilter,
  onClearPriorityFilter,
  effectiveProjectFilter,
  projectOptions,
  onClearProjectFilter,
  tagFilter,
  onClearTagFilter,
  activeSmartFilter = null,
  savedSmartFilters = [],
  onClearSmartFilter,
  hasAnyFilter,
  onClearFilters,
}: MyWorkActiveFilterChipsProps) {
  const t = useTranslations('myWork');
  const tSmart = useTranslations('myWork.smartFilters');

  const chips: Array<{
    id: string;
    testId: string;
    label: string;
    value: string;
    onRemove: () => void;
  }> = [];

  if (priorityFilter !== null) {
    chips.push({
      id: 'priority',
      testId: 'active-filter-chip-priority',
      label: t('filters.priorityChip'),
      value: t(`priorities.p${priorityFilter}`),
      onRemove: onClearPriorityFilter,
    });
  }

  if (effectiveProjectFilter !== '') {
    const projectName =
      effectiveProjectFilter === 'none'
        ? t('noProject')
        : (projectOptions.find((p) => p.id === effectiveProjectFilter)?.name ?? effectiveProjectFilter);
    chips.push({
      id: 'project',
      testId: 'active-filter-chip-project',
      label: t('filters.projectChip'),
      value: projectName,
      onRemove: onClearProjectFilter,
    });
  }

  if (tagFilter !== '') {
    chips.push({
      id: 'tag',
      testId: 'active-filter-chip-tag',
      label: t('filters.tagChip'),
      value: `#${tagFilter}`,
      onRemove: onClearTagFilter,
    });
  }

  if (activeSmartFilter && onClearSmartFilter) {
    let smartValue = '';
    if (activeSmartFilter.kind === 'builtin') {
      const preset = BUILTIN_SMART_FILTERS.find((item) => item.id === activeSmartFilter.id);
      smartValue = preset ? tSmart(preset.labelKey) : activeSmartFilter.id;
    } else {
      const saved = savedSmartFilters.find((item) => item.id === activeSmartFilter.id);
      smartValue = saved ? saved.name : activeSmartFilter.id;
    }
    chips.push({
      id: 'smart',
      testId: 'active-filter-chip-smart',
      label: t('filters.smartChip'),
      value: smartValue,
      onRemove: onClearSmartFilter,
    });
  }

  if (chips.length === 0) return null;

  return (
    <div
      data-testid="my-work-active-filter-chips"
      className="flex flex-wrap items-center gap-1.5 pt-0.5"
    >
      {chips.map((chip) => (
        <span
          key={chip.id}
          data-testid={chip.testId}
          className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/50 py-0.5 pr-1 pl-2 text-xs text-foreground"
        >
          <span className="text-muted-foreground">{chip.label}:</span>
          <span className="max-w-40 truncate font-medium text-foreground">{chip.value}</span>
          <button
            type="button"
            onClick={chip.onRemove}
            data-testid={`${chip.testId}-remove`}
            aria-label={t('filters.removeFilter', { label: `${chip.label}: ${chip.value}` })}
            className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:-my-3 max-md:-mr-1 max-md:min-h-11 max-md:min-w-11"
          >
            <ProjectIcon name="remove" className="size-3" />
          </button>
        </span>
      ))}
      {hasAnyFilter && (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          data-testid="clear-filters-button"
          onClick={onClearFilters}
          className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground max-md:min-h-11"
        >
          {t('clearFilters')}
        </Button>
      )}
    </div>
  );
}
