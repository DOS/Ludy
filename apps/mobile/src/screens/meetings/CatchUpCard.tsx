// SPDX-License-Identifier: AGPL-3.0-only
// Reader Catch-Up Card for MeetingDetailScreen (issue #9775, Refs #4889, Slice 3x):
// Rendered only for non-recorder, non-viewer readers on published minutes.
// Loads `meetings.catchUp.status` once (`staleTime: Infinity`, `refetchOnWindowFocus: false` since
// `sensitive: true`), always displaying deterministic "Việc của bạn" (`yourItems`, max 25) even when
// AI is off, plus optional 1-tap "Cập nhật nhanh cho tôi" (`meetings.catchUp.write`) with citations.
// Hardening (#11357): fail closed on a blank or mismatched bound user, purge the sensitive
// `['meetings', 'catch-up', ...]` React Query cache on revocation, redaction, sign-out and scope
// change, UTC+7 day fallback on minimal Hermes runtimes, Hermes-safe text scrubbing with item
// dedupe and numeric bounds, alert live regions, and Vy/Copy/Share mutual exclusion.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import type { SharePort } from '../../platform/share.ts';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  clampCatchUpRetryAfter,
  isBoundCatchUpUser,
  normalizeCatchUpUserId,
  safeCatchUpCount,
  sanitizeCatchUpAnswer,
  sanitizeCatchUpItems,
  todayVietnamIso,
} from './catch-up-hardening.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  loadMeetingCatchUpStatus,
  writeMeetingCatchUp,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  canViewCatchUpCard,
  catchUpRunErrorCodeKey,
  classifyCatchUpItemUrgency,
  formatAskEstimateCost,
  formatCatchUpPlainText,
  safeMeetingErrorKey,
  type CatchUpAnswer,
  type CatchUpStatus,
} from './model.ts';

interface CatchUpCardProps {
  meetingId: string;
  meetingTitle: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  hasPublishedMinutes: boolean;
  resultsRestricted: boolean;
  locale: Locale;
  aiEnabled: boolean;
  isReadOnly: boolean;
  hasLiveDetail: boolean;
  accessRevoked: boolean;
  sharePort: SharePort;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  epoch?: number;
  scope?: string;
  staleSession?: true;
};

const CATCH_UP_QUERY_ROOT = ['meetings', 'catch-up'] as const;

function staleSessionError(): QueryReasonError {
  return Object.assign(new Error('stale-session'), { staleSession: true as const });
}

function isStaleSessionError(err: QueryReasonError | null | undefined): boolean {
  if (!err || err.reason) return false;
  return err.staleSession === true || err.message === 'stale-session';
}

function formatNumberForLocale(value: number, locale: Locale): string {
  try {
    return new Intl.NumberFormat(locale === 'vi' ? 'vi-VN' : 'en-US').format(value);
  } catch {
    return String(value);
  }
}

function formatCatchUpActionError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  const retryAfter = clampCatchUpRetryAfter(outcome.retryAfterSeconds);
  if (
    (outcome.reason === 'rate-limited' || outcome.reason === 'catch-up-busy') &&
    retryAfter !== null
  ) {
    return t('meetings.detail.catchUp.error.busyWait', {
      seconds: String(retryAfter),
    });
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

export function CatchUpCard(props: CatchUpCardProps) {
  const {
    meetingId,
    meetingTitle,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    hasPublishedMinutes,
    resultsRestricted,
    locale,
    aiEnabled,
    isReadOnly,
    hasLiveDetail,
    accessRevoked,
    sharePort,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const queryClient = useQueryClient();
  const normalizedMeetingId = meetingId.trim().toLowerCase();
  const normalizedUserId = normalizeCatchUpUserId(userId);
  const currentScope = `${serverUrl}:${orgSlug}:${normalizedUserId}:${normalizedMeetingId}`;

  const eligible = canViewCatchUpCard({
    isRecorder,
    role,
    hasPublishedMinutes,
    resultsRestricted,
    accessRevoked,
  });

  const [vyLoading, setVyLoading] = useState(false);
  const [vyAnswer, setVyAnswer] = useState<CatchUpAnswer | null>(null);
  const [vyError, setVyError] = useState<string | null>(null);
  const [sharingMode, setSharingMode] = useState<'copy' | 'share' | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [shareFeedback, setShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const catchUpActingRef = useRef(false);
  const catchUpSeqRef = useRef(0);
  const shareActingRef = useRef(false);
  const shareSeqRef = useRef(0);
  const retryActingRef = useRef(false);
  const retrySeqRef = useRef(0);
  const scopeRef = useRef(currentScope);
  const eligibleRef = useRef(eligible);
  const aiEnabledRef = useRef(aiEnabled);
  const isReadOnlyRef = useRef(isReadOnly);
  const hasLiveDetailRef = useRef(hasLiveDetail);
  const accessRevokedRef = useRef(accessRevoked);
  const resultsRestrictedRef = useRef(resultsRestricted);
  const isRedactedRef = useRef(false);
  const staleQueryErrorRef = useRef<Error | null>(null);
  const staleAutoRetriedErrRef = useRef<Error | null>(null);
  const isFetchingRef = useRef(false);
  const refetchRef = useRef<() => Promise<unknown>>(async () => undefined);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  // Scope whose read ended in auth/module-disabled/not-found: its cache entry is purged and the
  // query stays disabled for it (so the purge cannot loop into a refetch) until Retry, a scope
  // change or a session reset.
  const [terminal, setTerminal] = useState<{
    scope: string;
    reason: MeetingActionFailureReason;
  } | null>(null);

  function resetCardState() {
    catchUpActingRef.current = false;
    shareActingRef.current = false;
    retryActingRef.current = false;
    catchUpSeqRef.current += 1;
    shareSeqRef.current += 1;
    retrySeqRef.current += 1;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    staleAutoRetriedErrRef.current = null;
    if (!mountedRef.current) return;
    setVyLoading(false);
    setSharingMode(null);
    setRetrying(false);
    setVyAnswer(null);
    setVyError(null);
    setShareFeedback(null);
    setTerminal(null);
  }

  function isSameOnlineTenant(): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isBoundCatchUpUser(bound, normalizedUserId)
    );
  }

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    return meetingsCache.epoch() === startEpoch && isSameOnlineTenant();
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      catchUpActingRef.current = false;
      shareActingRef.current = false;
      retryActingRef.current = false;
      catchUpSeqRef.current += 1;
      shareSeqRef.current += 1;
      retrySeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    eligibleRef.current = eligible;
    aiEnabledRef.current = aiEnabled;
    isReadOnlyRef.current = isReadOnly;
    hasLiveDetailRef.current = hasLiveDetail;
    accessRevokedRef.current = accessRevoked;
    resultsRestrictedRef.current = resultsRestricted;
  }, [eligible, aiEnabled, isReadOnly, hasLiveDetail, accessRevoked, resultsRestricted]);

  const statusQueryKey = useMemo(
    () =>
      [...CATCH_UP_QUERY_ROOT, serverUrl, orgSlug, normalizedUserId, normalizedMeetingId] as const,
    [serverUrl, orgSlug, normalizedUserId, normalizedMeetingId],
  );

  useEffect(() => {
    scopeRef.current = currentScope;
    resetCardState();
  }, [currentScope]);

  useEffect(() => {
    if (accessRevoked || resultsRestricted || !eligible) {
      resetCardState();
      queryClient.removeQueries({ queryKey: statusQueryKey, exact: true });
    }
  }, [accessRevoked, resultsRestricted, eligible, queryClient, statusQueryKey]);

  useEffect(() => {
    if (isReadOnly) {
      resetCardState();
    }
  }, [isReadOnly]);

  useEffect(() => {
    if (!aiEnabled) {
      catchUpActingRef.current = false;
      catchUpSeqRef.current += 1;
      if (mountedRef.current) {
        setVyLoading(false);
        setVyAnswer(null);
        setVyError(null);
      }
    }
  }, [aiEnabled]);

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
      const sameOnlineTenant =
        !epochChanged &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        isBoundCatchUpUser(bound, normalizedUserId);
      if (!sameOnlineTenant) {
        resetCardState();
        // Sign-out, account/org switch or cache-epoch bump: drop this user's cached catch-ups.
        queryClient.removeQueries({
          queryKey: [...CATCH_UP_QUERY_ROOT, serverUrl, orgSlug, normalizedUserId],
        });
      }
      const staleErr = staleQueryErrorRef.current;
      if (
        mountedRef.current &&
        staleErr !== null &&
        staleAutoRetriedErrRef.current !== staleErr &&
        !isFetchingRef.current &&
        eligibleRef.current &&
        hasLiveDetailRef.current &&
        !accessRevokedRef.current &&
        !resultsRestrictedRef.current &&
        !isReadOnlyRef.current &&
        isSameOnlineTenant()
      ) {
        staleAutoRetriedErrRef.current = staleErr;
        void refetchRef.current();
      }
    });
  }, [serverUrl, orgSlug, normalizedUserId, queryClient]);

  // Sensitive read (`sensitive: true`): fetch once per mount/invalidation, never refetch on window focus.
  const statusQuery = useQuery<CatchUpStatus, QueryReasonError>({
    queryKey: statusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const startScope = currentScope;
      if (
        signal?.aborted ||
        !isSameOnlineTenantEpoch(startEpoch) ||
        !eligibleRef.current ||
        accessRevokedRef.current ||
        resultsRestrictedRef.current ||
        isReadOnlyRef.current
      ) {
        throw staleSessionError();
      }
      const outcome = await loadMeetingCatchUpStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              !signal?.aborted &&
              mountedRef.current &&
              scopeRef.current === startScope &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          role,
          isRecorder,
          hasPublishedMinutes,
          resultsRestricted,
          accessRevoked,
        },
      );
      if (
        signal?.aborted ||
        !mountedRef.current ||
        scopeRef.current !== startScope ||
        !isSameOnlineTenantEpoch(startEpoch) ||
        !eligibleRef.current ||
        accessRevokedRef.current ||
        resultsRestrictedRef.current ||
        isReadOnlyRef.current
      ) {
        throw staleSessionError();
      }
      if (!outcome.ok) {
        const err: QueryReasonError = Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: clampCatchUpRetryAfter(outcome.retryAfterSeconds),
          epoch: startEpoch,
          scope: startScope,
        });
        throw err;
      }
      if (outcome.value.meetingId.trim().toLowerCase() !== normalizedMeetingId) {
        const err: QueryReasonError = Object.assign(new Error('refused'), {
          reason: 'refused' as const,
          retryAfterSeconds: null,
          epoch: startEpoch,
          scope: startScope,
        });
        throw err;
      }
      return outcome.value;
    },
    enabled:
      eligible &&
      hasLiveDetail &&
      !isReadOnly &&
      !accessRevoked &&
      !resultsRestricted &&
      normalizedUserId !== '' &&
      terminal?.scope !== currentScope,
    retry: false,
    staleTime: Infinity,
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

  const todayIso = useMemo(() => {
    void currentScope;
    void statusQuery.dataUpdatedAt;
    return todayVietnamIso();
  }, [currentScope, statusQuery.dataUpdatedAt]);

  const status =
    statusQuery.data && statusQuery.data.meetingId.trim().toLowerCase() === normalizedMeetingId
      ? statusQuery.data
      : null;
  const isRedacted = status?.reason === 'redacted';

  useEffect(() => {
    isRedactedRef.current = isRedacted;
    if (isRedacted) {
      resetCardState();
      // Keep the redacted marker (so the banner shows without a refetch loop) but drop every
      // cached item from the sensitive status payload.
      queryClient.setQueryData<CatchUpStatus>(statusQueryKey, (prev) =>
        prev && prev.yourItems.length > 0 ? { ...prev, yourItems: [] } : prev,
      );
    }
  }, [isRedacted, queryClient, statusQueryKey]);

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
        resetCardState();
        revokedErrRef.current = err;
        setTerminal({ scope: scopeRef.current, reason: err.reason });
        queryClient.removeQueries({ queryKey: statusQueryKey, exact: true });
        onScopeRevokedRef.current();
      }
    } else if (err.reason === 'not-found') {
      if (notFoundErrRef.current !== err) {
        resetCardState();
        notFoundErrRef.current = err;
        setTerminal({ scope: scopeRef.current, reason: 'not-found' });
        queryClient.removeQueries({ queryKey: statusQueryKey, exact: true });
        onMeetingNotFoundRef.current();
      }
    }
  }, [
    queryClient,
    statusQueryKey,
    statusQuery.error,
    currentScope,
    eligible,
    accessRevoked,
    resultsRestricted,
    isReadOnly,
    serverUrl,
    orgSlug,
    normalizedUserId,
  ]);

  async function handleRetryStatus() {
    if (terminal && terminal.scope === scopeRef.current) {
      // Re-enables the purged query; React Query then fetches the empty entry once.
      if (isSameOnlineTenantEpoch(meetingsCache.epoch())) setTerminal(null);
      return;
    }
    if (
      statusQuery.isFetching ||
      retryActingRef.current ||
      !eligibleRef.current ||
      accessRevokedRef.current ||
      resultsRestrictedRef.current ||
      isReadOnlyRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const startScope = scopeRef.current;
    const seq = ++retrySeqRef.current;
    retryActingRef.current = true;
    setRetrying(true);
    try {
      await statusQuery.refetch();
    } catch {
      // Query errors are surfaced through statusQuery.error.
    } finally {
      if (scopeRef.current === startScope && retrySeqRef.current === seq) {
        retryActingRef.current = false;
        if (mountedRef.current) {
          setRetrying(false);
        }
      }
    }
  }

  async function handleRunCatchUp() {
    if (
      !eligible ||
      !eligibleRef.current ||
      isReadOnly ||
      isReadOnlyRef.current ||
      !aiEnabled ||
      !aiEnabledRef.current ||
      accessRevokedRef.current ||
      resultsRestrictedRef.current ||
      isRedactedRef.current ||
      vyLoading ||
      catchUpActingRef.current ||
      shareActingRef.current
    ) {
      return;
    }
    if (!status || !status.available || isRedacted) return;

    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) return;
    const startScope = currentScope;
    const seq = ++catchUpSeqRef.current;
    catchUpActingRef.current = true;
    setVyLoading(true);
    setVyError(null);

    try {
      const outcome = await writeMeetingCatchUp(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              mountedRef.current &&
              scopeRef.current === startScope &&
              catchUpSeqRef.current === seq &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          role,
          isRecorder,
          hasPublishedMinutes,
          aiEnabled,
          resultsRestricted,
          accessRevoked,
        },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== startScope ||
        catchUpSeqRef.current !== seq ||
        !eligibleRef.current ||
        !aiEnabledRef.current ||
        isReadOnlyRef.current ||
        accessRevokedRef.current ||
        resultsRestrictedRef.current ||
        isRedactedRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        setVyAnswer(null);
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          queryClient.removeQueries({ queryKey: statusQueryKey, exact: true });
          setTerminal({ scope: startScope, reason: outcome.reason });
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          queryClient.removeQueries({ queryKey: statusQueryKey, exact: true });
          setTerminal({ scope: startScope, reason: 'not-found' });
          onMeetingNotFoundRef.current();
          return;
        }
        if (outcome.reason === 'catch-up-redacted') {
          // Minutes were redacted after the status read: drop cached items until the next read.
          queryClient.setQueryData<CatchUpStatus>(statusQueryKey, (prev) =>
            prev && prev.yourItems.length > 0 ? { ...prev, yourItems: [] } : prev,
          );
          void queryClient.invalidateQueries({ queryKey: statusQueryKey, exact: true });
        }
        setVyError(formatCatchUpActionError(outcome));
        return;
      }
      setVyError(null);
      setVyAnswer(sanitizeCatchUpAnswer(outcome.value));
    } catch {
      if (
        mountedRef.current &&
        scopeRef.current === startScope &&
        catchUpSeqRef.current === seq &&
        eligibleRef.current &&
        aiEnabledRef.current &&
        !isReadOnlyRef.current &&
        !accessRevokedRef.current &&
        !resultsRestrictedRef.current &&
        !isRedactedRef.current &&
        isSameOnlineTenantEpoch(startEpoch)
      ) {
        setVyAnswer(null);
        setVyError(t('meetings.detail.catchUp.codes.default'));
      }
    } finally {
      if (scopeRef.current === startScope && catchUpSeqRef.current === seq) {
        catchUpActingRef.current = false;
        if (mountedRef.current) {
          setVyLoading(false);
        }
      }
    }
  }

  async function handleCopyOrShare(mode: 'copy' | 'share') {
    if (
      shareActingRef.current ||
      catchUpActingRef.current ||
      vyLoading ||
      !eligible ||
      !eligibleRef.current ||
      isReadOnly ||
      isReadOnlyRef.current ||
      accessRevokedRef.current ||
      resultsRestrictedRef.current ||
      isRedacted ||
      isRedactedRef.current
    ) {
      return;
    }
    if (!status) return;
    const text = formatCatchUpPlainText({
      meetingTitle: sanitizeHermesDisplayLine(meetingTitle),
      yourItems: sanitizeCatchUpItems(status.yourItems),
      vyAnswer: sanitizeCatchUpAnswer(vyAnswer),
      locale,
    });
    if (!text) return;

    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) return;
    const startScope = currentScope;
    const seq = ++shareSeqRef.current;
    shareActingRef.current = true;
    setSharingMode(mode);
    setShareFeedback(null);

    const isStillValid = () =>
      mountedRef.current &&
      scopeRef.current === startScope &&
      shareSeqRef.current === seq &&
      eligibleRef.current &&
      !accessRevokedRef.current &&
      !resultsRestrictedRef.current &&
      !isReadOnlyRef.current &&
      !isRedactedRef.current &&
      isSameOnlineTenantEpoch(startEpoch);

    try {
      if (mode === 'copy') {
        const copied = await sharePort.copyText(text);
        if (!isStillValid()) return;
        setShareFeedback(
          copied
            ? { tone: 'info', text: t('meetings.detail.catchUp.copied') }
            : { tone: 'danger', text: t('meetings.detail.catchUp.shareUnavailable') },
        );
        return;
      }
      const result = await sharePort.shareText({
        title: t('meetings.detail.catchUp.title'),
        message: text,
      });
      if (!isStillValid()) return;
      if (result === 'shared') {
        setShareFeedback({ tone: 'info', text: t('meetings.detail.catchUp.shared') });
      } else if (result === 'unavailable') {
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.catchUp.shareUnavailable') });
      }
    } catch {
      if (isStillValid()) {
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.catchUp.shareUnavailable') });
      }
    } finally {
      if (scopeRef.current === startScope && shareSeqRef.current === seq) {
        shareActingRef.current = false;
        if (mountedRef.current) {
          setSharingMode(null);
        }
      }
    }
  }

  if (!eligible) return null;
  // No bound user: the status read is disabled, so render nothing rather than a stuck spinner.
  if (normalizedUserId === '') return null;

  if (status && (status.reason === 'is_recorder' || status.reason === 'not_published')) {
    return null;
  }

  const yourItems = status && !isRedacted ? sanitizeCatchUpItems(status.yourItems) : [];
  const shownVyAnswer = sanitizeCatchUpAnswer(vyAnswer);
  const hasShareable =
    Boolean(status && !isRedacted) &&
    (yourItems.length > 0 ||
      (shownVyAnswer?.state === 'written' && shownVyAnswer.lines.length > 0));
  const canRunVy = Boolean(status && !isRedacted && status.available && aiEnabled && !isReadOnly);
  const retryBusy = statusQuery.isFetching || retrying;
  const purgedTerminal =
    terminal !== null &&
    terminal.scope === currentScope &&
    !statusQuery.isError &&
    !statusQuery.data
      ? terminal
      : null;
  const estimateCost = status?.estimate?.cost
    ? formatAskEstimateCost(status.estimate.cost, locale)
    : null;
  const estimateTokens = status?.estimate
    ? safeCatchUpCount(status.estimate.inputTokens) + safeCatchUpCount(status.estimate.outputTokens)
    : null;

  const blockedMessage = (() => {
    if (isReadOnly) return t('meetings.detail.catchUp.blocked.offline');
    if (!status) return null;
    if (status.reason === 'redacted') return t('meetings.detail.catchUp.blocked.redacted');
    if (status.reason === 'forbidden') return t('meetings.detail.catchUp.blocked.forbidden');
    if (status.reason === 'paused') return t('meetings.detail.catchUp.blocked.paused');
    if (status.reason === 'budget') return t('meetings.detail.catchUp.blocked.budget');
    if (!aiEnabled || status.reason === 'off') return t('meetings.detail.catchUp.blocked.off');
    return null;
  })();

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={styles.row}>
        <SectionHeading>{t('meetings.detail.catchUp.title')}</SectionHeading>
        {yourItems.length > 0 ? (
          <Badge
            label={t('meetings.detail.catchUp.yourItemsTitle', { count: String(yourItems.length) })}
            tone="info"
          />
        ) : null}
      </View>
      <Body tone="muted">{t('meetings.detail.catchUp.subtitle')}</Body>

      {isReadOnly ? (
        <Banner tone="info">
          <Body tone="muted">{t('meetings.detail.catchUp.blocked.offline')}</Body>
        </Banner>
      ) : purgedTerminal ? (
        <View style={{ gap: 8 }}>
          <Banner tone="danger" accessibilityRole="alert">
            <Body tone="danger">{t(safeMeetingErrorKey(purgedTerminal.reason))}</Body>
          </Banner>
          <View style={{ alignSelf: 'flex-start' }}>
            <SecondaryButton
              label={t('meetings.prep.retry')}
              accessibilityLabel={t('meetings.prep.retry')}
              busy={retryBusy}
              disabled={retryBusy}
              onPress={() => void handleRetryStatus()}
            />
          </View>
        </View>
      ) : statusQuery.isPending ||
        (statusQuery.isError && isStaleSessionError(statusQuery.error) && statusQuery.isFetching) ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('meetings.detail.catchUp.loading')} />
          <Body tone="muted">{t('meetings.detail.catchUp.loading')}</Body>
        </View>
      ) : statusQuery.isError && !isStaleSessionError(statusQuery.error) ? (
        <View style={{ gap: 8 }}>
          <Banner tone="danger" accessibilityRole="alert">
            <Body tone="danger">
              {formatCatchUpActionError({
                reason: statusQuery.error.reason ?? 'refused',
                retryAfterSeconds: statusQuery.error.retryAfterSeconds,
              })}
            </Body>
          </Banner>
          <View style={{ alignSelf: 'flex-start' }}>
            <SecondaryButton
              label={t('meetings.prep.retry')}
              accessibilityLabel={t('meetings.prep.retry')}
              busy={retryBusy}
              disabled={retryBusy}
              onPress={() => void handleRetryStatus()}
            />
          </View>
        </View>
      ) : statusQuery.isError && isStaleSessionError(statusQuery.error) ? (
        <View style={{ alignSelf: 'flex-start' }}>
          <SecondaryButton
            label={t('meetings.prep.retry')}
            accessibilityLabel={t('meetings.prep.retry')}
            busy={retryBusy}
            disabled={retryBusy}
            onPress={() => void handleRetryStatus()}
          />
        </View>
      ) : status ? (
        <View style={{ gap: 10 }}>
          {status.reason === 'redacted' ? (
            <Banner tone="warn">
              <Body tone="warning">{t('meetings.detail.catchUp.blocked.redacted')}</Body>
            </Banner>
          ) : (
            <>
              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                  {t('meetings.detail.catchUp.yourItemsTitle', { count: String(yourItems.length) })}
                </Text>
                <Body tone="muted">{t('meetings.detail.catchUp.yourItemsHint')}</Body>
                {yourItems.length === 0 ? (
                  <Body tone="muted">{t('meetings.detail.catchUp.yourItemsEmpty')}</Body>
                ) : (
                  <View style={{ gap: 8 }}>
                    {yourItems.map((item) => {
                      const urgency = classifyCatchUpItemUrgency(item, todayIso);
                      const dueLabel = item.whenDate ?? item.when;
                      return (
                        <View
                          key={item.renderKey}
                          style={{
                            borderWidth: 1,
                            borderColor: palette.border,
                            borderRadius: 10,
                            padding: 10,
                            backgroundColor: palette.background,
                            gap: 6,
                          }}
                        >
                          <Body>{item.title}</Body>
                          <View style={styles.actionsRow}>
                            <Badge
                              label={
                                item.status === 'accepted'
                                  ? t('meetings.detail.catchUp.itemAccepted')
                                  : t('meetings.detail.catchUp.itemSuggested')
                              }
                              tone={item.status === 'accepted' ? 'success' : 'info'}
                            />
                            {urgency === 'overdue' ? (
                              <Badge
                                label={t('meetings.detail.catchUp.urgencyOverdue')}
                                tone="danger"
                              />
                            ) : urgency === 'today' ? (
                              <Badge
                                label={t('meetings.detail.catchUp.urgencyToday')}
                                tone="warn"
                              />
                            ) : null}
                            {dueLabel ? (
                              <Text style={[styles.meta, { color: palette.muted }]}>
                                {`${t('meetings.detail.catchUp.duePrefix')}: ${dueLabel}`}
                              </Text>
                            ) : null}
                            {item.who ? (
                              <Text style={[styles.meta, { color: palette.muted }]}>{item.who}</Text>
                            ) : null}
                          </View>
                        </View>
                      );
                    })}
                  </View>
                )}
              </View>

              <View
                style={{
                  borderTopWidth: 1,
                  borderTopColor: palette.border,
                  paddingTop: 10,
                  gap: 8,
                }}
              >
                <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                  {t('meetings.detail.catchUp.vyHeading')}
                </Text>

                {canRunVy ? (
                  <View style={{ gap: 6 }}>
                    {estimateCost ? (
                      <Body tone="muted">
                        {t('meetings.detail.catchUp.vyEstimateCost', { cost: estimateCost })}
                      </Body>
                    ) : estimateTokens !== null && estimateTokens > 0 ? (
                      <Body tone="muted">
                        {t('meetings.detail.catchUp.vyEstimateTokens', {
                          tokens: formatNumberForLocale(estimateTokens, locale),
                        })}
                      </Body>
                    ) : null}
                    <View style={styles.actionsRow}>
                      <PrimaryButton
                        label={
                          vyLoading
                            ? t('meetings.detail.catchUp.vyRunning')
                            : vyAnswer
                              ? t('meetings.detail.catchUp.vyAgain')
                              : t('meetings.detail.catchUp.vyButton')
                        }
                        busy={vyLoading}
                        disabled={vyLoading || isReadOnly || sharingMode !== null}
                        onPress={() => void handleRunCatchUp()}
                      />
                      {vyAnswer ? (
                        <SecondaryButton
                          label={t('meetings.detail.catchUp.hide')}
                          disabled={vyLoading || sharingMode !== null}
                          onPress={() => {
                            setVyAnswer(null);
                            setVyError(null);
                          }}
                        />
                      ) : null}
                    </View>
                  </View>
                ) : blockedMessage ? (
                  <Banner tone="info">
                    <Body tone="muted">{blockedMessage}</Body>
                  </Banner>
                ) : null}

                {vyError ? (
                  <Banner tone="danger" accessibilityRole="alert">
                    <Body tone="danger">{vyError}</Body>
                  </Banner>
                ) : null}

                {shownVyAnswer ? (
                  shownVyAnswer.state === 'failed' ? (
                    <Banner tone="danger" accessibilityRole="alert">
                      <Body tone="danger">
                        {`${t('meetings.detail.catchUp.failed')} ${t(catchUpRunErrorCodeKey(shownVyAnswer.errorCode))}`}
                      </Body>
                    </Banner>
                  ) : shownVyAnswer.state === 'none' ? (
                    <Banner tone="info">
                      <Body tone="muted">{t('meetings.detail.catchUp.empty')}</Body>
                    </Banner>
                  ) : (
                    <View
                      style={{
                        borderWidth: 1,
                        borderColor: palette.border,
                        borderRadius: 10,
                        padding: 10,
                        backgroundColor: palette.background,
                        gap: 8,
                      }}
                    >
                      <View style={styles.actionsRow}>
                        <Badge label={t('meetings.detail.catchUp.vyBadge')} tone="warn" />
                      </View>
                      <Body tone="muted">{t('meetings.detail.catchUp.vyTaintedNote')}</Body>
                      {shownVyAnswer.lines.map((line, idx) => (
                        <View
                          key={`${idx}-${line.cite.kind === 'decision' ? line.cite.index : line.cite.itemId}`}
                          style={{ gap: 4 }}
                        >
                          <Body>{`- ${line.text}`}</Body>
                          <View style={{ alignSelf: 'flex-start' }}>
                            <Badge
                              label={
                                line.cite.kind === 'decision'
                                  ? t('meetings.detail.catchUp.citeDecision', {
                                      index: String(line.cite.index),
                                    })
                                  : t('meetings.detail.catchUp.citeItem')
                              }
                              tone="info"
                            />
                          </View>
                        </View>
                      ))}
                      {shownVyAnswer.dropped > 0 ? (
                        <Body tone="muted">
                          {t('meetings.detail.catchUp.dropped', {
                            count: String(shownVyAnswer.dropped),
                          })}
                        </Body>
                      ) : null}
                    </View>
                  )
                ) : null}
              </View>

              {hasShareable ? (
                <View style={{ gap: 8 }}>
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('meetings.detail.catchUp.copyButton')}
                      accessibilityLabel={t('meetings.detail.catchUp.copyButton')}
                      busy={sharingMode === 'copy'}
                      disabled={sharingMode !== null || vyLoading}
                      onPress={() => void handleCopyOrShare('copy')}
                    />
                    <SecondaryButton
                      label={t('meetings.detail.catchUp.shareButton')}
                      accessibilityLabel={t('meetings.detail.catchUp.shareButton')}
                      busy={sharingMode === 'share'}
                      disabled={sharingMode !== null || vyLoading}
                      onPress={() => void handleCopyOrShare('share')}
                    />
                  </View>
                  {shareFeedback ? (
                    <Banner
                      tone={shareFeedback.tone === 'danger' ? 'danger' : 'info'}
                      accessibilityLiveRegion="polite"
                    >
                      <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                        {shareFeedback.text}
                      </Body>
                    </Banner>
                  ) : null}
                </View>
              ) : null}
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}
