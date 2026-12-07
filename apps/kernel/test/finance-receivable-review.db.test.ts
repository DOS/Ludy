// SPDX-License-Identifier: AGPL-3.0-only
// finance.receivable.review (#6881) on PostgreSQL 17, from a real ledger: the open sales invoices past their due date, one row each, in the bands of the year-end doubtful-debt review (under 6 months, 6 months to under
// 1 year, 1 to under 2, 2 to under 3, 3 years or more, counted in whole calendar months from the due date the reminders use), with the circular's share of each band as a reference, the balance no invoice covers as its own
// figure, every role able to read it, and nothing written. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday, type ReceivableReview } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { addDays, financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const TODAY = vietnamToday();
const day = (n: number) => addDays(TODAY, n);

suite('finance.receivable.review (#6881)', () => {
  const dbName = `ludy_test_receivable_review_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@receivable-review.test`, name: null });
  type Org = { orgId: string; owner: string; viewer: string; entity: string };
  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Công nợ ${randomUUID().slice(0, 6)}`);
    const viewer = await identity('viewer');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')", [orgId, viewer]));
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
    return { orgId, owner, viewer, entity };
  }
  const party = async (o: Org, name: string) => {
    const id = randomUUID();
    await admin((c) => c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', $3)", [o.orgId, id, name]));
    return id;
  };

  // One journal entry of two or more lines, as the commands write one; with a document, the document too (its net of VAT `subtotal` and its VAT, the total being their sum).
  async function entry(
    o: Org,
    date: string,
    lines: Array<{ account: string; debit?: string; credit?: string; party?: string | null }>,
    entity: string = o.entity,
    document: { number: string; direction: 'sale' | 'purchase'; party: string; subtotal: string; vat?: string; dueDate?: string | null } | null = null,
  ): Promise<string | null> {
    return admin(async (c) => {
      await c.query('BEGIN');
      let doc: string | null = null;
      if (document) {
        doc = randomUUID();
        const vat = document.vat ?? '0';
        // The total is the sum of the net and the VAT (a table check), worked out here so no parameter is used with two types.
        const total = String(Number(document.subtotal) + Number(vat));
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, due_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
           VALUES ($1, $2, $3, 'C26TAA', $4, $5, $6, 'VND', $7, $8, $9, $10, $11)`,
          [o.orgId, doc, document.party, document.number, date, document.dueDate ?? null, document.subtotal, vat, total, document.direction, entity],
        );
      }
      const id = randomUUID();
      await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, 'aging test', $4, $5, $6)`, [o.orgId, id, date, doc ? 'finance.purchase_document' : 'finance.journal_voucher', doc ?? randomUUID(), entity]);
      let n = 1;
      for (const l of lines) await c.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [o.orgId, id, n++, l.account, l.debit ?? '0', l.credit ?? '0', l.party ?? null, entity]);
      await c.query('COMMIT');
      return doc;
    });
  }
  // A sale posts Dr 131 (the customer) for the whole and Cr 511 for the net (no VAT here unless asked); a purchase Dr 6422 / Cr 331 (the supplier) for the whole.
  const sale = (o: Org, p: string, number: string, date: string, subtotal: string, over: { vat?: string; entity?: string } = {}) => {
    const total = String(Number(subtotal) + Number(over.vat ?? '0'));
    return entry(o, date, [{ account: '131', debit: total, party: p }, { account: '511', credit: subtotal }, ...(over.vat ? [{ account: '3331', credit: over.vat }] : [])], over.entity, { number, direction: 'sale', party: p, subtotal, ...(over.vat ? { vat: over.vat } : {}) });
  };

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

  const review = (o: Org, input: Record<string, unknown> = {}, user = o.owner) => rt.query<ReceivableReview>('finance.receivable.review', input, { actor: asUser(user), orgId: o.orgId });

  it('is empty for an org with no entry, and every role can read it', async () => {
    const o = await org();
    const r = await review(o);
    expect(r.invoices).toEqual([]);
    expect(r.overdueTotal).toBe('0');
    expect(r.referenceTotal).toBe('0');
    expect(r.undated).toBe('0');
    expect(r.truncated).toBe(false);
    expect(r.bands.map((b) => b.band)).toEqual(['not_due', 'under_6_months', 'months_6_to_12', 'years_1_to_2', 'years_2_to_3', 'years_3_plus']);
    expect((await review(o, {}, o.viewer)).asOf).toBe(TODAY);
  });

  it('puts each open invoice in the band of its whole months past due (org terms of 30 days) with the circular share as a reference', async () => {
    const o = await org();
    const p = await party(o, 'Khách A');
    // Due date = invoice date + 30 days. Days past due: -10 is not due; 170 (under 6 months in any calendar), 220, 420, 820 and 1370 days.
    await sale(o, p, '1', day(-10), '50');
    await sale(o, p, '2', day(-200), '100');
    await sale(o, p, '3', day(-250), '1000');
    await sale(o, p, '4', day(-450), '2000');
    await sale(o, p, '5', day(-850), '4000');
    await sale(o, p, '6', day(-1400), '8000');
    const r = await review(o);
    const band = (name: string) => r.bands.find((b) => b.band === name);
    expect(band('not_due')).toEqual({ band: 'not_due', count: 1, amount: '50', referencePercent: null, referenceAmount: null });
    expect(band('under_6_months')).toEqual({ band: 'under_6_months', count: 1, amount: '100', referencePercent: null, referenceAmount: null });
    expect(band('months_6_to_12')).toEqual({ band: 'months_6_to_12', count: 1, amount: '1000', referencePercent: '30', referenceAmount: '300' });
    expect(band('years_1_to_2')).toEqual({ band: 'years_1_to_2', count: 1, amount: '2000', referencePercent: '50', referenceAmount: '1000' });
    expect(band('years_2_to_3')).toEqual({ band: 'years_2_to_3', count: 1, amount: '4000', referencePercent: '70', referenceAmount: '2800' });
    expect(band('years_3_plus')).toEqual({ band: 'years_3_plus', count: 1, amount: '8000', referencePercent: '100', referenceAmount: '8000' });
    expect(r.overdueTotal).toBe('15100');
    expect(r.referenceTotal).toBe('12100');
    // Only what is past due is listed, the largest amount first.
    expect(r.invoices.map((i) => [i.number, i.amountDue, i.band])).toEqual([
      ['6', '8000', 'years_3_plus'],
      ['5', '4000', 'years_2_to_3'],
      ['4', '2000', 'years_1_to_2'],
      ['3', '1000', 'months_6_to_12'],
      ['2', '100', 'under_6_months'],
    ]);
    expect(r.invoices[0]).toMatchObject({ partyName: 'Khách A', series: 'C26TAA', dueDate: day(-1370), daysOverdue: 1370 });
    expect(r.truncated).toBe(false);
  });

  it('counts what no invoice covers as undated, in no band', async () => {
    const o = await org();
    const p = await party(o, 'Khách B');
    await sale(o, p, '1', day(-300), '700');
    // A 131 debit that names the customer but no invoice: no due date.
    await entry(o, day(-5), [{ account: '131', debit: '50', party: p }, { account: '511', credit: '50' }]);
    const r = await review(o);
    expect(r.undated).toBe('50');
    expect(r.invoices.map((i) => i.amountDue)).toEqual(['700']);
    expect(r.overdueTotal).toBe('700');
  });

  it('reads one company at a time and writes nothing', async () => {
    const o = await org();
    const p = await party(o, 'Khách C');
    await sale(o, p, '1', day(-300), '900');
    const lines = async () => admin(async (c) => (await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_line WHERE org_id = $1', [o.orgId])).rows[0]?.n);
    const before = await lines();
    expect((await review(o, { legalEntityId: o.entity })).legalEntityId).toBe(o.entity);
    expect((await review(await org())).invoices).toEqual([]);
    expect(await lines()).toBe(before);
  });

  it('marks invoices behind an opening balance with opening: true and leaves regular sales invoices unmarked (#6920)', async () => {
    const o = await org();
    const p = await party(o, 'Khách Đầu Kỳ');
    await admin(async (c) => {
      await c.query('BEGIN');
      const entryId = randomUUID();
      await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, 'opening', 'finance.opening_balance', $4, $5)`, [o.orgId, entryId, day(-300), randomUUID(), o.entity]);
      await c.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 1, '131', '5000', '0', $3, $4)`, [o.orgId, entryId, p, o.entity]);
      await c.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 2, '421', '0', '5000', NULL, $3)`, [o.orgId, entryId, o.entity]);
      await c.query(`INSERT INTO ludy_finance.opening_invoice (org_id, entry_id, line_no, invoice_number, issue_date, due_date, amount) VALUES ($1, $2, 1, 'HD-OPEN-1', $3, $4, '5000')`, [o.orgId, entryId, day(-400), day(-370)]);
      await c.query('COMMIT');
    });
    await sale(o, p, '2', day(-250), '1000');
    const r = await review(o);
    const opening = r.invoices.find((i) => i.number === 'HD-OPEN-1');
    const regular = r.invoices.find((i) => i.number === '2');
    expect(opening).toMatchObject({ series: '', number: 'HD-OPEN-1', amountDue: '5000', dueDate: day(-370), opening: true });
    expect(regular).toMatchObject({ series: 'C26TAA', number: '2', amountDue: '1000' });
    expect(regular?.opening).toBeUndefined();
    expect(regular && 'opening' in regular).toBe(false);
  });
});
