// SPDX-License-Identifier: AGPL-3.0-only
// Persistent, encrypted, (serverUrl, orgId, userId)-scoped offline time tracking store & idempotency queue
// for mobile Start/Stop Timer & Quick Time Entry (issue #10649, Wave 34C Slice 2).
// Stores active timer state and queued log-time / stop-timer operations in Keychain-safe UTF-8 chunks
// with immutable RFC 4122 v4 idempotency keys, cold-start recovery, single-flight FIFO flush, and full wipe on
// sign-out or org switch.

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isStepUpRequired,
  isUnauthenticated,
} from '@ludy/client';
import type { KeyValue } from '../../auth/vault.ts';
import { createIdempotencyKey, type RandomBytesPort } from '../approvals/format.ts';
import { isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  PROJECT_TIME_DURATION_MAX,
  PROJECT_TIME_DURATION_MIN,
  PROJECT_TIME_NOTE_MAX,
  computeElapsedDurationMinutes,
  isTimerNotRunningOrNotFoundError,
  readTimeDomainErrorCode,
  type TimeTrackingClient,
} from './time-model.ts';

const META_KEY = 'ludy.teamwork.time.meta.v1';
const STAGE_KEY = 'ludy.teamwork.time.stage.v1';
const GEN_CHUNK_PREFIX = 'ludy.teamwork.time.v1.';

const STORE_VERSION = 1;
const MAX_CHUNKS = 32;
export const MAX_TIME_QUEUE_CHUNK_BYTES = 1600;
export const MAX_OFFLINE_TIME_OPS = 40;
export const MAX_TIME_SYNC_ATTEMPTS = 5;
export const BASE_TIME_SYNC_BACKOFF_MS = 5_000;
export const MAX_TIME_SYNC_BACKOFF_MS = 300_000;

export type TimeQueueOpStatus = 'pending' | 'syncing' | 'failed';
export type PersistedTimerOrigin = 'server' | 'offline';

export interface TeamworkTimeScope {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
}

export interface PersistedActiveTimer {
  origin: PersistedTimerOrigin;
  serverEntryId: string | null;
  /** Set when an online startTime RPC lost its network response so reconcile/stop can verify server state before logging independently. */
  pendingStartIdempotencyKey?: string | null;
  projectId: string;
  projectName: string;
  taskId: string | null;
  taskTitle: string | null;
  startedAt: string;
  billable: boolean;
  note: string;
}

interface QueuedTimeOpBase {
  id: string;
  /** Immutable RFC 4122 v4 UUID preserved across retries and restarts for server idempotency. */
  idempotencyKey: string;
  projectId: string;
  projectName: string;
  taskId: string | null;
  taskTitle: string | null;
  startedAt: string;
  billable: boolean;
  note: string;
  status: TimeQueueOpStatus;
  attempts: number;
  nextRetryAt: number | null;
  retryable: boolean;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface QueuedLogTimeOp extends QueuedTimeOpBase {
  kind: 'log-time';
  durationMinutes: number;
  clampedToMax: boolean;
}

export interface QueuedStopTimerOp extends QueuedTimeOpBase {
  kind: 'stop-timer';
  entryId: string | null;
  stoppedAt: string;
  estimatedMinutes: number;
  /** Immutable RFC 4122 v4 UUID used to adjust endedAt/durationMinutes after a deferred offline stop. */
  adjustIdempotencyKey: string;
  /** When true (ambiguous lost-response startTime), fall back to idempotent logTime if stopTime finds no running server timer. */
  fallbackLogOnNotRunning?: boolean;
  fallbackLogIdempotencyKey?: string | null;
}

export type QueuedTimeOperation = QueuedLogTimeOp | QueuedStopTimerOp;

export interface TeamworkTimeState {
  activeTimer: PersistedActiveTimer | null;
  items: QueuedTimeOperation[];
}

export interface TimeQueueWriteGuard {
  expectedEpoch?: number | undefined;
  isScopeStillActive?: (() => boolean) | undefined;
}

export interface EnqueueLogTimeInput {
  projectId: string;
  projectName: string;
  taskId?: string | null;
  taskTitle?: string | null;
  startedAt: string;
  durationMinutes: number;
  billable?: boolean;
  note?: string;
  clampedToMax?: boolean;
  clearActiveTimer?: boolean;
}

export interface EnqueueStopTimerInput {
  entryId?: string | null;
  projectId: string;
  projectName: string;
  taskId?: string | null;
  taskTitle?: string | null;
  startedAt: string;
  stoppedAt: string;
  estimatedMinutes: number;
  billable?: boolean;
  note?: string;
  clearActiveTimer?: boolean;
  fallbackLogOnNotRunning?: boolean;
}

export type EnqueueTimeOpResult<T extends QueuedTimeOperation = QueuedTimeOperation> =
  | { ok: true; item: T; state: TeamworkTimeState }
  | {
      ok: false;
      reason: 'invalid_scope' | 'invalid_input' | 'queue_full' | 'too_large' | 'stale_epoch' | 'storage_error';
    };

export interface TeamworkTimeQueue {
  epoch(): number;
  load(scope: TeamworkTimeScope): Promise<TeamworkTimeState>;
  setActiveTimer(
    scope: TeamworkTimeScope,
    timer: PersistedActiveTimer | null,
    guard?: TimeQueueWriteGuard,
  ): Promise<{ saved: boolean; state: TeamworkTimeState }>;
  enqueueLogTime(
    scope: TeamworkTimeScope,
    input: EnqueueLogTimeInput,
    deps: { crypto: RandomBytesPort; now?: () => number },
    guard?: TimeQueueWriteGuard,
  ): Promise<EnqueueTimeOpResult<QueuedLogTimeOp>>;
  enqueueStopTimer(
    scope: TeamworkTimeScope,
    input: EnqueueStopTimerInput,
    deps: { crypto: RandomBytesPort; now?: () => number },
    guard?: TimeQueueWriteGuard,
  ): Promise<EnqueueTimeOpResult<QueuedStopTimerOp>>;
  removeOp(
    scope: TeamworkTimeScope,
    opId: string,
    guard?: TimeQueueWriteGuard,
  ): Promise<TeamworkTimeState>;
  updateItems(
    scope: TeamworkTimeScope,
    updater: (current: QueuedTimeOperation[]) => {
      items: QueuedTimeOperation[];
      write: boolean;
    },
    guard?: TimeQueueWriteGuard,
  ): Promise<{ saved: boolean; state: TeamworkTimeState }>;
  clearScope(scope: { serverUrl: string; orgId: string; userId: string }): Promise<void>;
  clear(): Promise<void>;
}

export interface FlushTeamworkTimeQueueParams {
  queue: TeamworkTimeQueue;
  scope: TeamworkTimeScope;
  client: Pick<TimeTrackingClient, 'projects'>;
  now?: () => number;
  forceRetry?: boolean;
  isScopeStillActive?: () => boolean;
  onKernelError?: (error: unknown) => void;
}

export interface FlushTeamworkTimeQueueResult {
  syncedCount: number;
  syncedLogCount: number;
  syncedStopCount: number;
  resolvedAlreadyStoppedCount: number;
  clampedCount: number;
  remainingCount: number;
  stoppedReason: 'done' | 'empty' | 'busy' | 'offline' | 'auth' | 'mfa' | 'stale' | 'module_off';
  state: TeamworkTimeState;
}

const encoder = new TextEncoder();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidStatus(value: unknown): value is TimeQueueOpStatus {
  return value === 'pending' || value === 'syncing' || value === 'failed';
}

function isValidOrigin(value: unknown): value is PersistedTimerOrigin {
  return value === 'server' || value === 'offline';
}

function truncateText(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}...`;
}

function clampDuration(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < PROJECT_TIME_DURATION_MIN || value > PROJECT_TIME_DURATION_MAX) return null;
  return value;
}

function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  if (!text) return [''];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + maxBytes);
    while (end > start && encoder.encode(text.slice(start, end)).length > maxBytes) {
      const span = end - start;
      const nextSpan = span <= 1 ? 1 : Math.trunc((span * 3) / 4);
      end = start + Math.max(1, nextSpan);
    }
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (end <= start) end = start + 1;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export function computeTimeSyncBackoffMs(attempt: number): number {
  const safeAttempt = Math.max(1, Math.min(10, Math.trunc(attempt)));
  const factor = 1 << (safeAttempt - 1);
  return Math.min(MAX_TIME_SYNC_BACKOFF_MS, BASE_TIME_SYNC_BACKOFF_MS * factor);
}

interface TimeQueueMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  chunks: number;
  updatedAt: number;
}

interface TimeQueueStage {
  v: number;
  gen: number;
  chunks: number;
}

function isTimeQueueMeta(raw: unknown): raw is TimeQueueMeta {
  if (!raw || typeof raw !== 'object') return false;
  const m = raw as Record<string, unknown>;
  return (
    m.v === STORE_VERSION &&
    typeof m.gen === 'number' &&
    Number.isInteger(m.gen) &&
    m.gen >= 1 &&
    isNonEmptyString(m.serverUrl) &&
    isNonEmptyString(m.orgId) &&
    isNonEmptyString(m.orgSlug) &&
    isNonEmptyString(m.userId) &&
    typeof m.chunks === 'number' &&
    Number.isInteger(m.chunks) &&
    m.chunks >= 1 &&
    m.chunks <= MAX_CHUNKS &&
    typeof m.updatedAt === 'number' &&
    Number.isFinite(m.updatedAt)
  );
}

function isTimeQueueStage(raw: unknown): raw is TimeQueueStage {
  if (!raw || typeof raw !== 'object') return false;
  const s = raw as Record<string, unknown>;
  return (
    s.v === STORE_VERSION &&
    typeof s.gen === 'number' &&
    Number.isInteger(s.gen) &&
    s.gen >= 1 &&
    typeof s.chunks === 'number' &&
    Number.isInteger(s.chunks) &&
    s.chunks >= 1 &&
    s.chunks <= MAX_CHUNKS
  );
}

function parseActiveTimer(raw: unknown): PersistedActiveTimer | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  if (
    !isValidOrigin(t.origin) ||
    !isNonEmptyString(t.projectId) ||
    !isNonEmptyString(t.projectName) ||
    !isNonEmptyString(t.startedAt) ||
    !Number.isFinite(Date.parse(t.startedAt))
  ) {
    return null;
  }
  const rawPendingStartKey =
    typeof t.pendingStartIdempotencyKey === 'string' &&
    UUID_RE.test(t.pendingStartIdempotencyKey.trim())
      ? t.pendingStartIdempotencyKey.trim().toLowerCase()
      : null;
  return {
    origin: t.origin,
    serverEntryId: isNonEmptyString(t.serverEntryId) ? t.serverEntryId.trim().slice(0, 128) : null,
    ...(rawPendingStartKey ? { pendingStartIdempotencyKey: rawPendingStartKey } : {}),
    projectId: t.projectId.trim().slice(0, 128),
    projectName: t.projectName.trim().slice(0, 200),
    taskId: isNonEmptyString(t.taskId) ? t.taskId.trim().slice(0, 128) : null,
    taskTitle: isNonEmptyString(t.taskTitle) ? t.taskTitle.trim().slice(0, 240) : null,
    startedAt: t.startedAt.trim(),
    billable: t.billable === true,
    note: typeof t.note === 'string' ? t.note.trim().slice(0, PROJECT_TIME_NOTE_MAX) : '',
  };
}

function parseQueuedTimeOp(raw: unknown): QueuedTimeOperation | null {
  if (!raw || typeof raw !== 'object') return null;
  const op = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(op.id) ||
    !isNonEmptyString(op.idempotencyKey) ||
    !UUID_RE.test(op.idempotencyKey.trim()) ||
    !isNonEmptyString(op.projectId) ||
    !isNonEmptyString(op.projectName) ||
    !isNonEmptyString(op.startedAt) ||
    !Number.isFinite(Date.parse(op.startedAt)) ||
    !isValidStatus(op.status) ||
    typeof op.attempts !== 'number' ||
    !Number.isInteger(op.attempts) ||
    op.attempts < 0 ||
    typeof op.createdAt !== 'number' ||
    !Number.isFinite(op.createdAt) ||
    typeof op.updatedAt !== 'number' ||
    !Number.isFinite(op.updatedAt)
  ) {
    return null;
  }

  const base: QueuedTimeOpBase = {
    id: op.id.trim().slice(0, 128),
    idempotencyKey: op.idempotencyKey.trim().toLowerCase(),
    projectId: op.projectId.trim().slice(0, 128),
    projectName: op.projectName.trim().slice(0, 200),
    taskId: isNonEmptyString(op.taskId) ? op.taskId.trim().slice(0, 128) : null,
    taskTitle: isNonEmptyString(op.taskTitle) ? op.taskTitle.trim().slice(0, 240) : null,
    startedAt: op.startedAt.trim(),
    billable: op.billable === true,
    note: typeof op.note === 'string' ? op.note.trim().slice(0, PROJECT_TIME_NOTE_MAX) : '',
    status: op.status,
    attempts: op.attempts,
    nextRetryAt:
      typeof op.nextRetryAt === 'number' && Number.isFinite(op.nextRetryAt) ? op.nextRetryAt : null,
    retryable: op.retryable !== false,
    lastErrorCode: truncateText(op.lastErrorCode as string | null | undefined, 64),
    lastErrorMessage: truncateText(op.lastErrorMessage as string | null | undefined, 240),
    createdAt: op.createdAt,
    updatedAt: op.updatedAt,
  };

  if (op.kind === 'log-time') {
    const durationMinutes = clampDuration(op.durationMinutes);
    if (durationMinutes === null) return null;
    return {
      ...base,
      kind: 'log-time',
      durationMinutes,
      clampedToMax: op.clampedToMax === true,
    };
  }

  if (op.kind === 'stop-timer') {
    if (!isNonEmptyString(op.stoppedAt) || !Number.isFinite(Date.parse(op.stoppedAt))) {
      return null;
    }
    const estimatedMinutes = clampDuration(op.estimatedMinutes) ?? PROJECT_TIME_DURATION_MIN;
    const rawAdjustKey =
      typeof op.adjustIdempotencyKey === 'string' && UUID_RE.test(op.adjustIdempotencyKey.trim())
        ? op.adjustIdempotencyKey.trim().toLowerCase()
        : base.id;
    const rawFallbackLogKey =
      typeof op.fallbackLogIdempotencyKey === 'string' &&
      UUID_RE.test(op.fallbackLogIdempotencyKey.trim())
        ? op.fallbackLogIdempotencyKey.trim().toLowerCase()
        : null;
    return {
      ...base,
      kind: 'stop-timer',
      entryId: isNonEmptyString(op.entryId) ? op.entryId.trim().slice(0, 128) : null,
      stoppedAt: op.stoppedAt.trim(),
      estimatedMinutes,
      adjustIdempotencyKey: rawAdjustKey,
      ...(op.fallbackLogOnNotRunning === true
        ? {
            fallbackLogOnNotRunning: true,
            fallbackLogIdempotencyKey: rawFallbackLogKey ?? rawAdjustKey,
          }
        : {}),
    };
  }

  return null;
}

function sanitizeState(state: TeamworkTimeState): TeamworkTimeState {
  const activeTimer = state.activeTimer ? parseActiveTimer(state.activeTimer) : null;
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  const items: QueuedTimeOperation[] = [];
  for (const raw of state.items) {
    if (items.length >= MAX_OFFLINE_TIME_OPS) break;
    const parsed = parseQueuedTimeOp(raw);
    if (!parsed || seenIds.has(parsed.id) || seenKeys.has(parsed.idempotencyKey)) continue;
    seenIds.add(parsed.id);
    seenKeys.add(parsed.idempotencyKey);
    items.push(parsed);
  }
  return { activeTimer, items };
}

function encodeStateChunks(
  state: TeamworkTimeState,
): { fits: true; chunks: string[] } | { fits: false } {
  const json = JSON.stringify(state);
  const chunks = splitUtf8Chunks(json, MAX_TIME_QUEUE_CHUNK_BYTES);
  if (chunks.length > MAX_CHUNKS) {
    return { fits: false };
  }
  return { fits: true, chunks };
}

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

function hasValidScope(scope: { serverUrl: string; orgId: string; userId: string }): boolean {
  return (
    isNonEmptyString(scope.serverUrl) &&
    isNonEmptyString(scope.orgId) &&
    isNonEmptyString(scope.userId)
  );
}

function scopeKey(scope: { serverUrl: string; orgId: string; userId: string }): string {
  return `${scope.serverUrl.trim()}|${scope.orgId.trim()}|${scope.userId.trim()}`;
}

function emptyState(): TeamworkTimeState {
  return { activeTimer: null, items: [] };
}

export function createTeamworkTimeQueue(store: KeyValue): TeamworkTimeQueue {
  let clearEpoch = 0;
  let highestGen = 0;
  let lock = Promise.resolve();
  const recoveredScopes = new Set<string>();

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lock.then(fn, fn);
    lock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  function isGuardStale(guard?: TimeQueueWriteGuard): boolean {
    if (guard?.expectedEpoch !== undefined && guard.expectedEpoch !== clearEpoch) return true;
    if (guard?.isScopeStillActive && !guard.isScopeStillActive()) return true;
    return false;
  }

  async function readMeta(): Promise<TimeQueueMeta | null> {
    const raw = await store.get(META_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isTimeQueueMeta(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readStage(): Promise<TimeQueueStage | null> {
    const raw = await store.get(STAGE_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isTimeQueueStage(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function removeChunks(gen: number, count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await store.remove(chunkKey(gen, i));
    }
  }

  async function clearUnlocked(): Promise<void> {
    recoveredScopes.clear();
    const meta = await readMeta();
    const staged = await readStage();
    await store.remove(META_KEY);
    if (meta) {
      highestGen = Math.max(highestGen, meta.gen);
      await removeChunks(meta.gen, meta.chunks);
    }
    if (staged) {
      highestGen = Math.max(highestGen, staged.gen);
      if (!meta || staged.gen !== meta.gen) {
        await removeChunks(staged.gen, staged.chunks);
      }
    }
    await store.remove(STAGE_KEY);
  }

  async function saveUnlocked(
    scope: TeamworkTimeScope,
    nextState: TeamworkTimeState,
    guard?: TimeQueueWriteGuard,
  ): Promise<
    { saved: true; state: TeamworkTimeState } | { saved: false; reason: 'stale' | 'too_large' }
  > {
    if (!hasValidScope(scope) || !isNonEmptyString(scope.orgSlug) || isGuardStale(guard)) {
      return { saved: false, reason: 'stale' };
    }

    const sanitized = sanitizeState(nextState);
    const encoded = encodeStateChunks(sanitized);
    if (!encoded.fits) {
      return { saved: false, reason: 'too_large' };
    }
    const { chunks } = encoded;

    const previous = await readMeta();
    const staged = await readStage();
    const nextGen = (Math.max(highestGen, previous?.gen ?? 0, staged?.gen ?? 0) % 1_000_000) + 1;
    highestGen = nextGen;

    if (staged && staged.gen !== previous?.gen) {
      await removeChunks(staged.gen, staged.chunks);
    }

    if (isGuardStale(guard)) {
      await store.remove(STAGE_KEY);
      return { saved: false, reason: 'stale' };
    }

    const nextStage: TimeQueueStage = { v: STORE_VERSION, gen: nextGen, chunks: chunks.length };
    await store.set(STAGE_KEY, JSON.stringify(nextStage));

    for (let i = 0; i < chunks.length; i += 1) {
      await store.set(chunkKey(nextGen, i), chunks[i] ?? '');
    }

    if (isGuardStale(guard)) {
      await removeChunks(nextGen, chunks.length);
      await store.remove(STAGE_KEY);
      return { saved: false, reason: 'stale' };
    }

    const meta: TimeQueueMeta = {
      v: STORE_VERSION,
      gen: nextGen,
      serverUrl: scope.serverUrl.trim(),
      orgId: scope.orgId.trim(),
      orgSlug: scope.orgSlug.trim(),
      userId: scope.userId.trim(),
      chunks: chunks.length,
      updatedAt: Date.now(),
    };
    await store.set(META_KEY, JSON.stringify(meta));
    await store.remove(STAGE_KEY);

    if (previous && previous.gen !== nextGen) {
      await removeChunks(previous.gen, previous.chunks);
    }
    return { saved: true, state: sanitized };
  }

  async function loadUnlocked(scope: TeamworkTimeScope): Promise<TeamworkTimeState> {
    if (!hasValidScope(scope)) return emptyState();
    const sKey = scopeKey(scope);
    const isColdLoad = !recoveredScopes.has(sKey);
    const meta = await readMeta();
    if (
      !meta ||
      meta.serverUrl !== scope.serverUrl.trim() ||
      meta.orgId !== scope.orgId.trim() ||
      meta.userId !== scope.userId.trim()
    ) {
      recoveredScopes.add(sKey);
      return emptyState();
    }

    const parts: string[] = [];
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await store.get(chunkKey(meta.gen, i));
      if (part === null) {
        recoveredScopes.add(sKey);
        return emptyState();
      }
      parts.push(part);
    }

    try {
      const parsed: unknown = JSON.parse(parts.join(''));
      if (!parsed || typeof parsed !== 'object') {
        recoveredScopes.add(sKey);
        return emptyState();
      }
      const rawObj = parsed as { activeTimer?: unknown; items?: unknown };
      const activeTimer = parseActiveTimer(rawObj.activeTimer);
      const items = Array.isArray(rawObj.items)
        ? rawObj.items
            .map(parseQueuedTimeOp)
            .filter((item): item is QueuedTimeOperation => item !== null)
        : [];
      if (isColdLoad && items.some((item) => item.status === 'syncing')) {
        // Recover interrupted mid-flight sync entries back to 'pending' while preserving their immutable idempotencyKey.
        const recoveredItems = items.map((item) =>
          item.status === 'syncing'
            ? { ...item, status: 'pending' as const, nextRetryAt: null }
            : item,
        );
        const persisted = await saveUnlocked(scope, { activeTimer, items: recoveredItems });
        recoveredScopes.add(sKey);
        return persisted.saved ? persisted.state : { activeTimer, items: recoveredItems };
      }
      recoveredScopes.add(sKey);
      return { activeTimer, items };
    } catch {
      recoveredScopes.add(sKey);
      return emptyState();
    }
  }

  return {
    epoch() {
      return clearEpoch;
    },

    load(scope) {
      return serialize(() => loadUnlocked(scope));
    },

    setActiveTimer(scope, timer, guard) {
      return serialize(async () => {
        if (!hasValidScope(scope) || !isNonEmptyString(scope.orgSlug) || isGuardStale(guard)) {
          return { saved: false, state: emptyState() };
        }
        const current = await loadUnlocked(scope);
        const parsedTimer = timer ? parseActiveTimer(timer) : null;
        const persisted = await saveUnlocked(
          scope,
          { activeTimer: parsedTimer, items: current.items },
          guard,
        );
        return {
          saved: persisted.saved,
          state: persisted.saved ? persisted.state : current,
        };
      });
    },

    enqueueLogTime(scope, input, deps, guard) {
      if (!hasValidScope(scope) || !isNonEmptyString(scope.orgSlug)) {
        return Promise.resolve({ ok: false, reason: 'invalid_scope' });
      }
      if (
        !isNonEmptyString(input.projectId) ||
        !isNonEmptyString(input.projectName) ||
        !isNonEmptyString(input.startedAt) ||
        !Number.isFinite(Date.parse(input.startedAt)) ||
        clampDuration(input.durationMinutes) === null
      ) {
        return Promise.resolve({ ok: false, reason: 'invalid_input' });
      }
      return serialize(async () => {
        if (isGuardStale(guard)) {
          return { ok: false, reason: 'stale_epoch' };
        }
        try {
          const current = await loadUnlocked(scope);
          if (current.items.length >= MAX_OFFLINE_TIME_OPS) {
            return { ok: false, reason: 'queue_full' };
          }
          const nowMs = (deps.now ?? (() => Date.now()))();
          const item: QueuedLogTimeOp = {
            id: createIdempotencyKey(deps.crypto),
            idempotencyKey: createIdempotencyKey(deps.crypto),
            kind: 'log-time',
            projectId: input.projectId.trim().slice(0, 128),
            projectName: input.projectName.trim().slice(0, 200),
            taskId: isNonEmptyString(input.taskId) ? input.taskId.trim().slice(0, 128) : null,
            taskTitle: isNonEmptyString(input.taskTitle)
              ? input.taskTitle.trim().slice(0, 240)
              : null,
            startedAt: input.startedAt.trim(),
            durationMinutes: input.durationMinutes,
            billable: input.billable === true,
            note: (input.note ?? '').trim().slice(0, PROJECT_TIME_NOTE_MAX),
            clampedToMax: input.clampedToMax === true,
            status: 'pending',
            attempts: 0,
            nextRetryAt: null,
            retryable: true,
            lastErrorCode: null,
            lastErrorMessage: null,
            createdAt: nowMs,
            updatedAt: nowMs,
          };
          const nextState: TeamworkTimeState = {
            activeTimer: input.clearActiveTimer ? null : current.activeTimer,
            items: [item, ...current.items],
          };
          const persisted = await saveUnlocked(scope, nextState, guard);
          if (!persisted.saved) {
            return {
              ok: false,
              reason: persisted.reason === 'too_large' ? 'too_large' : 'stale_epoch',
            };
          }
          return { ok: true, item, state: persisted.state };
        } catch {
          return { ok: false, reason: 'storage_error' };
        }
      });
    },

    enqueueStopTimer(scope, input, deps, guard) {
      if (!hasValidScope(scope) || !isNonEmptyString(scope.orgSlug)) {
        return Promise.resolve({ ok: false, reason: 'invalid_scope' });
      }
      if (
        !isNonEmptyString(input.projectId) ||
        !isNonEmptyString(input.projectName) ||
        !isNonEmptyString(input.startedAt) ||
        !Number.isFinite(Date.parse(input.startedAt)) ||
        !isNonEmptyString(input.stoppedAt) ||
        !Number.isFinite(Date.parse(input.stoppedAt))
      ) {
        return Promise.resolve({ ok: false, reason: 'invalid_input' });
      }
      return serialize(async () => {
        if (isGuardStale(guard)) {
          return { ok: false, reason: 'stale_epoch' };
        }
        try {
          const current = await loadUnlocked(scope);
          if (current.items.length >= MAX_OFFLINE_TIME_OPS) {
            return { ok: false, reason: 'queue_full' };
          }
          const nowMs = (deps.now ?? (() => Date.now()))();
          const estimated =
            clampDuration(input.estimatedMinutes) ?? PROJECT_TIME_DURATION_MIN;
          const item: QueuedStopTimerOp = {
            id: createIdempotencyKey(deps.crypto),
            idempotencyKey: createIdempotencyKey(deps.crypto),
            adjustIdempotencyKey: createIdempotencyKey(deps.crypto),
            ...(input.fallbackLogOnNotRunning
              ? {
                  fallbackLogOnNotRunning: true,
                  fallbackLogIdempotencyKey: createIdempotencyKey(deps.crypto),
                }
              : {}),
            kind: 'stop-timer',
            entryId: isNonEmptyString(input.entryId) ? input.entryId.trim().slice(0, 128) : null,
            projectId: input.projectId.trim().slice(0, 128),
            projectName: input.projectName.trim().slice(0, 200),
            taskId: isNonEmptyString(input.taskId) ? input.taskId.trim().slice(0, 128) : null,
            taskTitle: isNonEmptyString(input.taskTitle)
              ? input.taskTitle.trim().slice(0, 240)
              : null,
            startedAt: input.startedAt.trim(),
            stoppedAt: input.stoppedAt.trim(),
            estimatedMinutes: estimated,
            billable: input.billable === true,
            note: (input.note ?? '').trim().slice(0, PROJECT_TIME_NOTE_MAX),
            status: 'pending',
            attempts: 0,
            nextRetryAt: null,
            retryable: true,
            lastErrorCode: null,
            lastErrorMessage: null,
            createdAt: nowMs,
            updatedAt: nowMs,
          };
          const nextState: TeamworkTimeState = {
            activeTimer: input.clearActiveTimer ? null : current.activeTimer,
            items: [item, ...current.items],
          };
          const persisted = await saveUnlocked(scope, nextState, guard);
          if (!persisted.saved) {
            return {
              ok: false,
              reason: persisted.reason === 'too_large' ? 'too_large' : 'stale_epoch',
            };
          }
          return { ok: true, item, state: persisted.state };
        } catch {
          return { ok: false, reason: 'storage_error' };
        }
      });
    },

    removeOp(scope, opId, guard) {
      return serialize(async () => {
        if (isGuardStale(guard)) return emptyState();
        const current = await loadUnlocked(scope);
        const target = current.items.find((item) => item.id === opId);
        if (!target || target.status === 'syncing') {
          return current;
        }
        const filtered = current.items.filter((item) => item.id !== opId);
        const persisted = await saveUnlocked(
          scope,
          { activeTimer: current.activeTimer, items: filtered },
          guard,
        );
        return persisted.saved ? persisted.state : current;
      });
    },

    updateItems(scope, updater, guard) {
      return serialize(async () => {
        if (isGuardStale(guard)) return { saved: false, state: emptyState() };
        const current = await loadUnlocked(scope);
        const next = updater(current.items);
        if (!next.write) {
          return { saved: false, state: current };
        }
        const persisted = await saveUnlocked(
          scope,
          { activeTimer: current.activeTimer, items: next.items },
          guard,
        );
        return { saved: persisted.saved, state: persisted.saved ? persisted.state : current };
      });
    },

    clearScope(scope) {
      return serialize(async () => {
        const meta = await readMeta();
        if (
          meta &&
          meta.serverUrl === scope.serverUrl.trim() &&
          meta.orgId === scope.orgId.trim() &&
          meta.userId === scope.userId.trim()
        ) {
          clearEpoch += 1;
          await clearUnlocked();
        }
      });
    },

    clear() {
      clearEpoch += 1;
      return serialize(() => clearUnlocked());
    },
  };
}

const activeTimeFlushes = new WeakSet<TeamworkTimeQueue>();

function isDueForTimeSync(
  item: QueuedTimeOperation,
  nowMs: number,
  forceRetry: boolean,
): boolean {
  if (item.status === 'syncing') return false;
  if (forceRetry) {
    return item.status === 'pending' || (item.status === 'failed' && item.retryable);
  }
  if (item.status !== 'pending') return false;
  if (item.nextRetryAt !== null && item.nextRetryAt > nowMs) return false;
  return true;
}

/**
 * Truncates >3 fractional second digits in ISO-8601 timestamps (for example Postgres
 * microseconds) to millisecond precision so Hermes `Date.parse` never returns `NaN`.
 */
export function normalizeIsoMillis(iso: string): string {
  return iso.replace(/(\.\d{3})\d+/, '$1');
}

/**
 * Flushes queued offline time operations (`log-time` and `stop-timer`) in FIFO order (oldest first).
 * Reuses each operation's immutable RFC 4122 v4 `idempotencyKey` so retries never create duplicate entries,
 * and cleanly resolves `409 TIME_ENTRY_NOT_RUNNING` / `404 TIME_ENTRY_NOT_FOUND` on `stop-timer` without
 * creating a duplicate `logTime` entry.
 */
export async function flushTeamworkTimeQueue(
  params: FlushTeamworkTimeQueueParams,
): Promise<FlushTeamworkTimeQueueResult> {
  const { queue, scope, client, forceRetry = false, isScopeStillActive, onKernelError } = params;
  const now = params.now ?? (() => Date.now());

  if (activeTimeFlushes.has(queue)) {
    const snapshot = await queue.load(scope);
    return {
      syncedCount: 0,
      syncedLogCount: 0,
      syncedStopCount: 0,
      resolvedAlreadyStoppedCount: 0,
      clampedCount: 0,
      remainingCount: snapshot.items.length,
      stoppedReason: 'busy',
      state: snapshot,
    };
  }

  activeTimeFlushes.add(queue);
  const startEpoch = queue.epoch();
  const guard: TimeQueueWriteGuard = { expectedEpoch: startEpoch, isScopeStillActive };

  const isStale = (): boolean => {
    if (queue.epoch() !== startEpoch) return true;
    if (isScopeStillActive && !isScopeStillActive()) return true;
    return false;
  };

  let syncedCount = 0;
  let syncedLogCount = 0;
  let syncedStopCount = 0;
  let resolvedAlreadyStoppedCount = 0;
  let clampedCount = 0;

  try {
    let current = await queue.load(scope);
    if (isStale()) {
      return {
        syncedCount: 0,
        syncedLogCount: 0,
        syncedStopCount: 0,
        resolvedAlreadyStoppedCount: 0,
        clampedCount: 0,
        remainingCount: 0,
        stoppedReason: 'stale',
        state: emptyState(),
      };
    }

    // Recover any orphaned 'syncing' items under single-flight ownership, preserving idempotencyKey.
    if (current.items.some((item) => item.status === 'syncing')) {
      const recovered = await queue.updateItems(
        scope,
        (items) => ({
          write: items.some((i) => i.status === 'syncing'),
          items: items.map((i) =>
            i.status === 'syncing'
              ? { ...i, status: 'pending' as const, nextRetryAt: null, updatedAt: now() }
              : i,
          ),
        }),
        guard,
      );
      if (isStale()) {
        return {
          syncedCount: 0,
          syncedLogCount: 0,
          syncedStopCount: 0,
          resolvedAlreadyStoppedCount: 0,
          clampedCount: 0,
          remainingCount: 0,
          stoppedReason: 'stale',
          state: emptyState(),
        };
      }
      current = recovered.state;
    }

    const attemptedIds = new Set<string>();
    let passes = 0;

    while (passes < MAX_OFFLINE_TIME_OPS + 2) {
      passes += 1;
      const candidates = [...current.items]
        .reverse()
        .filter((item) => !attemptedIds.has(item.id) && isDueForTimeSync(item, now(), forceRetry));

      if (candidates.length === 0) {
        if (passes === 1) {
          return {
            syncedCount: 0,
            syncedLogCount: 0,
            syncedStopCount: 0,
            resolvedAlreadyStoppedCount: 0,
            clampedCount: 0,
            remainingCount: current.items.length,
            stoppedReason: current.items.length === 0 ? 'empty' : 'done',
            state: current,
          };
        }
        break;
      }

      for (const candidate of candidates) {
        attemptedIds.add(candidate.id);
        if (isStale()) {
        return {
          syncedCount,
          syncedLogCount,
          syncedStopCount,
          resolvedAlreadyStoppedCount,
          clampedCount,
          remainingCount: 0,
          stoppedReason: 'stale',
          state: emptyState(),
        };
      }

      const markSyncing = await queue.updateItems(
        scope,
        (items) => {
          const exists = items.some((i) => i.id === candidate.id);
          if (!exists) return { items, write: false };
          return {
            write: true,
            items: items.map((i) =>
              i.id === candidate.id ? { ...i, status: 'syncing' as const, updatedAt: now() } : i,
            ),
          };
        },
        guard,
      );
      if (!markSyncing.saved) {
        if (isStale()) {
          return {
            syncedCount,
            syncedLogCount,
            syncedStopCount,
            resolvedAlreadyStoppedCount,
            clampedCount,
            remainingCount: 0,
            stoppedReason: 'stale',
            state: emptyState(),
          };
        }
        current = markSyncing.state;
        continue;
      }
      current = markSyncing.state;

      let resolvedAlreadyStopped = false;
      let resolvedViaFallbackLog = false;
      try {
        if (candidate.kind === 'log-time') {
          await client.projects.logTime({
            projectId: candidate.projectId,
            ...(candidate.taskId ? { taskId: candidate.taskId } : {}),
            startedAt: candidate.startedAt,
            durationMinutes: candidate.durationMinutes,
            billable: candidate.billable,
            ...(candidate.note ? { note: candidate.note } : {}),
            idempotencyKey: candidate.idempotencyKey,
          });
        } else {
          let stopped: Awaited<ReturnType<TimeTrackingClient['projects']['stopTime']>> | null =
            null;
          try {
            stopped = await client.projects.stopTime({
              ...(candidate.entryId ? { entryId: candidate.entryId } : {}),
              projectId: candidate.projectId,
              billable: candidate.billable,
              ...(candidate.note ? { note: candidate.note } : {}),
              idempotencyKey: candidate.idempotencyKey,
            });
          } catch (stopError) {
            if (candidate.fallbackLogOnNotRunning && isTimerNotRunningOrNotFoundError(stopError)) {
              // Ambiguous lost-response startTime never reached the server; log the offline session idempotently.
              await client.projects.logTime({
                projectId: candidate.projectId,
                ...(candidate.taskId ? { taskId: candidate.taskId } : {}),
                startedAt: candidate.startedAt,
                durationMinutes: candidate.estimatedMinutes,
                billable: candidate.billable,
                ...(candidate.note ? { note: candidate.note } : {}),
                idempotencyKey: candidate.fallbackLogIdempotencyKey ?? candidate.adjustIdempotencyKey,
              });
              resolvedViaFallbackLog = true;
            } else {
              throw stopError;
            }
          }

          if (stopped) {
            // Recompute the target duration from the authoritative server startedAt to the user's
            // offline stoppedAt so lost-response startTime recovery (where local startedAt drifted
            // from server startedAt) and sub-minute boundary crossings never trigger TIME_ENTRY_INVALID_RANGE
            // or leave an inflated rounded minute on the server entry.
            const normalizedStartedAt = normalizeIsoMillis(stopped.entry.startedAt);
            const serverEndedMs = stopped.entry.endedAt
              ? Date.parse(normalizeIsoMillis(stopped.entry.endedAt))
              : NaN;
            const offlineStoppedMs = Date.parse(normalizeIsoMillis(candidate.stoppedAt));
            const entryStartedMs = Date.parse(normalizedStartedAt);
            const wasDeferredOfflineStop =
              Number.isFinite(serverEndedMs) &&
              Number.isFinite(offlineStoppedMs) &&
              offlineStoppedMs < serverEndedMs;
            const validAdjustRange =
              Number.isFinite(entryStartedMs) &&
              Number.isFinite(offlineStoppedMs) &&
              offlineStoppedMs >= entryStartedMs;
            const adjustedDuration = validAdjustRange
              ? computeElapsedDurationMinutes(normalizedStartedAt, offlineStoppedMs)
              : null;

            let finalClamped = stopped.clampedToMax;
            if (
              wasDeferredOfflineStop &&
              adjustedDuration &&
              !adjustedDuration.clampedToMax &&
              stopped.entry.durationMinutes !== adjustedDuration.durationMinutes &&
              client.projects.updateTimeEntry
            ) {
              try {
                await client.projects.updateTimeEntry({
                  projectId: candidate.projectId,
                  entryId: stopped.entry.id,
                  endedAt: candidate.stoppedAt,
                  durationMinutes: adjustedDuration.durationMinutes,
                  idempotencyKey: candidate.adjustIdempotencyKey,
                });
                finalClamped = false;
              } catch (adjustError) {
                // Server timer is already stopped; retry transient/auth/MFA adjust errors, but do not fail the whole stop on permanent 4xx.
                const { status: adjustStatus } = readErrorCodeAndStatus(adjustError);
                const isPermanentAdjust4xx =
                  typeof adjustStatus === 'number' &&
                  adjustStatus >= 400 &&
                  adjustStatus < 500 &&
                  adjustStatus !== 408 &&
                  adjustStatus !== 429 &&
                  !isMfaRequired(adjustError) &&
                  !isStepUpRequired(adjustError) &&
                  !isUnauthenticated(adjustError);
                if (!isPermanentAdjust4xx) {
                  throw adjustError;
                }
              }
            }
            if (finalClamped) {
              clampedCount += 1;
            }
          }
        }
      } catch (error) {
        if (isStale()) {
          return {
            syncedCount,
            syncedLogCount,
            syncedStopCount,
            resolvedAlreadyStoppedCount,
            clampedCount,
            remainingCount: 0,
            stoppedReason: 'stale',
            state: emptyState(),
          };
        }

        if (
          candidate.kind === 'stop-timer' &&
          !candidate.fallbackLogOnNotRunning &&
          isTimerNotRunningOrNotFoundError(error)
        ) {
          // Server timer was already stopped elsewhere; resolve cleanly without duplicating via logTime.
          resolvedAlreadyStopped = true;
        } else {
          const { status, message } = readErrorCodeAndStatus(error);
          const code = readTimeDomainErrorCode(error);

          if (isMfaRequired(error) || isStepUpRequired(error)) {
            onKernelError?.(error);
            const reverted = await queue.updateItems(
              scope,
              (items) => ({
                write: true,
                items: items.map((i) =>
                  i.id === candidate.id
                    ? {
                        ...i,
                        status: 'pending' as const,
                        retryable: true,
                        nextRetryAt: now() + MAX_TIME_SYNC_BACKOFF_MS,
                        lastErrorCode: code ?? 'MFA_REQUIRED',
                        lastErrorMessage: message || null,
                        updatedAt: now(),
                      }
                    : i,
                ),
              }),
              guard,
            );
            current = reverted.state;
            return {
              syncedCount,
              syncedLogCount,
              syncedStopCount,
              resolvedAlreadyStoppedCount,
              clampedCount,
              remainingCount: current.items.length,
              stoppedReason: 'mfa',
              state: current,
            };
          }

          if (isUnauthenticated(error) || isOrgAccessRevoked(error)) {
            onKernelError?.(error);
            const reverted = await queue.updateItems(
              scope,
              (items) => ({
                write: true,
                items: items.map((i) =>
                  i.id === candidate.id
                    ? {
                        ...i,
                        status: 'pending' as const,
                        retryable: true,
                        nextRetryAt: null,
                        lastErrorCode: code ?? 'UNAUTHENTICATED',
                        lastErrorMessage: message || null,
                        updatedAt: now(),
                      }
                    : i,
                ),
              }),
              guard,
            );
            current = reverted.state;
            return {
              syncedCount,
              syncedLogCount,
              syncedStopCount,
              resolvedAlreadyStoppedCount,
              clampedCount,
              remainingCount: current.items.length,
              stoppedReason: 'auth',
              state: current,
            };
          }

          const isTransient =
            isLikelyNetworkError(error) ||
            status === 429 ||
            status === 408 ||
            (status !== null && status >= 500);
          if (isTransient) {
            const nextAttempts = candidate.attempts + 1;
            const exhaustedAuto = nextAttempts >= MAX_TIME_SYNC_ATTEMPTS;
            const nextRetryAt = exhaustedAuto
              ? null
              : now() + computeTimeSyncBackoffMs(nextAttempts);
            const updated = await queue.updateItems(
              scope,
              (items) => ({
                write: true,
                items: items.map((i) =>
                  i.id === candidate.id
                    ? {
                        ...i,
                        status: exhaustedAuto ? ('failed' as const) : ('pending' as const),
                        attempts: nextAttempts,
                        nextRetryAt,
                        retryable: true,
                        lastErrorCode: code ?? (status ? `HTTP_${status}` : 'NETWORK_ERROR'),
                        lastErrorMessage: message || null,
                        updatedAt: now(),
                      }
                    : i,
                ),
              }),
              guard,
            );
            current = updated.state;
            return {
              syncedCount,
              syncedLogCount,
              syncedStopCount,
              resolvedAlreadyStoppedCount,
              clampedCount,
              remainingCount: current.items.length,
              stoppedReason: 'offline',
              state: current,
            };
          }

          const isModuleOff = code === 'MODULE_OFF' || code === 'MODULE_DISABLED';
          const updated = await queue.updateItems(
            scope,
            (items) => ({
              write: true,
              items: items.map((i) =>
                i.id === candidate.id
                  ? {
                      ...i,
                      status: 'failed' as const,
                      attempts: candidate.attempts + 1,
                      nextRetryAt: null,
                      retryable: isModuleOff,
                      lastErrorCode: code ?? (status ? `HTTP_${status}` : 'SYNC_REFUSED'),
                      lastErrorMessage: message || null,
                      updatedAt: now(),
                    }
                  : i,
              ),
            }),
            guard,
          );
          current = updated.state;
          if (isModuleOff) {
            return {
              syncedCount,
              syncedLogCount,
              syncedStopCount,
              resolvedAlreadyStoppedCount,
              clampedCount,
              remainingCount: current.items.length,
              stoppedReason: 'module_off',
              state: current,
            };
          }
          continue;
        }
      }

      if (isStale()) {
        return {
          syncedCount,
          syncedLogCount,
          syncedStopCount,
          resolvedAlreadyStoppedCount,
          clampedCount,
          remainingCount: 0,
          stoppedReason: 'stale',
          state: emptyState(),
        };
      }

      const removed = await queue.updateItems(
        scope,
        (items) => ({
          write: true,
          items: items.filter((i) => i.id !== candidate.id),
        }),
        guard,
      );
      current = removed.state;
      syncedCount += 1;
      if (resolvedAlreadyStopped) {
        resolvedAlreadyStoppedCount += 1;
      } else if (candidate.kind === 'log-time' || resolvedViaFallbackLog) {
        syncedLogCount += 1;
      } else {
        syncedStopCount += 1;
      }
      }

      // Reload queue to pick up any new ops enqueued while the previous pass was in flight.
      current = await queue.load(scope);
    }

    return {
      syncedCount,
      syncedLogCount,
      syncedStopCount,
      resolvedAlreadyStoppedCount,
      clampedCount,
      remainingCount: current.items.length,
      stoppedReason: 'done',
      state: current,
    };
  } finally {
    activeTimeFlushes.delete(queue);
  }
}
