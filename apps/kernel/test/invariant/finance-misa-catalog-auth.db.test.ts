// SPDX-License-Identifier: AGPL-3.0-only
// Authorization, tenancy, and DB privilege invariants for MISA 5-catalog sync (#13538, #13596):
// - member and viewer get 403 FORBIDDEN on finance.misa_master_catalog.{request_sync, clear} (and system too).
// - finance.misa_master_catalog.{source, record_sync} are strictly system-only (every human role gets 403 FORBIDDEN).
// - Cross-org RLS isolation across runtime queries/commands and direct ludy_app SQL reads/deletes.
// - ludy_tenant column-level GRANT UPDATE refusal on immutable columns:
//   org_id, id, legal_entity_id, catalog_slot, created_at.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { fileKey, Runtime, sha256Hex } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { enterUser } from './fixtures/context-token.ts';
import {
  createDbPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'finance.misa_master_catalog' };
const FAKE_XLSX = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const FAKE_XLSX_SHA = sha256Hex(FAKE_XLSX);
const IMMUTABLE_COLUMNS = ['org_id', 'id', 'legal_entity_id', 'catalog_slot', 'created_at'] as const;
const suite = ADMIN ? describe : describe.skip;

suite('finance.misa_master_catalog authorization, tenancy & privilege invariants (#13538, #13596)', () => {
  const dbName = `ludy_inv_misa_catalog_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function withAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) =>
    upsertIdentity(createDb(pool), {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@misa-catalog-inv.test`,
      name: null,
    });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(username) : username;
      url.password = password;
      return url.toString();
    };
    pool = createDbPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 }, dbIds);
    const register = (targetPool: pg.Pool) =>
      new Runtime(createDb(targetPool), { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
    rt = register(pool);
    workerRt = register(workerPool);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('enforces manager-only request_sync/clear, system-only source/record_sync, cross-org RLS, and immutable column UPDATE grants', async () => {
    const ownerA = await person('owner-a');
    const adminA = await person('admin-a');
    const memberA = await person('member-a');
    const viewerA = await person('viewer-a');
    const ownerB = await person('owner-b');

    const orgA = await createOrg(rt, asUser(ownerA), `MisaInvA ${randomUUID().slice(0, 6)}`);
    const orgB = await createOrg(rt, asUser(ownerB), `MisaInvB ${randomUUID().slice(0, 6)}`);

    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgA.orgId, adminA, memberA, viewerA],
      ),
    );

    const entityA = await withAdmin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1',
            [orgA.orgId],
          )
        ).rows[0]?.id as string,
    );

    const keyA = fileKey(orgA.orgId, FAKE_XLSX_SHA);
    const ingested = await rt.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'partners.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: FAKE_XLSX.byteLength,
        sha256: FAKE_XLSX_SHA,
        storageKey: keyA,
        generation: `content:${FAKE_XLSX_SHA}`,
        source: 'import',
      },
      { actor: asUser(ownerA), orgId: orgA.orgId },
    );
    const fileIdA = ingested.fileId;

    // 1. member, viewer, and system actors are refused 403 on request_sync and clear.
    for (const actor of [asUser(memberA), asUser(viewerA), SYSTEM]) {
      const targetRt = actor.type === 'system' ? workerRt : rt;
      await expect(
        targetRt.execute(
          'finance.misa_master_catalog.request_sync',
          { fileId: fileIdA, expectedSlot: 'partners', mode: 'merge', legalEntityId: entityA },
          { actor, orgId: orgA.orgId },
        ),
      ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

      await expect(
        targetRt.execute(
          'finance.misa_master_catalog.clear',
          { catalogSlot: 'partners', legalEntityId: entityA },
          { actor, orgId: orgA.orgId },
        ),
      ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    }

    // 2. source and record_sync are strictly system-only (owner, admin, member, viewer all get 403).
    for (const user of [ownerA, adminA, memberA, viewerA]) {
      await expect(
        rt.query(
          'finance.misa_master_catalog.source',
          { legalEntityId: entityA, catalogSlot: 'partners', fileId: fileIdA },
          { actor: asUser(user), orgId: orgA.orgId },
        ),
      ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

      await expect(
        rt.execute(
          'finance.misa_master_catalog.record_sync',
          {
            legalEntityId: entityA,
            catalogSlot: 'partners',
            fileId: fileIdA,
            outcome: 'failed',
            errorCode: 'FORBIDDEN_ATTEMPT',
            errorMessage: 'Must be refused for user actors',
          },
          { actor: asUser(user), orgId: orgA.orgId },
        ),
      ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    }

    // 3. Positive control: ownerA queues sync, worker reads source under system context.
    const req = await rt.execute<{ syncStatus: string; requestedAt: string }>(
      'finance.misa_master_catalog.request_sync',
      { fileId: fileIdA, expectedSlot: 'partners', mode: 'merge', legalEntityId: entityA },
      { actor: asUser(ownerA), orgId: orgA.orgId },
    );
    expect(req.syncStatus).toBe('pending');

    const srcA = await workerRt.query<{ pending: boolean; fileId: string } | null>(
      'finance.misa_master_catalog.source',
      { legalEntityId: entityA, catalogSlot: 'partners', fileId: fileIdA },
      { actor: SYSTEM, orgId: orgA.orgId },
    );
    expect(srcA).toMatchObject({ pending: true, fileId: fileIdA });

    // 4. Cross-org RLS isolation across commands, queries, system worker calls, and direct SQL.
    await expect(
      rt.execute(
        'finance.misa_master_catalog.request_sync',
        { fileId: fileIdA, expectedSlot: 'partners', mode: 'merge' },
        { actor: asUser(ownerB), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      rt.execute(
        'finance.misa_master_catalog.request_sync',
        { fileId: fileIdA, expectedSlot: 'partners', mode: 'merge', legalEntityId: entityA },
        { actor: asUser(ownerB), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    await expect(
      rt.execute(
        'finance.misa_master_catalog.clear',
        { catalogSlot: 'partners', legalEntityId: entityA },
        { actor: asUser(ownerB), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    const crossList = await rt.query<unknown[]>(
      'finance.misa_master_catalog.list',
      { includeEntries: false },
      { actor: asUser(ownerB), orgId: orgB.orgId },
    );
    expect(crossList).toEqual([]);

    const crossSource = await workerRt.query(
      'finance.misa_master_catalog.source',
      { legalEntityId: entityA, catalogSlot: 'partners', fileId: fileIdA },
      { actor: SYSTEM, orgId: orgB.orgId },
    );
    expect(crossSource).toBeNull();

    const crossRecord = await workerRt.execute<{ applied: boolean; status: string }>(
      'finance.misa_master_catalog.record_sync',
      {
        legalEntityId: entityA,
        catalogSlot: 'partners',
        fileId: fileIdA,
        requestedAt: req.requestedAt,
        outcome: 'failed',
        errorCode: 'CROSS_ORG_ATTEMPT',
        errorMessage: 'Must not affect org A',
      },
      { actor: SYSTEM, orgId: orgB.orgId },
    );
    expect(crossRecord).toEqual({ applied: false, status: 'stale' });

    // orgA's slot remains pending and untouched.
    const stillPending = await rt.query<{ syncStatus: string } | null>(
      'finance.misa_master_catalog.get',
      { catalogSlot: 'partners', legalEntityId: entityA },
      { actor: asUser(ownerA), orgId: orgA.orgId },
    );
    expect(stillPending).toMatchObject({ syncStatus: 'pending' });

    const rowIdA = await withAdmin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            'SELECT id FROM ludy_finance.misa_master_catalog WHERE org_id = $1 AND legal_entity_id = $2 AND catalog_slot = $3',
            [orgA.orgId, entityA, 'partners'],
          )
        ).rows[0]?.id as string,
    );

    const clientB = await pool.connect();
    try {
      await clientB.query('BEGIN');
      await enterUser(clientB, ownerB, orgB.orgId);
      const seenByB = await clientB.query('SELECT id FROM ludy_finance.misa_master_catalog WHERE id = $1', [rowIdA]);
      expect(seenByB.rows).toHaveLength(0);
      const updatedByB = await clientB.query(
        `UPDATE ludy_finance.misa_master_catalog SET sync_status = 'failed' WHERE id = $1`,
        [rowIdA],
      );
      expect(updatedByB.rowCount).toBe(0);
      const deletedByB = await clientB.query('DELETE FROM ludy_finance.misa_master_catalog WHERE id = $1', [rowIdA]);
      expect(deletedByB.rowCount).toBe(0);
      await clientB.query('ROLLBACK');
    } finally {
      await clientB.query('ROLLBACK').catch(() => undefined);
      clientB.release();
    }

    // 5. ludy_tenant must not hold table-level UPDATE or column-level UPDATE on immutable columns.
    const tenantRole = dbIds ? dbIds.role('tenant') : 'ludy_tenant';
    const tableName = 'ludy_finance.misa_master_catalog';

    await withAdmin(async (c) => {
      const tableUpdate = await c.query<{ ok: boolean }>(
        `SELECT pg_catalog.has_table_privilege($1, $2::regclass, 'UPDATE') AS ok`,
        [tenantRole, tableName],
      );
      expect(tableUpdate.rows[0]?.ok).toBe(false);

      for (const col of IMMUTABLE_COLUMNS) {
        const colPriv = await c.query<{ ok: boolean }>(
          `SELECT pg_catalog.has_column_privilege($1, $2::regclass, $3, 'UPDATE') AS ok`,
          [tenantRole, tableName, col],
        );
        expect(colPriv.rows[0]?.ok, `expected ${tenantRole} NOT to hold UPDATE on ${col}`).toBe(false);
      }

      // Positive control: mutable columns remain updatable by the tenant role.
      const mutablePriv = await c.query<{ ok: boolean }>(
        `SELECT pg_catalog.has_column_privilege($1, $2::regclass, 'sync_status', 'UPDATE') AS ok`,
        [tenantRole, tableName],
      );
      expect(mutablePriv.rows[0]?.ok).toBe(true);
    });

    const clientA = await pool.connect();
    try {
      for (const col of IMMUTABLE_COLUMNS) {
        await clientA.query('BEGIN');
        await enterUser(clientA, ownerA, orgA.orgId);
        await expect(
          clientA.query(`UPDATE ludy_finance.misa_master_catalog SET ${col} = ${col} WHERE org_id = $1 AND id = $2`, [
            orgA.orgId,
            rowIdA,
          ]),
        ).rejects.toMatchObject({ code: '42501' });
        await clientA.query('ROLLBACK');
      }
    } finally {
      await clientA.query('ROLLBACK').catch(() => undefined);
      clientA.release();
    }
  });
});
