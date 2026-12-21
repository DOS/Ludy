// SPDX-License-Identifier: AGPL-3.0-only
// Offline-tolerant encrypted read cache for mobile Org SOP Reader, Pinned Notes & @Vy Catch-Up (issue #10696).
// Strictly scoped by (serverUrl, orgId, userId), stored in Keychain-safe UTF-8 chunks (<= 1600 bytes)
// with epoch/generation isolation, 15-doc LRU retention, 16,000-char body cap, and complete wipe on sign-out or org switch.

import type { KeyValue } from '../../auth/vault.ts';

const META_KEY = 'ludy.teamwork.sop.meta.v1';
const STAGE_KEY = 'ludy.teamwork.sop.stage.v1';
const VERIFIED_ORG_KEY = 'ludy.teamwork.sop.org.v1';
const GEN_CHUNK_PREFIX = 'ludy.teamwork.sop.v1.';

const CACHE_VERSION = 1;
const MAX_CHUNKS = 180;
export const MAX_SOP_CACHE_CHUNK_BYTES = 1600;
export const MAX_CACHED_SOP_LIST_ITEMS = 80;
export const MAX_CACHED_SOP_DOCS = 15;
export const MAX_CACHED_SOP_BODY_CHARS = 16_000;
export const MAX_CACHED_PROJECT_CATCHUPS = 5;
const MAX_TITLE_LEN = 200;
const MAX_TAG_LEN = 40;
const MAX_TAGS = 12;
const MAX_CATCHUP_TEXT_LEN = 1200;
const MAX_CATCHUP_SENTENCES = 6;

export type CachedNoteDocKind = 'note' | 'sop';
export type CachedNoteSopStatus = 'draft' | 'active' | 'archived';
export type CachedNoteVisibility = 'private' | 'org';
export type CachedSopAckStatus = 'current' | 'outdated' | 'pending' | 'na';

export interface CachedSopListItem {
  id: string;
  title: string;
  visibility: CachedNoteVisibility;
  notebookId?: string | null | undefined;
  mine?: boolean | undefined;
  docKind: CachedNoteDocKind;
  sopStatus: CachedNoteSopStatus | null;
  pinned: boolean;
  tainted: boolean;
  revision: number;
  reviewDueOn: string | null;
  reviewOverdue: boolean;
  verifiedByName: string | null;
  verifiedAt: string | null;
  lastEditedByName: string | null;
  tags: string[];
  updatedAt: string;
  myAckStatus: CachedSopAckStatus;
  ackCurrentCount: number;
  ackOutdatedCount: number;
  ackTotalMembers: number;
}

export interface CachedSopDocument extends CachedSopListItem {
  body: string;
  bodyTruncated: boolean;
  lastReadAt: number;
}

export interface CachedProjectCatchupItem {
  projectId: string;
  projectName: string;
  language: 'vi' | 'en';
  aiState: string;
  tainted: boolean;
  sentences: string[];
  deterministicSummary: string;
  counts: {
    totalVisible: number;
    doneThisWeek: number;
    overdue: number;
    waiting: number;
    dueNextWeek: number;
  };
  savedAt: number;
}

export interface CachedTeamworkSopSnapshot {
  v: 1;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  items: CachedSopListItem[];
  docs: CachedSopDocument[];
  projectCatchups: CachedProjectCatchupItem[];
}

export interface TeamworkSopCacheScope {
  serverUrl: string;
  orgId: string;
  userId: string;
}

export interface TeamworkSopCache {
  epoch(): number;
  load(scope: TeamworkSopCacheScope): Promise<CachedTeamworkSopSnapshot | null>;
  loadByVerifiedSlug(
    serverUrl: string,
    orgSlug: string,
    userId: string | null,
  ): Promise<CachedTeamworkSopSnapshot | null>;
  save(
    snapshot: Omit<CachedTeamworkSopSnapshot, 'v'>,
    options?: { expectedEpoch?: number },
  ): Promise<boolean>;
  saveList(
    snapshot: Omit<CachedTeamworkSopSnapshot, 'v' | 'docs' | 'projectCatchups'>,
    options?: { expectedEpoch?: number },
  ): Promise<CachedTeamworkSopSnapshot | null>;
  saveDoc(
    scope: TeamworkSopCacheScope & { orgSlug: string },
    doc: CachedSopDocument,
    options?: { expectedEpoch?: number },
  ): Promise<CachedTeamworkSopSnapshot | null>;
  saveProjectCatchup(
    scope: TeamworkSopCacheScope & { orgSlug: string },
    catchup: CachedProjectCatchupItem,
    options?: { expectedEpoch?: number },
  ): Promise<CachedTeamworkSopSnapshot | null>;
  removeDoc(scope: TeamworkSopCacheScope, noteId: string): Promise<void>;
  clearScope(scope: TeamworkSopCacheScope): Promise<void>;
  clear(): Promise<void>;
}

const VALID_VISIBILITIES = new Set<string>(['private', 'org']);
const VALID_DOC_KINDS = new Set<string>(['note', 'sop']);
const VALID_SOP_STATUSES = new Set<string>(['draft', 'active', 'archived']);
const VALID_ACK_STATUSES = new Set<string>(['current', 'outdated', 'pending', 'na']);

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

function clampBodyChars(raw: string, maxChars: number): { body: string; truncated: boolean } {
  const normalized = raw.replace(/\r\n?/g, '\n');
  if (normalized.length <= maxChars) {
    return { body: normalized, truncated: false };
  }
  let end = Math.max(0, maxChars);
  if (end > 0) {
    const code = normalized.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return { body: normalized.slice(0, end), truncated: true };
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

function posInt(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : 1;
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

interface SopCacheMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  chunks: number;
}

interface SopCacheStage {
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

function isSopCacheMeta(raw: unknown): raw is SopCacheMeta {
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
    typeof m.savedAt === 'number' &&
    Number.isFinite(m.savedAt) &&
    typeof m.chunks === 'number' &&
    Number.isInteger(m.chunks) &&
    m.chunks >= 1 &&
    m.chunks <= MAX_CHUNKS
  );
}

function isSopCacheStage(raw: unknown): raw is SopCacheStage {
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

function sanitizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isNonEmptyString(entry)) continue;
    const tag = entry.trim().slice(0, MAX_TAG_LEN);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
    if (tags.length >= MAX_TAGS) break;
  }
  return tags;
}

export function sanitizeSopListItem(raw: unknown): CachedSopListItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.title) ||
    typeof item.visibility !== 'string' ||
    !VALID_VISIBILITIES.has(item.visibility)
  ) {
    return null;
  }
  const docKind: CachedNoteDocKind =
    typeof item.docKind === 'string' && VALID_DOC_KINDS.has(item.docKind)
      ? (item.docKind as CachedNoteDocKind)
      : 'note';
  const sopStatus: CachedNoteSopStatus | null =
    typeof item.sopStatus === 'string' && VALID_SOP_STATUSES.has(item.sopStatus)
      ? (item.sopStatus as CachedNoteSopStatus)
      : null;
  const myAckStatus: CachedSopAckStatus =
    typeof item.myAckStatus === 'string' && VALID_ACK_STATUSES.has(item.myAckStatus)
      ? (item.myAckStatus as CachedSopAckStatus)
      : 'na';
  return {
    id: item.id.trim().slice(0, 128),
    title: truncateText(item.title, MAX_TITLE_LEN),
    visibility: item.visibility as CachedNoteVisibility,
    ...(isNonEmptyString(item.notebookId)
      ? { notebookId: item.notebookId.trim().slice(0, 128) }
      : item.notebookId === null
        ? { notebookId: null }
        : {}),
    ...(typeof item.mine === 'boolean' ? { mine: item.mine } : {}),
    docKind,
    sopStatus,
    pinned: item.pinned === true,
    tainted: item.tainted === true,
    revision: posInt(item.revision),
    reviewDueOn: isNonEmptyString(item.reviewDueOn) ? item.reviewDueOn.trim().slice(0, 16) : null,
    reviewOverdue: item.reviewOverdue === true,
    verifiedByName: isNonEmptyString(item.verifiedByName)
      ? truncateText(item.verifiedByName, MAX_TITLE_LEN)
      : null,
    verifiedAt: isNonEmptyString(item.verifiedAt) ? item.verifiedAt.trim().slice(0, 40) : null,
    lastEditedByName: isNonEmptyString(item.lastEditedByName)
      ? truncateText(item.lastEditedByName, MAX_TITLE_LEN)
      : null,
    tags: sanitizeTags(item.tags),
    updatedAt: isNonEmptyString(item.updatedAt) ? item.updatedAt.trim().slice(0, 40) : '',
    myAckStatus,
    ackCurrentCount: nonNegInt(item.ackCurrentCount),
    ackOutdatedCount: nonNegInt(item.ackOutdatedCount),
    ackTotalMembers: nonNegInt(item.ackTotalMembers),
  };
}

export function sanitizeSopDocument(raw: unknown): CachedSopDocument | null {
  const base = sanitizeSopListItem(raw);
  if (!base) return null;
  const doc = raw as Record<string, unknown>;
  const rawBody = typeof doc.body === 'string' ? doc.body : '';
  const { body, truncated } = clampBodyChars(rawBody, MAX_CACHED_SOP_BODY_CHARS);
  return {
    ...base,
    body,
    bodyTruncated: doc.bodyTruncated === true || truncated,
    lastReadAt:
      typeof doc.lastReadAt === 'number' && Number.isFinite(doc.lastReadAt)
        ? doc.lastReadAt
        : Date.now(),
  };
}

export function sanitizeProjectCatchupItem(raw: unknown): CachedProjectCatchupItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (!isNonEmptyString(item.projectId) || !isNonEmptyString(item.projectName)) {
    return null;
  }
  const rawSentences = Array.isArray(item.sentences) ? item.sentences : [];
  const sentences: string[] = [];
  for (const sentence of rawSentences) {
    if (!isNonEmptyString(sentence)) continue;
    sentences.push(truncateText(sentence, 320));
    if (sentences.length >= MAX_CATCHUP_SENTENCES) break;
  }
  const rawCounts =
    item.counts && typeof item.counts === 'object'
      ? (item.counts as Record<string, unknown>)
      : {};
  return {
    projectId: item.projectId.trim().slice(0, 128),
    projectName: truncateText(item.projectName, MAX_TITLE_LEN),
    language: item.language === 'en' ? 'en' : 'vi',
    aiState: isNonEmptyString(item.aiState) ? item.aiState.trim().slice(0, 32) : 'off',
    tainted: item.tainted === true,
    sentences,
    deterministicSummary:
      typeof item.deterministicSummary === 'string'
        ? truncateText(item.deterministicSummary, MAX_CATCHUP_TEXT_LEN)
        : '',
    counts: {
      totalVisible: nonNegInt(rawCounts.totalVisible),
      doneThisWeek: nonNegInt(rawCounts.doneThisWeek),
      overdue: nonNegInt(rawCounts.overdue),
      waiting: nonNegInt(rawCounts.waiting),
      dueNextWeek: nonNegInt(rawCounts.dueNextWeek),
    },
    savedAt:
      typeof item.savedAt === 'number' && Number.isFinite(item.savedAt) ? item.savedAt : Date.now(),
  };
}

function sanitizeDocsLru(rawDocs: readonly unknown[]): CachedSopDocument[] {
  const seen = new Set<string>();
  const sanitized: CachedSopDocument[] = [];
  for (const raw of rawDocs) {
    const doc = sanitizeSopDocument(raw);
    if (!doc || seen.has(doc.id)) continue;
    seen.add(doc.id);
    sanitized.push(doc);
  }
  sanitized.sort((a, b) => b.lastReadAt - a.lastReadAt);
  return sanitized.slice(0, MAX_CACHED_SOP_DOCS);
}

function sanitizeProjectCatchupsLru(rawItems: readonly unknown[]): CachedProjectCatchupItem[] {
  const seen = new Set<string>();
  const sanitized: CachedProjectCatchupItem[] = [];
  for (const raw of rawItems) {
    const entry = sanitizeProjectCatchupItem(raw);
    if (!entry || seen.has(entry.projectId)) continue;
    seen.add(entry.projectId);
    sanitized.push(entry);
  }
  sanitized.sort((a, b) => b.savedAt - a.savedAt);
  return sanitized.slice(0, MAX_CACHED_PROJECT_CATCHUPS);
}

function sanitizeSnapshot(
  snapshot: Omit<CachedTeamworkSopSnapshot, 'v'>,
): CachedTeamworkSopSnapshot {
  const seenItems = new Set<string>();
  const items: CachedSopListItem[] = [];
  for (const raw of snapshot.items) {
    const clean = sanitizeSopListItem(raw);
    if (!clean || seenItems.has(clean.id)) continue;
    seenItems.add(clean.id);
    items.push(clean);
    if (items.length >= MAX_CACHED_SOP_LIST_ITEMS) break;
  }
  return {
    v: CACHE_VERSION,
    serverUrl: snapshot.serverUrl.trim(),
    orgId: snapshot.orgId.trim(),
    orgSlug: snapshot.orgSlug.trim(),
    userId: snapshot.userId.trim(),
    savedAt: Number.isFinite(snapshot.savedAt) ? snapshot.savedAt : Date.now(),
    items,
    docs: sanitizeDocsLru(snapshot.docs),
    projectCatchups: sanitizeProjectCatchupsLru(snapshot.projectCatchups),
  };
}

function parseSnapshotBody(raw: unknown): CachedTeamworkSopSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  if (
    s.v !== CACHE_VERSION ||
    !isNonEmptyString(s.serverUrl) ||
    !isNonEmptyString(s.orgId) ||
    !isNonEmptyString(s.orgSlug) ||
    !isNonEmptyString(s.userId) ||
    typeof s.savedAt !== 'number' ||
    !Number.isFinite(s.savedAt) ||
    !Array.isArray(s.items)
  ) {
    return null;
  }
  return sanitizeSnapshot({
    serverUrl: s.serverUrl,
    orgId: s.orgId,
    orgSlug: s.orgSlug,
    userId: s.userId,
    savedAt: s.savedAt,
    items: s.items as CachedSopListItem[],
    docs: Array.isArray(s.docs) ? (s.docs as CachedSopDocument[]) : [],
    projectCatchups: Array.isArray(s.projectCatchups)
      ? (s.projectCatchups as CachedProjectCatchupItem[])
      : [],
  });
}

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

function fitChunksBudget(snapshot: CachedTeamworkSopSnapshot): {
  fitted: CachedTeamworkSopSnapshot;
  chunks: string[];
} | null {
  let candidate: CachedTeamworkSopSnapshot = snapshot;
  let chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_SOP_CACHE_CHUNK_BYTES);
  if (chunks.length <= MAX_CHUNKS) return { fitted: candidate, chunks };

  while (candidate.projectCatchups.length > 0 && chunks.length > MAX_CHUNKS) {
    candidate = {
      ...candidate,
      projectCatchups: candidate.projectCatchups.slice(0, candidate.projectCatchups.length - 1),
    };
    chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_SOP_CACHE_CHUNK_BYTES);
  }
  if (chunks.length <= MAX_CHUNKS) return { fitted: candidate, chunks };

  // Evict oldest LRU cached docs first while preserving the most recently read doc.
  while (candidate.docs.length > 1 && chunks.length > MAX_CHUNKS) {
    candidate = {
      ...candidate,
      docs: candidate.docs.slice(0, candidate.docs.length - 1),
    };
    chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_SOP_CACHE_CHUNK_BYTES);
  }
  if (chunks.length <= MAX_CHUNKS) return { fitted: candidate, chunks };

  while (candidate.items.length > 1 && chunks.length > MAX_CHUNKS) {
    candidate = {
      ...candidate,
      items: candidate.items.slice(0, Math.floor(candidate.items.length * 0.75)),
    };
    chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_SOP_CACHE_CHUNK_BYTES);
  }
  if (chunks.length <= MAX_CHUNKS) return { fitted: candidate, chunks };

  if (candidate.docs.length === 1) {
    const doc = candidate.docs[0];
    if (doc && doc.body.length > 1000) {
      const reduced = clampBodyChars(doc.body, Math.floor(doc.body.length * 0.5));
      candidate = {
        ...candidate,
        docs: [{ ...doc, body: reduced.body, bodyTruncated: true }],
      };
      chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_SOP_CACHE_CHUNK_BYTES);
    }
  }
  return chunks.length <= MAX_CHUNKS ? { fitted: candidate, chunks } : null;
}

export function createTeamworkSopCache(store: KeyValue): TeamworkSopCache {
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

  async function readMeta(): Promise<SopCacheMeta | null> {
    const raw = await store.get(META_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isSopCacheMeta(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readStage(): Promise<SopCacheStage | null> {
    const raw = await store.get(STAGE_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isSopCacheStage(parsed) ? parsed : null;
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

  async function removeChunks(gen: number, count: number): Promise<void> {
    const bounded = Math.min(Math.max(0, count), MAX_CHUNKS);
    const removals: Promise<void>[] = [];
    for (let i = 0; i < bounded; i += 1) {
      removals.push(store.remove(chunkKey(gen, i)));
    }
    await Promise.allSettled(removals);
  }

  async function clearUnlocked(): Promise<void> {
    const meta = await readMeta();
    const stage = await readStage();
    const gens = new Map<number, number>();
    if (meta) gens.set(meta.gen, Math.max(gens.get(meta.gen) ?? 0, meta.chunks));
    if (stage) gens.set(stage.gen, Math.max(gens.get(stage.gen) ?? 0, stage.chunks));
    await Promise.allSettled([
      store.remove(META_KEY),
      store.remove(STAGE_KEY),
      store.remove(VERIFIED_ORG_KEY),
      ...[...gens.entries()].map(([gen, count]) => removeChunks(gen, count)),
    ]);
  }

  async function loadUnlocked(
    scope: TeamworkSopCacheScope,
  ): Promise<CachedTeamworkSopSnapshot | null> {
    const serverUrl = scope.serverUrl.trim();
    const orgId = scope.orgId.trim();
    const userId = scope.userId.trim();
    if (!serverUrl || !orgId || !userId) return null;

    const meta = await readMeta();
    if (!meta) return null;
    if (meta.serverUrl !== serverUrl || meta.orgId !== orgId || meta.userId !== userId) {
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
      const snapshot = parseSnapshotBody(parsed);
      if (!snapshot) return null;
      if (
        snapshot.serverUrl !== serverUrl ||
        snapshot.orgId !== orgId ||
        snapshot.userId !== userId
      ) {
        return null;
      }
      return snapshot;
    } catch {
      return null;
    }
  }

  async function saveUnlocked(
    snapshot: Omit<CachedTeamworkSopSnapshot, 'v'>,
    expectedEpoch?: number,
  ): Promise<CachedTeamworkSopSnapshot | null> {
    if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) return null;

    const previous = await readMeta();
    const staged = await readStage();
    const nextGen = (Math.max(highestGen, previous?.gen ?? 0, staged?.gen ?? 0) % 1_000_000) + 1;
    highestGen = nextGen;

    const sanitized = sanitizeSnapshot(snapshot);
    const budgetResult = fitChunksBudget(sanitized);
    if (!budgetResult) return null;
    const { fitted, chunks } = budgetResult;

    if (staged && staged.gen !== previous?.gen) {
      await removeChunks(staged.gen, staged.chunks);
    }

    const nextStage: SopCacheStage = { v: CACHE_VERSION, gen: nextGen, chunks: chunks.length };
    await store.set(STAGE_KEY, JSON.stringify(nextStage));

    for (let i = 0; i < chunks.length; i += 1) {
      await store.set(chunkKey(nextGen, i), chunks[i] ?? '');
    }

    if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) {
      await removeChunks(nextGen, chunks.length);
      await store.remove(STAGE_KEY);
      return null;
    }

    const meta: SopCacheMeta = {
      v: CACHE_VERSION,
      gen: nextGen,
      serverUrl: fitted.serverUrl,
      orgId: fitted.orgId,
      orgSlug: fitted.orgSlug,
      userId: fitted.userId,
      savedAt: fitted.savedAt,
      chunks: chunks.length,
    };
    const verified: VerifiedOrgRecord = {
      v: CACHE_VERSION,
      serverUrl: fitted.serverUrl,
      orgSlug: fitted.orgSlug,
      userId: fitted.userId,
      orgId: fitted.orgId,
    };
    await store.set(VERIFIED_ORG_KEY, JSON.stringify(verified));
    await store.set(META_KEY, JSON.stringify(meta));
    try {
      await store.remove(STAGE_KEY);
    } catch {
      // Best-effort stage cleanup; META_KEY is already committed to nextGen.
    }

    if (previous && previous.gen !== nextGen) {
      try {
        await removeChunks(previous.gen, previous.chunks);
      } catch {
        // Best-effort old generation cleanup; META_KEY is already committed to nextGen.
      }
    }
    return fitted;
  }

  return {
    epoch() {
      return clearEpoch;
    },

    load(scope) {
      return serialize(() => loadUnlocked(scope));
    },

    loadByVerifiedSlug(serverUrl, orgSlug, userId) {
      if (!isNonEmptyString(serverUrl) || !isNonEmptyString(orgSlug) || !isNonEmptyString(userId)) {
        return Promise.resolve(null);
      }
      return serialize(async () => {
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
          userId: verified.userId,
        });
      });
    },

    save(snapshot, options) {
      const expectedEpoch = options?.expectedEpoch;
      if (
        !isNonEmptyString(snapshot.serverUrl) ||
        !isNonEmptyString(snapshot.orgId) ||
        !isNonEmptyString(snapshot.orgSlug) ||
        !isNonEmptyString(snapshot.userId)
      ) {
        return Promise.resolve(false);
      }
      if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) {
        return Promise.resolve(false);
      }
      return serialize(async () => {
        const saved = await saveUnlocked(snapshot, expectedEpoch);
        return saved !== null;
      });
    },

    saveList(snapshot, options) {
      const expectedEpoch = options?.expectedEpoch;
      if (
        !isNonEmptyString(snapshot.serverUrl) ||
        !isNonEmptyString(snapshot.orgId) ||
        !isNonEmptyString(snapshot.orgSlug) ||
        !isNonEmptyString(snapshot.userId)
      ) {
        return Promise.resolve(null);
      }
      if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) {
        return Promise.resolve(null);
      }
      return serialize(async () => {
        if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) return null;
        const existing = await loadUnlocked({
          serverUrl: snapshot.serverUrl,
          orgId: snapshot.orgId,
          userId: snapshot.userId,
        });
        const itemsById = new Map(snapshot.items.map((item) => [item.id, item]));
        const syncedDocs = (existing?.docs ?? []).map((doc) => {
          const fresh = itemsById.get(doc.id);
          if (!fresh) return doc;
          // Preserve cached doc.revision when server has a newer revision so user never acks unread text.
          const sameRevision = fresh.revision === doc.revision;
          return {
            ...doc,
            myAckStatus: fresh.myAckStatus,
            ackCurrentCount: fresh.ackCurrentCount,
            ackOutdatedCount: fresh.ackOutdatedCount,
            ackTotalMembers: fresh.ackTotalMembers,
            reviewDueOn: fresh.reviewDueOn,
            reviewOverdue: fresh.reviewOverdue,
            pinned: fresh.pinned,
            ...(sameRevision
              ? {
                  title: fresh.title,
                  tainted: fresh.tainted,
                  verifiedByName: fresh.verifiedByName,
                  verifiedAt: fresh.verifiedAt,
                  lastEditedByName: fresh.lastEditedByName,
                  updatedAt: fresh.updatedAt,
                }
              : {}),
          };
        });
        return saveUnlocked(
          {
            ...snapshot,
            docs: syncedDocs,
            projectCatchups: existing?.projectCatchups ?? [],
          },
          expectedEpoch,
        );
      });
    },

    saveDoc(scope, doc, options) {
      const expectedEpoch = options?.expectedEpoch;
      if (
        !isNonEmptyString(scope.serverUrl) ||
        !isNonEmptyString(scope.orgId) ||
        !isNonEmptyString(scope.orgSlug) ||
        !isNonEmptyString(scope.userId)
      ) {
        return Promise.resolve(null);
      }
      if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) {
        return Promise.resolve(null);
      }
      return serialize(async () => {
        if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) return null;
        const cleanDoc = sanitizeSopDocument(doc);
        if (!cleanDoc) return null;
        const existing = await loadUnlocked({
          serverUrl: scope.serverUrl,
          orgId: scope.orgId,
          userId: scope.userId,
        });
        const mergedDocs = [
          cleanDoc,
          ...(existing?.docs ?? []).filter((d) => d.id !== cleanDoc.id),
        ]
          .sort((a, b) => b.lastReadAt - a.lastReadAt)
          .slice(0, MAX_CACHED_SOP_DOCS);

        const existingItems = existing?.items ?? [];
        const syncedItems = existingItems.map((item) =>
          item.id === cleanDoc.id
            ? {
                ...item,
                title: cleanDoc.title,
                visibility: cleanDoc.visibility,
                docKind: cleanDoc.docKind,
                sopStatus: cleanDoc.sopStatus,
                pinned: cleanDoc.pinned,
                tainted: cleanDoc.tainted,
                revision: cleanDoc.revision,
                reviewDueOn: cleanDoc.reviewDueOn,
                reviewOverdue: cleanDoc.reviewOverdue,
                verifiedByName: cleanDoc.verifiedByName,
                verifiedAt: cleanDoc.verifiedAt,
                lastEditedByName: cleanDoc.lastEditedByName,
                tags: cleanDoc.tags,
                updatedAt: cleanDoc.updatedAt,
                myAckStatus: cleanDoc.myAckStatus,
                ackCurrentCount: cleanDoc.ackCurrentCount,
                ackOutdatedCount: cleanDoc.ackOutdatedCount,
                ackTotalMembers: cleanDoc.ackTotalMembers,
              }
            : item,
        );

        const nextSnapshot: Omit<CachedTeamworkSopSnapshot, 'v'> = existing
          ? {
              serverUrl: existing.serverUrl,
              orgId: existing.orgId,
              orgSlug: existing.orgSlug,
              userId: existing.userId,
              savedAt: Math.max(existing.savedAt, cleanDoc.lastReadAt),
              items: syncedItems,
              docs: mergedDocs,
              projectCatchups: existing.projectCatchups,
            }
          : {
              serverUrl: scope.serverUrl.trim(),
              orgId: scope.orgId.trim(),
              orgSlug: scope.orgSlug.trim(),
              userId: scope.userId.trim(),
              savedAt: cleanDoc.lastReadAt,
              items: [],
              docs: mergedDocs,
              projectCatchups: [],
            };
        return saveUnlocked(nextSnapshot, expectedEpoch);
      });
    },

    saveProjectCatchup(scope, catchup, options) {
      const expectedEpoch = options?.expectedEpoch;
      if (
        !isNonEmptyString(scope.serverUrl) ||
        !isNonEmptyString(scope.orgId) ||
        !isNonEmptyString(scope.orgSlug) ||
        !isNonEmptyString(scope.userId)
      ) {
        return Promise.resolve(null);
      }
      if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) {
        return Promise.resolve(null);
      }
      return serialize(async () => {
        if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) return null;
        const cleanCatchup = sanitizeProjectCatchupItem(catchup);
        if (!cleanCatchup) return null;
        const existing = await loadUnlocked({
          serverUrl: scope.serverUrl,
          orgId: scope.orgId,
          userId: scope.userId,
        });
        const mergedCatchups = [
          cleanCatchup,
          ...(existing?.projectCatchups ?? []).filter(
            (entry) => entry.projectId !== cleanCatchup.projectId,
          ),
        ]
          .sort((a, b) => b.savedAt - a.savedAt)
          .slice(0, MAX_CACHED_PROJECT_CATCHUPS);

        const nextSnapshot: Omit<CachedTeamworkSopSnapshot, 'v'> = existing
          ? {
              serverUrl: existing.serverUrl,
              orgId: existing.orgId,
              orgSlug: existing.orgSlug,
              userId: existing.userId,
              savedAt: Math.max(existing.savedAt, cleanCatchup.savedAt),
              items: existing.items,
              docs: existing.docs,
              projectCatchups: mergedCatchups,
            }
          : {
              serverUrl: scope.serverUrl.trim(),
              orgId: scope.orgId.trim(),
              orgSlug: scope.orgSlug.trim(),
              userId: scope.userId.trim(),
              savedAt: cleanCatchup.savedAt,
              items: [],
              docs: [],
              projectCatchups: mergedCatchups,
            };
        return saveUnlocked(nextSnapshot, expectedEpoch);
      });
    },

    removeDoc(scope, noteId) {
      if (
        !isNonEmptyString(scope.serverUrl) ||
        !isNonEmptyString(scope.orgId) ||
        !isNonEmptyString(scope.userId) ||
        !isNonEmptyString(noteId)
      ) {
        return Promise.resolve();
      }
      const trimmedId = noteId.trim();
      return serialize(async () => {
        const existing = await loadUnlocked(scope);
        if (!existing) return;
        const remainingDocs = existing.docs.filter((d) => d.id !== trimmedId);
        const remainingItems = existing.items.filter((item) => item.id !== trimmedId);
        if (
          remainingDocs.length === existing.docs.length &&
          remainingItems.length === existing.items.length
        ) {
          return;
        }
        const { v: _version, ...withoutVersion } = existing;
        await saveUnlocked({
          ...withoutVersion,
          items: remainingItems,
          docs: remainingDocs,
        });
      });
    },

    clearScope(scope) {
      return serialize(async () => {
        const serverUrl = scope.serverUrl.trim();
        const orgId = scope.orgId.trim();
        const userId = scope.userId.trim();
        const meta = await readMeta();
        const verified = await readVerifiedOrg();
        const metaMatches =
          meta !== null &&
          meta.serverUrl === serverUrl &&
          meta.orgId === orgId &&
          meta.userId === userId;
        const verifiedMatches =
          verified !== null &&
          verified.serverUrl === serverUrl &&
          verified.orgId === orgId &&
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
