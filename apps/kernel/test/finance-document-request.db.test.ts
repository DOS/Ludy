// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('finance document request', () => {
  const dbName = `ludy_test_document_req_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const u = new URL(ADMIN);
    u.pathname = `/${dbName}`;
    adminUrl = u.toString();

    const superpool = new pg.Pool({ connectionString: adminUrl, max: 1 });
    await setRolePasswords(superpool);
    await migrate(superpool, MIGRATIONS);
    await superpool.end();

    pool = createPool({ connectionString: adminUrl, max: 5 });
    db = createDb(pool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`DROP DATABASE ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('creates and lists document requests', async () => {
    const ownerId = randomUUID();
    const { orgId, defaultLegalEntityId } = await createOrg(rt, ownerId, 'acme');

    // Create some bank lines manually to test
    const bankLineRes = await db.transaction().execute(async (trx) => {
      const { rows } = await trx.query(`
        INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, date, amount, description, import_id)
        VALUES 
          ($1, $2, '1121', '2024-01-01', '-10000', 'Fee', $3),
          ($1, $2, '1121', '2024-01-02', '-20000', 'Supplier', $3)
        RETURNING id
      `, [orgId, defaultLegalEntityId, randomUUID()]);
      return rows;
    });
    
    const bankLineIds = bankLineRes.map((r: any) => r.id);

    // Create request
    const createRes = await rt.execute(
      { orgId, actor: asUser(ownerId) },
      'finance.document_request.create',
      {
        legalEntityId: defaultLegalEntityId,
        bankLineIds,
        recipientName: 'Alice',
        channel: 'zalo_copy',
      }
    ) as any;

    expect(createRes).toHaveProperty('id');
    

    // List requests
    const listRes = await rt.query(
      { orgId, actor: asUser(ownerId) },
      'finance.document_request.list',
      { legalEntityId: defaultLegalEntityId }
    ) as any[];

    expect(listRes).toHaveLength(1);
    expect(listRes[0].recipient_name).toBe('Alice');

    // Query by bank lines
    const byBankLines = await rt.query(
      { orgId, actor: asUser(ownerId) },
      'finance.document_request.by_bank_lines',
      { bankLineIds }
    ) as any[];

    expect(byBankLines).toHaveLength(2);
    expect(byBankLines[0].request_id).toBeDefined();
  });

  it('enforces 50 lines cap and 409 conflict', async () => {
    const ownerId = randomUUID();
    const { orgId, defaultLegalEntityId } = await createOrg(rt, ownerId, 'acme2');

    // Max 50 lines cap validation
    await expect(rt.execute(
      { orgId, actor: asUser(ownerId) },
      'finance.document_request.create',
      {
        legalEntityId: defaultLegalEntityId,
        bankLineIds: Array.from({ length: 51 }, (_, i) => `uuid-${i}`),
        recipientName: 'Bob',
        channel: 'zalo_copy',
      }
    )).rejects.toThrow();

    // Setup an existing request
    const bankLineRes = await db.transaction().execute(async (trx) => {
      const { rows } = await trx.query(`
        INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, date, amount, description, import_id)
        VALUES ($1, $2, '1121', '2024-01-01', '-10000', 'Fee', $3)
        RETURNING id
      `, [orgId, defaultLegalEntityId, randomUUID()]);
      return rows;
    });
    const bankLineIds = bankLineRes.map((r: any) => r.id);

    await rt.execute(
      { orgId, actor: asUser(ownerId) },
      'finance.document_request.create',
      {
        legalEntityId: defaultLegalEntityId,
        bankLineIds,
        recipientName: 'Bob',
        channel: 'zalo_copy',
      }
    );

    // Conflict test
    await expect(rt.execute(
      { orgId, actor: asUser(ownerId) },
      'finance.document_request.create',
      {
        legalEntityId: defaultLegalEntityId,
        bankLineIds,
        recipientName: 'Bob2',
        channel: 'zalo_copy',
      }
    )).rejects.toThrow('document_request_conflict');
  });

  it('auto-close on bank match', async () => {
    const ownerId = randomUUID();
    const { orgId, defaultLegalEntityId } = await createOrg(rt, ownerId, 'acme_match');

    const bankLineRes = await db.transaction().execute(async (trx) => {
      const { rows } = await trx.query(`
        INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, date, amount, description, import_id)
        VALUES 
          ($1, $2, '1121', '2024-01-01', '-10000', 'Fee', $3),
          ($1, $2, '1121', '2024-01-02', '-20000', 'Supplier', $3)
        RETURNING id
      `, [orgId, defaultLegalEntityId, randomUUID()]);
      return rows;
    });
    const bankLineIds = bankLineRes.map((r) => r.id);

    await rt.execute(
      { orgId, actor: asUser(ownerId) },
      'finance.document_request.create',
      {
        legalEntityId: defaultLegalEntityId,
        bankLineIds,
        recipientName: 'Alice Match',
        channel: 'zalo_copy',
      }
    );

    // Simulate matching the first line
    await db.transaction().execute(async (trx) => {
      const { autoCloseDocumentRequestsForBankLines } = await import('../../../modules/finance/src/document-request.ts');
      await autoCloseDocumentRequestsForBankLines(trx, orgId, [bankLineIds[0]]);
    });

    let listRes = await rt.query(
      { orgId, actor: asUser(ownerId) },
      'finance.document_request.list',
      { legalEntityId: defaultLegalEntityId }
    ) as any[];
    expect(listRes[0].status).toBe('draft');

    // Simulate matching the second line
    await db.transaction().execute(async (trx) => {
      const { autoCloseDocumentRequestsForBankLines } = await import('../../../modules/finance/src/document-request.ts');
      await autoCloseDocumentRequestsForBankLines(trx, orgId, [bankLineIds[1]]);
    });

    listRes = await rt.query(
      { orgId, actor: asUser(ownerId) },
      'finance.document_request.list',
      { legalEntityId: defaultLegalEntityId }
    ) as any[];
    expect(listRes[0].status).toBe('completed');
  });

  it('cross-org RLS isolation', async () => {
    const ownerIdA = randomUUID();
    const { orgId: orgIdA, defaultLegalEntityId: leA } = await createOrg(rt, ownerIdA, 'acme_a');

    const ownerIdB = randomUUID();
    const { orgId: orgIdB, defaultLegalEntityId: leB } = await createOrg(rt, ownerIdB, 'acme_b');

    const bankLineRes = await db.transaction().execute(async (trx) => {
      const { rows } = await trx.query(`
        INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, date, amount, description, import_id)
        VALUES ($1, $2, '1121', '2024-01-01', '-10000', 'Fee', $3)
        RETURNING id
      `, [orgIdA, leA, randomUUID()]);
      return rows;
    });
    const bankLineIdA = bankLineRes[0].id;

    const createRes = await rt.execute(
      { orgId: orgIdA, actor: asUser(ownerIdA) },
      'finance.document_request.create',
      {
        legalEntityId: leA,
        bankLineIds: [bankLineIdA],
        recipientName: 'Org A',
        channel: 'zalo_copy',
      }
    ) as any;

    const reqId = createRes.id;

    // Org B cannot list Org A's requests
    const listResB = await rt.query(
      { orgId: orgIdB, actor: asUser(ownerIdB) },
      'finance.document_request.list',
      { legalEntityId: leB }
    ) as any[];
    expect(listResB).toHaveLength(0);

    // Org B cannot cancel Org A's request
    await expect(rt.execute(
      { orgId: orgIdB, actor: asUser(ownerIdB) },
      'finance.document_request.cancel',
      { requestId: reqId }
    )).rejects.toThrow();
  });

});
