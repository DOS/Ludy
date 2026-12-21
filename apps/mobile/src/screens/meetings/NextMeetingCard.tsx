// SPDX-License-Identifier: AGPL-3.0-only
// Next Follow-up Meeting Calendar Block card (issue #9756, Refs #4889, Slice 3u):
// 100% deterministic (zero AI), backed by `meetings.next.status` (`refetchOnWindowFocus: false`)
// and `meetings.next.confirm`. Displays candidate days from published action items or up to 3 free
// calendar days, lets the recorder adjust day/time/duration/invite title and explicitly confirm
// adding one block to their own calendar (never auto-creates), and offers a 1-tap Copy/Share
// open-items agenda fallback when calendar is disconnected or offline.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Text, TextInput, View } from 'react-native';
import type { SharePort } from '../../platform/share.ts';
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
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  confirmNextMeeting,
  loadNextMeetingStatus,
  type MeetingActionFailureReason,
} from './actions.ts';
import { isUnicodeControlOrFormat, sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  canShowNextMeetingCard,
  extractPublishedOpenAgendaItems,
  formatIsoDayForLocale,
  formatNextMeetingClock,
  formatNextMeetingInviteText,
  formatNextMeetingOpenItemsFallbackText,
  NEXT_MEETING_LENGTH_PRESETS,
  NEXT_MEETING_TITLE_MAX,
  parseNextMeetingClockToMinute,
  resolveNextMeetingOptions,
  safeMeetingErrorKey,
  shiftNextMeetingMinute,
  type MeetingResults,
  type NextMeetingConfirmed,
  type NextMeetingStatus,
} from './model.ts';

interface NextMeetingCardProps {
  meetingId: string;
  meetingTitle: string;
  results: MeetingResults | null | undefined;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  locale: Locale;
  isReadOnly: boolean;
  resultsRestricted: boolean;
  accessRevoked: boolean;
  sharePort: SharePort;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  staleSession?: true;
  epoch?: number;
  scope?: string;
};

function createStaleSessionError(startEpoch: number, startScope: string): QueryReasonError {
  return Object.assign(new Error('stale-session'), {
    staleSession: true as const,
    epoch: startEpoch,
    scope: startScope,
  });
}

function isStaleSessionError(err: QueryReasonError | null | undefined): boolean {
  return Boolean(
    err && (err.staleSession === true || (err.message === 'stale-session' && !err.reason)),
  );
}

const DEFAULT_NEXT_MEETING_LENGTH_MINUTES = 60;

function normalizeUserId(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeMeetingId(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function isMatchingBoundUser(
  bound: string | null | undefined,
  expectedUserId: string | null | undefined,
): boolean {
  const safeBound = normalizeUserId(bound);
  const safeExpected = normalizeUserId(expectedUserId);
  return safeBound.length > 0 && safeExpected.length > 0 && safeBound === safeExpected;
}

export function normalizeNextMeetingLengthMinutes(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value <= 0
  ) {
    return DEFAULT_NEXT_MEETING_LENGTH_MINUTES;
  }
  return value;
}

function sanitizeHermesEditableLine(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let out = '';
  let chunkStart = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (isUnicodeControlOrFormat(cp)) {
            if (i > chunkStart) out += raw.slice(chunkStart, i);
            chunkStart = i + 2;
          }
          i += 1;
          continue;
        }
      }
      if (i > chunkStart) out += raw.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      if (i > chunkStart) out += raw.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0b ||
      code === 0x0c ||
      code === 0x0d ||
      code === 0x85 ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      if (i > chunkStart) out += raw.slice(chunkStart, i);
      out += ' ';
      chunkStart = i + 1;
      continue;
    }
    if (isUnicodeControlOrFormat(code)) {
      if (i > chunkStart) out += raw.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  const cleaned =
    chunkStart === 0 ? raw : chunkStart < raw.length ? out + raw.slice(chunkStart) : out;
  return cleaned.normalize('NFC');
}

function sanitizeAgendaItems(items: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const clean = sanitizeHermesDisplayLine(item);
    if (clean.length === 0 || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function formatNextActionError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  if (
    outcome.reason === 'rate-limited' &&
    typeof outcome.retryAfterSeconds === 'number' &&
    Number.isFinite(outcome.retryAfterSeconds) &&
    outcome.retryAfterSeconds > 0
  ) {
    return t('meetings.detail.error.rateLimitedWait', {
      seconds: String(Math.ceil(outcome.retryAfterSeconds)),
    });
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

export function NextMeetingCard(props: NextMeetingCardProps) {
  const {
    meetingId,
    meetingTitle,
    results,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    locale,
    isReadOnly,
    resultsRestricted,
    accessRevoked,
    sharePort,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const normalizedMeetingId = normalizeMeetingId(meetingId);
  const normalizedUserId = normalizeUserId(userId);
  const hasValidScope =
    normalizedUserId.length > 0 &&
    normalizedMeetingId.length > 0 &&
    serverUrl.trim().length > 0 &&
    orgSlug.trim().length > 0;
  const client = useMemo(
    () => (serverUrl.trim().length > 0 ? clientFor(serverUrl) : null),
    [serverUrl],
  );
  const currentScope = `${serverUrl}\u001f${orgSlug}\u001f${normalizedUserId}\u001f${normalizedMeetingId}`;
  const statusQueryKey = useMemo(
    () =>
      ['meetings', 'next-status', serverUrl, orgSlug, normalizedUserId, normalizedMeetingId] as const,
    [serverUrl, orgSlug, normalizedUserId, normalizedMeetingId],
  );

  const eligible = canShowNextMeetingCard({
    isRecorder,
    role,
    hasPublishedMinutes: Boolean(results?.published),
    resultsRestricted,
    accessRevoked,
  });

  const [pickedDay, setPickedDay] = useState('');
  const [timeText, setTimeText] = useState('09:00');
  const [lengthMinutes, setLengthMinutes] = useState(DEFAULT_NEXT_MEETING_LENGTH_MINUTES);
  const [inviteTitle, setInviteTitle] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [sharingMode, setSharingMode] = useState<'copy' | 'share' | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [confirmedResult, setConfirmedResult] = useState<NextMeetingConfirmed | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [shareFeedback, setShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const shareActingRef = useRef(false);
  const shareSeqRef = useRef(0);
  const refreshingRef = useRef(false);
  const refreshSeqRef = useRef(0);
  const scopeRef = useRef(currentScope);
  const prevScopeRef = useRef<{ scope: string; queryKey: readonly unknown[] }>({
    scope: currentScope,
    queryKey: statusQueryKey,
  });
  const qcRef = useRef(qc);
  const latestStatusQueryKeyRef = useRef<readonly unknown[]>(statusQueryKey);
  const hasValidScopeRef = useRef(hasValidScope);
  const eligibleRef = useRef(eligible);
  const isReadOnlyRef = useRef(isReadOnly);
  const accessRevokedRef = useRef(accessRevoked);
  const resultsRestrictedRef = useRef(resultsRestricted);
  const userEditedLengthRef = useRef(false);
  const userEditedTitleRef = useRef(false);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const staleQueryErrorRef = useRef<Error | null>(null);
  const staleAutoRetriedErrRef = useRef<Error | null>(null);
  const isFetchingRef = useRef(false);
  const refetchRef = useRef<() => Promise<unknown>>(async () => undefined);

  function purgeStatusQuery(
    targetKey: readonly unknown[] = statusQueryKey,
    targetQc: ReturnType<typeof useQueryClient> = qcRef.current,
  ) {
    if (typeof targetQc.cancelQueries === 'function') {
      try {
        void Promise.resolve(targetQc.cancelQueries({ queryKey: targetKey, exact: true })).catch(
          () => undefined,
        );
      } catch {
        // Never block teardown or revocation on query cancel failures.
      }
    }
    if (typeof targetQc.removeQueries === 'function') {
      try {
        targetQc.removeQueries({ queryKey: targetKey, exact: true });
      } catch {
        // Never block teardown or revocation on query cache purge failures.
      }
    }
  }

  function resetCardState() {
    actingRef.current = false;
    shareActingRef.current = false;
    refreshingRef.current = false;
    requestSeqRef.current += 1;
    shareSeqRef.current += 1;
    refreshSeqRef.current += 1;
    userEditedLengthRef.current = false;
    userEditedTitleRef.current = false;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    staleAutoRetriedErrRef.current = null;
    if (!mountedRef.current) return;
    setPickedDay('');
    setTimeText('09:00');
    setLengthMinutes(DEFAULT_NEXT_MEETING_LENGTH_MINUTES);
    setInviteTitle('');
    setSubmitting(false);
    setSharingMode(null);
    setRefreshing(false);
    setConfirmedResult(null);
    setSubmitError(null);
    setShareFeedback(null);
  }

  function clearTransientOnlineState() {
    actingRef.current = false;
    refreshingRef.current = false;
    requestSeqRef.current += 1;
    refreshSeqRef.current += 1;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    if (!mountedRef.current) return;
    setSubmitting(false);
    setRefreshing(false);
    setConfirmedResult(null);
    setSubmitError(null);
  }

  function isSameActiveTenant(): boolean {
    if (!hasValidScope) return false;
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isMatchingBoundUser(bound, normalizedUserId)
    );
  }

  function isSameOnlineTenant(): boolean {
    const cur = session.state();
    return isSameActiveTenant() && cur.status === 'active' && !cur.readOnly;
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      meetingsCache.epoch() === startEpoch &&
      isSameActiveTenant()
    );
  }

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    return meetingsCache.epoch() === startEpoch && isSameOnlineTenant();
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      shareActingRef.current = false;
      refreshingRef.current = false;
      requestSeqRef.current += 1;
      shareSeqRef.current += 1;
      refreshSeqRef.current += 1;
      purgeStatusQuery(latestStatusQueryKeyRef.current, qcRef.current);
    };
  }, []);

  useEffect(() => {
    qcRef.current = qc;
    latestStatusQueryKeyRef.current = statusQueryKey;
  }, [qc, statusQueryKey]);

  useEffect(() => {
    hasValidScopeRef.current = hasValidScope;
    eligibleRef.current = eligible;
    isReadOnlyRef.current = isReadOnly;
    accessRevokedRef.current = accessRevoked;
    resultsRestrictedRef.current = resultsRestricted;
  }, [hasValidScope, eligible, isReadOnly, accessRevoked, resultsRestricted]);

  useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev.scope !== currentScope) {
      purgeStatusQuery(prev.queryKey);
      prevScopeRef.current = { scope: currentScope, queryKey: statusQueryKey };
    }
    scopeRef.current = currentScope;
    resetCardState();
  }, [currentScope, statusQueryKey]);

  useEffect(() => {
    if (accessRevoked || resultsRestricted || !eligible || !hasValidScope) {
      resetCardState();
      purgeStatusQuery(statusQueryKey);
    }
  }, [accessRevoked, resultsRestricted, eligible, hasValidScope, statusQueryKey]);

  useEffect(() => {
    if (isReadOnly) {
      clearTransientOnlineState();
    }
  }, [isReadOnly]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const sameActiveTenant =
        !epochChanged &&
        hasValidScope &&
        cur.status === 'active' &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        isMatchingBoundUser(bound, normalizedUserId);
      if (!sameActiveTenant) {
        resetCardState();
        purgeStatusQuery(statusQueryKey);
        return;
      }
      if (cur.readOnly) {
        clearTransientOnlineState();
        return;
      }
      const staleErr = staleQueryErrorRef.current;
      if (
        mountedRef.current &&
        staleErr !== null &&
        staleAutoRetriedErrRef.current !== staleErr &&
        !isFetchingRef.current &&
        hasValidScopeRef.current &&
        eligibleRef.current &&
        !accessRevokedRef.current &&
        !resultsRestrictedRef.current &&
        !isReadOnlyRef.current &&
        isSameOnlineTenant()
      ) {
        staleAutoRetriedErrRef.current = staleErr;
        void refetchRef.current().catch(() => {});
      }
    });
  }, [serverUrl, orgSlug, normalizedUserId, hasValidScope, statusQueryKey]);

  const statusQuery = useQuery<NextMeetingStatus, QueryReasonError>({
    queryKey: statusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const startScope = currentScope;
      if (
        signal?.aborted ||
        !client ||
        !mountedRef.current ||
        scopeRef.current !== startScope ||
        !hasValidScopeRef.current ||
        !isSameOnlineTenantEpoch(startEpoch) ||
        !eligibleRef.current ||
        accessRevokedRef.current ||
        resultsRestrictedRef.current ||
        isReadOnlyRef.current
      ) {
        throw createStaleSessionError(startEpoch, startScope);
      }
      let outcome: Awaited<ReturnType<typeof loadNextMeetingStatus>>;
      try {
        outcome = await loadNextMeetingStatus(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => {
              if (
                !signal?.aborted &&
                mountedRef.current &&
                scopeRef.current === startScope &&
                hasValidScopeRef.current &&
                eligibleRef.current &&
                !accessRevokedRef.current &&
                !resultsRestrictedRef.current &&
                !isReadOnlyRef.current &&
                isSameOnlineTenantEpoch(startEpoch)
              ) {
                void session.reportKernelError(err);
              }
            },
          },
          {
            meetingId: normalizedMeetingId,
            role,
            isRecorder,
            accessRevoked,
          },
        );
      } catch (thrown) {
        if (
          signal?.aborted ||
          !mountedRef.current ||
          scopeRef.current !== startScope ||
          !hasValidScopeRef.current ||
          !isSameOnlineTenantEpoch(startEpoch) ||
          !eligibleRef.current ||
          accessRevokedRef.current ||
          resultsRestrictedRef.current ||
          isReadOnlyRef.current ||
          (thrown instanceof Error && thrown.name === 'AbortError')
        ) {
          throw createStaleSessionError(startEpoch, startScope);
        }
        const candidate =
          thrown && typeof thrown === 'object' ? (thrown as Partial<QueryReasonError>) : null;
        const preservedReason: MeetingActionFailureReason =
          typeof candidate?.reason === 'string' && candidate.reason.length > 0
            ? candidate.reason
            : 'refused';
        const preservedRetryAfter =
          typeof candidate?.retryAfterSeconds === 'number' &&
          Number.isFinite(candidate.retryAfterSeconds)
            ? candidate.retryAfterSeconds
            : null;
        const err: QueryReasonError = Object.assign(new Error(preservedReason), {
          reason: preservedReason,
          retryAfterSeconds: preservedRetryAfter,
          epoch: startEpoch,
          scope: startScope,
        });
        throw err;
      }
      if (
        signal?.aborted ||
        !mountedRef.current ||
        scopeRef.current !== startScope ||
        !hasValidScopeRef.current ||
        !isSameOnlineTenantEpoch(startEpoch) ||
        !eligibleRef.current ||
        accessRevokedRef.current ||
        resultsRestrictedRef.current ||
        isReadOnlyRef.current
      ) {
        throw createStaleSessionError(startEpoch, startScope);
      }
      if (!outcome.ok) {
        const err: QueryReasonError = Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
          scope: startScope,
        });
        throw err;
      }
      if (normalizeMeetingId(outcome.value.meetingId) !== normalizedMeetingId) {
        const candidate =
          thrown && typeof thrown === 'object' ? (thrown as Partial<QueryReasonError>) : null;
        const preservedReason: MeetingActionFailureReason =
          typeof candidate?.reason === 'string' && candidate.reason.length > 0
            ? candidate.reason
            : 'refused';
        const preservedRetryAfter =
          typeof candidate?.retryAfterSeconds === 'number' &&
          Number.isFinite(candidate.retryAfterSeconds)
            ? candidate.retryAfterSeconds
            : null;
        const err: QueryReasonError = Object.assign(new Error(preservedReason), {
          reason: preservedReason,
          retryAfterSeconds: preservedRetryAfter,
          epoch: startEpoch,
          scope: startScope,
        });
        throw err;
      }
      return outcome.value;
    },
    enabled: eligible && !isReadOnly && hasValidScope,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = statusQuery.error;
    staleQueryErrorRef.current = isStaleSessionError(err) ? err : null;
    if (!isStaleSessionError(err)) {
      staleAutoRetriedErrRef.current = null;
    }
    isFetchingRef.current = statusQuery.isFetching;
    refetchRef.current = () => statusQuery.refetch();
  }, [statusQuery.error, statusQuery.isFetching, statusQuery.refetch]);

  useEffect(() => {
    const err = statusQuery.error;
    if (!err || isStaleSessionError(err)) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      return;
    }
    if (err.reason !== 'module-disabled' && err.reason !== 'auth') {
      revokedErrRef.current = null;
    }
    if (err.reason !== 'not-found') {
      notFoundErrRef.current = null;
    }
    if (
      !mountedRef.current ||
      !hasValidScope ||
      !hasValidScopeRef.current ||
      !eligible ||
      !eligibleRef.current ||
      accessRevoked ||
      accessRevokedRef.current ||
      resultsRestricted ||
      resultsRestrictedRef.current ||
      isReadOnly ||
      isReadOnlyRef.current
    ) {
      return;
    }
    if (err.scope && err.scope !== scopeRef.current) {
      return;
    }
    const errEpoch = typeof err.epoch === 'number' ? err.epoch : meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(errEpoch)) {
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (revokedErrRef.current !== err) {
        revokedErrRef.current = err;
        purgeStatusQuery(statusQueryKey);
        onScopeRevokedRef.current();
      }
      return;
    }
    if (err.reason === 'not-found') {
      if (notFoundErrRef.current !== err) {
        notFoundErrRef.current = err;
        purgeStatusQuery(statusQueryKey);
        onMeetingNotFoundRef.current();
      }
    }
  }, [
    statusQuery.error,
    currentScope,
    hasValidScope,
    eligible,
    accessRevoked,
    resultsRestricted,
    isReadOnly,
    serverUrl,
    orgSlug,
    normalizedUserId,
    statusQueryKey,
  ]);

  const status =
    statusQuery.data &&
    hasValidScope &&
    normalizeMeetingId(statusQuery.data.meetingId) === normalizedMeetingId
      ? statusQuery.data
      : null;
  const resolved = useMemo(() => {
    if (!status) return { suggested: false, options: [] };
    const raw = resolveNextMeetingOptions(status);
    const seenDays = new Set<string>();
    const options: typeof raw.options = [];
    for (const opt of raw.options) {
      const cleanDay = sanitizeHermesDisplayLine(opt.day);
      if (cleanDay.length === 0 || seenDays.has(cleanDay)) continue;
      seenDays.add(cleanDay);
      const cleanItemTitle =
        opt.itemTitle !== null ? sanitizeHermesDisplayLine(opt.itemTitle) || null : null;
      options.push({
        ...opt,
        day: cleanDay,
        itemTitle: cleanItemTitle,
      });
    }
    return { suggested: raw.suggested, options };
  }, [status]);

  const safeStatusTitle = useMemo(
    () => (status ? sanitizeHermesDisplayLine(status.title) : ''),
    [status],
  );
  const safeMeetingTitle = useMemo(() => sanitizeHermesDisplayLine(meetingTitle), [meetingTitle]);

  useEffect(() => {
    if (
      !status ||
      !hasValidScope ||
      !eligible ||
      accessRevoked ||
      resultsRestricted ||
      isReadOnly ||
      !isSameOnlineTenant()
    ) {
      return;
    }
    if (!userEditedLengthRef.current) {
      setLengthMinutes(normalizeNextMeetingLengthMinutes(status.lengthMinutes));
    }
    if (!userEditedTitleRef.current) {
      setInviteTitle(safeStatusTitle || safeMeetingTitle);
    }
    const first = resolved.options[0];
    if (!first) {
      if (pickedDay !== '') setPickedDay('');
      setConfirmedResult(null);
      setSubmitError(null);
      return;
    }
    if (!resolved.options.some((o) => o.day === pickedDay)) {
      setPickedDay(first.day);
      setTimeText(formatNextMeetingClock(first.startMinute ?? status.startMinute));
      setConfirmedResult(null);
      setSubmitError(null);
    }
  }, [
    status,
    resolved.options,
    pickedDay,
    safeStatusTitle,
    safeMeetingTitle,
    hasValidScope,
    eligible,
    accessRevoked,
    resultsRestricted,
    isReadOnly,
    serverUrl,
    orgSlug,
    normalizedUserId,
  ]);

  const fallbackAgenda = useMemo(
    () => sanitizeAgendaItems(extractPublishedOpenAgendaItems(results)),
    [results],
  );
  const statusAgenda = useMemo(() => sanitizeAgendaItems(status?.agenda), [status]);

  if (!eligible || !hasValidScope) {
    return null;
  }

  const rawQueryError = statusQuery.isError ? statusQuery.error : null;
  const isStaleQueryError =
    rawQueryError !== null &&
    (isStaleSessionError(rawQueryError) ||
      (rawQueryError.scope !== undefined && rawQueryError.scope !== currentScope) ||
      (typeof rawQueryError.epoch === 'number' &&
        rawQueryError.epoch !== meetingsCache.epoch()));
  const activeQueryError = rawQueryError && !isStaleQueryError ? rawQueryError : null;
  const errorReason = activeQueryError?.reason ?? null;
  if (errorReason === 'module-disabled' || errorReason === 'auth' || errorReason === 'not-found') {
    return null;
  }
  const activeQueryErrorText =
    !isReadOnly && activeQueryError !== null
      ? formatNextActionError({
          reason: activeQueryError.reason ?? 'refused',
          retryAfterSeconds: activeQueryError.retryAfterSeconds ?? null,
        })
      : null;

  const shareActing = sharingMode !== null;
  const refreshBusy = (statusQuery.isFetching && !statusQuery.isPending) || refreshing;

  const hasOptions = resolved.options.length > 0;
  const activeDay = resolved.options.some((o) => o.day === pickedDay)
    ? pickedDay
    : (resolved.options[0]?.day ?? '');
  const chosenOption = resolved.options.find((o) => o.day === activeDay) ?? null;
  const parsedMinute = parseNextMeetingClockToMinute(timeText);
  const safeLengthMinutes = normalizeNextMeetingLengthMinutes(lengthMinutes);
  const lengthOptions = (NEXT_MEETING_LENGTH_PRESETS as readonly number[]).includes(
    safeLengthMinutes,
  )
    ? [...NEXT_MEETING_LENGTH_PRESETS]
    : [...NEXT_MEETING_LENGTH_PRESETS, safeLengthMinutes].sort((a, b) => a - b);

  const effectiveTitle =
    sanitizeHermesDisplayLine(inviteTitle) || safeStatusTitle || safeMeetingTitle;
  const effectiveAgenda = statusAgenda.length > 0 ? statusAgenda : fallbackAgenda;

  function markEdited() {
    setConfirmedResult(null);
    setSubmitError(null);
    setShareFeedback(null);
  }

  function isStillValidShare(activeScope: string, startEpoch: number, seq: number): boolean {
    return (
      shareSeqRef.current === seq &&
      hasValidScopeRef.current &&
      eligibleRef.current &&
      !accessRevokedRef.current &&
      !resultsRestrictedRef.current &&
      isSameTenantEpoch(activeScope, startEpoch)
    );
  }

  async function handleCopyText(text: string) {
    if (
      !text ||
      shareActingRef.current ||
      !hasValidScopeRef.current ||
      !eligibleRef.current ||
      accessRevokedRef.current ||
      resultsRestrictedRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const seq = ++shareSeqRef.current;
    shareActingRef.current = true;
    setSharingMode('copy');
    setShareFeedback(null);

    try {
      const ok = await sharePort.copyText(text);
      if (!isStillValidShare(activeScope, startEpoch, seq)) return;
      setShareFeedback(
        ok
          ? { tone: 'info', text: t('meetings.detail.next.copied') }
          : { tone: 'danger', text: t('meetings.detail.next.copyFailed') },
      );
    } catch {
      if (isStillValidShare(activeScope, startEpoch, seq)) {
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.next.copyFailed') });
      }
    } finally {
      if (scopeRef.current === activeScope && shareSeqRef.current === seq) {
        shareActingRef.current = false;
        if (mountedRef.current) {
          setSharingMode(null);
        }
      }
    }
  }

  async function handleShareText(text: string, title: string) {
    if (
      !text ||
      shareActingRef.current ||
      !hasValidScopeRef.current ||
      !eligibleRef.current ||
      accessRevokedRef.current ||
      resultsRestrictedRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const seq = ++shareSeqRef.current;
    shareActingRef.current = true;
    setSharingMode('share');
    setShareFeedback(null);

    try {
      const outcome = await sharePort.shareText({ title: title || undefined, message: text });
      if (!isStillValidShare(activeScope, startEpoch, seq)) return;
      if (outcome === 'shared') {
        setShareFeedback({ tone: 'info', text: t('meetings.detail.next.shared') });
        return;
      }
      if (outcome === 'dismissed') {
        setShareFeedback(null);
        return;
      }
      const ok = await sharePort.copyText(text);
      if (!isStillValidShare(activeScope, startEpoch, seq)) return;
      setShareFeedback(
        ok
          ? { tone: 'info', text: t('meetings.detail.next.copied') }
          : { tone: 'danger', text: t('meetings.detail.next.copyFailed') },
      );
    } catch {
      if (isStillValidShare(activeScope, startEpoch, seq)) {
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.next.copyFailed') });
      }
    } finally {
      if (scopeRef.current === activeScope && shareSeqRef.current === seq) {
        shareActingRef.current = false;
        if (mountedRef.current) {
          setSharingMode(null);
        }
      }
    }
  }

  async function handleRefreshStatus() {
    if (
      statusQuery.isFetching ||
      refreshingRef.current ||
      actingRef.current ||
      !hasValidScopeRef.current ||
      !eligibleRef.current ||
      accessRevokedRef.current ||
      resultsRestrictedRef.current ||
      isReadOnlyRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (
      !mountedRef.current ||
      scopeRef.current !== activeScope ||
      !isSameOnlineTenantEpoch(startEpoch)
    ) {
      return;
    }
    const seq = ++refreshSeqRef.current;
    refreshingRef.current = true;
    setRefreshing(true);
    try {
      await statusQuery.refetch();
    } catch {
      // Query errors are surfaced through statusQuery.error.
    } finally {
      if (scopeRef.current === activeScope && refreshSeqRef.current === seq) {
        refreshingRef.current = false;
        if (mountedRef.current) {
          setRefreshing(false);
        }
      }
    }
  }

  async function handleConfirmCalendarBlock() {
    if (
      !client ||
      !status ||
      !hasValidScope ||
      !hasValidScopeRef.current ||
      !eligible ||
      !eligibleRef.current ||
      isReadOnly ||
      isReadOnlyRef.current ||
      accessRevokedRef.current ||
      resultsRestrictedRef.current ||
      actingRef.current ||
      parsedMinute === null ||
      activeDay === ''
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (
      !mountedRef.current ||
      scopeRef.current !== activeScope ||
      !isSameOnlineTenantEpoch(startEpoch)
    ) {
      return;
    }
    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    setShareFeedback(null);

    try {
      const outcome = await confirmNextMeeting(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              mountedRef.current &&
              scopeRef.current === activeScope &&
              requestSeqRef.current === seq &&
              hasValidScopeRef.current &&
              eligibleRef.current &&
              !accessRevokedRef.current &&
              !resultsRestrictedRef.current &&
              !isReadOnlyRef.current &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId: normalizedMeetingId,
          day: activeDay,
          startMinute: parsedMinute,
          lengthMinutes: safeLengthMinutes,
          confirmed: true,
          role,
          isRecorder,
          accessRevoked,
        },
      );

      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        requestSeqRef.current !== seq ||
        !hasValidScopeRef.current ||
        !eligibleRef.current ||
        accessRevokedRef.current ||
        resultsRestrictedRef.current ||
        isReadOnlyRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }

      if (!outcome.ok) {
        setConfirmedResult(null);
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeStatusQuery(statusQueryKey, qc);
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          purgeStatusQuery(statusQueryKey, qc);
          onMeetingNotFoundRef.current();
          return;
        }
        setSubmitError(formatNextActionError(outcome));
        if (
          (outcome.reason === 'next-meeting-date-invalid' ||
            outcome.reason === 'next-meeting-slot-busy') &&
          mountedRef.current &&
          scopeRef.current === activeScope &&
          requestSeqRef.current === seq &&
          hasValidScopeRef.current &&
          eligibleRef.current &&
          !accessRevokedRef.current &&
          !resultsRestrictedRef.current &&
          !isReadOnlyRef.current &&
          isSameOnlineTenantEpoch(startEpoch)
        ) {
          try {
            await statusQuery.refetch();
          } catch {
            // Query errors are surfaced through statusQuery.error.
          }
        }
        return;
      }

      setConfirmedResult(outcome.value);
      const userScopeKey = normalizedUserId;
      try {
        await Promise.all([
          qc.invalidateQueries({
            queryKey: ['meetings', 'agenda', serverUrl, orgSlug, userScopeKey],
          }),
          qc.invalidateQueries({
            queryKey: ['meetings', 'prep', serverUrl, orgSlug, userScopeKey],
          }),
        ]);
      } catch {
        // Best-effort cache invalidation: keep confirmed calendar result visible.
      }
      if (
        mountedRef.current &&
        scopeRef.current === activeScope &&
        requestSeqRef.current === seq &&
        hasValidScopeRef.current &&
        eligibleRef.current &&
        !accessRevokedRef.current &&
        !resultsRestrictedRef.current &&
        !isReadOnlyRef.current &&
        isSameOnlineTenantEpoch(startEpoch)
      ) {
        try {
          await statusQuery.refetch();
        } catch {
          // Query errors are surfaced through statusQuery.error.
        }
      }
    } catch {
      if (
        mountedRef.current &&
        scopeRef.current === activeScope &&
        requestSeqRef.current === seq &&
        hasValidScopeRef.current &&
        eligibleRef.current &&
        !accessRevokedRef.current &&
        !resultsRestrictedRef.current &&
        !isReadOnlyRef.current &&
        isSameOnlineTenantEpoch(startEpoch)
      ) {
        setConfirmedResult(null);
        setSubmitError(t(safeMeetingErrorKey('refused')));
      }
    } finally {
      if (scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        if (mountedRef.current) {
          setSubmitting(false);
        }
      }
    }
  }

  // Loading state while fetching next-meeting status online.
  if (!isReadOnly && (statusQuery.isPending || (isStaleQueryError && statusQuery.isFetching))) {
    return (
      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
        ]}
      >
        <SectionHeading>{t('meetings.detail.next.title')}</SectionHeading>
        <View
          accessibilityLiveRegion="polite"
          style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
        >
          <ActivityIndicator
            accessibilityRole="progressbar"
            accessibilityLabel={t('meetings.detail.next.refresh')}
            color={palette.primary}
          />
          <Body tone="muted">{t('meetings.detail.next.refresh')}</Body>
        </View>
      </View>
    );
  }

  // Calendar disconnected / no proposed slots / offline / load error: show 1-tap open-items agenda fallback when open items exist,
  // or a compact retryable error card when loading failed and open items are empty.
  if (isReadOnly || activeQueryError !== null || !status || !hasOptions) {
    if (effectiveAgenda.length === 0) {
      if (activeQueryErrorText !== null) {
        return (
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
            ]}
          >
            <View style={styles.row}>
              <View style={{ flex: 1 }}>
                <SectionHeading>{t('meetings.detail.next.title')}</SectionHeading>
              </View>
              <SecondaryButton
                label={t('meetings.detail.next.refresh')}
                busy={refreshBusy}
                disabled={statusQuery.isFetching || refreshing || submitting}
                onPress={() => void handleRefreshStatus()}
              />
            </View>
            <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">
              <Body tone="danger">{activeQueryErrorText}</Body>
            </Banner>
          </View>
        );
      }
      return null;
    }
    const fallbackText = formatNextMeetingOpenItemsFallbackText({
      title: effectiveTitle,
      agendaTitle: t('meetings.detail.next.agendaTitle'),
      agenda: effectiveAgenda,
    });
    const fallbackNote = isReadOnly
      ? t('meetings.detail.next.fallbackOfflineDesc')
      : activeQueryError !== null
        ? t('meetings.detail.next.fallbackErrorDesc')
        : t('meetings.detail.next.fallbackDesc');

    return (
      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
        ]}
      >
        <View style={styles.row}>
          <View style={{ flex: 1 }}>
            <SectionHeading>{t('meetings.detail.next.fallbackTitle')}</SectionHeading>
          </View>
          {!isReadOnly ? (
            <SecondaryButton
              label={t('meetings.detail.next.refresh')}
              busy={refreshBusy}
              disabled={statusQuery.isFetching || refreshing || submitting}
              onPress={() => void handleRefreshStatus()}
            />
          ) : null}
        </View>

        <Body tone="muted">{fallbackNote}</Body>

        {activeQueryErrorText ? (
          <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">
            <Body tone="danger">{activeQueryErrorText}</Body>
          </Banner>
        ) : null}

        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.next.agendaTitle')}
          </Text>
          {effectiveAgenda.map((item, idx) => (
            <Body key={`fallback-agenda-${idx}`}>{`- ${item}`}</Body>
          ))}
        </View>

        <View style={styles.actionsRow}>
          <SecondaryButton
            label={t('meetings.detail.next.copyAgenda')}
            busy={sharingMode === 'copy'}
            disabled={fallbackText === '' || shareActing}
            onPress={() => void handleCopyText(fallbackText)}
          />
          <SecondaryButton
            label={t('meetings.detail.next.shareAgenda')}
            busy={sharingMode === 'share'}
            disabled={fallbackText === '' || shareActing}
            onPress={() => void handleShareText(fallbackText, effectiveTitle)}
          />
        </View>

        {shareFeedback ? (
          <Banner
            tone={shareFeedback.tone === 'danger' ? 'danger' : 'info'}
            accessibilityRole={shareFeedback.tone === 'danger' ? 'alert' : 'summary'}
            accessibilityLiveRegion={shareFeedback.tone === 'danger' ? 'assertive' : 'polite'}
          >
            <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
              {shareFeedback.text}
            </Body>
          </Banner>
        ) : null}
      </View>
    );
  }

  const dayLabel = formatIsoDayForLocale(activeDay, locale);
  const blocked = parsedMinute === null || activeDay === '' || submitting;
  const inviteText =
    parsedMinute !== null
      ? formatNextMeetingInviteText({
          title: effectiveTitle,
          dayLabel,
          minute: parsedMinute,
          agendaTitle: t('meetings.detail.next.agendaTitle'),
          agenda: effectiveAgenda,
        })
      : '';

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={styles.row}>
        <View style={{ flex: 1 }}>
          <SectionHeading>{t('meetings.detail.next.title')}</SectionHeading>
        </View>
        <SecondaryButton
          label={t('meetings.detail.next.refresh')}
          busy={refreshBusy}
          disabled={statusQuery.isFetching || refreshing || submitting}
          onPress={() => void handleRefreshStatus()}
        />
      </View>

      <Body tone="muted">
        {resolved.suggested
          ? t('meetings.detail.next.descSuggested')
          : t('meetings.detail.next.desc')}
      </Body>

      <View style={{ gap: 6 }}>
        <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
          {t('meetings.detail.next.dayLabel')}
        </Text>
        <View style={styles.actionsRow}>
          {resolved.options.map((opt) => {
            const label = formatIsoDayForLocale(opt.day, locale);
            const chipLabel = resolved.suggested
              ? t('meetings.detail.next.suggestedDay', { day: label })
              : label;
            return (
              <ChoiceChip
                key={opt.day}
                label={chipLabel}
                selected={opt.day === activeDay}
                disabled={submitting}
                onPress={() => {
                  setPickedDay(opt.day);
                  if (opt.startMinute !== null) {
                    setTimeText(formatNextMeetingClock(opt.startMinute));
                  }
                  markEdited();
                }}
              />
            );
          })}
        </View>
      </View>

      {chosenOption?.itemTitle ? (
        <Body tone="muted">
          {t('meetings.detail.next.fromItem', { item: chosenOption.itemTitle })}
        </Body>
      ) : null}

      {resolved.suggested ? (
        <Body tone="muted">{t('meetings.detail.next.suggestedNote')}</Body>
      ) : null}

      <View style={{ gap: 6 }}>
        <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
          {t('meetings.detail.next.timeLabel')}
        </Text>
        <View style={styles.actionsRow}>
          <TextInput
            accessibilityLabel={t('meetings.detail.next.timeLabel')}
            value={timeText}
            editable={!submitting}
            maxLength={5}
            keyboardType="numbers-and-punctuation"
            placeholder="09:00"
            placeholderTextColor={palette.muted}
            onChangeText={(val) => {
              setTimeText(val);
              markEdited();
            }}
            style={[
              styles.input,
              {
                minWidth: 112,
                borderColor: parsedMinute === null ? palette.danger : palette.border,
                color: palette.text,
                backgroundColor: palette.background,
              },
            ]}
          />
          <SecondaryButton
            label={t('meetings.detail.next.timeMinus15')}
            accessibilityLabel={t('meetings.detail.next.timeMinus15A11y')}
            disabled={submitting}
            onPress={() => {
              const base = parsedMinute ?? chosenOption?.startMinute ?? status.startMinute;
              setTimeText(formatNextMeetingClock(shiftNextMeetingMinute(base, -15)));
              markEdited();
            }}
          />
          <SecondaryButton
            label={t('meetings.detail.next.timePlus15')}
            accessibilityLabel={t('meetings.detail.next.timePlus15A11y')}
            disabled={submitting}
            onPress={() => {
              const base = parsedMinute ?? chosenOption?.startMinute ?? status.startMinute;
              setTimeText(formatNextMeetingClock(shiftNextMeetingMinute(base, 15)));
              markEdited();
            }}
          />
        </View>
      </View>

      <View style={{ gap: 6 }}>
        <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
          {t('meetings.detail.next.lengthLabel')}
        </Text>
        <View style={styles.actionsRow}>
          {lengthOptions.map((mins) => (
            <ChoiceChip
              key={mins}
              label={t('meetings.detail.next.minutes', { n: String(mins) })}
              selected={safeLengthMinutes === mins}
              disabled={submitting}
              onPress={() => {
                userEditedLengthRef.current = true;
                setLengthMinutes(normalizeNextMeetingLengthMinutes(mins));
                markEdited();
              }}
            />
          ))}
        </View>
      </View>

      <View style={{ gap: 6 }}>
        <Body tone="muted">
          {t('meetings.detail.next.calendarTitle', { title: safeStatusTitle || safeMeetingTitle })}
        </Body>
        <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
          {t('meetings.detail.next.inviteTitleLabel')}
        </Text>
        <TextInput
          accessibilityLabel={t('meetings.detail.next.inviteTitleLabel')}
          value={inviteTitle}
          editable={!submitting}
          maxLength={NEXT_MEETING_TITLE_MAX}
          placeholder={safeStatusTitle || safeMeetingTitle}
          placeholderTextColor={palette.muted}
          onChangeText={(val) => {
            userEditedTitleRef.current = true;
            setInviteTitle(sanitizeHermesEditableLine(val));
            setShareFeedback(null);
          }}
          style={[
            styles.input,
            {
              borderColor: palette.border,
              color: palette.text,
              backgroundColor: palette.background,
            },
          ]}
        />
      </View>

      {effectiveAgenda.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.next.agendaTitle')}
          </Text>
          {effectiveAgenda.map((item, idx) => (
            <Body key={`next-agenda-${idx}`}>{`- ${item}`}</Body>
          ))}
        </View>
      ) : (
        <Body tone="muted">{t('meetings.detail.next.agendaNone')}</Body>
      )}

      <Body tone="muted">{t('meetings.detail.next.effect')}</Body>

      {parsedMinute === null ? (
        <Banner tone="warn" accessibilityRole="alert" accessibilityLiveRegion="polite">
          <Body tone="warning">{t('meetings.detail.next.needTime')}</Body>
        </Banner>
      ) : null}

      <View style={styles.actionsRow}>
        <PrimaryButton
          label={
            submitting
              ? t('meetings.detail.next.confirming')
              : t('meetings.detail.next.confirm')
          }
          busy={submitting}
          disabled={blocked}
          onPress={() => void handleConfirmCalendarBlock()}
        />
        <SecondaryButton
          label={t('meetings.detail.next.copyInvite')}
          busy={sharingMode === 'copy'}
          disabled={inviteText === '' || submitting || shareActing}
          onPress={() => void handleCopyText(inviteText)}
        />
        <SecondaryButton
          label={t('meetings.detail.next.shareInvite')}
          busy={sharingMode === 'share'}
          disabled={inviteText === '' || submitting || shareActing}
          onPress={() => void handleShareText(inviteText, effectiveTitle)}
        />
      </View>

      {submitError ? (
        <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">
          <Body tone="danger">{submitError}</Body>
        </Banner>
      ) : null}

      {confirmedResult ? (
        <Banner tone="info" accessibilityLiveRegion="polite">
          <View style={{ gap: 4 }}>
            <View style={{ alignSelf: 'flex-start' }}>
              <Badge
                label={
                  confirmedResult.alreadyAdded
                    ? t('meetings.detail.next.alreadyAdded')
                    : t('meetings.detail.next.saved')
                }
                tone="success"
              />
            </View>
          </View>
        </Banner>
      ) : chosenOption?.added ? (
        <Body tone="muted">{t('meetings.detail.next.onCalendar')}</Body>
      ) : null}

      {shareFeedback ? (
        <Banner
          tone={shareFeedback.tone === 'danger' ? 'danger' : 'info'}
          accessibilityRole={shareFeedback.tone === 'danger' ? 'alert' : 'summary'}
          accessibilityLiveRegion={shareFeedback.tone === 'danger' ? 'assertive' : 'polite'}
        >
          <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
            {shareFeedback.text}
          </Body>
        </Banner>
      ) : null}
    </View>
  );
}
