// SPDX-License-Identifier: AGPL-3.0-only
// Encrypted per-account recent recorded meetings history for Ludy Desktop Home (#8536).
// Seals titles and metadata via Electron safeStorage (SecretBox) so meeting titles are never written in plaintext
// to disk; falls back to in-memory-only storage when no OS key store is available. Strictly scoped per account
// (`ludyUrl|apiUrl|orgId|userId`), bounded to 5 items per account and 7 days retention.
import type { FileIO, SecretBox } from '../token-store.ts';

export const MAX_RECENT_MEETINGS = 5;
export const RECENT_MEETING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_RECENT_TITLE_CHARS = 160;
export const MAX_RECENT_ACCOUNTS = 20;
const MAX_LENGTH_SECONDS = 24 * 3600;
const DEFAULT_MEETING_TITLE = 'Cuộc họp';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION = 1;

export interface RecentMeetingItem {
  meetingId: string;
  title: string;
  recordedAtMs: number;
  lengthSeconds: number;
}

export interface RecentMeetingsStore {
  list(accountKey: string): Promise<RecentMeetingItem[]>;
  record(accountKey: string, item: RecentMeetingItem): Promise<RecentMeetingItem[]>;
  clearAccount(accountKey: string): Promise<void>;
}

export function recentMeetingsKeyFor(identity: {
  ludyUrl: string;
  apiUrl?: string | undefined;
  orgId?: string | null | undefined;
  userId?: string | null | undefined;
}): string | null {
  if (typeof identity.orgId !== 'string' || identity.orgId.length === 0) return null;
  const apiUrl = identity.apiUrl ?? identity.ludyUrl;
  return `${identity.ludyUrl}|${apiUrl}|${identity.orgId}|${identity.userId ?? ''}`;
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

  return { meetingId, title, recordedAtMs, lengthSeconds };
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
    loadedFromDisk = true;
    if (!box.isAvailable()) return;
    try {
      const blob = await io.read(file);
      if (blob === null || blob.byteLength === 0) return;
      const parsed = JSON.parse(box.decrypt(blob)) as unknown;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const env = parsed as Partial<PersistedEnvelope>;
      if (env.v !== VERSION || env.accounts === null || typeof env.accounts !== 'object' || Array.isArray(env.accounts)) return;
      for (const [key, value] of Object.entries(env.accounts)) {
        if (typeof key !== 'string' || key.length === 0) continue;
        const cleaned = normalizeAccountList(value, nowMs);
        if (cleaned.length > 0) memory.set(key, cleaned);
      }
      pruneAll(nowMs);
    } catch {
      // Corrupt, rotated-key, or unreadable history file: start fresh cleanly without crashing.
      memory.clear();
    }
  };

  const persist = async (): Promise<void> => {
    // Never write plaintext meeting titles to disk when OS encryption is unavailable.
    if (!box.isAvailable()) return;
    const accounts: Record<string, RecentMeetingItem[]> = {};
    for (const [key, list] of memory.entries()) {
      if (list.length > 0) accounts[key] = list;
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
        if (typeof accountKey !== 'string' || accountKey.length === 0) return [];
        await ensureLoaded(now());
        return (memory.get(accountKey) ?? []).map((item) => ({ ...item }));
      });
    },

    record(accountKey: string, item: RecentMeetingItem): Promise<RecentMeetingItem[]> {
      return enqueue(async () => {
        if (typeof accountKey !== 'string' || accountKey.length === 0) return [];
        const nowMs = now();
        await ensureLoaded(nowMs);
        const sanitized = sanitizeRecentMeetingItem(item, nowMs);
        if (!sanitized) {
          return (memory.get(accountKey) ?? []).map((entry) => ({ ...entry }));
        }
        const existing = memory.get(accountKey) ?? [];
        const merged = normalizeAccountList([sanitized, ...existing.filter((e) => e.meetingId !== sanitized.meetingId)], nowMs);
        if (merged.length > 0) memory.set(accountKey, merged);
        else memory.delete(accountKey);
        pruneAll(nowMs);
        await persist().catch(() => undefined);
        return (memory.get(accountKey) ?? []).map((entry) => ({ ...entry }));
      });
    },

    clearAccount(accountKey: string): Promise<void> {
      return enqueue(async () => {
        if (typeof accountKey !== 'string' || accountKey.length === 0) return;
        await ensureLoaded(now());
        if (!memory.has(accountKey)) return;
        memory.delete(accountKey);
        await persist().catch(() => undefined);
      });
    },
  };
}
