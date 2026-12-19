// SPDX-License-Identifier: AGPL-3.0-only
// Plane/Linear-style Display popover for Projects (Wave 14B Slice 2 #6947, Wave 16B Slice 2 #7976):
// Controls Group by, Swimlanes, Ordering, visibility toggles, and 12 card/row property pills.
import { useMemo } from 'react';
import { useTranslations } from 'use-intl';
import type { ProjectCustomField, ProjectCustomFieldSortDirection } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Switch } from '@ludy/ui/components/switch';
import { cn } from '@ludy/ui/lib/utils';
import {
  SPREADSHEET_BUILTIN_COLUMN_LABEL_KEYS,
  buildSpreadsheetColumns,
  hasCustomSpreadsheetColumnVisibility,
  isSpreadsheetColumnVisible,
  useSpreadsheetColumnPrefs,
  type SpreadsheetColumnDef,
} from '../lib/project-spreadsheet.ts';
import {
  PROJECT_DISPLAY_DENSITIES,
  PROJECT_DISPLAY_PROPERTIES,
  PROJECT_GROUP_BY_VALUES,
  PROJECT_SWIMLANE_BY_VALUES,
  hasNonDefaultDisplayPrefs,
  type ProjectDisplayDensity,
  type ProjectDisplayPrefs,
  type ProjectDisplayPrefsActions,
  type ProjectDisplayProperty,
  type ProjectGroupBy,
  type ProjectSwimlaneBy,
} from '../lib/project-display-prefs.ts';

type DisplayPropertyLabelKey = `display.props.${ProjectDisplayProperty}`;
type GroupByLabelKey = `display.groupByOptions.${ProjectGroupBy}`;
type SwimlaneByLabelKey = `display.swimlaneByOptions.${ProjectSwimlaneBy}`;
type DensityLabelKey = `display.densityOptions.${ProjectDisplayDensity}`;

const PROPERTY_LABEL_KEYS: Record<ProjectDisplayProperty, DisplayPropertyLabelKey> = {
  id: 'display.props.id',
  priority: 'display.props.priority',
  milestone: 'display.props.milestone',
  labels: 'display.props.labels',
  dueDate: 'display.props.dueDate',
  assignee: 'display.props.assignee',
  issueType: 'display.props.issueType',
  subIssues: 'display.props.subIssues',
  github: 'display.props.github',
  estimates: 'display.props.estimates',
  dependencies: 'display.props.dependencies',
  customFields: 'display.props.customFields',
};

const GROUP_BY_LABEL_KEYS: Record<ProjectGroupBy, GroupByLabelKey> = {
  status: 'display.groupByOptions.status',
  priority: 'display.groupByOptions.priority',
  assignee: 'display.groupByOptions.assignee',
  milestone: 'display.groupByOptions.milestone',
  issueType: 'display.groupByOptions.issueType',
  none: 'display.groupByOptions.none',
};

const SWIMLANE_BY_LABEL_KEYS: Record<ProjectSwimlaneBy, SwimlaneByLabelKey> = {
  none: 'display.swimlaneByOptions.none',
  priority: 'display.swimlaneByOptions.priority',
  assignee: 'display.swimlaneByOptions.assignee',
  milestone: 'display.swimlaneByOptions.milestone',
};

const DENSITY_LABEL_KEYS: Record<ProjectDisplayDensity, DensityLabelKey> = {
  comfortable: 'display.densityOptions.comfortable',
  compact: 'display.densityOptions.compact',
};

const BOARD_GROUP_BY_OPTIONS: readonly ProjectGroupBy[] = [
  'status',
  'priority',
  'assignee',
  'milestone',
  'issueType',
];

const TIMELINE_DISPLAY_PROPERTIES: readonly ProjectDisplayProperty[] = ['assignee'];
const CALENDAR_DISPLAY_PROPERTIES: readonly ProjectDisplayProperty[] = ['id', 'priority', 'assignee', 'milestone'];

export interface ProjectDisplaySortOption {
  value: string;
  label: string;
}

export interface ProjectDisplayPopoverProps {
  prefs: ProjectDisplayPrefs;
  actions: ProjectDisplayPrefsActions;
  view?: 'board' | 'list' | 'table' | 'calendar' | 'timeline' | undefined;
  sortValue?: string | undefined;
  sortOptions?: readonly ProjectDisplaySortOption[] | undefined;
  onSortChange?: ((value: string) => void) | undefined;
  customFields?: readonly ProjectCustomField[] | undefined;
  sortByCustomFieldId?: string | undefined;
  sortDirection?: ProjectCustomFieldSortDirection | undefined;
  onCustomFieldSortChange?: ((fieldId: string) => void) | undefined;
  onSortDirectionToggle?: (() => void) | undefined;
  spreadsheetProjectId?: string | undefined;
  includeCancelled?: boolean | undefined;
  onIncludeCancelledChange?: ((checked: boolean) => void) | undefined;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  defaultOpen?: boolean | undefined;
}

function isDisplayCustomized({
  prefs,
  view,
  sortValue,
  onSortChange,
  sortByCustomFieldId,
  hasCustomTableColumns,
  includeCancelled,
  onIncludeCancelledChange,
}: Pick<
  ProjectDisplayPopoverProps,
  'prefs' | 'view' | 'sortValue' | 'onSortChange' | 'sortByCustomFieldId' | 'includeCancelled' | 'onIncludeCancelledChange'
> & { hasCustomTableColumns?: boolean | undefined }): boolean {
  if (view === 'timeline') {
    const timelineCancelledCustomized = Boolean(onIncludeCancelledChange && includeCancelled);
    return !prefs.properties.assignee || timelineCancelledCustomized;
  }
  if (view === 'calendar') {
    const calendarPropsCustomized = CALENDAR_DISPLAY_PROPERTIES.some((prop) => !prefs.properties[prop]);
    const calendarCancelledCustomized = Boolean(onIncludeCancelledChange && includeCancelled);
    return !prefs.showCompleted || calendarPropsCustomized || calendarCancelledCustomized;
  }
  const effectivePrefs = view === 'table' ? { ...prefs, density: 'comfortable' as const } : prefs;
  return (
    hasNonDefaultDisplayPrefs(effectivePrefs) ||
    Boolean(onSortChange && sortValue) ||
    Boolean(sortByCustomFieldId) ||
    Boolean(view === 'table' && hasCustomTableColumns) ||
    Boolean(onIncludeCancelledChange && includeCancelled)
  );
}

export function ProjectDisplayPanel({
  prefs,
  actions,
  view,
  sortValue = '',
  sortOptions,
  onSortChange,
  customFields = [],
  sortByCustomFieldId = '',
  sortDirection = 'asc',
  onCustomFieldSortChange,
  onSortDirectionToggle,
  spreadsheetProjectId,
  includeCancelled = false,
  onIncludeCancelledChange,
  headingAsPopoverTitle = false,
}: Omit<ProjectDisplayPopoverProps, 'defaultOpen' | 'open' | 'onOpenChange'> & { headingAsPopoverTitle?: boolean | undefined }) {
  const t = useTranslations('projects');
  const isTimelineView = view === 'timeline';
  const isCalendarView = view === 'calendar';
  const isBoardView = view === 'board';
  const showGroupingControls = !isTimelineView && !isCalendarView;
  const showSwimlanes = view === undefined || view === 'board';
  const showDensityControls = view === undefined || view === 'board' || view === 'list';
  const groupOptions = isBoardView ? BOARD_GROUP_BY_OPTIONS : PROJECT_GROUP_BY_VALUES;
  const effectiveGroupValue: ProjectGroupBy =
    isBoardView && prefs.groupBy === 'none' ? 'status' : prefs.groupBy;
  const swimlaneOptions = PROJECT_SWIMLANE_BY_VALUES.filter(
    (option) => option === 'none' || option !== effectiveGroupValue,
  );
  const effectiveSwimlaneValue: ProjectSwimlaneBy =
    prefs.swimlaneBy !== 'none' && prefs.swimlaneBy === effectiveGroupValue ? 'none' : prefs.swimlaneBy;
  const visibleProperties = isTimelineView
    ? TIMELINE_DISPLAY_PROPERTIES
    : isCalendarView
      ? CALENDAR_DISPLAY_PROPERTIES
      : PROJECT_DISPLAY_PROPERTIES;
  const activeCustomFields = useMemo(
    () => customFields.filter((cf) => cf.archivedAt === null),
    [customFields],
  );
  const [tableColVisibility, tableColActions] = useSpreadsheetColumnPrefs(spreadsheetProjectId);
  const tableColumns = useMemo(
    () => buildSpreadsheetColumns(activeCustomFields),
    [activeCustomFields],
  );
  const showTableColumnsSection = view === 'table' && Boolean(spreadsheetProjectId);
  const hasCustomTableColumns = showTableColumnsSection
    ? hasCustomSpreadsheetColumnVisibility(tableColumns, tableColVisibility)
    : false;
  const tableColumnLabel = (col: SpreadsheetColumnDef): string => {
    if (col.kind === 'custom' && col.customField) return col.customField.name;
    return t(SPREADSHEET_BUILTIN_COLUMN_LABEL_KEYS[col.builtinId ?? 'title']);
  };
  const customized = isDisplayCustomized({
    prefs,
    view,
    sortValue,
    onSortChange,
    sortByCustomFieldId,
    hasCustomTableColumns,
    includeCancelled,
    onIncludeCancelledChange,
  });

  const handleReset = () => {
    if (isTimelineView) {
      if (!prefs.properties.assignee) actions.toggleProperty('assignee');
      if (onIncludeCancelledChange && includeCancelled) onIncludeCancelledChange(false);
      return;
    }
    if (isCalendarView) {
      if (!prefs.showCompleted) actions.setShowCompleted(true);
      for (const prop of CALENDAR_DISPLAY_PROPERTIES) {
        if (!prefs.properties[prop]) actions.toggleProperty(prop);
      }
      if (onIncludeCancelledChange && includeCancelled) onIncludeCancelledChange(false);
      return;
    }
    actions.reset();
    if (onSortChange && sortValue) onSortChange('');
    if (onCustomFieldSortChange && sortByCustomFieldId) onCustomFieldSortChange('');
    if (hasCustomTableColumns) tableColActions.reset();
    if (onIncludeCancelledChange && includeCancelled) onIncludeCancelledChange(false);
  };

  return (
    <>
      <div className="flex items-center justify-between gap-2">
        {headingAsPopoverTitle ? (
          <PopoverTitle className="text-xs font-semibold">{t('display.title')}</PopoverTitle>
        ) : (
          <h2 className="text-xs font-semibold text-foreground">{t('display.title')}</h2>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!customized}
          onClick={handleReset}
          data-testid="project-display-reset"
          className="h-auto min-h-11 px-2 text-xs text-muted-foreground hover:text-foreground md:min-h-6"
        >
          {t('display.reset')}
        </Button>
      </div>

      {showGroupingControls && (
        <div className="mt-3 space-y-2.5 border-b border-border pb-3">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="display-group-by-select" className="shrink-0 text-xs text-muted-foreground">
              {t('display.groupBy')}
            </Label>
            <NativeSelect
              id="display-group-by-select"
              data-testid="display-group-by"
              aria-label={t('display.groupBy')}
              value={effectiveGroupValue}
              onChange={(e) => actions.setGroupBy(e.target.value as ProjectGroupBy)}
              className="w-40 text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
            >
              {groupOptions.map((option) => (
                <NativeSelectOption key={option} value={option}>
                  {t(GROUP_BY_LABEL_KEYS[option])}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          {showSwimlanes && (
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="display-swimlane-by-select" className="shrink-0 text-xs text-muted-foreground">
                {t('display.swimlaneBy')}
              </Label>
              <NativeSelect
                id="display-swimlane-by-select"
                data-testid="display-swimlane-by"
                aria-label={t('display.swimlaneBy')}
                value={effectiveSwimlaneValue}
                onChange={(e) => actions.setSwimlaneBy(e.target.value as ProjectSwimlaneBy)}
                className="w-40 text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
              >
                {swimlaneOptions.map((option) => (
                  <NativeSelectOption key={option} value={option}>
                    {t(SWIMLANE_BY_LABEL_KEYS[option])}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {showDensityControls && (
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 text-xs text-muted-foreground">{t('display.density')}</span>
              <div
                role="group"
                aria-label={t('display.density')}
                data-testid="display-density-group"
                className="inline-flex w-40 rounded-md border border-border bg-muted/40 p-0.5"
              >
                {PROJECT_DISPLAY_DENSITIES.map((option) => {
                  const active = prefs.density === option;
                  return (
                    <button
                      key={option}
                      type="button"
                      aria-pressed={active}
                      data-testid={`display-density-${option}`}
                      onClick={() => actions.setDensity?.(option)}
                      className={cn(
                        'inline-flex min-h-11 flex-1 items-center justify-center rounded-sm px-2 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7',
                        active
                          ? 'bg-background text-foreground shadow-2xs'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {t(DENSITY_LABEL_KEYS[option])}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {sortOptions && sortOptions.length > 0 && onSortChange && (
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="display-sort-by-select" className="shrink-0 text-xs text-muted-foreground">
                {t('display.orderBy')}
              </Label>
              <NativeSelect
                id="display-sort-by-select"
                data-testid="display-sort-by"
                aria-label={t('display.orderBy')}
                value={sortValue}
                onChange={(e) => onSortChange(e.target.value)}
                className="w-40 text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
              >
                {sortOptions.map((opt) => (
                  <NativeSelectOption key={opt.value || '__default__'} value={opt.value}>
                    {opt.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {activeCustomFields.length > 0 && onCustomFieldSortChange && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="project-custom-field-sort" className="shrink-0 text-xs text-muted-foreground">
                  {t('customFields.sortLabel')}
                </Label>
                <NativeSelect
                  id="project-custom-field-sort"
                  data-testid="project-custom-field-sort"
                  aria-label={t('customFields.sortLabel')}
                  value={sortByCustomFieldId}
                  onChange={(e) => onCustomFieldSortChange(e.target.value)}
                  className="w-40 text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
                >
                  <NativeSelectOption value="">{t('customFields.sortDefault')}</NativeSelectOption>
                  {activeCustomFields.map((field) => (
                    <NativeSelectOption key={field.id} value={field.id}>
                      {field.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              {sortByCustomFieldId && onSortDirectionToggle && (
                <div className="flex justify-end">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="project-custom-field-sort-direction"
                    onClick={onSortDirectionToggle}
                    className="min-h-11 gap-1 px-2.5 text-xs md:min-h-7"
                  >
                    <ProjectIcon
                      name={sortDirection === 'asc' ? 'arrowUp' : 'arrowDown'}
                      className="size-3.5"
                      aria-hidden="true"
                    />
                    <span>
                      {sortDirection === 'asc' ? t('customFields.sortAsc') : t('customFields.sortDesc')}
                    </span>
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {(!isTimelineView || onIncludeCancelledChange) && (
        <div className="mt-3 space-y-1 border-b border-border pb-3">
          {showGroupingControls && (
            <>
              <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md px-1 text-xs text-foreground hover:bg-muted/50 md:min-h-8">
                <span>{t('display.showEmptyCols')}</span>
                <Switch
                  data-testid="display-toggle-empty-cols"
                  checked={prefs.showEmptyCols}
                  onCheckedChange={(checked) => actions.setShowEmptyCols(checked)}
                />
              </label>
              <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md px-1 text-xs text-foreground hover:bg-muted/50 md:min-h-8">
                <span>{t('display.showSubIssues')}</span>
                <Switch
                  data-testid="display-toggle-sub-issues"
                  checked={prefs.showSubIssues}
                  onCheckedChange={(checked) => actions.setShowSubIssues(checked)}
                />
              </label>
            </>
          )}
          {!isTimelineView && (
            <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md px-1 text-xs text-foreground hover:bg-muted/50 md:min-h-8">
              <span>{t('display.showCompleted')}</span>
              <Switch
                data-testid="display-toggle-completed"
                checked={prefs.showCompleted}
                onCheckedChange={(checked) => actions.setShowCompleted(checked)}
              />
            </label>
          )}
          {onIncludeCancelledChange && (
            <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md px-1 text-xs text-foreground hover:bg-muted/50 md:min-h-8">
              <span>{t('display.showCancelled')}</span>
              <Switch
                data-testid="display-toggle-cancelled"
                checked={includeCancelled}
                onCheckedChange={(checked) => onIncludeCancelledChange(checked)}
              />
            </label>
          )}
        </div>
      )}

      <div className="mt-3">
        <p className="mb-2 text-xs font-medium text-muted-foreground">
          {t('display.propertiesHeading')}
        </p>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('display.propertiesHeading')}>
          {visibleProperties.map((prop) => {
            const active = prefs.properties[prop];
            return (
              <button
                key={prop}
                type="button"
                aria-pressed={active}
                data-testid={`display-prop-${prop}`}
                onClick={() => actions.toggleProperty(prop)}
                className={cn(
                  'inline-flex min-h-11 items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7',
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
      {showTableColumnsSection && (
        <div className="mt-3 border-t border-border pt-3" data-testid="spreadsheet-columns-picker">
          <div className="flex items-center justify-between gap-2 pb-2">
            <p className="text-xs font-medium text-muted-foreground">
              {t('spreadsheet.columnsPickerTitle')}
            </p>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!hasCustomTableColumns}
              data-testid="spreadsheet-columns-reset"
              onClick={() => tableColActions.reset()}
              className="h-auto min-h-11 px-2 text-xs text-muted-foreground hover:text-foreground md:min-h-6"
            >
              {t('spreadsheet.columnsReset')}
            </Button>
          </div>
          <div className="max-h-48 space-y-1 overflow-y-auto pr-1">
            {tableColumns.map((col) => {
              const visible = isSpreadsheetColumnVisible(col, tableColVisibility);
              return (
                <label
                  key={col.id}
                  data-testid={`spreadsheet-col-toggle-row-${col.id}`}
                  className={cn(
                    'flex min-h-11 items-center justify-between gap-2 rounded-md px-1.5 text-xs md:min-h-7',
                    col.locked ? 'cursor-not-allowed opacity-70' : 'cursor-pointer hover:bg-muted/50',
                  )}
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <Checkbox
                      checked={visible}
                      disabled={Boolean(col.locked)}
                      data-testid={`spreadsheet-col-toggle-${col.id}`}
                      onCheckedChange={(checked) => {
                        if (!col.locked) {
                          tableColActions.setVisible(col.id, checked === true);
                        }
                      }}
                    />
                    <span className="truncate text-foreground">{tableColumnLabel(col)}</span>
                  </span>
                  {col.kind === 'custom' && (
                    <Badge variant="outline" className="h-4.5 shrink-0 px-1 text-xs">
                      {t('spreadsheet.customColBadge')}
                    </Badge>
                  )}
                </label>
              );
            })}
          </div>
        </div>
      )}
    </>
  );
}

export function ProjectDisplayPopover({
  prefs,
  actions,
  view,
  sortValue = '',
  sortOptions,
  onSortChange,
  customFields = [],
  sortByCustomFieldId = '',
  sortDirection = 'asc',
  onCustomFieldSortChange,
  onSortDirectionToggle,
  spreadsheetProjectId,
  includeCancelled = false,
  onIncludeCancelledChange,
  open,
  onOpenChange,
  defaultOpen,
}: ProjectDisplayPopoverProps) {
  const t = useTranslations('projects');
  const activeCustomFields = useMemo(
    () => customFields.filter((cf) => cf.archivedAt === null),
    [customFields],
  );
  const [tableColVisibility] = useSpreadsheetColumnPrefs(spreadsheetProjectId);
  const tableColumns = useMemo(
    () => buildSpreadsheetColumns(activeCustomFields),
    [activeCustomFields],
  );
  const hasCustomTableColumns =
    view === 'table' && Boolean(spreadsheetProjectId)
      ? hasCustomSpreadsheetColumnVisibility(tableColumns, tableColVisibility)
      : false;
  const customized = isDisplayCustomized({
    prefs,
    view,
    sortValue,
    onSortChange,
    sortByCustomFieldId,
    hasCustomTableColumns,
    includeCancelled,
    onIncludeCancelledChange,
  });

  return (
    <Popover open={open} onOpenChange={onOpenChange} defaultOpen={defaultOpen}>
      <PopoverTrigger
        data-testid="project-display-button"
        aria-label={t('display.button')}
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={cn(
              'relative min-h-11 gap-1.5 px-2.5 text-xs md:min-h-7',
              customized && 'border-primary/40 bg-primary/5 text-primary',
            )}
          />
        }
      >
        <ProjectIcon name="filters" className="size-3.5 shrink-0" />
        <span>{t('display.button')}</span>
        {customized && (
          <span
            data-testid="project-display-active-dot"
            aria-hidden="true"
            className="size-1.5 rounded-full bg-primary"
          />
        )}
      </PopoverTrigger>
      <PopoverContent
        data-testid="project-display-popover"
        align="end"
        className="max-h-[min(75vh,36rem)] w-80 max-w-[calc(100vw-2rem)] overflow-y-auto p-3.5"
      >
        <ProjectDisplayPanel
          prefs={prefs}
          actions={actions}
          view={view}
          sortValue={sortValue}
          sortOptions={sortOptions}
          onSortChange={onSortChange}
          customFields={customFields}
          sortByCustomFieldId={sortByCustomFieldId}
          sortDirection={sortDirection}
          onCustomFieldSortChange={onCustomFieldSortChange}
          onSortDirectionToggle={onSortDirectionToggle}
          spreadsheetProjectId={spreadsheetProjectId}
          includeCancelled={includeCancelled}
          onIncludeCancelledChange={onIncludeCancelledChange}
          headingAsPopoverTitle
        />
      </PopoverContent>
    </Popover>
  );
}
