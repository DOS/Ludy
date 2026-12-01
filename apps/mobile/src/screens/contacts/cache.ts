// SPDX-License-Identifier: AGPL-3.0-only
// Tenant-scoped persisted read cache for mobile contact lookup: atomic generation-isolated KeyValue storage cleared on sign-out or org switch (issue #5637).

import type { KeyValue } from '../../auth/vault.ts';
import type {
  ContactConversationRef,
  ContactDeal,
  ContactNoteSummary,
  ContactRecord,
  PipelineStage,
} from './model.ts';

const META_KEY = 'ludy.contacts.cache.meta.v1';
const STAGE_KEY = 'ludy.contacts.cache.stage.v1';
const CLEANUP_KEY = 'ludy.contacts.cache.cleanup.v1';
const GEN_CHUNK_PREFIX = 'ludy.contacts.cache.v1.';
const CACHE_VERSION = 1;
const MAX_CHUNKS = 24;
const MAX_CHUNK_BYTES = 1600;
const MAX_RECENT_CONTACTS = 20;
const MAX_CACHED_DETAILS = 10;
const MAX_CACHED_DEALS = 15;
const MAX_CACHED_NOTES = 10;
const MAX_TEXT_LEN = 240;

export interface CachedLastConversationPreview {
  id: string;
  provider: string;
  channelDisplayName: string;
  kind: ContactConversationRef['kind'];
  status: ContactConversationRef['status'];
  lastMessageAt: string | null;
  preview: string;
}

export interface CachedContactDetail {
  partyId: string;
  cachedAt: number;
  contact: ContactRecord;
  openDeals: ContactDeal[];
  openDealsHasMore?: boolean;
  stages: PipelineStage[];
  lastConversation: CachedLastConversationPreview | null;
  conversationCount: number;
  recentNotes: ContactNoteSummary[];
}

export interface CachedContactsSnapshot {
  v: 1;
  serverUrl: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  recentContacts: ContactRecord[];
  details: Record<string, CachedContactDetail>;
}

interface CacheWriteOptions {
  expectedEpoch?: number;
  signal?: AbortSignal;
  isSessionStillActive?: () => boolean;
}

export interface ContactsCache {
  epoch(): number;
  load(serverUrl: string, orgSlug: string, userId: string | null): Promise<CachedContactsSnapshot | null>;
  upsertRecentList(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      savedAt: number;
      items: ContactRecord[];
    } & CacheWriteOptions,
  ): Promise<CachedContactsSnapshot | null>;
  upsertDetail(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      savedAt: number;
      detail: Omit<CachedContactDetail, 'partyId' | 'cachedAt'>;
    } & CacheWriteOptions,
  ): Promise<CachedContactsSnapshot | null>;
  evictContact(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      partyId: string;
    } & CacheWriteOptions,
  ): Promise<void>;
  clearScope(params: { serverUrl: string; orgSlug: string; userId?: string | null }): Promise<void>;
  clear(): Promise<void>;
}

const encoder = new TextEncoder();

function truncateText(value: string | null | undefined, max: number): string {
  if (!value) return '';
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}...`;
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

function isCacheMeta(raw: unknown): raw is CacheMeta {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Record<string, unknown>;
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
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Record<string, unknown>;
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
    if (!entry || typeof entry !== 'object') return false;
    const item = entry as Record<string, unknown>;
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
): raw is Pick<CachedContactsSnapshot, 'recentContacts' | 'details'> {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  return Array.isArray(obj.recentContacts) && typeof obj.details === 'object' && obj.details !== null;
}

function sanitizeContact(c: ContactRecord): ContactRecord {
  return {
    ...c,
    name: truncateText(c.name, 160),
    email: c.email ? truncateText(c.email, 160) : null,
    phone: c.phone ? truncateText(c.phone, 60) : null,
    address: c.address ? truncateText(c.address, MAX_TEXT_LEN) : null,
    taxCode: c.taxCode ? truncateText(c.taxCode, 40) : null,
    company: c.company ? { id: c.company.id, name: truncateText(c.company.name, 160) } : null,
  };
}

function sanitizeDetail(detail: CachedContactDetail): CachedContactDetail {
  return {
    partyId: detail.partyId,
    cachedAt: detail.cachedAt,
    contact: sanitizeContact(detail.contact),
    openDeals: detail.openDeals.slice(0, MAX_CACHED_DEALS).map((d) => ({
      ...d,
      title: truncateText(d.title, 160),
      partyName: truncateText(d.partyName, 160),
    })),
    openDealsHasMore: Boolean(detail.openDealsHasMore) || detail.openDeals.length > MAX_CACHED_DEALS,
    stages: detail.stages.slice(0, 12).map((s) => ({
      ...s,
      name: truncateText(s.name, 60),
    })),
    lastConversation: detail.lastConversation
      ? {
          ...detail.lastConversation,
          channelDisplayName: truncateText(detail.lastConversation.channelDisplayName, 120),
          preview: truncateText(detail.lastConversation.preview, MAX_TEXT_LEN),
        }
      : null,
    conversationCount: detail.conversationCount,
    recentNotes: detail.recentNotes.slice(0, MAX_CACHED_NOTES).map((n) => ({
      ...n,
      title: truncateText(n.title, 160),
    })),
  };
}

function sanitizeSnapshot(input: Omit<CachedContactsSnapshot, 'v'>): CachedContactsSnapshot {
  const orderedDetails = Object.values(input.details)
    .sort((a, b) => b.cachedAt - a.cachedAt)
    .slice(0, MAX_CACHED_DETAILS);
  const details: Record<string, CachedContactDetail> = {};
  for (const entry of orderedDetails) {
    details[entry.partyId] = sanitizeDetail(entry);
  }
  return {
    v: CACHE_VERSION,
    serverUrl: input.serverUrl,
    orgSlug: input.orgSlug,
    userId: input.userId,
    savedAt: input.savedAt,
    recentContacts: input.recentContacts.slice(0, MAX_RECENT_CONTACTS).map(sanitizeContact),
    details,
  };
}

function fitSnapshotChunks(snapshot: CachedContactsSnapshot): {
  chunks: string[];
  fitted: CachedContactsSnapshot;
} {
  let detailEntries = Object.values(snapshot.details).sort((a, b) => b.cachedAt - a.cachedAt);
  let recentLimit = snapshot.recentContacts.length;

  while (true) {
    const boundedDetails: Record<string, CachedContactDetail> = {};
    for (const d of detailEntries) {
      boundedDetails[d.partyId] = d;
    }
    const boundedRecent = snapshot.recentContacts.slice(0, recentLimit);
    const bodyJson = JSON.stringify({
      recentContacts: boundedRecent,
      details: boundedDetails,
    });
    const chunks = splitUtf8Chunks(bodyJson, MAX_CHUNK_BYTES);
    if (chunks.length <= MAX_CHUNKS) {
      return {
        chunks,
        fitted: {
          ...snapshot,
          recentContacts: boundedRecent,
          details: boundedDetails,
        },
      };
    }
    if (detailEntries.length > 1) {
      detailEntries = detailEntries.slice(0, Math.max(1, Math.floor(detailEntries.length / 2)));
      continue;
    }
    if (recentLimit > 0) {
      recentLimit = Math.floor(recentLimit / 2);
      continue;
    }
    if (detailEntries.length === 1) {
      detailEntries = [];
      continue;
    }
    const emptyFitted: CachedContactsSnapshot = {
      ...snapshot,
      recentContacts: [],
      details: {},
    };
    return {
      chunks: splitUtf8Chunks(JSON.stringify({ recentContacts: [], details: {} }), MAX_CHUNK_BYTES),
      fitted: emptyFitted,
    };
  }
}

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

export function createContactsCache(store: KeyValue): ContactsCache {
  let clearEpoch = 0;
  let highestGen = 0;
  let lock = Promise.resolve();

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
  ): Promise<CachedContactsSnapshot | null> {
    if (!userId) return null;
    const meta = await readMeta();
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
        recentContacts: parsed.recentContacts,
        details: parsed.details,
      };
    } catch {
      return null;
    }
  }

  async function saveUnlocked(
    snapshot: Omit<CachedContactsSnapshot, 'v'>,
    options?: CacheWriteOptions,
  ): Promise<CachedContactsSnapshot | null> {
    if (!snapshot.userId || isWriteStale(options)) return null;

    const previous = await readMeta();
    const staged = await readStage();
    const pendingCleanup = await readCleanup();
    const maxCleanupGen = pendingCleanup.reduce((acc, e) => Math.max(acc, e.gen), 0);
    const nextGen = (Math.max(highestGen, previous?.gen ?? 0, staged?.gen ?? 0, maxCleanupGen) % 1_000_000) + 1;
    highestGen = nextGen;

    const sanitized = sanitizeSnapshot(snapshot);
    const { chunks, fitted } = fitSnapshotChunks(sanitized);

    if (staged && staged.gen !== previous?.gen) {
      await removeChunks(staged.gen, staged.chunks);
    }

    if (isWriteStale(options)) {
      await store.remove(STAGE_KEY);
      return null;
    }

    const nextStage: CacheStage = { v: CACHE_VERSION, gen: nextGen, chunks: chunks.length };
    await store.set(STAGE_KEY, JSON.stringify(nextStage));

    for (let i = 0; i < chunks.length; i++) {
      await store.set(chunkKey(nextGen, i), chunks[i] ?? '');
    }

    if (isWriteStale(options)) {
      await removeChunks(nextGen, chunks.length);
      await store.remove(STAGE_KEY);
      return null;
    }

    const toClean = [...pendingCleanup];
    if (previous && previous.gen !== nextGen && !toClean.some((e) => e.gen === previous.gen)) {
      toClean.push({ gen: previous.gen, chunks: previous.chunks });
    }
    if (toClean.length > 0) {
      await store.set(CLEANUP_KEY, JSON.stringify(toClean));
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
    await store.remove(STAGE_KEY);
    await flushPendingCleanups(toClean, nextGen);

    return fitted;
  }

  async function clearStoredUnlocked(scope?: {
    serverUrl: string;
    orgSlug: string;
    userId?: string | null;
  }): Promise<void> {
    const meta = await readMeta();
    const staged = await readStage();
    const pendingCleanup = await readCleanup();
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
      return serialize(() => loadUnlocked(serverUrl, orgSlug, userId));
    },

    upsertRecentList(params) {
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
            recentContacts: params.items,
            details: existing?.details ?? {},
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
        const contact = params.detail.contact;
        const prevRecent = existing?.recentContacts ?? [];
        const updatedRecent = prevRecent.some((c) => c.id === contact.id)
          ? prevRecent.map((c) => (c.id === contact.id ? contact : c))
          : [contact, ...prevRecent].slice(0, MAX_RECENT_CONTACTS);
        return saveUnlocked(
          {
            serverUrl: params.serverUrl,
            orgSlug: params.orgSlug,
            userId,
            savedAt: params.savedAt,
            recentContacts: updatedRecent,
            details: {
              ...existing?.details,
              [contact.id]: {
                partyId: contact.id,
                cachedAt: params.savedAt,
                ...params.detail,
              },
            },
          },
          params,
        );
      });
    },

    evictContact(params) {
      if (!params.userId || isWriteStale(params)) return Promise.resolve();
      const userId = params.userId;
      return serialize(async () => {
        if (isWriteStale(params)) return;
        const existing = await loadUnlocked(params.serverUrl, params.orgSlug, userId);
        if (!existing) return;
        const nextDetails = { ...existing.details };
        const hadDetail = Object.hasOwn(nextDetails, params.partyId);
        delete nextDetails[params.partyId];
        const nextRecent = existing.recentContacts.filter((c) => c.id !== params.partyId);
        if (!hadDetail && nextRecent.length === existing.recentContacts.length) return;
        await saveUnlocked(
          {
            serverUrl: existing.serverUrl,
            orgSlug: existing.orgSlug,
            userId: existing.userId,
            savedAt: existing.savedAt,
            recentContacts: nextRecent,
            details: nextDetails,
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
