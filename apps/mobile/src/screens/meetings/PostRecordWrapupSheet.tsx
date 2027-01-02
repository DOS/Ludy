// SPDX-License-Identifier: AGPL-3.0-only
// 30-Second Post-Record Wrap-Up & Offline PII-Scrubbed Follow-Up Sheet (Initiative 4M-3, issue #13105).
// Allows non-viewer members to confirm Customer/Project links, review/check off captured live notes,
// generate PII-scrubbed Vietnamese/English Zalo (<= 2000 chars) or Email follow-up drafts,
// share/copy via sharePort (100% human-approved, zero auto-send), and persist state offline-first
// with strict active-session, epoch, and scope fencing.

import { isMfaRequired, isStepUpRequired } from '@ludy/client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as RN from 'react-native';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import type { SharePort } from '../../platform/share.ts';
import { clientFor, meetingRecordingQueueStore, session } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  CheckboxRow,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import { isAuthBlockingError, readErrorCodeAndStatus } from '../approvals/model.ts';
import type { OrgRole } from '../conversations/model.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import type { MeetingLinkTargetOption } from './model.ts';
import {
  normalizeWrapupScopeOrgSlug,
  normalizeWrapupScopeServerUrl,
  normalizeWrapupScopeUserId,
  type PostRecordWrapupCache,
  type PostRecordWrapupScope,
} from './post-record-wrapup-cache.ts';
import {
  buildPostRecordFollowupDraft,
  buildWrapupDisplayNotes,
  computePendingWrapupLinkSyncs,
  createInitialWrapupState,
  liftWrapupLinkBaselineOnServerMeeting,
  mergeWrapupStateWithRecording,
  normalizeWrapupUuid,
  resolveWrapupTargetLabel,
  sanitizeWrapupNextStepInput,
  toggleExcludedNoteId,
  WRAPUP_NEXT_STEP_MAX_CHARS,
  WRAPUP_ZALO_MAX_CHARS,
  wrapupPiiCategoryLabel,
  type PostRecordWrapupState,
  type WrapupFollowupChannel,
  type WrapupLinkSyncAction,
} from './post-record-wrapup-model.ts';
import type {
  MeetingRecordingQueueStore,
  MeetingRecordingScope,
  QueuedMeetingRecording,
} from './recording-queue.ts';

export interface PostRecordWrapupSheetProps {
  visible: boolean;
  recording: QueuedMeetingRecording | null;
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isReadOnly: boolean;
  partyTargets: readonly MeetingLinkTargetOption[];
  projectTargets: readonly MeetingLinkTargetOption[];
  sharePort: SharePort;
  wrapupCache: PostRecordWrapupCache;
  queueStore?: Pick<MeetingRecordingQueueStore, 'update' | 'epoch'>;
  onSyncLink?: (input: {
    meetingId: string;
    kind: 'party' | 'project';
    action: WrapupLinkSyncAction;
    targetId: string | null;
    previousTargetId: string | null;
  }) => Promise<{ ok: true } | { ok: false; code?: string | null; authBlocked?: boolean }>;
  onWrapupStateChange?: (recordingId: string, state: PostRecordWrapupState) => void;
  onQueueUpdated?: () => void;
  onClose: () => void;
}

function isSessionActiveForWrapupScope(input: {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
}): boolean {
  const cleanServer = normalizeWrapupScopeServerUrl(input.serverUrl);
  const cleanOrg = normalizeWrapupScopeOrgSlug(input.orgSlug);
  const cleanUser = normalizeWrapupScopeUserId(input.userId);
  if (!cleanServer || !cleanOrg || !cleanUser) return false;
  if (typeof session?.state !== 'function' || typeof session?.boundUserId !== 'function') {
    return false;
  }
  const st = session.state();
  const bound = normalizeWrapupScopeUserId(session.boundUserId());
  return (
    st.status === 'active' &&
    normalizeWrapupScopeServerUrl(st.serverUrl) === cleanServer &&
    normalizeWrapupScopeOrgSlug(st.orgSlug) === cleanOrg &&
    bound === cleanUser
  );
}

const NEXT_STEP_SAVE_DEBOUNCE_MS = 250;
const MAX_RECONCILE_ATTEMPTS = 3;
const MAX_CANDIDATE_LINK_IDS = 10;

function mergePendingNextStep(
  latest: PostRecordWrapupState,
  pending: PostRecordWrapupState,
): PostRecordWrapupState {
  return {
    ...latest,
    nextStepText: pending.nextStepText,
    updatedAtMs: Math.max(latest.updatedAtMs, pending.updatedAtMs),
  };
}

function addCandidateUuid(set: Set<string>, id: string | null): string[] {
  if (id && !set.has(id)) {
    set.add(id);
    while (set.size > MAX_CANDIDATE_LINK_IDS) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }
  return Array.from(set);
}

function withoutLinkCandidates(state: PostRecordWrapupState): PostRecordWrapupState {
  const {
    candidatePartyIds: _candidatePartyIds,
    candidateProjectIds: _candidateProjectIds,
    ...rest
  } = state;
  return rest;
}

function resolveReconciledServerLinkTargets(input: {
  rows: readonly unknown[];
  current: PostRecordWrapupState;
  recordingPartyId: string | null;
  recordingProjectId: string | null;
  candidatePartyIds: ReadonlySet<string>;
  candidateProjectIds: ReadonlySet<string>;
}): { partyId: string | null; projectId: string | null } {
  const partyIds: string[] = [];
  const projectIds: string[] = [];
  for (const row of input.rows) {
    if (!row || typeof row !== 'object') continue;
    const kind = (row as { kind?: unknown }).kind;
    const targetId = normalizeWrapupUuid((row as { targetId?: unknown }).targetId);
    if (!targetId) continue;
    if (kind === 'party') partyIds.push(targetId);
    else if (kind === 'project') projectIds.push(targetId);
  }
  // Only treat server links as this wrap-up's baseline when they match a target this
  // wrap-up or its uploader selected/tracked; never mark unrelated web-added links for
  // removal or silent replacement (#13131).
  const partyCandidates = new Set<string>(input.candidatePartyIds);
  for (const id of [
    input.current.partyId,
    input.current.initialPartyId,
    input.current.syncedPartyId,
    normalizeWrapupUuid(input.recordingPartyId),
  ]) {
    if (id) partyCandidates.add(id);
  }
  const projectCandidates = new Set<string>(input.candidateProjectIds);
  for (const id of [
    input.current.projectId,
    input.current.initialProjectId,
    input.current.syncedProjectId,
    normalizeWrapupUuid(input.recordingProjectId),
  ]) {
    if (id) projectCandidates.add(id);
  }
  const matchedPartyIds = partyIds.filter((id) => partyCandidates.has(id));
  const matchedProjectIds = projectIds.filter((id) => projectCandidates.has(id));
  return {
    partyId:
      input.current.partyId && matchedPartyIds.includes(input.current.partyId)
        ? input.current.partyId
        : (matchedPartyIds[0] ?? null),
    projectId:
      input.current.projectId && matchedProjectIds.includes(input.current.projectId)
        ? input.current.projectId
        : (matchedProjectIds[0] ?? null),
  };
}

function copy(locale: Locale, vi: string, en: string): string {
  return locale === 'en' ? en : vi;
}

export function PostRecordWrapupSheet(props: PostRecordWrapupSheetProps) {
  const {
    visible,
    recording,
    serverUrl,
    orgId,
    orgSlug,
    userId,
    role,
    locale,
    isReadOnly,
    partyTargets,
    projectTargets,
    sharePort,
    wrapupCache,
    onSyncLink,
    onWrapupStateChange,
    onQueueUpdated,
    onClose,
  } = props;
  const queueStore = props.queueStore ?? meetingRecordingQueueStore;
  const palette = usePalette();

  const normalizedServer = normalizeWrapupScopeServerUrl(serverUrl);
  const normalizedOrg = normalizeWrapupScopeOrgSlug(orgSlug);
  const normalizedUser = normalizeWrapupScopeUserId(userId);
  const wrapupScope = useMemo<PostRecordWrapupScope | null>(
    () =>
      normalizedServer && normalizedOrg && normalizedUser
        ? { serverUrl: normalizedServer, orgSlug: normalizedOrg, userId: normalizedUser }
        : null,
    [normalizedServer, normalizedOrg, normalizedUser],
  );
  const recordingId = recording?.id ?? '';
  const scopeKey = `${normalizedServer}\0${normalizedOrg}\0${normalizedUser}\0${recordingId}`;

  const [wrapupState, setWrapupState] = useState<PostRecordWrapupState>(() =>
    recording
      ? createInitialWrapupState(recording, { partyTargets, projectTargets })
      : {
          recordingId: '',
          serverMeetingId: null,
          partyId: null,
          projectId: null,
          customerName: null,
          projectName: null,
          initialPartyId: null,
          initialProjectId: null,
          syncedPartyId: null,
          syncedProjectId: null,
          linksReconciled: false,
          capturedNotes: [],
          excludedNoteIds: [],
          nextStepText: '',
          channel: 'zalo',
          status: 'in_progress',
          updatedAtMs: 0,
          completedAtMs: null,
        },
  );
  const [hydrated, setHydrated] = useState(false);
  const [reconcileRetryTick, setReconcileRetryTick] = useState(0);
  const [nextStepInput, setNextStepInput] = useState('');
  const [busyAction, setBusyAction] = useState<'share' | 'copy' | 'sync' | 'complete' | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'warn' | 'danger'; text: string } | null>(
    null,
  );

  const mountedRef = useRef(true);
  const hydratedRef = useRef(false);
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const actionSeqRef = useRef(0);
  const hydrateSeqRef = useRef(0);
  const busyRef = useRef(false);
  const wrapupStateRef = useRef(wrapupState);
  wrapupStateRef.current = wrapupState;
  const partyTargetsRef = useRef(partyTargets);
  partyTargetsRef.current = partyTargets;
  const projectTargetsRef = useRef(projectTargets);
  projectTargetsRef.current = projectTargets;
  const nextStepSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconcileRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingNextStepPersistRef = useRef<PostRecordWrapupState | null>(null);
  const reconciledMeetingKeyRef = useRef<string | null>(null);
  const reconcileAttemptsRef = useRef<{ key: string; count: number }>({ key: '', count: 0 });
  const candidatePartyIdsRef = useRef<Set<string>>(new Set());
  const candidateProjectIdsRef = useRef<Set<string>>(new Set());
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onWrapupStateChangeRef = useRef(onWrapupStateChange);
  onWrapupStateChangeRef.current = onWrapupStateChange;

  const cancelPendingNextStepSave = useCallback(() => {
    if (nextStepSaveTimerRef.current !== null) {
      clearTimeout(nextStepSaveTimerRef.current);
      nextStepSaveTimerRef.current = null;
    }
    pendingNextStepPersistRef.current = null;
  }, []);

  const clearReconcileRetryTimer = useCallback(() => {
    if (reconcileRetryTimerRef.current !== null) {
      clearTimeout(reconcileRetryTimerRef.current);
      reconcileRetryTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hydratedRef.current = false;
      busyRef.current = false;
      actionSeqRef.current += 1;
      hydrateSeqRef.current += 1;
      clearReconcileRetryTimer();
      const pending = pendingNextStepPersistRef.current;
      cancelPendingNextStepSave();
      if (
        pending &&
        wrapupScope &&
        role !== 'viewer' &&
        isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId })
      ) {
        const expectedEpoch = wrapupCache.epoch();
        const latest = mergePendingNextStep(wrapupStateRef.current, pending);
        wrapupStateRef.current = latest;
        void wrapupCache
          .saveRecord(wrapupScope, latest, {
            expectedEpoch,
            isSessionStillActive: () =>
              isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId }),
          })
          .catch(() => undefined);
      }
    };
  }, [cancelPendingNextStepSave, wrapupScope, role, serverUrl, orgSlug, userId, wrapupCache]);

  // Auto-close and fence out any in-flight operations if viewer, locked, signed-out, or scope switches.
  useEffect(() => {
    if (!visible) return;
    if (
      role === 'viewer' ||
      !recording ||
      !wrapupScope ||
      !isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId })
    ) {
      cancelPendingNextStepSave();
      clearReconcileRetryTimer();
      actionSeqRef.current += 1;
      hydrateSeqRef.current += 1;
      hydratedRef.current = false;
      setHydrated(false);
      busyRef.current = false;
      setBusyAction(null);
      setFeedback(null);
      onCloseRef.current();
    }
  }, [visible, role, recording, wrapupScope, serverUrl, orgSlug, userId, cancelPendingNextStepSave]);

  useEffect(() => {
    if (!visible || typeof session?.subscribe !== 'function') return undefined;
    let observedEpoch = wrapupCache.epoch();
    return session.subscribe(() => {
      const nextEpoch = wrapupCache.epoch();
      const epochChanged = nextEpoch !== observedEpoch;
      observedEpoch = nextEpoch;
      const active =
        !epochChanged &&
        role !== 'viewer' &&
        isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId });
      if (!active) {
        cancelPendingNextStepSave();
        clearReconcileRetryTimer();
        actionSeqRef.current += 1;
        hydrateSeqRef.current += 1;
        hydratedRef.current = false;
        busyRef.current = false;
        if (mountedRef.current) {
          setHydrated(false);
          setBusyAction(null);
          setFeedback(null);
        }
        onCloseRef.current();
      }
    });
  }, [visible, role, serverUrl, orgSlug, userId, wrapupCache, cancelPendingNextStepSave]);

  // Hydrate persisted offline state for this (scope, recordingId).
  // Editing and completion stay disabled until hydration settles so reopening a saved wrap-up
  // can never overwrite persisted notes, exclusions, next step, synced IDs, or completed status.
  useEffect(() => {
    if (!visible || !recording || !wrapupScope || role === 'viewer') return;
    cancelPendingNextStepSave();
    clearReconcileRetryTimer();
    reconciledMeetingKeyRef.current = null;
    reconcileAttemptsRef.current = { key: '', count: 0 };
    candidatePartyIdsRef.current.clear();
    candidateProjectIdsRef.current.clear();
    const hydrateSeq = ++hydrateSeqRef.current;
    const startEpoch = wrapupCache.epoch();
    const targetScopeKey = scopeKey;
    const initial = createInitialWrapupState(recording, {
      partyTargets: partyTargetsRef.current,
      projectTargets: projectTargetsRef.current,
    });
    hydratedRef.current = false;
    setHydrated(false);
    wrapupStateRef.current = initial;
    setWrapupState(initial);
    setNextStepInput('');
    setFeedback(null);
    setBusyAction(null);
    busyRef.current = false;

    void wrapupCache
      .loadRecord(wrapupScope, recording.id)
      .then((persisted) => {
        if (
          !mountedRef.current ||
          hydrateSeqRef.current !== hydrateSeq ||
          scopeKeyRef.current !== targetScopeKey ||
          wrapupCache.epoch() !== startEpoch ||
          !isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId })
        ) {
          return;
        }
        const merged = mergeWrapupStateWithRecording(persisted, recording, {
          partyTargets: partyTargetsRef.current,
          projectTargets: projectTargetsRef.current,
        });
        candidatePartyIdsRef.current = new Set(merged.candidatePartyIds ?? []);
        candidateProjectIdsRef.current = new Set(merged.candidateProjectIds ?? []);
        wrapupStateRef.current = merged;
        setWrapupState(merged);
        setNextStepInput(merged.nextStepText);
        hydratedRef.current = true;
        setHydrated(true);
        // Snapshot the initial captured notes and any newly lifted serverMeetingId/link baseline
        // to offline cache so background uploader flushing or later reopens stay consistent.
        const baselineChanged =
          persisted !== null &&
          (persisted.serverMeetingId !== merged.serverMeetingId ||
            persisted.initialPartyId !== merged.initialPartyId ||
            persisted.initialProjectId !== merged.initialProjectId ||
            persisted.linksReconciled !== merged.linksReconciled);
        if (
          !persisted ||
          (persisted.capturedNotes.length === 0 && merged.capturedNotes.length > 0) ||
          baselineChanged
        ) {
          void wrapupCache
            .saveRecord(wrapupScope, merged, {
              expectedEpoch: startEpoch,
              isSessionStillActive: () =>
                isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId }),
            })
            .then((saved) => {
              if (saved && mountedRef.current && scopeKeyRef.current === targetScopeKey) {
                onWrapupStateChangeRef.current?.(saved.recordingId, saved);
              }
            })
            .catch(() => undefined);
        }
      })
      .catch(() => {
        if (
          !mountedRef.current ||
          hydrateSeqRef.current !== hydrateSeq ||
          scopeKeyRef.current !== targetScopeKey ||
          wrapupCache.epoch() !== startEpoch ||
          !isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId })
        ) {
          return;
        }
        // Fail closed on transient SecureStore read errors: keep editing/saving disabled so
        // reopening never overwrites an unreadable saved wrap-up record (#13131).
        hydratedRef.current = false;
        setHydrated(false);
        setFeedback({
          tone: 'danger',
          text: copy(
            locale,
            'Không thể đọc dữ liệu chốt việc đã lưu ngoại tuyến. Vui lòng đóng và mở lại.',
            'Could not read your saved offline wrap-up state. Please close and reopen.',
          ),
        });
      });
  }, [
    visible,
    recording?.id,
    scopeKey,
    wrapupScope,
    role,
    wrapupCache,
    serverUrl,
    orgSlug,
    userId,
    cancelPendingNextStepSave,
  ]);

  const persistWrapup = useCallback(
    async (next: PostRecordWrapupState): Promise<boolean> => {
      if (!wrapupScope || role === 'viewer') return false;
      if (!isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId })) return false;
      const expectedEpoch = wrapupCache.epoch();
      const saved = await wrapupCache.saveRecord(wrapupScope, next, {
        expectedEpoch,
        isSessionStillActive: () =>
          isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId }),
      });
      if (saved && mountedRef.current && scopeKeyRef.current === scopeKey) {
        onWrapupStateChangeRef.current?.(saved.recordingId, saved);
        return true;
      }
      return false;
    },
    [wrapupScope, role, serverUrl, orgSlug, userId, wrapupCache, scopeKey],
  );

  const recordingServerMeetingId = recording?.serverMeetingId ?? null;
  const recordingPartyId = recording?.partyId ?? null;
  const recordingProjectId = recording?.projectId ?? null;

  // Keep serverMeetingId and uploader-created link baseline live if the background queue
  // uploader creates (or replaces) the server meeting while the sheet is open (#13131).
  useEffect(() => {
    if (!visible || !hydrated || !hydratedRef.current) return;
    const liveServerId = normalizeWrapupUuid(recordingServerMeetingId);
    if (!liveServerId) return;
    const current = wrapupStateRef.current;
    if (normalizeWrapupUuid(current.serverMeetingId) !== liveServerId) {
      reconciledMeetingKeyRef.current = null;
      reconcileAttemptsRef.current = { key: '', count: 0 };
    }
    const next = liftWrapupLinkBaselineOnServerMeeting(current, {
      serverMeetingId: recordingServerMeetingId,
      partyId: recordingPartyId,
      projectId: recordingProjectId,
    });
    if (next === current) return;
    const stamped: PostRecordWrapupState = {
      ...next,
      updatedAtMs: Date.now(),
    };
    wrapupStateRef.current = stamped;
    setWrapupState(stamped);
    void persistWrapup(stamped);
  }, [
    visible,
    hydrated,
    recordingServerMeetingId,
    recordingPartyId,
    recordingProjectId,
    persistWrapup,
  ]);

  const effectiveServerMeetingId =
    normalizeWrapupUuid(recordingServerMeetingId) ?? wrapupState.serverMeetingId;

  // Reconcile actual server links once when serverMeetingId becomes available and online so
  // targets attached by the background uploader (including mid-upload clears or fallback drops)
  // are accurately reflected in the sync baseline (#13131).
  useEffect(() => {
    if (
      !visible ||
      !hydrated ||
      !hydratedRef.current ||
      busyAction !== null ||
      isReadOnly ||
      role === 'viewer' ||
      !effectiveServerMeetingId ||
      Boolean(onSyncLink) ||
      wrapupState.linksReconciled ||
      !wrapupScope
    ) {
      return;
    }
    const attemptKey = `${scopeKey}\0${effectiveServerMeetingId}`;
    if (reconciledMeetingKeyRef.current === attemptKey) {
      return;
    }
    const priorAttempts =
      reconcileAttemptsRef.current.key === attemptKey ? reconcileAttemptsRef.current.count : 0;
    if (priorAttempts >= MAX_RECONCILE_ATTEMPTS) {
      return;
    }
    if (!isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId })) {
      return;
    }
    const listFn = clientFor(serverUrl)?.meetings?.links?.list;
    if (typeof listFn !== 'function') {
      return;
    }

    reconciledMeetingKeyRef.current = attemptKey;
    reconcileAttemptsRef.current = { key: attemptKey, count: priorAttempts + 1 };
    const startEpoch = wrapupCache.epoch();
    const activeScopeKey = scopeKeyRef.current;
    const seqBefore = actionSeqRef.current;

    void listFn({ meetingId: effectiveServerMeetingId })
      .then((listed) => {
        if (
          !mountedRef.current ||
          !hydratedRef.current ||
          scopeKeyRef.current !== activeScopeKey ||
          reconciledMeetingKeyRef.current !== attemptKey ||
          wrapupCache.epoch() !== startEpoch ||
          !isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId }) ||
          normalizeWrapupUuid(wrapupStateRef.current.serverMeetingId) !==
            effectiveServerMeetingId ||
          wrapupStateRef.current.linksReconciled
        ) {
          return;
        }
        if (actionSeqRef.current !== seqBefore || busyRef.current) {
          // Discarded due to concurrent user action (Share/Copy/Sync/Complete); bump retry tick
          // so the effect re-runs even if the busy action finished before this promise resolved.
          reconciledMeetingKeyRef.current = null;
          if (reconcileAttemptsRef.current.key === attemptKey) {
            reconcileAttemptsRef.current = {
              key: attemptKey,
              count: Math.max(0, reconcileAttemptsRef.current.count - 1),
            };
          }
          setReconcileRetryTick((n) => n + 1);
          return;
        }
        const current = wrapupStateRef.current;
        const resolved = resolveReconciledServerLinkTargets({
          rows: Array.isArray(listed) ? listed : [],
          current,
          recordingPartyId,
          recordingProjectId,
          candidatePartyIds: candidatePartyIdsRef.current,
          candidateProjectIds: candidateProjectIdsRef.current,
        });
        const reconciled: PostRecordWrapupState = {
          ...withoutLinkCandidates(current),
          serverMeetingId: effectiveServerMeetingId,
          initialPartyId: resolved.partyId,
          initialProjectId: resolved.projectId,
          syncedPartyId: resolved.partyId,
          syncedProjectId: resolved.projectId,
          linksReconciled: true,
          updatedAtMs: Date.now(),
        };
        clearReconcileRetryTimer();
        candidatePartyIdsRef.current.clear();
        candidateProjectIdsRef.current.clear();
        wrapupStateRef.current = reconciled;
        setWrapupState(reconciled);
        void persistWrapup(reconciled);
      })
      .catch((err) => {
        if (
          !mountedRef.current ||
          !hydratedRef.current ||
          scopeKeyRef.current !== activeScopeKey ||
          reconciledMeetingKeyRef.current !== attemptKey ||
          wrapupCache.epoch() !== startEpoch ||
          !isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId }) ||
          normalizeWrapupUuid(wrapupStateRef.current.serverMeetingId) !== effectiveServerMeetingId
        ) {
          return;
        }
        if (isAuthBlockingError(err) || isStepUpRequired(err) || isMfaRequired(err)) {
          clearReconcileRetryTimer();
          void session.reportKernelError(err);
          onCloseRef.current();
          return;
        }
        // Clear key and schedule a bounded backoff retry (cleared on unmount/close/scope change).
        reconciledMeetingKeyRef.current = null;
        if (priorAttempts + 1 < MAX_RECONCILE_ATTEMPTS) {
          clearReconcileRetryTimer();
          reconcileRetryTimerRef.current = setTimeout(
            () => {
              reconcileRetryTimerRef.current = null;
              if (
                mountedRef.current &&
                hydratedRef.current &&
                scopeKeyRef.current === activeScopeKey &&
                wrapupCache.epoch() === startEpoch &&
                !wrapupStateRef.current.linksReconciled &&
                isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId })
              ) {
                setReconcileRetryTick((n) => n + 1);
              }
            },
            1500 * (priorAttempts + 1),
          );
        }
      });
  }, [
    visible,
    hydrated,
    busyAction,
    reconcileRetryTick,
    isReadOnly,
    role,
    effectiveServerMeetingId,
    recordingPartyId,
    recordingProjectId,
    onSyncLink,
    wrapupState.linksReconciled,
    wrapupScope,
    scopeKey,
    wrapupCache,
    serverUrl,
    orgSlug,
    userId,
    persistWrapup,
  ]);

  const capturedNotes = useMemo(
    () => buildWrapupDisplayNotes(wrapupState.capturedNotes, locale),
    [wrapupState.capturedNotes, locale],
  );

  const customerLabel = useMemo(
    () => resolveWrapupTargetLabel(wrapupState.partyId, partyTargets, wrapupState.customerName),
    [wrapupState.partyId, partyTargets, wrapupState.customerName],
  );
  const projectLabel = useMemo(
    () => resolveWrapupTargetLabel(wrapupState.projectId, projectTargets, wrapupState.projectName),
    [wrapupState.projectId, projectTargets, wrapupState.projectName],
  );

  const draft = useMemo(
    () =>
      buildPostRecordFollowupDraft({
        title: recording?.title ?? '',
        lengthSeconds: recording?.lengthSeconds ?? null,
        customerName: customerLabel,
        projectName: projectLabel,
        notes: capturedNotes,
        excludedNoteIds: wrapupState.excludedNoteIds,
        nextStepText: nextStepInput,
        channel: wrapupState.channel,
        locale,
      }),
    [
      recording?.title,
      recording?.lengthSeconds,
      customerLabel,
      projectLabel,
      capturedNotes,
      wrapupState.excludedNoteIds,
      nextStepInput,
      wrapupState.channel,
      locale,
    ],
  );

  const pendingSyncs = useMemo(
    () =>
      computePendingWrapupLinkSyncs({
        serverMeetingId: effectiveServerMeetingId,
        partyId: wrapupState.partyId,
        projectId: wrapupState.projectId,
        initialPartyId: wrapupState.initialPartyId,
        initialProjectId: wrapupState.initialProjectId,
        syncedPartyId: wrapupState.syncedPartyId,
        syncedProjectId: wrapupState.syncedProjectId,
        linksReconciled: wrapupState.linksReconciled,
      }),
    [
      effectiveServerMeetingId,
      wrapupState.partyId,
      wrapupState.projectId,
      wrapupState.initialPartyId,
      wrapupState.initialProjectId,
      wrapupState.syncedPartyId,
      wrapupState.syncedProjectId,
      wrapupState.linksReconciled,
    ],
  );

  const isStillValid = useCallback(
    (activeScopeKey: string, startEpoch: number, seq: number): boolean =>
      mountedRef.current &&
      role !== 'viewer' &&
      scopeKeyRef.current === activeScopeKey &&
      actionSeqRef.current === seq &&
      wrapupCache.epoch() === startEpoch &&
      isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId }),
    [role, wrapupCache, serverUrl, orgSlug, userId],
  );

  const updateQueuedRecordingLinks = useCallback(
    async (nextPartyId: string | null, nextProjectId: string | null) => {
      if (
        !recording ||
        recording.status === 'uploaded' ||
        !orgId ||
        !userId ||
        role === 'viewer' ||
        typeof queueStore?.update !== 'function'
      ) {
        return;
      }
      if (!isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId })) return;
      const queueEpoch = typeof queueStore.epoch === 'function' ? queueStore.epoch() : 0;
      const targetScope: MeetingRecordingScope = {
        serverUrl,
        orgId,
        orgSlug,
        userId,
      };
      const res = await queueStore
        .update(
          targetScope,
          (current) => {
            const idx = current.findIndex((item) => item.id === recording.id);
            if (idx < 0) return { items: current, write: false, result: false };
            const existing = current[idx]!;
            if (existing.status === 'uploaded') {
              return { items: current, write: false, result: false };
            }
            const updated: QueuedMeetingRecording = {
              ...existing,
              partyId: nextPartyId,
              projectId: nextProjectId,
              updatedAt: Date.now(),
            };
            const nextItems = current.map((item, i) => (i === idx ? updated : item));
            return { items: nextItems, write: true, result: true };
          },
          {
            expectedEpoch: queueEpoch,
            isSessionStillActive: () =>
              isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId }),
          },
        )
        .catch(() => ({ saved: false, items: [], result: false }));
      if (res.saved && res.result && mountedRef.current) {
        onQueueUpdated?.();
      }
    },
    [recording, orgId, userId, role, queueStore, serverUrl, orgSlug, onQueueUpdated],
  );

  if (!visible || !recording || !wrapupScope || role === 'viewer') {
    return null;
  }

  function flushPendingNextStepSave(): Promise<boolean> {
    const pending = pendingNextStepPersistRef.current;
    cancelPendingNextStepSave();
    if (!pending) return Promise.resolve(true);
    const latest = mergePendingNextStep(wrapupStateRef.current, pending);
    wrapupStateRef.current = latest;
    return persistWrapup(latest);
  }

  function handleCloseSheet() {
    void flushPendingNextStepSave();
    onCloseRef.current();
  }

  function applyLocalChange(
    updater: (prev: PostRecordWrapupState) => PostRecordWrapupState,
    options?: { syncQueueLinks?: boolean },
  ) {
    if (!hydratedRef.current) return;
    if (!isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId })) {
      cancelPendingNextStepSave();
      onCloseRef.current();
      return;
    }
    cancelPendingNextStepSave();
    const next: PostRecordWrapupState = {
      ...updater(wrapupStateRef.current),
      updatedAtMs: Date.now(),
    };
    wrapupStateRef.current = next;
    setWrapupState(next);
    setFeedback(null);
    void persistWrapup(next);
    if (options?.syncQueueLinks) {
      void updateQueuedRecordingLinks(next.partyId, next.projectId);
    }
  }

  function handleSelectParty(partyId: string | null) {
    const cleanId = normalizeWrapupUuid(partyId);
    const shouldTrackCandidates = !normalizeWrapupUuid(recordingServerMeetingId);
    let nextCandidates: string[] | undefined;
    if (shouldTrackCandidates) {
      addCandidateUuid(candidatePartyIdsRef.current, wrapupStateRef.current.partyId);
      nextCandidates = addCandidateUuid(candidatePartyIdsRef.current, cleanId);
    }
    const nextName = cleanId
      ? resolveWrapupTargetLabel(cleanId, partyTargets, wrapupStateRef.current.customerName)
      : null;
    applyLocalChange(
      (prev) => ({
        ...prev,
        partyId: cleanId,
        customerName: nextName,
        ...(nextCandidates && nextCandidates.length > 0 ? { candidatePartyIds: nextCandidates } : {}),
      }),
      { syncQueueLinks: true },
    );
  }

  function handleSelectProject(projectId: string | null) {
    const cleanId = normalizeWrapupUuid(projectId);
    const shouldTrackCandidates = !normalizeWrapupUuid(recordingServerMeetingId);
    let nextCandidates: string[] | undefined;
    if (shouldTrackCandidates) {
      addCandidateUuid(candidateProjectIdsRef.current, wrapupStateRef.current.projectId);
      nextCandidates = addCandidateUuid(candidateProjectIdsRef.current, cleanId);
    }
    const nextName = cleanId
      ? resolveWrapupTargetLabel(cleanId, projectTargets, wrapupStateRef.current.projectName)
      : null;
    applyLocalChange(
      (prev) => ({
        ...prev,
        projectId: cleanId,
        projectName: nextName,
        ...(nextCandidates && nextCandidates.length > 0
          ? { candidateProjectIds: nextCandidates }
          : {}),
      }),
      { syncQueueLinks: true },
    );
  }

  function handleToggleNote(noteId: string) {
    const validIds = capturedNotes.map((n) => n.id);
    applyLocalChange((prev) => ({
      ...prev,
      excludedNoteIds: toggleExcludedNoteId(prev.excludedNoteIds, noteId, validIds),
    }));
  }

  function handleChangeNextStep(rawText: string) {
    if (!hydratedRef.current) return;
    if (!isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId })) {
      cancelPendingNextStepSave();
      onCloseRef.current();
      return;
    }
    setNextStepInput(rawText);
    const sanitized = sanitizeWrapupNextStepInput(rawText);
    const next: PostRecordWrapupState = {
      ...wrapupStateRef.current,
      nextStepText: sanitized,
      updatedAtMs: Date.now(),
    };
    wrapupStateRef.current = next;
    setWrapupState(next);
    setFeedback(null);

    // Debounce Keychain writes (matching live notes at 250ms) so fast typing does not queue
    // a backlog of full-cache rewrites before Close or Complete.
    pendingNextStepPersistRef.current = next;
    if (nextStepSaveTimerRef.current !== null) {
      clearTimeout(nextStepSaveTimerRef.current);
    }
    const scheduledScopeKey = scopeKeyRef.current;
    const scheduledEpoch = wrapupCache.epoch();
    nextStepSaveTimerRef.current = setTimeout(() => {
      nextStepSaveTimerRef.current = null;
      const toPersist = pendingNextStepPersistRef.current;
      pendingNextStepPersistRef.current = null;
      if (
        !toPersist ||
        !mountedRef.current ||
        scopeKeyRef.current !== scheduledScopeKey ||
        wrapupCache.epoch() !== scheduledEpoch ||
        !isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId })
      ) {
        return;
      }
      const latest = mergePendingNextStep(wrapupStateRef.current, toPersist);
      wrapupStateRef.current = latest;
      void persistWrapup(latest);
    }, NEXT_STEP_SAVE_DEBOUNCE_MS);
  }

  function handleSelectChannel(channel: WrapupFollowupChannel) {
    if (!hydratedRef.current || wrapupState.channel === channel) return;
    applyLocalChange((prev) => ({
      ...prev,
      channel,
    }));
  }

  async function handleSyncLinksToServer() {
    if (
      !hydratedRef.current ||
      busyRef.current ||
      isReadOnly ||
      role === 'viewer' ||
      !effectiveServerMeetingId ||
      pendingSyncs.length === 0
    ) {
      return;
    }
    if (!isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId })) {
      cancelPendingNextStepSave();
      onCloseRef.current();
      return;
    }

    cancelPendingNextStepSave();
    const startEpoch = wrapupCache.epoch();
    const activeScopeKey = scopeKeyRef.current;
    const seq = ++actionSeqRef.current;
    busyRef.current = true;
    setBusyAction('sync');
    setFeedback(null);

    let nextSyncedPartyId = wrapupStateRef.current.syncedPartyId;
    let nextSyncedProjectId = wrapupStateRef.current.syncedProjectId;
    let resolvedPartyOrigin = wrapupStateRef.current.initialPartyId;
    let resolvedProjectOrigin = wrapupStateRef.current.initialProjectId;
    let anyFailed = false;
    let listSucceeded = false;
    let conflictMsg: string | null = null;
    let effectiveOps = pendingSyncs;

    try {
      const client = onSyncLink ? null : clientFor(serverUrl);

      if (onSyncLink) {
        for (const op of pendingSyncs) {
          if (!isStillValid(activeScopeKey, startEpoch, seq)) return;
          const outcome = await onSyncLink({
            meetingId: effectiveServerMeetingId,
            kind: op.kind,
            action: op.action,
            targetId: op.targetId,
            previousTargetId: op.previousTargetId,
          });
          if (!isStillValid(activeScopeKey, startEpoch, seq)) return;
          if (outcome.ok) {
            if (op.kind === 'party') {
              nextSyncedPartyId = op.targetId;
              resolvedPartyOrigin = op.targetId;
            }
            if (op.kind === 'project') {
              nextSyncedProjectId = op.targetId;
              resolvedProjectOrigin = op.targetId;
            }
          } else {
            anyFailed = true;
            if (outcome.authBlocked) {
              onCloseRef.current();
              return;
            }
            if (outcome.code === 'MEETING_HAS_PROJECT') {
              conflictMsg = copy(
                locale,
                'Cuộc họp này đã được gắn một dự án khác trên máy chủ.',
                'This meeting is already linked to another project on the server.',
              );
            }
          }
        }
      } else {
        const linksApi = client?.meetings?.links;
        const listFn = linksApi?.list;
        const removeFn = linksApi?.remove;
        const addFn = linksApi?.add;
        const needsList = pendingSyncs.some((op) => op.action !== 'add');

        type ExistingLink = { id: string; kind: string; targetId: string };
        let serverLinks: ExistingLink[] | null = null;

        if (typeof listFn === 'function') {
          try {
            const listed = await listFn({ meetingId: effectiveServerMeetingId });
            if (!isStillValid(activeScopeKey, startEpoch, seq)) return;
            serverLinks = Array.isArray(listed)
              ? listed
                  .filter(
                    (l) =>
                      Boolean(l) &&
                      typeof l.id === 'string' &&
                      typeof l.kind === 'string' &&
                      typeof l.targetId === 'string',
                  )
                  .map((l) => ({ id: l.id, kind: l.kind, targetId: l.targetId }))
              : [];
            listSucceeded = true;
            // If links were not yet reconciled, resolve the candidate-scoped baseline from the
            // fresh server list and recompute effectiveOps so manual sync never misses a link
            // attached by the uploader or falsely marks an unreconciled meeting reconciled (#13131).
            if (!wrapupStateRef.current.linksReconciled) {
              const resolved = resolveReconciledServerLinkTargets({
                rows: serverLinks,
                current: wrapupStateRef.current,
                recordingPartyId,
                recordingProjectId,
                candidatePartyIds: candidatePartyIdsRef.current,
                candidateProjectIds: candidateProjectIdsRef.current,
              });
              resolvedPartyOrigin = resolved.partyId;
              resolvedProjectOrigin = resolved.projectId;
              nextSyncedPartyId = resolved.partyId;
              nextSyncedProjectId = resolved.projectId;
              effectiveOps = computePendingWrapupLinkSyncs({
                serverMeetingId: effectiveServerMeetingId,
                partyId: wrapupStateRef.current.partyId,
                projectId: wrapupStateRef.current.projectId,
                initialPartyId: resolved.partyId,
                initialProjectId: resolved.projectId,
                syncedPartyId: resolved.partyId,
                syncedProjectId: resolved.projectId,
                linksReconciled: true,
              });
            }
          } catch (err) {
            if (!isStillValid(activeScopeKey, startEpoch, seq)) return;
            if (isAuthBlockingError(err) || isStepUpRequired(err) || isMfaRequired(err)) {
              void session.reportKernelError(err);
              onCloseRef.current();
              return;
            }
            if (needsList) {
              anyFailed = true;
            }
          }
        } else if (needsList) {
          anyFailed = true;
        }

        if (!anyFailed) {
          for (const op of effectiveOps) {
            if (!isStillValid(activeScopeKey, startEpoch, seq)) return;
            let opFailed = false;

            // Step 1: Remove superseded/cleared links before adding a replacement so we never
            // leave stale Customer links or trigger MEETING_HAS_PROJECT on Project changes.
            if (op.action === 'replace' || op.action === 'remove') {
              if (!serverLinks || typeof removeFn !== 'function') {
                anyFailed = true;
                continue;
              }
              const toRemove = serverLinks.filter((link) => {
                if (link.kind !== op.kind) return false;
                const linkTarget = normalizeWrapupUuid(link.targetId);
                if (op.kind === 'project') {
                  if (op.action === 'replace') {
                    return linkTarget !== op.targetId;
                  }
                  return op.previousTargetId !== null && linkTarget === op.previousTargetId;
                }
                return op.previousTargetId !== null && linkTarget === op.previousTargetId;
              });

              for (const stale of toRemove) {
                if (!isStillValid(activeScopeKey, startEpoch, seq)) return;
                try {
                  await removeFn({ meetingId: effectiveServerMeetingId, linkId: stale.id });
                  if (!isStillValid(activeScopeKey, startEpoch, seq)) return;
                  serverLinks = serverLinks.filter((l) => l.id !== stale.id);
                } catch (err) {
                  if (!isStillValid(activeScopeKey, startEpoch, seq)) return;
                  if (isAuthBlockingError(err) || isStepUpRequired(err) || isMfaRequired(err)) {
                    void session.reportKernelError(err);
                    onCloseRef.current();
                    return;
                  }
                  opFailed = true;
                  anyFailed = true;
                  break;
                }
              }

              if (opFailed) continue;
              // Record that the old link is removed even if a subsequent add fails.
              if (op.kind === 'party') {
                nextSyncedPartyId = null;
                resolvedPartyOrigin = null;
              } else {
                nextSyncedProjectId = null;
                resolvedProjectOrigin = null;
              }
            }

            // Step 2: Add desired target link if non-null and not already present on the server.
            if (op.targetId !== null) {
              const alreadyLinked =
                serverLinks?.some(
                  (link) =>
                    link.kind === op.kind && normalizeWrapupUuid(link.targetId) === op.targetId,
                ) ?? false;

              if (!alreadyLinked) {
                if (typeof addFn !== 'function') {
                  anyFailed = true;
                  continue;
                }
                try {
                  const created = await addFn({
                    meetingId: effectiveServerMeetingId,
                    kind: op.kind,
                    targetId: op.targetId,
                  });
                  if (!isStillValid(activeScopeKey, startEpoch, seq)) return;
                  if (serverLinks) {
                    const createdId =
                      created && typeof (created as { id?: unknown }).id === 'string'
                        ? (created as { id: string }).id
                        : `added-${op.kind}-${op.targetId}`;
                    serverLinks = [
                      ...serverLinks,
                      { id: createdId, kind: op.kind, targetId: op.targetId },
                    ];
                  }
                } catch (err) {
                  if (!isStillValid(activeScopeKey, startEpoch, seq)) return;
                  if (isAuthBlockingError(err) || isStepUpRequired(err) || isMfaRequired(err)) {
                    void session.reportKernelError(err);
                    onCloseRef.current();
                    return;
                  }
                  const { code } = readErrorCodeAndStatus(err);
                  anyFailed = true;
                  if (code === 'MEETING_HAS_PROJECT') {
                    conflictMsg = copy(
                      locale,
                      'Cuộc họp này đã được gắn một dự án khác trên máy chủ.',
                      'This meeting is already linked to another project on the server.',
                    );
                  }
                  continue;
                }
              }

              if (op.kind === 'party') {
                nextSyncedPartyId = op.targetId;
                resolvedPartyOrigin = op.targetId;
              } else {
                nextSyncedProjectId = op.targetId;
                resolvedProjectOrigin = op.targetId;
              }
            }
          }
        }
      }

      if (!isStillValid(activeScopeKey, startEpoch, seq)) return;

      const markReconciled =
        !anyFailed &&
        (Boolean(onSyncLink) || listSucceeded || wrapupStateRef.current.linksReconciled);
      const updated: PostRecordWrapupState = {
        ...(markReconciled
          ? withoutLinkCandidates(wrapupStateRef.current)
          : wrapupStateRef.current),
        serverMeetingId: effectiveServerMeetingId,
        initialPartyId: resolvedPartyOrigin,
        initialProjectId: resolvedProjectOrigin,
        syncedPartyId: nextSyncedPartyId,
        syncedProjectId: nextSyncedProjectId,
        linksReconciled: markReconciled || wrapupStateRef.current.linksReconciled,
        updatedAtMs: Date.now(),
      };
      if (markReconciled) {
        clearReconcileRetryTimer();
        candidatePartyIdsRef.current.clear();
        candidateProjectIdsRef.current.clear();
      }
      wrapupStateRef.current = updated;
      setWrapupState(updated);
      await persistWrapup(updated);

      if (!isStillValid(activeScopeKey, startEpoch, seq)) return;
      if (anyFailed) {
        setFeedback({
          tone: conflictMsg ? 'warn' : 'danger',
          text:
            conflictMsg ??
            copy(
              locale,
              'Chưa đồng bộ được liên kết lên máy chủ. Lựa chọn vẫn được lưu ngoại tuyến.',
              'Could not sync links to the server. Your selection remains saved offline.',
            ),
        });
      } else {
        setFeedback({
          tone: 'info',
          text: copy(
            locale,
            'Đã đồng bộ liên kết Khách hàng / Dự án lên cuộc họp.',
            'Synced Customer / Project links to the meeting.',
          ),
        });
      }
    } finally {
      if (actionSeqRef.current === seq) {
        busyRef.current = false;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  }

  async function handleShare() {
    if (!hydratedRef.current || busyRef.current || role === 'viewer' || !draft.shareText) return;
    if (!isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId })) {
      cancelPendingNextStepSave();
      onCloseRef.current();
      return;
    }
    void flushPendingNextStepSave();
    const startEpoch = wrapupCache.epoch();
    const activeScopeKey = scopeKeyRef.current;
    const seq = ++actionSeqRef.current;
    busyRef.current = true;
    setBusyAction('share');
    setFeedback(null);

    try {
      const outcome = await sharePort.shareText({
        title: draft.shareTitle,
        message: draft.shareText,
      });
      if (!isStillValid(activeScopeKey, startEpoch, seq)) return;
      if (outcome === 'unavailable') {
        setFeedback({
          tone: 'danger',
          text: copy(
            locale,
            'Không thể mở hộp chia sẻ trên thiết bị này.',
            'Could not open the share sheet on this device.',
          ),
        });
      } else if (outcome === 'shared') {
        setFeedback({
          tone: 'info',
          text: copy(
            locale,
            'Đã mở hộp chia sẻ bản nháp sau cuộc họp.',
            'Opened share sheet with the follow-up draft.',
          ),
        });
      }
    } catch {
      if (!isStillValid(activeScopeKey, startEpoch, seq)) return;
      setFeedback({
        tone: 'danger',
        text: copy(
          locale,
          'Không thể mở hộp chia sẻ trên thiết bị này.',
          'Could not open the share sheet on this device.',
        ),
      });
    } finally {
      if (actionSeqRef.current === seq) {
        busyRef.current = false;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  }

  async function handleCopy() {
    if (!hydratedRef.current || busyRef.current || role === 'viewer' || !draft.shareText) return;
    if (!isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId })) {
      cancelPendingNextStepSave();
      onCloseRef.current();
      return;
    }
    void flushPendingNextStepSave();
    const startEpoch = wrapupCache.epoch();
    const activeScopeKey = scopeKeyRef.current;
    const seq = ++actionSeqRef.current;
    busyRef.current = true;
    setBusyAction('copy');
    setFeedback(null);

    try {
      const copied = await sharePort.copyText(draft.shareText);
      if (!isStillValid(activeScopeKey, startEpoch, seq)) return;
      setFeedback(
        copied
          ? {
              tone: 'info',
              text: copy(
                locale,
                'Đã sao chép bản nháp đã lọc thông tin nhạy cảm.',
                'Copied PII-scrubbed follow-up draft.',
              ),
            }
          : {
              tone: 'danger',
              text: copy(
                locale,
                'Không thể sao chép vào bộ nhớ tạm.',
                'Could not copy to clipboard.',
              ),
            },
      );
    } catch {
      if (!isStillValid(activeScopeKey, startEpoch, seq)) return;
      setFeedback({
        tone: 'danger',
        text: copy(
          locale,
          'Không thể sao chép vào bộ nhớ tạm.',
          'Could not copy to clipboard.',
        ),
      });
    } finally {
      if (actionSeqRef.current === seq) {
        busyRef.current = false;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  }

  async function handleCompleteWrapup() {
    if (!hydratedRef.current || busyRef.current || role === 'viewer') return;
    if (!isSessionActiveForWrapupScope({ serverUrl, orgSlug, userId })) {
      cancelPendingNextStepSave();
      onCloseRef.current();
      return;
    }
    cancelPendingNextStepSave();
    const startEpoch = wrapupCache.epoch();
    const activeScopeKey = scopeKeyRef.current;
    const seq = ++actionSeqRef.current;
    busyRef.current = true;
    setBusyAction('complete');

    const nowMs = Date.now();
    const completed: PostRecordWrapupState = {
      ...wrapupStateRef.current,
      nextStepText: sanitizeWrapupNextStepInput(nextStepInput),
      status: 'completed',
      updatedAtMs: nowMs,
      completedAtMs: nowMs,
    };
    wrapupStateRef.current = completed;
    setWrapupState(completed);

    try {
      const saved = await persistWrapup(completed);
      if (!isStillValid(activeScopeKey, startEpoch, seq)) return;
      if (!saved) {
        setFeedback({
          tone: 'danger',
          text: copy(
            locale,
            'Không thể lưu trạng thái chốt việc ngoại tuyến. Vui lòng thử lại.',
            'Could not save offline wrap-up completion. Please try again.',
          ),
        });
        return;
      }
      onCloseRef.current();
    } finally {
      if (actionSeqRef.current === seq) {
        busyRef.current = false;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  }

  const controlsDisabled = !hydrated || busyAction !== null;

  const scrubbedSummary = draft.scrubbedCategories
    .map((cat) => wrapupPiiCategoryLabel(cat, locale))
    .join(', ');

  const sheetBody = (
    <ScrollView
      testID="post-record-wrapup-sheet"
      style={{ backgroundColor: palette.background }}
      contentContainerStyle={styles.scrollContent}
    >
      <View style={styles.row}>
        <Title>{copy(locale, 'Chốt việc 30 giây sau ghi âm', '30-second post-record wrap-up')}</Title>
        <Badge
          label={
            wrapupState.status === 'completed'
              ? copy(locale, 'Đã chốt việc', 'Completed')
              : copy(locale, 'Ngoại tuyến sẵn sàng', 'Offline-ready')
          }
          tone={wrapupState.status === 'completed' ? 'success' : 'info'}
        />
      </View>

      <Body tone="muted">
        {copy(
          locale,
          `Cuộc họp: ${sanitizeHermesDisplayLine(recording.title)}`,
          `Meeting: ${sanitizeHermesDisplayLine(recording.title)}`,
        )}
      </Body>

      {/* 1. Confirm / Link Customer & Project */}
      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
        ]}
      >
        <SectionHeading>
          {copy(locale, '1. Xác nhận Khách hàng & Dự án', '1. Confirm Customer & Project')}
        </SectionHeading>

        {partyTargets.length > 0 ? (
          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {copy(locale, 'Khách hàng', 'Customer')}
            </Text>
            <View style={styles.actionsRow}>
              <ChoiceChip
                label={copy(locale, 'Chưa chọn', 'None')}
                accessibilityLabel={copy(locale, 'Khách hàng: Chưa chọn', 'Customer: None')}
                selected={wrapupState.partyId === null}
                disabled={controlsDisabled}
                onPress={() => handleSelectParty(null)}
              />
              {partyTargets.map((target) => {
                const selected = normalizeWrapupUuid(target.id) === wrapupState.partyId;
                return (
                  <ChoiceChip
                    key={target.id}
                    label={target.name}
                    accessibilityLabel={copy(
                      locale,
                      `Khách hàng: ${target.name}`,
                      `Customer: ${target.name}`,
                    )}
                    selected={selected}
                    disabled={controlsDisabled}
                    onPress={() => handleSelectParty(selected ? null : target.id)}
                  />
                );
              })}
            </View>
          </View>
        ) : null}

        {projectTargets.length > 0 ? (
          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {copy(locale, 'Dự án', 'Project')}
            </Text>
            <View style={styles.actionsRow}>
              <ChoiceChip
                label={copy(locale, 'Chưa chọn', 'None')}
                accessibilityLabel={copy(locale, 'Dự án: Chưa chọn', 'Project: None')}
                selected={wrapupState.projectId === null}
                disabled={controlsDisabled}
                onPress={() => handleSelectProject(null)}
              />
              {projectTargets.map((target) => {
                const selected = normalizeWrapupUuid(target.id) === wrapupState.projectId;
                return (
                  <ChoiceChip
                    key={target.id}
                    label={target.name}
                    accessibilityLabel={copy(
                      locale,
                      `Dự án: ${target.name}`,
                      `Project: ${target.name}`,
                    )}
                    selected={selected}
                    disabled={controlsDisabled}
                    onPress={() => handleSelectProject(selected ? null : target.id)}
                  />
                );
              })}
            </View>
          </View>
        ) : null}

        {partyTargets.length === 0 && projectTargets.length === 0 ? (
          <View style={{ gap: 4 }}>
            {customerLabel ? (
              <Body>
                {copy(locale, `Khách hàng đã chọn: ${customerLabel}`, `Selected customer: ${customerLabel}`)}
              </Body>
            ) : null}
            {projectLabel ? (
              <Body>
                {copy(locale, `Dự án đã chọn: ${projectLabel}`, `Selected project: ${projectLabel}`)}
              </Body>
            ) : null}
            <Body tone="muted">
              {copy(
                locale,
                'Danh sách Khách hàng và Dự án sẽ tải khi trực tuyến. Mọi thay đổi vẫn được lưu ngoại tuyến.',
                'Customer and Project lists load when online. Your wrap-up state stays saved offline.',
              )}
            </Body>
          </View>
        ) : null}

        {effectiveServerMeetingId && pendingSyncs.length > 0 && !isReadOnly ? (
          <Pressable
            testID="wrapup-sync-links-button"
            accessibilityRole="button"
            accessibilityLabel={copy(
              locale,
              'Đồng bộ liên kết Khách hàng và Dự án lên cuộc họp',
              'Sync Customer and Project links to meeting',
            )}
            accessibilityState={{ disabled: controlsDisabled, busy: busyAction === 'sync' }}
            disabled={controlsDisabled}
            onPress={() => void handleSyncLinksToServer()}
            style={{
              minHeight: 48,
              minWidth: 48,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: palette.primary,
              backgroundColor: palette.background,
              paddingHorizontal: 14,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: controlsDisabled ? 0.55 : 1,
            }}
          >
            <Text style={[styles.buttonText, { color: palette.primary }]}>
              {busyAction === 'sync'
                ? copy(locale, 'Đang đồng bộ liên kết...', 'Syncing links...')
                : copy(locale, 'Đồng bộ liên kết lên cuộc họp', 'Sync links to meeting')}
            </Text>
          </Pressable>
        ) : null}

        {effectiveServerMeetingId && pendingSyncs.length > 0 && isReadOnly ? (
          <Body tone="muted">
            {copy(
              locale,
              'Đang ngoại tuyến: liên kết đã lưu sẵn và có thể đồng bộ 1 chạm khi có mạng.',
              'Offline: links are saved locally and ready for 1-tap sync when back online.',
            )}
          </Body>
        ) : null}
      </View>

      {/* 2. Review & Check Off Captured Notes / Markers */}
      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
        ]}
      >
        <SectionHeading>
          {copy(
            locale,
            `2. Chọn ghi chú đưa vào tin nhắn (${draft.includedNotesCount}/${capturedNotes.length})`,
            `2. Review captured notes (${draft.includedNotesCount}/${capturedNotes.length})`,
          )}
        </SectionHeading>

        {capturedNotes.length === 0 ? (
          <Body tone="muted">
            {copy(
              locale,
              'Chưa có ghi chú trong lúc ghi âm. Bạn có thể nhập nhanh bước tiếp theo bên dưới.',
              'No live notes were captured during recording. You can add a quick next step below.',
            )}
          </Body>
        ) : (
          <View style={{ gap: 6 }}>
            {capturedNotes.map((note) => {
              const checked = !wrapupState.excludedNoteIds.includes(note.id);
              return (
                <View key={note.key} style={{ gap: 4 }}>
                  <View style={styles.actionsRow}>
                    <Badge label={note.timestampLabel} tone="info" />
                  </View>
                  <CheckboxRow
                    label={note.text}
                    checked={checked}
                    disabled={controlsDisabled}
                    onToggle={() => handleToggleNote(note.id)}
                  />
                </View>
              );
            })}
          </View>
        )}

        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {copy(locale, 'Bước tiếp theo (tùy chọn)', 'Quick next step (optional)')}
          </Text>
          <TextInput
            testID="wrapup-next-step-input"
            accessibilityLabel={copy(
              locale,
              'Nhập bước tiếp theo sau cuộc họp',
              'Enter next step after meeting',
            )}
            value={nextStepInput}
            onChangeText={handleChangeNextStep}
            onBlur={() => void flushPendingNextStepSave()}
            maxLength={WRAPUP_NEXT_STEP_MAX_CHARS}
            placeholder={copy(
              locale,
              'Ví dụ: Gửi báo giá cập nhật trước 17h thứ Năm',
              'e.g. Send updated quote by Thursday 5 PM',
            )}
            placeholderTextColor={palette.muted}
            editable={!controlsDisabled}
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
      </View>

      {/* 3. PII-Scrubbed Zalo / Email Draft Preview */}
      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
        ]}
      >
        <View style={styles.row}>
          <SectionHeading>
            {copy(locale, '3. Bản nháp cảm ơn / chốt việc', '3. Follow-up draft preview')}
          </SectionHeading>
          {draft.channel === 'zalo' ? (
            <Badge
              label={`${draft.charCount}/${WRAPUP_ZALO_MAX_CHARS}`}
              tone={draft.clamped ? 'warn' : 'info'}
            />
          ) : null}
        </View>

        <View style={styles.actionsRow}>
          <ChoiceChip
            label="Zalo"
            accessibilityLabel={copy(locale, 'Định dạng Zalo', 'Zalo format')}
            selected={wrapupState.channel === 'zalo'}
            disabled={controlsDisabled}
            onPress={() => handleSelectChannel('zalo')}
          />
          <ChoiceChip
            label="Email"
            accessibilityLabel={copy(locale, 'Định dạng Email', 'Email format')}
            selected={wrapupState.channel === 'email'}
            disabled={controlsDisabled}
            onPress={() => handleSelectChannel('email')}
          />
        </View>

        {draft.piiScrubbed ? (
          <View
            testID="wrapup-pii-scrubbed-badge"
            accessibilityLiveRegion="polite"
            style={{ gap: 6 }}
          >
            <Badge
              label={copy(
                locale,
                'Đã ẩn thông tin nhạy cảm',
                'Sensitive info scrubbed',
              )}
              tone="warn"
            />
            <Banner tone="warn">
              <Body tone="warning">
                {copy(
                  locale,
                  `Đã tự động ẩn ${draft.redactionCount} mục nhạy cảm (${scrubbedSummary}) trước khi hiển thị và chia sẻ.`,
                  `Automatically scrubbed ${draft.redactionCount} sensitive item(s) (${scrubbedSummary}) before display and sharing.`,
                )}
              </Body>
            </Banner>
          </View>
        ) : null}

        {draft.clamped ? (
          <Body tone="warning">
            {copy(
              locale,
              `Bản nháp Zalo đã được rút gọn về tối đa ${WRAPUP_ZALO_MAX_CHARS} ký tự.`,
              `Zalo draft was trimmed to the ${WRAPUP_ZALO_MAX_CHARS}-character limit.`,
            )}
          </Body>
        ) : null}

        <View
          testID="wrapup-draft-preview"
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.background, gap: 6 },
          ]}
        >
          {draft.subject ? (
            <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
              {copy(locale, `Tiêu đề: ${draft.subject}`, `Subject: ${draft.subject}`)}
            </Text>
          ) : null}
          <Text style={[styles.body, { color: palette.text }]}>{draft.body}</Text>
        </View>

        <Body tone="muted">
          {copy(
            locale,
            'Ludy không tự gửi tin nhắn. Bạn kiểm tra nội dung rồi chạm Chia sẻ hoặc Sao chép.',
            'Ludy never auto-sends messages. Review the draft and tap Share or Copy.',
          )}
        </Body>

        <View style={styles.actionsRow}>
          <Pressable
            testID="wrapup-share-button"
            accessibilityRole="button"
            accessibilityLabel={copy(
              locale,
              'Chia sẻ bản nháp sau cuộc họp',
              'Share follow-up draft',
            )}
            accessibilityState={{
              disabled: controlsDisabled || !draft.shareText,
              busy: busyAction === 'share',
            }}
            disabled={controlsDisabled || !draft.shareText}
            onPress={() => void handleShare()}
            style={{
              minHeight: 48,
              minWidth: 48,
              borderRadius: 10,
              backgroundColor: palette.primary,
              paddingHorizontal: 16,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: controlsDisabled || !draft.shareText ? 0.55 : 1,
            }}
          >
            <Text style={[styles.buttonText, { color: palette.primaryText }]}>
              {copy(locale, 'Chia sẻ', 'Share')}
            </Text>
          </Pressable>

          <Pressable
            testID="wrapup-copy-button"
            accessibilityRole="button"
            accessibilityLabel={copy(
              locale,
              'Sao chép bản nháp sau cuộc họp',
              'Copy follow-up draft',
            )}
            accessibilityState={{
              disabled: controlsDisabled || !draft.shareText,
              busy: busyAction === 'copy',
            }}
            disabled={controlsDisabled || !draft.shareText}
            onPress={() => void handleCopy()}
            style={{
              minHeight: 48,
              minWidth: 48,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: palette.border,
              backgroundColor: palette.background,
              paddingHorizontal: 16,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: controlsDisabled || !draft.shareText ? 0.55 : 1,
            }}
          >
            <Text style={[styles.buttonText, { color: palette.text }]}>
              {copy(locale, 'Sao chép', 'Copy')}
            </Text>
          </Pressable>
        </View>
      </View>

      {feedback ? (
        <View
          accessibilityLiveRegion={feedback.tone === 'danger' ? 'assertive' : 'polite'}
          {...(feedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
        >
          <Banner tone={feedback.tone}>
            <Body
              tone={
                feedback.tone === 'danger'
                  ? 'danger'
                  : feedback.tone === 'warn'
                    ? 'warning'
                    : 'normal'
              }
            >
              {feedback.text}
            </Body>
          </Banner>
        </View>
      ) : null}

      <PrimaryButton
        label={copy(locale, 'Hoàn tất chốt việc', 'Complete wrap-up')}
        accessibilityLabel={copy(
          locale,
          'Hoàn tất chốt việc 30 giây sau ghi âm',
          'Complete 30-second post-record wrap-up',
        )}
        busy={busyAction === 'complete'}
        disabled={controlsDisabled}
        onPress={() => void handleCompleteWrapup()}
      />

      <SecondaryButton
        label={copy(locale, 'Đóng', 'Close')}
        accessibilityLabel={copy(
          locale,
          'Đóng bảng chốt việc và giữ tiến độ ngoại tuyến',
          'Close wrap-up sheet and keep offline progress',
        )}
        disabled={busyAction !== null}
        onPress={handleCloseSheet}
      />
    </ScrollView>
  );

  let ModalComponent: (typeof RN)['Modal'] | undefined;
  try {
    ModalComponent = RN.Modal;
  } catch {
    ModalComponent = undefined;
  }
  if (ModalComponent) {
    return (
      <ModalComponent visible animationType="slide" onRequestClose={handleCloseSheet}>
        {sheetBody}
      </ModalComponent>
    );
  }
  return sheetBody;
}
