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
import {
  isCombiningMarkCodePoint,
  isUnicodeControlOrFormat,
  sanitizeHermesDisplayLine,
} from './hermes-unicode.ts';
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
  isStaleSession?: true;
  epoch?: number;
  scope?: string;
};

const INSIGHTS_QUERY_KINDS = [
  'tracker-week',
  'tracker-list',
  'tracker-alert',
  'load-week',
  'insights-members',
] as const;

const TRACKER_INPUT_MAX_RAW_UNITS = 1024;
const TRACKER_INPUT_MAX_SCAN_UNITS = TRACKER_INPUT_MAX_RAW_UNITS * 8;
const TRACKER_INPUT_MAX_CODE_POINTS = TRACKER_TERM_MAX_LENGTH * 3;
const TRACKER_INPUT_MAX_TRAILING_MARKS = 8;

function createStaleSessionError(startEpoch: number, startScope: string): QueryReasonError {
  return Object.assign(new Error('stale-session'), {
    isStaleSession: true as const,
    epoch: startEpoch,
    scope: startScope,
  });
}

/**
 * Identifies internal `stale-session` query aborts thrown on tenant, user, or epoch mismatch
 * so danger banners never flash during sign-out or account switching (#11577).
 */
export function isStaleInsightsSessionError(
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
 * and requires an exact trimmed match against `session.boundUserId()` (#11577).
 */
export function isInsightsBoundUser(
  bound: string | null | undefined,
  userId: string | null | undefined,
): boolean {
  if (typeof bound !== 'string' || typeof userId !== 'string') return false;
  const trimmedBound = bound.trim();
  const trimmedUser = userId.trim();
  return trimmedBound.length > 0 && trimmedUser.length > 0 && trimmedBound === trimmedUser;
}

/**
 * Clamps an untrusted count to a finite non-negative integer (`0` for NaN, Infinity,
 * negative, or non-number values) (#11577).
 */
export function clampInsightsNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  const floored = Math.floor(value);
  return Number.isFinite(floored) && floored > 0 ? floored : 0;
}

/**
 * Clamps a retry-after duration to a finite positive integer (rounded up) or `null` when
 * missing, non-finite, zero, or negative (#11577).
 */
export function clampInsightsRetryAfterSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  const rounded = Math.ceil(value);
  return Number.isFinite(rounded) && rounded > 0 ? rounded : null;
}

function isInputWhitespaceControl(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0b ||
    cp === 0x0c ||
    cp === 0x0d ||
    cp === 0x85 ||
    cp === 0x2028 ||
    cp === 0x2029
  );
}

function scrubTrackerCodePoints(
  input: string,
  maxCodePoints: number,
  maxTrailingMarks = 0,
): string {
  if (typeof input !== 'string' || input.length === 0) return '';
  let out = '';
  let count = 0;
  let trailingMarks = 0;
  let scanned = 0;
  for (let i = 0; i < input.length && scanned < TRACKER_INPUT_MAX_SCAN_UNITS; ) {
    const code = input.charCodeAt(i);
    let cp = code;
    let step = 1;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < input.length) {
        const next = input.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          step = 2;
        } else {
          i += 1;
          scanned += 1;
          continue;
        }
      } else {
        i += 1;
        scanned += 1;
        continue;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      i += 1;
      scanned += 1;
      continue;
    }

    if (isInputWhitespaceControl(cp)) {
      if (count >= maxCodePoints) break;
      out += ' ';
      count += 1;
      i += step;
      scanned += step;
      continue;
    }
    if (isUnicodeControlOrFormat(cp)) {
      i += step;
      scanned += step;
      continue;
    }

    if (count >= maxCodePoints) {
      if (trailingMarks < maxTrailingMarks && isCombiningMarkCodePoint(cp)) {
        trailingMarks += 1;
        out += step === 2 ? input.slice(i, i + 2) : input.charAt(i);
        i += step;
        scanned += step;
        continue;
      }
      break;
    }
    out += step === 2 ? input.slice(i, i + 2) : input.charAt(i);
    count += 1;
    i += step;
    scanned += step;
  }
  return out;
}

export function normalizeTrackerInput(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const boundedRaw = scrubTrackerCodePoints(
    raw,
    TRACKER_INPUT_MAX_RAW_UNITS,
    TRACKER_INPUT_MAX_TRAILING_MARKS,
  );
  const nfc = boundedRaw.normalize('NFC');
  return scrubTrackerCodePoints(nfc, TRACKER_INPUT_MAX_CODE_POINTS);
}

/**
 * Sanitizes multi-line share text line-by-line via Hermes-safe Unicode scrubbing while
 * preserving single blank lines and sub-bullet indentation (#11577).
 */
export function sanitizeInsightsShareText(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => {
      if (line.trim().length === 0) return '';
      const cleaned = sanitizeHermesDisplayLine(line);
      if (cleaned.length === 0) return '';
      return line.startsWith('  * ') ? `  ${cleaned}` : cleaned;
    });
  const collapsed: string[] = [];
  for (const line of lines) {
    if (line === '' && collapsed[collapsed.length - 1] === '') continue;
    collapsed.push(line);
  }
  return collapsed.join('\n').trim();
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function cancelInsightsQueries(
  targetQc: ReturnType<typeof useQueryClient>,
  scope: { serverUrl: string; orgSlug: string; userId?: string },
): void {
  if (typeof targetQc.cancelQueries !== 'function') return;
  for (const kind of INSIGHTS_QUERY_KINDS) {
    const queryKey =
      scope.userId !== undefined
        ? (['meetings', kind, scope.serverUrl, scope.orgSlug, scope.userId] as const)
        : (['meetings', kind, scope.serverUrl, scope.orgSlug] as const);
    try {
      void Promise.resolve(targetQc.cancelQueries({ queryKey })).catch(() => undefined);
    } catch {
      // Never block teardown or revocation on query cancel failures.
    }
  }
}

function purgeInsightsQueries(
  targetQc: ReturnType<typeof useQueryClient>,
  scope: { serverUrl: string; orgSlug: string; userId?: string },
): void {
  cancelInsightsQueries(targetQc, scope);
  if (typeof targetQc.removeQueries !== 'function') return;
  for (const kind of INSIGHTS_QUERY_KINDS) {
    const queryKey =
      scope.userId !== undefined
        ? (['meetings', kind, scope.serverUrl, scope.orgSlug, scope.userId] as const)
        : (['meetings', kind, scope.serverUrl, scope.orgSlug] as const);
    try {
      targetQc.removeQueries({ queryKey });
    } catch {
      // Never block teardown or revocation on query remove failures.
    }
  }
}

function formatWeekOffsetLabel(weeksBack: number): string {
  const safeWeeks = clampInsightsNonNegativeInt(weeksBack);
  if (safeWeeks <= 0) return t('meetings.insights.thisWeek');
  if (safeWeeks === 1) return t('meetings.insights.lastWeek');
  return t('meetings.insights.weeksAgo', { count: String(safeWeeks) });
}

function formatOutcomeError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  const clampedRetry = clampInsightsRetryAfterSeconds(outcome.retryAfterSeconds);
  if (outcome.reason === 'rate-limited' && clampedRetry !== null) {
    return t('meetings.detail.error.rateLimitedWait', {
      seconds: String(clampedRetry),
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
        openShareSheet: (content) => {
          const cleanTitle = content.title ? sanitizeHermesDisplayLine(content.title) : '';
          return Share.share({
            message: sanitizeInsightsShareText(content.message),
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
  const canViewInsights = canViewMeetingsInsights({ role });
  const canManageTrackers = canManageMeetingTrackers({ role });
  const canViewLoad = canViewMeetingLoad({ role });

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
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [trackerWeekRetrying, setTrackerWeekRetrying] = useState(false);
  const [trackerListRetrying, setTrackerListRetrying] = useState(false);
  const [trackerAlertRetrying, setTrackerAlertRetrying] = useState(false);
  const [loadWeekRetrying, setLoadWeekRetrying] = useState(false);
  // Session state is not reactive: re-render on session transitions so `sessionBound` and
  // query `enabled` flags stay synced with user binding changes.
  const [, setSessionTick] = useState(0);

  const currentScope = `${serverUrl}\0${orgSlug}\0${normalizedUserId}`;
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
  const prevReadOnlyRef = useRef(isReadOnly);
  const termActionSeqRef = useRef(0);
  const alertActionSeqRef = useRef(0);
  const trackerShareSeqRef = useRef(0);
  const loadShareSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const trackerWeekRetrySeqRef = useRef(0);
  const trackerListRetrySeqRef = useRef(0);
  const trackerAlertRetrySeqRef = useRef(0);
  const loadWeekRetrySeqRef = useRef(0);
  const openTapEpochRef = useRef(0);
  const termActionInFlightRef = useRef(false);
  const alertActionInFlightRef = useRef(false);
  const trackerShareInFlightRef = useRef(false);
  const loadShareInFlightRef = useRef(false);
  const refreshInFlightRef = useRef(false);
  const trackerWeekRetryInFlightRef = useRef(false);
  const trackerListRetryInFlightRef = useRef(false);
  const trackerAlertRetryInFlightRef = useRef(false);
  const loadWeekRetryInFlightRef = useRef(false);
  const openMeetingTapLockedRef = useRef(false);
  const revokedErrRef = useRef<Error | null>(null);

  function resetActionGuards() {
    termActionSeqRef.current += 1;
    alertActionSeqRef.current += 1;
    trackerShareSeqRef.current += 1;
    loadShareSeqRef.current += 1;
    refreshSeqRef.current += 1;
    trackerWeekRetrySeqRef.current += 1;
    trackerListRetrySeqRef.current += 1;
    trackerAlertRetrySeqRef.current += 1;
    loadWeekRetrySeqRef.current += 1;
    openTapEpochRef.current += 1;
    termActionInFlightRef.current = false;
    alertActionInFlightRef.current = false;
    trackerShareInFlightRef.current = false;
    loadShareInFlightRef.current = false;
    refreshInFlightRef.current = false;
    trackerWeekRetryInFlightRef.current = false;
    trackerListRetryInFlightRef.current = false;
    trackerAlertRetryInFlightRef.current = false;
    loadWeekRetryInFlightRef.current = false;
    openMeetingTapLockedRef.current = false;
  }

  function resetBusyState() {
    setAddingTerm(false);
    setRemovingTermId(null);
    setSavingAlert(false);
    setTrackerShareBusy(false);
    setLoadShareBusy(false);
    setRefreshBusy(false);
    setTrackerWeekRetrying(false);
    setTrackerListRetrying(false);
    setTrackerAlertRetrying(false);
    setLoadWeekRetrying(false);
  }

  function clearDraftsAndFeedback() {
    setTermFilter('');
    setNewTerm('');
    setTermFeedback(null);
    setAlertFeedback(null);
    setTrackerShareFeedback(null);
    setLoadShareFeedback(null);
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
      isInsightsBoundUser(session.boundUserId(), userId)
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
      resetActionGuards();
      purgeInsightsQueries(qcRef.current, latestScopeRef.current);
    };
  }, []);

  useEffect(() => {
    const prev = prevScopeRef.current;
    const scopeChanged = prev.scope !== currentScope;
    if (scopeChanged) {
      purgeInsightsQueries(qcRef.current, {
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
    if (scopeChanged) {
      resetActionGuards();
      revokedErrRef.current = null;
      setTrackerWeeksBack(0);
      setLoadWeeksBack(0);
      setLoadSortBy('minutes');
      resetBusyState();
      clearDraftsAndFeedback();
    }
  }, [currentScope]);

  const liveEpoch = meetingsCache.epoch();
  useEffect(() => {
    if (liveEpoch !== observedEpochRef.current) {
      observedEpochRef.current = liveEpoch;
      resetActionGuards();
      revokedErrRef.current = null;
      resetBusyState();
      clearDraftsAndFeedback();
      purgeInsightsQueries(qcRef.current, latestScopeRef.current);
    }
  }, [liveEpoch]);

  useEffect(() => {
    if (!canViewInsights || !hasBoundUser) {
      resetActionGuards();
      revokedErrRef.current = null;
      resetBusyState();
      clearDraftsAndFeedback();
      purgeInsightsQueries(qcRef.current, latestScopeRef.current);
    }
  }, [canViewInsights, hasBoundUser]);

  useEffect(() => {
    if (!canViewLoad) {
      const scope = latestScopeRef.current;
      for (const kind of ['load-week', 'insights-members'] as const) {
        const queryKey = ['meetings', kind, scope.serverUrl, scope.orgSlug, scope.userId] as const;
        try {
          if (typeof qcRef.current.cancelQueries === 'function') {
            void Promise.resolve(qcRef.current.cancelQueries({ queryKey })).catch(() => undefined);
          }
          if (typeof qcRef.current.removeQueries === 'function') {
            qcRef.current.removeQueries({ queryKey });
          }
        } catch {
          // Never block role downgrade cleanup on query errors.
        }
      }
    }
  }, [canViewLoad]);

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
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpochRef.current;
      if (epochChanged) {
        observedEpochRef.current = curEpoch;
      }
      const isRevokedOrSwitched =
        epochChanged ||
        cur.status !== 'active' ||
        trimmedServerUrl.length === 0 ||
        trimmedOrgSlug.length === 0 ||
        cur.serverUrl !== serverUrl ||
        cur.orgSlug !== orgSlug ||
        !isInsightsBoundUser(bound, userId);
      const stillValid = !isRevokedOrSwitched && !cur.readOnly;
      if (!stillValid) {
        resetActionGuards();
        if (isRevokedOrSwitched) {
          revokedErrRef.current = null;
          purgeInsightsQueries(qcRef.current, {
            serverUrl,
            orgSlug,
            userId: normalizedUserId,
          });
        }
        if (mountedRef.current) {
          resetBusyState();
          if (isRevokedOrSwitched) {
            clearDraftsAndFeedback();
          }
        }
      }
      if (mountedRef.current) {
        setSessionTick((n) => n + 1);
      }
    });
  }, [serverUrl, orgSlug, userId, normalizedUserId, trimmedServerUrl, trimmedOrgSlug]);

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

  const sessionBound = hasBoundUser && isActiveBoundSession();

  function canIssueLiveRead(): boolean {
    return (
      canViewInsights &&
      !isReadOnly &&
      isActiveTab &&
      hasBoundUser &&
      isSameTenantMountedEpoch(currentScope, meetingsCache.epoch())
    );
  }

  const trackerWeekQueryKey = useMemo(
    () =>
      ['meetings', 'tracker-week', serverUrl, orgSlug, normalizedUserId, trackerWeeksBack] as const,
    [serverUrl, orgSlug, normalizedUserId, trackerWeeksBack],
  );
  const trackerListQueryKey = useMemo(
    () => ['meetings', 'tracker-list', serverUrl, orgSlug, normalizedUserId] as const,
    [serverUrl, orgSlug, normalizedUserId],
  );
  const trackerAlertQueryKey = useMemo(
    () => ['meetings', 'tracker-alert', serverUrl, orgSlug, normalizedUserId] as const,
    [serverUrl, orgSlug, normalizedUserId],
  );
  const loadWeekQueryKey = useMemo(
    () => ['meetings', 'load-week', serverUrl, orgSlug, normalizedUserId, loadWeeksBack] as const,
    [serverUrl, orgSlug, normalizedUserId, loadWeeksBack],
  );
  const membersQueryKey = useMemo(
    () => ['meetings', 'insights-members', serverUrl, orgSlug, normalizedUserId] as const,
    [serverUrl, orgSlug, normalizedUserId],
  );

  // `meetings.tracker.week` is an audited sensitive read; keep refetchOnWindowFocus disabled.
  const trackerWeekQuery = useQuery<MeetingTrackerWeek, QueryReasonError>({
    queryKey: trackerWeekQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (signal.aborted || !isSameTenantMountedEpoch(activeScope, startEpoch)) {
        throw createStaleSessionError(startEpoch, activeScope);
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
    enabled: canViewInsights && !isReadOnly && isActiveTab && sessionBound,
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
        throw createStaleSessionError(startEpoch, activeScope);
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
    enabled: canViewInsights && !isReadOnly && isActiveTab && sessionBound,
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
        throw createStaleSessionError(startEpoch, activeScope);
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
    enabled: canViewInsights && !isReadOnly && isActiveTab && sessionBound,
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
        throw createStaleSessionError(startEpoch, activeScope);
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
    enabled: canViewLoad && !isReadOnly && isActiveTab && sessionBound,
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
        throw createStaleSessionError(startEpoch, activeScope);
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
        throw createStaleSessionError(startEpoch, activeScope);
      }
      return members;
    },
    enabled: canViewLoad && !isReadOnly && isActiveTab && sessionBound,
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });

  // Revoke Meetings caches immediately on tenant/module revocation across member-level reads.
  useEffect(() => {
    if (!canViewInsights) {
      revokedErrRef.current = null;
      return;
    }
    const revokingErr = [
      trackerWeekQuery.error,
      trackerListQuery.error,
      trackerAlertQuery.error,
      canViewLoad ? loadWeekQuery.error : null,
    ].find((err): err is QueryReasonError => {
      if (!err || isStaleInsightsSessionError(err) || !isRevocationReason(err.reason)) {
        return false;
      }
      if (err.scope && err.scope !== scopeRef.current) {
        return false;
      }
      const errEpoch = typeof err.epoch === 'number' ? err.epoch : meetingsCache.epoch();
      return isSameTenantMountedEpoch(currentScope, errEpoch);
    });

    if (revokingErr && isRevocationReason(revokingErr.reason)) {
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
        cancelInsightsQueries(qcRef.current, { serverUrl, orgSlug });
        clearRevokedMeetingsQueries(qcRef.current, {
          serverUrl,
          orgSlug,
          preserveQueryKey: preserveKey,
        });
        onScopeRevokedRef.current?.(revokingErr.reason);
      }
    } else if (!revokingErr) {
      revokedErrRef.current = null;
    }
  }, [
    canViewInsights,
    canViewLoad,
    trackerWeekQuery.error,
    trackerListQuery.error,
    trackerAlertQuery.error,
    loadWeekQuery.error,
    serverUrl,
    orgSlug,
    normalizedUserId,
    currentScope,
    trackerWeekQueryKey,
    trackerListQueryKey,
    trackerAlertQueryKey,
    loadWeekQueryKey,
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
  const fallbackMemberName = sanitizeHermesDisplayLine(t('meetings.insights.load.someone'));
  const sortedLoadMembers = useMemo(
    () =>
      loadWeek
        ? sortLoadMembers(loadWeek.members, loadSortBy, orgMembers, fallbackMemberName)
        : [],
    [loadWeek, loadSortBy, orgMembers, fallbackMemberName],
  );

  const trackerWeekError = trackerWeekQuery.isError ? trackerWeekQuery.error : null;
  const trackerWeekIsStale = isStaleInsightsSessionError(trackerWeekError);
  const showTrackerWeekError = trackerWeekQuery.isError && !trackerWeekIsStale;

  const trackerListError = trackerListQuery.isError ? trackerListQuery.error : null;
  const trackerListIsStale = isStaleInsightsSessionError(trackerListError);
  const showTrackerListError = trackerListQuery.isError && !trackerListIsStale;

  const trackerAlertError = trackerAlertQuery.isError ? trackerAlertQuery.error : null;
  const trackerAlertIsStale = isStaleInsightsSessionError(trackerAlertError);
  const showTrackerAlertError = trackerAlertQuery.isError && !trackerAlertIsStale;

  const loadWeekError = loadWeekQuery.isError ? loadWeekQuery.error : null;
  const loadWeekIsStale = isStaleInsightsSessionError(loadWeekError);
  const showLoadWeekError = loadWeekQuery.isError && !loadWeekIsStale;

  const effectiveOffline =
    isReadOnly ||
    (showTrackerWeekError && trackerWeekError?.reason === 'offline') ||
    (showTrackerListError && trackerListError?.reason === 'offline');

  const isRefreshing =
    refreshBusy ||
    (trackerWeekQuery.isFetching && !trackerWeekQuery.isPending) ||
    (trackerListQuery.isFetching && !trackerListQuery.isPending) ||
    (canViewLoad && loadWeekQuery.isFetching && !loadWeekQuery.isPending);

  const trackerWeekRetryBusy = trackerWeekRetrying || trackerWeekQuery.isFetching || refreshBusy;
  const trackerListRetryBusy = trackerListRetrying || trackerListQuery.isFetching || refreshBusy;
  const trackerAlertRetryBusy = trackerAlertRetrying || trackerAlertQuery.isFetching || refreshBusy;
  const loadWeekRetryBusy = loadWeekRetrying || loadWeekQuery.isFetching || refreshBusy;

  async function runSectionRetry(
    inFlightRef: { current: boolean },
    seqRef: { current: number },
    setBusy: (value: boolean) => void,
    isFetching: boolean,
    extraAllowed: boolean,
    refetch: () => Promise<unknown>,
  ): Promise<void> {
    if (
      inFlightRef.current ||
      refreshInFlightRef.current ||
      isFetching ||
      !extraAllowed ||
      !canIssueLiveRead()
    ) {
      return;
    }
    const activeScope = currentScope;
    inFlightRef.current = true;
    const seq = ++seqRef.current;
    if (mountedRef.current) {
      setBusy(true);
    }
    try {
      await refetch();
    } catch {
      // Query error state remains surfaced by TanStack Query.
    } finally {
      if (scopeRef.current === activeScope && seqRef.current === seq) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setBusy(false);
        }
      }
    }
  }

  function handleOpenMeeting(rawMeetingId: string, requireLoad = false): void {
    if (
      !mountedRef.current ||
      !canViewInsights ||
      (requireLoad && !canViewLoad) ||
      !hasBoundUser ||
      openMeetingTapLockedRef.current ||
      !isSameTenantMountedEpoch(currentScope, meetingsCache.epoch())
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

  async function handleRefreshAll() {
    if (refreshInFlightRef.current || !canIssueLiveRead()) return;
    const activeScope = currentScope;
    refreshInFlightRef.current = true;
    const seq = ++refreshSeqRef.current;
    if (mountedRef.current) {
      setRefreshBusy(true);
      setTermFeedback(null);
      setAlertFeedback(null);
      setTrackerShareFeedback(null);
      setLoadShareFeedback(null);
    }
    try {
      const refetches: Array<Promise<unknown>> = [
        trackerWeekQuery.refetch(),
        trackerListQuery.refetch(),
        trackerAlertQuery.refetch(),
      ];
      if (canViewLoad) {
        refetches.push(loadWeekQuery.refetch(), membersQuery.refetch());
      }
      await Promise.allSettled(refetches);
    } finally {
      if (scopeRef.current === activeScope && refreshSeqRef.current === seq) {
        refreshInFlightRef.current = false;
        if (mountedRef.current) {
          setRefreshBusy(false);
        }
      }
    }
  }

  function triggerScopeRevocation(reason: 'module-disabled' | 'auth') {
    resetActionGuards();
    if (mountedRef.current) {
      resetBusyState();
      clearDraftsAndFeedback();
    }
    void Promise.resolve(
      meetingsCache.clearScope({
        serverUrl,
        orgSlug,
        userId: normalizedUserId || null,
      }),
    ).catch(() => undefined);
    observedEpochRef.current = meetingsCache.epoch();
    purgeInsightsQueries(qcRef.current, { serverUrl, orgSlug });
    clearRevokedMeetingsQueries(qcRef.current, { serverUrl, orgSlug });
    onScopeRevokedRef.current?.(reason);
  }

  async function handleAddTerm() {
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (
      !canManageTrackers ||
      effectiveOffline ||
      !hasBoundUser ||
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
          return;
        }
        setTermFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }
      setNewTerm('');
      setTermFeedback({
        tone: 'info',
        text: t('meetings.insights.trackers.added', {
          term: sanitizeHermesDisplayLine(validation.term),
        }),
      });
      await Promise.all([
        qc.invalidateQueries({
          queryKey: ['meetings', 'tracker-list', serverUrl, orgSlug, normalizedUserId],
        }),
        qc.invalidateQueries({
          queryKey: ['meetings', 'tracker-week', serverUrl, orgSlug, normalizedUserId],
        }),
        qc.invalidateQueries({
          queryKey: ['meetings', 'tracker-hits', serverUrl, orgSlug, normalizedUserId],
        }),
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
      !hasBoundUser ||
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
          return;
        }
        setTermFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        if (outcome.reason === 'tracker-term-not-found') {
          await Promise.all([
            qc.invalidateQueries({
              queryKey: ['meetings', 'tracker-list', serverUrl, orgSlug, normalizedUserId],
            }),
            qc.invalidateQueries({
              queryKey: ['meetings', 'tracker-hits', serverUrl, orgSlug, normalizedUserId],
            }),
          ]);
        }
        return;
      }
      setTermFeedback({
        tone: 'info',
        text: t('meetings.insights.trackers.removed', {
          term: sanitizeHermesDisplayLine(termLabel),
        }),
      });
      await Promise.all([
        qc.invalidateQueries({
          queryKey: ['meetings', 'tracker-list', serverUrl, orgSlug, normalizedUserId],
        }),
        qc.invalidateQueries({
          queryKey: ['meetings', 'tracker-week', serverUrl, orgSlug, normalizedUserId],
        }),
        qc.invalidateQueries({
          queryKey: ['meetings', 'tracker-hits', serverUrl, orgSlug, normalizedUserId],
        }),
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
      !hasBoundUser ||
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
          return;
        }
        setAlertFeedback({
          tone: 'danger',
          text:
            outcome.reason === 'offline' ||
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
      !canViewInsights ||
      !trackerWeek ||
      isReadOnly ||
      !hasBoundUser ||
      trackerShareInFlightRef.current ||
      trackerShareBusy ||
      !isSameTenantMountedEpoch(activeScope, startEpoch)
    ) {
      return;
    }
    const safeFilteredTerms = filteredWeekTerms.map((item) => ({
      ...item,
      term: sanitizeHermesDisplayLine(item.term),
      count: clampInsightsNonNegativeInt(item.count),
      moreMeetings: clampInsightsNonNegativeInt(item.moreMeetings),
      meetings: item.meetings.map((m) => ({
        ...m,
        title: sanitizeHermesDisplayLine(m.title),
        count: clampInsightsNonNegativeInt(m.count),
      })),
    }));
    const safeTrackerWeek: MeetingTrackerWeek = {
      ...trackerWeek,
      weekStart: sanitizeHermesDisplayLine(trackerWeek.weekStart),
      weekEnd: sanitizeHermesDisplayLine(trackerWeek.weekEnd),
      tracked: clampInsightsNonNegativeInt(trackerWeek.tracked),
      meetings: clampInsightsNonNegativeInt(trackerWeek.meetings),
      terms: safeFilteredTerms,
    };
    const rawPlainText = formatWeeklyTrackerReportPlainText(safeTrackerWeek, {
      locale,
      filteredTerms: safeFilteredTerms,
      filterQuery: sanitizeHermesDisplayLine(termFilter),
    });
    const plainText = sanitizeInsightsShareText(rawPlainText);
    if (plainText === '') return;

    trackerShareInFlightRef.current = true;
    const seq = ++trackerShareSeqRef.current;
    setTrackerShareBusy(true);
    setTrackerShareFeedback(null);
    try {
      const title = sanitizeHermesDisplayLine(t('meetings.insights.trackers.reportTitle'));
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
      !canViewLoad ||
      !loadWeek ||
      isReadOnly ||
      !hasBoundUser ||
      loadShareInFlightRef.current ||
      loadShareBusy ||
      !isSameTenantMountedEpoch(activeScope, startEpoch)
    ) {
      return;
    }
    const safeLoadWeek: MeetingLoadWeek = {
      ...loadWeek,
      weekStart: sanitizeHermesDisplayLine(loadWeek.weekStart),
      weekEnd: sanitizeHermesDisplayLine(loadWeek.weekEnd),
      meetings: clampInsightsNonNegativeInt(loadWeek.meetings),
      personMinutes: clampInsightsNonNegativeInt(loadWeek.personMinutes),
      members: loadWeek.members.map((member) => ({
        ...member,
        meetings: clampInsightsNonNegativeInt(member.meetings),
        minutes: clampInsightsNonNegativeInt(member.minutes),
      })),
      series: loadWeek.series.map((s) => ({
        ...s,
        title: sanitizeHermesDisplayLine(s.title),
        meetings: clampInsightsNonNegativeInt(s.meetings),
        averageMinutes: clampInsightsNonNegativeInt(s.averageMinutes),
        soloMeetings: clampInsightsNonNegativeInt(s.soloMeetings),
        withMinutes: clampInsightsNonNegativeInt(s.withMinutes),
        openItems: [
          clampInsightsNonNegativeInt(s.openItems?.[0]),
          clampInsightsNonNegativeInt(s.openItems?.[1]),
        ],
      })),
    };
    const rawPlainText = formatWeeklyLoadSummaryPlainText(safeLoadWeek, {
      locale,
      orgMembers,
      sortBy: loadSortBy,
    });
    const plainText = sanitizeInsightsShareText(rawPlainText);
    if (plainText === '') return;

    loadShareInFlightRef.current = true;
    const seq = ++loadShareSeqRef.current;
    setLoadShareBusy(true);
    setLoadShareFeedback(null);
    try {
      const title = sanitizeHermesDisplayLine(t('meetings.insights.load.summaryTitle'));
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

  const safeTrackerWeekTracked = trackerWeek ? clampInsightsNonNegativeInt(trackerWeek.tracked) : 0;
  const safeTrackerWeekMeetings = trackerWeek
    ? clampInsightsNonNegativeInt(trackerWeek.meetings)
    : 0;
  const cleanFilterEcho = sanitizeHermesDisplayLine(termFilter);

  const trackerRangeText = useMemo(() => {
    if (!trackerWeek) return '';
    const from = sanitizeHermesDisplayLine(
      formatIsoDayForLocale(trackerWeek.weekStart, locale) || trackerWeek.weekStart,
    );
    const to = sanitizeHermesDisplayLine(
      formatIsoDayForLocale(trackerWeek.weekEnd, locale) || trackerWeek.weekEnd,
    );
    return t('meetings.insights.trackers.range', {
      from,
      to,
      meetings: String(safeTrackerWeekMeetings),
    });
  }, [trackerWeek, locale, safeTrackerWeekMeetings]);

  const loadRangeText = useMemo(() => {
    if (!loadWeek) return '';
    const from = sanitizeHermesDisplayLine(
      formatIsoDayForLocale(loadWeek.weekStart, locale) || loadWeek.weekStart,
    );
    const to = sanitizeHermesDisplayLine(
      formatIsoDayForLocale(loadWeek.weekEnd, locale) || loadWeek.weekEnd,
    );
    return t('meetings.insights.load.range', { from, to });
  }, [loadWeek, locale]);

  const safeLoadWeekMeetings = loadWeek ? clampInsightsNonNegativeInt(loadWeek.meetings) : 0;
  const safeLoadWeekPersonMinutes = loadWeek
    ? clampInsightsNonNegativeInt(loadWeek.personMinutes)
    : 0;

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      refreshControl={
        <RefreshControl refreshing={isRefreshing} onRefresh={() => void handleRefreshAll()} />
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
              disabled={isRefreshing || !sessionBound}
              busy={isRefreshing}
              onPress={() => void handleRefreshAll()}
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
            ) : showTrackerWeekError && trackerWeekError ? (
              <View style={{ gap: 8 }}>
                <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                  <Banner tone="danger">
                    <Body tone="danger">
                      {trackerWeekError.reason === 'rate-limited' ||
                      trackerWeekError.reason === 'kernel-step-up'
                        ? formatOutcomeError({
                            reason: trackerWeekError.reason,
                            retryAfterSeconds: trackerWeekError.retryAfterSeconds,
                          })
                        : t('meetings.insights.error')}
                    </Body>
                  </Banner>
                </View>
                <SecondaryButton
                  label={t('meetings.insights.retry')}
                  busy={trackerWeekRetryBusy}
                  disabled={trackerWeekRetryBusy || !sessionBound}
                  onPress={() =>
                    void runSectionRetry(
                      trackerWeekRetryInFlightRef,
                      trackerWeekRetrySeqRef,
                      setTrackerWeekRetrying,
                      trackerWeekQuery.isFetching,
                      true,
                      () => trackerWeekQuery.refetch(),
                    )
                  }
                />
              </View>
            ) : trackerWeekIsStale ? null : trackerWeek ? (
              <View style={{ gap: 10 }}>
                <Text style={[styles.meta, { color: palette.muted }]}>{trackerRangeText}</Text>

                {safeTrackerWeekTracked === 0 ? (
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
                      {cleanFilterEcho.length > 0 ? (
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
                            query: cleanFilterEcho,
                          })}
                        </Body>
                        <SecondaryButton
                          label={t('meetings.insights.trackers.filterReset')}
                          onPress={() => setTermFilter('')}
                        />
                      </View>
                    ) : (
                      <View style={{ gap: 10 }}>
                        {filteredWeekTerms.map((item) => {
                          const cleanTerm = sanitizeHermesDisplayLine(item.term);
                          const safeItemCount = clampInsightsNonNegativeInt(item.count);
                          const safeMoreMeetings = clampInsightsNonNegativeInt(item.moreMeetings);
                          return (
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
                                  {cleanTerm}
                                </Text>
                                <Badge
                                  label={t('meetings.insights.trackers.times', {
                                    count: String(safeItemCount),
                                  })}
                                  tone="info"
                                />
                              </View>
                              {item.meetings.map((m) => {
                                const safeMeetingId = sanitizeHermesDisplayLine(m.meetingId);
                                const cleanMeetingTitle = sanitizeHermesDisplayLine(m.title);
                                const safeMeetingCount = clampInsightsNonNegativeInt(m.count);
                                const meetingOpenDisabled =
                                  !sessionBound || safeMeetingId.length === 0;
                                const openMeetingA11y = sanitizeHermesDisplayLine(
                                  t('meetings.insights.trackers.openMeetingA11y', {
                                    title: cleanMeetingTitle,
                                    count: String(safeMeetingCount),
                                  }),
                                );
                                return (
                                  <Pressable
                                    key={m.meetingId}
                                    accessibilityRole="button"
                                    accessibilityLabel={openMeetingA11y}
                                    accessibilityState={{ disabled: meetingOpenDisabled }}
                                    disabled={meetingOpenDisabled}
                                    onPress={() => handleOpenMeeting(m.meetingId)}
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
                                      {cleanMeetingTitle}
                                    </Text>
                                    <Text style={[styles.meta, { color: palette.muted }]}>
                                      {t('meetings.insights.trackers.times', {
                                        count: String(safeMeetingCount),
                                      })}
                                    </Text>
                                  </Pressable>
                                );
                              })}
                              {safeMoreMeetings > 0 ? (
                                <Text style={[styles.meta, { color: palette.muted }]}>
                                  {t('meetings.insights.trackers.moreMeetings', {
                                    count: String(safeMoreMeetings),
                                  })}
                                </Text>
                              ) : null}
                            </View>
                          );
                        })}

                        <View style={styles.actionsRow}>
                          <SecondaryButton
                            label={t('meetings.insights.trackers.copyReport')}
                            busy={trackerShareBusy}
                            disabled={trackerShareBusy || !sessionBound}
                            onPress={() => void handleCopyOrShareTrackerReport('copy')}
                          />
                          <SecondaryButton
                            label={t('meetings.insights.trackers.shareReport')}
                            disabled={trackerShareBusy || !sessionBound}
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
            ) : showTrackerListError && trackerListError ? (
              <View style={{ gap: 8 }}>
                <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                  <Banner tone="danger">
                    <Body tone="danger">
                      {trackerListError.reason === 'rate-limited' ||
                      trackerListError.reason === 'kernel-step-up'
                        ? formatOutcomeError({
                            reason: trackerListError.reason,
                            retryAfterSeconds: trackerListError.retryAfterSeconds,
                          })
                        : t('meetings.insights.error')}
                    </Body>
                  </Banner>
                </View>
                <SecondaryButton
                  label={t('meetings.insights.retry')}
                  busy={trackerListRetryBusy}
                  disabled={trackerListRetryBusy || !sessionBound}
                  onPress={() =>
                    void runSectionRetry(
                      trackerListRetryInFlightRef,
                      trackerListRetrySeqRef,
                      setTrackerListRetrying,
                      trackerListQuery.isFetching,
                      true,
                      () => trackerListQuery.refetch(),
                    )
                  }
                />
              </View>
            ) : trackerListIsStale ? null : trackedTerms.length === 0 ? (
              <Body tone="muted">{t('meetings.insights.trackers.termsEmpty')}</Body>
            ) : (
              <View style={{ gap: 8 }}>
                {trackedTerms.map((termItem) => {
                  const cleanTermLabel = sanitizeHermesDisplayLine(termItem.term);
                  const removeA11y = sanitizeHermesDisplayLine(
                    t('meetings.insights.trackers.removeA11y', {
                      term: cleanTermLabel,
                    }),
                  );
                  return (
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
                        {cleanTermLabel}
                      </Text>
                      {canManageTrackers && !isReadOnly ? (
                        <SecondaryButton
                          label={t('meetings.insights.trackers.removeShort')}
                          accessibilityLabel={removeA11y}
                          busy={removingTermId === termItem.id}
                          disabled={removingTermId !== null || addingTerm || !sessionBound}
                          onPress={() => void handleRemoveTerm(termItem.id, cleanTermLabel)}
                        />
                      ) : null}
                    </View>
                  );
                })}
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
                    !sessionBound ||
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
            ) : showTrackerAlertError && trackerAlertError ? (
              <View style={{ gap: 8 }}>
                <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                  <Banner tone="danger">
                    <Body tone="danger">
                      {trackerAlertError.reason === 'rate-limited' ||
                      trackerAlertError.reason === 'kernel-step-up'
                        ? formatOutcomeError({
                            reason: trackerAlertError.reason,
                            retryAfterSeconds: trackerAlertError.retryAfterSeconds,
                          })
                        : t('meetings.insights.alert.error')}
                    </Body>
                  </Banner>
                </View>
                <SecondaryButton
                  label={t('meetings.insights.retry')}
                  busy={trackerAlertRetryBusy}
                  disabled={trackerAlertRetryBusy || !sessionBound}
                  onPress={() =>
                    void runSectionRetry(
                      trackerAlertRetryInFlightRef,
                      trackerAlertRetrySeqRef,
                      setTrackerAlertRetrying,
                      trackerAlertQuery.isFetching,
                      true,
                      () => trackerAlertQuery.refetch(),
                    )
                  }
                />
              </View>
            ) : trackerAlertIsStale ? null : trackerAlertQuery.data ? (
              <View style={{ gap: 6 }}>
                <CheckboxRow
                  label={t('meetings.insights.alert.label')}
                  checked={trackerAlertQuery.data.on}
                  disabled={savingAlert || isReadOnly || !sessionBound}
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
              ) : showLoadWeekError && loadWeekError ? (
                <View style={{ gap: 8 }}>
                  <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                    <Banner tone="danger">
                      <Body tone="danger">
                        {loadWeekError.reason === 'auth' ||
                        loadWeekError.reason === 'rate-limited' ||
                        loadWeekError.reason === 'kernel-step-up'
                          ? formatOutcomeError({
                              reason: loadWeekError.reason,
                              retryAfterSeconds: loadWeekError.retryAfterSeconds,
                            })
                          : t('meetings.insights.error')}
                      </Body>
                    </Banner>
                  </View>
                  <SecondaryButton
                    label={t('meetings.insights.retry')}
                    busy={loadWeekRetryBusy}
                    disabled={loadWeekRetryBusy || !sessionBound}
                    onPress={() =>
                      void runSectionRetry(
                        loadWeekRetryInFlightRef,
                        loadWeekRetrySeqRef,
                        setLoadWeekRetrying,
                        loadWeekQuery.isFetching,
                        canViewLoad,
                        () => loadWeekQuery.refetch(),
                      )
                    }
                  />
                </View>
              ) : loadWeekIsStale ? null : loadWeek ? (
                <View style={{ gap: 12 }}>
                  <Text style={[styles.meta, { color: palette.muted }]}>{loadRangeText}</Text>
                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                    {t('meetings.insights.load.totalSummary', {
                      meetings: String(safeLoadWeekMeetings),
                      duration: formatLoadDuration(safeLoadWeekPersonMinutes, locale),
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
                        const rawDisplayName = resolveLoadMemberDisplayName(
                          member.userId,
                          orgMembers,
                          fallbackMemberName,
                        );
                        const displayName =
                          sanitizeHermesDisplayLine(rawDisplayName) || fallbackMemberName;
                        const safeMemberMeetings = clampInsightsNonNegativeInt(member.meetings);
                        const safeMemberMinutes = clampInsightsNonNegativeInt(member.minutes);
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
                                count: String(safeMemberMeetings),
                              })} · ${formatLoadDuration(safeMemberMinutes, locale)}`}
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
                        {loadWeek.series.map((s) => {
                          const safeLatestMeetingId = sanitizeHermesDisplayLine(s.latestMeetingId);
                          const cleanSeriesTitle = sanitizeHermesDisplayLine(s.title);
                          const safeSeriesMeetings = clampInsightsNonNegativeInt(s.meetings);
                          const safeSeriesAverageMinutes = clampInsightsNonNegativeInt(
                            s.averageMinutes,
                          );
                          const safeSeriesSolo = clampInsightsNonNegativeInt(s.soloMeetings);
                          const safeSeriesWithMinutes = clampInsightsNonNegativeInt(s.withMinutes);
                          const safeOpenLatest = clampInsightsNonNegativeInt(s.openItems?.[0]);
                          const safeOpenPrev = clampInsightsNonNegativeInt(s.openItems?.[1]);
                          const seriesOpenDisabled =
                            !sessionBound || safeLatestMeetingId.length === 0;
                          const trimOpenA11y = sanitizeHermesDisplayLine(
                            t('meetings.insights.load.trimOpenA11y', {
                              title: cleanSeriesTitle,
                            }),
                          );
                          return (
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
                                accessibilityLabel={trimOpenA11y}
                                accessibilityState={{ disabled: seriesOpenDisabled }}
                                disabled={seriesOpenDisabled}
                                onPress={() => handleOpenMeeting(s.latestMeetingId, true)}
                                style={{ minHeight: 48, justifyContent: 'center', gap: 4 }}
                              >
                                <Text
                                  style={[
                                    styles.cardTitle,
                                    { color: palette.primary, fontWeight: '600' },
                                  ]}
                                >
                                  {cleanSeriesTitle}
                                </Text>
                                <Badge
                                  label={t('meetings.insights.load.trimCount', {
                                    count: String(safeSeriesMeetings),
                                    average: formatLoadDuration(safeSeriesAverageMinutes, locale),
                                  })}
                                  tone="info"
                                />
                              </Pressable>
                              {s.signals.map((sig) => {
                                const signalText =
                                  sig === 'few_people'
                                    ? t('meetings.insights.load.signals.few_people', {
                                        solo: String(safeSeriesSolo),
                                        meetings: String(safeSeriesMeetings),
                                      })
                                    : sig === 'no_minutes'
                                      ? t('meetings.insights.load.signals.no_minutes', {
                                          withMinutes: String(safeSeriesWithMinutes),
                                          meetings: String(safeSeriesMeetings),
                                        })
                                      : t('meetings.insights.load.signals.items_piling', {
                                          latest: String(safeOpenLatest),
                                          previous: String(safeOpenPrev),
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
                          );
                        })}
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

                  {safeLoadWeekMeetings > 0 ||
                  loadWeek.members.length > 0 ||
                  loadWeek.series.length > 0 ? (
                    <View style={{ gap: 8 }}>
                      <View style={styles.actionsRow}>
                        <SecondaryButton
                          label={t('meetings.insights.load.copySummary')}
                          busy={loadShareBusy}
                          disabled={loadShareBusy || !sessionBound}
                          onPress={() => void handleCopyOrShareLoadSummary('copy')}
                        />
                        <SecondaryButton
                          label={t('meetings.insights.load.shareSummary')}
                          disabled={loadShareBusy || !sessionBound}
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
