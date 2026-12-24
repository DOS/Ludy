// SPDX-License-Identifier: AGPL-3.0-only
// Responsive Meetings Hub Smart Views bar (#12523):
// 9 deterministic smart chips with live counts, org+user Saved Views CRUD popover (cap 8),
// list grouping switcher (none / date_bucket / link_status), and 1-click Compile Filtered Reel CTA.
// Works 100% with AI off; never adds coworker chat buttons.
import { useId, useState, type FormEvent } from 'react';
import { useLocale } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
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

export interface MeetingHubSmartViewsBarProps {
  readonly activeChip: MeetingSmartChip;
  readonly counts: MeetingSmartChipCounts;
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
}

export function MeetingHubSmartViewsBar({
  activeChip,
  counts,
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
}: MeetingHubSmartViewsBarProps) {
  const locale = resolveHubViewsLocale(useLocale());
  const copy = getMeetingHubViewsCopy(locale);
  const f = useFormat();
  const instanceId = useId();
  const nameInputId = `meeting-hub-view-name-${instanceId}`;
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [viewName, setViewName] = useState('');
  const [feedback, setFeedback] = useState<{ kind: 'error' | 'status'; text: string } | null>(null);
  const atLimit = savedViews.length >= MEETING_HUB_SAVED_VIEWS_MAX;

  const handleChipClick = (chip: MeetingSmartChip) => {
    if (chip === 'all') {
      onSelectChip('all');
      return;
    }
    onSelectChip(activeChip === chip ? 'all' : chip);
  };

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
      if (popoverOpen) {
        setFeedback({ kind: 'error', text: copy.saveErrors[result.reason] });
      }
      return;
    }
    if (popoverOpen) {
      setFeedback({ kind: 'status', text: copy.deletedSuccess(view.name) });
    }
  };

  const handleApply = (view: MeetingHubSavedView) => {
    onApplySavedView(view);
    setPopoverOpen(false);
  };

  const reelCount = reelSelection.meetingIds.length;
  const reelDisabled = reelCount === 0;

  return (
    <section
      role="region"
      aria-label={copy.regionLabel}
      data-testid="meetings-smart-views-bar"
      className="space-y-2.5 rounded-lg border border-border bg-card/60 p-3"
    >
      {/* Row 1: 9 Deterministic Smart Chips with O(N) live counts */}
      <div
        role="group"
        aria-label={copy.smartChipsGroupLabel}
        data-testid="meetings-smart-chips"
        className="flex flex-wrap items-center gap-1.5"
      >
        {MEETING_SMART_CHIPS.map((chip) => {
          const isActive = activeChip === chip;
          const count = counts[chip];
          const isSignal = (chip === 'needs_attention' || chip === 'expiring_audio') && count > 0;
          return (
            <Button
              key={chip}
              type="button"
              size="sm"
              variant={isActive ? 'secondary' : 'outline'}
              aria-pressed={isActive}
              onClick={() => handleChipClick(chip)}
              data-testid={`meetings-smart-chip-${chip}`}
              className={`h-8 rounded-full px-3 text-xs max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50${
                !isActive && isSignal ? ' border-warning/60 text-foreground' : ''
              }`}
            >
              <span>{copy.chips[chip]}</span>
              <span
                className="ml-1.5 rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground"
                data-testid={`meetings-smart-chip-count-${chip}`}
              >
                {f.number(count)}
              </span>
            </Button>
          );
        })}
      </div>

      {/* Row 2: Saved Views, Grouping Switcher, and 1-click Compile Filtered Reel CTA */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {savedViews.length > 0 && (
            <div
              role="group"
              aria-label={copy.savedViewsLabel}
              data-testid="meetings-saved-views-list"
              className="flex flex-wrap items-center gap-1.5"
            >
              {savedViews.map((view) => {
                const isApplied = activeSavedViewId === view.id;
                return (
                  <div
                    key={view.id}
                    className="inline-flex items-center rounded-full border border-border bg-background"
                    data-testid={`meetings-saved-view-item-${view.id}`}
                  >
                    <button
                      type="button"
                      aria-pressed={isApplied}
                      aria-label={copy.applySavedViewAria(view.name)}
                      onClick={() => handleApply(view)}
                      data-testid={`meetings-saved-view-apply-${view.id}`}
                      className={`inline-flex h-8 max-w-[12rem] items-center truncate rounded-l-full px-2.5 text-xs font-medium transition-colors max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:z-10 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 ${
                        isApplied
                          ? 'bg-secondary text-secondary-foreground'
                          : 'text-foreground hover:bg-muted/60'
                      }`}
                    >
                      <span className="truncate">{view.name}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={copy.deleteSavedViewAria(view.name)}
                      onClick={() => handleDelete(view)}
                      data-testid={`meetings-saved-view-delete-${view.id}`}
                      className="inline-flex h-8 w-7 items-center justify-center rounded-r-full border-l border-border/60 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 focus-visible:z-10 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                    >
                      <span aria-hidden="true">×</span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <Popover
            open={popoverOpen}
            onOpenChange={(nextOpen) => {
              setPopoverOpen(nextOpen);
              setFeedback(null);
            }}
          >
            <PopoverTrigger
              data-testid="meetings-save-view-trigger"
              render={
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 text-xs max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                />
              }
            >
              {copy.saveViewTrigger(savedViews.length, MEETING_HUB_SAVED_VIEWS_MAX)}
            </PopoverTrigger>
            <PopoverContent align="start" data-testid="meetings-save-view-popover" className="w-80 space-y-3">
              <PopoverTitle>{copy.saveViewTitle}</PopoverTitle>
              <p className="text-xs text-muted-foreground" data-testid="meetings-save-view-counter">
                {copy.saveViewCounter(savedViews.length, MEETING_HUB_SAVED_VIEWS_MAX)}
              </p>

              {!canSaveViews ? (
                <p className="text-xs text-muted-foreground" data-testid="meetings-save-view-scope-pending">
                  {copy.saveViewSignInRequired}
                </p>
              ) : (
                <form className="space-y-2" onSubmit={handleSaveSubmit} data-testid="meetings-save-view-form">
                  <div className="space-y-1">
                    <Label htmlFor={nameInputId} className="text-xs">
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
                        if (e.key === 'Enter' && isImeComposing(e)) {
                          e.preventDefault();
                        }
                      }}
                      className="max-md:min-h-11"
                      data-testid="meetings-save-view-name-input"
                    />
                  </div>

                  {atLimit && (
                    <p
                      role="status"
                      className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs text-foreground"
                      data-testid="meetings-save-view-limit-warning"
                    >
                      {copy.saveViewLimitHint(MEETING_HUB_SAVED_VIEWS_MAX)}
                    </p>
                  )}

                  <Button
                    type="submit"
                    size="sm"
                    disabled={atLimit}
                    className="w-full max-md:min-h-11 pointer-coarse:min-h-11"
                    data-testid="meetings-save-view-submit"
                  >
                    {copy.saveViewSubmit}
                  </Button>
                </form>
              )}

              <div role="status" aria-live="polite" data-testid="meetings-save-view-feedback">
                {feedback !== null && (
                  <p className={feedback.kind === 'error' ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>
                    {feedback.text}
                  </p>
                )}
              </div>

              <div className="space-y-1.5 border-t border-border pt-2">
                {savedViews.length === 0 ? (
                  <p className="text-xs text-muted-foreground" data-testid="meetings-save-view-empty">
                    {copy.saveViewEmptyList}
                  </p>
                ) : (
                  <ul className="space-y-1">
                    {savedViews.map((view) => (
                      <li key={view.id} className="flex items-center justify-between gap-2">
                        <Button
                          type="button"
                          size="xs"
                          variant={activeSavedViewId === view.id ? 'secondary' : 'ghost'}
                          className="min-w-0 flex-1 justify-start truncate max-md:min-h-11"
                          onClick={() => handleApply(view)}
                          data-testid={`meetings-popover-saved-apply-${view.id}`}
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
                          data-testid={`meetings-popover-saved-delete-${view.id}`}
                        >
                          ×
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </PopoverContent>
          </Popover>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={copy.groupByLabel}
            data-testid="meetings-group-by-switcher"
            className="flex flex-wrap items-center gap-1"
          >
            {MEETING_HUB_GROUP_MODES.map((mode) => {
              const active = groupBy === mode;
              return (
                <Button
                  key={mode}
                  type="button"
                  size="sm"
                  variant={active ? 'secondary' : 'outline'}
                  aria-pressed={active}
                  onClick={() => onGroupByChange(mode)}
                  data-testid={`meetings-group-by-${mode}`}
                  className="h-8 text-xs max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  {copy.groupModes[mode]}
                </Button>
              );
            })}
          </div>

          {canCompileReel && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={reelDisabled}
              aria-label={
                reelDisabled
                  ? copy.compileReelEmptyLabel
                  : copy.compileReelAria(reelCount, reelSelection.totalMatching, reelSelection.capped)
              }
              title={
                reelSelection.capped
                  ? copy.compileReelCappedTitle(reelCount, reelSelection.totalMatching)
                  : undefined
              }
              onClick={() => {
                if (!reelDisabled) onCompileFilteredReel(reelSelection);
              }}
              data-testid="meetings-compile-filtered-reel"
              className="h-8 text-xs max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              {reelDisabled
                ? copy.compileReelEmptyLabel
                : copy.compileReelLabel(reelCount, reelSelection.totalMatching, reelSelection.capped)}
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}
