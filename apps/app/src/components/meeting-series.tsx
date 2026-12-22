// SPDX-License-Identifier: AGPL-3.0-only
// A series of meetings on a meeting's page (#3542, owner decision 2026-11-17): "Việc còn dở từ buổi trước", the items of the previous meeting of the series that are still open (accepted ones
// with the live status of their task, ones nobody accepted as "chưa giao"), and, for the recorder, a click that carries an item into their own notes and a control that says this meeting
// follows an earlier one they recorded. Only what the caller may read arrives: a reader who did not read the previous meeting gets no block and no hint that there is one. No AI is used.
// The workbench (#9743): "Quá hạn" on an item whose day has passed in Vietnam, "Tất cả / Của tôi / Quá hạn" pills, a copy of the visible checklist, the recorder's "carry all" in one save,
// and a search of the earlier-meetings picker. No extra read on load: the pills and the copy work on the items already read.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { SERIES_ITEMS_MAX, vietnamToday, vnDateOf, type SeriesOpenItem } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { appendNoteLine, noteLineFor } from '../lib/series-notes.ts';
import {
  SERIES_TRIAGE_FILTERS,
  appendNoteLines,
  formatSeriesChecklist,
  isSeriesItemOverdue,
  matchesSeriesTriage,
  searchEarlierMeetings,
  seriesChecklistLines,
  seriesTriageCounts,
  type SeriesTriageFilter,
} from '../lib/meeting-series-workbench.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { readLiveOrgSlug } from '../lib/notes-cache-guard.ts';
import { copyTextWithFallback } from '../lib/project-calendar-ics.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';
import { isImeComposing } from '../lib/ime.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { memberLabel } from './meeting-results.tsx';
import { useMe } from './conversation-inbox.tsx';
import { ErrorText } from './ui.tsx';

// Reading the items is a sensitive read that leaves an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const PHONE_BUTTON = 'max-md:min-h-11';

const TASK_STATUS_KEYS = {
  todo: 'status.todo',
  in_progress: 'status.in_progress',
  waiting: 'status.waiting',
  in_review: 'status.in_review',
} as const;

const MAX_ERROR_TRAVERSAL_DEPTH = 6;
const GREGORIAN_DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2}):?(\d{2}))$/;

// Strips C0/C1 controls, BiDi overrides/isolates, invisible format marks, blank fillers, and lone
// surrogates while preserving valid emoji ZWJ and subdivision flag sequences.
const LINE_BREAK_OR_SPACE_CTRL_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/gu;
const UNSAFE_DISPLAY_RE =
  /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{2,6}\u{E007F})|((?!\u200D)\p{Cf}|(?<!\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)\u200D|\u200D(?!\p{Extended_Pictographic})|\p{Cc}|\p{Cs}|[\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]|\u034F)/gu;
const VARIATION_SELECTORS_RE = /[\uFE00-\uFE0F]/gu;
const WHITESPACE_RUN_RE = /\s+/gu;

/** Strips invisible/control/BiDi characters and normalizes NFC for safe plain-text rendering. */
export function sanitizeSeriesText(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = raw
    .replace(LINE_BREAK_OR_SPACE_CTRL_RE, ' ')
    .replace(UNSAFE_DISPLAY_RE, (_match, emojiTagSeq: string | undefined) => emojiTagSeq ?? '')
    .normalize('NFC')
    .replace(WHITESPACE_RUN_RE, ' ')
    .trim();
  return cleaned.replace(VARIATION_SELECTORS_RE, '').trim() === '' ? '' : cleaned;
}

function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 ? (isLeap ? 29 : 28) : month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
  return day <= maxDay;
}

function parseGregorianDay(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = GREGORIAN_DAY_PATTERN.exec(trimmed);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return isValidGregorianDate(year, month, day) ? trimmed : null;
}

function parseCanonicalIsoDatetime(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = ISO_DATETIME_PATTERN.exec(trimmed);
  if (match === null) return null;
  const [, rawYear, rawMonth, rawDay, rawHour, rawMinute, rawSecond, rawFrac, rawSign, rawTzHour, rawTzMinute] = match;
  if (rawYear === undefined || rawMonth === undefined || rawDay === undefined || rawHour === undefined || rawMinute === undefined) {
    return null;
  }
  const year = Number(rawYear);
  const month = Number(rawMonth);
  const day = Number(rawDay);
  const hour = Number(rawHour);
  const minute = Number(rawMinute);
  const second = rawSecond !== undefined ? Number(rawSecond) : 0;
  if (!isValidGregorianDate(year, month, day)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  let offset = 'Z';
  if (rawSign !== undefined) {
    if (rawTzHour === undefined || rawTzMinute === undefined) return null;
    const tzHour = Number(rawTzHour);
    const tzMinute = Number(rawTzMinute);
    if (tzHour > 23 || tzMinute > 59) return null;
    offset = `${rawSign}${rawTzHour}:${rawTzMinute}`;
  }
  const frac = rawFrac !== undefined ? `.${rawFrac.slice(0, 3).padEnd(3, '0')}` : '';
  return `${rawYear}-${rawMonth}-${rawDay}T${rawHour}:${rawMinute}:${rawSecond ?? '00'}${frac}${offset}`;
}

/** Validates an ISO timestamp or YYYY-MM-DD day before formatting in Vietnam local date; returns null on invalid input. */
export function safeSeriesVnDate(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const plainDay = parseGregorianDay(trimmed);
  if (plainDay !== null) return plainDay;
  const canonical = parseCanonicalIsoDatetime(trimmed);
  if (canonical === null || !Number.isFinite(Date.parse(canonical))) return null;
  try {
    return parseGregorianDay(vnDateOf(canonical));
  } catch {
    return null;
  }
}

function resolveToday(today: string | undefined): string {
  return parseGregorianDay(today) ?? vietnamToday();
}

function parseEpochMs(iso: string | null | undefined): number | null {
  const canonical = parseCanonicalIsoDatetime(iso);
  if (canonical === null) return null;
  const ms = Date.parse(canonical);
  return Number.isFinite(ms) ? ms : null;
}

interface OrgSnapshot {
  liveOrgSlug: string;
  cachedOrgSlug: string;
  cachedOrgId: string;
  cacheEpoch: number;
}

function readActiveOrgSlug(): string {
  const live = readLiveOrgSlug();
  const slug = live !== undefined ? live : getCurrentOrg();
  return typeof slug === 'string' ? slug.trim() : '';
}

function readCachedOrgIdentity(): { orgId: string; orgSlug: string } {
  if (typeof queryClient.getQueryData !== 'function') return { orgId: '', orgSlug: '' };
  try {
    const data = queryClient.getQueryData<{ orgId?: unknown; slug?: unknown }>(orpc.org.get.queryOptions().queryKey);
    return {
      orgId: typeof data?.orgId === 'string' ? data.orgId.trim() : '',
      orgSlug: typeof data?.slug === 'string' ? data.slug.trim() : '',
    };
  } catch {
    return { orgId: '', orgSlug: '' };
  }
}

function captureOrgSnapshot(): OrgSnapshot {
  const cached = readCachedOrgIdentity();
  return {
    liveOrgSlug: readActiveOrgSlug(),
    cachedOrgSlug: cached.orgSlug,
    cachedOrgId: cached.orgId,
    cacheEpoch: getCacheEpoch(queryClient),
  };
}

function isSameOrgSnapshot(origin: OrgSnapshot): boolean {
  if (getCacheEpoch(queryClient) !== origin.cacheEpoch) return false;
  if (readActiveOrgSlug() !== origin.liveOrgSlug) return false;
  const cached = readCachedOrgIdentity();
  if (origin.cachedOrgSlug !== '' && cached.orgSlug !== origin.cachedOrgSlug) return false;
  if (origin.cachedOrgId !== '' && cached.orgId !== origin.cachedOrgId) return false;
  return true;
}

const refreshSeries = (meetingId: string, origin: OrgSnapshot) => {
  if (!isSameOrgSnapshot(origin)) return;
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.series.openItems.queryKey({ input: { meetingId } }) });
};

const refreshNotes = (meetingId: string, origin: OrgSnapshot) => {
  if (!isSameOrgSnapshot(origin)) return;
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.queryKey({ input: { meetingId } }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.notesMinutes.status.queryKey({ input: { meetingId } }) });
};

const refreshNotesOnly = (meetingId: string, origin: OrgSnapshot) => {
  if (!isSameOrgSnapshot(origin)) return;
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.queryKey({ input: { meetingId } }) });
};

function readPropSafely(obj: object, key: string): unknown {
  try {
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** Detects NOTES_STALE across direct and nested cause/data/response.data error shapes with bounded depth and getter safety. */
export function isNotesStaleError(error: unknown): boolean {
  if (typeof error === 'string') return error.trim() === 'NOTES_STALE';
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return false;
  const seen = new Set<object>();
  const stack: Array<{ node: object; depth: number }> = [{ node: error, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (seen.has(current.node)) continue;
    seen.add(current.node);

    const code = readPropSafely(current.node, 'code');
    if (code === 'NOTES_STALE') return true;
    const message = readPropSafely(current.node, 'message');
    if (typeof message === 'string' && message.trim() === 'NOTES_STALE') return true;

    if (current.depth >= MAX_ERROR_TRAVERSAL_DEPTH) continue;
    for (const key of ['data', 'cause', 'response', 'error'] as const) {
      const child = readPropSafely(current.node, key);
      if (typeof child === 'string' && child.trim() === 'NOTES_STALE') return true;
      if (child !== null && (typeof child === 'object' || typeof child === 'function') && !seen.has(child)) {
        stack.push({ node: child, depth: current.depth + 1 });
      }
    }
  }
  return false;
}

export function MeetingSeries({ meetingId, isRecorder, startedAt, today }: { meetingId: string; isRecorder: boolean; startedAt: string | null; today?: string }) {
  const open = useQuery({ ...orpc.meetings.series.openItems.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const { members, userId, orgSlug } = useMe();
  // Fail closed on query errors instead of rendering stale cached previous-meeting items.
  if (open.isError || open.error != null) return null;
  const data = open.data;
  if (!data) return null;
  if (typeof data.meetingId === 'string' && data.meetingId !== meetingId) return null;
  const liveOrg = readActiveOrgSlug();
  const cachedOrgSlug = typeof orgSlug === 'string' ? orgSlug.trim() : '';
  // Fail closed during a transient org-switch render if live org slug and cached org.get disagree.
  if (liveOrg !== '' && cachedOrgSlug !== '' && liveOrg !== cachedOrgSlug) return null;
  const currentOrg = liveOrg || cachedOrgSlug;
  const cachedOrgId = readCachedOrgIdentity().orgId;
  const cacheEpoch = getCacheEpoch(queryClient);
  const scopeKey = `${currentOrg}\0${cachedOrgId}\0${cacheEpoch}\0${meetingId}`;
  const resolvedToday = resolveToday(today);
  const whoOf = (item: SeriesOpenItem) =>
    sanitizeSeriesText(item.whoUserId ? memberLabel(members, item.whoUserId, item.who) : (item.assigneeSeat ?? item.who));
  // Keyed by org, cache epoch, and meeting: pills, copy feedback, carry lock, and search start afresh on another org or meeting.
  return (
    <div className="space-y-3" data-testid="meeting-series">
      {data.previous && (
        <OpenItemsCard
          key={`open-${scopeKey}`}
          meetingId={meetingId}
          previous={data.previous}
          items={data.items}
          cut={data.cut === true}
          isRecorder={isRecorder}
          userId={userId}
          today={resolvedToday}
          whoOf={whoOf}
        />
      )}
      {isRecorder && <Follow key={`follow-${scopeKey}`} meetingId={meetingId} inSeries={data.inSeries} startedAt={startedAt} userId={userId} />}
    </div>
  );
}

function OpenItemsCard({
  meetingId,
  previous,
  items,
  cut,
  isRecorder,
  userId,
  today,
  whoOf,
}: {
  meetingId: string;
  previous: { title: string; startedAt: string };
  items: SeriesOpenItem[];
  cut: boolean;
  isRecorder: boolean;
  userId: string | null;
  today: string;
  whoOf: (item: SeriesOpenItem) => string;
}) {
  const t = useTranslations('meetings.series');
  const [filter, setFilter] = useState<SeriesTriageFilter>('all');
  const [notesBusy, setNotesBusy] = useState(false);
  const [copying, setCopying] = useState(false);
  const carryLockSeqRef = useRef(0);
  const activeCarryTokenRef = useRef<number | null>(null);
  const copyingRef = useRef(false);
  const copyReqRef = useRef(0);
  const copyInvokedRef = useRef(false);
  const mountedRef = useRef(true);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const isRecorderRef = useRef(isRecorder);
  isRecorderRef.current = isRecorder;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeCarryTokenRef.current = null;
      copyReqRef.current += 1;
      copyingRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!isRecorder) {
      activeCarryTokenRef.current = null;
      setNotesBusy(false);
    }
  }, [isRecorder]);

  const isCardContextActive = useCallback((reqMeetingId: string, origin: OrgSnapshot): boolean => {
    return (
      mountedRef.current &&
      isRecorderRef.current &&
      meetingIdRef.current === reqMeetingId &&
      isSameOrgSnapshot(origin)
    );
  }, []);

  const isCarryActive = useCallback(
    (reqMeetingId: string, origin: OrgSnapshot, token: number): boolean =>
      isCardContextActive(reqMeetingId, origin) && activeCarryTokenRef.current === token,
    [isCardContextActive],
  );

  const beginNoteCarry = useCallback((): number | null => {
    if (!mountedRef.current || !isRecorderRef.current || activeCarryTokenRef.current !== null) return null;
    const token = ++carryLockSeqRef.current;
    activeCarryTokenRef.current = token;
    setNotesBusy(true);
    return token;
  }, []);

  const endNoteCarry = useCallback((token: number) => {
    if (activeCarryTokenRef.current !== token) return;
    activeCarryTokenRef.current = null;
    if (mountedRef.current) setNotesBusy(false);
  }, []);

  const runLockedCopy = useCallback(async (text: string): Promise<boolean> => {
    copyInvokedRef.current = true;
    const reqId = ++copyReqRef.current;
    const origin = captureOrgSnapshot();
    const reqMeetingId = meetingIdRef.current;
    try {
      return await copyTextWithFallback(text);
    } finally {
      if (copyReqRef.current === reqId) {
        copyingRef.current = false;
      }
      if (
        mountedRef.current &&
        meetingIdRef.current === reqMeetingId &&
        isSameOrgSnapshot(origin) &&
        copyReqRef.current === reqId
      ) {
        setCopying(false);
      }
    }
  }, []);

  const copy = useCopyFeedback(runLockedCopy);
  const resetCopyFeedback = copy.reset;

  const resetCopy = useCallback(() => {
    copyReqRef.current += 1;
    copyingRef.current = false;
    if (mountedRef.current) setCopying(false);
    resetCopyFeedback();
  }, [resetCopyFeedback]);

  const selectFilter = (nextFilter: SeriesTriageFilter) => {
    if (nextFilter === filter) return;
    resetCopy();
    setFilter(nextFilter);
  };

  const counts = seriesTriageCounts(items, userId, today);
  const visible = items.filter((item) => matchesSeriesTriage(item, filter, userId, today));
  const checklist = formatSeriesChecklist(visible, whoOf);

  const prevChecklistScopeRef = useRef(`${meetingId}\0${filter}\0${checklist}`);
  useEffect(() => {
    const nextScope = `${meetingId}\0${filter}\0${checklist}`;
    if (prevChecklistScopeRef.current !== nextScope) {
      prevChecklistScopeRef.current = nextScope;
      resetCopy();
    }
  }, [meetingId, filter, checklist, resetCopy]);

  const handleCopy = () => {
    if (!mountedRef.current || copyingRef.current || checklist === '') return;
    copyingRef.current = true;
    copyInvokedRef.current = false;
    setCopying(true);
    copy.run(checklist);
    if (!copyInvokedRef.current) {
      copyingRef.current = false;
      setCopying(false);
    }
  };

  const previousTitle = sanitizeSeriesText(previous.title);
  const previousDate = safeSeriesVnDate(previous.startedAt);
  const fromDescription = previousDate !== null ? t('from', { title: previousTitle, date: previousDate }) : previousTitle;

  return (
    <Card data-testid="series-open-items">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('title')}</CardTitle>
        {fromDescription !== '' && <CardDescription className="text-xs text-muted-foreground">{fromDescription}</CardDescription>}
      </CardHeader>
      <CardContent className="space-y-3">
        {items.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <div role="group" aria-label={t('triageLabel')} className="flex flex-wrap gap-1.5" data-testid="series-triage">
              {SERIES_TRIAGE_FILTERS.map((key) => (
                <Button
                  key={key}
                  type="button"
                  size="sm"
                  className={PHONE_BUTTON}
                  variant={filter === key ? 'default' : 'outline'}
                  aria-pressed={filter === key}
                  onClick={() => selectFilter(key)}
                  data-testid={`series-triage-${key}`}
                >
                  {t(`triage.${key}`, { count: String(counts[key]) })}
                </Button>
              ))}
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_BUTTON}
              disabled={checklist === '' || copying}
              loading={copying}
              onClick={handleCopy}
              data-testid="series-copy"
            >
              {t('copyOpen')}
            </Button>
            {/* Keyed by the filter: its result speaks of the items it carried, not of another filter's. */}
            {isRecorder && (
              <CarryAll
                key={filter}
                meetingId={meetingId}
                items={visible}
                whoOf={whoOf}
                notesBusy={notesBusy}
                beginNoteCarry={beginNoteCarry}
                endNoteCarry={endNoteCarry}
                isCarryActive={isCarryActive}
              />
            )}
            <span role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="series-copy-status">
              {copy.state === 'copied' ? t('copied') : copy.state === 'failed' ? t('copyFailed') : null}
            </span>
          </div>
        )}
        {items.length > 0 && visible.length === 0 && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground" data-testid="series-triage-empty">
            <span>{t('triageEmpty')}</span>
            <Button type="button" size="sm" variant="ghost" className={PHONE_BUTTON} onClick={() => selectFilter('all')}>
              {t('triageReset')}
            </Button>
          </div>
        )}
        {visible.length > 0 && (
          <ul className="space-y-2">
            {visible.map((item) => (
              <OpenItem
                key={item.id}
                item={item}
                meetingId={meetingId}
                isRecorder={isRecorder}
                overdue={isSeriesItemOverdue(item, today)}
                who={whoOf(item)}
                notesBusy={notesBusy}
                beginNoteCarry={beginNoteCarry}
                endNoteCarry={endNoteCarry}
                isCardContextActive={isCardContextActive}
                isCarryActive={isCarryActive}
              />
            ))}
          </ul>
        )}
        {cut && (
          <p className="text-xs text-muted-foreground" data-testid="series-cut">
            {t('cut', { count: String(SERIES_ITEMS_MAX) })}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

interface CarryAllVars {
  toAdd: string[];
  reqMeetingId: string;
  origin: OrgSnapshot;
  token: number;
}

type CarryAllResult = { kind: 'full' } | { kind: 'done'; added: number } | { kind: 'aborted' };

// The recorder carries every visible item into their own notes at once: one read of the notes, one save stamped with that read, so an edit in between is refused as stale and not lost (#5881).
function CarryAll({
  meetingId,
  items,
  whoOf,
  notesBusy,
  beginNoteCarry,
  endNoteCarry,
  isCarryActive,
}: {
  meetingId: string;
  items: SeriesOpenItem[];
  whoOf: (item: SeriesOpenItem) => string;
  notesBusy: boolean;
  beginNoteCarry: () => number | null;
  endNoteCarry: (token: number) => void;
  isCarryActive: (reqMeetingId: string, origin: OrgSnapshot, token: number) => boolean;
}) {
  const t = useTranslations('meetings.series');
  const lines = seriesChecklistLines(items, whoOf);
  const carry = useMutation({
    mutationFn: async ({ toAdd, reqMeetingId, origin, token }: CarryAllVars): Promise<CarryAllResult> => {
      if (!isCarryActive(reqMeetingId, origin, token)) return { kind: 'aborted' };
      const notes = await orpc.meetings.results.notesGet.call({ meetingId: reqMeetingId });
      if (!isCarryActive(reqMeetingId, origin, token)) return { kind: 'aborted' };
      const next = appendNoteLines(notes.body, toAdd);
      if (next.kind === 'full') return { kind: 'full' };
      if (next.added === 0) return { kind: 'done', added: 0 };
      await orpc.meetings.results.notesSave.call({ meetingId: reqMeetingId, body: next.body, basedOn: notes.updatedAt });
      return { kind: 'done', added: next.added };
    },
    onSuccess: (result, vars) => {
      if (result.kind === 'aborted') return;
      if (result.kind === 'done' && result.added > 0) refreshNotes(vars.reqMeetingId, vars.origin);
    },
    onError: (error, vars) => {
      if (isNotesStaleError(error)) refreshNotesOnly(vars.reqMeetingId, vars.origin);
    },
    onSettled: (_data, _error, vars) => {
      endNoteCarry(vars.token);
    },
  });
  const handleCarryAll = () => {
    if (lines.length === 0 || notesBusy || carry.isPending) return;
    const token = beginNoteCarry();
    if (token === null) return;
    carry.reset();
    try {
      carry.mutate({
        toAdd: lines,
        reqMeetingId: meetingId,
        origin: captureOrgSnapshot(),
        token,
      });
    } catch (err) {
      endNoteCarry(token);
      throw err;
    }
  };
  const result = carry.data;
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className={PHONE_BUTTON}
        disabled={lines.length === 0 || notesBusy}
        loading={carry.isPending}
        onClick={handleCarryAll}
        data-testid="series-carry-all"
      >
        {t('carryAll')}
      </Button>
      <span role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="series-carry-all-status">
        {result?.kind === 'done' ? (result.added === 0 ? t('carryAllNone') : t('carryAllDone', { count: result.added })) : null}
      </span>
      {result?.kind === 'full' && <ErrorText>{t('carryAllFull')}</ErrorText>}
      {carry.error && <ErrorText>{errorMessage(carry.error)}</ErrorText>}
    </>
  );
}

interface OpenItemCarryVars {
  reqMeetingId: string;
  title: string;
  who: string;
  origin: OrgSnapshot;
  token: number;
}

type OpenItemCarryResult = { kind: 'full' } | { kind: 'done' } | { kind: 'aborted' };

function OpenItem({
  item,
  meetingId,
  isRecorder,
  overdue,
  who,
  notesBusy,
  beginNoteCarry,
  endNoteCarry,
  isCardContextActive,
  isCarryActive,
}: {
  item: SeriesOpenItem;
  meetingId: string;
  isRecorder: boolean;
  overdue: boolean;
  who: string;
  notesBusy: boolean;
  beginNoteCarry: () => number | null;
  endNoteCarry: (token: number) => void;
  isCardContextActive: (reqMeetingId: string, origin: OrgSnapshot) => boolean;
  isCarryActive: (reqMeetingId: string, origin: OrgSnapshot, token: number) => boolean;
}) {
  const t = useTranslations('meetings.series');
  const itemTitleId = useId();
  const carriedStatusRef = useRef<HTMLSpanElement | null>(null);
  const mountedRef = useRef(true);
  const rafRef = useRef<number | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);
  const carry = useMutation({
    // The recorder's own notes are read and saved by the existing commands: the line goes at the end of what they have, once, and nothing is cut.
    mutationFn: async ({ reqMeetingId, title, who: itemWho, origin, token }: OpenItemCarryVars): Promise<OpenItemCarryResult> => {
      if (!isCarryActive(reqMeetingId, origin, token)) return { kind: 'aborted' };
      const line = noteLineFor(title, itemWho);
      if (line === '') return { kind: 'aborted' };
      const notes = await orpc.meetings.results.notesGet.call({ meetingId: reqMeetingId });
      if (!isCarryActive(reqMeetingId, origin, token)) return { kind: 'aborted' };
      const next = appendNoteLine(notes.body, line);
      if (next === null) return { kind: 'full' };
      // The stamp of the notes it just read: a put into them (or an editor save) between this read and the save is refused as stale, and the click is made again on the new notes, not lost (#5881).
      await orpc.meetings.results.notesSave.call({ meetingId: reqMeetingId, body: next, basedOn: notes.updatedAt });
      return { kind: 'done' };
    },
    onSuccess: (result, vars) => {
      if (result.kind !== 'done') return;
      refreshNotes(vars.reqMeetingId, vars.origin);
      if (!mountedRef.current || !isCarryActive(vars.reqMeetingId, vars.origin, vars.token)) return;
      // The button that held the focus is gone: the focus goes to its result.
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        if (!mountedRef.current || !isCardContextActive(vars.reqMeetingId, vars.origin)) return;
        carriedStatusRef.current?.focus();
      });
    },
    onError: (error, vars) => {
      if (isNotesStaleError(error)) refreshNotesOnly(vars.reqMeetingId, vars.origin);
    },
    onSettled: (_data, _error, vars) => {
      endNoteCarry(vars.token);
    },
  });
  const displayTitle = sanitizeSeriesText(item.title);
  const displayWho = sanitizeSeriesText(who);
  const carryLine = noteLineFor(displayTitle, displayWho);
  const dueDate = safeSeriesVnDate(item.due);
  const taskStatusKey =
    typeof item.taskStatus === 'string' && Object.prototype.hasOwnProperty.call(TASK_STATUS_KEYS, item.taskStatus)
      ? TASK_STATUS_KEYS[item.taskStatus as keyof typeof TASK_STATUS_KEYS]
      : null;
  const carried = carry.data?.kind === 'done';
  const full = carry.data?.kind === 'full';
  const handleCarry = () => {
    if (carried || carryLine === '' || notesBusy || carry.isPending) return;
    const token = beginNoteCarry();
    if (token === null) return;
    carry.reset();
    try {
      carry.mutate({
        reqMeetingId: meetingId,
        title: displayTitle,
        who: displayWho,
        origin: captureOrgSnapshot(),
        token,
      });
    } catch (err) {
      endNoteCarry(token);
      throw err;
    }
  };
  return (
    <li className="flex flex-wrap items-center gap-2 text-sm" data-testid="series-item" data-assigned={item.assigned}>
      <span id={itemTitleId} className="font-medium">{displayTitle}</span>
      {displayWho !== '' && <span className="text-muted-foreground">{displayWho}</span>}
      {item.taskHidden === true ? (
        <span className="text-xs text-muted-foreground" data-testid="series-task-hidden">{t('taskHidden')}</span>
      ) : item.assigned ? (
        taskStatusKey !== null && <Badge variant="outline">{t(taskStatusKey)}</Badge>
      ) : (
        <Badge variant="secondary">{t('unassigned')}</Badge>
      )}
      {dueDate !== null && <span className="text-xs text-muted-foreground">{t('due', { date: dueDate })}</span>}
      {overdue && (
        <Badge variant="destructive" data-testid="series-overdue">
          {t('overdue')}
        </Badge>
      )}
      {/* The button is replaced by its result, so the result is a live region that was already there (the button's name gets the item's title as its description). */}
      {isRecorder && (
        <>
          {!carried && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_BUTTON}
              aria-describedby={itemTitleId}
              disabled={notesBusy || carryLine === ''}
              loading={carry.isPending}
              onClick={handleCarry}
            >
              {t('carry')}
            </Button>
          )}
          <span ref={carriedStatusRef} tabIndex={-1} role="status" className="text-xs text-muted-foreground">
            {carried ? t('carried') : null}
          </span>
        </>
      )}
      {full && <ErrorText>{t('notesFull')}</ErrorText>}
      {carry.error && <ErrorText>{errorMessage(carry.error)}</ErrorText>}
    </li>
  );
}

interface FollowVars {
  previousMeetingId: string | null;
  reqMeetingId: string;
  origin: OrgSnapshot;
}

// The recorder says this meeting follows an earlier one they recorded (or leaves its series). The earlier meetings offered are the ones they recorded that started before this one.
function Follow({ meetingId, inSeries, startedAt, userId }: { meetingId: string; inSeries: boolean; startedAt: string | null; userId: string | null }) {
  const t = useTranslations('meetings.series');
  const list = useQuery({ ...orpc.meetings.list.queryOptions({ input: { limit: 100 } }), enabled: !inSeries, ...READ_ONCE });
  const [pick, setPick] = useState('');
  const [query, setQuery] = useState('');
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const composingRef = useRef(false);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inFlightRef.current = false;
    };
  }, []);
  const isSameFollowContext = (vars: { reqMeetingId: string; origin: OrgSnapshot }): boolean =>
    mountedRef.current && meetingIdRef.current === vars.reqMeetingId && isSameOrgSnapshot(vars.origin);

  const set = useMutation({
    mutationFn: async (vars: FollowVars): Promise<{ aborted: boolean }> => {
      if (!isSameFollowContext(vars)) return { aborted: true };
      await orpc.meetings.series.set.call({ meetingId: vars.reqMeetingId, previousMeetingId: vars.previousMeetingId });
      return { aborted: false };
    },
    onSuccess: (res, vars) => {
      if (res.aborted) return;
      if (isSameFollowContext(vars)) {
        setPick('');
        setQuery('');
      }
      refreshSeries(vars.reqMeetingId, vars.origin);
    },
    onSettled: () => {
      inFlightRef.current = false;
    },
  });
  const submitSeries = (previousMeetingId: string | null) => {
    if (inFlightRef.current || set.isPending) return;
    inFlightRef.current = true;
    set.reset();
    try {
      set.mutate({
        previousMeetingId,
        reqMeetingId: meetingId,
        origin: captureOrgSnapshot(),
      });
    } catch (err) {
      inFlightRef.current = false;
      throw err;
    }
  };
  const activeUserId = userId !== null && userId.trim() !== '' ? userId.trim() : null;
  const currentStartedAtMs = parseEpochMs(startedAt);
  const earlier =
    activeUserId === null || list.isError || list.error != null
      ? []
      : (list.data ?? []).filter((m) => {
          if (m.id === meetingId) return false;
          if (typeof m.recorderUserId !== 'string' || m.recorderUserId.trim() === '') return false;
          if (m.recorderUserId.trim() !== activeUserId) return false;
          if (m.startedAt === null) return false;
          const candidateMs = parseEpochMs(m.startedAt);
          if (candidateMs === null || safeSeriesVnDate(m.startedAt) === null) return false;
          if (startedAt === null) return true;
          return currentStartedAtMs !== null && candidateMs < currentStartedAtMs;
        });
  if (inSeries) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="series-leave">
        <span>{t('inSeries')}</span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={PHONE_BUTTON}
          disabled={set.isPending}
          loading={set.isPending}
          onClick={() => submitSeries(null)}
        >
          {t('leave')}
        </Button>
        {set.error && <ErrorText>{errorMessage(set.error)}</ErrorText>}
      </div>
    );
  }
  if (earlier.length === 0) return null;
  // The picked meeting stays offered while the search hides the others, so the select never holds a value it does not list.
  const found = searchEarlierMeetings(earlier, query);
  const shown = pick !== '' && !found.some((m) => m.id === pick) ? [...earlier.filter((m) => m.id === pick), ...found] : found;
  return (
    <div className="space-y-1" data-testid="series-follow">
      <p className="text-sm font-medium">{t('follow')}</p>
      <p className="text-xs text-muted-foreground">{t('followHint')}</p>
      <div className="flex flex-wrap items-center gap-2">
        {earlier.length > 1 && (
          <Input
            type="search"
            className="max-w-xs max-md:min-h-11"
            aria-label={t('followSearch')}
            placeholder={t('followSearch')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onBlur={() => {
              composingRef.current = false;
            }}
            onKeyDown={(e) => {
              const isComposing = composingRef.current || isImeComposing(e);
              if (e.key === 'Escape' && !isComposing && query !== '') {
                e.preventDefault();
                setQuery('');
              }
            }}
            data-testid="series-follow-search"
          />
        )}
        <NativeSelect
          aria-label={t('follow')}
          className={PHONE_BUTTON}
          value={pick}
          disabled={set.isPending}
          onChange={(e) => setPick(e.target.value)}
        >
          <NativeSelectOption value="">{t('followPlaceholder')}</NativeSelectOption>
          {shown.map((m) => {
            const safeTitle = sanitizeSeriesText(m.title);
            const safeDate = safeSeriesVnDate(m.startedAt);
            return (
              <NativeSelectOption key={m.id} value={m.id}>
                {safeDate !== null ? `${safeTitle} (${safeDate})` : safeTitle}
              </NativeSelectOption>
            );
          })}
        </NativeSelect>
        <Button
          type="button"
          size="sm"
          className={PHONE_BUTTON}
          disabled={pick === '' || set.isPending}
          loading={set.isPending}
          onClick={() => {
            if (pick === '') return;
            submitSeries(pick);
          }}
        >
          {t('followApply')}
        </Button>
      </div>
      {query.trim() !== '' && found.length === 0 && (
        <p role="status" className="text-xs text-muted-foreground" data-testid="series-follow-none">
          {t('followSearchNone')}
        </p>
      )}
      {set.error && <ErrorText>{errorMessage(set.error)}</ErrorText>}
    </div>
  );
}
