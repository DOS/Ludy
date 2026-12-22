// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic pre-publish PII redaction review modal (issue #9695, Refs #4889, Slice 3p):
// lazily fetches `meetings.transcript.redactCandidates` ONLY when explicitly opened by the recorder,
// groups candidates by surface with individual and group selection toggles, requires Alert.alert
// confirmation + `confirmed: true` for irreversible `meetings.transcript.redact`, and immediately
// evicts offline `meetingsCache` + invalidates affected React Query caches on success.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  DangerButton,
  LinkButton,
  SecondaryButton,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadMeetingRedactionCandidates,
  redactMeetingDraft,
  type MeetingActionFailureReason,
} from './actions.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  buildPreparedRedactionGroups,
  clearRevokedMeetingsQueries,
  defaultRedactionSelectedKeys,
  invalidateMeetingQueriesAfterRedaction,
  isRedactionReloadableReason,
  REDACTION_CANDIDATES_MAX,
  REDACTION_SELECTIONS_MAX,
  redactionCandidateKey,
  redactionCandidateToken,
  redactionKindLabelKey,
  redactionSurfaceLabelKey,
  safeMeetingErrorKey,
  syncRedactionSelectedKeys,
  toggleRedactionCandidateKey,
  toggleRedactionSurfaceGroup,
  type MeetingRedactionCandidate,
  type MeetingRedactionCandidates,
  type MeetingRedactionSurface,
  type MeetingRedactionSurfaceSources,
  type MeetingTranscriptRedacted,
} from './model.ts';

const EMPTY_CANDIDATES: readonly MeetingRedactionCandidate[] = [];
// Audited sensitive read: avoid focus refetches and keep a long staleTime while the modal stays open.
const REDACT_CANDIDATES_STALE_MS = 5 * 60_000;
const REDACTION_RETRY_AFTER_MAX_SECONDS = 86_400;

interface QueryReasonError extends Error {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  isStaleSession?: true;
  scope?: string;
  epoch?: number;
}

function createStaleSessionError(): QueryReasonError {
  return Object.assign(new Error('stale-session'), {
    isStaleSession: true as const,
  });
}

function isStaleSessionError(err: QueryReasonError | null | undefined): boolean {
  return Boolean(err && err.isStaleSession === true);
}

export interface MeetingRedactionModalProps {
  visible: boolean;
  meetingId: string;
  canRedact: boolean;
  hasPublishedOnly: boolean;
  sources: MeetingRedactionSurfaceSources;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  isReadOnly: boolean;
  onClose: () => void;
  onRedacted: (result: MeetingTranscriptRedacted) => Promise<void> | void;
  onReloadDraftSources: () => Promise<void> | void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

function formatRedactionOutcomeError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  if (
    outcome.reason === 'rate-limited' &&
    typeof outcome.retryAfterSeconds === 'number' &&
    Number.isFinite(outcome.retryAfterSeconds) &&
    outcome.retryAfterSeconds > 0
  ) {
    const seconds = Math.min(
      REDACTION_RETRY_AFTER_MAX_SECONDS,
      Math.ceil(outcome.retryAfterSeconds),
    );
    return t('meetings.detail.error.rateLimitedWait', {
      seconds: String(seconds),
    });
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

function sanitizeExcerptEdge(raw: string, edge: 'before' | 'after'): string {
  const cleaned = sanitizeHermesDisplayLine(raw);
  if (!cleaned) return '';
  if (edge === 'before') {
    return sanitizeHermesDisplayLine(`${raw}0`).endsWith(' 0') ? `${cleaned} ` : cleaned;
  }
  return sanitizeHermesDisplayLine(`0${raw}`).startsWith('0 ') ? ` ${cleaned}` : cleaned;
}

export function MeetingRedactionModal(props: MeetingRedactionModalProps) {
  const {
    visible,
    meetingId,
    canRedact,
    hasPublishedOnly,
    sources,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    isReadOnly,
    onClose,
    onRedacted,
    onReloadDraftSources,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  const [selection, setSelection] = useState<{
    selected: Set<string>;
    tokens: Map<string, string>;
  }>(() => ({
    selected: new Set(),
    tokens: new Map(),
  }));
  const [submitting, setSubmitting] = useState(false);
  const [rescanning, setRescanning] = useState(false);
  const [submitError, setSubmitError] = useState<{
    reason: MeetingActionFailureReason;
    text: string;
  } | null>(null);

  const liveSession = session.state();
  const liveBoundUserId = session.boundUserId();
  const isOpen =
    visible &&
    canRedact &&
    role !== 'viewer' &&
    isRecorder &&
    !isReadOnly &&
    userId !== null &&
    userId.trim() !== '' &&
    liveSession.status === 'active' &&
    !liveSession.readOnly &&
    liveSession.serverUrl === serverUrl &&
    liveSession.orgSlug === orgSlug &&
    liveBoundUserId !== null &&
    liveBoundUserId === userId;

  const redactCandidatesQueryKey = useMemo(
    () =>
      ['meetings', 'redact-candidates', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const rescanningRef = useRef(false);
  const rescanSeqRef = useRef(0);
  const confirmAlertOpenRef = useRef(false);
  const confirmAlertTokenRef = useRef(0);
  const requestSeqRef = useRef(0);
  const wasOpenRef = useRef(false);
  const lastCandidatesStampRef = useRef<string | null>(null);
  const isOpenRef = useRef(isOpen);
  const scopeRef = useRef(currentScope);
  const onCloseRef = useRef(onClose);
  const onRedactedRef = useRef(onRedacted);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      rescanningRef.current = false;
      rescanSeqRef.current += 1;
      confirmAlertTokenRef.current += 1;
      confirmAlertOpenRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    isOpenRef.current = isOpen;
  }, [isOpen]);

  useEffect(() => {
    scopeRef.current = currentScope;
  }, [currentScope]);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    onRedactedRef.current = onRedacted;
  }, [onRedacted]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    actingRef.current = false;
    rescanningRef.current = false;
    rescanSeqRef.current += 1;
    confirmAlertTokenRef.current += 1;
    confirmAlertOpenRef.current = false;
    requestSeqRef.current += 1;
    wasOpenRef.current = false;
    lastCandidatesStampRef.current = null;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    setSelection({ selected: new Set(), tokens: new Map() });
    setSubmitting(false);
    setRescanning(false);
    setSubmitError(null);
  }, [currentScope]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const stillValid =
        !epochChanged &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        bound !== null &&
        userId !== null &&
        userId.trim() !== '' &&
        bound === userId;
      if (!stillValid) {
        actingRef.current = false;
        rescanningRef.current = false;
        rescanSeqRef.current += 1;
        confirmAlertTokenRef.current += 1;
        confirmAlertOpenRef.current = false;
        requestSeqRef.current += 1;
        wasOpenRef.current = false;
        lastCandidatesStampRef.current = null;
        void qc.cancelQueries({ queryKey: redactCandidatesQueryKey, exact: true });
        qc.removeQueries({ queryKey: redactCandidatesQueryKey, exact: true });
        if (mountedRef.current) {
          setSelection({ selected: new Set(), tokens: new Map() });
          setSubmitting(false);
          setRescanning(false);
          setSubmitError(null);
          onCloseRef.current();
        }
      }
    });
  }, [serverUrl, orgSlug, userId, qc, redactCandidatesQueryKey]);

  const isSameReadableTenantSessionEpoch = useCallback(
    (startEpoch: number): boolean => {
      const cur = session.state();
      const bound = session.boundUserId();
      return (
        meetingsCache.epoch() === startEpoch &&
        cur.status === 'active' &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        bound !== null &&
        userId !== null &&
        userId.trim() !== '' &&
        bound === userId
      );
    },
    [serverUrl, orgSlug, userId],
  );

  const isSameTenantSessionEpoch = useCallback(
    (startEpoch: number): boolean => {
      const cur = session.state();
      return (
        cur.status === 'active' &&
        !cur.readOnly &&
        isSameReadableTenantSessionEpoch(startEpoch)
      );
    },
    [isSameReadableTenantSessionEpoch],
  );

  const isSameTenantEpoch = useCallback(
    (activeScope: string, startEpoch: number): boolean =>
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch),
    [isSameTenantSessionEpoch],
  );

  // CRITICAL: audited read. Enabled ONLY when the recorder explicitly opens this modal.
  const candidatesQuery = useQuery<MeetingRedactionCandidates, QueryReasonError>({
    queryKey: redactCandidatesQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const scopeAtStart = currentScope;
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw createStaleSessionError();
      }
      const outcome = await loadMeetingRedactionCandidates(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              !signal.aborted &&
              scopeRef.current === scopeAtStart &&
              isSameTenantSessionEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          role,
          isRecorder,
          hasPublishedOnly,
        },
      );

      if (
        signal.aborted ||
        !mountedRef.current ||
        !isOpenRef.current ||
        scopeRef.current !== scopeAtStart ||
        !isSameTenantSessionEpoch(startEpoch)
      ) {
        throw createStaleSessionError();
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          scope: scopeAtStart,
          epoch: startEpoch,
        });
      }

      return outcome.value;
    },
    enabled: isOpen,
    staleTime: REDACT_CANDIDATES_STALE_MS,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });

  const refetchCandidates = candidatesQuery.refetch;

  useEffect(() => {
    const err = candidatesQuery.error;
    if (!err || isStaleSessionError(err)) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      return;
    }
    const errMatchesScope =
      (err.scope === undefined || err.scope === scopeRef.current) &&
      (err.epoch === undefined || isSameReadableTenantSessionEpoch(err.epoch));
    if (!errMatchesScope) {
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (err !== revokedErrRef.current) {
        revokedErrRef.current = err;
        qc.removeQueries({ queryKey: redactCandidatesQueryKey, exact: true });
        clearRevokedMeetingsQueries(qc, { serverUrl, orgSlug });
        onCloseRef.current();
        onScopeRevokedRef.current();
      }
    } else {
      revokedErrRef.current = null;
    }
    if (err.reason === 'not-found') {
      if (err !== notFoundErrRef.current) {
        notFoundErrRef.current = err;
        onCloseRef.current();
        onMeetingNotFoundRef.current();
      }
    } else {
      notFoundErrRef.current = null;
    }
  }, [
    candidatesQuery.error,
    isSameReadableTenantSessionEpoch,
    qc,
    redactCandidatesQueryKey,
    serverUrl,
    orgSlug,
  ]);

  const candidates = candidatesQuery.data?.candidates ?? EMPTY_CANDIDATES;
  const candidateFingerprint = useMemo(
    () => candidates.map(redactionCandidateToken).join('|'),
    [candidates],
  );

  useEffect(() => {
    if (!isOpen) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        lastCandidatesStampRef.current = null;
        confirmAlertTokenRef.current += 1;
        confirmAlertOpenRef.current = false;
        rescanningRef.current = false;
        rescanSeqRef.current += 1;
        setRescanning(false);
        setSelection({ selected: new Set(), tokens: new Map() });
        if (!actingRef.current) {
          requestSeqRef.current += 1;
        }
        // Purge raw detected PII from React Query memory as soon as the modal closes so reopening
        // always reflects edits made to any draft surface and never retains PII in memory.
        qc.removeQueries({ queryKey: redactCandidatesQueryKey, exact: true });
      }
      return;
    }
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;
    const currentCandidatesStamp = `${candidateFingerprint}@${candidatesQuery.dataUpdatedAt}`;
    if (justOpened) {
      lastCandidatesStampRef.current = currentCandidatesStamp;
      if (!actingRef.current && !rescanningRef.current) {
        requestSeqRef.current += 1;
      }
      setSubmitError(null);
      setSelection(syncRedactionSelectedKeys(candidates, new Set(), new Map()));
      return;
    }
    if (lastCandidatesStampRef.current !== currentCandidatesStamp) {
      lastCandidatesStampRef.current = currentCandidatesStamp;
      if (!actingRef.current && !rescanningRef.current) {
        requestSeqRef.current += 1;
      }
    }
    setSelection((prev) => syncRedactionSelectedKeys(candidates, prev.selected, prev.tokens));
  }, [isOpen, candidateFingerprint, candidatesQuery.dataUpdatedAt, candidates, qc, redactCandidatesQueryKey]);

  useEffect(() => {
    return () => {
      qc.removeQueries({ queryKey: redactCandidatesQueryKey, exact: true });
    };
  }, [qc, redactCandidatesQueryKey]);

  const preparedGroups = useMemo(
    () => buildPreparedRedactionGroups(candidates, sources),
    [candidates, sources],
  );

  const selectedCount = useMemo(() => {
    let count = 0;
    for (const candidate of candidates) {
      if (selection.selected.has(redactionCandidateKey(candidate))) {
        count += 1;
      }
    }
    return count;
  }, [candidates, selection.selected]);

  const handleToggleCandidate = useCallback((key: string, checked: boolean) => {
    if (actingRef.current) return;
    if (!rescanningRef.current) {
      requestSeqRef.current += 1;
    }
    setSelection((prev) => ({
      selected: toggleRedactionCandidateKey(prev.selected, key, checked),
      tokens: prev.tokens,
    }));
    setSubmitError(null);
  }, []);

  const handleToggleGroup = useCallback(
    (surface: MeetingRedactionSurface, selectGroup: boolean) => {
      if (actingRef.current) return;
      if (!rescanningRef.current) {
        requestSeqRef.current += 1;
      }
      setSelection((prev) => ({
        selected: toggleRedactionSurfaceGroup(candidates, prev.selected, surface, selectGroup),
        tokens: prev.tokens,
      }));
      setSubmitError(null);
    },
    [candidates],
  );

  const handleSelectAll = useCallback(() => {
    if (actingRef.current) return;
    if (!rescanningRef.current) {
      requestSeqRef.current += 1;
    }
    setSelection((prev) => ({
      selected: defaultRedactionSelectedKeys(candidates),
      tokens: prev.tokens,
    }));
    setSubmitError(null);
  }, [candidates]);

  const handleClearAll = useCallback(() => {
    if (actingRef.current) return;
    if (!rescanningRef.current) {
      requestSeqRef.current += 1;
    }
    setSelection((prev) => ({
      selected: new Set(),
      tokens: prev.tokens,
    }));
    setSubmitError(null);
  }, []);

  const handleRescan = useCallback(
    async (resetSelection: boolean) => {
      if (
        submitting ||
        actingRef.current ||
        rescanningRef.current ||
        candidatesQuery.isFetching ||
        !isOpenRef.current
      ) {
        return;
      }
      const activeScope = scopeRef.current;
      const startEpoch = meetingsCache.epoch();
      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }
      const seq = ++requestSeqRef.current;
      const rescanSeq = ++rescanSeqRef.current;
      confirmAlertTokenRef.current += 1;
      confirmAlertOpenRef.current = false;
      rescanningRef.current = true;
      setRescanning(true);
      setSubmitError(null);
      if (resetSelection) {
        setSelection({ selected: new Set(), tokens: new Map() });
      }
      try {
        try {
          await onReloadDraftSources();
        } catch {
          // Ignore draft source reload errors so candidate rescan can still recover cleanly.
        }
        if (
          !mountedRef.current ||
          !isOpenRef.current ||
          scopeRef.current !== activeScope ||
          requestSeqRef.current !== seq ||
          rescanSeqRef.current !== rescanSeq ||
          !isSameTenantEpoch(activeScope, startEpoch)
        ) {
          return;
        }
        try {
          await refetchCandidates();
        } catch {
          // Query error state surfaces candidate fetch failures without unhandled rejections.
        }
      } finally {
        if (scopeRef.current === activeScope && rescanSeqRef.current === rescanSeq) {
          rescanningRef.current = false;
          if (mountedRef.current) {
            setRescanning(false);
          }
        }
      }
    },
    [
      submitting,
      candidatesQuery.isFetching,
      isSameTenantEpoch,
      onReloadDraftSources,
      refetchCandidates,
    ],
  );

  function handleRequestClose() {
    if (actingRef.current || submitting) return;
    confirmAlertTokenRef.current += 1;
    confirmAlertOpenRef.current = false;
    rescanningRef.current = false;
    rescanSeqRef.current += 1;
    requestSeqRef.current += 1;
    setRescanning(false);
    setSubmitError(null);
    onCloseRef.current();
  }

  async function executeRedaction(
    snapshotCandidates: readonly MeetingRedactionCandidate[],
    snapshotSelectedKeys: ReadonlySet<string>,
    activeScope: string,
    startEpoch: number,
  ) {
    if (
      !isSameTenantEpoch(activeScope, startEpoch) ||
      actingRef.current ||
      !canRedact ||
      role === 'viewer' ||
      !isRecorder ||
      isReadOnly
    ) {
      return;
    }

    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);

    try {
      const outcome = await redactMeetingDraft(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (isSameTenantEpoch(activeScope, startEpoch) && requestSeqRef.current === seq) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          confirmed: true,
          candidates: snapshotCandidates,
          selectedKeys: snapshotSelectedKeys,
          role,
          isRecorder,
          hasPublishedOnly,
        },
      );

      if (!outcome.ok) {
        if (!isSameTenantEpoch(activeScope, startEpoch) || requestSeqRef.current !== seq) {
          return;
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          qc.removeQueries({ queryKey: redactCandidatesQueryKey, exact: true });
          clearRevokedMeetingsQueries(qc, { serverUrl, orgSlug });
          onCloseRef.current();
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          onCloseRef.current();
          onMeetingNotFoundRef.current();
          return;
        }
        setSubmitError({
          reason: outcome.reason,
          text: formatRedactionOutcomeError(outcome),
        });
        return;
      }

      // CRITICAL: purge pre-redaction offline snapshot and cached PII even if unmounted or flipped offline mid-mutation.
      if (isSameReadableTenantSessionEpoch(startEpoch)) {
        await Promise.resolve()
          .then(() =>
            meetingsCache.evictMeeting({
              serverUrl,
              orgSlug,
              userId,
              meetingId,
              expectedEpoch: startEpoch,
            }),
          )
          .catch(() => undefined);
        if (isSameReadableTenantSessionEpoch(startEpoch)) {
          const curSession = session.state();
          const flippedOffline = curSession.status === 'active' && curSession.readOnly === true;
          await Promise.resolve()
            .then(() =>
              invalidateMeetingQueriesAfterRedaction(qc, {
                serverUrl,
                orgSlug,
                userId,
                meetingId,
                removeCachedMeetingData: flippedOffline,
              }),
            )
            .catch(() => {
              try {
                qc.removeQueries({ queryKey: redactCandidatesQueryKey, exact: true });
              } catch {
                // Best-effort purge of raw PII candidates even if full invalidation failed.
              }
            });
        }
        if (
          mountedRef.current &&
          scopeRef.current === activeScope &&
          isSameReadableTenantSessionEpoch(startEpoch)
        ) {
          await Promise.resolve()
            .then(() => onRedactedRef.current(outcome.value))
            .catch(() => undefined);
        }
      }

      if (
        mountedRef.current &&
        scopeRef.current === activeScope &&
        isSameReadableTenantSessionEpoch(startEpoch) &&
        requestSeqRef.current === seq
      ) {
        setSubmitError(null);
        setSelection({ selected: new Set(), tokens: new Map() });
        onCloseRef.current();
      }
    } catch {
      if (isSameTenantEpoch(activeScope, startEpoch) && requestSeqRef.current === seq) {
        setSubmitError({
          reason: 'refused',
          text: t('meetings.detail.error.refused'),
        });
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

  function handleConfirmPress() {
    if (
      submitting ||
      actingRef.current ||
      rescanningRef.current ||
      candidatesQuery.isFetching ||
      confirmAlertOpenRef.current ||
      selectedCount === 0 ||
      !isOpen
    ) {
      return;
    }
    const snapshotCandidates = candidates;
    const snapshotSelected = new Set(selection.selected);
    const activeScope = currentScope;
    const startEpoch = meetingsCache.epoch();
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const confirmSeq = requestSeqRef.current;
    const alertToken = ++confirmAlertTokenRef.current;
    confirmAlertOpenRef.current = true;

    const releaseAlertLock = () => {
      if (confirmAlertTokenRef.current === alertToken) {
        confirmAlertOpenRef.current = false;
      }
    };

    try {
      Alert.alert(
        t('meetings.detail.redaction.confirmAlertTitle', { count: String(selectedCount) }),
        t('meetings.detail.redaction.confirmAlertBody'),
        [
          {
            text: t('meetings.detail.redaction.confirmAlertCancel'),
            style: 'cancel',
            onPress: releaseAlertLock,
          },
          {
            text: t('meetings.detail.redaction.confirmAlertAction'),
            style: 'destructive',
            onPress: () => {
              releaseAlertLock();
              if (
                !mountedRef.current ||
                !isOpenRef.current ||
                scopeRef.current !== activeScope ||
                requestSeqRef.current !== confirmSeq ||
                !isSameTenantEpoch(activeScope, startEpoch)
              ) {
                return;
              }
              void executeRedaction(snapshotCandidates, snapshotSelected, activeScope, startEpoch);
            },
          },
        ],
        {
          cancelable: true,
          onDismiss: releaseAlertLock,
        },
      );
    } catch {
      releaseAlertLock();
    }
  }

  const queryError = candidatesQuery.error;
  const scopedQueryError =
    queryError &&
    !isStaleSessionError(queryError) &&
    (queryError.scope === undefined || queryError.scope === currentScope) &&
    (queryError.epoch === undefined || isSameReadableTenantSessionEpoch(queryError.epoch))
      ? queryError
      : null;
  const queryErrorText = !scopedQueryError
    ? null
    : scopedQueryError.reason
      ? formatRedactionOutcomeError({
          reason: scopedQueryError.reason,
          retryAfterSeconds: scopedQueryError.retryAfterSeconds ?? null,
        })
      : t('meetings.detail.error.refused');
  const activeErrorText = submitError?.text ?? queryErrorText;
  const showReloadAction =
    Boolean(queryErrorText) || isRedactionReloadableReason(submitError?.reason);
  const isRescanBusy = rescanning || candidatesQuery.isFetching;

  return (
    <Modal animationType="slide" visible={isOpen} onRequestClose={handleRequestClose}>
      <View
        style={[
          styles.scrollContainer,
          { backgroundColor: palette.background, paddingTop: 20 },
        ]}
      >
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <View style={styles.row}>
            <Title>{t('meetings.detail.redaction.modalTitle')}</Title>
            <LinkButton
              label={t('meetings.detail.redaction.close')}
              disabled={submitting}
              onPress={handleRequestClose}
            />
          </View>

          <Body tone="muted">{t('meetings.detail.redaction.modalDesc')}</Body>

          <Banner tone="warn">
            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.warning, fontWeight: '700' }]}>
                {t('meetings.detail.redaction.disclosuresTitle')}
              </Text>
              <Body tone="warning">{`- ${t('meetings.detail.redaction.disclosureNoUndo')}`}</Body>
              <Body tone="warning">{`- ${t('meetings.detail.redaction.disclosureDropsCopies')}`}</Body>
              <Body tone="warning">{`- ${t('meetings.detail.redaction.disclosureDropsNotes')}`}</Body>
              <Body tone="warning">{`- ${t('meetings.detail.redaction.disclosureMedia')}`}</Body>
              <Body tone="warning">{`- ${t('meetings.detail.redaction.disclosureCodeOnly')}`}</Body>
              <Body tone="warning">{`- ${t('meetings.detail.redaction.disclosureNotScanned')}`}</Body>
            </View>
          </Banner>

          {candidatesQuery.data?.titleEditable === false ? (
            <Banner tone="info">
              <Body tone="muted">{t('meetings.detail.redaction.titleLockedNotice')}</Body>
            </Banner>
          ) : null}

          {candidatesQuery.data?.truncated ? (
            <Banner tone="warn">
              <Body tone="warning">
                {t('meetings.detail.redaction.truncatedNotice', {
                  max: String(REDACTION_CANDIDATES_MAX),
                })}
              </Body>
            </Banner>
          ) : null}

          {candidates.length > REDACTION_SELECTIONS_MAX ? (
            <Banner tone="warn">
              <Body tone="warning">
                {t('meetings.detail.redaction.batchCapNotice', {
                  max: String(REDACTION_SELECTIONS_MAX),
                })}
              </Body>
            </Banner>
          ) : null}

          <View style={{ gap: 8 }}>
            <Text
              accessibilityLiveRegion="polite"
              style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}
            >
              {t('meetings.detail.redaction.selectedCount', {
                selected: String(selectedCount),
                total: String(candidates.length),
              })}
            </Text>
            <View style={styles.actionsRow}>
              <SecondaryButton
                label={t('meetings.detail.redaction.selectAll')}
                disabled={submitting || candidates.length === 0}
                onPress={handleSelectAll}
              />
              <SecondaryButton
                label={t('meetings.detail.redaction.clearAll')}
                disabled={submitting || selectedCount === 0}
                onPress={handleClearAll}
              />
              <SecondaryButton
                label={
                  isRescanBusy
                    ? t('meetings.detail.redaction.rescanning')
                    : t('meetings.detail.redaction.rescan')
                }
                busy={isRescanBusy}
                disabled={submitting || isRescanBusy}
                onPress={() => void handleRescan(false)}
              />
            </View>
          </View>

          {candidatesQuery.isPending && !candidatesQuery.data ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 12 }}>
              <ActivityIndicator accessibilityLabel={t('meetings.detail.redaction.loading')} />
              <Body tone="muted">{t('meetings.detail.redaction.loading')}</Body>
            </View>
          ) : null}

          {!candidatesQuery.isPending &&
          !queryError &&
          candidates.length === 0 &&
          !activeErrorText ? (
            <Banner tone="info">
              <Body tone="muted">{t('meetings.detail.redaction.empty')}</Body>
            </Banner>
          ) : null}

          {preparedGroups.map((group) => {
            const surfaceLabel = t(redactionSurfaceLabelKey(group.surface));
            const groupSelectedCount = group.items.reduce(
              (acc, entry) => (selection.selected.has(entry.key) ? acc + 1 : acc),
              0,
            );
            const allGroupSelected = groupSelectedCount === group.items.length;
            const atCapWithoutGroupRoom =
              !allGroupSelected && selectedCount >= REDACTION_SELECTIONS_MAX;

            return (
              <View key={group.surface} style={{ gap: 8 }}>
                <View style={styles.row}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
                    <Text
                      accessibilityRole="header"
                      style={[styles.meta, { color: palette.text, fontWeight: '700' }]}
                    >
                      {surfaceLabel}
                    </Text>
                    <Badge label={String(group.items.length)} tone="info" />
                  </View>
                  <SecondaryButton
                    label={
                      allGroupSelected
                        ? t('meetings.detail.redaction.clearGroup')
                        : t('meetings.detail.redaction.selectGroup')
                    }
                    accessibilityLabel={
                      allGroupSelected
                        ? t('meetings.detail.redaction.clearGroupA11y', { surface: surfaceLabel })
                        : t('meetings.detail.redaction.selectGroupA11y', { surface: surfaceLabel })
                    }
                    disabled={submitting || atCapWithoutGroupRoom}
                    onPress={() => handleToggleGroup(group.surface, !allGroupSelected)}
                  />
                </View>

                {group.items.map((entry) => {
                  const { key, candidate, speaker, timeText, excerpt } = entry;
                  const checked = selection.selected.has(key);
                  const rowDisabled =
                    submitting || (!checked && selectedCount >= REDACTION_SELECTIONS_MAX);
                  const kindLabel = t(redactionKindLabelKey(candidate.kind));
                  const safeSpeaker = speaker ? sanitizeHermesDisplayLine(speaker) : '';
                  const safeTimeText = timeText ? sanitizeHermesDisplayLine(timeText) : '';
                  const safeMatchText = sanitizeHermesDisplayLine(candidate.matchText);
                  const safeMark = sanitizeHermesDisplayLine(candidate.mark);
                  const safeExcerptBefore = sanitizeExcerptEdge(excerpt.before, 'before');
                  const safeExcerptMatch = sanitizeHermesDisplayLine(excerpt.match);
                  const safeExcerptAfter = sanitizeExcerptEdge(excerpt.after, 'after');

                  return (
                    <Pressable
                      key={key}
                      accessibilityRole="checkbox"
                      accessibilityLabel={t('meetings.detail.redaction.checkboxA11y', {
                        kind: kindLabel,
                        match: safeMatchText,
                      })}
                      accessibilityState={{ checked, disabled: rowDisabled }}
                      disabled={rowDisabled}
                      onPress={() => handleToggleCandidate(key, !checked)}
                      style={[
                        styles.card,
                        {
                          flexDirection: 'row',
                          alignItems: 'flex-start',
                          gap: 12,
                          minHeight: 48,
                          padding: 12,
                          borderColor: checked ? palette.primary : palette.border,
                          backgroundColor: palette.surface,
                          opacity: rowDisabled ? 0.55 : 1,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.checkboxBox,
                          {
                            marginTop: 2,
                            borderColor: checked ? palette.primary : palette.border,
                            backgroundColor: checked ? palette.primary : palette.background,
                          },
                        ]}
                      >
                        {checked ? (
                          <Text style={{ color: palette.primaryText, fontWeight: '700' }}>✓</Text>
                        ) : null}
                      </View>
                      <View style={{ flex: 1, gap: 6 }}>
                        <View style={[styles.actionsRow, { alignItems: 'center' }]}>
                          <Badge label={kindLabel} tone="warn" />
                          {candidate.surface === 'meeting_result.decision' &&
                          candidate.decisionIndex !== null ? (
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('meetings.detail.redaction.decisionLabel', {
                                number: String(candidate.decisionIndex + 1),
                              })}
                            </Text>
                          ) : null}
                          {safeSpeaker && safeTimeText ? (
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('meetings.detail.redaction.speakerAt', {
                                speaker: safeSpeaker,
                                time: safeTimeText,
                              })}
                            </Text>
                          ) : safeSpeaker ? (
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {safeSpeaker}
                            </Text>
                          ) : safeTimeText ? (
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {safeTimeText}
                            </Text>
                          ) : null}
                        </View>
                        <Text style={[styles.body, { color: palette.text }]}>
                          {safeExcerptBefore ? (
                            <Text style={{ color: palette.muted }}>{safeExcerptBefore}</Text>
                          ) : null}
                          <Text
                            style={{
                              backgroundColor: palette.warningBg,
                              color: palette.warning,
                              fontWeight: '700',
                            }}
                          >
                            {safeExcerptMatch}
                          </Text>
                          {safeExcerptAfter ? (
                            <Text style={{ color: palette.muted }}>{safeExcerptAfter}</Text>
                          ) : null}
                        </Text>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {`${t('meetings.detail.redaction.markPrefix')} ${safeMark}`}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            );
          })}

          {activeErrorText ? (
            <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">
              <View style={{ gap: 8 }}>
                <Body tone="danger">{activeErrorText}</Body>
                {showReloadAction ? (
                  <View style={{ alignSelf: 'flex-start' }}>
                    <SecondaryButton
                      label={t('meetings.detail.redaction.reloadPrompt')}
                      busy={isRescanBusy}
                      disabled={submitting || isRescanBusy}
                      onPress={() => void handleRescan(true)}
                    />
                  </View>
                ) : null}
              </View>
            </Banner>
          ) : null}

          <View style={styles.actionsRow}>
            <DangerButton
              label={
                submitting
                  ? t('meetings.detail.redaction.submitting')
                  : t('meetings.detail.redaction.confirmButton', {
                      count: String(selectedCount),
                    })
              }
              busy={submitting}
              disabled={submitting || isRescanBusy || selectedCount === 0 || isReadOnly}
              onPress={handleConfirmPress}
            />
            <SecondaryButton
              label={t('meetings.detail.redaction.close')}
              disabled={submitting}
              onPress={handleRequestClose}
            />
          </View>
        </ScrollView>
      </View>
    </Modal>
  );
}
