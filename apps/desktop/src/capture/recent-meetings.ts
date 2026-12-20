// SPDX-License-Identifier: AGPL-3.0-only
// Encrypted per-account recent recorded meetings history for Ludy Desktop Home (#8536).
// Seals titles and metadata via Electron safeStorage (SecretBox) so meeting titles are never written in plaintext
// to disk; falls back to in-memory-only storage when no OS key store is available. Strictly scoped per account
// (`ludyUrl|apiUrl|orgId|userId`), bounded to 5 items per account and 7 days retention.
import type { DesktopMeetingServerStatus, DesktopMeetingStatusResult } from '../server-api.ts';
import type { FileIO, SecretBox } from '../token-store.ts';

export const MAX_RECENT_MEETINGS = 5;
export const RECENT_MEETING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_RECENT_TITLE_CHARS = 160;
export const MAX_RECENT_ACCOUNTS = 20;
export const RECENT_STATUS_POLL_MS = 15_000;
export const RECENT_STATUS_MAX_AUTO_POLLS = 20;
export const RECENT_STATUS_CONCURRENCY = 2;
export const RECENT_TERMINAL_RECHECK_MS = 5 * 60 * 1000;
const MAX_LENGTH_SECONDS = 24 * 3600;
const DEFAULT_MEETING_TITLE = 'Cuộc họp';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION = 1;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export type RecentMeetingStatus = 'uploaded' | 'processing' | 'completed' | 'error';

const VALID_RECENT_STATUSES: ReadonlySet<string> = new Set<RecentMeetingStatus>([
  'uploaded',
  'processing',
  'completed',
  'error',
]);

export interface RecentMeetingItem {
  meetingId: string;
  title: string;
  recordedAtMs: number;
  lengthSeconds: number;
  status: RecentMeetingStatus;
  tokenId?: string | undefined;
}

export type RecentMeetingRecordInput = Omit<RecentMeetingItem, 'status'> & {
  status?: RecentMeetingStatus | undefined;
};

export interface RecentMeetingsStore {
  list(accountKey: string): Promise<RecentMeetingItem[]>;
  record(accountKey: string, item: RecentMeetingRecordInput): Promise<RecentMeetingItem[]>;
  updateStatus(
    accountKey: string,
    meetingId: string,
    status: RecentMeetingStatus,
    lengthSeconds?: number | null | undefined,
  ): Promise<{ changed: boolean; items: RecentMeetingItem[] }>;
  remove(accountKey: string, meetingId: string): Promise<{ removed: boolean; items: RecentMeetingItem[] }>;
  clearAccount(accountKey: string): Promise<void>;
}

export function mapServerStatusToRecent(server: { status: DesktopMeetingServerStatus }): RecentMeetingStatus {
  if (server.status === 'completed') return 'completed';
  if (server.status === 'error') return 'error';
  if (server.status === 'processing') return 'processing';
  return 'uploaded';
}

export function isTerminalRecentStatus(status: RecentMeetingStatus): boolean {
  return status === 'completed' || status === 'error';
}

export function recentMeetingsKeyFor(identity: {
  ludyUrl: string;
  apiUrl?: string | undefined;
  orgId?: string | null | undefined;
  userId?: string | null | undefined;
}): string | null {
  if (typeof identity.orgId !== 'string' || identity.orgId.length === 0) return null;
  const apiUrl = identity.apiUrl ?? identity.ludyUrl;
  const key = `${identity.ludyUrl}|${apiUrl}|${identity.orgId}|${identity.userId ?? ''}`;
  return FORBIDDEN_KEYS.has(key) ? null : key;
}

function stripControlChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += raw[i];
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function sanitizeRecentMeetingItem(raw: unknown, nowMs: number): RecentMeetingItem | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.meetingId !== 'string') return null;
  const meetingId = obj.meetingId.trim().toLowerCase();
  if (!UUID_RE.test(meetingId)) return null;

  const recordedAtMs = typeof obj.recordedAtMs === 'number' && Number.isFinite(obj.recordedAtMs) ? Math.floor(obj.recordedAtMs) : NaN;
  if (!Number.isFinite(recordedAtMs) || recordedAtMs <= 0) return null;
  if (nowMs - recordedAtMs > RECENT_MEETING_MAX_AGE_MS) return null;

  const rawLength = typeof obj.lengthSeconds === 'number' && Number.isFinite(obj.lengthSeconds) ? Math.round(obj.lengthSeconds) : 0;
  const lengthSeconds = Math.min(MAX_LENGTH_SECONDS, Math.max(0, rawLength));

  const cleanedTitle = typeof obj.title === 'string' ? stripControlChars(obj.title) : '';
  const title = cleanedTitle.length > 0 ? cleanedTitle.slice(0, MAX_RECENT_TITLE_CHARS) : DEFAULT_MEETING_TITLE;

  const status: RecentMeetingStatus =
    typeof obj.status === 'string' && VALID_RECENT_STATUSES.has(obj.status)
      ? (obj.status as RecentMeetingStatus)
      : 'uploaded';

  const rawTokenId = typeof obj.tokenId === 'string' ? obj.tokenId.trim() : '';
  const tokenId = rawTokenId.length > 0 && rawTokenId.length <= 128 ? rawTokenId : undefined;

  return {
    meetingId,
    title,
    recordedAtMs,
    lengthSeconds,
    status,
    ...(tokenId ? { tokenId } : {}),
  };
}

function normalizeAccountList(rawItems: unknown, nowMs: number): RecentMeetingItem[] {
  if (!Array.isArray(rawItems)) return [];
  const byId = new Map<string, RecentMeetingItem>();
  for (const entry of rawItems) {
    const item = sanitizeRecentMeetingItem(entry, nowMs);
    if (!item) continue;
    const existing = byId.get(item.meetingId);
    if (!existing || item.recordedAtMs >= existing.recordedAtMs) {
      byId.set(item.meetingId, item);
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => b.recordedAtMs - a.recordedAtMs)
    .slice(0, MAX_RECENT_MEETINGS);
}

interface PersistedEnvelope {
  v: 1;
  accounts: Record<string, RecentMeetingItem[]>;
}

export function createRecentMeetingsStore(options: {
  file: string;
  box: SecretBox;
  io: FileIO;
  now?: (() => number) | undefined;
}): RecentMeetingsStore {
  const { file, box, io } = options;
  const now = options.now ?? (() => Date.now());
  const memory = new Map<string, RecentMeetingItem[]>();
  let loadedFromDisk = false;
  // Deletions made before the first successful disk load; applied on merge so they are never resurrected.
  const pendingClearedAccounts = new Set<string>();
  const pendingRemovedByAccount = new Map<string, Set<string>>();
  let queue: Promise<void> = Promise.resolve();

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const pruneAll = (nowMs: number): void => {
    const entries: Array<{ key: string; items: RecentMeetingItem[]; newestMs: number }> = [];
    for (const [key, list] of memory.entries()) {
      const cleaned = normalizeAccountList(list, nowMs);
      if (cleaned.length === 0) {
        memory.delete(key);
        continue;
      }
      memory.set(key, cleaned);
      entries.push({ key, items: cleaned, newestMs: cleaned[0]?.recordedAtMs ?? 0 });
    }
    if (entries.length > MAX_RECENT_ACCOUNTS) {
      entries.sort((a, b) => b.newestMs - a.newestMs);
      for (const dropped of entries.slice(MAX_RECENT_ACCOUNTS)) {
        memory.delete(dropped.key);
      }
    }
  };

  const ensureLoaded = async (nowMs: number): Promise<void> => {
    if (loadedFromDisk) {
      pruneAll(nowMs);
      return;
    }
    if (!box.isAvailable()) {
      pruneAll(nowMs);
      return;
    }
    const hadInMemoryEntries = memory.size > 0;
    const hadTombstones = pendingClearedAccounts.size > 0 || pendingRemovedByAccount.size > 0;
    let blob: Uint8Array | null;
    try {
      blob = await io.read(file);
    } catch {
      // Transient read error: do not latch loadedFromDisk or overwrite disk with partial in-memory entries.
      pruneAll(nowMs);
      return;
    }
    loadedFromDisk = true;
    try {
      if (blob !== null && blob.byteLength > 0) {
        const parsed = JSON.parse(box.decrypt(blob)) as unknown;
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const env = parsed as Partial<PersistedEnvelope>;
          if (env.v === VERSION && env.accounts !== null && typeof env.accounts === 'object' && !Array.isArray(env.accounts)) {
            for (const [key, value] of Object.entries(env.accounts)) {
              if (typeof key !== 'string' || key.length === 0 || FORBIDDEN_KEYS.has(key)) continue;
              let diskItems = normalizeAccountList(value, nowMs);
              if (pendingClearedAccounts.has(key)) {
                diskItems = [];
              } else {
                const removedIds = pendingRemovedByAccount.get(key);
                if (removedIds) diskItems = diskItems.filter((entry) => !removedIds.has(entry.meetingId));
              }
              const existingItems = memory.get(key) ?? [];
              const merged = normalizeAccountList([...diskItems, ...existingItems], nowMs);
              if (merged.length > 0) memory.set(key, merged);
            }
          }
        }
      }
      pruneAll(nowMs);
    } catch {
      // Corrupt or rotated-key history file: preserve any in-memory entries without crashing.
      pruneAll(nowMs);
    }
    pendingClearedAccounts.clear();
    pendingRemovedByAccount.clear();
    if ((hadInMemoryEntries && memory.size > 0) || hadTombstones) {
      await persist().catch(() => undefined);
    }
  };

  const persist = async (): Promise<void> => {
    // Never write plaintext meeting titles to disk when OS encryption is unavailable.
    // and never overwrite or delete the file from a partial in-memory map before a successful disk load.
    if (!loadedFromDisk || !box.isAvailable()) return;
    const accounts = Object.create(null) as Record<string, RecentMeetingItem[]>;
    for (const [key, list] of memory.entries()) {
      if (list.length > 0 && !FORBIDDEN_KEYS.has(key)) accounts[key] = list;
    }
    if (Object.keys(accounts).length === 0) {
      await io.remove(file).catch(() => undefined);
      return;
    }
    const payload: PersistedEnvelope = { v: VERSION, accounts };
    const sealed = box.encrypt(JSON.stringify(payload));
    await io.write(file, sealed);
  };

  return {
    list(accountKey: string): Promise<RecentMeetingItem[]> {
      return enqueue(async () => {
        if (typeof accountKey !== 'string' || accountKey.length === 0 || FORBIDDEN_KEYS.has(accountKey)) return [];
        await ensureLoaded(now());
        return (memory.get(accountKey) ?? []).map((item) => ({ ...item }));
      });
    },

    record(accountKey: string, item: RecentMeetingRecordInput): Promise<RecentMeetingItem[]> {
      return enqueue(async () => {
        if (typeof accountKey !== 'string' || accountKey.length === 0 || FORBIDDEN_KEYS.has(accountKey)) return [];
        const nowMs = now();
        await ensureLoaded(nowMs);
        const sanitized = sanitizeRecentMeetingItem({ ...item, status: item.status ?? 'uploaded' }, nowMs);
        if (!sanitized) {
          return (memory.get(accountKey) ?? []).map((entry) => ({ ...entry }));
        }
        pendingRemovedByAccount.get(accountKey)?.delete(sanitized.meetingId);
        const existing = memory.get(accountKey) ?? [];
        const merged = normalizeAccountList([sanitized, ...existing.filter((e) => e.meetingId !== sanitized.meetingId)], nowMs);
        if (merged.length > 0) memory.set(accountKey, merged);
        else memory.delete(accountKey);
        pruneAll(nowMs);
        await persist().catch(() => undefined);
        return (memory.get(accountKey) ?? []).map((entry) => ({ ...entry }));
      });
    },

    updateStatus(
      accountKey: string,
      meetingId: string,
      status: RecentMeetingStatus,
      lengthSeconds?: number | null | undefined,
    ): Promise<{ changed: boolean; items: RecentMeetingItem[] }> {
      return enqueue(async () => {
        if (
          typeof accountKey !== 'string' ||
          accountKey.length === 0 ||
          FORBIDDEN_KEYS.has(accountKey) ||
          !VALID_RECENT_STATUSES.has(status)
        ) {
          return { changed: false, items: [] };
        }
        const id = typeof meetingId === 'string' ? meetingId.trim().toLowerCase() : '';
        if (!UUID_RE.test(id)) return { changed: false, items: [] };
        const nowMs = now();
        await ensureLoaded(nowMs);
        const existing = memory.get(accountKey) ?? [];
        let changed = false;
        const next = existing.map((entry) => {
          if (entry.meetingId !== id) return entry;
          const nextLength =
            typeof lengthSeconds === 'number' && Number.isFinite(lengthSeconds) && lengthSeconds > 0
              ? Math.min(MAX_LENGTH_SECONDS, Math.round(lengthSeconds))
              : entry.lengthSeconds;
          if (entry.status === status && entry.lengthSeconds === nextLength) return entry;
          changed = true;
          return { ...entry, status, lengthSeconds: nextLength };
        });
        if (changed) {
          memory.set(accountKey, next);
          await persist().catch(() => undefined);
        }
        return { changed, items: next.map((entry) => ({ ...entry })) };
      });
    },

    remove(accountKey: string, meetingId: string): Promise<{ removed: boolean; items: RecentMeetingItem[] }> {
      return enqueue(async () => {
        if (typeof accountKey !== 'string' || accountKey.length === 0 || FORBIDDEN_KEYS.has(accountKey)) {
          return { removed: false, items: [] };
        }
        const id = typeof meetingId === 'string' ? meetingId.trim().toLowerCase() : '';
        const nowMs = now();
        await ensureLoaded(nowMs);
        if (!UUID_RE.test(id)) return { removed: false, items: (memory.get(accountKey) ?? []).map((entry) => ({ ...entry })) };
        if (!loadedFromDisk) {
          let removedIds = pendingRemovedByAccount.get(accountKey);
          if (!removedIds) {
            removedIds = new Set<string>();
            pendingRemovedByAccount.set(accountKey, removedIds);
          }
          removedIds.add(id);
        }
        const existing = memory.get(accountKey) ?? [];
        const next = existing.filter((entry) => entry.meetingId !== id);
        if (next.length === existing.length) {
          return { removed: false, items: existing.map((entry) => ({ ...entry })) };
        }
        if (next.length > 0) memory.set(accountKey, next);
        else memory.delete(accountKey);
        await persist().catch(() => undefined);
        return { removed: true, items: next.map((entry) => ({ ...entry })) };
      });
    },

    clearAccount(accountKey: string): Promise<void> {
      return enqueue(async () => {
        if (typeof accountKey !== 'string' || accountKey.length === 0 || FORBIDDEN_KEYS.has(accountKey)) return;
        await ensureLoaded(now());
        if (!loadedFromDisk) {
          pendingClearedAccounts.add(accountKey);
          pendingRemovedByAccount.delete(accountKey);
        }
        if (!memory.has(accountKey)) return;
        memory.delete(accountKey);
        await persist().catch(() => undefined);
      });
    },
  };
}

export async function applyRecentMeetingServerStatus(
  store: RecentMeetingsStore,
  accountKey: string | null,
  meetingId: string,
  result: DesktopMeetingStatusResult,
): Promise<{ changed: boolean; unauthorized: boolean; items: RecentMeetingItem[] | null }> {
  if (!accountKey || FORBIDDEN_KEYS.has(accountKey)) {
    return { changed: false, unauthorized: false, items: null };
  }
  if (result.state === 'found') {
    const updated = await store.updateStatus(accountKey, meetingId, mapServerStatusToRecent(result), result.lengthSeconds);
    return { changed: updated.changed, unauthorized: false, items: updated.items };
  }
  if (result.state === 'not_found') {
    const removed = await store.remove(accountKey, meetingId);
    return { changed: removed.removed, unauthorized: false, items: removed.items };
  }
  if (result.state === 'unauthorized') {
    return { changed: false, unauthorized: true, items: null };
  }
  return { changed: false, unauthorized: false, items: null };
}

export interface RecentMeetingsRefreshSession {
  key: string;
  apiUrl: string;
  token: string;
  tokenId?: string | null | undefined;
  meetingsEnabled: boolean;
}

export interface RecentMeetingsRefresherDeps {
  store: RecentMeetingsStore;
  getSession(): RecentMeetingsRefreshSession | null;
  isHomeVisible(): boolean;
  fetchStatus(apiUrl: string, token: string, meetingId: string, signal: AbortSignal): Promise<DesktopMeetingStatusResult>;
  onUpdate(key: string, items: RecentMeetingItem[], refreshing: boolean): void;
  onUnauthorized?: (() => void) | undefined;
  pollIntervalMs?: number | undefined;
  maxAutoPolls?: number | undefined;
  terminalRecheckMs?: number | undefined;
  concurrency?: number | undefined;
  now?: (() => number) | undefined;
  setInterval?: ((cb: () => void, ms: number) => unknown) | undefined;
  clearInterval?: ((handle: unknown) => void) | undefined;
  log?: ((message: string) => void) | undefined;
}

export interface RecentMeetingsRefresher {
  syncSession(): { becameActive: boolean; tokenChanged: boolean };
  onHomeOpened(): Promise<RecentMeetingItem[]>;
  onHomeHidden(): void;
  onHomeVisible(): Promise<RecentMeetingItem[]>;
  onHomeClosed(): void;
  onMeetingRecorded(accountKey: string, meetingId: string): void;
  refreshNow(forceAll?: boolean): Promise<RecentMeetingItem[]>;
  suspend(): void;
  resume(): void;
  stop(): void;
  isRefreshing(): boolean;
}

function canQueryStatusWithSession(item: RecentMeetingItem, sess: RecentMeetingsRefreshSession): boolean {
  return typeof sess.tokenId === 'string' && sess.tokenId.length > 0 && item.tokenId === sess.tokenId;
}

export function createRecentMeetingsRefresher(deps: RecentMeetingsRefresherDeps): RecentMeetingsRefresher {
  const pollIntervalMs = deps.pollIntervalMs ?? RECENT_STATUS_POLL_MS;
  const maxAutoPolls = deps.maxAutoPolls ?? RECENT_STATUS_MAX_AUTO_POLLS;
  const terminalRecheckMs = deps.terminalRecheckMs ?? RECENT_TERMINAL_RECHECK_MS;
  const concurrency = Math.max(1, Math.min(5, deps.concurrency ?? RECENT_STATUS_CONCURRENCY));
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setInterval ?? ((cb: () => void, ms: number) => setInterval(cb, ms));
  const clearTimer = deps.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
  const log = deps.log ?? (() => undefined);

  let activeKey: string | null = null;
  let activeTokenId: string | null = null;
  let refreshSeq = 0;
  let refreshing = false;
  let pendingUiRefreshClearKey: string | null = null;
  let suspended = false;
  let autoPollCount = 0;
  let pollTimer: unknown;
  let inFlight: {
    key: string;
    forceAll: boolean;
    includeTerminal: boolean;
    syncUiOnSkip: boolean;
    controller: AbortController;
    promise: Promise<RecentMeetingItem[]>;
  } | null = null;
  const checkedAtById = new Map<string, number>();

  const needsTerminalCheck = (meetingId: string, nowMs: number): boolean => {
    const checkedAt = checkedAtById.get(meetingId);
    return checkedAt === undefined || nowMs - checkedAt >= terminalRecheckMs;
  };

  const notifyUpdate = (accountKey: string, items: RecentMeetingItem[], isRefreshing: boolean): void => {
    try {
      deps.onUpdate(accountKey, items, isRefreshing);
    } catch (error: unknown) {
      log(`recent meetings update listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const stopTimer = (): void => {
    if (pollTimer !== undefined) clearTimer(pollTimer);
    pollTimer = undefined;
  };

  const sessionForPolling = (): RecentMeetingsRefreshSession | null => {
    if (suspended) return null;
    const sess = deps.getSession();
    if (!sess || !sess.meetingsEnabled || !sess.key || FORBIDDEN_KEYS.has(sess.key)) return null;
    return sess;
  };

  const syncSessionInternal = (): {
    session: RecentMeetingsRefreshSession | null;
    becameActive: boolean;
    tokenChanged: boolean;
  } => {
    const sess = sessionForPolling();
    const visibleKey = suspended ? null : (deps.getSession()?.key ?? null);
    const nextKey = sess?.key ?? null;
    const nextTokenId = sess?.tokenId ?? null;
    const prevKey = activeKey;
    const prevTokenId = activeTokenId;
    if (nextKey !== prevKey || nextTokenId !== prevTokenId) {
      const clearSeq = ++refreshSeq;
      const clearKey = (refreshing ? prevKey : null) ?? pendingUiRefreshClearKey;
      inFlight?.controller.abort();
      inFlight = null;
      checkedAtById.clear();
      autoPollCount = 0;
      refreshing = false;
      pendingUiRefreshClearKey = null;
      stopTimer();
      activeKey = nextKey;
      activeTokenId = nextTokenId;
      if (clearKey !== null && visibleKey === clearKey && !FORBIDDEN_KEYS.has(clearKey)) {
        pendingUiRefreshClearKey = clearKey;
        void deps.store
          .list(clearKey)
          .then((items) => {
            const curKey = suspended ? null : (deps.getSession()?.key ?? null);
            if (clearSeq === refreshSeq && curKey === clearKey) {
              if (pendingUiRefreshClearKey === clearKey) pendingUiRefreshClearKey = null;
              notifyUpdate(clearKey, items, false);
            }
          })
          .catch(() => undefined);
      }
    }
    return {
      session: sess,
      becameActive: prevKey === null && nextKey !== null,
      tokenChanged: nextKey !== null && prevKey === nextKey && prevTokenId !== nextTokenId,
    };
  };

  const armPollTimer = (sess: RecentMeetingsRefreshSession | null): void => {
    if (!sess || !deps.isHomeVisible() || autoPollCount >= maxAutoPolls) {
      stopTimer();
      return;
    }
    if (pollTimer === undefined) {
      pollTimer = setTimer(() => {
        if (suspended || !deps.isHomeVisible() || autoPollCount >= maxAutoPolls) {
          stopTimer();
          return;
        }
        autoPollCount += 1;
        void runRefresh({ forceAll: false, includeTerminal: false, syncUiOnSkip: false });
      }, pollIntervalMs);
    }
  };

  const syncTimer = (items: readonly RecentMeetingItem[], sess = sessionForPolling()): void => {
    const hasPending =
      sess !== null && items.some((item) => !isTerminalRecentStatus(item.status) && canQueryStatusWithSession(item, sess));
    if (!hasPending) {
      stopTimer();
      return;
    }
    armPollTimer(sess);
  };

  const runRefresh = (opts: { forceAll: boolean; includeTerminal: boolean; syncUiOnSkip: boolean }): Promise<RecentMeetingItem[]> => {
    const { session: sess } = syncSessionInternal();
    if (!sess) {
      stopTimer();
      return Promise.resolve([]);
    }
    if (inFlight !== null && inFlight.key === sess.key) {
      const satisfies =
        (!opts.forceAll || inFlight.forceAll) &&
        (!opts.includeTerminal || inFlight.includeTerminal) &&
        (!opts.syncUiOnSkip || inFlight.syncUiOnSkip);
      if (satisfies) {
        return inFlight.promise;
      }
      inFlight.controller.abort();
      inFlight = null;
    }

    const key = sess.key;
    const seq = ++refreshSeq;
    const controller = new AbortController();

    const run = (async (): Promise<RecentMeetingItem[]> => {
      const initialItems = await deps.store.list(key).catch(() => [] as RecentMeetingItem[]);
      const initialSession = sessionForPolling();
      if (
        seq !== refreshSeq ||
        initialSession?.key !== key ||
        initialSession?.tokenId !== sess.tokenId ||
        controller.signal.aborted
      ) {
        if (seq === refreshSeq && pendingUiRefreshClearKey === key) {
          refreshing = false;
          pendingUiRefreshClearKey = null;
          if ((suspended ? null : (deps.getSession()?.key ?? null)) === key) notifyUpdate(key, initialItems, false);
        }
        return [];
      }
      const eligible = initialItems.filter((item) => canQueryStatusWithSession(item, sess));
      const checkNowMs = now();
      const targets = opts.forceAll
        ? [...eligible]
        : opts.includeTerminal
          ? eligible.filter((item) => !isTerminalRecentStatus(item.status) || needsTerminalCheck(item.meetingId, checkNowMs))
          : eligible.filter((item) => !isTerminalRecentStatus(item.status));

      if (targets.length === 0) {
        if (opts.forceAll || opts.syncUiOnSkip || refreshing || pendingUiRefreshClearKey === key) {
          refreshing = false;
          if (pendingUiRefreshClearKey === key) pendingUiRefreshClearKey = null;
          notifyUpdate(key, initialItems, false);
        }
        syncTimer(initialItems, sess);
        return initialItems;
      }

      if (opts.forceAll) {
        refreshing = true;
        pendingUiRefreshClearKey = key;
        notifyUpdate(key, initialItems, true);
      }

      let anyChanged = false;
      let sawUnauthorized = false;
      const queue = [...targets];

      const worker = async (): Promise<void> => {
        while (queue.length > 0) {
          const curBefore = sessionForPolling();
          if (
            seq !== refreshSeq ||
            controller.signal.aborted ||
            curBefore?.key !== key ||
            curBefore?.tokenId !== sess.tokenId
          ) {
            return;
          }
          const entry = queue.shift();
          if (!entry) return;
          let result: DesktopMeetingStatusResult;
          try {
            result = await deps.fetchStatus(sess.apiUrl, sess.token, entry.meetingId, controller.signal);
          } catch {
            result = { state: 'unknown' };
          }
          const curAfter = sessionForPolling();
          if (
            seq !== refreshSeq ||
            controller.signal.aborted ||
            curAfter?.key !== key ||
            curAfter?.tokenId !== sess.tokenId
          ) {
            return;
          }
          if (result.state === 'found') {
            checkedAtById.set(entry.meetingId, now());
          } else if (result.state === 'not_found') {
            checkedAtById.delete(entry.meetingId);
          }
          const applied = await applyRecentMeetingServerStatus(deps.store, key, entry.meetingId, result).catch(() => ({
            changed: false,
            unauthorized: false,
            items: null,
          }));
          if (applied.unauthorized) {
            sawUnauthorized = true;
            controller.abort();
            return;
          }
          if (applied.changed) anyChanged = true;
        }
      };

      let latest = initialItems;
      try {
        await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));
      } catch (error: unknown) {
        log(`recent status refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        latest = await deps.store.list(key).catch(() => initialItems);
        const curFinal = sessionForPolling();
        const sameKey = seq === refreshSeq && curFinal !== null && curFinal.key === key;
        const sameToken = sameKey && curFinal.tokenId === sess.tokenId;
        if (sameKey) {
          const wasRefreshing = refreshing;
          refreshing = false;
          if (opts.forceAll || opts.syncUiOnSkip || wasRefreshing || pendingUiRefreshClearKey === key || anyChanged) {
            if (pendingUiRefreshClearKey === key) pendingUiRefreshClearKey = null;
            notifyUpdate(key, latest, false);
          }
          if (sawUnauthorized && sameToken) {
            stopTimer();
          } else {
            syncTimer(latest, curFinal);
          }
        } else if (seq === refreshSeq) {
          const wasRefreshing = refreshing;
          refreshing = false;
          const visibleKey = suspended ? null : (deps.getSession()?.key ?? null);
          if (
            visibleKey === key &&
            (opts.forceAll || opts.syncUiOnSkip || wasRefreshing || pendingUiRefreshClearKey === key)
          ) {
            if (pendingUiRefreshClearKey === key) pendingUiRefreshClearKey = null;
            notifyUpdate(key, latest, false);
          }
        }
        const curAuth = sessionForPolling();
        if (sawUnauthorized && seq === refreshSeq && curAuth !== null && curAuth.key === key && curAuth.tokenId === sess.tokenId) {
          deps.onUnauthorized?.();
        }
      }
      return seq === refreshSeq && sessionForPolling()?.key === key ? latest : [];
    })();

    const tracked = run.finally(() => {
      if (inFlight?.promise === tracked) inFlight = null;
    });
    inFlight = {
      key,
      forceAll: opts.forceAll,
      includeTerminal: opts.includeTerminal,
      syncUiOnSkip: opts.syncUiOnSkip,
      controller,
      promise: tracked,
    };
    return tracked;
  };

  return {
    syncSession() {
      const { becameActive, tokenChanged } = syncSessionInternal();
      return { becameActive, tokenChanged };
    },
    onHomeOpened() {
      autoPollCount = 0;
      return runRefresh({ forceAll: false, includeTerminal: true, syncUiOnSkip: true });
    },
    onHomeHidden() {
      if (inFlight === null && !refreshing && pollTimer === undefined) return;
      const hiddenSeq = ++refreshSeq;
      inFlight?.controller.abort();
      inFlight = null;
      const clearKey = (refreshing ? activeKey : null) ?? pendingUiRefreshClearKey;
      refreshing = false;
      stopTimer();
      if (clearKey !== null) {
        pendingUiRefreshClearKey = clearKey;
        const sess = sessionForPolling();
        if (sess && sess.key === clearKey) {
          void deps.store
            .list(sess.key)
            .then((items) => {
              if (hiddenSeq === refreshSeq && sessionForPolling()?.key === sess.key) {
                if (pendingUiRefreshClearKey === sess.key) pendingUiRefreshClearKey = null;
                notifyUpdate(sess.key, items, false);
              }
            })
            .catch(() => undefined);
        }
      }
    },
    onHomeVisible() {
      if (suspended || !deps.isHomeVisible()) return Promise.resolve([]);
      autoPollCount = 0;
      return runRefresh({ forceAll: false, includeTerminal: true, syncUiOnSkip: true });
    },
    onHomeClosed() {
      refreshSeq += 1;
      inFlight?.controller.abort();
      inFlight = null;
      refreshing = false;
      pendingUiRefreshClearKey = null;
      checkedAtById.clear();
      autoPollCount = 0;
      stopTimer();
    },
    onMeetingRecorded(accountKey: string, meetingId: string) {
      const { session: sess } = syncSessionInternal();
      if (!sess || sess.key !== accountKey) return;
      const normalizedId = typeof meetingId === 'string' ? meetingId.trim().toLowerCase() : '';
      if (normalizedId) checkedAtById.delete(normalizedId);
      autoPollCount = 0;
      if (typeof sess.tokenId === 'string' && sess.tokenId.length > 0) {
        armPollTimer(sess);
      }
    },
    refreshNow(forceAll = true) {
      if (forceAll) autoPollCount = 0;
      return runRefresh({ forceAll, includeTerminal: true, syncUiOnSkip: forceAll });
    },
    suspend() {
      const clearKey = (refreshing ? activeKey : null) ?? pendingUiRefreshClearKey;
      suspended = true;
      refreshSeq += 1;
      inFlight?.controller.abort();
      inFlight = null;
      refreshing = false;
      pendingUiRefreshClearKey = null;
      stopTimer();
      if (clearKey !== null && !FORBIDDEN_KEYS.has(clearKey)) {
        const key = clearKey;
        void deps.store
          .list(key)
          .then((items) => notifyUpdate(key, items, false))
          .catch(() => undefined);
      }
    },
    resume() {
      suspended = false;
      if (deps.isHomeVisible() && sessionForPolling()) {
        autoPollCount = 0;
        void runRefresh({ forceAll: false, includeTerminal: true, syncUiOnSkip: true });
      }
    },
    stop() {
      refreshSeq += 1;
      activeKey = null;
      activeTokenId = null;
      inFlight?.controller.abort();
      inFlight = null;
      refreshing = false;
      pendingUiRefreshClearKey = null;
      checkedAtById.clear();
      autoPollCount = 0;
      stopTimer();
    },
    isRefreshing() {
      return refreshing;
    },
  };
}
