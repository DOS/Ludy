// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for finance.party.balance_confirmation (bien ban doi chieu cong no, #6815):
// verifies 131/331 opening, turnover, closing balances, open invoices, audit event recording,
// role access, tenant isolation, and missing-party refusal on PostgreSQL 17.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { PartyBalanceConfirmation } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('finance.party.balance_confirmation (#6815)', () => {
  const dbName = `ludy_test_balance_conf_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const identity = (name: string) =>
    upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@confirm.test`, name: null });

  type Org = { orgId: string; owner: string; member: string; viewer: string; entity: string };

  async function makeOrg(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Đối chiếu ${randomUUID().slice(0, 6)}`);
    const member = await identity('member');
    const viewer = await identity('viewer');
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]);
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')", [orgId, viewer]);
    });
    const entity = await admin(
      async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string,
    );
    return { orgId, owner, member, viewer, entity };
  }

  async function createParty(o: Org, name: string, taxCode: string | null = null, address: string | null = null): Promise<string> {
    const id = randomUUID();
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code, address) VALUES ($1, $2, 'organization', $3, $4, $5)", [
        o.orgId,
        id,
        name,
        taxCode,
        address,
      ]),
    );
    return id;
  }

  async function postEntry(
    o: Org,
    date: string,
    lines: Array<{ account: string; debit?: string; credit?: string; party?: string | null }>,
    document: { number: string; direction: 'sale' | 'purchase'; party: string; subtotal: string; dueDate?: string | null } | null = null,
    entityId: string = o.entity,
  ): Promise<string | null> {
    return admin(async (c) => {
      await c.query('BEGIN');
      let docId: string | null = null;
      if (document) {
        docId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, due_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
           VALUES ($1, $2, $3, 'C26TAA', $4, $5, $6, 'VND', $7, '0', $7, $8, $9)`,
          [o.orgId, docId, document.party, document.number, date, document.dueDate ?? null, document.subtotal, document.direction, entityId],
        );
      }
      const entryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'balance confirmation test', $4, $5, $6)`,
        [o.orgId, entryId, date, docId ? 'finance.purchase_document' : 'finance.journal_voucher', docId ?? randomUUID(), entityId],
      );
      let lineNo = 1;
      for (const l of lines) {
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [o.orgId, entryId, lineNo++, l.account, l.debit ?? '0', l.credit ?? '0', l.party ?? null, entityId],
        );
      }
      await c.query('COMMIT');
      return docId;
    });
  }

  const runConfirm = (o: Org, input: Record<string, unknown>, user = o.owner) =>
    rt.execute<PartyBalanceConfirmation>('finance.party.balance_confirmation', input, { actor: asUser(user), orgId: o.orgId });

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
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('computes accurate 131 customer opening, turnover, closing, open invoices, and records audit event', async () => {
    const o = await makeOrg();
    const customer = await createParty(o, 'Công ty Khách Hàng A', '0101234567', '123 Lê Lợi, Q1');

    // Opening entry before 2026-01-01: Dr 131 5,000,000
    await postEntry(
      o,
      '2025-12-20',
      [
        { account: '131', debit: '5000000', party: customer },
        { account: '511', credit: '5000000' },
      ],
      { number: '0001', direction: 'sale', party: customer, subtotal: '5000000' },
    );

    // Period sale on 2026-11-15: Dr 131 12,000,000
    const inv2 = await postEntry(
      o,
      '2026-11-15',
      [
        { account: '131', debit: '12000000', party: customer },
        { account: '511', credit: '12000000' },
      ],
      { number: '0002', direction: 'sale', party: customer, subtotal: '12000000' },
    );

    // Period receipt on 2026-12-01: Cr 131 7,000,000
    await postEntry(o, '2026-12-01', [
      { account: '1121', debit: '7000000' },
      { account: '131', credit: '7000000', party: customer },
    ]);

    // Member can run the command and auto-derive account 131
    const result = await runConfirm(
      o,
      { partyId: customer, fromDate: '2026-01-01', asOfDate: '2026-12-31' },
      o.member,
    );

    expect(result.accountCode).toBe('131');
    expect(result.party.id).toBe(customer);
    expect(result.party.name).toBe('Công ty Khách Hàng A');
    expect(result.party.taxCode).toBe('0101234567');
    expect(result.party.role).toBe('customer');
    expect(result.summary).toEqual({
      openingBalance: '5000000',
      periodDebit: '12000000',
      periodCredit: '7000000',
      closingBalance: '10000000',
      unlinkedBalance: '0',
    });
    expect(result.openInvoices).toHaveLength(1);
    expect(result.openInvoices[0]).toMatchObject({
      id: inv2,
      number: '0002',
      date: '2026-11-15',
      total: '12000000',
      settled: '2000000',
      remaining: '10000000',
    });
    expect(result.wording.title).toBe('BIÊN BẢN ĐỐI CHIẾU CÔNG NỢ');

    // Audit event recorded with metadata
    const audits = await admin((c) =>
      c.query<{ command: string; detail: Record<string, unknown> }>(
        "SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.party.balance_confirmation'",
        [o.orgId],
      ),
    );
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0]?.detail).toMatchObject({
      legal_entity_id: o.entity,
      party_id: customer,
      account_code: '131',
      from_date: '2026-01-01',
      as_of_date: '2026-12-31',
      closing_balance: '10000000',
      open_invoice_count: 1,
    });
  });

  it('computes accurate 331 supplier balances and open purchase invoices', async () => {
    const o = await makeOrg();
    const supplier = await createParty(o, 'Nhà cung cấp B', '0309876543');

    // Period purchase on 2026-12-05: Cr 331 20,000,000
    const po = await postEntry(
      o,
      '2026-12-05',
      [
        { account: '6422', debit: '20000000' },
        { account: '331', credit: '20000000', party: supplier },
      ],
      { number: '0099', direction: 'purchase', party: supplier, subtotal: '20000000', dueDate: '2027-01-04' },
    );

    // Partial payment on 2026-12-20: Dr 331 6,000,000
    await postEntry(o, '2026-12-20', [
      { account: '331', debit: '6000000', party: supplier },
      { account: '1121', credit: '6000000' },
    ]);

    const result = await runConfirm(o, {
      partyId: supplier,
      accountCode: '331',
      fromDate: '2026-01-01',
      asOfDate: '2026-12-31',
    });

    expect(result.accountCode).toBe('331');
    expect(result.party.role).toBe('supplier');
    expect(result.summary).toEqual({
      openingBalance: '0',
      periodDebit: '6000000',
      periodCredit: '20000000',
      closingBalance: '-14000000',
      unlinkedBalance: '0',
    });
    expect(result.openInvoices).toHaveLength(1);
    expect(result.openInvoices[0]).toMatchObject({
      id: po,
      number: '0099',
      dueDate: '2027-01-04',
      dueDateEstimated: false,
      total: '20000000',
      settled: '6000000',
      remaining: '14000000',
    });
  });

  it('enforces role access, tenant isolation, and missing-party refusal', async () => {
    const o1 = await makeOrg();
    const o2 = await makeOrg();
    const p1 = await createParty(o1, 'Khách Org 1');
    const p2 = await createParty(o2, 'Khách Org 2');

    // Viewer cannot invoke R1 balance confirmation command
    await expect(
      runConfirm(o1, { partyId: p1, fromDate: '2026-01-01', asOfDate: '2026-12-31' }, o1.viewer),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-org party is rejected with NOT_FOUND
    await expect(
      runConfirm(o1, { partyId: p2, fromDate: '2026-01-01', asOfDate: '2026-12-31' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // Cross-org legalEntityId is rejected with LEGAL_ENTITY_NOT_ALLOWED
    await expect(
      runConfirm(o1, { partyId: p1, legalEntityId: o2.entity, fromDate: '2026-01-01', asOfDate: '2026-12-31' }),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });

    // Non-existent partyId is rejected with NOT_FOUND
    await expect(
      runConfirm(o1, { partyId: randomUUID(), fromDate: '2026-01-01', asOfDate: '2026-12-31' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
  });

  it('includes an invoice voided after asOfDate in historical openInvoices and excludes it on or after the reversal date (#8439)', async () => {
    const o = await makeOrg();
    const customer = await createParty(o, 'Khách Hàng Hủy Sau Kỳ', '0109998888');

    const invId = await postEntry(
      o,
      '2026-12-10',
      [
        { account: '131', debit: '8000000', party: customer },
        { account: '511', credit: '8000000' },
      ],
      { number: '0123', direction: 'sale', party: customer, subtotal: '8000000' },
    );
    // Void the invoice with a reversal journal entry dated 2027-01-05 (after 2026-12-31).
    await admin(async (c) => {
      await c.query('BEGIN');
      const origEntryId = (
        await c.query<{ id: string }>(
          "SELECT id FROM ludy_finance.journal_entry WHERE org_id = $1 AND source_type = 'finance.purchase_document' AND source_id = $2",
          [o.orgId, invId],
        )
      ).rows[0]?.id as string;
      const revEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id)
         VALUES ($1, $2, '2027-01-05', 'Reversal of voided invoice', 'finance.journal.reverse', $3, $3, $4)`,
        [o.orgId, revEntryId, origEntryId, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '131', '0', '8000000', $4, $3), ($1, $2, 2, '511', '8000000', '0', NULL, $3)`,
        [o.orgId, revEntryId, o.entity, customer],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, reversal_entry_id, reason, legal_entity_id)
         VALUES ($1, $2, $3, 'Hủy sang kỳ sau', $4)`,
        [o.orgId, invId, revEntryId, o.entity],
      );
      await c.query('COMMIT');
    });

    // As of 2026-12-31, the invoice was not yet voided and must appear in openInvoices.
    const dec = await runConfirm(o, { partyId: customer, fromDate: '2026-01-01', asOfDate: '2026-12-31' });
    expect(dec.summary.closingBalance).toBe('8000000');
    expect(dec.openInvoices).toHaveLength(1);
    expect(dec.openInvoices[0]).toMatchObject({ id: invId, number: '0123', remaining: '8000000' });

    // As of 2027-01-31, the reversal is in force so closingBalance is 0 and openInvoices is empty.
    const jan = await runConfirm(o, { partyId: customer, fromDate: '2027-01-01', asOfDate: '2027-01-31' });
    expect(jan.summary.closingBalance).toBe('0');
    expect(jan.openInvoices).toEqual([]);
  });
});
