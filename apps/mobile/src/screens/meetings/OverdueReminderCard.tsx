// SPDX-License-Identifier: AGPL-3.0-only
// Overdue Action-Item Reminder Composer for MeetingDetailScreen (#9817, Refs #4889, Slice 3y, hardened #11257):
// Non-viewer readers on published minutes can select an overdue open item (`meetings.reminder.overdueItems`,
// sensitive read with `staleTime: Infinity`, `refetchOnWindowFocus: false`), preview/edit a Zalo-safe
// (<= 2,000-char) reminder built deterministically with AI off, optionally request Vy greeting/closing polish
// (`meetings.reminder.words`), and copy/share in 1 tap (including offline on cached drafts). Never auto-sends.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';
import { createTranslator } from '../../i18n.ts';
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
  loadMeetingOverdueItems,
  loadMeetingReminderWords,
  type MeetingActionFailureReason,
} from './actions.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import { safeMeetingErrorKey } from './model.ts';
import {
  buildMeetingReminderDraft,
  canViewOverdueReminderCard,
  computeDaysOverdue,
  formatReminderDay,
  REMINDER_MAX_CHARS,
  reminderLateOf,
  sanitizeReminderShareText,
  type ReminderLanguage,
  type ReminderOverdueItem,
  type ReminderOverdueItems,
  type ReminderWords,
  type ReminderWordsAiState,
} from './slice3y-model.ts';

export const UNBOUND_OVERDUE_USER_KEY = '__unbound__' as const;
export const MAX_OVERDUE_ITEM_TITLE_CODE_POINTS = 200;

export interface OverdueKernelErrorFence {
  mounted: boolean;
  currentScope: string;
  activeScope: string;
  aborted?: boolean;
  currentSeq?: number;
  expectedSeq?: number;
  sameOnlineTenantEpoch: boolean;
}

/**
 * Fail-closed user binding check: requires a non-empty trimmed userId and an
 * exact match against a non-empty trimmed session.boundUserId() (#11257).
 */
export function isStrictlyBoundOverdueUser(
  bound: string | null | undefined,
  userId: string | null | undefined,
): boolean {
  if (typeof userId !== 'string' || typeof bound !== 'string') return false;
  const trimmedUser = userId.trim();
  const trimmedBound = bound.trim();
  return trimmedUser.length > 0 && trimmedBound.length > 0 && trimmedBound === trimmedUser;
}

/**
 * Builds the React Query key for `meetings.reminder.overdueItems`, never placing
 * an empty string `''` in the userId segment when unbound (#11257).
 */
export function buildOverdueItemsQueryKey(input: {
  serverUrl: string;
  orgSlug: string;
  userId: string | null | undefined;
  meetingId: string;
}) {
  const normalizedUserId = typeof input.userId === 'string' ? input.userId.trim() : '';
  const userSegment =
    normalizedUserId.length > 0 ? normalizedUserId : UNBOUND_OVERDUE_USER_KEY;
  return [
    'meetings',
    'overdue-items',
    input.serverUrl,
    input.orgSlug,
    userSegment,
    input.meetingId,
  ] as const;
}

/**
 * Builds a tenant-scoped React Query filter for purging the overdue-items key family
 * for either an entire org on a server (on revocation/tenant switch/epoch change) or a
 * single meeting (on restriction/ineligibility/not-found) (#11257).
 */
export function createOverdueItemsPurgeFilter(scope: {
  serverUrl: string;
  orgSlug: string;
  meetingId?: string;
}) {
  if (scope.meetingId === undefined) {
    return {
      queryKey: ['meetings', 'overdue-items', scope.serverUrl, scope.orgSlug] as const,
    };
  }
  const targetMeetingId = scope.meetingId;
  return {
    queryKey: ['meetings', 'overdue-items', scope.serverUrl, scope.orgSlug] as const,
    predicate: (query: { queryKey: readonly unknown[] }) =>
      Array.isArray(query.queryKey) && query.queryKey[5] === targetMeetingId,
  };
}

/**
 * Reports a kernel error to the session manager only when the component is still
 * mounted on the same scope, non-aborted signal, active request sequence, and
 * active bound online tenant/epoch (#11257).
 */
export function dispatchFencedOverdueKernelError(
  fence: OverdueKernelErrorFence,
  report: (err: unknown) => unknown,
  err: unknown,
): boolean {
  if (!fence.mounted) return false;
  if (fence.currentScope !== fence.activeScope) return false;
  if (fence.aborted === true) return false;
  if (fence.expectedSeq !== undefined && fence.currentSeq !== fence.expectedSeq) {
    return false;
  }
  if (!fence.sameOnlineTenantEpoch) return false;
  void report(err);
  return true;
}

/**
 * Scrubs an overdue action-item title for display and accessibility labels using
 * Hermes-safe UTF-16 code-point sanitization (#11257).
 */
export function sanitizeOverdueItemTitle(raw: unknown): string {
  const cleaned = sanitizeHermesDisplayLine(raw);
  if (cleaned.length === 0) return '';
  if (cleaned.length <= MAX_OVERDUE_ITEM_TITLE_CODE_POINTS) return cleaned;
  let codePoints = 0;
  let endIndex = 0;
  while (endIndex < cleaned.length && codePoints < MAX_OVERDUE_ITEM_TITLE_CODE_POINTS) {
    const code = cleaned.charCodeAt(endIndex);
    const isPair =
      code >= 0xd800 &&
      code <= 0xdbff &&
      endIndex + 1 < cleaned.length &&
      cleaned.charCodeAt(endIndex + 1) >= 0xdc00 &&
      cleaned.charCodeAt(endIndex + 1) <= 0xdfff;
    endIndex += isPair ? 2 : 1;
    codePoints += 1;
  }
  return cleaned.slice(0, endIndex).trim();
}

interface OverdueReminderCardProps {
  meetingId: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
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
  stale?: boolean;
};

function makeStaleSessionError(epoch: number): QueryReasonError {
  const err: QueryReasonError = new Error('stale-session');
  err.stale = true;
  err.epoch = epoch;
  return err;
}

function formatReminderError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  if (
    outcome.reason === 'rate-limited' &&
    typeof outcome.retryAfterSeconds === 'number' &&
    Number.isFinite(outcome.retryAfterSeconds) &&
    outcome.retryAfterSeconds > 0
  ) {
    const seconds = Math.max(1, Math.ceil(outcome.retryAfterSeconds));
    return t('meetings.detail.error.rateLimitedWait', {
      seconds: String(seconds),
    });
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

function wordingStateMessageKey(state: ReminderWordsAiState) {
  if (state === 'used') return 'meetings.detail.reminder.wording.used' as const;
  if (state === 'off') return 'meetings.detail.reminder.wording.off' as const;
  if (state === 'busy') return 'meetings.detail.reminder.wording.busy' as const;
  if (state === 'budget') return 'meetings.detail.reminder.wording.budget' as const;
  return 'meetings.detail.reminder.wording.failed' as const;
}

function lateBadgeKey(late: 'days' | 'week' | 'weeks') {
  if (late === 'days') return 'meetings.detail.reminder.late.days' as const;
  if (late === 'week') return 'meetings.detail.reminder.late.week' as const;
  return 'meetings.detail.reminder.late.weeks' as const;
}

export function OverdueReminderCard(props: OverdueReminderCardProps) {
  const {
    meetingId,
    serverUrl,
    orgSlug,
    userId,
    role,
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
  const queryClient = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const normalizedServerUrl = serverUrl.trim();
  const normalizedOrgSlug = orgSlug.trim();
  const normalizedUserId = typeof userId === 'string' ? userId.trim() : '';
  const normalizedMeetingId = meetingId.trim();
  const hasValidScopeIds =
    normalizedServerUrl.length > 0 &&
    normalizedOrgSlug.length > 0 &&
    normalizedUserId.length > 0 &&
    normalizedMeetingId.length > 0;

  const currentScope = `${serverUrl}\0${orgSlug}\0${normalizedUserId}\0${meetingId}`;
  const currentSession = session.state();
  const effectiveReadOnly =
    isReadOnly || (currentSession.status === 'active' && currentSession.readOnly === true);
  const hasStrictUserBinding = isStrictlyBoundOverdueUser(session.boundUserId(), userId);
  const matchesActiveTenant =
    hasValidScopeIds &&
    currentSession.status === 'active' &&
    currentSession.serverUrl === serverUrl &&
    currentSession.orgSlug === orgSlug &&
    hasStrictUserBinding;
  const eligible =
    matchesActiveTenant &&
    canViewOverdueReminderCard({
      role,
      hasPublishedMinutes,
      resultsRestricted,
      accessRevoked,
    });

  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [reminderLang, setReminderLang] = useState<ReminderLanguage>(locale === 'en' ? 'en' : 'vi');
  const [vyWords, setVyWords] = useState<ReminderWords | null>(null);
  const [vyStatusNotice, setVyStatusNotice] = useState<{
    tone: 'info' | 'warn' | 'danger';
    text: string;
  } | null>(null);
  const [vyLoading, setVyLoading] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [shareActing, setShareActing] = useState(false);
  const [shareFeedback, setShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);
  const [retryActing, setRetryActing] = useState(false);
  const [, setSessionBindRevision] = useState(0);

  const mountedRef = useRef(true);
  const wordsActingRef = useRef(false);
  const wordsSeqRef = useRef(0);
  const shareActingRef = useRef(false);
  const shareSeqRef = useRef(0);
  const retryActingRef = useRef(false);
  const retrySeqRef = useRef(0);
  const overdueQuerySeqRef = useRef(0);
  const recoveredStaleKeyRef = useRef<string | null>(null);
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
    meetingId,
  });
  const eligibleRef = useRef(eligible);
  const accessRevokedRef = useRef(accessRevoked);
  const localeRef = useRef(locale);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);

  const overdueQueryKey = useMemo(
    () =>
      buildOverdueItemsQueryKey({
        serverUrl,
        orgSlug,
        userId,
        meetingId,
      }),
    [serverUrl, orgSlug, userId, meetingId],
  );

  function purgeOverdueQueries(scope: {
    serverUrl: string;
    orgSlug: string;
    meetingId?: string;
  }) {
    const filter = createOverdueItemsPurgeFilter(scope);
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

  function resetComposerSelectionState() {
    wordsActingRef.current = false;
    wordsSeqRef.current += 1;
    shareActingRef.current = false;
    shareSeqRef.current += 1;
    if (!mountedRef.current) return;
    setSelectedItemId(null);
    setVyWords(null);
    setVyStatusNotice(null);
    setVyLoading(false);
    setDraftText('');
    setShareActing(false);
    setShareFeedback(null);
  }

  function resetComposerState() {
    retryActingRef.current = false;
    retrySeqRef.current += 1;
    overdueQuerySeqRef.current += 1;
    resetComposerSelectionState();
    if (!mountedRef.current) return;
    setRetryActing(false);
  }

  function matchesTenantEpochSession(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      hasValidScopeIds &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isStrictlyBoundOverdueUser(bound, userId)
    );
  }

  function matchesOnlineTenantEpochSession(startEpoch: number): boolean {
    const cur = session.state();
    return matchesTenantEpochSession(startEpoch) && cur.status === 'active' && !cur.readOnly;
  }

  function isSameTenantEpoch(startEpoch: number): boolean {
    return mountedRef.current && matchesTenantEpochSession(startEpoch);
  }

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    return mountedRef.current && matchesOnlineTenantEpochSession(startEpoch);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      wordsActingRef.current = false;
      wordsSeqRef.current += 1;
      shareActingRef.current = false;
      shareSeqRef.current += 1;
      retryActingRef.current = false;
      retrySeqRef.current += 1;
      overdueQuerySeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    eligibleRef.current = eligible;
    accessRevokedRef.current = accessRevoked;
  }, [eligible, accessRevoked]);

  useEffect(() => {
    localeRef.current = locale;
  }, [locale]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    const prev = prevScopeInfoRef.current;
    if (prev.scope !== currentScope) {
      const tenantOrAccountChanged =
        prev.serverUrl !== serverUrl ||
        prev.orgSlug !== orgSlug ||
        (prev.userId !== '' && prev.userId !== normalizedUserId);
      purgeOverdueQueries(
        tenantOrAccountChanged
          ? { serverUrl: prev.serverUrl, orgSlug: prev.orgSlug }
          : { serverUrl: prev.serverUrl, orgSlug: prev.orgSlug, meetingId: prev.meetingId },
      );
      prevScopeInfoRef.current = {
        scope: currentScope,
        serverUrl,
        orgSlug,
        userId: normalizedUserId,
        meetingId,
      };
    }
    scopeRef.current = currentScope;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    recoveredStaleKeyRef.current = null;
    resetComposerState();
    setReminderLang(localeRef.current === 'en' ? 'en' : 'vi');
  }, [currentScope, serverUrl, orgSlug, normalizedUserId, meetingId, queryClient]);

  useEffect(() => {
    if (selectedItemId === null) {
      setReminderLang(locale === 'en' ? 'en' : 'vi');
    }
  }, [locale, selectedItemId]);

  useEffect(() => {
    if (!aiEnabled || effectiveReadOnly) {
      wordsActingRef.current = false;
      wordsSeqRef.current += 1;
      setVyLoading(false);
    }
    if (effectiveReadOnly) {
      retryActingRef.current = false;
      retrySeqRef.current += 1;
      setRetryActing(false);
    }
  }, [aiEnabled, effectiveReadOnly]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    const initialState = session.state();
    let wasSameTenant =
      hasValidScopeIds &&
      initialState.status === 'active' &&
      initialState.serverUrl === serverUrl &&
      initialState.orgSlug === orgSlug &&
      isStrictlyBoundOverdueUser(session.boundUserId(), userId);
    let wasOnlineTenant = wasSameTenant && initialState.status === 'active' && !initialState.readOnly;

    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;

      const matchesTenant =
        hasValidScopeIds &&
        cur.status === 'active' &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        isStrictlyBoundOverdueUser(bound, userId);
      const matchesOnlineTenant = matchesTenant && cur.status === 'active' && !cur.readOnly;

      if (epochChanged || !matchesTenant) {
        const prevTenant = wasSameTenant;
        const prevOnline = wasOnlineTenant;
        wasSameTenant = matchesTenant;
        wasOnlineTenant = matchesOnlineTenant;
        revokedErrRef.current = null;
        notFoundErrRef.current = null;
        recoveredStaleKeyRef.current = null;
        resetComposerState();
        purgeOverdueQueries({ serverUrl, orgSlug });
        if (
          mountedRef.current &&
          (epochChanged || prevTenant !== matchesTenant || prevOnline !== matchesOnlineTenant)
        ) {
          setSessionBindRevision((n) => n + 1);
        }
        return;
      }

      if (!matchesOnlineTenant) {
        const hadTenant = wasSameTenant;
        const hadOnline = wasOnlineTenant;
        wasSameTenant = true;
        wasOnlineTenant = false;
        wordsActingRef.current = false;
        wordsSeqRef.current += 1;
        retryActingRef.current = false;
        retrySeqRef.current += 1;
        if (mountedRef.current) {
          setVyLoading(false);
          setRetryActing(false);
          if (hadOnline || !hadTenant) {
            setSessionBindRevision((n) => n + 1);
          }
        }
        return;
      }

      const becameActiveOrOnline = !wasSameTenant || !wasOnlineTenant;
      wasSameTenant = true;
      wasOnlineTenant = true;
      if (becameActiveOrOnline && mountedRef.current) {
        setSessionBindRevision((n) => n + 1);
      }
    });
  }, [serverUrl, orgSlug, userId, meetingId, hasValidScopeIds, queryClient]);

  // Sensitive read (`sensitive: true`): fetch once per mount/invalidation, never refetch on window focus.
  const overdueQuery = useQuery<ReminderOverdueItems, QueryReasonError>({
    queryKey: overdueQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      const querySeq = ++overdueQuerySeqRef.current;
      if (
        signal.aborted ||
        scopeRef.current !== activeScope ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw makeStaleSessionError(startEpoch);
      }
      let outcome: Awaited<ReturnType<typeof loadMeetingOverdueItems>>;
      try {
        outcome = await loadMeetingOverdueItems(
          {
            client,
            isOffline: effectiveReadOnly,
            onKernelError: (err) => {
              dispatchFencedOverdueKernelError(
                {
                  mounted: mountedRef.current,
                  currentScope: scopeRef.current,
                  activeScope,
                  aborted: signal.aborted,
                  currentSeq: overdueQuerySeqRef.current,
                  expectedSeq: querySeq,
                  sameOnlineTenantEpoch: isSameOnlineTenantEpoch(startEpoch),
                },
                (e) => session.reportKernelError(e),
                err,
              );
            },
          },
          {
            meetingId,
            role,
            hasPublishedMinutes,
            resultsRestricted,
            accessRevoked,
          },
        );
      } catch (thrown) {
        if (
          signal.aborted ||
          !matchesOnlineTenantEpochSession(startEpoch) ||
          (thrown instanceof Error && thrown.name === 'AbortError')
        ) {
          throw makeStaleSessionError(startEpoch);
        }
        const fallbackErr: QueryReasonError = new Error('refused');
        fallbackErr.reason = 'refused';
        fallbackErr.retryAfterSeconds = null;
        fallbackErr.epoch = startEpoch;
        throw fallbackErr;
      }
      if (signal.aborted || !matchesOnlineTenantEpochSession(startEpoch)) {
        throw makeStaleSessionError(startEpoch);
      }
      if (!outcome.ok) {
        const err: QueryReasonError = new Error(outcome.reason);
        err.reason = outcome.reason;
        err.retryAfterSeconds = outcome.retryAfterSeconds ?? null;
        err.epoch = startEpoch;
        if (
          mountedRef.current &&
          scopeRef.current === activeScope &&
          overdueQuerySeqRef.current === querySeq &&
          eligibleRef.current &&
          !accessRevokedRef.current &&
          isSameOnlineTenantEpoch(startEpoch)
        ) {
          if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            purgeOverdueQueries({ serverUrl, orgSlug });
            revokedErrRef.current = err;
            onScopeRevokedRef.current();
          } else if (outcome.reason === 'not-found') {
            purgeOverdueQueries({ serverUrl, orgSlug, meetingId });
            notFoundErrRef.current = err;
            onMeetingNotFoundRef.current();
          }
        }
        throw err;
      }
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        overdueQuerySeqRef.current !== querySeq ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw makeStaleSessionError(startEpoch);
      }
      return outcome.value;
    },
    enabled: eligible && hasLiveDetail && !effectiveReadOnly,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = overdueQuery.error;
    if (!err || !err.reason) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      return;
    }
    const errEpoch = typeof err.epoch === 'number' ? err.epoch : meetingsCache.epoch();
    if (
      !mountedRef.current ||
      isReadOnly ||
      accessRevoked ||
      scopeRef.current !== currentScope ||
      !isSameOnlineTenantEpoch(errEpoch)
    ) {
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (revokedErrRef.current !== err) {
        purgeOverdueQueries({ serverUrl, orgSlug });
        revokedErrRef.current = err;
        onScopeRevokedRef.current();
      }
    } else if (err.reason === 'not-found') {
      if (notFoundErrRef.current !== err) {
        purgeOverdueQueries({ serverUrl, orgSlug, meetingId });
        notFoundErrRef.current = err;
        onMeetingNotFoundRef.current();
      }
    }
  }, [
    overdueQuery.error,
    isReadOnly,
    accessRevoked,
    currentScope,
    serverUrl,
    orgSlug,
    userId,
    meetingId,
    queryClient,
  ]);

  const isStaleSessionError =
    overdueQuery.isError &&
    (overdueQuery.error.stale === true || overdueQuery.error.message === 'stale-session');
  const currentEpoch = meetingsCache.epoch();
  const staleRecoveryKey = `${currentScope}\0${currentEpoch}`;
  const canRecoverStaleSession =
    isStaleSessionError &&
    eligible &&
    hasLiveDetail &&
    !effectiveReadOnly &&
    !overdueQuery.isFetching &&
    !retryActing &&
    matchesOnlineTenantEpochSession(currentEpoch);

  useEffect(() => {
    if (!isStaleSessionError) {
      recoveredStaleKeyRef.current = null;
      return;
    }
    if (!canRecoverStaleSession) return;
    if (recoveredStaleKeyRef.current === staleRecoveryKey) return;
    if (retryActingRef.current) return;

    recoveredStaleKeyRef.current = staleRecoveryKey;
    const activeScope = currentScope;
    const seq = ++retrySeqRef.current;
    retryActingRef.current = true;
    setRetryActing(true);
    void Promise.resolve(overdueQuery.refetch())
      .catch(() => undefined)
      .finally(() => {
        if (scopeRef.current === activeScope && retrySeqRef.current === seq) {
          retryActingRef.current = false;
          if (mountedRef.current) {
            setRetryActing(false);
          }
        }
      });
  }, [
    isStaleSessionError,
    canRecoverStaleSession,
    staleRecoveryKey,
    currentScope,
    overdueQuery.refetch,
  ]);

  const items = useMemo(() => overdueQuery.data?.items ?? [], [overdueQuery.data]);
  const selectedItem = useMemo(
    () => items.find((entry) => entry.itemId === selectedItemId) ?? null,
    [items, selectedItemId],
  );

  const isCardHidden =
    !eligible || accessRevoked || resultsRestricted || ((!hasLiveDetail || effectiveReadOnly) && items.length === 0);

  useEffect(() => {
    if (accessRevoked || resultsRestricted || !eligible) {
      resetComposerState();
      purgeOverdueQueries(
        accessRevoked
          ? { serverUrl, orgSlug }
          : { serverUrl, orgSlug, meetingId },
      );
      return;
    }
    if (isCardHidden) {
      resetComposerState();
    }
  }, [
    accessRevoked,
    resultsRestricted,
    eligible,
    isCardHidden,
    serverUrl,
    orgSlug,
    meetingId,
    queryClient,
  ]);

  useEffect(() => {
    if (selectedItemId !== null && !items.some((i) => i.itemId === selectedItemId)) {
      resetComposerSelectionState();
    }
  }, [items, selectedItemId]);

  function buildDraftFor(
    item: ReminderOverdueItem,
    lang: ReminderLanguage,
    customWords: ReminderWords | null,
  ): string {
    const tr = createTranslator(lang);
    const built = buildMeetingReminderDraft({
      title: sanitizeOverdueItemTitle(item.title),
      dueOn: item.dueOn,
      labels: {
        greeting: customWords?.greeting ?? tr('meetings.detail.reminder.greeting'),
        line: (title, date) => tr('meetings.detail.reminder.line', { title, date }),
        closing: customWords?.closing ?? tr('meetings.detail.reminder.closing'),
      },
      max: REMINDER_MAX_CHARS,
    });
    return built.ok ? built.text : '';
  }

  function handleSelectItem(item: ReminderOverdueItem) {
    if (shareActingRef.current) return;
    wordsActingRef.current = false;
    wordsSeqRef.current += 1;
    shareSeqRef.current += 1;
    setVyLoading(false);
    setVyWords(null);
    setVyStatusNotice(null);
    setShareFeedback(null);
    if (selectedItemId === item.itemId) {
      setSelectedItemId(null);
      setDraftText('');
      return;
    }
    setSelectedItemId(item.itemId);
    setDraftText(buildDraftFor(item, reminderLang, null));
  }

  function handleSwitchLanguage(nextLang: ReminderLanguage) {
    if (shareActingRef.current || wordsActingRef.current) return;
    if (nextLang === reminderLang) return;
    wordsActingRef.current = false;
    wordsSeqRef.current += 1;
    shareSeqRef.current += 1;
    setVyLoading(false);
    setVyWords(null);
    setVyStatusNotice(null);
    setShareFeedback(null);
    setReminderLang(nextLang);
    if (selectedItem) {
      setDraftText(buildDraftFor(selectedItem, nextLang, null));
    }
  }

  function handleResetDefaultWording() {
    if (!selectedItem || shareActingRef.current) return;
    wordsActingRef.current = false;
    wordsSeqRef.current += 1;
    shareSeqRef.current += 1;
    setVyLoading(false);
    setVyWords(null);
    setVyStatusNotice(null);
    setShareFeedback(null);
    setDraftText(buildDraftFor(selectedItem, reminderLang, null));
  }

  async function handleRetryOverdue() {
    if (
      !mountedRef.current ||
      effectiveReadOnly ||
      overdueQuery.isFetching ||
      retryActingRef.current ||
      !eligibleRef.current ||
      accessRevokedRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (scopeRef.current !== activeScope || !isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const seq = ++retrySeqRef.current;
    retryActingRef.current = true;
    setRetryActing(true);
    try {
      await overdueQuery.refetch();
    } catch {
      // React Query captures refetch failures; keep the retry control recoverable.
    } finally {
      if (scopeRef.current === activeScope && retrySeqRef.current === seq) {
        retryActingRef.current = false;
        if (mountedRef.current) {
          setRetryActing(false);
        }
      }
    }
  }

  async function handleAskVyWording() {
    if (
      !mountedRef.current ||
      !selectedItem ||
      !eligibleRef.current ||
      accessRevokedRef.current ||
      effectiveReadOnly ||
      !aiEnabled ||
      vyLoading ||
      wordsActingRef.current ||
      shareActingRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (scopeRef.current !== activeScope || !isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const seq = ++wordsSeqRef.current;
    const targetItem = selectedItem;
    const targetLang = reminderLang;
    const late = reminderLateOf(computeDaysOverdue(targetItem.dueOn));

    wordsActingRef.current = true;
    setVyLoading(true);
    setVyStatusNotice(null);

    try {
      const outcome = await loadMeetingReminderWords(
        {
          client,
          isOffline: effectiveReadOnly,
          onKernelError: (err) => {
            dispatchFencedOverdueKernelError(
              {
                mounted: mountedRef.current,
                currentScope: scopeRef.current,
                activeScope,
                currentSeq: wordsSeqRef.current,
                expectedSeq: seq,
                sameOnlineTenantEpoch: isSameOnlineTenantEpoch(startEpoch),
              },
              (e) => session.reportKernelError(e),
              err,
            );
          },
        },
        {
          late,
          language: targetLang,
          role,
          aiEnabled,
          accessRevoked,
        },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        wordsSeqRef.current !== seq ||
        !isSameOnlineTenantEpoch(startEpoch) ||
        !eligibleRef.current ||
        accessRevokedRef.current
      ) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeOverdueQueries({ serverUrl, orgSlug });
          resetComposerState();
          onScopeRevokedRef.current();
          return;
        }
        setVyStatusNotice({
          tone: 'danger',
          text: formatReminderError(outcome),
        });
        return;
      }

      const wording = outcome.value;
      if (wording.ai === 'used' && wording.words) {
        shareSeqRef.current += 1;
        shareActingRef.current = false;
        setShareActing(false);
        setShareFeedback(null);
        setVyWords(wording.words);
        setDraftText(buildDraftFor(targetItem, targetLang, wording.words));
        setVyStatusNotice({
          tone: 'info',
          text: t(wordingStateMessageKey('used')),
        });
      } else {
        setVyStatusNotice({
          tone: wording.ai === 'failed' ? 'warn' : 'info',
          text: t(wordingStateMessageKey(wording.ai)),
        });
      }
    } catch {
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        wordsSeqRef.current !== seq ||
        !isSameOnlineTenantEpoch(startEpoch) ||
        !eligibleRef.current ||
        accessRevokedRef.current
      ) {
        return;
      }
      setVyStatusNotice({
        tone: 'danger',
        text: t(safeMeetingErrorKey('refused')),
      });
    } finally {
      if (scopeRef.current === activeScope && wordsSeqRef.current === seq) {
        wordsActingRef.current = false;
        if (mountedRef.current) {
          setVyLoading(false);
        }
      }
    }
  }

  async function handleCopyOrShare(mode: 'copy' | 'share') {
    if (
      !mountedRef.current ||
      shareActingRef.current ||
      wordsActingRef.current ||
      vyLoading ||
      !eligibleRef.current ||
      accessRevokedRef.current
    ) {
      return;
    }
    const cleanText = sanitizeReminderShareText(draftText);
    const cleanTextLength = Array.from(cleanText).length;
    if (cleanTextLength === 0 || cleanTextLength > REMINDER_MAX_CHARS) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (scopeRef.current !== activeScope || !isSameTenantEpoch(startEpoch)) {
      return;
    }
    const seq = ++shareSeqRef.current;
    shareActingRef.current = true;
    setShareActing(true);
    setShareFeedback(null);

    try {
      if (mode === 'copy') {
        const copied = await sharePort.copyText(cleanText);
        if (
          !mountedRef.current ||
          scopeRef.current !== activeScope ||
          shareSeqRef.current !== seq ||
          !isSameTenantEpoch(startEpoch) ||
          !eligibleRef.current ||
          accessRevokedRef.current
        ) {
          return;
        }
        setShareFeedback(
          copied
            ? { tone: 'info', text: t('meetings.detail.reminder.copied') }
            : { tone: 'danger', text: t('meetings.detail.reminder.shareUnavailable') },
        );
        return;
      }
      const result = await sharePort.shareText({
        title: t('meetings.detail.reminder.title'),
        message: cleanText,
      });
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        shareSeqRef.current !== seq ||
        !isSameTenantEpoch(startEpoch) ||
        !eligibleRef.current ||
        accessRevokedRef.current
      ) {
        return;
      }
      if (result === 'shared') {
        setShareFeedback({ tone: 'info', text: t('meetings.detail.reminder.shared') });
      } else if (result === 'unavailable') {
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.reminder.shareUnavailable') });
      }
    } catch {
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        shareSeqRef.current !== seq ||
        !isSameTenantEpoch(startEpoch) ||
        !eligibleRef.current ||
        accessRevokedRef.current
      ) {
        return;
      }
      setShareFeedback({ tone: 'danger', text: t('meetings.detail.reminder.shareUnavailable') });
    } finally {
      if (scopeRef.current === activeScope && shareSeqRef.current === seq) {
        shareActingRef.current = false;
        if (mountedRef.current) {
          setShareActing(false);
        }
      }
    }
  }

  if (!eligible) return null;
  if ((!hasLiveDetail || effectiveReadOnly) && items.length === 0) return null;
  const recoveringStaleSession =
    isStaleSessionError &&
    items.length === 0 &&
    hasLiveDetail &&
    !effectiveReadOnly &&
    (overdueQuery.isFetching ||
      retryActing ||
      (canRecoverStaleSession && recoveredStaleKeyRef.current !== staleRecoveryKey));
  if (!overdueQuery.isPending && !overdueQuery.isError && items.length === 0) {
    return null;
  }

  const cleanDraft = sanitizeReminderShareText(draftText);
  const draftLength = Array.from(cleanDraft).length;
  const draftTooLong = draftLength > REMINDER_MAX_CHARS;
  const canShareDraft = selectedItem !== null && draftLength > 0 && !draftTooLong;
  const retryBusy = retryActing || overdueQuery.isFetching;

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={styles.row}>
        <SectionHeading>{t('meetings.detail.reminder.title')}</SectionHeading>
        {items.length > 0 ? (
          <Badge
            label={t('meetings.detail.reminder.countBadge', { count: String(items.length) })}
            tone="warn"
          />
        ) : null}
      </View>
      <Body tone="muted">{t('meetings.detail.reminder.subtitle')}</Body>

      {effectiveReadOnly ? (
        <View accessibilityLiveRegion="polite">
          <Banner tone="info">
            <Body tone="muted">{t('meetings.detail.reminder.offlineNote')}</Body>
          </Banner>
        </View>
      ) : null}

      {(overdueQuery.isPending || recoveringStaleSession) && hasLiveDetail && !effectiveReadOnly ? (
        <View
          accessibilityLiveRegion="polite"
          style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
        >
          <ActivityIndicator accessibilityLabel={t('meetings.detail.reminder.loading')} />
          <Body tone="muted">{t('meetings.detail.reminder.loading')}</Body>
        </View>
      ) : overdueQuery.isError && items.length === 0 ? (
        <View style={{ gap: 8 }}>
          <View accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Banner tone="danger">
              <Body tone="danger">
                {formatReminderError({
                  reason: overdueQuery.error.reason ?? 'refused',
                  retryAfterSeconds: overdueQuery.error.retryAfterSeconds,
                })}
              </Body>
            </Banner>
          </View>
          <View style={{ alignSelf: 'flex-start' }}>
            <SecondaryButton
              label={t('meetings.prep.retry')}
              busy={retryBusy}
              disabled={effectiveReadOnly || retryBusy}
              onPress={() => void handleRetryOverdue()}
            />
          </View>
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          <View style={{ gap: 8 }}>
            {items.map((item) => {
              const selected = selectedItemId === item.itemId;
              const safeTitle = sanitizeOverdueItemTitle(item.title);
              const dueText = sanitizeHermesDisplayLine(formatReminderDay(item.dueOn) ?? item.dueOn);
              const late = reminderLateOf(computeDaysOverdue(item.dueOn));
              return (
                <Pressable
                  key={item.itemId}
                  accessibilityRole="button"
                  accessibilityState={{ selected, disabled: shareActing }}
                  accessibilityLabel={`${safeTitle}, ${t('meetings.detail.reminder.dueLabel', { date: dueText })}`}
                  disabled={shareActing}
                  onPress={() => handleSelectItem(item)}
                  style={{
                    minHeight: 48,
                    borderWidth: selected ? 2 : 1,
                    borderColor: selected ? palette.primary : palette.border,
                    borderRadius: 10,
                    padding: 10,
                    backgroundColor: palette.background,
                    opacity: shareActing ? 0.55 : 1,
                    gap: 6,
                  }}
                >
                  <Body>{safeTitle}</Body>
                  <View style={styles.actionsRow}>
                    <Badge
                      label={t('meetings.detail.reminder.dueLabel', { date: dueText })}
                      tone="danger"
                    />
                    <Badge label={t(lateBadgeKey(late))} tone="warn" />
                  </View>
                </Pressable>
              );
            })}
          </View>

          {!selectedItem ? (
            <Body tone="muted">{t('meetings.detail.reminder.selectHint')}</Body>
          ) : (
            <View
              style={{
                borderTopWidth: 1,
                borderTopColor: palette.border,
                paddingTop: 10,
                gap: 10,
              }}
            >
              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                  {t('meetings.detail.reminder.languageLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  <ChoiceChip
                    label={t('meetings.detail.reminder.langVi')}
                    selected={reminderLang === 'vi'}
                    disabled={vyLoading || shareActing}
                    onPress={() => handleSwitchLanguage('vi')}
                  />
                  <ChoiceChip
                    label={t('meetings.detail.reminder.langEn')}
                    selected={reminderLang === 'en'}
                    disabled={vyLoading || shareActing}
                    onPress={() => handleSwitchLanguage('en')}
                  />
                </View>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                  {t('meetings.detail.reminder.draftLabel')}
                </Text>
                {vyWords ? (
                  <View style={styles.actionsRow}>
                    <Badge label={t('meetings.detail.reminder.vyBadge')} tone="warn" />
                  </View>
                ) : null}
                <TextInput
                  value={draftText}
                  editable={!vyLoading && !shareActing}
                  onChangeText={(next) => {
                    if (wordsActingRef.current) return;
                    shareSeqRef.current += 1;
                    shareActingRef.current = false;
                    setShareActing(false);
                    setDraftText(next);
                    setShareFeedback(null);
                  }}
                  multiline
                  numberOfLines={5}
                  textAlignVertical="top"
                  placeholder={t('meetings.detail.reminder.draftPlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('meetings.detail.reminder.draftLabel')}
                  style={[
                    styles.input,
                    {
                      minHeight: 120,
                      borderColor: draftTooLong ? palette.danger : palette.border,
                      color: palette.text,
                      backgroundColor: palette.background,
                      opacity: vyLoading || shareActing ? 0.65 : 1,
                    },
                  ]}
                />
                <Text
                  style={[
                    styles.meta,
                    { color: draftTooLong ? palette.danger : palette.muted },
                  ]}
                >
                  {t('meetings.detail.reminder.charCount', {
                    count: String(draftLength),
                    max: String(REMINDER_MAX_CHARS),
                  })}
                </Text>
                {draftTooLong ? (
                  <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                    <Banner tone="danger">
                      <Body tone="danger">
                        {t('meetings.detail.reminder.tooLong', {
                          max: String(REMINDER_MAX_CHARS),
                        })}
                      </Body>
                    </Banner>
                  </View>
                ) : draftLength === 0 ? (
                  <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                    <Banner tone="warn">
                      <Body tone="warning">{t('meetings.detail.reminder.emptyDraft')}</Body>
                    </Banner>
                  </View>
                ) : null}
              </View>

              {aiEnabled && !effectiveReadOnly ? (
                <View style={{ gap: 6 }}>
                  <Body tone="muted">{t('meetings.detail.reminder.vyNote')}</Body>
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={
                        vyLoading
                          ? t('meetings.detail.reminder.vyLoading')
                          : vyWords
                            ? t('meetings.detail.reminder.vyAgain')
                            : t('meetings.detail.reminder.vyButton')
                      }
                      busy={vyLoading}
                      disabled={vyLoading || shareActing || effectiveReadOnly}
                      onPress={() => void handleAskVyWording()}
                    />
                    {vyWords ? (
                      <SecondaryButton
                        label={t('meetings.detail.reminder.vyReset')}
                        disabled={vyLoading || shareActing}
                        onPress={handleResetDefaultWording}
                      />
                    ) : null}
                  </View>
                </View>
              ) : !aiEnabled ? (
                <View accessibilityLiveRegion="polite">
                  <Banner tone="info">
                    <Body tone="muted">{t('meetings.detail.reminder.aiOffNote')}</Body>
                  </Banner>
                </View>
              ) : null}

              {vyStatusNotice ? (
                <View
                  accessibilityRole={vyStatusNotice.tone === 'info' ? undefined : 'alert'}
                  accessibilityLiveRegion="polite"
                >
                  <Banner tone={vyStatusNotice.tone}>
                    <Body
                      tone={
                        vyStatusNotice.tone === 'danger'
                          ? 'danger'
                          : vyStatusNotice.tone === 'warn'
                            ? 'warning'
                            : 'muted'
                      }
                    >
                      {vyStatusNotice.text}
                    </Body>
                  </Banner>
                </View>
              ) : null}

              <View style={styles.actionsRow}>
                <PrimaryButton
                  label={t('meetings.detail.reminder.copyButton')}
                  disabled={!canShareDraft || shareActing || vyLoading}
                  onPress={() => void handleCopyOrShare('copy')}
                />
                <SecondaryButton
                  label={t('meetings.detail.reminder.shareButton')}
                  disabled={!canShareDraft || shareActing || vyLoading}
                  onPress={() => void handleCopyOrShare('share')}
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
          )}
        </View>
      )}
    </View>
  );
}
