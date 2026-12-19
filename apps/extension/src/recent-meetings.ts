// SPDX-License-Identifier: AGPL-3.0-only
// Per-account recent recorded meetings history for the Ludy Chrome Extension (#8684, synced with Ludy Desktop #8536).
// Stored in chrome.storage.local (visible only to this extension), strictly isolated per
// `appAddress|apiAddress|orgId|tokenId`, capped at 5 items per account and 7 days retention, and cleared on sign-out.
import { parseAddress } from './ludy-address.ts';
import type { StorageArea } from './state.ts';

export const RECENT_MEETINGS_KEY = 'ludy-extension-recent-meetings';
export const MAX_RECENT_MEETINGS = 5;
export const RECENT_MEETING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_RECENT_TITLE_CHARS = 160;
export const MAX_RECENT_ACCOUNTS = 20;
const MAX_LENGTH_SECONDS = 24 * 3600;
const DEFAULT_MEETING_TITLE = 'Cuộc họp';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION = 1;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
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

// Trims one identity segment; null when it is empty, holds the `|` key delimiter or an ASCII control character.
function cleanIdentitySegment(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length === 0 || value.includes('|') || hasControlChars(value)) return null;
  return value;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function recentMeetingsAccountKey(identity: {
  appAddress: string;
  apiAddress: string;
  orgId?: string | null | undefined;
  tokenId?: string | null | undefined;
}): string | null {
  const appAddress = cleanIdentitySegment(identity.appAddress);
  const apiAddress = cleanIdentitySegment(identity.apiAddress);
  const orgId = cleanIdentitySegment(identity.orgId);
  const tokenId = cleanIdentitySegment(identity.tokenId);
  if (appAddress === null || apiAddress === null || orgId === null || tokenId === null) return null;
  const key = `${appAddress}|${apiAddress}|${orgId}|${tokenId}`;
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
  const parsed = parseAddress(appAddress, { allowLoopbackIp: true });
  if ('problem' in parsed || parsed.origin !== appAddress) return null;
  const slug = orgSlug.trim();
  if (!slug || slug.includes('/') || slug.includes('\\') || slug === '.' || slug === '..' || hasControlChars(slug)) return null;
  const id = meetingId.trim().toLowerCase();
  if (!UUID_RE.test(id)) return null;
  return `${parsed.origin}/o/${encodeURIComponent(slug)}/meetings/${encodeURIComponent(id)}`;
}

function stripControlChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += raw[i];
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function sanitizeRecentMeetingEntry(raw: unknown, nowMs: number): RecentMeetingEntry | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.meetingId !== 'string') return null;
  const meetingId = obj.meetingId.trim().toLowerCase();
  if (!UUID_RE.test(meetingId)) return null;

  const recordedAtMs =
    typeof obj.recordedAtMs === 'number' && Number.isFinite(obj.recordedAtMs) ? Math.floor(obj.recordedAtMs) : NaN;
  if (!Number.isFinite(recordedAtMs) || recordedAtMs <= 0) return null;
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (effectiveNowMs - recordedAtMs > RECENT_MEETING_MAX_AGE_MS) return null;
  if (recordedAtMs > effectiveNowMs + MAX_FUTURE_SKEW_MS) return null;

  const rawLength =
    typeof obj.lengthSeconds === 'number' && Number.isFinite(obj.lengthSeconds) ? Math.round(obj.lengthSeconds) : 0;
  const lengthSeconds = Math.min(MAX_LENGTH_SECONDS, Math.max(0, rawLength));

  const cleanedTitle = typeof obj.title === 'string' ? stripControlChars(obj.title) : '';
  const clippedTitle = Array.from(cleanedTitle).slice(0, MAX_RECENT_TITLE_CHARS).join('').trim();
  const title = clippedTitle.length > 0 ? clippedTitle : DEFAULT_MEETING_TITLE;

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

// True when sanitizing dropped or deduplicated any raw entry, so the stored list is not what a clean read returns.
function listWasPruned(rawItems: unknown, cleaned: readonly RecentMeetingEntry[]): boolean {
  return !Array.isArray(rawItems) || rawItems.length !== cleaned.length;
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
  // True when stored data was dropped (expired, corrupt, empty or excess accounts), so it should be written back.
  dirty: boolean;
}

function readEnvelope(raw: unknown, nowMs: number): ReadEnvelopeResult {
  if (raw === undefined) return { accounts: emptyRecord(), dirty: false };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { accounts: emptyRecord(), dirty: true };
  const env = raw as Partial<StoredRecentEnvelope>;
  if (env.v !== VERSION || env.accounts === null || typeof env.accounts !== 'object' || Array.isArray(env.accounts)) {
    return { accounts: emptyRecord(), dirty: true };
  }
  const accounts = emptyRecord();
  let dirty = false;
  for (const [key, value] of Object.entries(env.accounts)) {
    if (typeof key !== 'string' || key.length === 0 || FORBIDDEN_KEYS.has(key)) {
      dirty = true;
      continue;
    }
    const cleaned = normalizeList(value, nowMs);
    if (listWasPruned(value, cleaned)) dirty = true;
    if (cleaned.length > 0) accounts[key] = cleaned;
    else dirty = true;
  }
  const pruned = pruneAccounts(accounts);
  if (pruned !== accounts) dirty = true;
  return { accounts: pruned, dirty };
}

async function readStored(area: StorageArea): Promise<unknown> {
  return (await area.get(RECENT_MEETINGS_KEY))?.[RECENT_MEETINGS_KEY];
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

export async function loadRecentMeetings(
  area: StorageArea,
  accountKey: string | null,
  nowMs = Date.now(),
): Promise<RecentMeetingEntry[]> {
  if (!accountKey || FORBIDDEN_KEYS.has(accountKey)) return [];
  return enqueueMutation(area, async () => {
    const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const { accounts, dirty } = readEnvelope(await readStored(area), effectiveNowMs);
    if (dirty) {
      try {
        await saveEnvelope(area, accounts);
      } catch {
        // A failed write-back must not fail a read; the cleaned list below is still correct.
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
  return enqueueMutation(area, async () => {
    if (!accountKey || FORBIDDEN_KEYS.has(accountKey)) return [];
    const { accounts, dirty } = readEnvelope(await readStored(area), Number.isFinite(nowMs) ? nowMs : Date.now());
    const sanitized = sanitizeRecentMeetingEntry({ ...item, status: item.status ?? 'uploaded' }, nowMs);
    if (!sanitized) {
      if (dirty) await saveEnvelope(area, accounts);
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
    if (!accountKey || FORBIDDEN_KEYS.has(accountKey)) return { changed: false, items: [] };
    const id = meetingId.trim().toLowerCase();
    if (!UUID_RE.test(id) || !VALID_RECENT_STATUSES.has(status)) return { changed: false, items: [] };
    const { accounts, dirty } = readEnvelope(await readStored(area), Number.isFinite(nowMs) ? nowMs : Date.now());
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
    } else if (dirty) {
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
    if (!accountKey || FORBIDDEN_KEYS.has(accountKey)) return { removed: false, items: [] };
    const id = meetingId.trim().toLowerCase();
    const { accounts, dirty } = readEnvelope(await readStored(area), Number.isFinite(nowMs) ? nowMs : Date.now());
    const existing = Object.hasOwn(accounts, accountKey) ? accounts[accountKey]! : [];
    const next = existing.filter((entry) => entry.meetingId !== id);
    if (next.length === existing.length) {
      if (dirty) await saveEnvelope(area, accounts);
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
    if (!accountKey || FORBIDDEN_KEYS.has(accountKey)) return;
    const { accounts, dirty } = readEnvelope(await readStored(area), Number.isFinite(nowMs) ? nowMs : Date.now());
    if (!Object.hasOwn(accounts, accountKey)) {
      if (dirty) await saveEnvelope(area, accounts);
      return;
    }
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
    const appAddress = cleanIdentitySegment(identity?.appAddress);
    const apiAddress = cleanIdentitySegment(identity?.apiAddress);
    const orgId = cleanIdentitySegment(identity?.orgId);
    if (appAddress === null || apiAddress === null || orgId === null) return;
    const prefix = `${appAddress}|${apiAddress}|${orgId}|`;
    const { accounts, dirty } = readEnvelope(await readStored(area), Number.isFinite(nowMs) ? nowMs : Date.now());
    let removed = false;
    for (const key of Object.keys(accounts)) {
      if (key.startsWith(prefix)) {
        delete accounts[key];
        removed = true;
      }
    }
    if (removed || dirty) await saveEnvelope(area, accounts);
  });
}
