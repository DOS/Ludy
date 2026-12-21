// SPDX-License-Identifier: AGPL-3.0-only
// Wake-driven Dy pre-meeting brief draft card (#9751, #11365, docs/plan/crm.md §10.4):
// Renders pre-staged pre-meeting briefs using ProposalSurface + CoworkerAttribution (coworker="sales"),
// highlighting deal history, open next steps, recent activity, and configurable quiet-customer risk alerts,
// with 1-click acknowledge/dismiss, scope-fenced mutations, query error recovery, and deterministic AI-off
// fallback labeling. Strictly zero coworker chat buttons.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { PreMeetingBriefItem } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { readLiveOrgSlug } from '../lib/notes-cache-guard.ts';

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect;

const MAX_JS_DATE_MS = 8.64e15;
const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_OR_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|[+-](\d{2}):?(\d{2}))?)?$/;
const DECIMAL_MONEY_RE = /^-?\d{1,16}(?:\.\d{1,8})?$/;
const SAFE_ROUTE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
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

/**
 * Sanitizes untrusted display strings in PreMeetingBriefCard:
 * strips C0/C1 controls, lone UTF-16 surrogates, BiDi overrides/isolates, and invisible format/filler chars,
 * normalizes Vietnamese diacritics to NFC, and collapses whitespace.
 */
export function sanitizePreMeetingBriefText(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\r' || ch === '\n' || ch === '\t' || code === 0x0085 || code === 0x2028 || code === 0x2029) {
      out += ' ';
      continue;
    }
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isLoneSurrogate = code >= 0xd800 && code <= 0xdfff;
    const isBidi =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    const isZeroWidthOrFiller =
      code === 0x00ad ||
      code === 0x034f ||
      code === 0x115f ||
      code === 0x1160 ||
      code === 0x17b4 ||
      code === 0x17b5 ||
      code === 0x180e ||
      (code >= 0x200b && code <= 0x200d) ||
      (code >= 0x2060 && code <= 0x2064) ||
      (code >= 0x206a && code <= 0x206f) ||
      code === 0x3164 ||
      code === 0xfeff ||
      code === 0xffa0 ||
      (code >= 0xfff9 && code <= 0xfffb) ||
      (code >= 0xe0000 && code <= 0xe007f);
    if (!isControl && !isLoneSurrogate && !isBidi && !isZeroWidthOrFiller) {
      out += ch;
    }
  }
  return out
    .replace(/\p{Cf}+/gu, '')
    .normalize('NFC')
    .replace(/\p{White_Space}+/gu, ' ')
    .trim();
}

function isValidIsoDateOrTimestamp(trimmed: string): boolean {
  const match = ISO_DATE_OR_TIMESTAMP_RE.exec(trimmed);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidGregorianDate(year, month, day)) return false;
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) return false;
  }
  if (match[8] !== undefined) {
    const tzHour = Number(match[8]);
    const tzMinute = Number(match[9]);
    if (tzHour > 23 || tzMinute > 59) return false;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_JS_DATE_MS;
}

/** Validates a strict Gregorian date or ISO timestamp before calling a date formatter. */
export function formatSafePreMeetingDate(
  value: unknown,
  formatter: (iso: string) => string,
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const dateOnlyMatch = ISO_DATE_ONLY_RE.exec(trimmed);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    if (!isValidGregorianDate(year, month, day)) return null;
  } else if (!isValidIsoDateOrTimestamp(trimmed)) {
    return null;
  }
  try {
    const formatted = sanitizePreMeetingBriefText(formatter(trimmed));
    if (formatted === '' || /invalid\s+date/i.test(formatted) || /\bNaN\b/i.test(formatted)) {
      return null;
    }
    return formatted;
  } catch {
    return null;
  }
}

/** Validates a strict Gregorian ISO timestamp before calling a date-time formatter. */
export function formatSafePreMeetingDateTime(
  value: unknown,
  formatter: (iso: string) => string,
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || !isValidIsoDateOrTimestamp(trimmed)) return null;
  try {
    const formatted = sanitizePreMeetingBriefText(formatter(trimmed));
    if (formatted === '' || /invalid\s+date/i.test(formatted) || /\bNaN\b/i.test(formatted)) {
      return null;
    }
    return formatted;
  } catch {
    return null;
  }
}

/** Validates a decimal string (never JS numbers) before calling a money formatter. */
export function formatSafePreMeetingMoney(
  value: unknown,
  formatter: (decimal: string) => string,
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || !DECIMAL_MONEY_RE.test(trimmed)) return null;
  try {
    const formatted = sanitizePreMeetingBriefText(formatter(trimmed));
    if (formatted === '' || /\b(?:NaN|Infinity)\b/i.test(formatted)) return null;
    return formatted;
  } catch {
    return null;
  }
}

/** Clamps a numeric count or threshold to a safe non-negative finite integer. */
export function clampSafeBriefInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER);
}

function clampNullableSafeBriefInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value <= 0) return 0;
  return Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER);
}

function sanitizeRouteSegment(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (
    trimmed === '' ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    !SAFE_ROUTE_SEGMENT_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function trimNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

export interface PreMeetingBriefCardProps {
  brief: PreMeetingBriefItem;
  slug?: string | undefined;
  canEdit: boolean;
  compact?: boolean | undefined;
  busy?: boolean | undefined;
  error?: unknown;
  onAcknowledge: (briefId: string) => void;
  onDismiss: (briefId: string) => void;
}

export function PreMeetingBriefCard({
  brief,
  slug,
  canEdit,
  compact = false,
  busy = false,
  error,
  onAcknowledge,
  onDismiss,
}: PreMeetingBriefCardProps) {
  const t = useTranslations('deals.preMeetingBrief');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const rawInstanceId = useId();
  const safeInstanceId = rawInstanceId.replace(/[^A-Za-z0-9_-]/g, '') || 'card';
  const headingContextId = `pre-meeting-brief-context-${safeInstanceId}`;
  const cardErrorId = `pre-meeting-brief-error-${safeInstanceId}`;

  const normalizedOrigin = brief.origin === 'ai' ? 'ai' : 'fallback';
  const badgeLabel = normalizedOrigin === 'ai' ? t('badgeAi') : t('badgeFallback');
  const targetLabel = brief.targetKind === 'booking' ? t('targetBooking') : t('targetMeeting');
  const safePartyName = sanitizePreMeetingBriefText(brief.partyName);
  const safeSummary = sanitizePreMeetingBriefText(brief.summary);
  const visiblePoints = Array.isArray(brief.points)
    ? brief.points.map((point) => sanitizePreMeetingBriefText(point)).filter((point) => point.length > 0)
    : [];
  const startsFormatted = formatSafePreMeetingDateTime(brief.targetStartsAt, f.dateTime);
  const targetSource = startsFormatted ? t('targetMeta', { kind: targetLabel, when: startsFormatted }) : targetLabel;

  const safeFacts = brief.facts && typeof brief.facts === 'object' ? brief.facts : null;
  const openDealsCount = clampSafeBriefInt(safeFacts?.openDealsCount);
  const openNextStepsCount = clampSafeBriefInt(safeFacts?.openNextStepsCount);
  const safeRecentActivity =
    safeFacts?.recentActivity && typeof safeFacts.recentActivity === 'object' ? safeFacts.recentActivity : null;
  const recentActivityCount = clampSafeBriefInt(safeRecentActivity?.count);
  const recentActivityDate = formatSafePreMeetingDate(safeRecentActivity?.lastOn, f.date);

  const rawQuote = safeFacts?.latestQuote && typeof safeFacts.latestQuote === 'object' ? safeFacts.latestQuote : null;
  const quoteLabel = rawQuote ? sanitizePreMeetingBriefText(rawQuote.label) : '';
  const quoteTotal = rawQuote ? formatSafePreMeetingMoney(rawQuote.total, f.money) : null;
  const quoteDisplay =
    quoteLabel && quoteTotal ? `${quoteLabel} · ${quoteTotal}` : quoteLabel || quoteTotal || null;

  const safeQuietDays = clampNullableSafeBriefInt(brief.quietDays);
  const safeQuietThresholdDays = clampSafeBriefInt(brief.quietThresholdDays);

  const safeSlug = sanitizeRouteSegment(slug);
  const safeDealId = sanitizeRouteSegment(brief.dealId);
  const safeTargetId = sanitizeRouteSegment(brief.targetId);

  const cardTitle = t('cardTitle', { party: safePartyName }).trim();
  const resolvedErrorText = error ? sanitizePreMeetingBriefText(errorMessage(error)) || tCommon('error') : null;
  const actionDescribedBy = resolvedErrorText ? `${headingContextId} ${cardErrorId}` : headingContextId;

  return (
    <ProposalSurface
      as="article"
      proposed={brief.status === 'pending'}
      data-testid="pre-meeting-brief-card"
      data-brief-id={brief.id}
      data-origin={normalizedOrigin}
      className={compact ? 'space-y-2.5 p-3' : 'space-y-3 p-4'}
    >
      <div id={headingContextId}>
        <CoworkerAttribution
          coworker="sales"
          title={cardTitle}
          titleAs="h3"
          badgeLabel={badgeLabel}
          badgeVariant={normalizedOrigin === 'ai' ? 'proposal' : 'secondary'}
          badgeTestId="pre-meeting-brief-origin-badge"
          source={targetSource}
          sourceTestId="pre-meeting-brief-meta"
          aside={
            safeQuietDays !== null ? (
              <Badge variant="warning" data-testid="pre-meeting-brief-quiet-alert">
                {t('quietAlertBadge', {
                  days: String(safeQuietDays),
                  threshold: String(safeQuietThresholdDays),
                })}
              </Badge>
            ) : undefined
          }
        />
      </div>

      {safeSummary.length > 0 && (
        <p className="text-sm text-foreground" data-testid="pre-meeting-brief-summary">
          {safeSummary}
        </p>
      )}

      {visiblePoints.length > 0 && (
        <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">{t('pointsTitle')}</p>
          <ul className="list-disc space-y-1 pl-4 text-sm text-foreground" data-testid="pre-meeting-brief-points">
            {visiblePoints.map((point, index) => (
              <li key={`${brief.id}-p-${index}`}>{point}</li>
            ))}
          </ul>
        </div>
      )}

      <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground" data-testid="pre-meeting-brief-facts">
        <div className="flex items-center gap-1">
          <dt className="font-medium text-foreground">{t('factDeals')}:</dt>
          <dd className="tabular-nums">{openDealsCount}</dd>
        </div>
        <div className="flex items-center gap-1">
          <dt className="font-medium text-foreground">{t('factNextSteps')}:</dt>
          <dd className="tabular-nums">{openNextStepsCount}</dd>
        </div>
        <div className="flex items-center gap-1">
          <dt className="font-medium text-foreground">{t('factActivity')}:</dt>
          <dd className="tabular-nums">
            {recentActivityDate
              ? t('factActivityWithDate', {
                  count: String(recentActivityCount),
                  date: recentActivityDate,
                })
              : String(recentActivityCount)}
          </dd>
        </div>
        {quoteDisplay && (
          <div className="flex items-center gap-1">
            <dt className="font-medium text-foreground">{t('factQuote')}:</dt>
            <dd className="tabular-nums">{quoteDisplay}</dd>
          </div>
        )}
      </dl>

      {resolvedErrorText ? <ErrorText id={cardErrorId}>{resolvedErrorText}</ErrorText> : null}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex flex-wrap items-center gap-2">
          {safeSlug && safeDealId && (
            <Link
              to="/$slug/deals"
              params={{ slug: safeSlug }}
              search={{ deal: safeDealId }}
              className={buttonVariants({ variant: 'ghost', size: 'sm', className: 'max-md:min-h-11 max-md:min-w-11' })}
              data-testid="pre-meeting-brief-open-deal"
            >
              {t('openDeal')}
            </Link>
          )}
          {safeSlug && brief.targetKind === 'meeting' && safeTargetId && (
            <Link
              to="/$slug/meetings/$id"
              params={{ slug: safeSlug, id: safeTargetId }}
              className={buttonVariants({ variant: 'ghost', size: 'sm', className: 'max-md:min-h-11 max-md:min-w-11' })}
              data-testid="pre-meeting-brief-open-meeting"
            >
              {t('openMeeting')}
            </Link>
          )}
          {safeSlug && brief.targetKind === 'booking' && (
            <Link
              to="/$slug/bookings"
              params={{ slug: safeSlug }}
              className={buttonVariants({ variant: 'ghost', size: 'sm', className: 'max-md:min-h-11 max-md:min-w-11' })}
              data-testid="pre-meeting-brief-open-booking"
            >
              {t('openBooking')}
            </Link>
          )}
        </div>
        {canEdit && brief.status === 'pending' && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={busy}
              aria-busy={busy || undefined}
              aria-describedby={actionDescribedBy}
              className="max-md:min-h-11 max-md:min-w-11"
              data-testid="pre-meeting-brief-acknowledge"
              onClick={() => {
                if (!busy) onAcknowledge(brief.id);
              }}
            >
              {t('acknowledge')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              aria-busy={busy || undefined}
              aria-describedby={actionDescribedBy}
              className="max-md:min-h-11 max-md:min-w-11"
              data-testid="pre-meeting-brief-dismiss"
              onClick={() => {
                if (!busy) onDismiss(brief.id);
              }}
            >
              {t('dismiss')}
            </Button>
          </div>
        )}
      </div>
    </ProposalSurface>
  );
}

export interface PreMeetingBriefSectionProps {
  slug?: string | undefined;
  dealId?: string | undefined;
  partyId?: string | undefined;
  meetingId?: string | undefined;
  bookingId?: string | undefined;
  canEdit: boolean;
  compact?: boolean | undefined;
}

function isAlreadyDecidedBriefError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'PRE_MEETING_BRIEF_ALREADY_DECIDED';
}

type BriefNoticeKind = 'acknowledged' | 'dismissed' | null;

interface BriefActionVariables {
  briefId: string;
  originSlug: string | null;
  scopeKey: string;
  scopeEpoch: number;
  cacheEpoch: number;
}

function PreMeetingBriefList({
  items,
  notice,
  setNotice,
  scopeKey,
  slug,
  normalizedSlug,
  canEdit,
  compact,
}: {
  items: readonly PreMeetingBriefItem[];
  notice: BriefNoticeKind;
  setNotice: (next: BriefNoticeKind, expectedScopeKey: string) => void;
  scopeKey: string;
  slug?: string | undefined;
  normalizedSlug: string | null;
  canEdit: boolean;
  compact: boolean;
}) {
  const t = useTranslations('deals.preMeetingBrief');
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [errorsById, setErrorsById] = useState<ReadonlyMap<string, unknown>>(() => new Map());

  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    if (pendingIds.size > 0) setPendingIds(new Set());
    if (errorsById.size > 0) setErrorsById(new Map());
  }

  const mountedRef = useRef(true);
  const activeScopeKeyRef = useRef(scopeKey);
  const activeSlugRef = useRef(normalizedSlug);
  const scopeEpochRef = useRef(0);
  const busyIdsRef = useRef<Set<string>>(new Set());

  // Org/epoch check for cache invalidation: allows a committed write to invalidate the same org's
  // briefs/Today cache even if the user closed the drawer or navigated to another record in the same
  // org, while strictly blocking cross-org or post-cache-clear invalidation.
  const isSameOrgCache = (vars: BriefActionVariables): boolean => {
    if (vars.cacheEpoch !== getCacheEpoch(queryClient)) return false;
    if (vars.originSlug !== null) {
      const liveOrg = readLiveOrgSlug();
      if (liveOrg !== undefined && liveOrg !== vars.originSlug) return false;
      if (mountedRef.current && activeSlugRef.current !== vars.originSlug) return false;
    }
    return true;
  };

  // Full mount + scope epoch check for local UI state (notice, per-card errors).
  const isSameActiveScope = (vars: BriefActionVariables): boolean =>
    mountedRef.current &&
    vars.scopeEpoch === scopeEpochRef.current &&
    vars.scopeKey === activeScopeKeyRef.current &&
    isSameOrgCache(vars);

  const releaseCardLock = (vars: BriefActionVariables): void => {
    if (vars.scopeEpoch !== scopeEpochRef.current || vars.scopeKey !== activeScopeKeyRef.current) {
      return;
    }
    busyIdsRef.current.delete(vars.briefId);
    if (mountedRef.current) {
      setPendingIds((prev) => {
        if (!prev.has(vars.briefId)) return prev;
        const next = new Set(prev);
        next.delete(vars.briefId);
        return next;
      });
    }
  };

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.preMeetingBriefs.list.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.today.list.key() });
  };

  const baseAcknowledge = orpc.crm.preMeetingBriefs.acknowledge.mutationOptions();
  const baseDismiss = orpc.crm.preMeetingBriefs.dismiss.mutationOptions();

  const acknowledge = useMutation({
    ...(baseAcknowledge.mutationKey ? { mutationKey: baseAcknowledge.mutationKey } : {}),
    mutationFn: async ({ briefId }: BriefActionVariables, context) => {
      if (!baseAcknowledge.mutationFn) {
        throw new Error('Missing acknowledge mutation handler');
      }
      return baseAcknowledge.mutationFn({ briefId }, context);
    },
    onSuccess: (_data, vars) => {
      if (isSameActiveScope(vars)) {
        setErrorsById((prev) => {
          if (!prev.has(vars.briefId)) return prev;
          const next = new Map(prev);
          next.delete(vars.briefId);
          return next;
        });
        setNotice('acknowledged', vars.scopeKey);
      }
      if (isSameOrgCache(vars)) {
        invalidate();
      }
    },
    onError: (err, vars) => {
      if (isSameActiveScope(vars)) {
        setErrorsById((prev) => {
          const next = new Map(prev);
          next.set(vars.briefId, err);
          return next;
        });
      }
      if (isAlreadyDecidedBriefError(err) && isSameOrgCache(vars)) {
        invalidate();
      }
    },
    onSettled: (_data, _err, vars) => {
      releaseCardLock(vars);
    },
  });

  const dismiss = useMutation({
    ...(baseDismiss.mutationKey ? { mutationKey: baseDismiss.mutationKey } : {}),
    mutationFn: async ({ briefId }: BriefActionVariables, context) => {
      if (!baseDismiss.mutationFn) {
        throw new Error('Missing dismiss mutation handler');
      }
      return baseDismiss.mutationFn({ briefId }, context);
    },
    onSuccess: (_data, vars) => {
      if (isSameActiveScope(vars)) {
        setErrorsById((prev) => {
          if (!prev.has(vars.briefId)) return prev;
          const next = new Map(prev);
          next.delete(vars.briefId);
          return next;
        });
        setNotice('dismissed', vars.scopeKey);
      }
      if (isSameOrgCache(vars)) {
        invalidate();
      }
    },
    onError: (err, vars) => {
      if (isSameActiveScope(vars)) {
        setErrorsById((prev) => {
          const next = new Map(prev);
          next.set(vars.briefId, err);
          return next;
        });
      }
      if (isAlreadyDecidedBriefError(err) && isSameOrgCache(vars)) {
        invalidate();
      }
    },
    onSettled: (_data, _err, vars) => {
      releaseCardLock(vars);
    },
  });

  const acknowledgeResetRef = useRef(acknowledge.reset);
  useIsomorphicLayoutEffect(() => {
    acknowledgeResetRef.current = acknowledge.reset;
  }, [acknowledge.reset]);

  const dismissResetRef = useRef(dismiss.reset);
  useIsomorphicLayoutEffect(() => {
    dismissResetRef.current = dismiss.reset;
  }, [dismiss.reset]);

  useIsomorphicLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scopeEpochRef.current += 1;
      busyIdsRef.current.clear();
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    activeSlugRef.current = normalizedSlug;
    if (activeScopeKeyRef.current === scopeKey) return;
    activeScopeKeyRef.current = scopeKey;
    scopeEpochRef.current += 1;
    busyIdsRef.current.clear();
    acknowledgeResetRef.current();
    dismissResetRef.current();
  }, [scopeKey, normalizedSlug]);

  const runCardAction = (kind: 'acknowledge' | 'dismiss', briefId: string) => {
    if (!canEdit) return;
    if (activeScopeKeyRef.current !== scopeKey) return;
    if (normalizedSlug !== null) {
      const liveOrg = readLiveOrgSlug();
      if (liveOrg !== undefined && liveOrg !== normalizedSlug) return;
    }
    if (typeof briefId !== 'string' || briefId.trim() === '') return;
    if (busyIdsRef.current.has(briefId)) return;

    busyIdsRef.current.add(briefId);
    const vars: BriefActionVariables = {
      briefId,
      originSlug: normalizedSlug,
      scopeKey,
      scopeEpoch: scopeEpochRef.current,
      cacheEpoch: getCacheEpoch(queryClient),
    };

    setNotice(null, scopeKey);
    setPendingIds((prev) => {
      if (prev.has(briefId)) return prev;
      const next = new Set(prev);
      next.add(briefId);
      return next;
    });
    setErrorsById((prev) => {
      if (!prev.has(briefId)) return prev;
      const next = new Map(prev);
      next.delete(briefId);
      return next;
    });

    try {
      if (kind === 'acknowledge') {
        acknowledge.mutate(vars);
      } else {
        dismiss.mutate(vars);
      }
    } catch (err) {
      releaseCardLock(vars);
      if (isSameActiveScope(vars)) {
        setErrorsById((prev) => {
          const next = new Map(prev);
          next.set(briefId, err);
          return next;
        });
      }
    }
  };

  const noticeText =
    notice === 'acknowledged'
      ? t('acknowledgedNotice')
      : notice === 'dismissed'
        ? t('dismissedNotice')
        : null;

  return (
    <>
      {noticeText && (
        <p role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="pre-meeting-brief-status">
          {noticeText}
        </p>
      )}
      {items.map((brief) => (
        <PreMeetingBriefCard
          key={brief.id}
          brief={brief}
          slug={slug}
          canEdit={canEdit}
          compact={compact}
          busy={pendingIds.has(brief.id)}
          error={errorsById.get(brief.id)}
          onAcknowledge={(briefId) => runCardAction('acknowledge', briefId)}
          onDismiss={(briefId) => runCardAction('dismiss', briefId)}
        />
      ))}
    </>
  );
}

export function PreMeetingBriefSection({
  slug,
  dealId,
  partyId,
  meetingId,
  bookingId,
  canEdit,
  compact = false,
}: PreMeetingBriefSectionProps) {
  const t = useTranslations('deals.preMeetingBrief');
  const tCommon = useTranslations('common');

  const normalizedSlug = sanitizeRouteSegment(slug);
  const liveOrg = readLiveOrgSlug();
  const orgMatches =
    slug === undefined ? true : normalizedSlug !== null && (liveOrg === undefined || liveOrg === normalizedSlug);
  const trimmedDealId = trimNonEmpty(dealId);
  const trimmedPartyId = trimNonEmpty(partyId);
  const trimmedMeetingId = trimNonEmpty(meetingId);
  const trimmedBookingId = trimNonEmpty(bookingId);

  const scopeKey = JSON.stringify([
    slug ?? '',
    dealId ?? '',
    partyId ?? '',
    meetingId ?? '',
    bookingId ?? '',
    canEdit ? '1' : '0',
  ]);

  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  const [notice, setNotice] = useState<BriefNoticeKind>(null);
  const [retrying, setRetrying] = useState(false);
  const [retainedError, setRetainedError] = useState<unknown>(null);

  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    if (notice !== null) setNotice(null);
    if (retrying) setRetrying(false);
    if (retainedError !== null) setRetainedError(null);
  }

  const mountedRef = useRef(true);
  const activeScopeKeyRef = useRef(scopeKey);
  const scopeEpochRef = useRef(0);
  const retryLockRef = useRef(false);
  const restoreRetryFocusRef = useRef(false);
  const retryButtonRef = useRef<HTMLButtonElement>(null);

  useIsomorphicLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scopeEpochRef.current += 1;
      retryLockRef.current = false;
      restoreRetryFocusRef.current = false;
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (activeScopeKeyRef.current === scopeKey) return;
    activeScopeKeyRef.current = scopeKey;
    scopeEpochRef.current += 1;
    retryLockRef.current = false;
    restoreRetryFocusRef.current = false;
  }, [scopeKey]);

  const setScopedNotice = (next: BriefNoticeKind, expectedScopeKey: string) => {
    if (!mountedRef.current || activeScopeKeyRef.current !== expectedScopeKey) return;
    setNotice(next);
  };

  const input = {
    ...(trimmedDealId ? { dealId: trimmedDealId } : {}),
    ...(trimmedPartyId ? { partyId: trimmedPartyId } : {}),
    ...(trimmedMeetingId ? { meetingId: trimmedMeetingId } : {}),
    ...(trimmedBookingId ? { bookingId: trimmedBookingId } : {}),
    status: 'pending' as const,
    limit: compact ? 5 : 10,
  };

  const listQueryOptions = orpc.crm.preMeetingBriefs.list.queryOptions({ input });
  const query = useQuery({
    ...listQueryOptions,
    queryKey:
      normalizedSlug !== null
        ? [...listQueryOptions.queryKey, { org: normalizedSlug }]
        : listQueryOptions.queryKey,
    enabled: orgMatches,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const isRetryBusy = retrying || query.isFetching;
  const activeQueryError = query.isError ? query.error : retrying ? retainedError : null;
  const hasQueryError = activeQueryError !== null;

  useEffect(() => {
    if (isRetryBusy) return;
    if (query.isError) {
      if (restoreRetryFocusRef.current) {
        restoreRetryFocusRef.current = false;
        retryButtonRef.current?.focus();
      }
    } else {
      restoreRetryFocusRef.current = false;
    }
  }, [isRetryBusy, query.isError]);

  if (!orgMatches) return null;

  const rawItems = Array.isArray(query.data?.items) ? query.data.items : [];
  const items = rawItems.filter(
    (item): item is PreMeetingBriefItem =>
      Boolean(item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim() !== ''),
  );

  if (items.length === 0 && !notice && !hasQueryError) return null;

  const queryErrorText = hasQueryError
    ? sanitizePreMeetingBriefText(errorMessage(activeQueryError)) || tCommon('error')
    : null;

  const handleRetry = () => {
    if (activeScopeKeyRef.current !== scopeKey) return;
    if (retryLockRef.current || query.isFetching) return;
    retryLockRef.current = true;
    restoreRetryFocusRef.current = true;
    const originEpoch = scopeEpochRef.current;
    const originScopeKey = scopeKey;
    setRetainedError(query.error ?? retainedError);
    setRetrying(true);

    const release = () => {
      if (scopeEpochRef.current === originEpoch && activeScopeKeyRef.current === originScopeKey) {
        retryLockRef.current = false;
        if (mountedRef.current) {
          setRetrying(false);
          setRetainedError(null);
        }
      }
    };

    try {
      void Promise.resolve(query.refetch())
        .catch(() => undefined)
        .finally(release);
    } catch {
      release();
    }
  };

  return (
    <section className="space-y-2.5" aria-label={t('sectionLabel')} data-testid="pre-meeting-brief-section">
      {queryErrorText && (
        <div className="space-y-2" data-testid="pre-meeting-brief-error">
          <ErrorText>{queryErrorText}</ErrorText>
          <Button
            ref={retryButtonRef}
            type="button"
            size="sm"
            variant="outline"
            disabled={isRetryBusy}
            aria-busy={isRetryBusy || undefined}
            className="max-md:min-h-11 max-md:min-w-11"
            data-testid="pre-meeting-brief-retry"
            onClick={handleRetry}
          >
            {tCommon('retry')}
          </Button>
        </div>
      )}
      {(items.length > 0 || notice) && (
        <PreMeetingBriefList
          items={items}
          notice={notice}
          setNotice={setScopedNotice}
          scopeKey={scopeKey}
          slug={slug}
          normalizedSlug={normalizedSlug}
          canEdit={canEdit}
          compact={compact}
        />
      )}
    </section>
  );
}
