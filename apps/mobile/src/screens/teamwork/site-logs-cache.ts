// SPDX-License-Identifier: AGPL-3.0-only
// Encrypted Keychain-chunked offline read cache for Mobile Daily Site Logs (Wave 40A Slice 1, issue #12379).
// Strictly scoped by (serverUrl, orgId, orgSlug, userId) and projectId, sanitized for read-only offline viewing
// (never persists raw image bytes, base64 data URIs, auth tokens, or portal capability tokens),
// with generation/epoch isolation, bounded LRU per-project retention, and complete wipe on org switch or sign-out.

import type { SessionState } from '../../auth/session.ts';
import type { KeyValue } from '../../auth/vault.ts';

const META_KEY = 'ludy.teamwork.siteLogs.meta.v1';
const STAGE_KEY = 'ludy.teamwork.siteLogs.stage.v1';
const VERIFIED_ORG_KEY = 'ludy.teamwork.siteLogs.org.v1';
const GEN_CHUNK_PREFIX = 'ludy.teamwork.siteLogs.v1.';

const CACHE_VERSION = 1;
const MAX_CHUNKS = 48;
export const MAX_SITE_LOGS_CACHE_CHUNK_BYTES = 1600;
export const MAX_CACHED_SITE_LOGS_PROJECTS = 4;
export const MAX_CACHED_SITE_LOGS_PER_PROJECT = 50;
export const MAX_CACHED_SITE_LOG_PHOTOS_PER_LOG = 20;
const MAX_TITLE_LEN = 200;
const MAX_TEXT_LEN = 1200;
const MAX_CAPTION_LEN = 300;
const MAX_FILENAME_LEN = 255;

export type CachedSiteLogWeather = 'sunny' | 'cloudy' | 'rainy' | 'stormy' | 'other';
export type CachedSiteLogStatus = 'draft' | 'published';
export type CachedSiteLogPhotoKind = 'before' | 'after' | 'progress' | 'issue';
export type CachedSiteLogPhotoAllowedMime = 'image/png' | 'image/jpeg' | 'image/webp';

export interface CachedSiteLogPhotoItem {
  id: string;
  projectId: string;
  siteLogId: string;
  photoKind: CachedSiteLogPhotoKind;
  caption: string;
  sortOrder: number;
  filename: string;
  contentType: CachedSiteLogPhotoAllowedMime;
  sizeBytes: number;
  sha256: string;
  portalVisible: boolean;
  uploadedBy: string;
  uploadedByName: string | null;
  createdAt: string;
}

export interface CachedSiteLogItem {
  id: string;
  projectId: string;
  logDate: string;
  title: string;
  summary: string;
  weather: CachedSiteLogWeather;
  crewCount: number;
  workCompleted: string;
  blockers: string;
  safetyNotes: string;
  status: CachedSiteLogStatus;
  portalVisible: boolean;
  publishedAt: string | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
  photos: CachedSiteLogPhotoItem[];
}

export interface CachedSiteLogSummary {
  totalLogs: number;
  publishedCount: number;
  portalVisibleCount: number;
  photoCount: number;
  beforeCount: number;
  afterCount: number;
}

export interface CachedSiteLogDetailSnapshot {
  siteLog: CachedSiteLogItem;
  canEdit: boolean;
  canManage: boolean;
  savedAt: number;
}

export interface CachedProjectSiteLogsSnapshot {
  projectId: string;
  projectName: string;
  savedAt: number;
  canManage: boolean;
  summary: CachedSiteLogSummary;
  items: CachedSiteLogItem[];
  truncated: boolean;
}

export interface CachedTeamworkSiteLogsSnapshot {
  v: 1;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  projects: CachedProjectSiteLogsSnapshot[];
}

export interface TeamworkSiteLogsCacheScope {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
}

export interface TeamworkSiteLogsCache {
  epoch(): number;
  load(scope: TeamworkSiteLogsCacheScope): Promise<CachedTeamworkSiteLogsSnapshot | null>;
  loadProject(
    scope: TeamworkSiteLogsCacheScope,
    projectId: string,
  ): Promise<CachedProjectSiteLogsSnapshot | null>;
  loadByVerifiedSlug(
    serverUrl: string,
    orgSlug: string,
    userId: string | null | undefined,
  ): Promise<CachedTeamworkSiteLogsSnapshot | null>;
  saveProject(
    scope: TeamworkSiteLogsCacheScope,
    project: CachedProjectSiteLogsSnapshot,
    options?: { expectedEpoch?: number },
  ): Promise<CachedTeamworkSiteLogsSnapshot | null>;
  saveSiteLogDetail(
    scope: TeamworkSiteLogsCacheScope,
    projectId: string,
    detail: CachedSiteLogDetailSnapshot,
    options?: { expectedEpoch?: number; summary?: CachedSiteLogSummary },
  ): Promise<CachedTeamworkSiteLogsSnapshot | null>;
  removeProject(scope: TeamworkSiteLogsCacheScope, projectId: string): Promise<void>;
  removeSiteLog(
    scope: TeamworkSiteLogsCacheScope,
    projectId: string,
    siteLogId: string,
    options?: { summary?: CachedSiteLogSummary },
  ): Promise<void>;
  clearScope(scope: TeamworkSiteLogsCacheScope): Promise<void>;
  clear(): Promise<void>;
}

interface CacheMeta {
  v: 1;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  chunks: number;
}

interface CacheStage {
  v: 1;
  gen: number;
  chunks: number;
  prevGen?: number;
  prevChunks?: number;
}

interface VerifiedOrgRecord {
  v: 1;
  serverUrl: string;
  orgSlug: string;
  userId: string;
  orgId: string;
}

const VALID_WEATHERS: ReadonlySet<string> = new Set([
  'sunny',
  'cloudy',
  'rainy',
  'stormy',
  'other',
]);
const VALID_STATUSES: ReadonlySet<string> = new Set(['draft', 'published']);
const VALID_PHOTO_KINDS: ReadonlySet<string> = new Set(['before', 'after', 'progress', 'issue']);
const VALID_PHOTO_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
]);
const LOCAL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function clipText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, maxLen);
}

function clipNullableText(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

export function computeSiteLogSummaryFromItems(
  items: readonly CachedSiteLogItem[],
): CachedSiteLogSummary {
  let publishedCount = 0;
  let portalVisibleCount = 0;
  let photoCount = 0;
  let beforeCount = 0;
  let afterCount = 0;
  for (const item of items) {
    if (item.status === 'published') publishedCount += 1;
    if (item.portalVisible) portalVisibleCount += 1;
    photoCount += item.photos.length;
    for (const p of item.photos) {
      if (p.photoKind === 'before') beforeCount += 1;
      else if (p.photoKind === 'after') afterCount += 1;
    }
  }
  return {
    totalLogs: items.length,
    publishedCount,
    portalVisibleCount,
    photoCount,
    beforeCount,
    afterCount,
  };
}

function sanitizeSummary(raw: unknown, fallbackItems: readonly CachedSiteLogItem[]): CachedSiteLogSummary {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return computeSiteLogSummaryFromItems(fallbackItems);
  }
  const o = raw as Record<string, unknown>;
  const count = (k: string) => (isFiniteNonNegInt(o[k]) ? (o[k] as number) : 0);
  return {
    totalLogs: count('totalLogs'),
    publishedCount: count('publishedCount'),
    portalVisibleCount: count('portalVisibleCount'),
    photoCount: count('photoCount'),
    beforeCount: count('beforeCount'),
    afterCount: count('afterCount'),
  };
}

function sanitizePhotoItem(raw: unknown): CachedSiteLogPhotoItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(o['id']) ||
    !isNonEmptyString(o['projectId']) ||
    !isNonEmptyString(o['siteLogId']) ||
    !isNonEmptyString(o['filename']) ||
    !isNonEmptyString(o['uploadedBy']) ||
    !isNonEmptyString(o['createdAt']) ||
    typeof o['photoKind'] !== 'string' ||
    !VALID_PHOTO_KINDS.has(o['photoKind']) ||
    typeof o['contentType'] !== 'string' ||
    !VALID_PHOTO_MIMES.has(o['contentType']) ||
    !isFiniteNonNegInt(o['sizeBytes']) ||
    (o['sizeBytes'] as number) <= 0 ||
    typeof o['sha256'] !== 'string' ||
    !SHA256_RE.test(o['sha256'].toLowerCase())
  ) {
    return null;
  }
  return {
    id: o['id'].trim().slice(0, 64),
    projectId: o['projectId'].trim().slice(0, 64),
    siteLogId: o['siteLogId'].trim().slice(0, 64),
    photoKind: o['photoKind'] as CachedSiteLogPhotoKind,
    caption: clipText(o['caption'], MAX_CAPTION_LEN),
    sortOrder: isFiniteNonNegInt(o['sortOrder']) ? (o['sortOrder'] as number) : 0,
    filename: clipText(o['filename'], MAX_FILENAME_LEN),
    contentType: o['contentType'] as CachedSiteLogPhotoAllowedMime,
    sizeBytes: o['sizeBytes'] as number,
    sha256: o['sha256'].toLowerCase(),
    portalVisible: o['portalVisible'] === true,
    uploadedBy: o['uploadedBy'].trim().slice(0, 64),
    uploadedByName: clipNullableText(o['uploadedByName'], 120),
    createdAt: o['createdAt'].trim().slice(0, 64),
  };
}

function sanitizeSiteLogItem(raw: unknown): CachedSiteLogItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(o['id']) ||
    !isNonEmptyString(o['projectId']) ||
    typeof o['logDate'] !== 'string' ||
    !LOCAL_DATE_RE.test(o['logDate'].trim()) ||
    !isNonEmptyString(o['title']) ||
    !isNonEmptyString(o['createdBy']) ||
    !isNonEmptyString(o['createdAt']) ||
    !isNonEmptyString(o['updatedAt']) ||
    typeof o['weather'] !== 'string' ||
    !VALID_WEATHERS.has(o['weather']) ||
    typeof o['status'] !== 'string' ||
    !VALID_STATUSES.has(o['status'])
  ) {
    return null;
  }

  const rawPhotos = Array.isArray(o['photos']) ? o['photos'] : [];
  const photos: CachedSiteLogPhotoItem[] = [];
  const seenPhotoIds = new Set<string>();
  for (const p of rawPhotos) {
    if (photos.length >= MAX_CACHED_SITE_LOG_PHOTOS_PER_LOG) break;
    const clean = sanitizePhotoItem(p);
    if (!clean || seenPhotoIds.has(clean.id)) continue;
    seenPhotoIds.add(clean.id);
    photos.push(clean);
  }

  const crewCount = isFiniteNonNegInt(o['crewCount']) ? Math.min(10_000, o['crewCount'] as number) : 0;

  return {
    id: o['id'].trim().slice(0, 64),
    projectId: o['projectId'].trim().slice(0, 64),
    logDate: o['logDate'].trim(),
    title: clipText(o['title'], MAX_TITLE_LEN),
    summary: clipText(o['summary'], MAX_TEXT_LEN),
    weather: o['weather'] as CachedSiteLogWeather,
    crewCount,
    workCompleted: clipText(o['workCompleted'], MAX_TEXT_LEN),
    blockers: clipText(o['blockers'], MAX_TEXT_LEN),
    safetyNotes: clipText(o['safetyNotes'], MAX_TEXT_LEN),
    status: o['status'] as CachedSiteLogStatus,
    portalVisible: o['portalVisible'] === true,
    publishedAt: clipNullableText(o['publishedAt'], 64),
    createdBy: o['createdBy'].trim().slice(0, 64),
    createdByName: clipNullableText(o['createdByName'], 120),
    createdAt: o['createdAt'].trim().slice(0, 64),
    updatedAt: o['updatedAt'].trim().slice(0, 64),
    photos,
  };
}

function sanitizeProjectSnapshot(raw: unknown): CachedProjectSiteLogsSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(o['projectId']) ||
    !isNonEmptyString(o['projectName']) ||
    typeof o['savedAt'] !== 'number' ||
    !Number.isFinite(o['savedAt'])
  ) {
    return null;
  }

  const rawItems = Array.isArray(o['items']) ? o['items'] : [];
  const items: CachedSiteLogItem[] = [];
  const seenIds = new Set<string>();
  for (const rawItem of rawItems) {
    if (items.length >= MAX_CACHED_SITE_LOGS_PER_PROJECT) break;
    const clean = sanitizeSiteLogItem(rawItem);
    if (!clean || clean.projectId !== o['projectId'].trim() || seenIds.has(clean.id)) continue;
    seenIds.add(clean.id);
    items.push(clean);
  }
  items.sort((a, b) => b.logDate.localeCompare(a.logDate) || b.updatedAt.localeCompare(a.updatedAt));

  return {
    projectId: o['projectId'].trim().slice(0, 64),
    projectName: clipText(o['projectName'], MAX_TITLE_LEN),
    savedAt: o['savedAt'],
    canManage: o['canManage'] === true,
    summary: sanitizeSummary(o['summary'], items),
    items,
    truncated: o['truncated'] === true || rawItems.length > items.length,
  };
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

function isCacheMeta(raw: unknown): raw is CacheMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  return (
    o['v'] === CACHE_VERSION &&
    isFiniteNonNegInt(o['gen']) &&
    (o['gen'] as number) >= 1 &&
    isNonEmptyString(o['serverUrl']) &&
    isNonEmptyString(o['orgId']) &&
    isNonEmptyString(o['orgSlug']) &&
    isNonEmptyString(o['userId']) &&
    typeof o['savedAt'] === 'number' &&
    Number.isFinite(o['savedAt']) &&
    isFiniteNonNegInt(o['chunks']) &&
    (o['chunks'] as number) >= 1 &&
    (o['chunks'] as number) <= MAX_CHUNKS
  );
}

function isCacheStage(raw: unknown): raw is CacheStage {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  return (
    o['v'] === CACHE_VERSION &&
    isFiniteNonNegInt(o['gen']) &&
    (o['gen'] as number) >= 1 &&
    isFiniteNonNegInt(o['chunks']) &&
    (o['chunks'] as number) >= 1 &&
    (o['chunks'] as number) <= MAX_CHUNKS
  );
}

function isVerifiedOrgRecord(raw: unknown): raw is VerifiedOrgRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  return (
    o['v'] === CACHE_VERSION &&
    isNonEmptyString(o['serverUrl']) &&
    isNonEmptyString(o['orgSlug']) &&
    isNonEmptyString(o['userId']) &&
    isNonEmptyString(o['orgId'])
  );
}

function hasValidScope(scope: TeamworkSiteLogsCacheScope): boolean {
  return (
    isNonEmptyString(scope.serverUrl) &&
    isNonEmptyString(scope.orgId) &&
    isNonEmptyString(scope.orgSlug) &&
    isNonEmptyString(scope.userId)
  );
}

function fitToChunkBudget(snapshot: CachedTeamworkSiteLogsSnapshot): {
  fitted: CachedTeamworkSiteLogsSnapshot;
  chunks: string[];
} | null {
  let projects = snapshot.projects.slice(0, MAX_CACHED_SITE_LOGS_PROJECTS);
  for (let pass = 0; pass < 12; pass += 1) {
    const candidate: CachedTeamworkSiteLogsSnapshot = { ...snapshot, projects };
    const chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_SITE_LOGS_CACHE_CHUNK_BYTES);
    if (chunks.length <= MAX_CHUNKS) {
      return { fitted: candidate, chunks };
    }
    if (projects.length > 1) {
      projects = projects.slice(0, projects.length - 1);
      continue;
    }
    const only = projects[0];
    if (!only) return null;
    if (only.items.length > 5) {
      const nextCount = Math.max(5, Math.floor(only.items.length / 2));
      projects = [
        {
          ...only,
          items: only.items.slice(0, nextCount),
          truncated: true,
        },
      ];
      continue;
    }
    // Trim long prose fields on oldest cached items if still oversized.
    projects = [
      {
        ...only,
        items: only.items.map((item) => ({
          ...item,
          summary: item.summary.slice(0, 180),
          workCompleted: item.workCompleted.slice(0, 180),
          blockers: item.blockers.slice(0, 180),
          safetyNotes: item.safetyNotes.slice(0, 180),
          photos: item.photos.slice(0, 6),
        })),
        truncated: true,
      },
    ];
  }
  return null;
}

export function createTeamworkSiteLogsCache(store: KeyValue): TeamworkSiteLogsCache {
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
    const ops: Promise<void>[] = [];
    for (let i = 0; i < bounded; i += 1) {
      ops.push(store.remove(chunkKey(gen, i)));
    }
    await Promise.allSettled(ops);
  }

  async function clearUnlocked(): Promise<void> {
    const meta = await readMeta();
    const stage = await readStage();
    const gens = new Map<number, number>();
    if (meta) gens.set(meta.gen, Math.max(gens.get(meta.gen) ?? 0, meta.chunks));
    if (stage) {
      gens.set(stage.gen, Math.max(gens.get(stage.gen) ?? 0, stage.chunks));
      if (stage.prevGen !== undefined && stage.prevChunks !== undefined) {
        gens.set(stage.prevGen, Math.max(gens.get(stage.prevGen) ?? 0, stage.prevChunks));
      }
    }
    await Promise.allSettled([
      store.remove(META_KEY),
      store.remove(STAGE_KEY),
      store.remove(VERIFIED_ORG_KEY),
      ...[...gens.entries()].map(([gen, count]) => deleteChunks(gen, count)),
    ]);
  }

  async function loadUnlocked(
    scope: TeamworkSiteLogsCacheScope,
  ): Promise<CachedTeamworkSiteLogsSnapshot | null> {
    if (!hasValidScope(scope)) return null;
    const serverUrl = scope.serverUrl.trim();
    const orgId = scope.orgId.trim();
    const orgSlug = scope.orgSlug.trim();
    const userId = scope.userId.trim();

    const meta = await readMeta();
    if (!meta) return null;
    if (
      meta.serverUrl !== serverUrl ||
      meta.orgId !== orgId ||
      meta.orgSlug !== orgSlug ||
      meta.userId !== userId
    ) {
      return null;
    }
    highestGen = Math.max(highestGen, meta.gen);

    const parts: string[] = [];
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await store.get(chunkKey(meta.gen, i));
      if (part === null) return null;
      parts.push(part);
    }

    try {
      const parsed: unknown = JSON.parse(parts.join(''));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const o = parsed as Record<string, unknown>;
      if (
        o['v'] !== CACHE_VERSION ||
        o['serverUrl'] !== serverUrl ||
        o['orgId'] !== orgId ||
        o['orgSlug'] !== orgSlug ||
        o['userId'] !== userId ||
        typeof o['savedAt'] !== 'number' ||
        !Number.isFinite(o['savedAt']) ||
        !Array.isArray(o['projects'])
      ) {
        return null;
      }

      const projects: CachedProjectSiteLogsSnapshot[] = [];
      const seenProjects = new Set<string>();
      for (const p of o['projects']) {
        if (projects.length >= MAX_CACHED_SITE_LOGS_PROJECTS) break;
        const clean = sanitizeProjectSnapshot(p);
        if (!clean || seenProjects.has(clean.projectId)) continue;
        seenProjects.add(clean.projectId);
        projects.push(clean);
      }

      return {
        v: CACHE_VERSION,
        serverUrl,
        orgId,
        orgSlug,
        userId,
        savedAt: o['savedAt'],
        projects,
      };
    } catch {
      return null;
    }
  }

  async function writeSnapshotUnlocked(
    input: Omit<CachedTeamworkSiteLogsSnapshot, 'v'>,
  ): Promise<CachedTeamworkSiteLogsSnapshot | null> {
    if (
      !isNonEmptyString(input.serverUrl) ||
      !isNonEmptyString(input.orgId) ||
      !isNonEmptyString(input.orgSlug) ||
      !isNonEmptyString(input.userId)
    ) {
      return null;
    }
    const cleanProjects: CachedProjectSiteLogsSnapshot[] = [];
    const seen = new Set<string>();
    for (const p of input.projects) {
      if (cleanProjects.length >= MAX_CACHED_SITE_LOGS_PROJECTS) break;
      const clean = sanitizeProjectSnapshot(p);
      if (!clean || seen.has(clean.projectId)) continue;
      seen.add(clean.projectId);
      cleanProjects.push(clean);
    }

    const base: CachedTeamworkSiteLogsSnapshot = {
      v: CACHE_VERSION,
      serverUrl: input.serverUrl.trim(),
      orgId: input.orgId.trim(),
      orgSlug: input.orgSlug.trim(),
      userId: input.userId.trim(),
      savedAt: input.savedAt,
      projects: cleanProjects,
    };
    const budget = fitToChunkBudget(base);
    if (!budget) return null;

    const prevMeta = await readMeta();
    const prevStage = await readStage();
    if (prevStage && prevStage.gen !== prevMeta?.gen) {
      await deleteChunks(prevStage.gen, prevStage.chunks);
    }

    const prevGen = prevMeta?.gen;
    const prevChunks = prevMeta?.chunks;
    const nextGen = Math.max(highestGen, prevGen ?? 0, prevStage?.gen ?? 0) + 1;
    highestGen = nextGen;

    const stage: CacheStage = {
      v: CACHE_VERSION,
      gen: nextGen,
      chunks: budget.chunks.length,
      ...(prevGen !== undefined && prevChunks !== undefined ? { prevGen, prevChunks } : {}),
    };
    await store.set(STAGE_KEY, JSON.stringify(stage));

    for (let i = 0; i < budget.chunks.length; i += 1) {
      await store.set(chunkKey(nextGen, i), budget.chunks[i] ?? '');
    }

    const meta: CacheMeta = {
      v: CACHE_VERSION,
      gen: nextGen,
      serverUrl: budget.fitted.serverUrl,
      orgId: budget.fitted.orgId,
      orgSlug: budget.fitted.orgSlug,
      userId: budget.fitted.userId,
      savedAt: budget.fitted.savedAt,
      chunks: budget.chunks.length,
    };
    await store.set(META_KEY, JSON.stringify(meta));

    const verified: VerifiedOrgRecord = {
      v: CACHE_VERSION,
      serverUrl: budget.fitted.serverUrl,
      orgSlug: budget.fitted.orgSlug,
      userId: budget.fitted.userId,
      orgId: budget.fitted.orgId,
    };
    await store.set(VERIFIED_ORG_KEY, JSON.stringify(verified));

    if (prevGen !== undefined && prevChunks !== undefined && prevGen !== nextGen) {
      await deleteChunks(prevGen, prevChunks);
    }
    await store.remove(STAGE_KEY);
    return budget.fitted;
  }

  return {
    epoch() {
      return clearEpoch;
    },

    load(scope) {
      return serialize(() => loadUnlocked(scope));
    },

    loadProject(scope, projectId) {
      return serialize(async () => {
        const snap = await loadUnlocked(scope);
        if (!snap) return null;
        return snap.projects.find((p) => p.projectId === projectId.trim()) ?? null;
      });
    },

    loadByVerifiedSlug(serverUrl, orgSlug, userId) {
      return serialize(async () => {
        if (!isNonEmptyString(userId)) return null;
        const verified = await readVerifiedOrg();
        if (
          !verified ||
          verified.serverUrl !== serverUrl.trim() ||
          verified.orgSlug !== orgSlug.trim() ||
          verified.userId !== userId.trim()
        ) {
          return null;
        }
        return loadUnlocked({
          serverUrl: verified.serverUrl,
          orgId: verified.orgId,
          orgSlug: verified.orgSlug,
          userId: verified.userId,
        });
      });
    },

    saveProject(scope, project, options) {
      return serialize(async () => {
        if (options?.expectedEpoch !== undefined && options.expectedEpoch !== clearEpoch) {
          return null;
        }
        const sanitizedProject = sanitizeProjectSnapshot(project);
        if (!sanitizedProject) return null;
        const existing = await loadUnlocked(scope);
        const others = (existing?.projects ?? []).filter(
          (p) => p.projectId !== sanitizedProject.projectId,
        );
        return writeSnapshotUnlocked({
          serverUrl: scope.serverUrl,
          orgId: scope.orgId,
          orgSlug: scope.orgSlug,
          userId: scope.userId,
          savedAt: sanitizedProject.savedAt,
          projects: [sanitizedProject, ...others],
        });
      });
    },

    saveSiteLogDetail(scope, projectId, detail, options) {
      return serialize(async () => {
        if (options?.expectedEpoch !== undefined && options.expectedEpoch !== clearEpoch) {
          return null;
        }
        const cleanLog = sanitizeSiteLogItem(detail.siteLog);
        const cleanProjectId = projectId.trim();
        if (!cleanLog || cleanLog.projectId !== cleanProjectId) return null;
        const existing = await loadUnlocked(scope);
        if (!existing) return null;
        const target = existing.projects.find((p) => p.projectId === cleanProjectId);
        if (!target) return null;

        const updatedItems = target.items.some((it) => it.id === cleanLog.id)
          ? target.items.map((it) => (it.id === cleanLog.id ? cleanLog : it))
          : [cleanLog, ...target.items];
        updatedItems.sort(
          (a, b) => b.logDate.localeCompare(a.logDate) || b.updatedAt.localeCompare(a.updatedAt),
        );
        const boundedItems = updatedItems.slice(0, MAX_CACHED_SITE_LOGS_PER_PROJECT);
        const nextSummary = options?.summary
          ? sanitizeSummary(options.summary, boundedItems)
          : target.truncated
            ? target.summary
            : computeSiteLogSummaryFromItems(boundedItems);

        const updatedProject: CachedProjectSiteLogsSnapshot = {
          ...target,
          canManage: detail.canManage,
          savedAt: detail.savedAt,
          summary: nextSummary,
          items: boundedItems,
        };
        const others = existing.projects.filter((p) => p.projectId !== cleanProjectId);
        return writeSnapshotUnlocked({
          serverUrl: scope.serverUrl,
          orgId: scope.orgId,
          orgSlug: scope.orgSlug,
          userId: scope.userId,
          savedAt: detail.savedAt,
          projects: [updatedProject, ...others],
        });
      });
    },

    removeProject(scope, projectId) {
      return serialize(async () => {
        const existing = await loadUnlocked(scope);
        if (!existing) return;
        const remaining = existing.projects.filter((p) => p.projectId !== projectId.trim());
        if (remaining.length === existing.projects.length) return;
        if (remaining.length === 0) {
          clearEpoch += 1;
          await clearUnlocked();
          return;
        }
        const { v: _v, ...withoutVersion } = existing;
        await writeSnapshotUnlocked({
          ...withoutVersion,
          projects: remaining,
        });
      });
    },

    removeSiteLog(scope, projectId, siteLogId, options) {
      return serialize(async () => {
        const cleanProjectId = projectId.trim();
        const cleanLogId = siteLogId.trim();
        if (!cleanProjectId || !cleanLogId) return;
        const existing = await loadUnlocked(scope);
        if (!existing) return;
        const target = existing.projects.find((p) => p.projectId === cleanProjectId);
        if (!target) return;
        const removedItem = target.items.find((it) => it.id === cleanLogId) ?? null;
        if (!removedItem) return;
        const nextItems = target.items.filter((it) => it.id !== cleanLogId);
        let nextSummary: CachedSiteLogSummary;
        if (options?.summary) {
          nextSummary = sanitizeSummary(options.summary, nextItems);
        } else if (target.truncated) {
          const prev = target.summary;
          const removedBefore = removedItem.photos.filter((p) => p.photoKind === 'before').length;
          const removedAfter = removedItem.photos.filter((p) => p.photoKind === 'after').length;
          nextSummary = {
            totalLogs: Math.max(nextItems.length, prev.totalLogs - 1),
            publishedCount:
              removedItem.status === 'published'
                ? Math.max(0, prev.publishedCount - 1)
                : prev.publishedCount,
            portalVisibleCount: removedItem.portalVisible
              ? Math.max(0, prev.portalVisibleCount - 1)
              : prev.portalVisibleCount,
            photoCount: Math.max(0, prev.photoCount - removedItem.photos.length),
            beforeCount: Math.max(0, prev.beforeCount - removedBefore),
            afterCount: Math.max(0, prev.afterCount - removedAfter),
          };
        } else {
          nextSummary = computeSiteLogSummaryFromItems(nextItems);
        }
        const updatedProject: CachedProjectSiteLogsSnapshot = {
          ...target,
          summary: nextSummary,
          items: nextItems,
        };
        const others = existing.projects.filter((p) => p.projectId !== cleanProjectId);
        const { v: _v, ...withoutVersion } = existing;
        await writeSnapshotUnlocked({
          ...withoutVersion,
          projects: [updatedProject, ...others],
        });
      });
    },

    clearScope(scope) {
      return serialize(async () => {
        const serverUrl = scope.serverUrl.trim();
        const orgId = scope.orgId.trim();
        const orgSlug = scope.orgSlug.trim();
        const userId = scope.userId.trim();
        const meta = await readMeta();
        const verified = await readVerifiedOrg();
        const metaMatches =
          meta !== null &&
          meta.serverUrl === serverUrl &&
          meta.orgId === orgId &&
          meta.orgSlug === orgSlug &&
          meta.userId === userId;
        const verifiedMatches =
          verified !== null &&
          verified.serverUrl === serverUrl &&
          verified.orgId === orgId &&
          verified.orgSlug === orgSlug &&
          verified.userId === userId;
        if (metaMatches || verifiedMatches) {
          clearEpoch += 1;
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

export interface SiteLogsSessionSource {
  state(): SessionState;
  boundUserId(): string | null;
  subscribe(listener: () => void): () => void;
}

/**
 * Registers a session lifecycle guard so signing out or switching org/user/server immediately wipes
 * the encrypted Site Logs cache without relying solely on React component mount order.
 */
export function bindSiteLogsCacheSessionWipe(
  sessionSource: SiteLogsSessionSource,
  cache: Pick<TeamworkSiteLogsCache, 'clear'>,
  onClear?: () => void,
): () => void {
  const initial = sessionSource.state();
  let prevServerUrl: string | null = initial.status === 'active' ? initial.serverUrl : null;
  let prevOrgSlug: string | null = initial.status === 'active' ? initial.orgSlug : null;
  let prevUserId: string | null = initial.status === 'active' ? sessionSource.boundUserId() : null;
  let lastStatus = initial.status;

  const triggerClear = () => {
    onClear?.();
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
