// SPDX-License-Identifier: AGPL-3.0-only
// Tenant-scoped persisted read cache for mobile Meetings: atomic generation-isolated KeyValue storage cleared on sign-out or org switch (issue #4889, Slice 3a).

import type { KeyValue } from '../../auth/vault.ts';
import {
  MEETINGS_PAGE_LIMIT,
  type MeetingActionItem,
  type MeetingDetail,
  type MeetingListItem,
  type MeetingResults,
  type MeetingResultView,
} from './model.ts';

const META_KEY = 'ludy.meetings.cache.meta.v1';
const STAGE_KEY = 'ludy.meetings.cache.stage.v1';
const CLEANUP_KEY = 'ludy.meetings.cache.cleanup.v1';
const GEN_CHUNK_PREFIX = 'ludy.meetings.cache.v1.';
const CACHE_VERSION = 1;
const MAX_CHUNKS = 24;
const MAX_CHUNK_BYTES = 1600;
const MAX_LIST_ITEMS = 25;
const MAX_CACHED_DETAILS = 10;
// A cached minutes copy older than this is not loaded and is removed from the keystore: the server may have withdrawn the meeting since (reader removed, visibility narrowed, deleted), and
// this copy is only a read aid for a short offline spell (#5828).
export const MAX_DETAIL_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SUMMARY_LEN = 2000;
const MAX_DECISIONS = 20;
const MAX_ACTION_ITEMS = 30;
const MAX_TEXT_LEN = 240;
const MAX_LIST_LINKS = 10;
const MAX_LIST_LINK_NAME_LEN = 120;

type MeetingListLink = NonNullable<MeetingListItem['links']>[number];

export interface CachedMeetingDetail {
  meetingId: string;
  cachedAt: number;
  meeting: MeetingDetail;
  results: MeetingResults | null;
}

export interface CachedMeetingsSnapshot {
  v: 1;
  serverUrl: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  meetings: MeetingListItem[];
  details: Record<string, CachedMeetingDetail>;
}

interface CacheWriteOptions {
  expectedEpoch?: number;
  signal?: AbortSignal;
  isSessionStillActive?: () => boolean;
}

export interface MeetingsCache {
  epoch(): number;
  load(serverUrl: string, orgSlug: string, userId: string | null): Promise<CachedMeetingsSnapshot | null>;
  upsertList(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      savedAt: number;
      items: MeetingListItem[];
    } & CacheWriteOptions,
  ): Promise<CachedMeetingsSnapshot | null>;
  upsertDetail(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      savedAt: number;
      meeting: MeetingDetail;
      results: MeetingResults | null;
    } & CacheWriteOptions,
  ): Promise<CachedMeetingsSnapshot | null>;
  markActionItemAccepted(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      savedAt: number;
      meetingId: string;
      itemId: string;
      taskId: string;
    } & CacheWriteOptions,
  ): Promise<CachedMeetingsSnapshot | null>;
  renameMeeting(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      savedAt: number;
      meetingId: string;
      title: string;
    } & CacheWriteOptions,
  ): Promise<CachedMeetingsSnapshot | null>;
  evictMeeting(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      meetingId: string;
    } & CacheWriteOptions,
  ): Promise<void>;
  clearScope(params: { serverUrl: string; orgSlug: string; userId?: string | null }): Promise<void>;
  clear(): Promise<void>;
}

const encoder = new TextEncoder();

export function truncateText(value: string | null | undefined, max: number): string {
  if (!value || !Number.isFinite(max)) return '';
  const limit = Math.floor(max);
  if (limit <= 0) return '';
  if (value.length <= limit) return value;
  let end = limit <= 3 ? limit : limit - 3;
  while (end > 0) {
    const lastCode = value.charCodeAt(end - 1);
    if (lastCode < 0xd800 || lastCode > 0xdbff) break;
    end -= 1;
  }
  return limit <= 3 ? value.slice(0, end) : `${value.slice(0, end)}...`;
}

function normalizeMeetingId(id: string): string {
  return id.toLowerCase();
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
}

interface PendingCleanupEntry {
  gen: number;
  chunks: number;
}

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

function isStringArray(raw: unknown): raw is string[] {
  return Array.isArray(raw) && raw.every((entry) => typeof entry === 'string');
}

function isSeatOptionLike(raw: unknown): boolean {
  return isPlainObject(raw) && typeof raw.id === 'string' && typeof raw.title === 'string';
}

function isMeetingSummaryLike(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  return (
    typeof raw.id === 'string' &&
    raw.id.length > 0 &&
    typeof raw.title === 'string' &&
    (raw.place === null || raw.place === undefined || typeof raw.place === 'string') &&
    (raw.startedAt === null || raw.startedAt === undefined || typeof raw.startedAt === 'string') &&
    typeof raw.createdAt === 'string'
  );
}

function isMeetingListLinkKind(raw: unknown): raw is MeetingListLink['kind'] {
  return raw === 'party' || raw === 'deal' || raw === 'project';
}

function isMeetingListLinkLike(raw: unknown): raw is MeetingListLink {
  return (
    isPlainObject(raw) &&
    isMeetingListLinkKind(raw.kind) &&
    typeof raw.id === 'string' &&
    raw.id.trim().length > 0 &&
    typeof raw.name === 'string'
  );
}

function isMeetingListItemLike(raw: unknown): boolean {
  if (!isMeetingSummaryLike(raw)) return false;
  const item = raw as Record<string, unknown>;
  if (!isStringArray(item.labels)) return false;
  if (
    item.links !== undefined &&
    (!Array.isArray(item.links) ||
      item.links.length > MAX_LIST_LINKS ||
      !item.links.every(isMeetingListLinkLike))
  ) {
    return false;
  }
  if (
    item.openActionCount !== undefined &&
    (typeof item.openActionCount !== 'number' ||
      !Number.isSafeInteger(item.openActionCount) ||
      item.openActionCount < 0)
  ) {
    return false;
  }
  return true;
}

function isResultViewLike(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  return typeof raw.summary === 'string' && isStringArray(raw.decisions);
}

function isActionItemLike(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  const suggestion = raw.suggestion;
  const validSuggestion =
    suggestion === null ||
    (isPlainObject(suggestion) &&
      typeof suggestion.name === 'string' &&
      Array.isArray(suggestion.positions) &&
      suggestion.positions.every(isSeatOptionLike));
  return (
    typeof raw.id === 'string' &&
    raw.id.length > 0 &&
    typeof raw.title === 'string' &&
    typeof raw.who === 'string' &&
    typeof raw.when === 'string' &&
    isStringArray(raw.flags) &&
    Array.isArray(raw.positions) &&
    raw.positions.every(isSeatOptionLike) &&
    validSuggestion
  );
}

function isMeetingResultsLike(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  return (
    (raw.draft === null || isResultViewLike(raw.draft)) &&
    (raw.published === null || isResultViewLike(raw.published)) &&
    Array.isArray(raw.items) &&
    raw.items.every(isActionItemLike)
  );
}

function isCachedMeetingDetail(raw: unknown): raw is CachedMeetingDetail {
  if (!isPlainObject(raw)) return false;
  if (
    typeof raw.meetingId !== 'string' ||
    raw.meetingId.length === 0 ||
    typeof raw.cachedAt !== 'number' ||
    !Number.isFinite(raw.cachedAt) ||
    !isMeetingSummaryLike(raw.meeting)
  ) {
    return false;
  }
  const meeting = raw.meeting as Record<string, unknown>;
  if (meeting.readers !== undefined && !isStringArray(meeting.readers)) {
    return false;
  }
  if (normalizeMeetingId(meeting.id as string) !== normalizeMeetingId(raw.meetingId)) {
    return false;
  }
  return raw.results === null || isMeetingResultsLike(raw.results);
}

function isCacheMeta(raw: unknown): raw is CacheMeta {
  if (!isPlainObject(raw)) return false;
  const candidate = raw;
  return (
    candidate.v === CACHE_VERSION &&
    typeof candidate.gen === 'number' &&
    Number.isInteger(candidate.gen) &&
    candidate.gen >= 1 &&
    typeof candidate.serverUrl === 'string' &&
    typeof candidate.orgSlug === 'string' &&
    typeof candidate.userId === 'string' &&
    candidate.userId.length > 0 &&
    typeof candidate.savedAt === 'number' &&
    Number.isFinite(candidate.savedAt) &&
    typeof candidate.chunks === 'number' &&
    Number.isInteger(candidate.chunks) &&
    candidate.chunks >= 1 &&
    candidate.chunks <= MAX_CHUNKS
  );
}

function isCacheStage(raw: unknown): raw is CacheStage {
  if (!isPlainObject(raw)) return false;
  const candidate = raw;
  return (
    candidate.v === CACHE_VERSION &&
    typeof candidate.gen === 'number' &&
    Number.isInteger(candidate.gen) &&
    candidate.gen >= 1 &&
    typeof candidate.chunks === 'number' &&
    Number.isInteger(candidate.chunks) &&
    candidate.chunks >= 1 &&
    candidate.chunks <= MAX_CHUNKS
  );
}

function isCleanupList(raw: unknown): raw is PendingCleanupEntry[] {
  if (!Array.isArray(raw)) return false;
  return raw.every((entry) => {
    if (!isPlainObject(entry)) return false;
    const item = entry;
    return (
      typeof item.gen === 'number' &&
      Number.isInteger(item.gen) &&
      item.gen >= 1 &&
      typeof item.chunks === 'number' &&
      Number.isInteger(item.chunks) &&
      item.chunks >= 1 &&
      item.chunks <= MAX_CHUNKS
    );
  });
}

function isCachedSnapshotBody(
  raw: unknown,
): raw is Pick<CachedMeetingsSnapshot, 'meetings' | 'details'> {
  if (!isPlainObject(raw)) return false;
  if (!Array.isArray(raw.meetings) || !isPlainObject(raw.details)) return false;
  if (!raw.meetings.every(isMeetingListItemLike)) return false;
  for (const [key, value] of Object.entries(raw.details)) {
    const normalizedKey = normalizeMeetingId(key);
    if (
      normalizedKey.length === 0 ||
      normalizedKey === '__proto__' ||
      normalizedKey === 'constructor' ||
      normalizedKey === 'prototype'
    ) {
      return false;
    }
    if (!isCachedMeetingDetail(value)) return false;
    if (normalizedKey !== normalizeMeetingId(value.meetingId)) return false;
  }
  return true;
}

function sanitizeMeetingSummary<T extends Pick<MeetingListItem, 'title' | 'place'>>(m: T): T {
  return {
    ...m,
    title: truncateText(m.title, 200),
    place: m.place ? truncateText(m.place, 120) : null,
  };
}

function sanitizeListLinks(rawLinks: readonly unknown[]): MeetingListLink[] {
  const out: MeetingListLink[] = [];
  for (const entry of rawLinks) {
    if (out.length >= MAX_LIST_LINKS) break;
    if (!isMeetingListLinkLike(entry)) continue;
    out.push({
      kind: entry.kind,
      id: entry.id.trim(),
      name: truncateText(entry.name, MAX_LIST_LINK_NAME_LEN),
    });
  }
  return out;
}

function sanitizeOpenActionCount(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  return Math.max(0, Math.min(Math.floor(raw), Number.MAX_SAFE_INTEGER));
}

function sanitizeListItem(item: MeetingListItem): MeetingListItem {
  const { links: rawLinks, openActionCount: rawOpenActionCount, ...rest } = item;
  const sanitizedLinks = Array.isArray(rawLinks) ? sanitizeListLinks(rawLinks) : undefined;
  const sanitizedOpenActionCount = sanitizeOpenActionCount(rawOpenActionCount);
  return {
    ...sanitizeMeetingSummary(rest),
    labels: rest.labels.slice(0, 5).map((label) => truncateText(label, 60)),
    ...(sanitizedLinks !== undefined ? { links: sanitizedLinks } : {}),
    ...(sanitizedOpenActionCount !== undefined ? { openActionCount: sanitizedOpenActionCount } : {}),
  };
}

function toListItemFromDetail(detail: MeetingDetail, existing?: MeetingListItem): MeetingListItem {
  return sanitizeListItem({
    id: detail.id,
    title: detail.title,
    language: detail.language,
    visibility: detail.visibility,
    status: detail.status,
    recorderUserId: detail.recorderUserId,
    startedAt: detail.startedAt,
    endedAt: detail.endedAt,
    lengthSeconds: detail.lengthSeconds,
    keepVideo: detail.keepVideo,
    liveNotes: detail.liveNotes,
    summaryTemplate: detail.summaryTemplate,
    place: detail.place,
    audioRetentionDate: detail.audioRetentionDate,
    textRetentionDate: detail.textRetentionDate,
    hasAudio: detail.hasAudio,
    hasVideo: detail.hasVideo,
    hasTranscript: detail.hasTranscript,
    platform: detail.platform,
    readersCount: detail.readersCount,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
    labels: existing?.labels ?? [],
    ...(existing?.links !== undefined ? { links: existing.links } : {}),
    ...(existing?.openActionCount !== undefined ? { openActionCount: existing.openActionCount } : {}),
  });
}

function sanitizeResultView(view: MeetingResultView | null): MeetingResultView | null {
  if (!view) return null;
  return {
    ...view,
    summary: truncateText(view.summary, MAX_SUMMARY_LEN),
    decisions: view.decisions.slice(0, MAX_DECISIONS).map((d) => truncateText(d, MAX_TEXT_LEN)),
  };
}

function sanitizeActionItem(item: MeetingActionItem): MeetingActionItem {
  return {
    ...item,
    title: truncateText(item.title, 300),
    who: truncateText(item.who, 120),
    when: truncateText(item.when, 120),
    positions: item.positions.slice(0, 10).map((p) => ({ id: p.id, title: truncateText(p.title, 120) })),
    suggestion: item.suggestion
      ? {
          ...item.suggestion,
          name: truncateText(item.suggestion.name, 120),
          positions: item.suggestion.positions.slice(0, 10).map((p) => ({ id: p.id, title: truncateText(p.title, 120) })),
        }
      : null,
  };
}

function sanitizeResults(results: MeetingResults | null): MeetingResults | null {
  if (!results) return null;
  return {
    ...results,
    draft: sanitizeResultView(results.draft),
    published: sanitizeResultView(results.published),
    items: results.items.slice(0, MAX_ACTION_ITEMS).map(sanitizeActionItem),
  };
}

function sanitizeDetail(detail: CachedMeetingDetail): CachedMeetingDetail {
  return {
    meetingId: detail.meetingId,
    cachedAt: detail.cachedAt,
    meeting: sanitizeMeetingSummary(detail.meeting),
    results: sanitizeResults(detail.results),
  };
}

// The details young enough to keep. A time that is more than the limit in the future (a clock set back) is as untrustworthy as an old one.
function withinMaxAge(details: Record<string, CachedMeetingDetail>, now: number): Record<string, CachedMeetingDetail> {
  const kept: Record<string, CachedMeetingDetail> = {};
  for (const [id, detail] of Object.entries(details)) {
    if (Number.isFinite(detail.cachedAt) && Math.abs(now - detail.cachedAt) <= MAX_DETAIL_AGE_MS) kept[id] = detail;
  }
  return kept;
}

function listedInstant(meeting: Pick<MeetingListItem, 'startedAt' | 'createdAt'>): number {
  return Date.parse(meeting.startedAt ?? meeting.createdAt);
}

// The details to keep after a refresh of the first page of the list. A detail whose meeting is on the page stays. One that is not is dropped when the page is the whole list (it is shorter than a
// page), and when the page is full only if the meeting is as new as the page's last meeting, since it would be on the page if the member could still read it; one that is provably older than the page
// could be beyond it, so it stays, and one whose time cannot be compared is dropped.
function afterListRefresh(details: Record<string, CachedMeetingDetail>, items: readonly MeetingListItem[]): Record<string, CachedMeetingDetail> {
  const listed = new Set(items.map((item) => normalizeMeetingId(item.id)));
  const last = items.at(-1);
  const floor = items.length >= MEETINGS_PAGE_LIMIT && last ? listedInstant(last) : Number.NaN;
  const kept: Record<string, CachedMeetingDetail> = {};
  for (const [id, detail] of Object.entries(details)) {
    if (listed.has(normalizeMeetingId(detail.meetingId))) {
      kept[id] = detail;
      continue;
    }
    const at = listedInstant(detail.meeting);
    if (Number.isFinite(floor) && Number.isFinite(at) && at < floor) kept[id] = detail;
  }
  return kept;
}

function findBestDetailEntry(
  details: Record<string, CachedMeetingDetail>,
  meetingId: string,
): { key: string; detail: CachedMeetingDetail } | null {
  const target = normalizeMeetingId(meetingId);
  let best: { key: string; detail: CachedMeetingDetail } | null = null;
  for (const [key, detail] of Object.entries(details)) {
    if (normalizeMeetingId(key) !== target && normalizeMeetingId(detail.meetingId) !== target) continue;
    if (!best || detail.cachedAt > best.detail.cachedAt || (detail.cachedAt === best.detail.cachedAt && key === meetingId)) {
      best = { key, detail };
    }
  }
  return best;
}

function omitDetailByMeetingId(
  details: Record<string, CachedMeetingDetail>,
  meetingId: string,
): Record<string, CachedMeetingDetail> {
  const target = normalizeMeetingId(meetingId);
  const next: Record<string, CachedMeetingDetail> = {};
  for (const [key, detail] of Object.entries(details)) {
    if (normalizeMeetingId(key) === target || normalizeMeetingId(detail.meetingId) === target) continue;
    next[key] = detail;
  }
  return next;
}

function sanitizeSnapshot(input: Omit<CachedMeetingsSnapshot, 'v'>, now: number): CachedMeetingsSnapshot {
  const seenDetailIds = new Set<string>();
  const orderedDetails: CachedMeetingDetail[] = [];
  for (const entry of Object.values(withinMaxAge(input.details, now)).sort((a, b) => b.cachedAt - a.cachedAt)) {
    const normalized = normalizeMeetingId(entry.meetingId);
    if (seenDetailIds.has(normalized)) continue;
    seenDetailIds.add(normalized);
    orderedDetails.push(entry);
    if (orderedDetails.length >= MAX_CACHED_DETAILS) break;
  }
  const details: Record<string, CachedMeetingDetail> = {};
  for (const entry of orderedDetails) {
    details[entry.meetingId] = sanitizeDetail(entry);
  }
  return {
    v: CACHE_VERSION,
    serverUrl: input.serverUrl,
    orgSlug: input.orgSlug,
    userId: input.userId,
    savedAt: input.savedAt,
    meetings: input.meetings.slice(0, MAX_LIST_ITEMS).map(sanitizeListItem),
    details,
  };
}

function fitSnapshotChunks(snapshot: CachedMeetingsSnapshot): {
  chunks: string[];
  fitted: CachedMeetingsSnapshot;
} {
  let detailEntries = Object.values(snapshot.details).sort((a, b) => b.cachedAt - a.cachedAt);
  let listLimit = snapshot.meetings.length;

  while (true) {
    const boundedDetails: Record<string, CachedMeetingDetail> = {};
    for (const d of detailEntries) {
      boundedDetails[d.meetingId] = d;
    }
    const boundedMeetings = snapshot.meetings.slice(0, listLimit);
    const bodyJson = JSON.stringify({
      meetings: boundedMeetings,
      details: boundedDetails,
    });
    const chunks = splitUtf8Chunks(bodyJson, MAX_CHUNK_BYTES);
    if (chunks.length <= MAX_CHUNKS) {
      return {
        chunks,
        fitted: {
          ...snapshot,
          meetings: boundedMeetings,
          details: boundedDetails,
        },
      };
    }
    if (detailEntries.length > 1) {
      detailEntries = detailEntries.slice(0, Math.max(1, Math.floor(detailEntries.length / 2)));
      continue;
    }
    if (listLimit > 0) {
      listLimit = Math.floor(listLimit / 2);
      continue;
    }
    if (detailEntries.length === 1) {
      detailEntries = [];
      continue;
    }
    const emptyFitted: CachedMeetingsSnapshot = {
      ...snapshot,
      meetings: [],
      details: {},
    };
    return {
      chunks: splitUtf8Chunks(JSON.stringify({ meetings: [], details: {} }), MAX_CHUNK_BYTES),
      fitted: emptyFitted,
    };
  }
}

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

export function evictMeetingFromSnapshot(
  snapshot: CachedMeetingsSnapshot | null,
  meetingId: string,
): CachedMeetingsSnapshot | null {
  if (!snapshot) return snapshot;
  const target = normalizeMeetingId(meetingId);
  const detailKeysToRemove = Object.entries(snapshot.details)
    .filter(([key, detail]) => normalizeMeetingId(key) === target || normalizeMeetingId(detail.meetingId) === target)
    .map(([key]) => key);
  const nextMeetings = snapshot.meetings.filter((m) => normalizeMeetingId(m.id) !== target);
  if (detailKeysToRemove.length === 0 && nextMeetings.length === snapshot.meetings.length) {
    return snapshot;
  }
  const nextDetails = { ...snapshot.details };
  for (const key of detailKeysToRemove) {
    delete nextDetails[key];
  }
  return {
    ...snapshot,
    meetings: nextMeetings,
    details: nextDetails,
  };
}

export function createMeetingsCache(store: KeyValue, options: { now?: () => number } = {}): MeetingsCache {
  const now = options.now ?? Date.now;
  let clearEpoch = 0;
  let highestGen = 0;
  const knownChunksByGen = new Map<number, number>();
  let lock = Promise.resolve();

  function trackKnownGen(gen: number, chunks: number): void {
    const prev = knownChunksByGen.get(gen) ?? 0;
    if (chunks > prev) knownChunksByGen.set(gen, chunks);
  }

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lock.then(fn, fn);
    lock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  function isWriteStale(options?: CacheWriteOptions): boolean {
    if (options?.expectedEpoch !== undefined && options.expectedEpoch !== clearEpoch) return true;
    if (options?.signal?.aborted) return true;
    if (options?.isSessionStillActive && !options.isSessionStillActive()) return true;
    return false;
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

  async function readCleanup(): Promise<PendingCleanupEntry[]> {
    const raw = await store.get(CLEANUP_KEY);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return isCleanupList(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async function removeChunks(gen: number, count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      await store.remove(chunkKey(gen, i));
    }
    knownChunksByGen.delete(gen);
  }

  async function flushPendingCleanups(entries: PendingCleanupEntry[], activeGen?: number): Promise<void> {
    if (entries.length === 0) return;
    for (const entry of entries) {
      if (activeGen !== undefined && entry.gen === activeGen) continue;
      await removeChunks(entry.gen, entry.chunks);
    }
    await store.remove(CLEANUP_KEY);
  }

  async function loadUnlocked(
    serverUrl: string,
    orgSlug: string,
    userId: string | null,
  ): Promise<CachedMeetingsSnapshot | null> {
    if (!userId) return null;
    const meta = await readMeta();
    if (meta) trackKnownGen(meta.gen, meta.chunks);
    if (!meta || meta.serverUrl !== serverUrl || meta.orgSlug !== orgSlug || meta.userId !== userId) {
      return null;
    }
    const parts: string[] = [];
    for (let i = 0; i < meta.chunks; i++) {
      const part = await store.get(chunkKey(meta.gen, i));
      if (part === null) return null;
      parts.push(part);
    }
    try {
      const parsed: unknown = JSON.parse(parts.join(''));
      if (!isCachedSnapshotBody(parsed)) return null;
      return {
        v: CACHE_VERSION,
        serverUrl: meta.serverUrl,
        orgSlug: meta.orgSlug,
        userId: meta.userId,
        savedAt: meta.savedAt,
        meetings: parsed.meetings,
        details: parsed.details,
      };
    } catch {
      return null;
    }
  }

  async function saveUnlocked(
    snapshot: Omit<CachedMeetingsSnapshot, 'v'>,
    options?: CacheWriteOptions,
  ): Promise<CachedMeetingsSnapshot | null> {
    if (!snapshot.userId || isWriteStale(options)) return null;

    const previous = await readMeta();
    const staged = await readStage();
    const pendingCleanup = await readCleanup();
    if (previous) trackKnownGen(previous.gen, previous.chunks);
    if (staged) trackKnownGen(staged.gen, staged.chunks);
    for (const entry of pendingCleanup) trackKnownGen(entry.gen, entry.chunks);
    const maxCleanupGen = pendingCleanup.reduce((acc, e) => Math.max(acc, e.gen), 0);
    const nextGen = (Math.max(highestGen, previous?.gen ?? 0, staged?.gen ?? 0, maxCleanupGen) % 1_000_000) + 1;
    highestGen = nextGen;

    const sanitized = sanitizeSnapshot(snapshot, now());
    const { chunks, fitted } = fitSnapshotChunks(sanitized);

    if (staged && staged.gen !== previous?.gen) {
      await removeChunks(staged.gen, staged.chunks);
    }

    if (isWriteStale(options)) {
      await store.remove(STAGE_KEY);
      return null;
    }

    const nextStage: CacheStage = { v: CACHE_VERSION, gen: nextGen, chunks: chunks.length };
    trackKnownGen(nextGen, chunks.length);
    await store.set(STAGE_KEY, JSON.stringify(nextStage));

    for (let i = 0; i < chunks.length; i++) {
      await store.set(chunkKey(nextGen, i), chunks[i] ?? '');
    }

    if (isWriteStale(options)) {
      await removeChunks(nextGen, chunks.length);
      await store.remove(STAGE_KEY);
      return null;
    }

    const previousToClean =
      previous !== null && previous.gen !== nextGen && !pendingCleanup.some((e) => e.gen === previous.gen)
        ? { gen: previous.gen, chunks: previous.chunks }
        : null;
    const toClean = previousToClean ? [...pendingCleanup, previousToClean] : [...pendingCleanup];
    if (previousToClean !== null) {
      await store.set(CLEANUP_KEY, JSON.stringify(toClean));
    }

    if (isWriteStale(options)) {
      if (previousToClean !== null) {
        try {
          if (pendingCleanup.length > 0) {
            await store.set(CLEANUP_KEY, JSON.stringify(pendingCleanup));
          } else {
            await store.remove(CLEANUP_KEY);
          }
        } catch {
          // Best-effort rollback of CLEANUP_KEY; live META_KEY was not overwritten.
        }
      }
      await removeChunks(nextGen, chunks.length);
      await store.remove(STAGE_KEY);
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
    try {
      await store.remove(STAGE_KEY);
    } catch {
      // Best-effort post-commit cleanup; META_KEY is already committed.
    }
    try {
      await flushPendingCleanups(toClean, nextGen);
    } catch {
      // Best-effort post-commit cleanup; CLEANUP_KEY remains for later retry.
    }

    return fitted;
  }

  async function clearStoredUnlocked(scope?: {
    serverUrl: string;
    orgSlug: string;
    userId?: string | null;
  }): Promise<void> {
    const isFullClear = !scope;
    let meta: CacheMeta | null = null;
    let staged: CacheStage | null = null;
    let pendingCleanup: PendingCleanupEntry[] = [];

    if (isFullClear) {
      try {
        meta = await readMeta();
      } catch {
        meta = null;
      }
      try {
        staged = await readStage();
      } catch {
        staged = null;
      }
      try {
        pendingCleanup = await readCleanup();
      } catch {
        pendingCleanup = [];
      }
    } else {
      meta = await readMeta();
      staged = await readStage();
      pendingCleanup = await readCleanup();
    }

    const metaMatchesScope =
      !scope ||
      !meta ||
      (meta.serverUrl === scope.serverUrl &&
        meta.orgSlug === scope.orgSlug &&
        (!scope.userId || meta.userId === scope.userId));

    const toClean: PendingCleanupEntry[] = [...pendingCleanup];
    if (metaMatchesScope && meta && !toClean.some((e) => e.gen === meta.gen)) {
      toClean.push({ gen: meta.gen, chunks: meta.chunks });
    }
    if (staged && (!meta || metaMatchesScope || staged.gen !== meta.gen) && !toClean.some((e) => e.gen === staged.gen)) {
      toClean.push({ gen: staged.gen, chunks: staged.chunks });
    }

    if (isFullClear) {
      for (const [gen, chunks] of knownChunksByGen.entries()) {
        if (!toClean.some((e) => e.gen === gen)) {
          toClean.push({ gen, chunks });
        }
      }
      let persistedCleanup = false;
      if (toClean.length > 0) {
        try {
          await store.set(CLEANUP_KEY, JSON.stringify(toClean));
          persistedCleanup = true;
        } catch {
          // Proceed fail-closed to remove metadata keys even when cleanup persistence fails.
        }
      }
      let firstError: unknown = null;
      const rememberError = (err: unknown) => {
        if (firstError === null) firstError = err;
      };
      try {
        await store.remove(META_KEY);
      } catch (err) {
        rememberError(err);
      }
      let allChunksRemoved = true;
      for (const entry of toClean) {
        highestGen = Math.max(highestGen, entry.gen);
        let entryRemoved = true;
        for (let i = 0; i < entry.chunks; i++) {
          try {
            await store.remove(chunkKey(entry.gen, i));
          } catch (err) {
            entryRemoved = false;
            allChunksRemoved = false;
            rememberError(err);
          }
        }
        if (entryRemoved) knownChunksByGen.delete(entry.gen);
      }
      try {
        await store.remove(STAGE_KEY);
      } catch (err) {
        rememberError(err);
      }
      if (allChunksRemoved || (!persistedCleanup && pendingCleanup.length === 0)) {
        try {
          await store.remove(CLEANUP_KEY);
        } catch (err) {
          rememberError(err);
        }
      }
      if (firstError !== null) throw firstError;
      return;
    }

    if (toClean.length > 0) {
      await store.set(CLEANUP_KEY, JSON.stringify(toClean));
    }
    if (metaMatchesScope) {
      await store.remove(META_KEY);
    }
    const keepGen = !metaMatchesScope && meta ? meta.gen : undefined;
    for (const entry of toClean) {
      highestGen = Math.max(highestGen, entry.gen);
      if (keepGen !== undefined && entry.gen === keepGen) continue;
      await removeChunks(entry.gen, entry.chunks);
    }
    await store.remove(CLEANUP_KEY);
    await store.remove(STAGE_KEY);
  }

  return {
    epoch() {
      return clearEpoch;
    },

    load(serverUrl, orgSlug, userId) {
      if (!userId) return Promise.resolve(null);
      // A sign-out or clear() called while this load waits or runs wins: nothing read before it is returned, and the pruned copy is not written back over it (#9994).
      const expectedEpoch = clearEpoch;
      return serialize(async () => {
        if (clearEpoch !== expectedEpoch) return null;
        const snapshot = await loadUnlocked(serverUrl, orgSlug, userId);
        if (clearEpoch !== expectedEpoch || !snapshot) return null;
        const details = withinMaxAge(snapshot.details, now());
        if (Object.keys(details).length === Object.keys(snapshot.details).length) return snapshot;
        // Too old to show: not returned, and rewritten without them so they do not stay in the keystore. The time of the last list refresh is kept as it was.
        const pruned = { ...snapshot, details };
        try {
          const saved = await saveUnlocked(
            { serverUrl: snapshot.serverUrl, orgSlug: snapshot.orgSlug, userId: snapshot.userId, savedAt: snapshot.savedAt, meetings: snapshot.meetings, details },
            { expectedEpoch },
          );
          if (clearEpoch !== expectedEpoch) return null;
          return saved ?? pruned;
        } catch {
          return clearEpoch !== expectedEpoch ? null : pruned;
        }
      });
    },

    upsertList(params) {
      if (!params.userId || isWriteStale(params)) return Promise.resolve(null);
      const userId = params.userId;
      return serialize(async () => {
        if (isWriteStale(params)) return null;
        const existing = await loadUnlocked(params.serverUrl, params.orgSlug, userId);
        return saveUnlocked(
          {
            serverUrl: params.serverUrl,
            orgSlug: params.orgSlug,
            userId,
            savedAt: params.savedAt,
            meetings: params.items,
            details: afterListRefresh(existing?.details ?? {}, params.items),
          },
          params,
        );
      });
    },

    upsertDetail(params) {
      if (!params.userId || isWriteStale(params)) return Promise.resolve(null);
      const userId = params.userId;
      return serialize(async () => {
        if (isWriteStale(params)) return null;
        const existing = await loadUnlocked(params.serverUrl, params.orgSlug, userId);
        const prevList = existing?.meetings ?? [];
        const targetId = normalizeMeetingId(params.meeting.id);
        const matched = prevList.find((m) => normalizeMeetingId(m.id) === targetId);
        const summaryItem = toListItemFromDetail(params.meeting, matched);
        let replaced = false;
        const updatedList = matched
          ? prevList.flatMap((m) => {
              if (normalizeMeetingId(m.id) !== targetId) return [m];
              if (replaced) return [];
              replaced = true;
              return [summaryItem];
            })
          : [summaryItem, ...prevList].slice(0, MAX_LIST_ITEMS);
        const nextDetails = omitDetailByMeetingId(existing?.details ?? {}, params.meeting.id);
        nextDetails[params.meeting.id] = {
          meetingId: params.meeting.id,
          cachedAt: params.savedAt,
          meeting: params.meeting,
          results: params.results,
        };

        return saveUnlocked(
          {
            serverUrl: params.serverUrl,
            orgSlug: params.orgSlug,
            userId,
            savedAt: params.savedAt,
            meetings: updatedList,
            details: nextDetails,
          },
          params,
        );
      });
    },

    markActionItemAccepted(params) {
      if (!params.userId || isWriteStale(params)) return Promise.resolve(null);
      const userId = params.userId;
      return serialize(async () => {
        if (isWriteStale(params)) return null;
        const existing = await loadUnlocked(params.serverUrl, params.orgSlug, userId);
        if (isWriteStale(params)) return null;
        const found = existing ? findBestDetailEntry(existing.details, params.meetingId) : null;
        if (!existing || !found?.detail.results) return existing;
        const targetItemId = normalizeMeetingId(params.itemId);
        let matchedItem = false;
        const nextItems = found.detail.results.items.map((item) => {
          if (normalizeMeetingId(item.id) !== targetItemId) return item;
          matchedItem = true;
          return {
            ...item,
            status: 'accepted' as const,
            taskId: params.taskId,
            clean: false,
          };
        });
        if (!matchedItem) return existing;
        const nextDetails = omitDetailByMeetingId(existing.details, params.meetingId);
        nextDetails[found.key] = {
          ...found.detail,
          results: {
            ...found.detail.results,
            items: nextItems,
          },
        };
        return saveUnlocked(
          {
            serverUrl: existing.serverUrl,
            orgSlug: existing.orgSlug,
            userId: existing.userId,
            savedAt: params.savedAt,
            meetings: existing.meetings,
            details: nextDetails,
          },
          params,
        );
      });
    },

    renameMeeting(params) {
      if (!params.userId || isWriteStale(params)) return Promise.resolve(null);
      const userId = params.userId;
      return serialize(async () => {
        if (isWriteStale(params)) return null;
        const existing = await loadUnlocked(params.serverUrl, params.orgSlug, userId);
        if (isWriteStale(params)) return null;
        if (!existing) return null;
        const targetId = normalizeMeetingId(params.meetingId);
        const nextTitle = truncateText(params.title, 200);
        let matchedList = false;
        const nextMeetings = existing.meetings.map((m) => {
          if (normalizeMeetingId(m.id) !== targetId) return m;
          matchedList = true;
          return { ...m, title: nextTitle };
        });
        const found = findBestDetailEntry(existing.details, params.meetingId);
        if (!matchedList && !found) return existing;
        const nextDetails = found
          ? {
              ...omitDetailByMeetingId(existing.details, params.meetingId),
              [found.key]: {
                ...found.detail,
                meeting: { ...found.detail.meeting, title: nextTitle },
              },
            }
          : existing.details;
        return saveUnlocked(
          {
            serverUrl: existing.serverUrl,
            orgSlug: existing.orgSlug,
            userId: existing.userId,
            savedAt: params.savedAt,
            meetings: nextMeetings,
            details: nextDetails,
          },
          params,
        );
      });
    },

    evictMeeting(params) {
      if (!params.userId || isWriteStale(params)) return Promise.resolve();
      const userId = params.userId;
      return serialize(async () => {
        if (isWriteStale(params)) return;
        const existing = await loadUnlocked(params.serverUrl, params.orgSlug, userId);
        const next = evictMeetingFromSnapshot(existing, params.meetingId);
        if (!next || next === existing) return;
        await saveUnlocked(
          {
            serverUrl: next.serverUrl,
            orgSlug: next.orgSlug,
            userId: next.userId,
            savedAt: next.savedAt,
            meetings: next.meetings,
            details: next.details,
          },
          params,
        );
      });
    },

    clearScope(params) {
      clearEpoch += 1;
      return serialize(() => clearStoredUnlocked(params));
    },

    clear() {
      clearEpoch += 1;
      return serialize(() => clearStoredUnlocked());
    },
  };
}
