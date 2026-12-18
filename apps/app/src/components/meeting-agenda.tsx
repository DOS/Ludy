// SPDX-License-Identifier: AGPL-3.0-only
// A member's own Google Calendar meetings, read to suggest "record this meeting" (Meetings B1, #3165). Two small pieces:
//   - TodayAgenda, on the meetings list: today's events of the member's own calendar, each with "Ghi cuộc họp này", which only opens the normal record screen with the title filled in (its
//     consent step always runs); an event already recorded shows the meeting. Off until the member switches the read on in Settings.
//   - AgendaAttach, on a meeting the member recorded: "Gắn vào sự kiện lịch này?" when exactly one event overlaps the recording (within 15 minutes), or the event the meeting is linked to.
// Nothing here uses a model, starts a recording or joins a call; a person clicks every step, and the events are the member's alone (the server's row security).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  AGENDA_PREP_ACTIONS_MAX,
  AGENDA_PREP_DECISIONS_MAX,
  joinServiceFromUrl,
  safeJoinUrl,
  vnDateOf,
  type AgendaEvent,
  type AgendaPrep,
  type AgendaPrepItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, Empty, ErrorText } from './ui.tsx';
import { meetingsInstalled } from './linked-meetings.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  TODAY_AGENDA_FILTERS,
  UPCOMING_AGENDA_FILTERS,
  countTodayAgendaItems,
  countUpcomingAgendaItems,
  filterTodayAgendaItems,
  filterUpcomingAgendaEvents,
  formatBriefPrepPlainText,
  formatUpcomingPrepPlainText,
  getAgendaTimeStatus,
  matchesUpcomingAgendaSearch,
  vietnamDayForMs,
  type AgendaTimeStatus,
  type TodayAgendaFilter,
  type UpcomingAgendaFilter,
} from '../lib/meeting-prep-copy.ts';
import type { OpenActionMemberLike } from '../lib/open-actions-filters.ts';
import { AgendaBrief, BriefBody, PrepCopyButton } from './meeting-brief.tsx';
import { ContactMeetingFacts } from './contact-meeting-facts.tsx';
import { SmoothDisclosure } from './smooth-disclosure.tsx';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import '../styles/meetings-detail-ux.css';

const LIVE_STATUS_TICK_MS = 30_000;
const EMPTY_MEMBERS: readonly OpenActionMemberLike[] = [];

// Where a join address leads, by its host: the badge names the service, never the address.
export function joinService(url: string | null): 'meet' | 'zoom' | 'teams' | null {
  return joinServiceFromUrl(url);
}

// Local calendar YYYY-MM-DD of an instant so f.date matches f.weekdayShort and f.time in the viewer's time zone.
function localDayOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const refreshAgenda = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.agenda.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.agenda.prep.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.today.key() });
};

function AgendaTimeBadge({ status }: { status: AgendaTimeStatus }) {
  const t = useTranslations('meetings.agenda');
  if (status === 'in_progress') {
    return (
      <Badge variant="success" data-testid="meeting-agenda-status-in-progress">
        {t('statusInProgress')}
      </Badge>
    );
  }
  if (status === 'starting_soon') {
    return (
      <Badge variant="warning" data-testid="meeting-agenda-status-starting-soon">
        {t('statusStartingSoon')}
      </Badge>
    );
  }
  return null;
}

// One event: its time, its title, the service of its join address and how many people are invited. `titleId` names the title for a link of the same row that has to say which event it acts on.
function EventLine({
  event,
  titleId,
  showJoin = false,
  timeStatus = null,
}: {
  event: AgendaEvent;
  titleId?: string;
  showJoin?: boolean;
  timeStatus?: AgendaTimeStatus;
}) {
  const t = useTranslations('meetings.agenda');
  const f = useFormat();
  const service = joinService(event.joinUrl);
  const safeUrl = showJoin ? safeJoinUrl(event.joinUrl) : null;
  return (
    <>
      <span className="font-mono text-xs text-muted-foreground">
        {f.time(event.startsAt)}
        {' - '}
        {f.time(event.endsAt)}
      </span>
      <AgendaTimeBadge status={timeStatus} />
      <span id={titleId} className="min-w-0 break-words font-medium">{event.title === '' ? t('untitled') : event.title}</span>
      {service && <Badge variant="outline">{t(`service.${service}`)}</Badge>}
      {safeUrl && (
        <a
          href={safeUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-describedby={titleId}
          className={buttonVariants({ variant: 'outline', size: 'sm', className: 'max-md:min-h-11' })}
          data-testid="meeting-agenda-join"
        >
          {t('join')}
        </a>
      )}
      {event.invitees > 0 && <span className="text-xs text-muted-foreground">{t('invitees', { count: String(event.invitees) })}</span>}
    </>
  );
}

function AgendaDisabledNotice({
  slug,
  providers,
  providersPending,
  providersError,
  showUnconfiguredHint,
  offTestId,
  unconfiguredTestId,
}: {
  slug: string;
  providers: readonly string[] | undefined;
  providersPending: boolean;
  providersError: unknown;
  showUnconfiguredHint: boolean;
  offTestId: string;
  unconfiguredTestId: string;
}) {
  const t = useTranslations('meetings.agenda');
  if ((providers ?? []).length > 0) {
    return (
      <p className="text-xs text-muted-foreground" data-testid={offTestId}>
        {t('off')}{' '}
        <Link to="/$slug/settings/sales" params={{ slug }} hash="booking-settings" className={`font-medium text-foreground underline ${PHONE_TARGET}`}>
          {t('offLink')}
        </Link>
      </p>
    );
  }
  if (!showUnconfiguredHint || (providersPending && !providersError)) return null;
  return (
    <div data-testid={unconfiguredTestId}>
      <Empty title={t('unconfiguredTitle')} hint={t('unconfiguredHint')} />
    </div>
  );
}

export function TodayAgenda({
  slug,
  showUnconfiguredHint = false,
  nowMs,
}: {
  slug: string;
  showUnconfiguredHint?: boolean;
  nowMs?: number;
}) {
  const t = useTranslations('meetings.agenda');
  const tBrief = useTranslations('meetings.brief');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const on = meetingsInstalled();
  const [activeFilter, setActiveFilter] = useState<TodayAgendaFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [trackedSlug, setTrackedSlug] = useState(slug);
  if (trackedSlug !== slug) {
    setTrackedSlug(slug);
    setActiveFilter('all');
    setSearchQuery('');
  }
  const [liveNowMs, setLiveNowMs] = useState<number>(() => nowMs ?? Date.now());
  // The Today view (#3955): today's events with the facts of each one's brief, read as the member in one call (no model runs; Vy's sentences stay the brief's own click).
  const agenda = useQuery({ ...orpc.meetings.today.facts.queryOptions({ input: {} }), enabled: on, staleTime: 60_000, refetchOnWindowFocus: false });
  const providers = useQuery({ ...orpc.calendar.providers.queryOptions(), enabled: on, staleTime: 5 * 60_000 });
  // Subscribe to cached org members without issuing an extra RPC call.
  const orgQuery = useQuery({ ...orpc.org.get.queryOptions(), enabled: false });
  const members = (orgQuery.data?.members ?? EMPTY_MEMBERS) as readonly OpenActionMemberLike[];
  const hasTodayItems = Boolean(agenda.data?.enabled && agenda.data.items.length > 0);
  useEffect(() => {
    if (nowMs !== undefined || !on || !hasTodayItems) return;
    const id = setInterval(() => {
      setLiveNowMs(Date.now());
    }, LIVE_STATUS_TICK_MS);
    return () => {
      clearInterval(id);
    };
  }, [nowMs, on, hasTodayItems]);

  if (!on) return null;
  if (agenda.error) return <ErrorText>{errorMessage(agenda.error)}</ErrorText>;
  if (!agenda.data) return null;
  if (!agenda.data.enabled) {
    return (
      <AgendaDisabledNotice
        slug={slug}
        providers={providers.data}
        providersPending={providers.isPending}
        providersError={providers.error}
        showUnconfiguredHint={showUnconfiguredHint}
        offTestId="meeting-agenda-off"
        unconfiguredTestId="meeting-agenda-unconfigured"
      />
    );
  }
  const items = agenda.data.items;
  const effectiveNowMs = nowMs ?? liveNowMs;
  const trimmedSearch = searchQuery.trim();
  const searchMatchedItems =
    trimmedSearch === ''
      ? items
      : items.filter(({ event }) => matchesUpcomingAgendaSearch(event, trimmedSearch));
  const counts = countTodayAgendaItems(searchMatchedItems);
  const visibleItems = filterTodayAgendaItems(searchMatchedItems, activeFilter);
  const hasActiveControls = activeFilter !== 'all' || trimmedSearch !== '';
  // "2 h 30 min": hours and minutes in the member's own words.
  const hours = Math.floor(agenda.data.totalMinutes / 60);
  const rest = agenda.data.totalMinutes % 60;
  const span = hours === 0 ? t('durationM', { minutes: String(rest) }) : rest === 0 ? t('durationH', { hours: String(hours) }) : t('durationHM', { hours: String(hours), minutes: String(rest) });
  return (
    <section className="meetings-agenda-root space-y-2" aria-labelledby="meeting-agenda-title" data-testid="meeting-agenda">
      <h2 id="meeting-agenda-title" className="text-sm font-semibold">
        {t('title')}
      </h2>
      {items.length > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="meeting-agenda-total">
          {t('summary', { count: String(items.length), duration: span })}
        </p>
      )}
      {items.length > 0 && (
        <div className="space-y-2">
          {items.length >= 4 && (
            <div className="flex flex-wrap items-center gap-2" role="search" aria-label={t('searchLabel')}>
              <Input
                type="search"
                maxLength={200}
                value={searchQuery}
                aria-label={t('searchLabel')}
                placeholder={t('searchPlaceholder')}
                className="h-9 max-w-sm text-base md:text-sm max-md:min-h-11"
                data-testid="meeting-agenda-search"
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Escape' && searchQuery !== '') {
                    e.preventDefault();
                    setSearchQuery('');
                  }
                }}
              />
            </div>
          )}
          <div
            role="group"
            aria-label={t('filters.groupLabel')}
            className="flex flex-wrap items-center gap-1.5"
            data-testid="meeting-agenda-filters"
          >
            {TODAY_AGENDA_FILTERS.map((filter) => {
              const pressed = activeFilter === filter;
              return (
                <Button
                  key={filter}
                  type="button"
                  size="sm"
                  variant={pressed ? 'default' : 'outline'}
                  aria-pressed={pressed}
                  className="max-md:min-h-11 tabular-nums"
                  data-testid={`meeting-agenda-filter-${filter}`}
                  onClick={() => setActiveFilter(filter)}
                >
                  {t(`filters.${filter}`, { count: String(counts[filter]) })}
                </Button>
              );
            })}
            <span
              role="status"
              aria-live="polite"
              className="sr-only"
              data-testid="meeting-agenda-filter-status"
            >
              {hasActiveControls ? t('filters.filteredCount', { count: visibleItems.length }) : ''}
            </span>
          </div>
        </div>
      )}
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="meeting-agenda-empty">
          {t('none')}
        </p>
      ) : visibleItems.length === 0 ? (
        <div
          className="space-y-2 rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground"
          data-testid="meeting-agenda-filter-empty"
        >
          <p>{t('filters.empty')}</p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            data-testid="meeting-agenda-filter-reset"
            onClick={() => {
              setActiveFilter('all');
              setSearchQuery('');
            }}
          >
            {t('filters.reset')}
          </Button>
        </div>
      ) : (
        <ul className="divide-y rounded-lg border border-border bg-card">
          {visibleItems.map(({ event, brief }) => {
            const titleId = `agenda-event-${event.id}`;
            const eventTitle = event.title === '' ? undefined : event.title;
            const timeStatus = getAgendaTimeStatus(event.startsAt, event.endsAt, effectiveNowMs);
            const quickPrepText = brief.empty
              ? ''
              : formatBriefPrepPlainText(brief, { locale, members, eventTitle });
            return (
              <li key={event.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 p-3 text-sm" data-testid="meeting-agenda-event">
                <EventLine event={event} titleId={titleId} showJoin timeStatus={timeStatus} />
                <span className="ml-auto inline-flex flex-wrap items-center gap-2">
                  {quickPrepText !== '' && (
                    <PrepCopyButton
                      text={quickPrepText}
                      label={t('copyPrep')}
                      copiedLabel={t('copiedPrep')}
                      copiedAnnouncement={t('copiedPrepStatus')}
                      failedAnnouncement={t('copyPrepFailed')}
                      resetKey={`${slug}:${event.id}`}
                      describedBy={titleId}
                      testId="meeting-agenda-copy-prep"
                    />
                  )}
                  {event.meetingId ? (
                    <Link
                      to="/$slug/meetings/$id"
                      params={{ slug, id: event.meetingId }}
                      aria-describedby={titleId}
                      className="inline-flex min-h-7 max-md:min-h-11 items-center text-xs font-medium text-link underline-offset-4 hover:underline"
                    >
                      {t('recorded')}
                    </Link>
                  ) : (
                    // Fills the title and opens the normal record screen: its consent step runs before anything is recorded, and the event is linked to the meeting once it is made.
                    <Link
                      to="/$slug/meetings/record"
                      params={{ slug }}
                      search={{ title: event.title.slice(0, 200), agendaId: event.id }}
                      aria-describedby={titleId}
                      className={buttonVariants({ size: 'sm', className: 'max-md:min-h-11' })}
                      data-testid="meeting-agenda-record"
                    >
                      {t('record')}
                    </Link>
                  )}
                </span>
                {/* What was decided last time, what is still open and the customer's open deals (#3543), read by code and shown with the event; Vy's sentences are the click under them. Nothing for an event with nothing to say. */}
                {!brief.empty && (
                  <div className="basis-full space-y-3 border-t border-border pt-3" data-testid="meeting-agenda-brief">
                    <SmoothDisclosure
                      defaultOpen
                      openLabel={tBrief('hide')}
                      closedLabel={tBrief('show')}
                      describedBy={titleId}
                      toggleTestId="meeting-agenda-brief-toggle"
                      contentTestId="meeting-agenda-brief-panel"
                    >
                      <div className="space-y-3 px-1 pt-2 pb-1">
                        <BriefBody
                          slug={slug}
                          showSource
                          facts={brief}
                          target={event.meetingId ? { meetingId: event.meetingId, agendaId: null } : { meetingId: null, agendaId: event.id }}
                          eventTitle={eventTitle}
                          describedBy={titleId}
                        />
                      </div>
                    </SmoothDisclosure>
                  </div>
                )}
                <ContactMeetingFacts
                  slug={slug}
                  targetKind="agenda"
                  targetId={event.id}
                  linkedMeetingId={event.meetingId}
                  collapsible
                  rowLabel={event.title === '' ? t('untitled') : event.title}
                  className="basis-full pt-1"
                />
              </li>
            );
          })}
        </ul>
      )}
      {/* The day was cut (#7309): the count and the time are of the listed events, and the facts of the later ones were not read. Said once each, so a short list is not read as the whole day. */}
      {agenda.data.moreEvents === true && (
        <p className="text-xs text-muted-foreground" data-testid="meeting-agenda-more">
          {t('moreEvents', { count: String(items.length) })}
        </p>
      )}
      {agenda.data.briefsFor !== undefined && (
        <p className="text-xs text-muted-foreground" data-testid="meeting-agenda-briefs-for">
          {t('briefsFor', { count: String(agenda.data.briefsFor) })}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{t('private')}</p>
    </section>
  );
}

function safeRouteId(id: string): boolean {
  const trimmed = id.trim();
  return trimmed !== '' && !/[/?#\\]/.test(trimmed) && trimmed !== '.' && trimmed !== '..';
}

function formatPrepDate(raw: string, formatDate: (day: string) => string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return formatDate(trimmed);
  if (Number.isNaN(Date.parse(trimmed))) return '';
  return formatDate(vnDateOf(trimmed));
}

function indexAgendaPrep(prep: AgendaPrep | undefined): ReadonlyMap<string, AgendaPrepItem> {
  const byAgendaId = new Map<string, AgendaPrepItem>();
  if (!prep || !prep.enabled || !Array.isArray(prep.items)) return byAgendaId;
  for (const item of prep.items) {
    if (!item || typeof item.agendaId !== 'string') continue;
    const agendaKey = item.agendaId.trim().toLowerCase();
    if (!agendaKey || byAgendaId.has(agendaKey)) continue;
    const decisions = (Array.isArray(item.decisions) ? item.decisions : [])
      .filter((d): d is string => typeof d === 'string')
      .map((d) => d.trim())
      .filter((d) => d !== '')
      .slice(0, AGENDA_PREP_DECISIONS_MAX);
    const openActions = (Array.isArray(item.openActions) ? item.openActions : [])
      .flatMap((a) => {
        if (!a || typeof a.title !== 'string') return [];
        const title = a.title.trim();
        if (title === '') return [];
        const dueDate = typeof a.dueDate === 'string' && a.dueDate.trim() !== '' ? a.dueDate.trim() : null;
        return [{ title, dueDate }];
      })
      .slice(0, AGENDA_PREP_ACTIONS_MAX);
    if (decisions.length === 0 && openActions.length === 0) continue;
    byAgendaId.set(agendaKey, {
      agendaId: item.agendaId,
      previousMeetingId: typeof item.previousMeetingId === 'string' ? item.previousMeetingId : '',
      previousMeetingTitle: typeof item.previousMeetingTitle === 'string' ? item.previousMeetingTitle : '',
      previousMeetingDate: typeof item.previousMeetingDate === 'string' ? item.previousMeetingDate : '',
      decisions,
      openActions,
    });
  }
  return byAgendaId;
}

// Deterministic pre-meeting prep summary from the previous series meeting (#9487): prior meeting link, open actions, and published decisions.
function UpcomingPrepSummary({
  slug,
  item,
  describedBy,
  eventTitle,
}: {
  slug: string;
  item: AgendaPrepItem;
  describedBy: string;
  eventTitle?: string | undefined;
}) {
  const t = useTranslations('meetings.agenda');
  const tBrief = useTranslations('meetings.brief');
  const tSeries = useTranslations('meetings.series');
  const tContext = useTranslations('meetings.contextHistory');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();

  const previousTitle = item.previousMeetingTitle.trim() || t('untitled');
  const previousDate = formatPrepDate(item.previousMeetingDate, f.date);
  const canOpenPrevious = slug.trim() !== '' && safeRouteId(item.previousMeetingId);
  const prepText = useMemo(
    () => formatUpcomingPrepPlainText(item, { locale, eventTitle }),
    [item, locale, eventTitle],
  );

  return (
    <div className="mt-2 w-full max-w-md min-w-0" data-testid="meeting-upcoming-prep">
      <SmoothDisclosure
        defaultOpen
        openLabel={tBrief('title')}
        closedLabel={tBrief('title')}
        describedBy={describedBy}
        toggleTestId="meeting-upcoming-prep-toggle"
        contentTestId="meeting-upcoming-prep-panel"
      >
        <div className="mt-1 space-y-2 rounded-lg border border-border bg-card p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5" data-testid="meeting-upcoming-prep-counts">
              {item.openActions.length > 0 && (
                <Badge variant="secondary" className="tabular-nums" data-testid="meeting-upcoming-prep-actions-count">
                  {tContext('openItemsCount', { count: item.openActions.length })}
                </Badge>
              )}
              {item.decisions.length > 0 && (
                <Badge variant="outline" className="tabular-nums" data-testid="meeting-upcoming-prep-decisions-count">
                  {tContext('decisionsCount', { count: item.decisions.length })}
                </Badge>
              )}
            </div>
            {prepText !== '' && (
              <PrepCopyButton
                text={prepText}
                label={t('copyPrep')}
                copiedLabel={t('copiedPrep')}
                copiedAnnouncement={t('copiedPrepStatus')}
                failedAnnouncement={t('copyPrepFailed')}
                resetKey={`${slug}:${item.agendaId}`}
                describedBy={describedBy}
                testId="meeting-upcoming-prep-copy"
              />
            )}
          </div>
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground" data-testid="meeting-upcoming-prep-source">
            <span className="min-w-0 break-words">
              {previousDate ? tBrief('from', { title: previousTitle, date: previousDate }) : previousTitle}
            </span>
            {canOpenPrevious && (
              <Link
                to="/$slug/meetings/$id"
                params={{ slug, id: item.previousMeetingId.trim() }}
                aria-describedby={describedBy}
                className={`font-medium text-link underline underline-offset-4 ${PHONE_TARGET}`}
                data-testid="meeting-upcoming-prep-previous"
              >
                {tBrief('openPrevious')}
              </Link>
            )}
          </p>
          {item.openActions.length > 0 && (
            <section className="space-y-1" data-testid="meeting-upcoming-prep-actions">
              <h3 className="text-xs font-medium text-foreground">{tBrief('items')}</h3>
              <ul className="list-disc space-y-1 pl-4 text-xs text-foreground">
                {item.openActions.map((action, index) => {
                  const due = action.dueDate ? formatPrepDate(action.dueDate, f.date) : '';
                  return (
                    <li key={`${item.agendaId}-action-${index}`} className="min-w-0 break-words" data-testid="meeting-upcoming-prep-action">
                      <span>{action.title}</span>
                      {due !== '' && (
                        <span className="ml-1.5 text-muted-foreground tabular-nums">
                          {tSeries('due', { date: due })}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          {item.decisions.length > 0 && (
            <section className="space-y-1" data-testid="meeting-upcoming-prep-decisions">
              <h3 className="text-xs font-medium text-foreground">{tBrief('decisions')}</h3>
              <ul className="list-disc space-y-1 pl-4 text-xs text-foreground">
                {item.decisions.map((decision, index) => (
                  <li key={`${item.agendaId}-decision-${index}`} className="min-w-0 break-words" data-testid="meeting-upcoming-prep-decision">
                    {decision}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </SmoothDisclosure>
    </div>
  );
}

// Next 7 days of calendar events for the caller alone (#4477); uses DataTable stacked for responsive mobile cards.
export function UpcomingAgenda({
  slug,
  showUnconfiguredHint = false,
  nowMs,
}: {
  slug: string;
  showUnconfiguredHint?: boolean;
  nowMs?: number;
}) {
  const t = useTranslations('meetings.agenda');
  const f = useFormat();
  const on = meetingsInstalled();
  const [searchQuery, setSearchQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState<UpcomingAgendaFilter>('all');
  const [trackedSlug, setTrackedSlug] = useState(slug);
  if (trackedSlug !== slug) {
    setTrackedSlug(slug);
    setSearchQuery('');
    setActiveFilter('all');
  }
  const [liveNowMs, setLiveNowMs] = useState<number>(() => nowMs ?? Date.now());
  const agenda = useQuery({ ...orpc.meetings.agenda.list.queryOptions({ input: { range: 'upcoming' } }), enabled: on, staleTime: 60_000, refetchOnWindowFocus: false });
  const providers = useQuery({ ...orpc.calendar.providers.queryOptions(), enabled: on, staleTime: 5 * 60_000 });
  const events = agenda.data?.enabled ? agenda.data.events : [];
  const hasUnrecordedEvent = events.some((event) => !event.meetingId);
  const prep = useQuery({
    ...orpc.meetings.agenda.prep.queryOptions({ input: {} }),
    enabled: on && Boolean(agenda.data?.enabled) && hasUnrecordedEvent,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  useEffect(() => {
    if (nowMs !== undefined || !on || events.length === 0) return;
    const id = setInterval(() => {
      setLiveNowMs(Date.now());
    }, LIVE_STATUS_TICK_MS);
    return () => {
      clearInterval(id);
    };
  }, [nowMs, on, events.length]);

  if (!on) return null;
  if (agenda.error) return <ErrorText>{errorMessage(agenda.error)}</ErrorText>;
  if (!agenda.data) return null;
  if (!agenda.data.enabled) {
    return (
      <AgendaDisabledNotice
        slug={slug}
        providers={providers.data}
        providersPending={providers.isPending}
        providersError={providers.error}
        showUnconfiguredHint={showUnconfiguredHint}
        offTestId="meeting-upcoming-off"
        unconfiguredTestId="meeting-upcoming-unconfigured"
      />
    );
  }
  const prepByAgendaId = prep.error ? new Map<string, AgendaPrepItem>() : indexAgendaPrep(prep.data);
  const effectiveNowMs = nowMs ?? liveNowMs;
  const todayDay = vietnamDayForMs(effectiveNowMs);
  const trimmedSearch = searchQuery.trim();
  const searchMatchedEvents =
    trimmedSearch === ''
      ? events
      : events.filter((event) => matchesUpcomingAgendaSearch(event, trimmedSearch));
  const counts = countUpcomingAgendaItems(searchMatchedEvents, prepByAgendaId, todayDay);
  const visibleEvents = filterUpcomingAgendaEvents(searchMatchedEvents, {
    filter: activeFilter,
    prepByAgendaId,
    todayDay,
  });
  const hasActiveControls = activeFilter !== 'all' || trimmedSearch !== '';

  return (
    <section className="meetings-agenda-root space-y-3" aria-labelledby="meeting-upcoming-title" data-testid="meeting-upcoming">
      <h2 id="meeting-upcoming-title" className="text-sm font-semibold">
        {t('upcoming.title')}
      </h2>
      {events.length > 0 && (
        <div className="space-y-2" data-testid="meeting-upcoming-controls">
          <div className="flex flex-wrap items-center gap-2" role="search" aria-label={t('upcoming.searchLabel')}>
            <Input
              type="search"
              maxLength={200}
              value={searchQuery}
              aria-label={t('upcoming.searchLabel')}
              placeholder={t('upcoming.searchPlaceholder')}
              className="h-9 max-w-sm text-base md:text-sm max-md:min-h-11"
              data-testid="meeting-upcoming-search"
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Escape' && searchQuery !== '') {
                  e.preventDefault();
                  setSearchQuery('');
                }
              }}
            />
            <span
              role="status"
              aria-live="polite"
              className="sr-only"
              data-testid="meeting-upcoming-filter-status"
            >
              {hasActiveControls ? t('upcoming.filteredCount', { count: visibleEvents.length }) : ''}
            </span>
          </div>
          <div
            role="group"
            aria-label={t('upcoming.filterGroupLabel')}
            className="flex flex-wrap items-center gap-1.5"
            data-testid="meeting-upcoming-filters"
          >
            {UPCOMING_AGENDA_FILTERS.map((filter) => {
              const pressed = activeFilter === filter;
              return (
                <Button
                  key={filter}
                  type="button"
                  size="sm"
                  variant={pressed ? 'default' : 'outline'}
                  aria-pressed={pressed}
                  className="max-md:min-h-11 tabular-nums"
                  data-testid={`meeting-upcoming-filter-${filter}`}
                  onClick={() => setActiveFilter(filter)}
                >
                  {t(`upcoming.filters.${filter}`, { count: String(counts[filter]) })}
                </Button>
              );
            })}
          </div>
        </div>
      )}
      {events.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="meeting-upcoming-empty">
          {t('upcoming.none')}
        </p>
      ) : visibleEvents.length === 0 ? (
        <div
          className="space-y-2 rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground"
          data-testid="meeting-upcoming-filter-empty"
        >
          <p>{t('upcoming.emptyFiltered')}</p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            data-testid="meeting-upcoming-filter-reset"
            onClick={() => {
              setActiveFilter('all');
              setSearchQuery('');
            }}
          >
            {t('upcoming.resetFilters')}
          </Button>
        </div>
      ) : (
        <DataTable
          stacked
          head={[t('upcoming.colWhen'), t('upcoming.colMeeting'), t('upcoming.colPlatform'), t('upcoming.colInvitees'), t('upcoming.colActions')]}
        >
          {visibleEvents.map((event) => {
            const titleId = `upcoming-event-${event.id}`;
            const eventTitle = event.title === '' ? undefined : event.title;
            const service = joinService(event.joinUrl);
            const safeUrl = safeJoinUrl(event.joinUrl);
            const timeStatus = getAgendaTimeStatus(event.startsAt, event.endsAt, effectiveNowMs);
            const prepItem = !event.meetingId ? prepByAgendaId.get(event.id.trim().toLowerCase()) : undefined;
            return (
              <TableRow key={event.id} data-testid="meeting-upcoming-event">
                <TableCell data-label={t('upcoming.colWhen')} className="text-xs text-muted-foreground tabular-nums">
                  <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="font-medium text-foreground">{`${f.weekdayShort(event.startsAt)}, ${f.date(localDayOf(event.startsAt))}`}</span>
                    <span className="font-mono">{`${f.time(event.startsAt)} - ${f.time(event.endsAt)}`}</span>
                    <AgendaTimeBadge status={timeStatus} />
                  </span>
                </TableCell>
                <TableCell data-label={t('upcoming.colMeeting')} className="font-medium text-foreground">
                  <span id={titleId} className="min-w-0 break-words">
                    {event.title === '' ? t('untitled') : event.title}
                  </span>
                </TableCell>
                <TableCell data-label={t('upcoming.colPlatform')}>
                  {service ? <Badge variant="outline">{t(`service.${service}`)}</Badge> : <span className="text-xs text-muted-foreground">-</span>}
                </TableCell>
                <TableCell data-label={t('upcoming.colInvitees')} className="text-xs text-muted-foreground tabular-nums">
                  {event.invitees > 0 ? t('invitees', { count: String(event.invitees) }) : '-'}
                </TableCell>
                <TableCell data-label={t('upcoming.colActions')}>
                  <div className="inline-flex flex-wrap items-center gap-2">
                    {safeUrl && (
                      <a
                        href={safeUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-describedby={titleId}
                        className={buttonVariants({ variant: 'outline', size: 'sm', className: 'max-md:min-h-11' })}
                        data-testid="meeting-upcoming-join"
                      >
                        {t('join')}
                      </a>
                    )}
                    {event.meetingId ? (
                      <Link
                        to="/$slug/meetings/$id"
                        params={{ slug, id: event.meetingId }}
                        aria-describedby={titleId}
                        className="inline-flex min-h-7 max-md:min-h-11 items-center text-xs font-medium text-link underline-offset-4 hover:underline"
                        data-testid="meeting-upcoming-recorded"
                      >
                        {t('recorded')}
                      </Link>
                    ) : (
                      <Link
                        to="/$slug/meetings/record"
                        params={{ slug }}
                        search={{ title: event.title.slice(0, 200), agendaId: event.id }}
                        aria-describedby={titleId}
                        className={buttonVariants({ size: 'sm', className: 'max-md:min-h-11' })}
                        data-testid="meeting-upcoming-record"
                      >
                        {t('record')}
                      </Link>
                    )}
                  </div>
                  {prepItem && (
                    <UpcomingPrepSummary slug={slug} item={prepItem} describedBy={titleId} eventTitle={eventTitle} />
                  )}
                  {/* The brief of an event not recorded yet opens on a click (nothing is read before it, #7314): a recorded one has it on the page of its meeting. */}
                  {!event.meetingId && <AgendaBrief slug={slug} agendaId={event.id} describedBy={titleId} />}
                  <ContactMeetingFacts
                    slug={slug}
                    targetKind="agenda"
                    targetId={event.id}
                    linkedMeetingId={event.meetingId}
                    collapsible
                    rowLabel={event.title === '' ? t('untitled') : event.title}
                    className="mt-2"
                  />
                </TableCell>
              </TableRow>
            );
          })}
        </DataTable>
      )}
      <p className="text-xs text-muted-foreground">{t('private')}</p>
    </section>
  );
}

// On a meeting the member recorded: the event it is linked to, or, when exactly one event overlaps the recording, the question whether to link it. A "no" is remembered on this screen only.
export function AgendaAttach({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings.agenda');
  const on = meetingsInstalled();
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const [attachFeedback, setAttachFeedback] = useState<{ meetingId: string; kind: 'attached' | 'unlinked' } | null>(null);
  const mountedRef = useRef(true);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const suggest = useQuery({ ...orpc.meetings.agenda.suggest.queryOptions({ input: { meetingId } }), enabled: on, staleTime: 60_000, refetchOnWindowFocus: false, retry: false });
  const link = useMutation({
    mutationFn: (v: { agendaId: string; meetingId: string | null; ownerMeetingId: string }) =>
      orpc.meetings.agenda.link.call({ agendaId: v.agendaId, meetingId: v.meetingId }),
    onMutate: () => {
      if (mountedRef.current) setAttachFeedback(null);
    },
    onSuccess: (_result, vars) => {
      refreshAgenda();
      if (!mountedRef.current || vars.ownerMeetingId !== meetingIdRef.current) return;
      setDismissedFor(null);
      setAttachFeedback({
        meetingId: vars.ownerMeetingId,
        kind: vars.meetingId !== null ? 'attached' : 'unlinked',
      });
    },
  });
  const linkResetRef = useRef(link.reset);
  linkResetRef.current = link.reset;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    meetingIdRef.current = meetingId;
    setDismissedFor(null);
    setAttachFeedback(null);
    linkResetRef.current();
  }, [meetingId]);

  const data = suggest.data;
  if (!on || !data) return null;
  const dismissed = dismissedFor === meetingId;
  const isCurrentLink = link.variables?.ownerMeetingId === meetingId;
  const linkPending = isCurrentLink && link.isPending;
  const linkError = isCurrentLink ? link.error : null;
  const activeFeedback = attachFeedback?.meetingId === meetingId ? attachFeedback : null;
  const feedbackText = activeFeedback
    ? activeFeedback.kind === 'attached'
      ? t('attachedStatus')
      : t('unlinkedStatus')
    : '';

  if (data.linked) {
    return (
      <div className="meetings-agenda-root flex flex-wrap items-center gap-2 rounded-lg border border-border p-3 text-sm" data-testid="meeting-agenda-linked">
        <span className="text-xs text-muted-foreground">{t('linkedFrom')}</span>
        <EventLine event={data.linked} />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="ml-auto max-md:min-h-11"
          disabled={linkPending}
          data-testid="meeting-agenda-unlink"
          onClick={() => link.mutate({ agendaId: (data.linked as AgendaEvent).id, meetingId: null, ownerMeetingId: meetingId })}
        >
          {t('unlink')}
        </Button>
        <span role="status" aria-live="polite" className="sr-only" data-testid="meeting-agenda-attach-status">
          {feedbackText}
        </span>
        {linkError && <ErrorText>{errorMessage(linkError)}</ErrorText>}
      </div>
    );
  }
  if (!data.suggestion || dismissed) {
    return feedbackText !== '' ? (
      <span role="status" aria-live="polite" className="sr-only" data-testid="meeting-agenda-attach-status">
        {feedbackText}
      </span>
    ) : null;
  }
  const event = data.suggestion;
  return (
    <div className="meetings-agenda-root space-y-2 rounded-lg border border-border p-3 text-sm" data-testid="meeting-agenda-suggestion">
      <p className="font-medium">{t('attachAsk')}</p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <EventLine event={event} />
      </div>
      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          className="max-md:min-h-11"
          loading={linkPending}
          disabled={linkPending}
          data-testid="meeting-agenda-attach"
          onClick={() => link.mutate({ agendaId: event.id, meetingId, ownerMeetingId: meetingId })}
        >
          {t('attach')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="max-md:min-h-11"
          disabled={linkPending}
          data-testid="meeting-agenda-attach-no"
          onClick={() => setDismissedFor(meetingId)}
        >
          {t('attachNo')}
        </Button>
      </div>
      <span role="status" aria-live="polite" className="sr-only" data-testid="meeting-agenda-attach-status">
        {feedbackText}
      </span>
      {linkError && <ErrorText>{errorMessage(linkError)}</ErrorText>}
    </div>
  );
}
