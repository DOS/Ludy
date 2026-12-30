// SPDX-License-Identifier: AGPL-3.0-only
// Unified "Filter & Group" popover for /meetings (#14037).
// Consolidates quick presets, 9 smart views with live counts, field filters, grouping, saved views,
// and filtered-reel compilation into one compact popover behind a single toolbar trigger.
// Works 100% with AI off; never adds coworker chat buttons.
import { useId, useState, type Dispatch, type FormEvent, type SetStateAction } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  MEETING_PLATFORMS,
  MEETING_STATUSES,
  type MeetingPlatform,
  type MeetingStatus,
  type MeetingVisibility,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { useFormat } from '../i18n/provider.tsx';
import { isImeComposing } from '../lib/ime.ts';
import {
  MEETING_HUB_GROUP_MODES,
  MEETING_HUB_SAVED_VIEWS_MAX,
  MEETING_HUB_SAVED_VIEW_NAME_MAX,
  MEETING_SMART_CHIPS,
  getMeetingHubViewsCopy,
  resolveHubViewsLocale,
  type DeleteMeetingHubViewResult,
  type FilteredReelSelection,
  type MeetingHubGroupBy,
  type MeetingHubSavedView,
  type MeetingSmartChip,
  type MeetingSmartChipCounts,
  type SaveMeetingHubViewResult,
} from '../lib/meeting-hub-views.ts';
import { type MeetingListFilter, type MeetingMediaFilter } from '../lib/meetings-list.ts';

export interface MeetingsFilterChoice {
  readonly label?: string;
  readonly id?: string;
  readonly name?: string;
  readonly count: number;
}

export interface MeetingsFilterGroupPopoverProps {
  readonly filter: MeetingListFilter;
  readonly setFilter: Dispatch<SetStateAction<MeetingListFilter>>;
  readonly badgeCount: number;
  readonly labelChoices: readonly { readonly label: string; readonly count: number }[];
  readonly entityChoices: {
    readonly parties: readonly { readonly id: string; readonly name: string; readonly count: number }[];
    readonly deals: readonly { readonly id: string; readonly name: string; readonly count: number }[];
    readonly projects: readonly { readonly id: string; readonly name: string; readonly count: number }[];
  };
  readonly activeChip: MeetingSmartChip;
  readonly smartChipCounts: MeetingSmartChipCounts;
  readonly onSelectChip: (chip: MeetingSmartChip) => void;
  readonly groupBy: MeetingHubGroupBy;
  readonly onGroupByChange: (groupBy: MeetingHubGroupBy) => void;
  readonly savedViews: readonly MeetingHubSavedView[];
  readonly activeSavedViewId: string | null;
  readonly canSaveViews: boolean;
  readonly onSaveView: (name: string) => SaveMeetingHubViewResult;
  readonly onApplySavedView: (view: MeetingHubSavedView) => void;
  readonly onDeleteSavedView: (viewId: string) => DeleteMeetingHubViewResult;
  readonly canCompileReel: boolean;
  readonly reelSelection: FilteredReelSelection;
  readonly onCompileFilteredReel: (selection: FilteredReelSelection) => void;
  readonly onResetAll: () => void;
  readonly hasAnyActive: boolean;
}

export function MeetingsFilterGroupPopover({
  filter,
  setFilter,
  badgeCount,
  labelChoices,
  entityChoices,
  activeChip,
  smartChipCounts,
  onSelectChip,
  groupBy,
  onGroupByChange,
  savedViews,
  activeSavedViewId,
  canSaveViews,
  onSaveView,
  onApplySavedView,
  onDeleteSavedView,
  canCompileReel,
  reelSelection,
  onCompileFilteredReel,
  onResetAll,
  hasAnyActive,
}: MeetingsFilterGroupPopoverProps) {
  const t = useTranslations('meetings');
  const tLabels = useTranslations('meetings.labels');
  const f = useFormat();
  const locale = resolveHubViewsLocale(useLocale());
  const copy = getMeetingHubViewsCopy(locale);
  const instanceId = useId();
  const nameInputId = `meeting-hub-view-name-${instanceId}`;
  const [open, setOpen] = useState(false);
  const [viewName, setViewName] = useState('');
  const [feedback, setFeedback] = useState<{ kind: 'error' | 'status'; text: string } | null>(null);
  const atLimit = savedViews.length >= MEETING_HUB_SAVED_VIEWS_MAX;
  const reelCount = reelSelection.meetingIds.length;
  const reelDisabled = reelCount === 0;

  const handleSaveSubmit = (e: FormEvent) => {
    e.preventDefault();
    const result = onSaveView(viewName);
    if (!result.ok) {
      setFeedback({ kind: 'error', text: copy.saveErrors[result.reason] });
      return;
    }
    setViewName('');
    setFeedback({ kind: 'status', text: copy.savedSuccess(result.view.name) });
  };

  const handleDelete = (view: MeetingHubSavedView) => {
    const result = onDeleteSavedView(view.id);
    if (!result.ok) {
      if (open) setFeedback({ kind: 'error', text: copy.saveErrors[result.reason] });
      return;
    }
    if (open) setFeedback({ kind: 'status', text: copy.deletedSuccess(view.name) });
  };

  const handleApply = (view: MeetingHubSavedView) => {
    onApplySavedView(view);
    setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        setFeedback(null);
      }}
    >
      <PopoverTrigger
        data-testid="meetings-filter-trigger"
        aria-label={badgeCount > 0 ? t('filterAndGroupCount', { count: String(badgeCount) }) : t('filterAndGroup')}
        render={<Button type="button" variant="outline" className="shrink-0 max-md:min-h-11" />}
      >
        {t('filterAndGroup')}
        {badgeCount > 0 && (
          <span className="rounded-full bg-primary px-1.5 text-xs text-primary-foreground tabular-nums">
            {badgeCount}
          </span>
        )}
      </PopoverTrigger>
      <PopoverContent
        align="start"
        data-testid="meetings-filter-popover"
        className="max-h-[min(80vh,42rem)] w-[min(calc(100vw-2rem),26rem)] space-y-4 overflow-y-auto"
      >
        <div className="flex items-center justify-between gap-2">
          <PopoverTitle>{t('filterAndGroup')}</PopoverTitle>
          {hasAnyActive && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-muted-foreground hover:text-foreground max-md:min-h-11"
              data-testid="meetings-filter-reset"
              onClick={onResetAll}
            >
              {t('filters.reset')}
            </Button>
          )}
        </div>

        {/* Section 1: Quick filter presets */}
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">{t('filters.sectionPresets')}</p>
          <div role="group" aria-label={t('filters.quickTriageGroup')} className="flex flex-wrap gap-1.5">
            <Button
              type="button"
              size="xs"
              variant={filter.mineOnly ? 'secondary' : 'outline'}
              aria-pressed={filter.mineOnly}
              className="max-md:min-h-11"
              data-testid="meetings-preset-mine"
              onClick={() => setFilter((cur) => ({ ...cur, mineOnly: !cur.mineOnly }))}
            >
              {t('filters.presetMine')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={filter.hasOpenActions ? 'secondary' : 'outline'}
              aria-pressed={filter.hasOpenActions}
              className="max-md:min-h-11"
              data-testid="meetings-preset-open-actions"
              onClick={() => setFilter((cur) => ({ ...cur, hasOpenActions: !cur.hasOpenActions }))}
            >
              {t('filters.presetOpenActions')}
            </Button>
            {(
              [
                ['7d', 'filters.presetRange7d'],
                ['30d', 'filters.presetRange30d'],
                ['this_month', 'filters.presetRangeThisMonth'],
              ] as const
            ).map(([rangeKey, labelKey]) => {
              const active = filter.dateRange === rangeKey;
              return (
                <Button
                  key={rangeKey}
                  type="button"
                  size="xs"
                  variant={active ? 'secondary' : 'outline'}
                  aria-pressed={active}
                  className="max-md:min-h-11"
                  data-testid={`meetings-preset-range-${rangeKey}`}
                  onClick={() => setFilter((cur) => ({ ...cur, dateRange: cur.dateRange === rangeKey ? 'all' : rangeKey }))}
                >
                  {t(labelKey)}
                </Button>
              );
            })}
          </div>
        </div>

        {/* Section 2: Smart views with live counts */}
        <div className="space-y-1.5 border-t border-border/60 pt-3">
          <p className="text-xs font-medium text-muted-foreground">{t('filters.sectionSmartViews')}</p>
          <div role="group" aria-label={copy.smartChipsGroupLabel} className="flex flex-wrap gap-1.5">
            {MEETING_SMART_CHIPS.map((chip) => {
              const isActive = activeChip === chip;
              const count = smartChipCounts[chip];
              return (
                <Button
                  key={chip}
                  type="button"
                  size="xs"
                  variant={isActive ? 'secondary' : 'outline'}
                  aria-pressed={isActive}
                  onClick={() => onSelectChip(chip === 'all' ? 'all' : isActive ? 'all' : chip)}
                  data-testid={`meetings-smart-chip-${chip}`}
                  className="rounded-full max-md:min-h-11"
                >
                  <span>{copy.chips[chip]}</span>
                  <span
                    className="ml-1 rounded-full bg-muted px-1.5 text-xs tabular-nums text-muted-foreground"
                    data-testid={`meetings-smart-chip-count-${chip}`}
                  >
                    {f.number(count)}
                  </span>
                </Button>
              );
            })}
          </div>
        </div>

        {/* Section 3: Field filters */}
        <div className="grid grid-cols-1 gap-2.5 border-t border-border/60 pt-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <Label htmlFor="meeting-filter-status" className="text-xs text-subtle-foreground">
              {t('filters.status')}
            </Label>
            <NativeSelect
              id="meeting-filter-status"
              size="sm"
              className="w-full [&_select]:max-md:min-h-11"
              value={filter.status}
              onChange={(e) => setFilter((cur) => ({ ...cur, status: e.target.value as MeetingStatus | 'all' }))}
            >
              <NativeSelectOption value="all">{t('filters.all')}</NativeSelectOption>
              {MEETING_STATUSES.map((s) => (
                <NativeSelectOption key={s} value={s}>
                  {t(`status.${s}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="meeting-filter-visibility" className="text-xs text-subtle-foreground">
              {t('filters.visibility')}
            </Label>
            <NativeSelect
              id="meeting-filter-visibility"
              size="sm"
              className="w-full [&_select]:max-md:min-h-11"
              value={filter.visibility}
              onChange={(e) => setFilter((cur) => ({ ...cur, visibility: e.target.value as MeetingVisibility | 'all' }))}
            >
              <NativeSelectOption value="all">{t('filters.all')}</NativeSelectOption>
              <NativeSelectOption value="attendees">{t('badgeAttendees')}</NativeSelectOption>
              <NativeSelectOption value="org">{t('badgeOrg')}</NativeSelectOption>
            </NativeSelect>
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="meeting-filter-media" className="text-xs text-subtle-foreground">
              {t('filters.media')}
            </Label>
            <NativeSelect
              id="meeting-filter-media"
              size="sm"
              className="w-full [&_select]:max-md:min-h-11"
              value={filter.media}
              onChange={(e) => setFilter((cur) => ({ ...cur, media: e.target.value as MeetingMediaFilter }))}
            >
              <NativeSelectOption value="all">{t('filters.all')}</NativeSelectOption>
              <NativeSelectOption value="audio">{t('badgeAudio')}</NativeSelectOption>
              <NativeSelectOption value="video">{t('badgeVideo')}</NativeSelectOption>
              <NativeSelectOption value="transcript">{t('badgeTranscript')}</NativeSelectOption>
            </NativeSelect>
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="meeting-filter-platform" className="text-xs text-subtle-foreground">
              {t('filters.platform')}
            </Label>
            <NativeSelect
              id="meeting-filter-platform"
              size="sm"
              className="w-full [&_select]:max-md:min-h-11"
              value={filter.platform}
              onChange={(e) => setFilter((cur) => ({ ...cur, platform: e.target.value as MeetingPlatform | 'all' }))}
            >
              <NativeSelectOption value="all">{t('filters.all')}</NativeSelectOption>
              {MEETING_PLATFORMS.map((p) => (
                <NativeSelectOption key={p} value={p}>
                  {t(`agenda.service.${p}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          {(labelChoices.length > 0 || filter.label !== '') && (
            <div className="flex flex-col gap-1">
              <Label htmlFor="meeting-filter-label" className="text-xs text-subtle-foreground">
                {tLabels('filter')}
              </Label>
              <NativeSelect
                id="meeting-filter-label"
                size="sm"
                className="w-full [&_select]:max-md:min-h-11"
                value={filter.label}
                onChange={(e) => setFilter((cur) => ({ ...cur, label: e.target.value }))}
              >
                <NativeSelectOption value="">{tLabels('filterAll')}</NativeSelectOption>
                {filter.label !== '' && !labelChoices.some((c) => c.label === filter.label) && (
                  <NativeSelectOption value={filter.label}>{filter.label}</NativeSelectOption>
                )}
                {labelChoices.map((c) => (
                  <NativeSelectOption key={c.label} value={c.label}>
                    {`${c.label} (${c.count})`}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {(entityChoices.parties.length > 0 || filter.partyId !== '') && (
            <div className="flex flex-col gap-1">
              <Label htmlFor="meeting-filter-party" className="text-xs text-subtle-foreground">
                {t('filters.party')}
              </Label>
              <NativeSelect
                id="meeting-filter-party"
                size="sm"
                className="w-full [&_select]:max-md:min-h-11"
                value={filter.partyId}
                onChange={(e) => setFilter((cur) => ({ ...cur, partyId: e.target.value }))}
              >
                <NativeSelectOption value="">{t('filters.all')}</NativeSelectOption>
                {filter.partyId !== '' && !entityChoices.parties.some((c) => c.id === filter.partyId) && (
                  <NativeSelectOption value={filter.partyId}>{filter.partyId}</NativeSelectOption>
                )}
                {entityChoices.parties.map((c) => (
                  <NativeSelectOption key={c.id} value={c.id}>
                    {`${c.name} (${c.count})`}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {(entityChoices.deals.length > 0 || filter.dealId !== '') && (
            <div className="flex flex-col gap-1">
              <Label htmlFor="meeting-filter-deal" className="text-xs text-subtle-foreground">
                {t('filters.deal')}
              </Label>
              <NativeSelect
                id="meeting-filter-deal"
                size="sm"
                className="w-full [&_select]:max-md:min-h-11"
                value={filter.dealId}
                onChange={(e) => setFilter((cur) => ({ ...cur, dealId: e.target.value }))}
              >
                <NativeSelectOption value="">{t('filters.all')}</NativeSelectOption>
                {filter.dealId !== '' && !entityChoices.deals.some((c) => c.id === filter.dealId) && (
                  <NativeSelectOption value={filter.dealId}>{filter.dealId}</NativeSelectOption>
                )}
                {entityChoices.deals.map((c) => (
                  <NativeSelectOption key={c.id} value={c.id}>
                    {`${c.name} (${c.count})`}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {(entityChoices.projects.length > 0 || filter.projectId !== '') && (
            <div className="flex flex-col gap-1">
              <Label htmlFor="meeting-filter-project" className="text-xs text-subtle-foreground">
                {t('filters.project')}
              </Label>
              <NativeSelect
                id="meeting-filter-project"
                size="sm"
                className="w-full [&_select]:max-md:min-h-11"
                value={filter.projectId}
                onChange={(e) => setFilter((cur) => ({ ...cur, projectId: e.target.value }))}
              >
                <NativeSelectOption value="">{t('filters.all')}</NativeSelectOption>
                {filter.projectId !== '' && !entityChoices.projects.some((c) => c.id === filter.projectId) && (
                  <NativeSelectOption value={filter.projectId}>{filter.projectId}</NativeSelectOption>
                )}
                {entityChoices.projects.map((c) => (
                  <NativeSelectOption key={c.id} value={c.id}>
                    {`${c.name} (${c.count})`}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}
        </div>

        {/* Section 4: Grouping */}
        <div className="space-y-1.5 border-t border-border/60 pt-3">
          <p className="text-xs font-medium text-muted-foreground">{t('filters.sectionGrouping')}</p>
          <div role="group" aria-label={copy.groupByLabel} data-testid="meetings-group-by-switcher" className="flex flex-wrap gap-1.5">
            {MEETING_HUB_GROUP_MODES.map((mode) => {
              const active = groupBy === mode;
              return (
                <Button
                  key={mode}
                  type="button"
                  size="xs"
                  variant={active ? 'secondary' : 'outline'}
                  aria-pressed={active}
                  onClick={() => onGroupByChange(mode)}
                  data-testid={`meetings-group-by-${mode}`}
                  className="max-md:min-h-11"
                >
                  {copy.groupModes[mode]}
                </Button>
              );
            })}
          </div>
        </div>

        {/* Section 5: Saved Views */}
        <div className="space-y-2 border-t border-border/60 pt-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-muted-foreground">{t('filters.sectionSavedViews')}</p>
            <span className="text-xs text-muted-foreground tabular-nums" data-testid="meetings-save-view-counter">
              {copy.saveViewCounter(savedViews.length, MEETING_HUB_SAVED_VIEWS_MAX)}
            </span>
          </div>

          {savedViews.length > 0 && (
            <ul className="space-y-1" data-testid="meetings-saved-views-list">
              {savedViews.map((view) => {
                const isApplied = activeSavedViewId === view.id;
                return (
                  <li key={view.id} className="flex items-center justify-between gap-2">
                    <Button
                      type="button"
                      size="xs"
                      variant={isApplied ? 'secondary' : 'ghost'}
                      aria-pressed={isApplied}
                      className="min-w-0 flex-1 justify-start truncate max-md:min-h-11"
                      onClick={() => handleApply(view)}
                      data-testid={`meetings-saved-view-apply-${view.id}`}
                    >
                      <span className="truncate">{view.name}</span>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      aria-label={copy.deleteSavedViewAria(view.name)}
                      className="shrink-0 text-muted-foreground hover:text-destructive max-md:min-h-11 max-md:min-w-11"
                      onClick={() => handleDelete(view)}
                      data-testid={`meetings-saved-view-delete-${view.id}`}
                    >
                      ×
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}

          {!canSaveViews ? (
            <p className="text-xs text-muted-foreground" data-testid="meetings-save-view-scope-pending">
              {copy.saveViewSignInRequired}
            </p>
          ) : (
            <form className="flex items-center gap-1.5" onSubmit={handleSaveSubmit} data-testid="meetings-save-view-form">
              <Label htmlFor={nameInputId} className="sr-only">
                {copy.saveViewNameLabel}
              </Label>
              <Input
                id={nameInputId}
                type="text"
                value={viewName}
                maxLength={MEETING_HUB_SAVED_VIEW_NAME_MAX}
                placeholder={copy.saveViewNamePlaceholder}
                disabled={atLimit}
                onChange={(e) => {
                  setViewName(e.target.value);
                  if (feedback?.kind === 'error') setFeedback(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && isImeComposing(e)) e.preventDefault();
                }}
                className="min-w-0 flex-1 h-8 max-md:min-h-11"
                data-testid="meetings-save-view-name-input"
              />
              <Button
                type="submit"
                size="xs"
                variant="outline"
                disabled={atLimit}
                className="shrink-0 max-md:min-h-11"
                data-testid="meetings-save-view-submit"
              >
                {copy.saveViewSubmit}
              </Button>
            </form>
          )}

          {atLimit && (
            <p role="status" className="text-xs text-muted-foreground" data-testid="meetings-save-view-limit-warning">
              {copy.saveViewLimitHint(MEETING_HUB_SAVED_VIEWS_MAX)}
            </p>
          )}

          <div role="status" aria-live="polite" data-testid="meetings-save-view-feedback">
            {feedback !== null && (
              <p className={feedback.kind === 'error' ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>
                {feedback.text}
              </p>
            )}
          </div>
        </div>

        {/* Section 6: Compile filtered reel */}
        {canCompileReel && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={reelDisabled}
              aria-label={
                reelDisabled
                  ? copy.compileReelEmptyLabel
                  : copy.compileReelAria(reelCount, reelSelection.totalMatching, reelSelection.capped)
              }
              onClick={() => {
                if (!reelDisabled) {
                  setOpen(false);
                  onCompileFilteredReel(reelSelection);
                }
              }}
              data-testid="meetings-compile-filtered-reel"
              className="max-md:min-h-11"
            >
              {reelDisabled
                ? copy.compileReelEmptyLabel
                : copy.compileReelLabel(reelCount, reelSelection.totalMatching, reelSelection.capped)}
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
