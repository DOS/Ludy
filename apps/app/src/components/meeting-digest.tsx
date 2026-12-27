// SPDX-License-Identifier: AGPL-3.0-only
// "Tuần này" (#3949, plan docs/plan/meetings.md §1 "the weekly job"): on the meetings page, what was decided in the meetings the member reads over the last 7, 14 or 30 days and what is still open, meeting by meeting.
// The facts are read by code as the member (a meeting they do not read, a draft result and a meeting past its text date show nothing) and work with AI off. Every fact is numbered and sits under the meeting
// it comes from, with a link. On top, one click has the member's own Vy write two or three sentences from those numbered facts: code checked each sentence before it got here (it must cite facts above and write
// no figure or date they do not hold), the answer lives only in this component's state and is never stored.
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  DIGEST_DAYS,
  DIGEST_LINES_MAX,
  briefItemOwner,
  digestLines,
  factsKeyOf,
  vnDateOf,
  type DigestAnswer,
  type DigestAsk,
  type DigestFacts,
  type DigestLine,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText } from './ui.tsx';
import { askBlocked } from './meeting-ask.tsx';
import { AiActionButton } from './ai-action-button.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { FactNumber, OpenItemLine } from './meeting-open-item.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  countDigestSummary,
  filterDigestMeetings,
  formatFilteredDigestPlainText,
  type DigestKindFilter,
  type FilteredDigestMeeting,
} from '../lib/meeting-recap-digest-workbench.ts';
import { copyPlainText, formatWeeklyDigestPlainText, isDigestAnswerStale } from '../lib/open-actions-filters.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

// Reading the facts is a sensitive read that leaves an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const EMPTY_MEMBERS: readonly { userId: string; displayName: string | null; email: string }[] = [];
const KNOWN_FAILURES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'DIGEST_TIMEOUT', 'DIGEST_FAILED', 'DIGEST_UNPARSABLE', 'DIGEST_TOO_LONG', 'DIGEST_NOTHING', 'DIGEST_BUSY'] as const;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:[TtZz\s]|$)/;
const MAX_JS_DATE_MS = 8.64e15;

export const DIGEST_SEARCH_MAX_LENGTH = 200;

function sanitizeDigestInlineText(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  const stripped = value.replace(/\p{Cs}/gu, '');
  const wellFormed = typeof stripped.toWellFormed === 'function' ? stripped.toWellFormed() : stripped;
  return wellFormed
    .replace(/\p{Cf}/gu, '')
    .replace(/[\u0085\u2028\u2029\s]+/gu, ' ')
    .replace(/\p{Cc}/gu, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function isValidIsoDay(value: string): boolean {
  const match = ISO_DAY_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(0, 0, 0, 0);
  return (
    Number.isFinite(probe.getTime()) &&
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function safeDigestIsoInstant(value: unknown): string | null {
  const clean = sanitizeDigestInlineText(value);
  if (clean === '') return null;
  const prefixMatch = ISO_DATETIME_DATE_PREFIX_RE.exec(clean);
  if (prefixMatch && !isValidIsoDay(prefixMatch[1]!)) return null;
  const ms = Date.parse(clean);
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_JS_DATE_MS) return null;
  return new Date(ms).toISOString();
}

/** Resolves a valid Vietnam calendar day (YYYY-MM-DD) from an ISO timestamp without throwing. */
export function safeDigestVnDate(value: unknown): string {
  const iso = safeDigestIsoInstant(value);
  if (iso === null) return '';
  try {
    const day = sanitizeDigestInlineText(vnDateOf(iso));
    return isValidIsoDay(day) ? day : '';
  } catch {
    return '';
  }
}

/** Validates a digest window select value against `DIGEST_DAYS`, returning null on invalid input. */
export function parseDigestDays(raw: unknown): DigestAsk['days'] | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const trimmed = typeof raw === 'string' ? raw.trim() : String(raw);
  if (trimmed === '') return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed)) return null;
  return (DIGEST_DAYS as readonly number[]).includes(parsed) ? (parsed as DigestAsk['days']) : null;
}

const DIGEST_STATUS_TEXT: Record<string, string> = {
  todo: 'to do',
  in_progress: 'in progress',
  waiting: 'waiting',
  in_review: 'in review',
};

function flatCodePoints(value: unknown, max: number): string {
  return Array.from(sanitizeDigestInlineText(value)).slice(0, max).join('');
}

function safeDigestLines(facts: DigestFacts): DigestLine[] {
  try {
    return digestLines(facts);
  } catch {
    const fallbackLines: DigestLine[] = [];
    const rawMeetings = Array.isArray(facts?.meetings) ? facts.meetings : [];
    for (const meeting of rawMeetings) {
      if (!meeting) continue;
      const where = {
        meeting: flatCodePoints(meeting.title, 120),
        date: safeDigestVnDate(meeting.startedAt),
        meetingId: meeting.meetingId,
      };
      const rawDecisions = Array.isArray(meeting.decisions) ? meeting.decisions : [];
      const rawItems = Array.isArray(meeting.items) ? meeting.items : [];
      for (const decision of rawDecisions) {
        if (fallbackLines.length >= DIGEST_LINES_MAX) break;
        fallbackLines.push({
          n: fallbackLines.length + 1,
          kind: 'decision',
          text: flatCodePoints(decision, 300),
          ...where,
        });
      }
      for (const item of rawItems) {
        if (fallbackLines.length >= DIGEST_LINES_MAX) break;
        if (!item) continue;
        const owner = flatCodePoints(briefItemOwner(item), 100);
        const safeDue =
          item.due !== null
            ? (safeDigestVnDate(item.due) || null)
            : (typeof item.whenDate === 'string' && isValidIsoDay(sanitizeDigestInlineText(item.whenDate))
                ? sanitizeDigestInlineText(item.whenDate)
                : null);
        const statusLabel = item.taskStatus !== null ? (DIGEST_STATUS_TEXT[item.taskStatus] ?? item.taskStatus) : null;
        const parts = [
          item.assigned ? 'accepted as a task' : 'not given to anyone yet',
          ...(owner !== '' ? [`owner: ${owner}`] : []),
          ...(safeDue !== null ? [`due: ${safeDue}`] : []),
          ...(statusLabel !== null ? [`status: ${statusLabel}`] : []),
        ];
        fallbackLines.push({
          n: fallbackLines.length + 1,
          kind: 'item',
          text: `${flatCodePoints(item.title, 300)} (${parts.join('; ')})`,
          ...where,
        });
      }
      if (fallbackLines.length >= DIGEST_LINES_MAX) break;
    }
    return fallbackLines;
  }
}

// How a fixed code of a failed answer reads: the codes this screen knows, else the general words.
export function digestFailureKey(code: string | null): (typeof KNOWN_FAILURES)[number] | 'default' {
  return (KNOWN_FAILURES as readonly string[]).includes(code ?? '') ? (code as (typeof KNOWN_FAILURES)[number]) : 'default';
}

// A synchronous lock for a metered click: React state only updates after a re-render, so two quick clicks would both see "not pending" and both spend (#10525). The first click takes the lock; it is given back when the call settles.
export function createRunLock(): { tryAcquire: () => boolean; release: () => void; held: () => boolean } {
  let busy = false;
  return {
    tryAcquire: () => {
      if (busy) return false;
      busy = true;
      return true;
    },
    release: () => {
      busy = false;
    },
    held: () => busy,
  };
}

export function MeetingDigest({ slug }: { slug: string }) {
  const t = useTranslations('meetings.digest');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const [days, setDays] = useState<DigestAsk['days']>(7);
  // The picker changes the facts below it while the focus stays on it: once the new window has loaded, a polite line says which one is shown (WCAG 4.1.3). Empty until the member uses the picker.
  const [picked, setPicked] = useState(false);
  const [vyRecap, setVyRecap] = useState<{ slug: string; days: DigestAsk['days']; answer: DigestAnswer } | null>(null);
  const vyRecapRef = useRef(vyRecap);
  vyRecapRef.current = vyRecap;
  const [kindFilter, setKindFilter] = useState<DigestKindFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [copying, setCopying] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedFiltered, setCopiedFiltered] = useState(false);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const mountedRef = useRef(true);
  const copyRequestSeqRef = useRef(0);
  const copyInFlightRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [digestEpoch, setDigestEpoch] = useState(0);
  const digestEpochRef = useRef(0);
  digestEpochRef.current = digestEpoch;
  // Held by the card, not by Vy's keyed part: a window switch remounts that part, and a fresh lock there would let a second metered run start while the first is still in flight (#10525).
  const [recapLock] = useState(createRunLock);
  // The same run seen from the card, so a remounted Vy part still shows the run in flight instead of a button that does nothing.
  const [recapBusy, setRecapBusy] = useState(false);
  const handleRecapBusyChange = useCallback((nextBusy: boolean) => {
    if (mountedRef.current) setRecapBusy(nextBusy);
  }, []);

  const clearCopyFeedback = useCallback(() => {
    copyRequestSeqRef.current += 1;
    copyInFlightRef.current = false;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopying(false);
    setCopied(false);
    setCopiedFiltered(false);
    setCopyStatus(null);
    setCopyFailed(false);
  }, []);

  const [trackedSlug, setTrackedSlug] = useState(slug);
  const activeSlugRef = useRef(slug);
  if (trackedSlug !== slug) {
    setTrackedSlug(slug);
    setDays(7);
    setPicked(false);
    setDigestEpoch((e) => e + 1);
    setVyRecap(null);
    setKindFilter('all');
    setSearchQuery('');
    setCopying(false);
    setCopied(false);
    setCopiedFiltered(false);
    setCopyStatus(null);
    setCopyFailed(false);
  }
  if (activeSlugRef.current !== slug) {
    activeSlugRef.current = slug;
    copyRequestSeqRef.current += 1;
    copyInFlightRef.current = false;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copyRequestSeqRef.current += 1;
      copyInFlightRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const activeDays: DigestAsk['days'] = trackedSlug === slug ? days : 7;
  const activePicked = trackedSlug === slug ? picked : false;
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const members = orgQuery.data?.members ?? EMPTY_MEMBERS;
  // The card stays on screen while another window loads (the picker the member just used must not vanish).
  const facts = useQuery({ ...orpc.meetings.digest.facts.queryOptions({ input: { days: activeDays } }), ...READ_ONCE, placeholderData: keepPreviousData });
  const data = facts.data;
  const isWindowMismatch = facts.isPlaceholderData || (data !== undefined && data.days !== activeDays);
  // What is on screen is not (yet) the window the member asked for: the previous window held while the new one loads, a mismatched window, or the new one failed. Vy waits until the facts it would cite are current (#10525).
  const factsStale = isWindowMismatch || Boolean(facts.error);
  // The numbered facts once per render: the count and the key both read them (#7311).
  const lines = useMemo(() => (data ? safeDigestLines(data) : []), [data]);
  const pageKey = useMemo(
    () => factsKeyOf(lines.map((l) => `${l.date}\u0002${l.meeting}\u0002${l.text}`)),
    [lines],
  );
  const freshVyAnswer = useMemo(() => {
    if (!data || data.empty || isWindowMismatch || facts.error || !vyRecap) return null;
    if (vyRecap.slug !== slug || vyRecap.days !== data.days) return null;
    if (vyRecap.answer.state !== 'written' || vyRecap.answer.sentences.length === 0) return null;
    if (isDigestAnswerStale(vyRecap.answer, lines.length, pageKey)) return null;
    return vyRecap.answer;
  }, [data, isWindowMismatch, facts.error, vyRecap, slug, lines.length, pageKey]);
  const digestText = useMemo(() => {
    if (!data || data.empty || isWindowMismatch || facts.error) return '';
    try {
      return formatWeeklyDigestPlainText(data, {
        locale,
        members,
        vyAnswer: freshVyAnswer,
        vyAnswerDays: vyRecap?.days,
      });
    } catch {
      return '';
    }
  }, [data, isWindowMismatch, facts.error, locale, members, freshVyAnswer, vyRecap?.days]);
  const summary = useMemo(() => (data && !data.empty ? countDigestSummary(data) : null), [data]);
  const hasActiveFilter = kindFilter !== 'all' || searchQuery.trim() !== '';
  const filtered = useMemo(
    () => (data && !data.empty ? filterDigestMeetings(data, { kind: kindFilter, query: searchQuery, members }) : null),
    [data, kindFilter, searchQuery, members],
  );
  const filteredDigestText = useMemo(() => {
    if (!data || data.empty || isWindowMismatch || facts.error || !hasActiveFilter || !filtered || filtered.meetings.length === 0) {
      return '';
    }
    try {
      return formatFilteredDigestPlainText(data.days, filtered.meetings, { locale, members });
    } catch {
      return '';
    }
  }, [data, isWindowMismatch, facts.error, hasActiveFilter, filtered, locale, members]);
  const canCopyDigest = digestText !== '';
  const canCopyFiltered = filteredDigestText !== '' && (filtered?.visibleFacts ?? 0) > 0;

  const handleCopyDigest = () => {
    if (!mountedRef.current || !data || !canCopyDigest || copyInFlightRef.current) return;
    copyInFlightRef.current = true;
    setCopying(true);
    const seq = ++copyRequestSeqRef.current;
    const windowDays = data.days;
    void (async () => {
      let ok = false;
      try {
        const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
        ok = await copyPlainText(digestText, clipboard);
      } catch {
        ok = false;
      } finally {
        if (copyRequestSeqRef.current === seq) {
          copyInFlightRef.current = false;
        }
      }
      if (!mountedRef.current || copyRequestSeqRef.current !== seq) return;
      setCopying(false);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (ok) {
        setCopied(true);
        setCopiedFiltered(false);
        setCopyFailed(false);
        setCopyStatus(t('copyDigestStatus', { count: windowDays }));
        copyTimerRef.current = setTimeout(() => {
          if (!mountedRef.current || copyRequestSeqRef.current !== seq) return;
          setCopied(false);
          setCopyStatus(null);
          copyTimerRef.current = null;
        }, 2000);
      } else {
        setCopied(false);
        setCopiedFiltered(false);
        setCopyFailed(true);
        setCopyStatus(t('copyDigestFailed'));
      }
    })();
  };

  const handleCopyFiltered = () => {
    if (!mountedRef.current || !filtered || !canCopyFiltered || copyInFlightRef.current) return;
    copyInFlightRef.current = true;
    setCopying(true);
    const seq = ++copyRequestSeqRef.current;
    const shownCount = filtered.visibleFacts;
    void (async () => {
      let ok = false;
      try {
        const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
        ok = await copyPlainText(filteredDigestText, clipboard);
      } catch {
        ok = false;
      } finally {
        if (copyRequestSeqRef.current === seq) {
          copyInFlightRef.current = false;
        }
      }
      if (!mountedRef.current || copyRequestSeqRef.current !== seq) return;
      setCopying(false);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (ok) {
        setCopied(false);
        setCopiedFiltered(true);
        setCopyFailed(false);
        setCopyStatus(t('copyFilteredStatus', { count: shownCount }));
        copyTimerRef.current = setTimeout(() => {
          if (!mountedRef.current || copyRequestSeqRef.current !== seq) return;
          setCopiedFiltered(false);
          setCopyStatus(null);
          copyTimerRef.current = null;
        }, 2000);
      } else {
        setCopied(false);
        setCopiedFiltered(false);
        setCopyFailed(true);
        setCopyStatus(t('copyDigestFailed'));
      }
    })();
  };

  // The first read failed: the error stands alone. A window the member picked failed: the card stays with its picker (they may pick another window) and the error sits in it, so the focus is not lost (WCAG 2.4.3).
  if (facts.error && !data && !activePicked) return <ErrorText>{errorMessage(facts.error)}</ErrorText>;
  // Nothing else is shown until the facts have been read.
  if (!data && !facts.error) return null;
  const currentDigestEpoch = digestEpoch;
  return (
    <Card data-testid="meeting-digest">
      <CardHeader>
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
          <CardTitle role="heading" aria-level={2} className="text-base font-medium">
            {t('title')}
          </CardTitle>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!canCopyDigest || copying}
              onClick={handleCopyDigest}
              className="max-md:min-h-11"
              data-testid="digest-copy"
            >
              {copied ? t('copiedDigest') : t('copyDigest')}
            </Button>
            {hasActiveFilter && filtered && filtered.visibleFacts > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!canCopyFiltered || copying}
                onClick={handleCopyFiltered}
                className="max-md:min-h-11"
                data-testid="digest-copy-filtered"
              >
                {copiedFiltered ? t('copiedFiltered') : t('copyFiltered', { count: String(filtered.visibleFacts) })}
              </Button>
            )}
            <span
              role="status"
              aria-live="polite"
              data-testid="digest-copy-status"
              className={copyFailed ? 'text-xs text-destructive' : copyStatus ? 'text-xs text-muted-foreground' : 'sr-only'}
            >
              {copyStatus ?? ''}
            </span>
          </div>
        </div>
        <CardDescription className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{t('description')}</span>
          <NativeSelect
            aria-label={t('window')}
            className="max-md:min-h-11"
            value={String(activeDays)}
            onChange={(e) => {
              const nextDays = parseDigestDays(e.target.value);
              if (nextDays === null) return;
              setPicked(true);
              setDays(nextDays);
              if (nextDays !== activeDays) {
                setDigestEpoch((n) => n + 1);
                setVyRecap(null);
                clearCopyFeedback();
              }
            }}
            data-testid="digest-window"
          >
            {DIGEST_DAYS.map((d) => (
              <NativeSelectOption key={d} value={String(d)}>
                {t('days', { count: String(d) })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4" aria-busy={facts.isFetching || undefined}>
        <p role="status" className="sr-only" data-testid="digest-window-status">
          {activePicked && !isWindowMismatch && !facts.error ? t('windowShown', { count: String(activeDays) }) : ''}
        </p>
        {/* A failed read always says so (`ErrorText` is an alert), even while the previous window's facts are still held below it, so they are never taken for the window just picked (#10525). */}
        {facts.error && (
          <div data-testid="digest-error">
            <ErrorText>{errorMessage(facts.error)}</ErrorText>
          </div>
        )}
        {!data ? null : data.empty ? (
          <>
            <p className="text-sm text-muted-foreground" data-testid="digest-nothing">
              {t('nothing', { count: String(data.days) })}
            </p>
            {data.cut && (
              <p className="text-xs text-muted-foreground" data-testid="digest-cut">
                {t('cut')}
              </p>
            )}
          </>
        ) : (
          <>
            {summary && (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid="digest-summary-counts">
                  <Badge variant="secondary">{t('summaryMeetings', { count: summary.meetings })}</Badge>
                  <Badge variant="secondary">{t('summaryDecisions', { count: summary.decisions })}</Badge>
                  <Badge variant="secondary">{t('summaryOpen', { count: summary.open })}</Badge>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    type="search"
                    aria-label={t('searchLabel')}
                    placeholder={t('searchPlaceholder')}
                    maxLength={DIGEST_SEARCH_MAX_LENGTH}
                    value={searchQuery}
                    onChange={(e) => {
                      setSearchQuery(e.target.value.slice(0, DIGEST_SEARCH_MAX_LENGTH));
                      clearCopyFeedback();
                    }}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      if (e.key === 'Escape' && searchQuery !== '') {
                        e.preventDefault();
                        setSearchQuery('');
                        clearCopyFeedback();
                      }
                    }}
                    className="h-9 max-w-sm text-base md:text-sm max-md:min-h-11"
                    data-testid="digest-search"
                  />
                  <div
                    role="group"
                    aria-label={t('filterGroupLabel')}
                    className="flex flex-wrap items-center gap-1.5"
                    data-testid="digest-kind-filters"
                  >
                    <Button
                      type="button"
                      size="sm"
                      variant={kindFilter === 'all' ? 'default' : 'outline'}
                      className="max-md:min-h-11"
                      aria-pressed={kindFilter === 'all'}
                      onClick={() => {
                        setKindFilter('all');
                        clearCopyFeedback();
                      }}
                      data-testid="digest-filter-all"
                    >
                      {t('filterAll', { count: String(summary.total) })}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={kindFilter === 'decision' ? 'default' : 'outline'}
                      className="max-md:min-h-11"
                      aria-pressed={kindFilter === 'decision'}
                      onClick={() => {
                        setKindFilter('decision');
                        clearCopyFeedback();
                      }}
                      data-testid="digest-filter-decision"
                    >
                      {t('filterDecision', { count: String(summary.decisions) })}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={kindFilter === 'open' ? 'default' : 'outline'}
                      className="max-md:min-h-11"
                      aria-pressed={kindFilter === 'open'}
                      onClick={() => {
                        setKindFilter('open');
                        clearCopyFeedback();
                      }}
                      data-testid="digest-filter-open"
                    >
                      {t('filterOpen', { count: String(summary.open) })}
                    </Button>
                  </div>
                  <span role="status" aria-live="polite" className="sr-only" data-testid="digest-filter-status">
                    {hasActiveFilter && filtered
                      ? t('filteredCount', { shown: filtered.visibleFacts, total: filtered.totalFacts })
                      : ''}
                  </span>
                </div>
              </div>
            )}
            {filtered && filtered.meetings.length === 0 ? (
              <div className="space-y-2 rounded-md border border-dashed border-border p-3 text-sm text-muted-foreground" data-testid="digest-filter-empty">
                <p>{t('filterEmpty')}</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  onClick={() => {
                    setKindFilter('all');
                    setSearchQuery('');
                    clearCopyFeedback();
                  }}
                  data-testid="digest-filter-reset"
                >
                  {t('filterReset')}
                </Button>
              </div>
            ) : (
              <Meetings slug={slug} meetings={filtered?.meetings ?? []} />
            )}
            {data.cut && (
              <p className="text-xs text-muted-foreground" data-testid="digest-cut">
                {t('cut')}
              </p>
            )}
            <VyWords
              key={`${slug}:${activeDays}:${currentDigestEpoch}`}
              days={activeDays}
              count={lines.length}
              pageKey={pageKey}
              factsStale={factsStale}
              lock={recapLock}
              busy={recapBusy}
              onBusyChange={handleRecapBusyChange}
              onAnswerChange={(answer) => {
                if (digestEpochRef.current !== currentDigestEpoch || activeSlugRef.current !== slug) return;
                if (answer !== null || vyRecapRef.current !== null) {
                  clearCopyFeedback();
                }
                setVyRecap(answer ? { slug, days: activeDays, answer } : null);
              }}
            />
          </>
        )}
      </CardContent>
    </Card>
  );
}

// The numbered facts, meeting by meeting: the number is the one a sentence of Vy cites (decisions, then open items, in the order `digestLines` numbers them).
function Meetings({ slug, meetings }: { slug: string; meetings: readonly FilteredDigestMeeting[] }) {
  const t = useTranslations('meetings.digest');
  return (
    <div className="space-y-4 text-sm">
      {meetings.map(({ meeting, decisions, items }) => {
        const meetingDate = safeDigestVnDate(meeting.startedAt);
        return (
          <section key={meeting.meetingId} className="space-y-1" data-testid="digest-meeting">
            <h3 className="flex flex-wrap items-center gap-2 text-sm font-medium">
              <Link to="/$slug/meetings/$id" params={{ slug, id: meeting.meetingId }} className={`text-link underline ${PHONE_TARGET}`} data-testid="digest-open-meeting">
                {meeting.title}
              </Link>
              {meetingDate !== '' && (
                <span className="text-xs font-normal text-muted-foreground" data-testid="digest-meeting-date">
                  {meetingDate}
                </span>
              )}
            </h3>
            <ol className="space-y-1">
              {decisions.map((decision) => (
                <li key={`d${decision.n}`} className="flex gap-2" data-testid="digest-fact" data-kind="decision">
                  <FactNumber n={decision.n} />
                  <span>
                    <Badge variant="outline" className="mr-2">
                      {t('decision')}
                    </Badge>
                    {decision.text}
                  </span>
                </li>
              ))}
              {items.map(({ n, item }) => {
                const normalizedDue =
                  item.due !== null && safeDigestVnDate(item.due) !== '' ? safeDigestIsoInstant(item.due) : null;
                const safeItem = item.due !== null && normalizedDue !== item.due ? { ...item, due: normalizedDue } : item;
                return (
                  <OpenItemLine key={item.id} n={n} item={safeItem} testId="digest-fact" kind="item" lead={<Badge variant="outline">{t('open')}</Badge>} />
                );
              })}
            </ol>
          </section>
        );
      })}
    </div>
  );
}

type VyResultState =
  | { kind: 'idle' }
  | { kind: 'answer'; answer: DigestAnswer }
  | { kind: 'error'; error: unknown };

// The click: Vy's two or three sentences. Absent when AI is off (no model, the deployment's switch, no right to work with Vy), with the reason said when the member could expect it to be there.
function VyWords({
  days,
  count,
  pageKey,
  factsStale,
  lock,
  busy,
  onBusyChange,
  onAnswerChange,
}: {
  days: DigestAsk['days'];
  count: number;
  pageKey: string;
  factsStale: boolean;
  lock: ReturnType<typeof createRunLock>;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onAnswerChange: (answer: DigestAnswer | null) => void;
}) {
  const t = useTranslations('meetings.digest');
  const ask = useTranslations('meetings.ask');
  const common = useTranslations('common');
  const f = useFormat();
  const status = useQuery({ ...orpc.meetings.digest.status.queryOptions({ input: {} }), ...READ_ONCE });
  const ai = useAiAvailability('meetings');
  const blockedId = useId();
  const queryClient = useQueryClient();
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const daysRef = useRef(days);
  daysRef.current = days;
  const prevDaysRef = useRef(days);
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const onAnswerChangeRef = useRef(onAnswerChange);
  onAnswerChangeRef.current = onAnswerChange;
  const blocked = status.data ? askBlocked(status.data, ai.status) : null;
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  const statusRetryingRef = useRef(false);
  const statusRetrySeqRef = useRef(0);
  const retryButtonRef = useRef<HTMLButtonElement>(null);
  const restoreRetryFocusRef = useRef(false);
  const [isPendingReq, setIsPendingReq] = useState(false);
  const [result, setResult] = useState<VyResultState>({ kind: 'idle' });

  useEffect(() => {
    if (prevDaysRef.current !== days) {
      prevDaysRef.current = days;
      requestSeqRef.current += 1;
      setIsPendingReq(false);
      setResult({ kind: 'idle' });
    }
  }, [days]);

  useEffect(() => {
    if (blocked === 'off' || blocked === 'noModel') {
      requestSeqRef.current += 1;
      setIsPendingReq(false);
      setResult({ kind: 'idle' });
      onAnswerChangeRef.current(null);
    }
  }, [blocked]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      statusRetrySeqRef.current += 1;
      statusRetryingRef.current = false;
      restoreRetryFocusRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!restoreRetryFocusRef.current || status.isFetching) return;
    restoreRetryFocusRef.current = false;
    if (!status.data && status.isError) {
      retryButtonRef.current?.focus();
    }
  }, [status.isFetching, status.isError, status.data]);

  const recap = useMutation<DigestAnswer, unknown, { days: DigestAsk['days']; seq: number }>({
    mutationFn: async ({ days: reqDays }): Promise<DigestAnswer> => {
      try {
        return await orpc.meetings.digest.recap.call({ days: reqDays });
      } finally {
        lock.release();
        onBusyChangeRef.current(false);
      }
    },
    onSuccess: (answer, vars) => {
      if (
        !mountedRef.current ||
        requestSeqRef.current !== vars.seq ||
        daysRef.current !== vars.days ||
        blockedRef.current === 'off' ||
        blockedRef.current === 'noModel'
      ) {
        return;
      }
      setIsPendingReq(false);
      setResult({ kind: 'answer', answer });
      onAnswerChangeRef.current(answer);
    },
    onError: (error, vars) => {
      if (
        !mountedRef.current ||
        requestSeqRef.current !== vars.seq ||
        daysRef.current !== vars.days ||
        blockedRef.current === 'off' ||
        blockedRef.current === 'noModel'
      ) {
        return;
      }
      setIsPendingReq(false);
      setResult({ kind: 'error', error });
      onAnswerChangeRef.current(null);
    },
    onSettled: (_data, _error, vars) => {
      if (mountedRef.current && requestSeqRef.current === vars.seq) {
        setIsPendingReq(false);
      }
      // A run spends the budget or finds it spent (AI_BUDGET_EXHAUSTED, AI_STOPPED): refresh the 5-minute READ_ONCE status cache so the button, its reason and its estimate reflect current state (#10525).
      void queryClient.invalidateQueries({
        queryKey: orpc.meetings.digest.status.queryOptions({ input: {} }).queryKey,
        exact: true,
      });
    },
  });

  const handleRetryStatus = () => {
    if (statusRetryingRef.current || status.isFetching) return;
    statusRetryingRef.current = true;
    restoreRetryFocusRef.current = true;
    const seq = ++statusRetrySeqRef.current;
    void (async () => {
      try {
        await status.refetch();
      } catch {
        // TanStack Query records the error state on `status.error`.
      } finally {
        if (mountedRef.current && statusRetrySeqRef.current === seq) {
          statusRetryingRef.current = false;
        }
      }
    })();
  };

  if (!status.data) {
    if (status.isError) {
      const statusError = sanitizeDigestInlineText(errorMessage(status.error)) || common('error');
      return (
        <div className="border-t border-border pt-3" data-testid="digest-vy">
          <div
            role="alert"
            className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            data-testid="digest-status-error"
          >
            <span>{statusError}</span>
            <Button
              ref={retryButtonRef}
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={status.isFetching}
              disabled={status.isFetching}
              onClick={handleRetryStatus}
              data-testid="digest-status-retry"
            >
              {common('retry')}
            </Button>
          </div>
        </div>
      );
    }
    return null;
  }
  // With AI off the facts above are the whole digest: no button and no message about what is not there.
  if (blocked === 'off' || blocked === 'noModel') return null;

  const isBusy = isPendingReq || busy;
  const handleRecap = () => {
    if (
      !mountedRef.current ||
      isBusy ||
      blocked !== null ||
      factsStale ||
      count <= 0 ||
      !lock.tryAcquire()
    ) {
      return;
    }
    const seq = ++requestSeqRef.current;
    setIsPendingReq(true);
    onBusyChangeRef.current(true);
    setResult({ kind: 'idle' });
    onAnswerChangeRef.current(null);
    let started = false;
    try {
      recap.mutate({ days, seq });
      started = true;
    } catch (error) {
      if (!started) {
        lock.release();
        onBusyChangeRef.current(false);
      }
      if (mountedRef.current && requestSeqRef.current === seq) {
        setIsPendingReq(false);
        setResult({ kind: 'error', error });
        onAnswerChangeRef.current(null);
      }
    }
  };

  const rawCost = typeof status.data.estimate?.cost === 'string' ? status.data.estimate.cost.trim() : '';
  const cost = rawCost !== '' ? rawCost : null;
  const rawTokens = status.data.estimate ? status.data.estimate.inputTokens + status.data.estimate.outputTokens : null;
  const tokens = rawTokens !== null && Number.isFinite(rawTokens) && rawTokens >= 0 ? rawTokens : null;
  const recapError = result.kind === 'error' ? sanitizeDigestInlineText(errorMessage(result.error)) || common('error') : null;

  return (
    <div className="space-y-2 border-t border-border pt-3" data-testid="digest-vy">
      <div className="flex flex-wrap items-center gap-2">
        <AiActionButton
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          loading={isBusy}
          disabled={isBusy || factsStale}
          blockedReason={blocked !== null ? ask(`blocked.${blocked}`) : null}
          blockedReasonId={blockedId}
          onClick={handleRecap}
          data-testid="digest-recap"
        >
          {t('submit')}
        </AiActionButton>
        {blocked !== null && (
          <span className="text-xs text-muted-foreground" role="status" id={blockedId} data-testid="digest-blocked">
            {ask(`blocked.${blocked}`)}
          </span>
        )}
        {blocked === null && cost !== null && <span className="text-xs text-muted-foreground">{t('estimate', { cost: f.aiAmount(cost) })}</span>}
        {blocked === null && cost === null && tokens !== null && <span className="text-xs text-muted-foreground">{t('estimateTokens', { tokens: f.number(tokens) })}</span>}
      </div>
      {/* Only the short progress line is polite; an error is an alert of its own, and the sentences are not inside a live region, so a screen reader does not read the whole list aloud as it arrives (#10525). */}
      <p
        role="status"
        aria-live="polite"
        className={isBusy ? 'text-xs' : 'sr-only'}
        data-testid="digest-recap-status"
      >
        {isBusy ? t('running') : result.kind === 'answer' && result.answer.state === 'written' ? t('answerTitle') : ''}
      </p>
      <div className="space-y-2">
        {recapError !== null && <ErrorText>{recapError}</ErrorText>}
        {result.kind === 'answer' && (
          <DigestResult answer={result.answer} count={count} pageKey={pageKey} suppressStale={factsStale} />
        )}
      </div>
    </div>
  );
}

// The answer from the server's answer alone: the sentences with the numbers of the facts they rest on, or "nothing to add", or the fixed words of a failure.
export function DigestResult({
  answer,
  count,
  pageKey,
  suppressStale = false,
}: {
  answer: DigestAnswer;
  count?: number;
  pageKey?: string;
  suppressStale?: boolean;
}) {
  const t = useTranslations('meetings.digest');
  if (answer.state === 'written') {
    return (
      <div className="space-y-2 rounded-lg border border-border bg-card p-3" data-testid="digest-answer">
        <p className="text-sm font-semibold">{t('answerTitle')}</p>
        <ol className="space-y-2">
          {answer.sentences.map((sentence, index) => (
            <li key={index} className="space-y-1" data-testid="digest-sentence">
              <p className="whitespace-pre-wrap text-sm">{sentence.text}</p>
              <p className="text-xs text-muted-foreground">{t('cites', { numbers: sentence.facts.join(', ') })}</p>
            </li>
          ))}
        </ol>
        {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(answer.dropped) })}</p>}
        {!suppressStale && isDigestAnswerStale(answer, count, pageKey) && (
          <p className="text-xs text-destructive" role="status" data-testid="digest-stale">
            {t('stale')}
          </p>
        )}
        <p className="text-xs text-muted-foreground">{t('private')}</p>
      </div>
    );
  }
  return answer.state === 'failed' ? (
    <div data-testid="digest-failed">
      <ErrorText>{`${t('failed')} ${t(`codes.${digestFailureKey(answer.errorCode)}`)}`}</ErrorText>
    </div>
  ) : (
    <p className="text-sm text-muted-foreground" data-testid="digest-none">
      {t('none')}
    </p>
  );
}
