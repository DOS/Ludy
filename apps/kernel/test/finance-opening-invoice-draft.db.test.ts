// SPDX-License-Identifier: AGPL-3.0-only
// Database integration tests for finance.opening_invoice.draft_source and out-of-transaction draftOpeningInvoices (#6907, Refs #6898):
// - Short read-only source query loads the opening line and closes its transaction before any AI call runs.
// - AI-off graceful response returning aiStatus: 'off' and zero DB writes.
// - Valid AI response + deterministic decimal.js validation outside any DB transaction.
// - Owner and admin access allowed; member and viewer refused (403 FORBIDDEN).
// - Tenant isolation: another org's owner cannot read or draft against this org's party/line.
// - Refuses accounts/lines that do not take opening invoices (404 OPENING_INVOICE_NO_OPENING_LINE).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { OpeningInvoiceDraftSource } from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { draftOpeningInvoices, openingInvoiceDraftAi } from '../src/finance-opening-invoice-draft-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const OPENING_DATE = '2022-12-31';

suite('finance.opening_invoice.draft_source and draftOpeningInvoices (#6907)', () => {
  const dbName = `ludy_test_opening_invoice_draft_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; admin: string; member: string; viewer: string };
  let other: { orgId: string; owner: string };
  let entityId = '';
  let partyA = '';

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

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@opening-invoice-draft.test`,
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    o = {
      orgId,
      owner,
      admin: await person('admin'),
      member: await person('member'),
      viewer: await person('viewer'),
    };
    for (const [user, role] of [
      [o.admin, 'admin'],
      [o.member, 'member'],
      [o.viewer, 'viewer'],
    ] as const) {
      await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, user, role]));
    }

    const otherOwner = await person('other-owner');
    const otherOrg = await createOrg(rt, asUser(otherOwner), `Other ${randomUUID().slice(0, 6)}`);
    other = { orgId: otherOrg.orgId, owner: otherOwner };

    entityId = randomUUID();
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.legal_entity (id, org_id, name, kind, created_by) VALUES ($1, $2, 'Chi nhanh 1', 'branch', $3)`, [
        entityId,
        o.orgId,
        o.owner,
      ]),
    );

    partyA = randomUUID();
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Cong ty Khach A')`, [o.orgId, partyA]),
    );

    // Seed one balanced in-force opening entry for entityId with a 131 debit line for partyA.
    const openingId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, 'opening', 'finance.opening_balance', $4, $5)`,
        [o.orgId, openingId, OPENING_DATE, randomUUID(), entityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 1, '131', '1000000', '0', $3, $4)`,
        [o.orgId, openingId, partyA, entityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 2, '421', '0', '1000000', NULL, $3)`,
        [o.orgId, openingId, entityId],
      );
      await c.query('COMMIT');
    });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  const readSource = (
    actor: string,
    orgId = o.orgId,
    overrides: { legalEntityId?: string | null; partyId?: string; accountCode?: string } = {},
  ) => {
    const resolvedEntity = overrides.legalEntityId === undefined ? entityId : overrides.legalEntityId;
    return rt.query<OpeningInvoiceDraftSource>(
      'finance.opening_invoice.draft_source',
      {
        ...(resolvedEntity !== null ? { legalEntityId: resolvedEntity } : {}),
        partyId: overrides.partyId ?? partyA,
        accountCode: overrides.accountCode ?? '131',
      },
      { actor: asUser(actor), orgId },
    );
  };

  it('returns aiStatus off cleanly for owner and admin and performs zero DB writes', async () => {
    const aiOff = openingInvoiceDraftAi(null, new DraftBudget());
    const ownerSource = await readSource(o.owner);
    const ownerRes = await draftOpeningInvoices(aiOff, o.orgId, o.owner, ownerSource, 'HD001 15/11/2022 15/12/2022 600000');
    expect(ownerRes.aiStatus).toBe('off');
    expect(ownerRes.draftRows).toEqual([]);
    expect(ownerRes.draftTotal).toBe('0');
    expect(ownerRes.warnings).toEqual([{ code: 'ai_off' }]);
    expect(ownerRes.partyName).toBe('Cong ty Khach A');
    expect(ownerRes.openingDate).toBe(OPENING_DATE);
    expect(ownerRes.lineAmount).toBe('1000000');

    const adminSource = await readSource(o.admin);
    const adminRes = await draftOpeningInvoices(aiOff, o.orgId, o.admin, adminSource, 'HD001 15/11/2022 15/12/2022 600000');
    expect(adminRes.aiStatus).toBe('off');
    expect(adminRes.draftRows).toEqual([]);

    const countRow = await admin((c) => c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.opening_invoice WHERE org_id = $1', [o.orgId]));
    expect(Number(countRow.rows[0]?.n ?? '0')).toBe(0);
  });

  it('validates tainted AI candidates outside the DB transaction and still performs zero DB writes', async () => {
    const fakeAi = openingInvoiceDraftAi(
      {
        openingInvoiceDraft: async () => ({
          aiStatus: 'ok',
          candidates: [
            { invoiceNumber: 'HD001', issueDate: '15/11/2022', dueDate: '15/12/2022', amount: '600,000' },
            { invoiceNumber: 'HD002', issueDate: '2023-01-10', dueDate: null, amount: '400000' },
          ],
        }),
      },
      new DraftBudget(),
    );
    const source = await readSource(o.owner);
    const res = await draftOpeningInvoices(fakeAi, o.orgId, o.owner, source, 'HD001 ...');
    expect(res.aiStatus).toBe('ok');
    expect(res.draftRows).toEqual([{ invoiceNumber: 'HD001', issueDate: '2022-11-15', dueDate: '2022-12-15', amount: '600000' }]);
    expect(res.draftTotal).toBe('600000');
    expect(res.warnings.map((w) => w.code)).toEqual(['issue_date_after_opening']);

    const countRow = await admin((c) => c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.opening_invoice WHERE org_id = $1', [o.orgId]));
    expect(Number(countRow.rows[0]?.n ?? '0')).toBe(0);
  });

  it('refuses member and viewer roles with FORBIDDEN', async () => {
    for (const actor of [o.member, o.viewer]) {
      await expect(readSource(actor)).rejects.toMatchObject({ status: 403 });
    }
  });

  it('enforces tenant isolation against another org owner', async () => {
    await expect(readSource(other.owner, other.orgId, { legalEntityId: null })).rejects.toBeInstanceOf(DomainError);
    await expect(readSource(other.owner, o.orgId)).rejects.toMatchObject({ status: 403 });
  });

  it('refuses an account without an eligible opening line', async () => {
    await expect(readSource(o.owner, o.orgId, { accountCode: '421' })).rejects.toMatchObject({
      code: 'OPENING_INVOICE_NO_OPENING_LINE',
      status: 404,
    });
  });
});
