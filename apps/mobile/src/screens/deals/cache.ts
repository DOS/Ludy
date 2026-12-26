// SPDX-License-Identifier: AGPL-3.0-only
// Tenant-scoped persisted read cache for Mobile Deals Pipeline: generation-isolated KeyValue storage cleared on sign-out or org switch (issue #13112, Wave J5).

import type { KeyValue } from '../../auth/vault.ts';
import type {
  DealOrderSummary,
  DealQuoteSummary,
  DealRecord,
  PipelineStageRecord,
} from './model.ts';

const META_KEY = 'ludy.deals.cache.meta.v1';
const GEN_CHUNK_PREFIX = 'ludy.deals.cache.v1.';
const CACHE_VERSION = 1;
const MAX_CHUNKS = 24;
const MAX_CHUNK_BYTES = 1600;
const MAX_CACHED_DEALS = 60;
const MAX_CACHED_DETAILS = 15;
const MAX_LINKED_RECORDS = 15;

export interface CachedDealDetail {
  dealId: string;
  cachedAt: number;
  deal: DealRecord;
  stages: PipelineStageRecord[];
  quotes: DealQuoteSummary[];
  orders: DealOrderSummary[];
}

export interface CachedDealsSnapshot {
  v: 1;
  serverUrl: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  stages: PipelineStageRecord[];
  deals: DealRecord[];
  details: Record<string, CachedDealDetail>;
}

interface CacheWriteOptions {
  expectedEpoch?: number;
  signal?: AbortSignal;
  isSessionStillActive?: () => boolean;
}

export interface DealsCache {
  epoch(): number;
  load(serverUrl: string, orgSlug: string, userId: string | null): Promise<CachedDealsSnapshot | null>;
  upsertPipeline(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      savedAt: number;
      stages: PipelineStageRecord[];
      deals: DealRecord[];
    } & CacheWriteOptions,
  ): Promise<CachedDealsSnapshot | null>;
  upsertDetail(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      savedAt: number;
      detail: Omit<CachedDealDetail, 'dealId' | 'cachedAt'>;
    } & CacheWriteOptions,
  ): Promise<CachedDealsSnapshot | null>;
  evictDeal(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      dealId: string;
    } & CacheWriteOptions,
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

const encoder = new TextEncoder();

function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  if (!text) return [''];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + maxBytes);
    while (end > start + 1 && encoder.encode(text.slice(start, end)).length > maxBytes) {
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
  if (!raw || typeof raw !== 'object') return false;
  const c = raw as Record<string, unknown>;
  return (
    c.v === CACHE_VERSION &&
    typeof c.gen === 'number' &&
    Number.isInteger(c.gen) &&
    c.gen >= 1 &&
    typeof c.serverUrl === 'string' &&
    typeof c.orgSlug === 'string' &&
    typeof c.userId === 'string' &&
    c.userId.length > 0 &&
    typeof c.savedAt === 'number' &&
    Number.isFinite(c.savedAt) &&
    typeof c.chunks === 'number' &&
    Number.isInteger(c.chunks) &&
    c.chunks >= 1 &&
    c.chunks <= MAX_CHUNKS
  );
}

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

export function createDealsCache(kv: KeyValue): DealsCache {
  let writeEpoch = 0;
  let opChain: Promise<void> = Promise.resolve();

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = opChain.then(fn, fn);
    opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function readMeta(): Promise<CacheMeta | null> {
    const raw = await kv.get(META_KEY).catch(() => null);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isCacheMeta(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function deleteChunks(gen: number, count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await kv.remove(chunkKey(gen, i)).catch(() => undefined);
    }
  }

  async function readSnapshotInternal(
    serverUrl: string,
    orgSlug: string,
    userId: string | null,
  ): Promise<{ meta: CacheMeta; snapshot: CachedDealsSnapshot } | null> {
    if (!userId) return null;
    const meta = await readMeta();
    if (!meta) return null;
    if (meta.serverUrl !== serverUrl || meta.orgSlug !== orgSlug || meta.userId !== userId) {
      return null;
    }
    const parts: string[] = [];
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await kv.get(chunkKey(meta.gen, i)).catch(() => null);
      if (part === null) return null;
      parts.push(part);
    }
    try {
      const parsed: unknown = JSON.parse(parts.join(''));
      if (!parsed || typeof parsed !== 'object') return null;
      const snap = parsed as Partial<CachedDealsSnapshot>;
      if (
        snap.v !== CACHE_VERSION ||
        snap.serverUrl !== serverUrl ||
        snap.orgSlug !== orgSlug ||
        snap.userId !== userId ||
        !Array.isArray(snap.stages) ||
        !Array.isArray(snap.deals) ||
        !snap.details ||
        typeof snap.details !== 'object'
      ) {
        return null;
      }
      return { meta, snapshot: snap as CachedDealsSnapshot };
    } catch {
      return null;
    }
  }

  function isWriteStale(opts: CacheWriteOptions): boolean {
    if (opts.signal?.aborted) return true;
    if (opts.expectedEpoch !== undefined && opts.expectedEpoch !== writeEpoch) return true;
    if (opts.isSessionStillActive && !opts.isSessionStillActive()) return true;
    return false;
  }

  function trimDetails(details: Record<string, CachedDealDetail>): Record<string, CachedDealDetail> {
    const entries = Object.values(details).sort((a, b) => b.cachedAt - a.cachedAt);
    const out: Record<string, CachedDealDetail> = {};
    for (const item of entries.slice(0, MAX_CACHED_DETAILS)) {
      out[item.dealId] = item;
    }
    return out;
  }

  async function writeSnapshot(
    snapshot: CachedDealsSnapshot,
    opts: CacheWriteOptions,
  ): Promise<CachedDealsSnapshot | null> {
    if (isWriteStale(opts)) return null;
    const prevMeta = await readMeta();
    const nextGen = (prevMeta?.gen ?? 0) + 1;
    let payload: CachedDealsSnapshot = {
      ...snapshot,
      deals: snapshot.deals.slice(0, MAX_CACHED_DEALS),
      details: trimDetails(snapshot.details),
    };
    let chunks = splitUtf8Chunks(JSON.stringify(payload), MAX_CHUNK_BYTES);
    if (chunks.length > MAX_CHUNKS) {
      payload = { ...payload, details: {}, deals: payload.deals.slice(0, 25) };
      chunks = splitUtf8Chunks(JSON.stringify(payload), MAX_CHUNK_BYTES);
      if (chunks.length > MAX_CHUNKS) return null;
    }

    for (let i = 0; i < chunks.length; i += 1) {
      if (isWriteStale(opts)) {
        await deleteChunks(nextGen, i);
        return null;
      }
      await kv.set(chunkKey(nextGen, i), chunks[i] ?? '');
    }

    if (isWriteStale(opts)) {
      await deleteChunks(nextGen, chunks.length);
      return null;
    }

    const nextMeta: CacheMeta = {
      v: CACHE_VERSION,
      gen: nextGen,
      serverUrl: payload.serverUrl,
      orgSlug: payload.orgSlug,
      userId: payload.userId,
      savedAt: payload.savedAt,
      chunks: chunks.length,
    };
    await kv.set(META_KEY, JSON.stringify(nextMeta));
    if (prevMeta) {
      await deleteChunks(prevMeta.gen, prevMeta.chunks);
    }
    return payload;
  }

  return {
    epoch() {
      return writeEpoch;
    },

    async load(serverUrl, orgSlug, userId) {
      return enqueue(async () => {
        const res = await readSnapshotInternal(serverUrl, orgSlug, userId);
        return res?.snapshot ?? null;
      });
    },

    async upsertPipeline(params) {
      if (!params.userId) return null;
      return enqueue(async () => {
        if (isWriteStale(params)) return null;
        const existing = await readSnapshotInternal(params.serverUrl, params.orgSlug, params.userId);
        const next: CachedDealsSnapshot = {
          v: CACHE_VERSION,
          serverUrl: params.serverUrl,
          orgSlug: params.orgSlug,
          userId: params.userId as string,
          savedAt: params.savedAt,
          stages: params.stages,
          deals: params.deals.slice(0, MAX_CACHED_DEALS),
          details: existing?.snapshot.details ?? {},
        };
        return writeSnapshot(next, params);
      });
    },

    async upsertDetail(params) {
      if (!params.userId) return null;
      return enqueue(async () => {
        if (isWriteStale(params)) return null;
        const existing = await readSnapshotInternal(params.serverUrl, params.orgSlug, params.userId);
        const deal = params.detail.deal;
        const nextDetails: Record<string, CachedDealDetail> = {
          ...existing?.snapshot.details,
          [deal.id]: {
            dealId: deal.id,
            cachedAt: params.savedAt,
            deal,
            stages: params.detail.stages,
            quotes: params.detail.quotes.slice(0, MAX_LINKED_RECORDS),
            orders: params.detail.orders.slice(0, MAX_LINKED_RECORDS),
          },
        };
        const existingDeals = existing?.snapshot.deals ?? [];
        const updatedDeals = existingDeals.some((d) => d.id === deal.id)
          ? existingDeals.map((d) => (d.id === deal.id ? deal : d))
          : [deal, ...existingDeals];
        const existingStages = existing?.snapshot.stages ?? [];
        const mergedStages = (() => {
          if (params.detail.stages.length === 0) return existingStages;
          if (existingStages.length === 0) return params.detail.stages;
          const byId = new Map(existingStages.map((s) => [s.id, s]));
          for (const stage of params.detail.stages) {
            byId.set(stage.id, stage);
          }
          return [...byId.values()];
        })();
        const next: CachedDealsSnapshot = {
          v: CACHE_VERSION,
          serverUrl: params.serverUrl,
          orgSlug: params.orgSlug,
          userId: params.userId as string,
          savedAt: params.savedAt,
          stages: mergedStages,
          deals: updatedDeals.slice(0, MAX_CACHED_DEALS),
          details: nextDetails,
        };
        return writeSnapshot(next, params);
      });
    },

    async evictDeal(params) {
      if (!params.userId) return;
      await enqueue(async () => {
        if (isWriteStale(params)) return;
        const existing = await readSnapshotInternal(params.serverUrl, params.orgSlug, params.userId);
        if (!existing) return;
        const nextDetails = { ...existing.snapshot.details };
        delete nextDetails[params.dealId];
        const next: CachedDealsSnapshot = {
          ...existing.snapshot,
          deals: existing.snapshot.deals.filter((d) => d.id !== params.dealId),
          details: nextDetails,
        };
        await writeSnapshot(next, params);
      });
    },

    async clearScope(params) {
      writeEpoch += 1;
      await enqueue(async () => {
        const meta = await readMeta();
        if (!meta) return;
        const userMatches = params.userId ? meta.userId === params.userId : true;
        if (meta.serverUrl === params.serverUrl && meta.orgSlug === params.orgSlug && userMatches) {
          await kv.remove(META_KEY).catch(() => undefined);
          await deleteChunks(meta.gen, meta.chunks);
        }
      });
    },

    async clear() {
      writeEpoch += 1;
      await enqueue(async () => {
        const meta = await readMeta();
        await kv.remove(META_KEY).catch(() => undefined);
        if (meta) {
          await deleteChunks(meta.gen, meta.chunks);
        }
      });
    },
  };
}
