// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Meetings Insights sub-tab ("Thống kê", #9764, Refs #4889):
// (1) Weekly Keyword Trackers (`meetings.tracker.week`, 0..12 week stepper, diacritic-insensitive
//     term filter, tap-to-open meeting, 1-tap Copy/Share weekly report),
// (2) Tracked Terms (`meetings.tracker.list`, owner/admin add/remove with 20-term validation),
// (3) Personal Tracker Alert switch (`meetings.tracker.alertGet` / `alertSet`),
// (4) Owner/Admin Weekly Meeting Load (`meetings.load.week`, sortable member breakdown with zero
//     raw UUIDs, recurring series trim candidates with tap-to-open, 1-tap Copy/Share summary).
// 100% deterministic (zero AI), tenant-scoped caches, and strict role/revocation/offline guards.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  Share,
  Text,
  TextInput,
  View,
} from 'react-native';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  CheckboxRow,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  addMeetingTrackerTerm,
  loadMeetingLoadWeek,
  loadMeetingOrgMembers,
  loadMeetingTrackerAlert,
  loadMeetingTrackerTerms,
  loadMeetingTrackerWeek,
  removeMeetingTrackerTerm,
  setMeetingTrackerAlert,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  canManageMeetingTrackers,
  canViewMeetingLoad,
  canViewMeetingsInsights,
  clampLoadWeeksBack,
  clampTrackerWeeksBack,
  clearRevokedMeetingsQueries,
  filterWeeklyTrackerTerms,
  formatIsoDayForLocale,
  formatLoadDuration,
  formatWeeklyLoadSummaryPlainText,
  formatWeeklyTrackerReportPlainText,
  LOAD_SERIES_MIN_MEETINGS,
  LOAD_SERIES_WEEKS,
  LOAD_WEEKS_BACK_MAX,
  resolveLoadMemberDisplayName,
  safeMeetingErrorKey,
  sortLoadMembers,
  TRACKER_TERM_DIGITS_MAX,
  TRACKER_TERM_MAX_LENGTH,
  TRACKER_TERMS_MAX,
  TRACKER_WEEKS_BACK_MAX,
  validateTrackerTermInput,
  type MeetingLoadSortBy,
  type MeetingLoadWeek,
  type MeetingTrackerAlertState,
  type MeetingTrackerTermsResult,
  type MeetingTrackerWeek,
  type OrgMemberSummary,
  type TrackerTermValidationError,
} from './model.ts';
import { isCombiningMarkCodePoint } from './hermes-unicode.ts';
import { copyOrShareQuoteText } from './transcript-search.ts';

export interface MeetingInsightsViewProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isReadOnly?: boolean;
  isActiveTab?: boolean;
  sharePort?: SharePort;
  headerContent: ReactNode;
  onOpenMeeting: (meetingId: string) => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
};

const TRACKER_INPUT_MAX_RAW_UNITS = 1024;
const TRACKER_INPUT_MAX_CODE_POINTS = TRACKER_TERM_MAX_LENGTH * 3;
const TRACKER_INPUT_MAX_TRAILING_MARKS = 8;

function takeCodePoints(input: string, maxCodePoints: number, maxTrailingMarks = 0): string {
  let count = 0;
  let trailingMarks = 0;
  let endIndex = 0;
  for (const ch of input) {
    if (count >= maxCodePoints) {
      const cp = ch.codePointAt(0);
      if (trailingMarks < maxTrailingMarks && cp !== undefined && isCombiningMarkCodePoint(cp)) {
        trailingMarks += 1;
        endIndex += ch.length;
        continue;
      }
      break;
    }
    count += 1;
    endIndex += ch.length;
  }
  return endIndex === input.length ? input : input.slice(0, endIndex);
}

export function normalizeTrackerInput(raw: string): string {
  const boundedRaw =
    raw.length > TRACKER_INPUT_MAX_RAW_UNITS
      ? takeCodePoints(raw, TRACKER_INPUT_MAX_RAW_UNITS, TRACKER_INPUT_MAX_TRAILING_MARKS)
      : raw;
  const nfc = boundedRaw.normalize('NFC');
  return takeCodePoints(nfc, TRACKER_INPUT_MAX_CODE_POINTS);
}

function formatWeekOffsetLabel(weeksBack: number): string {
  if (weeksBack <= 0) return t('meetings.insights.thisWeek');
  if (weeksBack === 1) return t('meetings.insights.lastWeek');
  return t('meetings.insights.weeksAgo', { count: String(weeksBack) });
}

function formatOutcomeError(outcome: {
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

function mapValidationErrorText(reason: TrackerTermValidationError): string {
  switch (reason) {
    case 'empty':
      return t('meetings.insights.trackers.validation.empty');
    case 'too-long':
      return t('meetings.insights.trackers.validation.tooLong', {
        max: String(TRACKER_TERM_MAX_LENGTH),
      });
    case 'no-letter':
      return t('meetings.insights.trackers.validation.noLetter');
    case 'contact-or-url':
      return t('meetings.insights.trackers.validation.contactOrUrl');
    case 'too-many-digits':
      return t('meetings.insights.trackers.validation.tooManyDigits', {
        max: String(TRACKER_TERM_DIGITS_MAX),
      });
    case 'duplicate':
      return t('meetings.insights.trackers.validation.duplicate');
    case 'limit-reached':
      return t('meetings.insights.trackers.validation.limitReached', {
        max: String(TRACKER_TERMS_MAX),
      });
  }
}

export function MeetingInsightsView(props: MeetingInsightsViewProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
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
        openShareSheet: (content) => Share.share(content),
      }),
    [sharePort],
  );

  const [trackerWeeksBack, setTrackerWeeksBack] = useState(0);
  const [termFilter, setTermFilter] = useState('');
  const [newTerm, setNewTerm] = useState('');
  const [addingTerm, setAddingTerm] = useState(false);
  const [removingTermId, setRemovingTermId] = useState<string | null>(null);
  const [termFeedback, setTermFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);
  const [savingAlert, setSavingAlert] = useState(false);
  const [alertFeedback, setAlertFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);
  const [trackerShareBusy, setTrackerShareBusy] = useState(false);
  const [trackerShareFeedback, setTrackerShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  const [loadWeeksBack, setLoadWeeksBack] = useState(0);
  const [loadSortBy, setLoadSortBy] = useState<MeetingLoadSortBy>('minutes');
  const [loadShareBusy, setLoadShareBusy] = useState(false);
  const [loadShareFeedback, setLoadShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const mountedRef = useRef(true);
  const scopeRef = useRef(currentScope);
  const prevReadOnlyRef = useRef(isReadOnly);
  const termActionSeqRef = useRef(0);
  const alertActionSeqRef = useRef(0);
  const trackerShareSeqRef = useRef(0);
  const loadShareSeqRef = useRef(0);
  const termActionInFlightRef = useRef(false);
  const alertActionInFlightRef = useRef(false);
  const trackerShareInFlightRef = useRef(false);
  const loadShareInFlightRef = useRef(false);
  const revokedErrRef = useRef<Error | null>(null);

  function resetActionGuards() {
    termActionSeqRef.current += 1;
    alertActionSeqRef.current += 1;
    trackerShareSeqRef.current += 1;
    loadShareSeqRef.current += 1;
    termActionInFlightRef.current = false;
    alertActionInFlightRef.current = false;
    trackerShareInFlightRef.current = false;
    loadShareInFlightRef.current = false;
  }

  function resetBusyState() {
    setAddingTerm(false);
    setRemovingTermId(null);
    setSavingAlert(false);
    setTrackerShareBusy(false);
    setLoadShareBusy(false);
  }

  function clearDraftsAndFeedback() {
    setTermFilter('');
    setNewTerm('');
    setTermFeedback(null);
    setAlertFeedback(null);
    setTrackerShareFeedback(null);
    setLoadShareFeedback(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resetActionGuards();
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    resetActionGuards();
    revokedErrRef.current = null;
    setTrackerWeeksBack(0);
    setLoadWeeksBack(0);
    setLoadSortBy('minutes');
    resetBusyState();
    clearDraftsAndFeedback();
  }, [currentScope]);

  useEffect(() => {
    const readOnlyActivated = isReadOnly && !prevReadOnlyRef.current;
    prevReadOnlyRef.current = isReadOnly;
    if (readOnlyActivated) {
      resetActionGuards();
      resetBusyState();
    }
  }, [isReadOnly]);

  useEffect(() => {
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const stillValid =
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        userId !== null &&
        bound !== null &&
        bound === userId &&
        userId.length > 0;
      if (!stillValid) {
        resetActionGuards();
        if (mountedRef.current) {
          resetBusyState();
          const isRevokedOrSwitched =
            cur.status !== 'active' ||
            cur.serverUrl !== serverUrl ||
            cur.orgSlug !== orgSlug ||
            userId === null ||
            userId.length === 0 ||
            bound === null ||
            bound !== userId;
          if (isRevokedOrSwitched) {
            clearDraftsAndFeedback();
          }
        }
      }
    });
  }, [serverUrl, orgSlug, userId]);

  const canViewInsights = canViewMeetingsInsights({ role });
  const canManageTrackers = canManageMeetingTrackers({ role });
  const canViewLoad = canViewMeetingLoad({ role });

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      userId !== null &&
      bound !== null &&
      bound === userId &&
      userId.length > 0
    );
  }

  function isSameTenantMountedEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  function makeFencedKernelError(
    startEpoch: number,
    activeScope = currentScope,
    signal?: AbortSignal,
  ): (err: unknown) => void {
    return (err: unknown) => {
      if (signal?.aborted) return;
      if (!isSameTenantMountedEpoch(activeScope, startEpoch)) return;
      void session.reportKernelError(err);
    };
  }

  function canIssueLiveRead(): boolean {
    return (
      canViewInsights &&
      !isReadOnly &&
      isActiveTab &&
      Boolean(userId) &&
      isSameTenantMountedEpoch(currentScope, meetingsCache.epoch())
    );
  }

  const trackerWeekQueryKey = useMemo(
    () => ['meetings', 'tracker-week', serverUrl, orgSlug, userId ?? '', trackerWeeksBack] as const,
    [serverUrl, orgSlug, userId, trackerWeeksBack],
  );
  const trackerListQueryKey = useMemo(
    () => ['meetings', 'tracker-list', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );
  const trackerAlertQueryKey = useMemo(
    () => ['meetings', 'tracker-alert', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );
  const loadWeekQueryKey = useMemo(
    () => ['meetings', 'load-week', serverUrl, orgSlug, userId ?? '', loadWeeksBack] as const,
    [serverUrl, orgSlug, userId, loadWeeksBack],
  );
  const membersQueryKey = useMemo(
    () => ['meetings', 'insights-members', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );

  // `meetings.tracker.week` is an audited sensitive read; keep refetchOnWindowFocus disabled.
  const trackerWeekQuery = useQuery<MeetingTrackerWeek, QueryReasonError>({
    queryKey: trackerWeekQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (signal.aborted || !isSameTenantMountedEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingTrackerWeek(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: makeFencedKernelError(startEpoch, activeScope, signal),
        },
        { weeksBack: trackerWeeksBack, role },
      );
      if (signal.aborted || !isSameTenantMountedEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }
      return outcome.value;
    },
    enabled: canViewInsights && !isReadOnly && isActiveTab && Boolean(userId),
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });

  const trackerListQuery = useQuery<MeetingTrackerTermsResult, QueryReasonError>({
    queryKey: trackerListQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (signal.aborted || !isSameTenantMountedEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingTrackerTerms(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: makeFencedKernelError(startEpoch, activeScope, signal),
        },
        { role },
      );
      if (signal.aborted || !isSameTenantMountedEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }
      return outcome.value;
    },
    enabled: canViewInsights && !isReadOnly && isActiveTab && Boolean(userId),
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const trackerAlertQuery = useQuery<MeetingTrackerAlertState, QueryReasonError>({
    queryKey: trackerAlertQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (signal.aborted || !isSameTenantMountedEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingTrackerAlert(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: makeFencedKernelError(startEpoch, activeScope, signal),
        },
        { role },
      );
      if (signal.aborted || !isSameTenantMountedEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }
      return outcome.value;
    },
    enabled: canViewInsights && !isReadOnly && isActiveTab && Boolean(userId),
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });

  // `meetings.load.week` is strictly owner/admin only (never enabled for members/viewers).
  const loadWeekQuery = useQuery<MeetingLoadWeek, QueryReasonError>({
    queryKey: loadWeekQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (signal.aborted || !isSameTenantMountedEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingLoadWeek(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: makeFencedKernelError(startEpoch, activeScope, signal),
        },
        { weeksBack: loadWeeksBack, role },
      );
      if (signal.aborted || !isSameTenantMountedEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }
      return outcome.value;
    },
    enabled: canViewLoad && !isReadOnly && isActiveTab && Boolean(userId),
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });

  const membersQuery = useQuery<OrgMemberSummary[]>({
    queryKey: membersQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (signal.aborted || !isSameTenantMountedEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      const members = await loadMeetingOrgMembers(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: makeFencedKernelError(startEpoch, activeScope, signal),
        },
        { role, isRecorder: false, includeNonRecorder: true },
      );
      if (signal.aborted || !isSameTenantMountedEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      return members;
    },
    enabled: canViewLoad && !isReadOnly && isActiveTab && Boolean(userId),
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });

  // Revoke Meetings caches immediately on tenant/module revocation across member-level reads.
  useEffect(() => {
    const revokingErr = [
      trackerWeekQuery.error,
      trackerListQuery.error,
      trackerAlertQuery.error,
      loadWeekQuery.error,
    ].find(
      (err): err is QueryReasonError =>
        Boolean(err && (err.reason === 'module-disabled' || err.reason === 'auth')),
    );

    if (revokingErr && (revokingErr.reason === 'module-disabled' || revokingErr.reason === 'auth')) {
      if (revokedErrRef.current !== revokingErr) {
        revokedErrRef.current = revokingErr;
        resetActionGuards();
        resetBusyState();
        clearDraftsAndFeedback();
        const preserveKey =
          trackerWeekQuery.error === revokingErr
            ? trackerWeekQueryKey
            : trackerListQuery.error === revokingErr
              ? trackerListQueryKey
              : trackerAlertQuery.error === revokingErr
                ? trackerAlertQueryKey
                : loadWeekQueryKey;
        void meetingsCache.clearScope({ serverUrl, orgSlug, userId });
        clearRevokedMeetingsQueries(qc, {
          serverUrl,
          orgSlug,
          preserveQueryKey: preserveKey,
        });
        onScopeRevoked?.(revokingErr.reason);
      }
    } else if (!revokingErr) {
      revokedErrRef.current = null;
    }
  }, [
    trackerWeekQuery.error,
    trackerListQuery.error,
    trackerAlertQuery.error,
    loadWeekQuery.error,
    serverUrl,
    orgSlug,
    userId,
    qc,
    trackerWeekQueryKey,
    trackerListQueryKey,
    trackerAlertQueryKey,
    loadWeekQueryKey,
    onScopeRevoked,
  ]);

  const trackerWeek = trackerWeekQuery.data ?? null;
  const trackedTerms = useMemo(
    () => trackerListQuery.data?.terms ?? [],
    [trackerListQuery.data],
  );
  const filteredWeekTerms = useMemo(
    () => (trackerWeek ? filterWeeklyTrackerTerms(trackerWeek.terms, termFilter) : []),
    [trackerWeek, termFilter],
  );

  const loadWeek = canViewLoad ? (loadWeekQuery.data ?? null) : null;
  const orgMembers = useMemo(() => membersQuery.data ?? [], [membersQuery.data]);
  const fallbackMemberName = t('meetings.insights.load.someone');
  const sortedLoadMembers = useMemo(
    () =>
      loadWeek
        ? sortLoadMembers(loadWeek.members, loadSortBy, orgMembers, fallbackMemberName)
        : [],
    [loadWeek, loadSortBy, orgMembers, fallbackMemberName],
  );

  const effectiveOffline =
    isReadOnly ||
    trackerWeekQuery.error?.reason === 'offline' ||
    trackerListQuery.error?.reason === 'offline';

  const isRefreshing =
    (trackerWeekQuery.isFetching && !trackerWeekQuery.isPending) ||
    (trackerListQuery.isFetching && !trackerListQuery.isPending) ||
    (canViewLoad && loadWeekQuery.isFetching && !loadWeekQuery.isPending);

  function handleRefreshAll() {
    if (!canIssueLiveRead()) return;
    setTermFeedback(null);
    setAlertFeedback(null);
    setTrackerShareFeedback(null);
    setLoadShareFeedback(null);
    void trackerWeekQuery.refetch();
    void trackerListQuery.refetch();
    void trackerAlertQuery.refetch();
    if (canViewLoad) {
      void loadWeekQuery.refetch();
      void membersQuery.refetch();
    }
  }

  function triggerScopeRevocation(reason: 'module-disabled' | 'auth') {
    resetActionGuards();
    if (mountedRef.current) {
      resetBusyState();
      clearDraftsAndFeedback();
    }
    void meetingsCache.clearScope({ serverUrl, orgSlug, userId });
    clearRevokedMeetingsQueries(qc, { serverUrl, orgSlug });
    onScopeRevoked?.(reason);
  }

  async function handleAddTerm() {
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (
      !canManageTrackers ||
      effectiveOffline ||
      !userId ||
      termActionInFlightRef.current ||
      addingTerm ||
      removingTermId !== null ||
      !isSameTenantMountedEpoch(activeScope, startEpoch)
    ) {
      return;
    }
    setTermFeedback(null);
    const validation = validateTrackerTermInput(newTerm, trackedTerms);
    if (!validation.ok) {
      setTermFeedback({ tone: 'danger', text: mapValidationErrorText(validation.reason) });
      return;
    }

    termActionInFlightRef.current = true;
    const seq = ++termActionSeqRef.current;
    setAddingTerm(true);
    try {
      const outcome = await addMeetingTrackerTerm(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: makeFencedKernelError(startEpoch, activeScope),
        },
        { term: validation.term, role },
      );
      if (!isSameTenantMountedEpoch(activeScope, startEpoch) || termActionSeqRef.current !== seq) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          triggerScopeRevocation(outcome.reason);
        }
        setTermFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }
      setNewTerm('');
      setTermFeedback({
        tone: 'info',
        text: t('meetings.insights.trackers.added', { term: validation.term }),
      });
      const userScope = userId ?? '';
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['meetings', 'tracker-list', serverUrl, orgSlug, userScope] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'tracker-week', serverUrl, orgSlug, userScope] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'tracker-hits', serverUrl, orgSlug, userScope] }),
      ]);
    } finally {
      if (scopeRef.current === activeScope && termActionSeqRef.current === seq) {
        termActionInFlightRef.current = false;
        if (mountedRef.current) {
          setAddingTerm(false);
        }
      }
    }
  }

  async function handleRemoveTerm(termId: string, termLabel: string) {
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (
      !canManageTrackers ||
      effectiveOffline ||
      !userId ||
      termActionInFlightRef.current ||
      removingTermId !== null ||
      addingTerm ||
      !isSameTenantMountedEpoch(activeScope, startEpoch)
    ) {
      return;
    }
    termActionInFlightRef.current = true;
    setTermFeedback(null);
    const seq = ++termActionSeqRef.current;
    setRemovingTermId(termId);
    try {
      const outcome = await removeMeetingTrackerTerm(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: makeFencedKernelError(startEpoch, activeScope),
        },
        { termId, role },
      );
      if (!isSameTenantMountedEpoch(activeScope, startEpoch) || termActionSeqRef.current !== seq) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          triggerScopeRevocation(outcome.reason);
        }
        setTermFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        if (outcome.reason === 'tracker-term-not-found') {
          const userScope = userId ?? '';
          await Promise.all([
            qc.invalidateQueries({
              queryKey: ['meetings', 'tracker-list', serverUrl, orgSlug, userScope],
            }),
            qc.invalidateQueries({
              queryKey: ['meetings', 'tracker-hits', serverUrl, orgSlug, userScope],
            }),
          ]);
        }
        return;
      }
      setTermFeedback({
        tone: 'info',
        text: t('meetings.insights.trackers.removed', { term: termLabel }),
      });
      const userScope = userId ?? '';
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['meetings', 'tracker-list', serverUrl, orgSlug, userScope] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'tracker-week', serverUrl, orgSlug, userScope] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'tracker-hits', serverUrl, orgSlug, userScope] }),
      ]);
    } finally {
      if (scopeRef.current === activeScope && termActionSeqRef.current === seq) {
        termActionInFlightRef.current = false;
        if (mountedRef.current) {
          setRemovingTermId(null);
        }
      }
    }
  }

  async function handleToggleAlert() {
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (
      !canViewInsights ||
      effectiveOffline ||
      !userId ||
      alertActionInFlightRef.current ||
      savingAlert ||
      !trackerAlertQuery.data ||
      !isSameTenantMountedEpoch(activeScope, startEpoch)
    ) {
      return;
    }
    alertActionInFlightRef.current = true;
    const nextOn = !trackerAlertQuery.data.on;
    setAlertFeedback(null);
    const seq = ++alertActionSeqRef.current;
    setSavingAlert(true);
    try {
      const outcome = await setMeetingTrackerAlert(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: makeFencedKernelError(startEpoch, activeScope),
        },
        { on: nextOn, language: locale, role },
      );
      if (!isSameTenantMountedEpoch(activeScope, startEpoch) || alertActionSeqRef.current !== seq) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          triggerScopeRevocation(outcome.reason);
        }
        setAlertFeedback({
          tone: 'danger',
          text:
            outcome.reason === 'offline' ||
            outcome.reason === 'module-disabled' ||
            outcome.reason === 'auth' ||
            outcome.reason === 'kernel-step-up' ||
            outcome.reason === 'rate-limited'
              ? formatOutcomeError(outcome)
              : t('meetings.insights.alert.error'),
        });
        return;
      }
      qc.setQueryData(trackerAlertQueryKey, outcome.value);
      setAlertFeedback({
        tone: 'info',
        text: outcome.value.on
          ? t('meetings.insights.alert.savedOn')
          : t('meetings.insights.alert.savedOff'),
      });
    } finally {
      if (scopeRef.current === activeScope && alertActionSeqRef.current === seq) {
        alertActionInFlightRef.current = false;
        if (mountedRef.current) {
          setSavingAlert(false);
        }
      }
    }
  }

  async function handleCopyOrShareTrackerReport(mode: 'copy' | 'share') {
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (
      !trackerWeek ||
      isReadOnly ||
      !userId ||
      trackerShareInFlightRef.current ||
      trackerShareBusy ||
      !isSameTenantMountedEpoch(activeScope, startEpoch)
    ) {
      return;
    }
    const plainText = formatWeeklyTrackerReportPlainText(trackerWeek, {
      locale,
      filteredTerms: filteredWeekTerms,
      filterQuery: termFilter,
    });
    if (plainText === '') return;

    trackerShareInFlightRef.current = true;
    const seq = ++trackerShareSeqRef.current;
    setTrackerShareBusy(true);
    setTrackerShareFeedback(null);
    try {
      const title = t('meetings.insights.trackers.reportTitle');
      const result =
        mode === 'copy'
          ? await copyOrShareQuoteText(plainText, activeSharePort, title)
          : await activeSharePort.shareText({ message: plainText, title });
      if (!isSameTenantMountedEpoch(activeScope, startEpoch) || trackerShareSeqRef.current !== seq) {
        return;
      }
      if (result === 'copied') {
        setTrackerShareFeedback({
          tone: 'info',
          text: t('meetings.insights.trackers.reportCopied'),
        });
      } else if (result === 'shared') {
        setTrackerShareFeedback({
          tone: 'info',
          text: t('meetings.insights.trackers.reportShared'),
        });
      } else if (result === 'unavailable') {
        setTrackerShareFeedback({
          tone: 'danger',
          text: t('meetings.insights.trackers.reportUnavailable'),
        });
      }
    } catch {
      if (isSameTenantMountedEpoch(activeScope, startEpoch) && trackerShareSeqRef.current === seq) {
        setTrackerShareFeedback({
          tone: 'danger',
          text: t('meetings.insights.trackers.reportUnavailable'),
        });
      }
    } finally {
      if (scopeRef.current === activeScope && trackerShareSeqRef.current === seq) {
        trackerShareInFlightRef.current = false;
        if (mountedRef.current) {
          setTrackerShareBusy(false);
        }
      }
    }
  }

  async function handleCopyOrShareLoadSummary(mode: 'copy' | 'share') {
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (
      !loadWeek ||
      isReadOnly ||
      !userId ||
      loadShareInFlightRef.current ||
      loadShareBusy ||
      !isSameTenantMountedEpoch(activeScope, startEpoch)
    ) {
      return;
    }
    const plainText = formatWeeklyLoadSummaryPlainText(loadWeek, {
      locale,
      orgMembers,
      sortBy: loadSortBy,
    });
    if (plainText === '') return;

    loadShareInFlightRef.current = true;
    const seq = ++loadShareSeqRef.current;
    setLoadShareBusy(true);
    setLoadShareFeedback(null);
    try {
      const title = t('meetings.insights.load.summaryTitle');
      const result =
        mode === 'copy'
          ? await copyOrShareQuoteText(plainText, activeSharePort, title)
          : await activeSharePort.shareText({ message: plainText, title });
      if (!isSameTenantMountedEpoch(activeScope, startEpoch) || loadShareSeqRef.current !== seq) {
        return;
      }
      if (result === 'copied') {
        setLoadShareFeedback({
          tone: 'info',
          text: t('meetings.insights.load.summaryCopied'),
        });
      } else if (result === 'shared') {
        setLoadShareFeedback({
          tone: 'info',
          text: t('meetings.insights.load.summaryShared'),
        });
      } else if (result === 'unavailable') {
        setLoadShareFeedback({
          tone: 'danger',
          text: t('meetings.insights.load.summaryUnavailable'),
        });
      }
    } catch {
      if (isSameTenantMountedEpoch(activeScope, startEpoch) && loadShareSeqRef.current === seq) {
        setLoadShareFeedback({
          tone: 'danger',
          text: t('meetings.insights.load.summaryUnavailable'),
        });
      }
    } finally {
      if (scopeRef.current === activeScope && loadShareSeqRef.current === seq) {
        loadShareInFlightRef.current = false;
        if (mountedRef.current) {
          setLoadShareBusy(false);
        }
      }
    }
  }

  const trackerRangeText = useMemo(() => {
    if (!trackerWeek) return '';
    const from = formatIsoDayForLocale(trackerWeek.weekStart, locale) || trackerWeek.weekStart;
    const to = formatIsoDayForLocale(trackerWeek.weekEnd, locale) || trackerWeek.weekEnd;
    return t('meetings.insights.trackers.range', {
      from,
      to,
      meetings: String(trackerWeek.meetings),
    });
  }, [trackerWeek, locale]);

  const loadRangeText = useMemo(() => {
    if (!loadWeek) return '';
    const from = formatIsoDayForLocale(loadWeek.weekStart, locale) || loadWeek.weekStart;
    const to = formatIsoDayForLocale(loadWeek.weekEnd, locale) || loadWeek.weekEnd;
    return t('meetings.insights.load.range', { from, to });
  }, [loadWeek, locale]);

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      refreshControl={
        <RefreshControl refreshing={isRefreshing} onRefresh={handleRefreshAll} />
      }
    >
      {headerContent}

      {!canViewInsights ? (
        <View accessibilityLiveRegion="polite">
          <Banner tone="info">
            <Body tone="muted">{t('meetings.insights.viewerReadOnly')}</Body>
          </Banner>
        </View>
      ) : effectiveOffline ? (
        <View style={{ gap: 8 }}>
          <View accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Banner tone="warn">
              <Body tone="warning">{t('meetings.insights.offline')}</Body>
            </Banner>
          </View>
          {!isReadOnly ? (
            <SecondaryButton
              label={t('meetings.insights.retry')}
              disabled={isRefreshing || !userId}
              busy={isRefreshing}
              onPress={handleRefreshAll}
            />
          ) : null}
        </View>
      ) : (
        <View style={{ gap: 16 }}>
          {/* 1. Weekly Keyword Trackers */}
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
            ]}
          >
            <SectionHeading>{t('meetings.insights.trackers.heading')}</SectionHeading>
            <Body tone="muted">{t('meetings.insights.trackers.desc')}</Body>

            <View style={styles.row}>
              <SecondaryButton
                label={t('meetings.insights.weekPrev')}
                accessibilityLabel={t('meetings.insights.weekPrevA11y')}
                disabled={trackerWeeksBack >= TRACKER_WEEKS_BACK_MAX}
                onPress={() => {
                  setTrackerShareFeedback(null);
                  setTrackerWeeksBack((prev) => clampTrackerWeeksBack(prev + 1));
                }}
              />
              <Badge label={formatWeekOffsetLabel(trackerWeeksBack)} tone="info" />
              <SecondaryButton
                label={t('meetings.insights.weekNext')}
                accessibilityLabel={t('meetings.insights.weekNextA11y')}
                disabled={trackerWeeksBack <= 0}
                onPress={() => {
                  setTrackerShareFeedback(null);
                  setTrackerWeeksBack((prev) => clampTrackerWeeksBack(prev - 1));
                }}
              />
            </View>

            {trackerWeekQuery.isPending ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <ActivityIndicator accessibilityLabel={t('meetings.insights.loading')} />
                <Body tone="muted">{t('meetings.insights.loading')}</Body>
              </View>
            ) : trackerWeekQuery.isError ? (
              <View style={{ gap: 8 }}>
                <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                  <Banner tone="danger">
                    <Body tone="danger">
                      {trackerWeekQuery.error.reason === 'rate-limited' ||
                      trackerWeekQuery.error.reason === 'kernel-step-up'
                        ? formatOutcomeError({
                            reason: trackerWeekQuery.error.reason,
                            retryAfterSeconds: trackerWeekQuery.error.retryAfterSeconds,
                          })
                        : t('meetings.insights.error')}
                    </Body>
                  </Banner>
                </View>
                <SecondaryButton
                  label={t('meetings.insights.retry')}
                  onPress={() => {
                    if (canIssueLiveRead()) {
                      void trackerWeekQuery.refetch();
                    }
                  }}
                />
              </View>
            ) : trackerWeek ? (
              <View style={{ gap: 10 }}>
                <Text style={[styles.meta, { color: palette.muted }]}>{trackerRangeText}</Text>

                {trackerWeek.tracked === 0 ? (
                  <Body tone="muted">
                    {canManageTrackers
                      ? t('meetings.insights.trackers.noneTrackedOwner')
                      : t('meetings.insights.trackers.noneTracked')}
                  </Body>
                ) : trackerWeek.terms.length === 0 ? (
                  <Body tone="muted">{t('meetings.insights.trackers.noHits')}</Body>
                ) : (
                  <View style={{ gap: 10 }}>
                    <View style={{ gap: 8 }}>
                      <TextInput
                        accessibilityLabel={t('meetings.insights.trackers.filterLabel')}
                        value={termFilter}
                        onChangeText={(val) => setTermFilter(normalizeTrackerInput(val))}
                        placeholder={t('meetings.insights.trackers.filterPlaceholder')}
                        placeholderTextColor={palette.muted}
                        autoCorrect={false}
                        style={[
                          styles.input,
                          {
                            borderColor: palette.border,
                            color: palette.text,
                            backgroundColor: palette.background,
                          },
                        ]}
                      />
                      {termFilter.trim().length > 0 ? (
                        <SecondaryButton
                          label={t('meetings.insights.trackers.filterClear')}
                          onPress={() => setTermFilter('')}
                        />
                      ) : null}
                    </View>

                    {filteredWeekTerms.length === 0 ? (
                      <View style={{ gap: 8 }}>
                        <Body tone="muted">
                          {t('meetings.insights.trackers.filterEmpty', {
                            query: termFilter.trim(),
                          })}
                        </Body>
                        <SecondaryButton
                          label={t('meetings.insights.trackers.filterReset')}
                          onPress={() => setTermFilter('')}
                        />
                      </View>
                    ) : (
                      <View style={{ gap: 10 }}>
                        {filteredWeekTerms.map((item) => (
                          <View
                            key={item.id}
                            style={[
                              styles.card,
                              {
                                borderColor: palette.border,
                                backgroundColor: palette.background,
                                gap: 8,
                              },
                            ]}
                          >
                            <View style={styles.row}>
                              <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                                {item.term}
                              </Text>
                              <Badge
                                label={t('meetings.insights.trackers.times', {
                                  count: String(item.count),
                                })}
                                tone="info"
                              />
                            </View>
                            {item.meetings.map((m) => (
                              <Pressable
                                key={m.meetingId}
                                accessibilityRole="button"
                                accessibilityLabel={t(
                                  'meetings.insights.trackers.openMeetingA11y',
                                  {
                                    title: m.title,
                                    count: String(m.count),
                                  },
                                )}
                                onPress={() => onOpenMeeting(m.meetingId)}
                                style={{
                                  minHeight: 48,
                                  flexDirection: 'row',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: 8,
                                  paddingVertical: 8,
                                  paddingHorizontal: 10,
                                  borderRadius: 8,
                                  borderWidth: 1,
                                  borderColor: palette.border,
                                }}
                              >
                                <Text
                                  style={[
                                    styles.body,
                                    { color: palette.primary, flex: 1, fontWeight: '600' },
                                  ]}
                                >
                                  {m.title}
                                </Text>
                                <Text style={[styles.meta, { color: palette.muted }]}>
                                  {t('meetings.insights.trackers.times', {
                                    count: String(m.count),
                                  })}
                                </Text>
                              </Pressable>
                            ))}
                            {item.moreMeetings > 0 ? (
                              <Text style={[styles.meta, { color: palette.muted }]}>
                                {t('meetings.insights.trackers.moreMeetings', {
                                  count: String(item.moreMeetings),
                                })}
                              </Text>
                            ) : null}
                          </View>
                        ))}

                        <View style={styles.actionsRow}>
                          <SecondaryButton
                            label={t('meetings.insights.trackers.copyReport')}
                            busy={trackerShareBusy}
                            onPress={() => void handleCopyOrShareTrackerReport('copy')}
                          />
                          <SecondaryButton
                            label={t('meetings.insights.trackers.shareReport')}
                            disabled={trackerShareBusy}
                            onPress={() => void handleCopyOrShareTrackerReport('share')}
                          />
                        </View>

                        {trackerShareFeedback ? (
                          <View
                            accessibilityLiveRegion="polite"
                            {...(trackerShareFeedback.tone === 'danger'
                              ? { accessibilityRole: 'alert' as const }
                              : {})}
                          >
                            <Banner tone={trackerShareFeedback.tone}>
                              <Body
                                tone={
                                  trackerShareFeedback.tone === 'danger' ? 'danger' : 'normal'
                                }
                              >
                                {trackerShareFeedback.text}
                              </Body>
                            </Banner>
                          </View>
                        ) : null}
                      </View>
                    )}
                  </View>
                )}

                {trackerWeek.cut ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('meetings.insights.trackers.cut')}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </View>

          {/* 2. Org Tracked Terms (read for all members; add/remove strictly owner/admin) */}
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
            ]}
          >
            <SectionHeading>
              {t('meetings.insights.trackers.termsHeading', {
                count: String(trackedTerms.length),
                max: String(TRACKER_TERMS_MAX),
              })}
            </SectionHeading>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('meetings.insights.trackers.termsHint')}
            </Text>

            {trackerListQuery.isPending ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <ActivityIndicator accessibilityLabel={t('meetings.insights.loading')} />
                <Body tone="muted">{t('meetings.insights.loading')}</Body>
              </View>
            ) : trackerListQuery.isError ? (
              <View style={{ gap: 8 }}>
                <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                  <Banner tone="danger">
                    <Body tone="danger">{t('meetings.insights.error')}</Body>
                  </Banner>
                </View>
                <SecondaryButton
                  label={t('meetings.insights.retry')}
                  onPress={() => {
                    if (canIssueLiveRead()) {
                      void trackerListQuery.refetch();
                    }
                  }}
                />
              </View>
            ) : trackedTerms.length === 0 ? (
              <Body tone="muted">{t('meetings.insights.trackers.termsEmpty')}</Body>
            ) : (
              <View style={{ gap: 8 }}>
                {trackedTerms.map((termItem) => (
                  <View
                    key={termItem.id}
                    style={[
                      styles.row,
                      {
                        minHeight: 48,
                        borderWidth: 1,
                        borderColor: palette.border,
                        borderRadius: 10,
                        paddingHorizontal: 12,
                        paddingVertical: 6,
                        backgroundColor: palette.background,
                      },
                    ]}
                  >
                    <Text style={[styles.body, { color: palette.text, flex: 1 }]}>
                      {termItem.term}
                    </Text>
                    {canManageTrackers && !isReadOnly ? (
                      <SecondaryButton
                        label={t('meetings.insights.trackers.removeShort')}
                        accessibilityLabel={t('meetings.insights.trackers.removeA11y', {
                          term: termItem.term,
                        })}
                        busy={removingTermId === termItem.id}
                        disabled={removingTermId !== null || addingTerm}
                        onPress={() => void handleRemoveTerm(termItem.id, termItem.term)}
                      />
                    ) : null}
                  </View>
                ))}
              </View>
            )}

            {canManageTrackers && !isReadOnly ? (
              <View style={{ gap: 8 }}>
                <TextInput
                  accessibilityLabel={t('meetings.insights.trackers.addLabel')}
                  value={newTerm}
                  onChangeText={(val) => {
                    setNewTerm(normalizeTrackerInput(val));
                    if (termFeedback) setTermFeedback(null);
                  }}
                  onSubmitEditing={() => void handleAddTerm()}
                  placeholder={t('meetings.insights.trackers.addPlaceholder')}
                  placeholderTextColor={palette.muted}
                  autoCorrect={false}
                  returnKeyType="done"
                  style={[
                    styles.input,
                    {
                      borderColor: palette.border,
                      color: palette.text,
                      backgroundColor: palette.background,
                    },
                  ]}
                />
                <PrimaryButton
                  label={t('meetings.insights.trackers.addButton')}
                  busy={addingTerm}
                  disabled={
                    addingTerm ||
                    removingTermId !== null ||
                    newTerm.trim().length === 0 ||
                    trackedTerms.length >= TRACKER_TERMS_MAX
                  }
                  onPress={() => void handleAddTerm()}
                />
              </View>
            ) : null}

            {termFeedback ? (
              <View
                accessibilityLiveRegion="polite"
                {...(termFeedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
              >
                <Banner tone={termFeedback.tone}>
                  <Body tone={termFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                    {termFeedback.text}
                  </Body>
                </Banner>
              </View>
            ) : null}
          </View>

          {/* 3. Personal Tracker Alert Switch (member's own opt-in) */}
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
            ]}
          >
            <SectionHeading>{t('meetings.insights.alert.heading')}</SectionHeading>
            {trackerAlertQuery.isPending ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <ActivityIndicator accessibilityLabel={t('meetings.insights.loading')} />
                <Body tone="muted">{t('meetings.insights.loading')}</Body>
              </View>
            ) : trackerAlertQuery.isError ? (
              <View style={{ gap: 8 }}>
                <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                  <Banner tone="danger">
                    <Body tone="danger">{t('meetings.insights.alert.error')}</Body>
                  </Banner>
                </View>
                <SecondaryButton
                  label={t('meetings.insights.retry')}
                  onPress={() => {
                    if (canIssueLiveRead()) {
                      void trackerAlertQuery.refetch();
                    }
                  }}
                />
              </View>
            ) : trackerAlertQuery.data ? (
              <View style={{ gap: 6 }}>
                <CheckboxRow
                  label={t('meetings.insights.alert.label')}
                  checked={trackerAlertQuery.data.on}
                  disabled={savingAlert || isReadOnly}
                  onToggle={() => void handleToggleAlert()}
                />
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('meetings.insights.alert.hint')}
                </Text>
              </View>
            ) : null}

            {alertFeedback ? (
              <View
                accessibilityLiveRegion="polite"
                {...(alertFeedback.tone === 'danger'
                  ? { accessibilityRole: 'alert' as const }
                  : {})}
              >
                <Banner tone={alertFeedback.tone}>
                  <Body tone={alertFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                    {alertFeedback.text}
                  </Body>
                </Banner>
              </View>
            ) : null}
          </View>

          {/* 4. Owner/Admin Weekly Meeting Load & Series Trim Signals */}
          {canViewLoad ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
              ]}
            >
              <SectionHeading>{t('meetings.insights.load.heading')}</SectionHeading>
              <Body tone="muted">{t('meetings.insights.load.desc')}</Body>

              <View style={styles.row}>
                <SecondaryButton
                  label={t('meetings.insights.weekPrev')}
                  accessibilityLabel={t('meetings.insights.weekPrevA11y')}
                  disabled={loadWeeksBack >= LOAD_WEEKS_BACK_MAX}
                  onPress={() => {
                    setLoadShareFeedback(null);
                    setLoadWeeksBack((prev) => clampLoadWeeksBack(prev + 1));
                  }}
                />
                <Badge label={formatWeekOffsetLabel(loadWeeksBack)} tone="info" />
                <SecondaryButton
                  label={t('meetings.insights.weekNext')}
                  accessibilityLabel={t('meetings.insights.weekNextA11y')}
                  disabled={loadWeeksBack <= 0}
                  onPress={() => {
                    setLoadShareFeedback(null);
                    setLoadWeeksBack((prev) => clampLoadWeeksBack(prev - 1));
                  }}
                />
              </View>

              {loadWeekQuery.isPending ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <ActivityIndicator accessibilityLabel={t('meetings.insights.loading')} />
                  <Body tone="muted">{t('meetings.insights.loading')}</Body>
                </View>
              ) : loadWeekQuery.isError ? (
                <View style={{ gap: 8 }}>
                  <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                    <Banner tone="danger">
                      <Body tone="danger">
                        {loadWeekQuery.error.reason === 'auth' ||
                        loadWeekQuery.error.reason === 'rate-limited' ||
                        loadWeekQuery.error.reason === 'kernel-step-up'
                          ? formatOutcomeError({
                              reason: loadWeekQuery.error.reason,
                              retryAfterSeconds: loadWeekQuery.error.retryAfterSeconds,
                            })
                          : t('meetings.insights.error')}
                      </Body>
                    </Banner>
                  </View>
                  <SecondaryButton
                    label={t('meetings.insights.retry')}
                    onPress={() => {
                      if (canIssueLiveRead() && canViewLoad) {
                        void loadWeekQuery.refetch();
                      }
                    }}
                  />
                </View>
              ) : loadWeek ? (
                <View style={{ gap: 12 }}>
                  <Text style={[styles.meta, { color: palette.muted }]}>{loadRangeText}</Text>
                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                    {t('meetings.insights.load.totalSummary', {
                      meetings: String(loadWeek.meetings),
                      duration: formatLoadDuration(loadWeek.personMinutes, locale),
                    })}
                  </Text>

                  {sortedLoadMembers.length === 0 ? (
                    <Body tone="muted">{t('meetings.insights.load.noMembers')}</Body>
                  ) : (
                    <View style={{ gap: 8 }}>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('meetings.insights.load.sortLabel')}
                      </Text>
                      <View style={styles.actionsRow}>
                        <ChoiceChip
                          label={t('meetings.insights.load.sortByMinutes')}
                          selected={loadSortBy === 'minutes'}
                          onPress={() => setLoadSortBy('minutes')}
                        />
                        <ChoiceChip
                          label={t('meetings.insights.load.sortByMeetings')}
                          selected={loadSortBy === 'meetings'}
                          onPress={() => setLoadSortBy('meetings')}
                        />
                      </View>

                      {sortedLoadMembers.map((member) => {
                        const displayName = resolveLoadMemberDisplayName(
                          member.userId,
                          orgMembers,
                          fallbackMemberName,
                        );
                        return (
                          <View
                            key={member.userId}
                            style={[
                              styles.row,
                              {
                                borderWidth: 1,
                                borderColor: palette.border,
                                borderRadius: 10,
                                paddingHorizontal: 12,
                                paddingVertical: 10,
                                backgroundColor: palette.background,
                              },
                            ]}
                          >
                            <Text style={[styles.body, { color: palette.text, flex: 1 }]}>
                              {displayName}
                            </Text>
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {`${t('meetings.insights.load.memberCount', {
                                count: String(member.meetings),
                              })} · ${formatLoadDuration(member.minutes, locale)}`}
                            </Text>
                          </View>
                        );
                      })}
                    </View>
                  )}

                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('meetings.insights.load.basis')}
                  </Text>

                  {/* Recurring series trim candidates */}
                  <View style={{ gap: 8 }}>
                    <SectionHeading>{t('meetings.insights.load.trimHeading')}</SectionHeading>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.insights.load.trimHint', {
                        weeks: String(LOAD_SERIES_WEEKS),
                        min: String(LOAD_SERIES_MIN_MEETINGS),
                      })}
                    </Text>

                    {loadWeek.series.length === 0 ? (
                      <Body tone="muted">{t('meetings.insights.load.trimNone')}</Body>
                    ) : (
                      <View style={{ gap: 10 }}>
                        {loadWeek.series.map((s) => (
                          <View
                            key={s.seriesId}
                            style={[
                              styles.card,
                              {
                                borderColor: palette.border,
                                backgroundColor: palette.background,
                                gap: 8,
                              },
                            ]}
                          >
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={t('meetings.insights.load.trimOpenA11y', {
                                title: s.title,
                              })}
                              onPress={() => onOpenMeeting(s.latestMeetingId)}
                              style={{ minHeight: 48, justifyContent: 'center', gap: 4 }}
                            >
                              <Text
                                style={[
                                  styles.cardTitle,
                                  { color: palette.primary, fontWeight: '600' },
                                ]}
                              >
                                {s.title}
                              </Text>
                              <Badge
                                label={t('meetings.insights.load.trimCount', {
                                  count: String(s.meetings),
                                  average: formatLoadDuration(s.averageMinutes, locale),
                                })}
                                tone="info"
                              />
                            </Pressable>
                            {s.signals.map((sig) => {
                              const signalText =
                                sig === 'few_people'
                                  ? t('meetings.insights.load.signals.few_people', {
                                      solo: String(s.soloMeetings),
                                      meetings: String(s.meetings),
                                    })
                                  : sig === 'no_minutes'
                                    ? t('meetings.insights.load.signals.no_minutes', {
                                        withMinutes: String(s.withMinutes),
                                        meetings: String(s.meetings),
                                      })
                                    : t('meetings.insights.load.signals.items_piling', {
                                        latest: String(s.openItems[0] ?? 0),
                                        previous: String(s.openItems[1] ?? 0),
                                      });
                              return (
                                <Text
                                  key={`${s.seriesId}-${sig}`}
                                  style={[styles.meta, { color: palette.muted }]}
                                >
                                  {`- ${signalText}`}
                                </Text>
                              );
                            })}
                          </View>
                        ))}
                      </View>
                    )}

                    {loadWeek.seriesCut ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('meetings.insights.load.trimCut')}
                      </Text>
                    ) : null}
                    {loadWeek.readCut ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('meetings.insights.load.readCut')}
                      </Text>
                    ) : null}
                  </View>

                  {loadWeek.meetings > 0 ||
                  loadWeek.members.length > 0 ||
                  loadWeek.series.length > 0 ? (
                    <View style={{ gap: 8 }}>
                      <View style={styles.actionsRow}>
                        <SecondaryButton
                          label={t('meetings.insights.load.copySummary')}
                          busy={loadShareBusy}
                          onPress={() => void handleCopyOrShareLoadSummary('copy')}
                        />
                        <SecondaryButton
                          label={t('meetings.insights.load.shareSummary')}
                          disabled={loadShareBusy}
                          onPress={() => void handleCopyOrShareLoadSummary('share')}
                        />
                      </View>
                      {loadShareFeedback ? (
                        <View
                          accessibilityLiveRegion="polite"
                          {...(loadShareFeedback.tone === 'danger'
                            ? { accessibilityRole: 'alert' as const }
                            : {})}
                        >
                          <Banner tone={loadShareFeedback.tone}>
                            <Body
                              tone={loadShareFeedback.tone === 'danger' ? 'danger' : 'normal'}
                            >
                              {loadShareFeedback.text}
                            </Body>
                          </Banner>
                        </View>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      )}
    </ScrollView>
  );
}
