// SPDX-License-Identifier: AGPL-3.0-only
// Compact 2-row Todoist-style chrome and unified workbar for /o/$slug/my-work (Wave 16C Slice 1, #8046).
import { useRef, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import {
  TODO_PRIORITIES,
  addTodoLocalDays,
  type TodoListColor,
  type TodoListSummary,
  type TodoListView,
  type TodoPriority,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import type { MyWorkCalendarMode, MyWorkProjectOption, UpcomingHorizon } from '../../lib/my-work.ts';
import {
  DEFAULT_MY_WORK_DISPLAY_PREFS,
  type MyWorkDisplayPrefs,
  type MyWorkSortBy,
} from '../../lib/my-work-display-prefs.ts';
import type { MyWorkLayoutMode } from '../../lib/my-work-prefs.ts';
import { MyWorkVyPlannerTrigger } from '../my-work-vy-planner.tsx';
import { MyWorkDisplayPopover } from './my-work-display-popover.tsx';

export type MyWorkTab = TodoListView | 'upcoming' | 'calendar';

export const MY_WORK_LIST_COLOR_DOT: Record<TodoListColor, string> = {
  slate: 'bg-muted-foreground',
  blue: 'bg-label-blue',
  emerald: 'bg-label-green',
  amber: 'bg-label-yellow',
  rose: 'bg-label-red',
  violet: 'bg-label-purple',
};

export interface MyWorkToolbarProps {
  slug: string;
  today: string;
  view: MyWorkTab;
  onViewChange: (next: MyWorkTab) => void;
  layoutMode: MyWorkLayoutMode;
  onLayoutModeChange: (next: MyWorkLayoutMode) => void;
  splitCalendarOpen: boolean;
  onToggleSplitCalendar: () => void;
  displayPrefs?: MyWorkDisplayPrefs | undefined;
  onDisplayPrefsChange?: ((next: MyWorkDisplayPrefs) => void) | undefined;
  onResetDisplayPrefs?: (() => void) | undefined;
  displayOpen?: boolean | undefined;
  onDisplayOpenChange?: ((open: boolean) => void) | undefined;
  onOpenShortcuts?: (() => void) | undefined;
  focusActive?: boolean | undefined;
  focusCountdown?: string | undefined;
  onStartFocus?: (() => void) | undefined;
  vyOpen: boolean;
  onToggleVy: () => void;
  vyTriggerRef?: RefObject<HTMLButtonElement | null> | undefined;
  onOpenShutdown?: (() => void) | undefined;
  writer: boolean;
  onOpenFeedDialog: () => void;
  onOpenImportDialog: () => void;
  visibleCount: number;
  activeList: TodoListSummary | undefined;
  effectiveListFilter: 'all' | 'inbox' | string;
  onSelectListFilter: (listId: 'all' | 'inbox' | string) => void;
  personalLists: readonly TodoListSummary[];
  inboxCount: number | undefined;
  onCreateList: () => void;
  onEditList: (list: TodoListSummary) => void;
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  searchInputRef?: RefObject<HTMLInputElement | null> | undefined;
  calendarMode: MyWorkCalendarMode;
  onCalendarModeChange: (mode: MyWorkCalendarMode) => void;
  calendarAnchor: string;
  onCalendarAnchorChange: (nextAnchor: string) => void;
  horizon: UpcomingHorizon;
  onHorizonChange: (horizon: UpcomingHorizon) => void;
  priorityFilter: TodoPriority | null;
  onPriorityFilterChange: (priority: TodoPriority | null) => void;
  sortMode: MyWorkSortBy;
  onSortModeChange: (sort: MyWorkSortBy) => void;
  projectsActive: boolean;
  projectOptions: readonly MyWorkProjectOption[];
  effectiveProjectFilter: string;
  onProjectFilterChange: (projectId: string) => void;
  hasFilters: boolean;
  onClearFilters: () => void;
  tagChips: ReadonlyArray<{ tag: string; count: number }>;
  tagFilter: string;
  onToggleTagFilter: (tag: string) => void;
  onClearTagFilter: () => void;
}

export function MyWorkToolbar({
  slug,
  today,
  view,
  onViewChange,
  layoutMode,
  onLayoutModeChange,
  splitCalendarOpen,
  onToggleSplitCalendar,
  displayPrefs = DEFAULT_MY_WORK_DISPLAY_PREFS,
  onDisplayPrefsChange,
  onResetDisplayPrefs,
  displayOpen,
  onDisplayOpenChange,
  onOpenShortcuts,
  focusActive = false,
  focusCountdown,
  onStartFocus,
  vyOpen,
  onToggleVy,
  vyTriggerRef,
  onOpenShutdown,
  writer,
  onOpenFeedDialog,
  onOpenImportDialog,
  visibleCount,
  activeList,
  effectiveListFilter,
  onSelectListFilter,
  personalLists,
  inboxCount,
  onCreateList,
  onEditList,
  searchQuery,
  onSearchQueryChange,
  searchInputRef,
  calendarMode,
  onCalendarModeChange,
  calendarAnchor,
  onCalendarAnchorChange,
  horizon,
  onHorizonChange,
  priorityFilter,
  onPriorityFilterChange,
  sortMode,
  onSortModeChange,
  projectsActive,
  projectOptions,
  effectiveProjectFilter,
  onProjectFilterChange,
  hasFilters,
  onClearFilters,
  tagChips,
  tagFilter,
  onToggleTagFilter,
  onClearTagFilter,
}: MyWorkToolbarProps) {
  const t = useTranslations('myWork');
  const fallbackVyTriggerRef = useRef<HTMLButtonElement>(null);
  const needsWork = view === 'open' || view === 'upcoming' || view === 'calendar';

  return (
    <div className="space-y-2.5">
      <header
        data-testid="my-work-header"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <div className="flex min-w-0 items-center gap-2">
            {activeList && (
              <span
                className={cn('size-2.5 shrink-0 rounded-full', MY_WORK_LIST_COLOR_DOT[activeList.color ?? 'slate'])}
                aria-hidden="true"
              />
            )}
            <h1 className="truncate text-lg font-semibold tracking-tight text-foreground">
              {activeList ? activeList.name : t('title')}
            </h1>
            <Badge variant="secondary" data-testid="my-work-header-count" className="tabular-nums">
              {visibleCount}
            </Badge>
          </div>
          <div
            role="group"
            aria-label={t('layout.label')}
            className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5"
            data-testid="my-work-layout-toggle"
          >
            <Button
              type="button"
              size="xs"
              variant={layoutMode === 'table' ? 'secondary' : 'ghost'}
              aria-pressed={layoutMode === 'table'}
              data-testid="my-work-layout-table"
              onClick={() => onLayoutModeChange('table')}
              className="gap-1 max-md:min-h-11"
            >
              <ProjectIcon name="board" className="size-3.5" />
              {t('layout.table')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={layoutMode === 'list' ? 'secondary' : 'ghost'}
              aria-pressed={layoutMode === 'list'}
              data-testid="my-work-layout-list"
              onClick={() => onLayoutModeChange('list')}
              className="gap-1 max-md:min-h-11"
            >
              <ProjectIcon name="list" className="size-3.5" />
              {t('layout.list')}
            </Button>
          </div>
          <Button
            type="button"
            size="xs"
            variant={splitCalendarOpen ? 'secondary' : 'outline'}
            aria-pressed={splitCalendarOpen}
            data-testid="my-work-split-calendar-toggle"
            onClick={onToggleSplitCalendar}
            className="gap-1.5 max-md:min-h-11"
          >
            <ProjectIcon name="calendar" className="size-3.5" />
            {t('layout.splitCalendar')}
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {onStartFocus && (
            <Button
              type="button"
              size="xs"
              variant={focusActive ? 'secondary' : 'outline'}
              aria-haspopup={focusActive ? 'dialog' : undefined}
              data-testid="my-work-toolbar-focus-btn"
              onClick={onStartFocus}
              className="gap-1.5 tabular-nums max-md:min-h-11"
            >
              <ProjectIcon name="clock" className="size-3.5" />
              <span>{t('focus.toolbarButton')}</span>
              {focusActive && focusCountdown && (
                <span className="font-mono font-medium">{focusCountdown}</span>
              )}
            </Button>
          )}
          <MyWorkDisplayPopover
            prefs={displayPrefs}
            onPrefsChange={onDisplayPrefsChange ?? (() => {})}
            onReset={onResetDisplayPrefs ?? (() => {})}
            layoutMode={layoutMode}
            onLayoutModeChange={onLayoutModeChange}
            splitCalendarOpen={splitCalendarOpen}
            onSplitCalendarChange={(open) => {
              if (open !== splitCalendarOpen) onToggleSplitCalendar();
            }}
            open={displayOpen}
            onOpenChange={onDisplayOpenChange}
          />
          {onOpenShortcuts && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="my-work-shortcuts-button"
              aria-label={t('shortcutsDialog.openButton')}
              onClick={onOpenShortcuts}
              className="font-mono text-xs text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11"
            >
              <span aria-hidden="true">?</span>
            </Button>
          )}
          <MyWorkVyPlannerTrigger
            slug={slug}
            open={vyOpen}
            onToggle={onToggleVy}
            buttonRef={vyTriggerRef ?? fallbackVyTriggerRef}
          />
          {writer && onOpenShutdown && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="my-work-shutdown-btn"
              className="gap-1.5 max-md:min-h-11"
              onClick={onOpenShutdown}
            >
              <ProjectIcon name="checklist" className="size-3.5" />
              <span>{t('shutdown.button')}</span>
            </Button>
          )}
          {writer && (
            <>
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="my-work-ics-feed-btn"
                className="max-md:min-h-11"
                onClick={onOpenFeedDialog}
              >
                {t('feed.button')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="my-work-import-csv-btn"
                className="max-md:min-h-11"
                onClick={onOpenImportDialog}
              >
                {t('import.button')}
              </Button>
            </>
          )}
        </div>
      </header>

      <div className="space-y-2" data-testid="my-work-workbar">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Tabs
            value={view}
            onValueChange={(value) => onViewChange(value as MyWorkTab)}
          >
            <TabsList className="h-auto max-w-full flex-wrap justify-start">
              <TabsTrigger value="open" data-testid="my-work-tab-open" className="max-md:min-h-11">
                {t('viewOpen')}
              </TabsTrigger>
              <TabsTrigger value="upcoming" data-testid="my-work-tab-upcoming" className="max-md:min-h-11">
                {t('viewUpcoming')}
              </TabsTrigger>
              <TabsTrigger value="calendar" data-testid="my-work-tab-calendar" className="max-md:min-h-11">
                {t('viewCalendar')}
              </TabsTrigger>
              <TabsTrigger value="done" data-testid="my-work-tab-done" className="max-md:min-h-11">
                {t('viewDone')}
              </TabsTrigger>
              <TabsTrigger value="trash" data-testid="my-work-tab-trash" className="max-md:min-h-11">
                {t('viewTrash')}
              </TabsTrigger>
            </TabsList>
          </Tabs>

          <div className="flex flex-wrap items-center gap-1.5">
            <div className="relative flex items-center">
              <svg
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.5}
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground"
              >
                <circle cx="7" cy="7" r="4.5" />
                <path d="M10.5 10.5L14 14" strokeLinecap="round" />
              </svg>
              <Input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => onSearchQueryChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && searchQuery) {
                    e.preventDefault();
                    onSearchQueryChange('');
                  }
                }}
                placeholder={t('search.placeholder')}
                aria-label={t('search.label')}
                data-testid="my-work-search-input"
                className="h-9 w-48 pr-7 pl-8 text-xs max-md:min-h-11 max-md:pr-11 sm:h-8 sm:w-52"
              />
              {searchQuery && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t('search.clear')}
                  data-testid="my-work-search-clear"
                  onClick={() => onSearchQueryChange('')}
                  className="absolute right-1 size-6 text-muted-foreground hover:text-foreground max-md:right-0 max-md:min-h-11 max-md:min-w-11"
                >
                  <ProjectIcon name="remove" className="size-3" />
                </Button>
              )}
            </div>

            {view === 'calendar' && (
              <div className="flex flex-wrap items-center gap-1.5" data-testid="calendar-controls">
                <div role="group" aria-label={t('viewCalendar')} className="inline-flex items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant={calendarMode === 'day' ? 'secondary' : 'outline'}
                    aria-pressed={calendarMode === 'day'}
                    onClick={() => onCalendarModeChange('day')}
                    data-testid="calendar-mode-day"
                    className="max-md:min-h-11"
                  >
                    {t('calendar.dayMode')}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant={calendarMode === 'week' ? 'secondary' : 'outline'}
                    aria-pressed={calendarMode === 'week'}
                    onClick={() => onCalendarModeChange('week')}
                    data-testid="calendar-mode-week"
                    className="max-md:min-h-11"
                  >
                    {t('calendar.weekMode')}
                  </Button>
                </div>
                <div className="inline-flex items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => onCalendarAnchorChange(addTodoLocalDays(calendarAnchor, calendarMode === 'day' ? -1 : -7))}
                    data-testid="calendar-prev"
                    className="max-md:min-h-11"
                  >
                    {t('calendar.prev')}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => onCalendarAnchorChange(today)}
                    data-testid="calendar-today"
                    className="max-md:min-h-11"
                  >
                    {t('calendar.today')}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => onCalendarAnchorChange(addTodoLocalDays(calendarAnchor, calendarMode === 'day' ? 1 : 7))}
                    data-testid="calendar-next"
                    className="max-md:min-h-11"
                  >
                    {t('calendar.next')}
                  </Button>
                </div>
                {writer && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={onOpenFeedDialog}
                    data-testid="calendar-ics-feed-btn"
                    className="max-md:min-h-11"
                  >
                    {t('feed.shortButton')}
                  </Button>
                )}
              </div>
            )}

            {view === 'upcoming' && (
              <div role="group" aria-label={t('upcoming.rangeLabel')} className="inline-flex items-center gap-1" data-testid="upcoming-range-toggle">
                <Button
                  type="button"
                  size="xs"
                  variant={horizon === 7 ? 'secondary' : 'outline'}
                  aria-pressed={horizon === 7}
                  onClick={() => onHorizonChange(7)}
                  data-testid="upcoming-range-7"
                  className="max-md:min-h-11"
                >
                  {t('upcoming.days7')}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={horizon === 30 ? 'secondary' : 'outline'}
                  aria-pressed={horizon === 30}
                  onClick={() => onHorizonChange(30)}
                  data-testid="upcoming-range-30"
                  className="max-md:min-h-11"
                >
                  {t('upcoming.days30')}
                </Button>
              </div>
            )}

            <Label htmlFor="my-work-priority-filter" className="sr-only">
              {t('priorityFilter')}
            </Label>
            <NativeSelect
              id="my-work-priority-filter"
              aria-label={t('priorityFilter')}
              data-testid="my-work-priority-filter"
              value={priorityFilter === null ? '' : String(priorityFilter)}
              onChange={(e) => onPriorityFilterChange(e.target.value ? (Number(e.target.value) as TodoPriority) : null)}
              className="h-9 w-32 text-xs max-md:min-h-11 sm:h-8"
            >
              <NativeSelectOption value="">{t('allPriorities')}</NativeSelectOption>
              {TODO_PRIORITIES.map((p) => (
                <NativeSelectOption key={p} value={String(p)}>
                  {t(`priorities.p${p}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>

            {view === 'open' && (
              <>
                <Label htmlFor="my-work-sort" className="sr-only">
                  {t('sortLabel')}
                </Label>
                <NativeSelect
                  id="my-work-sort"
                  aria-label={t('sortLabel')}
                  data-testid="my-work-sort"
                  value={sortMode}
                  onChange={(e) => onSortModeChange(e.target.value as MyWorkSortBy)}
                  className="h-9 w-36 text-xs max-md:min-h-11 sm:h-8"
                >
                  <NativeSelectOption value="manual">{t('sortManual')}</NativeSelectOption>
                  <NativeSelectOption value="priority">{t('sortPriority')}</NativeSelectOption>
                  <NativeSelectOption value="due_date">{t('display.sortByOptions.due_date')}</NativeSelectOption>
                  <NativeSelectOption value="deadline">{t('display.sortByOptions.deadline')}</NativeSelectOption>
                  <NativeSelectOption value="title">{t('display.sortByOptions.title')}</NativeSelectOption>
                </NativeSelect>
              </>
            )}

            {needsWork && effectiveListFilter === 'all' && projectsActive && projectOptions.length > 0 && (
              <div className="flex min-w-40 items-center gap-1.5">
                <Label htmlFor="my-work-project-filter" className="sr-only">
                  {t('projectFilter')}
                </Label>
                <NativeSelect
                  id="my-work-project-filter"
                  aria-label={t('projectFilter')}
                  data-testid="my-work-project-filter"
                  value={effectiveProjectFilter}
                  onChange={(e) => onProjectFilterChange(e.target.value)}
                  className="h-9 w-full text-xs max-md:min-h-11 sm:h-8"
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

            {hasFilters && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                data-testid="clear-filters-button"
                onClick={onClearFilters}
                className="h-9 px-2 text-xs max-md:min-h-11 sm:h-8"
              >
                {t('clearFilters')}
              </Button>
            )}
          </div>
        </div>

        <div
          data-testid="my-work-lists-sidebar"
          className="flex items-center gap-1.5 overflow-x-auto border-b border-border pb-2"
        >
          <nav className="flex shrink-0 items-center gap-1" aria-label={t('listsTitle')}>
            <Button
              type="button"
              variant={effectiveListFilter === 'all' ? 'secondary' : 'ghost'}
              size="xs"
              data-testid="list-nav-all"
              aria-current={effectiveListFilter === 'all' ? 'page' : undefined}
              onClick={() => onSelectListFilter('all')}
              className="shrink-0 rounded-full px-2.5 max-md:min-h-11"
            >
              <span className="truncate">{t('listAll')}</span>
            </Button>
            <Button
              type="button"
              variant={effectiveListFilter === 'inbox' ? 'secondary' : 'ghost'}
              size="xs"
              data-testid="list-nav-inbox"
              aria-current={effectiveListFilter === 'inbox' ? 'page' : undefined}
              onClick={() => onSelectListFilter('inbox')}
              className="shrink-0 gap-1.5 rounded-full px-2.5 max-md:min-h-11"
            >
              <span className="truncate">{t('listInbox')}</span>
              {inboxCount !== undefined && (
                <span className="text-xs tabular-nums text-subtle-foreground">{inboxCount}</span>
              )}
            </Button>
            {personalLists.map((item) => (
              <div key={item.id} className="inline-flex shrink-0 items-center gap-0.5">
                <Button
                  type="button"
                  variant={effectiveListFilter === item.id ? 'secondary' : 'ghost'}
                  size="xs"
                  data-testid="list-nav-item"
                  aria-current={effectiveListFilter === item.id ? 'page' : undefined}
                  onClick={() => onSelectListFilter(item.id)}
                  className="gap-1.5 rounded-full px-2.5 max-md:min-h-11"
                >
                  <span
                    className={cn('size-2 shrink-0 rounded-full', MY_WORK_LIST_COLOR_DOT[item.color ?? 'slate'])}
                    aria-hidden="true"
                  />
                  <span className="max-w-36 truncate">{item.name}</span>
                  <span className="text-xs tabular-nums text-subtle-foreground">{item.openCount}</span>
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  data-testid="list-edit-button"
                  aria-label={`${t('editList')}: ${item.name}`}
                  onClick={() => onEditList(item)}
                  className="max-md:min-h-11 max-md:min-w-11"
                >
                  <ProjectIcon name="edit" className="size-3.5" />
                </Button>
              </div>
            ))}
          </nav>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="new-list-button"
            onClick={onCreateList}
            className="ml-auto shrink-0 gap-1 rounded-full max-md:min-h-11"
          >
            <ProjectIcon name="plus" className="size-3.5" />
            {t('newList')}
          </Button>
        </div>

        {activeList && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2" data-testid="selected-list-header">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className={cn('size-2.5 shrink-0 rounded-full', MY_WORK_LIST_COLOR_DOT[activeList.color ?? 'slate'])}
                aria-hidden="true"
              />
              <h2 className="truncate text-sm font-medium text-foreground">{activeList.name}</h2>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="edit-selected-list-button"
              onClick={() => onEditList(activeList)}
              className="gap-1 max-md:min-h-11"
            >
              <ProjectIcon name="edit" className="size-3.5" />
              {t('editList')}
            </Button>
          </div>
        )}

        {tagChips.length > 0 && (
          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5" data-testid="my-work-tag-bar">
            {tagChips.map(({ tag, count }) => (
              <Button
                key={tag}
                type="button"
                size="xs"
                variant={tagFilter === tag ? 'secondary' : 'outline'}
                data-testid={`tag-filter-${tag}`}
                aria-pressed={tagFilter === tag}
                onClick={() => onToggleTagFilter(tag)}
                className="h-auto shrink-0 rounded-full px-2.5 py-0.5 text-xs max-md:min-h-11"
              >
                #{tag} ({count})
              </Button>
            ))}
            {tagFilter && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={onClearTagFilter}
                className="h-auto shrink-0 px-2 py-0.5 text-xs max-md:min-h-11"
              >
                {t('clearTagFilter', { tag: tagFilter })}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
