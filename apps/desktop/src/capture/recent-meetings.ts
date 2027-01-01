// SPDX-License-Identifier: AGPL-3.0-only
// Encrypted per-account recent recorded meetings history for Ludy Desktop Home (#8536).
// Seals titles and metadata via Electron safeStorage (SecretBox) so meeting titles are never written in plaintext
// to disk; falls back to in-memory-only storage when no OS key store is available. Strictly scoped per account
// (`ludyUrl|apiUrl|orgId|userId`), bounded to 5 items per account and 7 days retention.
import type { DesktopMeetingServerStatus, DesktopMeetingStatusResult } from '../server-api.ts';
import type { FileIO, SecretBox } from '../token-store.ts';

export const MAX_RECENT_MEETINGS = 5;
export const RECENT_MEETING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const MAX_RECENT_TITLE_CHARS = 160;
export const MAX_RECENT_ACCOUNTS = 20;
export const RECENT_STATUS_POLL_MS = 15_000;
export const RECENT_STATUS_MAX_AUTO_POLLS = 20;
export const RECENT_STATUS_CONCURRENCY = 2;
export const RECENT_TERMINAL_RECHECK_MS = 5 * 60 * 1000;
const MIN_POLL_INTERVAL_MS = 1_000;
const MAX_POLL_INTERVAL_MS = 60 * 60 * 1000;
const MIN_MAX_AUTO_POLLS = 1;
const MAX_MAX_AUTO_POLLS = 1_000;
const MIN_TERMINAL_RECHECK_MS = 1_000;
const MAX_TERMINAL_RECHECK_MS = 24 * 60 * 60 * 1000;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 5;
const MAX_DISK_ACCOUNTS_SCAN = 100;
const MAX_NORMALIZE_ITEMS_SCAN = 100;
const MAX_RAW_TEXT_SCAN = 16_384;
const MAX_LOG_CHARS = 512;
const MAX_TOKEN_ID_CHARS = 128;
const MAX_ACCOUNT_KEY_CHARS = 512;
const MAX_LENGTH_SECONDS = 24 * 3600;
const DEFAULT_MEETING_TITLE = 'Cuộc họp';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WHITESPACE_CHAR_RE = /^[\s\u0085]$/u;
const FORMAT_CHAR_RE = /^\p{Cf}$/u;
const COMBINING_MARK_RE = /^\p{M}$/u;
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

function isInvisibleFillerCode(code: number): boolean {
  return (
    code === 0x034f ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xffa0
  );
}

function hasUnsafeChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
    if (code === 0x2028 || code === 0x2029 || isInvisibleFillerCode(code)) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      const cp = value.slice(i, i + 2);
      const codePoint = value.codePointAt(i) ?? 0;
      if ((codePoint >= 0xe0000 && codePoint <= 0xe007f) || FORMAT_CHAR_RE.test(cp)) return true;
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
    if (FORMAT_CHAR_RE.test(value.charAt(i))) return true;
  }
  return false;
}

function truncateUtf16Safe(value: string, maxChars: number): string {
  if (maxChars <= 0 || value.length === 0) return '';
  if (value.length <= maxChars) return value;
  let end = maxChars;
  // Never split a UTF-16 surrogate pair at the boundary.
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  // Back off trailing combining marks so truncation never orphans diacritics.
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    let step = 1;
    if (code >= 0xdc00 && code <= 0xdfff && end >= 2) {
      const prev = value.charCodeAt(end - 2);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        step = 2;
      }
    }
    const cp = value.slice(end - step, end);
    if (!COMBINING_MARK_RE.test(cp)) break;
    end -= step;
  }
  return value.slice(0, end).trimEnd();
}

function cleanSingleLineText(raw: string, maxChars: number): string {
  if (maxChars <= 0 || raw.length === 0) return '';
  const rawScanLimit = Math.min(raw.length, MAX_RAW_TEXT_SCAN);
  const maxCollected = maxChars * 4 + 4;
  let out = '';
  let collected = 0;
  let pendingSpace = false;
  let i = 0;

  while (i < rawScanLimit && collected < maxCollected) {
    const code = raw.charCodeAt(i);
    if (code <= 0x9f) {
      i += 1;
      if (code === 0x20 || (code >= 0x09 && code <= 0x0d) || code === 0x85) {
        if (collected > 0) pendingSpace = true;
        continue;
      }
      if (code < 0x20 || code >= 0x7f) {
        continue;
      }
      if (pendingSpace) {
        out += ' ';
        collected += 1;
        pendingSpace = false;
        if (collected >= maxCollected) break;
      }
      out += String.fromCharCode(code);
      collected += 1;
      continue;
    }

    if (isInvisibleFillerCode(code)) {
      i += 1;
      continue;
    }

    let cp: string;
    let codePoint: number;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          cp = raw.slice(i, i + 2);
          codePoint = raw.codePointAt(i) ?? 0;
          i += 2;
        } else {
          i += 1;
          continue;
        }
      } else {
        i += 1;
        continue;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      i += 1;
      continue;
    } else {
      cp = raw.charAt(i);
      codePoint = code;
      i += 1;
    }

    // Strip \p{Cf} and Unicode Tags before whitespace so U+FEFF is removed instead of becoming a space.
    if ((codePoint >= 0xe0000 && codePoint <= 0xe007f) || FORMAT_CHAR_RE.test(cp)) {
      continue;
    }
    if (WHITESPACE_CHAR_RE.test(cp)) {
      if (collected > 0) pendingSpace = true;
      continue;
    }

    if (pendingSpace) {
      out += ' ';
      collected += 1;
      pendingSpace = false;
      if (collected >= maxCollected) break;
    }
    out += cp;
    collected += cp.length;
  }

  return truncateUtf16Safe(out.normalize('NFC').trim(), maxChars);
}

function readOwnProp(obj: Record<string, unknown>, key: string): { ok: true; value: unknown } | { ok: false } {
  try {
    if (!Object.hasOwn(obj, key)) return { ok: true, value: undefined };
    return { ok: true, value: obj[key] };
  } catch {
    return { ok: false };
  }
}

function isValidNowMs(nowMs: unknown): nowMs is number {
  return typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs > 0;
}

function isValidStoreAccountKey(key: unknown): key is string {
  return (
    typeof key === 'string' &&
    key.length > 0 &&
    key.length <= MAX_ACCOUNT_KEY_CHARS &&
    !FORBIDDEN_KEYS.has(key) &&
    !hasUnsafeChars(key)
  );
}

function validateKeySegment(value: unknown, allowEmpty: boolean): string | null {
  if (typeof value !== 'string') return null;
  if (value.length > MAX_ACCOUNT_KEY_CHARS || hasUnsafeChars(value) || value.includes('|')) return null;
  const trimmed = value.trim();
  if (!allowEmpty && trimmed.length === 0) return null;
  return trimmed;
}

function sanitizeTokenId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (raw.length > MAX_RAW_TEXT_SCAN || hasUnsafeChars(raw)) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_TOKEN_ID_CHARS ? trimmed : undefined;
}

function formatErrorMessage(error: unknown): string {
  let raw = '';
  if (error instanceof Error) {
    try {
      raw = typeof error.message === 'string' ? error.message : '';
    } catch {
      raw = '';
    }
  } else if (typeof error === 'string') {
    raw = error;
  } else {
    try {
      raw = String(error);
    } catch {
      raw = '';
    }
  }
  const cleaned = cleanSingleLineText(raw, MAX_LOG_CHARS);
  return cleaned.length > 0 ? cleaned : 'unknown error';
}

function clampFinitePositiveInt(raw: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

export function recentMeetingsKeyFor(identity: {
  ludyUrl: string;
  apiUrl?: string | undefined;
  orgId?: string | null | undefined;
  userId?: string | null | undefined;
}): string | null {
  if (identity === null || typeof identity !== 'object') return null;
  let rawLudyUrl: unknown;
  let rawApiUrl: unknown;
  let rawOrgId: unknown;
  let rawUserId: unknown;
  try {
    rawLudyUrl = identity.ludyUrl;
    rawApiUrl = identity.apiUrl;
    rawOrgId = identity.orgId;
    rawUserId = identity.userId;
  } catch {
    return null;
  }
  const ludyUrl = validateKeySegment(rawLudyUrl, false);
  if (ludyUrl === null) return null;
  const apiUrl = rawApiUrl === undefined ? ludyUrl : validateKeySegment(rawApiUrl, false);
  if (apiUrl === null) return null;
  const orgId = validateKeySegment(rawOrgId, false);
  if (orgId === null) return null;
  const userId = rawUserId === undefined || rawUserId === null ? '' : validateKeySegment(rawUserId, true);
  if (userId === null) return null;
  const key = `${ludyUrl}|${apiUrl}|${orgId}|${userId}`;
  return isValidStoreAccountKey(key) ? key : null;
}

function stripControlChars(raw: string): string {
  return cleanSingleLineText(raw, MAX_RECENT_TITLE_CHARS);
}

export function sanitizeRecentMeetingItem(raw: unknown, nowMs: number): RecentMeetingItem | null {
  if (!isValidNowMs(nowMs)) return null;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const meetingIdProp = readOwnProp(obj, 'meetingId');
  if (
    !meetingIdProp.ok ||
    typeof meetingIdProp.value !== 'string' ||
    meetingIdProp.value.length > MAX_RAW_TEXT_SCAN ||
    hasUnsafeChars(meetingIdProp.value)
  ) {
    return null;
  }
  const meetingId = meetingIdProp.value.trim().toLowerCase();
  if (!UUID_RE.test(meetingId)) return null;

  const recordedAtProp = readOwnProp(obj, 'recordedAtMs');
  if (!recordedAtProp.ok) return null;
  const recordedAtMs =
    typeof recordedAtProp.value === 'number' && Number.isFinite(recordedAtProp.value)
      ? Math.floor(recordedAtProp.value)
      : NaN;
  if (!Number.isFinite(recordedAtMs) || recordedAtMs <= 0) return null;
  if (nowMs - recordedAtMs > RECENT_MEETING_MAX_AGE_MS) return null;
  if (recordedAtMs > nowMs + MAX_FUTURE_SKEW_MS) return null;

  const lengthProp = readOwnProp(obj, 'lengthSeconds');
  if (!lengthProp.ok) return null;
  const rawLength =
    typeof lengthProp.value === 'number' && Number.isFinite(lengthProp.value)
      ? Math.round(lengthProp.value)
      : 0;
  const lengthSeconds = Math.min(MAX_LENGTH_SECONDS, Math.max(0, rawLength));

  const titleProp = readOwnProp(obj, 'title');
  if (!titleProp.ok) return null;
  const cleanedTitle = typeof titleProp.value === 'string' ? stripControlChars(titleProp.value) : '';
  const title = cleanedTitle.length > 0 ? cleanedTitle : DEFAULT_MEETING_TITLE;

  const statusProp = readOwnProp(obj, 'status');
  if (!statusProp.ok) return null;
  const status: RecentMeetingStatus =
    typeof statusProp.value === 'string' && VALID_RECENT_STATUSES.has(statusProp.value)
      ? (statusProp.value as RecentMeetingStatus)
      : 'uploaded';

  const tokenIdProp = readOwnProp(obj, 'tokenId');
  if (!tokenIdProp.ok) return null;
  const tokenId = sanitizeTokenId(tokenIdProp.value);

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
  if (!Array.isArray(rawItems) || !isValidNowMs(nowMs)) return [];
  const byId = new Map<string, RecentMeetingItem>();
  const scanLimit = Math.min(rawItems.length, MAX_NORMALIZE_ITEMS_SCAN);
  for (let i = 0; i < scanLimit; i += 1) {
    let entry: unknown;
    try {
      if (!Object.hasOwn(rawItems, i)) continue;
      entry = rawItems[i];
    } catch {
      continue;
    }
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
  let dirty = false;
  // Last non-empty disk blob that failed decrypt/parse/envelope validation; quarantined only on record().
  let lastUnreadableBlob: Uint8Array | null = null;
  // Deletions made before the first successful disk load; applied on merge so they are never resurrected.
  const pendingClearedAccounts = new Set<string>();
  const pendingRemovedByAccount = new Map<string, Set<string>>();
  let queue: Promise<void> = Promise.resolve();

  const safeNow = (): number => {
    try {
      return now();
    } catch {
      return NaN;
    }
  };

  const isBoxAvailable = (): boolean => {
    try {
      return Boolean(box.isAvailable());
    } catch {
      return false;
    }
  };

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const pruneAll = (nowMs: number): void => {
    if (!isValidNowMs(nowMs)) return;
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

  const hasPendingTombstones = (): boolean =>
    pendingClearedAccounts.size > 0 || pendingRemovedByAccount.size > 0;

  const ensureLoaded = async (nowMs: number): Promise<void> => {
    if (!isValidNowMs(nowMs)) return;
    if (loadedFromDisk) {
      pruneAll(nowMs);
      if (dirty || hasPendingTombstones()) {
        await persist().catch(() => undefined);
      }
      return;
    }
    if (!isBoxAvailable()) {
      pruneAll(nowMs);
      return;
    }
    const hadInMemoryEntries = memory.size > 0;
    const hadTombstones = hasPendingTombstones();
    let blob: Uint8Array | null;
    try {
      blob = await io.read(file);
    } catch {
      // Transient read error: do not latch loadedFromDisk or overwrite disk with partial in-memory entries.
      lastUnreadableBlob = null;
      pruneAll(nowMs);
      return;
    }
    let staged: Map<string, RecentMeetingItem[]> | null = null;
    let diskReadAndParsed = false;
    try {
      if (blob === null || blob.byteLength === 0) {
        diskReadAndParsed = true;
      } else {
        const decrypted: unknown = box.decrypt(blob);
        if (typeof decrypted === 'string' && decrypted.length > 0) {
          const parsed: unknown = JSON.parse(decrypted);
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const envObj = parsed as Record<string, unknown>;
            const versionProp = readOwnProp(envObj, 'v');
            const accountsProp = readOwnProp(envObj, 'accounts');
            if (
              versionProp.ok &&
              versionProp.value === VERSION &&
              accountsProp.ok &&
              accountsProp.value !== null &&
              typeof accountsProp.value === 'object' &&
              !Array.isArray(accountsProp.value)
            ) {
              const accountsObj = accountsProp.value as Record<string, unknown>;
              const parsedAccounts = new Map<string, RecentMeetingItem[]>();
              let scannedAccounts = 0;
              for (const key in accountsObj) {
                if (!Object.hasOwn(accountsObj, key)) continue;
                if (scannedAccounts >= MAX_DISK_ACCOUNTS_SCAN) break;
                scannedAccounts += 1;
                if (!isValidStoreAccountKey(key)) continue;
                const valueProp = readOwnProp(accountsObj, key);
                if (!valueProp.ok) continue;
                parsedAccounts.set(key, normalizeAccountList(valueProp.value, nowMs));
              }
              staged = parsedAccounts;
              diskReadAndParsed = true;
            }
          }
        }
      }
    } catch {
      // Corrupt, invalid, or rotated-key history file: preserve the disk file, in-memory entries, and tombstones.
    }
    if (!diskReadAndParsed) {
      lastUnreadableBlob = blob !== null && blob.byteLength > 0 ? blob : null;
      pruneAll(nowMs);
      return;
    }
    lastUnreadableBlob = null;
    if (staged !== null) {
      for (const [key, rawDiskItems] of staged.entries()) {
        let diskItems = rawDiskItems;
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
    loadedFromDisk = true;
    pruneAll(nowMs);
    if ((hadInMemoryEntries && memory.size > 0) || (hadTombstones && blob !== null)) {
      await persist().catch(() => undefined);
    } else if (hadTombstones && blob === null) {
      pendingClearedAccounts.clear();
      pendingRemovedByAccount.clear();
    }
  };

  const persist = async (): Promise<void> => {
    // Never write plaintext titles or overwrite unread disk history before ensureLoaded succeeds.
    if (!loadedFromDisk || !isBoxAvailable()) return;
    dirty = true;
    const accounts = Object.create(null) as Record<string, RecentMeetingItem[]>;
    for (const [key, list] of memory.entries()) {
      if (list.length > 0 && isValidStoreAccountKey(key)) accounts[key] = list;
    }
    if (Object.keys(accounts).length === 0) {
      await io.remove(file);
    } else {
      const payload: PersistedEnvelope = { v: VERSION, accounts };
      const sealed = box.encrypt(JSON.stringify(payload));
      await io.write(file, sealed);
    }
    dirty = false;
    pendingClearedAccounts.clear();
    pendingRemovedByAccount.clear();
  };

  const recoverAndPersistUnreadable = async (): Promise<void> => {
    const unreadable = lastUnreadableBlob;
    if (loadedFromDisk || unreadable === null || !isBoxAvailable()) return;
    try {
      await io.write(`${file}.corrupt`, unreadable);
    } catch {
      // Cannot quarantine unreadable blob: leave the original file untouched and keep loadedFromDisk false.
      return;
    }
    loadedFromDisk = true;
    try {
      await persist();
      lastUnreadableBlob = null;
    } catch {
      // Keep original file unlatched and tombstones queued if sealing or writing the replacement fails.
      loadedFromDisk = false;
      dirty = false;
    }
  };

  return {
    list(accountKey: string): Promise<RecentMeetingItem[]> {
      return enqueue(async () => {
        if (!isValidStoreAccountKey(accountKey)) return [];
        const nowMs = safeNow();
        if (!isValidNowMs(nowMs)) return [];
        await ensureLoaded(nowMs);
        return (memory.get(accountKey) ?? []).map((item) => ({ ...item }));
      });
    },

    record(accountKey: string, item: RecentMeetingRecordInput): Promise<RecentMeetingItem[]> {
      return enqueue(async () => {
        if (!isValidStoreAccountKey(accountKey)) return [];
        const nowMs = safeNow();
        if (!isValidNowMs(nowMs)) return [];
        await ensureLoaded(nowMs);
        const sanitized = sanitizeRecentMeetingItem(item, nowMs);
        if (!sanitized) {
          return (memory.get(accountKey) ?? []).map((entry) => ({ ...entry }));
        }
        const removedIds = pendingRemovedByAccount.get(accountKey);
        if (removedIds) {
          removedIds.delete(sanitized.meetingId);
          if (removedIds.size === 0) pendingRemovedByAccount.delete(accountKey);
        }
        const existing = memory.get(accountKey) ?? [];
        const merged = normalizeAccountList([sanitized, ...existing.filter((e) => e.meetingId !== sanitized.meetingId)], nowMs);
        if (merged.length > 0) memory.set(accountKey, merged);
        else memory.delete(accountKey);
        pruneAll(nowMs);
        if (!loadedFromDisk && lastUnreadableBlob !== null && isBoxAvailable()) {
          await recoverAndPersistUnreadable();
        } else {
          await persist().catch(() => undefined);
        }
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
        if (!isValidStoreAccountKey(accountKey) || !VALID_RECENT_STATUSES.has(status)) {
          return { changed: false, items: [] };
        }
        if (typeof meetingId !== 'string' || meetingId.length > MAX_RAW_TEXT_SCAN || hasUnsafeChars(meetingId)) {
          return { changed: false, items: [] };
        }
        const id = meetingId.trim().toLowerCase();
        if (!UUID_RE.test(id)) return { changed: false, items: [] };
        const nowMs = safeNow();
        if (!isValidNowMs(nowMs)) return { changed: false, items: [] };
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
        if (!isValidStoreAccountKey(accountKey)) {
          return { removed: false, items: [] };
        }
        const nowMs = safeNow();
        if (!isValidNowMs(nowMs)) return { removed: false, items: [] };
        await ensureLoaded(nowMs);
        if (typeof meetingId !== 'string' || meetingId.length > MAX_RAW_TEXT_SCAN || hasUnsafeChars(meetingId)) {
          return { removed: false, items: (memory.get(accountKey) ?? []).map((entry) => ({ ...entry })) };
        }
        const id = meetingId.trim().toLowerCase();
        if (!UUID_RE.test(id)) {
          return { removed: false, items: (memory.get(accountKey) ?? []).map((entry) => ({ ...entry })) };
        }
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
        if (!isValidStoreAccountKey(accountKey)) return;
        const nowMs = safeNow();
        if (isValidNowMs(nowMs)) await ensureLoaded(nowMs);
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
  if (!isValidStoreAccountKey(accountKey)) {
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
  const sessTokenId = sanitizeTokenId(sess.tokenId);
  return sessTokenId !== undefined && item.tokenId === sessTokenId;
}

export function createRecentMeetingsRefresher(deps: RecentMeetingsRefresherDeps): RecentMeetingsRefresher {
  const pollIntervalMs = clampFinitePositiveInt(
    deps.pollIntervalMs,
    RECENT_STATUS_POLL_MS,
    MIN_POLL_INTERVAL_MS,
    MAX_POLL_INTERVAL_MS,
  );
  const maxAutoPolls = clampFinitePositiveInt(
    deps.maxAutoPolls,
    RECENT_STATUS_MAX_AUTO_POLLS,
    MIN_MAX_AUTO_POLLS,
    MAX_MAX_AUTO_POLLS,
  );
  const terminalRecheckMs = clampFinitePositiveInt(
    deps.terminalRecheckMs,
    RECENT_TERMINAL_RECHECK_MS,
    MIN_TERMINAL_RECHECK_MS,
    MAX_TERMINAL_RECHECK_MS,
  );
  const concurrency = clampFinitePositiveInt(
    deps.concurrency,
    RECENT_STATUS_CONCURRENCY,
    MIN_CONCURRENCY,
    MAX_CONCURRENCY,
  );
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
  let stopped = false;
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

  const safeLog = (message: string): void => {
    const cleaned = cleanSingleLineText(message, MAX_LOG_CHARS);
    if (cleaned.length === 0) return;
    try {
      log(cleaned);
    } catch {
      // Never let a throwing logger crash or wedge polling.
    }
  };

  const safeNow = (): number => {
    try {
      return now();
    } catch {
      return NaN;
    }
  };

  const safeGetSession = (): RecentMeetingsRefreshSession | null => {
    try {
      return deps.getSession() ?? null;
    } catch (error: unknown) {
      safeLog(`recent status getSession failed: ${formatErrorMessage(error)}`);
      return null;
    }
  };

  const safeIsHomeVisible = (): boolean => {
    try {
      return Boolean(deps.isHomeVisible());
    } catch (error: unknown) {
      safeLog(`recent status isHomeVisible failed: ${formatErrorMessage(error)}`);
      return false;
    }
  };

  const safeOnUpdate = (key: string, items: RecentMeetingItem[], isRef: boolean): void => {
    try {
      deps.onUpdate(key, items, isRef);
    } catch (error: unknown) {
      safeLog(`recent status onUpdate failed: ${formatErrorMessage(error)}`);
    }
  };

  const safeOnUnauthorized = (): void => {
    if (!deps.onUnauthorized) return;
    try {
      deps.onUnauthorized();
    } catch (error: unknown) {
      safeLog(`recent status onUnauthorized failed: ${formatErrorMessage(error)}`);
    }
  };

  const safeStoreList = async (
    key: string,
    fallback: RecentMeetingItem[],
  ): Promise<{ ok: boolean; items: RecentMeetingItem[] }> => {
    try {
      const items = await deps.store.list(key);
      return { ok: true, items };
    } catch (error: unknown) {
      safeLog(`recent status store.list failed: ${formatErrorMessage(error)}`);
      return { ok: false, items: fallback };
    }
  };

  const pruneCheckedAt = (items: readonly RecentMeetingItem[]): void => {
    if (checkedAtById.size === 0) return;
    const activeIds = new Set<string>();
    for (const item of items) {
      activeIds.add(item.meetingId);
    }
    for (const id of checkedAtById.keys()) {
      if (!activeIds.has(id)) {
        checkedAtById.delete(id);
      }
    }
  };

  const needsTerminalCheck = (meetingId: string, nowMs: number): boolean => {
    const checkedAt = checkedAtById.get(meetingId);
    if (checkedAt === undefined || !isValidNowMs(checkedAt) || !isValidNowMs(nowMs)) {
      return true;
    }
    return nowMs < checkedAt || nowMs - checkedAt >= terminalRecheckMs;
  };

  const stopTimer = (): void => {
    const handle = pollTimer;
    pollTimer = undefined;
    if (handle !== undefined) {
      try {
        clearTimer(handle);
      } catch (error: unknown) {
        safeLog(`recent status clearInterval failed: ${formatErrorMessage(error)}`);
      }
    }
  };

  const sessionForPolling = (): RecentMeetingsRefreshSession | null => {
    if (stopped || suspended) return null;
    const sess = safeGetSession();
    if (!sess || !sess.meetingsEnabled || !isValidStoreAccountKey(sess.key)) return null;
    return sess;
  };

  const syncSessionInternal = (): {
    session: RecentMeetingsRefreshSession | null;
    becameActive: boolean;
    tokenChanged: boolean;
  } => {
    if (stopped) {
      return { session: null, becameActive: false, tokenChanged: false };
    }
    const rawSess = suspended ? null : safeGetSession();
    const sess =
      rawSess && rawSess.meetingsEnabled && isValidStoreAccountKey(rawSess.key) ? rawSess : null;
    const visibleKey = rawSess?.key ?? null;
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
      if (clearKey !== null && visibleKey === clearKey && isValidStoreAccountKey(clearKey)) {
        pendingUiRefreshClearKey = clearKey;
        void safeStoreList(clearKey, []).then(({ ok, items }) => {
          if (!ok || stopped) return;
          const curKey = suspended ? null : (safeGetSession()?.key ?? null);
          if (clearSeq === refreshSeq && curKey === clearKey) {
            if (pendingUiRefreshClearKey === clearKey) pendingUiRefreshClearKey = null;
            safeOnUpdate(clearKey, items, false);
          }
        });
      }
    }
    return {
      session: sess,
      becameActive: prevKey === null && nextKey !== null,
      tokenChanged: nextKey !== null && prevKey === nextKey && prevTokenId !== nextTokenId,
    };
  };

  const armPollTimer = (sess: RecentMeetingsRefreshSession | null): void => {
    if (stopped || suspended || !sess || !safeIsHomeVisible() || autoPollCount >= maxAutoPolls) {
      stopTimer();
      return;
    }
    if (pollTimer === undefined) {
      try {
        pollTimer = setTimer(() => {
          if (stopped || suspended || !safeIsHomeVisible() || autoPollCount >= maxAutoPolls) {
            stopTimer();
            return;
          }
          autoPollCount += 1;
          void runRefresh({ forceAll: false, includeTerminal: false, syncUiOnSkip: false });
        }, pollIntervalMs);
      } catch (error: unknown) {
        pollTimer = undefined;
        safeLog(`recent status setInterval failed: ${formatErrorMessage(error)}`);
      }
    }
  };

  const syncTimer = (items: readonly RecentMeetingItem[], sess = sessionForPolling()): void => {
    if (stopped) {
      stopTimer();
      return;
    }
    const hasPending =
      sess !== null && items.some((item) => !isTerminalRecentStatus(item.status) && canQueryStatusWithSession(item, sess));
    if (!hasPending) {
      stopTimer();
      return;
    }
    armPollTimer(sess);
  };

  const runRefresh = (opts: { forceAll: boolean; includeTerminal: boolean; syncUiOnSkip: boolean }): Promise<RecentMeetingItem[]> => {
    if (stopped) {
      stopTimer();
      return Promise.resolve([]);
    }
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
      const initialList = await safeStoreList(key, []);
      const initialItems = initialList.items;
      const initialSession = sessionForPolling();
      if (
        stopped ||
        seq !== refreshSeq ||
        initialSession?.key !== key ||
        initialSession?.tokenId !== sess.tokenId ||
        controller.signal.aborted
      ) {
        if (!stopped && seq === refreshSeq && pendingUiRefreshClearKey === key) {
          refreshing = false;
          const visibleKey = suspended ? null : (safeGetSession()?.key ?? null);
          if (visibleKey !== key) {
            pendingUiRefreshClearKey = null;
          } else if (initialList.ok) {
            pendingUiRefreshClearKey = null;
            safeOnUpdate(key, initialItems, false);
          }
        }
        return [];
      }
      if (initialList.ok) {
        pruneCheckedAt(initialItems);
      }
      const eligible = initialItems.filter((item) => canQueryStatusWithSession(item, sess));
      const checkNowMs = safeNow();
      const targets = opts.forceAll
        ? [...eligible]
        : opts.includeTerminal
          ? eligible.filter((item) => !isTerminalRecentStatus(item.status) || needsTerminalCheck(item.meetingId, checkNowMs))
          : eligible.filter((item) => !isTerminalRecentStatus(item.status));

      if (targets.length === 0) {
        if (opts.forceAll || opts.syncUiOnSkip || refreshing || pendingUiRefreshClearKey === key) {
          refreshing = false;
          if (pendingUiRefreshClearKey === key) pendingUiRefreshClearKey = null;
          safeOnUpdate(key, initialItems, false);
        }
        syncTimer(initialItems, sess);
        return initialItems;
      }

      let anyChanged = false;
      let sawUnauthorized = false;
      const queue = [...targets];

      const worker = async (): Promise<void> => {
        while (queue.length > 0) {
          const curBefore = sessionForPolling();
          if (
            stopped ||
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
          } catch (error: unknown) {
            if (!controller.signal.aborted) {
              safeLog(`recent status fetch failed: ${formatErrorMessage(error)}`);
            }
            result = { state: 'unknown' };
          }
          const curAfter = sessionForPolling();
          if (
            stopped ||
            seq !== refreshSeq ||
            controller.signal.aborted ||
            curAfter?.key !== key ||
            curAfter?.tokenId !== sess.tokenId
          ) {
            return;
          }
          if (result.state === 'found') {
            const checkedNow = safeNow();
            if (isValidNowMs(checkedNow)) {
              checkedAtById.set(entry.meetingId, checkedNow);
            } else {
              checkedAtById.delete(entry.meetingId);
            }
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
        if (opts.forceAll) {
          refreshing = true;
          pendingUiRefreshClearKey = key;
          safeOnUpdate(key, initialItems, true);
        }
        await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));
      } catch (error: unknown) {
        safeLog(`recent status refresh failed: ${formatErrorMessage(error)}`);
      } finally {
        const finalList = await safeStoreList(key, initialItems);
        latest = finalList.items;
        const curFinal = sessionForPolling();
        const sameKey = !stopped && seq === refreshSeq && curFinal !== null && curFinal.key === key;
        const sameToken = sameKey && curFinal.tokenId === sess.tokenId;
        if (sameKey) {
          if (finalList.ok) {
            pruneCheckedAt(latest);
          }
          const wasRefreshing = refreshing;
          refreshing = false;
          if (opts.forceAll || opts.syncUiOnSkip || wasRefreshing || pendingUiRefreshClearKey === key || anyChanged) {
            if (pendingUiRefreshClearKey === key) pendingUiRefreshClearKey = null;
            safeOnUpdate(key, latest, false);
          }
          if (sawUnauthorized && sameToken) {
            stopTimer();
          } else {
            syncTimer(latest, curFinal);
          }
        } else if (!stopped && seq === refreshSeq) {
          const wasRefreshing = refreshing;
          refreshing = false;
          const visibleKey = suspended ? null : (safeGetSession()?.key ?? null);
          if (
            visibleKey === key &&
            (opts.forceAll || opts.syncUiOnSkip || wasRefreshing || pendingUiRefreshClearKey === key)
          ) {
            if (pendingUiRefreshClearKey === key) pendingUiRefreshClearKey = null;
            safeOnUpdate(key, latest, false);
          }
        } else if (stopped) {
          refreshing = false;
          pendingUiRefreshClearKey = null;
          stopTimer();
        }
        const curAuth = sessionForPolling();
        if (
          !stopped &&
          sawUnauthorized &&
          seq === refreshSeq &&
          curAuth !== null &&
          curAuth.key === key &&
          curAuth.tokenId === sess.tokenId
        ) {
          safeOnUnauthorized();
        }
      }
      return !stopped && seq === refreshSeq && sessionForPolling()?.key === key ? latest : [];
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
      if (stopped) return { becameActive: false, tokenChanged: false };
      const { becameActive, tokenChanged } = syncSessionInternal();
      return { becameActive, tokenChanged };
    },
    onHomeOpened() {
      if (stopped) return Promise.resolve([]);
      autoPollCount = 0;
      return runRefresh({ forceAll: false, includeTerminal: true, syncUiOnSkip: true });
    },
    onHomeHidden() {
      if (stopped) return;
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
          void safeStoreList(sess.key, []).then(({ ok, items }) => {
            if (!ok || stopped) return;
            if (hiddenSeq === refreshSeq && sessionForPolling()?.key === sess.key) {
              if (pendingUiRefreshClearKey === sess.key) pendingUiRefreshClearKey = null;
              safeOnUpdate(sess.key, items, false);
            }
          });
        }
      }
    },
    onHomeVisible() {
      if (stopped || suspended || !safeIsHomeVisible()) return Promise.resolve([]);
      autoPollCount = 0;
      return runRefresh({ forceAll: false, includeTerminal: true, syncUiOnSkip: true });
    },
    onHomeClosed() {
      if (stopped) return;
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
      if (stopped) return;
      const { session: sess } = syncSessionInternal();
      if (!sess || sess.key !== accountKey) return;
      const normalizedId = typeof meetingId === 'string' ? meetingId.trim().toLowerCase() : '';
      if (normalizedId) checkedAtById.delete(normalizedId);
      autoPollCount = 0;
      if (sanitizeTokenId(sess.tokenId) !== undefined) {
        armPollTimer(sess);
      }
    },
    refreshNow(forceAll = true) {
      if (stopped) return Promise.resolve([]);
      if (forceAll) autoPollCount = 0;
      return runRefresh({ forceAll, includeTerminal: true, syncUiOnSkip: forceAll });
    },
    suspend() {
      if (stopped) return;
      const clearKey = (refreshing ? activeKey : null) ?? pendingUiRefreshClearKey;
      suspended = true;
      const suspendSeq = ++refreshSeq;
      inFlight?.controller.abort();
      inFlight = null;
      refreshing = false;
      pendingUiRefreshClearKey = null;
      stopTimer();
      if (clearKey !== null && isValidStoreAccountKey(clearKey)) {
        pendingUiRefreshClearKey = clearKey;
        const key = clearKey;
        void safeStoreList(key, []).then(({ ok, items }) => {
          if (!ok || stopped) return;
          if (suspendSeq === refreshSeq && safeGetSession()?.key === key) {
            if (pendingUiRefreshClearKey === key) pendingUiRefreshClearKey = null;
            safeOnUpdate(key, items, false);
          }
        });
      }
    },
    resume() {
      if (stopped) return;
      suspended = false;
      if (safeIsHomeVisible() && sessionForPolling()) {
        autoPollCount = 0;
        void runRefresh({ forceAll: false, includeTerminal: true, syncUiOnSkip: true });
      }
    },
    stop() {
      stopped = true;
      suspended = true;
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
