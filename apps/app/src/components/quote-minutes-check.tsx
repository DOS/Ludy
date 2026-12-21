// SPDX-License-Identifier: AGPL-3.0-only
// "Vy đối chiếu báo giá nháp với biên bản cuộc họp đã công bố trước khi gửi" (#6337, Proposal 3 on #932):
// shown on a draft quote inside QuoteEditor when the meetings module is enabled and the deal has readable published meetings.
// Nothing is saved or changed on the quote; the user reads each grounded discrepancy and edits or sends themselves.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  QUOTE_CHECK_DECISIONS_MAX,
  QUOTE_CHECK_ITEMS_MAX,
  type QuoteCheckAnswer,
  type QuoteCheckDiscrepancy,
  type QuoteCheckInput,
  type QuoteCheckStatus,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability, type AiAvailabilityStatus } from '../lib/ai-availability.ts';
import { errorMessage, orpc } from '../lib/api.ts';
import { AiActionButton } from './ai-action-button.tsx';
import { ErrorText } from './ui.tsx';

const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

const KNOWN_FAILURES = [
  'AI_BUDGET_EXHAUSTED',
  'AI_STOPPED',
  'QUOTE_CHECK_TIMEOUT',
  'QUOTE_CHECK_FAILED',
  'QUOTE_CHECK_UNPARSABLE',
  'QUOTE_CHECK_UNGROUNDED',
  'QUOTE_CHECK_TOO_LONG',
  'QUOTE_CHECK_NO_MINUTES',
  'QUOTE_CHECK_AUTO_DRAFT_OFF',
  'QUOTE_CHECK_BUSY',
] as const;

const STATUS_INVALIDATING_CODES = [
  'AI_BUDGET_EXHAUSTED',
  'AI_STOPPED',
  'QUOTE_CHECK_AUTO_DRAFT_OFF',
  'QUOTE_CHECK_NO_MINUTES',
] as const;

type StatusInvalidatingCode = (typeof STATUS_INVALIDATING_CODES)[number];

const STATUS_INVALIDATING_CODE_SET: ReadonlySet<string> = new Set(STATUS_INVALIDATING_CODES);
const AI_METER_INVALIDATING_CODE_SET: ReadonlySet<string> = new Set(['AI_BUDGET_EXHAUSTED', 'AI_STOPPED']);

const KNOWN_NON_LINE_FIELDS = ['notes', 'terms', 'validUntil'] as const;
type KnownNonLineField = (typeof KNOWN_NON_LINE_FIELDS)[number];

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[TtZz\s]|$)/;
const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DECIMAL_NON_NEGATIVE_RE = /^\d+(?:\.\d+)?$/;

type QuoteCheckMutationVars = {
  input: QuoteCheckInput;
  targetKey: string;
  seq: number;
};

/** Maps a fixed server error code from quoteCheck.check to a known i18n message key, or 'default'. */
export function quoteCheckFailureKey(code: string | null): (typeof KNOWN_FAILURES)[number] | 'default' {
  return typeof code === 'string' && (KNOWN_FAILURES as readonly string[]).includes(code)
    ? (code as (typeof KNOWN_FAILURES)[number])
    : 'default';
}

function matchStatusInvalidatingCode(text: string): StatusInvalidatingCode | null {
  if (STATUS_INVALIDATING_CODE_SET.has(text)) return text as StatusInvalidatingCode;
  for (const code of STATUS_INVALIDATING_CODES) {
    if (text.includes(code)) return code;
  }
  return null;
}

/** Extracts a status-invalidating error code from an RPC error or string, safely guarding cyclic cause chains. */
export function extractQuoteCheckStatusErrorCode(err: unknown, seen: Set<unknown> = new Set()): StatusInvalidatingCode | null {
  if (typeof err === 'string') return matchStatusInvalidatingCode(err);
  if (!err || typeof err !== 'object' || seen.has(err)) return null;
  seen.add(err);
  const record = err as { code?: unknown; data?: { code?: unknown }; message?: unknown; cause?: unknown };
  if (typeof record.code === 'string' && STATUS_INVALIDATING_CODE_SET.has(record.code)) {
    return record.code as StatusInvalidatingCode;
  }
  if (typeof record.data?.code === 'string' && STATUS_INVALIDATING_CODE_SET.has(record.data.code)) {
    return record.data.code as StatusInvalidatingCode;
  }
  if (typeof record.message === 'string') {
    const matched = matchStatusInvalidatingCode(record.message);
    if (matched !== null) return matched;
  }
  return record.cause !== undefined ? extractQuoteCheckStatusErrorCode(record.cause, seen) : null;
}

/** Allowlists discrepancy field keys against known i18n messages so unknown fields never throw in use-intl. */
export function quoteCheckFieldKey(field: unknown): 'line' | KnownNonLineField | null {
  if (field === 'line') return 'line';
  if (typeof field === 'string' && (KNOWN_NON_LINE_FIELDS as readonly string[]).includes(field)) {
    return field as KnownNonLineField;
  }
  return null;
}

/** Validates a canonical UUID string and returns its lowercase form, or null when malformed. */
export function safeCanonicalUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return CANONICAL_UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function isValidGregorianDay(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 100 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    Number.isFinite(probe.getTime()) &&
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/** Validates a citation heldOn calendar date before calling formatDate, returning '' on invalid dates or formatter errors. */
export function safeQuoteCheckDate(value: string | null | undefined, formatDate: (iso: string) => string): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed === '') return '';
  const exact = ISO_DAY_RE.exec(trimmed);
  let isoDay: string;
  if (exact) {
    if (!isValidGregorianDay(Number(exact[1]), Number(exact[2]), Number(exact[3]))) return '';
    isoDay = trimmed;
  } else {
    const prefix = ISO_DATETIME_DATE_PREFIX_RE.exec(trimmed);
    if (!prefix || !isValidGregorianDay(Number(prefix[1]), Number(prefix[2]), Number(prefix[3]))) return '';
    if (!Number.isFinite(Date.parse(trimmed))) return '';
    isoDay = `${prefix[1]}-${prefix[2]}-${prefix[3]}`;
  }
  try {
    const formatted = formatDate(isoDay);
    if (typeof formatted !== 'string') return '';
    const clean = formatted.trim();
    return clean === '' || clean.toLowerCase() === 'invalid date' ? '' : clean;
  } catch {
    return '';
  }
}

/** Returns finite non-negative estimated total tokens, or null for malformed payloads. */
export function safeQuoteCheckEstimateTokens(estimate: QuoteCheckStatus['estimate'] | null | undefined): number | null {
  if (!estimate || typeof estimate !== 'object') return null;
  const { inputTokens, outputTokens } = estimate;
  if (
    typeof inputTokens !== 'number' ||
    typeof outputTokens !== 'number' ||
    !Number.isFinite(inputTokens) ||
    !Number.isFinite(outputTokens) ||
    inputTokens < 0 ||
    outputTokens < 0
  ) {
    return null;
  }
  const total = inputTokens + outputTokens;
  return Number.isFinite(total) ? Math.round(total) : null;
}

/** Clamps a server-supplied count to a finite non-negative integer, defaulting to 0 on invalid values. */
export function safeQuoteCheckCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.trunc(value);
}

/** Returns a finite positive integer count, or null when absent, zero, negative, or non-finite. */
export function safeQuoteCheckPositiveCount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const truncated = Math.trunc(value);
  return truncated > 0 ? truncated : null;
}

/** Builds a stable React key for a discrepancy from its field, line number, and citation identity. */
export function discrepancyKey(item: QuoteCheckDiscrepancy, duplicateOrdinal = 0): string {
  const citationPart =
    item.citation.kind === 'decision'
      ? `decision:${item.citation.meetingId}:${String(item.citation.decisionIndex)}`
      : `item:${item.citation.meetingId}:${item.citation.itemId}`;
  const base = `${String(item.field)}:${item.lineNo ?? 'hdr'}:${citationPart}`;
  return duplicateOrdinal > 0 ? `${base}:${duplicateOrdinal}` : base;
}

export type QuoteCheckBlockedKey = 'off' | 'forbidden' | 'paused' | 'budget';

/** Resolves why Vy cannot check this draft quote right now, or null when ready. */
export function quoteCheckBlockedKey(status: QuoteCheckStatus, aiStatus: AiAvailabilityStatus): QuoteCheckBlockedKey | null {
  if (!status.available) return null;
  if (status.reason === 'off' || status.reason === 'forbidden' || status.reason === 'paused' || status.reason === 'budget') {
    return status.reason;
  }
  if (aiStatus === 'off') return 'off';
  if (aiStatus === 'budgetStop') return 'budget';
  return null;
}

export function QuoteMinutesCheck({ quoteId, quoteVersion, dirty }: { quoteId: string; quoteVersion?: number; dirty: boolean }) {
  const queryClient = useQueryClient();
  const t = useTranslations('quotes.minutesCheck');
  const f = useFormat();
  const params = useParams({ strict: false }) as { slug?: string } | undefined;
  const slug = typeof params?.slug === 'string' ? params.slug.trim() : '';
  const blockedId = useId();
  const dirtyId = useId();
  const input: QuoteCheckInput = quoteVersion !== undefined ? { quoteId, quoteVersion } : { quoteId };
  const targetKey = `${slug}\u0000${quoteId}\u0000${quoteVersion ?? ''}`;

  const [prevTargetKey, setPrevTargetKey] = useState(targetKey);
  const [resultState, setResultState] = useState<{ targetKey: string; answer: QuoteCheckAnswer } | null>(null);
  const [errorState, setErrorState] = useState<{ targetKey: string; error: unknown } | null>(null);
  const [pendingTarget, setPendingTarget] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const activeTargetRef = useRef(targetKey);
  const reqSeqRef = useRef(0);
  const submittingRef = useRef(false);

  const status = useQuery({ ...orpc.meetings.quoteCheck.status.queryOptions({ input }), ...READ_ONCE });
  const ai = useAiAvailability('meetings');

  const invalidateForCode = (code: StatusInvalidatingCode, reqInput: QuoteCheckInput) => {
    void queryClient.invalidateQueries({ queryKey: orpc.meetings.quoteCheck.status.key({ input: reqInput }) });
    if (AI_METER_INVALIDATING_CODE_SET.has(code)) {
      void queryClient.invalidateQueries({ queryKey: orpc.ai.meter.key() });
    }
  };

  const check = useMutation<QuoteCheckAnswer, unknown, QuoteCheckMutationVars>({
    mutationFn: async (vars): Promise<QuoteCheckAnswer> => {
      try {
        return await orpc.meetings.quoteCheck.check.call(vars.input);
      } finally {
        if (reqSeqRef.current === vars.seq && activeTargetRef.current === vars.targetKey) {
          submittingRef.current = false;
        }
      }
    },
    onMutate: (vars) => {
      if (!mountedRef.current || reqSeqRef.current !== vars.seq || activeTargetRef.current !== vars.targetKey) {
        return;
      }
      setPendingTarget(vars.targetKey);
      setResultState(null);
      setErrorState(null);
    },
    onSuccess: (answer, vars) => {
      if (!mountedRef.current || reqSeqRef.current !== vars.seq || activeTargetRef.current !== vars.targetKey) {
        return;
      }
      const statusCode =
        typeof answer.errorCode === 'string' && STATUS_INVALIDATING_CODE_SET.has(answer.errorCode)
          ? (answer.errorCode as StatusInvalidatingCode)
          : null;
      if (statusCode !== null) {
        invalidateForCode(statusCode, vars.input);
      }
      setPendingTarget(null);
      setErrorState(null);
      setResultState({ targetKey: vars.targetKey, answer });
    },
    onError: (err, vars) => {
      if (!mountedRef.current || reqSeqRef.current !== vars.seq || activeTargetRef.current !== vars.targetKey) {
        return;
      }
      const statusCode = extractQuoteCheckStatusErrorCode(err);
      if (statusCode !== null) {
        invalidateForCode(statusCode, vars.input);
      }
      setPendingTarget(null);
      setResultState(null);
      setErrorState({ targetKey: vars.targetKey, error: err });
    },
    onSettled: (_data, _err, vars) => {
      if (reqSeqRef.current === vars.seq && activeTargetRef.current === vars.targetKey) {
        submittingRef.current = false;
        if (mountedRef.current) {
          setPendingTarget(null);
        }
      }
    },
  });
  const { reset: resetCheck } = check;

  // Reset immediately during render when switching org, quote, or version so zero frames leak stale citations.
  if (prevTargetKey !== targetKey) {
    setPrevTargetKey(targetKey);
    setResultState(null);
    setErrorState(null);
    setPendingTarget(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      submittingRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (activeTargetRef.current === targetKey) return;
    activeTargetRef.current = targetKey;
    reqSeqRef.current += 1;
    submittingRef.current = false;
    resetCheck();
    setResultState(null);
    setErrorState(null);
    setPendingTarget(null);
  }, [targetKey, resetCheck]);

  const data = status.data;
  if (!data || !data.available || data.quoteId !== quoteId) return null;

  const blocked = quoteCheckBlockedKey(data, ai.status);
  const blockedReason = blocked !== null ? t(`blocked.${blocked}`) : null;
  const rawCost = typeof data.estimate?.cost === 'string' ? data.estimate.cost.trim() : '';
  const cost = rawCost !== '' && DECIMAL_NON_NEGATIVE_RE.test(rawCost) ? rawCost : null;
  const tokens = safeQuoteCheckEstimateTokens(data.estimate);
  const safeMeetingCount = safeQuoteCheckCount(data.meetingCount);
  const isPending = pendingTarget === targetKey;
  const visibleResult = resultState !== null && resultState.targetKey === targetKey ? resultState.answer : null;
  const visibleError = errorState !== null && errorState.targetKey === targetKey ? errorState.error : null;

  const handleCheck = () => {
    if (
      !mountedRef.current ||
      activeTargetRef.current !== targetKey ||
      submittingRef.current ||
      blockedReason !== null ||
      dirty ||
      isPending ||
      check.isPending
    ) {
      return;
    }
    const reqTargetKey = targetKey;
    const reqInput = input;
    const seq = ++reqSeqRef.current;
    submittingRef.current = true;
    setPendingTarget(reqTargetKey);
    setResultState(null);
    setErrorState(null);
    try {
      check.mutate({ input: reqInput, targetKey: reqTargetKey, seq });
    } catch (err) {
      if (reqSeqRef.current === seq && activeTargetRef.current === reqTargetKey) {
        submittingRef.current = false;
        if (mountedRef.current) {
          setPendingTarget(null);
          setErrorState({ targetKey: reqTargetKey, error: err });
        }
      }
    }
  };

  return (
    <div className="space-y-2 rounded-lg border border-border bg-card p-3" data-testid="quote-minutes-check">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <p className="text-sm font-medium text-foreground">{t('title')}</p>
          <p className="text-xs text-muted-foreground">{t('description', { count: f.number(safeMeetingCount) })}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <AiActionButton
            aiModule="meetings"
            blockedReason={blockedReason}
            blockedReasonId={blockedId}
            aria-describedby={blockedReason === null && dirty ? dirtyId : undefined}
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 sm:min-h-9"
            loading={isPending}
            disabled={blockedReason === null && (dirty || isPending)}
            onClick={handleCheck}
            data-testid="quote-minutes-check-button"
          >
            {t('action')}
          </AiActionButton>
        </div>
      </div>

      {blockedReason !== null && (
        <p className="text-xs text-muted-foreground" role="status" id={blockedId} data-testid="quote-minutes-blocked">
          {blockedReason}
        </p>
      )}
      {blockedReason === null && dirty && (
        <p id={dirtyId} className="text-xs text-muted-foreground" data-testid="quote-minutes-dirty">
          {t('dirtyHint')}
        </p>
      )}
      {blockedReason === null && !dirty && cost !== null && (
        <p className="text-xs text-muted-foreground" data-testid="quote-minutes-estimate">
          {t('estimate', { cost: f.aiAmount(cost) })}
        </p>
      )}
      {blockedReason === null && !dirty && cost === null && tokens !== null && (
        <p className="text-xs text-muted-foreground" data-testid="quote-minutes-estimate">
          {t('estimateTokens', { tokens: f.number(tokens) })}
        </p>
      )}

      <div role="status" aria-live="polite" className="space-y-2">
        {isPending && (
          <p className="text-xs text-muted-foreground" data-testid="quote-minutes-running">
            {t('running')}
          </p>
        )}
        {visibleError !== null && <ErrorText>{errorMessage(visibleError)}</ErrorText>}
        {!dirty && visibleResult !== null && (
          <QuoteMinutesCheckResult answer={visibleResult} meetingCount={safeMeetingCount} slug={slug} />
        )}
      </div>
    </div>
  );
}

export function QuoteMinutesCheckResult({
  answer,
  meetingCount,
  slug,
}: {
  answer: QuoteCheckAnswer;
  meetingCount: number;
  slug: string;
}) {
  const t = useTranslations('quotes.minutesCheck');
  const f = useFormat();
  const safeMeetingCount = safeQuoteCheckCount(meetingCount);
  const safeDropped = safeQuoteCheckCount(answer.dropped);
  const safeCut = safeQuoteCheckPositiveCount(answer.cut);
  const cleanSlug = typeof slug === 'string' ? slug.trim() : '';

  if (answer.state === 'failed') {
    return <ErrorText>{t(`errors.${quoteCheckFailureKey(answer.errorCode)}`)}</ErrorText>;
  }

  const discrepancies = Array.isArray(answer.discrepancies)
    ? answer.discrepancies.filter(
        (item): item is QuoteCheckDiscrepancy =>
          Boolean(item && typeof item === 'object' && item.citation && typeof item.citation === 'object'),
      )
    : [];

  if (answer.state === 'none' || discrepancies.length === 0) {
    return (
      <div className="space-y-1 rounded-md border border-border bg-muted p-3" data-testid="quote-minutes-check-none">
        <p className="text-sm text-foreground">{t('none', { count: f.number(safeMeetingCount) })}</p>
        {safeDropped > 0 && (
          <p className="text-xs text-muted-foreground">{t('dropped', { count: f.number(safeDropped) })}</p>
        )}
        {safeCut !== null && (
          <p className="text-xs text-muted-foreground" data-testid="quote-minutes-check-cut">
            {t('cut', { count: f.number(safeCut), decisions: String(QUOTE_CHECK_DECISIONS_MAX), items: String(QUOTE_CHECK_ITEMS_MAX) })}
          </p>
        )}
      </div>
    );
  }

  const seenKeys = new Map<string, number>();
  const keyedDiscrepancies = discrepancies.map((item) => {
    const base = discrepancyKey(item);
    const seen = seenKeys.get(base) ?? 0;
    seenKeys.set(base, seen + 1);
    return { key: discrepancyKey(item, seen), item };
  });

  return (
    <div className="space-y-2" data-testid="quote-minutes-check-results">
      <p className="text-xs font-medium text-foreground">{t('found', { count: f.number(discrepancies.length) })}</p>
      <ul className="space-y-2">
        {keyedDiscrepancies.map(({ key, item }) => (
          <DiscrepancyCard key={key} item={item} slug={cleanSlug} />
        ))}
      </ul>
      {safeDropped > 0 && (
        <p className="text-xs text-muted-foreground">{t('dropped', { count: f.number(safeDropped) })}</p>
      )}
      {safeCut !== null && (
        <p className="text-xs text-muted-foreground" data-testid="quote-minutes-check-cut">
          {t('cut', { count: f.number(safeCut), decisions: String(QUOTE_CHECK_DECISIONS_MAX), items: String(QUOTE_CHECK_ITEMS_MAX) })}
        </p>
      )}
    </div>
  );
}

function DiscrepancyCard({ item, slug }: { item: QuoteCheckDiscrepancy; slug: string }) {
  const t = useTranslations('quotes.minutesCheck');
  const f = useFormat();
  const safeField = quoteCheckFieldKey(item.field);
  const safeLineNo = safeQuoteCheckPositiveCount(item.lineNo);
  const fieldLabel =
    safeField === 'line'
      ? t('fields.line', { lineNo: safeLineNo !== null ? String(safeLineNo) : '' })
      : safeField !== null
        ? t(`fields.${safeField}`)
        : null;
  const formattedDate = safeQuoteCheckDate(item.citation.heldOn, f.date) || '-';
  const safeDecisionIndex =
    item.citation.kind === 'decision' ? safeQuoteCheckPositiveCount(item.citation.decisionIndex) : null;
  const citationLabel =
    item.citation.kind === 'decision'
      ? t('citedDecision', { index: safeDecisionIndex !== null ? String(safeDecisionIndex) : '-', date: formattedDate })
      : t('citedItem', { date: formattedDate });
  const cleanSlug = typeof slug === 'string' ? slug.trim() : '';
  const validMeetingId = safeCanonicalUuid(item.citation.meetingId);
  const snippet = typeof item.quoteSnippet === 'string' ? item.quoteSnippet : '';
  const why = typeof item.why === 'string' ? item.why : '';
  const citationText = typeof item.citation.text === 'string' ? item.citation.text : '';

  return (
    <li className="space-y-1.5 rounded-md border border-border bg-muted p-3 text-sm" data-testid="quote-minutes-discrepancy">
      <div className="flex flex-wrap items-center gap-2">
        {fieldLabel !== null && <Badge variant="outline">{fieldLabel}</Badge>}
        <span className="text-xs text-muted-foreground">{snippet}</span>
      </div>
      <p className="text-sm text-foreground">{why}</p>
      <div className="space-y-1 border-t border-border pt-1.5 text-xs text-muted-foreground">
        <p className="font-medium text-foreground">{citationLabel}</p>
        <p>{citationText}</p>
        {cleanSlug !== '' && validMeetingId !== null && (
          <Link
            to="/$slug/meetings/$id"
            params={{ slug: cleanSlug, id: validMeetingId }}
            className="inline-flex min-h-11 items-center text-xs text-link underline-offset-4 hover:underline sm:min-h-0"
          >
            {t('openMeeting')}
          </Link>
        )}
      </div>
    </li>
  );
}
