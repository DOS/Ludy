// SPDX-License-Identifier: AGPL-3.0-only
// Integration tests for async MISA 5-catalog sync (Wave 33-1, Refs #13538) on real PostgreSQL 17:
// request_sync -> outbox event -> worker runMisaCatalogSyncJob -> record_sync, CAS stale-file guard,
// empty-replace protection, cross-org isolation, and dead-letter failure transition.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import type { ExtractClient } from '@ludy/extract-contract';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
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
  let db: Db;
  let runtime: Runtime;
  const store = new MemoryStore();

  let orgA = '';
  let orgB = '';
  let entityA = '';
  let ownerA: UserActor;
  let ownerB: UserActor;
  let fileIdA = '';
  let fileIdA2 = '';

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    const adminPool = new pg.Pool({ connectionString: ADMIN });
    await adminPool.query(`CREATE DATABASE "${dbName}"`);
    await adminPool.end();

    await migrate({ url: adminUrl, dir: MIGRATIONS });
    const appPwd = 'app_test_pw_misa';
    const workerPwd = 'worker_test_pw_misa';
    await setRolePasswords({ url: adminUrl, passwords: { app: appPwd, worker: workerPwd } });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = appPwd;
    pool = createPool(appUrl.toString());
    db = createDb(pool);
    runtime = new Runtime({
      db,
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries, ...financeQueries],
      manifests: TEST_MANIFESTS,
    });

    const seed = new pg.Pool({ connectionString: adminUrl });
    const userIdA = randomUUID();
    const userIdB = randomUUID();
    orgA = randomUUID();
    orgB = randomUUID();
    entityA = randomUUID();
    ownerA = { type: 'user', userId: userIdA, aal: 'aal1' };
    ownerB = { type: 'user', userId: userIdB, aal: 'aal1' };

    await seed.query(`INSERT INTO ludy_kernel.tenant (org_id, slug, name) VALUES ($1, 'misa-a', 'Org A'), ($2, 'misa-b', 'Org B')`, [orgA, orgB]);
    await seed.query(`INSERT INTO ludy_kernel.user_account (id, auth_subject, email) VALUES ($1, $2, 'a@misa.test'), ($3, $4, 'b@misa.test')`, [userIdA, randomUUID(), userIdB, randomUUID()]);
    await seed.query(`INSERT INTO ludy_kernel.membership (org_id, user_id, role) VALUES ($1, $2, 'owner'), ($3, $4, 'owner')`, [orgA, userIdA, orgB, userIdB]);
    await seed.query(`INSERT INTO ludy_kernel.legal_entity (org_id, id, name, is_default) VALUES ($1, $2, 'Entity A', true), ($3, $4, 'Entity B', true)`, [orgA, entityA, orgB, randomUUID()]);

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
    await seed.end();
  });

  afterAll(async () => {
    await pool?.end();
    const adminPool = new pg.Pool({ connectionString: ADMIN });
    await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await adminPool.end();
  });

  it('completes request_sync -> worker -> record_sync and preserves rows on empty replace', async () => {
    const req = await runtime.execute<{ syncStatus: string }>(
      'finance.misa_master_catalog.request_sync',
      { fileId: fileIdA, expectedSlot: 'partners', mode: 'merge', legalEntityId: entityA },
      { actor: ownerA, orgId: orgA },
    );
    expect(req.syncStatus).toBe('pending');

    const extractOk = {
      extract: async () => ({
        ok: true,
        kind: 'misa_catalog',
        slot: 'partners',
        detectedSlot: 'partners',
        sheetName: 'NCC',
        rows: [
          {
            rowNo: 2,
            code: 'NCC01',
            name: 'Công ty A',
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
        skippedCount: 0,
        truncated: false,
      }),
    } as unknown as ExtractClient;

    const done = await runMisaCatalogSyncJob({
      runtime,
      store,
      extract: extractOk,
      job: { orgId: orgA, legalEntityId: entityA, catalogSlot: 'partners', fileId: fileIdA },
      retryCount: 0,
      retryLimit: 3,
    });
    expect(done).toEqual({ outcome: 'idle' });

    // Stale replay must be ignored by CAS.
    const replay = await runMisaCatalogSyncJob({
      runtime,
      store,
      extract: extractOk,
      job: { orgId: orgA, legalEntityId: entityA, catalogSlot: 'partners', fileId: fileIdA },
      retryCount: 0,
      retryLimit: 3,
    });
    expect(replay).toEqual({ outcome: 'skipped' });

    // Empty replace must record failed without wiping existing rows.
    await runtime.execute(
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
      runtime,
      store,
      extract: extractEmpty,
      job: { orgId: orgA, legalEntityId: entityA, catalogSlot: 'partners', fileId: fileIdA2 },
      retryCount: 0,
      retryLimit: 3,
    });
    expect(failed).toEqual({ outcome: 'failed' });

    const list = await runtime.query<Array<{ catalogSlot: string; entryCount: number; syncStatus: string; syncErrorCode: string | null }>>(
      'finance.misa_master_catalog.list',
      { legalEntityId: entityA, includeEntries: false },
      { actor: ownerA, orgId: orgA },
    );
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      catalogSlot: 'partners',
      entryCount: 1,
      syncStatus: 'failed',
      syncErrorCode: 'MISA_CATALOG_EMPTY_REPLACE',
    });
  });

  it('isolates org B from org A pending files and transitions dead-lettered jobs to failed', async () => {
    await expect(
      runtime.execute(
        'finance.misa_master_catalog.request_sync',
        { fileId: fileIdA, expectedSlot: 'partners', mode: 'merge' },
        { actor: ownerB, orgId: orgB },
      ),
    ).rejects.toMatchObject({ status: 404 });

    await runtime.execute(
      'finance.misa_master_catalog.request_sync',
      { fileId: fileIdA, expectedSlot: 'items', mode: 'merge', legalEntityId: entityA },
      { actor: ownerA, orgId: orgA },
    );
    await takeDeadLetter(runtime, {
      id: randomUUID(),
      sourceName: QUEUES.misaCatalogSync,
      sourceId: randomUUID(),
      sourceRetryCount: 3,
      singletonKey: jobKey(orgA, QUEUES.misaCatalogSync, `${entityA}:items:${fileIdA}`),
      groupId: null,
      data: { orgId: orgA, legalEntityId: entityA, catalogSlot: 'items', fileId: fileIdA },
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
  });
});
