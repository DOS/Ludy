// SPDX-License-Identifier: AGPL-3.0-only
// Mobile meeting highlights/bookmarks card ("Đoạn nổi bật"): displays saved anchor-only highlights
// resolved against the caller's already-loaded transcript rows, with 1-tap timestamp jump (audio +
// transcript), 1-tap copy lines, and confirmed ownership-checked removal (issue #9687, Refs #4889).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Pressable, Text, View } from 'react-native';
import type { ServerPolicy } from '../../config.ts';
import type { SharePort } from '../../platform/share.ts';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import { Badge, Banner, Body, SecondaryButton, SectionHeading } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadMeetingHighlights,
  removeMeetingHighlight,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  buildMobileClipDeepLinkUrl,
  formatMobileClipRangeLabel,
  resolveMobileHighlightClipRange,
  type MobileAudioClipRange,
} from './clips.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  canRemoveMeetingHighlight,
  canViewMeetingHighlights,
  copyHighlightText,
  countOwnHighlights,
  formatHighlightRangeLabel,
  HIGHLIGHT_PREVIEW_LINES_MAX,
  HIGHLIGHT_SECOND_MAX,
  HIGHLIGHTS_PER_MEMBER_MAX,
  linesOf,
  type MeetingHighlight,
  type MeetingHighlights,
} from './highlights.ts';
import { safeMeetingErrorKey, type MeetingTranscriptSegment } from './model.ts';
import { copyOrShareQuoteText } from './transcript-search.ts';

export const HIGHLIGHT_MARKED_BY_MAX = 120;
export const HIGHLIGHT_SPEAKER_LABEL_MAX = 120;
export const HIGHLIGHT_LINE_TEXT_MAX = 500;
export const HIGHLIGHT_MEETING_TITLE_MAX = 200;

const BIND_WAIT_INTERVAL_MS = 250;
const BIND_WAIT_ATTEMPTS = 40;

/** Normalizes a user ID prop to a trimmed non-empty string, or null when missing/blank (#11049). */
export function normalizeHighlightUserId(userId: unknown): string | null {
  if (typeof userId !== 'string') return null;
  const trimmed = userId.trim();
  return trimmed === '' ? null : trimmed;
}

/** Fail-closed binding: session must be bound to the exact trimmed non-empty userId (#11049). */
export function isStrictlyBoundHighlightUser(bound: unknown, userId: unknown): boolean {
  const normalizedUserId = normalizeHighlightUserId(userId);
  return normalizedUserId !== null && typeof bound === 'string' && bound === normalizedUserId;
}

/** Builds a collision-free NUL-delimited scope key for highlights state and guards (#11049). */
export function buildHighlightScopeKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  meetingId: string,
): string {
  const normalizedUserId = normalizeHighlightUserId(userId) ?? '';
  return `${serverUrl}\0${orgSlug}\0${normalizedUserId}\0${meetingId}`;
}

/** Clamps a rate-limit wait value to a finite positive whole number of seconds, else null (#11049). */
export function safeRetryAfterSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.max(1, Math.ceil(value));
}

/** Clamps a highlight seek timestamp to a finite whole second in [0, HIGHLIGHT_SECOND_MAX] (#11049). */
export function clampHighlightSeekSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(HIGHLIGHT_SECOND_MAX, Math.floor(value));
}

/** True when an error represents an aborted/superseded session transition rather than a user-facing load failure (#11049). */
export function isStaleSessionHighlightError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as Partial<QueryReasonError>;
  return (
    candidate.stale === true ||
    candidate.reason === 'stale-session' ||
    candidate.message === 'stale-session'
  );
}

/**
 * Strips C0/C1 controls, bidi/invisible/format chars, Unicode tags, and lone UTF-16 surrogates
 * using a Hermes-safe UTF-16 code-unit loop, NFC-normalizes Vietnamese diacritics, folds
 * whitespace, and caps length by Unicode code points (#11049, #11211).
 */
export function sanitizeHighlightDisplayText(raw: unknown, maxCodePoints: number): string {
  const limit =
    typeof maxCodePoints === 'number' && Number.isFinite(maxCodePoints) && maxCodePoints > 0
      ? Math.floor(maxCodePoints)
      : 0;
  if (limit <= 0) return '';
  const cleaned = sanitizeHermesDisplayLine(raw);
  if (cleaned === '') return '';
  const points = Array.from(cleaned);
  return points.length > limit ? points.slice(0, limit).join('').trim() : cleaned;
}

export interface MeetingHighlightsCardProps {
  meetingId: string;
  meetingTitle: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  hasTranscript: boolean;
  transcriptSegments: readonly MeetingTranscriptSegment[];
  transcriptHasError: boolean;
  isReadOnly: boolean;
  hasLiveDetail: boolean;
  sharePort: SharePort;
  onJumpToHighlight: (startSeconds: number) => void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
  canPlayAudio?: boolean;
  durationSeconds?: number | null;
  activeClipHighlightId?: string | null;
  onPlayClip?: (clip: MobileAudioClipRange) => void;
  serverPolicy?: ServerPolicy;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason | 'stale-session';
  retryAfterSeconds?: number | null;
  scope?: string;
  epoch?: number;
  stale?: boolean;
};

function createStaleSessionError(): QueryReasonError {
  return Object.assign(new Error('stale-session'), {
    reason: 'stale-session' as const,
    stale: true,
  });
}

interface LatestMeetingHighlightsContext {
  role: OrgRole;
  isRecorder: boolean;
  isReadOnly: boolean;
  canView: boolean;
  hasLiveDetail: boolean;
  hasTranscript: boolean;
  isSameTenantEpoch: (activeScope: string, startEpoch: number) => boolean;
  handleExecuteRemove: (
    item: MeetingHighlight,
    expectedScope: string,
    expectedEpoch: number,
  ) => Promise<void>;
}

export function MeetingHighlightsCard(props: MeetingHighlightsCardProps) {
  const {
    meetingId,
    meetingTitle,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    hasTranscript,
    transcriptSegments,
    transcriptHasError,
    isReadOnly,
    hasLiveDetail,
    sharePort,
    onJumpToHighlight,
    onScopeRevoked,
    onMeetingNotFound,
    canPlayAudio = false,
    durationSeconds = null,
    activeClipHighlightId = null,
    onPlayClip,
    serverPolicy,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [removingId, setRemovingId] = useState<string | null>(null);
  const [copyingId, setCopyingId] = useState<string | null>(null);
  const [copyingKind, setCopyingKind] = useState<'lines' | 'clip-link' | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copiedClipLinkId, setCopiedClipLinkId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);
  // Re-render trigger once session.bindUser settles (bindUser does not notify subscribers) or
  // when session.subscribe detects a tenant/session validity transition (#11049).
  const [, setBindingTick] = useState(0);

  const normalizedUserId = normalizeHighlightUserId(userId);
  const hasNonEmptyIds =
    normalizedUserId !== null &&
    serverUrl.trim() !== '' &&
    orgSlug.trim() !== '' &&
    meetingId.trim() !== '';
  const currentScope = buildHighlightScopeKey(serverUrl, orgSlug, normalizedUserId, meetingId);
  const tenantKey = `${serverUrl}\0${orgSlug}\0${normalizedUserId ?? ''}`;
  const canView = canViewMeetingHighlights({ role });

  const currentSession = session.state();
  const currentBoundUserId = session.boundUserId();
  const matchesCurrentTenant =
    hasNonEmptyIds &&
    currentSession.status === 'active' &&
    !currentSession.readOnly &&
    currentSession.serverUrl === serverUrl &&
    currentSession.orgSlug === orgSlug;
  const hasValidBoundSession =
    matchesCurrentTenant && isStrictlyBoundHighlightUser(currentBoundUserId, normalizedUserId);
  const awaitingBind =
    canView &&
    !isReadOnly &&
    hasLiveDetail &&
    hasTranscript &&
    matchesCurrentTenant &&
    !hasValidBoundSession;

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const copyingRef = useRef(false);
  const retryingRef = useRef(false);
  const alertOpenRef = useRef(false);
  const removeSeqRef = useRef(0);
  const copySeqRef = useRef(0);
  const retrySeqRef = useRef(0);
  const alertSeqRef = useRef(0);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const scopeRef = useRef(currentScope);
  const wasValidRef = useRef(hasValidBoundSession);
  const wasTenantMatchRef = useRef(matchesCurrentTenant);
  const prevTenantRef = useRef<{
    tenantKey: string;
    queryKey: readonly ['meetings', 'highlights', string, string, string, string];
  } | null>(null);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const latestRef = useRef<LatestMeetingHighlightsContext | null>(null);

  const highlightsQueryKey = useMemo(
    () =>
      ['meetings', 'highlights', serverUrl, orgSlug, normalizedUserId ?? '', meetingId] as const,
    [serverUrl, orgSlug, normalizedUserId, meetingId],
  );

  function purgeHighlightsCache() {
    try {
      qc.removeQueries({ queryKey: highlightsQueryKey, exact: true });
    } catch {
      // A cache purge failure must never block revocation or session-drift teardown.
    }
  }

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onScopeRevoked, onMeetingNotFound]);

  useEffect(() => {
    wasValidRef.current = hasValidBoundSession;
    wasTenantMatchRef.current = matchesCurrentTenant;
  }, [hasValidBoundSession, matchesCurrentTenant]);

  function resetInteractiveState() {
    removeSeqRef.current += 1;
    copySeqRef.current += 1;
    retrySeqRef.current += 1;
    alertSeqRef.current += 1;
    actingRef.current = false;
    copyingRef.current = false;
    retryingRef.current = false;
    alertOpenRef.current = false;
    if (copiedTimerRef.current !== null) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
    if (!mountedRef.current) return;
    setRemovingId(null);
    setCopyingId(null);
    setCopyingKind(null);
    setCopiedId(null);
    setCopiedClipLinkId(null);
    setFeedback(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resetInteractiveState();
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    resetInteractiveState();
  }, [currentScope]);

  useEffect(() => {
    const prev = prevTenantRef.current;
    if (prev && prev.tenantKey !== tenantKey) {
      try {
        qc.removeQueries({ queryKey: prev.queryKey, exact: true });
      } catch {
        // Never block tenant scope transition cleanup.
      }
    }
    prevTenantRef.current = { tenantKey, queryKey: highlightsQueryKey };
  }, [tenantKey, highlightsQueryKey, qc]);

  useEffect(() => {
    if (!canView || isReadOnly || !hasLiveDetail || !hasTranscript || !hasValidBoundSession) {
      resetInteractiveState();
    }
  }, [canView, isReadOnly, hasLiveDetail, hasTranscript, hasValidBoundSession]);

  useEffect(() => {
    if (!awaitingBind || normalizedUserId === null) return;
    const activeScope = currentScope;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = () => {
      timer = null;
      if (!mountedRef.current || scopeRef.current !== activeScope) return;
      if (isStrictlyBoundHighlightUser(session.boundUserId(), normalizedUserId)) {
        setBindingTick((n) => n + 1);
        return;
      }
      attempts += 1;
      if (attempts < BIND_WAIT_ATTEMPTS) {
        timer = setTimeout(check, BIND_WAIT_INTERVAL_MS);
      }
    };
    timer = setTimeout(check, 0);
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [awaitingBind, normalizedUserId, currentScope]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    const initialSession = session.state();
    const initialTenantMatch =
      hasNonEmptyIds &&
      initialSession.status === 'active' &&
      !initialSession.readOnly &&
      initialSession.serverUrl === serverUrl &&
      initialSession.orgSlug === orgSlug;
    wasTenantMatchRef.current = initialTenantMatch;
    wasValidRef.current =
      initialTenantMatch && isStrictlyBoundHighlightUser(session.boundUserId(), normalizedUserId);
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const matchesTenant =
        hasNonEmptyIds &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug;
      const matchesBoundTenant =
        matchesTenant && isStrictlyBoundHighlightUser(bound, normalizedUserId);
      const stillValid = !epochChanged && matchesBoundTenant;
      if (!stillValid) {
        resetInteractiveState();
        purgeHighlightsCache();
        if (
          mountedRef.current &&
          (wasValidRef.current || epochChanged || (!wasTenantMatchRef.current && matchesTenant))
        ) {
          setBindingTick((n) => n + 1);
        }
      } else if (!wasValidRef.current && mountedRef.current) {
        setBindingTick((n) => n + 1);
      }
      wasValidRef.current = matchesBoundTenant;
      wasTenantMatchRef.current = matchesTenant;
    });
  }, [serverUrl, orgSlug, normalizedUserId, meetingId, hasNonEmptyIds, qc, highlightsQueryKey]);

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      hasNonEmptyIds &&
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isStrictlyBoundHighlightUser(bound, normalizedUserId)
    );
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  function formatOutcomeError(outcome: {
    reason: MeetingActionFailureReason;
    retryAfterSeconds?: number | null;
  }): string {
    const wait =
      outcome.reason === 'rate-limited' ? safeRetryAfterSeconds(outcome.retryAfterSeconds) : null;
    if (wait !== null) {
      return t('meetings.detail.error.rateLimitedWait', {
        seconds: String(wait),
      });
    }
    return t(safeMeetingErrorKey(outcome.reason));
  }

  const highlightsQuery = useQuery<MeetingHighlights, QueryReasonError>({
    queryKey: highlightsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameTenantSessionEpoch(startEpoch)
      ) {
        throw createStaleSessionError();
      }
      const outcome = await loadMeetingHighlights(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              !signal.aborted &&
              mountedRef.current &&
              scopeRef.current === activeScope &&
              isSameTenantSessionEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        { meetingId, role },
      );

      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameTenantSessionEpoch(startEpoch)
      ) {
        throw createStaleSessionError();
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: safeRetryAfterSeconds(outcome.retryAfterSeconds),
          scope: activeScope,
          epoch: startEpoch,
        });
      }

      return outcome.value;
    },
    enabled: canView && !isReadOnly && hasLiveDetail && hasTranscript && hasValidBoundSession,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = highlightsQuery.isError ? highlightsQuery.error : null;
    if (!err || isStaleSessionHighlightError(err)) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      return;
    }
    if (!mountedRef.current || scopeRef.current !== currentScope) {
      return;
    }
    const errEpoch = typeof err.epoch === 'number' ? err.epoch : meetingsCache.epoch();
    if (
      (err.scope !== undefined && err.scope !== currentScope) ||
      !isSameTenantSessionEpoch(errEpoch)
    ) {
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (err !== revokedErrRef.current) {
        revokedErrRef.current = err;
        purgeHighlightsCache();
        onScopeRevokedRef.current();
      }
    } else {
      revokedErrRef.current = null;
    }
    if (err.reason === 'not-found') {
      if (err !== notFoundErrRef.current) {
        notFoundErrRef.current = err;
        purgeHighlightsCache();
        onMeetingNotFoundRef.current();
      }
    } else {
      notFoundErrRef.current = null;
    }
  }, [highlightsQuery.isError, highlightsQuery.error, currentScope, qc, highlightsQueryKey]);

  const highlights = useMemo(
    () => highlightsQuery.data?.highlights ?? [],
    [highlightsQuery.data],
  );
  const safeSegments = useMemo(
    () => (transcriptHasError ? [] : transcriptSegments),
    [transcriptHasError, transcriptSegments],
  );
  const ownCount = useMemo(() => countOwnHighlights(highlights), [highlights]);

  async function handleCopyHighlight(
    item: MeetingHighlight,
    lines: readonly MeetingTranscriptSegment[],
  ) {
    if (
      !mountedRef.current ||
      copyingRef.current ||
      actingRef.current ||
      alertOpenRef.current ||
      isReadOnly ||
      !canView ||
      !hasLiveDetail ||
      !hasTranscript ||
      lines.length === 0
    ) {
      return;
    }
    const sanitizedLines = lines.map((line) => ({
      startSeconds: clampHighlightSeekSeconds(line.startSeconds),
      speakerLabel: sanitizeHighlightDisplayText(line.speakerLabel, HIGHLIGHT_SPEAKER_LABEL_MAX),
      text: sanitizeHighlightDisplayText(line.text, HIGHLIGHT_LINE_TEXT_MAX),
    }));
    const text = copyHighlightText(sanitizedLines);
    if (!text) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const seq = ++copySeqRef.current;
    if (copiedTimerRef.current !== null) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
    copyingRef.current = true;
    setCopyingId(item.id);
    setCopyingKind('lines');
    setCopiedId(null);
    setCopiedClipLinkId(null);

    try {
      let result: 'copied' | 'shared' | 'dismissed' | 'unavailable';
      const sanitizedTitle = sanitizeHighlightDisplayText(
        meetingTitle,
        HIGHLIGHT_MEETING_TITLE_MAX,
      );
      try {
        result = await copyOrShareQuoteText(
          text,
          sharePort,
          sanitizedTitle === '' ? undefined : sanitizedTitle,
        );
      } catch {
        result = 'unavailable';
      }
      if (copySeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }
      if (result === 'copied') {
        setCopiedId(item.id);
        setFeedback({ tone: 'info', text: t('meetings.detail.highlights.copiedSuccess') });
        if (copiedTimerRef.current !== null) {
          clearTimeout(copiedTimerRef.current);
          copiedTimerRef.current = null;
        }
        copiedTimerRef.current = setTimeout(() => {
          if (copySeqRef.current !== seq) return;
          copiedTimerRef.current = null;
          if (mountedRef.current && scopeRef.current === activeScope) {
            setCopiedId((prev) => (prev === item.id ? null : prev));
          }
        }, 2000);
      } else if (result === 'shared') {
        setFeedback({ tone: 'info', text: t('meetings.detail.highlights.sharedSuccess') });
      } else if (result === 'dismissed') {
        setFeedback(null);
      } else {
        setFeedback({ tone: 'danger', text: t('meetings.detail.transcript.quoteCopyFailed') });
      }
    } finally {
      if (copySeqRef.current === seq && scopeRef.current === activeScope) {
        copyingRef.current = false;
        if (mountedRef.current) {
          setCopyingId(null);
          setCopyingKind(null);
        }
      }
    }
  }

  async function handleCopyClipLink(
    item: MeetingHighlight,
    clipRange: MobileAudioClipRange,
    firstSegmentId?: string | null,
  ) {
    if (
      !mountedRef.current ||
      copyingRef.current ||
      actingRef.current ||
      alertOpenRef.current ||
      isReadOnly ||
      !canView ||
      !hasLiveDetail ||
      !hasTranscript
    ) {
      return;
    }
    const clipUrl = buildMobileClipDeepLinkUrl({
      serverUrl,
      orgSlug,
      meetingId,
      startSeconds: clipRange.startSeconds,
      endSeconds: clipRange.endSeconds,
      highlightId: item.id,
      segmentId: firstSegmentId ?? null,
      policy: serverPolicy,
    });
    if (!clipUrl) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const seq = ++copySeqRef.current;
    if (copiedTimerRef.current !== null) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
    copyingRef.current = true;
    setCopyingId(item.id);
    setCopyingKind('clip-link');
    setCopiedId(null);
    setCopiedClipLinkId(null);

    try {
      let result: 'copied' | 'shared' | 'dismissed' | 'unavailable';
      const sanitizedTitle = sanitizeHighlightDisplayText(
        meetingTitle,
        HIGHLIGHT_MEETING_TITLE_MAX,
      );
      try {
        result = await copyOrShareQuoteText(
          clipUrl,
          sharePort,
          sanitizedTitle === '' ? undefined : sanitizedTitle,
        );
      } catch {
        result = 'unavailable';
      }
      if (copySeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }
      if (result === 'copied') {
        setCopiedClipLinkId(item.id);
        setFeedback({ tone: 'info', text: t('meetings.detail.highlights.clipLinkCopiedSuccess') });
        if (copiedTimerRef.current !== null) {
          clearTimeout(copiedTimerRef.current);
          copiedTimerRef.current = null;
        }
        copiedTimerRef.current = setTimeout(() => {
          if (copySeqRef.current !== seq) return;
          copiedTimerRef.current = null;
          if (mountedRef.current && scopeRef.current === activeScope) {
            setCopiedClipLinkId((prev) => (prev === item.id ? null : prev));
          }
        }, 2000);
      } else if (result === 'shared') {
        setFeedback({ tone: 'info', text: t('meetings.detail.highlights.clipLinkSharedSuccess') });
      } else if (result === 'dismissed') {
        setFeedback(null);
      } else {
        setFeedback({ tone: 'danger', text: t('meetings.detail.transcript.quoteCopyFailed') });
      }
    } finally {
      if (copySeqRef.current === seq && scopeRef.current === activeScope) {
        copyingRef.current = false;
        if (mountedRef.current) {
          setCopyingId(null);
          setCopyingKind(null);
        }
      }
    }
  }

  async function handleExecuteRemove(
    item: MeetingHighlight,
    expectedScope?: string,
    expectedEpoch?: number,
  ) {
    if (
      !mountedRef.current ||
      actingRef.current ||
      copyingRef.current ||
      isReadOnly ||
      !canView ||
      !hasLiveDetail ||
      !hasTranscript
    ) {
      return;
    }
    if (!canRemoveMeetingHighlight({ role, isRecorder, mine: item.mine, isReadOnly })) return;
    const startEpoch = expectedEpoch ?? meetingsCache.epoch();
    const activeScope = expectedScope ?? currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const reqSeq = ++removeSeqRef.current;
    actingRef.current = true;
    setRemovingId(item.id);
    setFeedback(null);

    try {
      const outcome = await removeMeetingHighlight(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (removeSeqRef.current === reqSeq && isSameTenantEpoch(activeScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          highlightId: item.id,
          role,
          isRecorder,
          mine: item.mine,
        },
      );

      if (removeSeqRef.current !== reqSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'highlight-not-found') {
          qc.setQueryData<MeetingHighlights>(highlightsQueryKey, (prev) =>
            prev
              ? {
                  ...prev,
                  highlights: prev.highlights.filter((h) => h.id !== item.id),
                }
              : prev,
          );
          await qc
            .invalidateQueries({ queryKey: highlightsQueryKey, exact: true })
            .catch(() => undefined);
        }
        if (removeSeqRef.current !== reqSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
          return;
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeHighlightsCache();
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          purgeHighlightsCache();
          onMeetingNotFoundRef.current();
          return;
        }
        setFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      qc.setQueryData<MeetingHighlights>(highlightsQueryKey, (prev) =>
        prev
          ? {
              ...prev,
              highlights: prev.highlights.filter((h) => h.id !== item.id),
            }
          : prev,
      );
      await qc
        .invalidateQueries({ queryKey: highlightsQueryKey, exact: true })
        .catch(() => undefined);
      if (removeSeqRef.current !== reqSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }
      setFeedback({ tone: 'info', text: t('meetings.detail.highlights.removedSuccess') });
    } finally {
      if (removeSeqRef.current === reqSeq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setRemovingId(null);
        }
      }
    }
  }

  function handleRetryLoad() {
    if (
      !mountedRef.current ||
      retryingRef.current ||
      highlightsQuery.isFetching ||
      actingRef.current ||
      copyingRef.current ||
      alertOpenRef.current ||
      isReadOnly ||
      !canView ||
      !hasLiveDetail ||
      !hasTranscript
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const seq = ++retrySeqRef.current;
    retryingRef.current = true;
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(highlightsQuery.refetch());
    } catch {
      if (retrySeqRef.current === seq && scopeRef.current === activeScope) {
        retryingRef.current = false;
      }
      return;
    }
    void pending
      .catch(() => undefined)
      .finally(() => {
        if (retrySeqRef.current === seq && scopeRef.current === activeScope) {
          retryingRef.current = false;
        }
      });
  }

  useEffect(() => {
    latestRef.current = {
      role,
      isRecorder,
      isReadOnly,
      canView,
      hasLiveDetail,
      hasTranscript,
      isSameTenantEpoch,
      handleExecuteRemove,
    };
  });

  function handleConfirmRemove(item: MeetingHighlight) {
    const current = latestRef.current;
    if (
      !mountedRef.current ||
      !current ||
      actingRef.current ||
      copyingRef.current ||
      alertOpenRef.current ||
      current.isReadOnly ||
      !current.canView ||
      !current.hasLiveDetail ||
      !current.hasTranscript
    ) {
      return;
    }
    if (
      !canRemoveMeetingHighlight({
        role: current.role,
        isRecorder: current.isRecorder,
        mine: item.mine,
        isReadOnly: current.isReadOnly,
      })
    ) {
      return;
    }
    const targetScope = currentScope;
    const startEpoch = meetingsCache.epoch();
    if (!current.isSameTenantEpoch(targetScope, startEpoch)) {
      return;
    }
    const timeLabel = formatHighlightRangeLabel(item);
    const sanitizedMarkedBy = sanitizeHighlightDisplayText(item.markedBy, HIGHLIGHT_MARKED_BY_MAX);
    const who = item.mine
      ? t('meetings.detail.highlights.you')
      : sanitizedMarkedBy || t('meetings.detail.highlights.aMember');
    const alertSeq = ++alertSeqRef.current;
    alertOpenRef.current = true;
    let handled = false;
    const releaseAlertGuard = () => {
      if (alertSeqRef.current === alertSeq) {
        alertOpenRef.current = false;
      }
    };

    try {
      Alert.alert(
        t('meetings.detail.highlights.removeConfirmTitle'),
        item.mine
          ? t('meetings.detail.highlights.removeConfirmBody', { time: timeLabel })
          : t('meetings.detail.highlights.removeConfirmOtherBody', { time: timeLabel, who }),
        [
          {
            text: t('meetings.detail.highlights.removeCancel'),
            style: 'cancel',
            onPress: () => {
              handled = true;
              releaseAlertGuard();
            },
          },
          {
            text: t('meetings.detail.highlights.removeConfirmAction'),
            style: 'destructive',
            onPress: () => {
              if (handled) return;
              handled = true;
              const stillCurrentAlert = alertSeqRef.current === alertSeq;
              releaseAlertGuard();
              const latest = latestRef.current;
              if (
                !stillCurrentAlert ||
                !latest ||
                latest.isReadOnly ||
                !latest.canView ||
                !latest.hasLiveDetail ||
                !latest.hasTranscript ||
                !canRemoveMeetingHighlight({
                  role: latest.role,
                  isRecorder: latest.isRecorder,
                  mine: item.mine,
                  isReadOnly: latest.isReadOnly,
                }) ||
                !latest.isSameTenantEpoch(targetScope, startEpoch)
              ) {
                return;
              }
              void latest.handleExecuteRemove(item, targetScope, startEpoch);
            },
          },
        ],
        {
          cancelable: true,
          onDismiss: () => {
            handled = true;
            releaseAlertGuard();
          },
        },
      );
    } catch {
      releaseAlertGuard();
    }
  }

  if (!canView || isReadOnly || !hasLiveDetail || !hasTranscript || !hasValidBoundSession) {
    return null;
  }

  const isStaleError =
    highlightsQuery.isError && isStaleSessionHighlightError(highlightsQuery.error);
  const errorReason =
    highlightsQuery.isError && !isStaleError ? (highlightsQuery.error.reason ?? null) : null;
  if (
    isStaleError ||
    errorReason === 'module-disabled' ||
    errorReason === 'auth' ||
    errorReason === 'not-found'
  ) {
    return null;
  }

  if (highlightsQuery.isPending) {
    return null;
  }

  if (!highlightsQuery.isError && highlights.length === 0) {
    return null;
  }

  const loadRetryAfter =
    errorReason === 'rate-limited'
      ? safeRetryAfterSeconds(highlightsQuery.error?.retryAfterSeconds)
      : null;

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.row}>
        <SectionHeading>{t('meetings.detail.highlights.heading')}</SectionHeading>
        {highlights.length > 0 ? (
          <Badge
            label={t('meetings.detail.highlights.countBadge', { count: String(highlights.length) })}
            tone="info"
          />
        ) : null}
      </View>

      {highlightsQuery.isError ? (
        <View style={{ gap: 8 }}>
          <View accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Banner tone="danger">
              <Body tone="danger">
                {loadRetryAfter !== null
                  ? t('meetings.detail.error.rateLimitedWait', {
                      seconds: String(loadRetryAfter),
                    })
                  : errorReason === 'rate-limited' || errorReason === 'kernel-step-up'
                    ? t(safeMeetingErrorKey(errorReason))
                    : t('meetings.detail.highlights.loadError')}
              </Body>
            </Banner>
          </View>
          <SecondaryButton
            label={t('meetings.prep.retry')}
            busy={highlightsQuery.isFetching}
            disabled={highlightsQuery.isFetching || removingId !== null || copyingId !== null}
            onPress={handleRetryLoad}
          />
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          <Body tone="muted">{t('meetings.detail.highlights.desc')}</Body>

          {ownCount >= HIGHLIGHTS_PER_MEMBER_MAX ? (
            <View accessibilityLiveRegion="polite">
              <Banner tone="warn">
                <Body tone="warning">
                  {t('meetings.detail.highlights.limitBanner', {
                    max: String(HIGHLIGHTS_PER_MEMBER_MAX),
                  })}
                </Body>
              </Banner>
            </View>
          ) : null}

          {feedback ? (
            <View
              accessibilityRole={feedback.tone === 'danger' ? 'alert' : undefined}
              accessibilityLiveRegion="polite"
            >
              <Banner tone={feedback.tone}>
                <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedback.text}</Body>
              </Banner>
            </View>
          ) : null}

          <View style={{ gap: 8 }}>
            {highlights.map((item) => {
              const lines = linesOf(item, safeSegments);
              const shown = lines.slice(0, HIGHLIGHT_PREVIEW_LINES_MAX);
              const timeLabel = formatHighlightRangeLabel(item);
              const sanitizedMarkedBy = sanitizeHighlightDisplayText(
                item.markedBy,
                HIGHLIGHT_MARKED_BY_MAX,
              );
              const who = item.mine
                ? t('meetings.detail.highlights.you')
                : sanitizedMarkedBy || t('meetings.detail.highlights.aMember');
              const canRemove = canRemoveMeetingHighlight({
                role,
                isRecorder,
                mine: item.mine,
                isReadOnly,
              });
              const isRemoving = removingId === item.id;
              const isCopying = copyingId === item.id;
              const isCopied = copiedId === item.id;
              const isClipLinkCopied = copiedClipLinkId === item.id;
              const clipRange = resolveMobileHighlightClipRange({
                highlight: item,
                segments: safeSegments,
                durationSeconds,
              });
              const clipRangeLabel = formatMobileClipRangeLabel(clipRange);
              const clipUrl = buildMobileClipDeepLinkUrl({
                serverUrl,
                orgSlug,
                meetingId,
                startSeconds: clipRange.startSeconds,
                endSeconds: clipRange.endSeconds,
                highlightId: item.id,
                segmentId: lines[0]?.id ?? null,
                policy: serverPolicy,
              });
              const showPlayClip = canPlayAudio && typeof onPlayClip === 'function';
              const showClipLink = clipUrl !== null;
              const isActiveClip = Boolean(
                activeClipHighlightId && activeClipHighlightId === item.id,
              );

              return (
                <View
                  key={item.id}
                  style={[
                    styles.card,
                    {
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      padding: 12,
                      gap: 8,
                    },
                  ]}
                >
                  <View style={[styles.actionsRow, { alignItems: 'center' }]}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t('meetings.detail.highlights.jumpA11y', {
                        time: timeLabel,
                      })}
                      onPress={() => {
                        if (
                          !mountedRef.current ||
                          !isSameTenantEpoch(currentScope, meetingsCache.epoch())
                        ) {
                          return;
                        }
                        onJumpToHighlight(clampHighlightSeekSeconds(item.startSeconds));
                      }}
                      style={{
                        minHeight: 44,
                        minWidth: 44,
                        paddingHorizontal: 10,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: palette.primary,
                        backgroundColor: palette.badgeBg,
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 13,
                          fontWeight: '700',
                          fontVariant: ['tabular-nums'],
                          color: palette.badgeText,
                        }}
                      >
                        {timeLabel}
                      </Text>
                    </Pressable>
                    <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>
                      {t('meetings.detail.highlights.markedBy', { who })}
                    </Text>
                  </View>

                  {shown.length === 0 ? (
                    <Body tone="muted">{t('meetings.detail.highlights.noLines')}</Body>
                  ) : (
                    <View style={{ gap: 4 }}>
                      {shown.map((line) => {
                        const speaker = sanitizeHighlightDisplayText(
                          line.speakerLabel,
                          HIGHLIGHT_SPEAKER_LABEL_MAX,
                        );
                        const lineText = sanitizeHighlightDisplayText(
                          line.text,
                          HIGHLIGHT_LINE_TEXT_MAX,
                        );
                        return (
                          <Text key={line.id} style={[styles.body, { color: palette.text }]}>
                            {speaker !== '' ? (
                              <Text style={{ fontWeight: '700' }}>{`${speaker}: `}</Text>
                            ) : null}
                            {lineText}
                          </Text>
                        );
                      })}
                      {lines.length > shown.length ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('meetings.detail.highlights.moreLines', {
                            count: String(lines.length - shown.length),
                          })}
                        </Text>
                      ) : null}
                    </View>
                  )}

                  {lines.length > 0 || canRemove || showPlayClip || showClipLink ? (
                    <View style={styles.actionsRow}>
                      {showPlayClip ? (
                        <SecondaryButton
                          label={
                            isActiveClip
                              ? t('meetings.detail.highlights.playingClip')
                              : t('meetings.detail.highlights.playClip')
                          }
                          accessibilityLabel={t('meetings.detail.highlights.playClipA11y', {
                            time: clipRangeLabel,
                          })}
                          disabled={copyingId !== null || removingId !== null}
                          onPress={() => {
                            if (
                              !mountedRef.current ||
                              !isSameTenantEpoch(currentScope, meetingsCache.epoch())
                            ) {
                              return;
                            }
                            onPlayClip?.(clipRange);
                          }}
                        />
                      ) : null}
                      {showClipLink ? (
                        <SecondaryButton
                          label={
                            isClipLinkCopied
                              ? t('meetings.detail.highlights.clipLinkCopied')
                              : t('meetings.detail.highlights.copyClipLink')
                          }
                          accessibilityLabel={t('meetings.detail.highlights.copyClipLinkA11y', {
                            time: clipRangeLabel,
                          })}
                          busy={isCopying && copyingKind === 'clip-link'}
                          disabled={copyingId !== null || removingId !== null}
                          onPress={() => void handleCopyClipLink(item, clipRange, lines[0]?.id ?? null)}
                        />
                      ) : null}
                      {lines.length > 0 ? (
                        <SecondaryButton
                          label={
                            isCopied
                              ? t('meetings.detail.highlights.copied')
                              : t('meetings.detail.highlights.copy')
                          }
                          accessibilityLabel={t('meetings.detail.highlights.copyA11y', {
                            time: timeLabel,
                          })}
                          busy={isCopying && copyingKind === 'lines'}
                          disabled={copyingId !== null || removingId !== null}
                          onPress={() => void handleCopyHighlight(item, lines)}
                        />
                      ) : null}
                      {canRemove ? (
                        <SecondaryButton
                          label={
                            isRemoving
                              ? t('meetings.detail.highlights.removing')
                              : t('meetings.detail.highlights.remove')
                          }
                          accessibilityLabel={t('meetings.detail.highlights.removeA11y', {
                            time: timeLabel,
                          })}
                          busy={isRemoving}
                          disabled={removingId !== null || copyingId !== null}
                          onPress={() => handleConfirmRemove(item)}
                        />
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        </View>
      )}
    </View>
  );
}
