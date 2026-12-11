// SPDX-License-Identifier: AGPL-3.0-only
// Todoist/Linear-grade Display & Grouping popover for /o/$slug/my-work (Wave 16C Slice 2, #8047, #8045).
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Switch } from '@ludy/ui/components/switch';
import { cn } from '@ludy/ui/lib/utils';
import {
  MY_WORK_DISPLAY_PROPERTIES,
  MY_WORK_GROUP_BY_VALUES,
  MY_WORK_SORT_BY_VALUES,
  countMyWorkDisplayCustomizations,
  type MyWorkDisplayPrefs,
  type MyWorkDisplayProperty,
  type MyWorkGroupBy,
  type MyWorkSortBy,
} from '../../lib/my-work-display-prefs.ts';
import type { MyWorkLayoutMode } from '../../lib/my-work-prefs.ts';

type GroupByLabelKey = `display.groupByOptions.${MyWorkGroupBy}`;
type SortByLabelKey = `display.sortByOptions.${MyWorkSortBy}`;
type PropertyLabelKey = `display.props.${MyWorkDisplayProperty}`;

const GROUP_BY_LABEL_KEYS: Record<MyWorkGroupBy, GroupByLabelKey> = {
  due: 'display.groupByOptions.due',
  priority: 'display.groupByOptions.priority',
  list: 'display.groupByOptions.list',
  none: 'display.groupByOptions.none',
};

const SORT_BY_LABEL_KEYS: Record<MyWorkSortBy, SortByLabelKey> = {
  manual: 'display.sortByOptions.manual',
  priority: 'display.sortByOptions.priority',
  due_date: 'display.sortByOptions.due_date',
  deadline: 'display.sortByOptions.deadline',
  title: 'display.sortByOptions.title',
};

const PROPERTY_LABEL_KEYS: Record<MyWorkDisplayProperty, PropertyLabelKey> = {
  due: 'display.props.due',
  deadline: 'display.props.deadline',
  list: 'display.props.list',
  priority: 'display.props.priority',
  tags: 'display.props.tags',
  steps: 'display.props.steps',
  timeblock: 'display.props.timeblock',
};

export interface MyWorkDisplayPopoverProps {
  prefs: MyWorkDisplayPrefs;
  onPrefsChange: (next: MyWorkDisplayPrefs) => void;
  onReset: () => void;
  layoutMode: MyWorkLayoutMode;
  onLayoutModeChange: (next: MyWorkLayoutMode) => void;
  splitCalendarOpen: boolean;
  onSplitCalendarChange: (open: boolean) => void;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  defaultOpen?: boolean | undefined;
}

export function MyWorkDisplayPanel({
  prefs,
  onPrefsChange,
  onReset,
  layoutMode,
  onLayoutModeChange,
  splitCalendarOpen,
  onSplitCalendarChange,
  headingAsPopoverTitle = false,
}: Omit<MyWorkDisplayPopoverProps, 'open' | 'onOpenChange' | 'defaultOpen'> & {
  headingAsPopoverTitle?: boolean | undefined;
}) {
  const t = useTranslations('myWork');
  const customizationCount = countMyWorkDisplayCustomizations(prefs, {
    layoutMode,
    splitCalendarOpen,
  });

  const toggleProperty = (prop: MyWorkDisplayProperty) => {
    onPrefsChange({
      ...prefs,
      properties: {
        ...prefs.properties,
        [prop]: !prefs.properties[prop],
      },
    });
  };

  return (
    <div data-testid="my-work-display-panel">
      <div className="flex items-center justify-between gap-2">
        {headingAsPopoverTitle ? (
          <PopoverTitle className="text-xs font-semibold">{t('display.title')}</PopoverTitle>
        ) : (
          <h2 className="text-xs font-semibold text-foreground">{t('display.title')}</h2>
        )}
        {customizationCount > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onReset}
            data-testid="my-work-display-reset"
            className="h-auto px-2 text-xs text-muted-foreground hover:text-foreground max-md:min-h-11 md:min-h-6"
          >
            {t('display.reset')}
          </Button>
        )}
      </div>

      <div className="mt-3 border-b border-border pb-3">
        <p className="mb-1.5 text-xs font-medium text-muted-foreground">{t('display.layoutLabel')}</p>
        <div
          role="group"
          aria-label={t('display.layoutLabel')}
          className="grid grid-cols-2 gap-1 rounded-md border border-border bg-muted/40 p-0.5"
        >
          <Button
            type="button"
            size="xs"
            variant={layoutMode === 'table' ? 'secondary' : 'ghost'}
            aria-pressed={layoutMode === 'table'}
            data-testid="my-work-display-layout-table"
            onClick={() => onLayoutModeChange('table')}
            className="justify-center gap-1.5 max-md:min-h-11"
          >
            <ProjectIcon name="board" className="size-3.5" />
            {t('layout.table')}
          </Button>
          <Button
            type="button"
            size="xs"
            variant={layoutMode === 'list' ? 'secondary' : 'ghost'}
            aria-pressed={layoutMode === 'list'}
            data-testid="my-work-display-layout-list"
            onClick={() => onLayoutModeChange('list')}
            className="justify-center gap-1.5 max-md:min-h-11"
          >
            <ProjectIcon name="list" className="size-3.5" />
            {t('layout.list')}
          </Button>
        </div>
      </div>

      <div className="mt-3 space-y-2.5 border-b border-border pb-3">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="my-work-display-group-by-select" className="shrink-0 text-xs text-muted-foreground">
            {t('display.groupBy')}
          </Label>
          <NativeSelect
            id="my-work-display-group-by-select"
            data-testid="my-work-display-group-by"
            aria-label={t('display.groupBy')}
            value={prefs.groupBy}
            onChange={(e) => onPrefsChange({ ...prefs, groupBy: e.target.value as MyWorkGroupBy })}
            className="w-40 text-xs [&>select]:max-md:min-h-11 md:[&>select]:min-h-8"
          >
            {MY_WORK_GROUP_BY_VALUES.map((option) => (
              <NativeSelectOption key={option} value={option}>
                {t(GROUP_BY_LABEL_KEYS[option])}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="my-work-display-sort-by-select" className="shrink-0 text-xs text-muted-foreground">
            {t('display.sortBy')}
          </Label>
          <NativeSelect
            id="my-work-display-sort-by-select"
            data-testid="my-work-display-sort-by"
            aria-label={t('display.sortBy')}
            value={prefs.sortBy}
            onChange={(e) => onPrefsChange({ ...prefs, sortBy: e.target.value as MyWorkSortBy })}
            className="w-40 text-xs [&>select]:max-md:min-h-11 md:[&>select]:min-h-8"
          >
            {MY_WORK_SORT_BY_VALUES.map((option) => (
              <NativeSelectOption key={option} value={option}>
                {t(SORT_BY_LABEL_KEYS[option])}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>

      <div className="mt-3 space-y-1 border-b border-border pb-3">
        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-md px-1 text-xs text-foreground hover:bg-muted/50 max-md:min-h-11 md:min-h-8">
          <span>{t('display.showTeamTasks')}</span>
          <Switch
            data-testid="my-work-display-show-team"
            checked={prefs.showTeamTasks}
            onCheckedChange={(checked) => onPrefsChange({ ...prefs, showTeamTasks: checked })}
          />
        </label>
        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-md px-1 text-xs text-foreground hover:bg-muted/50 max-md:min-h-11 md:min-h-8">
          <span>{t('display.showEmptyGroups')}</span>
          <Switch
            data-testid="my-work-display-show-empty"
            checked={prefs.showEmptyGroups}
            onCheckedChange={(checked) => onPrefsChange({ ...prefs, showEmptyGroups: checked })}
          />
        </label>
        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-md px-1 text-xs text-foreground hover:bg-muted/50 max-md:min-h-11 md:min-h-8">
          <span>{t('display.splitCalendar')}</span>
          <Switch
            data-testid="my-work-display-split-calendar"
            checked={splitCalendarOpen}
            onCheckedChange={onSplitCalendarChange}
          />
        </label>
      </div>

      <div className="mt-3">
        <p className="mb-2 text-xs font-medium text-muted-foreground">{t('display.propertiesHeading')}</p>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('display.propertiesHeading')}>
          {MY_WORK_DISPLAY_PROPERTIES.map((prop) => {
            const active = prefs.properties[prop];
            return (
              <button
                key={prop}
                type="button"
                aria-pressed={active}
                data-testid={`my-work-display-prop-${prop}`}
                onClick={() => toggleProperty(prop)}
                className={cn(
                  'inline-flex items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11 md:min-h-7',
                  active
                    ? 'border-primary/40 bg-primary/10 text-primary'
                    : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                {t(PROPERTY_LABEL_KEYS[prop])}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function MyWorkDisplayPopover({
  prefs,
  onPrefsChange,
  onReset,
  layoutMode,
  onLayoutModeChange,
  splitCalendarOpen,
  onSplitCalendarChange,
  open,
  onOpenChange,
  defaultOpen,
}: MyWorkDisplayPopoverProps) {
  const t = useTranslations('myWork');
  const customizationCount = countMyWorkDisplayCustomizations(prefs, {
    layoutMode,
    splitCalendarOpen,
  });
  const triggerLabel =
    customizationCount > 0
      ? t('display.buttonCount', { count: String(customizationCount) })
      : t('display.button');

  return (
    <Popover open={open} onOpenChange={onOpenChange} defaultOpen={defaultOpen}>
      <PopoverTrigger
        data-testid="my-work-display-trigger"
        aria-label={triggerLabel}
        render={
          <Button
            type="button"
            variant="outline"
            size="xs"
            className={cn(
              'gap-1.5 px-2.5 text-xs max-md:min-h-11',
              customizationCount > 0 && 'border-primary/40 bg-primary/5 text-primary',
            )}
          />
        }
      >
        <ProjectIcon name="filters" className="size-3.5 shrink-0" />
        <span>{triggerLabel}</span>
      </PopoverTrigger>
      <PopoverContent
        data-testid="my-work-display-popover"
        align="end"
        className="max-h-[min(75vh,36rem)] w-80 max-w-[calc(100vw-2rem)] overflow-y-auto p-3.5"
      >
        <MyWorkDisplayPanel
          prefs={prefs}
          onPrefsChange={onPrefsChange}
          onReset={onReset}
          layoutMode={layoutMode}
          onLayoutModeChange={onLayoutModeChange}
          splitCalendarOpen={splitCalendarOpen}
          onSplitCalendarChange={onSplitCalendarChange}
          headingAsPopoverTitle
        />
      </PopoverContent>
    </Popover>
  );
}
