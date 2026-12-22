// SPDX-License-Identifier: AGPL-3.0-only
// The year-end revaluation worksheet of foreign-currency balances (#6896, slice 1), on PostgreSQL 17: the open foreign-currency invoices on a date (131 sales, 331 purchases) as they stood then (an invoice dated after the
// date is out, a void dated after it does not close the invoice on the date), the balances typed by the user (the ledger balance of the account on the date when no book value is typed), one typed rate per currency
// (a currency with no rate waits and is never guessed), a typed row on 131 or 331 refused, the invoices the user leaves out, and no leak between orgs. Read only: nothing is written.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { FxRevaluation } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the year-end revaluation worksheet of foreign-currency balances (#6896)', () => {
  const dbName = `ludy_test_fxrev_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@fxrev.test`, name: null });

  interface Org {
    orgId: string;
    owner: string;
    entity: string;
  }
  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  async function newOrg(): Promise<Org> {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
    return { orgId, owner, entity };
  }
  const worksheet = (o: Org, over: Record<string, unknown> = {}) =>
    rt.query<FxRevaluation>('finance.fx.revaluation', { asOf: '2026-12-31', ...over }, { actor: asUser(o.owner), orgId: o.orgId });

  // A balanced entry written by the database owner (the triggers fire as for any writer), with its lines; a line may name a party (131 and 331 lines do).
  async function entry(o: Org, date: string, lines: Array<{ account: string; debit?: number; credit?: number; party?: string }>, over: { document?: string; reverses?: string; revision?: number; voids?: string } = {}): Promise<string> {
    return admin(async (a) => {
      await a.query('BEGIN');
      try {
        const id = (
          await a.query<{ id: string }>(
            'INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id, reverses_entry_id, source_revision) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id',
            [o.orgId, date, 'Bút toán thử', over.document ? 'finance.purchase_document' : over.reverses ? 'kernel.proposal' : 'finance.journal_voucher', over.document ?? randomUUID(), o.entity, over.reverses ?? null, over.revision ?? 1],
          )
        ).rows[0]?.id as string;
        let no = 1;
        for (const l of lines) {
          await a.query('INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id) VALUES ($1, $2, $3, $4, $5, $6, $7)', [o.orgId, id, no++, l.account, l.debit ?? 0, l.credit ?? 0, l.party ?? null]);
        }
        // Reversing a purchase document's entry must void that document in the same transaction (the database refuses it otherwise).
        if (over.voids) {
          await a.query("INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, reversal_entry_id, reason) VALUES ($1, $2, $3, 'Hủy hóa đơn thử')", [o.orgId, over.voids, id]);
        }
        await a.query('COMMIT');
        return id;
      } catch (error) {
        await a.query('ROLLBACK');
        throw error;
      }
    });
  }

  // A foreign-currency invoice and its posting, in ONE transaction (the database refuses a purchase document that is not posted as a journal entry in the same transaction). Purchase: Dr 6422, Cr 331 (party).
  // Sale: Dr 131 (party), Cr 511. The book value is foreign x rate.
  async function invoice(o: Org, p: { direction: 'purchase' | 'sale'; number: string; date: string; currency: string; rate: number; foreign: number }): Promise<{ documentId: string; entryId: string; party: string; book: number }> {
    const book = p.foreign * p.rate;
    return admin(async (a) => {
      await a.query('BEGIN');
      try {
        const party = (await a.query<{ id: string }>('INSERT INTO ludy_kernel.party (org_id, name) VALUES ($1, $2) RETURNING id', [o.orgId, `Đối tác ${p.number}`])).rows[0]?.id as string;
        const documentId = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.purchase_document
               (org_id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total, legal_entity_id)
             VALUES ($1, $2, 'C26TAA', $3, $4, $5, $6, 0, $6, $7, $8, 'entered', $9, 0, $9, $10) RETURNING id`,
            [o.orgId, party, p.number, p.date, p.currency, book, p.direction, p.rate, p.foreign, o.entity],
          )
        ).rows[0]?.id as string;
        const entryId = (
          await a.query<{ id: string }>(
            "INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, 'Hóa đơn thử', 'finance.purchase_document', $3, $4) RETURNING id",
            [o.orgId, p.date, documentId, o.entity],
          )
        ).rows[0]?.id as string;
        const lines = p.direction === 'purchase' ? [['6422', book, 0, null], ['331', 0, book, party]] : [['131', book, 0, party], ['511', 0, book, null]];
        let no = 1;
        for (const [account, debit, credit, linked] of lines) {
          await a.query('INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id) VALUES ($1, $2, $3, $4, $5, $6, $7)', [o.orgId, entryId, no++, account, debit, credit, linked]);
        }
        await a.query('COMMIT');
        return { documentId, entryId, party, book };
      } catch (error) {
        await a.query('ROLLBACK');
        throw error;
      }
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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  describe('the open invoices of one org', () => {
    let o: Org;
    let purchase: { documentId: string; entryId: string; party: string; book: number };
    let sale: { documentId: string; entryId: string; party: string; book: number };

    beforeAll(async () => {
      o = await newOrg();
      // Purchase USD 1,000 at 24,000 (331 holds 24,000,000); sale USD 500 at 24,500 (131 holds 12,250,000); both before the date.
      purchase = await invoice(o, { direction: 'purchase', number: '101', date: '2026-09-15', currency: 'USD', rate: 24000, foreign: 1000 });
      sale = await invoice(o, { direction: 'sale', number: '102', date: '2026-10-20', currency: 'USD', rate: 24500, foreign: 500 });
    });

    it('lists each open invoice with its remaining foreign and VND book value, asks for a rate and guesses none', async () => {
      const view = await worksheet(o);
      expect(view).toMatchObject({ asOf: '2026-12-31', regime: 'tt133', destination: 'tt133_413_net', provisional: true, needsRate: 2, truncated: false });
      // Sales (131) first, then purchases (331), each oldest first.
      expect(view.rows.map((r) => [r.account, r.side, r.currency, r.foreignBalance, r.bookVnd, r.bookSource, r.outcome, r.difference])).toEqual([
        ['131', 'asset', 'USD', '500', '12250000', 'invoice', 'needs_rate', null],
        ['331', 'liability', 'USD', '1000', '24000000', 'invoice', 'needs_rate', null],
      ]);
      // The party the invoice is booked on, for the 131 or 331 line of an entry posted from the worksheet (#6934).
      expect(view.rows.map((r) => r.partyId)).toEqual([sale.party, purchase.party]);
      expect(view.currencies).toEqual([{ currency: 'USD', rate: null }]);
      expect(view.totals).toEqual({ gain: '0', loss: '0', net: '0' });
    });

    it('revalues both sides at the one typed rate: a liability above its book value is a loss, an asset above it a gain', async () => {
      const view = await worksheet(o, { rates: [{ currency: 'USD', rate: '25000' }] });
      // 331: 1,000 x 25,000 = 25,000,000 against 24,000,000 -> loss 1,000,000. 131: 500 x 25,000 = 12,500,000 against 12,250,000 -> gain 250,000.
      expect(view.rows.map((r) => [r.account, r.revaluedVnd, r.difference, r.outcome])).toEqual([
        ['131', '12500000', '250000', 'gain'],
        ['331', '25000000', '-1000000', 'loss'],
      ]);
      expect(view.totals).toEqual({ gain: '250000', loss: '1000000', net: '-750000' });
      expect(view.needsRate).toBe(0);
      expect(view.currencies).toEqual([{ currency: 'USD', rate: '25000' }]);
    });

    it('leaves out an invoice the user names: listed, marked and never counted', async () => {
      const view = await worksheet(o, { rates: [{ currency: 'USD', rate: '25000' }], excludedDocumentIds: [sale.documentId] });
      expect(view.rows.find((r) => r.documentId === sale.documentId)).toMatchObject({ excluded: true, outcome: 'gain' });
      expect(view.totals).toEqual({ gain: '0', loss: '1000000', net: '-1000000' });
    });

    it('reads the books as they stood on the date: an invoice dated after it is out, and a void dated after it does not close the invoice on the date', async () => {
      const late = await invoice(o, { direction: 'purchase', number: '103', date: '2027-01-10', currency: 'USD', rate: 25100, foreign: 100 });
      expect((await worksheet(o)).rows.map((r) => r.documentId)).toEqual([sale.documentId, purchase.documentId]);
      expect((await worksheet(o, { asOf: '2027-01-31' })).rows.map((r) => r.documentId)).toEqual([sale.documentId, purchase.documentId, late.documentId]);
      // The purchase is voided on 2027-01-05: still open at the year end, gone at the end of January.
      await entry(o, '2027-01-05', [{ account: '6422', credit: purchase.book }, { account: '331', debit: purchase.book, party: purchase.party }], { reverses: purchase.entryId, voids: purchase.documentId });
      expect((await worksheet(o)).rows.map((r) => r.documentId)).toContain(purchase.documentId);
      expect((await worksheet(o, { asOf: '2027-01-31' })).rows.map((r) => r.documentId)).toEqual([sale.documentId, late.documentId]);
    });
  });

  it('keeps the amount an invoice had on the date when it is corrected after it: voided and recorded again in January, the year end still shows the original', async () => {
    const o = await newOrg();
    // The database allows one revision of a purchase document entry, so a document is corrected by voiding it and recording it again.
    const inv = await invoice(o, { direction: 'purchase', number: '301', date: '2026-11-10', currency: 'USD', rate: 24000, foreign: 100 });
    await entry(o, '2027-01-15', [{ account: '6422', credit: inv.book }, { account: '331', debit: inv.book, party: inv.party }], { reverses: inv.entryId, voids: inv.documentId });
    const again = await invoice(o, { direction: 'purchase', number: '301A', date: '2027-01-15', currency: 'USD', rate: 24500, foreign: 100 });
    const yearEnd = await worksheet(o);
    expect(yearEnd.rows.map((r) => [r.documentId, r.bookVnd])).toEqual([[inv.documentId, '2400000']]);
    const january = await worksheet(o, { asOf: '2027-01-31' });
    expect(january.rows.map((r) => [r.documentId, r.bookVnd])).toEqual([[again.documentId, '2450000']]);
  });

  describe('the balances the user types', () => {
    let o: Org;

    beforeAll(async () => {
      o = await newOrg();
      // The ledger holds 48,000,000 dong on 1122 on 31 December, and 10,000,000 more after it.
      await entry(o, '2026-11-02', [{ account: '1122', debit: 48000000 }, { account: '4111', credit: 48000000 }]);
      await entry(o, '2027-01-04', [{ account: '1122', debit: 10000000 }, { account: '4111', credit: 10000000 }]);
    });

    it('takes the ledger balance of the account on the date when no book value is typed, and the typed one when it is', async () => {
      const rates = [{ currency: 'USD', rate: '25000' }];
      const view = await worksheet(o, { rates, items: [{ account: '1122', currency: 'USD', foreignBalance: '2000', label: 'Vietcombank USD' }] });
      // 2,000 x 25,000 = 50,000,000 against 48,000,000 -> gain 2,000,000; the 10,000,000 of January is not in the balance on 31 December.
      expect(view.rows).toMatchObject([{ source: 'typed', side: 'asset', account: '1122', label: 'Vietcombank USD', bookVnd: '48000000', bookSource: 'ledger', difference: '2000000', outcome: 'gain' }]);
      const typed = await worksheet(o, { rates, items: [{ account: '1122', currency: 'USD', foreignBalance: '2000', bookVnd: '49000000' }] });
      expect(typed.rows[0]).toMatchObject({ bookVnd: '49000000', bookSource: 'typed', difference: '1000000' });
      const later = await worksheet(o, { asOf: '2027-01-31', rates, items: [{ account: '1122', currency: 'USD', foreignBalance: '2000' }] });
      expect(later.rows[0]).toMatchObject({ bookVnd: '58000000', difference: '-8000000', outcome: 'loss' });
    });

    it('treats a class 3 account as a liability, and shows a currency with no rate as waiting', async () => {
      const view = await worksheet(o, { rates: [{ currency: 'USD', rate: '25000' }], items: [{ account: '341', currency: 'USD', foreignBalance: '1000', bookVnd: '26000000' }, { account: '341', currency: 'EUR', foreignBalance: '100', bookVnd: '2600000' }] });
      expect(view.rows.map((r) => [r.currency, r.side, r.outcome, r.difference])).toEqual([
        ['USD', 'liability', 'gain', '1000000'],
        ['EUR', 'liability', 'needs_rate', null],
      ]);
      expect(view.needsRate).toBe(1);
      expect(view.totals).toEqual({ gain: '1000000', loss: '0', net: '1000000' });
    });

    it('refuses two rows that take the same ledger balance, and accepts them once one has its own book value', async () => {
      const rates = [{ currency: 'USD', rate: '25000' }];
      await expect(worksheet(o, { rates, items: [{ account: '1122', currency: 'USD', foreignBalance: '1' }, { account: '112', currency: 'USD', foreignBalance: '1' }] })).rejects.toMatchObject({ code: 'FX_REVALUATION_OVERLAP', status: 422 });
      await expect(worksheet(o, { rates, items: [{ account: '1122', currency: 'USD', foreignBalance: '1' }, { account: '1122', currency: 'EUR', foreignBalance: '1' }] })).rejects.toMatchObject({ code: 'FX_REVALUATION_OVERLAP' });
      const view = await worksheet(o, { rates, items: [{ account: '1122', currency: 'USD', foreignBalance: '1' }, { account: '112', currency: 'USD', foreignBalance: '1', bookVnd: '30000' }] });
      expect(view.rows.map((r) => [r.account, r.bookVnd, r.bookSource])).toEqual([['1122', '48000000', 'ledger'], ['112', '30000', 'typed']]);
    });

    it('refuses what it cannot work out: a typed row on 131 or 331, a class 5 account, two rates for one currency, a currency it does not know, a book value with cents', async () => {
      await expect(worksheet(o, { items: [{ account: '331', currency: 'USD', foreignBalance: '1' }] })).rejects.toMatchObject({ code: 'FX_REVALUATION_ACCOUNT', status: 422 });
      await expect(worksheet(o, { items: [{ account: '1311', currency: 'USD', foreignBalance: '1' }] })).rejects.toMatchObject({ code: 'FX_REVALUATION_ACCOUNT' });
      await expect(worksheet(o, { items: [{ account: '511', currency: 'USD', foreignBalance: '1' }] })).rejects.toMatchObject({ code: 'FX_REVALUATION_ACCOUNT' });
      await expect(worksheet(o, { rates: [{ currency: 'USD', rate: '25000' }, { currency: 'USD', rate: '25100' }] })).rejects.toMatchObject({ code: 'FX_REVALUATION_RATE_DUPLICATE' });
      await expect(worksheet(o, { items: [{ account: '1122', currency: 'XYZ', foreignBalance: '1' }] })).rejects.toMatchObject({ code: 'FX_REVALUATION_CURRENCY' });
      await expect(worksheet(o, { items: [{ account: '1122', currency: 'USD', foreignBalance: '1', bookVnd: '100.5' }] })).rejects.toMatchObject({ code: 'FX_REVALUATION_AMOUNT' });
      await expect(worksheet(o, { items: [{ account: '1122', currency: 'USD', foreignBalance: '1.234' }] })).rejects.toMatchObject({ code: 'FX_REVALUATION_AMOUNT' });
    });
  });

  it('says where the difference goes under the books the entity keeps: TT133 through 413, TT99 straight to 515 or 635', async () => {
    const o = await newOrg();
    expect(await worksheet(o)).toMatchObject({ regime: 'tt133', destination: 'tt133_413_net' });
    await admin((c) => c.query("INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt99', '2026.1', '2026-01-01')", [o.orgId, o.entity]));
    expect(await worksheet(o)).toMatchObject({ regime: 'tt99', destination: 'tt99_direct' });
    // The books on the date decide: before the switch the entity still kept TT133.
    expect(await worksheet(o, { asOf: '2025-12-31' })).toMatchObject({ regime: 'tt133', destination: 'tt133_413_net' });
  });

  it('reads only the org asked for: another org sees none of these invoices or balances', async () => {
    const a = await newOrg();
    const b = await newOrg();
    await invoice(a, { direction: 'purchase', number: '201', date: '2026-08-01', currency: 'USD', rate: 24000, foreign: 10 });
    expect((await worksheet(a, { rates: [{ currency: 'USD', rate: '25000' }] })).rows).toHaveLength(1);
    const other = await worksheet(b, { rates: [{ currency: 'USD', rate: '25000' }] });
    expect(other.rows).toEqual([]);
    expect(other.totals).toEqual({ gain: '0', loss: '0', net: '0' });
  });

  it('folds duplicate-party VND settlement vouchers and scopes fx_settled by legal entity (#8548)', async () => {
    const o = await newOrg();
    const inv = await invoice(o, { direction: 'purchase', number: '401', date: '2026-09-10', currency: 'USD', rate: 24000, foreign: 100 });
    // Keep a second open invoice so party 331 balance stays positive even after the VND voucher settles #401.
    const inv2 = await invoice(o, { direction: 'purchase', number: '402', date: '2026-09-12', currency: 'USD', rate: 24000, foreign: 50 });

    let otherEntity = '';
    let otherDocId = '';
    await admin(async (a) => {
      await a.query('BEGIN');
      try {
        // Mark inv's party as a duplicate of a canonical kept party, and merge inv2's party too so 331 balance remains > 0.
        const keptParty = (await a.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name) VALUES ($1, 'Nhà cung cấp chính') RETURNING id", [o.orgId])).rows[0]?.id as string;
        await a.query('UPDATE ludy_kernel.party SET duplicate_of = $1 WHERE org_id = $2 AND id = ANY($3::uuid[])', [keptParty, o.orgId, [inv.party, inv2.party]]);

        // Record a VND cash_payment voucher on keptParty matching inv (#401) by invoice number/series and amount.
        const proposalId = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_kernel.proposal (org_id, legal_entity_id, kind, command, title, payload, status)
             VALUES ($1, $2, 'finance.voucher', 'finance.cash_voucher.record', 'Chi tiền #401', $3::jsonb, 'executed') RETURNING id`,
            [o.orgId, o.entity, JSON.stringify({ matchedBy: { invoice: { number: '401', series: 'C26TAA' } } })],
          )
        ).rows[0]?.id as string;
        const voucherId = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.cash_voucher (org_id, legal_entity_id, voucher_type, voucher_date, cash_account, party_id, amount, description, proposal_id)
             VALUES ($1, $2, 'cash_payment', '2026-10-01', '1111', $3, $4, 'Thanh toán #401', $5) RETURNING id`,
            [o.orgId, o.entity, keptParty, inv.book, proposalId],
          )
        ).rows[0]?.id as string;
        const vEntryId = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (org_id, legal_entity_id, entry_date, description, source_type, source_id)
             VALUES ($1, $2, '2026-10-01', 'Chi tiền #401', 'finance.cash_voucher', $3) RETURNING id`,
            [o.orgId, o.entity, voucherId],
          )
        ).rows[0]?.id as string;
        await a.query(
          'INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id) VALUES ($1, $2, 1, $3, $4, 0, $5), ($1, $2, 2, $6, 0, $4, NULL)',
          [o.orgId, vEntryId, '331', inv.book, keptParty, '1111'],
        );

        // Create a second legal entity with its own FX invoice and partial FX settlement (30 of 50 USD):
        // verifies fx_settled scopes by legal_entity_id cleanly for each entity.
        otherEntity = (
          await a.query<{ id: string }>(
            "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh FX', 'branch', $2) RETURNING id",
            [o.orgId, o.owner],
          )
        ).rows[0]?.id as string;
        otherDocId = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.purchase_document
               (org_id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total, legal_entity_id)
             VALUES ($1, $2, 'C26TAA', '403', '2026-09-15', 'USD', 1200000, 0, 1200000, 'purchase', 24000, 'entered', 50, 0, 50, $3) RETURNING id`,
            [o.orgId, keptParty, otherEntity],
          )
        ).rows[0]?.id as string;
        const otherInvEntryId = (
          await a.query<{ id: string }>(
            "INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, '2026-09-15', 'Hóa đơn chi nhánh', 'finance.purchase_document', $2, $3) RETURNING id",
            [o.orgId, otherDocId, otherEntity],
          )
        ).rows[0]?.id as string;
        await a.query(
          'INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id) VALUES ($1, $2, 1, $3, 1200000, 0, NULL), ($1, $2, 2, $4, 0, 1200000, $5)',
          [o.orgId, otherInvEntryId, '6422', '331', keptParty],
        );
        const otherVoucherId = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.cash_voucher (org_id, legal_entity_id, voucher_type, voucher_date, cash_account, party_id, amount, description, fx_settlements)
             VALUES ($1, $2, 'cash_payment', '2026-10-05', '1111', $3, 720000, 'Chi một phần chi nhánh', $4::jsonb) RETURNING id`,
            [
              o.orgId,
              otherEntity,
              keptParty,
              JSON.stringify([
                {
                  voucherLineNo: 1,
                  settlementJournalLineNo: 1,
                  documentId: otherDocId,
                  accountCode: '331',
                  currency: 'USD',
                  foreignAmount: '30',
                  bookRate: '24000',
                  settlementRate: '24000',
                  bookVnd: '720000',
                  paidVnd: '720000',
                  fxDiffVnd: '0',
                },
              ]),
            ],
          )
        ).rows[0]?.id as string;
        const otherEntryId = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (org_id, legal_entity_id, entry_date, description, source_type, source_id)
             VALUES ($1, $2, '2026-10-05', 'Chi một phần chi nhánh', 'finance.cash_voucher', $3) RETURNING id`,
            [o.orgId, otherEntity, otherVoucherId],
          )
        ).rows[0]?.id as string;
        await a.query(
          'INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id) VALUES ($1, $2, 1, $3, 720000, 0, $4), ($1, $2, 2, $5, 0, 720000, NULL)',
          [o.orgId, otherEntryId, '331', keptParty, '1111'],
        );
        await a.query('COMMIT');
      } catch (error) {
        await a.query('ROLLBACK');
        throw error;
      }
    });

    const view = await worksheet(o, { rates: [{ currency: 'USD', rate: '25000' }] });
    // #401 is excluded via duplicate-party VND voucher match; #402 remains fully open.
    expect(view.rows.map((r) => [r.documentId, r.foreignBalance, r.bookVnd])).toEqual([[inv2.documentId, '50', String(inv2.book)]]);
    // Second entity sees only its own partially settled invoice (20 USD / 480,000 VND remaining).
    const otherView = await worksheet(o, { legalEntityId: otherEntity, rates: [{ currency: 'USD', rate: '25000' }] });
    expect(otherView.rows.map((r) => [r.documentId, r.foreignBalance, r.bookVnd])).toEqual([[otherDocId, '20', '480000']]);
  });

  it('revalues international (US GAAP / USD) open invoices on 1100/2000, reads 2xxx liabilities as credit balance, and refuses typed 1100/2000 (#11800)', async () => {
    const owner = await person('intl-owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Intl FX ${randomUUID().slice(0, 6)}`, randomUUID(), 'team', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const entity = await admin(
      async (c) =>
        (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]
          ?.id as string,
    );
    await rt.execute(
      'finance.books.configure_global',
      { legalEntityId: entity, regime: 'us_gaap', fiscalYearEndMonth: 12 },
      { actor: { type: 'user', userId: owner, aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) }, orgId },
    );

    const o: Org = { orgId, owner, entity };
    let saleDocId = '';
    let purchaseDocId = '';
    await admin(async (a) => {
      await a.query('BEGIN');
      try {
        const customer = (
          await a.query<{ id: string }>('INSERT INTO ludy_kernel.party (org_id, name) VALUES ($1, $2) RETURNING id', [
            orgId,
            'EU Customer',
          ])
        ).rows[0]!.id;
        const supplier = (
          await a.query<{ id: string }>('INSERT INTO ludy_kernel.party (org_id, name) VALUES ($1, $2) RETURNING id', [
            orgId,
            'EU Supplier',
          ])
        ).rows[0]!.id;

        // Open EUR sale invoice: 1000 EUR @ 1.05 = 1050 USD on 1100 (AR) / 4000 (Revenue).
        saleDocId = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.purchase_document
               (org_id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total, legal_entity_id)
             VALUES ($1, $2, 'INV', 'US-001', '2026-11-15', 'EUR', 1050, 0, 1050, 'sale', 1.05, 'entered', 1000, 0, 1000, $3) RETURNING id`,
            [orgId, customer, entity],
          )
        ).rows[0]!.id;
        const saleEntryId = (
          await a.query<{ id: string }>(
            "INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, '2026-11-15', 'EU sale', 'finance.purchase_document', $2, $3) RETURNING id",
            [orgId, saleDocId, entity],
          )
        ).rows[0]!.id;
        await a.query(
          'INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id) VALUES ($1, $2, 1, $3, 1050, 0, $4), ($1, $2, 2, $5, 0, 1050, NULL)',
          [orgId, saleEntryId, '1100', customer, '4000'],
        );

        // Open EUR purchase invoice: 500 EUR @ 1.04 = 520 USD on 6300 (Operating Expense) / 2000 (AP).
        purchaseDocId = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.purchase_document
               (org_id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total, legal_entity_id)
             VALUES ($1, $2, 'BILL', 'US-002', '2026-11-20', 'EUR', 520, 0, 520, 'purchase', 1.04, 'entered', 500, 0, 500, $3) RETURNING id`,
            [orgId, supplier, entity],
          )
        ).rows[0]!.id;
        const purchaseEntryId = (
          await a.query<{ id: string }>(
            "INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, '2026-11-20', 'EU purchase', 'finance.purchase_document', $2, $3) RETURNING id",
            [orgId, purchaseDocId, entity],
          )
        ).rows[0]!.id;
        await a.query(
          'INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id) VALUES ($1, $2, 1, $3, 520, 0, NULL), ($1, $2, 2, $4, 0, 520, $5)',
          [orgId, purchaseEntryId, '6300', '2000', supplier],
        );

        // EUR short-term loan on 2400 (liability, credit balance 115 USD) and EUR bank on 1010 (asset, debit balance 115 USD).
        const loanEntryId = (
          await a.query<{ id: string }>(
            "INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, '2026-12-01', 'EUR loan draw', 'finance.journal_voucher', $2, $3) RETURNING id",
            [orgId, randomUUID(), entity],
          )
        ).rows[0]!.id;
        await a.query(
          'INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id) VALUES ($1, $2, 1, $3, 115, 0, NULL), ($1, $2, 2, $4, 0, 115, NULL)',
          [orgId, loanEntryId, '1010', '2400'],
        );
        await a.query('COMMIT');
      } catch (error) {
        await a.query('ROLLBACK');
        throw error;
      }
    });

    const view = await worksheet(o, {
      rates: [{ currency: 'EUR', rate: '1.10' }],
      items: [{ account: '2400', currency: 'EUR', foreignBalance: '100' }],
    });
    expect(view.regime).toBe('us_gaap');
    expect(view.destination).toBe('intl_direct');
    expect(view.rows.map((r) => [r.source, r.side, r.account, r.documentId, r.bookVnd, r.revaluedVnd, r.difference, r.outcome])).toEqual([
      ['invoice', 'asset', '1100', saleDocId, '1050', '1100', '50', 'gain'],
      ['invoice', 'liability', '2000', purchaseDocId, '520', '550', '-30', 'loss'],
      ['typed', 'liability', '2400', null, '115', '110', '5', 'gain'],
    ]);
    expect(view.totals).toEqual({ gain: '55', loss: '30', net: '25' });

    // Typed rows on international AR/AP (1100 / 2000), covering prefixes (110 / 200), or equity (3000) are refused to prevent double-counting.
    for (const badAccount of ['110', '1100', '200', '2000', '3000']) {
      await expect(
        worksheet(o, {
          rates: [{ currency: 'EUR', rate: '1.10' }],
          items: [{ account: badAccount, currency: 'EUR', foreignBalance: '100', bookVnd: '100' }],
        }),
      ).rejects.toMatchObject({ code: 'FX_REVALUATION_ACCOUNT', status: 422 });
    }
  });
});
