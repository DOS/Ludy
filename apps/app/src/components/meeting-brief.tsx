// SPDX-License-Identifier: AGPL-3.0-only
// "Chuẩn bị cho buổi họp" (#3543): the facts before a meeting of a series, on the meeting's page and on the card of an upcoming calendar event: what was decided at the previous meeting, what is still
// open, and the linked customer's open deals with their stage. Every fact is numbered and links to where it comes from. They are read by code as the member (a member who did not read the previous
// meeting gets nothing of it, not even that it exists) and work with AI off; with nothing to say there is no card at all. On top, one click has the member's own Vy write two or three sentences from
// those numbered facts: code checked each sentence before it got here (it must cite facts above and write no figure they do not hold), the answer lives only in this component's state and is never stored.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  briefLines,
  factsKeyOf,
  vnDateOf,
  type BriefAnswer,
  type BriefFacts,
  type BriefLine,
  type BriefTarget,
  type MeetingContextHistory,
  type SeriesOpenItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { ErrorText } from './ui.tsx';
import { askBlocked } from './meeting-ask.tsx';
import { AiActionButton } from './ai-action-button.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { formatBriefPrepPlainText } from '../lib/meeting-prep-copy.ts';
import {
  briefFactDomId,
  briefLineFilterBucket,
  countBriefSections,
  isBriefSectionVisible,
  type BriefFilter,
} from '../lib/meeting-recap-digest-workbench.ts';
import { copyPlainText, type OpenActionMemberLike } from '../lib/open-actions-filters.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { FactNumber } from './meeting-open-item.tsx';
import { MeetingCarryoverPrepCard } from './meeting-carryover-prep-card.tsx';
import { buildCarryoverPrepModel } from '../lib/meeting-carryover-prep.ts';
import { useMe } from './conversation-inbox.tsx';
import { memberLabel } from './meeting-results.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';

// Reading the facts is a sensitive read that leaves an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const COPY_RESET_MS = 2000;
const HIGHLIGHT_RESET_MS = 2500;
const EMPTY_MEMBERS: readonly OpenActionMemberLike[] = [];
const KNOWN_FAILURES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'BRIEF_TIMEOUT', 'BRIEF_FAILED', 'BRIEF_UNPARSABLE', 'BRIEF_TOO_LONG', 'BRIEF_NOTHING', 'BRIEF_BUSY'] as const;
const KNOWN_TASK_STATUSES = ['todo', 'in_progress', 'waiting', 'in_review'] as const;
const KNOWN_SIGN_STATUSES = ['sent', 'in_progress', 'completed'] as const;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:[TtZz\s]|$)/;
const MAX_JS_DATE_MS = 8.64e15;

type KnownTaskStatus = (typeof KNOWN_TASK_STATUSES)[number];
type KnownSignStatus = (typeof KNOWN_SIGN_STATUSES)[number];

function scrubLoneSurrogates(value: string): string {
  const stripped = value.replace(/\p{Cs}/gu, '');
  return typeof stripped.toWellFormed === 'function' ? stripped.toWellFormed() : stripped;
}

/** Strips Unicode bidi/format/control chars and collapses inline whitespace for safe display. */
export function sanitizeBriefInlineText(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return scrubLoneSurrogates(value)
    .replace(/\p{Cf}/gu, '')
    .replace(/[\u0085\u2028\u2029\s]+/gu, ' ')
    .replace(/\p{Cc}/gu, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function sanitizeBriefMultilineText(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return scrubLoneSurrogates(value)
    .replace(/\r\n?|\u0085|\u2028|\u2029/g, '\n')
    .replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, '');
}

function isValidIsoDay(value: string): boolean {
  const match = ISO_DAY_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // A year before 100 is refused outright, as the open-actions filters do: Date.UTC reads 0-99 as 1900-1999, so no meeting names such a day.
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    Number.isFinite(probe.getTime()) &&
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function safeBriefIsoInstant(value: unknown): string | null {
  const clean = sanitizeBriefInlineText(value);
  if (clean === '') return null;
  const prefixMatch = ISO_DATETIME_DATE_PREFIX_RE.exec(clean);
  if (prefixMatch && !isValidIsoDay(prefixMatch[1]!)) return null;
  const ms = Date.parse(clean);
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_JS_DATE_MS) return null;
  return new Date(ms).toISOString();
}

/** Resolves a valid Vietnam calendar day (YYYY-MM-DD) from an ISO timestamp without throwing. */
export function safeBriefVnDate(value: unknown): string {
  const iso = safeBriefIsoInstant(value);
  if (iso === null) return '';
  try {
    const day = sanitizeBriefInlineText(vnDateOf(iso));
    return isValidIsoDay(day) ? day : '';
  } catch {
    return '';
  }
}

function safeBriefItemDue(item: SeriesOpenItem): string | null {
  if (item.due !== null) {
    const vnDue = safeBriefVnDate(item.due);
    return vnDue !== '' ? vnDue : null;
  }
  if (item.whenDate !== null) {
    const cleanWhen = sanitizeBriefInlineText(item.whenDate);
    return isValidIsoDay(cleanWhen) ? cleanWhen : null;
  }
  return null;
}

/** Validates and formats a calendar day or ISO timestamp via the locale formatter without throwing. */
export function safeBriefFormatDate(formatDateFn: (value: string) => string, value: unknown): string {
  const clean = sanitizeBriefInlineText(value);
  if (clean === '') return '';
  const normalized = ISO_DAY_RE.test(clean)
    ? (isValidIsoDay(clean) ? clean : '')
    : safeBriefVnDate(clean);
  if (normalized === '') return '';
  try {
    return sanitizeBriefInlineText(formatDateFn(normalized));
  } catch {
    return '';
  }
}

/** Allowlist guard for `meetings.series.status.*` so unknown enum values cannot throw in `use-intl`. */
export function knownBriefTaskStatus(status: unknown): KnownTaskStatus | null {
  if (typeof status !== 'string') return null;
  return (KNOWN_TASK_STATUSES as readonly string[]).includes(status) ? (status as KnownTaskStatus) : null;
}

function knownBriefSignStatus(status: unknown): KnownSignStatus | null {
  if (typeof status !== 'string') return null;
  return (KNOWN_SIGN_STATUSES as readonly string[]).includes(status) ? (status as KnownSignStatus) : null;
}

function safeBriefLines(facts: BriefFacts): BriefLine[] {
  try {
    return briefLines(facts);
  } catch {
    const sanitizedFacts: BriefFacts = {
      ...facts,
      items: Array.isArray(facts.items)
        ? facts.items.map((item) => ({
            ...item,
            due: item.due != null ? safeBriefIsoInstant(item.due) : null,
            whenDate:
              item.whenDate != null && isValidIsoDay(sanitizeBriefInlineText(item.whenDate))
                ? sanitizeBriefInlineText(item.whenDate)
                : null,
          }))
        : [],
      sign:
        !facts.sign
          ? null
          : {
              ...facts.sign,
              contracts: Array.isArray(facts.sign.contracts)
                ? facts.sign.contracts.map((contract) => ({
                    ...contract,
                    expiresAt: contract.expiresAt != null ? safeBriefIsoInstant(contract.expiresAt) : null,
                    completedAt: contract.completedAt != null ? safeBriefIsoInstant(contract.completedAt) : null,
                  }))
                : [],
            },
    };
    try {
      return briefLines(sanitizedFacts);
    } catch {
      return [];
    }
  }
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export interface PrepCopyButtonProps {
  text: string;
  label: string;
  copiedLabel: string;
  copiedAnnouncement: string;
  failedAnnouncement: string;
  resetKey?: string | undefined;
  describedBy?: string | undefined;
  testId: string;
}

/**
 * 1-click clipboard copy button for pre-meeting prep notes with `role="status" aria-live="polite"`,
 * stale-async sequence guarding across event/meeting switches, and unmount timer cleanup (#9713).
 */
export function PrepCopyButton({
  text,
  label,
  copiedLabel,
  copiedAnnouncement,
  failedAnnouncement,
  resetKey = '',
  describedBy,
  testId,
}: PrepCopyButtonProps) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seqRef = useRef(0);
  const inFlightRef = useRef(false);
  const hasCopyableText = text.trim() !== '';

  useEffect(() => {
    seqRef.current += 1;
    inFlightRef.current = false;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setStatus('idle');
  }, [text, resetKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
      inFlightRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const liveText =
    status === 'copied'
      ? copiedAnnouncement
      : status === 'failed'
        ? failedAnnouncement
        : '';

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="max-md:min-h-11"
        disabled={!hasCopyableText}
        aria-describedby={describedBy}
        data-testid={testId}
        onClick={() => {
          if (!hasCopyableText || inFlightRef.current) return;
          inFlightRef.current = true;
          const seq = ++seqRef.current;
          void (async () => {
            let ok = false;
            try {
              const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
              ok = await copyPlainText(text, clipboard);
            } catch {
              ok = false;
            } finally {
              if (mountedRef.current && seqRef.current === seq) {
                inFlightRef.current = false;
              }
            }
            if (!mountedRef.current || seqRef.current !== seq) return;
            if (timerRef.current !== null) {
              clearTimeout(timerRef.current);
              timerRef.current = null;
            }
            if (ok) {
              setStatus('copied');
              timerRef.current = setTimeout(() => {
                if (!mountedRef.current || seqRef.current !== seq) return;
                setStatus('idle');
                timerRef.current = null;
              }, COPY_RESET_MS);
            } else {
              setStatus('failed');
            }
          })();
        }}
      >
        {status === 'copied' ? copiedLabel : label}
      </Button>
      <span
        role="status"
        aria-live="polite"
        className={status === 'failed' ? 'text-xs text-destructive' : 'sr-only'}
        data-testid={`${testId}-status`}
      >
        {liveText}
      </span>
    </span>
  );
}

// How a fixed code of a failed answer reads: the codes this screen knows, else the general words.
export function briefFailureKey(code: string | null): (typeof KNOWN_FAILURES)[number] | 'default' {
  return (KNOWN_FAILURES as readonly string[]).includes(code ?? '') ? (code as (typeof KNOWN_FAILURES)[number]) : 'default';
}

const target = (t: { meetingId: string } | { agendaId: string }): BriefTarget => ('meetingId' in t ? { meetingId: t.meetingId, agendaId: null } : { meetingId: null, agendaId: t.agendaId });

export function MeetingBrief({
  slug,
  emptyNote = false,
  linkedMeetingId = null,
  isRecorder: explicitIsRecorder,
  ...which
}: {
  slug: string;
  emptyNote?: boolean;
  linkedMeetingId?: string | null | undefined;
  isRecorder?: boolean | undefined;
} & ({ meetingId: string } | { agendaId: string })) {
  const t = useTranslations('meetings.brief');
  const common = useTranslations('common');
  const input = target(which);
  const meetingId = input.meetingId;
  const effectiveMeetingId = meetingId ?? linkedMeetingId ?? null;
  const facts = useQuery({ ...orpc.meetings.brief.facts.queryOptions({ input }), ...READ_ONCE });
  const contextHistoryQuery = useQuery({
    ...orpc.meetings.series.contextHistory.queryOptions({ input: { meetingId: effectiveMeetingId ?? '' } }),
    ...READ_ONCE,
    enabled: effectiveMeetingId !== null,
  });
  // Observe cached meeting & org data passively (enabled: false) without extra RPCs.
  const meetingQuery = useQuery({
    ...orpc.meetings.get.queryOptions({ input: { meetingId: effectiveMeetingId ?? '' } }),
    enabled: false,
  });
  const orgQuery = useQuery({ ...orpc.org.get.queryOptions(), enabled: false });
  const retryScopeKey = `${slug}:${input.meetingId ? `m:${input.meetingId}` : `a:${input.agendaId ?? ''}`}`;
  const mountedRef = useRef(true);
  const retryingRef = useRef(false);
  const retrySeqRef = useRef(0);
  const retryButtonRef = useRef<HTMLButtonElement>(null);
  const restoreRetryFocusRef = useRef(false);

  useEffect(() => {
    retrySeqRef.current += 1;
    retryingRef.current = false;
    restoreRetryFocusRef.current = false;
  }, [retryScopeKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      retrySeqRef.current += 1;
      retryingRef.current = false;
      restoreRetryFocusRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!restoreRetryFocusRef.current || facts.isFetching) return;
    restoreRetryFocusRef.current = false;
    if (emptyNote && !facts.data && facts.isError) {
      retryButtonRef.current?.focus();
    }
  }, [facts.isFetching, facts.isError, facts.data, emptyNote]);

  const handleRetry = () => {
    if (retryingRef.current || facts.isFetching) return;
    retryingRef.current = true;
    restoreRetryFocusRef.current = true;
    const seq = retrySeqRef.current;
    void (async () => {
      try {
        await facts.refetch();
      } catch {
        // TanStack Query records the error state on `facts.error`.
      } finally {
        if (mountedRef.current && retrySeqRef.current === seq) {
          retryingRef.current = false;
        }
      }
    })();
  };

  const data = facts.data;
  const contextHistory = effectiveMeetingId !== null ? (contextHistoryQuery.data ?? null) : null;
  const isRecorder =
    explicitIsRecorder !== undefined
      ? explicitIsRecorder
      : effectiveMeetingId !== null && meetingQuery.data?.isRecorder === true;
  const members = (orgQuery.data?.members ?? EMPTY_MEMBERS) as readonly OpenActionMemberLike[];
  const hasContextHistory = useMemo(() => {
    if (!Array.isArray(contextHistory?.meetings) || contextHistory.meetings.length === 0) return false;
    return !buildCarryoverPrepModel({ contextHistory, members }).isEmpty;
  }, [contextHistory, members]);

  // No fact and no context history, no card: nothing is shown for a meeting with nothing to say, or whose previous meeting the member did not read. Opened by a click (an upcoming event's card), one line says so, and read errors offer retry.
  if (!data && !hasContextHistory) {
    if (emptyNote && facts.isError) {
      const message = sanitizeBriefInlineText(errorMessage(facts.error)) || common('error');
      return (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          data-testid="brief-error"
        >
          <span>{message}</span>
          <Button
            ref={retryButtonRef}
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            loading={facts.isFetching}
            disabled={facts.isFetching}
            onClick={handleRetry}
            data-testid="brief-retry"
          >
            {common('retry')}
          </Button>
        </div>
      );
    }
    return null;
  }
  if ((!data || data.empty) && !hasContextHistory) {
    return emptyNote ? (
      <p className="text-xs text-muted-foreground" data-testid="brief-nothing">
        {t('nothing')}
      </p>
    ) : null;
  }
  if ((!data || data.empty) && hasContextHistory) {
    return (
      <Card data-testid="meeting-brief">
        <CardHeader>
          <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('title')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <MeetingCarryoverPrepCard
            slug={slug}
            meetingId={effectiveMeetingId}
            isRecorder={isRecorder}
            contextHistory={contextHistory}
            members={members}
          />
        </CardContent>
      </Card>
    );
  }
  const resolvedData = data!;
  const previousTitle = resolvedData.previous ? sanitizeBriefInlineText(resolvedData.previous.title) : '';
  const previousDate = resolvedData.previous ? safeBriefVnDate(resolvedData.previous.startedAt) : '';
  return (
    <Card data-testid="meeting-brief">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('title')}</CardTitle>
        {resolvedData.previous && (
          <CardDescription className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>{previousDate !== '' ? t('from', { title: previousTitle, date: previousDate }) : previousTitle}</span>
            <Link to="/$slug/meetings/$id" params={{ slug, id: resolvedData.previous.meetingId }} className={`font-medium text-link underline ${PHONE_TARGET}`} data-testid="brief-open-previous">
              {t('openPrevious')}
            </Link>
          </CardDescription>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        <BriefBody
          slug={slug}
          facts={resolvedData}
          target={input}
          linkedMeetingId={effectiveMeetingId}
          contextHistory={contextHistory}
          isRecorder={isRecorder}
        />
      </CardContent>
    </Card>
  );
}

// The facts of one brief and Vy's click under them, for a page that already read the facts (the Today view, #3955): the same numbered lists and the same button as the card above, with the same checks.
export function BriefBody({
  slug,
  facts,
  target: input,
  showSource = false,
  eventTitle,
  describedBy,
  linkedMeetingId = null,
  contextHistory = null,
  isRecorder = false,
  showCarryover = true,
}: {
  slug: string;
  facts: BriefFacts;
  target: BriefTarget;
  showSource?: boolean;
  eventTitle?: string | undefined;
  describedBy?: string | undefined;
  linkedMeetingId?: string | null | undefined;
  contextHistory?: MeetingContextHistory | null | undefined;
  isRecorder?: boolean | undefined;
  showCarryover?: boolean | undefined;
}) {
  const t = useTranslations('meetings.brief');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  // Subscribe to cached org members without triggering an extra RPC call.
  const orgQuery = useQuery({ ...orpc.org.get.queryOptions(), enabled: false });
  const members = (orgQuery.data?.members ?? EMPTY_MEMBERS) as readonly OpenActionMemberLike[];
  const lines = useMemo(() => safeBriefLines(facts), [facts]);
  const counts = useMemo(() => countBriefSections(facts, lines), [facts, lines]);
  const pageKey = useMemo(() => factsKeyOf(lines.map((line) => line.text)), [lines]);
  const instanceId = useId();
  const factScope = useMemo(() => {
    const targetPart = input.meetingId ? `m-${input.meetingId}` : `a-${input.agendaId ?? 'brief'}`;
    const slugPart = slug.trim() || 'org';
    return `${instanceId}-${slugPart}-${targetPart}`;
  }, [instanceId, slug, input.meetingId, input.agendaId]);
  const scopeKey = `${slug}:${input.meetingId ? `m:${input.meetingId}` : `a:${input.agendaId ?? ''}`}`;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const [trackedScopeKey, setTrackedScopeKey] = useState(scopeKey);
  const [activeFilter, setActiveFilter] = useState<BriefFilter>('all');
  const [highlightedFact, setHighlightedFact] = useState<number | null>(null);
  const [pendingJump, setPendingJump] = useState<{ fact: number; seq: number } | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [vyState, setVyState] = useState<{ scopeKey: string; answer: BriefAnswer } | null>(null);
  const activeVyAnswer = vyState !== null && vyState.scopeKey === scopeKey ? vyState.answer : null;

  if (trackedScopeKey !== scopeKey) {
    setTrackedScopeKey(scopeKey);
    setActiveFilter('all');
    setHighlightedFact(null);
    setPendingJump(null);
    setVyState(null);
  }

  useEffect(() => {
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, [scopeKey]);

  useEffect(
    () => () => {
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    },
    [],
  );

  useEffect(() => {
    if (!pendingJump || typeof document === 'undefined') return;
    const el = document.getElementById(briefFactDomId(factScope, pendingJump.fact));
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' });
    }
  }, [pendingJump, factScope]);

  const effectiveFilter: BriefFilter =
    counts.triageGroupCount >= 2 &&
    (activeFilter === 'all' ||
      (activeFilter === 'decisions' && counts.decisions > 0) ||
      (activeFilter === 'items' && counts.items > 0) ||
      (activeFilter === 'commercial' && counts.commercial > 0))
      ? activeFilter
      : 'all';

  const handleJumpToFact = (factNumber: number) => {
    if (!Number.isInteger(factNumber) || factNumber <= 0) return;
    const targetLine = lines.find((line) => line.n === factNumber);
    if (!targetLine) return;
    if (effectiveFilter !== 'all' && briefLineFilterBucket(targetLine.kind) !== effectiveFilter) {
      setActiveFilter('all');
    }
    setHighlightedFact(factNumber);
    setPendingJump((prev) => ({ fact: factNumber, seq: (prev?.seq ?? 0) + 1 }));
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedFact(null);
      highlightTimerRef.current = null;
    }, HIGHLIGHT_RESET_MS);
  };

  const prepText = useMemo(() => {
    try {
      return formatBriefPrepPlainText(facts, {
        locale,
        members,
        vyAnswer: activeVyAnswer,
        eventTitle,
      });
    } catch {
      return '';
    }
  }, [facts, locale, members, activeVyAnswer, eventTitle]);

  const sourceTitle = facts.previous ? sanitizeBriefInlineText(facts.previous.title) : '';
  const sourceDate = facts.previous ? safeBriefVnDate(facts.previous.startedAt) : '';

  return (
    <>
      {/* Which meeting the decisions and items come from, with a link, where the card has no header to say it (the Today view). */}
      {showSource && facts.previous && (
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="brief-source">
          <span>{sourceDate !== '' ? t('from', { title: sourceTitle, date: sourceDate }) : sourceTitle}</span>
          <Link to="/$slug/meetings/$id" params={{ slug, id: facts.previous.meetingId }} className={`font-medium text-link underline ${PHONE_TARGET}`} data-testid="brief-open-previous">
            {t('openPrevious')}
          </Link>
        </p>
      )}
      {showCarryover && (
        <MeetingCarryoverPrepCard
          slug={slug}
          meetingId={input.meetingId ?? linkedMeetingId}
          agendaId={input.meetingId ?? linkedMeetingId ? null : input.agendaId}
          isRecorder={isRecorder}
          brief={facts}
          contextHistory={contextHistory}
          eventTitle={eventTitle}
          members={members}
          describedBy={describedBy}
        />
      )}
      {counts.triageGroupCount >= 2 ? (
        <div
          role="group"
          aria-label={t('filterGroupLabel')}
          className="flex flex-wrap items-center gap-1.5"
          data-testid="brief-filters"
        >
          <Button
            type="button"
            size="sm"
            variant={effectiveFilter === 'all' ? 'default' : 'outline'}
            className="max-md:min-h-11"
            aria-pressed={effectiveFilter === 'all'}
            onClick={() => setActiveFilter('all')}
            data-testid="brief-filter-all"
          >
            {t('filterAll', { count: String(counts.all) })}
          </Button>
          {counts.decisions > 0 && (
            <Button
              type="button"
              size="sm"
              variant={effectiveFilter === 'decisions' ? 'default' : 'outline'}
              className="max-md:min-h-11"
              aria-pressed={effectiveFilter === 'decisions'}
              onClick={() => setActiveFilter('decisions')}
              data-testid="brief-filter-decisions"
            >
              {t('filterDecisions', { count: String(counts.decisions) })}
            </Button>
          )}
          {counts.items > 0 && (
            <Button
              type="button"
              size="sm"
              variant={effectiveFilter === 'items' ? 'default' : 'outline'}
              className="max-md:min-h-11"
              aria-pressed={effectiveFilter === 'items'}
              onClick={() => setActiveFilter('items')}
              data-testid="brief-filter-items"
            >
              {t('filterItems', { count: String(counts.items) })}
            </Button>
          )}
          {counts.commercial > 0 && (
            <Button
              type="button"
              size="sm"
              variant={effectiveFilter === 'commercial' ? 'default' : 'outline'}
              className="max-md:min-h-11"
              aria-pressed={effectiveFilter === 'commercial'}
              onClick={() => setActiveFilter('commercial')}
              data-testid="brief-filter-commercial"
            >
              {t('filterCommercial', { count: String(counts.commercial) })}
            </Button>
          )}
        </div>
      ) : counts.sectionCount >= 2 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid="brief-section-counts">
          {counts.decisions > 0 && (
            <Badge variant="secondary">{t('filterDecisions', { count: String(counts.decisions) })}</Badge>
          )}
          {counts.items > 0 && (
            <Badge variant="secondary">{t('filterItems', { count: String(counts.items) })}</Badge>
          )}
          {counts.commercial > 0 && (
            <Badge variant="secondary">{t('filterCommercial', { count: String(counts.commercial) })}</Badge>
          )}
        </div>
      ) : null}
      <Facts
        slug={slug}
        facts={facts}
        lines={lines}
        filter={effectiveFilter}
        factScope={factScope}
        highlightedFact={highlightedFact}
      />
      {prepText.trim() !== '' && (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <PrepCopyButton
            text={prepText}
            label={t('copyPrep')}
            copiedLabel={t('copiedPrep')}
            copiedAnnouncement={t('copiedPrepStatus')}
            failedAnnouncement={t('copyPrepFailed')}
            resetKey={`${scopeKey}:${pageKey}`}
            describedBy={describedBy}
            testId="brief-copy-prep"
          />
        </div>
      )}
      <VyWords
        key={scopeKey}
        input={input}
        lines={lines}
        pageKey={pageKey}
        onJumpToFact={handleJumpToFact}
        onAnswerChange={(answer) => {
          if (scopeKeyRef.current !== scopeKey) return;
          setVyState(answer ? { scopeKey, answer } : null);
        }}
      />
    </>
  );
}

const HIGHLIGHT_CLASS = 'rounded bg-accent/60 px-1 ring-1 ring-ring transition-colors';

function BriefOpenItemRow({
  n,
  item,
  domId,
  highlighted,
}: {
  n: number;
  item: SeriesOpenItem;
  domId: string;
  highlighted: boolean;
}) {
  const series = useTranslations('meetings.series');
  const { members } = useMe();
  const title = sanitizeBriefInlineText(item.title);
  const who = sanitizeBriefInlineText(
    item.whoUserId ? memberLabel(members, item.whoUserId, item.who) : (item.assigneeSeat ?? item.who),
  );
  const statusKey = knownBriefTaskStatus(item.taskStatus);
  const fallbackStatus = statusKey === null ? sanitizeBriefInlineText(item.taskStatus) : '';
  const dueDate = safeBriefItemDue(item);
  return (
    <li
      id={domId}
      className={highlighted ? `flex flex-wrap items-center gap-2 ${HIGHLIGHT_CLASS}` : 'flex flex-wrap items-center gap-2'}
      data-testid="brief-fact"
      data-assigned={item.assigned}
      data-highlighted={highlighted ? 'true' : undefined}
    >
      <FactNumber n={n} />
      <span className="font-medium">{title}</span>
      {who !== '' && <span className="text-muted-foreground">{who}</span>}
      {item.assigned ? (
        statusKey !== null ? (
          <Badge variant="outline">{series(`status.${statusKey}`)}</Badge>
        ) : fallbackStatus !== '' ? (
          <Badge variant="outline">{fallbackStatus}</Badge>
        ) : null
      ) : (
        <Badge variant="secondary">{series('unassigned')}</Badge>
      )}
      {dueDate !== null && <span className="text-xs text-muted-foreground">{series('due', { date: dueDate })}</span>}
    </li>
  );
}

// The numbered facts, grouped: the number is the one a sentence of Vy cites.
function Facts({
  slug,
  facts,
  lines,
  filter,
  factScope,
  highlightedFact,
}: {
  slug: string;
  facts: BriefFacts;
  lines: readonly BriefLine[];
  filter: BriefFilter;
  factScope: string;
  highlightedFact: number | null;
}) {
  const t = useTranslations('meetings.brief');
  const f = useFormat();
  const of = (kind: BriefLine['kind']) => lines.filter((l) => l.kind === kind);
  const decisions = of('decision');
  const items = of('item');
  const deals = of('deal');
  const supplierPayable = of('supplier_payable');
  const supplierBills = of('supplier_bill');
  const hasSupplier = facts.supplier != null && (supplierPayable.length > 0 || supplierBills.length > 0);
  const customerReceivable = of('customer_receivable');
  const customerInvoices = of('customer_invoice');
  const hasReceivable = facts.receivable != null && (customerReceivable.length > 0 || customerInvoices.length > 0);
  const signContracts = of('sign_contract');
  const signObligations = of('sign_obligation');
  const hasSign = facts.sign != null && (signContracts.length > 0 || signObligations.length > 0);
  const formatMoney = (amount: unknown, currency?: unknown): string => {
    const cleanAmount = sanitizeBriefInlineText(amount);
    if (cleanAmount === '') return '';
    const cleanCurrency = typeof currency === 'string' ? sanitizeBriefInlineText(currency) : undefined;
    try {
      const formatted =
        cleanCurrency !== undefined && cleanCurrency !== ''
          ? f.money(cleanAmount, cleanCurrency)
          : f.money(cleanAmount);
      return sanitizeBriefInlineText(formatted);
    } catch {
      return cleanCurrency ? `${cleanAmount} ${cleanCurrency}` : cleanAmount;
    }
  };
  const formatDateSafe = (value: unknown): string => safeBriefFormatDate(f.date, value);
  const customerName = facts.customer ? sanitizeBriefInlineText(facts.customer.name) : '';
  const rowHighlight = (n: number) => highlightedFact === n;
  const supplierOldestDate = facts.supplier?.oldestPayableDate !== null && facts.supplier?.oldestPayableDate !== undefined
    ? formatDateSafe(facts.supplier.oldestPayableDate)
    : '';
  const receivableLastPaidDate = facts.receivable?.lastPaidDate !== null && facts.receivable?.lastPaidDate !== undefined
    ? formatDateSafe(facts.receivable.lastPaidDate)
    : '';
  const receivableOldestOverdueDate = facts.receivable?.oldestOverdueDate !== null && facts.receivable?.oldestOverdueDate !== undefined
    ? formatDateSafe(facts.receivable.oldestOverdueDate)
    : '';
  return (
    <div className="space-y-3 text-sm">
      {decisions.length > 0 && isBriefSectionVisible('decisions', filter) && (
        <section className="space-y-1" data-testid="brief-decisions">
          <h3 className="text-xs font-medium text-muted-foreground">{t('decisions')}</h3>
          <ol className="space-y-1">
            {decisions.map((line, index) => (
              <li
                key={line.n}
                id={briefFactDomId(factScope, line.n)}
                className={rowHighlight(line.n) ? `flex gap-2 ${HIGHLIGHT_CLASS}` : 'flex gap-2'}
                data-testid="brief-fact"
                data-highlighted={rowHighlight(line.n) ? 'true' : undefined}
              >
                <FactNumber n={line.n} />
                <span>{sanitizeBriefInlineText(facts.decisions[index])}</span>
              </li>
            ))}
          </ol>
          {facts.omitted && facts.omitted.decisions > 0 && (
            <p className="text-xs text-muted-foreground" data-testid="brief-more-decisions">
              {t('moreDecisions', { count: String(facts.omitted.decisions) })}
            </p>
          )}
        </section>
      )}
      {items.length > 0 && isBriefSectionVisible('items', filter) && (
        <section className="space-y-1" data-testid="brief-items">
          <h3 className="text-xs font-medium text-muted-foreground">{t('items')}</h3>
          <ol className="space-y-1">
            {items.map((line, index) => {
              const item = facts.items[index];
              return item ? (
                <BriefOpenItemRow
                  key={line.n}
                  n={line.n}
                  item={item}
                  domId={briefFactDomId(factScope, line.n)}
                  highlighted={rowHighlight(line.n)}
                />
              ) : null;
            })}
          </ol>
          {facts.omitted && facts.omitted.items > 0 && (
            <p className="text-xs text-muted-foreground" data-testid="brief-more-items">
              {t('moreItems', { count: String(facts.omitted.items) })}
            </p>
          )}
        </section>
      )}
      {deals.length > 0 && isBriefSectionVisible('deals', filter) && (
        <section className="space-y-1" data-testid="brief-deals">
          <h3 className="text-xs font-medium text-muted-foreground">{customerName !== '' ? t('deals', { name: customerName }) : t('dealsNoName')}</h3>
          <ol className="space-y-1">
            {deals.map((line, index) => {
              const deal = facts.deals?.[index];
              if (!deal) return null;
              const dealTitle = sanitizeBriefInlineText(deal.title);
              const dealStage = sanitizeBriefInlineText(deal.stage);
              const dealAmount = deal.amount !== null ? formatMoney(deal.amount) : '';
              const expectedCloseDate = deal.expectedClose ? formatDateSafe(deal.expectedClose) : '';
              return (
                <li
                  key={line.n}
                  id={briefFactDomId(factScope, line.n)}
                  className={rowHighlight(line.n) ? `flex flex-wrap items-center gap-2 ${HIGHLIGHT_CLASS}` : 'flex flex-wrap items-center gap-2'}
                  data-testid="brief-fact"
                  data-highlighted={rowHighlight(line.n) ? 'true' : undefined}
                >
                  <FactNumber n={line.n} />
                  <Link to="/$slug/deals" params={{ slug }} className={`font-medium text-link underline ${PHONE_TARGET}`} title={t('openDeals')} data-testid="brief-deal-link">
                    {dealTitle}
                  </Link>
                  {dealStage !== '' && <Badge variant="outline">{dealStage}</Badge>}
                  {dealAmount !== '' && <span>{dealAmount}</span>}
                  {expectedCloseDate !== '' && <span className="text-xs text-muted-foreground">{t('closeOn', { date: expectedCloseDate })}</span>}
                </li>
              );
            })}
          </ol>
          {facts.omitted?.moreDeals === true && (
            <p className="text-xs text-muted-foreground" data-testid="brief-more-deals">
              {t('moreDeals')}
            </p>
          )}
        </section>
      )}
      {hasSupplier && facts.supplier && isBriefSectionVisible('supplier', filter) && (
        <section className="space-y-1" data-testid="brief-supplier">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-muted-foreground">{customerName !== '' ? t('supplier', { name: customerName }) : t('supplierNoName')}</h3>
            <Link to="/$slug/vendors" params={{ slug }} className={`text-xs font-medium text-link underline ${PHONE_TARGET}`} data-testid="brief-vendor-link">
              {t('openVendors')}
            </Link>
          </div>
          {facts.supplier.payableCount === 0 && (
            <p className="text-xs text-muted-foreground" data-testid="brief-supplier-settled">
              {t('supplierNoPayable')}
            </p>
          )}
          <ol className="space-y-1">
            {supplierPayable[0] && (
              <li
                key={supplierPayable[0].n}
                id={briefFactDomId(factScope, supplierPayable[0].n)}
                className={rowHighlight(supplierPayable[0].n) ? `flex flex-wrap items-center gap-2 ${HIGHLIGHT_CLASS}` : 'flex flex-wrap items-center gap-2'}
                data-testid="brief-fact"
                data-highlighted={rowHighlight(supplierPayable[0].n) ? 'true' : undefined}
              >
                <FactNumber n={supplierPayable[0].n} />
                <span className="font-medium">
                  {t('supplierPayable', {
                    totals: facts.supplier.payableTotals
                      .map((total) => formatMoney(total.amount, total.currency))
                      .filter((value) => value !== '')
                      .join(', '),
                    count: facts.supplier.payableCount,
                  })}
                </span>
                {facts.supplier.omittedCurrencyCount > 0 && (
                  <Badge variant="outline" data-testid="brief-supplier-omitted-currencies">
                    {t('supplierPayableOmittedCurrencies', { count: facts.supplier.omittedCurrencyCount })}
                  </Badge>
                )}
                {supplierOldestDate !== '' && (
                  <span className="text-xs text-muted-foreground">{t('supplierPayableSince', { date: supplierOldestDate })}</span>
                )}
              </li>
            )}
            {supplierBills.map((line, index) => {
              const bill = facts.supplier?.recentBills[index];
              if (!bill) return null;
              const billNumber = sanitizeBriefInlineText(bill.number);
              const billDate = formatDateSafe(bill.date);
              const billTotal = formatMoney(bill.total, bill.currency);
              return (
                <li
                  key={line.n}
                  id={briefFactDomId(factScope, line.n)}
                  className={rowHighlight(line.n) ? `flex flex-wrap items-center gap-2 ${HIGHLIGHT_CLASS}` : 'flex flex-wrap items-center gap-2'}
                  data-testid="brief-fact"
                  data-highlighted={rowHighlight(line.n) ? 'true' : undefined}
                >
                  <FactNumber n={line.n} />
                  <span className="font-medium">{billNumber !== '' ? billNumber : t('supplierBillNoNumber')}</span>
                  {billDate !== '' && <span className="text-xs text-muted-foreground">{billDate}</span>}
                  {billTotal !== '' && <span>{billTotal}</span>}
                  <Badge variant={bill.paid ? 'success' : 'outline'}>{bill.paid ? t('billPaid') : t('billUnpaid')}</Badge>
                </li>
              );
            })}
          </ol>
        </section>
      )}
      {hasReceivable && facts.receivable && isBriefSectionVisible('receivable', filter) && (
        <section className="space-y-1" data-testid="brief-receivable">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-muted-foreground">{customerName !== '' ? t('receivable', { name: customerName }) : t('receivableNoName')}</h3>
            <Link to="/$slug/customers" params={{ slug }} className={`text-xs font-medium text-link underline ${PHONE_TARGET}`} data-testid="brief-customer-receivables-link">
              {t('openCustomers')}
            </Link>
          </div>
          {facts.receivable.openCount === 0 && (
            <p className="text-xs text-muted-foreground" data-testid="brief-receivable-settled">
              {t('receivableNoOpen')}
              {receivableLastPaidDate !== '' ? ` (${t('receivableLastPaid', { date: receivableLastPaidDate })})` : ''}
            </p>
          )}
          <ol className="space-y-1">
            {customerReceivable[0] && (
              <li
                key={customerReceivable[0].n}
                id={briefFactDomId(factScope, customerReceivable[0].n)}
                className={rowHighlight(customerReceivable[0].n) ? `flex flex-wrap items-center gap-2 ${HIGHLIGHT_CLASS}` : 'flex flex-wrap items-center gap-2'}
                data-testid="brief-fact"
                data-highlighted={rowHighlight(customerReceivable[0].n) ? 'true' : undefined}
              >
                <FactNumber n={customerReceivable[0].n} />
                <span className="font-medium">
                  {t('receivableOpen', {
                    totals: facts.receivable.openTotals
                      .map((total) => formatMoney(total.amount, total.currency))
                      .filter((value) => value !== '')
                      .join(', '),
                    count: facts.receivable.openCount,
                  })}
                </span>
                {facts.receivable.omittedCurrencyCount > 0 && (
                  <Badge variant="outline" data-testid="brief-receivable-omitted-currencies">
                    {t('receivableOmittedCurrencies', { count: facts.receivable.omittedCurrencyCount })}
                  </Badge>
                )}
                {facts.receivable.overdueCount > 0 && facts.receivable.overdueTotals.length > 0 && (
                  <Badge variant="warning" data-testid="brief-receivable-overdue">
                    {t('receivableOverdue', {
                      count: facts.receivable.overdueCount,
                      totals: facts.receivable.overdueTotals
                        .map((total) => formatMoney(total.amount, total.currency))
                        .filter((value) => value !== '')
                        .join(', '),
                    })}
                  </Badge>
                )}
                {receivableOldestOverdueDate !== '' && (
                  <span className="text-xs text-muted-foreground" data-testid="brief-receivable-oldest-overdue">
                    {t('receivableOldestOverdue', { date: receivableOldestOverdueDate })}
                  </span>
                )}
                {receivableLastPaidDate !== '' && (
                  <span className="text-xs text-muted-foreground" data-testid="brief-receivable-last-paid">
                    {t('receivableLastPaid', { date: receivableLastPaidDate })}
                  </span>
                )}
              </li>
            )}
            {customerInvoices.map((line, index) => {
              const inv = facts.receivable?.recentInvoices[index];
              if (!inv) return null;
              const badgeVariant = inv.status === 'paid' ? 'success' : inv.status === 'overdue' ? 'warning' : 'outline';
              const statusLabel = inv.status === 'paid' ? t('invoicePaid') : inv.status === 'overdue' ? t('invoiceOverdue') : t('invoiceOpen');
              const invNumber = sanitizeBriefInlineText(inv.number);
              const invIssuedDate = formatDateSafe(inv.issuedOn);
              const invDueDate = formatDateSafe(inv.dueOn);
              const invTotal = formatMoney(inv.total, inv.currency);
              return (
                <li
                  key={line.n}
                  id={briefFactDomId(factScope, line.n)}
                  className={rowHighlight(line.n) ? `flex flex-wrap items-center gap-2 ${HIGHLIGHT_CLASS}` : 'flex flex-wrap items-center gap-2'}
                  data-testid="brief-fact"
                  data-highlighted={rowHighlight(line.n) ? 'true' : undefined}
                >
                  <FactNumber n={line.n} />
                  <Link to="/$slug/documents" params={{ slug }} className={`font-medium text-link underline ${PHONE_TARGET}`} data-testid="brief-receivable-invoice-link">
                    {invNumber !== '' ? invNumber : t('receivableInvoiceNoNumber')}
                  </Link>
                  {invIssuedDate !== '' && <span className="text-xs text-muted-foreground">{invIssuedDate}</span>}
                  {invDueDate !== '' && <span className="text-xs text-muted-foreground">{t('receivableDueOn', { date: invDueDate })}</span>}
                  {invTotal !== '' && <span>{invTotal}</span>}
                  <Badge variant={badgeVariant}>{statusLabel}</Badge>
                </li>
              );
            })}
          </ol>
        </section>
      )}
      {hasSign && facts.sign && isBriefSectionVisible('sign', filter) && (
        <section className="space-y-1" data-testid="brief-sign">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-muted-foreground">{customerName !== '' ? t('sign', { name: customerName }) : t('signNoName')}</h3>
            <Link to="/$slug/sign/envelopes" params={{ slug }} className={`text-xs font-medium text-link underline ${PHONE_TARGET}`} data-testid="brief-sign-list-link">
              {t('openSign')}
            </Link>
          </div>
          <ol className="space-y-1">
            {signContracts.map((line, index) => {
              const contract = facts.sign?.contracts[index];
              if (!contract) return null;
              const contractTitle = sanitizeBriefInlineText(contract.title);
              const signStatusKey = knownBriefSignStatus(contract.status);
              const fallbackSignStatus = signStatusKey === null ? sanitizeBriefInlineText(contract.status) : '';
              const expiresDate = contract.expiresAt !== null && contract.status !== 'completed' ? formatDateSafe(contract.expiresAt) : '';
              const completedDate = contract.completedAt !== null && contract.status === 'completed' ? formatDateSafe(contract.completedAt) : '';
              return (
                <li
                  key={line.n}
                  id={briefFactDomId(factScope, line.n)}
                  className={rowHighlight(line.n) ? `flex flex-wrap items-center gap-2 ${HIGHLIGHT_CLASS}` : 'flex flex-wrap items-center gap-2'}
                  data-testid="brief-fact"
                  data-highlighted={rowHighlight(line.n) ? 'true' : undefined}
                >
                  <FactNumber n={line.n} />
                  <Link
                    to="/$slug/sign/envelopes/$id"
                    params={{ slug, id: contract.id }}
                    className={`font-medium text-link underline ${PHONE_TARGET}`}
                    data-testid="brief-sign-contract-link"
                  >
                    {contractTitle}
                  </Link>
                  {(signStatusKey !== null || fallbackSignStatus !== '') && (
                    <Badge variant={signStatusKey === 'completed' ? 'success' : 'outline'}>
                      {signStatusKey !== null ? t(`signStatus.${signStatusKey}`) : fallbackSignStatus}
                    </Badge>
                  )}
                  <span className="text-xs text-muted-foreground">
                    {t('signProgress', { signed: String(contract.signedCount), total: String(contract.signerCount) })}
                  </span>
                  {expiresDate !== '' && (
                    <span className="text-xs text-muted-foreground">
                      {t('signExpires', { date: expiresDate })}
                    </span>
                  )}
                  {completedDate !== '' && (
                    <span className="text-xs text-muted-foreground">
                      {t('signCompleted', { date: completedDate })}
                    </span>
                  )}
                </li>
              );
            })}
            {signObligations.map((line, index) => {
              const obl = facts.sign?.obligations[index];
              if (!obl) return null;
              const oblTitle = sanitizeBriefInlineText(obl.title);
              const oblValue = obl.contractValue !== null ? formatMoney(obl.contractValue, obl.currency) : '';
              const oblExpiryDate = obl.expiryDate !== null ? formatDateSafe(obl.expiryDate) : '';
              const oblNoticeDate = obl.renewalNoticeDate !== null ? formatDateSafe(obl.renewalNoticeDate) : '';
              return (
                <li
                  key={line.n}
                  id={briefFactDomId(factScope, line.n)}
                  className={rowHighlight(line.n) ? `flex flex-wrap items-center gap-2 ${HIGHLIGHT_CLASS}` : 'flex flex-wrap items-center gap-2'}
                  data-testid="brief-fact"
                  data-highlighted={rowHighlight(line.n) ? 'true' : undefined}
                >
                  <FactNumber n={line.n} />
                  <Link
                    to="/$slug/sign/envelopes/$id"
                    params={{ slug, id: obl.envelopeId }}
                    className={`font-medium text-link underline ${PHONE_TARGET}`}
                    data-testid="brief-sign-obligation-link"
                  >
                    {oblTitle}
                  </Link>
                  {oblValue !== '' && <span>{oblValue}</span>}
                  {oblExpiryDate !== '' && (
                    <span className="text-xs text-muted-foreground">
                      {t('signObligationExpiry', { date: oblExpiryDate })}
                    </span>
                  )}
                  {oblNoticeDate !== '' && (
                    <span className="text-xs text-muted-foreground">
                      {t('signObligationNotice', { date: oblNoticeDate })}
                    </span>
                  )}
                  {obl.autoRenew && <Badge variant="outline">{t('signAutoRenew')}</Badge>}
                  {obl.pendingCount > 0 && (
                    <Badge variant={obl.overdueCount > 0 ? 'warning' : 'outline'} data-testid="brief-sign-obligation-pending">
                      {t('signObligationPending', { count: obl.pendingCount })}
                      {obl.overdueCount > 0 ? ` (${t('signObligationOverdue', { count: String(obl.overdueCount) })})` : ''}
                    </Badge>
                  )}
                  {obl.pendingItems.map((item) => {
                    const itemDueDate = item.dueDate !== null ? formatDateSafe(item.dueDate) : '';
                    return (
                      <span key={item.id} className="text-xs text-muted-foreground" data-testid="brief-sign-obligation-item">
                        {sanitizeBriefInlineText(item.title)}
                        {itemDueDate !== '' ? ` (${t('signObligationDue', { date: itemDueDate })})` : ''}
                      </span>
                    );
                  })}
                </li>
              );
            })}
          </ol>
        </section>
      )}
      {customerName !== '' && deals.length === 0 && !hasSupplier && !hasReceivable && !hasSign && isBriefSectionVisible('deals', filter) && (
        <Link to="/$slug/contacts" params={{ slug }} className={`text-sm text-link underline ${PHONE_TARGET}`} title={t('openContacts')} data-testid="brief-customer-link">
          {customerName}
        </Link>
      )}
    </div>
  );
}

type VyResultState =
  | { kind: 'idle' }
  | { kind: 'written'; answer: BriefAnswer }
  | { kind: 'error'; error: unknown };

// The click: Vy's two or three sentences. Absent when AI is off (no model, the deployment's switch, no right to work with Vy), with the reason said when the member could expect it to be there.
function VyWords({
  input,
  lines,
  pageKey,
  onJumpToFact,
  onAnswerChange,
}: {
  input: BriefTarget;
  lines: BriefLine[];
  pageKey: string;
  onJumpToFact: (factNumber: number) => void;
  onAnswerChange: (answer: BriefAnswer | null) => void;
}) {
  const t = useTranslations('meetings.brief');
  const ask = useTranslations('meetings.ask');
  const common = useTranslations('common');
  const f = useFormat();
  const status = useQuery({ ...orpc.meetings.brief.status.queryOptions({ input: {} }), ...READ_ONCE });
  const ai = useAiAvailability('meetings');
  const blockedId = useId();
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const inFlightSeqRef = useRef<number | null>(null);
  const reqSeqRef = useRef(0);
  const pageKeyRef = useRef(pageKey);
  pageKeyRef.current = pageKey;
  const prevPageKeyRef = useRef(pageKey);
  const onAnswerChangeRef = useRef(onAnswerChange);
  onAnswerChangeRef.current = onAnswerChange;
  const blocked = status.data ? askBlocked(status.data, ai.status) : null;
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  const [result, setResult] = useState<VyResultState>({ kind: 'idle' });

  useEffect(() => {
    if (prevPageKeyRef.current !== pageKey) {
      prevPageKeyRef.current = pageKey;
      reqSeqRef.current += 1;
    }
  }, [pageKey]);

  useEffect(() => {
    if (blocked === 'off' || blocked === 'noModel') {
      reqSeqRef.current += 1;
      setResult({ kind: 'idle' });
      onAnswerChangeRef.current(null);
    }
  }, [blocked]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      inFlightSeqRef.current = null;
      inFlightRef.current = false;
    };
  }, []);

  const write = useMutation<BriefAnswer, unknown, { seq: number; expectedPageKey: string }>({
    mutationFn: async () => orpc.meetings.brief.write.call(input),
    onSuccess: (answer, vars) => {
      if (
        !mountedRef.current ||
        reqSeqRef.current !== vars.seq ||
        pageKeyRef.current !== vars.expectedPageKey ||
        blockedRef.current === 'off' ||
        blockedRef.current === 'noModel'
      ) {
        return;
      }
      setResult({ kind: 'written', answer });
      onAnswerChangeRef.current(answer);
    },
    onError: (error, vars) => {
      if (
        !mountedRef.current ||
        reqSeqRef.current !== vars.seq ||
        pageKeyRef.current !== vars.expectedPageKey ||
        blockedRef.current === 'off' ||
        blockedRef.current === 'noModel'
      ) {
        return;
      }
      setResult({ kind: 'error', error });
      onAnswerChangeRef.current(null);
    },
    onSettled: (_data, _error, vars) => {
      if (inFlightSeqRef.current === vars.seq) {
        inFlightSeqRef.current = null;
        inFlightRef.current = false;
      }
    },
  });

  if (!status.data || lines.length === 0) return null;
  // With AI off the facts above are the whole brief: no button and no message about what is not there.
  if (blocked === 'off' || blocked === 'noModel') return null;

  const handleWrite = () => {
    if (inFlightRef.current || write.isPending || blocked !== null) return;
    inFlightRef.current = true;
    const seq = ++reqSeqRef.current;
    inFlightSeqRef.current = seq;
    setResult({ kind: 'idle' });
    if (mountedRef.current) onAnswerChangeRef.current(null);
    write.mutate({ seq, expectedPageKey: pageKey });
  };

  const rawCost = status.data.estimate?.cost ?? null;
  const formattedCost = (() => {
    if (rawCost === null) return '';
    const clean = sanitizeBriefInlineText(rawCost);
    if (clean === '') return '';
    try {
      return sanitizeBriefInlineText(f.aiAmount(clean));
    } catch {
      return clean;
    }
  })();
  const rawTokens = status.data.estimate ? status.data.estimate.inputTokens + status.data.estimate.outputTokens : null;
  const formattedTokens = (() => {
    if (rawTokens === null || !Number.isFinite(rawTokens) || rawTokens < 0) return '';
    try {
      return sanitizeBriefInlineText(f.number(rawTokens));
    } catch {
      return String(rawTokens);
    }
  })();

  return (
    <div className="space-y-2 border-t border-border pt-3" data-testid="brief-vy">
      <div className="flex flex-wrap items-center gap-2">
        <AiActionButton
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          loading={write.isPending}
          disabled={write.isPending}
          blockedReason={blocked !== null ? ask(`blocked.${blocked}`) : null}
          blockedReasonId={blockedId}
          onClick={handleWrite}
          data-testid="brief-write"
        >
          {t('submit')}
        </AiActionButton>
        {blocked !== null && (
          <span className="text-xs text-muted-foreground" role="status" id={blockedId} data-testid="brief-blocked">
            {ask(`blocked.${blocked}`)}
          </span>
        )}
        {blocked === null && formattedCost !== '' && <span className="text-xs text-muted-foreground">{t('estimate', { cost: formattedCost })}</span>}
        {blocked === null && formattedCost === '' && formattedTokens !== '' && <span className="text-xs text-muted-foreground">{t('estimateTokens', { tokens: formattedTokens })}</span>}
      </div>
      <div aria-live="polite" className="space-y-2">
        {write.isPending && <p className="text-xs">{t('running')}</p>}
        {result.kind === 'error' && (
          <ErrorText>{sanitizeBriefInlineText(errorMessage(result.error)) || common('error')}</ErrorText>
        )}
        {result.kind === 'written' && <BriefResult answer={result.answer} pageKey={pageKey} onJumpToFact={onJumpToFact} />}
      </div>
    </div>
  );
}

// The answer from the server's answer alone: the sentences with the numbers of the facts they rest on, or "nothing to add", or the fixed words of a failure.
export function BriefResult({
  answer,
  pageKey,
  onJumpToFact,
}: {
  answer: BriefAnswer;
  pageKey?: string;
  onJumpToFact?: ((factNumber: number) => void) | undefined;
}) {
  const t = useTranslations('meetings.brief');
  if (answer.state === 'written') {
    return (
      <div className="space-y-2 rounded-lg border border-border bg-card p-3" data-testid="brief-answer">
        <p className="text-sm font-semibold">{t('answerTitle')}</p>
        <ol className="space-y-2">
          {answer.sentences.map((sentence, index) => (
            <li key={index} className="space-y-1" data-testid="brief-sentence">
              <p className="whitespace-pre-wrap text-sm">{sanitizeBriefMultilineText(sentence.text)}</p>
              {onJumpToFact ? (
                <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                  <span>{`${t('citesLabel')} `}</span>
                  {sentence.facts.map((factNumber, factIndex) => (
                    <span key={`${index}-${factIndex}-${factNumber}`} className="inline-flex items-center">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-6 min-w-6 px-1.5 text-xs max-md:min-h-11 max-md:min-w-11"
                        aria-label={t('jumpToFact', { n: String(factNumber) })}
                        data-testid={`brief-cite-${factNumber}`}
                        onClick={() => onJumpToFact(factNumber)}
                      >
                        {String(factNumber)}
                      </Button>
                      {factIndex < sentence.facts.length - 1 && <span aria-hidden="true">{', '}</span>}
                    </span>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">{t('cites', { numbers: sentence.facts.join(', ') })}</p>
              )}
            </li>
          ))}
        </ol>
        {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(answer.dropped) })}</p>}
        {pageKey !== undefined && answer.factsKey !== undefined && answer.factsKey !== pageKey && (
          <p className="text-xs text-destructive" role="status" data-testid="brief-stale">
            {t('stale')}
          </p>
        )}
        <p className="text-xs text-muted-foreground">{t('private')}</p>
      </div>
    );
  }
  return answer.state === 'failed' ? (
    <div data-testid="brief-failed">
      <ErrorText>{`${t('failed')} ${t(`codes.${briefFailureKey(answer.errorCode)}`)}`}</ErrorText>
    </div>
  ) : (
    <p className="text-sm text-muted-foreground" data-testid="brief-none">
      {t('none')}
    </p>
  );
}

// On the card of an upcoming calendar event: the brief opens on a click, so listing the day's events reads nothing. The event is the member's own, not recorded yet.
export function AgendaBrief({ slug, agendaId, describedBy }: { slug: string; agendaId: string; describedBy?: string }) {
  const t = useTranslations('meetings.brief');
  const agendaKey = `${slug}:${agendaId}`;
  const [trackedKey, setTrackedKey] = useState(agendaKey);
  const [open, setOpen] = useState(false);
  if (trackedKey !== agendaKey) {
    setTrackedKey(agendaKey);
    setOpen(false);
  }
  const isOpen = trackedKey === agendaKey && open;
  return (
    <div className="w-full space-y-2" data-testid="agenda-brief">
      {/* `describedBy` names the event the button acts on (a row of many "Show the brief" buttons, WCAG 2.4.6), and the target is 44 px on a phone. */}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="max-md:min-h-11"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={isOpen}
        aria-describedby={describedBy}
      >
        {isOpen ? t('hide') : t('show')}
      </Button>
      {isOpen && <MeetingBrief slug={slug} agendaId={agendaId} emptyNote />}
    </div>
  );
}
