// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Weekly Digest ("Tóm tắt tuần") sub-tab on MeetingsListScreen (#9700, Refs #4889):
// 7/14/30-day deterministic numbered published decisions & open action items across readable
// meetings (100% usable with AI off), 1-tap share (strictly including Vy recap only when freshly
// generated for the current factsKey), and explicit opt-in metered Vy recap (never auto-run).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  Share,
  Text,
  View,
} from 'react-native';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadWeeklyDigestFacts,
  loadWeeklyDigestStatus,
  runWeeklyDigestRecap,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  buildDigestNumberedLines,
  canIncludeDigestRecapInShare,
  canViewWeeklyDigest,
  clearRevokedMeetingsQueries,
  DIGEST_DAYS,
  digestItemDueDate,
  digestItemOwner,
  digestPageFactsKey,
  formatAskEstimateCost,
  formatWeeklyDigestForShare,
  isDigestRecapStale,
  mapDigestBlockedReasonKey,
  mapDigestErrorCodeKey,
  openActionTaskStatusLabelKey,
  resolveDigestVyAvailability,
  safeMeetingErrorKey,
  type DigestAnswer,
  type DigestDays,
  type DigestFacts,
  type DigestNumberedLine,
  type DigestStatus,
} from './model.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  getRegisteredScorecardOfflineCache,
  type CachedWeeklyExecutiveSnapshot,
  type ScorecardOfflineCache,
} from './scorecard-offline-cache.ts';
import {
  computeWeeklyExecutiveSummary,
  type WeeklyExecutiveSummary,
} from './sme-templates-scorecard-model.ts';
import { copyOrShareQuoteText } from './transcript-search.ts';

export interface WeeklyDigestViewProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  aiEnabled: boolean;
  isReadOnly?: boolean;
  isActiveTab?: boolean;
  sharePort?: SharePort;
  scorecardCache?: ScorecardOfflineCache | null;
  headerContent: ReactNode;
  onOpenMeeting: (meetingId: string) => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  isStaleSession?: true;
  epoch?: number;
  scope?: string;
};

function createStaleSessionError(startEpoch: number, startScope: string): QueryReasonError {
  return Object.assign(new Error('stale-session'), {
    isStaleSession: true as const,
    epoch: startEpoch,
    scope: startScope,
  });
}

/**
 * Identifies internal `stale-session` query aborts thrown on tenant, user, or epoch mismatch
 * so danger banners never flash during sign-out or account switching (#11559).
 */
export function isStaleDigestSessionError(
  error:
    | {
        message?: string;
        reason?: MeetingActionFailureReason;
        isStaleSession?: boolean;
      }
    | null
    | undefined,
): boolean {
  return Boolean(
    error &&
      (error.isStaleSession === true ||
        (error.message === 'stale-session' && error.reason === undefined)),
  );
}

function isRevocationReason(
  reason: MeetingActionFailureReason | undefined,
): reason is 'module-disabled' | 'auth' {
  return reason === 'module-disabled' || reason === 'auth';
}

/**
 * Fail-closed user binding: rejects null, undefined, empty, or whitespace-only user IDs
 * and requires an exact trimmed match against `session.boundUserId()` (#10504, #11559).
 */
export function isDigestBoundUser(
  bound: string | null | undefined,
  userId: string | null | undefined,
): boolean {
  if (typeof bound !== 'string' || typeof userId !== 'string') return false;
  const trimmedBound = bound.trim();
  const trimmedUser = userId.trim();
  return trimmedBound.length > 0 && trimmedUser.length > 0 && trimmedBound === trimmedUser;
}

/**
 * Picks the revocation error (`module-disabled` | `auth`) from either digest query, so a
 * transient facts error (rate limit, offline) never shadows a revoked status read (#10504).
 */
export function pickDigestRevocationError<
  E extends {
    message?: string;
    reason?: MeetingActionFailureReason;
    isStaleSession?: boolean;
  },
>(factsError: E | null | undefined, statusError: E | null | undefined): E | null {
  if (factsError && !isStaleDigestSessionError(factsError) && isRevocationReason(factsError.reason)) {
    return factsError;
  }
  if (
    statusError &&
    !isStaleDigestSessionError(statusError) &&
    isRevocationReason(statusError.reason)
  ) {
    return statusError;
  }
  return null;
}

/**
 * Clamps a retry-after duration to a finite positive integer (rounded up) or `null` when
 * missing, non-finite, zero, or negative (#11559).
 */
export function clampDigestRetryAfterSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  const rounded = Math.ceil(value);
  return Number.isFinite(rounded) && rounded > 0 ? rounded : null;
}

/**
 * Validates `estimate.inputTokens` and `estimate.outputTokens` as finite non-negative numbers
 * and returns their floored finite non-negative integer sum, or `null` if invalid (#11559).
 */
export function safeDigestEstimateTokens(
  estimate: { inputTokens: unknown; outputTokens: unknown } | null | undefined,
): number | null {
  if (!estimate || typeof estimate !== 'object') return null;
  const { inputTokens, outputTokens } = estimate;
  if (
    typeof inputTokens !== 'number' ||
    !Number.isFinite(inputTokens) ||
    inputTokens < 0 ||
    typeof outputTokens !== 'number' ||
    !Number.isFinite(outputTokens) ||
    outputTokens < 0
  ) {
    return null;
  }
  const total = inputTokens + outputTokens;
  if (!Number.isFinite(total) || total < 0) return null;
  const floored = Math.floor(total);
  return Object.is(floored, -0) ? 0 : floored;
}

/**
 * Guards `recapAnswer.dropped` so only finite positive integers render (#11559).
 */
export function safeDigestDroppedCount(dropped: unknown): number {
  if (typeof dropped !== 'number' || !Number.isFinite(dropped) || dropped <= 0) {
    return 0;
  }
  const floored = Math.floor(dropped);
  return Number.isFinite(floored) && floored > 0 ? floored : 0;
}

/**
 * Filters Vy citation fact numbers to unique finite positive integers (`>= 1`) (#11559).
 */
export function sanitizeDigestFactNumbers(facts: unknown): number[] {
  if (!Array.isArray(facts)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const entry of facts) {
    if (
      typeof entry !== 'number' ||
      !Number.isFinite(entry) ||
      !Number.isInteger(entry) ||
      entry <= 0
    ) {
      continue;
    }
    if (seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out;
}

const ISO_YMD_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/;

/**
 * Validates and formats a digest meeting or due date safely, returning `''` for non-string,
 * invalid calendar (e.g. `2026-02-31`), out-of-range, or unparseable inputs (#11559).
 */
export function formatDigestDate(value: unknown, locale: Locale): string {
  const cleaned = sanitizeHermesDisplayLine(value);
  if (cleaned.length === 0) return '';
  const ymd = ISO_YMD_PREFIX_RE.exec(cleaned);
  if (ymd?.[1] && ymd[2] && ymd[3]) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
      return '';
    }
    const check = new Date(Date.UTC(year, month - 1, day));
    if (
      !Number.isFinite(check.getTime()) ||
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() + 1 !== month ||
      check.getUTCDate() !== day
    ) {
      return '';
    }
    if (cleaned.length === 10) {
      return sanitizeHermesDisplayLine(formatDateShort(cleaned, locale));
    }
  }
  const parsed = new Date(cleaned);
  if (!Number.isFinite(parsed.getTime())) return '';
  const parsedYear = parsed.getUTCFullYear();
  if (parsedYear < 1970 || parsedYear > 9999) return '';
  const formatted = sanitizeHermesDisplayLine(formatDateShort(cleaned, locale));
  if (formatted.length === 0 || formatted.toLowerCase() === 'invalid date') return '';
  return formatted;
}

/**
 * Sanitizes multi-line share text line-by-line via Hermes-safe Unicode scrubbing while
 * preserving single blank lines between sections (#11559).
 */
export function sanitizeDigestShareText(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => (line.trim().length === 0 ? '' : sanitizeHermesDisplayLine(line)));
  const collapsed: string[] = [];
  for (const line of lines) {
    if (line === '' && collapsed[collapsed.length - 1] === '') continue;
    collapsed.push(line);
  }
  return collapsed.join('\n').trim();
}

/**
 * Builds Hermes-safe plain-text share content from digest facts and optional Vy recap,
 * enforcing `factsKey` freshness on the raw facts before sanitizing all rendered fields (#11559).
 */
export function buildSanitizedWeeklyDigestShareText(input: {
  facts: DigestFacts | null | undefined;
  recap?: DigestAnswer | null;
  locale: Locale;
}): string | null {
  const { facts, recap, locale } = input;
  if (!facts || facts.empty) return null;

  const includeRecap = canIncludeDigestRecapInShare(recap, facts);
  const safeDays: DigestDays =
    facts.days === 7 || facts.days === 14 || facts.days === 30 ? facts.days : 7;
  const sanitizedFacts: DigestFacts = {
    ...facts,
    days: safeDays,
    meetings: Array.isArray(facts.meetings)
      ? facts.meetings.map((meeting) => {
          const cleanStartedAt = sanitizeHermesDisplayLine(meeting.startedAt);
          return {
            ...meeting,
            title: sanitizeHermesDisplayLine(meeting.title),
            startedAt: formatDigestDate(cleanStartedAt, 'en') ? cleanStartedAt : '',
            decisions: Array.isArray(meeting.decisions)
              ? meeting.decisions.map((decision) => sanitizeHermesDisplayLine(decision))
              : [],
            items: Array.isArray(meeting.items)
              ? meeting.items.map((item) => {
                  const cleanDue =
                    typeof item.due === 'string' ? sanitizeHermesDisplayLine(item.due) : '';
                  const safeDue =
                    cleanDue && formatDigestDate(cleanDue, 'en') ? cleanDue : null;
                  const cleanWhenDate =
                    typeof item.whenDate === 'string'
                      ? sanitizeHermesDisplayLine(item.whenDate)
                      : '';
                  const safeWhenDate =
                    cleanWhenDate && formatDigestDate(cleanWhenDate, 'en')
                      ? cleanWhenDate
                      : null;
                  return {
                    ...item,
                    title: sanitizeHermesDisplayLine(item.title),
                    who: sanitizeHermesDisplayLine(item.who),
                    assigneeSeat:
                      typeof item.assigneeSeat === 'string'
                        ? sanitizeHermesDisplayLine(item.assigneeSeat)
                        : null,
                    due: safeDue,
                    whenDate: safeWhenDate,
                  };
                })
              : [],
          };
        })
      : [],
  };

  let sanitizedRecap: DigestAnswer | null = null;
  if (includeRecap && recap) {
    const cleanSentences = recap.sentences
      .map((sentence) => ({
        text: sanitizeHermesDisplayLine(sentence.text),
        facts: sanitizeDigestFactNumbers(sentence.facts),
      }))
      .filter((sentence) => sentence.text.length > 0);
    if (cleanSentences.length > 0) {
      const sanitizedLines = buildDigestNumberedLines(sanitizedFacts);
      sanitizedRecap = {
        ...recap,
        sentences: cleanSentences,
        lines: sanitizedLines.length,
        factsKey: digestPageFactsKey(sanitizedFacts),
      };
    }
  }

  const formatted = formatWeeklyDigestForShare({
    facts: sanitizedFacts,
    recap: sanitizedRecap,
    locale,
  });
  if (!formatted) return null;
  const withoutEmptyCites = formatted
    .replace(/ \[(?:Căn cứ|Based on): \]/g, '')
    .replace(/ \[(?:Căn cứ|Based on):\]/g, '');
  const sanitized = sanitizeDigestShareText(withoutEmptyCites);
  return sanitized.length > 0 ? sanitized : null;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function cancelDigestQueries(
  targetQc: ReturnType<typeof useQueryClient>,
  scope: { serverUrl: string; orgSlug: string; userId?: string },
): void {
  if (typeof targetQc.cancelQueries !== 'function') return;
  const digestKey =
    scope.userId !== undefined
      ? (['meetings', 'digest', scope.serverUrl, scope.orgSlug, scope.userId] as const)
      : (['meetings', 'digest', scope.serverUrl, scope.orgSlug] as const);
  const statusKey =
    scope.userId !== undefined
      ? (['meetings', 'digest-status', scope.serverUrl, scope.orgSlug, scope.userId] as const)
      : (['meetings', 'digest-status', scope.serverUrl, scope.orgSlug] as const);
  try {
    void Promise.resolve(targetQc.cancelQueries({ queryKey: digestKey })).catch(() => undefined);
  } catch {
    // Never block teardown or revocation on query cancel failures.
  }
  try {
    void Promise.resolve(targetQc.cancelQueries({ queryKey: statusKey })).catch(() => undefined);
  } catch {
    // Never block teardown or revocation on query cancel failures.
  }
}

function purgeDigestQueries(
  targetQc: ReturnType<typeof useQueryClient>,
  scope: { serverUrl: string; orgSlug: string; userId?: string },
): void {
  cancelDigestQueries(targetQc, scope);
  if (typeof targetQc.removeQueries !== 'function') return;
  const digestKey =
    scope.userId !== undefined
      ? (['meetings', 'digest', scope.serverUrl, scope.orgSlug, scope.userId] as const)
      : (['meetings', 'digest', scope.serverUrl, scope.orgSlug] as const);
  const statusKey =
    scope.userId !== undefined
      ? (['meetings', 'digest-status', scope.serverUrl, scope.orgSlug, scope.userId] as const)
      : (['meetings', 'digest-status', scope.serverUrl, scope.orgSlug] as const);
  try {
    targetQc.removeQueries({ queryKey: digestKey });
  } catch {
    // Never block teardown or revocation on query remove failures.
  }
  try {
    targetQc.removeQueries({ queryKey: statusKey });
  } catch {
    // Never block teardown or revocation on query remove failures.
  }
}

interface GroupedDigestMeeting {
  meetingId: string;
  title: string;
  date: string;
  lines: DigestNumberedLine[];
}

export function WeeklyDigestView(props: WeeklyDigestViewProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    aiEnabled,
    isReadOnly = false,
    isActiveTab = true,
    sharePort,
    headerContent,
    onOpenMeeting,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const activeSharePort = useMemo<SharePort>(
    () =>
      sharePort ??
      createSharePort({
        openShareSheet: (content) => {
          const cleanTitle = content.title ? sanitizeHermesDisplayLine(content.title) : '';
          return Share.share({
            message: sanitizeDigestShareText(content.message),
            ...(cleanTitle ? { title: cleanTitle } : {}),
          });
        },
      }),
    [sharePort],
  );

  const trimmedServerUrl = serverUrl.trim();
  const trimmedOrgSlug = orgSlug.trim();
  const normalizedUserId = typeof userId === 'string' ? userId.trim() : '';
  const hasBoundUser = normalizedUserId.length > 0;
  const canView = canViewWeeklyDigest({ role });

  const [days, setDays] = useState<DigestDays>(7);
  const [recapBusy, setRecapBusy] = useState(false);
  const [recapAnswer, setRecapAnswer] = useState<DigestAnswer | null>(null);
  const [recapError, setRecapError] = useState<string | null>(null);
  const [sharingDigest, setSharingDigest] = useState(false);
  const [shareFeedback, setShareFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);
  const [cachedWeeklySummary, setCachedWeeklySummary] =
    useState<CachedWeeklyExecutiveSnapshot | null>(null);
  const [sharingExecutive, setSharingExecutive] = useState(false);
  const [executiveShareFeedback, setExecutiveShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);
  const [factsRetrying, setFactsRetrying] = useState(false);
  const [statusRetrying, setStatusRetrying] = useState(false);
  // Session state is not reactive: re-render on every session change so `sessionBound` (and the
  // query `enabled` flags) follow a user binding that lands after the first render.
  const [sessionTick, setSessionTick] = useState(0);

  const currentScope = `${serverUrl}\u001f${orgSlug}\u001f${normalizedUserId}`;
  const mountedRef = useRef(true);
  const scopeRef = useRef(currentScope);
  const observedEpochRef = useRef(meetingsCache.epoch());
  const qcRef = useRef(qc);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onOpenMeetingRef = useRef(onOpenMeeting);
  const latestScopeRef = useRef({
    serverUrl,
    orgSlug,
    userId: normalizedUserId,
  });
  const prevScopeRef = useRef({
    scope: currentScope,
    serverUrl,
    orgSlug,
    userId: normalizedUserId,
  });
  const recapSeqRef = useRef(0);
  const shareSeqRef = useRef(0);
  const execShareSeqRef = useRef(0);
  const execCacheLoadSeqRef = useRef(0);
  const factsRetrySeqRef = useRef(0);
  const statusRetrySeqRef = useRef(0);
  const openTapEpochRef = useRef(0);
  const revokedErrRef = useRef<Error | null>(null);
  // Synchronous single-flight locks: React state updates land only on the next render, so two
  // taps in the same frame would otherwise both pass a busy check.
  const recapInFlightRef = useRef(false);
  const shareInFlightRef = useRef(false);
  const execShareInFlightRef = useRef(false);
  const factsRetryInFlightRef = useRef(false);
  const statusRetryInFlightRef = useRef(false);
  const openMeetingTapLockedRef = useRef(false);

  function resetVyRecapState(updateState = true) {
    recapSeqRef.current += 1;
    recapInFlightRef.current = false;
    if (updateState && mountedRef.current) {
      setRecapBusy(false);
      setRecapAnswer(null);
      setRecapError(null);
    }
  }

  function resetShareState(updateState = true) {
    shareSeqRef.current += 1;
    shareInFlightRef.current = false;
    execShareSeqRef.current += 1;
    execShareInFlightRef.current = false;
    if (updateState && mountedRef.current) {
      setSharingDigest(false);
      setShareFeedback(null);
      setSharingExecutive(false);
      setExecutiveShareFeedback(null);
    }
  }

  function resetRetryAndTapLocks(updateState = true) {
    factsRetrySeqRef.current += 1;
    statusRetrySeqRef.current += 1;
    openTapEpochRef.current += 1;
    factsRetryInFlightRef.current = false;
    statusRetryInFlightRef.current = false;
    openMeetingTapLockedRef.current = false;
    if (updateState && mountedRef.current) {
      setFactsRetrying(false);
      setStatusRetrying(false);
    }
  }

  function resetAllTransientState(updateState = true, preserveOfflineSummary = false) {
    revokedErrRef.current = null;
    if (!preserveOfflineSummary) {
      execCacheLoadSeqRef.current += 1;
    }
    resetVyRecapState(updateState);
    resetShareState(updateState);
    resetRetryAndTapLocks(updateState);
    if (!preserveOfflineSummary && updateState && mountedRef.current) {
      setCachedWeeklySummary(null);
    }
  }

  function isSessionMatchingTenantAllowReadOnly(): boolean {
    const cur = session.state();
    return (
      cur.status === 'active' &&
      trimmedServerUrl.length > 0 &&
      trimmedOrgSlug.length > 0 &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isDigestBoundUser(session.boundUserId(), userId)
    );
  }

  function isActiveBoundSession(): boolean {
    const cur = session.state();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      trimmedServerUrl.length > 0 &&
      trimmedOrgSlug.length > 0 &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isDigestBoundUser(session.boundUserId(), userId)
    );
  }

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    return meetingsCache.epoch() === startEpoch && isActiveBoundSession();
  }

  function isSameTenantMountedEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  useEffect(() => {
    qcRef.current = qc;
    onScopeRevokedRef.current = onScopeRevoked;
    onOpenMeetingRef.current = onOpenMeeting;
    latestScopeRef.current = { serverUrl, orgSlug, userId: normalizedUserId };
  }, [qc, onScopeRevoked, onOpenMeeting, serverUrl, orgSlug, normalizedUserId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resetAllTransientState(false);
      purgeDigestQueries(qcRef.current, latestScopeRef.current);
    };
  }, []);

  useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev.scope !== currentScope) {
      purgeDigestQueries(qcRef.current, {
        serverUrl: prev.serverUrl,
        orgSlug: prev.orgSlug,
        userId: prev.userId,
      });
      prevScopeRef.current = {
        scope: currentScope,
        serverUrl,
        orgSlug,
        userId: normalizedUserId,
      };
    }
    scopeRef.current = currentScope;
    observedEpochRef.current = meetingsCache.epoch();
    setDays(7);
    resetAllTransientState(true);
  }, [currentScope]);

  const liveEpoch = meetingsCache.epoch();
  useEffect(() => {
    if (liveEpoch !== observedEpochRef.current) {
      observedEpochRef.current = liveEpoch;
      resetAllTransientState(true);
      purgeDigestQueries(qcRef.current, latestScopeRef.current);
    }
  }, [liveEpoch]);

  useEffect(() => {
    if (!canView || !hasBoundUser) {
      resetAllTransientState(true);
      purgeDigestQueries(qcRef.current, latestScopeRef.current);
    }
  }, [canView, hasBoundUser]);

  useEffect(() => {
    return session.subscribe(() => {
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpochRef.current;
      if (epochChanged) {
        observedEpochRef.current = curEpoch;
      }
      const stillValid = !epochChanged && isActiveBoundSession();
      const sameTenantAllowReadOnly = !epochChanged && isSessionMatchingTenantAllowReadOnly();
      if (!stillValid) {
        purgeDigestQueries(qcRef.current, {
          serverUrl,
          orgSlug,
          userId: normalizedUserId,
        });
        resetAllTransientState(mountedRef.current, sameTenantAllowReadOnly);
      }
      if (mountedRef.current) {
        setSessionTick((n) => n + 1);
      }
    });
  }, [serverUrl, orgSlug, normalizedUserId]);

  // Clear ephemeral Vy recap whenever the selected window changes.
  useEffect(() => {
    resetVyRecapState();
    setShareFeedback(null);
  }, [days]);

  // AI switched off: drop any Vy recap so Share can never carry it.
  useEffect(() => {
    if (!aiEnabled) {
      resetVyRecapState();
      setShareFeedback(null);
    }
  }, [aiEnabled]);

  // Online reads need a signed-in non-blank user bound to this active session; fail closed otherwise.
  const sessionBound = hasBoundUser && isActiveBoundSession();

  const factsQueryKey = useMemo(
    () => ['meetings', 'digest', serverUrl, orgSlug, normalizedUserId, days] as const,
    [serverUrl, orgSlug, normalizedUserId, days],
  );

  // `meetings.digest.facts` is an audited sensitive read; keep refetchOnWindowFocus disabled.
  const factsQuery = useQuery<DigestFacts, QueryReasonError>({
    queryKey: factsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const startScope = currentScope;
      if (signal.aborted || !isSameTenantMountedEpoch(startScope, startEpoch)) {
        throw createStaleSessionError(startEpoch, startScope);
      }
      const outcome = await loadWeeklyDigestFacts(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (!signal.aborted && isSameTenantMountedEpoch(startScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        { role, days },
      );

      if (signal.aborted || !isSameTenantMountedEpoch(startScope, startEpoch)) {
        throw createStaleSessionError(startEpoch, startScope);
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
          scope: startScope,
        });
      }

      return outcome.value;
    },
    enabled: canView && sessionBound && !isReadOnly && isActiveTab,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const facts = factsQuery.data ?? null;
  const statusQueryKey = useMemo(
    () =>
      [
        'meetings',
        'digest-status',
        serverUrl,
        orgSlug,
        normalizedUserId,
        aiEnabled ? 'ai1' : 'ai0',
      ] as const,
    [serverUrl, orgSlug, normalizedUserId, aiEnabled],
  );

  const statusQuery = useQuery<DigestStatus, QueryReasonError>({
    queryKey: statusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const startScope = currentScope;
      if (signal.aborted || !isSameTenantMountedEpoch(startScope, startEpoch)) {
        throw createStaleSessionError(startEpoch, startScope);
      }
      const outcome = await loadWeeklyDigestStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (!signal.aborted && isSameTenantMountedEpoch(startScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        { role, aiEnabled },
      );

      if (signal.aborted || !isSameTenantMountedEpoch(startScope, startEpoch)) {
        throw createStaleSessionError(startEpoch, startScope);
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
          scope: startScope,
        });
      }

      return outcome.value;
    },
    enabled:
      canView &&
      sessionBound &&
      !isReadOnly &&
      isActiveTab &&
      aiEnabled &&
      Boolean(facts && !facts.empty),
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    // Inspect both queries: a non-revocation facts error must not hide a revoked status read.
    const revoked = pickDigestRevocationError(factsQuery.error, statusQuery.error);
    if (revoked && isRevocationReason(revoked.reason)) {
      if (revoked.scope && revoked.scope !== scopeRef.current) {
        return;
      }
      const errEpoch = typeof revoked.epoch === 'number' ? revoked.epoch : meetingsCache.epoch();
      if (!isSameTenantMountedEpoch(currentScope, errEpoch)) {
        return;
      }
      if (revokedErrRef.current !== revoked) {
        revokedErrRef.current = revoked;
        resetVyRecapState();
        resetShareState();
        resetRetryAndTapLocks();
        void Promise.resolve(
          meetingsCache.clearScope({
            serverUrl,
            orgSlug,
            userId: normalizedUserId || null,
          }),
        ).catch(() => undefined);
        // Sync observed epoch after clearScope (which bumps meetingsCache.epoch() synchronously)
        // so a subsequent re-render does not purge the preserved error query or clear revokedErrRef.
        observedEpochRef.current = meetingsCache.epoch();
        cancelDigestQueries(qcRef.current, { serverUrl, orgSlug });
        clearRevokedMeetingsQueries(qcRef.current, {
          serverUrl,
          orgSlug,
          preserveQueryKey: revoked === factsQuery.error ? factsQueryKey : statusQueryKey,
        });
        onScopeRevokedRef.current?.(revoked.reason);
      }
    } else if (!factsQuery.error && !statusQuery.error) {
      revokedErrRef.current = null;
    }
  }, [
    factsQuery.error,
    statusQuery.error,
    serverUrl,
    orgSlug,
    normalizedUserId,
    currentScope,
    factsQueryKey,
    statusQueryKey,
  ]);

  const activeScorecardCache =
    props.scorecardCache !== undefined
      ? props.scorecardCache
      : getRegisteredScorecardOfflineCache();

  const executiveSummary = useMemo<WeeklyExecutiveSummary | null>(
    () => computeWeeklyExecutiveSummary({ facts, locale }),
    [facts, locale],
  );

  const numberedLines = useMemo(() => buildDigestNumberedLines(facts), [facts]);
  const groupedMeetings = useMemo<GroupedDigestMeeting[]>(() => {
    const map = new Map<string, GroupedDigestMeeting>();
    for (const line of numberedLines) {
      const existing = map.get(line.meetingId);
      if (existing) {
        existing.lines.push(line);
      } else {
        map.set(line.meetingId, {
          meetingId: line.meetingId,
          title: sanitizeHermesDisplayLine(line.meeting),
          date: line.date,
          lines: [line],
        });
      }
    }
    return [...map.values()];
  }, [numberedLines]);

  const digestStatus = aiEnabled ? (statusQuery.data ?? null) : null;
  const vyAvailability = resolveDigestVyAvailability({
    aiEnabled,
    isReadOnly,
    status: digestStatus,
  });
  const estimateCostText =
    vyAvailability.canSubmit
      ? formatAskEstimateCost(digestStatus?.estimate?.cost ?? null, locale)
      : null;
  const estimateTokens = vyAvailability.canSubmit
    ? safeDigestEstimateTokens(digestStatus?.estimate)
    : null;

  const recapIsStale = useMemo(
    () => isDigestRecapStale(recapAnswer, facts),
    [recapAnswer, facts],
  );

  const factsError = factsQuery.isError ? factsQuery.error : null;
  const factsIsStaleSession = isStaleDigestSessionError(factsError);
  const showFactsError = factsQuery.isError && !factsIsStaleSession;
  const factsErrorReason = showFactsError ? (factsError?.reason ?? null) : null;
  const factsRetryAfter = clampDigestRetryAfterSeconds(factsError?.retryAfterSeconds);

  const statusError = statusQuery.isError ? statusQuery.error : null;
  const statusIsStaleSession = isStaleDigestSessionError(statusError);
  const showStatusError = statusQuery.isError && !statusIsStaleSession;
  const statusErrorReason = showStatusError ? (statusError?.reason ?? null) : null;
  const statusRetryAfter = clampDigestRetryAfterSeconds(statusError?.retryAfterSeconds);

  const effectiveOffline = isReadOnly || factsErrorReason === 'offline';
  const canRetryOffline = !isReadOnly && factsErrorReason === 'offline';
  const factsRetryBusy = factsRetrying || factsQuery.isFetching;
  const statusRetryBusy = statusRetrying || statusQuery.isFetching;

  useEffect(() => {
    if (
      !canView ||
      !hasBoundUser ||
      !activeScorecardCache ||
      effectiveOffline ||
      !sessionBound ||
      factsQuery.isPending ||
      factsQuery.isError ||
      !facts
    ) {
      return;
    }
    const startScope = currentScope;
    const startEpoch = meetingsCache.epoch();
    const expectedCacheEpoch = activeScorecardCache.epoch();
    if (!executiveSummary) {
      setCachedWeeklySummary(null);
      void activeScorecardCache
        .clearWeeklySummary({
          serverUrl,
          orgSlug,
          userId: normalizedUserId,
          expectedEpoch: expectedCacheEpoch,
          isSessionStillActive: () => isSameTenantMountedEpoch(startScope, startEpoch),
        })
        .catch(() => undefined);
      return;
    }
    void activeScorecardCache
      .saveWeeklySummary({
        serverUrl,
        orgSlug,
        userId: normalizedUserId,
        savedAt: Date.now(),
        summary: executiveSummary,
        expectedEpoch: expectedCacheEpoch,
        isSessionStillActive: () => isSameTenantMountedEpoch(startScope, startEpoch),
      })
      .catch(() => undefined);
  }, [
    canView,
    hasBoundUser,
    activeScorecardCache,
    effectiveOffline,
    facts,
    factsQuery.isPending,
    factsQuery.isError,
    executiveSummary,
    sessionBound,
    currentScope,
    serverUrl,
    orgSlug,
    normalizedUserId,
  ]);

  useEffect(() => {
    if (
      !canView ||
      !hasBoundUser ||
      !activeScorecardCache ||
      !effectiveOffline ||
      !isSessionMatchingTenantAllowReadOnly()
    ) {
      return;
    }
    const startScope = currentScope;
    const startEpoch = meetingsCache.epoch();
    const seq = ++execCacheLoadSeqRef.current;
    void activeScorecardCache
      .loadWeeklySummary(serverUrl, orgSlug, normalizedUserId)
      .then((snap) => {
        if (
          !mountedRef.current ||
          scopeRef.current !== startScope ||
          execCacheLoadSeqRef.current !== seq ||
          meetingsCache.epoch() !== startEpoch ||
          !isSessionMatchingTenantAllowReadOnly()
        ) {
          return;
        }
        setCachedWeeklySummary(snap);
      })
      .catch(() => undefined);
  }, [
    canView,
    hasBoundUser,
    activeScorecardCache,
    effectiveOffline,
    currentScope,
    serverUrl,
    orgSlug,
    normalizedUserId,
    sessionTick,
  ]);

  function handleOpenMeeting(rawMeetingId: string): void {
    if (
      !mountedRef.current ||
      !canView ||
      !hasBoundUser ||
      openMeetingTapLockedRef.current ||
      !isSameTenantMountedEpoch(currentScope, observedEpochRef.current)
    ) {
      return;
    }
    const safeMeetingId = sanitizeHermesDisplayLine(rawMeetingId);
    if (safeMeetingId.length === 0) return;

    const tapEpoch = openTapEpochRef.current;
    openMeetingTapLockedRef.current = true;
    let releasedByPromise = false;
    try {
      const result: unknown = onOpenMeetingRef.current(safeMeetingId);
      if (isPromiseLike(result)) {
        releasedByPromise = true;
        void Promise.resolve(result).then(
          () => {
            if (openTapEpochRef.current === tapEpoch) {
              openMeetingTapLockedRef.current = false;
            }
          },
          () => {
            if (openTapEpochRef.current === tapEpoch) {
              openMeetingTapLockedRef.current = false;
            }
          },
        );
      }
    } finally {
      if (!releasedByPromise) {
        queueMicrotask(() => {
          if (openTapEpochRef.current === tapEpoch) {
            openMeetingTapLockedRef.current = false;
          }
        });
      }
    }
  }

  async function handleRetryFacts() {
    if (
      !mountedRef.current ||
      !canView ||
      isReadOnly ||
      !hasBoundUser ||
      factsRetryInFlightRef.current ||
      factsRetrying ||
      factsQuery.isFetching
    ) {
      return;
    }
    const startEpoch = observedEpochRef.current;
    const activeScope = currentScope;
    if (!isSameTenantMountedEpoch(activeScope, startEpoch)) {
      return;
    }
    const seq = ++factsRetrySeqRef.current;
    factsRetryInFlightRef.current = true;
    setFactsRetrying(true);
    setShareFeedback(null);
    try {
      await factsQuery.refetch();
    } catch {
      // Query error state remains surfaced by factsQuery.
    } finally {
      if (factsRetrySeqRef.current === seq) {
        factsRetryInFlightRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setFactsRetrying(false);
        }
      }
    }
  }

  async function handleRetryStatus() {
    if (
      !mountedRef.current ||
      !canView ||
      isReadOnly ||
      !aiEnabled ||
      !hasBoundUser ||
      statusRetryInFlightRef.current ||
      statusRetrying ||
      statusQuery.isFetching
    ) {
      return;
    }
    const startEpoch = observedEpochRef.current;
    const activeScope = currentScope;
    if (!isSameTenantMountedEpoch(activeScope, startEpoch)) {
      return;
    }
    const seq = ++statusRetrySeqRef.current;
    statusRetryInFlightRef.current = true;
    setStatusRetrying(true);
    try {
      await statusQuery.refetch();
    } catch {
      // Query error state remains surfaced by statusQuery.
    } finally {
      if (statusRetrySeqRef.current === seq) {
        statusRetryInFlightRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setStatusRetrying(false);
        }
      }
    }
  }

  async function handleRunVyRecap() {
    if (
      !mountedRef.current ||
      !canView ||
      !hasBoundUser ||
      effectiveOffline ||
      !aiEnabled ||
      !vyAvailability.canSubmit ||
      recapInFlightRef.current ||
      recapBusy ||
      !facts ||
      facts.empty
    ) {
      return;
    }

    const startEpoch = observedEpochRef.current;
    const activeScope = currentScope;
    if (!isSameTenantMountedEpoch(activeScope, startEpoch)) return;
    recapInFlightRef.current = true;
    const seq = ++recapSeqRef.current;
    setRecapBusy(true);
    setRecapError(null);
    setShareFeedback(null);

    try {
      const outcome = await runWeeklyDigestRecap(
        {
          client,
          isOffline: effectiveOffline,
          onKernelError: (err) => {
            if (isSameTenantMountedEpoch(activeScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        { role, days, aiEnabled },
      );

      if (!isSameTenantSessionEpoch(startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          if (isSameTenantMountedEpoch(activeScope, startEpoch)) {
            resetVyRecapState();
            resetShareState();
            resetRetryAndTapLocks();
          }
          void Promise.resolve(
            meetingsCache.clearScope({
              serverUrl,
              orgSlug,
              userId: normalizedUserId || null,
            }),
          ).catch(() => undefined);
          observedEpochRef.current = meetingsCache.epoch();
          cancelDigestQueries(qcRef.current, { serverUrl, orgSlug });
          clearRevokedMeetingsQueries(qcRef.current, { serverUrl, orgSlug });
          onScopeRevokedRef.current?.(outcome.reason);
          return;
        }
        if (isSameTenantMountedEpoch(activeScope, startEpoch) && recapSeqRef.current === seq) {
          const clampedRetryAfter = clampDigestRetryAfterSeconds(outcome.retryAfterSeconds);
          if (outcome.reason === 'digest-busy' && clampedRetryAfter !== null) {
            setRecapError(
              t('meetings.digest.error.busyWait', { seconds: String(clampedRetryAfter) }),
            );
          } else if (outcome.reason === 'rate-limited' && clampedRetryAfter !== null) {
            setRecapError(
              t('meetings.detail.error.rateLimitedWait', {
                seconds: String(clampedRetryAfter),
              }),
            );
          } else {
            setRecapError(t(safeMeetingErrorKey(outcome.reason)));
          }
          if (
            outcome.reason === 'digest-off' ||
            outcome.reason === 'ai-budget' ||
            outcome.reason === 'ai-stopped' ||
            outcome.reason === 'vy-not-allowed'
          ) {
            void statusQuery.refetch().catch(() => undefined);
          }
        }
        return;
      }

      if (isSameTenantMountedEpoch(activeScope, startEpoch) && recapSeqRef.current === seq) {
        if (
          outcome.value.state === 'failed' &&
          (outcome.value.errorCode === 'AI_BUDGET_EXHAUSTED' ||
            outcome.value.errorCode === 'AI_STOPPED')
        ) {
          void statusQuery.refetch().catch(() => undefined);
        }
        setRecapAnswer(outcome.value);
      }
    } finally {
      if (recapSeqRef.current === seq) {
        recapInFlightRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setRecapBusy(false);
        }
      }
    }
  }

  async function handleShareDigest() {
    if (
      !mountedRef.current ||
      !hasBoundUser ||
      shareInFlightRef.current ||
      sharingDigest ||
      !facts ||
      facts.empty ||
      numberedLines.length === 0
    ) {
      return;
    }

    const startEpoch = observedEpochRef.current;
    const activeScope = currentScope;
    if (!isSameTenantMountedEpoch(activeScope, startEpoch)) {
      return;
    }

    const text = buildSanitizedWeeklyDigestShareText({
      facts,
      // Vy recap is shared only while AI is on; the deterministic digest never depends on it.
      recap: aiEnabled ? recapAnswer : null,
      locale,
    });
    if (!text) return;

    shareInFlightRef.current = true;
    const seq = ++shareSeqRef.current;
    setSharingDigest(true);
    setShareFeedback(null);

    try {
      const outcome = await copyOrShareQuoteText(
        text,
        activeSharePort,
        sanitizeHermesDisplayLine(t('meetings.digest.shareTitle')),
      );
      if (!isSameTenantMountedEpoch(activeScope, startEpoch) || shareSeqRef.current !== seq) {
        return;
      }
      if (outcome === 'copied') {
        setShareFeedback({ tone: 'info', text: t('meetings.digest.shareCopied') });
      } else if (outcome === 'shared') {
        setShareFeedback({ tone: 'info', text: t('meetings.digest.shareShared') });
      } else if (outcome === 'unavailable') {
        setShareFeedback({ tone: 'danger', text: t('meetings.digest.shareUnavailable') });
      }
    } finally {
      if (shareSeqRef.current === seq) {
        shareInFlightRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setSharingDigest(false);
        }
      }
    }
  }

  async function handleShareExecutiveSummary(rawShareText: string) {
    if (
      !mountedRef.current ||
      !canView ||
      !hasBoundUser ||
      execShareInFlightRef.current ||
      sharingExecutive ||
      !isSessionMatchingTenantAllowReadOnly()
    ) {
      return;
    }
    const cleanText = sanitizeDigestShareText(rawShareText);
    if (!cleanText) return;

    const startEpoch = observedEpochRef.current;
    const activeScope = currentScope;
    if (meetingsCache.epoch() !== startEpoch || scopeRef.current !== activeScope) {
      return;
    }

    execShareInFlightRef.current = true;
    const seq = ++execShareSeqRef.current;
    setSharingExecutive(true);
    setExecutiveShareFeedback(null);

    try {
      const outcome = await copyOrShareQuoteText(
        cleanText,
        activeSharePort,
        sanitizeHermesDisplayLine(
          locale === 'en'
            ? '60-Second Executive Meetings Summary'
            : 'Tóm tắt điều hành cuộc họp 60 giây',
        ),
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        meetingsCache.epoch() !== startEpoch ||
        !isSessionMatchingTenantAllowReadOnly() ||
        execShareSeqRef.current !== seq
      ) {
        return;
      }
      if (outcome === 'copied') {
        setExecutiveShareFeedback({
          tone: 'info',
          text:
            locale === 'en'
              ? 'Copied 60-second scrubbed summary.'
              : 'Đã sao chép bản tóm tắt 60 giây (đã ẩn dữ liệu nhạy cảm).',
        });
      } else if (outcome === 'shared') {
        setExecutiveShareFeedback({
          tone: 'info',
          text:
            locale === 'en'
              ? 'Shared 60-second scrubbed summary.'
              : 'Đã chia sẻ bản tóm tắt 60 giây (đã ẩn dữ liệu nhạy cảm).',
        });
      } else if (outcome === 'unavailable') {
        setExecutiveShareFeedback({
          tone: 'danger',
          text: t('meetings.digest.shareUnavailable'),
        });
      }
    } finally {
      if (execShareSeqRef.current === seq) {
        execShareInFlightRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setSharingExecutive(false);
        }
      }
    }
  }

  function renderExecutiveSummaryCard(
    summary: WeeklyExecutiveSummary | CachedWeeklyExecutiveSnapshot,
    offlineSavedAt: number | null,
  ) {
    const isEn = locale === 'en';
    const offlineTimestampText =
      offlineSavedAt !== null && Number.isFinite(offlineSavedAt)
        ? sanitizeHermesDisplayLine(formatDateTimeShort(new Date(offlineSavedAt).toISOString(), locale))
        : '';

    return (
      <View
        testID={offlineSavedAt !== null ? 'weekly-executive-summary-offline' : 'weekly-executive-summary-online'}
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
        ]}
      >
        <View style={styles.row}>
          <SectionHeading>
            {isEn ? '60-Second Owner Summary' : 'Tóm tắt điều hành 60 giây'}
          </SectionHeading>
          <View style={styles.actionsRow}>
            <Badge
              label={isEn ? `${summary.days}d` : `${summary.days} ngày`}
              tone="info"
            />
            {summary.isPartial ? (
              <Badge
                label={isEn ? 'Partial' : 'Chưa đầy đủ'}
                tone="warn"
              />
            ) : null}
            {offlineSavedAt !== null ? (
              <Badge
                label={
                  offlineTimestampText
                    ? isEn
                      ? `Offline · ${offlineTimestampText}`
                      : `Ngoại tuyến · ${offlineTimestampText}`
                    : isEn
                      ? 'Offline snapshot'
                      : 'Bản lưu ngoại tuyến'
                }
                tone="warn"
              />
            ) : null}
          </View>
        </View>

        <View style={styles.actionsRow}>
          <View
            style={{
              minWidth: 96,
              padding: 10,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: palette.border,
              backgroundColor: palette.background,
            }}
          >
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {String(summary.meetingsCount)}
            </Text>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {isEn ? 'Meetings w/ outcomes' : 'Cuộc họp có quyết định/việc mở'}
            </Text>
          </View>
          <View
            style={{
              minWidth: 96,
              padding: 10,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: palette.border,
              backgroundColor: palette.background,
            }}
          >
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {summary.isPartial && summary.publishedDecisionsCount >= 30
                ? `${summary.publishedDecisionsCount}+`
                : String(summary.publishedDecisionsCount)}
            </Text>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {isEn ? 'Decisions' : 'Quyết định'}
            </Text>
          </View>
          <View
            style={{
              minWidth: 96,
              padding: 10,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: palette.border,
              backgroundColor: palette.background,
            }}
          >
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {summary.isPartial && summary.openItemsCount >= 30
                ? `${summary.openItemsCount}+`
                : String(summary.openItemsCount)}
            </Text>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {isEn ? 'Open items' : 'Việc còn mở'}
            </Text>
          </View>
          <View
            style={{
              minWidth: 96,
              padding: 10,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: palette.border,
              backgroundColor: palette.background,
            }}
          >
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {String(summary.overdueItemsCount)}
            </Text>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {isEn ? 'Overdue' : 'Quá hạn'}
            </Text>
          </View>
          <View
            style={{
              minWidth: 96,
              padding: 10,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: palette.border,
              backgroundColor: palette.background,
            }}
          >
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {String(summary.unassignedItemsCount)}
            </Text>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {isEn ? 'Unassigned' : 'Chưa giao'}
            </Text>
          </View>
        </View>

        {summary.isPartial ? (
          <Text style={[styles.meta, { color: palette.muted }]}>
            {isEn
              ? 'Partial summary: server caps at latest 30 decisions and 30 open items; actual totals may be higher.'
              : 'Số liệu chưa đầy đủ: máy chủ giới hạn 30 quyết định và 30 việc mở gần nhất; tổng thực tế có thể cao hơn.'}
          </Text>
        ) : null}

        {summary.topMeeting ? (
          offlineSavedAt === null ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                isEn
                  ? `Open top meeting ${summary.topMeeting.title}`
                  : `Mở cuộc họp nổi bật ${summary.topMeeting.title}`
              }
              accessibilityState={{ disabled: !sessionBound }}
              disabled={!sessionBound}
              onPress={() => handleOpenMeeting(summary.topMeeting!.meetingId)}
              style={{
                minHeight: 48,
                padding: 10,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: palette.border,
                backgroundColor: palette.background,
                justifyContent: 'center',
                gap: 2,
              }}
            >
              <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                {isEn ? 'Top meeting highlight' : 'Cuộc họp nổi bật nhất'}
              </Text>
              <Text style={[styles.body, { color: palette.primary, fontWeight: '600' }]}>
                {summary.topMeeting.title}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {isEn
                  ? `${summary.topMeeting.decisionCount} decisions · ${summary.topMeeting.openItemCount} open`
                  : `${summary.topMeeting.decisionCount} quyết định · ${summary.topMeeting.openItemCount} việc mở`}
              </Text>
            </Pressable>
          ) : (
            <View
              style={{
                padding: 10,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: palette.border,
                backgroundColor: palette.background,
                gap: 2,
              }}
            >
              <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                {isEn ? 'Top meeting highlight' : 'Cuộc họp nổi bật nhất'}
              </Text>
              <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                {summary.topMeeting.title}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {isEn
                  ? `${summary.topMeeting.decisionCount} decisions · ${summary.topMeeting.openItemCount} open`
                  : `${summary.topMeeting.decisionCount} quyết định · ${summary.topMeeting.openItemCount} việc mở`}
              </Text>
            </View>
          )
        ) : null}

        {summary.highlightLines.length > 0 ? (
          <View style={{ gap: 4 }}>
            {summary.highlightLines.map((line, idx) => (
              <Text key={`exec-hl-${idx}`} style={[styles.meta, { color: palette.text }]}>
                {`• ${line}`}
              </Text>
            ))}
          </View>
        ) : null}

        {summary.shareText ? (
          <View style={styles.actionsRow}>
            <SecondaryButton
              label={isEn ? 'Share 60s summary' : 'Chia sẻ tóm tắt 60 giây'}
              accessibilityLabel={
                isEn
                  ? 'Copy or share 60-second scrubbed executive summary'
                  : 'Sao chép hoặc chia sẻ bản tóm tắt điều hành 60 giây đã ẩn dữ liệu nhạy cảm'
              }
              busy={sharingExecutive}
              disabled={sharingExecutive}
              onPress={() => void handleShareExecutiveSummary(summary.shareText)}
            />
          </View>
        ) : null}

        {executiveShareFeedback ? (
          <Banner
            tone={executiveShareFeedback.tone}
            accessibilityRole="alert"
            accessibilityLiveRegion={
              executiveShareFeedback.tone === 'danger' ? 'assertive' : 'polite'
            }
          >
            <Body tone={executiveShareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
              {executiveShareFeedback.text}
            </Body>
          </Banner>
        ) : null}
      </View>
    );
  }

  function handleRefresh() {
    if (!mountedRef.current || !canView || isReadOnly || !hasBoundUser) return;
    if (!isSameTenantMountedEpoch(currentScope, observedEpochRef.current)) return;
    setShareFeedback(null);
    void handleRetryFacts();
    if (aiEnabled && facts && !facts.empty) {
      void handleRetryStatus();
    }
  }

  const safeDroppedCount = recapAnswer ? safeDigestDroppedCount(recapAnswer.dropped) : 0;

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={canView && !isReadOnly && factsRetryBusy && !factsQuery.isPending}
            onRefresh={handleRefresh}
          />
        }
      >
        <View style={{ gap: 12 }}>
          {headerContent}

          <View style={{ gap: 4 }}>
            <SectionHeading>{t('meetings.digest.heading')}</SectionHeading>
            <Body tone="muted">{t('meetings.digest.hint')}</Body>
          </View>

          {!canView ? (
            <Banner tone="info">
              <Body tone="muted">{t('meetings.digest.viewerReadOnly')}</Body>
            </Banner>
          ) : effectiveOffline ? (
            <View style={{ gap: 8 }}>
              <Banner tone="warn" accessibilityRole="alert" accessibilityLiveRegion="polite">
                <Body tone="warning">{t('meetings.digest.offline')}</Body>
              </Banner>
              {canRetryOffline ? (
                <SecondaryButton
                  label={t('meetings.digest.retry')}
                  busy={factsRetryBusy}
                  disabled={factsRetryBusy}
                  onPress={() => void handleRetryFacts()}
                />
              ) : null}
              {cachedWeeklySummary
                ? renderExecutiveSummaryCard(cachedWeeklySummary, cachedWeeklySummary.savedAt)
                : null}
            </View>
          ) : (
            <View style={{ gap: 12 }}>
              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {t('meetings.digest.windowLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  {DIGEST_DAYS.map((option) => (
                    <ChoiceChip
                      key={option}
                      label={t('meetings.digest.daysOption', { count: String(option) })}
                      selected={days === option}
                      onPress={() => setDays(option)}
                    />
                  ))}
                  <SecondaryButton
                    label={t('meetings.refresh')}
                    busy={factsRetryBusy && !factsQuery.isPending}
                    disabled={factsRetryBusy}
                    onPress={handleRefresh}
                  />
                </View>
              </View>

              {factsQuery.isPending ? (
                <View style={{ paddingVertical: 24, alignItems: 'center', gap: 10 }}>
                  <ActivityIndicator accessibilityLabel={t('meetings.digest.loading')} />
                  <Body tone="muted">{t('meetings.digest.loading')}</Body>
                </View>
              ) : showFactsError ? (
                <View style={{ gap: 8 }}>
                  <Banner
                    tone="danger"
                    accessibilityRole="alert"
                    accessibilityLiveRegion="assertive"
                  >
                    <Body tone="danger">
                      {factsErrorReason === 'rate-limited' && factsRetryAfter !== null
                        ? t('meetings.detail.error.rateLimitedWait', {
                            seconds: String(factsRetryAfter),
                          })
                        : factsErrorReason === 'rate-limited' ||
                            factsErrorReason === 'kernel-step-up'
                          ? t(safeMeetingErrorKey(factsErrorReason))
                          : t('meetings.digest.error')}
                    </Body>
                  </Banner>
                  {isRevocationReason(factsErrorReason ?? undefined) ? null : (
                    <SecondaryButton
                      label={t('meetings.digest.retry')}
                      busy={factsRetryBusy}
                      disabled={factsRetryBusy}
                      onPress={() => void handleRetryFacts()}
                    />
                  )}
                </View>
              ) : factsIsStaleSession ? null : facts &&
                (facts.empty || numberedLines.length === 0) ? (
                <View style={{ gap: 8 }}>
                  <Banner tone="info">
                    <Body tone="muted">
                      {t('meetings.digest.empty', { count: String(days) })}
                    </Body>
                  </Banner>
                  {facts.cut ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.digest.cut')}
                    </Text>
                  ) : null}
                </View>
              ) : facts ? (
                <View style={{ gap: 12 }}>
                  {executiveSummary ? renderExecutiveSummaryCard(executiveSummary, null) : null}

                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('meetings.digest.shareButton')}
                      busy={sharingDigest}
                      disabled={sharingDigest}
                      onPress={() => void handleShareDigest()}
                    />
                  </View>

                  {shareFeedback ? (
                    <Banner
                      tone={shareFeedback.tone}
                      accessibilityRole="alert"
                      accessibilityLiveRegion={
                        shareFeedback.tone === 'danger' ? 'assertive' : 'polite'
                      }
                    >
                      <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                        {shareFeedback.text}
                      </Body>
                    </Banner>
                  ) : null}

                  {vyAvailability.showSection ? (
                    <View
                      style={[
                        styles.card,
                        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
                      ]}
                    >
                      <View style={styles.row}>
                        <SectionHeading>{t('meetings.digest.vyHeading')}</SectionHeading>
                        <Badge label={t('meetings.digest.vyAiBadge')} tone="info" />
                      </View>

                      {statusQuery.isPending ? (
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                          <ActivityIndicator accessibilityLabel={t('meetings.digest.vyChecking')} />
                          <Body tone="muted">{t('meetings.digest.vyChecking')}</Body>
                        </View>
                      ) : showStatusError ? (
                        <View style={{ gap: 8 }}>
                          <Banner
                            tone="danger"
                            accessibilityRole="alert"
                            accessibilityLiveRegion="assertive"
                          >
                            <Body tone="danger">
                              {statusErrorReason === 'rate-limited' && statusRetryAfter !== null
                                ? t('meetings.detail.error.rateLimitedWait', {
                                    seconds: String(statusRetryAfter),
                                  })
                                : statusErrorReason
                                  ? t(safeMeetingErrorKey(statusErrorReason))
                                  : t('meetings.digest.error')}
                            </Body>
                          </Banner>
                          {isRevocationReason(statusErrorReason ?? undefined) ? null : (
                            <SecondaryButton
                              label={t('meetings.digest.retry')}
                              busy={statusRetryBusy}
                              disabled={statusRetryBusy}
                              onPress={() => void handleRetryStatus()}
                            />
                          )}
                        </View>
                      ) : statusIsStaleSession ? null : vyAvailability.blockedReason ? (
                        <Banner tone="info">
                          <Body tone="muted">
                            {t(mapDigestBlockedReasonKey(vyAvailability.blockedReason))}
                          </Body>
                        </Banner>
                      ) : (
                        <View style={{ gap: 8 }}>
                          {estimateCostText ? (
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('meetings.digest.vyEstimate', { cost: estimateCostText })}
                            </Text>
                          ) : estimateTokens !== null && estimateTokens > 0 ? (
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('meetings.digest.vyEstimateTokens', {
                                tokens: String(estimateTokens),
                              })}
                            </Text>
                          ) : null}

                          <View style={styles.actionsRow}>
                            <PrimaryButton
                              label={
                                recapBusy
                                  ? t('meetings.digest.vyRunning')
                                  : t('meetings.digest.vySubmit')
                              }
                              busy={recapBusy}
                              disabled={recapBusy || !vyAvailability.canSubmit}
                              onPress={() => void handleRunVyRecap()}
                            />
                            {recapAnswer ? (
                              <SecondaryButton
                                label={t('meetings.digest.vyClear')}
                                disabled={recapBusy}
                                onPress={() => {
                                  resetVyRecapState();
                                  setShareFeedback(null);
                                }}
                              />
                            ) : null}
                          </View>
                        </View>
                      )}

                      {recapError ? (
                        <Banner
                          tone="danger"
                          accessibilityRole="alert"
                          accessibilityLiveRegion="assertive"
                        >
                          <Body tone="danger">{recapError}</Body>
                        </Banner>
                      ) : null}

                      {recapAnswer ? (
                        recapAnswer.state === 'written' ? (
                          <View
                            style={[
                              styles.card,
                              {
                                padding: 12,
                                borderColor: palette.border,
                                backgroundColor: palette.background,
                                gap: 8,
                              },
                            ]}
                          >
                            <View style={styles.row}>
                              <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                                {t('meetings.digest.vyAnswerTitle')}
                              </Text>
                              <Badge label={t('meetings.digest.vyAiBadge')} tone="info" />
                            </View>

                            {recapIsStale ? (
                              <Banner
                                tone="warn"
                                accessibilityRole="alert"
                                accessibilityLiveRegion="polite"
                              >
                                <Body tone="warning">{t('meetings.digest.vyStale')}</Body>
                              </Banner>
                            ) : null}

                            {recapAnswer.sentences.map((sentence, idx) => {
                              const safeSentenceText = sanitizeHermesDisplayLine(sentence.text);
                              if (!safeSentenceText) return null;
                              const safeFacts = sanitizeDigestFactNumbers(sentence.facts);
                              return (
                                <View key={`digest-sent-${idx}`} style={{ gap: 4 }}>
                                  <Body>{safeSentenceText}</Body>
                                  {safeFacts.length > 0 ? (
                                    <Text style={[styles.meta, { color: palette.muted }]}>
                                      {t('meetings.digest.vyCites', {
                                        numbers: safeFacts.join(', '),
                                      })}
                                    </Text>
                                  ) : null}
                                </View>
                              );
                            })}

                            {safeDroppedCount > 0 ? (
                              <Text style={[styles.meta, { color: palette.muted }]}>
                                {t('meetings.digest.vyDropped', {
                                  count: String(safeDroppedCount),
                                })}
                              </Text>
                            ) : null}

                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('meetings.digest.vyPrivate')}
                            </Text>
                          </View>
                        ) : recapAnswer.state === 'failed' ? (
                          <Banner
                            tone="danger"
                            accessibilityRole="alert"
                            accessibilityLiveRegion="assertive"
                          >
                            <Body tone="danger">
                              {`${t('meetings.digest.vyFailed')} ${t(mapDigestErrorCodeKey(recapAnswer.errorCode))}`}
                            </Body>
                          </Banner>
                        ) : (
                          <Body tone="muted">{t('meetings.digest.vyNone')}</Body>
                        )
                      ) : null}
                    </View>
                  ) : null}

                  {groupedMeetings.map((meeting) => {
                    const meetingDateLabel = formatDigestDate(meeting.date, locale);
                    const meetingA11yLabel = sanitizeHermesDisplayLine(
                      t('meetings.digest.openMeetingA11y', {
                        title: meeting.title,
                      }),
                    );
                    return (
                      <View
                        key={meeting.meetingId}
                        style={[
                          styles.card,
                          { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
                        ]}
                      >
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={meetingA11yLabel}
                          accessibilityState={{ disabled: !sessionBound }}
                          disabled={!sessionBound}
                          onPress={() => handleOpenMeeting(meeting.meetingId)}
                          style={{
                            minHeight: 48,
                            justifyContent: 'center',
                            paddingVertical: 2,
                          }}
                        >
                          <Text style={[styles.cardTitle, { color: palette.primary }]}>
                            {meeting.title}
                          </Text>
                          {meetingDateLabel ? (
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {meetingDateLabel}
                            </Text>
                          ) : null}
                        </Pressable>

                        <View style={{ gap: 6 }}>
                          {meeting.lines.map((line) => {
                            const item = line.item;
                            const ownerText = item
                              ? sanitizeHermesDisplayLine(digestItemOwner(item))
                              : '';
                            const dueRaw = item ? digestItemDueDate(item) : null;
                            const dueText = formatDigestDate(dueRaw, locale);
                            const lineBodyText = sanitizeHermesDisplayLine(
                              line.kind === 'decision'
                                ? (line.rawDecision ?? line.text)
                                : (item?.title ?? line.text),
                            );
                            const factA11yLabel = sanitizeHermesDisplayLine(
                              t('meetings.digest.openFactA11y', {
                                number: String(line.n),
                                title: meeting.title,
                              }),
                            );
                            return (
                              <Pressable
                                key={`fact-${line.n}`}
                                accessibilityRole="button"
                                accessibilityLabel={factA11yLabel}
                                accessibilityState={{ disabled: !sessionBound }}
                                disabled={!sessionBound}
                                onPress={() => handleOpenMeeting(line.meetingId)}
                                style={{
                                  minHeight: 48,
                                  padding: 10,
                                  borderRadius: 10,
                                  borderWidth: 1,
                                  borderColor: palette.border,
                                  backgroundColor: palette.background,
                                  gap: 6,
                                }}
                              >
                                <View style={styles.actionsRow}>
                                  <Badge label={`#${line.n}`} tone="info" />
                                  <Badge
                                    label={
                                      line.kind === 'decision'
                                        ? t('meetings.digest.decisionBadge')
                                        : t('meetings.digest.openBadge')
                                    }
                                    tone={line.kind === 'decision' ? 'success' : 'warn'}
                                  />
                                  {item ? (
                                    item.assigned ? (
                                      item.taskStatus ? (
                                        <Badge
                                          label={t(openActionTaskStatusLabelKey(item.taskStatus))}
                                          tone="info"
                                        />
                                      ) : null
                                    ) : (
                                      <Badge
                                        label={t('meetings.digest.unassignedBadge')}
                                        tone="warn"
                                      />
                                    )
                                  ) : null}
                                </View>

                                <Text style={[styles.body, { color: palette.text }]}>
                                  {lineBodyText}
                                </Text>

                                {ownerText || dueText ? (
                                  <Text style={[styles.meta, { color: palette.muted }]}>
                                    {[
                                      ownerText,
                                      dueText
                                        ? t('meetings.digest.dueLabel', { date: dueText })
                                        : '',
                                    ]
                                      .filter(Boolean)
                                      .join(' · ')}
                                  </Text>
                                ) : null}
                              </Pressable>
                            );
                          })}
                        </View>
                      </View>
                    );
                  })}

                  {facts.cut ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.digest.cut')}
                    </Text>
                  ) : null}
                </View>
              ) : null}
            </View>
          )}
        </View>
      </ScrollView>
    </View>
  );
}
