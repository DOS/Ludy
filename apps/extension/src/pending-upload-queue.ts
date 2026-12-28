// SPDX-License-Identifier: AGPL-3.0-only
// Automatic background pending-recording retry queue (#13393).
// Drains IndexedDB pending recordings strictly scoped to the currently authenticated, verified org/account
// (orgId + apiAddress + tokenId, meetings enabled, never active RECORDING_KEY, never cross-org or signed-out).
// Runs sequentially with a per-recording mutex, bounded exponential backoff for transient errors,
// immediate stop on hard/auth errors, and live session-only status snapshots for the popup UI.
import type { ChunkStore, RecordingMeta } from '@ludy/meeting-recorder';
import {
  PENDING_UPLOAD_STATUS_SESSION_KEY,
  type PendingUploadItemPhase,
  type PendingUploadItemStatus,
  type PendingUploadQueueSnapshot,
  type RecordingScope,
} from './messages.ts';
import type { SessionStorageLike } from './live-notes-session.ts';
import type { UploadSavedDetailedResult } from './capture-run.ts';

export const PENDING_UPLOAD_RETRY_DELAYS_MS: readonly number[] = Object.freeze([
  2_000,
  4_000,
  8_000,
  16_000,
  32_000,
]);

const MAX_RETRY_AFTER_CLAMP_MS = 60_000;
const MAX_TRACKED_ITEMS = 64;
const UNSAFE_RECORD_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export type PendingUploadTriggerReason = 'startup' | 'popup_open' | 'online' | 'post_stop' | 'retry_one' | 'timer';

export interface ActivePendingUploadScope {
  orgId: string;
  apiAddress: string;
  appAddress: string;
  token: string;
  tokenId: string;
}

export interface PendingUploadQueueDeps {
  getStore: () => ChunkStore | null;
  getSessionArea: () => SessionStorageLike | null | undefined;
  // Resolves the currently active, verified account scope (only when signed in + meetings enabled).
  // When requireVerifiedTokenId is true and the account lacks a cached tokenId, the implementation may call /me.
  resolveActiveScope: (options?: { resolveMissingTokenId?: boolean }) => Promise<ActivePendingUploadScope | null>;
  isScopeStillActive: (scope: ActivePendingUploadScope) => Promise<boolean>;
  readActiveRecordingMeetingId: () => Promise<string | null>;
  readPendingScopes: (meetingIds: readonly string[]) => Promise<Record<string, RecordingScope | null>>;
  scopeMatchesActive: (storedScope: RecordingScope, activeScope: ActivePendingUploadScope) => boolean;
  resolveUploadMode: (scope: ActivePendingUploadScope, signal: AbortSignal) => Promise<'presigned' | 'direct'>;
  uploadRecording: (
    store: ChunkStore,
    scope: ActivePendingUploadScope,
    uploads: 'presigned' | 'direct',
    meta: RecordingMeta,
    signal: AbortSignal,
  ) => Promise<UploadSavedDetailedResult>;
  onUploaded?: (meta: RecordingMeta, scope: ActivePendingUploadScope) => Promise<void> | void;
  onPermanentEmpty?: (meta: RecordingMeta, scope: ActivePendingUploadScope) => Promise<void> | void;
  now?: () => number;
  retryDelaysMs?: readonly number[];
}

export interface PendingUploadQueueController {
  // Triggers a drain cycle and returns the immediate queue snapshot once initial eligible items are marked.
  trigger(reason: PendingUploadTriggerReason): Promise<PendingUploadQueueSnapshot>;
  // Explicitly retries a specific pending recording (e.g. user clicked "Upload again" fallback).
  retryOne(recordingId: string): Promise<PendingUploadQueueSnapshot>;
  // Aborts and awaits any in-flight upload for recordingId before the caller discards it.
  cancelRecording(recordingId: string): Promise<PendingUploadQueueSnapshot>;
  // Aborts any active upload, clears timers/retry state, and wipes session status on sign-out / org switch / token rotation.
  resetForScopeChange(): Promise<void>;
  getSnapshot(): PendingUploadQueueSnapshot;
  // Exposed for deterministic testing: resolves once any active drain loop finishes.
  waitForIdle(): Promise<void>;
}

type FailureStopKind = 'none' | 'hard' | 'auth' | 'transient_exhausted';

interface TrackedItemState {
  id: string;
  meetingId: string;
  phase: PendingUploadItemPhase;
  attempts: number;
  nextRetryAt?: number | undefined;
  message?: string | undefined;
  stopKind: FailureStopKind;
}

function scopeFingerprint(scope: ActivePendingUploadScope): string {
  return `${scope.appAddress}\0${scope.apiAddress}\0${scope.orgId}\0${scope.tokenId}`;
}

function sortOldestFirst(rows: readonly RecordingMeta[]): RecordingMeta[] {
  return [...rows].sort((a, b) => {
    const aStarted = typeof a.startedAt === 'number' && Number.isFinite(a.startedAt) ? a.startedAt : Number.MAX_SAFE_INTEGER;
    const bStarted = typeof b.startedAt === 'number' && Number.isFinite(b.startedAt) ? b.startedAt : Number.MAX_SAFE_INTEGER;
    if (aStarted !== bStarted) return aStarted - bStarted;
    return a.id.localeCompare(b.id);
  });
}

export function createPendingUploadQueue(deps: PendingUploadQueueDeps): PendingUploadQueueController {
  const now = deps.now ?? (() => Date.now());
  const retryDelaysMs =
    deps.retryDelaysMs && deps.retryDelaysMs.length > 0 ? deps.retryDelaysMs : PENDING_UPLOAD_RETRY_DELAYS_MS;

  let currentScope: ActivePendingUploadScope | null = null;
  let currentScopeKey: string | null = null;
  let activeId: string | null = null;
  const items = new Map<string, TrackedItemState>();
  const inFlightIds = new Set<string>();
  const cancelledIds = new Set<string>();
  let activeAbort: AbortController | null = null;
  let activeUploadPromise: Promise<void> | null = null;
  let draining = false;
  let recheckRequested = false;
  let recheckReason: PendingUploadTriggerReason = 'timer';
  let drainPromise: Promise<void> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;

  const clearRetryTimer = (): void => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const buildSnapshot = (): PendingUploadQueueSnapshot => {
    const serializedItems: Record<string, PendingUploadItemStatus> = {};
    let serializedCount = 0;
    const appendEntry = (id: string, entry: TrackedItemState): void => {
      if (serializedCount >= MAX_TRACKED_ITEMS) return;
      if (UNSAFE_RECORD_KEYS.has(id) || Object.hasOwn(serializedItems, id)) return;
      Object.defineProperty(serializedItems, id, {
        value: {
          id: entry.id,
          meetingId: entry.meetingId,
          phase: entry.phase,
          attempts: entry.attempts,
          ...(entry.nextRetryAt !== undefined ? { nextRetryAt: entry.nextRetryAt } : {}),
          ...(entry.message !== undefined ? { message: entry.message } : {}),
        },
        enumerable: true,
        configurable: true,
        writable: true,
      });
      serializedCount += 1;
    };
    if (activeId !== null) {
      const activeEntry = items.get(activeId);
      if (activeEntry) appendEntry(activeId, activeEntry);
    }
    for (const [id, entry] of items.entries()) {
      if (serializedCount >= MAX_TRACKED_ITEMS) break;
      if (entry.phase !== 'queued') appendEntry(id, entry);
    }
    for (const [id, entry] of items.entries()) {
      if (serializedCount >= MAX_TRACKED_ITEMS) break;
      appendEntry(id, entry);
    }
    return {
      orgId: currentScope?.orgId ?? null,
      address: currentScope?.apiAddress ?? null,
      tokenId: currentScope?.tokenId ?? null,
      activeId,
      items: serializedItems,
    };
  };

  const persistSnapshot = async (): Promise<void> => {
    const sessionArea = deps.getSessionArea();
    if (!sessionArea) return;
    try {
      if (items.size === 0 && activeId === null) {
        await sessionArea.remove(PENDING_UPLOAD_STATUS_SESSION_KEY);
      } else {
        await sessionArea.set({ [PENDING_UPLOAD_STATUS_SESSION_KEY]: buildSnapshot() });
      }
    } catch {
      // Session status persistence is best effort and must never block uploads.
    }
  };

  const trackCancelledId = (id: string): void => {
    cancelledIds.delete(id);
    cancelledIds.add(id);
    while (cancelledIds.size > MAX_TRACKED_ITEMS) {
      const oldest = cancelledIds.values().next().value;
      if (oldest === undefined) break;
      cancelledIds.delete(oldest);
    }
  };

  const scheduleNextRetryTimer = (expectedGen: number): void => {
    clearRetryTimer();
    if (expectedGen !== generation) return;
    let earliest: number | null = null;
    for (const entry of items.values()) {
      if (entry.phase !== 'retrying' || entry.nextRetryAt === undefined) continue;
      if (earliest === null || entry.nextRetryAt < earliest) earliest = entry.nextRetryAt;
    }
    if (earliest === null) return;
    const delayMs = Math.max(0, earliest - now());
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (expectedGen !== generation) return;
      void trigger('timer');
    }, delayMs);
  };

  const resetInternalState = (): void => {
    generation += 1;
    clearRetryTimer();
    if (activeAbort) {
      try {
        activeAbort.abort(new DOMException('Scope changed', 'AbortError'));
      } catch {
        // Ignore abort errors.
      }
      activeAbort = null;
    }
    currentScope = null;
    currentScopeKey = null;
    activeId = null;
    items.clear();
    cancelledIds.clear();
    recheckRequested = false;
    recheckReason = 'timer';
  };

  const loadEligibleRecordings = async (
    scope: ActivePendingUploadScope,
    store: ChunkStore,
  ): Promise<RecordingMeta[] | null> => {
    let rows: RecordingMeta[];
    try {
      rows = await store.list(scope.orgId);
    } catch {
      return null;
    }
    if (rows.length === 0) return [];
    const meetingIds = rows.map((row) => row.meetingId);
    let activeMeetingId: string | null;
    let scopesMap: Record<string, RecordingScope | null>;
    let confirmedRows: RecordingMeta[];
    try {
      // Fail closed if reading active recording state, scope bindings, or IndexedDB fails so we never
      // mistake a storage read error for "no active recording" and upload an in-progress capture.
      [activeMeetingId, scopesMap, confirmedRows] = await Promise.all([
        deps.readActiveRecordingMeetingId(),
        deps.readPendingScopes(meetingIds),
        store.list(scope.orgId),
      ]);
    } catch {
      return null;
    }
    const confirmedById = new Set(confirmedRows.map((row) => row.id));
    const eligible: RecordingMeta[] = [];
    for (const row of rows) {
      if (!confirmedById.has(row.id)) continue;
      if (activeMeetingId !== null && row.meetingId === activeMeetingId) continue;
      const storedScope = Object.hasOwn(scopesMap, row.meetingId) ? scopesMap[row.meetingId] : null;
      if (!storedScope || !storedScope.tokenId) continue;
      if (!deps.scopeMatchesActive(storedScope, scope)) continue;
      eligible.push(row);
    }
    return sortOldestFirst(eligible);
  };

  const syncEligibleIntoTrackedState = (
    scope: ActivePendingUploadScope,
    eligible: readonly RecordingMeta[],
    reason: PendingUploadTriggerReason,
  ): void => {
    const nextKey = scopeFingerprint(scope);
    if (currentScopeKey !== nextKey) {
      items.clear();
      clearRetryTimer();
      currentScope = scope;
      currentScopeKey = nextKey;
    } else {
      currentScope = scope;
    }
    const eligibleIds = new Set(eligible.map((row) => row.id));
    for (const id of items.keys()) {
      if (!eligibleIds.has(id) && !inFlightIds.has(id)) {
        items.delete(id);
      }
    }
    // Prune cancelled IDs once the recording is no longer present in IndexedDB.
    for (const id of cancelledIds) {
      if (!eligibleIds.has(id)) {
        cancelledIds.delete(id);
      }
    }
    const currentNow = now();
    for (const row of eligible) {
      if (cancelledIds.has(row.id)) continue;
      const existing = items.get(row.id);
      if (!existing) {
        items.set(row.id, {
          id: row.id,
          meetingId: row.meetingId,
          phase: 'queued',
          attempts: 0,
          stopKind: 'none',
        });
        continue;
      }
      if (reason === 'online') {
        if (existing.phase === 'retrying' || existing.stopKind === 'transient_exhausted') {
          existing.phase = 'queued';
          existing.attempts = 0;
          existing.nextRetryAt = undefined;
          existing.message = undefined;
          existing.stopKind = 'none';
        }
      } else if (existing.phase === 'retrying' && existing.nextRetryAt !== undefined && existing.nextRetryAt <= currentNow) {
        existing.phase = 'queued';
        existing.nextRetryAt = undefined;
      }
    }
  };

  const pickNextRunnable = (eligible: readonly RecordingMeta[], currentNow: number): RecordingMeta | null => {
    for (const row of eligible) {
      if (inFlightIds.has(row.id) || cancelledIds.has(row.id)) continue;
      const state = items.get(row.id);
      if (!state) return row;
      if (state.phase === 'queued') return row;
      if (state.phase === 'retrying' && (state.nextRetryAt === undefined || state.nextRetryAt <= currentNow)) {
        return row;
      }
    }
    return null;
  };

  const runDrain = async (initialReason: PendingUploadTriggerReason, initialGen: number): Promise<void> => {
    let reason: PendingUploadTriggerReason = initialReason;
    const uploadModeCache: { entry: { scopeKey: string; uploads: 'presigned' | 'direct' } | null } = { entry: null };
    try {
      while (initialGen === generation) {
        recheckRequested = false;
        const store = deps.getStore();
        if (!store) return;

        // First resolve scope cheaply; only call /me if a tokenId is missing AND pending rows actually exist.
        let scope = await deps.resolveActiveScope({ resolveMissingTokenId: false }).catch(() => null);
        if (initialGen !== generation) return;
        if (!scope) {
          scope = await deps.resolveActiveScope({ resolveMissingTokenId: true }).catch(() => null);
          if (initialGen !== generation) return;
        }
        if (!scope) {
          if (items.size > 0 || activeId !== null) {
            items.clear();
            activeId = null;
            currentScope = null;
            currentScopeKey = null;
            clearRetryTimer();
            await persistSnapshot();
          }
          return;
        }

        const eligible = await loadEligibleRecordings(scope, store);
        if (initialGen !== generation || eligible === null) return;
        syncEligibleIntoTrackedState(scope, eligible, reason);
        await persistSnapshot();

        if (eligible.length === 0) {
          clearRetryTimer();
          if (!recheckRequested) return;
          reason = 'timer';
          continue;
        }

        const nextRow = pickNextRunnable(eligible, now());
        if (!nextRow) {
          scheduleNextRetryTimer(initialGen);
          if (!recheckRequested) return;
          reason = 'timer';
          continue;
        }

        const scopeStillValidBefore = await deps.isScopeStillActive(scope).catch(() => false);
        if (initialGen !== generation || !scopeStillValidBefore) {
          if (!scopeStillValidBefore) {
            resetInternalState();
            await persistSnapshot();
          }
          return;
        }

        const entry = items.get(nextRow.id) ?? {
          id: nextRow.id,
          meetingId: nextRow.meetingId,
          phase: 'queued' as PendingUploadItemPhase,
          attempts: 0,
          stopKind: 'none' as FailureStopKind,
        };
        items.set(nextRow.id, entry);
        entry.phase = 'uploading';
        entry.nextRetryAt = undefined;
        activeId = nextRow.id;
        inFlightIds.add(nextRow.id);
        const controller = new AbortController();
        activeAbort = controller;
        await persistSnapshot();

        let result: UploadSavedDetailedResult | null = null;
        let scopeLostMidFlight = false;
        const uploadTask = (async (): Promise<void> => {
          try {
            const key = scopeFingerprint(scope);
            let uploads: 'presigned' | 'direct';
            const cached = uploadModeCache.entry;
            if (cached !== null && cached.scopeKey === key) {
              uploads = cached.uploads;
            } else {
              uploads = await deps.resolveUploadMode(scope, controller.signal).catch(() => 'direct' as const);
              if (!controller.signal.aborted && initialGen === generation) {
                uploadModeCache.entry = { scopeKey: key, uploads };
              }
            }
            if (controller.signal.aborted || initialGen !== generation || cancelledIds.has(nextRow.id)) {
              return;
            }
            const stillActive = await deps.isScopeStillActive(scope).catch(() => false);
            if (!stillActive) {
              scopeLostMidFlight = true;
              return;
            }
            if (controller.signal.aborted || initialGen !== generation) {
              return;
            }
            try {
              result = await deps.uploadRecording(store, scope, uploads, nextRow, controller.signal);
            } catch {
              result = { ok: false, message: 'Upload failed', retryable: false, authError: false };
            }
          } finally {
            inFlightIds.delete(nextRow.id);
            if (activeAbort === controller) activeAbort = null;
            if (activeId === nextRow.id) activeId = null;
          }
        })();
        activeUploadPromise = uploadTask;
        try {
          await uploadTask;
        } finally {
          if (activeUploadPromise === uploadTask) activeUploadPromise = null;
        }

        if (initialGen !== generation) return;
        if (scopeLostMidFlight) {
          resetInternalState();
          await persistSnapshot();
          return;
        }
        if (cancelledIds.has(nextRow.id) || controller.signal.aborted) {
          items.delete(nextRow.id);
          await persistSnapshot();
          reason = 'timer';
          continue;
        }

        const outcome: UploadSavedDetailedResult =
          (result as UploadSavedDetailedResult | null) ?? {
            ok: false,
            message: 'Upload failed',
            retryable: false,
            authError: false,
          };
        if (outcome.ok) {
          items.delete(nextRow.id);
          const stillActiveAfter = await deps.isScopeStillActive(scope).catch(() => false);
          if (stillActiveAfter && initialGen === generation) {
            await Promise.resolve(deps.onUploaded?.(nextRow, scope)).catch(() => undefined);
          }
          await persistSnapshot();
          reason = 'timer';
          continue;
        }

        if (outcome.empty) {
          items.delete(nextRow.id);
          const stillActiveAfter = await deps.isScopeStillActive(scope).catch(() => false);
          if (stillActiveAfter && initialGen === generation) {
            await Promise.resolve(deps.onPermanentEmpty?.(nextRow, scope)).catch(() => undefined);
          }
          await persistSnapshot();
          reason = 'timer';
          continue;
        }

        entry.attempts += 1;
        entry.message = outcome.message;
        if (outcome.authError) {
          entry.phase = 'auth_error';
          entry.stopKind = 'auth';
          entry.nextRetryAt = undefined;
          // Pause automatic retries for sibling items in this same scope when credentials failed.
          for (const sibling of items.values()) {
            if (sibling.id !== entry.id && (sibling.phase === 'queued' || sibling.phase === 'retrying')) {
              sibling.phase = 'auth_error';
              sibling.stopKind = 'auth';
              sibling.nextRetryAt = undefined;
            }
          }
          clearRetryTimer();
          await persistSnapshot();
          return;
        }

        if (!outcome.retryable) {
          entry.phase = 'failed';
          entry.stopKind = 'hard';
          entry.nextRetryAt = undefined;
          await persistSnapshot();
          reason = 'timer';
          continue;
        }

        const retryIndex = entry.attempts - 1;
        if (retryIndex < retryDelaysMs.length) {
          const baseDelay = retryDelaysMs[retryIndex]!;
          const retryAfter =
            typeof outcome.retryAfterMs === 'number' && Number.isFinite(outcome.retryAfterMs) && outcome.retryAfterMs > 0
              ? Math.min(MAX_RETRY_AFTER_CLAMP_MS, Math.round(outcome.retryAfterMs))
              : 0;
          const waitMs = Math.max(baseDelay, retryAfter);
          entry.phase = 'retrying';
          entry.stopKind = 'none';
          entry.nextRetryAt = now() + waitMs;
          await persistSnapshot();
          scheduleNextRetryTimer(initialGen);
        } else {
          entry.phase = 'failed';
          entry.stopKind = 'transient_exhausted';
          entry.nextRetryAt = undefined;
          await persistSnapshot();
        }
        reason = 'timer';
      }
    } finally {
      draining = false;
      if (recheckRequested) {
        const nextReason = recheckReason;
        recheckRequested = false;
        recheckReason = 'timer';
        void startDrain(nextReason);
      }
    }
  };

  const startDrain = (reason: PendingUploadTriggerReason): Promise<void> => {
    if (draining) {
      recheckRequested = true;
      recheckReason = reason;
      if (reason === 'online') {
        for (const entry of items.values()) {
          if (entry.phase === 'retrying' || entry.stopKind === 'transient_exhausted') {
            entry.phase = 'queued';
            entry.attempts = 0;
            entry.nextRetryAt = undefined;
            entry.message = undefined;
            entry.stopKind = 'none';
          }
        }
        clearRetryTimer();
      }
      return drainPromise ?? Promise.resolve();
    }
    draining = true;
    const myGen = generation;
    const task = runDrain(reason, myGen).finally(() => {
      if (drainPromise === task) drainPromise = null;
    });
    drainPromise = task;
    return task;
  };

  const primeSnapshotBeforeDrain = async (reason: PendingUploadTriggerReason): Promise<void> => {
    const store = deps.getStore();
    if (!store) return;
    const myGen = generation;
    const scope = await deps.resolveActiveScope({ resolveMissingTokenId: false }).catch(() => null);
    if (!scope || myGen !== generation) return;
    const eligible = await loadEligibleRecordings(scope, store);
    if (myGen !== generation || eligible === null) return;
    syncEligibleIntoTrackedState(scope, eligible, reason);
    await persistSnapshot();
  };

  const trigger = async (reason: PendingUploadTriggerReason): Promise<PendingUploadQueueSnapshot> => {
    const store = deps.getStore();
    if (!store) return buildSnapshot();
    if (reason === 'online') {
      clearRetryTimer();
      for (const entry of items.values()) {
        if (entry.phase === 'retrying' || entry.stopKind === 'transient_exhausted') {
          entry.phase = 'queued';
          entry.attempts = 0;
          entry.nextRetryAt = undefined;
          entry.message = undefined;
          entry.stopKind = 'none';
        }
      }
    }
    if (!draining && (reason === 'popup_open' || reason === 'retry_one')) {
      await primeSnapshotBeforeDrain(reason);
    }
    void startDrain(reason);
    return buildSnapshot();
  };

  const retryOne = async (recordingId: string): Promise<PendingUploadQueueSnapshot> => {
    if (!recordingId || typeof recordingId !== 'string') return buildSnapshot();
    cancelledIds.delete(recordingId);
    const existing = items.get(recordingId);
    if (existing && !inFlightIds.has(recordingId)) {
      existing.phase = 'queued';
      existing.attempts = 0;
      existing.nextRetryAt = undefined;
      existing.message = undefined;
      existing.stopKind = 'none';
      clearRetryTimer();
      await persistSnapshot();
    }
    return trigger('retry_one');
  };

  const cancelRecording = async (recordingId: string): Promise<PendingUploadQueueSnapshot> => {
    if (!recordingId || typeof recordingId !== 'string') return buildSnapshot();
    // Keep recordingId suppressed until IndexedDB no longer lists it (or explicit retryOne / scope reset),
    // preventing drain from re-uploading a recording while popup awaits reportEnded() before store.remove().
    trackCancelledId(recordingId);
    const isCurrentlyActive = activeId === recordingId;
    const waitTask = isCurrentlyActive ? activeUploadPromise : null;
    if (isCurrentlyActive && activeAbort) {
      try {
        activeAbort.abort(new DOMException('Recording discarded', 'AbortError'));
      } catch {
        // Ignore abort errors.
      }
    }
    if (waitTask) {
      await waitTask.catch(() => undefined);
    }
    items.delete(recordingId);
    await persistSnapshot();
    return buildSnapshot();
  };

  const resetForScopeChange = async (): Promise<void> => {
    const waitUpload = activeUploadPromise;
    const waitDrain = drainPromise;
    resetInternalState();
    if (waitUpload) {
      await waitUpload.catch(() => undefined);
    }
    if (waitDrain) {
      await waitDrain.catch(() => undefined);
    }
    await persistSnapshot();
  };

  return {
    trigger,
    retryOne,
    cancelRecording,
    resetForScopeChange,
    getSnapshot: buildSnapshot,
    waitForIdle: async () => {
      while (drainPromise) {
        await drainPromise.catch(() => undefined);
      }
    },
  };
}
