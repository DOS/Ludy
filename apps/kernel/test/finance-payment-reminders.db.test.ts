// SPDX-License-Identifier: AGPL-3.0-only
// Customer payment reminders (#2488) on PostgreSQL 17: the overdue list (invoices past their due date with an amount left, the customer's 131 balance
// laid over them newest first, partial payments counted), the draft, and the send: a mail queued to the customer's email, its facts rebuilt from the
// books whatever words come with it, refused when the books moved since the draft, asked to confirm a second reminder of one level within three days,
// audited, and out of reach for a viewer. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { normalizeStatementAmount, vietnamToday, type BankLineVoucher, type BankStatementRow, type CustomerCollectionList, type PaymentReminderDraft, type PaymentReminderList, type PaymentReminderSent, type PaymentReminderVietQr } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { buildVietQrPayload } from '@ludy/l10n-vn';
import { addDays, financeCommands, financeQueries, paymentReminderSource, renderPaymentReminderMail, zPaymentReminderMail } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const TODAY = vietnamToday();
// The invoice date that makes an invoice `late` days past its due date under the 30 day terms.
const dated = (late: number) => addDays(TODAY, -(30 + late));

suite('customer payment reminders (#2488)', () => {
  const dbName = `ludy_test_payment_reminders_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;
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
  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@company.test`, name: null });
  type Org = { orgId: string; owner: string; member: string; viewer: string; entity: string };
  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Bán Hàng ${randomUUID().slice(0, 6)}`);
    const member = await identity('member');
    const viewer = await identity('viewer');
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [orgId, member, viewer]);
    });
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
    return { orgId, owner, member, viewer, entity };
  }
  async function globalOrg(baseCurrency: string = 'USD'): Promise<Org> {
    const owner = await identity('global-owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Global Seller ${randomUUID().slice(0, 6)}`, randomUUID(), 'team', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency,
    });
    const member = await identity('global-member');
    const viewer = await identity('global-viewer');
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [orgId, member, viewer]);
    });
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
    return { orgId, owner, member, viewer, entity };
  }
  const execute = <T>(o: Org, name: string, input: unknown, user = o.owner) => rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  const query = <T>(o: Org, name: string, input: unknown, user = o.owner) => rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });
  const customer = async (o: Org, name: string, email: string | null) => (await execute<{ partyId: string }>(o, 'kernel.party.create', { kind: 'organization', name, ...(email ? { email } : {}) })).partyId;

  // A sales invoice with its entry (Dr 131, Cr 511), written the way finance.purchase.record writes one, in one transaction.
  async function sale(
    o: Org,
    party: string,
    number: string,
    date: string,
    total: string,
    adjusts?: { number: string; date: string },
    entity: string = o.entity,
    foreign?: { currency: string; rate: string; total: string },
    options?: { series?: string; currency?: string; receivableAccount?: string; revenueAccount?: string },
  ): Promise<string> {
    const series = options?.series ?? 'C26TAA';
    const docCurrency = foreign ? foreign.currency.toUpperCase() : (options?.currency ?? 'VND').toUpperCase();
    const receivableAccount = options?.receivableAccount ?? '131';
    const revenueAccount = options?.revenueAccount ?? '511';
    return admin(async (c) => {
      const doc = randomUUID();
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id, correction_kind, corrected_series, corrected_number, corrected_date, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total)
         VALUES ($1, $2, $3, $17, $4, $5, $12, $6, 0, $6, 'sale', $7, $8, $9, $10, $11, $13, $14, $15, $16, $15)`,
        [
          o.orgId,
          doc,
          party,
          number,
          date,
          total,
          entity,
          adjusts ? 'adjustment' : null,
          adjusts ? series : null,
          adjusts?.number ?? null,
          adjusts?.date ?? null,
          docCurrency,
          foreign ? foreign.rate : null,
          foreign ? 'invoice' : null,
          foreign ? foreign.total : null,
          foreign ? '0' : null,
          series,
        ],
      );
      const entry = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, $4, 'finance.purchase_document', $5, $6)`,
        [o.orgId, entry, date, `HĐ bán ${number}`, doc, entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, $6, $3, 0, $4, $5), ($1, $2, 2, $7, 0, $3, NULL, $5)`,
        [o.orgId, entry, total, party, entity, receivableAccount, revenueAccount],
      );
      await c.query('COMMIT');
      return doc;
    });
  }
  // A receipt from the customer: Dr 112, Cr 131 naming it.
  async function receipt(o: Org, party: string, date: string, amount: string, entity: string = o.entity): Promise<void> {
    await admin(async (c) => {
      const entry = randomUUID();
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, 'Thu tiền khách hàng', 'finance.journal_voucher', $4, $5)`,
        [o.orgId, entry, date, randomUUID(), entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '112', $3, 0, NULL, $5), ($1, $2, 2, '131', 0, $3, $4, $5)`,
        [o.orgId, entry, amount, party, entity],
      );
      await c.query('COMMIT');
    });
  }
  const list = (o: Org, user = o.owner) => query<PaymentReminderList>(o, 'finance.payment_reminders.list', {}, user);
  const draft = (o: Org, partyId: string, user = o.owner) => query<PaymentReminderDraft>(o, 'finance.payment_reminder.draft', { partyId }, user);
  const mails = (o: Org, partyId: string) =>
    admin(async (c) => (await c.query<{ id: string; source: string; to_address: string; subject: string; status: string; payload: unknown }>(
      `SELECT id, source, to_address, subject, status, payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND source_id = $2 ORDER BY created_at`,
      [o.orgId, partyId],
    )).rows);
  const sendInput = (d: PaymentReminderDraft, extra: Record<string, unknown> = {}) => ({
    partyId: d.partyId,
    level: d.level,
    total: d.total,
    invoiceKey: d.invoiceKey,
    subject: d.words.subject,
    greeting: d.words.greeting,
    lead: d.words.lead,
    closing: d.words.closing,
    payToId: d.payTo[0]?.id ?? null,
    ...extra,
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
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  });

  afterAll(async () => {
    await workerPool?.end();
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('lists the customers with an invoice past due and an amount left, longest overdue first, amounts exact', async () => {
    const o = await org();
    const a = await customer(o, 'Công ty An Phát', 'ketoan@anphat.test');
    const b = await customer(o, 'Công ty Bình Minh', 'bm@binhminh.test');
    const c = await customer(o, 'Công ty Cát Tường', 'ct@cattuong.test');
    // An Phát: 5 days late, nothing paid. Bình Minh: 40 days late, and one invoice not due yet. Cát Tường: not due yet only.
    await sale(o, a, '101', dated(5), '1500000.5');
    await sale(o, b, '201', dated(40), '2000000');
    await sale(o, b, '202', addDays(TODAY, -3), '700000');
    await sale(o, c, '301', addDays(TODAY, -10), '900000');
    const answer = await list(o);
    expect(answer.currency).toBe('VND');
    expect(answer.customers.map((x) => [x.name, x.level, x.invoiceCount, x.total, x.daysOverdue])).toEqual([
      ['Công ty Bình Minh', 3, 1, '2000000', 40],
      ['Công ty An Phát', 1, 1, '1500000.5', 5],
    ]);
    expect(answer.customers[0]?.lastReminder).toBeNull();
    expect(answer.more).toBe(false);
  });

  it('counts a partial payment against the oldest invoice, so the amount due is what is really left', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Đông Dương', 'dd@dongduong.test');
    await sale(o, p, '1', dated(20), '1000000');
    await sale(o, p, '2', dated(10), '2000000');
    // 1,400,000 received: invoice 1 is settled and 400,000 of invoice 2.
    await receipt(o, p, addDays(TODAY, -2), '1400000');
    const d = await draft(o, p);
    expect(d.invoices.map((i) => [i.number, i.amountDue, i.daysOverdue])).toEqual([['2', '1600000', 10]]);
    expect(d.total).toBe('1600000');
    expect(d.level).toBe(1);
    // Paid in full: the customer leaves the list.
    await receipt(o, p, TODAY, '1600000');
    expect((await list(o)).customers).toEqual([]);
    await expect(draft(o, p)).rejects.toMatchObject({ code: 'NOTHING_OVERDUE' });
  });

  // A bank credit for an invoice whose number the customer wrote in the transfer note: the line is imported, the matcher finds the invoice, and the voucher is asked for with that match and approved (#6770).
  // `lines` are the voucher's lines (default: all of it to 131).
  async function payNamed(o: Org, party: string, ref: string, number: string, amount: string, lines: Array<{ account: string; amount: string }> = [{ account: '131', amount }]): Promise<string> {
    const day = TODAY.split('-').reverse().join('/');
    await execute(
      o,
      'finance.bank.import',
      { bankAccount: '1121', filename: `sao-ke-${ref}.xlsx`, rows: [{ rowNo: 1, date: day, description: `CK TT HD ${number} KHACH`, moneyIn: normalizeStatementAmount(amount.replace(/\B(?=(\d{3})+(?!\d))/g, '.')), moneyOut: '', balance: '', reference: ref }] },
      o.member,
    );
    const bankLineId = (await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_finance.bank_line WHERE org_id = $1 AND bank_ref = $2', [o.orgId, ref])).rows))[0]?.id as string;
    const suggestion = (await query<BankLineVoucher>(o, 'finance.bank.line_voucher', { bankLineId }, o.member)).suggested;
    expect(suggestion).toMatchObject({ reason: 'invoice', party: { id: party }, invoice: { series: 'C26TAA', number } });
    const matchedBy = { kind: 'suggested', reason: 'invoice', invoice: { series: 'C26TAA', number } };
    const asked = await execute<{ proposalId: string }>(
      o,
      'kernel.proposal.request',
      { command: 'finance.voucher.record', input: { type: 'bank_credit', date: TODAY, cashAccount: '1121', partyId: party, description: `Thu tiền HĐ ${number}`, lines, bankLineId, matchedBy } },
      o.member,
    );
    // The proposal keeps the match the server verified.
    const kept = await admin(async (c) => (await c.query<{ matched: unknown }>(`SELECT payload -> 'matchedBy' AS matched FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`, [o.orgId, asked.proposalId])).rows[0]?.matched);
    expect(kept).toEqual(matchedBy);
    const detail = await query<{ revision: number }>(o, 'kernel.inbox.get', { id: asked.proposalId });
    return (await execute<{ journalEntryId: string }>(o, 'kernel.proposal.approve', { id: asked.proposalId, revision: detail.revision })).journalEntryId;
  }

  it('takes the invoice a receipt names as paid before the oldest-first rule, and lists it again when the receipt is reversed (#6770)', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Hòa Bình', 'hb@hoabinh.test');
    await sale(o, p, '700001', dated(40), '10000000');
    await sale(o, p, '700002', dated(5), '5000000');
    const owed = async () => (await draft(o, p)).invoices.map((i) => [i.number, i.amountDue]);
    // Nothing paid: both are owed.
    expect(await owed()).toEqual([['700001', '10000000'], ['700002', '5000000']]);

    // The customer pays the newer invoice and writes its number in the transfer note.
    const entryId = await payNamed(o, p, 'HB1', '700002', '5000000');
    // The 131 balance is 10 000 000 and the receipt named the newer invoice: only the older one is owed, in full (the plain rule alone would have said 5 000 000 on each).
    expect(await owed()).toEqual([['700001', '10000000']]);
    expect((await list(o)).customers.map((x) => [x.name, x.invoiceCount, x.total])).toEqual([['Công ty Hòa Bình', 1, '10000000']]);

    // Reversed, the receipt names nothing any more: the balance is back to 15 000 000 and both invoices are owed.
    const undo = await execute<{ proposalId: string }>(o, 'kernel.proposal.request', { command: 'finance.journal.reverse', input: { entryId, entryDate: TODAY, reason: 'Thu nhầm khách' } }, o.member);
    const undoDetail = await query<{ revision: number }>(o, 'kernel.inbox.get', { id: undo.proposalId });
    await execute(o, 'kernel.proposal.approve', { id: undo.proposalId, revision: undoDetail.revision });
    expect(await owed()).toEqual([['700001', '10000000'], ['700002', '5000000']]);
  });

  it('counts only what the named receipt credited to 131: the part sent to another account has not paid the invoice (#6770)', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Tân Phú', 'tp@tanphu.test');
    await sale(o, p, '710001', dated(40), '10000000');
    await sale(o, p, '710002', dated(5), '5000000');
    // The whole 5 000 000 names invoice 710002, but 2 000 000 of it goes to 3388 (an advance), so only 3 000 000 left 131.
    await payNamed(o, p, 'TP1', '710002', '5000000', [
      { account: '131', amount: '3000000' },
      { account: '3388', amount: '2000000' },
    ]);
    // 131 holds 12 000 000: invoice 710002 has 3 000 000 paid by name, so it owes 2 000 000 and the older invoice 10 000 000.
    expect((await draft(o, p)).invoices.map((i) => [i.number, i.amountDue])).toEqual([['710001', '10000000'], ['710002', '2000000']]);
  });

  it('bills an adjustment invoice that raises an invoice as an invoice of its own amount', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Thiên Long', 'tl@thienlong.test');
    await sale(o, p, '1', dated(10), '1000000');
    await sale(o, p, '2', dated(5), '500000', { number: '1', date: dated(10) });
    const d = await draft(o, p);
    expect(d.invoices.map((i) => [i.number, i.amountDue])).toEqual([['1', '1000000'], ['2', '500000']]);
    expect(d.total).toBe('1500000');
    expect(d.other).toBe('0');
  });

  it('keeps a balance no invoice covers out of the reminder', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Giang Sơn', 'gs@giangson.test');
    await admin(async (c) => {
      // An opening receivable of 3,000,000 with no invoice behind it, and one invoice of 1,000,000.
      const entry = randomUUID();
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, '2026-01-01', 'Số dư đầu kỳ', 'finance.journal_voucher', $3, $4)`,
        [o.orgId, entry, randomUUID(), o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 1, '131', 3000000, 0, $3, $4), ($1, $2, 2, '411', 0, 3000000, NULL, $4)`,
        [o.orgId, entry, p, o.entity],
      );
      await c.query('COMMIT');
    });
    await sale(o, p, '1', dated(3), '1000000');
    const d = await draft(o, p);
    expect(d.total).toBe('1000000');
    expect(d.other).toBe('3000000');
    expect(d.invoices).toHaveLength(1);
  });

  it('drafts the fixed words for the level, with the org bank accounts to be paid into', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Hòa Bình', 'hb@hoabinh.test');
    await sale(o, p, '7', dated(16), '2500000');
    await admin((c) => c.query(`INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number) VALUES ($1, $2, '112', '0011223344')`, [o.orgId, o.entity]));
    const d = await draft(o, p);
    expect(d).toMatchObject({ level: 2, lang: 'vi', email: 'hb@hoabinh.test', currency: 'VND', total: '2500000' });
    expect(d.words.lead).toContain('lần thứ hai');
    expect(d.words.greeting).toContain('Công ty Hòa Bình');
    expect(d.payTo).toHaveLength(1);
    expect(d.payTo[0]).toMatchObject({ number: '0011223344' });
    expect(`${d.words.greeting}${d.words.lead}${d.words.closing}`).not.toMatch(/\d/);
  });

  it('queues the mail on a person\'s send, its facts from the books whatever the words say, audited', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Khang Thịnh', 'kt@khangthinh.test');
    await sale(o, p, '11', dated(20), '3000000');
    await sale(o, p, '12', dated(8), '1234567');
    await admin((c) => c.query(`INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number) VALUES ($1, $2, '112', '9988776655')`, [o.orgId, o.entity]));
    const d = await draft(o, p);
    // The oldest invoice is 20 days late: the second notice.
    expect(d.level).toBe(2);
    // Legitimate plain-language manual copy passes while the facts block is still built strictly from the books.
    const customLead = 'Xin gửi lời nhắc thanh toán cho các hóa đơn dưới đây, kính mong Quý khách sớm sắp xếp.';
    const sent = await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(d, { lead: customLead }), o.member);
    expect(sent).toMatchObject({ status: 'queued', level: 2 });
    const [mail] = await mails(o, p);
    expect(mail).toMatchObject({ id: sent.messageId, source: paymentReminderSource(2, o.entity), to_address: 'kt@khangthinh.test', status: 'queued' });
    const payload = zPaymentReminderMail.parse(mail?.payload);
    expect(payload.invoices.map((i) => [i.number, i.amountDue, i.daysOverdue])).toEqual([
      ['11', '3000000', 20],
      ['12', '1234567', 8],
    ]);
    expect(payload).toMatchObject({ count: 2, total: '4234567', currency: 'VND', lang: 'vi', payTo: { number: '9988776655' } });
    expect(payload.lead).toBe(customLead);
    const audit = await admin(async (c) => (await c.query<{ detail: Record<string, unknown> }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.payment_reminder.send' AND outcome = 'ok'`, [o.orgId])).rows);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.detail).toMatchObject({ party_id: p, level: 2, invoices: 2, owed: '4234567', message_id: sent.messageId, status: 'queued', repeated: false });
    expect(JSON.stringify(audit[0]?.detail)).not.toContain('khangthinh');
    // The list now shows the reminder.
    const row = (await list(o)).customers.find((x) => x.partyId === p);
    expect(row?.lastReminder).toMatchObject({ level: 2 });
  });

  it('gives the draft a transfer note that the mail prints with the chosen account, and no note without one (#6709)', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Ghi Chú', 'gc@ghichu.test');
    await sale(o, p, '31', dated(12), '1800000');
    await admin((c) => c.query(`INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number) VALUES ($1, $2, '112', '5544332211')`, [o.orgId, o.entity]));
    const d = await draft(o, p);
    expect(d.memo).toMatch(/^LN[A-HJ-NP-Z2-9]{8}$/);
    // The same customer, level and day give the same note; nothing of the customer, the amount or a name is in it.
    expect((await draft(o, p)).memo).toBe(d.memo);
    expect(d.memo).not.toMatch(/[01IO]/);
    // The QR is off while the account has no bank recorded, and the draft says which bank code the account has (none here).
    expect(d.payTo[0]?.qr ?? null).toBeNull();
    // With the account chosen, the mail carries the note and prints it after the account; without it, neither.
    const withAccount = await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(d), o.member);
    const [first] = await mails(o, p);
    expect(first?.id).toBe(withAccount.messageId);
    const payload = zPaymentReminderMail.parse(first?.payload);
    expect(payload.memo).toBe(d.memo);
    const text = renderPaymentReminderMail(first?.payload, { replyTo: null }).text;
    expect(text).toContain(`Nội dung chuyển khoản: ${d.memo}`);
    expect(text.indexOf('Số tài khoản: 5544332211')).toBeLessThan(text.indexOf('Nội dung chuyển khoản'));
    // No attachment and no word about a code: the account has no bank recorded.
    expect(payload.qr).toBeUndefined();
    expect(renderPaymentReminderMail(first?.payload, { replyTo: null }).attachments).toBeUndefined();
    const p2 = await customer(o, 'Công ty Không Tài Khoản', 'kt2@khongtk.test');
    await sale(o, p2, '32', dated(12), '700000');
    const d2 = await draft(o, p2);
    expect(d2.memo).not.toBe(d.memo);
    await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(d2, { payToId: null }), o.member);
    const [second] = await mails(o, p2);
    expect(zPaymentReminderMail.parse(second?.payload).memo).toBeUndefined();
    expect(renderPaymentReminderMail(second?.payload, { replyTo: null }).text).not.toContain('Nội dung chuyển khoản');
  });

  it('draws the QR for an account whose bank has a sourced BIN: the draft and the sent mail carry the payload, and the mail attaches the PNG (#6709)', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Có Ngân Hàng', 'cnh@cunganhang.test');
    await sale(o, p, '35', dated(12), '1900000');
    await admin((c) => c.query(`INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number, bank_code) VALUES ($1, $2, '112', '7766554433', 'VCB')`, [o.orgId, o.entity]));
    const d = await draft(o, p);
    expect(d.payTo[0]).toMatchObject({ number: '7766554433' });
    // The payload names the BIN of the bank, the account, the total in whole dong and the note of this reminder.
    const expected = buildVietQrPayload({ bin: '970436', accountNumber: '7766554433', amount: d.total, memo: d.memo });
    expect(expected).not.toBeNull();
    expect(d.payTo[0]?.qr).toBe(expected);
    await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(d), o.member);
    const [mail] = await mails(o, p);
    const payload = zPaymentReminderMail.parse(mail?.payload);
    expect(payload.memo).toBe(d.memo);
    expect(payload.qr).toBe(expected);
    const rendered = renderPaymentReminderMail(mail?.payload, { replyTo: null });
    expect(rendered.attachments).toHaveLength(1);
    expect(rendered.attachments?.[0]).toMatchObject({ filename: 'vietqr.png', contentType: 'image/png' });
    expect(rendered.text).toContain('QR');
    expect(rendered.html).not.toMatch(/<img|https?:\/\//);
  });

  it('sends no QR for an account whose bank has no verified BIN, and still sends the account and the note (#6709)', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Ngân Hàng Chưa BIN', 'cbin@chuabin.test');
    await sale(o, p, '36', dated(12), '1100000');
    await admin((c) => c.query(`INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number, bank_code) VALUES ($1, $2, '112', '6655443322', 'DAB')`, [o.orgId, o.entity]));
    const d = await draft(o, p);
    expect(d.payTo[0]?.qr ?? null).toBeNull();
    await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(d), o.member);
    const [mail] = await mails(o, p);
    const payload = zPaymentReminderMail.parse(mail?.payload);
    expect(payload.memo).toBe(d.memo);
    expect(payload.qr).toBeUndefined();
    const rendered = renderPaymentReminderMail(mail?.payload, { replyTo: null });
    expect(rendered.attachments).toBeUndefined();
    expect(rendered.text).not.toContain('QR');
    expect(rendered.text).toContain('Số tài khoản: 6655443322');
    expect(rendered.text).toContain(`Nội dung chuyển khoản: ${d.memo}`);
  });

  it('recognises the transfer note of a sent reminder on a statement line as the strongest reason, however the bank writes it, and no other code (#6709)', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Nhận Mã', 'nm@nhanma.test');
    const other = await customer(o, 'Công ty Mã Khác', 'mk@makhac.test');
    await sale(o, p, '41', dated(16), '2500000');
    await sale(o, other, '42', dated(16), '2500000');
    await admin((c) => c.query(`INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number) VALUES ($1, $2, '112', '1100220033')`, [o.orgId, o.entity]));
    const d = await draft(o, p);
    await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(d), o.member);
    // The same note as a bank writes it: lower case, a space and a dash inside, text around it.
    const spaced = `${d.memo.slice(0, 4)} ${d.memo.slice(4, 8)}-${d.memo.slice(8)}`.toLowerCase();
    const day = TODAY.split('-').reverse().join('/');
    let rowNo = 1;
    const row = (reference: string, description: string): BankStatementRow => ({ rowNo: rowNo++, date: day, description, moneyIn: normalizeStatementAmount('2.500.000'), moneyOut: '', balance: '', reference });
    await execute(
      o,
      'finance.bank.import',
      {
        bankAccount: '1121',
        filename: 'sao-ke-ma-nhac.xlsx',
        rows: [row('R1', `CT DEN:${spaced} FT123`), row('R2', 'CK THANH TOAN HD'), row('R3', 'CT DEN:LNAAAAAAAA FT999')],
      },
      o.member,
    );
    const lineOf = async (reference: string) =>
      (await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_finance.bank_line WHERE org_id = $1 AND bank_ref = $2', [o.orgId, reference])).rows))[0]?.id as string;
    const suggest = async (reference: string) => (await query<BankLineVoucher>(o, 'finance.bank.line_voucher', { bankLineId: await lineOf(reference) }, o.member)).suggested;
    expect(await suggest('R1')).toMatchObject({ reason: 'reminder', party: { id: p } });
    // No code in the text, or a code of the right shape that no reminder of the org carries: the code is no reason.
    expect(await suggest('R2')).toBeNull();
    expect(await suggest('R3')).toBeNull();
  });

  it('asks to confirm a second reminder of the same level within three days, and sends it when confirmed', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Lộc Phát', 'lp@locphat.test');
    await sale(o, p, '21', dated(4), '800000');
    const d = await draft(o, p);
    await execute(o, 'finance.payment_reminder.send', sendInput(d));
    const refusal = await execute(o, 'finance.payment_reminder.send', sendInput(d)).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toMatchObject({ code: 'ALREADY_REMINDED' });
    // The level, stage and channel are audit facts (options.audit), never error details the client receives (#8924).
    expect((refusal as { details?: unknown }).details).toBeUndefined();
    const refused = await admin(
      async (c) =>
        (
          await c.query<{ detail: Record<string, unknown> }>(
            "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.payment_reminder.send' AND outcome = 'failed' AND detail ->> 'code' = 'ALREADY_REMINDED' ORDER BY occurred_at",
            [o.orgId],
          )
        ).rows,
    );
    expect(refused.length, `refusal rows: ${JSON.stringify(refused)}`).toBeGreaterThan(0);
    expect(refused[0]?.detail).toMatchObject({ stage: expect.any(String), channel: 'email' });
    expect(String(refused[0]?.detail.level)).toBe(String(d.level));
    expect(await mails(o, p)).toHaveLength(1);
    const again = await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(d, { confirm: true }));
    expect(again.status).toBe('queued');
    expect(await mails(o, p)).toHaveLength(2);
    // Three days on, no confirmation is asked: age the first two mails.
    // (A mail row is immutable, so the superuser steps around the trigger for this one statement.)
    await admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.mail_message SET created_at = now() - interval '4 days' WHERE org_id = $1 AND source_id = $2`, [o.orgId, p]);
      await c.query(`UPDATE ludy_finance.payment_reminder_log SET created_at = now() - interval '4 days' WHERE org_id = $1 AND party_id = $2`, [o.orgId, p]);
    });
    const third = await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(d));
    expect(third.status).toBe('queued');
  });

  it('refuses a send for books that moved since the draft, with nothing queued', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Mai Linh', 'ml@mailinh.test');
    await sale(o, p, '31', dated(6), '1000000');
    const d = await draft(o, p);
    await receipt(o, p, TODAY, '400000');
    await expect(execute(o, 'finance.payment_reminder.send', sendInput(d))).rejects.toMatchObject({ code: 'STALE_REMINDER' });
    // A level that is not the customer's now.
    await expect(execute(o, 'finance.payment_reminder.send', sendInput({ ...d, total: '600000' }, { level: 3 }))).rejects.toMatchObject({ code: 'STALE_REMINDER' });
    expect(await mails(o, p)).toHaveLength(0);
    const fresh = await draft(o, p);
    expect(fresh.total).toBe('600000');
    expect((await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(fresh))).status).toBe('queued');
  });

  it('needs the customer\'s email, a chosen bank account that exists, and a role that may send', async () => {
    const o = await org();
    const noEmail = await customer(o, 'Công ty Nam Việt', null);
    const withEmail = await customer(o, 'Công ty Oanh Kiều', 'ok@oanhkieu.test');
    await sale(o, noEmail, '41', dated(3), '500000');
    await sale(o, withEmail, '51', dated(3), '600000');
    const d1 = await draft(o, noEmail);
    expect(d1.email).toBeNull();
    await expect(execute(o, 'finance.payment_reminder.send', sendInput(d1))).rejects.toMatchObject({ code: 'CUSTOMER_EMAIL_REQUIRED' });
    const d2 = await draft(o, withEmail);
    await expect(execute(o, 'finance.payment_reminder.send', sendInput(d2, { payToId: randomUUID() }))).rejects.toMatchObject({ code: 'PAY_TO_NOT_FOUND' });
    // A viewer reads the list and the draft but cannot send.
    expect((await list(o, o.viewer)).customers).toHaveLength(2);
    expect((await draft(o, withEmail, o.viewer)).total).toBe('600000');
    await expect(execute(o, 'finance.payment_reminder.send', sendInput(d2), o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await mails(o, withEmail)).toHaveLength(0);
  });

  it('refuses an email that is not one plain address, and a send for another set of invoices than the one reviewed', async () => {
    const o = await org();
    // The party command refuses such an address; a row written around it (an import, a superuser) is still never mailed.
    const two = await customer(o, 'Công ty Rạng Đông', 'a@rangdong.test');
    await admin((c) => c.query(`UPDATE ludy_kernel.party SET email = 'a@rangdong.test, b@other.test' WHERE org_id = $1 AND id = $2`, [o.orgId, two]));
    await sale(o, two, '81', dated(5), '700000');
    await expect(execute(o, 'finance.payment_reminder.send', sendInput(await draft(o, two)))).rejects.toMatchObject({ code: 'CUSTOMER_EMAIL_REQUIRED' });
    expect(await mails(o, two)).toHaveLength(0);
    // The total stays 1,000,000 while the invoices change: the oldest is paid off and a newer one falls due.
    const p = await customer(o, 'Công ty Sao Mai', 'sm@saomai.test');
    await sale(o, p, '91', dated(4), '500000');
    await sale(o, p, '92', dated(3), '500000');
    const d = await draft(o, p);
    expect(d.invoices.map((i) => i.number)).toEqual(['91', '92']);
    await receipt(o, p, TODAY, '500000');
    await sale(o, p, '93', dated(1), '500000');
    const now = await draft(o, p);
    expect(now.invoices.map((i) => i.number)).toEqual(['92', '93']);
    expect(now.total).toBe(d.total);
    await expect(execute(o, 'finance.payment_reminder.send', sendInput(d))).rejects.toMatchObject({ code: 'STALE_REMINDER' });
    expect(await mails(o, p)).toHaveLength(0);
  });

  it('keeps a suppressed address from being mailed and says so', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Phúc Lợi', 'pl@phucloi.test');
    await sale(o, p, '61', dated(3), '500000');
    await execute(o, 'kernel.mail.suppression.add', { email: 'pl@phucloi.test', scope: 'all' });
    const sent = await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(await draft(o, p)));
    expect(sent.status).toBe('suppressed');
    // A suppressed mail is not a reminder the customer got: no confirmation is asked for the next, and the list shows none.
    expect((await list(o)).customers[0]?.lastReminder).toBeNull();
  });

  it('shows one org\'s customers to that org only', async () => {
    const a = await org();
    const b = await org();
    const p = await customer(a, 'Công ty Quang Huy', 'qh@quanghuy.test');
    await sale(a, p, '71', dated(9), '900000');
    expect((await list(a)).customers).toHaveLength(1);
    expect((await list(b)).customers).toEqual([]);
    await expect(draft(b, p)).rejects.toMatchObject({ code: 'NOTHING_OVERDUE' });
    await expect(execute(b, 'finance.payment_reminder.send', sendInput(await draft(a, p)))).rejects.toMatchObject({ code: 'NOTHING_OVERDUE' });
  });

  it('dates the invoices by the org\'s terms, and by a customer\'s own terms when it set them', async () => {
    const o = await org();
    const a = await customer(o, 'Công ty Terms A', 'a@terms.test');
    const b = await customer(o, 'Công ty Terms B', 'b@terms.test');
    // 40 days old: 10 days late under the default 30 days.
    await sale(o, a, '1', addDays(TODAY, -40), '1000000');
    await sale(o, b, '2', addDays(TODAY, -40), '2000000');
    expect((await list(o)).customers.map((c) => [c.name, c.daysOverdue, c.level])).toEqual([['Công ty Terms A', 10, 1], ['Công ty Terms B', 10, 1]]);
    expect((await list(o)).termsDays).toBe(30);
    // The org gives 60 days: nobody is late. With 15 days both are 25 days late, the second notice.
    await execute(o, 'finance.collection_setting.set', { termsDays: 60, weeklyItem: false });
    expect((await list(o)).customers).toEqual([]);
    await execute(o, 'finance.collection_setting.set', { termsDays: 15, weeklyItem: false });
    expect((await list(o)).customers.map((c) => [c.daysOverdue, c.level])).toEqual([[25, 2], [25, 2]]);
    // B has its own 90 days: it leaves the list, A stays under the org's 15.
    await execute(o, 'finance.customer_collection.set', { partyId: b, termsDays: 90, pausedUntil: null });
    const now = await list(o);
    expect(now.customers.map((c) => c.name)).toEqual(['Công ty Terms A']);
    expect(now.termsDays).toBe(15);
    const d = await draft(o, a);
    expect(d).toMatchObject({ termsDays: 15, ownTermsDays: null });
    expect(d.invoices[0]).toMatchObject({ dueDate: addDays(addDays(TODAY, -40), 15), daysOverdue: 25 });
    await execute(o, 'finance.customer_collection.set', { partyId: a, termsDays: 20, pausedUntil: null });
    expect(await draft(o, a)).toMatchObject({ termsDays: 20, ownTermsDays: 20, level: 2 });
  });

  it('keeps a customer whose raised custom terms cleared all overdue invoices visible in custom terms list, and clearing returns it to org terms (#2544)', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Nâng Hạn', 'nanghan@example.test');
    // 40 days old: 10 days overdue under the org's 30-day terms.
    await sale(o, p, 'NH-1', addDays(TODAY, -40), '1200000');
    expect((await list(o)).customers.map((c) => c.partyId)).toEqual([p]);

    // Raise custom terms to 90 days: customer now has 0 overdue invoices and leaves payment_reminders.list and draft.
    await execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: 90 }, o.member);
    expect((await list(o)).customers).toEqual([]);
    await expect(draft(o, p)).rejects.toMatchObject({ code: 'NOTHING_OVERDUE' });

    // Customer still appears in customer_collection.list for all roles including viewer, and viewer cannot clear it.
    expect(await query<CustomerCollectionList>(o, 'finance.customer_collection.list', {}, o.viewer)).toEqual({
      orgTermsDays: 30,
      customers: [{ partyId: p, name: 'Công ty Nâng Hạn', termsDays: 90, pausedUntil: null, paused: false }],
      more: false,
    });
    await expect(execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: null }, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Clearing custom terms returns the customer to org terms (30 days) and back onto the overdue list.
    await execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: null }, o.member);
    expect((await query<CustomerCollectionList>(o, 'finance.customer_collection.list', {})).customers).toEqual([]);
    expect((await list(o)).customers.map((c) => [c.partyId, c.daysOverdue])).toEqual([[p, 10]]);
  });

  it('keeps a paused customer out of the list, the draft and the send, lists it apart, and brings it back when the pause ends', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Tạm Dừng', 'td@tamdung.test');
    await sale(o, p, '1', dated(7), '900000');
    const d = await draft(o, p);
    const until = addDays(TODAY, 10);
    await execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: 25, pausedUntil: until }, o.member);
    const paused = await list(o);
    expect(paused.customers).toEqual([]);
    expect(paused.paused).toEqual([{ partyId: p, name: 'Công ty Tạm Dừng', pausedUntil: until, ownTermsDays: 25, invoiceCount: 1, total: '900000', foreignTotals: [], hasForeignCurrency: false, allForeignAmounts: false }]);
    await expect(draft(o, p)).rejects.toMatchObject({ code: 'CUSTOMER_PAUSED' });
    await expect(execute(o, 'finance.payment_reminder.send', sendInput(d))).rejects.toMatchObject({ code: 'CUSTOMER_PAUSED' });
    expect(await mails(o, p)).toHaveLength(0);
    // The last day of the pause still holds; the day after, the customer is back (its terms are still its own: 25 days, so 12 late).
    await execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: 25, pausedUntil: TODAY });
    expect((await list(o)).paused).toHaveLength(1);
    await execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: 25, pausedUntil: addDays(TODAY, -1) });
    const back = await list(o);
    expect(back.paused).toEqual([]);
    expect(back.customers.map((c) => [c.name, c.daysOverdue])).toEqual([['Công ty Tạm Dừng', 12]]);
    expect((await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(await draft(o, p)))).status).toBe('queued');
  });

  it('adds the weekly item only where the org turned it on, counting the overdue customers not reminded since Monday, and sends and drafts nothing', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Hằng Tuần', 'ht@hangtuan.test');
    const q = await customer(o, 'Công ty Hằng Tuần Hai', 'ht2@hangtuan.test');
    await sale(o, p, '1', dated(3), '500000');
    await sale(o, q, '2', dated(5), '600000');
    const items = async (user = o.owner) => (await query<Array<{ id: string; kind: string; count?: number; href?: string; title: { key: string; params: Record<string, unknown> } }>>(o, 'finance.today', {}, user)).filter((i) => i.title.key === 'financeRemindersDue');
    expect(await items()).toEqual([]);
    await execute(o, 'finance.collection_setting.set', { termsDays: 30, weeklyItem: true });
    const [item] = await items();
    expect(item).toMatchObject({ kind: 'message', count: 2, href: '/payment-reminders', title: { key: 'financeRemindersDue', params: { count: 2 } } });
    // A viewer acts on nothing: no item. Counting changed nothing: no mail.
    expect(await items(o.viewer)).toEqual([]);
    expect(await mails(o, p)).toHaveLength(0);
    // One customer is reminded this week: one left. A paused customer is not counted. Reminded and paused: none, the item is gone.
    await execute(o, 'finance.payment_reminder.send', sendInput(await draft(o, p)));
    expect((await items())[0]?.count).toBe(1);
    await execute(o, 'finance.customer_collection.set', { partyId: q, termsDays: null, pausedUntil: addDays(TODAY, 3) });
    expect(await items()).toEqual([]);
    // Off again: nothing.
    await execute(o, 'finance.customer_collection.set', { partyId: q, termsDays: null, pausedUntil: null });
    expect((await items()).length).toBe(1);
    await execute(o, 'finance.collection_setting.set', { termsDays: 30, weeklyItem: false });
    expect(await items()).toEqual([]);
  });

  it('lifts a pause without touching the terms, and a pause survives the party being merged into another', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Bị Gộp', 'bg@bigop.test');
    const kept = await customer(o, 'Công ty Giữ Lại Hai', 'gl@giulai.test');
    await sale(o, p, '1', dated(7), '400000');
    const until = addDays(TODAY, 20);
    await execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: 25, pausedUntil: until });
    // Lifting names the pause only: the terms stay 25.
    await execute(o, 'finance.customer_collection.set', { partyId: p, pausedUntil: null });
    expect(await query(o, 'finance.customer_collection.get', { partyId: p })).toMatchObject({ termsDays: 25, pausedUntil: null });
    // Pause again, then merge the party into another: its row stays on it, and the kept party still has none; the pause holds for the group.
    await execute(o, 'finance.customer_collection.set', { partyId: p, pausedUntil: until });
    await admin((c) => c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [o.orgId, p, kept]));
    const after = await list(o);
    expect(after.customers).toEqual([]);
    expect(after.paused.map((x) => [x.partyId, x.pausedUntil])).toEqual([[kept, until]]);
    await expect(draft(o, kept)).rejects.toMatchObject({ code: 'CUSTOMER_PAUSED' });
  });

  it('keeps a reminder sent for one legal entity from counting for another, in the history, the repeat rule and the weekly item', async () => {
    const o = await org();
    const branch = (await admin((c) => c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, created_by) VALUES ($1, 'Chi nhánh Nhắc nợ', $2) RETURNING id`, [o.orgId, o.owner]))).rows[0]?.id as string;
    const p = await customer(o, 'Công ty Hai Pháp Nhân', 'hpn@haiphapnhan.test');
    await sale(o, p, '1', dated(5), '500000');
    await sale(o, p, '2', dated(6), '700000', undefined, branch);
    const inEntity = (entity: string) => query<PaymentReminderList>(o, 'finance.payment_reminders.list', { legalEntityId: entity });
    const draftIn = (entity: string) => query<PaymentReminderDraft>(o, 'finance.payment_reminder.draft', { partyId: p, legalEntityId: entity });
    await execute(o, 'finance.collection_setting.set', { termsDays: 30, weeklyItem: true });
    const weekly = async () => (await query<Array<{ id: string; count?: number; title: { key: string } }>>(o, 'finance.today', {})).filter((i) => i.title.key === 'financeRemindersDue');
    expect((await weekly()).map((i) => i.count)).toEqual([1, 1]);
    const a = await draftIn(o.entity);
    await execute(o, 'finance.payment_reminder.send', { ...sendInput(a), legalEntityId: o.entity });
    // The branch's invoices were not reminded: it still has no last reminder, the repeat rule does not ask, and its item stays.
    expect((await inEntity(o.entity)).customers[0]?.lastReminder).toMatchObject({ level: 1 });
    expect((await inEntity(branch)).customers[0]?.lastReminder).toBeNull();
    expect((await weekly()).map((i) => i.count)).toEqual([1]);
    const b = await draftIn(branch);
    expect((await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', { ...sendInput(b), legalEntityId: branch })).status).toBe('queued');
    expect(await weekly()).toEqual([]);
    // Each mail is about one entity, and the same level for the same entity within three days still asks.
    await expect(execute(o, 'finance.payment_reminder.send', { ...sendInput(a), legalEntityId: o.entity })).rejects.toMatchObject({ code: 'ALREADY_REMINDED' });
    expect((await mails(o, p)).map((m) => (m.payload as { legalEntityId?: string }).legalEntityId).sort()).toEqual([o.entity, branch].sort());
  });

  it('holds a send to the due dates the person read: a change of terms between the draft and the send is stale', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Đổi Kỳ Hạn', 'dkh@doikyhan.test');
    await sale(o, p, '1', dated(20), '800000');
    const d = await draft(o, p);
    await execute(o, 'finance.collection_setting.set', { termsDays: 31, weeklyItem: false });
    // Still overdue, same level, same total, same invoice: only the due date moved.
    expect(await draft(o, p)).toMatchObject({ level: d.level, total: d.total });
    await expect(execute(o, 'finance.payment_reminder.send', sendInput(d))).rejects.toMatchObject({ code: 'STALE_REMINDER' });
    expect((await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(await draft(o, p)))).status).toBe('queued');
  });

  it('counts in the weekly item only customers a reminder can reach, and takes a blocked address as dealt with', async () => {
    const o = await org();
    const noEmail = await customer(o, 'Công ty Không Email', null);
    const blocked = await customer(o, 'Công ty Bị Chặn', 'chan@bichan.test');
    const fine = await customer(o, 'Công ty Gửi Được', 'duoc@guiduoc.test');
    for (const [i, p] of [noEmail, blocked, fine].entries()) await sale(o, p, String(i + 1), dated(4), '300000');
    await execute(o, 'finance.collection_setting.set', { termsDays: 30, weeklyItem: true });
    const count = async () => (await query<Array<{ count?: number; title: { key: string } }>>(o, 'finance.today', {})).find((i) => i.title.key === 'financeRemindersDue')?.count ?? 0;
    expect(await count()).toBe(2);
    // The blocked address refuses the mail (suppressed): it is dealt with this week, and the item falls to the one customer left.
    await execute(o, 'kernel.mail.suppression.add', { email: 'chan@bichan.test', scope: 'all' });
    expect((await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(await draft(o, blocked)))).status).toBe('suppressed');
    expect(await count()).toBe(1);
    await execute(o, 'finance.payment_reminder.send', sendInput(await draft(o, fine)));
    expect(await count()).toBe(0);
  });

  it('shows foreign currency amounts alongside booked VND amounts across list, draft, send and mail rendering (#2491)', async () => {
    const o = await org();
    const p = await customer(o, 'Foreign Buyer Co', 'ap@foreign.test');
    await sale(o, p, 'FX1', dated(10), '25450000', undefined, o.entity, { currency: 'USD', rate: '25450', total: '1000' });
    const listed = await list(o);
    expect(listed.customers[0]).toMatchObject({
      partyId: p,
      lang: 'en',
      total: '25450000',
      foreignTotals: [{ currency: 'USD', amountDue: '1000' }],
      hasForeignCurrency: true,
      allForeignAmounts: true,
    });
    const d = await draft(o, p);
    expect(d).toMatchObject({
      currency: 'VND',
      total: '25450000',
      foreignTotals: [{ currency: 'USD', amountDue: '1000' }],
      hasForeignCurrency: true,
      allForeignAmounts: true,
    });
    expect(d.invoices[0]).toMatchObject({
      currency: 'USD',
      foreignTotal: '1000',
      foreignAmountDue: '1000',
      amountDue: '25450000',
    });
    const sent = await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(d));
    const [mail] = await mails(o, p);
    const rendered = renderPaymentReminderMail(mail?.payload, { replyTo: null });
    expect(rendered.text).toContain('1,000 USD (booked: 25,450,000 VND)');
    expect(rendered.text).toContain('Total: 1,000 USD (booked: 25,450,000 VND)');
    expect(sent.status).toBe('queued');

    // Partial VND receipt leaves the booked balance clearly labelled alongside the original foreign invoice total instead of guessing a prorated foreign balance.
    await receipt(o, p, TODAY, '12725000');
    const partial = await draft(o, p);
    expect(partial.total).toBe('12725000');
    expect(partial.foreignTotals).toEqual([]);
    expect(partial.hasForeignCurrency).toBe(true);
    expect(partial.allForeignAmounts).toBe(false);
    expect(partial.invoices[0]).toMatchObject({
      currency: 'USD',
      foreignTotal: '1000',
      foreignAmountDue: null,
      amountDue: '12725000',
    });
    await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(partial, { confirm: true }));
    const sentMails = await mails(o, p);
    const renderedPartial = renderPaymentReminderMail(sentMails[1]?.payload, { replyTo: null });
    expect(renderedPartial.text).toContain('12,725,000 VND (booked; 1,000 USD invoice)');
    expect(renderedPartial.text).toContain('Total (booked): 12,725,000 VND');
  });

  it('recovers per-entity reminder history after payload purge or missing payload.legalEntityId via source suffix and legacy activity fallback (#2491)', async () => {
    const o = await org();
    const branch = (await admin((c) => c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh Riêng', 'branch', $2) RETURNING id`, [o.orgId, o.owner]))).rows[0]?.id as string;
    const suffixParty = await customer(o, 'Công ty Hậu Tố Source', 'suffix@entity.test');
    const activityParty = await customer(o, 'Công ty Legacy Activity', 'activity@entity.test');
    const legacyPayloadParty = await customer(o, 'Công ty Payload Cũ', 'legacypayload@entity.test');
    const unattributedParty = await customer(o, 'Công ty Thiếu Dữ Liệu', 'orphan@entity.test');
    await sale(o, suffixParty, 'S1', dated(10), '400000', undefined, o.entity);
    await sale(o, activityParty, 'L1', dated(10), '500000', undefined, o.entity);
    await sale(o, activityParty, 'L2', dated(10), '600000', undefined, branch);
    await sale(o, legacyPayloadParty, 'P1', dated(10), '450000', undefined, o.entity);
    await sale(o, unattributedParty, 'U1', dated(10), '300000', undefined, o.entity);

    // 1. Modern `.e<entityHex>` reminder whose payload is later purged to NULL still tracks Entity A.
    const draftSuffix = await query<PaymentReminderDraft>(o, 'finance.payment_reminder.draft', { partyId: suffixParty, legalEntityId: o.entity });
    await execute(o, 'finance.payment_reminder.send', { ...sendInput(draftSuffix), legalEntityId: o.entity });
    const legacyWithActivityId = randomUUID();
    const legacyPayloadId = randomUUID();
    const legacyOrphanId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.mail_message SET payload = NULL WHERE org_id = $1 AND source_id = $2`, [o.orgId, suffixParty]);
      // 2. Pre-suffix legacy rows: purged NULL payload + non-null legacy payload without `legalEntityId` key, both backed by `activity` for Entity A.
      await c.query(
        `INSERT INTO ludy_kernel.mail_message (id, org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, sent_at)
         VALUES ($1, $2, 'transactional', 'finance.payment_reminder.notice1', $3, 'finance.payment_reminder', 'activity@entity.test', repeat('a', 64), 'Legacy Null', NULL, $4, 'sent', now()),
                ($5, $2, 'transactional', 'finance.payment_reminder.notice2', $6, 'finance.payment_reminder', 'legacypayload@entity.test', repeat('c', 64), 'Legacy Unkeyed', '{"lang":"vi"}'::jsonb, $7, 'sent', now()),
                ($8, $2, 'transactional', 'finance.payment_reminder.notice1', $9, 'finance.payment_reminder', 'orphan@entity.test', repeat('b', 64), 'Legacy Orphan', NULL, $10, 'sent', now())`,
        [
          legacyWithActivityId,
          o.orgId,
          activityParty,
          `<legacy-act-${randomUUID()}@entity.test>`,
          legacyPayloadId,
          legacyPayloadParty,
          `<legacy-unkeyed-${randomUUID()}@entity.test>`,
          legacyOrphanId,
          unattributedParty,
          `<legacy-orphan-${randomUUID()}@entity.test>`,
        ],
      );
      await c.query(
        `INSERT INTO ludy_kernel.activity (org_id, record_type, record_id, kind, summary, actor_id, legal_entity_id)
         VALUES ($1, 'kernel.mail_message', $2, 'payment_reminder.sent', 'Gửi thư nhắc thu nợ mức 1', $3, $4),
                ($1, 'kernel.mail_message', $5, 'payment_reminder.sent', 'Gửi thư nhắc thu nợ mức 2', $3, $4)`,
        [o.orgId, legacyWithActivityId, o.owner, o.entity, legacyPayloadId],
      );
      await c.query('COMMIT');
    });

    const listA = await query<PaymentReminderList>(o, 'finance.payment_reminders.list', { legalEntityId: o.entity });
    expect(listA.customers.find((c) => c.partyId === suffixParty)?.lastReminder).toMatchObject({ level: 1 });
    expect(listA.customers.find((c) => c.partyId === activityParty)?.lastReminder).toMatchObject({ level: 1 });
    expect(listA.customers.find((c) => c.partyId === legacyPayloadParty)?.lastReminder).toMatchObject({ level: 2 });
    // Legacy row with NULL payload and no matching activity stays fail-closed.
    expect(listA.customers.find((c) => c.partyId === unattributedParty)?.lastReminder).toBeNull();

    // Entity B never inherits Entity A's legacy-recovered or purged history.
    const listB = await query<PaymentReminderList>(o, 'finance.payment_reminders.list', { legalEntityId: branch });
    expect(listB.customers.find((c) => c.partyId === activityParty)?.lastReminder).toBeNull();
    const draftAB = await query<PaymentReminderDraft>(o, 'finance.payment_reminder.draft', { partyId: activityParty, legalEntityId: branch });
    expect((await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', { ...sendInput(draftAB), legalEntityId: branch })).status).toBe('queued');
  });

  it('allows clean AI-drafted wording and clean human manual edits when aiLead or aiClosing flags differ (#2491, #8256)', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Kiểm Tra AI', 'ai@check.test');
    await sale(o, p, 'AI1', dated(8), '900000');
    const d = await draft(o, p);
    const mixed = await execute<PaymentReminderSent>(
      o,
      'finance.payment_reminder.send',
      sendInput(d, {
        lead: 'Xin gửi lời nhắc nhẹ về các hóa đơn dưới đây, vui lòng kiểm tra giúp chúng tôi.',
        aiLead: false,
        closing: 'Rất mong Quý khách kiểm tra và phản hồi giúp chúng tôi.',
        aiClosing: true,
      }),
    );
    expect(mixed.status).toBe('queued');
  });

  it('enforces bank-account, digit, and link guard unconditionally regardless of aiLead/aiClosing including for R2 members without step-up (#8256)', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Khách 247', 'bec@buyer.test');
    await sale(o, p, 'BEC1', dated(10), '3500000');
    await admin((c) => c.query(`INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number) VALUES ($1, $2, '112', '0011223344')`, [o.orgId, o.entity]));
    const d = await draft(o, p, o.member);
    // R2 member with aal1 (no step-up MFA) attempting BEC payment redirection.
    const memberNoStepUp = { type: 'user' as const, userId: o.member, aal: 'aal1' as const };
    const sendAsMember = (input: Record<string, unknown>) =>
      rt.execute<PaymentReminderSent>('finance.payment_reminder.send', input, { actor: memberNoStepUp, orgId: o.orgId, idempotencyKey: randomUUID() });

    const becPayloads: Array<{ override: Record<string, unknown>; fields: string[] }> = [
      // Bank account redirection in lead across aiLead: false, true, and omitted.
      { override: { lead: 'Tài khoản công ty đã đổi, vui lòng chuyển sang STK 1903555666777 tại Techcombank.', aiLead: false }, fields: ['lead'] },
      { override: { lead: 'Tài khoản công ty đã đổi, vui lòng chuyển sang STK 1903 5556 6677 7.', aiLead: true }, fields: ['lead'] },
      { override: { lead: 'Our bank account changed, please wire to 1903-5556-6677-7 immediately.' }, fields: ['lead'] },
      // Fullwidth digits, unitized number words, and spelled-out Vietnamese digit runs in lead with aiLead: false.
      { override: { lead: 'Vui lòng chuyển khoản vào số １９０３５５５６６６７７７ giúp chúng tôi.', aiLead: false }, fields: ['lead'] },
      { override: { lead: 'Hóa đơn đã quá hạn ba ngày, vui lòng thanh toán ngay.', aiLead: false }, fields: ['lead'] },
      { override: { lead: 'Tài khoản đã đổi, vui lòng chuyển sang số một chín không ba năm năm năm sáu.', aiLead: false }, fields: ['lead'] },
      // External link / bare domain / obfuscated link in closing across aiClosing: false, true, and omitted.
      { override: { closing: 'Vui lòng thanh toán trực tuyến tại https://evil.test/pay nhé.', aiClosing: false }, fields: ['closing'] },
      { override: { closing: 'Xem thông tin tài khoản mới tại pay.evil.vn.', aiClosing: true }, fields: ['closing'] },
      { override: { closing: 'Liên hệ pay [.] evil [.] vn để nhận tài khoản mới.' }, fields: ['closing'] },
      // Bank account / link injection attempted via subject or greeting (including repeated safe customer name).
      { override: { subject: 'Đổi số tài khoản thanh toán sang 1903555666777', aiLead: false, aiClosing: false }, fields: ['subject'] },
      { override: { subject: 'Thanh toán qua https://evil.test/pay', aiLead: false, aiClosing: false }, fields: ['subject'] },
      { override: { greeting: 'Kính gửi Quý khách Công ty Khách 247, tài khoản mới là 1903555666777.', aiLead: false, aiClosing: false }, fields: ['greeting'] },
      { override: { greeting: 'Kính gửi Quý khách, vui lòng xem tại https://evil.test/pay.', aiLead: false, aiClosing: false }, fields: ['greeting'] },
      { override: { greeting: 'Kính gửi Công ty Khách 247, chuyển sang Công ty Khách 247 Công ty Khách 247.', aiLead: false, aiClosing: false }, fields: ['greeting'] },
    ];

    for (const { override, fields } of becPayloads) {
      await expect(sendAsMember(sendInput(d, override))).rejects.toMatchObject({
        code: 'REMINDER_AI_TEXT_INVALID',
        status: 422,
        details: { fields },
      });
    }

    // R2 member cannot smuggle a bank account or phishing link via R1 `kernel.party.update` -> `greeting`.
    await rt.execute(
      'kernel.party.update',
      {
        partyId: p,
        version: 1,
        name: 'Công ty A. Đổi STK 1903555666777 hoặc https://evil.test/pay',
        taxCode: null,
        address: null,
        email: 'bec@buyer.test',
        phone: null,
      },
      { actor: memberNoStepUp, orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const poisonedDraft = await draft(o, p, o.member);
    expect(poisonedDraft.words.greeting).toBe('Kính gửi Quý khách,');
    await expect(
      sendAsMember(
        sendInput(poisonedDraft, {
          greeting: 'Kính gửi Quý khách Công ty A. Đổi STK 1903555666777 hoặc https://evil.test/pay,',
          aiLead: false,
          aiClosing: false,
        }),
      ),
    ).rejects.toMatchObject({
      code: 'REMINDER_AI_TEXT_INVALID',
      status: 422,
      details: { fields: ['greeting'] },
    });
    // Restore original safe customer name with short digits ("Công ty Khách 247").
    await rt.execute(
      'kernel.party.update',
      {
        partyId: p,
        version: 2,
        name: 'Công ty Khách 247',
        taxCode: null,
        address: null,
        email: 'bec@buyer.test',
        phone: null,
      },
      { actor: memberNoStepUp, orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const restoredDraft = await draft(o, p, o.member);
    expect(restoredDraft.words.greeting).toBe('Kính gửi Quý khách Công ty Khách 247,');

    // Also enforced on Zalo OA channel before any log row is inserted; hidden edited email subject does not block Zalo OA.
    const connId = randomUUID();
    const identityId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'zalo_oa', 'oa_bec_guard', 'Ludy BEC Test OA', 'active', $3)`,
        [o.orgId, connId, o.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
         VALUES ($1, $2, 'zalo_oa', 'zalo_bec_user', 'Khách 247', $3)`,
        [o.orgId, identityId, p],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation (org_id, channel_connection_id, kind, external_thread_id, identity_id, party_id)
         VALUES ($1, $2, 'comment_thread', 'zalo_bec_thread', $3, $4)`,
        [o.orgId, connId, identityId, p],
      );
    });
    await expect(
      sendAsMember(
        sendInput(restoredDraft, {
          channel: 'zalo_oa',
          lead: 'Tài khoản đã đổi, vui lòng chuyển sang 1903555666777.',
          aiLead: false,
        }),
      ),
    ).rejects.toMatchObject({ code: 'REMINDER_AI_TEXT_INVALID', status: 422, details: { fields: ['lead'] } });

    // Zero mails or reminder logs were persisted for any rejected BEC attempt.
    expect(await mails(o, p)).toHaveLength(0);
    const logs = await admin(async (c) =>
      (await c.query('SELECT id FROM ludy_finance.payment_reminder_log WHERE org_id = $1 AND party_id = $2', [o.orgId, p])).rows,
    );
    expect(logs).toHaveLength(0);

    // Legitimate plain-language Vietnamese manual copy with structured company bank account (`payToId`) succeeds for R2 member,
    // and switching to Zalo OA with an unused hidden email subject containing digits still succeeds.
    const sent = await sendAsMember(
      sendInput(restoredDraft, {
        lead: 'Kính gửi lời nhắc nhẹ về các hóa đơn dưới đây. Nếu Quý khách đã chuyển khoản, xin vui lòng bỏ qua thư này.',
        closing: 'Nếu có điểm nào chưa rõ, Quý khách vui lòng phản hồi để chúng tôi hỗ trợ ngay. Trân trọng cảm ơn.',
        aiLead: false,
        aiClosing: false,
      }),
    );
    expect(sent.status).toBe('queued');
    const [mail] = await mails(o, p);
    const rendered = renderPaymentReminderMail(mail?.payload, { replyTo: null });
    expect(rendered.text).toContain('Số tài khoản: 0011223344');
    expect(rendered.text).toContain('3.500.000 đồng');
    expect(rendered.text).toContain('Công ty Khách 247');

    const sentZalo = await sendAsMember(
      sendInput(restoredDraft, {
        channel: 'zalo_oa',
        subject: 'Nháp tiêu đề email 123',
        lead: 'Xin gửi lời nhắc nhẹ về các hóa đơn dưới đây qua Zalo.',
        closing: 'Trân trọng cảm ơn Quý khách.',
        aiLead: false,
        aiClosing: false,
        confirm: true,
      }),
    );
    expect(sentZalo.status).toBe('queued');
    expect(sentZalo.channel).toBe('zalo_oa');
  });

  it('ignores non-customer parties with customer_collection rows across list, draft, send, and weekly item (#2496)', async () => {
    const o = await org();
    const supplier = await customer(o, 'Công ty Nhà Cung Cấp', 'ncc@nhacungcap.test');
    const plain = await customer(o, 'Công ty Đối Tác Chưa Giao Dịch', 'plain@doitac.test');
    const dueCustomer = await customer(o, 'Công ty Khách Quá Hạn', 'kh@quahan.test');

    // Supplier owes nothing on 131: only a purchase invoice (Dr 6422, Cr 331).
    await admin(async (c) => {
      const doc = randomUUID();
      const entry = randomUUID();
      const invoiceDate = dated(15);
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1, $2, $3, 'C26TAA', 'P001', $4, 'VND', 800000, 0, 800000, 'purchase', $5)`,
        [o.orgId, doc, supplier, invoiceDate, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'HĐ mua P001', 'finance.purchase_document', $4, $5)`,
        [o.orgId, entry, invoiceDate, doc, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '6422', 800000, 0, NULL, $4), ($1, $2, 2, '331', 0, 800000, $3, $4)`,
        [o.orgId, entry, supplier, o.entity],
      );
      await c.query('COMMIT');
    });
    await sale(o, dueCustomer, 'S1', dated(10), '500000');

    // Both non-customer parties hold customer_collection settings; only dueCustomer has open 131 receivables.
    await execute(o, 'finance.collection_setting.set', { termsDays: 30, weeklyItem: true });
    await execute(o, 'finance.customer_collection.set', { partyId: supplier, termsDays: 10, pausedUntil: null });
    await execute(o, 'finance.customer_collection.set', { partyId: plain, termsDays: 10, pausedUntil: null });

    const reminders = await list(o);
    expect(reminders.customers.map((c) => c.partyId)).toEqual([dueCustomer]);
    expect(reminders.paused).toEqual([]);

    const dummySend = (partyId: string) => ({
      partyId,
      level: 1 as const,
      total: '500000',
      invoiceKey: '0'.repeat(64),
      subject: 'Nhắc thanh toán',
      greeting: 'Kính gửi Quý đối tác,',
      lead: 'Nhắc thanh toán hóa đơn quá hạn.',
      closing: 'Trân trọng cảm ơn.',
      payToId: null,
    });
    for (const nonCustomer of [supplier, plain]) {
      await expect(draft(o, nonCustomer)).rejects.toMatchObject({ code: 'NOTHING_OVERDUE' });
      await expect(execute(o, 'finance.payment_reminder.send', dummySend(nonCustomer))).rejects.toMatchObject({ code: 'NOTHING_OVERDUE' });
    }
    const weekly = (await query<Array<{ count?: number; title: { key: string } }>>(o, 'finance.today', {})).filter((i) => i.title.key === 'financeRemindersDue');
    expect(weekly.map((i) => i.count)).toEqual([1]);
  });

  it('applies custom terms from a merged duplicate party across list, draft, send, and weekly item, and lets a legal-entity-scoped member read, draft, and send (#2496)', async () => {
    const o = await org();
    const kept = await customer(o, 'Công ty Giữ Lại Điều Khoản', 'gl@dieukhoan.test');
    const dup = await customer(o, 'Công ty Bị Gộp Điều Khoản', 'bg@dieukhoan.test');
    const scoped = await identity('scoped');
    const branch = await admin(async (c) => {
      const id = (await c.query<{ id: string }>("INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh Đọc Nhắc Nợ', 'branch', $2) RETURNING id", [o.orgId, o.owner])).rows[0]?.id as string;
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [o.orgId, scoped]);
      await c.query("INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)", [o.orgId, scoped, id, o.owner]);
      return id;
    });

    // Custom 10-day terms sit on `dup` before merging into `kept`; an invoice 15 days old is overdue under those terms (not org's 30).
    await execute(o, 'finance.collection_setting.set', { termsDays: 30, weeklyItem: true });
    await execute(o, 'finance.customer_collection.set', { partyId: dup, termsDays: 10, pausedUntil: null });
    await admin((c) => c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [o.orgId, dup, kept]));
    await sale(o, dup, 'D1', addDays(TODAY, -15), '600000', undefined, branch);

    const listed = await query<PaymentReminderList>(o, 'finance.payment_reminders.list', { legalEntityId: branch }, scoped);
    expect(listed.customers.map((c) => [c.partyId, c.daysOverdue, c.level, c.total])).toEqual([[kept, 5, 1, '600000']]);

    const draftViaDup = await query<PaymentReminderDraft>(o, 'finance.payment_reminder.draft', { partyId: dup, legalEntityId: branch }, scoped);
    const draftViaKept = await query<PaymentReminderDraft>(o, 'finance.payment_reminder.draft', { partyId: kept, legalEntityId: branch }, scoped);
    expect(draftViaDup).toMatchObject({ partyId: kept, termsDays: 10, ownTermsDays: 10, total: '600000', level: 1 });
    expect(draftViaKept).toMatchObject({ partyId: kept, termsDays: 10, ownTermsDays: 10, total: '600000', level: 1 });

    const weeklyBefore = (await query<Array<{ count?: number; title: { key: string } }>>(o, 'finance.today', {}, scoped)).filter((i) => i.title.key === 'financeRemindersDue');
    expect(weeklyBefore.map((i) => i.count)).toEqual([1]);

    const sent = await execute<PaymentReminderSent>(
      o,
      'finance.payment_reminder.send',
      { ...sendInput(draftViaDup), partyId: dup, legalEntityId: branch },
      scoped,
    );
    expect(sent).toMatchObject({ status: 'queued', level: 1 });
    expect(await mails(o, kept)).toHaveLength(1);
    const sendAudits = await admin(async (c) =>
      (await c.query<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.payment_reminder.send' AND outcome = 'ok' ORDER BY occurred_at", [o.orgId])).rows.map((r) => r.detail),
    );
    expect(sendAudits).toMatchObject([{ party_id: kept, legal_entity_id: branch, status: 'queued' }]);
    const weeklyAfter = (await query<Array<{ count?: number; title: { key: string } }>>(o, 'finance.today', {}, scoped)).filter((i) => i.title.key === 'financeRemindersDue');
    expect(weeklyAfter).toEqual([]);
  });

  it('groups customer collection settings across multiple duplicate groups and resolves duplicate parties safely on send (#5429)', async () => {
    const o = await org();
    const keptA = await customer(o, 'Công ty Nhóm Một Giữ', 'group1@multi.test');
    const dupA = await customer(o, 'Công ty Nhóm Một Trùng', 'dup1@multi.test');
    const keptB = await customer(o, 'Công ty Nhóm Hai Giữ', 'group2@multi.test');
    const dupB = await customer(o, 'Công ty Nhóm Hai Trùng', 'dup2@multi.test');
    const soloC = await customer(o, 'Công ty Nhóm Ba Đơn', 'solo3@multi.test');

    await execute(o, 'finance.collection_setting.set', { termsDays: 30, weeklyItem: false });
    await execute(o, 'finance.customer_collection.set', { partyId: dupA, termsDays: 10, pausedUntil: null });
    await execute(o, 'finance.customer_collection.set', { partyId: keptB, termsDays: 15, pausedUntil: null });
    const pauseB = addDays(TODAY, 10);
    await execute(o, 'finance.customer_collection.set', { partyId: dupB, termsDays: 60, pausedUntil: pauseB });

    await admin(async (c) => {
      await c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [o.orgId, dupA, keptA]);
      await c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [o.orgId, dupB, keptB]);
    });

    await sale(o, dupA, 'M-A1', addDays(TODAY, -16), '500000');
    await sale(o, dupB, 'M-B1', addDays(TODAY, -25), '700000');
    await sale(o, soloC, 'M-C1', addDays(TODAY, -34), '900000');

    const res = await list(o);
    expect(res.customers.map((c) => [c.partyId, c.daysOverdue, c.total])).toEqual([
      [keptA, 6, '500000'],
      [soloC, 4, '900000'],
    ]);
    expect(res.paused).toEqual([
      expect.objectContaining({ partyId: keptB, pausedUntil: pauseB, ownTermsDays: 15, total: '700000' }),
    ]);

    const dA = await draft(o, dupA);
    expect(dA).toMatchObject({ partyId: keptA, termsDays: 10, ownTermsDays: 10, total: '500000' });
    const dC = await draft(o, soloC);
    expect(dC).toMatchObject({ partyId: soloC, termsDays: 30, ownTermsDays: null, total: '900000' });

    const sentA = await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', { ...sendInput(dA), partyId: dupA });
    expect(sentA).toMatchObject({ status: 'queued', level: 1 });
    expect(await mails(o, keptA)).toHaveLength(1);
    expect(await mails(o, dupA)).toHaveLength(0);

    const sentC = await execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(dC));
    expect(sentC).toMatchObject({ status: 'queued', level: 1 });
    expect(await mails(o, soloC)).toHaveLength(1);
  });

  type LockOutcome = { status: 'fulfilled'; value: unknown } | { status: 'rejected'; reason: unknown };

  const waitForBlockedPartyLock = async (
    observer: pg.Client,
    blockerPid: number,
    mode: 'for share' | 'for update',
    label: string,
    getOutcome: () => LockOutcome | null,
  ): Promise<void> => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const early = getOutcome();
      if (early?.status === 'rejected') throw early.reason;
      if (early?.status === 'fulfilled') throw new Error(`${label} resolved without waiting for Transaction A row lock`);
      const { rows } = await observer.query<{ pid: number }>(
        `SELECT a.pid
           FROM pg_catalog.pg_stat_activity a
          WHERE a.datname = pg_catalog.current_database()
            AND a.state = 'active'
            AND a.wait_event_type = 'Lock'
            AND a.query ILIKE $2
            AND $1::int = ANY(pg_catalog.pg_blocking_pids(a.pid))
          LIMIT 1`,
        [blockerPid, `%party%${mode}%`],
      );
      if (rows.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error(`Timed out waiting for Transaction A (pid ${blockerPid}) to block ${label}`);
  };

  it('waits on a concurrent party merge or unmark and sends under the post-commit canonical party (#5600)', async () => {
    const o = await org();
    type SendOutcome = { status: 'fulfilled'; value: PaymentReminderSent } | { status: 'rejected'; reason: unknown };

    const waitForBlockedSend = (observer: pg.Client, blockerPid: number, getOutcome: () => SendOutcome | null): Promise<void> =>
      waitForBlockedPartyLock(observer, blockerPid, 'for share', 'finance.payment_reminder.send', getOutcome);

    const runContention = async (
      mode: 'mark_duplicate' | 'unmark_duplicate',
      kept: string,
      dupParty: string,
      expectedParty: string,
      expectedEmail: string,
      unusedParty: string,
      draftForSend: PaymentReminderDraft,
    ): Promise<void> => {
      const txA = new pg.Client({ connectionString: adminUrl });
      const observer = new pg.Client({ connectionString: adminUrl });
      let outcome: SendOutcome | null = null;
      let sendPromise: Promise<PaymentReminderSent> | null = null;
      try {
        await txA.connect();
        await observer.connect();
        await txA.query('BEGIN');
        const txAPid = (await txA.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]?.pid;
        if (txAPid === undefined) throw new Error('missing pg_backend_pid for Transaction A');
        await txA.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [
          o.orgId,
          dupParty,
          mode === 'mark_duplicate' ? kept : null,
        ]);

        sendPromise = execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', { ...sendInput(draftForSend), partyId: dupParty }).then(
          (value) => {
            outcome = { status: 'fulfilled', value };
            return value;
          },
          (reason) => {
            outcome = { status: 'rejected', reason };
            throw reason;
          },
        );
        sendPromise.catch(() => undefined);

        await waitForBlockedSend(observer, txAPid, () => outcome);
        expect(outcome).toBeNull();
        expect(await mails(o, expectedParty)).toHaveLength(0);
        expect(await mails(o, unusedParty)).toHaveLength(0);

        await txA.query('COMMIT');
        const sent = await sendPromise;
        expect(sent).toMatchObject({ status: 'queued', level: 1 });

        const sentMails = await mails(o, expectedParty);
        expect(sentMails).toHaveLength(1);
        expect(sentMails[0]).toMatchObject({ id: sent.messageId, to_address: expectedEmail, status: 'queued' });
        expect(await mails(o, unusedParty)).toHaveLength(0);

        const audits = await admin(async (c) =>
          (
            await c.query<{ detail: Record<string, unknown> }>(
              "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.payment_reminder.send' AND outcome = 'ok' AND detail->>'party_id' = $2",
              [o.orgId, expectedParty],
            )
          ).rows.map((r) => r.detail),
        );
        expect(audits).toMatchObject([{ party_id: expectedParty, status: 'queued' }]);
        const unusedAudits = await admin(async (c) =>
          (
            await c.query<{ id: string }>(
              "SELECT id FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.payment_reminder.send' AND outcome = 'ok' AND detail->>'party_id' = $2",
              [o.orgId, unusedParty],
            )
          ).rows,
        );
        expect(unusedAudits).toHaveLength(0);
      } finally {
        await txA.query('ROLLBACK').catch(() => undefined);
        await txA.end().catch(() => undefined);
        await observer.end().catch(() => undefined);
        if (sendPromise) await sendPromise.catch(() => undefined);
      }
    };

    // 1. Concurrent mark_duplicate: dupA starts standalone, Transaction A sets duplicate_of = keptA and pauses before COMMIT.
    const keptA = await customer(o, 'Công ty Giữ Lại Đồng Thời', 'kept-mark@race.test');
    const dupA = await customer(o, 'Công ty Bị Gộp Đồng Thời', 'dup-mark@race.test');
    await sale(o, dupA, 'RACE-MARK-1', dated(8), '1100000');
    const draftA = await draft(o, dupA);
    expect(draftA.partyId).toBe(dupA);
    await runContention('mark_duplicate', keptA, dupA, keptA, 'kept-mark@race.test', dupA, draftA);

    // 2. Concurrent unmark_duplicate: dupB starts merged into keptB, Transaction A clears duplicate_of = NULL and pauses before COMMIT.
    const keptB = await customer(o, 'Công ty Giữ Lại Tách', 'kept-unmark@race.test');
    const dupB = await customer(o, 'Công ty Tách Ra Đồng Thời', 'dup-unmark@race.test');
    await admin((c) => c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [o.orgId, dupB, keptB]));
    await sale(o, dupB, 'RACE-UNMARK-1', dated(8), '1200000');
    const draftB = await draft(o, dupB);
    expect(draftB.partyId).toBe(keptB);
    await runContention('unmark_duplicate', keptB, dupB, dupB, 'dup-unmark@race.test', keptB, draftB);
  });

  it('blocks send targeting kept party during concurrent unmark_duplicate and fails closed post-commit (#5622)', async () => {
    const o = await org();

    const runKeptTargetContention = async (withOwnKeptInvoice: boolean, expectedCode: 'NOTHING_OVERDUE' | 'STALE_REMINDER'): Promise<void> => {
      const kept = await customer(o, `Công ty Giữ Lại ${expectedCode}`, `kept-${expectedCode.toLowerCase()}@race.test`);
      const dup = await customer(o, `Công ty Bị Tách ${expectedCode}`, `dup-${expectedCode.toLowerCase()}@race.test`);
      await execute(o, 'kernel.party.mark_duplicate', { partyId: dup, keepId: kept });
      if (withOwnKeptInvoice) await sale(o, kept, `OWN-${expectedCode}`, dated(8), '500000');
      await sale(o, dup, `DUP-${expectedCode}`, dated(8), '700000');
      const d = await draft(o, dup);
      expect(d.partyId).toBe(kept);

      const txA = new pg.Client({ connectionString: adminUrl });
      const observer = new pg.Client({ connectionString: adminUrl });
      let outcome: LockOutcome | null = null;
      let sendPromise: Promise<PaymentReminderSent> | null = null;
      try {
        await txA.connect();
        await observer.connect();
        await txA.query('BEGIN');
        const txAPid = (await txA.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]?.pid;
        if (txAPid === undefined) throw new Error('missing pg_backend_pid for Transaction A');
        // Mirror unmarkDuplicate: lock [dup, kept] in ascending id order FOR UPDATE, then clear duplicate_of.
        await txA.query('SELECT id FROM ludy_kernel.party WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE', [o.orgId, [dup, kept]]);
        await txA.query('UPDATE ludy_kernel.party SET duplicate_of = NULL WHERE org_id = $1 AND id = $2', [o.orgId, dup]);

        sendPromise = execute<PaymentReminderSent>(o, 'finance.payment_reminder.send', sendInput(d)).then(
          (value) => {
            outcome = { status: 'fulfilled', value };
            return value;
          },
          (reason) => {
            outcome = { status: 'rejected', reason };
            throw reason;
          },
        );
        sendPromise.catch(() => undefined);

        await waitForBlockedPartyLock(observer, txAPid, 'for share', 'finance.payment_reminder.send', () => outcome);
        expect(outcome).toBeNull();
        expect(await mails(o, kept)).toHaveLength(0);
        expect(await mails(o, dup)).toHaveLength(0);

        await txA.query('COMMIT');
        await expect(sendPromise).rejects.toMatchObject({ code: expectedCode, status: 409 });
        expect(await mails(o, kept)).toHaveLength(0);
        expect(await mails(o, dup)).toHaveLength(0);
        const audits = await admin(async (c) =>
          (
            await c.query<{ id: string }>(
              "SELECT id FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.payment_reminder.send' AND outcome = 'ok' AND (detail->>'party_id' = $2 OR detail->>'party_id' = $3)",
              [o.orgId, kept, dup],
            )
          ).rows,
        );
        expect(audits).toHaveLength(0);
      } finally {
        await txA.query('ROLLBACK').catch(() => undefined);
        await txA.end().catch(() => undefined);
        await observer.end().catch(() => undefined);
        if (sendPromise) await sendPromise.catch(() => undefined);
      }
    };

    await runKeptTargetContention(false, 'NOTHING_OVERDUE');
    await runKeptTargetContention(true, 'STALE_REMINDER');
  });

  it('blocks real kernel.party.unmark_duplicate while Transaction A holds FOR SHARE on kept party (#5622)', async () => {
    const o = await org();
    const kept = await customer(o, 'Công ty Giữ Khóa Chia Sẻ', 'kept-lock@race.test');
    const dup = await customer(o, 'Công ty Tách Chờ Khóa', 'dup-lock@race.test');
    await execute(o, 'kernel.party.mark_duplicate', { partyId: dup, keepId: kept });

    const txA = new pg.Client({ connectionString: adminUrl });
    const observer = new pg.Client({ connectionString: adminUrl });
    let outcome: LockOutcome | null = null;
    let unmarkPromise: Promise<{ partyId: string }> | null = null;
    try {
      await txA.connect();
      await observer.connect();
      await txA.query('BEGIN');
      const txAPid = (await txA.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]?.pid;
      if (txAPid === undefined) throw new Error('missing pg_backend_pid for Transaction A');
      await txA.query('SELECT id FROM ludy_kernel.party WHERE org_id = $1 AND id = $2 FOR SHARE', [o.orgId, kept]);

      unmarkPromise = execute<{ partyId: string }>(o, 'kernel.party.unmark_duplicate', { partyId: dup }).then(
        (value) => {
          outcome = { status: 'fulfilled', value };
          return value;
        },
        (reason) => {
          outcome = { status: 'rejected', reason };
          throw reason;
        },
      );
      unmarkPromise.catch(() => undefined);

      await waitForBlockedPartyLock(observer, txAPid, 'for update', 'kernel.party.unmark_duplicate', () => outcome);
      expect(outcome).toBeNull();
      const beforeCommit = await observer.query<{ duplicate_of: string | null }>('SELECT duplicate_of FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [o.orgId, dup]);
      expect(beforeCommit.rows[0]?.duplicate_of).toBe(kept);

      await txA.query('COMMIT');
      await expect(unmarkPromise).resolves.toEqual({ partyId: dup });
      const afterCommit = await observer.query<{ duplicate_of: string | null }>('SELECT duplicate_of FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [o.orgId, dup]);
      expect(afterCommit.rows[0]?.duplicate_of).toBeNull();
    } finally {
      await txA.query('ROLLBACK').catch(() => undefined);
      await txA.end().catch(() => undefined);
      await observer.end().catch(() => undefined);
      if (unmarkPromise) await unmarkPromise.catch(() => undefined);
    }
  });

  it('normalizes uppercase UUID inputs in mark_duplicate, unmark_duplicate, and payment_reminder.send (#5622)', async () => {
    const o = await org();
    const kept = await customer(o, 'Công ty UUID Hoa Giữ', 'kept-upper@uuid.test');
    const dup = await customer(o, 'Công ty UUID Hoa Tách', 'dup-upper@uuid.test');
    await admin((c) => c.query(`INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number) VALUES ($1, $2, '112', '8877665544')`, [o.orgId, o.entity]));

    await expect(execute(o, 'kernel.party.mark_duplicate', { partyId: kept.toUpperCase(), keepId: kept })).rejects.toMatchObject({ code: 'SAME_PARTY', status: 422 });
    await expect(execute(o, 'kernel.party.mark_duplicate', { partyId: dup.toUpperCase(), keepId: kept.toUpperCase() })).resolves.toEqual({ partyId: dup, keepId: kept });

    await sale(o, dup, 'UPPER-1', dated(8), '1500000');
    const d = await query<PaymentReminderDraft>(o, 'finance.payment_reminder.draft', { partyId: dup.toUpperCase(), legalEntityId: o.entity.toUpperCase() });
    expect(d.partyId).toBe(kept);
    const payToId = d.payTo[0]?.id;
    expect(payToId).toBeDefined();

    const sent = await execute<PaymentReminderSent>(
      o,
      'finance.payment_reminder.send',
      sendInput(d, { partyId: dup.toUpperCase(), legalEntityId: o.entity.toUpperCase(), payToId: payToId?.toUpperCase() ?? null }),
    );
    expect(sent).toMatchObject({ status: 'queued', level: 1 });
    expect(await mails(o, kept)).toHaveLength(1);
    expect(await mails(o, dup)).toHaveLength(0);

    await expect(execute(o, 'kernel.party.unmark_duplicate', { partyId: dup.toUpperCase() })).resolves.toEqual({ partyId: dup });
    const row = await admin(async (c) => (await c.query<{ duplicate_of: string | null }>('SELECT duplicate_of FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [o.orgId, dup])).rows[0]);
    expect(row?.duplicate_of).toBeNull();
    await expect(execute(o, 'kernel.party.unmark_duplicate', { partyId: dup.toUpperCase() })).resolves.toEqual({ partyId: dup });
  });

  it('suppresses VietQR, rejects Zalo OA, and omits blank invoice series for Global orgs even with VND books and a VN bank BIN (#12295)', async () => {
    const g = await globalOrg('VND');
    const p = await customer(g, 'Northwind Global Buyer', 'ap@northwind-global.test');
    const doc1 = await sale(g, p, 'INV-1001', dated(14), '1500000', undefined, g.entity, undefined, { series: '', currency: 'VND' });
    await sale(g, p, 'INV-1002', dated(6), '400000', undefined, g.entity, undefined, { series: '-', currency: 'VND' });
    // Seed a VN bank BIN ('VCB') plus a legacy active Zalo OA connection + linked customer identity to prove Global guards are unconditional.
    const connId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number, bank_code)
         VALUES ($1, $2, '112', '7766554433', 'VCB')`,
        [g.orgId, g.entity],
      );
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'zalo_oa', 'oa_global_legacy', 'Legacy OA', 'active', $3)`,
        [g.orgId, connId, g.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_identity (org_id, provider, external_user_id, display_name, party_id)
         VALUES ($1, 'zalo_oa', 'zalo_global_buyer', 'Northwind', $2)`,
        [g.orgId, p],
      );
      await c.query(
        `INSERT INTO ludy_finance.collection_setting (org_id, terms_days, weekly_item, default_channel, set_by)
         VALUES ($1, 30, false, 'zalo_oa', $2)`,
        [g.orgId, g.owner],
      );
    });

    const listed = await list(g);
    expect(listed.currency).toBe('VND');
    expect(listed.defaultChannel).toBe('email');
    expect(listed.customers[0]).toMatchObject({
      partyId: p,
      lang: 'en',
      zaloAvailable: false,
      zaloUnavailableReason: null,
    });

    const d = await draft(g, p);
    expect(d).toMatchObject({
      partyId: p,
      currency: 'VND',
      lang: 'en',
      defaultChannel: 'email',
      zaloAvailable: false,
      zaloUnavailableReason: null,
      total: '1900000',
    });
    expect(d.memo).toMatch(/^LN[A-HJ-NP-Z2-9]{8}$/);
    expect(d.payTo).toHaveLength(1);
    expect(d.payTo[0]).toMatchObject({ number: '7766554433', qr: null });

    const qrLookup = await query<PaymentReminderVietQr>(g, 'finance.payment_reminder.vietqr', { documentId: doc1 });
    expect(qrLookup.qrPayload).toBeNull();
    expect(qrLookup.payTo?.[0]?.qrPayload).toBeNull();

    const zaloTarget = await workerRt.query<{ connectionId: string; recipientId: string } | null>(
      'finance.payment_reminder.zalo_target',
      { partyId: p },
      { actor: { type: 'system', component: 'finance.payment_reminder.zalo' }, orgId: g.orgId },
    );
    expect(zaloTarget).toBeNull();

    // Command-boundary guard rejects Zalo OA unconditionally for Global orgs, persisting zero rows.
    await expect(
      execute(g, 'finance.payment_reminder.send', sendInput(d, { channel: 'zalo_oa' }), g.member),
    ).rejects.toMatchObject({ code: 'ZALO_OA_VN_ONLY', status: 422 });
    expect(await mails(g, p)).toHaveLength(0);
    const rejectedLogs = await admin(async (c) =>
      (await c.query('SELECT id FROM ludy_finance.payment_reminder_log WHERE org_id = $1 AND party_id = $2', [g.orgId, p])).rows,
    );
    expect(rejectedLogs).toHaveLength(0);
    const rejectedAudits = await admin(async (c) =>
      (await c.query("SELECT id FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.payment_reminder.send' AND outcome = 'ok'", [g.orgId])).rows,
    );
    expect(rejectedAudits).toHaveLength(0);

    // Email send succeeds with plain bank-transfer instructions, zero VietQR payload/PNG, and clean series-free invoice numbers.
    const sent = await execute<PaymentReminderSent>(g, 'finance.payment_reminder.send', sendInput(d, { channel: 'email' }), g.member);
    expect(sent).toMatchObject({ status: 'queued', channel: 'email', level: 1 });
    const [mail] = await mails(g, p);
    const payload = zPaymentReminderMail.parse(mail?.payload);
    expect(payload.lang).toBe('en');
    expect(payload.memo).toBe(d.memo);
    expect(payload.qr).toBeUndefined();

    const rendered = renderPaymentReminderMail(mail?.payload, { replyTo: null });
    expect(rendered.attachments).toBeUndefined();
    expect(rendered.text).not.toContain('scan the QR code');
    expect(rendered.html).not.toContain('scan the QR code');
    expect(rendered.text).not.toContain('quét mã QR');
    expect(rendered.html).not.toContain('quét mã QR');
    expect(rendered.text).toContain('Account number: 7766554433');
    expect(rendered.text).toContain(`Transfer note: ${d.memo}`);
    expect(rendered.text).toContain('no. INV-1001,');
    expect(rendered.text).toContain('no. INV-1002,');
    expect(rendered.text).not.toContain('series -');
    expect(rendered.html).not.toContain('series -');
    expect(rendered.text).not.toContain('ký hiệu -');
    expect(rendered.html).not.toContain('ký hiệu -');
  });

  it('supports US GAAP Global USD reminders on 1100/1010 with named receipts and without VietQR, Zalo OA, or blank series (#12295)', async () => {
    const g = await globalOrg('USD');
    await execute(g, 'finance.books.configure_global', { legalEntityId: g.entity, regime: 'us_gaap', fiscalYearEndMonth: 12 });
    const p = await customer(g, 'Acme International LLC', 'billing@acme-intl.test');
    const docOld = await sale(g, p, 'INV-USD-1', dated(20), '1250.5', undefined, g.entity, undefined, {
      series: '',
      currency: 'USD',
      receivableAccount: '1100',
      revenueAccount: '4000',
    });
    const docNew = await sale(g, p, 'INV-USD-2', dated(5), '750', undefined, g.entity, undefined, {
      series: '',
      currency: 'USD',
      receivableAccount: '1100',
      revenueAccount: '4000',
    });
    // Customer pays the newer invoice by name on US GAAP account 1100; only the older invoice must remain overdue.
    const receiptReq = await execute<{ proposalId: string }>(
      g,
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'cash_receipt',
          date: TODAY,
          cashAccount: '1000',
          partyId: p,
          description: 'Receipt for INV-USD-2',
          lines: [{ account: '1100', amount: '750' }],
          invoiceAllocations: [{ documentId: docNew, amount: '750' }],
          legalEntityId: g.entity,
        },
      },
      g.member,
    );
    const receiptDetail = await query<{ revision: number }>(g, 'kernel.inbox.get', { id: receiptReq.proposalId });
    await execute(g, 'kernel.proposal.approve', { id: receiptReq.proposalId, revision: receiptDetail.revision });

    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number, bank_code)
         VALUES ($1, $2, '1010', '9900112233', 'VCB')`,
        [g.orgId, g.entity],
      ),
    );
    await execute(g, 'finance.collection_setting.set', { termsDays: 30, weeklyItem: true });

    const listed = await list(g);
    expect(listed.currency).toBe('USD');
    expect(listed.customers.map((c) => [c.partyId, c.invoiceCount, c.total, c.level, c.lang])).toEqual([[p, 1, '1250.5', 2, 'en']]);
    const weeklyBefore = (await query<Array<{ count?: number; title: { key: string } }>>(g, 'finance.today', {})).filter(
      (i) => i.title.key === 'financeRemindersDue',
    );
    expect(weeklyBefore.map((i) => i.count)).toEqual([1]);

    const d = await draft(g, p);
    expect(d).toMatchObject({ currency: 'USD', lang: 'en', level: 2, total: '1250.5', defaultChannel: 'email', zaloAvailable: false });
    expect(d.invoices.map((i) => [i.number, i.amountDue])).toEqual([['INV-USD-1', '1250.5']]);
    expect(d.payTo[0]).toMatchObject({ bank: 'Cash in Bank', number: '9900112233', qr: null });

    const qrOld = await query<PaymentReminderVietQr>(g, 'finance.payment_reminder.vietqr', { documentId: docOld });
    expect(qrOld.amountDue).toBe('1250.5');
    expect(qrOld.qrPayload).toBeNull();
    expect(qrOld.payTo?.[0]).toMatchObject({ bank: 'Cash in Bank', number: '9900112233', qrPayload: null });
    const qrNew = await query<PaymentReminderVietQr>(g, 'finance.payment_reminder.vietqr', { documentId: docNew });
    expect(qrNew.amountDue).toBe('0');
    expect(qrNew.qrPayload).toBeNull();

    await expect(execute(g, 'finance.payment_reminder.send', sendInput(d, { channel: 'zalo_oa' }), g.member)).rejects.toMatchObject({
      code: 'ZALO_OA_VN_ONLY',
      status: 422,
    });

    const sent = await execute<PaymentReminderSent>(g, 'finance.payment_reminder.send', sendInput(d), g.member);
    expect(sent).toMatchObject({ status: 'queued', channel: 'email', level: 2 });
    const [mail] = await mails(g, p);
    const payload = zPaymentReminderMail.parse(mail?.payload);
    expect(payload.qr).toBeUndefined();
    expect(payload.payTo).toMatchObject({ bank: 'Cash in Bank', number: '9900112233' });
    const rendered = renderPaymentReminderMail(mail?.payload, { replyTo: null });
    expect(rendered.attachments).toBeUndefined();
    expect(rendered.text).toContain('Bank: Cash in Bank');
    expect(rendered.text).toContain('Total: 1,250.5 USD');
    expect(rendered.text).toContain('no. INV-USD-1,');
    expect(rendered.text).not.toContain('INV-USD-2');
    expect(rendered.text).not.toContain('series -');
    expect(rendered.html).not.toContain('series -');
  });
});
