// SPDX-License-Identifier: AGPL-3.0-only
// Offline-tolerant encrypted cache for the mobile @Vy End-of-Day Wrap-Up card (Wave 35C Slice 3, Refs #10841).
// Strictly scoped by (serverUrl, orgId, userId, date), stored in Keychain-safe UTF-8 chunks (<= 1600 bytes)
// with atomic generation swapping, monotonic epoch guard, and complete wipe on org switch, sign-out, or privacy wipe.

import type { KeyValue } from '../../auth/vault.ts';

const META_KEY = 'ludy.teamwork.eod.meta.v1';
const STAGE_KEY = 'ludy.teamwork.eod.stage.v1';
const VERIFIED_ORG_KEY = 'ludy.teamwork.eod.org.v1';
const GEN_CHUNK_PREFIX = 'ludy.teamwork.eod.v1.';

const CACHE_VERSION = 1;
const MAX_CHUNKS = 24;
export const MAX_EOD_CACHE_CHUNK_BYTES = 1600;
export const MAX_CACHED_EOD_COMPLETED = 12;
export const MAX_CACHED_EOD_UNFINISHED = 15;
export const MAX_CACHED_EOD_TOP3 = 3;
const MAX_TITLE_LEN = 200;
const MAX_SUMMARY_LEN = 1200;
const MAX_REASON_LEN = 220;
const MAX_STANDUP_LEN = 2000;

export type CachedEodAiState = 'used' | 'off' | 'budget' | 'unavailable' | 'local';
export type CachedEodItemKind = 'todo' | 'task';

export interface CachedEodCompletedItem {
  id: string;
  kind: CachedEodItemKind;
  title: string;
  projectName: string | null;
}

export interface CachedEodUnfinishedItem {
  id: string;
  kind: CachedEodItemKind;
  title: string;
  priority: 1 | 2 | 3 | 4 | null;
  dueOn: string | null;
  overdue: boolean;
  revision: number | null;
  projectName: string | null;
  suggestedDueOn: string;
  reason: string;
}

export interface CachedEodTopPriority {
  id: string;
  kind: CachedEodItemKind;
  title: string;
  priority: 1 | 2 | 3 | 4 | null;
  dueOn: string | null;
  reason: string;
}

export interface CachedTeamworkEodSnapshot {
  v: 1;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  timeZone: string;
  language: 'vi' | 'en';
  date: string;
  tomorrow: string;
  savedAt: number;
  ai: CachedEodAiState;
  tainted: boolean;
  counts: {
    completedToday: number;
    completedTodosToday: number;
    completedTasksToday: number;
    unfinishedToday: number;
    overdue: number;
  };
  summary: string;
  completedToday: CachedEodCompletedItem[];
  unfinished: CachedEodUnfinishedItem[];
  tomorrowTop3: CachedEodTopPriority[];
  standupDraft: string;
}

export interface TeamworkEodCacheScope {
  serverUrl: string;
  orgId: string;
  userId: string;
  date: string;
}

export interface TeamworkEodCache {
  epoch(): number;
  load(scope: TeamworkEodCacheScope): Promise<CachedTeamworkEodSnapshot | null>;
  loadByVerifiedSlug(
    serverUrl: string,
    orgSlug: string,
    userId: string | null,
    date: string,
  ): Promise<CachedTeamworkEodSnapshot | null>;
  save(
    snapshot: Omit<CachedTeamworkEodSnapshot, 'v'>,
    options?: { expectedEpoch?: number },
  ): Promise<boolean>;
  clearScope(scope: TeamworkEodCacheScope): Promise<void>;
  clear(): Promise<void>;
}

const VALID_AI_STATES = new Set<string>(['used', 'off', 'budget', 'unavailable', 'local']);
const VALID_KINDS = new Set<string>(['todo', 'task']);
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const encoder = new TextEncoder();

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function truncateText(value: string | null | undefined, max: number): string {
  if (!value) return '';
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  let end = Math.max(1, max - 1);
  const code = trimmed.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${trimmed.slice(0, end)}...`;
}

function clampMultilineText(value: string | null | undefined, max: number): string {
  if (!value) return '';
  const normalized = value.replace(/\r\n?/g, '\n').trim();
  if (normalized.length <= max) return normalized;
  let end = Math.max(1, max - 1);
  const code = normalized.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${normalized.slice(0, end)}...`;
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

function sanitizePriority(value: unknown): 1 | 2 | 3 | 4 | null {
  if (value === 1 || value === 2 || value === 3 || value === 4) return value;
  return null;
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

interface EodCacheMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  date: string;
  savedAt: number;
  chunks: number;
}

interface EodCacheStage {
  v: number;
  gen: number;
  chunks: number;
}

interface VerifiedOrgRecord {
  v: number;
  serverUrl: string;
  orgSlug: string;
  userId: string;
  orgId: string;
}

function isEodCacheMeta(raw: unknown): raw is EodCacheMeta {
  if (!raw || typeof raw !== 'object') return false;
  const m = raw as Record<string, unknown>;
  return (
    m.v === CACHE_VERSION &&
    typeof m.gen === 'number' &&
    Number.isInteger(m.gen) &&
    m.gen >= 1 &&
    isNonEmptyString(m.serverUrl) &&
    isNonEmptyString(m.orgId) &&
    isNonEmptyString(m.orgSlug) &&
    isNonEmptyString(m.userId) &&
    typeof m.date === 'string' &&
    YMD_RE.test(m.date) &&
    typeof m.savedAt === 'number' &&
    Number.isFinite(m.savedAt) &&
    typeof m.chunks === 'number' &&
    Number.isInteger(m.chunks) &&
    m.chunks >= 1 &&
    m.chunks <= MAX_CHUNKS
  );
}

function isEodCacheStage(raw: unknown): raw is EodCacheStage {
  if (!raw || typeof raw !== 'object') return false;
  const s = raw as Record<string, unknown>;
  return (
    s.v === CACHE_VERSION &&
    typeof s.gen === 'number' &&
    Number.isInteger(s.gen) &&
    s.gen >= 1 &&
    typeof s.chunks === 'number' &&
    Number.isInteger(s.chunks) &&
    s.chunks >= 1 &&
    s.chunks <= MAX_CHUNKS
  );
}

function isVerifiedOrgRecord(raw: unknown): raw is VerifiedOrgRecord {
  if (!raw || typeof raw !== 'object') return false;
  const v = raw as Record<string, unknown>;
  return (
    v.v === CACHE_VERSION &&
    isNonEmptyString(v.serverUrl) &&
    isNonEmptyString(v.orgSlug) &&
    isNonEmptyString(v.userId) &&
    isNonEmptyString(v.orgId)
  );
}

function sanitizeCompletedItem(raw: unknown): CachedEodCompletedItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    typeof item.kind !== 'string' ||
    !VALID_KINDS.has(item.kind) ||
    !isNonEmptyString(item.title)
  ) {
    return null;
  }
  return {
    id: item.id.trim().slice(0, 128),
    kind: item.kind as CachedEodItemKind,
    title: truncateText(item.title, MAX_TITLE_LEN),
    projectName: isNonEmptyString(item.projectName) ? truncateText(item.projectName, 120) : null,
  };
}

function sanitizeUnfinishedItem(raw: unknown, fallbackSuggestedDueOn: string): CachedEodUnfinishedItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    typeof item.kind !== 'string' ||
    !VALID_KINDS.has(item.kind) ||
    !isNonEmptyString(item.title)
  ) {
    return null;
  }
  const suggestedDueOn =
    typeof item.suggestedDueOn === 'string' && YMD_RE.test(item.suggestedDueOn.trim())
      ? item.suggestedDueOn.trim()
      : fallbackSuggestedDueOn;
  const dueOn =
    typeof item.dueOn === 'string' && YMD_RE.test(item.dueOn.trim()) ? item.dueOn.trim() : null;
  const revision =
    typeof item.revision === 'number' && Number.isInteger(item.revision) && item.revision >= 1
      ? item.revision
      : null;

  return {
    id: item.id.trim().slice(0, 128),
    kind: item.kind as CachedEodItemKind,
    title: truncateText(item.title, MAX_TITLE_LEN),
    priority: sanitizePriority(item.priority),
    dueOn,
    overdue: item.overdue === true,
    revision,
    projectName: isNonEmptyString(item.projectName) ? truncateText(item.projectName, 120) : null,
    suggestedDueOn,
    reason: truncateText(typeof item.reason === 'string' ? item.reason : '', MAX_REASON_LEN),
  };
}

function sanitizeTopPriority(raw: unknown): CachedEodTopPriority | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    typeof item.kind !== 'string' ||
    !VALID_KINDS.has(item.kind) ||
    !isNonEmptyString(item.title)
  ) {
    return null;
  }
  const dueOn =
    typeof item.dueOn === 'string' && YMD_RE.test(item.dueOn.trim()) ? item.dueOn.trim() : null;
  return {
    id: item.id.trim().slice(0, 128),
    kind: item.kind as CachedEodItemKind,
    title: truncateText(item.title, MAX_TITLE_LEN),
    priority: sanitizePriority(item.priority),
    dueOn,
    reason: truncateText(typeof item.reason === 'string' ? item.reason : '', MAX_REASON_LEN),
  };
}

export function sanitizeTeamworkEodSnapshot(raw: unknown): CachedTeamworkEodSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  if (
    s.v !== CACHE_VERSION ||
    !isNonEmptyString(s.serverUrl) ||
    !isNonEmptyString(s.orgId) ||
    !isNonEmptyString(s.orgSlug) ||
    !isNonEmptyString(s.userId) ||
    typeof s.date !== 'string' ||
    !YMD_RE.test(s.date) ||
    typeof s.tomorrow !== 'string' ||
    !YMD_RE.test(s.tomorrow) ||
    typeof s.savedAt !== 'number' ||
    !Number.isFinite(s.savedAt)
  ) {
    return null;
  }

  const ai: CachedEodAiState =
    typeof s.ai === 'string' && VALID_AI_STATES.has(s.ai) ? (s.ai as CachedEodAiState) : 'off';
  const rawCounts =
    s.counts && typeof s.counts === 'object' ? (s.counts as Record<string, unknown>) : {};
  const completedToday = Array.isArray(s.completedToday)
    ? s.completedToday
        .map(sanitizeCompletedItem)
        .filter((x): x is CachedEodCompletedItem => x !== null)
        .slice(0, MAX_CACHED_EOD_COMPLETED)
    : [];
  const unfinished = Array.isArray(s.unfinished)
    ? s.unfinished
        .map((x) => sanitizeUnfinishedItem(x, s.tomorrow as string))
        .filter((x): x is CachedEodUnfinishedItem => x !== null)
        .slice(0, MAX_CACHED_EOD_UNFINISHED)
    : [];
  const tomorrowTop3 = Array.isArray(s.tomorrowTop3)
    ? s.tomorrowTop3
        .map(sanitizeTopPriority)
        .filter((x): x is CachedEodTopPriority => x !== null)
        .slice(0, MAX_CACHED_EOD_TOP3)
    : [];

  return {
    v: CACHE_VERSION,
    serverUrl: s.serverUrl.trim(),
    orgId: s.orgId.trim(),
    orgSlug: s.orgSlug.trim(),
    userId: s.userId.trim(),
    timeZone: isNonEmptyString(s.timeZone) ? s.timeZone.trim().slice(0, 80) : 'Asia/Ho_Chi_Minh',
    language: s.language === 'en' ? 'en' : 'vi',
    date: s.date.trim(),
    tomorrow: s.tomorrow.trim(),
    savedAt: s.savedAt,
    ai,
    tainted: s.tainted === true,
    counts: {
      completedToday: nonNegInt(rawCounts.completedToday),
      completedTodosToday: nonNegInt(rawCounts.completedTodosToday),
      completedTasksToday: nonNegInt(rawCounts.completedTasksToday),
      unfinishedToday: nonNegInt(rawCounts.unfinishedToday),
      overdue: nonNegInt(rawCounts.overdue),
    },
    summary: truncateText(typeof s.summary === 'string' ? s.summary : '', MAX_SUMMARY_LEN),
    completedToday,
    unfinished,
    tomorrowTop3,
    standupDraft: clampMultilineText(
      typeof s.standupDraft === 'string' ? s.standupDraft : '',
      MAX_STANDUP_LEN,
    ),
  };
}

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

export function createTeamworkEodCache(store: KeyValue): TeamworkEodCache {
  let opChain: Promise<void> = Promise.resolve();
  let currentEpoch = 0;

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = opChain.then(work, work);
    opChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function readMeta(): Promise<EodCacheMeta | null> {
    const raw = await store.get(META_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isEodCacheMeta(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readStage(): Promise<EodCacheStage | null> {
    const raw = await store.get(STAGE_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isEodCacheStage(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readVerifiedOrg(): Promise<VerifiedOrgRecord | null> {
    const raw = await store.get(VERIFIED_ORG_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isVerifiedOrgRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function deleteChunks(gen: number, count: number): Promise<void> {
    const bounded = Math.min(Math.max(0, count), MAX_CHUNKS);
    for (let i = 0; i < bounded; i += 1) {
      await store.remove(chunkKey(gen, i)).catch(() => undefined);
    }
  }

  async function wipeAllLocked(): Promise<void> {
    const meta = await readMeta().catch(() => null);
    const stage = await readStage().catch(() => null);
    await store.remove(META_KEY).catch(() => undefined);
    await store.remove(STAGE_KEY).catch(() => undefined);
    await store.remove(VERIFIED_ORG_KEY).catch(() => undefined);
    if (meta) await deleteChunks(meta.gen, meta.chunks);
    if (stage && stage.gen !== meta?.gen) await deleteChunks(stage.gen, stage.chunks);
  }

  async function loadLocked(scope: TeamworkEodCacheScope): Promise<CachedTeamworkEodSnapshot | null> {
    const meta = await readMeta();
    if (!meta) return null;
    if (
      meta.serverUrl !== scope.serverUrl ||
      meta.orgId !== scope.orgId ||
      meta.userId !== scope.userId ||
      meta.date !== scope.date
    ) {
      return null;
    }

    const parts: string[] = [];
    for (let i = 0; i < meta.chunks; i += 1) {
      const chunk = await store.get(chunkKey(meta.gen, i));
      if (chunk === null) return null;
      parts.push(chunk);
    }
    try {
      const parsed: unknown = JSON.parse(parts.join(''));
      const sanitized = sanitizeTeamworkEodSnapshot(parsed);
      if (!sanitized) return null;
      if (
        sanitized.serverUrl !== scope.serverUrl ||
        sanitized.orgId !== scope.orgId ||
        sanitized.userId !== scope.userId ||
        sanitized.date !== scope.date
      ) {
        return null;
      }
      return sanitized;
    } catch {
      return null;
    }
  }

  return {
    epoch() {
      return currentEpoch;
    },

    load(scope) {
      return enqueue(() => loadLocked(scope));
    },

    loadByVerifiedSlug(serverUrl, orgSlug, userId, date) {
      return enqueue(async () => {
        if (!userId || !YMD_RE.test(date)) return null;
        const verified = await readVerifiedOrg();
        if (!verified) return null;
        if (
          verified.serverUrl !== serverUrl ||
          verified.orgSlug.toLowerCase() !== orgSlug.toLowerCase() ||
          verified.userId !== userId
        ) {
          return null;
        }
        return loadLocked({
          serverUrl,
          orgId: verified.orgId,
          userId,
          date,
        });
      });
    },

    save(snapshot, options) {
      return enqueue(async () => {
        if (options?.expectedEpoch !== undefined && options.expectedEpoch !== currentEpoch) {
          return false;
        }
        const sanitized = sanitizeTeamworkEodSnapshot({ v: CACHE_VERSION, ...snapshot });
        if (!sanitized) return false;

        const payload = JSON.stringify(sanitized);
        const chunks = splitUtf8Chunks(payload, MAX_EOD_CACHE_CHUNK_BYTES);
        if (chunks.length === 0 || chunks.length > MAX_CHUNKS) {
          return false;
        }

        const prevMeta = await readMeta();
        const prevStage = await readStage();
        const nextGen = Math.max(prevMeta?.gen ?? 0, prevStage?.gen ?? 0) + 1;

        if (prevStage && prevStage.gen !== prevMeta?.gen) {
          await deleteChunks(prevStage.gen, prevStage.chunks);
        }

        const stage: EodCacheStage = {
          v: CACHE_VERSION,
          gen: nextGen,
          chunks: chunks.length,
        };
        await store.set(STAGE_KEY, JSON.stringify(stage));

        for (let i = 0; i < chunks.length; i += 1) {
          const piece = chunks[i];
          if (piece === undefined) continue;
          await store.set(chunkKey(nextGen, i), piece);
        }

        if (options?.expectedEpoch !== undefined && options.expectedEpoch !== currentEpoch) {
          await deleteChunks(nextGen, chunks.length);
          await store.remove(STAGE_KEY).catch(() => undefined);
          return false;
        }

        const nextMeta: EodCacheMeta = {
          v: CACHE_VERSION,
          gen: nextGen,
          serverUrl: sanitized.serverUrl,
          orgId: sanitized.orgId,
          orgSlug: sanitized.orgSlug,
          userId: sanitized.userId,
          date: sanitized.date,
          savedAt: sanitized.savedAt,
          chunks: chunks.length,
        };
        await store.set(META_KEY, JSON.stringify(nextMeta));
        const verified: VerifiedOrgRecord = {
          v: CACHE_VERSION,
          serverUrl: sanitized.serverUrl,
          orgSlug: sanitized.orgSlug,
          userId: sanitized.userId,
          orgId: sanitized.orgId,
        };
        await store.set(VERIFIED_ORG_KEY, JSON.stringify(verified));
        await store.remove(STAGE_KEY).catch(() => undefined);

        if (prevMeta && prevMeta.gen !== nextGen) {
          await deleteChunks(prevMeta.gen, prevMeta.chunks);
        }
        return true;
      });
    },

    clearScope(scope) {
      return enqueue(async () => {
        const meta = await readMeta();
        if (
          !meta ||
          meta.serverUrl !== scope.serverUrl ||
          meta.orgId !== scope.orgId ||
          meta.userId !== scope.userId ||
          meta.date !== scope.date
        ) {
          return;
        }
        currentEpoch += 1;
        await wipeAllLocked();
      });
    },

    clear() {
      currentEpoch += 1;
      return enqueue(() => wipeAllLocked());
    },
  };
}
