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
const MAX_RAW_TITLE_SCAN_CHARS = 16_384;
const MAX_LENGTH_SECONDS = 24 * 3600;
const DEFAULT_MEETING_TITLE = 'Cuộc họp';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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

// Serialize read-modify-write mutations per StorageArea so concurrent status checks and sign-out clears never clobber.
const storageQueues = new WeakMap<StorageArea, Promise<void>>();

function enqueueMutation<T>(area: StorageArea, fn: () => Promise<T>): Promise<T> {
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

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

function isValidAccountKeySegment(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.trim() === value &&
    !value.includes('|') &&
    !hasControlChars(value) &&
    !hasLoneSurrogate(value)
  );
}

function isValidAccountKey(accountKey: unknown): accountKey is string {
  if (typeof accountKey !== 'string' || accountKey.length === 0 || FORBIDDEN_KEYS.has(accountKey)) {
    return false;
  }
  const parts = accountKey.split('|');
  return parts.length === 4 && parts.every((part) => isValidAccountKeySegment(part));
}

function hasRawMatchingAccountKey(stored: unknown, matcher: (key: string) => boolean): boolean {
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return false;
  const env = stored as Partial<StoredRecentEnvelope>;
  if (env.v !== VERSION || env.accounts === null || typeof env.accounts !== 'object' || Array.isArray(env.accounts)) {
    return false;
  }
  for (const key of Object.keys(env.accounts)) {
    if (matcher(key)) return true;
  }
  return false;
}

function normalizeMeetingId(raw: unknown): string | null {
  if (typeof raw !== 'string' || hasControlChars(raw)) return null;
  const id = raw.trim().toLowerCase();
  return UUID_RE.test(id) ? id : null;
}

async function readStoredEnvelope(area: StorageArea): Promise<unknown> {
  const result: unknown = await area.get(RECENT_MEETINGS_KEY);
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return undefined;
  }
  if (!Object.hasOwn(result, RECENT_MEETINGS_KEY)) {
    return undefined;
  }
  return (result as Record<string, unknown>)[RECENT_MEETINGS_KEY];
}

export function recentMeetingsAccountKey(identity: {
  appAddress: string;
  apiAddress: string;
  orgId?: string | null | undefined;
  tokenId?: string | null | undefined;
}): string | null {
  if (identity === null || typeof identity !== 'object') return null;
  if (
    !isValidAccountKeySegment(identity.appAddress) ||
    !isValidAccountKeySegment(identity.apiAddress) ||
    !isValidAccountKeySegment(identity.orgId) ||
    !isValidAccountKeySegment(identity.tokenId)
  ) {
    return null;
  }
  const key = `${identity.appAddress}|${identity.apiAddress}|${identity.orgId}|${identity.tokenId}`;
  return FORBIDDEN_KEYS.has(key) ? null : key;
}

export function mapServerStatusToRecent(server: {
  status: MeetingServerStatus;
  hasAudio: boolean;
  hasVideo: boolean;
}): RecentMeetingStatus {
  if (server.status === 'completed') return 'completed';
  if (server.status === 'error') return 'error';
  if (server.status === 'processing') return 'processing';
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

/** Counts recent meetings across All, Ready, Processing (including uploaded), and Error buckets. */
export function countRecentMeetings(
  items: readonly Pick<RecentMeetingEntry, 'status'>[],
): RecentMeetingFilterCounts {
  const counts: RecentMeetingFilterCounts = {
    all: items.length,
    ready: 0,
    processing: 0,
    error: 0,
  };
  for (const item of items) {
    counts[categorizeRecentStatus(item.status)] += 1;
  }
  return counts;
}

/** Filters recent meetings by the selected status filter without mutating the input array. */
export function filterRecentMeetings<T extends Pick<RecentMeetingEntry, 'status'>>(
  items: readonly T[],
  filter: RecentMeetingFilterId,
): T[] {
  if (filter === 'all') return [...items];
  return items.filter((item) => categorizeRecentStatus(item.status) === filter);
}

export function meetingWebUrl(appAddress: string, orgSlug: string, meetingId: string): string | null {
  if (typeof appAddress !== 'string' || typeof orgSlug !== 'string' || typeof meetingId !== 'string') {
    return null;
  }
  if (hasControlChars(appAddress) || hasControlChars(orgSlug)) return null;
  const parsed = parseAddress(appAddress, { allowLoopbackIp: true });
  if ('problem' in parsed || parsed.origin !== appAddress) return null;
  const slug = orgSlug.trim();
  if (
    slug.length === 0 ||
    slug.length > MAX_RECENT_ORG_SLUG_CHARS ||
    slug === '.' ||
    slug === '..' ||
    /[/\\?#|%\s]/.test(slug) ||
    hasLoneSurrogate(slug)
  ) {
    return null;
  }
  const id = normalizeMeetingId(meetingId);
  if (!id) return null;
  return `${parsed.origin}/o/${encodeURIComponent(slug)}/meetings/${encodeURIComponent(id)}`;
}

function isStrippedTitleCodePoint(cp: number): boolean {
  return (
    cp <= 0x001f ||
    (cp >= 0x007f && cp <= 0x009f) ||
    cp === 0x00ad ||
    cp === 0x061c ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069) ||
    cp === 0xfeff
  );
}

function sanitizeTitle(raw: string): string {
  const limit = Math.min(raw.length, MAX_RAW_TITLE_SCAN_CHARS);
  let scrubbed = '';
  for (let i = 0; i < limit; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < limit ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        scrubbed += raw[i]! + raw[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (!isStrippedTitleCodePoint(code)) scrubbed += raw[i]!;
  }
  const normalized = scrubbed.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) return DEFAULT_MEETING_TITLE;
  let count = 0;
  let endIndex = 0;
  for (const ch of normalized) {
    if (count >= MAX_RECENT_TITLE_CHARS) break;
    count += 1;
    endIndex += ch.length;
  }
  const truncated = normalized.slice(0, endIndex).trimEnd();
  return truncated.length > 0 ? truncated : DEFAULT_MEETING_TITLE;
}

export function sanitizeRecentMeetingEntry(raw: unknown, nowMs: number): RecentMeetingEntry | null {
  if (!isValidNowMs(nowMs)) return null;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const meetingId = normalizeMeetingId(obj.meetingId);
  if (!meetingId) return null;

  const recordedAtMs =
    typeof obj.recordedAtMs === 'number' && Number.isFinite(obj.recordedAtMs) ? Math.floor(obj.recordedAtMs) : NaN;
  if (!Number.isFinite(recordedAtMs) || recordedAtMs <= 0) return null;
  if (nowMs - recordedAtMs > RECENT_MEETING_MAX_AGE_MS) return null;
  if (recordedAtMs - nowMs > RECENT_MEETING_MAX_FUTURE_SKEW_MS) return null;

  const rawLength =
    typeof obj.lengthSeconds === 'number' && Number.isFinite(obj.lengthSeconds) ? Math.round(obj.lengthSeconds) : 0;
  const lengthSeconds = Math.min(MAX_LENGTH_SECONDS, Math.max(0, rawLength));

  const title = typeof obj.title === 'string' ? sanitizeTitle(obj.title) : DEFAULT_MEETING_TITLE;

  const status: RecentMeetingStatus =
    typeof obj.status === 'string' && VALID_RECENT_STATUSES.has(obj.status)
      ? (obj.status as RecentMeetingStatus)
      : 'uploaded';

  return { meetingId, title, recordedAtMs, lengthSeconds, status };
}

function normalizeList(rawItems: unknown, nowMs: number): RecentMeetingEntry[] {
  if (!Array.isArray(rawItems)) return [];
  const byId = new Map<string, RecentMeetingEntry>();
  for (const entry of rawItems) {
    const item = sanitizeRecentMeetingEntry(entry, nowMs);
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

function readEnvelope(raw: unknown, nowMs: number): Record<string, RecentMeetingEntry[]> {
  if (!isValidNowMs(nowMs)) return emptyRecord();
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return emptyRecord();
  const env = raw as Partial<StoredRecentEnvelope>;
  if (env.v !== VERSION || env.accounts === null || typeof env.accounts !== 'object' || Array.isArray(env.accounts)) {
    return emptyRecord();
  }
  const accounts = emptyRecord();
  for (const [key, value] of Object.entries(env.accounts)) {
    if (!isValidAccountKey(key)) continue;
    const cleaned = normalizeList(value, nowMs);
    if (cleaned.length > 0) accounts[key] = cleaned;
  }
  return pruneAccounts(accounts);
}

async function saveEnvelope(area: StorageArea, accounts: Record<string, RecentMeetingEntry[]>): Promise<void> {
  const pruned = pruneAccounts(accounts);
  const keys = Object.keys(pruned);
  if (keys.length === 0) {
    await area.remove(RECENT_MEETINGS_KEY);
    return;
  }
  const plain: Record<string, RecentMeetingEntry[]> = {};
  for (const key of keys) {
    const list = pruned[key];
    if (list && list.length > 0) plain[key] = list;
  }
  const payload: StoredRecentEnvelope = { v: VERSION, accounts: plain };
  await area.set({ [RECENT_MEETINGS_KEY]: payload });
}

export function loadRecentMeetings(
  area: StorageArea,
  accountKey: string | null,
  nowMs = Date.now(),
): Promise<RecentMeetingEntry[]> {
  if (!isValidAccountKey(accountKey) || !isValidNowMs(nowMs)) return Promise.resolve([]);
  return enqueueMutation(area, async () => {
    const stored = await readStoredEnvelope(area);
    const accounts = readEnvelope(stored, nowMs);
    return Object.hasOwn(accounts, accountKey) ? accounts[accountKey]!.map((entry) => ({ ...entry })) : [];
  });
}

export function recordRecentMeeting(
  area: StorageArea,
  accountKey: string | null,
  item: Omit<RecentMeetingEntry, 'status'> & { status?: RecentMeetingStatus | undefined },
  nowMs = Date.now(),
): Promise<RecentMeetingEntry[]> {
  return enqueueMutation(area, async () => {
    if (!isValidAccountKey(accountKey) || !isValidNowMs(nowMs)) return [];
    const stored = await readStoredEnvelope(area);
    const accounts = readEnvelope(stored, nowMs);
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return Object.hasOwn(accounts, accountKey) ? accounts[accountKey]!.map((entry) => ({ ...entry })) : [];
    }
    const sanitized = sanitizeRecentMeetingEntry({ ...item, status: item.status ?? 'uploaded' }, nowMs);
    if (!sanitized) {
      return Object.hasOwn(accounts, accountKey) ? accounts[accountKey]!.map((entry) => ({ ...entry })) : [];
    }
    const existing = Object.hasOwn(accounts, accountKey) ? accounts[accountKey]! : [];
    const merged = normalizeList(
      [sanitized, ...existing.filter((entry) => entry.meetingId !== sanitized.meetingId)],
      nowMs,
    );
    if (merged.length > 0) accounts[accountKey] = merged;
    else delete accounts[accountKey];
    await saveEnvelope(area, accounts);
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
  return enqueueMutation(area, async () => {
    if (!isValidAccountKey(accountKey) || !isValidNowMs(nowMs)) return { changed: false, items: [] };
    if (typeof status !== 'string' || !VALID_RECENT_STATUSES.has(status)) return { changed: false, items: [] };
    const id = normalizeMeetingId(meetingId);
    if (!id) return { changed: false, items: [] };
    const stored = await readStoredEnvelope(area);
    const accounts = readEnvelope(stored, nowMs);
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
      await saveEnvelope(area, accounts);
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
  return enqueueMutation(area, async () => {
    if (!isValidAccountKey(accountKey) || !isValidNowMs(nowMs)) return { removed: false, items: [] };
    const id = normalizeMeetingId(meetingId);
    if (!id) return { removed: false, items: [] };
    const stored = await readStoredEnvelope(area);
    const accounts = readEnvelope(stored, nowMs);
    const existing = Object.hasOwn(accounts, accountKey) ? accounts[accountKey]! : [];
    const next = existing.filter((entry) => entry.meetingId !== id);
    if (next.length === existing.length) {
      return { removed: false, items: existing.map((entry) => ({ ...entry })) };
    }
    if (next.length > 0) accounts[accountKey] = next;
    else delete accounts[accountKey];
    await saveEnvelope(area, accounts);
    return { removed: true, items: next.map((entry) => ({ ...entry })) };
  });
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
  return items.filter((item) => forceAll || !checked.has(`${accountKey}|${item.meetingId}`));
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
  if (result === null || typeof result !== 'object') return false;
  if (result.state === 'found') {
    return (await updateRecentMeetingStatus(area, accountKey, meetingId, mapServerStatusToRecent(result), result.lengthSeconds, nowMs)).changed;
  }
  if (result.state === 'not_found') {
    return (await removeRecentMeeting(area, accountKey, meetingId, nowMs)).removed;
  }
  return false;
}

export function clearRecentMeetingsForAccount(
  area: StorageArea,
  accountKey: string | null,
  nowMs = Date.now(),
): Promise<void> {
  return enqueueMutation(area, async () => {
    if (!isValidAccountKey(accountKey)) return;
    const effectiveNowMs = isValidNowMs(nowMs) ? nowMs : Date.now();
    const stored = await readStoredEnvelope(area);
    const hadRawEntry = hasRawMatchingAccountKey(stored, (key) => key === accountKey);
    const accounts = readEnvelope(stored, effectiveNowMs);
    const hadLiveEntry = Object.hasOwn(accounts, accountKey);
    if (!hadLiveEntry && !hadRawEntry) return;
    delete accounts[accountKey];
    await saveEnvelope(area, accounts);
  });
}

/** Clears all recent meeting entries belonging to an org on the current app/api origins (e.g. on sign-out). */
export function clearRecentMeetingsForOrg(
  area: StorageArea,
  identity: { appAddress: string; apiAddress: string; orgId: string },
  nowMs = Date.now(),
): Promise<void> {
  return enqueueMutation(area, async () => {
    if (
      identity === null ||
      typeof identity !== 'object' ||
      !isValidAccountKeySegment(identity.appAddress) ||
      !isValidAccountKeySegment(identity.apiAddress) ||
      !isValidAccountKeySegment(identity.orgId)
    ) {
      return;
    }
    const prefix = `${identity.appAddress}|${identity.apiAddress}|${identity.orgId}|`;
    const matchesOrgKey = (key: string): boolean =>
      key.startsWith(prefix) && key.length > prefix.length && !key.slice(prefix.length).includes('|');
    const effectiveNowMs = isValidNowMs(nowMs) ? nowMs : Date.now();
    const stored = await readStoredEnvelope(area);
    let removed = hasRawMatchingAccountKey(stored, matchesOrgKey);
    const accounts = readEnvelope(stored, effectiveNowMs);
    for (const key of Object.keys(accounts)) {
      if (matchesOrgKey(key)) {
        delete accounts[key];
        removed = true;
      }
    }
    if (removed) await saveEnvelope(area, accounts);
  });
}
