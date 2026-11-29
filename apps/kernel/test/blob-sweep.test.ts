// The retention job's blob sweeps (issue #212) on a fake store: leftover raw inbound mail, expired exports and the temporary sealed videos a crash left (#3341). The
// references to inbound blobs come from the database (blob-sweep.db.test.ts); here the listing, the age cutoff, the
// page budget and the ALERT lines.
import { PostgresQueryCompiler } from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Db } from '@ludy/db';
import type { BlobDeleteOptions, BlobListing, BlobStore, ListPrefix } from '@ludy/kernel-runtime';
import { exportKey, fileKey, inboundKey, newInboundBlobId, tmpKey } from '@ludy/kernel-runtime';
import { BLOB_SWEEP_PAGE, ORG_ORPHAN_MAX_AGE_HOURS, TMP_BLOB_MAX_AGE_HOURS, expireExports, sweepInboundBlobs, sweepOrgOrphanBlobs, sweepTmpBlobs } from '../src/retention.ts';

const DAY = 86_400_000;
const now = new Date('2026-12-01T02:30:00Z');

function fakeStore(blobs: Record<string, Date>, options: { afterList?: (listing: BlobListing) => void } = {}) {
  const deleted: string[] = [];
  const deleteCalls: Array<{ key: string; options: BlobDeleteOptions | undefined }> = [];
  const lists: Array<{ prefix: ListPrefix; after: string | null; limit: number }> = [];
  const store: BlobStore = {
    put: async () => 'content:x',
    get: async () => new Uint8Array(),
    delete: async (key, delOptions) => {
      deleted.push(key);
      deleteCalls.push({ key, options: delOptions });
      delete blobs[key];
    },
    deleteIfUnmodifiedBefore: async (key, before, delOptions) => {
      const mtime = blobs[key];
      if (!mtime || mtime.getTime() >= before.getTime()) return false;
      deleted.push(key);
      deleteCalls.push({ key, options: delOptions });
      delete blobs[key];
      return true;
    },
    list: async (prefix, after, limit): Promise<BlobListing> => {
      lists.push({ prefix, after, limit });
      const keys = Object.keys(blobs)
        .filter((k) => k.startsWith(prefix) && (after === null || k > after))
        .sort();
      const page = keys.slice(0, limit);
      const listing: BlobListing = { blobs: page.map((key) => ({ key, lastModified: blobs[key] as Date })), next: keys.length > limit ? (page.at(-1) ?? null) : null };
      options.afterList?.(listing);
      return listing;
    },
  };
  return { store, deleted, deleteCalls, lists };
}

function recorder() {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, log: { log: (m: string) => lines.push(m), error: (m: string) => errors.push(m) } };
}

// A database answering the reference queries: the pending definer first, then the job table.
function fakeDb(pending: string[], live: string[]) {
  const calls: string[] = [];
  const db = {
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: (node: unknown) => ({ sql: JSON.stringify(node), parameters: [], query: node }),
      executeQuery: async (compiled: { sql: string }) => {
        const isPending = compiled.sql.includes('inbound_pending_blobs');
        calls.push(isPending ? 'pending' : 'jobs');
        return { rows: (isPending ? pending : live).map((blob_id) => ({ blob_id })) };
      },
      withPlugins: () => db.getExecutor(),
    }),
  };
  return { db: db as unknown as Db, calls };
}

describe('sweepInboundBlobs', () => {
  it('deletes old blobs nothing waits for, and keeps young and referenced ones', async () => {
    const [oldFree, oldPending, oldLive, young] = [newInboundBlobId(), newInboundBlobId(), newInboundBlobId(), newInboundBlobId()];
    const { store, deleted } = fakeStore({
      [inboundKey(oldFree)]: new Date(now.getTime() - 31 * DAY),
      [inboundKey(oldPending)]: new Date(now.getTime() - 40 * DAY),
      [inboundKey(oldLive)]: new Date(now.getTime() - 31 * DAY),
      [inboundKey(young)]: new Date(now.getTime() - 29 * DAY),
      [exportKey('00000000-0000-4000-8000-000000000001', 'a'.repeat(64))]: new Date(0),
    });
    const { db, calls } = fakeDb([oldPending], [oldLive]);
    const r = recorder();
    expect(await sweepInboundBlobs(store, db, now, r.log)).toEqual({ deleted: 1, kept: 2, more: false });
    expect(deleted).toEqual([inboundKey(oldFree)]);
    expect(calls).toEqual(['pending', 'jobs']);
    expect(r.lines).toEqual(['[retention] inbound blobs deleted=1 kept=2']);
    expect(r.errors).toEqual([]);
  });

  it('asks the database nothing for a page with no old blob', async () => {
    const { store, deleted } = fakeStore({ [inboundKey(newInboundBlobId())]: now });
    const { db, calls } = fakeDb([], []);
    expect(await sweepInboundBlobs(store, db, now, recorder().log)).toEqual({ deleted: 0, kept: 0, more: false });
    expect(deleted).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('stops at its page budget with an ALERT, and the next run continues', async () => {
    const blobs: Record<string, Date> = {};
    for (let i = 0; i < 7; i++) blobs[inboundKey(newInboundBlobId())] = new Date(0);
    const { store, deleted, lists } = fakeStore(blobs);
    const r = recorder();
    expect(await sweepInboundBlobs(store, fakeDb([], []).db, now, r.log, { pageSize: 2, maxPages: 2 })).toEqual({ deleted: 4, kept: 0, more: true });
    expect(lists.map((l) => l.limit)).toEqual([2, 2]);
    expect(r.errors).toEqual([expect.stringContaining('[retention] ALERT inbound blobs: blobs remain after 2 pages')]);
    expect(await sweepInboundBlobs(store, fakeDb([], []).db, now, recorder().log, { pageSize: 2, maxPages: 2 })).toEqual({ deleted: 3, kept: 0, more: false });
    expect(deleted).toHaveLength(7);
  });

  it('never deletes when the reference check fails, and logs an ALERT', async () => {
    const { store, deleted } = fakeStore({ [inboundKey(newInboundBlobId())]: new Date(0) });
    const broken = { getExecutor: () => { throw new Error('db down'); } } as unknown as Db;
    const r = recorder();
    expect(await sweepInboundBlobs(store, broken, now, r.log)).toBeNull();
    expect(deleted).toEqual([]);
    expect(r.errors).toEqual(['[retention] ALERT inbound blobs sweep failed after deleting 0']);
  });

  it('skips a store that cannot list', async () => {
    const { store } = fakeStore({});
    delete store.list;
    const r = recorder();
    expect(await sweepInboundBlobs(store, fakeDb([], []).db, now, r.log)).toBeNull();
    expect(r.lines).toEqual(['[retention] inbound blobs: the blob store cannot list; not swept']);
  });

  it('uses pages of BLOB_SWEEP_PAGE keys by default', async () => {
    const { store, lists } = fakeStore({});
    await sweepInboundBlobs(store, fakeDb([], []).db, now, recorder().log);
    expect(lists).toEqual([{ prefix: 'inbound/', after: null, limit: BLOB_SWEEP_PAGE }]);
  });
});

describe('expireExports', () => {
  const org = '00000000-0000-4000-8000-000000000002';
  const gone = '00000000-0000-4000-8000-000000000003';
  // Org records answer the live keys; the other org's records cannot be read (closed or deleted).
  function runtimeWith(live: Record<string, string[]>) {
    const asked: string[] = [];
    const runtime = {
      query: async (name: string, _input: unknown, options: { orgId: string }) => {
        expect(name).toBe('kernel.org.export.live_keys');
        asked.push(options.orgId);
        const keys = live[options.orgId];
        if (!keys) throw Object.assign(new Error('forbidden'), { status: 403 });
        return keys;
      },
    } as unknown as Parameters<typeof expireExports>[1];
    return { runtime, asked };
  }

  it('keeps blobs a live record lists and deletes the rest once two days old', async () => {
    const recorded = exportKey(org, 'a'.repeat(64));
    const unrecorded = exportKey(org, 'b'.repeat(64));
    const writing = exportKey(org, 'c'.repeat(64));
    const mail = inboundKey(newInboundBlobId());
    const { store, deleted } = fakeStore({
      // Older than any retention, but its record (say EXPORT_RETENTION_DAYS was 90 then) has not expired.
      [recorded]: new Date(now.getTime() - 80 * DAY),
      // A failed attempt, or an expired export.
      [unrecorded]: new Date(now.getTime() - 3 * DAY),
      // Being written right now: not recorded yet.
      [writing]: new Date(now.getTime() - 3_600_000),
      [mail]: new Date(0),
    });
    const { runtime, asked } = runtimeWith({ [org]: [recorded] });
    expect(await expireExports(store, runtime, 35, now, recorder().log)).toEqual({ deleted: 1, kept: 1, more: false });
    expect(deleted).toEqual([unrecorded]);
    expect(asked).toEqual([org]);
  });

  it('falls back to the age of the blob when the records cannot be read', async () => {
    const expired = exportKey(gone, 'a'.repeat(64));
    const young = exportKey(gone, 'b'.repeat(64));
    const { store, deleted } = fakeStore({
      [expired]: new Date(now.getTime() - 37 * DAY),
      [young]: new Date(now.getTime() - 20 * DAY),
    });
    const r = recorder();
    expect(await expireExports(store, runtimeWith({}).runtime, 35, now, r.log)).toEqual({ deleted: 1, kept: 1, more: false });
    expect(deleted).toEqual([expired]);
    expect(r.errors).toEqual([`[retention] export records of org ${gone} unreadable; its export blobs expire by age`]);
  });
});

describe('sweepTmpBlobs (#3341)', () => {
  const ORG = '00000000-0000-4000-8000-000000000001';
  const OTHER_ORG = '00000000-0000-4000-8000-000000000002';
  const HOUR = 3_600_000;
  const sha = (c: string) => c.repeat(64);

  it('deletes the temporary videos older than six hours, and keeps the younger ones and every blob of another prefix', async () => {
    expect(TMP_BLOB_MAX_AGE_HOURS).toBe(6);
    const { store, deleted, lists } = fakeStore({
      [tmpKey(ORG, sha('a'))]: new Date(now.getTime() - 7 * HOUR),
      [tmpKey(OTHER_ORG, sha('b'))]: new Date(now.getTime() - 30 * DAY),
      [tmpKey(ORG, sha('c'))]: new Date(now.getTime() - 5 * HOUR),
      [tmpKey(ORG, sha('d'))]: new Date(now.getTime() - 1000),
      // Never touched: a recording (org/), an export and raw inbound mail. (A key that only looks like a tmp one is never listed by a real store: the list tests of kernel-runtime.)
      [fileKey(ORG, sha('e'))]: new Date(0),
      [exportKey(ORG, sha('f'))]: new Date(0),
      [inboundKey(newInboundBlobId())]: new Date(0),
    });
    const r = recorder();
    expect(await sweepTmpBlobs(store, now, r.log)).toEqual({ deleted: 2, kept: 0, more: false });
    expect(deleted.sort()).toEqual([tmpKey(ORG, sha('a')), tmpKey(OTHER_ORG, sha('b'))].sort());
    expect(lists.every((l) => l.prefix === 'tmp/')).toBe(true);
    expect(r.lines.join('\n')).toContain('temporary video blobs deleted=2');
    expect(r.errors).toEqual([]);
  });

  it('sweeps by age alone (nothing references a tmp object), stops at its page budget with an ALERT and the next run continues', async () => {
    const blobs: Record<string, Date> = {};
    for (let i = 0; i < 5; i++) blobs[tmpKey(ORG, i.toString(16).padStart(64, '0'))] = new Date(now.getTime() - 8 * HOUR);
    const { store, deleted } = fakeStore(blobs);
    const r = recorder();
    expect(await sweepTmpBlobs(store, now, r.log, { pageSize: 2, maxPages: 1 })).toEqual({ deleted: 2, kept: 0, more: true });
    expect(r.errors.join('\n')).toContain('ALERT temporary video blobs');
    expect(await sweepTmpBlobs(store, now, r.log, { pageSize: 2, maxPages: 10 })).toMatchObject({ deleted: 3, more: false });
    expect(deleted).toHaveLength(5);
  });

  it('logs an ALERT and returns null when a delete fails, and skips a store that cannot list', async () => {
    const failing: BlobStore = {
      put: async () => 'content:x',
      get: async () => new Uint8Array(),
      delete: async () => {
        throw new Error('bucket unavailable');
      },
      list: async () => ({ blobs: [{ key: tmpKey(ORG, sha('a')), lastModified: new Date(now.getTime() - 9 * HOUR) }], next: null }),
    };
    const r = recorder();
    expect(await sweepTmpBlobs(failing, now, r.log)).toBeNull();
    expect(r.errors.join('\n')).toContain('ALERT temporary video blobs sweep failed');
    const quiet = recorder();
    const noList: BlobStore = { put: async () => 'content:x', get: async () => new Uint8Array(), delete: async () => undefined };
    expect(await sweepTmpBlobs(noList, now, quiet.log)).toBeNull();
    expect(quiet.lines.join('\n')).toContain('the blob store cannot list');
  });
});

describe('sweepOrgOrphanBlobs (#5009)', () => {
  const ORG = '00000000-0000-4000-8000-000000000001';
  const OTHER_ORG = '00000000-0000-4000-8000-000000000002';
  const HOUR = 3_600_000;
  const sha = (c: string) => c.repeat(64);

  function fakeOrgDb(referencedKeys: string[], initialCursor: string | null = null) {
    const calls: string[][] = [];
    let cursor: string | null = initialCursor;
    const compiler = new PostgresQueryCompiler();
    const db = {
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: (
          node: Parameters<PostgresQueryCompiler['compileQuery']>[0],
          queryId: Parameters<PostgresQueryCompiler['compileQuery']>[1],
        ) => compiler.compileQuery(node, queryId),
        executeQuery: async (compiled: { sql: string; parameters: readonly unknown[] }) => {
          if (compiled.sql.includes('storage_gc_cursor_get')) {
            return { rows: [{ after_key: cursor }] };
          }
          if (compiled.sql.includes('storage_gc_cursor_set')) {
            cursor = (compiled.parameters[0] as string | null | undefined) ?? null;
            return { rows: [] };
          }
          const keys = (compiled.parameters[0] as string[] | undefined) ?? [];
          calls.push([...keys]);
          const keep = new Set(referencedKeys);
          const canonical = /^org\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{64}$/;
          return { rows: keys.filter((k) => keep.has(k) || !canonical.test(k)).map((key) => ({ key })) };
        },
        withPlugins: () => db.getExecutor(),
      }),
    };
    return { db: db as unknown as Db, calls, getCursor: () => cursor };
  }

  it('deletes only unreferenced org/ blobs past the grace window and keeps live or young ones', async () => {
    expect(ORG_ORPHAN_MAX_AGE_HOURS).toBe(6);
    const oldOrphan = fileKey(ORG, sha('a'));
    const oldReferenced = fileKey(ORG, sha('b'));
    const youngUnreferenced = fileKey(OTHER_ORG, sha('c'));
    const { store, deleted, deleteCalls, lists } = fakeStore({
      [oldOrphan]: new Date(now.getTime() - 7 * HOUR),
      [oldReferenced]: new Date(now.getTime() - 30 * DAY),
      [youngUnreferenced]: new Date(now.getTime() - 5 * HOUR),
      [tmpKey(ORG, sha('d'))]: new Date(0),
      [exportKey(ORG, sha('e'))]: new Date(0),
      [inboundKey(newInboundBlobId())]: new Date(0),
    });
    const { db, calls } = fakeOrgDb([oldReferenced]);
    const r = recorder();
    expect(await sweepOrgOrphanBlobs(store, db, now, r.log)).toEqual({ deleted: 1, kept: 1, more: false });
    expect(deleted).toEqual([oldOrphan]);
    expect(deleteCalls).toEqual([{ key: oldOrphan, options: { retention: 'expire' } }]);
    expect(lists.every((l) => l.prefix === 'org/')).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.sort()).toEqual([oldOrphan, oldReferenced].sort());
    expect(calls[1]).toEqual([oldOrphan]);
    expect(r.lines.join('\n')).toContain('orphan org blobs deleted=1 kept=1');
    expect(r.errors).toEqual([]);
  });

  it('resumes across runs via persisted cursor without ALERTs or starvation past maxPages, and skips TOCTOU-refreshed keys (#5009)', async () => {
    const oldOrphan = fileKey(ORG, sha('a'));
    const { store, deleted } = fakeStore({ [oldOrphan]: new Date(0) });
    const broken = { getExecutor: () => { throw new Error('db down'); } } as unknown as Db;
    const r = recorder();
    expect(await sweepOrgOrphanBlobs(store, broken, now, r.log)).toBeNull();
    expect(deleted).toEqual([]);
    expect(r.errors.join('\n')).toContain('ALERT orphan org blobs sweep failed');

    // 5 live keys that must NOT starve past pageSize * maxPages, plus 1 orphan at the tail.
    const liveKeys = Array.from({ length: 5 }, (_, i) => fileKey(ORG, i.toString(16).padStart(64, '0')));
    const tailOrphan = fileKey(ORG, 'f'.repeat(64));
    const blobs: Record<string, Date> = { [tailOrphan]: new Date(0) };
    for (const k of liveKeys) blobs[k] = new Date(0);
    const paged = fakeStore(blobs);
    const cursorDb = fakeOrgDb(liveKeys);
    const r2 = recorder();

    // Run 1 stops at maxPages=1 (2 keys), persists cursor, does NOT emit ALERT.
    expect(await sweepOrgOrphanBlobs(paged.store, cursorDb.db, now, r2.log, { pageSize: 2, maxPages: 1 })).toEqual({ deleted: 0, kept: 2, more: true });
    expect(r2.errors).toEqual([]);
    expect(cursorDb.getCursor()).toBe(liveKeys[1]);

    // Run 2 advances from saved cursor across 2 more live keys without ALERT.
    expect(await sweepOrgOrphanBlobs(paged.store, cursorDb.db, now, r2.log, { pageSize: 2, maxPages: 1 })).toEqual({ deleted: 0, kept: 2, more: true });
    expect(r2.errors).toEqual([]);
    expect(cursorDb.getCursor()).toBe(liveKeys[3]);

    // Run 3 reaches the tail orphan (key #6), deletes it, and wraps cursor back to null.
    expect(await sweepOrgOrphanBlobs(paged.store, cursorDb.db, now, r2.log, { pageSize: 2, maxPages: 10 })).toEqual({ deleted: 1, kept: 1, more: false });
    expect(cursorDb.getCursor()).toBeNull();
    expect(paged.deleted).toEqual([tailOrphan]);
    expect(paged.lists.map((l) => l.after)).toEqual([null, liveKeys[1], liveKeys[3]]);

    // Close the list -> delete window: if an orphan's mtime is refreshed after list(), deleteIfUnmodifiedBefore skips it.
    const raceKey = fileKey(ORG, sha('9'));
    const raceBlobs: Record<string, Date> = { [raceKey]: new Date(0) };
    const racedStore = fakeStore(raceBlobs, {
      afterList: (listing) => {
        if (listing.blobs.some((b) => b.key === raceKey)) {
          raceBlobs[raceKey] = now;
        }
      },
    });
    const raceDb = fakeOrgDb([]);
    expect(await sweepOrgOrphanBlobs(racedStore.store, raceDb.db, now, recorder().log)).toEqual({ deleted: 0, kept: 0, more: false });
    expect(racedStore.deleted).toEqual([]);

    // Close the list -> delete window via DB reference as well: a key committed after the initial check is kept by the per-batch recheck.
    const lateRefKey = fileKey(ORG, sha('8'));
    const lateRefStore = fakeStore({ [lateRefKey]: new Date(0) });
    let refLookups = 0;
    const lateCompiler = new PostgresQueryCompiler();
    const lateDb = {
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: (
          node: Parameters<PostgresQueryCompiler['compileQuery']>[0],
          queryId: Parameters<PostgresQueryCompiler['compileQuery']>[1],
        ) => lateCompiler.compileQuery(node, queryId),
        executeQuery: async (compiled: { sql: string }) => {
          if (compiled.sql.includes('storage_gc_cursor_get')) return { rows: [{ after_key: null }] };
          if (compiled.sql.includes('storage_gc_cursor_set')) return { rows: [] };
          refLookups += 1;
          return { rows: refLookups === 1 ? [] : [{ key: lateRefKey }] };
        },
        withPlugins: () => lateDb.getExecutor(),
      }),
    } as unknown as Db;
    expect(await sweepOrgOrphanBlobs(lateRefStore.store, lateDb, now, recorder().log)).toEqual({ deleted: 0, kept: 1, more: false });
    expect(lateRefStore.deleted).toEqual([]);

    // Non-canonical S3 keys (e.g. console folder marker org/<uuid>/) at a page boundary advance and resume cleanly.
    const folderMarker = `org/${ORG}/`;
    const canonicalOrphan = fileKey(ORG, sha('c'));
    const markerLists: Array<string | null> = [];
    let markerDeleted: string[] = [];
    const markerStore: BlobStore = {
      put: async () => 'content:x',
      get: async () => new Uint8Array(),
      delete: async (k) => {
        markerDeleted.push(k);
      },
      list: async (_prefix, after): Promise<BlobListing> => {
        markerLists.push(after);
        if (after === null) {
          return { blobs: [{ key: folderMarker, lastModified: new Date(0) }], next: folderMarker };
        }
        return { blobs: [{ key: canonicalOrphan, lastModified: new Date(0) }], next: null };
      },
    };
    const markerDb = fakeOrgDb([]);
    expect(await sweepOrgOrphanBlobs(markerStore, markerDb.db, now, recorder().log, { pageSize: 1, maxPages: 1 })).toEqual({
      deleted: 0,
      kept: 1,
      more: true,
    });
    expect(markerDb.getCursor()).toBe(folderMarker);
    expect(markerDeleted).toEqual([]);
    expect(await sweepOrgOrphanBlobs(markerStore, markerDb.db, now, recorder().log, { pageSize: 1, maxPages: 10 })).toEqual({
      deleted: 1,
      kept: 0,
      more: false,
    });
    expect(markerDb.getCursor()).toBeNull();
    expect(markerLists).toEqual([null, folderMarker]);
    expect(markerDeleted).toEqual([canonicalOrphan]);
  });
});
