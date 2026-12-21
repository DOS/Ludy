// SPDX-License-Identifier: AGPL-3.0-only
// Meeting-Level Pre-Meeting Context Brief card (issue #9756, #11316, Refs #4889, Slice 3u):
// Backed by `meetings.brief.facts` (deterministic, zero AI, works 100% with AI off) plus optional
// lazy opt-in Vy 2-3 sentence recap (`meetings.brief.status` + `meetings.brief.write`, completely
// skipped when AI is off). Displays numbered prior series decisions, open items, CRM deals,
// supplier payables/bills, customer receivables/invoices, and eSign contracts/obligations, with
// 1-tap Copy/Share deterministic prep brief (omitting stale Vy recaps and zero raw UUIDs).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import type { SharePort } from '../../platform/share.ts';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  LinkButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadMeetingBriefFacts,
  loadMeetingBriefStatus,
  writeMeetingBrief,
  type MeetingActionFailureReason,
} from './actions.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  briefRunErrorCodeKey,
  buildMeetingBriefLines,
  canViewMeetingBrief,
  digestItemDueDate,
  formatAskEstimateCost,
  formatBriefMoneyDisplay,
  formatIsoDayForLocale,
  formatMeetingBriefPrepPlainText,
  meetingBriefBlockedReason,
  meetingBriefPageFactsKey,
  resolveMeetingBriefItemOwnerLabel,
  safeMeetingErrorKey,
  type MeetingBriefAnswer,
  type MeetingBriefFacts,
  type MeetingBriefLineKind,
  type MeetingBriefStatus,
  type OrgMemberSummary,
} from './model.ts';

export const UNBOUND_BRIEF_USER_KEY = '__unbound__' as const;

export type BriefQueryBucket = 'brief-facts' | 'brief-status';

/** Normalizes a meeting identifier by trimming whitespace and lowercasing (#11316). */
export function normalizeBriefMeetingId(meetingId: string | null | undefined): string {
  return typeof meetingId === 'string' ? meetingId.trim().toLowerCase() : '';
}

/**
 * Fail-closed user binding check: requires a non-empty trimmed userId and an
 * exact trimmed match against session.boundUserId() (#11316).
 */
export function isStrictlyBoundBriefUser(
  bound: string | null | undefined,
  userId: string | null | undefined,
): boolean {
  if (userId === null || typeof userId !== 'string' || typeof bound !== 'string') {
    return false;
  }
  const trimmedUser = userId.trim();
  const trimmedBound = bound.trim();
  return (
    trimmedUser.length > 0 &&
    trimmedBound.length > 0 &&
    (bound === userId || trimmedBound === trimmedUser)
  );
}

/** Builds the normalized React Query key for brief facts or brief status (#11316). */
export function buildBriefQueryKey(
  bucket: BriefQueryBucket,
  input: {
    serverUrl: string;
    orgSlug: string;
    userId: string | null | undefined;
    meetingId: string;
  },
) {
  const normalizedUserId =
    input.userId !== null && typeof input.userId === 'string' ? input.userId.trim() : '';
  const userSegment =
    normalizedUserId.length > 0 ? normalizedUserId : UNBOUND_BRIEF_USER_KEY;
  return [
    'meetings',
    bucket,
    input.serverUrl,
    input.orgSlug,
    userSegment,
    normalizeBriefMeetingId(input.meetingId),
  ] as const;
}

/**
 * Builds a tenant-scoped React Query filter for purging brief-facts or brief-status
 * queries across an org (revocation / tenant / user / epoch change) or for a single
 * meeting (read-only / not-found / meeting switch) (#11316).
 */
export function createBriefQueryPurgeFilter(
  bucket: BriefQueryBucket,
  scope: {
    serverUrl: string;
    orgSlug: string;
    meetingId?: string;
  },
) {
  if (scope.meetingId === undefined) {
    return {
      queryKey: ['meetings', bucket, scope.serverUrl, scope.orgSlug] as const,
    };
  }
  const targetMeetingId = normalizeBriefMeetingId(scope.meetingId);
  return {
    queryKey: ['meetings', bucket, scope.serverUrl, scope.orgSlug] as const,
    predicate: (query: { queryKey: readonly unknown[] }) =>
      Array.isArray(query.queryKey) && query.queryKey[5] === targetMeetingId,
  };
}

/** Sanitizes a single display line using Hermes-safe UTF-16 code-point scrubbing (#11316). */
export function sanitizeBriefSingleLine(raw: unknown): string {
  return sanitizeHermesDisplayLine(raw);
}

/**
 * Sanitizes multiline display text (decisions, open items, Vy sentences) line-by-line
 * via Hermes-safe scrubbing while preserving intentional line breaks (#11316).
 */
export function sanitizeBriefMultiline(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => sanitizeHermesDisplayLine(line))
    .filter((line) => line.length > 0)
    .join('\n');
}

/**
 * Sanitizes formatted plain-text prep brief for clipboard/share while preserving
 * blank lines between sections and stripping control/BiDi/lone-surrogate characters (#11316).
 */
export function sanitizeBriefPrepShareText(raw: string): string {
  if (raw.length === 0) return '';
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => (line.trim().length === 0 ? '' : sanitizeHermesDisplayLine(line)))
    .join('\n')
    .trim();
}

export interface MeetingBriefCardProps {
  meetingId: string;
  meetingTitle: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  aiEnabled: boolean;
  orgMembers: readonly OrgMemberSummary[];
  isReadOnly: boolean;
  hasLiveDetail: boolean;
  accessRevoked: boolean;
  sharePort: SharePort;
  onOpenMeeting?: (meetingId: string) => void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

export type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  epoch?: number;
  scope?: string;
  staleSession?: true;
};

function createStaleSessionError(startEpoch: number, activeScope: string): QueryReasonError {
  return Object.assign(new Error('stale-session'), {
    staleSession: true as const,
    epoch: startEpoch,
    scope: activeScope,
  });
}

export function isStaleBriefSessionError(err: QueryReasonError | null | undefined): boolean {
  return Boolean(
    err && (err.staleSession === true || (err.message === 'stale-session' && !err.reason)),
  );
}

function formatNumberForLocale(value: number, locale: Locale): string {
  try {
    return new Intl.NumberFormat(locale === 'vi' ? 'vi-VN' : 'en-US').format(value);
  } catch {
    return String(value);
  }
}

function formatBriefActionError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  if (
    (outcome.reason === 'rate-limited' || outcome.reason === 'brief-busy') &&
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

export function FactNumberPill(props: { n: number; locale: Locale }) {
  const palette = usePalette();
  const a11yLabel = props.locale === 'en' ? `Fact ${props.n}` : `Mục ${props.n}`;
  return (
    <View
      accessible
      accessibilityLabel={a11yLabel}
      style={{
        minWidth: 26,
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 6,
        backgroundColor: palette.badgeBg,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Text
        importantForAccessibility="no"
        style={{ fontSize: 12, fontWeight: '700', color: palette.badgeText }}
      >
        {`[${props.n}]`}
      </Text>
    </View>
  );
}

export function MeetingBriefCard(props: MeetingBriefCardProps) {
  const {
    meetingId,
    meetingTitle,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    aiEnabled,
    orgMembers,
    isReadOnly,
    hasLiveDetail,
    accessRevoked,
    sharePort,
    onOpenMeeting,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const queryClient = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const normalizedMeetingId = normalizeBriefMeetingId(meetingId);
  const normalizedUserId = userId !== null && typeof userId === 'string' ? userId.trim() : '';
  const hasValidScopeIds =
    serverUrl.trim().length > 0 &&
    orgSlug.trim().length > 0 &&
    normalizedUserId.length > 0 &&
    normalizedMeetingId.length > 0;
  const currentScope = `${serverUrl}\0${orgSlug}\0${normalizedUserId}\0${normalizedMeetingId}`;
  const eligible = canViewMeetingBrief({ role, accessRevoked });
  const hasStrictUserBinding =
    hasValidScopeIds && isStrictlyBoundBriefUser(session.boundUserId(), userId);

  const [vyLoading, setVyLoading] = useState(false);
  const [vyAnswer, setVyAnswer] = useState<MeetingBriefAnswer | null>(null);
  const [vyError, setVyError] = useState<string | null>(null);
  const [copyShareMode, setCopyShareMode] = useState<'copy' | 'share' | null>(null);
  const [shareFeedback, setShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);
  const [factsRetryActing, setFactsRetryActing] = useState(false);
  const [statusRetryActing, setStatusRetryActing] = useState(false);
  const [, setSessionBindRevision] = useState(0);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const copyShareBusyRef = useRef(false);
  const factsRetryActingRef = useRef(false);
  const statusRetryActingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const shareSeqRef = useRef(0);
  const factsRetrySeqRef = useRef(0);
  const statusRetrySeqRef = useRef(0);
  const sessionEpochRef = useRef(meetingsCache.epoch());
  const scopeRef = useRef(currentScope);
  const prevScopeInfoRef = useRef<{
    scope: string;
    serverUrl: string;
    orgSlug: string;
    userId: string;
    meetingId: string;
  }>({
    scope: currentScope,
    serverUrl,
    orgSlug,
    userId: normalizedUserId,
    meetingId: normalizedMeetingId,
  });
  const eligibleRef = useRef(eligible);
  const aiEnabledRef = useRef(aiEnabled);
  const isReadOnlyRef = useRef(isReadOnly);
  const accessRevokedRef = useRef(accessRevoked);
  const vyAnswerRef = useRef<MeetingBriefAnswer | null>(vyAnswer);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const factsRevokedErrRef = useRef<Error | null>(null);
  const factsNotFoundErrRef = useRef<Error | null>(null);
  const statusRevokedErrRef = useRef<Error | null>(null);
  const statusNotFoundErrRef = useRef<Error | null>(null);

  function purgeBriefQueries(
    scope: { serverUrl: string; orgSlug: string; meetingId?: string },
    buckets: readonly BriefQueryBucket[] = ['brief-facts', 'brief-status'],
  ) {
    for (const bucket of buckets) {
      const filter = createBriefQueryPurgeFilter(bucket, scope);
      if (typeof queryClient.cancelQueries === 'function') {
        try {
          void Promise.resolve(queryClient.cancelQueries(filter)).catch(() => undefined);
        } catch {
          // Never block scope teardown or revocation on cancel failures.
        }
      }
      try {
        queryClient.removeQueries(filter);
      } catch {
        // Never block scope teardown or revocation on cache purge failures.
      }
    }
  }

  function updateVyAnswer(next: MeetingBriefAnswer | null) {
    vyAnswerRef.current = next;
    setVyAnswer(next);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      copyShareBusyRef.current = false;
      factsRetryActingRef.current = false;
      statusRetryActingRef.current = false;
      requestSeqRef.current += 1;
      shareSeqRef.current += 1;
      factsRetrySeqRef.current += 1;
      statusRetrySeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    eligibleRef.current = eligible;
    aiEnabledRef.current = aiEnabled;
    isReadOnlyRef.current = isReadOnly;
    accessRevokedRef.current = accessRevoked;
  }, [eligible, aiEnabled, isReadOnly, accessRevoked]);

  useEffect(() => {
    vyAnswerRef.current = vyAnswer;
  }, [vyAnswer]);

  useEffect(() => {
    const prev = prevScopeInfoRef.current;
    if (prev.scope !== currentScope) {
      const tenantOrAccountChanged =
        prev.serverUrl !== serverUrl ||
        prev.orgSlug !== orgSlug ||
        (prev.userId !== '' && prev.userId !== normalizedUserId);
      purgeBriefQueries(
        tenantOrAccountChanged
          ? { serverUrl: prev.serverUrl, orgSlug: prev.orgSlug }
          : { serverUrl: prev.serverUrl, orgSlug: prev.orgSlug, meetingId: prev.meetingId },
      );
      prevScopeInfoRef.current = {
        scope: currentScope,
        serverUrl,
        orgSlug,
        userId: normalizedUserId,
        meetingId: normalizedMeetingId,
      };
    }
    scopeRef.current = currentScope;
    sessionEpochRef.current = meetingsCache.epoch();
    actingRef.current = false;
    copyShareBusyRef.current = false;
    factsRetryActingRef.current = false;
    statusRetryActingRef.current = false;
    requestSeqRef.current += 1;
    shareSeqRef.current += 1;
    factsRetrySeqRef.current += 1;
    statusRetrySeqRef.current += 1;
    factsRevokedErrRef.current = null;
    factsNotFoundErrRef.current = null;
    statusRevokedErrRef.current = null;
    statusNotFoundErrRef.current = null;
    vyAnswerRef.current = null;
    setVyLoading(false);
    setCopyShareMode(null);
    setFactsRetryActing(false);
    setStatusRetryActing(false);
    setVyAnswer(null);
    setVyError(null);
    setShareFeedback(null);
  }, [currentScope, serverUrl, orgSlug, normalizedUserId, normalizedMeetingId, queryClient]);

  useEffect(() => {
    if (!aiEnabled) {
      actingRef.current = false;
      statusRetryActingRef.current = false;
      requestSeqRef.current += 1;
      statusRetrySeqRef.current += 1;
      vyAnswerRef.current = null;
      setVyLoading(false);
      setStatusRetryActing(false);
      setVyAnswer(null);
      setVyError(null);
      purgeBriefQueries(
        { serverUrl, orgSlug, meetingId: normalizedMeetingId },
        ['brief-status'],
      );
    }
  }, [aiEnabled, serverUrl, orgSlug, normalizedMeetingId, queryClient]);

  useEffect(() => {
    if (isReadOnly) {
      actingRef.current = false;
      factsRetryActingRef.current = false;
      statusRetryActingRef.current = false;
      requestSeqRef.current += 1;
      factsRetrySeqRef.current += 1;
      statusRetrySeqRef.current += 1;
      vyAnswerRef.current = null;
      setVyLoading(false);
      setFactsRetryActing(false);
      setStatusRetryActing(false);
      setVyAnswer(null);
      setVyError(null);
      purgeBriefQueries({ serverUrl, orgSlug, meetingId: normalizedMeetingId });
    }
  }, [isReadOnly, serverUrl, orgSlug, normalizedMeetingId, queryClient]);

  useEffect(() => {
    if (accessRevoked || !eligible) {
      actingRef.current = false;
      copyShareBusyRef.current = false;
      factsRetryActingRef.current = false;
      statusRetryActingRef.current = false;
      requestSeqRef.current += 1;
      shareSeqRef.current += 1;
      factsRetrySeqRef.current += 1;
      statusRetrySeqRef.current += 1;
      vyAnswerRef.current = null;
      setVyLoading(false);
      setCopyShareMode(null);
      setFactsRetryActing(false);
      setStatusRetryActing(false);
      setVyAnswer(null);
      setVyError(null);
      setShareFeedback(null);
      purgeBriefQueries(
        accessRevoked
          ? { serverUrl, orgSlug }
          : { serverUrl, orgSlug, meetingId: normalizedMeetingId },
      );
    }
  }, [accessRevoked, eligible, serverUrl, orgSlug, normalizedMeetingId, queryClient]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    sessionEpochRef.current = observedEpoch;
    let wasStrictlyBound =
      hasValidScopeIds && isStrictlyBoundBriefUser(session.boundUserId(), userId);
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      sessionEpochRef.current = curEpoch;
      const sameActiveTenant =
        !epochChanged &&
        hasValidScopeIds &&
        cur.status === 'active' &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        isStrictlyBoundBriefUser(bound, userId);
      const sameOnlineTenant = sameActiveTenant && cur.status === 'active' && !cur.readOnly;
      const nowStrictlyBound = hasValidScopeIds && isStrictlyBoundBriefUser(bound, userId);
      if (!sameOnlineTenant) {
        actingRef.current = false;
        copyShareBusyRef.current = false;
        factsRetryActingRef.current = false;
        statusRetryActingRef.current = false;
        requestSeqRef.current += 1;
        shareSeqRef.current += 1;
        factsRetrySeqRef.current += 1;
        statusRetrySeqRef.current += 1;
        vyAnswerRef.current = null;
        if (epochChanged || !sameActiveTenant) {
          factsRevokedErrRef.current = null;
          factsNotFoundErrRef.current = null;
          statusRevokedErrRef.current = null;
          statusNotFoundErrRef.current = null;
          purgeBriefQueries({ serverUrl, orgSlug });
        } else {
          purgeBriefQueries({ serverUrl, orgSlug, meetingId: normalizedMeetingId });
        }
        if (mountedRef.current) {
          setVyLoading(false);
          setCopyShareMode(null);
          setFactsRetryActing(false);
          setStatusRetryActing(false);
          setVyAnswer(null);
          setVyError(null);
          setShareFeedback(null);
          if (wasStrictlyBound !== nowStrictlyBound) {
            wasStrictlyBound = nowStrictlyBound;
            setSessionBindRevision((n) => n + 1);
          }
        }
      } else if (!wasStrictlyBound && nowStrictlyBound) {
        wasStrictlyBound = true;
        if (mountedRef.current) {
          setSessionBindRevision((n) => n + 1);
        }
      }
    });
  }, [serverUrl, orgSlug, userId, normalizedMeetingId, hasValidScopeIds, queryClient]);

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      hasValidScopeIds &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isStrictlyBoundBriefUser(bound, userId)
    );
  }

  function isStillValidCopyShare(activeScope: string, startEpoch: number, seq: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      mountedRef.current &&
      eligibleRef.current &&
      !accessRevokedRef.current &&
      scopeRef.current === activeScope &&
      shareSeqRef.current === seq &&
      meetingsCache.epoch() === startEpoch &&
      hasValidScopeIds &&
      cur.status === 'active' &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isStrictlyBoundBriefUser(bound, userId)
    );
  }

  const factsQueryKey = useMemo(
    () =>
      buildBriefQueryKey('brief-facts', {
        serverUrl,
        orgSlug,
        userId,
        meetingId: normalizedMeetingId,
      }),
    [serverUrl, orgSlug, userId, normalizedMeetingId],
  );

  const statusQueryKey = useMemo(
    () =>
      buildBriefQueryKey('brief-status', {
        serverUrl,
        orgSlug,
        userId,
        meetingId: normalizedMeetingId,
      }),
    [serverUrl, orgSlug, userId, normalizedMeetingId],
  );

  const factsQuery = useQuery<MeetingBriefFacts, QueryReasonError>({
    queryKey: factsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !eligibleRef.current ||
        accessRevokedRef.current ||
        isReadOnlyRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw createStaleSessionError(startEpoch, activeScope);
      }
      let outcome: Awaited<ReturnType<typeof loadMeetingBriefFacts>>;
      try {
        outcome = await loadMeetingBriefFacts(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => {
              if (
                !signal.aborted &&
                mountedRef.current &&
                scopeRef.current === activeScope &&
                eligibleRef.current &&
                !accessRevokedRef.current &&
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
            accessRevoked,
          },
        );
      } catch (thrown) {
        if (
          signal.aborted ||
          !mountedRef.current ||
          scopeRef.current !== activeScope ||
          !eligibleRef.current ||
          accessRevokedRef.current ||
          isReadOnlyRef.current ||
          !isSameOnlineTenantEpoch(startEpoch) ||
          (thrown instanceof Error && thrown.name === 'AbortError')
        ) {
          throw createStaleSessionError(startEpoch, activeScope);
        }
        throw Object.assign(new Error('refused'), {
          reason: 'refused' as const,
          retryAfterSeconds: null,
          epoch: startEpoch,
          scope: activeScope,
        });
      }
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !eligibleRef.current ||
        accessRevokedRef.current ||
        isReadOnlyRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw createStaleSessionError(startEpoch, activeScope);
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
          scope: activeScope,
        });
      }
      return outcome.value;
    },
    enabled: eligible && !isReadOnly && hasLiveDetail && hasStrictUserBinding,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const facts = factsQuery.data ?? null;
  const lines = useMemo(() => buildMeetingBriefLines(facts), [facts]);
  const pageKey = useMemo(() => meetingBriefPageFactsKey(facts), [facts]);

  // Lazy opt-in Vy status check: completely skipped when AI is off or when facts are empty.
  const canQueryBriefStatus =
    eligible &&
    !isReadOnly &&
    aiEnabled &&
    hasStrictUserBinding &&
    facts !== null &&
    !facts.empty &&
    lines.length > 0;

  const statusQuery = useQuery<MeetingBriefStatus, QueryReasonError>({
    queryKey: statusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !eligibleRef.current ||
        !aiEnabledRef.current ||
        accessRevokedRef.current ||
        isReadOnlyRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw createStaleSessionError(startEpoch, activeScope);
      }
      let outcome: Awaited<ReturnType<typeof loadMeetingBriefStatus>>;
      try {
        outcome = await loadMeetingBriefStatus(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => {
              if (
                !signal.aborted &&
                mountedRef.current &&
                scopeRef.current === activeScope &&
                eligibleRef.current &&
                aiEnabledRef.current &&
                !accessRevokedRef.current &&
                !isReadOnlyRef.current &&
                isSameOnlineTenantEpoch(startEpoch)
              ) {
                void session.reportKernelError(err);
              }
            },
          },
          {
            role,
            aiEnabled,
            accessRevoked,
          },
        );
      } catch (thrown) {
        if (
          signal.aborted ||
          !mountedRef.current ||
          scopeRef.current !== activeScope ||
          !eligibleRef.current ||
          !aiEnabledRef.current ||
          accessRevokedRef.current ||
          isReadOnlyRef.current ||
          !isSameOnlineTenantEpoch(startEpoch) ||
          (thrown instanceof Error && thrown.name === 'AbortError')
        ) {
          throw createStaleSessionError(startEpoch, activeScope);
        }
        throw Object.assign(new Error('refused'), {
          reason: 'refused' as const,
          retryAfterSeconds: null,
          epoch: startEpoch,
          scope: activeScope,
        });
      }
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !eligibleRef.current ||
        !aiEnabledRef.current ||
        accessRevokedRef.current ||
        isReadOnlyRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw createStaleSessionError(startEpoch, activeScope);
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
          scope: activeScope,
        });
      }
      return outcome.value;
    },
    enabled: canQueryBriefStatus,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = factsQuery.error;
    if (!err || isStaleBriefSessionError(err)) {
      factsRevokedErrRef.current = null;
      factsNotFoundErrRef.current = null;
      return;
    }
    if (err.reason !== 'module-disabled' && err.reason !== 'auth') {
      factsRevokedErrRef.current = null;
    }
    if (err.reason !== 'not-found') {
      factsNotFoundErrRef.current = null;
    }
    if (
      !mountedRef.current ||
      !eligibleRef.current ||
      accessRevokedRef.current ||
      isReadOnlyRef.current
    ) {
      return;
    }
    if (err.scope !== undefined && err.scope !== scopeRef.current) {
      return;
    }
    const errEpoch = typeof err.epoch === 'number' ? err.epoch : meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(errEpoch)) {
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (factsRevokedErrRef.current !== err) {
        factsRevokedErrRef.current = err;
        purgeBriefQueries({ serverUrl, orgSlug });
        onScopeRevokedRef.current();
      }
      return;
    }
    if (err.reason === 'not-found') {
      if (factsNotFoundErrRef.current !== err) {
        factsNotFoundErrRef.current = err;
        purgeBriefQueries({ serverUrl, orgSlug, meetingId: normalizedMeetingId });
        onMeetingNotFoundRef.current();
      }
    }
  }, [
    factsQuery.error,
    currentScope,
    eligible,
    accessRevoked,
    isReadOnly,
    serverUrl,
    orgSlug,
    userId,
    normalizedMeetingId,
    queryClient,
  ]);

  useEffect(() => {
    const err = statusQuery.error;
    if (!err || isStaleBriefSessionError(err)) {
      statusRevokedErrRef.current = null;
      statusNotFoundErrRef.current = null;
      return;
    }
    if (err.reason !== 'module-disabled' && err.reason !== 'auth') {
      statusRevokedErrRef.current = null;
    }
    if (err.reason !== 'not-found') {
      statusNotFoundErrRef.current = null;
    }
    if (
      !mountedRef.current ||
      !eligibleRef.current ||
      !aiEnabledRef.current ||
      accessRevokedRef.current ||
      isReadOnlyRef.current
    ) {
      return;
    }
    if (err.scope !== undefined && err.scope !== scopeRef.current) {
      return;
    }
    const errEpoch = typeof err.epoch === 'number' ? err.epoch : meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(errEpoch)) {
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (statusRevokedErrRef.current !== err) {
        statusRevokedErrRef.current = err;
        purgeBriefQueries({ serverUrl, orgSlug });
        onScopeRevokedRef.current();
      }
      return;
    }
    if (err.reason === 'not-found') {
      if (statusNotFoundErrRef.current !== err) {
        statusNotFoundErrRef.current = err;
        purgeBriefQueries({ serverUrl, orgSlug, meetingId: normalizedMeetingId });
        onMeetingNotFoundRef.current();
      }
    }
  }, [
    statusQuery.error,
    currentScope,
    eligible,
    aiEnabled,
    accessRevoked,
    isReadOnly,
    serverUrl,
    orgSlug,
    userId,
    normalizedMeetingId,
    queryClient,
  ]);

  const safeMeetingTitle = useMemo(() => sanitizeBriefSingleLine(meetingTitle), [meetingTitle]);

  const prepText = useMemo(
    () =>
      facts && !facts.empty
        ? sanitizeBriefPrepShareText(
            formatMeetingBriefPrepPlainText(facts, {
              locale,
              orgMembers,
              vyAnswer: aiEnabled ? vyAnswer : null,
              meetingTitle: safeMeetingTitle,
            }),
          )
        : '',
    [facts, locale, orgMembers, aiEnabled, vyAnswer, safeMeetingTitle],
  );

  useEffect(() => {
    setShareFeedback(null);
  }, [prepText]);

  async function handleRetryFacts() {
    if (
      !mountedRef.current ||
      factsRetryActingRef.current ||
      factsQuery.isFetching ||
      !eligibleRef.current ||
      accessRevokedRef.current ||
      isReadOnlyRef.current ||
      !hasValidScopeIds ||
      typeof factsQuery.refetch !== 'function'
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (scopeRef.current !== activeScope || !isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const seq = ++factsRetrySeqRef.current;
    factsRetryActingRef.current = true;
    setFactsRetryActing(true);
    try {
      await factsQuery.refetch();
    } catch {
      // React Query captures refetch failures; keep the retry control recoverable.
    } finally {
      if (scopeRef.current === activeScope && factsRetrySeqRef.current === seq) {
        factsRetryActingRef.current = false;
        if (mountedRef.current) {
          setFactsRetryActing(false);
        }
      }
    }
  }

  async function handleRetryStatus() {
    if (
      !mountedRef.current ||
      statusRetryActingRef.current ||
      statusQuery.isFetching ||
      !eligibleRef.current ||
      !aiEnabledRef.current ||
      accessRevokedRef.current ||
      isReadOnlyRef.current ||
      !hasValidScopeIds ||
      typeof statusQuery.refetch !== 'function'
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (scopeRef.current !== activeScope || !isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const seq = ++statusRetrySeqRef.current;
    statusRetryActingRef.current = true;
    setStatusRetryActing(true);
    try {
      await statusQuery.refetch();
    } catch {
      // React Query captures refetch failures; keep the retry control recoverable.
    } finally {
      if (scopeRef.current === activeScope && statusRetrySeqRef.current === seq) {
        statusRetryActingRef.current = false;
        if (mountedRef.current) {
          setStatusRetryActing(false);
        }
      }
    }
  }

  async function handleRunVyBrief() {
    if (
      !canQueryBriefStatus ||
      actingRef.current ||
      !statusQuery.data?.enabled ||
      !eligibleRef.current ||
      !aiEnabledRef.current ||
      isReadOnlyRef.current ||
      accessRevokedRef.current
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
    setVyLoading(true);
    setVyError(null);
    if (vyAnswerRef.current?.state !== 'written') {
      updateVyAnswer(null);
    }

    try {
      const outcome = await writeMeetingBrief(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              mountedRef.current &&
              scopeRef.current === activeScope &&
              requestSeqRef.current === seq &&
              eligibleRef.current &&
              aiEnabledRef.current &&
              !isReadOnlyRef.current &&
              !accessRevokedRef.current &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId: normalizedMeetingId,
          role,
          aiEnabled,
          accessRevoked,
        },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        requestSeqRef.current !== seq ||
        !eligibleRef.current ||
        !aiEnabledRef.current ||
        isReadOnlyRef.current ||
        accessRevokedRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeBriefQueries({ serverUrl, orgSlug });
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          purgeBriefQueries({ serverUrl, orgSlug, meetingId: normalizedMeetingId });
          onMeetingNotFoundRef.current();
          return;
        }
        setVyError(formatBriefActionError(outcome));
        return;
      }
      if (outcome.value.state === 'failed') {
        if (vyAnswerRef.current?.state === 'written') {
          setVyError(t(briefRunErrorCodeKey(outcome.value.errorCode)));
        } else {
          updateVyAnswer(outcome.value);
        }
        return;
      }
      updateVyAnswer(outcome.value);
    } catch {
      if (
        mountedRef.current &&
        scopeRef.current === activeScope &&
        requestSeqRef.current === seq &&
        eligibleRef.current &&
        aiEnabledRef.current &&
        !isReadOnlyRef.current &&
        !accessRevokedRef.current &&
        isSameOnlineTenantEpoch(startEpoch)
      ) {
        setVyError(t(safeMeetingErrorKey('refused')));
      }
    } finally {
      if (scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        if (mountedRef.current) {
          setVyLoading(false);
        }
      }
    }
  }

  async function handleCopyPrep() {
    if (
      !eligible ||
      !eligibleRef.current ||
      accessRevoked ||
      accessRevokedRef.current ||
      !prepText ||
      copyShareBusyRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    const cur = session.state();
    const bound = session.boundUserId();
    if (
      !mountedRef.current ||
      scopeRef.current !== activeScope ||
      !hasValidScopeIds ||
      cur.status !== 'active' ||
      cur.serverUrl !== serverUrl ||
      cur.orgSlug !== orgSlug ||
      !isStrictlyBoundBriefUser(bound, userId)
    ) {
      return;
    }
    const seq = ++shareSeqRef.current;
    copyShareBusyRef.current = true;
    setCopyShareMode('copy');
    setShareFeedback(null);

    try {
      const ok = await sharePort.copyText(prepText);
      if (!isStillValidCopyShare(activeScope, startEpoch, seq)) return;
      setShareFeedback(
        ok
          ? { tone: 'info', text: t('meetings.detail.brief.copiedPrep') }
          : { tone: 'danger', text: t('meetings.detail.brief.copyPrepFailed') },
      );
    } catch {
      if (isStillValidCopyShare(activeScope, startEpoch, seq)) {
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.brief.copyPrepFailed') });
      }
    } finally {
      if (scopeRef.current === activeScope && shareSeqRef.current === seq) {
        copyShareBusyRef.current = false;
        if (mountedRef.current) {
          setCopyShareMode(null);
        }
      }
    }
  }

  async function handleSharePrep() {
    if (
      !eligible ||
      !eligibleRef.current ||
      accessRevoked ||
      accessRevokedRef.current ||
      !prepText ||
      copyShareBusyRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    const cur = session.state();
    const bound = session.boundUserId();
    if (
      !mountedRef.current ||
      scopeRef.current !== activeScope ||
      !hasValidScopeIds ||
      cur.status !== 'active' ||
      cur.serverUrl !== serverUrl ||
      cur.orgSlug !== orgSlug ||
      !isStrictlyBoundBriefUser(bound, userId)
    ) {
      return;
    }
    const seq = ++shareSeqRef.current;
    copyShareBusyRef.current = true;
    setCopyShareMode('share');
    setShareFeedback(null);

    try {
      const outcome = await sharePort.shareText({
        title: safeMeetingTitle || t('meetings.detail.brief.title'),
        message: prepText,
      });
      if (!isStillValidCopyShare(activeScope, startEpoch, seq)) return;
      if (outcome === 'shared') {
        setShareFeedback({ tone: 'info', text: t('meetings.detail.brief.sharedPrep') });
        return;
      }
      if (outcome === 'dismissed') {
        setShareFeedback(null);
        return;
      }
      const ok = await sharePort.copyText(prepText);
      if (!isStillValidCopyShare(activeScope, startEpoch, seq)) return;
      setShareFeedback(
        ok
          ? { tone: 'info', text: t('meetings.detail.brief.copiedPrep') }
          : { tone: 'danger', text: t('meetings.detail.brief.copyPrepFailed') },
      );
    } catch {
      if (isStillValidCopyShare(activeScope, startEpoch, seq)) {
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.brief.copyPrepFailed') });
      }
    } finally {
      if (scopeRef.current === activeScope && shareSeqRef.current === seq) {
        copyShareBusyRef.current = false;
        if (mountedRef.current) {
          setCopyShareMode(null);
        }
      }
    }
  }

  function isTransientBriefQueryError(
    err: QueryReasonError | null | undefined,
  ): err is QueryReasonError {
    if (!err || isStaleBriefSessionError(err)) return false;
    if (err.reason === 'module-disabled' || err.reason === 'auth' || err.reason === 'not-found') {
      return false;
    }
    if (err.scope !== undefined && err.scope !== currentScope) {
      return false;
    }
    const errEpoch = typeof err.epoch === 'number' ? err.epoch : meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(errEpoch)) {
      return false;
    }
    return true;
  }

  const factsTransientError =
    !isReadOnly && isTransientBriefQueryError(factsQuery.error) ? factsQuery.error : null;
  const statusTransientError =
    aiEnabled && !isReadOnly && isTransientBriefQueryError(statusQuery.error)
      ? statusQuery.error
      : null;
  const factsRetryBusy = factsRetryActing || Boolean(factsQuery.isFetching);
  const statusRetryBusy = statusRetryActing || Boolean(statusQuery.isFetching);

  // No fact, no card (matches web MeetingBrief behavior), except recoverable transient facts errors.
  if (!eligible || accessRevoked) {
    return null;
  }

  if (!facts || facts.empty || lines.length === 0) {
    if (factsTransientError && hasLiveDetail && !isReadOnly) {
      return (
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface, gap: 12 },
          ]}
        >
          <SectionHeading>{t('meetings.detail.brief.title')}</SectionHeading>
          <View accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Banner tone="danger">
              <Body tone="danger">
                {formatBriefActionError({
                  reason: factsTransientError.reason ?? 'refused',
                  retryAfterSeconds: factsTransientError.retryAfterSeconds,
                })}
              </Body>
            </Banner>
          </View>
          <View style={{ alignSelf: 'flex-start' }}>
            <SecondaryButton
              label={t('meetings.prep.retry')}
              busy={factsRetryBusy}
              disabled={isReadOnly || factsRetryBusy}
              onPress={() => void handleRetryFacts()}
            />
          </View>
        </View>
      );
    }
    return null;
  }

  const ofKind = (kind: MeetingBriefLineKind) => lines.filter((line) => line.kind === kind);
  const decisionLines = ofKind('decision');
  const itemLines = ofKind('item');
  const dealLines = ofKind('deal');
  const supplierPayable = ofKind('supplier_payable');
  const supplierBills = ofKind('supplier_bill');
  const hasSupplier =
    facts.supplier !== null && (supplierPayable.length > 0 || supplierBills.length > 0);
  const receivableOpen = ofKind('customer_receivable');
  const receivableInvoices = ofKind('customer_invoice');
  const hasReceivable =
    facts.receivable !== null && (receivableOpen.length > 0 || receivableInvoices.length > 0);
  const signContracts = ofKind('sign_contract');
  const signObligations = ofKind('sign_obligation');
  const hasSign =
    facts.sign !== null && (signContracts.length > 0 || signObligations.length > 0);

  const safeCustomerName = facts.customer ? sanitizeBriefSingleLine(facts.customer.name) : '';
  const prevMeetingId = facts.previous ? normalizeBriefMeetingId(facts.previous.meetingId) : '';
  const safePrevTitle = facts.previous ? sanitizeBriefSingleLine(facts.previous.title) : '';
  const safePrevDate = facts.previous
    ? sanitizeBriefSingleLine(formatIsoDayForLocale(facts.previous.startedAt, locale))
    : '';

  const briefStatus = aiEnabled ? statusQuery.data ?? null : null;
  const blocked = meetingBriefBlockedReason(briefStatus, aiEnabled);
  const estimate = briefStatus?.estimate ?? null;
  const estimateTokens = estimate ? estimate.inputTokens + estimate.outputTokens : null;
  const formattedCost = estimate ? formatAskEstimateCost(estimate.cost, locale) : null;
  const isVyStale =
    vyAnswer !== null &&
    vyAnswer.state === 'written' &&
    vyAnswer.factsKey !== undefined &&
    vyAnswer.factsKey !== pageKey;
  const showVySection =
    aiEnabled &&
    !isReadOnly &&
    (statusTransientError !== null || (briefStatus !== null && blocked !== 'off'));

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 12 },
      ]}
    >
      <View style={{ gap: 4 }}>
        <SectionHeading>{t('meetings.detail.brief.title')}</SectionHeading>
        {facts.previous && safePrevTitle !== '' ? (
          <View style={{ gap: 4 }}>
            <Body tone="muted">
              {t('meetings.detail.brief.from', {
                title: safePrevTitle,
                date: safePrevDate,
              })}
            </Body>
            {onOpenMeeting && prevMeetingId !== '' ? (
              <View style={{ alignSelf: 'flex-start' }}>
                <LinkButton
                  label={t('meetings.detail.brief.openPrevious')}
                  onPress={() => {
                    if (!mountedRef.current || !eligibleRef.current || accessRevokedRef.current) {
                      return;
                    }
                    onOpenMeeting(prevMeetingId);
                  }}
                />
              </View>
            ) : null}
          </View>
        ) : null}
      </View>

      {factsTransientError ? (
        <View style={{ gap: 8 }}>
          <View accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Banner tone="danger">
              <Body tone="danger">
                {formatBriefActionError({
                  reason: factsTransientError.reason ?? 'refused',
                  retryAfterSeconds: factsTransientError.retryAfterSeconds,
                })}
              </Body>
            </Banner>
          </View>
          <View style={{ alignSelf: 'flex-start' }}>
            <SecondaryButton
              label={t('meetings.prep.retry')}
              busy={factsRetryBusy}
              disabled={isReadOnly || factsRetryBusy}
              onPress={() => void handleRetryFacts()}
            />
          </View>
        </View>
      ) : null}

      {decisionLines.length > 0 ? (
        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.brief.decisions')}
          </Text>
          {decisionLines.map((line, idx) => {
            const safeText = sanitizeBriefMultiline(facts.decisions[idx]);
            if (safeText === '') return null;
            return (
              <View key={line.n} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                <FactNumberPill n={line.n} locale={locale} />
                <View style={{ flex: 1 }}>
                  <Body>{safeText}</Body>
                </View>
              </View>
            );
          })}
          {facts.omitted && facts.omitted.decisions > 0 ? (
            <Body tone="muted">
              {t('meetings.detail.brief.moreDecisions', {
                count: String(facts.omitted.decisions),
              })}
            </Body>
          ) : null}
        </View>
      ) : null}

      {itemLines.length > 0 ? (
        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.brief.items')}
          </Text>
          {itemLines.map((line, idx) => {
            const item = facts.items[idx];
            if (!item) return null;
            const safeItemTitle = sanitizeBriefMultiline(item.title);
            if (safeItemTitle === '') return null;
            const owner = sanitizeBriefSingleLine(resolveMeetingBriefItemOwnerLabel(item, orgMembers));
            const due = digestItemDueDate(item);
            const safeDue =
              due !== null ? sanitizeBriefSingleLine(formatIsoDayForLocale(due, locale)) : '';
            const taskLabel =
              item.assigned && item.taskStatus !== null
                ? t(
                    `meetings.detail.brief.taskStatus.${item.taskStatus}` as
                      | 'meetings.detail.brief.taskStatus.todo'
                      | 'meetings.detail.brief.taskStatus.in_progress'
                      | 'meetings.detail.brief.taskStatus.waiting'
                      | 'meetings.detail.brief.taskStatus.in_review',
                  )
                : !item.assigned
                  ? t('meetings.detail.brief.unassigned')
                  : null;
            return (
              <View key={line.n} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                <FactNumberPill n={line.n} locale={locale} />
                <View style={{ flex: 1, gap: 4 }}>
                  <Body>{safeItemTitle}</Body>
                  <View style={styles.actionsRow}>
                    {owner !== '' ? <Badge label={owner} tone="info" /> : null}
                    {taskLabel ? <Badge label={taskLabel} tone="info" /> : null}
                    {safeDue !== '' ? (
                      <Body tone="muted">
                        {t('meetings.detail.brief.dueOn', {
                          date: safeDue,
                        })}
                      </Body>
                    ) : null}
                  </View>
                </View>
              </View>
            );
          })}
          {facts.omitted && facts.omitted.items > 0 ? (
            <Body tone="muted">
              {t('meetings.detail.brief.moreItems', {
                count: String(facts.omitted.items),
              })}
            </Body>
          ) : null}
        </View>
      ) : null}

      {dealLines.length > 0 ? (
        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {safeCustomerName !== ''
              ? t('meetings.detail.brief.deals', { name: safeCustomerName })
              : t('meetings.detail.brief.dealsNoName')}
          </Text>
          {dealLines.map((line, idx) => {
            const deal = facts.deals[idx];
            if (!deal) return null;
            const safeDealTitle = sanitizeBriefSingleLine(deal.title);
            if (safeDealTitle === '') return null;
            const safeDealStage = sanitizeBriefSingleLine(deal.stage);
            const safeDealAmount =
              deal.amount !== null
                ? sanitizeBriefSingleLine(formatBriefMoneyDisplay(deal.amount, 'VND'))
                : '';
            const safeExpectedClose =
              deal.expectedClose !== null
                ? sanitizeBriefSingleLine(formatIsoDayForLocale(deal.expectedClose, locale))
                : '';
            return (
              <View key={line.n} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                <FactNumberPill n={line.n} locale={locale} />
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {safeDealTitle}
                  </Text>
                  <View style={styles.actionsRow}>
                    {safeDealStage !== '' ? <Badge label={safeDealStage} tone="info" /> : null}
                    {safeDealAmount !== '' ? <Body>{safeDealAmount}</Body> : null}
                    {safeExpectedClose !== '' ? (
                      <Body tone="muted">
                        {t('meetings.detail.brief.closeOn', {
                          date: safeExpectedClose,
                        })}
                      </Body>
                    ) : null}
                  </View>
                </View>
              </View>
            );
          })}
          {facts.omitted?.moreDeals ? (
            <Body tone="muted">{t('meetings.detail.brief.moreDeals')}</Body>
          ) : null}
        </View>
      ) : null}

      {hasSupplier && facts.supplier ? (
        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {safeCustomerName !== ''
              ? t('meetings.detail.brief.supplier', { name: safeCustomerName })
              : t('meetings.detail.brief.supplierNoName')}
          </Text>
          {facts.supplier.payableCount === 0 ? (
            <Body tone="muted">{t('meetings.detail.brief.supplierNoPayable')}</Body>
          ) : null}
          {supplierPayable[0] ? (
            <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
              <FactNumberPill n={supplierPayable[0].n} locale={locale} />
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                  {t('meetings.detail.brief.supplierPayable', {
                    totals: facts.supplier.payableTotals
                      .map((total) =>
                        sanitizeBriefSingleLine(formatBriefMoneyDisplay(total.amount, total.currency)),
                      )
                      .filter((v) => v !== '')
                      .join(', '),
                    count: String(facts.supplier.payableCount),
                  })}
                </Text>
                <View style={styles.actionsRow}>
                  {facts.supplier.omittedCurrencyCount > 0 ? (
                    <Badge
                      label={t('meetings.detail.brief.supplierOmittedCurrencies', {
                        count: String(facts.supplier.omittedCurrencyCount),
                      })}
                      tone="info"
                    />
                  ) : null}
                  {facts.supplier.oldestPayableDate !== null ? (
                    <Body tone="muted">
                      {t('meetings.detail.brief.supplierSince', {
                        date: sanitizeBriefSingleLine(
                          formatIsoDayForLocale(facts.supplier.oldestPayableDate, locale),
                        ),
                      })}
                    </Body>
                  ) : null}
                </View>
              </View>
            </View>
          ) : null}
          {supplierBills.map((line, idx) => {
            const bill = facts.supplier?.recentBills[idx];
            if (!bill) return null;
            const safeBillNumber = sanitizeBriefSingleLine(bill.number);
            return (
              <View key={line.n} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                <FactNumberPill n={line.n} locale={locale} />
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {safeBillNumber !== ''
                      ? safeBillNumber
                      : t('meetings.detail.brief.supplierBillNoNumber')}
                  </Text>
                  <View style={styles.actionsRow}>
                    <Body tone="muted">
                      {sanitizeBriefSingleLine(formatIsoDayForLocale(bill.date, locale))}
                    </Body>
                    <Body>
                      {sanitizeBriefSingleLine(formatBriefMoneyDisplay(bill.total, bill.currency))}
                    </Body>
                    <Badge
                      label={
                        bill.paid
                          ? t('meetings.detail.brief.billPaid')
                          : t('meetings.detail.brief.billUnpaid')
                      }
                      tone={bill.paid ? 'success' : 'info'}
                    />
                  </View>
                </View>
              </View>
            );
          })}
        </View>
      ) : null}

      {hasReceivable && facts.receivable ? (
        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {safeCustomerName !== ''
              ? t('meetings.detail.brief.receivable', { name: safeCustomerName })
              : t('meetings.detail.brief.receivableNoName')}
          </Text>
          {facts.receivable.openCount === 0 ? (
            <Body tone="muted">
              {facts.receivable.lastPaidDate !== null
                ? `${t('meetings.detail.brief.receivableNoOpen')} (${t('meetings.detail.brief.receivableLastPaid', {
                    date: sanitizeBriefSingleLine(
                      formatIsoDayForLocale(facts.receivable.lastPaidDate, locale),
                    ),
                  })})`
                : t('meetings.detail.brief.receivableNoOpen')}
            </Body>
          ) : null}
          {receivableOpen[0] ? (
            <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
              <FactNumberPill n={receivableOpen[0].n} locale={locale} />
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                  {t('meetings.detail.brief.receivableOpen', {
                    totals: facts.receivable.openTotals
                      .map((total) =>
                        sanitizeBriefSingleLine(formatBriefMoneyDisplay(total.amount, total.currency)),
                      )
                      .filter((v) => v !== '')
                      .join(', '),
                    count: String(facts.receivable.openCount),
                  })}
                </Text>
                <View style={styles.actionsRow}>
                  {facts.receivable.omittedCurrencyCount > 0 ? (
                    <Badge
                      label={t('meetings.detail.brief.receivableOmittedCurrencies', {
                        count: String(facts.receivable.omittedCurrencyCount),
                      })}
                      tone="info"
                    />
                  ) : null}
                  {facts.receivable.overdueCount > 0 && facts.receivable.overdueTotals.length > 0 ? (
                    <Badge
                      label={t('meetings.detail.brief.receivableOverdue', {
                        count: String(facts.receivable.overdueCount),
                        totals: facts.receivable.overdueTotals
                          .map((total) =>
                            sanitizeBriefSingleLine(
                              formatBriefMoneyDisplay(total.amount, total.currency),
                            ),
                          )
                          .filter((v) => v !== '')
                          .join(', '),
                      })}
                      tone="warn"
                    />
                  ) : null}
                  {facts.receivable.oldestOverdueDate !== null ? (
                    <Body tone="muted">
                      {t('meetings.detail.brief.receivableOldestOverdue', {
                        date: sanitizeBriefSingleLine(
                          formatIsoDayForLocale(facts.receivable.oldestOverdueDate, locale),
                        ),
                      })}
                    </Body>
                  ) : null}
                  {facts.receivable.lastPaidDate !== null ? (
                    <Body tone="muted">
                      {t('meetings.detail.brief.receivableLastPaid', {
                        date: sanitizeBriefSingleLine(
                          formatIsoDayForLocale(facts.receivable.lastPaidDate, locale),
                        ),
                      })}
                    </Body>
                  ) : null}
                </View>
              </View>
            </View>
          ) : null}
          {receivableInvoices.map((line, idx) => {
            const inv = facts.receivable?.recentInvoices[idx];
            if (!inv) return null;
            const safeInvoiceNumber = sanitizeBriefSingleLine(inv.number);
            const statusTone =
              inv.status === 'paid' ? 'success' : inv.status === 'overdue' ? 'warn' : 'info';
            const statusLabel =
              inv.status === 'paid'
                ? t('meetings.detail.brief.invoicePaid')
                : inv.status === 'overdue'
                  ? t('meetings.detail.brief.invoiceOverdue')
                  : t('meetings.detail.brief.invoiceOpen');
            return (
              <View key={line.n} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                <FactNumberPill n={line.n} locale={locale} />
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {safeInvoiceNumber !== ''
                      ? safeInvoiceNumber
                      : t('meetings.detail.brief.receivableInvoiceNoNumber')}
                  </Text>
                  <View style={styles.actionsRow}>
                    <Body>
                      {sanitizeBriefSingleLine(formatBriefMoneyDisplay(inv.total, inv.currency))}
                    </Body>
                    <Body tone="muted">
                      {t('meetings.detail.brief.receivableDueOn', {
                        date: sanitizeBriefSingleLine(formatIsoDayForLocale(inv.dueOn, locale)),
                      })}
                    </Body>
                    <Badge label={statusLabel} tone={statusTone} />
                  </View>
                </View>
              </View>
            );
          })}
        </View>
      ) : null}

      {hasSign && facts.sign ? (
        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {safeCustomerName !== ''
              ? t('meetings.detail.brief.sign', { name: safeCustomerName })
              : t('meetings.detail.brief.signNoName')}
          </Text>
          {signContracts.map((line, idx) => {
            const contract = facts.sign?.contracts[idx];
            if (!contract) return null;
            const safeContractTitle = sanitizeBriefSingleLine(contract.title);
            if (safeContractTitle === '') return null;
            return (
              <View key={line.n} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                <FactNumberPill n={line.n} locale={locale} />
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {safeContractTitle}
                  </Text>
                  <View style={styles.actionsRow}>
                    <Badge
                      label={t(
                        `meetings.detail.brief.signStatus.${contract.status}` as
                          | 'meetings.detail.brief.signStatus.sent'
                          | 'meetings.detail.brief.signStatus.in_progress'
                          | 'meetings.detail.brief.signStatus.completed',
                      )}
                      tone={contract.status === 'completed' ? 'success' : 'info'}
                    />
                    <Body tone="muted">
                      {t('meetings.detail.brief.signProgress', {
                        signed: String(contract.signedCount),
                        total: String(contract.signerCount),
                      })}
                    </Body>
                    {contract.expiresAt !== null && contract.status !== 'completed' ? (
                      <Body tone="muted">
                        {t('meetings.detail.brief.signExpires', {
                          date: sanitizeBriefSingleLine(
                            formatIsoDayForLocale(contract.expiresAt, locale),
                          ),
                        })}
                      </Body>
                    ) : null}
                    {contract.completedAt !== null && contract.status === 'completed' ? (
                      <Body tone="muted">
                        {t('meetings.detail.brief.signCompleted', {
                          date: sanitizeBriefSingleLine(
                            formatIsoDayForLocale(contract.completedAt, locale),
                          ),
                        })}
                      </Body>
                    ) : null}
                  </View>
                </View>
              </View>
            );
          })}
          {signObligations.map((line, idx) => {
            const obl = facts.sign?.obligations[idx];
            if (!obl) return null;
            const safeOblTitle = sanitizeBriefSingleLine(obl.title);
            if (safeOblTitle === '') return null;
            return (
              <View key={line.n} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                <FactNumberPill n={line.n} locale={locale} />
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {safeOblTitle}
                  </Text>
                  <View style={styles.actionsRow}>
                    {obl.contractValue !== null ? (
                      <Body>
                        {sanitizeBriefSingleLine(
                          formatBriefMoneyDisplay(obl.contractValue, obl.currency),
                        )}
                      </Body>
                    ) : null}
                    {obl.expiryDate !== null ? (
                      <Body tone="muted">
                        {t('meetings.detail.brief.signObligationExpiry', {
                          date: sanitizeBriefSingleLine(
                            formatIsoDayForLocale(obl.expiryDate, locale),
                          ),
                        })}
                      </Body>
                    ) : null}
                    {obl.renewalNoticeDate !== null ? (
                      <Body tone="muted">
                        {t('meetings.detail.brief.signObligationNotice', {
                          date: sanitizeBriefSingleLine(
                            formatIsoDayForLocale(obl.renewalNoticeDate, locale),
                          ),
                        })}
                      </Body>
                    ) : null}
                    {obl.autoRenew ? (
                      <Badge label={t('meetings.detail.brief.signAutoRenew')} tone="info" />
                    ) : null}
                    {obl.pendingCount > 0 ? (
                      <Badge
                        label={
                          obl.overdueCount > 0
                            ? `${t('meetings.detail.brief.signObligationPending', {
                                count: String(obl.pendingCount),
                              })} (${t('meetings.detail.brief.signObligationOverdue', {
                                count: String(obl.overdueCount),
                              })})`
                            : t('meetings.detail.brief.signObligationPending', {
                                count: String(obl.pendingCount),
                              })
                        }
                        tone={obl.overdueCount > 0 ? 'warn' : 'info'}
                      />
                    ) : null}
                  </View>
                  {obl.pendingItems.map((item) => {
                    const safePendingTitle = sanitizeBriefSingleLine(item.title);
                    if (safePendingTitle === '') return null;
                    return (
                      <Body key={item.id} tone="muted">
                        {item.dueDate !== null
                          ? `- ${safePendingTitle} (${t('meetings.detail.brief.signObligationDue', {
                              date: sanitizeBriefSingleLine(
                                formatIsoDayForLocale(item.dueDate, locale),
                              ),
                            })})`
                          : `- ${safePendingTitle}`}
                      </Body>
                    );
                  })}
                </View>
              </View>
            );
          })}
        </View>
      ) : null}

      {prepText !== '' ? (
        <View style={{ gap: 8 }}>
          <View style={styles.actionsRow}>
            <SecondaryButton
              label={t('meetings.detail.brief.copyPrep')}
              busy={copyShareMode === 'copy'}
              disabled={copyShareMode !== null}
              onPress={() => void handleCopyPrep()}
            />
            <SecondaryButton
              label={t('meetings.detail.brief.sharePrep')}
              busy={copyShareMode === 'share'}
              disabled={copyShareMode !== null}
              onPress={() => void handleSharePrep()}
            />
          </View>
          {shareFeedback ? (
            <View
              accessibilityRole={shareFeedback.tone === 'danger' ? 'alert' : undefined}
              accessibilityLiveRegion="polite"
            >
              <Banner tone={shareFeedback.tone === 'danger' ? 'danger' : 'info'}>
                <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                  {shareFeedback.text}
                </Body>
              </Banner>
            </View>
          ) : null}
        </View>
      ) : null}

      {showVySection ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: palette.border,
            paddingTop: 10,
            gap: 8,
          }}
        >
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.brief.vyHeading')}
          </Text>

          {statusTransientError ? (
            <View style={{ gap: 8 }}>
              <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                <Banner tone="danger">
                  <Body tone="danger">
                    {formatBriefActionError({
                      reason: statusTransientError.reason ?? 'refused',
                      retryAfterSeconds: statusTransientError.retryAfterSeconds,
                    })}
                  </Body>
                </Banner>
              </View>
              <View style={{ alignSelf: 'flex-start' }}>
                <SecondaryButton
                  label={t('meetings.prep.retry')}
                  busy={statusRetryBusy}
                  disabled={isReadOnly || statusRetryBusy}
                  onPress={() => void handleRetryStatus()}
                />
              </View>
            </View>
          ) : null}

          {briefStatus !== null && blocked !== 'off' ? (
            blocked !== null ? (
              <Body tone="muted">
                {blocked === 'forbidden'
                  ? t('meetings.detail.brief.vyBlocked.forbidden')
                  : blocked === 'paused'
                    ? t('meetings.detail.brief.vyBlocked.paused')
                    : t('meetings.detail.brief.vyBlocked.budget')}
              </Body>
            ) : (
              <View style={{ gap: 8 }}>
                <View style={{ alignSelf: 'flex-start' }}>
                  <SecondaryButton
                    label={
                      vyLoading
                        ? t('meetings.detail.brief.vyRunning')
                        : vyAnswer
                          ? t('meetings.detail.brief.vyRetry')
                          : t('meetings.detail.brief.vySubmit')
                    }
                    busy={vyLoading}
                    disabled={vyLoading}
                    onPress={() => void handleRunVyBrief()}
                  />
                </View>

                {estimateTokens !== null ? (
                  <Body tone="muted">
                    {formattedCost
                      ? t('meetings.detail.brief.vyEstimateCost', {
                          tokens: formatNumberForLocale(estimateTokens, locale),
                          cost: formattedCost,
                        })
                      : t('meetings.detail.brief.vyEstimateTokens', {
                          tokens: formatNumberForLocale(estimateTokens, locale),
                        })}
                  </Body>
                ) : null}

                {vyLoading ? (
                  <View
                    accessibilityLiveRegion="polite"
                    style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
                  >
                    <ActivityIndicator
                      color={palette.primary}
                      accessibilityLabel={t('meetings.detail.brief.vyRunning')}
                    />
                    <Body tone="muted">{t('meetings.detail.brief.vyRunning')}</Body>
                  </View>
                ) : null}

                {vyError ? (
                  <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                    <Banner tone="danger">
                      <Body tone="danger">{vyError}</Body>
                    </Banner>
                  </View>
                ) : null}

                {!vyLoading && !vyError && vyAnswer?.state === 'failed' ? (
                  <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                    <Banner tone="danger">
                      <Body tone="danger">{t(briefRunErrorCodeKey(vyAnswer.errorCode))}</Body>
                    </Banner>
                  </View>
                ) : null}

                {!vyLoading && vyAnswer?.state === 'none' ? (
                  <Body tone="muted">{t('meetings.detail.brief.vyNone')}</Body>
                ) : null}

                {vyAnswer?.state === 'written' ? (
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
                    <View style={styles.row}>
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {t('meetings.detail.brief.vyAnswerTitle')}
                      </Text>
                      <Badge label={t('meetings.detail.brief.vyDraftBadge')} tone="warn" />
                    </View>

                    {vyAnswer.sentences.map((sentence, idx) => {
                      const safeSentence = sanitizeBriefMultiline(sentence.text);
                      if (safeSentence === '') return null;
                      const safeFacts = sentence.facts.filter(
                        (n) => typeof n === 'number' && Number.isInteger(n) && n > 0,
                      );
                      return (
                        <View key={`brief-sent-${idx}`} style={{ gap: 2 }}>
                          <Body>{safeSentence}</Body>
                          <Body tone="muted">
                            {t('meetings.detail.brief.vyCites', {
                              numbers: safeFacts.join(', '),
                            })}
                          </Body>
                        </View>
                      );
                    })}

                    {vyAnswer.dropped > 0 ? (
                      <Body tone="muted">
                        {t('meetings.detail.brief.vyDropped', {
                          count: String(vyAnswer.dropped),
                        })}
                      </Body>
                    ) : null}

                    {isVyStale ? (
                      <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                        <Banner tone="warn">
                          <Body tone="warning">{t('meetings.detail.brief.vyStale')}</Body>
                        </Banner>
                      </View>
                    ) : null}

                    <Body tone="muted">{t('meetings.detail.brief.vyPrivate')}</Body>
                  </View>
                ) : null}
              </View>
            )
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
