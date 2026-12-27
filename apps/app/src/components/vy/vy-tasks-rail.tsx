// SPDX-License-Identifier: AGPL-3.0-only
// Upgraded Claude-Duet-style right-hand Tasks rail for /$slug/vy (#10889).
// Segmented filter tabs + collapsible grouped sections with live counts, read-only coworker attribution,
// metadata (money/due), and >= 44px phone touch targets.
import { useId, useState, type KeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import { useTranslations } from 'use-intl';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import {
  VY_RAIL_FILTERS,
  groupVyRailItems,
  normalizeRailFilter,
  taskItemsToVyRailItems,
  type VyRailFilter,
  type VyRailItem,
  type VyRailSection,
} from '../../lib/vy-today.ts';

export type TaskStatus = 'all' | 'needsInput' | 'inProgress' | 'readyForReview' | 'suggested' | 'tracking';

export interface TaskItem {
  id: string;
  title: string;
  status: TaskStatus;
  timestamp: string;
  sourceRecords: { id: string; name: string; type: string }[];
  planSteps: string[];
  // An in-app path the task opens instead of the task detail (Ly's HR watches, #9729).
  href?: string;
  // The coworker who prepared the item, shown under its title (read-only attribution).
  owner?: string;
}

export interface VyTasksRailProps {
  filter: VyRailFilter | TaskStatus;
  onFilterChange: (filter: VyRailFilter) => void;
  /** Unified Duet rail items (preferred). */
  items?: readonly VyRailItem[];
  /** Legacy task list prop kept for standalone unit tests. */
  tasks?: readonly TaskItem[];
  isPending?: boolean | undefined;
  onSelectItem?: (item: VyRailItem) => void;
  onSelectTask?: (task: TaskItem) => void;
  className?: string | undefined;
  onClose?: (() => void) | undefined;
  closeLabel?: string | undefined;
}

const SECTION_DOT_CLASS: Record<VyRailSection, string> = {
  important: 'bg-destructive',
  inProgress: 'bg-primary',
  suggested: 'bg-proposal',
  tracking: 'bg-muted-foreground/60',
};

export function VyTasksRail({
  filter,
  onFilterChange,
  items,
  tasks,
  isPending = false,
  onSelectItem,
  onSelectTask,
  className,
  onClose,
  closeLabel,
}: VyTasksRailProps) {
  const t = useTranslations('vyWorkspace.tasksRail');
  const tc = useTranslations('common');
  const idBase = useId();
  const [collapsedSections, setCollapsedSections] = useState<Partial<Record<VyRailSection, boolean>>>({});

  const activeFilter = normalizeRailFilter(filter);
  const railItems = items ?? taskItemsToVyRailItems(tasks ?? []);
  const groups = groupVyRailItems(railItems, activeFilter);

  const toggleSection = (section: VyRailSection) => {
    setCollapsedSections((prev) => ({ ...prev, [section]: !prev[section] }));
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = index;
    if (event.key === 'ArrowRight') {
      nextIndex = (index + 1) % VY_RAIL_FILTERS.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (index - 1 + VY_RAIL_FILTERS.length) % VY_RAIL_FILTERS.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = VY_RAIL_FILTERS.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    const nextFilter = VY_RAIL_FILTERS[nextIndex];
    if (!nextFilter) return;
    onFilterChange(nextFilter);
    const parent = event.currentTarget.parentElement;
    const buttons = parent?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons?.[nextIndex]?.focus();
  };

  const handleActivateItem = (item: VyRailItem) => {
    const run = () => {
      if (onSelectItem) {
        onSelectItem(item);
      } else if (onSelectTask && item.task) {
        onSelectTask(item.task);
      }
    };
    if (
      typeof window !== 'undefined' &&
      typeof document !== 'undefined' &&
      'startViewTransition' in document &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      document.startViewTransition(() => {
        flushSync(run);
      });
    } else {
      run();
    }
  };

  return (
    <aside
      aria-label={t('title')}
      data-testid="vy-tasks-rail"
      className={cn(
        'flex max-h-[40vh] w-full shrink-0 flex-col border-t border-border bg-muted/20 lg:h-full lg:max-h-none lg:w-[22rem] lg:border-t-0 lg:border-l',
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-sm font-semibold text-foreground">{t('title')}</h2>
          {!isPending && railItems.length > 0 ? (
            <span
              data-testid="vy-rail-count"
              className="min-w-6 text-right font-mono text-xs text-muted-foreground tabular-nums"
            >
              {railItems.length}
            </span>
          ) : (
            <span aria-hidden="true" className="inline-block h-4 min-w-6" />
          )}
        </div>
        {onClose ? (
          <button
            type="button"
            onClick={onClose}
            aria-label={closeLabel ?? tc('close')}
            data-testid="vy-right-panel-collapse"
            className={cn(
              'inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-w-11',
              PHONE_TARGET,
            )}
          >
            <NavIcon name="close" className="size-4" />
          </button>
        ) : null}
      </div>

      {/* Segmented filter tabs (Claude Duet style) */}
      <div className="border-b border-border px-3 py-2">
        <div
          role="tablist"
          aria-label={t('filterLabel')}
          data-testid="vy-rail-filter-tabs"
          className="flex flex-wrap items-center gap-1 rounded-lg bg-muted/60 p-1"
        >
          {VY_RAIL_FILTERS.map((tab, index) => {
            const selected = activeFilter === tab;
            return (
              <button
                key={tab}
                type="button"
                role="tab"
                id={`${idBase}-tab-${tab}`}
                aria-selected={selected}
                aria-controls={`${idBase}-panel`}
                tabIndex={selected ? 0 : -1}
                data-testid={`vy-rail-tab-${tab}`}
                onClick={() => onFilterChange(tab)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                className={cn(
                  'inline-flex flex-auto items-center justify-center whitespace-nowrap rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-w-11',
                  PHONE_TARGET,
                  selected
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <span>{t(`tabs.${tab}`)}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div
        id={`${idBase}-panel`}
        role="tabpanel"
        aria-labelledby={`${idBase}-tab-${activeFilter}`}
        className="app-shell-scroll flex-1 overflow-y-auto"
      >
        {isPending ? (
          <div aria-busy="true" data-testid="vy-rail-skeleton" className="divide-y divide-border/60">
            <span className="sr-only">{tc('loading')}</span>
            {[0, 1, 2].map((i) => (
              <div key={i} className="space-y-2 px-4 py-3">
                <Skeleton className="h-4 w-4/5" />
                <Skeleton className="h-3 w-1/2" />
              </div>
            ))}
          </div>
        ) : groups.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground" data-testid="vy-rail-empty">
            {t('empty')}
          </div>
        ) : (
          <div className="divide-y divide-border/80">
            {groups.map((group) => {
              const isCollapsed = collapsedSections[group.section] === true;
              const listId = `${idBase}-section-${group.section}`;
              return (
                <section key={group.section} data-testid={`vy-rail-section-${group.section}`}>
                  <h3>
                    <button
                      type="button"
                      aria-expanded={!isCollapsed}
                      aria-controls={listId}
                      onClick={() => toggleSection(group.section)}
                      className={cn(
                        'flex w-full items-center justify-between gap-2 bg-muted/30 px-4 py-2 text-left text-xs font-semibold text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none',
                        PHONE_TARGET,
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <span
                          aria-hidden="true"
                          className={cn('size-2 shrink-0 rounded-full', SECTION_DOT_CLASS[group.section])}
                        />
                        <span className="truncate">{t(`sections.${group.section}`)}</span>
                        <span className="font-mono font-normal tabular-nums text-subtle-foreground">
                          · {group.items.length}
                        </span>
                      </span>
                      <NavIcon
                        name="expand"
                        className={cn(
                          'size-3.5 shrink-0 transition-transform motion-reduce:transition-none',
                          !isCollapsed && 'rotate-180',
                        )}
                      />
                    </button>
                  </h3>
                  <ul id={listId} hidden={isCollapsed} className="divide-y divide-border/60">
                    {group.items.map((item) => {
                      const testId =
                        item.source === 'hrWatch'
                          ? 'vy-rail-hr-watch'
                          : item.source === 'today'
                            ? 'vy-rail-today-item'
                            : 'vy-rail-task';
                      const dotClass =
                        item.severity === 'block'
                          ? 'bg-destructive'
                          : item.severity === 'warn'
                            ? 'bg-warning'
                            : SECTION_DOT_CLASS[item.section];
                      return (
                        <li key={item.id}>
                          <button
                            type="button"
                            onClick={() => handleActivateItem(item)}
                            data-testid={testId}
                            className={cn(
                              'group flex min-h-11 w-full flex-col gap-1 px-4 py-2.5 text-left transition-colors motion-reduce:transition-none hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none',
                              PHONE_TARGET,
                            )}
                          >
                            <div className="flex w-full items-start gap-2">
                              <span
                                aria-hidden="true"
                                className={cn('mt-1.5 size-1.5 shrink-0 rounded-full', dotClass)}
                              />
                              <span className="min-w-0 flex-1 text-sm font-medium text-foreground transition-colors motion-reduce:transition-none group-hover:text-primary">
                                {item.title}
                              </span>
                              {item.count !== undefined && item.count > 1 && (
                                <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground tabular-nums">
                                  {item.count}
                                </span>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-3.5 text-xs text-muted-foreground">
                              {item.owner ? (
                                <span data-testid="vy-rail-task-owner">
                                  {t('preparedBy', { name: item.owner })}
                                </span>
                              ) : null}
                              {item.amountLabel ? (
                                <span className="font-mono tabular-nums text-foreground">
                                  {item.amountLabel}
                                </span>
                              ) : null}
                              <span className="tabular-nums">{item.timestamp}</span>
                            </div>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
}
