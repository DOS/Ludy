// SPDX-License-Identifier: AGPL-3.0-only
// Compact Daily Meeting Ritual Bar ("Hom nay & Viec sau hop") for the Web Meetings Hub (#12634, Initiative 4F-3).
// Reuses the shared today.facts query (staleTime: 60_000) to surface up to 3 actionable today meetings
// with 1-click Record Now / Open Meeting and inline deterministic pre-meeting brief preview (zero extra RPC
// on expand, 100% AI-off), paired with the live post-meeting follow-up queue pill and 1-click tab jumps.
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale } from 'use-intl';
import {
  groupedAmount,
  type MeetingListItem,
  type MeetingsTodayFacts,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { useFormat } from '../i18n/provider.tsx';
import { vietnamDayForMs } from '../lib/meeting-prep-copy.ts';
import {
  buildMeetingsDailyRitual,
  getMeetingsDailyRitualCopy,
  isSafeDailyRitualRouteId,
  resolveDailyRitualLocale,
  type DailyRitualTimeBadge,
  type MeetingsDailyRitualUpcomingInput,
} from '../lib/meetings-daily-ritual.ts';

const LIVE_STATUS_TICK_MS = 30_000;

export interface MeetingsDailyRitualBarProps {
  readonly slug: string;
  readonly todayFacts: MeetingsTodayFacts | null | undefined;
  readonly upcomingAgenda: MeetingsDailyRitualUpcomingInput | null | undefined;
  readonly meetings: readonly MeetingListItem[];
  readonly serverTotalOpenActions?: number | undefined;
  readonly openActionsFilterActive: boolean;
  readonly onToggleOpenActionsFilter: () => void;
  readonly onOpenTodayTab: () => void;
  readonly onOpenActionsTab: () => void;
  readonly onVietnamDayChange?: (() => void) | undefined;
  readonly todayDataUpdatedAt?: number | undefined;
  readonly canRecord?: boolean | undefined;
  readonly hasCalendarProviders?: boolean | undefined;
  readonly nowMs?: number | undefined;
}

function statusBadgeVariant(status: DailyRitualTimeBadge): 'success' | 'warning' | 'outline' {
  if (status === 'in_progress') return 'success';
  if (status === 'starting_soon') return 'warning';
  return 'outline';
}

export function MeetingsDailyRitualBar({
  slug,
  todayFacts,
  upcomingAgenda,
  meetings,
  serverTotalOpenActions,
  openActionsFilterActive,
  onToggleOpenActionsFilter,
  onOpenTodayTab,
  onOpenActionsTab,
  onVietnamDayChange,
  todayDataUpdatedAt,
  canRecord = true,
  hasCalendarProviders = true,
  nowMs,
}: MeetingsDailyRitualBarProps) {
  const locale = resolveDailyRitualLocale(useLocale());
  const copy = getMeetingsDailyRitualCopy(locale);
  const f = useFormat();
  const idPrefix = useId();
  const cleanSlug = slug.trim();
  const hasValidSlug = isSafeDailyRitualRouteId(cleanSlug);

  const [trackedSlug, setTrackedSlug] = useState(slug);
  const [expandedBriefIds, setExpandedBriefIds] = useState<ReadonlySet<string>>(() => new Set());
  if (trackedSlug !== slug) {
    setTrackedSlug(slug);
    setExpandedBriefIds(new Set());
  }

  const [liveNowMs, setLiveNowMs] = useState<number>(() => nowMs ?? Date.now());
  const effectiveNowMs = nowMs ?? liveNowMs;

  const ritual = useMemo(
    () =>
      buildMeetingsDailyRitual({
        todayFacts,
        upcomingAgenda,
        meetings,
        serverTotalOpenActions,
        canConnectCalendar: canRecord && hasCalendarProviders,
        nowMs: effectiveNowMs,
      }),
    [todayFacts, upcomingAgenda, meetings, serverTotalOpenActions, canRecord, hasCalendarProviders, effectiveNowMs],
  );

  const hasTodayItems = ritual.todayItems.length > 0;
  const shouldTickClock = nowMs === undefined && (hasTodayItems || ritual.calendarEnabled === true);
  const lastVnDayRef = useRef<string>(vietnamDayForMs(effectiveNowMs));
  const lastRolloverTriggeredDayRef = useRef<string | null>(null);
  const onVietnamDayChangeRef = useRef(onVietnamDayChange);
  onVietnamDayChangeRef.current = onVietnamDayChange;
  useEffect(() => {
    if (!shouldTickClock) return;
    const checkDayRollover = (currentMs: number) => {
      const currentVnDay = vietnamDayForMs(currentMs);
      const staleDataDay =
        typeof todayDataUpdatedAt === 'number' &&
        todayDataUpdatedAt > 0 &&
        vietnamDayForMs(todayDataUpdatedAt) !== currentVnDay;
      const tickedAcrossMidnight = currentVnDay !== lastVnDayRef.current;
      if (tickedAcrossMidnight) {
        lastVnDayRef.current = currentVnDay;
      }
      if (
        (staleDataDay || tickedAcrossMidnight) &&
        lastRolloverTriggeredDayRef.current !== currentVnDay
      ) {
        lastRolloverTriggeredDayRef.current = currentVnDay;
        onVietnamDayChangeRef.current?.();
      }
    };
    checkDayRollover(Date.now());
    const id = setInterval(() => {
      const nextMs = Date.now();
      setLiveNowMs(nextMs);
      checkDayRollover(nextMs);
    }, LIVE_STATUS_TICK_MS);
    return () => {
      clearInterval(id);
    };
  }, [shouldTickClock, todayDataUpdatedAt]);

  if (!ritual.visible) {
    return null;
  }

  if (ritual.showCalendarSetupPrompt) {
    return (
      <section
        role="region"
        aria-label={copy.regionLabel}
        data-testid="meetings-daily-ritual-bar"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/25 px-3 py-2 text-xs text-muted-foreground"
      >
        <p data-testid="meetings-ritual-setup-prompt" className="min-w-0">
          {copy.setupPromptText}
        </p>
        {hasValidSlug && canRecord && (
          <Link
            to="/$slug/settings/sales"
            params={{ slug: cleanSlug }}
            hash="booking-settings"
            data-testid="meetings-ritual-connect-calendar"
            className="inline-flex shrink-0 items-center font-medium text-link underline-offset-4 hover:underline max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            {copy.setupPromptLink}
          </Link>
        )}
      </section>
    );
  }

  const toggleBrief = (agendaId: string) => {
    setExpandedBriefIds((prev) => {
      const next = new Set(prev);
      if (next.has(agendaId)) {
        next.delete(agendaId);
      } else {
        next.add(agendaId);
      }
      return next;
    });
  };

  return (
    <section
      role="region"
      aria-label={copy.regionLabel}
      data-testid="meetings-daily-ritual-bar"
      className="space-y-3 rounded-lg border border-border bg-card/70 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground" data-testid="meetings-ritual-heading">
            {copy.heading}
          </h2>
          {ritual.displayOpenActionsCount > 0 && (
            <Badge
              variant="warning"
              className="shrink-0 tabular-nums"
              data-testid="meetings-ritual-open-actions-count"
            >
              {copy.openActionsCount(ritual.displayOpenActionsCount)}
            </Badge>
          )}
          {ritual.loadedOpenMeetingsCount > 0 && (
            <span
              className="text-xs text-muted-foreground tabular-nums"
              data-testid="meetings-ritual-open-meetings-count"
            >
              {copy.loadedOpenMeetingsCount(
                ritual.loadedOpenMeetingsCount,
                ritual.hasMoreServerOpenActions,
              )}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {(ritual.displayOpenActionsCount > 0 || openActionsFilterActive) && (
            <Button
              type="button"
              size="sm"
              variant={openActionsFilterActive ? 'secondary' : 'outline'}
              aria-pressed={openActionsFilterActive}
              onClick={onToggleOpenActionsFilter}
              data-testid="meetings-ritual-filter-open"
              className="h-8 rounded-full px-3 text-xs max-md:min-h-11 pointer-coarse:min-h-11"
            >
              {copy.filterOpenActions}
            </Button>
          )}
          {ritual.displayOpenActionsCount > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onOpenActionsTab}
              data-testid="meetings-ritual-open-actions-tab"
              className="h-8 rounded-full px-3 text-xs max-md:min-h-11 pointer-coarse:min-h-11"
            >
              {copy.openActionsQueue}
            </Button>
          )}
          {(ritual.calendarEnabled === true || ritual.todayItems.length > 0) && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={onOpenTodayTab}
              data-testid="meetings-ritual-open-today-tab"
              className="h-8 px-2.5 text-xs text-muted-foreground hover:text-foreground max-md:min-h-11 pointer-coarse:min-h-11"
            >
              {copy.viewTodaySchedule}
            </Button>
          )}
        </div>
      </div>

      {ritual.todayItems.length > 0 && (
        <div className="space-y-1.5">
          <ul
            aria-label={copy.todayListLabel}
            data-testid="meetings-ritual-today-list"
            className="divide-y divide-border/70 rounded-md border border-border/80 bg-background/80"
          >
            {ritual.todayItems.map((item, idx) => {
              const titleId = `${idPrefix}-title-${idx}`;
              const panelId = `${idPrefix}-brief-${idx}`;
              const displayTitle = item.displayTitle !== '' ? item.displayTitle : copy.untitledMeeting;
              const startLabel = f.time(item.startsAt).trim();
              const endLabel = f.time(item.endsAt).trim();
              const timeRangeLabel =
                startLabel !== '' && endLabel !== ''
                  ? `${startLabel} - ${endLabel}`
                  : startLabel || endLabel;
              const isExpanded = expandedBriefIds.has(item.agendaId);
              const hasBrief = item.brief !== null && item.brief.hasContent;

              return (
                <li
                  key={item.agendaId}
                  data-testid="meetings-ritual-today-item"
                  className="space-y-2 px-3 py-2 text-sm"
                >
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
                    {timeRangeLabel !== '' && (
                      <span
                        className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums"
                        data-testid="meetings-ritual-time-range"
                      >
                        {timeRangeLabel}
                      </span>
                    )}
                    <Badge
                      variant={statusBadgeVariant(item.statusBadge)}
                      className="shrink-0"
                      data-testid="meetings-ritual-status-badge"
                      data-status={item.statusBadge}
                    >
                      {copy.statusLabels[item.statusBadge]}
                    </Badge>
                    <span
                      id={titleId}
                      className="min-w-0 flex-1 break-words font-medium text-foreground"
                      data-testid="meetings-ritual-item-title"
                    >
                      {displayTitle}
                    </span>
                    <div className="ml-auto flex flex-wrap items-center gap-1.5">
                      {hasBrief && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          aria-expanded={isExpanded}
                          aria-controls={panelId}
                          aria-describedby={titleId}
                          onClick={() => toggleBrief(item.agendaId)}
                          data-testid="meetings-ritual-brief-toggle"
                          className="h-8 px-2.5 text-xs max-md:min-h-11 pointer-coarse:min-h-11"
                        >
                          {isExpanded ? copy.hideBriefPreview : copy.showBriefPreview}
                        </Button>
                      )}
                      {item.recordedMeetingId !== null ? (
                        hasValidSlug ? (
                          <Link
                            to="/$slug/meetings/$id"
                            params={{ slug: cleanSlug, id: item.recordedMeetingId }}
                            aria-describedby={titleId}
                            data-testid="meetings-ritual-open-meeting"
                            className={buttonVariants({
                              variant: 'outline',
                              size: 'sm',
                              className: 'h-8 text-xs max-md:min-h-11 pointer-coarse:min-h-11',
                            })}
                          >
                            {copy.openMeeting}
                          </Link>
                        ) : null
                      ) : hasValidSlug && canRecord ? (
                        <Link
                          to="/$slug/meetings/record"
                          params={{ slug: cleanSlug }}
                          search={{ title: item.recordTitleParam, agendaId: item.agendaId }}
                          aria-describedby={titleId}
                          data-testid="meetings-ritual-record-now"
                          className={buttonVariants({
                            variant: 'secondary',
                            size: 'sm',
                            className: 'h-8 text-xs max-md:min-h-11 pointer-coarse:min-h-11',
                          })}
                        >
                          {copy.recordNow}
                        </Link>
                      ) : null}
                    </div>
                  </div>

                  {hasBrief && isExpanded && item.brief !== null && (
                    <div
                      id={panelId}
                      data-testid="meetings-ritual-brief-panel"
                      className="space-y-2 rounded-md border border-border/70 bg-muted/30 p-2.5 text-xs"
                    >
                      {(item.brief.previousTitle !== null || item.brief.customerName !== null) && (
                        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                          {item.brief.previousTitle !== null && (
                            <span>{copy.briefPreviousPrefix(item.brief.previousTitle)}</span>
                          )}
                          {item.brief.customerName !== null && (
                            <span>{copy.briefCustomerPrefix(item.brief.customerName)}</span>
                          )}
                        </p>
                      )}

                      {item.brief.decisions.length > 0 && (
                        <div className="space-y-1" data-testid="meetings-ritual-brief-decisions">
                          <p className="font-medium text-foreground">{copy.briefDecisionsHeading}</p>
                          <ul className="list-disc space-y-0.5 pl-4 text-foreground">
                            {item.brief.decisions.map((decision, dIdx) => (
                              <li key={`${item.agendaId}-dec-${dIdx}`} className="break-words">
                                {decision}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {item.brief.openItems.length > 0 && (
                        <div className="space-y-1" data-testid="meetings-ritual-brief-actions">
                          <p className="font-medium text-foreground">{copy.briefOpenItemsHeading}</p>
                          <ul className="list-disc space-y-0.5 pl-4 text-foreground">
                            {item.brief.openItems.map((action, aIdx) => (
                              <li key={`${item.agendaId}-act-${aIdx}`} className="break-words">
                                <span>{action.title}</span>
                                {action.due !== null && (
                                  <span className="ml-1.5 text-muted-foreground tabular-nums">
                                    {`(${copy.briefDuePrefix(f.date(action.due))})`}
                                  </span>
                                )}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {item.brief.deals.length > 0 && (
                        <div className="space-y-1" data-testid="meetings-ritual-brief-deals">
                          <p className="font-medium text-foreground">{copy.briefDealsHeading}</p>
                          <ul className="list-disc space-y-0.5 pl-4 text-foreground">
                            {item.brief.deals.map((deal, dealIdx) => {
                              const details = [
                                deal.stage !== '' ? deal.stage : null,
                                deal.amount !== null ? `${groupedAmount(deal.amount)} VND` : null,
                              ].filter((part): part is string => part !== null);
                              return (
                                <li key={`${item.agendaId}-deal-${dealIdx}`} className="break-words">
                                  <span>{deal.title}</span>
                                  {details.length > 0 && (
                                    <span className="ml-1.5 text-muted-foreground tabular-nums">
                                      {`(${details.join(' · ')})`}
                                    </span>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      )}

                      {item.brief.hasAdditionalContext && (
                        <p className="text-muted-foreground" data-testid="meetings-ritual-brief-extra-context">
                          {copy.briefAdditionalContextNote}
                        </p>
                      )}

                      {item.brief.omittedCount > 0 && (
                        <p className="text-muted-foreground">
                          {copy.briefMoreNote(item.brief.omittedCount)}
                        </p>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {ritual.totalTodayCount > ritual.todayItems.length && (
            <p className="text-xs text-muted-foreground tabular-nums" data-testid="meetings-ritual-today-overflow">
              {copy.todayOverflowNote(ritual.todayItems.length, ritual.totalTodayCount)}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
