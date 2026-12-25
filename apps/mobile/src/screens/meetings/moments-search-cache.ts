// SPDX-License-Identifier: AGPL-3.0-only
// Tenant-scoped persisted offline cache for Mobile Meetings highlights and marked moments
// (Initiative 4K-3, issue #12970). Scoped by (serverUrl, orgSlug, userId), chunked KeyValue
// storage (<= 1600 UTF-8 bytes/chunk, max 32 chunks), 7-day TTL with future clock-skew guard,
// bounded to max 30 meetings / 120 moments & highlights, generation/epoch-fenced, and wiped
// completely on sign-out, org switch, user switch, or revocation.

import type { SessionState } from '../../auth/session.ts';
import type { KeyValue } from '../../auth/vault.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';

const META_KEY = 'ludy.meetings.momentsSearch.meta.v1';
const STAGE_KEY = 'ludy.meetings.momentsSearch.stage.v1';
const GEN_CHUNK_PREFIX = 'ludy.meetings.momentsSearch.v1.';

const CACHE_VERSION = 1;
export const MOMENTS_SEARCH_CACHE_MAX_CHUNK_BYTES = 1600;
export const MOMENTS_SEARCH_CACHE_MAX_CHUNKS = 32;
export const MOMENTS_SEARCH_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MOMENTS_SEARCH_CACHE_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const MOMENTS_SEARCH_CACHE_MAX_MEETINGS = 30;
export const MOMENTS_SEARCH_CACHE_MAX_ITEMS = 120;

const MAX_TEXT_LEN = 320;
const MAX_TITLE_LEN = 200;
const MAX_SPEAKER_LEN = 120;
const MAX_SECOND = 86_400;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CachedMomentSource = 'highlight' | 'marker';
export type CachedMomentCategory =
  | 'decision'
  | 'pricing'
  | 'action'
  | 'risk'
  | 'question'
  | 'important';

const VALID_SOURCES = new Set<string>(['highlight', 'marker']);
const VALID_CATEGORIES = new Set<string>([
  'decision',
  'pricing',
  'action',
  'risk',
  'question',
  'important',
]);

export interface CachedMomentItem {
  id: string;
  source: CachedMomentSource;
  category: CachedMomentCategory;
  meetingId: string;
  meetingTitle: string;
  heldAt: string;
  startSeconds: number;
  endSeconds: number | null;
  text: string;
  speakerOrAuthor: string;
  segmentId: string | null;
  mine: boolean;
  cachedAt: number;
}

export interface CachedMomentsMeetingBucket {
  meetingId: string;
  meetingTitle: string;
  heldAt: string;
  updatedAt: number;
  highlightsUpdatedAt: number | null;
  notesUpdatedAt: number | null;
  items: CachedMomentItem[];
}

export interface CachedMomentsSearchSnapshot {
  v: 1;
  serverUrl: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  meetings: Record<string, CachedMomentsMeetingBucket>;
}

export interface MomentsSearchWriteOptions {
  expectedEpoch?: number;
  signal?: AbortSignal;
  isSessionStillActive?: () => boolean;
}

export interface UpsertMeetingMomentsInput extends MomentsSearchWriteOptions {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  savedAt: number;
  meetingId: string;
  meetingTitle: string;
  heldAt?: string | null;
  items: readonly CachedMomentItem[];
}

export interface UpsertReelMomentsInput extends MomentsSearchWriteOptions {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  savedAt: number;
  items: readonly CachedMomentItem[];
}

export interface MomentsSearchCache {
  epoch(): number;
  load(
    serverUrl: string,
    orgSlug: string,
    userId: string | null,
    options?: { now?: number },
  ): Promise<CachedMomentsSearchSnapshot | null>;
  upsertMeetingHighlights(
    params: UpsertMeetingMomentsInput,
  ): Promise<CachedMomentsSearchSnapshot | null>;
  upsertMeetingMarkers(
    params: UpsertMeetingMomentsInput,
  ): Promise<CachedMomentsSearchSnapshot | null>;
  upsertReelHighlights(
    params: UpsertReelMomentsInput,
  ): Promise<CachedMomentsSearchSnapshot | null>;
  evictMeeting(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      meetingId: string;
    } & MomentsSearchWriteOptions,
  ): Promise<void>;
  clearScope(params: { serverUrl: string; orgSlug: string; userId?: string | null }): Promise<void>;
  clear(): Promise<void>;
}

interface CacheMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  chunks: number;
}

interface CacheStage {
  v: number;
  gen: number;
  chunks: number;
  prevGen?: number;
  prevChunks?: number;
}

const encoder = new TextEncoder();

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

function isNonEmptyString(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.trim().length > 0;
}

function isTimestampExpired(savedAt: number, nowMs: number): boolean {
  if (!Number.isFinite(savedAt) || !Number.isFinite(nowMs)) return true;
  if (savedAt > nowMs + MOMENTS_SEARCH_CACHE_MAX_FUTURE_SKEW_MS) return true;
  return nowMs - savedAt >= MOMENTS_SEARCH_CACHE_TTL_MS;
}

function normalizeUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function truncateSafe(raw: unknown, maxLen: number): string {
  const clean = sanitizeHermesDisplayLine(raw);
  if (clean.length <= maxLen) return clean;
  let end = maxLen <= 3 ? maxLen : maxLen - 3;
  while (end > 0) {
    const code = clean.charCodeAt(end - 1);
    if (code < 0xd800 || code > 0xdbff) break;
    end -= 1;
  }
  return maxLen <= 3 ? clean.slice(0, end) : `${clean.slice(0, end)}...`;
}

function clampSeconds(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  return Math.min(Math.floor(raw), MAX_SECOND);
}

function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  if (!text) return [''];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + maxBytes);
    while (end > start && encoder.encode(text.slice(start, end)).length > maxBytes) {
      end = start + Math.max(1, Math.floor((end - start) * 0.75));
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

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

function isCacheMeta(raw: unknown): raw is CacheMeta {
  if (!isPlainObject(raw)) return false;
  return (
    raw.v === CACHE_VERSION &&
    typeof raw.gen === 'number' &&
    Number.isInteger(raw.gen) &&
    raw.gen >= 1 &&
    isNonEmptyString(raw.serverUrl) &&
    isNonEmptyString(raw.orgSlug) &&
    isNonEmptyString(raw.userId) &&
    typeof raw.savedAt === 'number' &&
    Number.isFinite(raw.savedAt) &&
    typeof raw.chunks === 'number' &&
    Number.isInteger(raw.chunks) &&
    raw.chunks >= 1 &&
    raw.chunks <= MOMENTS_SEARCH_CACHE_MAX_CHUNKS
  );
}

function isCacheStage(raw: unknown): raw is CacheStage {
  if (!isPlainObject(raw)) return false;
  const prevValid =
    raw.prevGen === undefined ||
    (typeof raw.prevGen === 'number' &&
      Number.isInteger(raw.prevGen) &&
      raw.prevGen >= 1 &&
      typeof raw.prevChunks === 'number' &&
      Number.isInteger(raw.prevChunks) &&
      raw.prevChunks >= 1 &&
      raw.prevChunks <= MOMENTS_SEARCH_CACHE_MAX_CHUNKS);
  return (
    raw.v === CACHE_VERSION &&
    typeof raw.gen === 'number' &&
    Number.isInteger(raw.gen) &&
    raw.gen >= 1 &&
    typeof raw.chunks === 'number' &&
    Number.isInteger(raw.chunks) &&
    raw.chunks >= 1 &&
    raw.chunks <= MOMENTS_SEARCH_CACHE_MAX_CHUNKS &&
    prevValid
  );
}

function sanitizeMomentItem(
  raw: unknown,
  fallbackMeetingId?: string,
  fallbackTitle?: string,
  fallbackHeldAt?: string,
  fallbackCachedAt?: number,
): CachedMomentItem | null {
  if (!isPlainObject(raw)) return null;
  const id = truncateSafe(raw.id, 160);
  const source = typeof raw.source === 'string' && VALID_SOURCES.has(raw.source)
    ? (raw.source as CachedMomentSource)
    : null;
  const category = typeof raw.category === 'string' && VALID_CATEGORIES.has(raw.category)
    ? (raw.category as CachedMomentCategory)
    : null;
  const meetingId = normalizeUuid(raw.meetingId ?? fallbackMeetingId);
  const startSeconds = clampSeconds(raw.startSeconds);
  const text = truncateSafe(raw.text, MAX_TEXT_LEN);
  if (!id || !source || !category || !meetingId || startSeconds === null || !text) {
    return null;
  }
  const rawEnd = clampSeconds(raw.endSeconds);
  const endSeconds = rawEnd !== null && rawEnd >= startSeconds ? rawEnd : null;
  const meetingTitle = truncateSafe(raw.meetingTitle ?? fallbackTitle ?? '', MAX_TITLE_LEN);
  const heldAt = truncateSafe(raw.heldAt ?? fallbackHeldAt ?? '', 48);
  const speakerOrAuthor = truncateSafe(raw.speakerOrAuthor ?? '', MAX_SPEAKER_LEN);
  const segmentId = normalizeUuid(raw.segmentId);
  const cachedAt =
    typeof raw.cachedAt === 'number' && Number.isFinite(raw.cachedAt)
      ? raw.cachedAt
      : (fallbackCachedAt ?? Date.now());

  return {
    id,
    source,
    category,
    meetingId,
    meetingTitle,
    heldAt,
    startSeconds,
    endSeconds,
    text,
    speakerOrAuthor,
    segmentId,
    mine: raw.mine === true,
    cachedAt,
  };
}

function sanitizeMeetingBucket(raw: unknown): CachedMomentsMeetingBucket | null {
  if (!isPlainObject(raw)) return null;
  const meetingId = normalizeUuid(raw.meetingId);
  if (!meetingId) return null;
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : null;
  if (updatedAt === null) return null;

  const meetingTitle = truncateSafe(raw.meetingTitle ?? '', MAX_TITLE_LEN);
  const heldAt = truncateSafe(raw.heldAt ?? '', 48);
  const highlightsUpdatedAt =
    typeof raw.highlightsUpdatedAt === 'number' && Number.isFinite(raw.highlightsUpdatedAt)
      ? raw.highlightsUpdatedAt
      : null;
  const notesUpdatedAt =
    typeof raw.notesUpdatedAt === 'number' && Number.isFinite(raw.notesUpdatedAt)
      ? raw.notesUpdatedAt
      : null;

  const items: CachedMomentItem[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.items)) {
    for (const entry of raw.items) {
      if (items.length >= MOMENTS_SEARCH_CACHE_MAX_ITEMS) break;
      const clean = sanitizeMomentItem(entry, meetingId, meetingTitle, heldAt, updatedAt);
      if (!clean) continue;
      const dedupeKey = `${clean.source}:${clean.id.toLowerCase()}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      items.push(clean);
    }
  }
  items.sort((a, b) => a.startSeconds - b.startSeconds || a.id.localeCompare(b.id));

  return {
    meetingId,
    meetingTitle,
    heldAt,
    updatedAt,
    highlightsUpdatedAt,
    notesUpdatedAt,
    items,
  };
}

function boundMeetingsAndItems(
  meetings: Record<string, CachedMomentsMeetingBucket>,
  maxMeetings = MOMENTS_SEARCH_CACHE_MAX_MEETINGS,
  maxItems = MOMENTS_SEARCH_CACHE_MAX_ITEMS,
): Record<string, CachedMomentsMeetingBucket> {
  const ordered = Object.values(meetings)
    .filter((bucket) => bucket.items.length > 0)
    .sort((a, b) => b.updatedAt - a.updatedAt || a.meetingId.localeCompare(b.meetingId))
    .slice(0, maxMeetings);

  const bounded: Record<string, CachedMomentsMeetingBucket> = {};
  let remainingItems = maxItems;
  for (const bucket of ordered) {
    if (remainingItems <= 0) break;
    const kept =
      bucket.items.length <= remainingItems
        ? bucket.items
        : bucket.items.slice(0, remainingItems);
    if (kept.length === 0) continue;
    remainingItems -= kept.length;
    bounded[bucket.meetingId] = {
      ...bucket,
      items: kept,
    };
  }
  return bounded;
}

function sanitizeSnapshot(
  input: Omit<CachedMomentsSearchSnapshot, 'v'>,
): CachedMomentsSearchSnapshot {
  const rawMeetings: Record<string, CachedMomentsMeetingBucket> = {};
  for (const bucket of Object.values(input.meetings)) {
    const clean = sanitizeMeetingBucket(bucket);
    if (!clean || clean.items.length === 0) continue;
    rawMeetings[clean.meetingId] = clean;
  }
  const bounded = boundMeetingsAndItems(rawMeetings);
  const savedAt = Number.isFinite(input.savedAt) ? input.savedAt : Date.now();
  return {
    v: CACHE_VERSION,
    serverUrl: input.serverUrl.trim(),
    orgSlug: input.orgSlug.trim(),
    userId: input.userId.trim(),
    savedAt,
    meetings: bounded,
  };
}

function parseSnapshotBody(raw: unknown): CachedMomentsSearchSnapshot | null {
  if (!isPlainObject(raw)) return null;
  if (
    raw.v !== CACHE_VERSION ||
    !isNonEmptyString(raw.serverUrl) ||
    !isNonEmptyString(raw.orgSlug) ||
    !isNonEmptyString(raw.userId) ||
    typeof raw.savedAt !== 'number' ||
    !Number.isFinite(raw.savedAt) ||
    !isPlainObject(raw.meetings)
  ) {
    return null;
  }
  const meetings: Record<string, CachedMomentsMeetingBucket> = {};
  for (const entry of Object.values(raw.meetings)) {
    const clean = sanitizeMeetingBucket(entry);
    if (clean && clean.items.length > 0) {
      meetings[clean.meetingId] = clean;
    }
  }
  return sanitizeSnapshot({
    serverUrl: raw.serverUrl,
    orgSlug: raw.orgSlug,
    userId: raw.userId,
    savedAt: raw.savedAt,
    meetings,
  });
}

function countTotalItems(meetings: Record<string, CachedMomentsMeetingBucket>): number {
  let total = 0;
  for (const bucket of Object.values(meetings)) {
    total += bucket.items.length;
  }
  return total;
}

function fitChunksBudget(snapshot: CachedMomentsSearchSnapshot): {
  fitted: CachedMomentsSearchSnapshot;
  chunks: string[];
} | null {
  let candidate: CachedMomentsSearchSnapshot = snapshot;
  let chunks = splitUtf8Chunks(JSON.stringify(candidate), MOMENTS_SEARCH_CACHE_MAX_CHUNK_BYTES);
  if (chunks.length <= MOMENTS_SEARCH_CACHE_MAX_CHUNKS) {
    return { fitted: candidate, chunks };
  }

  let attempts = 0;
  while (chunks.length > MOMENTS_SEARCH_CACHE_MAX_CHUNKS && attempts < 12) {
    const meetingCount = Object.keys(candidate.meetings).length;
    const itemCount = countTotalItems(candidate.meetings);
    if (itemCount <= 1) break;
    const nextMaxItems = Math.max(1, Math.floor(itemCount * 0.7));
    const nextMaxMeetings =
      meetingCount > 3 ? Math.max(3, Math.floor(meetingCount * 0.8)) : meetingCount;
    candidate = {
      ...candidate,
      meetings: boundMeetingsAndItems(candidate.meetings, nextMaxMeetings, nextMaxItems),
    };
    chunks = splitUtf8Chunks(JSON.stringify(candidate), MOMENTS_SEARCH_CACHE_MAX_CHUNK_BYTES);
    attempts += 1;
  }

  return chunks.length <= MOMENTS_SEARCH_CACHE_MAX_CHUNKS ? { fitted: candidate, chunks } : null;
}

export function createMomentsSearchCache(store: KeyValue): MomentsSearchCache {
  let opChain: Promise<void> = Promise.resolve();
  let clearEpoch = 0;
  let highestGen = 0;

  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = opChain.then(fn, fn);
    opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function readMeta(): Promise<CacheMeta | null> {
    const raw = await store.get(META_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isCacheMeta(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readStage(): Promise<CacheStage | null> {
    const raw = await store.get(STAGE_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isCacheStage(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function removeChunks(gen: number, count: number): Promise<boolean> {
    const bounded = Math.min(Math.max(0, count), MOMENTS_SEARCH_CACHE_MAX_CHUNKS);
    const removals: Promise<void>[] = [];
    for (let i = 0; i < bounded; i += 1) {
      removals.push(store.remove(chunkKey(gen, i)));
    }
    const results = await Promise.allSettled(removals);
    return results.every((r) => r.status === 'fulfilled');
  }

  async function clearUnlocked(): Promise<void> {
    let meta: CacheMeta | null = null;
    let stage: CacheStage | null = null;
    try {
      meta = await readMeta();
    } catch {
      meta = null;
    }
    try {
      stage = await readStage();
    } catch {
      stage = null;
    }

    const gens = new Map<number, number>();
    if (meta) gens.set(meta.gen, Math.max(gens.get(meta.gen) ?? 0, meta.chunks));
    if (stage) {
      gens.set(stage.gen, Math.max(gens.get(stage.gen) ?? 0, stage.chunks));
      if (stage.prevGen !== undefined && stage.prevChunks !== undefined) {
        gens.set(stage.prevGen, Math.max(gens.get(stage.prevGen) ?? 0, stage.prevChunks));
      }
    }
    if (gens.size === 0 && highestGen > 0) {
      gens.set(highestGen, MOMENTS_SEARCH_CACHE_MAX_CHUNKS);
    }

    await Promise.allSettled([
      store.remove(META_KEY),
      store.remove(STAGE_KEY),
      ...[...gens.entries()].map(([gen, count]) => removeChunks(gen, count)),
    ]);
  }

  function isWriteFencedOut(options: MomentsSearchWriteOptions): boolean {
    if (options.signal?.aborted) return true;
    if (options.expectedEpoch !== undefined && options.expectedEpoch !== clearEpoch) return true;
    if (options.isSessionStillActive && !options.isSessionStillActive()) return true;
    return false;
  }

  async function loadUnlocked(
    serverUrl: string,
    orgSlug: string,
    userId: string,
    nowMs: number,
  ): Promise<CachedMomentsSearchSnapshot | null> {
    const cleanServer = serverUrl.trim();
    const cleanOrg = orgSlug.trim();
    const cleanUser = userId.trim();
    if (!cleanServer || !cleanOrg || !cleanUser) return null;

    const meta = await readMeta();
    if (!meta) return null;
    if (
      meta.serverUrl !== cleanServer ||
      meta.orgSlug !== cleanOrg ||
      meta.userId !== cleanUser
    ) {
      return null;
    }
    highestGen = Math.max(highestGen, meta.gen);

    if (isTimestampExpired(meta.savedAt, nowMs)) {
      await clearUnlocked();
      return null;
    }

    const parts: string[] = [];
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await store.get(chunkKey(meta.gen, i));
      if (part === null) return null;
      parts.push(part);
    }

    try {
      const parsed: unknown = JSON.parse(parts.join(''));
      const snapshot = parseSnapshotBody(parsed);
      if (!snapshot) return null;
      if (
        snapshot.serverUrl !== cleanServer ||
        snapshot.orgSlug !== cleanOrg ||
        snapshot.userId !== cleanUser
      ) {
        return null;
      }
      if (isTimestampExpired(snapshot.savedAt, nowMs)) {
        await clearUnlocked();
        return null;
      }

      const freshMeetings: Record<string, CachedMomentsMeetingBucket> = {};
      for (const [mId, bucket] of Object.entries(snapshot.meetings)) {
        if (isTimestampExpired(bucket.updatedAt, nowMs)) continue;
        const freshItems = bucket.items.filter((item) => !isTimestampExpired(item.cachedAt, nowMs));
        if (freshItems.length === 0) continue;
        freshMeetings[mId] = {
          ...bucket,
          items: freshItems,
        };
      }
      if (Object.keys(freshMeetings).length === 0) {
        await clearUnlocked();
        return null;
      }

      return {
        ...snapshot,
        meetings: freshMeetings,
      };
    } catch {
      return null;
    }
  }

  async function saveUnlocked(
    snapshot: Omit<CachedMomentsSearchSnapshot, 'v'>,
    options: MomentsSearchWriteOptions,
  ): Promise<CachedMomentsSearchSnapshot | null> {
    if (isWriteFencedOut(options)) return null;

    const previous = await readMeta();
    const staged = await readStage();
    const nextGen =
      Math.max(highestGen, previous?.gen ?? 0, staged?.gen ?? 0, staged?.prevGen ?? 0) + 1;
    highestGen = nextGen;

    const sanitized = sanitizeSnapshot(snapshot);
    if (Object.keys(sanitized.meetings).length === 0) {
      await clearUnlocked();
      return sanitized;
    }
    const budgetResult = fitChunksBudget(sanitized);
    if (!budgetResult) return null;
    const { fitted, chunks } = budgetResult;

    if (staged) {
      if (staged.gen !== previous?.gen) {
        await removeChunks(staged.gen, staged.chunks);
      }
      if (
        staged.prevGen !== undefined &&
        staged.prevChunks !== undefined &&
        staged.prevGen !== previous?.gen
      ) {
        await removeChunks(staged.prevGen, staged.prevChunks);
      }
    }

    const nextStage: CacheStage = {
      v: CACHE_VERSION,
      gen: nextGen,
      chunks: chunks.length,
      ...(previous && previous.gen !== nextGen
        ? { prevGen: previous.gen, prevChunks: previous.chunks }
        : {}),
    };
    await store.set(STAGE_KEY, JSON.stringify(nextStage));

    for (let i = 0; i < chunks.length; i += 1) {
      await store.set(chunkKey(nextGen, i), chunks[i] ?? '');
    }

    if (isWriteFencedOut(options)) {
      await removeChunks(nextGen, chunks.length);
      if (previous && previous.gen !== nextGen) {
        await store.set(
          STAGE_KEY,
          JSON.stringify({ v: CACHE_VERSION, gen: previous.gen, chunks: previous.chunks }),
        );
      } else {
        await store.remove(STAGE_KEY);
      }
      return null;
    }

    const meta: CacheMeta = {
      v: CACHE_VERSION,
      gen: nextGen,
      serverUrl: fitted.serverUrl,
      orgSlug: fitted.orgSlug,
      userId: fitted.userId,
      savedAt: fitted.savedAt,
      chunks: chunks.length,
    };
    await store.set(META_KEY, JSON.stringify(meta));

    if (previous && previous.gen !== nextGen) {
      const allRemoved = await removeChunks(previous.gen, previous.chunks);
      if (allRemoved) {
        await store.remove(STAGE_KEY);
      }
    } else {
      await store.remove(STAGE_KEY);
    }
    return fitted;
  }

  function upsertMeetingSource(
    source: CachedMomentSource,
    params: UpsertMeetingMomentsInput,
  ): Promise<CachedMomentsSearchSnapshot | null> {
    const meetingId = normalizeUuid(params.meetingId);
    if (
      !meetingId ||
      !isNonEmptyString(params.serverUrl) ||
      !isNonEmptyString(params.orgSlug) ||
      !isNonEmptyString(params.userId)
    ) {
      return Promise.resolve(null);
    }
    if (isWriteFencedOut(params)) return Promise.resolve(null);
    const userId = params.userId;

    return serialize(async () => {
      if (isWriteFencedOut(params)) return null;
      const existing = await loadUnlocked(
        params.serverUrl,
        params.orgSlug,
        userId,
        params.savedAt,
      );
      const nextMeetings: Record<string, CachedMomentsMeetingBucket> = existing
        ? { ...existing.meetings }
        : {};
      const prevBucket = nextMeetings[meetingId];
      const preservedOther = prevBucket
        ? prevBucket.items.filter((item) => item.source !== source)
        : [];
      const cleanTitle =
        truncateSafe(params.meetingTitle, MAX_TITLE_LEN) || prevBucket?.meetingTitle || '';
      const cleanHeldAt =
        truncateSafe(params.heldAt ?? '', 48) || prevBucket?.heldAt || '';

      const sanitizedIncoming: CachedMomentItem[] = [];
      for (const raw of params.items) {
        const clean = sanitizeMomentItem(
          { ...raw, source, meetingId, meetingTitle: cleanTitle, heldAt: cleanHeldAt },
          meetingId,
          cleanTitle,
          cleanHeldAt,
          params.savedAt,
        );
        if (clean) sanitizedIncoming.push(clean);
      }

      const combined = [...preservedOther, ...sanitizedIncoming];
      if (combined.length === 0) {
        delete nextMeetings[meetingId];
      } else {
        nextMeetings[meetingId] = {
          meetingId,
          meetingTitle: cleanTitle,
          heldAt: cleanHeldAt,
          updatedAt: params.savedAt,
          highlightsUpdatedAt:
            source === 'highlight' ? params.savedAt : (prevBucket?.highlightsUpdatedAt ?? null),
          notesUpdatedAt:
            source === 'marker' ? params.savedAt : (prevBucket?.notesUpdatedAt ?? null),
          items: combined,
        };
      }

      return saveUnlocked(
        {
          serverUrl: params.serverUrl,
          orgSlug: params.orgSlug,
          userId,
          savedAt: params.savedAt,
          meetings: nextMeetings,
        },
        params,
      );
    });
  }

  return {
    epoch() {
      return clearEpoch;
    },

    load(serverUrl, orgSlug, userId, options) {
      if (!isNonEmptyString(serverUrl) || !isNonEmptyString(orgSlug) || !isNonEmptyString(userId)) {
        return Promise.resolve(null);
      }
      const nowMs =
        typeof options?.now === 'number' && Number.isFinite(options.now)
          ? options.now
          : Date.now();
      return serialize(() => loadUnlocked(serverUrl, orgSlug, userId, nowMs));
    },

    upsertMeetingHighlights(params) {
      return upsertMeetingSource('highlight', params);
    },

    upsertMeetingMarkers(params) {
      return upsertMeetingSource('marker', params);
    },

    upsertReelHighlights(params) {
      if (
        !isNonEmptyString(params.serverUrl) ||
        !isNonEmptyString(params.orgSlug) ||
        !isNonEmptyString(params.userId)
      ) {
        return Promise.resolve(null);
      }
      if (isWriteFencedOut(params)) return Promise.resolve(null);
      const userId = params.userId;

      return serialize(async () => {
        if (isWriteFencedOut(params)) return null;
        const existing = await loadUnlocked(
          params.serverUrl,
          params.orgSlug,
          userId,
          params.savedAt,
        );
        const nextMeetings: Record<string, CachedMomentsMeetingBucket> = existing
          ? { ...existing.meetings }
          : {};

        const grouped = new Map<string, CachedMomentItem[]>();
        for (const raw of params.items) {
          const clean = sanitizeMomentItem(
            { ...raw, source: 'highlight', cachedAt: params.savedAt },
            undefined,
            undefined,
            undefined,
            params.savedAt,
          );
          if (!clean) continue;
          const list = grouped.get(clean.meetingId) ?? [];
          list.push(clean);
          grouped.set(clean.meetingId, list);
        }

        for (const [mId, incoming] of grouped.entries()) {
          const prevBucket = nextMeetings[mId];
          const preservedMarkers = prevBucket
            ? prevBucket.items.filter((item) => item.source !== 'highlight')
            : [];
          const mergedHighlights = new Map<string, CachedMomentItem>();
          if (prevBucket) {
            for (const prev of prevBucket.items) {
              if (prev.source === 'highlight') {
                mergedHighlights.set(prev.id, prev);
              }
            }
          }
          for (const item of incoming) {
            const existingHl = mergedHighlights.get(item.id);
            mergedHighlights.set(item.id, {
              ...item,
              segmentId: item.segmentId ?? existingHl?.segmentId ?? null,
            });
          }
          const first = incoming[0];
          nextMeetings[mId] = {
            meetingId: mId,
            meetingTitle: first?.meetingTitle || prevBucket?.meetingTitle || '',
            heldAt: first?.heldAt || prevBucket?.heldAt || '',
            updatedAt: params.savedAt,
            highlightsUpdatedAt: params.savedAt,
            notesUpdatedAt: prevBucket?.notesUpdatedAt ?? null,
            items: [...preservedMarkers, ...Array.from(mergedHighlights.values())],
          };
        }

        return saveUnlocked(
          {
            serverUrl: params.serverUrl,
            orgSlug: params.orgSlug,
            userId,
            savedAt: params.savedAt,
            meetings: nextMeetings,
          },
          params,
        );
      });
    },

    evictMeeting(params) {
      const meetingId = normalizeUuid(params.meetingId);
      if (
        !meetingId ||
        !isNonEmptyString(params.serverUrl) ||
        !isNonEmptyString(params.orgSlug) ||
        !isNonEmptyString(params.userId)
      ) {
        return Promise.resolve();
      }
      if (isWriteFencedOut(params)) return Promise.resolve();
      const userId = params.userId;

      return serialize(async () => {
        if (isWriteFencedOut(params)) return;
        const nowMs = Date.now();
        const existing = await loadUnlocked(params.serverUrl, params.orgSlug, userId, nowMs);
        if (!existing || !existing.meetings[meetingId]) return;
        const nextMeetings = { ...existing.meetings };
        delete nextMeetings[meetingId];
        await saveUnlocked(
          {
            serverUrl: params.serverUrl,
            orgSlug: params.orgSlug,
            userId,
            savedAt: existing.savedAt,
            meetings: nextMeetings,
          },
          params,
        );
      });
    },

    clearScope(params) {
      clearEpoch += 1;
      return serialize(async () => {
        const cleanServer = params.serverUrl.trim();
        const cleanOrg = params.orgSlug.trim();
        const cleanUser =
          typeof params.userId === 'string' && params.userId.trim().length > 0
            ? params.userId.trim()
            : null;
        const meta = await readMeta();
        if (!meta) return;
        const scopeMatches =
          meta.serverUrl === cleanServer &&
          meta.orgSlug === cleanOrg &&
          (cleanUser === null || meta.userId === cleanUser);
        if (scopeMatches) {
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

export interface MomentsSearchSessionLifecycleSource {
  state(): SessionState;
  boundUserId(): string | null;
  subscribe(listener: () => void): () => void;
}

/**
 * Registers a session lifecycle guard so signing out or switching server, org, or bound user
 * immediately wipes the persisted Moments & Highlights search cache.
 */
export function bindMomentsSearchCacheSessionWipe(
  sessionSource: MomentsSearchSessionLifecycleSource,
  cache: Pick<MomentsSearchCache, 'clear'>,
): () => void {
  const initial = sessionSource.state();
  let prevServerUrl: string | null = initial.status === 'active' ? initial.serverUrl : null;
  let prevOrgSlug: string | null = initial.status === 'active' ? initial.orgSlug : null;
  let prevUserId: string | null = initial.status === 'active' ? sessionSource.boundUserId() : null;
  let lastStatus = initial.status;

  const triggerClear = () => {
    void cache.clear().catch(() => undefined);
  };

  return sessionSource.subscribe(() => {
    const nextState = sessionSource.state();
    if (nextState.status === 'signed-out') {
      prevServerUrl = null;
      prevOrgSlug = null;
      prevUserId = null;
      if (lastStatus !== 'signed-out') {
        triggerClear();
      }
      lastStatus = nextState.status;
      return;
    }

    if (nextState.status === 'active') {
      const nextServerUrl = nextState.serverUrl;
      const nextOrgSlug = nextState.orgSlug;
      const nextUserId = sessionSource.boundUserId();

      const serverChanged = prevServerUrl !== null && nextServerUrl !== prevServerUrl;
      const orgChanged =
        prevOrgSlug !== null && nextOrgSlug !== null && nextOrgSlug !== prevOrgSlug;
      const userChanged =
        prevUserId !== null && nextUserId !== null && nextUserId !== prevUserId;

      if (serverChanged || orgChanged || userChanged) {
        triggerClear();
        prevServerUrl = nextServerUrl;
        prevOrgSlug = nextOrgSlug;
        prevUserId = nextUserId;
      } else {
        if (nextServerUrl) prevServerUrl = nextServerUrl;
        if (nextOrgSlug !== null) prevOrgSlug = nextOrgSlug;
        if (nextUserId !== null) prevUserId = nextUserId;
      }
    }
    lastStatus = nextState.status;
  });
}

let registeredMomentsSearchCache: MomentsSearchCache | null = null;

/** Registers the app-wide MomentsSearchCache singleton (wired by runtime.ts). */
export function registerMomentsSearchCache(cache: MomentsSearchCache | null): void {
  registeredMomentsSearchCache = cache;
}

/** Returns the registered MomentsSearchCache singleton, or null in isolated unit tests. */
export function getRegisteredMomentsSearchCache(): MomentsSearchCache | null {
  return registeredMomentsSearchCache;
}
