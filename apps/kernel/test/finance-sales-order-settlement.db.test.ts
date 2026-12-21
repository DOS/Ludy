// SPDX-License-Identifier: AGPL-3.0-only
// finance.sales_order.settlement (#9130, plan cross-app-deep-linking.md section 5.4) on PostgreSQL 17, from a real ledger: the payment status of CRM sales orders agrees with
// finance.aging for the same customer and day (two invoices, one partial payment laid oldest first), an overdue order reads `overdue`, a draft not issued reads `not_invoiced`, a
// member of a partial books scope is refused with SIGNAL_PARTIAL_VIEW_CODE and no amount, a viewer and an agent are refused, nothing leaks across orgs and at most 100 orders are read.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { ORDER_SOURCE_KIND, SIGNAL_PARTIAL_VIEW_CODE, vietnamToday, type SalesOrderSettlement } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { addDays, financeCommands, financeQueries, type FinanceAging } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const TODAY = vietnamToday();
const day = (n: number) => addDays(TODAY, n);

suite('finance.sales_order.settlement (#9130)', () => {
  const dbName = `ludy_test_order_settlement_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@settlement.test`, name: null });
  type Org = { orgId: string; owner: string; viewer: string; branchMember: string; entity: string };
  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Thu tiền ${randomUUID().slice(0, 6)}`);
    const viewer = await identity('viewer');
    const branchMember = await identity('branch');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer'), ($1, $3, 'member')", [orgId, viewer, branchMember]));
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
    const branch = await admin(async (c) => (await c.query<{ id: string }>("INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id", [orgId, owner])).rows[0]?.id as string);
    await admin((c) => c.query("INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)", [orgId, branchMember, branch, owner]));
    return { orgId, owner, viewer, branchMember, entity };
  }
  const settlement = (o: Org, orderIds: string[], user = o.owner) => rt.query<SalesOrderSettlement>('finance.sales_order.settlement', { orderIds }, { actor: asUser(user), orgId: o.orgId });
  const aging = (o: Org) => rt.query<FinanceAging>('finance.aging', { side: 'receivable' }, { actor: asUser(o.owner), orgId: o.orgId });
  const party = async (o: Org, name: string) => {
    const id = randomUUID();
    await admin((c) => c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', $3)", [o.orgId, id, name]));
    return id;
  };

  // An e-invoice draft of the order's lines (one draft line per order line), in the state asked; written below the draft guard, as the issue job would leave it.
  async function draft(o: Org, buyer: string | null, orderId: string, lineNos: number[], state: 'draft' | 'issued'): Promise<void> {
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      const id = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.einvoice_draft (org_id, id, legal_entity_id, state, invoice_date, buyer_kind, buyer_party_id, subtotal, vat_amount, total, provider_ref, issued_number, issued_at, submitted_at)
         VALUES ($1, $2, $3, $4, $5, 'business', $6, 100, 0, 100, $7, CASE WHEN $4 = 'issued' THEN '0001234' ELSE NULL END, CASE WHEN $4 = 'issued' THEN now() ELSE NULL END, CASE WHEN $4 = 'issued' THEN now() ELSE NULL END)`,
        [o.orgId, id, o.entity, state, TODAY, buyer, state === 'issued' ? `ref-${id.slice(0, 8)}` : null],
      );
      for (const n of lineNos) {
        await c.query(
          `INSERT INTO ludy_finance.einvoice_draft_line (org_id, legal_entity_id, draft_id, line_no, description, quantity, unit_price, amount, vat_rate, vat_amount, source_kind, source_id, source_line_no)
           VALUES ($1, $2, $3, $4, 'Hàng', 1, 100, 100, 'KCT', 0, $5, $6, $4)`,
          [o.orgId, o.entity, id, n, ORDER_SOURCE_KIND, orderId],
        );
      }
      await c.query('COMMIT');
    });
  }

  // A sale document recorded in the books from the order's issued invoice: its lines carry the order (as record.ts carries them), Dr 131 the customer / Cr 511.
  async function sale(o: Org, customer: string, orderId: string | null, number: string, date: string, total: string): Promise<void> {
    await admin(async (c) => {
      await c.query('BEGIN');
      const doc = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1, $2, $3, 'C26TAA', $4, $5, 'VND', $6, 0, $6, 'sale', $7)`,
        [o.orgId, doc, customer, number, date, total, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, amount, credit_account, source_kind, source_id, source_line_no)
         VALUES ($1, $2, 1, 'Hàng', $3, '511', $4, $5, $6)`,
        [o.orgId, doc, total, orderId === null ? null : ORDER_SOURCE_KIND, orderId, orderId === null ? null : 1],
      );
      const entry = randomUUID();
      await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, 'settlement test', 'finance.purchase_document', $4, $5)`, [o.orgId, entry, date, doc, o.entity]);
      await c.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 1, '131', $3, 0, $4, $5), ($1, $2, 2, '511', 0, $3, NULL, $5)`, [o.orgId, entry, total, customer, o.entity]);
      await c.query('COMMIT');
    });
  }
  // A receipt: Dr 112 / Cr 131 the customer.
  async function receipt(o: Org, customer: string, date: string, amount: string): Promise<void> {
    await admin(async (c) => {
      await c.query('BEGIN');
      const entry = randomUUID();
      await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, 'thu tiền', 'finance.journal_voucher', $4, $5)`, [o.orgId, entry, date, randomUUID(), o.entity]);
      await c.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 1, '112', $3, 0, NULL, $5), ($1, $2, 2, '131', 0, $3, $4, $5)`, [o.orgId, entry, amount, customer, o.entity]);
      await c.query('COMMIT');
    });
  }
  // An undated 131 debit (for example an unallocated opening balance or manual journal): Dr 131 the customer / Cr 511.
  async function undatedReceivable(o: Org, customer: string, date: string, amount: string): Promise<void> {
    await admin(async (c) => {
      await c.query('BEGIN');
      const entry = randomUUID();
      await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, 'số dư đầu kỳ', 'finance.journal_voucher', $4, $5)`, [o.orgId, entry, date, randomUUID(), o.entity]);
      await c.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 1, '131', $3, 0, $4, $5), ($1, $2, 2, '511', 0, $3, NULL, $5)`, [o.orgId, entry, amount, customer, o.entity]);
      await c.query('COMMIT');
    });
  }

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

  it('agrees with finance.aging on two invoices and one partial payment, laid oldest first', async () => {
    const o = await org();
    const a = await party(o, 'Khách A');
    const older = randomUUID();
    const newer = randomUUID();
    await draft(o, a, older, [1, 2], 'issued');
    await draft(o, a, newer, [1], 'issued');
    // The org's 30-day terms: the older invoice was due 70 days ago, the newer is due in 10 days.
    await sale(o, a, older, '1', day(-100), '1000');
    await sale(o, a, newer, '2', day(-20), '500');
    // 1200 paid: the older invoice is settled first, 300 is left on the newer one.
    await receipt(o, a, day(-5), '1200');

    const s = await settlement(o, [older, newer]);
    expect(s.items).toEqual([
      { orderId: older, invoiced: 'issued', issuedTotal: '1000', openAmount: '0', state: 'paid', dueDate: null },
      { orderId: newer, invoiced: 'issued', issuedTotal: '500', openAmount: '300', state: 'partly_paid', dueDate: day(10) },
    ]);
    const ag = await aging(o);
    const agingOpen = Object.values(ag.buckets).reduce((sum, v) => sum + Number(v), 0);
    expect(agingOpen).toBe(300);
    expect(ag.buckets.not_due).toBe('300');
    expect(ag.overdue.total).toBe('0');
  });

  
  it('agrees with finance.aging when the draft has buyer_party_id: null (e.g. from draft_from_order)', async () => {
    const o = await org();
    const c = await party(o, 'Khách C');
    const order = randomUUID();
    // A draft with no buyer (draft_from_order default), which was issued.
    await draft(o, null, order, [1], 'issued');
    // A posted sale document which resolved the party (c).
    await sale(o, c, order, '3', day(-20), '1000');
    // Partially paid.
    await receipt(o, c, day(-5), '400');

    const s = await settlement(o, [order]);
    expect(s.items).toEqual([
      { orderId: order, invoiced: 'issued', issuedTotal: '1000', openAmount: '600', state: 'partly_paid', dueDate: day(10) },
    ]);
    const ag = await aging(o);
    const agingOpen = Object.values(ag.buckets).reduce((sum, v) => sum + Number(v), 0);
    expect(agingOpen).toBe(600);
  });

  it('reads an unpaid invoice past its due date as overdue, a draft not issued as not invoiced, an unknown order as none, and a mix of drafts as partly', async () => {
    const o = await org();
    const b = await party(o, 'Khách B');
    const late = randomUUID();
    const drafted = randomUUID();
    const mixed = randomUUID();
    const unknown = randomUUID();
    await draft(o, b, late, [1], 'issued');
    await sale(o, b, late, '7', day(-60), '800');
    await draft(o, b, drafted, [1], 'draft');
    await draft(o, b, mixed, [1], 'issued');
    await draft(o, b, mixed, [2], 'draft');
    // An invoice of the same customer that carries no order: it is older, so the aging takes no payment off the order's.
    await sale(o, b, null, '6', day(-90), '200');

    const s = await settlement(o, [late, drafted, mixed, unknown]);
    expect(s.items).toEqual([
      { orderId: late, invoiced: 'issued', issuedTotal: '800', openAmount: '800', state: 'overdue', dueDate: day(-30) },
      { orderId: drafted, invoiced: 'draft', issuedTotal: '0', openAmount: '0', state: 'not_invoiced', dueDate: null },
      { orderId: mixed, invoiced: 'partly', issuedTotal: '0', openAmount: '0', state: 'not_invoiced', dueDate: null },
      { orderId: unknown, invoiced: 'none', issuedTotal: '0', openAmount: '0', state: 'not_invoiced', dueDate: null },
    ]);
    const ag = await aging(o);
    expect(ag.overdue.total).toBe('1000');
  });

  it('refuses a partial books scope with SIGNAL_PARTIAL_VIEW_CODE and no amount, a viewer, an agent, and reads nothing of another org', async () => {
    const o = await org();
    const a = await party(o, 'Khách C');
    const order = randomUUID();
    await draft(o, a, order, [1], 'issued');
    await sale(o, a, order, '9', day(-10), '12345');

    const partial = settlement(o, [order], o.branchMember);
    await expect(partial).rejects.toMatchObject({ code: SIGNAL_PARTIAL_VIEW_CODE, status: 403 });
    const error = await partial.catch((e: unknown) => e);
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error as object))).not.toContain('12345');
    await expect(settlement(o, [order], o.viewer)).rejects.toMatchObject({ status: 403 });
    await expect(
      rt.query('finance.sales_order.settlement', { orderIds: [order] }, { actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() }, orgId: o.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    const other = await org();
    const s = await settlement(other, [order]);
    expect(s.items).toEqual([{ orderId: order, invoiced: 'none', issuedTotal: '0', openAmount: '0', state: 'not_invoiced', dueDate: null }]);
  });

  it('exposes estimated and undatedAmount when the customer carries an undated 131 balance, without double-counting multiple documents (#9257)', async () => {
    const o = await org();
    const d = await party(o, 'Khách D');
    const order = randomUUID();
    await draft(o, d, order, [1, 2], 'issued');
    await sale(o, d, order, '10', day(-20), '400');
    await sale(o, d, order, '11', day(-10), '600');
    await undatedReceivable(o, d, day(-40), '250');

    const s = await settlement(o, [order]);
    expect(s.items).toEqual([
      {
        orderId: order,
        invoiced: 'issued',
        issuedTotal: '1000',
        openAmount: '1000',
        state: 'unpaid',
        dueDate: day(10),
        estimated: true,
        undatedAmount: '250',
      },
    ]);
    const ag = await aging(o);
    expect(ag.undated).toBe('250');
  });

  it('reads at most 100 orders', async () => {
    const o = await org();
    const hundred = Array.from({ length: 100 }, () => randomUUID());
    expect((await settlement(o, hundred)).items).toHaveLength(100);
    await expect(settlement(o, [...hundred, randomUUID()])).rejects.toMatchObject({ code: 'VALIDATION' });
  });
});
