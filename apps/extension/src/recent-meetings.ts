// SPDX-License-Identifier: AGPL-3.0-only
// Per-account recent recorded meetings history for the Ludy Chrome Extension (#8684, synced with Ludy Desktop #8536).
// Stored in chrome.storage.local (visible only to this extension), strictly isolated per
// `appAddress|apiAddress|orgId|tokenId`, capped at 5 items per account and 7 days retention, and cleared on sign-out.
import { parseAddress } from './ludy-address.ts';
import type { StorageArea } from './state.ts';

export const RECENT_MEETINGS_KEY = 'ludy-extension-recent-meetings';
export const MAX_RECENT_MEETINGS = 5;
export const RECENT_MEETING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const RECENT_MEETING_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const MAX_RECENT_TITLE_CHARS = 160;
export const MAX_RECENT_ORG_SLUG_CHARS = 64;
export const MAX_RECENT_ACCOUNTS = 20;
const MAX_ACCOUNT_KEY_SEGMENT_CHARS = 256;
const MAX_ACCOUNT_KEY_CHARS = MAX_ACCOUNT_KEY_SEGMENT_CHARS * 4 + 3;
const MAX_RAW_ACCOUNTS_SCAN = 200;
const MAX_RAW_ITEMS_PER_ACCOUNT = 200;
const MAX_RAW_TITLE_SCAN_CHARS = 16_384;
const MAX_LENGTH_SECONDS = 24 * 3600;
const DEFAULT_MEETING_TITLE = 'Cuộc họp';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMBINING_OR_ZWJ_RE = /^[\p{M}\u200D]$/u;
const UNSAFE_FORMAT_OR_VS_RE = /[\p{Cf}\p{Variation_Selector}\u2028\u2029]/u;
const VERSION = 1;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export type MeetingServerStatus = 'ready' | 'processing' | 'completed' | 'error';
export type RecentMeetingStatus = 'uploaded' | 'processing' | 'completed' | 'error';
export type RecentMeetingFilterId = 'all' | 'ready' | 'processing' | 'error';
export type RecentMeetingStatusBucket = Exclude<RecentMeetingFilterId, 'all'>;

export interface RecentMeetingFilterCounts {
  all: number;
  ready: number;
  processing: number;
  error: number;
}

export const RECENT_MEETING_FILTER_IDS: readonly RecentMeetingFilterId[] = [
  'all',
  'ready',
  'processing',
  'error',
] as const;

export interface RecentMeetingEntry {
  meetingId: string;
  title: string;
  recordedAtMs: number;
  lengthSeconds: number;
  status: RecentMeetingStatus;
}

interface StoredRecentEnvelope {
  v: 1;
  accounts: Record<string, RecentMeetingEntry[]>;
}

const VALID_RECENT_STATUSES: ReadonlySet<string> = new Set<RecentMeetingStatus>([
  'uploaded',
  'processing',
  'completed',
  'error',
]);

const VALID_FILTER_IDS: ReadonlySet<string> = new Set<RecentMeetingFilterId>(RECENT_MEETING_FILTER_IDS);

type StorageMethodName = 'get' | 'set' | 'remove';

interface BoundReadOps {
  get: StorageArea['get'];
}

interface BoundWriteOps extends BoundReadOps {
  set: StorageArea['set'];
  remove: StorageArea['remove'];
}

// Serialize read-modify-write mutations per StorageArea so concurrent status checks and sign-out clears never clobber.
const storageQueues = new WeakMap<StorageArea, Promise<void>>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeArrayLength(list: readonly unknown[]): number {
  try {
    const len = list.length;
    return typeof len === 'number' && Number.isFinite(len) && len > 0 ? Math.floor(len) : 0;
  } catch {
    return 0;
  }
}

function readIndex(list: readonly unknown[], index: number): unknown {
  try {
    return list[index];
  } catch {
    return undefined;
  }
}

function readProp(record: Record<string, unknown>, key: string): unknown {
  try {
    return record[key];
  } catch {
    return undefined;
  }
}

function safeHasOwn(record: Record<string, unknown>, key: string): boolean {
  try {
    return Object.hasOwn(record, key);
  } catch {
    return false;
  }
}

function safeObjectKeys(record: Record<string, unknown>): string[] {
  try {
    return Object.keys(record);
  } catch {
    return [];
  }
}

function snapshotStorageMethod<K extends StorageMethodName>(
  area: unknown,
  method: K,
): StorageArea[K] | null {
  if (!isPlainRecord(area)) return null;
  const fn = readProp(area, method);
  if (typeof fn !== 'function') return null;
  try {
    return Function.prototype.bind.call(fn, area) as StorageArea[K];
  } catch {
    return null;
  }
}

function snapshotReadOps(area: unknown): BoundReadOps | null {
  const get = snapshotStorageMethod(area, 'get');
  return get ? { get } : null;
}

function snapshotWriteOps(area: unknown): BoundWriteOps | null {
  const get = snapshotStorageMethod(area, 'get');
  const set = snapshotStorageMethod(area, 'set');
  const remove = snapshotStorageMethod(area, 'remove');
  if (!get || !set || !remove) return null;
  return { get, set, remove };
}

function enqueueMutation<T>(area: StorageArea, fallback: () => T, fn: () => Promise<T>): Promise<T> {
  if (!isPlainRecord(area)) {
    return Promise.resolve(fallback());
  }
  const prev = storageQueues.get(area) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  storageQueues.set(area, settled);
  return run;
}

function isValidNowMs(nowMs: unknown): nowMs is number {
  return typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs > 0;
}

function isStrippedTitleCodePoint(cp: number): boolean {
  return (
    cp <= 0x001f ||
    (cp >= 0x007f && cp <= 0x009f) ||
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x061c ||
    cp === 0x115f ||
    cp === 0x1160 ||
    cp === 0x17b4 ||
    cp === 0x17b5 ||
    (cp >= 0x180b && cp <= 0x180f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0x2800 ||
    cp === 0x3164 ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff ||
    cp === 0xffa0 ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

function hasUnsafeUnicodeChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        if (isStrippedTitleCodePoint(cp)) return true;
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
    if (isStrippedTitleCodePoint(code)) return true;
  }
  return UNSAFE_FORMAT_OR_VS_RE.test(value);
}

function isValidAccountKeySegment(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ACCOUNT_KEY_SEGMENT_CHARS &&
    value.trim() === value &&
    !value.includes('|') &&
    !hasUnsafeUnicodeChars(value)
  );
}

function isValidAccountKey(accountKey: unknown): accountKey is string {
  if (
    typeof accountKey !== 'string' ||
    accountKey.length === 0 ||
    accountKey.length > MAX_ACCOUNT_KEY_CHARS ||
    FORBIDDEN_KEYS.has(accountKey)
  ) {
    return false;
  }
  const parts = accountKey.split('|');
  return parts.length === 4 && parts.every((part) => isValidAccountKeySegment(part));
}

function hasRawMatchingAccountKey(stored: unknown, matcher: (key: string) => boolean): boolean {
  if (!isPlainRecord(stored)) return false;
  if (readProp(stored, 'v') !== VERSION) return false;
  const rawAccounts = readProp(stored, 'accounts');
  if (!isPlainRecord(rawAccounts)) return false;
  const keys = safeObjectKeys(rawAccounts);
  const limit = Math.min(keys.length, MAX_RAW_ACCOUNTS_SCAN);
  for (let i = 0; i < limit; i += 1) {
    if (matcher(keys[i]!)) return true;
  }
  return false;
}

function normalizeMeetingId(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 128 || hasUnsafeUnicodeChars(raw)) return null;
  const id = raw.trim().toLowerCase();
  return UUID_RE.test(id) ? id : null;
}

async function readStoredEnvelope(ops: BoundReadOps): Promise<unknown> {
  const result: unknown = await ops.get(RECENT_MEETINGS_KEY);
  if (!isPlainRecord(result)) {
    return undefined;
  }
  if (!safeHasOwn(result, RECENT_MEETINGS_KEY)) {
    return undefined;
  }
  return readProp(result, RECENT_MEETINGS_KEY);
}

export function recentMeetingsAccountKey(identity: {
  appAddress: string;
  apiAddress: string;
  orgId?: string | null | undefined;
  tokenId?: string | null | undefined;
}): string | null {
  if (!isPlainRecord(identity)) return null;
  const appAddress = readProp(identity, 'appAddress');
  const apiAddress = readProp(identity, 'apiAddress');
  const orgId = readProp(identity, 'orgId');
  const tokenId = readProp(identity, 'tokenId');
  if (
    !isValidAccountKeySegment(appAddress) ||
    !isValidAccountKeySegment(apiAddress) ||
    !isValidAccountKeySegment(orgId) ||
    !isValidAccountKeySegment(tokenId)
  ) {
    return null;
  }
  const key = `${appAddress}|${apiAddress}|${orgId}|${tokenId}`;
  return FORBIDDEN_KEYS.has(key) ? null : key;
}

export function mapServerStatusToRecent(server: {
  status: MeetingServerStatus;
  hasAudio: boolean;
  hasVideo: boolean;
}): RecentMeetingStatus {
  if (!isPlainRecord(server)) return 'uploaded';
  const status = readProp(server, 'status');
  if (status === 'completed') return 'completed';
  if (status === 'error') return 'error';
  if (status === 'processing') return 'processing';
  return 'uploaded';
}

export function isTerminalRecentStatus(status: RecentMeetingStatus): boolean {
  return status === 'completed' || status === 'error';
}

/** Maps a stored recent-meeting status into its triage filter bucket. */
export function categorizeRecentStatus(status: RecentMeetingStatus): RecentMeetingStatusBucket {
  if (status === 'completed') return 'ready';
  if (status === 'error') return 'error';
  return 'processing';
}

function tryReadItemStatus(item: unknown): { ok: true; status: unknown } | { ok: false } {
  if (!isPlainRecord(item)) return { ok: false };
  try {
    return { ok: true, status: item.status };
  } catch {
    return { ok: false };
  }
}

/** Counts recent meetings across All, Ready, Processing (including uploaded), and Error buckets. */
export function countRecentMeetings(
  items: readonly Pick<RecentMeetingEntry, 'status'>[],
): RecentMeetingFilterCounts {
  const counts: RecentMeetingFilterCounts = {
    all: 0,
    ready: 0,
    processing: 0,
    error: 0,
  };
  if (!safeIsArray(items)) return counts;
  const len = safeArrayLength(items);
  for (let i = 0; i < len; i += 1) {
    const res = tryReadItemStatus(readIndex(items, i));
    if (!res.ok) continue;
    counts.all += 1;
    counts[categorizeRecentStatus(res.status as RecentMeetingStatus)] += 1;
  }
  return counts;
}

/** Filters recent meetings by the selected status filter without mutating the input array. */
export function filterRecentMeetings<T extends Pick<RecentMeetingEntry, 'status'>>(
  items: readonly T[],
  filter: RecentMeetingFilterId,
): T[] {
  if (!safeIsArray(items) || typeof filter !== 'string' || !VALID_FILTER_IDS.has(filter)) {
    return [];
  }
  const out: T[] = [];
  const len = safeArrayLength(items);
  for (let i = 0; i < len; i += 1) {
    const item = readIndex(items, i);
    const res = tryReadItemStatus(item);
    if (!res.ok) continue;
    if (filter === 'all' || categorizeRecentStatus(res.status as RecentMeetingStatus) === filter) {
      out.push(item as T);
    }
  }
  return out;
}

export function meetingWebUrl(appAddress: string, orgSlug: string, meetingId: string): string | null {
  if (typeof appAddress !== 'string' || typeof orgSlug !== 'string' || typeof meetingId !== 'string') {
    return null;
  }
  if (
    appAddress.length === 0 ||
    appAddress.length > MAX_ACCOUNT_KEY_SEGMENT_CHARS ||
    orgSlug.length > MAX_RAW_TITLE_SCAN_CHARS ||
    hasUnsafeUnicodeChars(appAddress) ||
    hasUnsafeUnicodeChars(orgSlug)
  ) {
    return null;
  }
  const parsed = parseAddress(appAddress, { allowLoopbackIp: true });
  if ('problem' in parsed || parsed.origin !== appAddress) return null;
  const slug = orgSlug.trim();
  if (
    slug.length === 0 ||
    slug.length > MAX_RECENT_ORG_SLUG_CHARS ||
    slug === '.' ||
    slug === '..' ||
    /[/\\?#|%\s]/.test(slug)
  ) {
    return null;
  }
  const id = normalizeMeetingId(meetingId);
  if (!id) return null;
  return `${parsed.origin}/o/${encodeURIComponent(slug)}/meetings/${encodeURIComponent(id)}`;
}

function boundTitleCodePoints(normalized: string, max: number): string {
  const points = Array.from(normalized);
  if (points.length <= max) return normalized.trimEnd();
  let end = max;
  const nextPoint = points[end];
  if (nextPoint !== undefined && COMBINING_OR_ZWJ_RE.test(nextPoint)) {
    while (end > 0 && COMBINING_OR_ZWJ_RE.test(points[end - 1] ?? '')) {
      end -= 1;
    }
    if (end > 0) end -= 1;
  }
  while (end > 0 && points[end - 1] === '\u200D') {
    end -= 1;
  }
  return points.slice(0, end).join('').trimEnd();
}

function sanitizeTitle(raw: string): string {
  const limit = Math.min(raw.length, MAX_RAW_TITLE_SCAN_CHARS);
  let scrubbed = '';
  for (let i = 0; i < limit; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < limit ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        if (!isStrippedTitleCodePoint(cp)) {
          scrubbed += raw[i]! + raw[i + 1]!;
        }
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (!isStrippedTitleCodePoint(code)) scrubbed += raw[i]!;
  }
  const normalized = scrubbed.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) return DEFAULT_MEETING_TITLE;
  const truncated = boundTitleCodePoints(normalized, MAX_RECENT_TITLE_CHARS);
  return truncated.length > 0 ? truncated : DEFAULT_MEETING_TITLE;
}

export function sanitizeRecentMeetingEntry(raw: unknown, nowMs: number): RecentMeetingEntry | null {
  if (!isValidNowMs(nowMs)) return null;
  if (!isPlainRecord(raw)) return null;
  const meetingId = normalizeMeetingId(readProp(raw, 'meetingId'));
  if (!meetingId) return null;

  const rawRecordedAtMs = readProp(raw, 'recordedAtMs');
  const recordedAtMs =
    typeof rawRecordedAtMs === 'number' && Number.isFinite(rawRecordedAtMs) ? Math.floor(rawRecordedAtMs) : NaN;
  if (!Number.isFinite(recordedAtMs) || recordedAtMs <= 0) return null;
  if (nowMs - recordedAtMs > RECENT_MEETING_MAX_AGE_MS) return null;
  if (recordedAtMs - nowMs > RECENT_MEETING_MAX_FUTURE_SKEW_MS) return null;

  const rawLengthProp = readProp(raw, 'lengthSeconds');
  const rawLength =
    typeof rawLengthProp === 'number' && Number.isFinite(rawLengthProp) ? Math.round(rawLengthProp) : 0;
  const lengthSeconds = Math.min(MAX_LENGTH_SECONDS, Math.max(0, rawLength));

  const rawTitle = readProp(raw, 'title');
  const title = typeof rawTitle === 'string' ? sanitizeTitle(rawTitle) : DEFAULT_MEETING_TITLE;

  const rawStatus = readProp(raw, 'status');
  const status: RecentMeetingStatus =
    typeof rawStatus === 'string' && VALID_RECENT_STATUSES.has(rawStatus)
      ? (rawStatus as RecentMeetingStatus)
      : 'uploaded';

  return { meetingId, title, recordedAtMs, lengthSeconds, status };
}

function normalizeList(rawItems: unknown, nowMs: number): RecentMeetingEntry[] {
  if (!safeIsArray(rawItems)) return [];
  const byId = new Map<string, RecentMeetingEntry>();
  const limit = Math.min(safeArrayLength(rawItems), MAX_RAW_ITEMS_PER_ACCOUNT);
  for (let i = 0; i < limit; i += 1) {
    const item = sanitizeRecentMeetingEntry(readIndex(rawItems, i), nowMs);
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

function emptyRecord(): Record<string, RecentMeetingEntry[]> {
  return Object.create(null) as Record<string, RecentMeetingEntry[]>;
}

function pruneAccounts(accounts: Record<string, RecentMeetingEntry[]>): Record<string, RecentMeetingEntry[]> {
  const keys = Object.keys(accounts);
  if (keys.length <= MAX_RECENT_ACCOUNTS) return accounts;
  const ranked = keys
    .map((key) => ({ key, newestMs: accounts[key]?.[0]?.recordedAtMs ?? 0 }))
    .sort((a, b) => b.newestMs - a.newestMs)
    .slice(0, MAX_RECENT_ACCOUNTS);
  const next = emptyRecord();
  for (const { key } of ranked) {
    const list = accounts[key];
    if (list && list.length > 0) next[key] = list;
  }
  return next;
}

interface ReadEnvelopeResult {
  accounts: Record<string, RecentMeetingEntry[]>;
  // True when stored data dropped expired, corrupt, invalid-key, empty, or excess entries/accounts.
  dirty: boolean;
  // True when raw accounts exceeded MAX_RAW_ACCOUNTS_SCAN so un-scanned keys exist past the bound.
  scanBounded: boolean;
}

function listWasPruned(rawItems: unknown, cleaned: readonly RecentMeetingEntry[]): boolean {
  return !safeIsArray(rawItems) || safeArrayLength(rawItems) !== cleaned.length;
}

function readEnvelope(raw: unknown, nowMs: number): ReadEnvelopeResult {
  if (!isValidNowMs(nowMs)) return { accounts: emptyRecord(), dirty: false, scanBounded: false };
  if (raw === undefined) return { accounts: emptyRecord(), dirty: false, scanBounded: false };
  if (!isPlainRecord(raw)) return { accounts: emptyRecord(), dirty: true, scanBounded: false };
  if (readProp(raw, 'v') !== VERSION) return { accounts: emptyRecord(), dirty: true, scanBounded: false };
  const rawAccounts = readProp(raw, 'accounts');
  if (!isPlainRecord(rawAccounts)) return { accounts: emptyRecord(), dirty: true, scanBounded: false };
  const accounts = emptyRecord();
  const keys = safeObjectKeys(rawAccounts);
  const scanBounded = keys.length > MAX_RAW_ACCOUNTS_SCAN;
  const limit = Math.min(keys.length, MAX_RAW_ACCOUNTS_SCAN);
  let dirty = scanBounded;
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    if (!isValidAccountKey(key)) {
      dirty = true;
      continue;
    }
    const rawItems = readProp(rawAccounts, key);
    const cleaned = normalizeList(rawItems, nowMs);
    if (listWasPruned(rawItems, cleaned)) dirty = true;
    if (cleaned.length > 0) accounts[key] = cleaned;
    else dirty = true;
  }
  const pruned = pruneAccounts(accounts);
  if (pruned !== accounts) dirty = true;
  return { accounts: pruned, dirty, scanBounded };
}

async function saveEnvelope(ops: BoundWriteOps, accounts: Record<string, RecentMeetingEntry[]>): Promise<void> {
  const pruned = pruneAccounts(accounts);
  const keys = Object.keys(pruned);
  if (keys.length === 0) {
    await ops.remove(RECENT_MEETINGS_KEY);
    return;
  }
  const plain: Record<string, RecentMeetingEntry[]> = {};
  for (const key of keys) {
    const list = pruned[key];
    if (list && list.length > 0) plain[key] = list;
  }
  const payload: StoredRecentEnvelope = { v: VERSION, accounts: plain };
  await ops.set({ [RECENT_MEETINGS_KEY]: payload });
}

export function loadRecentMeetings(
  area: StorageArea,
  accountKey: string | null,
  nowMs = Date.now(),
): Promise<RecentMeetingEntry[]> {
  if (!isValidAccountKey(accountKey) || !isValidNowMs(nowMs)) return Promise.resolve([]);
  return enqueueMutation<RecentMeetingEntry[]>(area, () => [], async () => {
    const ops = snapshotReadOps(area);
    if (!ops) return [];
    const stored = await readStoredEnvelope(ops);
    const { accounts, dirty } = readEnvelope(stored, nowMs);
    // Persist pruned envelopes (including >200-key corrupted shells) back to <= MAX_RECENT_ACCOUNTS on read;
    // no-op mutators below check `!scanBounded` so bounded clears past 200 keys never trigger writes (#11742).
    if (dirty) {
      const set = snapshotStorageMethod(area, 'set');
      const remove = snapshotStorageMethod(area, 'remove');
      if (set && remove) {
        try {
          await saveEnvelope({ get: ops.get, set, remove }, accounts);
        } catch {
          // A failed write-back must not fail a read; the cleaned list below is still correct.
        }
      }
    }
    return Object.hasOwn(accounts, accountKey) ? accounts[accountKey]!.map((entry) => ({ ...entry })) : [];
  });
}

export function recordRecentMeeting(
  area: StorageArea,
  accountKey: string | null,
  item: Omit<RecentMeetingEntry, 'status'> & { status?: RecentMeetingStatus | undefined },
  nowMs = Date.now(),
): Promise<RecentMeetingEntry[]> {
  if (!isValidAccountKey(accountKey) || !isValidNowMs(nowMs)) return Promise.resolve([]);
  return enqueueMutation<RecentMeetingEntry[]>(area, () => [], async () => {
    const ops = snapshotWriteOps(area);
    if (!ops) return [];
    const stored = await readStoredEnvelope(ops);
    const { accounts, dirty, scanBounded } = readEnvelope(stored, nowMs);
    const sanitized = sanitizeRecentMeetingEntry(item, nowMs);
    if (!sanitized) {
      if (dirty && !scanBounded) await saveEnvelope(ops, accounts);
      return Object.hasOwn(accounts, accountKey) ? accounts[accountKey]!.map((entry) => ({ ...entry })) : [];
    }
    const existing = Object.hasOwn(accounts, accountKey) ? accounts[accountKey]! : [];
    const merged = normalizeList(
      [sanitized, ...existing.filter((entry) => entry.meetingId !== sanitized.meetingId)],
      nowMs,
    );
    if (merged.length > 0) accounts[accountKey] = merged;
    else delete accounts[accountKey];
    await saveEnvelope(ops, accounts);
    return merged.map((entry) => ({ ...entry }));
  });
}

export function updateRecentMeetingStatus(
  area: StorageArea,
  accountKey: string | null,
  meetingId: string,
  status: RecentMeetingStatus,
  lengthSeconds?: number | null | undefined,
  nowMs = Date.now(),
): Promise<{ changed: boolean; items: RecentMeetingEntry[] }> {
  if (!isValidAccountKey(accountKey) || !isValidNowMs(nowMs)) return Promise.resolve({ changed: false, items: [] });
  if (typeof status !== 'string' || !VALID_RECENT_STATUSES.has(status)) {
    return Promise.resolve({ changed: false, items: [] });
  }
  const id = normalizeMeetingId(meetingId);
  if (!id) return Promise.resolve({ changed: false, items: [] });
  return enqueueMutation<{ changed: boolean; items: RecentMeetingEntry[] }>(
    area,
    () => ({ changed: false, items: [] }),
    async () => {
    const ops = snapshotWriteOps(area);
    if (!ops) return { changed: false, items: [] };
    const stored = await readStoredEnvelope(ops);
    const { accounts, dirty, scanBounded } = readEnvelope(stored, nowMs);
    const existing = Object.hasOwn(accounts, accountKey) ? accounts[accountKey]! : [];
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
      accounts[accountKey] = next;
      await saveEnvelope(ops, accounts);
    } else if (dirty && !scanBounded) {
      await saveEnvelope(ops, accounts);
    }
    return { changed, items: next.map((entry) => ({ ...entry })) };
  });
}

export function removeRecentMeeting(
  area: StorageArea,
  accountKey: string | null,
  meetingId: string,
  nowMs = Date.now(),
): Promise<{ removed: boolean; items: RecentMeetingEntry[] }> {
  if (!isValidAccountKey(accountKey) || !isValidNowMs(nowMs)) return Promise.resolve({ removed: false, items: [] });
  const id = normalizeMeetingId(meetingId);
  if (!id) return Promise.resolve({ removed: false, items: [] });
  return enqueueMutation<{ removed: boolean; items: RecentMeetingEntry[] }>(
    area,
    () => ({ removed: false, items: [] }),
    async () => {
    const ops = snapshotWriteOps(area);
    if (!ops) return { removed: false, items: [] };
    const stored = await readStoredEnvelope(ops);
    const { accounts, dirty, scanBounded } = readEnvelope(stored, nowMs);
    const existing = Object.hasOwn(accounts, accountKey) ? accounts[accountKey]! : [];
    const next = existing.filter((entry) => entry.meetingId !== id);
    if (next.length === existing.length) {
      if (dirty && !scanBounded) await saveEnvelope(ops, accounts);
      return { removed: false, items: existing.map((entry) => ({ ...entry })) };
    }
    if (next.length > 0) accounts[accountKey] = next;
    else delete accounts[accountKey];
    await saveEnvelope(ops, accounts);
    return { removed: true, items: next.map((entry) => ({ ...entry })) };
  });
}

function isValidSet(value: unknown): value is ReadonlySet<string> {
  if (value === null || typeof value !== 'object') return false;
  try {
    Set.prototype.has.call(value, '');
    return true;
  } catch {
    return false;
  }
}

/**
 * The entries one refresh of the list asks the server about (#8861). Every entry the popup has not yet checked since it opened, a finished one included: the server answers 404 for a meeting that was
 * deleted or whose text retention ended, and a finished entry that was never asked again would keep that meeting's title, with an "Open" link to a 404, for the whole seven days. `checked` holds the
 * `accountKey|meetingId` keys already asked in this popup (it lives as long as the popup page, so this is once per popup open); `forceAll` is the Refresh button, which asks again whatever was checked.
 */
export function recentMeetingsToCheck(
  items: readonly RecentMeetingEntry[],
  accountKey: string,
  checked: ReadonlySet<string>,
  forceAll: boolean,
): RecentMeetingEntry[] {
  if (!safeIsArray(items) || typeof accountKey !== 'string' || accountKey.length === 0) return [];
  const force = forceAll === true;
  const hasCheckedSet = !force && isValidSet(checked);
  const out: RecentMeetingEntry[] = [];
  const len = safeArrayLength(items);
  for (let i = 0; i < len; i += 1) {
    const item = readIndex(items, i);
    if (!isPlainRecord(item)) continue;
    let meetingId: unknown;
    try {
      meetingId = item.meetingId;
    } catch {
      continue;
    }
    if (typeof meetingId !== 'string' || meetingId.length === 0) continue;
    if (force) {
      out.push(item as unknown as RecentMeetingEntry);
      continue;
    }
    if (hasCheckedSet) {
      let alreadyChecked = false;
      try {
        alreadyChecked = Set.prototype.has.call(checked, `${accountKey}|${meetingId}`);
      } catch {
        alreadyChecked = false;
      }
      if (alreadyChecked) continue;
    }
    out.push(item as unknown as RecentMeetingEntry);
  }
  return out;
}

// What the server said about one entry: the part of `ExtensionMeetingStatusResult` in api.ts that this file reads (a local type, so this file needs nothing from the client; the result is assignable to it).
export type RecentServerAnswer =
  | { state: 'found'; status: MeetingServerStatus; hasAudio: boolean; hasVideo: boolean; lengthSeconds: number | null }
  | { state: 'not_found' }
  | { state: 'unauthorized' }
  | { state: 'unknown' };

/**
 * Applies what the server said about one entry (#8861, #9971): a meeting that is found takes its current status and length, a 404 (deleted, or past its text retention) removes the entry and with it
 * the title (a finished entry included), and an answer that is neither (`unauthorized` on 401, or `unknown` on 403/network/server/bad reply) changes nothing, so transient auth or network failures
 * never empty the list. True when the stored list changed.
 */
export async function applyRecentMeetingServerStatus(
  area: StorageArea,
  accountKey: string | null,
  meetingId: string,
  result: RecentServerAnswer,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!isPlainRecord(result)) return false;
  const state = readProp(result, 'state');
  if (state === 'found') {
    const status = readProp(result, 'status');
    const lengthSeconds = readProp(result, 'lengthSeconds');
    const mapped = mapServerStatusToRecent({
      status: status as MeetingServerStatus,
      hasAudio: false,
      hasVideo: false,
    });
    const safeLength = typeof lengthSeconds === 'number' ? lengthSeconds : null;
    return (await updateRecentMeetingStatus(area, accountKey, meetingId, mapped, safeLength, nowMs)).changed;
  }
  if (state === 'not_found') {
    return (await removeRecentMeeting(area, accountKey, meetingId, nowMs)).removed;
  }
  return false;
}

export function clearRecentMeetingsForAccount(
  area: StorageArea,
  accountKey: string | null,
  nowMs = Date.now(),
): Promise<void> {
  if (!isValidAccountKey(accountKey)) return Promise.resolve();
  return enqueueMutation<void>(area, () => undefined, async () => {
    const ops = snapshotWriteOps(area);
    if (!ops) return;
    const effectiveNowMs = isValidNowMs(nowMs) ? nowMs : Date.now();
    const stored = await readStoredEnvelope(ops);
    const hadRawEntry = hasRawMatchingAccountKey(stored, (key) => key === accountKey);
    const { accounts, dirty, scanBounded } = readEnvelope(stored, effectiveNowMs);
    const hadLiveEntry = Object.hasOwn(accounts, accountKey);
    if (!hadLiveEntry && !hadRawEntry) {
      if (dirty && !scanBounded) await saveEnvelope(ops, accounts);
      return;
    }
    delete accounts[accountKey];
    await saveEnvelope(ops, accounts);
  });
}

/** Clears all recent meeting entries belonging to an org on the current app/api origins (e.g. on sign-out). */
export function clearRecentMeetingsForOrg(
  area: StorageArea,
  identity: { appAddress: string; apiAddress: string; orgId: string },
  nowMs = Date.now(),
): Promise<void> {
  if (!isPlainRecord(identity)) return Promise.resolve();
  const appAddress = readProp(identity, 'appAddress');
  const apiAddress = readProp(identity, 'apiAddress');
  const orgId = readProp(identity, 'orgId');
  if (
    !isValidAccountKeySegment(appAddress) ||
    !isValidAccountKeySegment(apiAddress) ||
    !isValidAccountKeySegment(orgId)
  ) {
    return Promise.resolve();
  }
  const prefix = `${appAddress}|${apiAddress}|${orgId}|`;
  const matchesOrgKey = (key: string): boolean =>
    key.startsWith(prefix) && key.length > prefix.length && !key.slice(prefix.length).includes('|');
  return enqueueMutation<void>(area, () => undefined, async () => {
    const ops = snapshotWriteOps(area);
    if (!ops) return;
    const effectiveNowMs = isValidNowMs(nowMs) ? nowMs : Date.now();
    const stored = await readStoredEnvelope(ops);
    let removed = hasRawMatchingAccountKey(stored, matchesOrgKey);
    const { accounts, dirty, scanBounded } = readEnvelope(stored, effectiveNowMs);
    for (const key of Object.keys(accounts)) {
      if (matchesOrgKey(key)) {
        delete accounts[key];
        removed = true;
      }
    }
    if (removed || (dirty && !scanBounded)) await saveEnvelope(ops, accounts);
  });
}
