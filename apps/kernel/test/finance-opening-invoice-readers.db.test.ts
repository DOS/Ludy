// SPDX-License-Identifier: AGPL-3.0-only
// The readers that lay a party's balance over the invoices entered behind its opening balance (#6898), on PostgreSQL 17, from a real ledger: the aging of receivables and of payables, the reminder draft, and the cash
// forecast. The opening invoices are the oldest documents of a party, so a receipt settles them first and the part of the opening balance no invoice covers stays undated; a receivable's own due date is kept and
// none means the terms rule; a payable with no due date is dated by the standard terms and said to be an estimate; the invoices of a party marked as a duplicate are read as the kept party's; the invoices of a REVERSED
// opening entry count for nothing, and a new opening entry starts with none. The rules of the table and the commands are in finance-opening-invoice.db.test.ts.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday, type CashForecast, type PaymentReminderDraft, type PaymentReminderList, type PaymentReminderSent } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { addDays, financeCommands, financeQueries, zPaymentReminderMail, type FinanceAging } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';
import { syncPeriodBalanceDelta } from './finance-period-delta-sync.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const TODAY = vietnamToday();
const day = (n: number) => addDays(TODAY, n);

suite('the readers over the invoices behind an opening balance (#6898)', () => {
  const dbName = `ludy_test_opening_readers_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  type Org = { orgId: string; owner: string; entity: string };
  async function org(): Promise<Org> {
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@opening-readers.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Số dư đầu kỳ ${randomUUID().slice(0, 6)}`);
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
    return { orgId, owner, entity };
  }
  const party = async (o: Org, name: string, email: string | null = null) => {
    const id = randomUUID();
    await admin((c) => c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name, email) VALUES ($1, $2, 'organization', $3, $4)", [o.orgId, id, name, email]));
    return id;
  };
  const aging = (o: Org, side: 'receivable' | 'payable') => rt.query<FinanceAging>('finance.aging', { side }, { actor: asUser(o.owner), orgId: o.orgId });
  const forecast = (o: Org) => rt.query<CashForecast>('finance.cash_forecast', {}, { actor: asUser(o.owner), orgId: o.orgId });
  const list = (o: Org) => rt.query<PaymentReminderList>('finance.payment_reminders.list', {}, { actor: asUser(o.owner), orgId: o.orgId });
  const draft = (o: Org, partyId: string) => rt.query<PaymentReminderDraft>('finance.payment_reminder.draft', { partyId }, { actor: asUser(o.owner), orgId: o.orgId });
  const at = (f: CashForecast, date: string) => f.series.find((d) => d.date === date)?.balance;
  const ZERO = { not_due: '0', overdue_1_30: '0', overdue_31_60: '0', overdue_61_90: '0', overdue_over_90: '0' };

  type Line = { account: string; debit?: string; credit?: string; party?: string | null };
  // One balanced entry of the default entity, as the commands write one; `source` makes it an opening entry (or not), `reverses` the reversal of another.
  async function entry(o: Org, source: string, date: string, lines: Line[], reverses: string | null = null): Promise<string> {
    return admin(async (c) => {
      await c.query('BEGIN');
      const id = randomUUID();
      await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id, reverses_entry_id) VALUES ($1, $2, $3, 'opening readers test', $4, $5, $6, $7)`, [
        o.orgId,
        id,
        date,
        source,
        randomUUID(),
        o.entity,
        reverses,
      ]);
      let n = 1;
      for (const l of lines) {
        await c.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [
          o.orgId,
          id,
          n++,
          l.account,
          l.debit ?? '0',
          l.credit ?? '0',
          l.party ?? null,
          o.entity,
        ]);
      }
      await syncPeriodBalanceDelta(c, o.orgId, id);
      await c.query('COMMIT');
      return id;
    });
  }
  // The invoices behind one line of an opening entry, written as the database owner (the table's own triggers still check them).
  async function breakdown(o: Org, entryId: string, lineNo: number, rows: Array<{ number: string; issue: string; due?: string | null; amount: string }>): Promise<void> {
    for (const r of rows) {
      await admin((c) =>
        c.query('INSERT INTO ludy_finance.opening_invoice (org_id, entry_id, line_no, invoice_number, issue_date, due_date, amount) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
          o.orgId,
          entryId,
          lineNo,
          r.number,
          r.issue,
          r.due ?? null,
          r.amount,
        ]),
      );
    }
  }
  // A receipt from the customer: Dr 112, Cr 131 naming it.
  const receipt = (o: Org, p: string, date: string, amount: string) => entry(o, 'finance.journal_voucher', date, [{ account: '112', debit: amount }, { account: '131', credit: amount, party: p }]);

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
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  // The opening entry of a customer with 1,000,000 on 131, dated 30 days ago, and 900,000 of it broken down into two invoices issued before that date (the rest, 100,000, has no invoice behind it).
  async function customerOpening(o: Org, a: string): Promise<string> {
    const opening = await entry(o, 'finance.opening_balance', day(-30), [{ account: '131', debit: '1000000', party: a }, { account: '421', credit: '1000000' }]);
    await breakdown(o, opening, 1, [
      { number: 'HD-1', issue: day(-150), amount: '600000' },
      { number: 'HD-2', issue: day(-100), due: day(-40), amount: '300000' },
    ]);
    return opening;
  }

  it('ages the receivables by the invoices behind the opening balance, and a receipt settles the oldest first', async () => {
    const o = await org();
    const a = await party(o, 'Khách A');
    await customerOpening(o, a);
    // HD-1 has no due date of its own: 30 days after its date, 120 days ago. HD-2 was due 40 days ago. 100,000 of the balance has no invoice behind it.
    const before = await aging(o, 'receivable');
    expect(before.buckets).toEqual({ ...ZERO, overdue_over_90: '600000', overdue_31_60: '300000' });
    expect(before).toMatchObject({ undated: '100000', advances: '0', estimatedDueDates: false, truncated: false });
    expect(before.overdue).toMatchObject({ total: '900000', partyCount: 1 });
    // A receipt of 700,000 settles the part with no invoice (the oldest) and HD-1, leaving HD-2 part of what is open.
    await receipt(o, a, day(-10), '700000');
    const after = await aging(o, 'receivable');
    expect(after.buckets).toEqual({ ...ZERO, overdue_31_60: '300000' });
    expect(after.undated).toBe('0');
  });

  it('ages the payables by the invoices behind the opening balance: a due date given, and an estimate when none', async () => {
    const o = await org();
    const s = await party(o, 'Nhà cung cấp S');
    const opening = await entry(o, 'finance.opening_balance', day(-10), [{ account: '156', debit: '800000' }, { account: '331', credit: '800000', party: s }]);
    await breakdown(o, opening, 2, [
      { number: 'NCC-1', issue: day(-60), due: day(-10), amount: '500000' },
      { number: 'NCC-2', issue: day(-20), amount: '300000' },
    ]);
    const a = await aging(o, 'payable');
    // NCC-1 was due 10 days ago; NCC-2 has no due date, so 30 days after its date: in 10 days, said to be an estimate.
    expect(a.buckets).toEqual({ ...ZERO, overdue_1_30: '500000', not_due: '300000' });
    expect(a).toMatchObject({ undated: '0', estimatedDueDates: true });
  });

  it('puts the payable behind the opening balance on its due date in the cash forecast', async () => {
    const o = await org();
    const s = await party(o, 'Nhà cung cấp S');
    const opening = await entry(o, 'finance.opening_balance', day(-5), [
      { account: '112', debit: '5000000' },
      { account: '156', debit: '800000' },
      { account: '331', credit: '800000', party: s },
      { account: '411', credit: '5000000' },
    ]);
    await breakdown(o, opening, 3, [{ number: 'NCC-F', issue: day(-5), due: day(10), amount: '800000' }]);
    const f = await forecast(o);
    // Not due yet: the cash stays until the 10th day, then the invoice goes out of it.
    expect(at(f, TODAY)).toBe('5000000');
    expect(at(f, day(9))).toBe('5000000');
    expect(at(f, day(10))).toBe('4200000');
  });

  it('names an opening invoice in the reminder draft as the opening balance, and reads a duplicate party as the kept one', async () => {
    const o = await org();
    const a = await party(o, 'Khách A');
    const d = await party(o, 'Khách A trùng');
    const opening = await entry(o, 'finance.opening_balance', day(-30), [
      { account: '131', debit: '500000', party: a },
      { account: '131', debit: '400000', party: d },
      { account: '421', credit: '900000' },
    ]);
    await breakdown(o, opening, 1, [{ number: 'HD-1', issue: day(-150), amount: '500000' }]);
    await breakdown(o, opening, 2, [{ number: 'HD-D', issue: day(-120), amount: '400000' }]);
    await rt.execute('kernel.party.mark_duplicate', { partyId: d, keepId: a }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    const view = await draft(o, a);
    // Both are the kept customer's, the oldest first, each with its own number, no series, and the opening flag the mail words as the opening balance.
    expect(view.invoices.map((i) => [i.number, i.series, i.opening, i.amountDue, i.dueDate])).toEqual([
      ['HD-1', '', true, '500000', day(-120)],
      ['HD-D', '', true, '400000', day(-90)],
    ]);
    expect(view.total).toBe('900000');
  });

  it('keeps the invoices of an opening entry in force on a day before a later reversal', async () => {
    const o = await org();
    const a = await party(o, 'Khách A');
    const opening = await customerOpening(o, a);
    // The opening entry (30 days ago) is reversed 10 days ago, not on its own date.
    await entry(o, 'kernel.proposal', day(-10), [{ account: '131', credit: '1000000', party: a }, { account: '421', debit: '1000000' }], opening);
    // Read as at 20 days ago the reversal has not happened: the balance still holds the line, so both invoices are open: HD-1 was due 100 days before that day, HD-2 20 days before it, and 100,000 of the line has no invoice.
    const past = await rt.query<FinanceAging>('finance.aging', { side: 'receivable', asOf: day(-20) }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(past.buckets).toEqual({ ...ZERO, overdue_over_90: '600000', overdue_1_30: '300000' });
    expect(past.undated).toBe('100000');
  });

  it('counts the invoices of a reversed opening entry for nothing, and a new opening entry starts with none', async () => {
    const o = await org();
    const a = await party(o, 'Khách A');
    const opening = await customerOpening(o, a);
    expect((await aging(o, 'receivable')).buckets.overdue_over_90).toBe('600000');
    // The opening entry is reversed on its own date and imported again with the same balance and no breakdown.
    await entry(o, 'kernel.proposal', day(-30), [{ account: '131', credit: '1000000', party: a }, { account: '421', debit: '1000000' }], opening);
    await entry(o, 'finance.opening_balance', day(-30), [{ account: '131', debit: '1000000', party: a }, { account: '421', credit: '1000000' }]);
    const view = await aging(o, 'receivable');
    expect(view.buckets).toEqual(ZERO);
    expect(view.undated).toBe('1000000');
  });

  it('reads opening invoices in the org book currency when the book is not VND (#6918)', async () => {
    const o = await org();
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant SET base_currency = 'USD' WHERE org_id = $1`, [o.orgId]));
    const a = await party(o, 'Customer USD', 'usd-customer@opening-readers.test');
    const s = await party(o, 'Supplier USD');
    const opening = await entry(o, 'finance.opening_balance', day(-30), [
      { account: '131', debit: '1200', party: a },
      { account: '156', debit: '800' },
      { account: '331', credit: '800', party: s },
      { account: '421', credit: '1200' },
    ]);
    await breakdown(o, opening, 1, [{ number: 'INV-USD-1', issue: day(-90), due: day(-45), amount: '1200' }]);
    await breakdown(o, opening, 3, [{ number: 'BILL-USD-1', issue: day(-60), due: day(-15), amount: '800' }]);

    const reminders = await list(o);
    expect(reminders.currency).toBe('USD');
    expect(reminders.customers).toHaveLength(1);
    expect(reminders.customers[0]).toMatchObject({ partyId: a, hasForeignCurrency: false, foreignTotals: [], total: '1200' });

    const view = await draft(o, a);
    expect(view.currency).toBe('USD');
    expect(view.hasForeignCurrency).toBe(false);
    expect(view.foreignTotals).toEqual([]);
    expect(view.invoices).toHaveLength(1);
    expect(view.invoices[0]).toMatchObject({ number: 'INV-USD-1', currency: 'USD', opening: true, amountDue: '1200', foreignTotal: null, foreignAmountDue: null });

    await rt.execute<PaymentReminderSent>(
      'finance.payment_reminder.send',
      {
        partyId: view.partyId,
        level: view.level,
        total: view.total,
        invoiceKey: view.invoiceKey,
        subject: view.words.subject,
        greeting: view.words.greeting,
        lead: view.words.lead,
        closing: view.words.closing,
        payToId: null,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const mailRows = await admin(async (c) =>
      (await c.query<{ payload: unknown }>('SELECT payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND source_id = $2 ORDER BY created_at DESC LIMIT 1', [o.orgId, a])).rows,
    );
    const mail = zPaymentReminderMail.parse(mailRows[0]?.payload);
    expect(mail.currency).toBe('USD');
    expect(mail.invoices).toHaveLength(1);
    expect(mail.invoices[0]).toMatchObject({ number: 'INV-USD-1', currency: 'USD', opening: true, amountDue: '1200' });
    expect(mail.invoices[0]?.invoiceCurrency).toBeUndefined();

    const payables = await aging(o, 'payable');
    expect(payables.buckets).toEqual({ ...ZERO, overdue_1_30: '800' });
  });

  it('keeps VND opening invoices in VND and does not suppress the VietQR code (#6918)', async () => {
    const o = await org();
    const a = await party(o, 'Khách VND');
    await customerOpening(o, a);
    await admin((c) => c.query(`INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number, bank_code) VALUES ($1, $2, '112', '7766554433', 'VCB')`, [o.orgId, o.entity]));
    const view = await draft(o, a);
    expect(view.currency).toBe('VND');
    expect(view.hasForeignCurrency).toBe(false);
    expect(view.invoices.every((i) => i.currency === 'VND')).toBe(true);
    expect(view.payTo[0]?.qr ?? null).not.toBeNull();
  });
});
