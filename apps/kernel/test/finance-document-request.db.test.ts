// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { autoCloseDocumentRequestsForBankLines, financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));

const suite = ADMIN ? describe : describe.skip;

suite('finance document request', () => {
  const dbName = `ludy_docreq_${randomUUID().slice(0, 8)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function setupOrg(label: string): Promise<{ orgId: string; ownerId: string; legalEntityId: string }> {
    const ownerId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-${randomUUID().slice(0, 8)}@test.local`,
      name: label,
    });
    const { orgId } = await createOrg(rt, asUser(ownerId), `Org ${label} ${randomUUID().slice(0, 6)}`);
    const legalEntityId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC LIMIT 1`,
        [orgId],
      );
      return r.rows[0]!.id;
    });
    return { orgId, ownerId, legalEntityId };
  }

  async function seedBankLines(orgId: string, legalEntityId: string, count: number): Promise<string[]> {
    const importId = randomUUID();
    return admin(async (c) => {
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        const res = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, amount, description)
           VALUES ($1, $2, '1121', $3, $4, '2026-01-15', '-10000', $5)
           RETURNING id`,
          [orgId, legalEntityId, importId, i + 1, `Line ${i + 1}`],
        );
        ids.push(res.rows[0]!.id);
      }
      return ids;
    });
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const u = new URL(ADMIN as string);
    u.pathname = `/${dbName}`;
    adminUrl = u.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 5 });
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
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('creates, lists, queries by bank lines, and enforces 409 conflict & 50-line cap', async () => {
    const { orgId, ownerId, legalEntityId } = await setupOrg('acme');
    const bankLineIds = await seedBankLines(orgId, legalEntityId, 2);

    const createRes = await rt.execute<{ id: string }>(
      'finance.document_request.create',
      {
        legalEntityId,
        bankLineIds,
        recipientName: 'Alice',
        channel: 'zalo_copy',
      },
      { actor: asUser(ownerId), orgId },
    );
    expect(createRes.id).toBeDefined();

    const listRes = await rt.query<Array<{ id: string; recipient_name: string; status: string }>>(
      'finance.document_request.list',
      { legalEntityId },
      { actor: asUser(ownerId), orgId },
    );
    expect(listRes).toHaveLength(1);
    expect(listRes[0]!.recipient_name).toBe('Alice');

    const byBankLines = await rt.query<Array<{ request_id: string; bank_line_id: string }>>(
      'finance.document_request.by_bank_lines',
      { bankLineIds },
      { actor: asUser(ownerId), orgId },
    );
    expect(byBankLines).toHaveLength(2);
    expect(byBankLines[0]!.request_id).toBe(createRes.id);

    // Duplicate active request on the same bank line raises conflict
    await expect(
      rt.execute(
        'finance.document_request.create',
        {
          legalEntityId,
          bankLineIds: [bankLineIds[0]!],
          recipientName: 'Bob',
          channel: 'zalo_copy',
        },
        { actor: asUser(ownerId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'document_request_conflict' });

    // 51 lines rejected by Zod schema
    const fiftyOneIds = Array.from({ length: 51 }, () => randomUUID());
    await expect(
      rt.execute(
        'finance.document_request.create',
        {
          legalEntityId,
          bankLineIds: fiftyOneIds,
          recipientName: 'Limit',
          channel: 'zalo_copy',
        },
        { actor: asUser(ownerId), orgId },
      ),
    ).rejects.toThrow();
  });

  it('auto-closes items and completes request when all bank lines reconcile', async () => {
    const { orgId, ownerId, legalEntityId } = await setupOrg('autoclose');
    const bankLineIds = await seedBankLines(orgId, legalEntityId, 2);

    await rt.execute<{ id: string }>(
      'finance.document_request.create',
      {
        legalEntityId,
        bankLineIds,
        recipientName: 'Vendor A',
        channel: 'zalo_copy',
      },
      { actor: asUser(ownerId), orgId },
    );

    const adminPool = createPool({ connectionString: adminUrl, max: 2 });
    const adminDb = createDb(adminPool);
    try {
      await adminDb.transaction().execute(async (trx) => {
        await autoCloseDocumentRequestsForBankLines(trx, orgId, [bankLineIds[0]!]);
      });

      let listRes = await rt.query<Array<{ status: string }>>(
        'finance.document_request.list',
        { legalEntityId },
        { actor: asUser(ownerId), orgId },
      );
      expect(listRes[0]!.status).toBe('draft');

      await adminDb.transaction().execute(async (trx) => {
        await autoCloseDocumentRequestsForBankLines(trx, orgId, [bankLineIds[1]!]);
      });

      listRes = await rt.query<Array<{ status: string }>>(
        'finance.document_request.list',
        { legalEntityId },
        { actor: asUser(ownerId), orgId },
      );
      expect(listRes[0]!.status).toBe('completed');
    } finally {
      await adminPool.end();
    }
  });

  it('enforces org isolation and proposal gate on outbound email channel', async () => {
    const orgA = await setupOrg('orga');
    const orgB = await setupOrg('orgb');
    const bankLineIds = await seedBankLines(orgA.orgId, orgA.legalEntityId, 1);

    // Email channel without proposalId is forbidden
    await expect(
      rt.execute(
        'finance.document_request.create',
        {
          legalEntityId: orgA.legalEntityId,
          bankLineIds,
          recipientName: 'Vendor',
          recipientEmail: 'vendor@example.com',
          channel: 'email',
        },
        { actor: asUser(orgA.ownerId), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const created = await rt.execute<{ id: string }>(
      'finance.document_request.create',
      {
        legalEntityId: orgA.legalEntityId,
        bankLineIds,
        recipientName: 'Vendor',
        channel: 'zalo_copy',
      },
      { actor: asUser(orgA.ownerId), orgId: orgA.orgId },
    );

    // Cross-org cancel returns not_found
    await expect(
      rt.execute(
        'finance.document_request.cancel',
        { requestId: created.id },
        { actor: asUser(orgB.ownerId), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});
