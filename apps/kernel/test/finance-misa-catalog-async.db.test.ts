// SPDX-License-Identifier: AGPL-3.0-only
// Integration tests for async MISA 5-catalog sync (Wave 33-1, Refs #13538) on real PostgreSQL 17:
// request_sync -> outbox event -> worker runMisaCatalogSyncJob -> record_sync, CAS stale-request guard
// (including replace -> merge on the exact same deduplicated fileId), empty-replace protection,
// cross-org isolation, and dead-letter failure transition across same-file retries.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import type { ExtractClient } from '@ludy/extract-contract';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, fileKey, sha256Hex, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { runMisaCatalogSyncJob } from '../src/finance-misa-catalog.ts';
import { takeDeadLetter } from '../src/dead-letter.ts';
import { jobKey } from '../src/job-keys.ts';
import { QUEUES } from '../src/jobs-schema.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const FAKE_XLSX = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const FAKE_XLSX_SHA = sha256Hex(FAKE_XLSX);
const ISSUER = 'ludy-auth';

class MemoryStore implements BlobStore {
  private readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error('missing blob');
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

const suite = ADMIN ? describe : describe.skip;

suite('MISA 5-catalog async sync DB flow (#13538)', () => {
  const dbName = `ludy_test_misa_cat_async_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  const store = new MemoryStore();

  let orgA = '';
  let orgB = '';
  let entityA = '';
  let ownerA: UserActor;
  let ownerB: UserActor;
  let fileIdA = '';
  let fileIdA2 = '';

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_test_pw_misa', ludy_worker: 'worker_test_pw_misa' });

    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    pool = createPool({ connectionString: login('ludy_app', 'app_test_pw_misa'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'worker_test_pw_misa'), max: 2 });
    db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    workerRuntime = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    const userIdA = await upsertIdentity(db, { issuer: ISSUER, subject: randomUUID(), email: 'a@misa.test', name: null });
    const userIdB = await upsertIdentity(db, { issuer: ISSUER, subject: randomUUID(), email: 'b@misa.test', name: null });
    ownerA = { type: 'user', userId: userIdA, aal: 'aal1' };
    ownerB = { type: 'user', userId: userIdB, aal: 'aal1' };

    const createdA = await createOrg(runtime, ownerA, 'Org A', randomUUID());
    const createdB = await createOrg(runtime, ownerB, 'Org B', randomUUID());
    orgA = createdA.orgId;
    orgB = createdB.orgId;

    const seed = new pg.Pool({ connectionString: adminUrl });
    try {
      const entityRow = await seed.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
        [orgA],
      );
      entityA = entityRow.rows[0]?.id ?? '';
      expect(entityA).toBeTruthy();
    } finally {
      await seed.end();
    }

    const keyA = fileKey(orgA, FAKE_XLSX_SHA);
    const genA = await store.put(keyA, FAKE_XLSX);
    const f1 = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'partners-1.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: FAKE_XLSX.byteLength,
        sha256: FAKE_XLSX_SHA,
        storageKey: keyA,
        generation: genA,
        source: 'import',
      },
      { actor: ownerA, orgId: orgA },
    );
    fileIdA = f1.fileId;

    const bytes2 = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x01]);
    const sha2 = sha256Hex(bytes2);
    const key2 = fileKey(orgA, sha2);
    const gen2 = await store.put(key2, bytes2);
    const f2 = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'partners-2.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: bytes2.byteLength,
        sha256: sha2,
        storageKey: key2,
        generation: gen2,
        source: 'import',
      },
      { actor: ownerA, orgId: orgA },
    );
    fileIdA2 = f2.fileId;
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    const adminPool = new pg.Pool({ connectionString: ADMIN });
    await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await adminPool.end();
  });

  it('completes request_sync -> worker -> record_sync, guards replace->merge on same fileId, and protects against empty replace', async () => {
    const req1 = await runtime.execute<{ syncStatus: string; requestedAt: string }>(
      'finance.misa_master_catalog.request_sync',
      { fileId: fileIdA, expectedSlot: 'partners', mode: 'merge', legalEntityId: entityA },
      { actor: ownerA, orgId: orgA },
    );
    expect(req1.syncStatus).toBe('pending');

    const extractOne = (code: string, skippedCount = 0) =>
      ({
        extract: async () => ({
          ok: true,
          kind: 'misa_catalog',
          slot: 'partners',
          detectedSlot: 'partners',
          sheetName: 'NCC',
          rows: [
            {
              rowNo: 2,
              code,
              name: `Công ty ${code}`,
              taxCode: '0312345678',
              address: null,
              unit: null,
              warehouseCode: null,
              stockAccount: null,
              parentCode: null,
              entryDate: null,
              voucherNo: null,
              debitAccount: null,
              creditAccount: null,
              amount: null,
            },
          ],
          skippedCount,
          truncated: false,
        }),
      }) as unknown as ExtractClient;

    const done = await runMisaCatalogSyncJob({
      runtime: workerRuntime,
      store,
      extract: extractOne('NCC01', 5),
      job: { orgId: orgA, legalEntityId: entityA, catalogSlot: 'partners', fileId: fileIdA, requestedAt: req1.requestedAt },
      retryCount: 0,
      retryLimit: 3,
    });
    expect(done).toEqual({ outcome: 'idle' });

    const afterFirst = await runtime.query<{ entryCount: number; skippedCount: number } | null>(
      'finance.misa_master_catalog.get',
      { catalogSlot: 'partners', legalEntityId: entityA },
      { actor: ownerA, orgId: orgA },
    );
    expect(afterFirst).toMatchObject({ entryCount: 1, skippedCount: 5 });

    // Stale replay must be ignored by CAS.
    const replay = await runMisaCatalogSyncJob({
      runtime: workerRuntime,
      store,
      extract: extractOne('NCC01'),
      job: { orgId: orgA, legalEntityId: entityA, catalogSlot: 'partners', fileId: fileIdA, requestedAt: req1.requestedAt },
      retryCount: 0,
      retryLimit: 3,
    });
    expect(replay).toEqual({ outcome: 'skipped' });

    // Queue replace then immediately re-queue merge on the EXACT same fileId: stale replace job must be skipped.
    const reqReplace = await runtime.execute<{ requestedAt: string }>(
      'finance.misa_master_catalog.request_sync',
      { fileId: fileIdA, expectedSlot: 'partners', mode: 'replace', legalEntityId: entityA },
      { actor: ownerA, orgId: orgA },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    const reqMerge = await runtime.execute<{ requestedAt: string }>(
      'finance.misa_master_catalog.request_sync',
      { fileId: fileIdA, expectedSlot: 'partners', mode: 'merge', legalEntityId: entityA },
      { actor: ownerA, orgId: orgA },
    );
    const staleReplace = await runMisaCatalogSyncJob({
      runtime: workerRuntime,
      store,
      extract: extractOne('NCC_STALE'),
      job: { orgId: orgA, legalEntityId: entityA, catalogSlot: 'partners', fileId: fileIdA, requestedAt: reqReplace.requestedAt },
      retryCount: 0,
      retryLimit: 3,
    });
    expect(staleReplace).toEqual({ outcome: 'skipped' });
    const latestMerge = await runMisaCatalogSyncJob({
      runtime: workerRuntime,
      store,
      extract: extractOne('NCC02', 3),
      job: { orgId: orgA, legalEntityId: entityA, catalogSlot: 'partners', fileId: fileIdA, requestedAt: reqMerge.requestedAt },
      retryCount: 0,
      retryLimit: 3,
    });
    expect(latestMerge).toEqual({ outcome: 'idle' });

    // Empty replace must record failed without wiping existing rows (both NCC01 and NCC02 remain).
    const reqEmpty = await runtime.execute<{ requestedAt: string }>(
      'finance.misa_master_catalog.request_sync',
      { fileId: fileIdA2, expectedSlot: 'partners', mode: 'replace', legalEntityId: entityA },
      { actor: ownerA, orgId: orgA },
    );
    const extractEmpty = {
      extract: async () => ({
        ok: true,
        kind: 'misa_catalog',
        slot: 'partners',
        detectedSlot: 'partners',
        sheetName: 'NCC',
        rows: [],
        skippedCount: 2,
        truncated: false,
      }),
    } as unknown as ExtractClient;
    const failed = await runMisaCatalogSyncJob({
      runtime: workerRuntime,
      store,
      extract: extractEmpty,
      job: { orgId: orgA, legalEntityId: entityA, catalogSlot: 'partners', fileId: fileIdA2, requestedAt: reqEmpty.requestedAt },
      retryCount: 0,
      retryLimit: 3,
    });
    expect(failed).toEqual({ outcome: 'failed' });

    const list = await runtime.query<Array<{ catalogSlot: string; entryCount: number; skippedCount: number; syncStatus: string; syncErrorCode: string | null }>>(
      'finance.misa_master_catalog.list',
      { legalEntityId: entityA, includeEntries: false },
      { actor: ownerA, orgId: orgA },
    );
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      catalogSlot: 'partners',
      entryCount: 2,
      // Failed empty-replace must not overwrite the previously persisted skippedCount (3).
      skippedCount: 3,
      syncStatus: 'failed',
      syncErrorCode: 'MISA_CATALOG_EMPTY_REPLACE',
    });

    // Truncated merge must fail cleanly without dropping rows or overwriting existing catalog entries.
    const reqTrunc = await runtime.execute<{ requestedAt: string }>(
      'finance.misa_master_catalog.request_sync',
      { fileId: fileIdA2, expectedSlot: 'partners', mode: 'merge', legalEntityId: entityA },
      { actor: ownerA, orgId: orgA },
    );
    const extractTrunc = {
      extract: async () => ({
        ok: true,
        kind: 'misa_catalog',
        slot: 'partners',
        detectedSlot: 'partners',
        sheetName: 'NCC',
        rows: [
          {
            rowNo: 2,
            code: 'NCC99',
            name: 'Công ty Trunc',
            taxCode: null,
            address: null,
            unit: null,
            warehouseCode: null,
            stockAccount: null,
            parentCode: null,
            entryDate: null,
            voucherNo: null,
            debitAccount: null,
            creditAccount: null,
            amount: null,
          },
        ],
        skippedCount: 0,
        truncated: true,
      }),
    } as unknown as ExtractClient;
    expect(
      await runMisaCatalogSyncJob({
        runtime: workerRuntime,
        store,
        extract: extractTrunc,
        job: { orgId: orgA, legalEntityId: entityA, catalogSlot: 'partners', fileId: fileIdA2, requestedAt: reqTrunc.requestedAt },
        retryCount: 0,
        retryLimit: 3,
      }),
    ).toEqual({ outcome: 'failed' });
    const afterTrunc = await runtime.query<{ entryCount: number; syncStatus: string; syncErrorCode: string | null } | null>(
      'finance.misa_master_catalog.get',
      { catalogSlot: 'partners', legalEntityId: entityA },
      { actor: ownerA, orgId: orgA },
    );
    expect(afterTrunc).toMatchObject({
      entryCount: 2,
      syncStatus: 'failed',
      syncErrorCode: 'MISA_CATALOG_TRUNCATED',
    });
  });

  it('isolates org B from org A files and handles repeated dead-letter retries on the same fileId', async () => {
    await expect(
      runtime.execute(
        'finance.misa_master_catalog.request_sync',
        { fileId: fileIdA, expectedSlot: 'partners', mode: 'merge' },
        { actor: ownerB, orgId: orgB },
      ),
    ).rejects.toMatchObject({ status: 404 });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const req = await runtime.execute<{ requestedAt: string }>(
        'finance.misa_master_catalog.request_sync',
        { fileId: fileIdA, expectedSlot: 'items', mode: 'merge', legalEntityId: entityA },
        { actor: ownerA, orgId: orgA },
      );
      await takeDeadLetter(workerRuntime, {
        id: randomUUID(),
        sourceName: QUEUES.misaCatalogSync,
        sourceId: randomUUID(),
        sourceRetryCount: 3,
        singletonKey: jobKey(orgA, QUEUES.misaCatalogSync, `${entityA}:items:${fileIdA}:${req.requestedAt}`),
        groupId: null,
        data: {
          orgId: orgA,
          legalEntityId: entityA,
          catalogSlot: 'items',
          fileId: fileIdA,
          requestedAt: req.requestedAt,
        },
      });
      const slot = await runtime.query<{ syncStatus: string; syncErrorCode: string | null } | null>(
        'finance.misa_master_catalog.get',
        { catalogSlot: 'items', legalEntityId: entityA },
        { actor: ownerA, orgId: orgA },
      );
      expect(slot).toMatchObject({
        syncStatus: 'failed',
        syncErrorCode: 'MISA_CATALOG_SYNC_DEAD_LETTER',
      });
    }
  });

  it('rejects erased files up front in request_sync', async () => {
    const erasedBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x09]);
    const erasedSha = sha256Hex(erasedBytes);
    const erasedKey = fileKey(orgA, erasedSha);
    const erasedGen = await store.put(erasedKey, erasedBytes);
    const erasedFile = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'erased.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: erasedBytes.byteLength,
        sha256: erasedSha,
        storageKey: erasedKey,
        generation: erasedGen,
        source: 'import',
      },
      { actor: ownerA, orgId: orgA },
    );
    const adminPool = new pg.Pool({ connectionString: adminUrl });
    try {
      // file_erased_guard is ENABLE ALWAYS for non-hr_evidence files; disable briefly on this throwaway DB to test defense-in-depth.
      await adminPool.query(`ALTER TABLE ludy_kernel.file DISABLE TRIGGER file_erased_guard`);
      try {
        await adminPool.query(
          `UPDATE ludy_kernel.file SET erased_at = pg_catalog.now() WHERE org_id = $1 AND id = $2`,
          [orgA, erasedFile.fileId],
        );
      } finally {
        await adminPool.query(`ALTER TABLE ludy_kernel.file ENABLE ALWAYS TRIGGER file_erased_guard`);
      }
      await expect(
        runtime.execute(
          'finance.misa_master_catalog.request_sync',
          { fileId: erasedFile.fileId, expectedSlot: 'units', mode: 'merge', legalEntityId: entityA },
          { actor: ownerA, orgId: orgA },
        ),
      ).rejects.toMatchObject({ code: 'MISA_CATALOG_FILE_MISSING', status: 404 });
    } finally {
      await adminPool.end();
    }
  });

  it('recovers stale pending rows (>15 min) and rejects the ancient worker job via CAS', async () => {
    const adminPool = new pg.Pool({ connectionString: adminUrl });
    try {
      const staleReq = await runtime.execute<{ requestedAt: string }>(
        'finance.misa_master_catalog.request_sync',
        { fileId: fileIdA, expectedSlot: 'units', mode: 'merge', legalEntityId: entityA },
        { actor: ownerA, orgId: orgA },
      );
      await adminPool.query(
        `UPDATE ludy_finance.misa_master_catalog
         SET sync_requested_at = pg_catalog.now() - interval '20 minutes'
         WHERE org_id = $1 AND legal_entity_id = $2 AND catalog_slot = 'units'`,
        [orgA, entityA],
      );
      const recoveredReq = await runtime.execute<{ syncStatus: string; requestedAt: string }>(
        'finance.misa_master_catalog.request_sync',
        { fileId: fileIdA2, expectedSlot: 'units', mode: 'merge', legalEntityId: entityA },
        { actor: ownerA, orgId: orgA },
      );
      expect(recoveredReq.syncStatus).toBe('pending');
      expect(new Date(recoveredReq.requestedAt).getTime()).toBeGreaterThan(new Date(staleReq.requestedAt).getTime());

      const audit = await adminPool.query<{ detail: { recovered_stale_pending?: boolean } }>(
        `SELECT detail FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'finance.misa_master_catalog.request_sync'
         ORDER BY occurred_at DESC, id DESC LIMIT 1`,
        [orgA],
      );
      expect(audit.rows[0]?.detail.recovered_stale_pending).toBe(true);

      // The old stale worker job must fail CAS and be skipped.
      const skipped = await runMisaCatalogSyncJob({
        runtime: workerRuntime,
        store,
        extract: { extract: async () => ({ ok: true, kind: 'misa_catalog', slot: 'units', detectedSlot: 'units', sheetName: 'DVT', rows: [], skippedCount: 0, truncated: false }) } as unknown as ExtractClient,
        job: { orgId: orgA, legalEntityId: entityA, catalogSlot: 'units', fileId: fileIdA, requestedAt: staleReq.requestedAt },
        retryCount: 0,
        retryLimit: 3,
      });
      expect(skipped).toEqual({ outcome: 'skipped' });
    } finally {
      await adminPool.end();
    }
  });
});
