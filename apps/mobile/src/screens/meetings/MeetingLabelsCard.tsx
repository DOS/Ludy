// SPDX-License-Identifier: AGPL-3.0-only
// Mobile meeting labels card: inspect plain-text labels and allow recorders to add/remove labels
// with contract-aligned validation, org quick-pick chips, and list cache sync (issue #9610, #11023, #11693, Refs #4889).

import { type InfiniteData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, Text, TextInput, View } from 'react-native';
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
import type { OrgRole } from '../conversations/model.ts';
import {
  addMeetingLabel,
  loadMeetingLabels,
  removeMeetingLabel,
  type MeetingActionFailureReason,
} from './actions.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  canManageMeetingLabels,
  canViewMeetingLabels,
  cleanMeetingLabelText,
  collectKnownOrgLabels,
  hasDuplicateMeetingLabel,
  MEETING_LABEL_LENGTH_MAX,
  MEETING_LABELS_MAX,
  meetingLabelKey,
  meetingLabelProblemKey,
  safeMeetingErrorKey,
  updateMeetingLabelsInCaches,
  validateMeetingLabel,
  type MeetingLabelItem,
  type MeetingListItem,
} from './model.ts';

export interface MeetingLabelsCardProps {
  meetingId: string;
  initialLabels?: readonly string[];
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  isReadOnly: boolean;
  isDetailPending: boolean;
  hasLiveDetail: boolean;
  onRefreshMeeting: () => Promise<boolean>;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  epoch?: number;
  scope?: string;
};

/** Most cached list meetings scanned for org quick-pick labels (#11023). */
export const MEETING_LABELS_QUICK_PICK_SCAN_MAX = 200;
/** Display labels are capped at this many code points; the contract caps stored labels lower (#11023). */
export const MEETING_LABEL_DISPLAY_CODE_POINTS_MAX = MEETING_LABEL_LENGTH_MAX * 2;

/**
 * Strict fail-closed user binding check (#11693): returns true only when both IDs are null
 * or when expectedUserId is non-null and matches boundUserId exactly. A session dropping
 * boundUserId to null while expectedUserId is concrete fails closed immediately.
 */
export function isStrictMeetingLabelsUserMatch(
  boundUserId: string | null | undefined,
  expectedUserId: string | null | undefined,
): boolean {
  const bound = boundUserId ?? null;
  const expected = expectedUserId ?? null;
  return (expected === null && bound === null) || (expected !== null && bound === expected);
}

/**
 * Fail-closed tenant user binding (#11023): a missing/blank userId or an unbound session
 * never matches, even when both sides are null.
 */
export function isBoundToMeetingUser(
  userId: string | null | undefined,
  bound: string | null | undefined,
): boolean {
  if (typeof userId !== 'string' || userId.trim().length === 0) return false;
  return isStrictMeetingLabelsUserMatch(bound, userId);
}

/**
 * Validates retry-after seconds as a finite positive number and rounds up to whole seconds,
 * returning null for missing, non-finite, zero, or negative inputs (#11693).
 */
export function clampMeetingLabelsRetryAfterSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.ceil(value);
}

/**
 * Hermes-safe display sanitizer for rendered meeting label strings (#11023, #11693):
 * strips control/format/bidi/invisible/lone-surrogate characters, NFC-normalizes,
 * collapses whitespace, trims, and caps length by code point.
 */
export function sanitizeMeetingLabelDisplay(raw: unknown): string {
  const cleaned = sanitizeHermesDisplayLine(raw);
  if (cleaned.length === 0) return '';
  const points = Array.from(cleaned);
  if (points.length <= MEETING_LABEL_DISPLAY_CODE_POINTS_MAX) return cleaned;
  return points.slice(0, MEETING_LABEL_DISPLAY_CODE_POINTS_MAX).join('').trim();
}

/** Alias exported for #11023 callers; delegates to Hermes-safe sanitizeMeetingLabelDisplay. */
export function sanitizeDisplayMeetingLabel(value: unknown): string {
  return sanitizeMeetingLabelDisplay(value);
}

/** Case-insensitive NFC dedupe of cached labels, keeping the first spelling, capped to the contract max (#11023). */
export function dedupeInitialMeetingLabels(labels: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(labels)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of labels) {
    if (out.length >= MEETING_LABELS_MAX) break;
    const label = sanitizeDisplayMeetingLabel(
      cleanMeetingLabelText(typeof raw === 'string' ? raw : ''),
    );
    if (label.length === 0) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
  }
  return out;
}

interface LatestMeetingLabelsContext {
  isReadOnly: boolean;
  canManage: boolean;
  actionsDisabled: boolean;
  hasLiveLabels: boolean;
  isSameTenantEpoch: (activeScope: string, startEpoch: number) => boolean;
  handleExecuteRemoveLabel: (
    item: MeetingLabelItem,
    activeScope: string,
    startEpoch: number,
  ) => Promise<void>;
}

export function MeetingLabelsCard(props: MeetingLabelsCardProps) {
  const {
    meetingId,
    initialLabels = [],
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    isReadOnly,
    isDetailPending,
    hasLiveDetail,
    onRefreshMeeting,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [draftText, setDraftText] = useState('');
  const [addingLabel, setAddingLabel] = useState(false);
  const [removingLabelId, setRemovingLabelId] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);
  const [, setSessionRevision] = useState(0);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const retryingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const retrySeqRef = useRef(0);
  const alertOpenRef = useRef(false);
  const alertSeqRef = useRef(0);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const staleRefetchErrRef = useRef<Error | null>(null);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const latestRef = useRef<LatestMeetingLabelsContext | null>(null);
  const hasValidUserId = typeof userId === 'string' && userId.trim().length > 0;

  const labelsQueryKey = useMemo(
    () => ['meetings', 'labels', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const canView = canViewMeetingLabels({ role });
  const canManage = canManageMeetingLabels({ isRecorder, role, isReadOnly: false });

  function purgeLabelsQueryCache() {
    if (typeof qc.removeQueries === 'function') {
      qc.removeQueries({ queryKey: labelsQueryKey, exact: true });
    }
  }

  function isLiveSessionBoundToScope(): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isBoundToMeetingUser(userId, bound)
    );
  }

  function resetTransientState() {
    requestSeqRef.current += 1;
    retrySeqRef.current += 1;
    alertSeqRef.current += 1;
    actingRef.current = false;
    retryingRef.current = false;
    alertOpenRef.current = false;
    if (!mountedRef.current) return;
    setDraftText('');
    setAddingLabel(false);
    setRemovingLabelId(null);
    setRetrying(false);
    setFeedback(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      retrySeqRef.current += 1;
      alertSeqRef.current += 1;
      actingRef.current = false;
      retryingRef.current = false;
      alertOpenRef.current = false;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    staleRefetchErrRef.current = null;
    resetTransientState();
  }, [currentScope]);

  useEffect(() => {
    if (isReadOnly || !canManage) {
      resetTransientState();
    }
  }, [isReadOnly, canManage]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    let wasValid = !isReadOnly && isLiveSessionBoundToScope();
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
        isBoundToMeetingUser(userId, bound);
      if (!stillValid) {
        purgeLabelsQueryCache();
        resetTransientState();
        if (mountedRef.current) {
          setSessionRevision((prev) => prev + 1);
        }
      } else if (!wasValid && mountedRef.current) {
        setSessionRevision((prev) => prev + 1);
      }
      wasValid = stillValid;
    });
  }, [qc, labelsQueryKey, serverUrl, orgSlug, userId, meetingId, isReadOnly]);

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    return meetingsCache.epoch() === startEpoch && isLiveSessionBoundToScope();
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  // Kernel errors are reported to the session only while this card still owns the same
  // tenant scope and epoch (and, for mutations, the same request), so a late reply from a
  // previous org/user cannot poison the new session.
  function makeFencedKernelErrorReporter(
    activeScope: string,
    startEpoch: number,
    seq: number | null,
    signal?: AbortSignal,
  ): (err: unknown) => void {
    return (err: unknown) => {
      if (signal?.aborted) return;
      if (seq !== null && requestSeqRef.current !== seq) return;
      if (!isSameTenantEpoch(activeScope, startEpoch)) return;
      void session.reportKernelError(err);
    };
  }

  function formatOutcomeError(outcome: {
    reason: MeetingActionFailureReason;
    retryAfterSeconds?: number | null | undefined;
  }): string {
    const retrySeconds =
      outcome.reason === 'rate-limited'
        ? clampMeetingLabelsRetryAfterSeconds(outcome.retryAfterSeconds)
        : null;
    if (retrySeconds !== null) {
      return t('meetings.detail.error.rateLimitedWait', {
        seconds: String(retrySeconds),
      });
    }
    return t(safeMeetingErrorKey(outcome.reason));
  }

  const curSession = session.state();
  const curBoundUserId = session.boundUserId();
  const isSessionScopeMatched =
    curSession.status === 'active' &&
    curSession.serverUrl === serverUrl &&
    curSession.orgSlug === orgSlug &&
    isBoundToMeetingUser(userId, curBoundUserId);
  const isLiveBoundSession = isSessionScopeMatched && !curSession.readOnly;

  const labelsQuery = useQuery<MeetingLabelItem[], QueryReasonError>({
    queryKey: labelsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const startScope = currentScope;
      if (!isSameTenantSessionEpoch(startEpoch)) {
        throw Object.assign(new Error('stale-session'), {
          epoch: startEpoch,
          scope: startScope,
        });
      }
      const outcome = await loadMeetingLabels(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: makeFencedKernelErrorReporter(startScope, startEpoch, null, signal),
        },
        { meetingId, role },
      );

      if (
        signal.aborted ||
        scopeRef.current !== startScope ||
        !isSameTenantSessionEpoch(startEpoch)
      ) {
        throw Object.assign(new Error('stale-session'), {
          epoch: startEpoch,
          scope: startScope,
        });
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
    enabled: canView && !isReadOnly && hasLiveDetail && hasValidUserId && isLiveBoundSession,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    if (!labelsQuery.isError) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      staleRefetchErrRef.current = null;
      return;
    }
    const err = labelsQuery.error;
    if (!err || isReadOnly) return;
    if (err.message === 'stale-session' && err.reason === undefined) {
      const stillActiveForScope =
        canView &&
        hasLiveDetail &&
        !labelsQuery.isFetching &&
        (err.scope === undefined || err.scope === currentScope) &&
        isLiveSessionBoundToScope();
      if (stillActiveForScope && err !== staleRefetchErrRef.current) {
        staleRefetchErrRef.current = err;
        void labelsQuery.refetch();
      }
      return;
    }
    const matchesErrorContext =
      (err.scope === undefined || err.scope === currentScope) &&
      (err.epoch === undefined || err.epoch === meetingsCache.epoch());
    if (!matchesErrorContext || !isLiveSessionBoundToScope()) {
      return;
    }
    if ((err.reason === 'module-disabled' || err.reason === 'auth') && err !== revokedErrRef.current) {
      revokedErrRef.current = err;
      purgeLabelsQueryCache();
      onScopeRevoked();
    } else if (err.reason === 'not-found' && err !== notFoundErrRef.current) {
      notFoundErrRef.current = err;
      purgeLabelsQueryCache();
      onMeetingNotFound();
    }
  }, [
    labelsQuery.isError,
    labelsQuery.error,
    labelsQuery.isFetching,
    labelsQuery.refetch,
    canView,
    hasLiveDetail,
    isReadOnly,
    qc,
    labelsQueryKey,
    currentScope,
    serverUrl,
    orgSlug,
    userId,
    onScopeRevoked,
    onMeetingNotFound,
  ]);

  const canDisplayLabels = isReadOnly ? isSessionScopeMatched : isLiveBoundSession;
  const rawLiveLabels = canDisplayLabels ? labelsQuery.data : undefined;
  const liveLabels = useMemo<MeetingLabelItem[] | undefined>(() => {
    if (!Array.isArray(rawLiveLabels)) return undefined;
    const out: MeetingLabelItem[] = [];
    const seenIds = new Set<string>();
    for (const entry of rawLiveLabels) {
      if (!entry || typeof entry.id !== 'string') continue;
      const idKey = entry.id.trim().toLowerCase();
      if (idKey.length === 0 || seenIds.has(idKey)) continue;
      const safeLabel = sanitizeMeetingLabelDisplay(entry.label);
      if (safeLabel.length === 0) continue;
      seenIds.add(idKey);
      out.push({ id: entry.id, label: safeLabel });
      if (out.length >= MEETING_LABELS_MAX) break;
    }
    return out;
  }, [rawLiveLabels]);

  const rawLabelsForComparison = useMemo<MeetingLabelItem[]>(() => {
    if (!canDisplayLabels) return [];
    if (Array.isArray(rawLiveLabels)) {
      const out: MeetingLabelItem[] = [];
      const seenIds = new Set<string>();
      for (const entry of rawLiveLabels) {
        if (!entry || typeof entry.id !== 'string') continue;
        const idKey = entry.id.trim().toLowerCase();
        if (idKey.length === 0 || seenIds.has(idKey)) continue;
        if (sanitizeMeetingLabelDisplay(entry.label).length === 0) continue;
        seenIds.add(idKey);
        out.push({ id: entry.id, label: cleanMeetingLabelText(entry.label) });
        if (out.length >= MEETING_LABELS_MAX) break;
      }
      return out;
    }
    const out: MeetingLabelItem[] = [];
    const seenKeys = new Set<string>();
    for (let idx = 0; idx < initialLabels.length; idx += 1) {
      const raw = initialLabels[idx];
      if (typeof raw !== 'string' || sanitizeMeetingLabelDisplay(raw).length === 0) continue;
      const cleaned = cleanMeetingLabelText(raw);
      const key = meetingLabelKey(cleaned);
      if (key.length === 0 || seenKeys.has(key)) continue;
      seenKeys.add(key);
      out.push({ id: `cached-${idx}`, label: cleaned });
      if (out.length >= MEETING_LABELS_MAX) break;
    }
    return out;
  }, [canDisplayLabels, rawLiveLabels, initialLabels]);

  const displayLabels = useMemo<MeetingLabelItem[]>(() => {
    if (!canDisplayLabels) return [];
    if (liveLabels) return liveLabels;
    return dedupeInitialMeetingLabels(initialLabels).map((label, idx) => ({
      id: `cached-${idx}`,
      label,
    }));
  }, [canDisplayLabels, liveLabels, initialLabels]);

  const orgQuickPickLabels = useMemo<Array<{ value: string; display: string }>>(() => {
    if (!canManage || isReadOnly || !isLiveBoundSession || !hasValidUserId) return [];
    const listQueries = qc.getQueriesData<InfiniteData<MeetingListItem[]>>({
      queryKey: ['meetings', 'list', serverUrl, orgSlug, userId ?? ''],
    });
    const meetings: MeetingListItem[] = [];
    const seenMeetingIds = new Set<string>();
    scan: for (const [, data] of listQueries) {
      if (!data || !Array.isArray(data.pages)) continue;
      for (const page of data.pages) {
        if (!Array.isArray(page)) continue;
        for (const item of page) {
          if (meetings.length >= MEETING_LABELS_QUICK_PICK_SCAN_MAX) break scan;
          if (!item || seenMeetingIds.has(item.id)) continue;
          seenMeetingIds.add(item.id);
          meetings.push(item);
        }
      }
    }
    const rawQuickPicks = collectKnownOrgLabels({
      meetings,
      currentLabels: rawLabelsForComparison,
    });
    const excludedKeys = new Set(
      rawLabelsForComparison.map((item) => meetingLabelKey(item.label)),
    );
    const seenDisplay = new Set<string>();
    const out: Array<{ value: string; display: string }> = [];
    for (const candidate of rawQuickPicks) {
      const safeDisplay = sanitizeMeetingLabelDisplay(candidate);
      if (safeDisplay.length === 0) continue;
      const contractKey = meetingLabelKey(candidate);
      if (contractKey.length === 0 || excludedKeys.has(contractKey)) continue;
      const displayKey = safeDisplay.toLowerCase();
      if (seenDisplay.has(displayKey)) continue;
      seenDisplay.add(displayKey);
      out.push({ value: candidate, display: safeDisplay });
    }
    return out;
  }, [
    canManage,
    isReadOnly,
    isLiveBoundSession,
    hasValidUserId,
    qc,
    serverUrl,
    orgSlug,
    userId,
    rawLabelsForComparison,
  ]);

  const atLimit = displayLabels.length >= MEETING_LABELS_MAX;
  const cleanedDraft = cleanMeetingLabelText(draftText);
  const visibleDraft = sanitizeMeetingLabelDisplay(draftText);
  const hasDraftContent = cleanedDraft.length > 0 && visibleDraft.length > 0;
  const validationProblem = !hasDraftContent ? null : validateMeetingLabel(draftText);
  const isDuplicateDraft =
    hasDraftContent &&
    validationProblem === null &&
    hasDuplicateMeetingLabel(rawLabelsForComparison, cleanedDraft);

  const anyBusy = addingLabel || removingLabelId !== null;
  const actionsDisabled =
    isReadOnly ||
    !isLiveBoundSession ||
    isDetailPending ||
    !hasLiveDetail ||
    (canView && (labelsQuery.isPending || !liveLabels));

  async function handleRetryLoad() {
    if (
      !mountedRef.current ||
      isReadOnly ||
      !canView ||
      !hasLiveDetail ||
      retryingRef.current ||
      labelsQuery.isFetching
    ) {
      return;
    }
    const activeScope = currentScope;
    const startEpoch = meetingsCache.epoch();
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const retrySeq = ++retrySeqRef.current;
    retryingRef.current = true;
    setRetrying(true);
    try {
      await labelsQuery.refetch();
    } catch {
      // TanStack Query tracks refetch failures on query state; avoid unhandled rejections.
    } finally {
      if (retrySeqRef.current === retrySeq && scopeRef.current === activeScope) {
        retryingRef.current = false;
        if (mountedRef.current) {
          setRetrying(false);
        }
      }
    }
  }

  function isCurrentMutation(activeScope: string, startEpoch: number, seq: number): boolean {
    return requestSeqRef.current === seq && isSameTenantEpoch(activeScope, startEpoch);
  }

  async function syncCachesAfterLabelMutation(
    activeScope: string,
    startEpoch: number,
    seq: number,
    nextLabels: readonly MeetingLabelItem[],
  ): Promise<void> {
    if (!isCurrentMutation(activeScope, startEpoch, seq)) return;
    qc.setQueryData<MeetingLabelItem[]>(labelsQueryKey, [...nextLabels]);
    updateMeetingLabelsInCaches(qc, {
      serverUrl,
      orgSlug,
      userId,
      meetingId,
      labels: nextLabels.map((item) => item.label),
    });
    if (!isCurrentMutation(activeScope, startEpoch, seq)) return;
    await Promise.allSettled([
      qc.invalidateQueries({ queryKey: labelsQueryKey, exact: true }),
      qc.invalidateQueries({ queryKey: ['meetings', 'list', serverUrl, orgSlug, userId ?? ''] }),
      Promise.resolve().then(() => onRefreshMeeting()),
    ]);
  }

  async function handleAddLabel(rawLabel: string, options?: { clearDraft?: boolean }) {
    const clearDraft = options?.clearDraft ?? false;
    if (!mountedRef.current || actingRef.current || anyBusy || actionsDisabled || !canManage) return;
    const problem =
      sanitizeMeetingLabelDisplay(rawLabel).length === 0
        ? 'empty'
        : validateMeetingLabel(rawLabel);
    if (problem !== null) {
      setFeedback({
        tone: 'danger',
        text: t(meetingLabelProblemKey(problem), { max: String(MEETING_LABEL_LENGTH_MAX) }),
      });
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const existing =
      qc.getQueryData<MeetingLabelItem[]>(labelsQueryKey) ?? rawLabelsForComparison;
    if (existing.length >= MEETING_LABELS_MAX) {
      setFeedback({
        tone: 'danger',
        text: t('meetings.detail.labels.fullHint', { max: String(MEETING_LABELS_MAX) }),
      });
      return;
    }
    if (hasDuplicateMeetingLabel(existing, rawLabel)) {
      setFeedback({
        tone: 'info',
        text: t('meetings.detail.labels.duplicateNotice', {
          label: sanitizeDisplayMeetingLabel(cleanMeetingLabelText(rawLabel)),
        }),
      });
      return;
    }
    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setAddingLabel(true);
    setFeedback(null);

    try {
      const outcome = await addMeetingLabel(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: makeFencedKernelErrorReporter(activeScope, startEpoch, seq),
        },
        {
          meetingId,
          label: rawLabel,
          existingLabels: existing,
          isRecorder,
          role,
        },
      );

      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeLabelsQueryCache();
          onScopeRevoked();
        } else if (outcome.reason === 'not-found') {
          purgeLabelsQueryCache();
          onMeetingNotFound();
        }
        setFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      const safeOutcomeLabel =
        sanitizeMeetingLabelDisplay(outcome.value.label) || sanitizeMeetingLabelDisplay(rawLabel);
      const cacheOutcomeLabel =
        validateMeetingLabel(outcome.value.label) === null
          ? cleanMeetingLabelText(outcome.value.label)
          : safeOutcomeLabel;
      const addedIdKey = outcome.value.labelId.trim().toLowerCase();
      const latest = qc.getQueryData<MeetingLabelItem[]>(labelsQueryKey) ?? existing;
      const nextLabels: MeetingLabelItem[] =
        safeOutcomeLabel.length === 0 ||
        latest.some((item) => item.id.trim().toLowerCase() === addedIdKey)
          ? latest
          : [...latest, { id: outcome.value.labelId, label: cacheOutcomeLabel }].slice(
              0,
              MEETING_LABELS_MAX,
            );

      await syncCachesAfterLabelMutation(activeScope, startEpoch, seq, nextLabels);
      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;

      if (clearDraft) {
        setDraftText((prev) => (prev === rawLabel ? '' : prev));
      }
      setFeedback({
        tone: 'info',
        text: outcome.value.created
          ? t('meetings.detail.labels.addedSuccess', { label: safeOutcomeLabel })
          : t('meetings.detail.labels.duplicateNotice', { label: safeOutcomeLabel }),
      });
    } finally {
      if (requestSeqRef.current === seq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setAddingLabel(false);
        }
      }
    }
  }

  async function handleExecuteRemoveLabel(
    item: MeetingLabelItem,
    activeScope: string,
    startEpoch: number,
  ) {
    if (
      !mountedRef.current ||
      !isSameTenantEpoch(activeScope, startEpoch) ||
      actingRef.current ||
      anyBusy ||
      actionsDisabled ||
      !canManage
    ) {
      return;
    }
    const seq = ++requestSeqRef.current;
    const existing = qc.getQueryData<MeetingLabelItem[]>(labelsQueryKey) ?? liveLabels ?? [];
    actingRef.current = true;
    setRemovingLabelId(item.id);
    setFeedback(null);

    try {
      const outcome = await removeMeetingLabel(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: makeFencedKernelErrorReporter(activeScope, startEpoch, seq),
        },
        {
          meetingId,
          labelId: item.id,
          isRecorder,
          role,
          confirmed: true,
        },
      );

      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;

      if (!outcome.ok) {
        if (outcome.reason === 'label-not-found') {
          const latest = qc.getQueryData<MeetingLabelItem[]>(labelsQueryKey) ?? existing;
          const nextLabels = latest.filter((entry) => entry.id !== item.id);
          await syncCachesAfterLabelMutation(activeScope, startEpoch, seq, nextLabels);
          if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeLabelsQueryCache();
          onScopeRevoked();
        } else if (outcome.reason === 'not-found') {
          purgeLabelsQueryCache();
          onMeetingNotFound();
        }
        setFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      const latest = qc.getQueryData<MeetingLabelItem[]>(labelsQueryKey) ?? existing;
      const nextLabels = latest.filter((entry) => entry.id !== item.id);
      await syncCachesAfterLabelMutation(activeScope, startEpoch, seq, nextLabels);
      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;

      setFeedback({
        tone: 'info',
        text: t('meetings.detail.labels.removedSuccess', {
          label: sanitizeMeetingLabelDisplay(item.label),
        }),
      });
    } finally {
      if (requestSeqRef.current === seq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setRemovingLabelId(null);
        }
      }
    }
  }

  latestRef.current = {
    isReadOnly,
    canManage,
    actionsDisabled,
    hasLiveLabels: Boolean(liveLabels),
    isSameTenantEpoch,
    handleExecuteRemoveLabel,
  };

  function handleConfirmRemoveLabel(item: MeetingLabelItem) {
    const current = latestRef.current;
    if (
      !mountedRef.current ||
      !current ||
      !current.canManage ||
      !current.hasLiveLabels ||
      current.actionsDisabled ||
      current.isReadOnly ||
      anyBusy ||
      actingRef.current ||
      alertOpenRef.current
    ) {
      return;
    }
    const targetScope = currentScope;
    const startEpoch = meetingsCache.epoch();
    if (!current.isSameTenantEpoch(targetScope, startEpoch)) {
      return;
    }
    const safeLabel = sanitizeMeetingLabelDisplay(item.label);
    if (safeLabel.length === 0) {
      return;
    }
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
        t('meetings.detail.labels.removeConfirmTitle'),
        t('meetings.detail.labels.removeConfirmBody', { label: safeLabel }),
        [
          {
            text: t('meetings.detail.labels.removeCancel'),
            style: 'cancel',
            onPress: () => {
              handled = true;
              releaseAlertGuard();
            },
          },
          {
            text: t('meetings.detail.labels.removeConfirmAction'),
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
                !latest.canManage ||
                !latest.hasLiveLabels ||
                latest.actionsDisabled ||
                latest.isReadOnly ||
                !latest.isSameTenantEpoch(targetScope, startEpoch)
              ) {
                return;
              }
              void latest.handleExecuteRemoveLabel(item, targetScope, startEpoch);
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

  const retryBusy = retrying || labelsQuery.isFetching;
  const loadErrorMatchesContext =
    (labelsQuery.error?.scope === undefined || labelsQuery.error?.scope === currentScope) &&
    (labelsQuery.error?.epoch === undefined || labelsQuery.error?.epoch === meetingsCache.epoch());

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.row}>
        <SectionHeading>{t('meetings.detail.labels.heading')}</SectionHeading>
        {canView ? (
          <Badge
            label={t('meetings.detail.labels.count', {
              count: String(displayLabels.length),
              max: String(MEETING_LABELS_MAX),
            })}
            tone={atLimit ? 'warn' : 'info'}
          />
        ) : null}
      </View>

      {!canView ? (
        <Body tone="muted">{t('meetings.detail.labels.viewerRestricted')}</Body>
      ) : (
        <>
          {isReadOnly ? (
            <Body tone="muted">{t('meetings.detail.labels.offlineNote')}</Body>
          ) : null}

          {labelsQuery.isPending &&
          !isReadOnly &&
          hasLiveDetail &&
          hasValidUserId &&
          isLiveBoundSession &&
          displayLabels.length === 0 ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <ActivityIndicator accessibilityLabel={t('meetings.detail.labels.loading')} />
              <Body tone="muted">{t('meetings.detail.labels.loading')}</Body>
            </View>
          ) : null}

          {labelsQuery.isError &&
          !isReadOnly &&
          isLiveBoundSession &&
          loadErrorMatchesContext &&
          !(labelsQuery.error?.message === 'stale-session' && labelsQuery.error?.reason === undefined) &&
          labelsQuery.error?.reason !== 'module-disabled' &&
          labelsQuery.error?.reason !== 'auth' &&
          labelsQuery.error?.reason !== 'not-found' ? (
            <View style={{ gap: 8 }}>
              <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                <Banner tone="danger">
                  <Body tone="danger">
                    {labelsQuery.error?.reason
                      ? formatOutcomeError({
                          reason: labelsQuery.error.reason,
                          retryAfterSeconds: labelsQuery.error.retryAfterSeconds,
                        })
                      : t('meetings.detail.labels.loadError')}
                  </Body>
                </Banner>
              </View>
              <SecondaryButton
                label={t('meetings.detail.labels.retry')}
                busy={retryBusy}
                disabled={retryBusy || !isLiveBoundSession}
                onPress={() => void handleRetryLoad()}
              />
            </View>
          ) : null}

          {canDisplayLabels && !labelsQuery.isPending && !labelsQuery.isError && displayLabels.length === 0 ? (
            <Body tone="muted">{t('meetings.detail.labels.empty')}</Body>
          ) : null}

          {displayLabels.length > 0 ? (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {displayLabels.map((item) => {
                const isRemoving = removingLabelId === item.id;
                const canRemoveThis = canManage && Boolean(liveLabels) && !isReadOnly;
                if (!canRemoveThis) {
                  return <Badge key={item.id} label={item.label} tone="info" />;
                }
                return (
                  <View
                    key={item.id}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      borderWidth: 1,
                      borderColor: palette.border,
                      borderRadius: 10,
                      backgroundColor: palette.badgeBg,
                      paddingLeft: 10,
                      paddingRight: 2,
                      minHeight: 48,
                      gap: 4,
                    }}
                  >
                    <Text style={{ fontSize: 14, fontWeight: '600', color: palette.badgeText }}>
                      {item.label}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t('meetings.detail.labels.removeA11y', {
                        label: item.label,
                      })}
                      accessibilityState={{
                        disabled: actionsDisabled || anyBusy,
                        busy: isRemoving,
                      }}
                      disabled={actionsDisabled || anyBusy}
                      onPress={() => handleConfirmRemoveLabel(item)}
                      style={{
                        minHeight: 44,
                        minWidth: 44,
                        alignItems: 'center',
                        justifyContent: 'center',
                        opacity: actionsDisabled || anyBusy ? 0.55 : 1,
                      }}
                    >
                      {isRemoving ? (
                        <ActivityIndicator color={palette.badgeText} />
                      ) : (
                        <Text
                          accessible={false}
                          importantForAccessibility="no"
                          style={{
                            fontSize: 18,
                            fontWeight: '700',
                            color: palette.badgeText,
                          }}
                        >
                          {'×'}
                        </Text>
                      )}
                    </Pressable>
                  </View>
                );
              })}
            </View>
          ) : null}

          {canManage && !isReadOnly ? (
            <View style={{ gap: 8, marginTop: 4 }}>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('meetings.detail.labels.inputLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('meetings.detail.labels.inputLabel')}
                accessibilityHint={
                  atLimit
                    ? t('meetings.detail.labels.fullHint', { max: String(MEETING_LABELS_MAX) })
                    : t('meetings.detail.labels.hint', { max: String(MEETING_LABEL_LENGTH_MAX) })
                }
                accessibilityState={{ disabled: atLimit || actionsDisabled || anyBusy }}
                value={draftText}
                onChangeText={(next) => {
                  setDraftText(next);
                  if (feedback) setFeedback(null);
                }}
                maxLength={MEETING_LABEL_LENGTH_MAX + 20}
                editable={!atLimit && !actionsDisabled && !anyBusy}
                returnKeyType="done"
                onSubmitEditing={() => {
                  if (!atLimit && hasDraftContent && validationProblem === null && !isDuplicateDraft) {
                    void handleAddLabel(draftText, { clearDraft: true });
                  }
                }}
                placeholder={t('meetings.detail.labels.inputPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[
                  styles.input,
                  {
                    borderColor: validationProblem !== null ? palette.danger : palette.border,
                    color: palette.text,
                    backgroundColor: palette.background,
                    opacity: atLimit ? 0.6 : 1,
                  },
                ]}
              />

              <Text style={[styles.meta, { color: palette.muted }]}>
                {atLimit
                  ? t('meetings.detail.labels.fullHint', { max: String(MEETING_LABELS_MAX) })
                  : t('meetings.detail.labels.hint', { max: String(MEETING_LABEL_LENGTH_MAX) })}
              </Text>

              {validationProblem !== null ? (
                <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                  <Banner tone="danger">
                    <Body tone="danger">
                      {t(meetingLabelProblemKey(validationProblem), {
                        max: String(MEETING_LABEL_LENGTH_MAX),
                      })}
                    </Body>
                  </Banner>
                </View>
              ) : isDuplicateDraft ? (
                <View accessibilityLiveRegion="polite">
                  <Body tone="muted">
                    {t('meetings.detail.labels.duplicateNotice', {
                      label: visibleDraft,
                    })}
                  </Body>
                </View>
              ) : null}

              <PrimaryButton
                label={
                  addingLabel
                    ? t('meetings.detail.labels.adding')
                    : t('meetings.detail.labels.addButton')
                }
                accessibilityLabel={t('meetings.detail.labels.addA11y')}
                busy={addingLabel}
                disabled={
                  atLimit ||
                  actionsDisabled ||
                  anyBusy ||
                  !hasDraftContent ||
                  validationProblem !== null ||
                  isDuplicateDraft
                }
                onPress={() => void handleAddLabel(draftText, { clearDraft: true })}
              />

              {!atLimit && orgQuickPickLabels.length > 0 ? (
                <View style={{ gap: 6, marginTop: 4 }}>
                  <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                    {t('meetings.detail.labels.quickPickHeading')}
                  </Text>
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                    {orgQuickPickLabels.map((chip) => (
                      <Pressable
                        key={chip.value}
                        accessibilityRole="button"
                        accessibilityLabel={t('meetings.detail.labels.quickPickA11y', {
                          label: chip.display,
                        })}
                        accessibilityState={{ disabled: actionsDisabled || anyBusy }}
                        disabled={actionsDisabled || anyBusy}
                        onPress={() => void handleAddLabel(chip.value, { clearDraft: false })}
                        style={{
                          minHeight: 48,
                          paddingHorizontal: 14,
                          borderRadius: 10,
                          borderWidth: 1,
                          borderColor: palette.border,
                          backgroundColor: palette.background,
                          alignItems: 'center',
                          justifyContent: 'center',
                          opacity: actionsDisabled || anyBusy ? 0.55 : 1,
                        }}
                      >
                        <Text style={{ fontSize: 14, fontWeight: '600', color: palette.text }}>
                          {`+ ${chip.display}`}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
              ) : null}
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
        </>
      )}
    </View>
  );
}
