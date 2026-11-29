// The inbound blob sweep (issue #212) on a real PostgreSQL 17 with the pg-boss schema and local disk: an old raw
// message is deleted only when no inbound_pending row and no live job of the inbound queue references it. Set
// LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; the run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { BlobNotFoundError, LocalDiskStore, Runtime, contentGeneration, fileKey, inboundKey, newInboundBlobId, sha256Hex } from '@ludy/kernel-runtime';
import { INBOUND_BLOB_MAX_AGE_DAYS, ORG_ORPHAN_MAX_AGE_HOURS, sweepInboundBlobs, sweepOrgOrphanBlobs } from '../src/retention.ts';
import { QUEUES } from '../src/jobs-schema.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('inbound blob sweep on PostgreSQL (#212)', () => {
  const dbName = `ludy_test_blob_sweep_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let root = '';
  let store: LocalDiskStore;
  const silent = { log: () => {}, error: () => {} };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  // A raw message stored the way the API stores it, last modified `days` ago.
  async function storedMail(days: number): Promise<{ id: string; key: string; sha256: string }> {
    const id = newInboundBlobId();
    const bytes = new TextEncoder().encode(`From: a@example.com\r\nSubject: ${id}\r\n\r\nhello`);
    await store.put(inboundKey(id), bytes);
    const when = new Date(Date.now() - days * 86_400_000);
    await utimes(join(root, inboundKey(id)), when, when);
    return { id, key: inboundKey(id), sha256: sha256Hex(bytes) };
  }

  const exists = async (key: string) =>
    store.get(key).then(
      () => true,
      (error: unknown) => {
        if (error instanceof BlobNotFoundError) return false;
        throw error;
      },
    );

  const job = (blobId: string, state: string) =>
    admin((c) =>
      c.query(`INSERT INTO ludy_jobs.job (name, data, state, singleton_key) VALUES ($1, $2, $3::ludy_jobs.job_state, $4)`, [
        QUEUES.inbound,
        { blobId, sha256: 'x', sizeBytes: 1, recipient: null },
        state,
        blobId,
      ]),
    );

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const rootClient = new pg.Client({ connectionString: ADMIN });
    await rootClient.connect();
    await rootClient.query(`CREATE DATABASE ${dbName}`);
    await rootClient.end();
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const loginUrl = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    appPool = createPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 2 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 2 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);
    root = await mkdtemp(join(tmpdir(), 'crove-blob-sweep-'));
    store = new LocalDiskStore(root);
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (root) await rm(root, { recursive: true, force: true });
    if (!ADMIN) return;
    const rootClient = new pg.Client({ connectionString: ADMIN });
    await rootClient.connect();
    await rootClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootClient.end();
  });

  it('deletes only old raw mail that no pending row or live job references', async () => {
    const old = INBOUND_BLOB_MAX_AGE_DAYS + 5;
    // Stored by the API and not claimed yet.
    const pending = await storedMail(old);
    const enqueued = await sql<{ ok: boolean }>`
      SELECT ludy_kernel.inbound_enqueue(${pending.id}, ${pending.sha256}, ${10}::bigint, ${'in@x.test'}) AS ok`.execute(appDb);
    expect(enqueued.rows[0]?.ok).toBe(true);
    // Claimed and queued, waiting or being retried or running.
    const queued = await storedMail(old);
    await job(queued.id, 'created');
    const retrying = await storedMail(old);
    await job(retrying.id, 'retry');
    const running = await storedMail(old);
    await job(running.id, 'active');
    // Leftovers: the last attempt failed, a finished job whose delete was lost, and mail nobody knows.
    const failed = await storedMail(old);
    await job(failed.id, 'failed');
    const completed = await storedMail(old);
    await job(completed.id, 'completed');
    const orphan = await storedMail(old);
    // Young leftovers stay, whatever references them.
    const young = await storedMail(INBOUND_BLOB_MAX_AGE_DAYS - 1);

    const result = await sweepInboundBlobs(store, workerDb, new Date(), silent, { pageSize: 3 });
    expect(result).toEqual({ deleted: 3, kept: 4, more: false });
    for (const kept of [pending, queued, retrying, running, young]) expect(await exists(kept.key)).toBe(true);
    for (const gone of [failed, completed, orphan]) expect(await exists(gone.key)).toBe(false);

    // Once its row is claimed and its job finished, the pending message goes on the next run.
    await sql`SELECT * FROM ludy_kernel.inbound_claim(100)`.execute(workerDb);
    await expect(sweepInboundBlobs(store, workerDb, new Date(), silent)).resolves.toEqual({ deleted: 1, kept: 3, more: false });
    expect(await exists(pending.key)).toBe(false);
  });

  it('keeps the pending check to the worker', async () => {
    const { rows } = await admin((c) =>
      c.query<{ role: string }>(
        `SELECT r AS role FROM unnest(ARRAY['ludy_app', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_worker']) r
         WHERE has_function_privilege(r, 'ludy_kernel.inbound_pending_blobs(text[])', 'EXECUTE')`,
      ),
    );
    expect(rows.map((r) => r.role)).toEqual(['ludy_worker']);
    await expect(sql`SELECT ludy_kernel.inbound_pending_blobs(ARRAY['x'])`.execute(appDb)).rejects.toThrow(/permission denied/);
    await expect(sql`SELECT ludy_kernel.inbound_pending_blobs(array_fill('x'::text, ARRAY[10001]))`.execute(workerDb)).rejects.toThrow(/TOO_MANY_BLOB_IDS/);
  });

  it('sweeps only old unreferenced org/ blobs and restricts org_referenced_blobs and cursor helpers to ludy_worker (#5009)', async () => {
    const { rows } = await admin((c) =>
      c.query<{ role: string }>(
        `SELECT r AS role FROM unnest(ARRAY['ludy_app', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_worker']) r
         WHERE has_function_privilege(r, 'ludy_kernel.org_referenced_blobs(text[])', 'EXECUTE')`,
      ),
    );
    expect(rows.map((r) => r.role)).toEqual(['ludy_worker']);
    const { rows: cursorGetRoles } = await admin((c) =>
      c.query<{ role: string }>(
        `SELECT r AS role FROM unnest(ARRAY['ludy_app', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_worker']) r
         WHERE has_function_privilege(r, 'ludy_kernel.storage_gc_cursor_get(text)', 'EXECUTE')`,
      ),
    );
    expect(cursorGetRoles.map((r) => r.role)).toEqual(['ludy_worker']);
    const { rows: cursorSetRoles } = await admin((c) =>
      c.query<{ role: string }>(
        `SELECT r AS role FROM unnest(ARRAY['ludy_app', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_worker']) r
         WHERE has_function_privilege(r, 'ludy_kernel.storage_gc_cursor_set(text, text)', 'EXECUTE')`,
      ),
    );
    expect(cursorSetRoles.map((r) => r.role)).toEqual(['ludy_worker']);

    await expect(sql`SELECT ludy_kernel.org_referenced_blobs(ARRAY['x'])`.execute(appDb)).rejects.toThrow(/permission denied/);
    await expect(sql`SELECT ludy_kernel.storage_gc_cursor_get('org/')`.execute(appDb)).rejects.toThrow(/permission denied/);
    await expect(sql`SELECT ludy_kernel.storage_gc_cursor_set('org/', NULL)`.execute(appDb)).rejects.toThrow(/permission denied/);
    await expect(sql`SELECT prefix FROM ludy_kernel.storage_gc_cursor`.execute(workerDb)).rejects.toThrow(/permission denied/);
    await expect(sql`SELECT ludy_kernel.org_referenced_blobs(array_fill('x'::text, ARRAY[10001]))`.execute(workerDb)).rejects.toThrow(/TOO_MANY_BLOB_KEYS/);

    // NULL elements in p_keys never leak NULL back out of SETOF text.
    const { rows: nullSafeRows } = await sql<{ key: string | null }>`
      SELECT ludy_kernel.org_referenced_blobs(ARRAY[NULL::text, 'bad-key']) AS key
    `.execute(workerDb);
    expect(nullSafeRows.map((r) => r.key)).toEqual(['bad-key']);

    const runtime = new Runtime(appDb, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register({
      commands: kernelCommands,
      queries: kernelQueries({ inboundDomain: null }),
    });
    const userId = await upsertIdentity(appDb, {
      issuer: 'blob-sweep',
      subject: 'owner',
      email: 'sweep@example.com',
      name: 'Sweep Owner',
    });
    const actor = { type: 'user' as const, userId, sessionId: randomUUID(), aal: 'aal1' as const };
    const { orgId } = await createOrg(runtime, actor, 'Org Sweep Test');

    const liveBytes = new TextEncoder().encode('live-referenced-org-blob');
    const orphanBytes = new TextEncoder().encode('old-unreferenced-org-orphan');
    const youngBytes = new TextEncoder().encode('young-inflight-org-blob');
    const extraOrphanBytes = new TextEncoder().encode('second-old-unreferenced-org-orphan');
    const liveSha = sha256Hex(liveBytes);
    const orphanSha = sha256Hex(orphanBytes);
    const youngSha = sha256Hex(youngBytes);
    const extraSha = sha256Hex(extraOrphanBytes);
    const liveKey = fileKey(orgId, liveSha);
    const orphanKey = fileKey(orgId, orphanSha);
    const youngKey = fileKey(orgId, youngSha);
    const extraKey = fileKey(orgId, extraSha);

    await store.put(liveKey, liveBytes);
    await store.put(orphanKey, orphanBytes);
    await store.put(youngKey, youngBytes);
    await store.put(extraKey, extraOrphanBytes);

    await runtime.execute(
      'kernel.file.ingest',
      {
        filename: 'live.txt',
        contentType: 'text/plain',
        sizeBytes: liveBytes.byteLength,
        sha256: liveSha,
        storageKey: liveKey,
        generation: contentGeneration(liveSha),
        source: 'upload',
      },
      { actor, orgId },
    );

    const oldWhen = new Date(Date.now() - (ORG_ORPHAN_MAX_AGE_HOURS + 2) * 3_600_000);
    await utimes(join(root, liveKey), oldWhen, oldWhen);
    await utimes(join(root, orphanKey), oldWhen, oldWhen);
    await utimes(join(root, extraKey), oldWhen, oldWhen);
    const youngWhen = new Date(Date.now() - (ORG_ORPHAN_MAX_AGE_HOURS - 1) * 3_600_000);
    await utimes(join(root, youngKey), youngWhen, youngWhen);

    // Paged sweep stops at maxPages=1, saves its resumable cursor in Postgres, and resumes until next === null.
    const pagedFirst = await sweepOrgOrphanBlobs(store, workerDb, new Date(), silent, { pageSize: 2, maxPages: 1 });
    expect(pagedFirst?.more).toBe(true);
    const { rows: midCursor } = await sql<{ c: string | null }>`SELECT ludy_kernel.storage_gc_cursor_get('org/') AS c`.execute(workerDb);
    expect(midCursor[0]?.c).toEqual(expect.stringMatching(/^org\//));

    const pagedRest = await sweepOrgOrphanBlobs(store, workerDb, new Date(), silent, { pageSize: 2, maxPages: 10 });
    expect(pagedRest?.more).toBe(false);
    expect((pagedFirst?.deleted ?? 0) + (pagedRest?.deleted ?? 0)).toBe(2);
    expect((pagedFirst?.kept ?? 0) + (pagedRest?.kept ?? 0)).toBe(1);
    const { rows: endCursor } = await sql<{ c: string | null }>`SELECT ludy_kernel.storage_gc_cursor_get('org/') AS c`.execute(workerDb);
    expect(endCursor[0]?.c ?? null).toBeNull();
    expect(await exists(liveKey)).toBe(true);
    expect(await exists(youngKey)).toBe(true);
    expect(await exists(orphanKey)).toBe(false);
    expect(await exists(extraKey)).toBe(false);

    // Once the young blob ages past the grace window without a DB reference, the next sweep deletes it while still keeping liveKey.
    await utimes(join(root, youngKey), oldWhen, oldWhen);
    const second = await sweepOrgOrphanBlobs(store, workerDb, new Date(), silent);
    expect(second).toEqual({ deleted: 1, kept: 1, more: false });
    expect(await exists(liveKey)).toBe(true);
    expect(await exists(youngKey)).toBe(false);
  });
});
