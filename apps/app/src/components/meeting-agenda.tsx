// SPDX-License-Identifier: AGPL-3.0-only
// A member's own Google Calendar meetings, read to suggest "record this meeting" (Meetings B1, #3165). Two small pieces:
//   - TodayAgenda, on the meetings list: today's events of the member's own calendar, each with "Ghi cuộc họp này", which only opens the normal record screen with the title filled in (its
//     consent step always runs); an event already recorded shows the meeting. Off until the member switches the read on in Settings.
//   - AgendaAttach, on a meeting the member recorded: "Gắn vào sự kiện lịch này?" when exactly one event overlaps the recording (within 15 minutes), or the event the meeting is linked to.
// Nothing here uses a model, starts a recording or joins a call; a person clicks every step, and the events are the member's alone (the server's row security).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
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
  type MeetingsTodayItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, Empty, ErrorText } from './ui.tsx';
import { meetingsInstalled } from './linked-meetings.tsx';
import { useFormat } from '../i18n/provider.tsx';
import * as apiModule from '../lib/api.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg as getHttpCurrentOrg } from '../lib/http-fetch.ts';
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
import { MeetingCarryoverPrepCard } from './meeting-carryover-prep-card.tsx';
import { ContactMeetingFacts } from './contact-meeting-facts.tsx';
import { SmoothDisclosure } from './smooth-disclosure.tsx';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import '../styles/meetings-detail-ux.css';

const LIVE_STATUS_TICK_MS = 30_000;
const RECORD_TITLE_MAX_CODE_POINTS = 200;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:[TtZz ]|$)/;
// Strip control chars, bidi overrides/isolates, and invisible format separators while preserving ZWJ/ZWNJ for emoji/script shaping.
const BIDI_AND_INVISIBLE_CONTROL_RE = /[\u00AD\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF]+/gu;
const EMPTY_MEMBERS: readonly OpenActionMemberLike[] = [];
const EMPTY_TODAY_ITEMS: readonly MeetingsTodayItem[] = [];
const EMPTY_UPCOMING_EVENTS: readonly AgendaEvent[] = [];
const EMPTY_PREP_MAP: ReadonlyMap<string, AgendaPrepItem> = new Map();

function readCurrentOrg(): string | null {
  let fn: (() => string | null) | undefined;
  try {
    // Partial vi.mock namespace proxies throw when reading omitted optional exports such as getCurrentOrg.
    fn = (apiModule as { getCurrentOrg?: (() => string | null) | undefined }).getCurrentOrg;
  } catch {
    fn = undefined;
  }
  if (typeof fn === 'function') return fn();
  return getHttpCurrentOrg();
}

function clampNonNegativeInt(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER);
}

function cleanTitleText(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\p{Cs}+/gu, '')
    .normalize('NFC')
    .replace(/[\r\n\t\v\f\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/[\p{Cc}]+/gu, '')
    .replace(BIDI_AND_INVISIBLE_CONTROL_RE, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return cleaned.replace(/[\u200C\u200D]+/gu, '') === '' ? '' : cleaned;
}

/** Strips lone surrogates, control/bidi chars, normalizes NFC, and treats whitespace-only titles as untitled. */
export function safeEventTitle(raw: string | null | undefined, untitledFallback = ''): string {
  const cleaned = cleanTitleText(raw);
  return cleaned !== '' ? cleaned : untitledFallback;
}

/** Sanitizes a calendar event title for URL search params and slices safely by Unicode code points (max 200). */
export function sanitizeRecordTitleParam(
  raw: string,
  maxCodePoints: number = RECORD_TITLE_MAX_CODE_POINTS,
): string {
  const limit = clampNonNegativeInt(maxCodePoints);
  if (limit === 0) return '';
  const cleaned = cleanTitleText(raw);
  if (cleaned === '') return '';
  const codePoints = Array.from(cleaned);
  return codePoints.length > limit ? codePoints.slice(0, limit).join('').trim() : cleaned;
}

/** Validates that a YYYY-MM-DD string is a real Gregorian calendar day (rejects e.g. 2026-02-31). */
export function isRealIsoDay(value: string): boolean {
  const match = ISO_DAY_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day);
  return (
    !Number.isNaN(utc.getTime()) &&
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

export interface AgendaDurationLabels {
  durationM: (minutes: string) => string;
  durationH: (hours: string) => string;
  durationHM: (hours: string, minutes: string) => string;
}

/** Formats totalMinutes safely by clamping non-finite, negative, or fractional inputs to a non-negative integer. */
export function formatSafeAgendaDuration(
  totalMinutes: number,
  labels: AgendaDurationLabels,
): string {
  const safeMinutes = clampNonNegativeInt(totalMinutes);
  const hours = Math.floor(safeMinutes / 60);
  const rest = safeMinutes % 60;
  if (hours === 0) return labels.durationM(String(rest));
  if (rest === 0) return labels.durationH(String(hours));
  return labels.durationHM(String(hours), String(rest));
}

// Where a join address leads, by its host: the badge names the service, never the address.
export function joinService(url: string | null): 'meet' | 'zoom' | 'teams' | null {
  return joinServiceFromUrl(url);
}

// Local calendar YYYY-MM-DD of an instant so f.date matches f.weekdayShort and f.time in the viewer's time zone.
function localDayOf(iso: string): string {
  const trimmed = iso.trim();
  if (!trimmed) return '';
  const prefixMatch = ISO_DATETIME_DATE_PREFIX_RE.exec(trimmed);
  if (prefixMatch && !isRealIsoDay(prefixMatch[1]!)) return '';
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const refreshAgenda = (expectedOrg?: string | null) => {
  if (expectedOrg !== undefined && readCurrentOrg() !== expectedOrg) return;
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
  const displayTitle = safeEventTitle(event.title, t('untitled'));
  const inviteeCount = clampNonNegativeInt(event.invitees);
  return (
    <>
      <span className="font-mono text-xs text-muted-foreground">
        {f.time(event.startsAt)}
        {' - '}
        {f.time(event.endsAt)}
      </span>
      <AgendaTimeBadge status={timeStatus} />
      <span id={titleId} className="min-w-0 break-words font-medium">{displayTitle}</span>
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
      {inviteeCount > 0 && <span className="text-xs text-muted-foreground">{t('invitees', { count: String(inviteeCount) })}</span>}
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
  const cleanSlug = slug.trim();
  if ((providers ?? []).length > 0) {
    return (
      <p className="text-xs text-muted-foreground" data-testid={offTestId}>
        {t('off')}
        {safeRouteId(cleanSlug) && (
          <>
            {' '}
            <Link to="/$slug/settings/sales" params={{ slug: cleanSlug }} hash="booking-settings" className={`font-medium text-foreground underline ${PHONE_TARGET}`}>
              {t('offLink')}
            </Link>
          </>
        )}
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
  const idPrefix = useId();
  const headingId = `${idPrefix}-title`;
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const on = meetingsInstalled();
  const cleanSlug = slug.trim();
  const hasValidSlug = safeRouteId(cleanSlug);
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
  const items = useMemo(
    () => (agenda.data?.enabled ? agenda.data.items : EMPTY_TODAY_ITEMS),
    [agenda.data],
  );
  const hasTodayItems = items.length > 0;
  useEffect(() => {
    if (nowMs !== undefined || !on || !hasTodayItems) return;
    const id = setInterval(() => {
      setLiveNowMs(Date.now());
    }, LIVE_STATUS_TICK_MS);
    return () => {
      clearInterval(id);
    };
  }, [nowMs, on, hasTodayItems]);

  const trimmedSearch = searchQuery.trim();
  const searchMatchedItems = useMemo(
    () =>
      trimmedSearch === ''
        ? items
        : items.filter(({ event }) => matchesUpcomingAgendaSearch(event, trimmedSearch)),
    [items, trimmedSearch],
  );
  const counts = useMemo(() => countTodayAgendaItems(searchMatchedItems), [searchMatchedItems]);
  const visibleItems = useMemo(
    () => filterTodayAgendaItems(searchMatchedItems, activeFilter),
    [searchMatchedItems, activeFilter],
  );
  const quickPrepTexts = useMemo(
    () =>
      visibleItems.map(({ event, brief }) => {
        if (brief.empty) return '';
        const eventTitle = safeEventTitle(event.title) || undefined;
        return formatBriefPrepPlainText(brief, { locale, members, eventTitle });
      }),
    [visibleItems, locale, members],
  );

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
  const effectiveNowMs = nowMs ?? liveNowMs;
  const hasActiveControls = activeFilter !== 'all' || trimmedSearch !== '';
  // "2 h 30 min": hours and minutes in the member's own words.
  const span = formatSafeAgendaDuration(agenda.data.totalMinutes, {
    durationM: (minutes) => t('durationM', { minutes }),
    durationH: (hours) => t('durationH', { hours }),
    durationHM: (hours, minutes) => t('durationHM', { hours, minutes }),
  });
  return (
    <section className="meetings-agenda-root space-y-2" aria-labelledby={headingId} data-testid="meeting-agenda">
      <h2 id={headingId} className="text-sm font-semibold">
        {t('title')}
      </h2>
      {items.length > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="meeting-agenda-total">
          {t('summary', { count: String(items.length), duration: span })}
        </p>
      )}
      {items.length > 0 && (
        <div className="space-y-2">
          {(items.length >= 4 || searchQuery !== '') && (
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
        <ul aria-label={t('title')} className="divide-y rounded-lg border border-border bg-card">
          {visibleItems.map(({ event, brief }, index) => {
            const titleId = `${idPrefix}-event-${index}`;
            const cleanTitle = safeEventTitle(event.title);
            const eventTitle = cleanTitle !== '' ? cleanTitle : undefined;
            const displayTitle = cleanTitle !== '' ? cleanTitle : t('untitled');
            const timeStatus = getAgendaTimeStatus(event.startsAt, event.endsAt, effectiveNowMs);
            const quickPrepText = quickPrepTexts[index] ?? '';
            const hasMeetingId = event.meetingId !== null && event.meetingId !== '';
            const canOpenMeeting = hasValidSlug && event.meetingId !== null && safeRouteId(event.meetingId);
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
                  {hasMeetingId ? (
                    canOpenMeeting ? (
                      <Link
                        to="/$slug/meetings/$id"
                        params={{ slug: cleanSlug, id: event.meetingId!.trim() }}
                        aria-describedby={titleId}
                        className="inline-flex min-h-7 max-md:min-h-11 items-center text-xs font-medium text-link underline-offset-4 hover:underline"
                      >
                        {t('recorded')}
                      </Link>
                    ) : (
                      <span className="inline-flex min-h-7 max-md:min-h-11 items-center text-xs font-medium text-muted-foreground">
                        {t('recorded')}
                      </span>
                    )
                  ) : hasValidSlug ? (
                    // Fills the title and opens the normal record screen: its consent step runs before anything is recorded, and the event is linked to the meeting once it is made.
                    <Link
                      to="/$slug/meetings/record"
                      params={{ slug: cleanSlug }}
                      search={{ title: sanitizeRecordTitleParam(event.title), agendaId: event.id }}
                      aria-describedby={titleId}
                      className={buttonVariants({ size: 'sm', className: 'max-md:min-h-11' })}
                      data-testid="meeting-agenda-record"
                    >
                      {t('record')}
                    </Link>
                  ) : null}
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
                        <MeetingCarryoverPrepCard
                          slug={slug}
                          meetingId={canOpenMeeting ? event.meetingId!.trim() : null}
                          agendaId={!hasMeetingId ? event.id : null}
                          brief={brief}
                          eventTitle={eventTitle}
                          members={members}
                          compact
                          defaultOpen
                          nowMs={effectiveNowMs}
                          describedBy={titleId}
                        />
                        <BriefBody
                          slug={slug}
                          showSource
                          showCarryover={false}
                          facts={brief}
                          target={canOpenMeeting ? { meetingId: event.meetingId!.trim(), agendaId: null } : { meetingId: null, agendaId: event.id }}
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
                  rowLabel={displayTitle}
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
      {agenda.data.briefsFor !== undefined && Number.isFinite(agenda.data.briefsFor) && (
        <p className="text-xs text-muted-foreground" data-testid="meeting-agenda-briefs-for">
          {t('briefsFor', { count: String(clampNonNegativeInt(agenda.data.briefsFor)) })}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{t('private')}</p>
    </section>
  );
}

function safeRouteId(id: string): boolean {
  const trimmed = id.trim();
  return (
    trimmed !== '' &&
    trimmed !== '.' &&
    trimmed !== '..' &&
    !/[\s/?#%\\\p{Cc}\p{Cf}]/u.test(trimmed)
  );
}

function formatPrepDate(raw: string, formatDate: (day: string) => string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (ISO_DAY_RE.test(trimmed)) {
    return isRealIsoDay(trimmed) ? formatDate(trimmed) : '';
  }
  const prefixMatch = ISO_DATETIME_DATE_PREFIX_RE.exec(trimmed);
  if (prefixMatch && !isRealIsoDay(prefixMatch[1]!)) return '';
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return '';
  const vnDay = vnDateOf(new Date(parsed).toISOString());
  return isRealIsoDay(vnDay) ? formatDate(vnDay) : '';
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
  nowMs,
}: {
  slug: string;
  item: AgendaPrepItem;
  describedBy: string;
  eventTitle?: string | undefined;
  nowMs?: number | undefined;
}) {
  const t = useTranslations('meetings.agenda');
  const tBrief = useTranslations('meetings.brief');
  const tSeries = useTranslations('meetings.series');
  const tContext = useTranslations('meetings.contextHistory');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();

  const previousTitle = safeEventTitle(item.previousMeetingTitle, t('untitled'));
  const previousDate = formatPrepDate(item.previousMeetingDate, f.date);
  const cleanSlug = slug.trim();
  const canOpenPrevious = safeRouteId(cleanSlug) && safeRouteId(item.previousMeetingId);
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
                params={{ slug: cleanSlug, id: item.previousMeetingId.trim() }}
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
          <MeetingCarryoverPrepCard
            slug={slug}
            agendaId={item.agendaId}
            agendaPrep={item}
            eventTitle={eventTitle}
            compact
            defaultOpen
            nowMs={nowMs}
            describedBy={describedBy}
          />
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
  const idPrefix = useId();
  const headingId = `${idPrefix}-title`;
  const on = meetingsInstalled();
  const cleanSlug = slug.trim();
  const hasValidSlug = safeRouteId(cleanSlug);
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
  const events = useMemo(
    () => (agenda.data?.enabled ? agenda.data.events : EMPTY_UPCOMING_EVENTS),
    [agenda.data],
  );
  const hasUnrecordedEvent = useMemo(
    () => events.some((event) => !event.meetingId),
    [events],
  );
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

  const prepByAgendaId = useMemo(
    () => (prep.error ? EMPTY_PREP_MAP : indexAgendaPrep(prep.data)),
    [prep.error, prep.data],
  );
  const effectiveNowMs = nowMs ?? liveNowMs;
  const todayDay = vietnamDayForMs(effectiveNowMs);
  const trimmedSearch = searchQuery.trim();
  const searchMatchedEvents = useMemo(
    () =>
      trimmedSearch === ''
        ? events
        : events.filter((event) => matchesUpcomingAgendaSearch(event, trimmedSearch)),
    [events, trimmedSearch],
  );
  const counts = useMemo(
    () => countUpcomingAgendaItems(searchMatchedEvents, prepByAgendaId, todayDay),
    [searchMatchedEvents, prepByAgendaId, todayDay],
  );
  const visibleEvents = useMemo(
    () =>
      filterUpcomingAgendaEvents(searchMatchedEvents, {
        filter: activeFilter,
        prepByAgendaId,
        todayDay,
      }),
    [searchMatchedEvents, activeFilter, prepByAgendaId, todayDay],
  );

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
  const hasActiveControls = activeFilter !== 'all' || trimmedSearch !== '';

  return (
    <section className="meetings-agenda-root space-y-3" aria-labelledby={headingId} data-testid="meeting-upcoming">
      <h2 id={headingId} className="text-sm font-semibold">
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
          {visibleEvents.map((event, index) => {
            const titleId = `${idPrefix}-event-${index}`;
            const cleanTitle = safeEventTitle(event.title);
            const eventTitle = cleanTitle !== '' ? cleanTitle : undefined;
            const displayTitle = cleanTitle !== '' ? cleanTitle : t('untitled');
            const service = joinService(event.joinUrl);
            const safeUrl = safeJoinUrl(event.joinUrl);
            const timeStatus = getAgendaTimeStatus(event.startsAt, event.endsAt, effectiveNowMs);
            const inviteeCount = clampNonNegativeInt(event.invitees);
            const localDay = localDayOf(event.startsAt);
            const dateLabel = localDay !== '' ? `${f.weekdayShort(event.startsAt)}, ${f.date(localDay)}` : '';
            const hasMeetingId = event.meetingId !== null && event.meetingId !== '';
            const canOpenMeeting = hasValidSlug && event.meetingId !== null && safeRouteId(event.meetingId);
            const prepItem = !hasMeetingId ? prepByAgendaId.get(event.id.trim().toLowerCase()) : undefined;
            return (
              <TableRow key={event.id} data-testid="meeting-upcoming-event">
                <TableCell data-label={t('upcoming.colWhen')} className="text-xs text-muted-foreground tabular-nums">
                  <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    {dateLabel !== '' && <span className="font-medium text-foreground">{dateLabel}</span>}
                    <span className="font-mono">{`${f.time(event.startsAt)} - ${f.time(event.endsAt)}`}</span>
                    <AgendaTimeBadge status={timeStatus} />
                  </span>
                </TableCell>
                <TableCell data-label={t('upcoming.colMeeting')} className="font-medium text-foreground">
                  <span id={titleId} className="min-w-0 break-words">
                    {displayTitle}
                  </span>
                </TableCell>
                <TableCell data-label={t('upcoming.colPlatform')}>
                  {service ? <Badge variant="outline">{t(`service.${service}`)}</Badge> : <span className="text-xs text-muted-foreground">-</span>}
                </TableCell>
                <TableCell data-label={t('upcoming.colInvitees')} className="text-xs text-muted-foreground tabular-nums">
                  {inviteeCount > 0 ? t('invitees', { count: String(inviteeCount) }) : '-'}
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
                    {hasMeetingId ? (
                      canOpenMeeting ? (
                        <Link
                          to="/$slug/meetings/$id"
                          params={{ slug: cleanSlug, id: event.meetingId!.trim() }}
                          aria-describedby={titleId}
                          className="inline-flex min-h-7 max-md:min-h-11 items-center text-xs font-medium text-link underline-offset-4 hover:underline"
                          data-testid="meeting-upcoming-recorded"
                        >
                          {t('recorded')}
                        </Link>
                      ) : (
                        <span className="inline-flex min-h-7 max-md:min-h-11 items-center text-xs font-medium text-muted-foreground">
                          {t('recorded')}
                        </span>
                      )
                    ) : hasValidSlug ? (
                      <Link
                        to="/$slug/meetings/record"
                        params={{ slug: cleanSlug }}
                        search={{ title: sanitizeRecordTitleParam(event.title), agendaId: event.id }}
                        aria-describedby={titleId}
                        className={buttonVariants({ size: 'sm', className: 'max-md:min-h-11' })}
                        data-testid="meeting-upcoming-record"
                      >
                        {t('record')}
                      </Link>
                    ) : null}
                  </div>
                  {prepItem && (
                    <UpcomingPrepSummary
                      slug={slug}
                      item={prepItem}
                      describedBy={titleId}
                      eventTitle={eventTitle}
                      nowMs={effectiveNowMs}
                    />
                  )}
                  {/* The brief of an event not recorded yet opens on a click (nothing is read before it, #7314): a recorded one has it on the page of its meeting. */}
                  {!hasMeetingId && <AgendaBrief slug={slug} agendaId={event.id} describedBy={titleId} />}
                  <ContactMeetingFacts
                    slug={slug}
                    targetKind="agenda"
                    targetId={event.id}
                    linkedMeetingId={event.meetingId}
                    collapsible
                    rowLabel={displayTitle}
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

interface AgendaLinkVars {
  agendaId: string;
  meetingId: string | null;
  ownerMeetingId: string;
  orgSlug: string | null;
  seq: number;
}

// On a meeting the member recorded: the event it is linked to, or, when exactly one event overlaps the recording, the question whether to link it. A "no" is remembered on this screen only.
export function AgendaAttach({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings.agenda');
  const idPrefix = useId();
  const linkedTitleId = `${idPrefix}-linked`;
  const suggestionTitleId = `${idPrefix}-suggestion`;
  const on = meetingsInstalled();
  const currentOrg = readCurrentOrg();
  const scopeKey = `${currentOrg ?? ''}\0${meetingId}`;
  const [dismissedFor, setDismissedFor] = useState<{ meetingId: string; orgSlug: string | null } | null>(null);
  const [attachFeedback, setAttachFeedback] = useState<{
    meetingId: string;
    orgSlug: string | null;
    kind: 'attached' | 'unlinked';
  } | null>(null);
  const [linkErrorState, setLinkErrorState] = useState<{
    meetingId: string;
    orgSlug: string | null;
    seq: number;
    error: unknown;
  } | null>(null);
  const [activeLinkSeq, setActiveLinkSeq] = useState(0);
  const mountedRef = useRef(true);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const scopeKeyRef = useRef(scopeKey);
  const linkSeqRef = useRef(0);
  const linkInFlightRef = useRef(false);

  const isCurrentLinkMutation = (vars: AgendaLinkVars): boolean =>
    mountedRef.current &&
    vars.seq === linkSeqRef.current &&
    vars.ownerMeetingId === meetingIdRef.current &&
    vars.orgSlug === readCurrentOrg();

  const suggest = useQuery({ ...orpc.meetings.agenda.suggest.queryOptions({ input: { meetingId } }), enabled: on, staleTime: 60_000, refetchOnWindowFocus: false, retry: false });
  const link = useMutation({
    mutationFn: (v: AgendaLinkVars) =>
      orpc.meetings.agenda.link.call({ agendaId: v.agendaId, meetingId: v.meetingId }),
    onMutate: (vars) => {
      if (!isCurrentLinkMutation(vars)) return;
      setAttachFeedback(null);
      setLinkErrorState(null);
    },
    onSuccess: (_result, vars) => {
      refreshAgenda(vars.orgSlug);
      if (!isCurrentLinkMutation(vars)) return;
      setDismissedFor(null);
      setLinkErrorState(null);
      setAttachFeedback({
        meetingId: vars.ownerMeetingId,
        orgSlug: vars.orgSlug,
        kind: vars.meetingId !== null ? 'attached' : 'unlinked',
      });
    },
    onError: (error, vars) => {
      if (!isCurrentLinkMutation(vars)) return;
      setLinkErrorState({
        meetingId: vars.ownerMeetingId,
        orgSlug: vars.orgSlug,
        seq: vars.seq,
        error,
      });
    },
    onSettled: (_data, _error, vars) => {
      if (vars.seq === linkSeqRef.current) {
        linkInFlightRef.current = false;
      }
    },
  });
  const linkResetRef = useRef(link.reset);
  linkResetRef.current = link.reset;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      linkSeqRef.current += 1;
      linkInFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    meetingIdRef.current = meetingId;
    if (scopeKeyRef.current === scopeKey) return;
    scopeKeyRef.current = scopeKey;
    const nextSeq = linkSeqRef.current + 1;
    linkSeqRef.current = nextSeq;
    linkInFlightRef.current = false;
    setActiveLinkSeq(nextSeq);
    setDismissedFor(null);
    setAttachFeedback(null);
    setLinkErrorState(null);
    linkResetRef.current();
  }, [meetingId, scopeKey]);

  const triggerLink = (agendaId: string, nextMeetingId: string | null) => {
    if (linkInFlightRef.current) return;
    const orgSlug = readCurrentOrg();
    if (orgSlug !== currentOrg) return;
    linkInFlightRef.current = true;
    const seq = linkSeqRef.current + 1;
    linkSeqRef.current = seq;
    setActiveLinkSeq(seq);
    try {
      link.mutate({
        agendaId,
        meetingId: nextMeetingId,
        ownerMeetingId: meetingId,
        orgSlug,
        seq,
      });
    } catch (error) {
      if (linkSeqRef.current === seq) {
        linkInFlightRef.current = false;
      }
      throw error;
    }
  };

  const data = suggest.data;
  if (!on || !data) return null;
  const dismissed =
    dismissedFor !== null &&
    dismissedFor.meetingId === meetingId &&
    dismissedFor.orgSlug === currentOrg;
  const isCurrentLink =
    link.variables !== undefined &&
    link.variables.ownerMeetingId === meetingId &&
    link.variables.orgSlug === currentOrg &&
    link.variables.seq === activeLinkSeq;
  const linkPending = isCurrentLink && link.isPending;
  const linkError =
    linkErrorState !== null &&
    linkErrorState.meetingId === meetingId &&
    linkErrorState.orgSlug === currentOrg &&
    linkErrorState.seq === activeLinkSeq
      ? linkErrorState.error
      : null;
  const activeFeedback =
    attachFeedback !== null &&
    attachFeedback.meetingId === meetingId &&
    attachFeedback.orgSlug === currentOrg
      ? attachFeedback
      : null;
  const feedbackText = activeFeedback
    ? activeFeedback.kind === 'attached'
      ? t('attachedStatus')
      : t('unlinkedStatus')
    : '';

  if (data.linked) {
    const linkedEvent = data.linked;
    return (
      <div className="meetings-agenda-root flex flex-wrap items-center gap-2 rounded-lg border border-border p-3 text-sm" data-testid="meeting-agenda-linked">
        <span className="text-xs text-muted-foreground">{t('linkedFrom')}</span>
        <EventLine event={linkedEvent} titleId={linkedTitleId} />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="ml-auto max-md:min-h-11"
          loading={linkPending}
          disabled={linkPending}
          aria-describedby={linkedTitleId}
          data-testid="meeting-agenda-unlink"
          onClick={() => triggerLink(linkedEvent.id, null)}
        >
          {t('unlink')}
        </Button>
        <span role="status" aria-live="polite" className="sr-only" data-testid="meeting-agenda-attach-status">
          {feedbackText}
        </span>
        {linkError !== null && <ErrorText>{errorMessage(linkError)}</ErrorText>}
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
        <EventLine event={event} titleId={suggestionTitleId} />
      </div>
      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          className="max-md:min-h-11"
          loading={linkPending}
          disabled={linkPending}
          aria-describedby={suggestionTitleId}
          data-testid="meeting-agenda-attach"
          onClick={() => triggerLink(event.id, meetingId)}
        >
          {t('attach')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="max-md:min-h-11"
          disabled={linkPending}
          aria-describedby={suggestionTitleId}
          data-testid="meeting-agenda-attach-no"
          onClick={() => setDismissedFor({ meetingId, orgSlug: currentOrg })}
        >
          {t('attachNo')}
        </Button>
      </div>
      <span role="status" aria-live="polite" className="sr-only" data-testid="meeting-agenda-attach-status">
        {feedbackText}
      </span>
      {linkError !== null && <ErrorText>{errorMessage(linkError)}</ErrorText>}
    </div>
  );
}
