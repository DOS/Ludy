// SPDX-License-Identifier: AGPL-3.0-only
// Compact 2-row Todoist/Sunsama chrome and unified workbar for /$slug/my-work (Wave 20, #9018).
import { useRef, useState, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  addTodoLocalDays,
  type TodoFilterSummary,
  type TodoListColor,
  type TodoListSummary,
  type TodoListView,
  type TodoPriority,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import type { MyWorkCalendarMode, MyWorkProjectOption, UpcomingHorizon } from '../../lib/my-work.ts';
import {
  DEFAULT_MY_WORK_DISPLAY_PREFS,
  type MyWorkDisplayPrefs,
} from '../../lib/my-work-display-prefs.ts';
import type { MyWorkLayoutMode } from '../../lib/my-work-prefs.ts';
import type { WeeklyStreakSummary } from '../../lib/my-work-smart-filters.ts';
import { MyWorkVyPlannerTrigger } from './my-work-vy-planner-trigger.tsx';
import { MyWorkDisplayPopover } from './my-work-display-popover.tsx';
import { MyWorkActiveFilterChips, MyWorkFiltersPopover } from './my-work-filters-popover.tsx';
import type { ActiveSmartFilter } from './my-work-smart-filters.tsx';
import { MyWorkStreakCard } from './my-work-streak-card.tsx';

export type MyWorkTab = TodoListView | 'upcoming' | 'calendar';

export const MY_WORK_LIST_COLOR_DOT: Record<TodoListColor, string> = {
  slate: 'bg-muted-foreground',
  blue: 'bg-label-blue',
  emerald: 'bg-label-green',
  amber: 'bg-label-yellow',
  rose: 'bg-label-red',
  violet: 'bg-label-purple',
};

function MoreDotsIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-4"
    >
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
      <circle cx="5" cy="12" r="1" />
    </svg>
  );
}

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
  weeklyStreak?: WeeklyStreakSummary | undefined;
  savedSmartFilters?: readonly TodoFilterSummary[] | undefined;
  activeSmartFilter?: ActiveSmartFilter | undefined;
  onSelectSmartFilter?: ((next: ActiveSmartFilter) => void) | undefined;
  smartFilterPending?: boolean | undefined;
  onOpenCreateSmartFilter?: (() => void) | undefined;
  onOpenEditSmartFilter?: ((filter: TodoFilterSummary) => void) | undefined;
  onTogglePinSmartFilter?: ((filter: TodoFilterSummary) => void) | undefined;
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
  weeklyStreak,
  savedSmartFilters = [],
  activeSmartFilter = null,
  onSelectSmartFilter,
  smartFilterPending = false,
  onOpenCreateSmartFilter,
  onOpenEditSmartFilter,
  onTogglePinSmartFilter,
}: MyWorkToolbarProps) {
  const t = useTranslations('myWork');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const fallbackVyTriggerRef = useRef<HTMLButtonElement>(null);
  const [streakOpen, setStreakOpen] = useState(false);
  const needsWork = view === 'open' || view === 'upcoming' || view === 'calendar';
  const showProjectFilter = needsWork && effectiveListFilter === 'all' && projectsActive && projectOptions.length > 0;
  const hasMoreMenuItems = Boolean(
    (!focusActive && onStartFocus) ||
      (writer && onOpenShutdown) ||
      writer ||
      onOpenShortcuts,
  );
  const headerHeading =
    activeList?.name ?? (effectiveListFilter === 'inbox' ? t('listInbox') : t('title'));

  return (
    <div className="space-y-2">
      <header
        data-testid="my-work-header"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5 lg:flex-nowrap"
      >
        <div
          className="flex min-w-0 flex-wrap items-center gap-2 md:flex-nowrap"
          data-testid={activeList ? 'selected-list-header' : undefined}
        >
          <div className="flex min-w-0 items-center gap-2">
            {activeList && (
              <span
                className={cn('size-2.5 shrink-0 rounded-full', MY_WORK_LIST_COLOR_DOT[activeList.color ?? 'slate'])}
                aria-hidden="true"
              />
            )}
            <h1 className="truncate text-lg font-semibold tracking-tight text-foreground">
              {headerHeading}
            </h1>
            <Badge variant="secondary" data-testid="my-work-header-count" className="shrink-0 tabular-nums">
              {visibleCount}
            </Badge>
          </div>
          {writer && activeList && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid="edit-selected-list-button"
              aria-label={`${t('editList')}: ${activeList.name}`}
              onClick={() => onEditList(activeList)}
              className="shrink-0 gap-1 text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11"
            >
              <ProjectIcon name="edit" className="size-3.5" />
              <span className="sr-only sm:not-sr-only">{t('editList')}</span>
            </Button>
          )}
          {effectiveListFilter !== 'all' && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid="my-work-clear-list-filter"
              onClick={() => onSelectListFilter('all')}
              className="shrink-0 gap-1 text-xs text-muted-foreground hover:text-foreground max-md:min-h-11"
            >
              <ProjectIcon name="remove" className="size-3" />
              <span>{t('listShowAll')}</span>
            </Button>
          )}
          {view !== 'trash' && weeklyStreak && (
            <Popover open={streakOpen} onOpenChange={setStreakOpen}>
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    size="xs"
                    variant={weeklyStreak.currentStreakDays > 0 ? 'secondary' : 'outline'}
                    data-testid="my-work-streak-pill"
                    className="shrink-0 gap-1.5 tabular-nums max-md:min-h-11"
                  />
                }
              >
                <ProjectIcon name="trendingUp" className="size-3.5 text-primary" />
                <span>
                  {weeklyStreak.currentStreakDays > 0
                    ? t('streak.pillDays', { days: String(weeklyStreak.currentStreakDays) })
                    : t('streak.pillZero', { count: String(weeklyStreak.weeklyDoneCount) })}
                </span>
                <span className="sr-only"> ({t('streak.regionLabel')})</span>
              </PopoverTrigger>
              <PopoverContent
                align="start"
                data-testid="my-work-streak-popover"
                className="w-80 max-w-[calc(100vw-2rem)] space-y-2.5 p-3"
              >
                <MyWorkStreakCard embedded summary={weeklyStreak} today={today} locale={locale} />
                {writer && onOpenShutdown && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid="my-work-streak-shutdown-btn"
                    onClick={() => {
                      setStreakOpen(false);
                      onOpenShutdown();
                    }}
                    className="w-full justify-center gap-1.5 max-md:min-h-11"
                  >
                    <ProjectIcon name="checklist" className="size-3.5" />
                    <span>{t('streak.openShutdown')}</span>
                  </Button>
                )}
              </PopoverContent>
            </Popover>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5 md:flex-nowrap">
          {focusActive && onStartFocus && (
            <Button
              type="button"
              size="xs"
              variant="secondary"
              aria-haspopup="dialog"
              data-testid="my-work-toolbar-focus-btn"
              data-focus-live="true"
              onClick={onStartFocus}
              className="gap-1.5 tabular-nums max-md:min-h-11"
            >
              <ProjectIcon name="clock" className="size-3.5 text-primary" />
              <span>{t('focus.toolbarButton')}</span>
              {focusCountdown && <span className="font-mono font-medium">{focusCountdown}</span>}
            </Button>
          )}
          <MyWorkVyPlannerTrigger
            slug={slug}
            open={vyOpen}
            onToggle={onToggleVy}
            buttonRef={vyTriggerRef ?? fallbackVyTriggerRef}
          />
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
          {hasMoreMenuItems && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    data-testid="my-work-more-menu-trigger"
                    aria-label={t('moreMenu.buttonAria')}
                    className="px-2 max-md:min-h-11 max-md:min-w-11"
                  />
                }
              >
                <MoreDotsIcon />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                data-testid="my-work-more-menu"
                className="w-auto min-w-52"
              >
                {!focusActive && onStartFocus && (
                  <DropdownMenuItem
                    data-testid="my-work-toolbar-focus-btn"
                    onClick={onStartFocus}
                  >
                    <ProjectIcon name="clock" className="size-4" />
                    <span>{t('moreMenu.startFocus')}</span>
                  </DropdownMenuItem>
                )}
                {writer && onOpenShutdown && (
                  <DropdownMenuItem
                    data-testid="my-work-shutdown-btn"
                    onClick={onOpenShutdown}
                  >
                    <ProjectIcon name="checklist" className="size-4" />
                    <span>{t('shutdown.button')}</span>
                  </DropdownMenuItem>
                )}
                {writer && (
                  <>
                    {(!focusActive && onStartFocus) || onOpenShutdown ? <DropdownMenuSeparator /> : null}
                    <DropdownMenuItem data-testid="new-list-button" onClick={onCreateList}>
                      <ProjectIcon name="plus" className="size-4" />
                      <span>{t('newList')}</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem data-testid="my-work-import-csv-btn" onClick={onOpenImportDialog}>
                      <ProjectIcon name="upload" className="size-4" />
                      <span>{t('import.button')}</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem data-testid="my-work-ics-feed-btn" onClick={onOpenFeedDialog}>
                      <ProjectIcon name="link" className="size-4" />
                      <span>{t('feed.button')}</span>
                    </DropdownMenuItem>
                  </>
                )}
                {onOpenShortcuts && (
                  <>
                    {(writer || (!focusActive && onStartFocus)) && <DropdownMenuSeparator />}
                    <DropdownMenuItem data-testid="my-work-shortcuts-button" onClick={onOpenShortcuts}>
                      <span
                        aria-hidden="true"
                        className="inline-flex size-4 items-center justify-center font-mono text-xs font-semibold"
                      >
                        ?
                      </span>
                      <span>{t('shortcutsDialog.openButton')}</span>
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </header>

      <div className="space-y-2" data-testid="my-work-workbar">
        <div className="flex flex-wrap items-center justify-between gap-2 lg:flex-nowrap">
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
                className="h-9 w-44 pr-7 pl-8 text-xs max-md:min-h-11 max-md:pr-11 sm:h-8 sm:w-48 lg:w-52"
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

            <MyWorkFiltersPopover
              priorityFilter={priorityFilter}
              onPriorityFilterChange={onPriorityFilterChange}
              showProjectFilter={showProjectFilter}
              projectOptions={projectOptions}
              effectiveProjectFilter={effectiveProjectFilter}
              onProjectFilterChange={onProjectFilterChange}
              tagChips={tagChips}
              tagFilter={tagFilter}
              onToggleTagFilter={onToggleTagFilter}
              onClearTagFilter={onClearTagFilter}
              showSmartFilters={needsWork}
              savedSmartFilters={savedSmartFilters}
              activeSmartFilter={activeSmartFilter}
              onSelectSmartFilter={onSelectSmartFilter}
              writer={writer}
              smartFilterPending={smartFilterPending}
              onOpenCreateSmartFilter={onOpenCreateSmartFilter}
              onOpenEditSmartFilter={onOpenEditSmartFilter}
              onTogglePinSmartFilter={onTogglePinSmartFilter}
              onClearFilters={onClearFilters}
            />
          </div>
        </div>

        <MyWorkActiveFilterChips
          priorityFilter={priorityFilter}
          onClearPriorityFilter={() => onPriorityFilterChange(null)}
          effectiveProjectFilter={effectiveProjectFilter}
          projectOptions={projectOptions}
          onClearProjectFilter={() => onProjectFilterChange('')}
          tagFilter={tagFilter}
          onClearTagFilter={onClearTagFilter}
          activeSmartFilter={needsWork ? activeSmartFilter : null}
          savedSmartFilters={savedSmartFilters}
          onClearSmartFilter={onSelectSmartFilter ? () => onSelectSmartFilter(null) : undefined}
          hasAnyFilter={hasFilters}
          onClearFilters={onClearFilters}
        />

        <div
          data-testid="my-work-mobile-list-bar"
          className="flex items-center gap-2 border-t border-border/60 pt-2 md:hidden"
        >
          <Label htmlFor="my-work-mobile-list-select" className="sr-only">
            {t('listsTitle')}
          </Label>
          <NativeSelect
            id="my-work-mobile-list-select"
            data-testid="my-work-mobile-list-select"
            aria-label={t('listsTitle')}
            value={effectiveListFilter}
            onChange={(e) => onSelectListFilter(e.target.value)}
            className="min-w-0 flex-1 text-xs [&>select]:min-h-11"
          >
            <NativeSelectOption value="all">{t('listAll')}</NativeSelectOption>
            <NativeSelectOption value="inbox">
              {inboxCount !== undefined ? `${t('listInbox')} (${inboxCount})` : t('listInbox')}
            </NativeSelectOption>
            {personalLists.map((item) => (
              <NativeSelectOption key={item.id} value={item.id}>
                {`${item.name} (${item.openCount})`}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          {writer && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="my-work-mobile-new-list-btn"
              onClick={onCreateList}
              className="min-h-11 shrink-0 gap-1 px-2.5"
            >
              <ProjectIcon name="plus" className="size-3.5" />
              <span>{t('newList')}</span>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
