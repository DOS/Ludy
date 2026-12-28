// SPDX-License-Identifier: AGPL-3.0-only
// Shared open-slot finder, inline conflict warnings, and inline Vy scheduling proposals for Unified Calendar Slice 3 (#13333).
// Works 100% deterministically with AI off; when AI is enabled, renders metered Vy proposals inside ProposalSurface
// with 1-click human confirmation (opening the event modal) or dismissal. Zero chatbot triggers or chat drawers.
import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import type {
  CalendarFindOpenSlotsResult,
  CalendarVyScheduleResult,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { useCoworkerNames } from '../../lib/coworker-names.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { safeInternalDeepLink } from './calendar-layout.ts';

export interface CalendarSchedulePanelParticipant {
  readonly userId: string;
  readonly displayName: string;
}

export interface CalendarScheduleSlotSelection {
  readonly startsAt: string;
  readonly endsAt: string;
  readonly attendeeUserIds: readonly string[];
  readonly title?: string | undefined;
}

export interface CalendarSchedulePanelProps {
  readonly slug: string;
  readonly timeZone: string;
  readonly canEditCalendar: boolean;
  readonly durationMin: number;
  readonly onDurationChange: (minutes: number) => void;
  readonly selectedTeammates: readonly CalendarSchedulePanelParticipant[];
  readonly openSlotsResult: CalendarFindOpenSlotsResult | undefined;
  readonly openSlotsLoading: boolean;
  readonly openSlotsError: boolean;
  readonly onRetryOpenSlots: () => void;
  readonly vyResult: CalendarVyScheduleResult | undefined;
  readonly vyLoading: boolean;
  readonly onPickSlot: (selection: CalendarScheduleSlotSelection) => void;
  readonly onRescheduleConflict: (eventId: string, proposedStart?: string, proposedEnd?: string) => void;
  readonly onClose?: (() => void) | undefined;
}

const DURATION_OPTIONS = [15, 30, 45, 60] as const;

function formatSlotWindow(startsAt: string, endsAt: string, locale: string, timeZone: string): string {
  const start = new Date(startsAt);
  const end = new Date(endsAt);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return `${startsAt} - ${endsAt}`;
  }
  try {
    const datePart = new Intl.DateTimeFormat(locale, {
      timeZone,
      weekday: 'short',
      day: '2-digit',
      month: '2-digit',
    }).format(start);
    const timeFmt = new Intl.DateTimeFormat(locale, {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    return `${datePart} · ${timeFmt.format(start)} - ${timeFmt.format(end)}`;
  } catch {
    return `${startsAt} - ${endsAt}`;
  }
}

export function CalendarSchedulePanel({
  slug,
  timeZone,
  canEditCalendar,
  durationMin,
  onDurationChange,
  selectedTeammates,
  openSlotsResult,
  openSlotsLoading,
  openSlotsError,
  onRetryOpenSlots,
  vyResult,
  vyLoading,
  onPickSlot,
  onRescheduleConflict,
  onClose,
}: CalendarSchedulePanelProps) {
  const t = useTranslations('calendarScreen');
  const locale = useLocale();
  const coworkerNames = useCoworkerNames();
  const vyName = coworkerNames.gm;
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());
  const attendeeIds = selectedTeammates.map((m) => m.userId);
  const dismissalScopeKey = `${openSlotsResult?.from ?? ''}|${openSlotsResult?.to ?? ''}|${durationMin}|${attendeeIds.join(',')}`;

  useEffect(() => {
    setDismissedIds(new Set());
  }, [dismissalScopeKey]);

  const dismissProposal = (id: string) => {
    setDismissedIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  };

  const conflicts = openSlotsResult?.conflicts ?? [];
  const slots = openSlotsResult?.slots ?? [];

  const visibleSlotProposals =
    vyResult?.ai === 'used'
      ? vyResult.slotProposals.filter((p) => !dismissedIds.has(p.id))
      : [];
  const visibleRescheduleProposals =
    vyResult?.ai === 'used'
      ? vyResult.rescheduleProposals.filter((p) => !dismissedIds.has(p.id))
      : [];
  const visibleBriefs =
    vyResult?.ai === 'used'
      ? vyResult.preMeetingBriefs.filter((b) => !dismissedIds.has(b.id))
      : [];
  const hasVisibleVyProposals =
    visibleSlotProposals.length > 0 || visibleRescheduleProposals.length > 0 || visibleBriefs.length > 0;

  return (
    <section
      aria-label={t('scheduler.panelTitle')}
      data-testid="calendar-schedule-panel"
      className="flex flex-col gap-4 border-b border-border bg-muted/15 px-3 py-3 md:px-4"
    >
      {/* Header row */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2">
            <ProjectIcon name="clock" className="size-4 text-primary" />
            <h2 className="text-sm font-semibold text-foreground">{t('scheduler.panelTitle')}</h2>
            {openSlotsResult && (
              <Badge variant="secondary" className="text-xs tabular-nums" data-testid="calendar-open-slots-count">
                {t('scheduler.availableCount', { count: String(openSlotsResult.totalAvailable) })}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('scheduler.panelDescription')}</p>
        </div>
        {onClose && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="max-md:min-h-11 max-md:min-w-11"
            aria-label={t('scheduler.closePanel')}
            onClick={onClose}
            data-testid="calendar-schedule-panel-close"
          >
            <ProjectIcon name="remove" className="size-4" />
          </Button>
        )}
      </div>

      {/* Inline conflict warning (deterministic, works with AI off) */}
      {conflicts.length > 0 && (
        <Alert data-testid="calendar-conflicts-banner">
          <AlertDescription className="space-y-2 text-xs">
            <div className="flex items-center gap-1.5 font-semibold text-foreground">
              <ProjectIcon name="alertTriangle" className="size-3.5 text-warning" />
              <span>{t('scheduler.conflictsHeading', { count: String(conflicts.length) })}</span>
            </div>
            <ul className="space-y-1.5">
              {conflicts.slice(0, 4).map((conflict) => (
                <li
                  key={`${conflict.eventId}:${conflict.conflictsWithStartsAt}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/80 px-2.5 py-1.5"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium text-foreground">
                      {t('scheduler.conflictDetail', {
                        title: conflict.title,
                        other: conflict.conflictsWithTitle,
                      })}
                    </p>
                    <p className="text-muted-foreground tabular-nums">
                      {formatSlotWindow(conflict.startsAt, conflict.endsAt, locale, timeZone)}
                    </p>
                  </div>
                  {conflict.editable && canEditCalendar && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="shrink-0 max-md:min-h-11"
                      onClick={() => onRescheduleConflict(conflict.eventId)}
                      data-testid={`calendar-conflict-reschedule-${conflict.eventId}`}
                    >
                      {t('scheduler.rescheduleAction')}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      {/* Duration & participants controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('scheduler.durationLabel')}>
          <span className="text-xs font-medium text-muted-foreground">{t('scheduler.durationLabel')}:</span>
          {DURATION_OPTIONS.map((minutes) => {
            const active = durationMin === minutes;
            return (
              <Button
                key={minutes}
                type="button"
                variant={active ? 'default' : 'outline'}
                size="sm"
                aria-pressed={active}
                className="h-7 px-2.5 text-xs tabular-nums max-md:min-h-11"
                onClick={() => onDurationChange(minutes)}
                data-testid={`calendar-slot-duration-${minutes}`}
              >
                {t('scheduler.durationMinutes', { minutes: String(minutes) })}
              </Button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">{t('scheduler.participantsLabel')}:</span>
          <Badge variant="secondary" className="text-xs">
            {t('scheduler.youLabel')}
          </Badge>
          {selectedTeammates.map((member) => (
            <Badge key={member.userId} variant="outline" className="text-xs">
              {member.displayName}
            </Badge>
          ))}
        </div>
      </div>

      {/* Deterministic shared open slots list */}
      {openSlotsError ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs">
          <span className="text-destructive">{t('scheduler.loadError')}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            onClick={onRetryOpenSlots}
          >
            {t('retry')}
          </Button>
        </div>
      ) : openSlotsLoading && !openSlotsResult ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : slots.length === 0 ? (
        <p
          className="rounded-lg border border-dashed border-border bg-background/60 px-3 py-3 text-xs text-muted-foreground"
          data-testid="calendar-open-slots-empty"
        >
          {t('scheduler.emptySlots')}
        </p>
      ) : (
        <div
          className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3"
          data-testid="calendar-open-slots-list"
        >
          {slots.slice(0, 9).map((slot, index) => {
            const periodLabel =
              slot.timeOfDay === 'morning'
                ? t('scheduler.timeOfDayMorning')
                : slot.timeOfDay === 'afternoon'
                  ? t('scheduler.timeOfDayAfternoon')
                  : t('scheduler.timeOfDayOther');
            return (
              <button
                key={`${slot.start}:${slot.end}`}
                type="button"
                disabled={!canEditCalendar}
                onClick={() =>
                  onPickSlot({
                    startsAt: slot.start,
                    endsAt: slot.end,
                    attendeeUserIds: attendeeIds,
                  })
                }
                data-testid={`calendar-open-slot-btn-${index}`}
                className={cn(
                  'flex min-h-11 items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2 text-left text-xs transition-colors focus-visible:outline-2 focus-visible:outline-ring',
                  canEditCalendar
                    ? 'cursor-pointer hover:border-primary/50 hover:bg-primary/5'
                    : 'cursor-default opacity-75',
                )}
              >
                <div className="min-w-0">
                  <p className="truncate font-medium text-foreground tabular-nums">
                    {formatSlotWindow(slot.start, slot.end, locale, timeZone)}
                  </p>
                  <p className="text-muted-foreground">{periodLabel}</p>
                </div>
                {canEditCalendar && (
                  <span className="shrink-0 font-medium text-primary">
                    {t('scheduler.pickSlotAction')}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Metered Vy scheduling proposals (strictly hidden when AI is off) */}
      {vyLoading && !vyResult && (
        <Skeleton className="h-20 w-full" data-testid="calendar-vy-loading" />
      )}

      {vyResult?.ai === 'budget' && (
        <p className="text-xs text-muted-foreground" data-testid="calendar-vy-budget-notice">
          {t('scheduler.vyBudgetNotice')}
        </p>
      )}

      {vyResult?.ai === 'busy' && (
        <p className="text-xs text-muted-foreground" data-testid="calendar-vy-busy-notice">
          {t('scheduler.vyBusyNotice')}
        </p>
      )}

      {hasVisibleVyProposals && (
        <div className="space-y-2.5" data-testid="calendar-vy-proposals-section">
          <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
            {visibleSlotProposals.map((proposal) => (
              <ProposalSurface
                key={proposal.id}
                proposed
                data-testid={`calendar-vy-slot-proposal-${proposal.id}`}
                className="space-y-2.5 p-3"
              >
                <CoworkerAttribution
                  coworker="gm"
                  title={t('scheduler.vySlotLabel')}
                  badgeLabel={t('scheduler.vyProposalBadge')}
                  tag="ai"
                  source={t('scheduler.vyNotice', { name: vyName })}
                />
                <div className="space-y-1">
                  <p className="text-sm font-medium text-foreground tabular-nums">
                    {formatSlotWindow(proposal.start, proposal.end, locale, timeZone)}
                  </p>
                  {proposal.titleSuggestion && (
                    <p className="text-xs font-medium text-foreground">{proposal.titleSuggestion}</p>
                  )}
                  <p className="text-xs text-muted-foreground">{proposal.reason}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {canEditCalendar && (
                    <Button
                      type="button"
                      size="sm"
                      className="max-md:min-h-11"
                      onClick={() =>
                        onPickSlot({
                          startsAt: proposal.start,
                          endsAt: proposal.end,
                          attendeeUserIds:
                            proposal.attendeeUserIds.length > 0 ? proposal.attendeeUserIds : attendeeIds,
                          title: proposal.titleSuggestion || undefined,
                        })
                      }
                      data-testid={`calendar-vy-approve-slot-${proposal.id}`}
                    >
                      {t('scheduler.vyApproveSlot')}
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="max-md:min-h-11"
                    onClick={() => dismissProposal(proposal.id)}
                    data-testid={`calendar-vy-dismiss-${proposal.id}`}
                  >
                    {t('scheduler.vyDismiss')}
                  </Button>
                </div>
              </ProposalSurface>
            ))}

            {visibleRescheduleProposals.map((proposal) => (
              <ProposalSurface
                key={proposal.id}
                proposed
                data-testid={`calendar-vy-reschedule-proposal-${proposal.id}`}
                className="space-y-2.5 p-3"
              >
                <CoworkerAttribution
                  coworker="gm"
                  title={t('scheduler.vyRescheduleLabel')}
                  badgeLabel={t('scheduler.vyProposalBadge')}
                  tag="ai"
                  source={t('scheduler.vyNotice', { name: vyName })}
                />
                <div className="space-y-1">
                  <p className="text-sm font-medium text-foreground">{proposal.eventTitle}</p>
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {`${formatSlotWindow(proposal.currentStartsAt, proposal.currentEndsAt, locale, timeZone)} -> ${formatSlotWindow(proposal.proposedStart, proposal.proposedEnd, locale, timeZone)}`}
                  </p>
                  <p className="text-xs text-muted-foreground">{proposal.reason}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {canEditCalendar && (
                    <Button
                      type="button"
                      size="sm"
                      className="max-md:min-h-11"
                      onClick={() =>
                        onRescheduleConflict(
                          proposal.eventId,
                          proposal.proposedStart,
                          proposal.proposedEnd,
                        )
                      }
                      data-testid={`calendar-vy-approve-reschedule-${proposal.id}`}
                    >
                      {t('scheduler.vyApproveReschedule')}
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="max-md:min-h-11"
                    onClick={() => dismissProposal(proposal.id)}
                    data-testid={`calendar-vy-dismiss-${proposal.id}`}
                  >
                    {t('scheduler.vyDismiss')}
                  </Button>
                </div>
              </ProposalSurface>
            ))}

            {visibleBriefs.map((brief) => {
              const safeHref = safeInternalDeepLink(slug, brief.href);
              return (
                <ProposalSurface
                  key={brief.id}
                  proposed
                  data-testid={`calendar-vy-brief-${brief.id}`}
                  className="space-y-2 p-3"
                >
                  <CoworkerAttribution
                    coworker="gm"
                    title={t('scheduler.vyBriefLabel')}
                    badgeLabel={t('scheduler.vyProposalBadge')}
                    tag="ai"
                  />
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-foreground">{brief.eventTitle}</p>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {formatSlotWindow(brief.startsAt, brief.endsAt, locale, timeZone)}
                    </p>
                    <p className="text-xs text-foreground">{brief.summary}</p>
                    {brief.talkingPoints.length > 0 && (
                      <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                        {brief.talkingPoints.map((point, idx) => (
                          <li key={idx}>{point}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {safeHref && (
                      <Link
                        to={safeHref}
                        className="inline-flex min-h-8 items-center gap-1 text-xs font-medium text-primary hover:underline max-md:min-h-11"
                      >
                        <span>{t('scheduler.vyOpenBriefLink')}</span>
                        <ProjectIcon name="chevronRight" className="size-3" />
                      </Link>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="max-md:min-h-11"
                      onClick={() => dismissProposal(brief.id)}
                      data-testid={`calendar-vy-dismiss-${brief.id}`}
                    >
                      {t('scheduler.vyDismiss')}
                    </Button>
                  </div>
                </ProposalSurface>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
