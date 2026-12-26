// SPDX-License-Identifier: AGPL-3.0-only
// Unified compact Work Items toolbar for Project Detail (Wave 16B Slice 1, #7975).
import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import type { ProjectSavedView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { Input } from '@ludy/ui/components/input';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';

export type ProjectWorkViewMode = 'board' | 'list' | 'table' | 'calendar' | 'timeline';

export interface WorkViewFilterSnapshot<TView extends string = ProjectWorkViewMode, TFilters = unknown> {
  view: TView;
  filters: TFilters;
}

export function resolveSavedViewDeselectState<TView extends string, TFilters>(
  snapshot: WorkViewFilterSnapshot<TView, TFilters> | null,
  currentView: TView,
  emptyFilters: TFilters,
): WorkViewFilterSnapshot<TView, TFilters> {
  if (snapshot !== null) return snapshot;
  return { view: currentView, filters: emptyFilters };
}

export type VyQuickMenuActionId = 'weekly_status' | 'propose_from_source' | 'calendar_schedule';

export function resolveVyQuickMenuActions({
  canEdit,
  hasProposeFromSource,
  hasCalendarSchedule = false,
}: {
  canEdit: boolean;
  hasProposeFromSource: boolean;
  hasCalendarSchedule?: boolean | undefined;
}): VyQuickMenuActionId[] {
  const actions: VyQuickMenuActionId[] = ['weekly_status'];
  if (hasCalendarSchedule) {
    actions.push('calendar_schedule');
  }
  if (canEdit && hasProposeFromSource) {
    actions.push('propose_from_source');
  }
  return actions;
}

export interface ProjectWorkToolbarProps {
  view: ProjectWorkViewMode;
  onViewChange: (next: ProjectWorkViewMode) => void;
  search: string;
  onSearchChange: (next: string) => void;
  savedViews: readonly ProjectSavedView[];
  activeSavedViewId: string | null;
  onSelectSavedView: (view: ProjectSavedView | null) => void;
  filterSlot: ReactNode;
  displaySlot: ReactNode;
  rollupsSlot?: ReactNode | undefined;
  canEdit: boolean;
  onOpenWeeklyStatus: () => void;
  onOpenProposeFromSource?: (() => void) | undefined;
  onToggleCalendarSchedule?: (() => void) | undefined;
  showExportCsv: boolean;
  exportCsvDisabled: boolean;
  onExportCsv: () => void;
  onOpenImport?: (() => void) | undefined;
  searchInputRef?: RefObject<HTMLInputElement | null> | undefined;
  disableBuiltInSearchShortcut?: boolean | undefined;
  onOpenShortcuts?: (() => void) | undefined;
}

export function ProjectWorkToolbar({
  view,
  onViewChange,
  search,
  onSearchChange,
  savedViews,
  activeSavedViewId,
  onSelectSavedView,
  filterSlot,
  displaySlot,
  rollupsSlot,
  canEdit,
  onOpenWeeklyStatus,
  onOpenProposeFromSource,
  onToggleCalendarSchedule,
  showExportCsv,
  exportCsvDisabled,
  onExportCsv,
  onOpenImport,
  searchInputRef: externalSearchInputRef,
  disableBuiltInSearchShortcut = false,
  onOpenShortcuts,
}: ProjectWorkToolbarProps) {
  const t = useTranslations('projects');
  const internalSearchInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = externalSearchInputRef ?? internalSearchInputRef;
  const showInlineSearch =
    view === 'board' || view === 'list' || view === 'table' || view === 'calendar';
  const vyActions = resolveVyQuickMenuActions({
    canEdit,
    hasProposeFromSource: Boolean(onOpenProposeFromSource),
    hasCalendarSchedule: Boolean(onToggleCalendarSchedule),
  });

  useEffect(() => {
    if (!showInlineSearch || disableBuiltInSearchShortcut) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showInlineSearch, disableBuiltInSearchShortcut, searchInputRef]);

  return (
    <div
      data-testid="project-work-toolbar"
      role="toolbar"
      aria-label={t('workToolbar.label')}
      className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-background/95 px-3 py-1.5 md:px-4"
    >
      <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto sm:min-w-48 sm:flex-1">
        {showInlineSearch && (
          <div className="relative min-w-44 flex-1 sm:max-w-64 sm:flex-initial">
            <NavIcon
              name="search"
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              ref={searchInputRef}
              type="search"
              maxLength={100}
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  if (search) onSearchChange('');
                  e.currentTarget.blur();
                }
              }}
              aria-label={t('workToolbar.searchLabel')}
              placeholder={t('workToolbar.searchPlaceholder')}
              data-testid="project-inline-search"
              className="h-11 pr-11 pl-8 text-xs md:h-7 md:pr-8"
            />
            {search.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  onSearchChange('');
                  searchInputRef.current?.focus();
                }}
                aria-label={t('workToolbar.clearSearch')}
                data-testid="project-inline-search-clear"
                className="absolute top-1/2 right-0 inline-flex size-11 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:right-0.5 md:size-6"
              >
                <ProjectIcon name="remove" className="size-3.5" />
              </button>
            ) : (
              <kbd
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 right-2 hidden -translate-y-1/2 rounded border border-border bg-muted/60 px-1.5 font-mono text-xs text-muted-foreground sm:inline-block"
              >
                /
              </kbd>
            )}
          </div>
        )}

        {savedViews.length > 0 && (
          <div
            data-testid="project-quick-saved-views"
            role="group"
            aria-label={t('workToolbar.savedViewsLabel')}
            className="flex min-w-0 max-w-full flex-nowrap items-center gap-1 overflow-x-auto"
          >
            {savedViews.map((saved) => {
              const isActive = activeSavedViewId === saved.id;
              return (
                <button
                  key={saved.id}
                  type="button"
                  aria-pressed={isActive}
                  data-testid={`project-quick-saved-view-${saved.id}`}
                  onClick={() => onSelectSavedView(isActive ? null : saved)}
                  className={cn(
                    'inline-flex min-h-11 shrink-0 items-center gap-1 rounded-md border px-2 text-xs font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7',
                    isActive
                      ? 'border-primary/40 bg-primary/10 text-primary'
                      : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground',
                  )}
                >
                  <span className="max-w-32 truncate">{saved.name}</span>
                  {saved.shared && (
                    <Badge variant="outline" className="h-4.5 px-1 text-xs">
                      {t('softwareMeta.savedViews.sharedBadge')}
                    </Badge>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <Tabs value={view} onValueChange={(next) => onViewChange(next as ProjectWorkViewMode)}>
          <TabsList
            aria-label={t('detail.viewSwitchLabel')}
            className="flex h-auto items-center gap-0.5 p-0.5 group-data-horizontal/tabs:h-auto"
          >
            <Tooltip>
              <TooltipTrigger
                render={
                  <TabsTrigger
                    value="board"
                    data-testid="view-toggle-board"
                    aria-label={t('detail.viewBoard')}
                    className="h-auto min-h-11 max-md:min-w-11 flex-none gap-1 px-2 text-xs md:min-h-7"
                  />
                }
              >
                <ProjectIcon name="board" className="size-3.5" />
                <span className="hidden xl:inline">{t('detail.viewBoard')}</span>
              </TooltipTrigger>
              <TooltipContent>{t('detail.viewBoard')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <TabsTrigger
                    value="list"
                    data-testid="view-toggle-list"
                    aria-label={t('detail.viewList')}
                    className="h-auto min-h-11 max-md:min-w-11 flex-none gap-1 px-2 text-xs md:min-h-7"
                  />
                }
              >
                <ProjectIcon name="list" className="size-3.5" />
                <span className="hidden xl:inline">{t('detail.viewList')}</span>
              </TooltipTrigger>
              <TooltipContent>{t('detail.viewList')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <TabsTrigger
                    value="table"
                    data-testid="view-toggle-table"
                    aria-label={t('detail.viewTable')}
                    className="h-auto min-h-11 max-md:min-w-11 flex-none gap-1 px-2 text-xs md:min-h-7"
                  />
                }
              >
                <ProjectIcon name="table" className="size-3.5" />
                <span className="hidden xl:inline">{t('detail.viewTable')}</span>
              </TooltipTrigger>
              <TooltipContent>{t('detail.viewTable')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <TabsTrigger
                    value="calendar"
                    data-testid="view-toggle-calendar"
                    aria-label={t('detail.viewCalendar')}
                    className="h-auto min-h-11 max-md:min-w-11 flex-none gap-1 px-2 text-xs md:min-h-7"
                  />
                }
              >
                <ProjectIcon name="calendar" className="size-3.5" />
                <span className="hidden xl:inline">{t('detail.viewCalendar')}</span>
              </TooltipTrigger>
              <TooltipContent>{t('detail.viewCalendar')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <TabsTrigger
                    value="timeline"
                    data-testid="view-toggle-timeline"
                    aria-label={t('detail.viewTimeline')}
                    className="h-auto min-h-11 max-md:min-w-11 flex-none gap-1 px-2 text-xs md:min-h-7"
                  />
                }
              >
                <ProjectIcon name="gantt" className="size-3.5" />
                <span className="hidden xl:inline">{t('detail.viewTimeline')}</span>
              </TooltipTrigger>
              <TooltipContent>{t('detail.viewTimeline')}</TooltipContent>
            </Tooltip>
          </TabsList>
        </Tabs>

        {filterSlot}
        {displaySlot}
        {rollupsSlot}

        <DropdownMenu>
          <DropdownMenuTrigger
            data-testid="project-vy-quick-menu"
            aria-label={t('workToolbar.vyMenuAria')}
            render={
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 gap-1 px-2.5 text-xs md:min-h-7"
              />
            }
          >
            <ProjectIcon name="sparkles" className="size-3.5 text-primary" />
            <span>{t('workToolbar.vyLabel')}</span>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64" data-testid="project-vy-quick-menu-content">
            {vyActions.includes('weekly_status') && (
              <DropdownMenuItem
                onClick={onOpenWeeklyStatus}
                data-testid="project-vy-weekly-status-item"
                className="max-md:min-h-11"
              >
                <ProjectIcon name="calendar" />
                <span>{t('workToolbar.vyWeeklyStatus')}</span>
              </DropdownMenuItem>
            )}
            {vyActions.includes('calendar_schedule') && onToggleCalendarSchedule && (
              <DropdownMenuItem
                onClick={onToggleCalendarSchedule}
                data-testid="project-vy-schedule-item"
                className="max-md:min-h-11"
              >
                <ProjectIcon name="sparkles" />
                <span>{t('workToolbar.vySchedule')}</span>
              </DropdownMenuItem>
            )}
            {vyActions.includes('propose_from_source') && onOpenProposeFromSource && (
              <DropdownMenuItem
                onClick={onOpenProposeFromSource}
                data-testid="project-vy-propose-source-item"
                className="max-md:min-h-11"
              >
                <ProjectIcon name="bot" />
                <span>{t('workToolbar.vyProposeFromSource')}</span>
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>

        {onOpenShortcuts && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onOpenShortcuts}
                  aria-label={t('workToolbar.shortcutsAria')}
                  data-testid="project-shortcuts-button"
                  className="min-h-11 min-w-11 px-2 font-mono text-xs md:min-h-7 md:min-w-7"
                />
              }
            >
              ?
            </TooltipTrigger>
            <TooltipContent>{t('workToolbar.shortcutsAria')}</TooltipContent>
          </Tooltip>
        )}

        {canEdit && onOpenImport && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onOpenImport}
                  aria-label={t('import.toolbarButton')}
                  data-testid="project-import-tasks-button"
                  className="min-h-11 gap-1.5 px-2.5 text-xs md:min-h-7"
                />
              }
            >
              <ProjectIcon name="upload" className="size-3.5" aria-hidden="true" />
              <span className="hidden xl:inline">{t('import.toolbarButton')}</span>
            </TooltipTrigger>
            <TooltipContent>{t('import.toolbarButton')}</TooltipContent>
          </Tooltip>
        )}

        {showExportCsv && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={exportCsvDisabled}
                  onClick={onExportCsv}
                  aria-label={t('customFields.exportCsvBtn')}
                  data-testid="project-export-csv-button"
                  className="min-h-11 gap-1.5 px-2.5 text-xs md:min-h-7"
                />
              }
            >
              <ProjectIcon name="download" className="size-3.5" aria-hidden="true" />
              <span className="hidden xl:inline">{t('customFields.exportCsvBtn')}</span>
            </TooltipTrigger>
            <TooltipContent>{t('customFields.exportCsvBtn')}</TooltipContent>
          </Tooltip>
        )}
      </div>
    </div>
  );
}
