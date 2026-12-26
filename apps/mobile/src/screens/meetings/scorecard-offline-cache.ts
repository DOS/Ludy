// SPDX-License-Identifier: AGPL-3.0-only
// Tenant-scoped persisted offline cache for Mobile Meetings 60-second Weekly Executive Summary
// snapshots and per-meeting Call Quality Scorecard manual overrides + private coaching notes
// (Initiative 4L-3, issue #13009).
// Strictly scoped by normalized (serverUrl, orgSlug, userId), chunked KeyValue storage
// (<= 1600 UTF-8 bytes/chunk, max 32 chunks), max 50 meetings, max 600-char coaching note,
// 7-day TTL + 5-min future clock-skew guard, generation/epoch-fenced, invalidated when
// transcriptSignature changes after redaction, and wiped immediately on sign-out / org or user switch.

import type { SessionState } from '../../auth/session.ts';
import type { KeyValue } from '../../auth/vault.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  isScorecardRubricId,
  sanitizeMultilineHermesText,
  SCORECARD_ALL_CRITERION_IDS,
  scrubExecutiveShareLine,
  scrubExecutiveShareText,
  truncateCodePointsSafe,
  type ScorecardManualOverride,
  type ScorecardRubricId,
  type WeeklyExecutiveSummary,
  type WeeklyExecutiveTopMeeting,
} from './sme-templates-scorecard-model.ts';

const META_KEY = 'ludy.meetings.scorecard.meta.v1';
const STAGE_KEY = 'ludy.meetings.scorecard.stage.v1';
const GEN_CHUNK_PREFIX = 'ludy.meetings.scorecard.v1.';

const CACHE_VERSION = 1;
export const SCORECARD_CACHE_MAX_CHUNK_BYTES = 1600;
export const SCORECARD_CACHE_MAX_CHUNKS = 32;
export const SCORECARD_CACHE_MAX_MEETINGS = 50;
export const SCORECARD_CACHE_MAX_NOTE_LEN = 600;
export const SCORECARD_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SCORECARD_CACHE_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

const MAX_SIGNATURE_LEN = 160;
const MAX_OVERRIDE_KEYS = Math.max(16, SCORECARD_ALL_CRITERION_IDS.length);
const MAX_SHARE_TEXT_LEN = 1200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CachedWeeklyExecutiveSnapshot {
  readonly days: 7 | 14 | 30;
  readonly isPartial: boolean;
  readonly meetingsCount: number;
  readonly publishedDecisionsCount: number;
  readonly openItemsCount: number;
  readonly overdueItemsCount: number;
  readonly unassignedItemsCount: number;
  readonly assignedItemsCount: number;
  readonly topMeeting: WeeklyExecutiveTopMeeting | null;
  readonly highlightLines: readonly string[];
  readonly shareText: string;
  readonly savedAt: number;
}

export interface CachedMeetingScorecardEntry {
  readonly meetingId: string;
  readonly rubricId: ScorecardRubricId | null;
  readonly transcriptSignature: string;
  readonly overrides: Readonly<Record<string, ScorecardManualOverride>>;
  readonly coachingNote: string;
  readonly updatedAt: number;
}

export interface CachedScorecardOfflineSnapshot {
  readonly v: 1;
  readonly serverUrl: string;
  readonly orgSlug: string;
  readonly userId: string;
  readonly savedAt: number;
  readonly weeklySummary: CachedWeeklyExecutiveSnapshot | null;
  readonly meetings: Readonly<Record<string, CachedMeetingScorecardEntry>>;
}

export interface ScorecardCacheWriteOptions {
  expectedEpoch?: number;
  signal?: AbortSignal;
  isSessionStillActive?: () => boolean;
}

export interface SaveWeeklySummaryInput extends ScorecardCacheWriteOptions {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  savedAt: number;
  summary: WeeklyExecutiveSummary;
}

export interface SaveMeetingScorecardInput extends ScorecardCacheWriteOptions {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  meetingId: string;
  transcriptSignature: string;
  rubricId: ScorecardRubricId | null;
  overrides: Readonly<Record<string, ScorecardManualOverride>>;
  coachingNote: string;
  savedAt: number;
}

export interface LoadMeetingScorecardInput {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  meetingId: string;
  transcriptSignature: string;
  allowUnloadedTranscript?: boolean;
  now?: number;
}

export interface ScorecardOfflineCache {
  epoch(): number;
  load(
    serverUrl: string,
    orgSlug: string,
    userId: string | null,
    options?: { now?: number },
  ): Promise<CachedScorecardOfflineSnapshot | null>;
  loadWeeklySummary(
    serverUrl: string,
    orgSlug: string,
    userId: string | null,
    options?: { now?: number },
  ): Promise<CachedWeeklyExecutiveSnapshot | null>;
  saveWeeklySummary(
    params: SaveWeeklySummaryInput,
  ): Promise<CachedWeeklyExecutiveSnapshot | null>;
  clearWeeklySummary(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      now?: number;
    } & ScorecardCacheWriteOptions,
  ): Promise<void>;
  loadMeetingScorecard(
    params: LoadMeetingScorecardInput,
  ): Promise<CachedMeetingScorecardEntry | null>;
  saveMeetingScorecard(
    params: SaveMeetingScorecardInput,
  ): Promise<CachedMeetingScorecardEntry | null>;
  evictMeeting(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      meetingId: string;
      now?: number;
    } & ScorecardCacheWriteOptions,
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

export function normalizeScorecardScopeServerUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  try {
    const parsed = new URL(trimmed);
    const origin = parsed.origin.toLowerCase();
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return pathname && pathname !== '/' ? `${origin}${pathname}` : origin;
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

export function normalizeScorecardScopeSlug(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

export function normalizeScorecardScopeUserId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

function normalizeUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function normalizeSignature(raw: unknown): string {
  const clean = sanitizeHermesDisplayLine(raw);
  return truncateCodePointsSafe(clean, MAX_SIGNATURE_LEN);
}

function isTimestampExpired(savedAt: number, nowMs: number): boolean {
  if (!Number.isFinite(savedAt) || !Number.isFinite(nowMs)) return true;
  if (savedAt > nowMs + SCORECARD_CACHE_MAX_FUTURE_SKEW_MS) return true;
  return nowMs - savedAt >= SCORECARD_CACHE_TTL_MS;
}

function clampNonNegInt(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return 0;
  const floored = Math.floor(raw);
  return floored === 0 ? 0 : floored;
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
    raw.chunks <= SCORECARD_CACHE_MAX_CHUNKS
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
      raw.prevChunks <= SCORECARD_CACHE_MAX_CHUNKS);
  return (
    raw.v === CACHE_VERSION &&
    typeof raw.gen === 'number' &&
    Number.isInteger(raw.gen) &&
    raw.gen >= 1 &&
    typeof raw.chunks === 'number' &&
    Number.isInteger(raw.chunks) &&
    raw.chunks >= 1 &&
    raw.chunks <= SCORECARD_CACHE_MAX_CHUNKS &&
    prevValid
  );
}

function sanitizeCoachingNote(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const cleaned = sanitizeMultilineHermesText(raw).trim();
  return truncateCodePointsSafe(cleaned, SCORECARD_CACHE_MAX_NOTE_LEN).trim();
}

function sanitizeOverrides(raw: unknown): Record<string, ScorecardManualOverride> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, ScorecardManualOverride> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= MAX_OVERRIDE_KEYS) break;
    const cleanKey = sanitizeHermesDisplayLine(key);
    if (
      !cleanKey ||
      cleanKey.length > 48 ||
      cleanKey === '__proto__' ||
      cleanKey === 'constructor' ||
      cleanKey === 'prototype'
    ) {
      continue;
    }
    if (value === 'pass' || value === 'needs_work') {
      out[cleanKey] = value;
      count += 1;
    }
  }
  return out;
}

function sanitizeWeeklySummary(raw: unknown, fallbackSavedAt?: number): CachedWeeklyExecutiveSnapshot | null {
  if (!isPlainObject(raw)) return null;
  const days: 7 | 14 | 30 = raw.days === 14 ? 14 : raw.days === 30 ? 30 : 7;
  const savedAt =
    typeof raw.savedAt === 'number' && Number.isFinite(raw.savedAt)
      ? raw.savedAt
      : typeof fallbackSavedAt === 'number' && Number.isFinite(fallbackSavedAt)
        ? fallbackSavedAt
        : null;
  if (savedAt === null) return null;

  let topMeeting: WeeklyExecutiveTopMeeting | null = null;
  if (isPlainObject(raw.topMeeting)) {
    const meetingId = normalizeUuid(raw.topMeeting.meetingId);
    const title = scrubExecutiveShareLine(raw.topMeeting.title, 120);
    if (meetingId && title) {
      topMeeting = {
        meetingId,
        title,
        dateIso: sanitizeHermesDisplayLine(raw.topMeeting.dateIso).slice(0, 48),
        decisionCount: clampNonNegInt(raw.topMeeting.decisionCount),
        openItemCount: clampNonNegInt(raw.topMeeting.openItemCount),
        overdueItemCount: clampNonNegInt(raw.topMeeting.overdueItemCount),
      };
    }
  }

  const highlightLines: string[] = [];
  if (Array.isArray(raw.highlightLines)) {
    for (const line of raw.highlightLines) {
      if (highlightLines.length >= 3) break;
      const scrubbed = scrubExecutiveShareLine(line, 180);
      if (scrubbed) highlightLines.push(scrubbed);
    }
  }

  const shareText = truncateCodePointsSafe(
    scrubExecutiveShareText(raw.shareText),
    MAX_SHARE_TEXT_LEN,
  );
  const isPartial = raw.isPartial === true;
  const meetingsCount = clampNonNegInt(raw.meetingsCount);
  const publishedDecisionsCount = clampNonNegInt(raw.publishedDecisionsCount);
  const openItemsCount = clampNonNegInt(raw.openItemsCount);
  const overdueItemsCount = Math.min(openItemsCount, clampNonNegInt(raw.overdueItemsCount));
  const unassignedItemsCount = Math.min(openItemsCount, clampNonNegInt(raw.unassignedItemsCount));
  const assignedItemsCount = Math.max(0, openItemsCount - unassignedItemsCount);

  if (meetingsCount === 0 && !shareText) return null;

  return {
    days,
    isPartial,
    meetingsCount,
    publishedDecisionsCount,
    openItemsCount,
    overdueItemsCount,
    unassignedItemsCount,
    assignedItemsCount,
    topMeeting,
    highlightLines,
    shareText,
    savedAt,
  };
}

function sanitizeMeetingEntry(raw: unknown): CachedMeetingScorecardEntry | null {
  if (!isPlainObject(raw)) return null;
  const meetingId = normalizeUuid(raw.meetingId);
  if (!meetingId) return null;
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : null;
  if (updatedAt === null) return null;
  const rubricId = isScorecardRubricId(raw.rubricId) ? raw.rubricId : null;
  const transcriptSignature = normalizeSignature(raw.transcriptSignature);
  const overrides = sanitizeOverrides(raw.overrides);
  const coachingNote = sanitizeCoachingNote(raw.coachingNote);

  if (rubricId === null && Object.keys(overrides).length === 0 && coachingNote.length === 0) {
    return null;
  }

  return {
    meetingId,
    rubricId,
    transcriptSignature,
    overrides,
    coachingNote,
    updatedAt,
  };
}

function boundMeetings(
  meetings: Readonly<Record<string, CachedMeetingScorecardEntry>>,
  maxMeetings = SCORECARD_CACHE_MAX_MEETINGS,
): Record<string, CachedMeetingScorecardEntry> {
  const ordered = Object.values(meetings)
    .sort((a, b) => b.updatedAt - a.updatedAt || a.meetingId.localeCompare(b.meetingId))
    .slice(0, maxMeetings);
  const bounded: Record<string, CachedMeetingScorecardEntry> = {};
  for (const entry of ordered) {
    bounded[entry.meetingId] = entry;
  }
  return bounded;
}

function sanitizeSnapshot(
  input: Omit<CachedScorecardOfflineSnapshot, 'v'>,
): CachedScorecardOfflineSnapshot {
  const rawMeetings: Record<string, CachedMeetingScorecardEntry> = {};
  for (const entry of Object.values(input.meetings)) {
    const clean = sanitizeMeetingEntry(entry);
    if (clean) rawMeetings[clean.meetingId] = clean;
  }
  const boundedMeetings = boundMeetings(rawMeetings);
  const cleanWeekly = input.weeklySummary ? sanitizeWeeklySummary(input.weeklySummary) : null;
  const savedAt = Number.isFinite(input.savedAt) ? input.savedAt : Date.now();
  return {
    v: CACHE_VERSION,
    serverUrl: normalizeScorecardScopeServerUrl(input.serverUrl),
    orgSlug: normalizeScorecardScopeSlug(input.orgSlug),
    userId: normalizeScorecardScopeUserId(input.userId),
    savedAt,
    weeklySummary: cleanWeekly,
    meetings: boundedMeetings,
  };
}

function parseSnapshotBody(raw: unknown): CachedScorecardOfflineSnapshot | null {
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
  const meetings: Record<string, CachedMeetingScorecardEntry> = {};
  for (const entry of Object.values(raw.meetings)) {
    const clean = sanitizeMeetingEntry(entry);
    if (clean) meetings[clean.meetingId] = clean;
  }
  return sanitizeSnapshot({
    serverUrl: raw.serverUrl,
    orgSlug: raw.orgSlug,
    userId: raw.userId,
    savedAt: raw.savedAt,
    weeklySummary: sanitizeWeeklySummary(raw.weeklySummary),
    meetings,
  });
}

function fitChunksBudget(snapshot: CachedScorecardOfflineSnapshot): {
  fitted: CachedScorecardOfflineSnapshot;
  chunks: string[];
} | null {
  let candidate: CachedScorecardOfflineSnapshot = snapshot;
  let chunks = splitUtf8Chunks(JSON.stringify(candidate), SCORECARD_CACHE_MAX_CHUNK_BYTES);
  if (chunks.length <= SCORECARD_CACHE_MAX_CHUNKS) {
    return { fitted: candidate, chunks };
  }

  let attempts = 0;
  while (chunks.length > SCORECARD_CACHE_MAX_CHUNKS && attempts < 12) {
    const meetingCount = Object.keys(candidate.meetings).length;
    if (meetingCount <= 1) break;
    const nextMax = Math.max(1, Math.floor(meetingCount * 0.7));
    candidate = {
      ...candidate,
      meetings: boundMeetings(candidate.meetings, nextMax),
    };
    chunks = splitUtf8Chunks(JSON.stringify(candidate), SCORECARD_CACHE_MAX_CHUNK_BYTES);
    attempts += 1;
  }

  return chunks.length <= SCORECARD_CACHE_MAX_CHUNKS ? { fitted: candidate, chunks } : null;
}

export function createScorecardOfflineCache(store: KeyValue): ScorecardOfflineCache {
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
    const bounded = Math.min(Math.max(0, count), SCORECARD_CACHE_MAX_CHUNKS);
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
      gens.set(highestGen, SCORECARD_CACHE_MAX_CHUNKS);
    }

    await Promise.allSettled([
      store.remove(META_KEY),
      store.remove(STAGE_KEY),
      ...[...gens.entries()].map(([gen, count]) => removeChunks(gen, count)),
    ]);
  }

  function isWriteFencedOut(options: ScorecardCacheWriteOptions): boolean {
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
  ): Promise<CachedScorecardOfflineSnapshot | null> {
    const cleanServer = normalizeScorecardScopeServerUrl(serverUrl);
    const cleanOrg = normalizeScorecardScopeSlug(orgSlug);
    const cleanUser = normalizeScorecardScopeUserId(userId);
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

      const freshWeekly =
        snapshot.weeklySummary && !isTimestampExpired(snapshot.weeklySummary.savedAt, nowMs)
          ? snapshot.weeklySummary
          : null;
      const freshMeetings: Record<string, CachedMeetingScorecardEntry> = {};
      for (const [mId, entry] of Object.entries(snapshot.meetings)) {
        if (isTimestampExpired(entry.updatedAt, nowMs)) continue;
        freshMeetings[mId] = entry;
      }

      if (!freshWeekly && Object.keys(freshMeetings).length === 0) {
        await clearUnlocked();
        return null;
      }

      return {
        ...snapshot,
        weeklySummary: freshWeekly,
        meetings: freshMeetings,
      };
    } catch {
      return null;
    }
  }

  async function saveUnlocked(
    snapshot: Omit<CachedScorecardOfflineSnapshot, 'v'>,
    options: ScorecardCacheWriteOptions,
  ): Promise<CachedScorecardOfflineSnapshot | null> {
    if (isWriteFencedOut(options)) return null;

    const previous = await readMeta();
    const staged = await readStage();
    const nextGen =
      Math.max(highestGen, previous?.gen ?? 0, staged?.gen ?? 0, staged?.prevGen ?? 0) + 1;
    highestGen = nextGen;

    const sanitized = sanitizeSnapshot(snapshot);
    if (!sanitized.serverUrl || !sanitized.orgSlug || !sanitized.userId) {
      return null;
    }
    if (!sanitized.weeklySummary && Object.keys(sanitized.meetings).length === 0) {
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

    loadWeeklySummary(serverUrl, orgSlug, userId, options) {
      if (!isNonEmptyString(serverUrl) || !isNonEmptyString(orgSlug) || !isNonEmptyString(userId)) {
        return Promise.resolve(null);
      }
      const nowMs =
        typeof options?.now === 'number' && Number.isFinite(options.now)
          ? options.now
          : Date.now();
      return serialize(async () => {
        const snap = await loadUnlocked(serverUrl, orgSlug, userId, nowMs);
        return snap?.weeklySummary ?? null;
      });
    },

    saveWeeklySummary(params) {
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
        const cleanSummary = sanitizeWeeklySummary(
          { ...params.summary, savedAt: params.savedAt },
          params.savedAt,
        );
        if (!cleanSummary) return null;

        const existing = await loadUnlocked(
          params.serverUrl,
          params.orgSlug,
          userId,
          params.savedAt,
        );
        const saved = await saveUnlocked(
          {
            serverUrl: params.serverUrl,
            orgSlug: params.orgSlug,
            userId,
            savedAt: params.savedAt,
            weeklySummary: cleanSummary,
            meetings: existing?.meetings ?? {},
          },
          params,
        );
        return saved?.weeklySummary ?? null;
      });
    },

    clearWeeklySummary(params) {
      if (
        !isNonEmptyString(params.serverUrl) ||
        !isNonEmptyString(params.orgSlug) ||
        !isNonEmptyString(params.userId)
      ) {
        return Promise.resolve();
      }
      if (isWriteFencedOut(params)) return Promise.resolve();
      const userId = params.userId;
      const nowMs =
        typeof params.now === 'number' && Number.isFinite(params.now) ? params.now : Date.now();

      return serialize(async () => {
        if (isWriteFencedOut(params)) return;
        const existing = await loadUnlocked(params.serverUrl, params.orgSlug, userId, nowMs);
        if (!existing || existing.weeklySummary === null) return;
        await saveUnlocked(
          {
            serverUrl: existing.serverUrl,
            orgSlug: existing.orgSlug,
            userId: existing.userId,
            savedAt: existing.savedAt,
            weeklySummary: null,
            meetings: existing.meetings,
          },
          params,
        );
      });
    },

    loadMeetingScorecard(params) {
      const meetingId = normalizeUuid(params.meetingId);
      if (
        !meetingId ||
        !isNonEmptyString(params.serverUrl) ||
        !isNonEmptyString(params.orgSlug) ||
        !isNonEmptyString(params.userId)
      ) {
        return Promise.resolve(null);
      }
      const userId = params.userId;
      const expectedSig = normalizeSignature(params.transcriptSignature);
      const nowMs =
        typeof params.now === 'number' && Number.isFinite(params.now) ? params.now : Date.now();

      return serialize(async () => {
        // Operations are already serialized: never short-circuit on an unrelated earlier
        // `evictMeeting` epoch bump (if this scope or meeting was cleared/evicted, `loadUnlocked`
        // naturally sees the updated state). Capture `opEpoch` inside the serialized turn so any
        // concurrent clear/evict arriving while an internal restamp/redaction write awaits KV
        // still fences out that write.
        const opEpoch = clearEpoch;
        const existing = await loadUnlocked(params.serverUrl, params.orgSlug, userId, nowMs);
        if (!existing) return null;
        const entry = existing.meetings[meetingId];
        if (!entry) return null;

        // Transcript not yet loaded online or unavailable offline ('none'): never evict
        // previously persisted overrides/notes; return them when unloaded/no-transcript read is allowed.
        if (expectedSig === '' || expectedSig === 'none') {
          return params.allowUnloadedTranscript === true ? entry : null;
        }

        // If the entry was created before a transcript existed ('none'), bind/restamp it to
        // this first real signature on disk so any subsequent transcript redaction (S1 -> S2)
        // reliably invalidates and evicts it even when the user never edited the entry online.
        if (entry.transcriptSignature === '' || entry.transcriptSignature === 'none') {
          const restamped: CachedMeetingScorecardEntry = {
            ...entry,
            transcriptSignature: expectedSig,
          };
          const nextMeetings = { ...existing.meetings, [meetingId]: restamped };
          await saveUnlocked(
            {
              serverUrl: existing.serverUrl,
              orgSlug: existing.orgSlug,
              userId: existing.userId,
              savedAt: existing.savedAt,
              weeklySummary: existing.weeklySummary,
              meetings: nextMeetings,
            },
            { expectedEpoch: opEpoch },
          );
          return restamped;
        }

        // Genuine redaction changes a non-'none' content signature to a different signature
        // and evicts the stale overrides/note immediately.
        if (entry.transcriptSignature !== expectedSig) {
          const nextMeetings = { ...existing.meetings };
          delete nextMeetings[meetingId];
          await saveUnlocked(
            {
              serverUrl: existing.serverUrl,
              orgSlug: existing.orgSlug,
              userId: existing.userId,
              savedAt: existing.savedAt,
              weeklySummary: existing.weeklySummary,
              meetings: nextMeetings,
            },
            { expectedEpoch: opEpoch },
          );
          return null;
        }
        return entry;
      });
    },

    saveMeetingScorecard(params) {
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
        const nextMeetings: Record<string, CachedMeetingScorecardEntry> = existing
          ? { ...existing.meetings }
          : {};

        const cleanEntry = sanitizeMeetingEntry({
          meetingId,
          rubricId: params.rubricId,
          transcriptSignature: params.transcriptSignature,
          overrides: params.overrides,
          coachingNote: params.coachingNote,
          updatedAt: params.savedAt,
        });

        if (!cleanEntry) {
          delete nextMeetings[meetingId];
        } else {
          nextMeetings[meetingId] = cleanEntry;
        }

        const saved = await saveUnlocked(
          {
            serverUrl: params.serverUrl,
            orgSlug: params.orgSlug,
            userId,
            savedAt: params.savedAt,
            weeklySummary: existing?.weeklySummary ?? null,
            meetings: nextMeetings,
          },
          params,
        );
        if (!saved) return null;
        return saved.meetings[meetingId] ?? null;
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
      // Advance epoch synchronously on eviction so any in-flight or unmount-flushed save
      // captured before eviction is immediately fenced out and can never resurrect the entry.
      // Do not fence the queued eviction itself against later epoch bumps so overlapping
      // `Promise.all([evictMeeting(A), evictMeeting(B)])` or concurrent `clearScope` calls
      // never drop an earlier eviction (operations are serialized, so running after a
      // clear is a safe no-op).
      clearEpoch += 1;
      const userId = params.userId;

      return serialize(async () => {
        if (params.signal?.aborted) return;
        if (params.isSessionStillActive && !params.isSessionStillActive()) return;
        const nowMs =
          typeof params.now === 'number' && Number.isFinite(params.now) ? params.now : Date.now();
        const existing = await loadUnlocked(params.serverUrl, params.orgSlug, userId, nowMs);
        if (!existing) return;
        const hasMeeting = Object.prototype.hasOwnProperty.call(existing.meetings, meetingId);
        // Always drop cached weeklySummary on meeting eviction (even when no scorecard entry
        // existed for that meeting), because weeklySummary highlight lines / topMeeting / shareText
        // can contain content from the deleted, redacted, or revoked meeting.
        if (!hasMeeting && existing.weeklySummary === null) return;
        const nextMeetings = { ...existing.meetings };
        delete nextMeetings[meetingId];
        await saveUnlocked(
          {
            serverUrl: existing.serverUrl,
            orgSlug: existing.orgSlug,
            userId: existing.userId,
            savedAt: existing.savedAt,
            weeklySummary: null,
            meetings: nextMeetings,
          },
          {
            signal: params.signal,
            isSessionStillActive: params.isSessionStillActive,
          },
        );
      });
    },

    clearScope(params) {
      clearEpoch += 1;
      return serialize(async () => {
        const cleanServer = normalizeScorecardScopeServerUrl(params.serverUrl);
        const cleanOrg = normalizeScorecardScopeSlug(params.orgSlug);
        const cleanUser =
          typeof params.userId === 'string' && params.userId.trim().length > 0
            ? normalizeScorecardScopeUserId(params.userId)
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

export interface ScorecardSessionLifecycleSource {
  state(): SessionState;
  boundUserId(): string | null;
  subscribe(listener: () => void): () => void;
}

/**
 * Registers a session lifecycle guard so signing out or switching server, org, or bound user
 * immediately wipes the persisted Weekly Summary + Call Scorecard offline cache.
 */
export function bindScorecardCacheSessionWipe(
  sessionSource: ScorecardSessionLifecycleSource,
  cache: Pick<ScorecardOfflineCache, 'clear'>,
): () => void {
  const initial = sessionSource.state();
  let prevServerUrl: string | null =
    initial.status === 'active' ? normalizeScorecardScopeServerUrl(initial.serverUrl) : null;
  let prevOrgSlug: string | null =
    initial.status === 'active' ? normalizeScorecardScopeSlug(initial.orgSlug) : null;
  let prevUserId: string | null =
    initial.status === 'active' ? normalizeScorecardScopeUserId(sessionSource.boundUserId()) || null : null;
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
      const nextServerUrl = normalizeScorecardScopeServerUrl(nextState.serverUrl);
      const nextOrgSlug = normalizeScorecardScopeSlug(nextState.orgSlug);
      const nextUserRaw = normalizeScorecardScopeUserId(sessionSource.boundUserId());
      const nextUserId = nextUserRaw || null;

      const serverChanged = prevServerUrl !== null && nextServerUrl !== prevServerUrl;
      const orgChanged =
        prevOrgSlug !== null && nextOrgSlug.length > 0 && nextOrgSlug !== prevOrgSlug;
      const userChanged =
        prevUserId !== null && nextUserId !== null && nextUserId !== prevUserId;

      if (serverChanged || orgChanged || userChanged) {
        triggerClear();
        prevServerUrl = nextServerUrl || null;
        prevOrgSlug = nextOrgSlug || null;
        prevUserId = nextUserId;
      } else {
        if (nextServerUrl) prevServerUrl = nextServerUrl;
        if (nextOrgSlug) prevOrgSlug = nextOrgSlug;
        if (nextUserId !== null) prevUserId = nextUserId;
      }
    }
    lastStatus = nextState.status;
  });
}

let registeredScorecardOfflineCache: ScorecardOfflineCache | null = null;

/** Registers the app-wide ScorecardOfflineCache singleton (wired by runtime.ts). */
export function registerScorecardOfflineCache(cache: ScorecardOfflineCache | null): void {
  registeredScorecardOfflineCache = cache;
}

/** Returns the registered ScorecardOfflineCache singleton, or null in isolated unit tests. */
export function getRegisteredScorecardOfflineCache(): ScorecardOfflineCache | null {
  return registeredScorecardOfflineCache;
}
