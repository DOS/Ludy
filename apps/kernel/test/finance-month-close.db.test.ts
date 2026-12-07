// SPDX-License-Identifier: AGPL-3.0-only
// The month-close checklist of the Kế toán app, on PostgreSQL 17 (finance.month_close): every item is a count read from the books for one org, one legal entity and one month,
// and each is checked here against rows the test made: pending proposals by their own date, bank lines of the month that nothing settles, the period lock, the VAT return mark
// for a monthly and for a quarterly filer, and the items that do not apply (no tax-portal list, no stock move) being left out. A member limited to one entity cannot read another,
// another org sees nothing of it, and a viewer reads it too. The rules are unit-tested in modules/finance/test/month-close.test.ts.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { JournalVoucherRequest, MonthClose, MonthCloseKey } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the month-close checklist', () => {
  const dbName = `ludy_test_month_close_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; member: string; viewer: string };
  let other: { orgId: string; owner: string };
  let defaultEntity = '';
  let branch = '';
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@close.test`, name: null });

  const close = (month: string, user = o.owner, orgId = o.orgId, legalEntityId?: string) =>
    rt.query<MonthClose>('finance.month_close', { month, ...(legalEntityId ? { legalEntityId } : {}) }, { actor: asUser(user), orgId });
  const item = (view: MonthClose, key: MonthCloseKey) => view.items.find((i) => i.key === key);
  const count = (view: MonthClose, key: MonthCloseKey) => item(view, key)?.count;

  // A voucher proposal waits for approval: its date is the voucher's, so it belongs to that month.
  async function propose(date: string, orgId = o.orgId) {
    const input: JournalVoucherRequest = {
      date,
      description: `Đề xuất ${date}`,
      lines: [
        { account: '112', debit: '1000000', credit: '0' },
        { account: '511', debit: '0', credit: '1000000' },
      ],
    };
    return rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.journal_voucher.record', input }, { actor: asUser(o.member), orgId, idempotencyKey: randomUUID() });
  }
  const bankLine = (value: string, entity: string | null = null) =>
    admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line (org_id, bank_account, import_id, position, value_date, description, amount${entity ? ', legal_entity_id' : ''})
         VALUES ($1, '1121', $2, 1, $3, 'chuyển khoản', 500000${entity ? ', $4' : ''})`,
        entity ? [o.orgId, randomUUID(), value, entity] : [o.orgId, randomUUID(), value],
      ),
    );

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

    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    o = { orgId, owner, member: await person('member'), viewer: await person('viewer') };
    for (const [user, role] of [
      [o.member, 'member'],
      [o.viewer, 'viewer'],
    ] as const) {
      await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, user, role]));
    }
    defaultEntity = String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows[0]?.id);
    branch = String((await admin((c) => c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id`, [orgId, owner]))).rows[0]?.id);
    const lone = await person('lone');
    other = { orgId: (await createOrg(rt, asUser(lone), `Org ${randomUUID().slice(0, 6)}`)).orgId, owner: lone };
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('reads an org with nothing in it as open on the three yes or no items, zero on the counts, and leaves out what does not apply', async () => {
    const view = await close('2026-10');
    expect(view).toMatchObject({ month: '2026-10', legalEntityId: defaultEntity });
    expect(view.items.map((i) => i.key)).toEqual(['proposals', 'bank', 'marketplace', 'vat', 'lock']);
    expect(count(view, 'proposals')).toBe(0);
    expect(count(view, 'bank')).toBe(0);
    expect(count(view, 'marketplace')).toBe(0);
    // No tax-portal list and no stock move: those two items do not apply, so they are not there.
    expect(item(view, 'invoices')).toBeUndefined();
    expect(item(view, 'stock')).toBeUndefined();
    expect(item(view, 'vat')).toEqual({ key: 'vat', count: 1, period: '2026-10' });
    expect(count(view, 'lock')).toBe(1);
  });

  it('counts the pending proposals by their own date, in the month they are dated and no other', async () => {
    await propose('2026-10-10');
    await propose('2026-10-28');
    await propose('2026-09-20');
    expect(count(await close('2026-10'), 'proposals')).toBe(2);
    expect(count(await close('2026-09'), 'proposals')).toBe(1);
    expect(count(await close('2026-08'), 'proposals')).toBe(0);
    // The branch has none of them.
    expect(count(await close('2026-10', o.owner, o.orgId, branch), 'proposals')).toBe(0);
  });

  it('counts the bank lines of the month that nothing settles, for the entity they belong to', async () => {
    await bankLine('2026-10-05');
    await bankLine('2026-10-20');
    await bankLine('2026-09-30');
    await bankLine('2026-11-01');
    await bankLine('2026-10-15', branch);
    expect(count(await close('2026-10'), 'bank')).toBe(2);
    expect(count(await close('2026-09'), 'bank')).toBe(1);
    expect(count(await close('2026-10', o.owner, o.orgId, branch), 'bank')).toBe(1);
    expect(count(await close('2026-10', o.owner, o.orgId, defaultEntity), 'bank')).toBe(2);
  });

  it('marks the VAT return of a monthly filer for every month, and the period lock once it runs through the month', async () => {
    expect(count(await close('2026-10'), 'vat')).toBe(1);
    await rt.execute('finance.vat.return_mark', { period: '2026-10', done: true }, { actor: asMfa(o.owner), orgId: o.orgId });
    expect(item(await close('2026-10'), 'vat')).toEqual({ key: 'vat', count: 0, period: '2026-10' });
    // Withdrawing the mark reopens it.
    await rt.execute('finance.vat.return_mark', { period: '2026-10', done: false }, { actor: asMfa(o.owner), orgId: o.orgId });
    expect(count(await close('2026-10'), 'vat')).toBe(1);

    expect(count(await close('2026-10'), 'lock')).toBe(1);
    await rt.execute('finance.period.lock', { month: '2026-10' }, { actor: asMfa(o.owner), orgId: o.orgId });
    expect(count(await close('2026-10'), 'lock')).toBe(0);
    expect(count(await close('2026-09'), 'lock')).toBe(0);
    // The month after is not covered by it, and the branch has locked nothing.
    expect(count(await close('2026-11'), 'lock')).toBe(1);
    expect(count(await close('2026-10', o.owner, o.orgId, branch), 'lock')).toBe(1);
  });

  it('asks a quarterly filer about the return of the quarter, in the last month of it only', async () => {
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant SET vat_filing_period = 'quarter' WHERE org_id = $1`, [o.orgId]));
    expect(item(await close('2026-10'), 'vat')).toBeUndefined();
    expect(item(await close('2026-11'), 'vat')).toBeUndefined();
    expect(item(await close('2026-12'), 'vat')).toEqual({ key: 'vat', count: 1, period: '2026-Q4' });
    await rt.execute('finance.vat.return_mark', { period: '2026-Q3', done: true }, { actor: asMfa(o.owner), orgId: o.orgId });
    expect(item(await close('2026-09'), 'vat')).toEqual({ key: 'vat', count: 0, period: '2026-Q3' });
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant SET vat_filing_period = NULL WHERE org_id = $1`, [o.orgId]));
  });

  it('reads a viewer the same checklist, refuses an entity of another org and a member limited to another entity, and shows another org nothing of this one', async () => {
    expect(count(await close('2026-10', o.viewer), 'proposals')).toBe(2);
    await expect(close('2026-10', other.owner, other.orgId, defaultEntity)).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });
    const scoped = await person('scoped');
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [o.orgId, scoped]);
      await c.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [o.orgId, scoped, defaultEntity, o.owner]);
    });
    expect(count(await close('2026-10', scoped), 'bank')).toBe(2);
    await expect(close('2026-10', scoped, o.orgId, branch)).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });
    const mine = await close('2026-10', other.owner, other.orgId);
    expect(mine.legalEntityId).not.toBe(defaultEntity);
    expect(count(mine, 'proposals')).toBe(0);
    expect(count(mine, 'bank')).toBe(0);
  });

  it('leaves out the stock close until the entity has a stock move, and asks for it once the month is over', async () => {
    await admin(async (c) => {
      const item = String(
        (await c.query<{ id: string }>(`INSERT INTO ludy_finance.stock_item (org_id, legal_entity_id, code, name, unit, stock_account) VALUES ($1, $2, 'SKU1', 'Hàng thử', 'cái', '156') RETURNING id`, [o.orgId, defaultEntity])).rows[0]?.id,
      );
      await c.query(
        `INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, $3, '2026-10-03', 5, 'manual')`,
        [o.orgId, defaultEntity, item],
      );
    });
    expect(item(await close('2026-10'), 'stock')).toEqual({ key: 'stock', count: 1, period: null });
    // A month before the first move has nothing to close; a month that is not over is not asked about.
    expect(item(await close('2026-09'), 'stock')).toBeUndefined();
    expect(item(await close('2099-01'), 'stock')).toBeUndefined();
    // Once a close covers the month it is done (count 0), whether it is the close of that month or of a later one; the branch has no stock and is not asked.
    await admin((c) => c.query(`INSERT INTO ludy_finance.stock_period (org_id, legal_entity_id, period_month, total_cost) VALUES ($1, $2, DATE '2026-10-01', 0)`, [o.orgId, defaultEntity]));
    expect(item(await close('2026-10'), 'stock')).toEqual({ key: 'stock', count: 0, period: null });
    expect(item(await close('2026-10', o.owner, o.orgId, branch), 'stock')).toBeUndefined();
  });

  // A proposal as the extraction or a request leaves it, with a creation time of its own where the test needs one.
  const proposal = (command: string, kind: string, payload: unknown, createdAt: string | null = null) =>
    admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, kind, command, title, payload, eligible_approvers, authors${createdAt ? ', created_at' : ''})
         VALUES ($1, $2, $3, 'Đề xuất thử', $4, ARRAY[$5::uuid], '[]'${createdAt ? ', $6' : ''})`,
        createdAt ? [o.orgId, kind, command, JSON.stringify(payload), o.owner, createdAt] : [o.orgId, kind, command, JSON.stringify(payload), o.owner],
      ),
    );

  it('dates a pending proposal by the voucher date, else the invoice issue date, else the day it was made in Vietnam, and never breaks on an impossible date', async () => {
    await proposal('finance.purchase.record', 'finance.purchase', { invoice: { issueDate: '2026-03-12' } });
    // Made at 00:30 on 1 March in Vietnam (17:30 UTC the day before), and at 00:30 on 1 April: the day in Vietnam decides, not the UTC day.
    await proposal('finance.marketplace_settlement.record', 'finance.journal_voucher', { settlementId: randomUUID() }, '2026-02-28T17:30:00Z');
    await proposal('finance.marketplace_settlement.record', 'finance.journal_voucher', { settlementId: randomUUID() }, '2026-03-31T17:30:00Z');
    // One impossible date in a payload breaks nothing (it is read as text and sorts into the month it names); another command's proposal is not counted.
    await proposal('finance.journal_voucher.record', 'finance.journal_voucher', { date: '2026-02-31', lines: [] });
    await proposal('social.post.publish', 'social.post', { date: '2026-03-15' });
    expect(count(await close('2026-03'), 'proposals')).toBe(2);
    expect(count(await close('2026-04'), 'proposals')).toBe(1);
    expect(count(await close('2026-02'), 'proposals')).toBe(1);
    expect(count(await close('2026-01'), 'proposals')).toBe(0);
  });

  // A settlement of one line that stands, as the Sàn screen keeps them, and the vouchers that post it and its payout, as the record commands leave them.
  async function settlement(platform: string, start: string, end: string): Promise<string> {
    return admin(async (a) => {
      await a.query('BEGIN');
      const id = randomUUID();
      const order = randomUUID();
      await a.query('INSERT INTO ludy_finance.channel_order (org_id, id, legal_entity_id, platform, order_no) VALUES ($1, $2, $3, $4, $5)', [o.orgId, order, defaultEntity, platform, `ST${randomUUID().slice(0, 12)}`]);
      await a.query('INSERT INTO ludy_finance.channel_settlement (org_id, id, legal_entity_id, platform, period_start, period_end, report_net) VALUES ($1, $2, $3, $4, $5, $6, 9000)', [o.orgId, id, defaultEntity, platform, start, end]);
      await a.query('INSERT INTO ludy_finance.channel_settlement_line (org_id, id, legal_entity_id, settlement_id, order_id, line_key, sales, tax_withheld, net, adjustment) VALUES ($1, $2, $3, $4, $5, $6, 10000, 1000, 9000, false)', [o.orgId, randomUUID(), defaultEntity, id, order, 'L1']);
      await a.query('COMMIT');
      return id;
    });
  }
  const voucherOf = (settlementId: string, payout: { bankLineId: string } | null = null) =>
    admin(async (a) => {
      await a.query('BEGIN');
      const v = (
        await a.query<{ id: string }>(
          payout
            ? `INSERT INTO ludy_finance.journal_voucher (org_id, voucher_date, description, proposal_id, payout_settlement_id, payout_bank_line_id, legal_entity_id) VALUES ($1, '2026-11-10', 'Sàn trả tiền', $2, $3, $4, $5) RETURNING id`
            : `INSERT INTO ludy_finance.journal_voucher (org_id, voucher_date, description, proposal_id, settlement_id, legal_entity_id) VALUES ($1, '2026-11-10', 'Ghi sổ kỳ đối soát', $2, $3, $4) RETURNING id`,
          payout ? [o.orgId, randomUUID(), settlementId, payout.bankLineId, defaultEntity] : [o.orgId, randomUUID(), settlementId, defaultEntity],
        )
      ).rows[0]?.id;
      const e = (
        await a.query<{ id: string }>(
          "INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, '2026-11-10', 'Sàn', 'finance.journal_voucher', $2, $3) RETURNING id",
          [o.orgId, v, defaultEntity],
        )
      ).rows[0]?.id;
      await a.query("INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, 1, '131', 10000, 0), ($1, $2, 2, '511', 0, 10000)", [o.orgId, e]);
      await a.query('COMMIT');
      return e as string;
    });
  const bankLineId = async (value: string) =>
    String(
      (
        await admin((c) =>
          c.query<{ id: string }>(`INSERT INTO ludy_finance.bank_line (org_id, bank_account, import_id, position, value_date, description, amount) VALUES ($1, '1121', $2, 1, $3, 'Sàn trả tiền', 9000) RETURNING id`, [o.orgId, randomUUID(), value]),
        )
      ).rows[0]?.id,
    );

  it('counts the marketplace settlements still to post and the payouts still to record by their period, and leaves out the ones that wait on a pending proposal or have their payout', async () => {
    const toPost = await settlement('shopee', '2026-06-01', '2026-06-15');
    const posted = await settlement('shopee', '2026-06-16', '2026-06-30');
    await voucherOf(posted);
    // Ends in May: not in June.
    await settlement('shopee', '2026-05-01', '2026-05-20');
    expect(count(await close('2026-06'), 'marketplace')).toBe(2);
    expect(count(await close('2026-05'), 'marketplace')).toBe(1);
    expect(toPost).not.toBe(posted);

    // A pending proposal to post one, and one to record a payout, hold them: those proposals are counted in the first item, not here.
    const proposedPost = await settlement('lazada', '2026-06-02', '2026-06-10');
    await proposal('finance.marketplace_settlement.record', 'finance.journal_voucher', { settlementId: proposedPost }, '2026-06-20T03:00:00Z');
    const proposedPayout = await settlement('lazada', '2026-06-11', '2026-06-12');
    await voucherOf(proposedPayout);
    await proposal('finance.marketplace_payout.record', 'finance.journal_voucher', { settlementId: proposedPayout }, '2026-06-20T03:00:00Z');
    expect(count(await close('2026-06'), 'marketplace')).toBe(2);
    expect(count(await close('2026-06'), 'proposals')).toBe(2);

    // A payout voucher settles its settlement and its bank line: neither is counted any more, in the marketplace item or the bank item.
    const paid = await settlement('tiktok_shop', '2026-06-13', '2026-06-14');
    await voucherOf(paid);
    expect(count(await close('2026-06'), 'marketplace')).toBe(3);
    const payoutLine = await bankLineId('2026-06-18');
    expect(count(await close('2026-06'), 'bank')).toBe(1);
    await voucherOf(paid, { bankLineId: payoutLine });
    expect(count(await close('2026-06'), 'marketplace')).toBe(2);
    expect(count(await close('2026-06'), 'bank')).toBe(0);
    // The branch has none of it.
    expect(count(await close('2026-06', o.owner, o.orgId, branch), 'marketplace')).toBe(0);
  });

  it('leaves out of the bank item a line that a pending voucher proposal names', async () => {
    const line = await bankLineId('2026-08-05');
    await bankLine('2026-08-20');
    expect(count(await close('2026-08'), 'bank')).toBe(2);
    await proposal('finance.voucher.record', 'finance.cash_voucher', { bankLineId: line, date: '2026-08-05' });
    expect(count(await close('2026-08'), 'bank')).toBe(1);
    // A decided proposal holds nothing.
    await admin((c) => c.query(`UPDATE ludy_kernel.proposal SET status = 'rejected' WHERE org_id = $1 AND payload->>'bankLineId' = $2`, [o.orgId, line]));
    expect(count(await close('2026-08'), 'bank')).toBe(2);
  });

  // A tax-portal list of the entity for a VAT period and direction, still being read (pending) or read (done, with one row per number: none of them is in the books).
  const portalList = (period: string, direction: 'purchase' | 'sale', numbers: string[], state: 'done' | 'pending' = 'done') =>
    admin(async (a) => {
      const fileId = randomUUID();
      const sha = randomUUID().replaceAll('-', '').repeat(2);
      await a.query(`INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source) VALUES ($1, $2, $3, $4, 'ds.xlsx', 'application/octet-stream', 10, 'upload')`, [o.orgId, fileId, sha, `org/${o.orgId}/${sha}`]);
      const id = String(
        (await a.query<{ id: string }>(`INSERT INTO ludy_finance.portal_invoice_list (org_id, period, file_id, filename, direction, legal_entity_id) VALUES ($1, $2, $3, 'ds.xlsx', $4, $5) RETURNING id`, [o.orgId, period, fileId, direction, defaultEntity])).rows[0]?.id,
      );
      // The invoices are dated on the 10th of the period's first month.
      const quarter = /^(\d{4})-Q(\d)$/.exec(period);
      const issued = quarter ? `${quarter[1]}-${String((Number(quarter[2]) - 1) * 3 + 1).padStart(2, '0')}-10` : `${period}-10`;
      if (state === 'done') {
        for (const [i, number] of numbers.entries()) {
          await a.query(
            `INSERT INTO ludy_finance.portal_invoice_row (org_id, list_id, row_no, seller_tax_code, seller_name, buyer_tax_code, template, series, number, issue_date, subtotal, vat_amount, total, status)
             VALUES ($1, $2, $3, '0101234564', 'Bên bán', $4, '1', 'C26TAA', $5, $6, 1000000, 100000, 1100000, 'original')`,
            [o.orgId, id, i + 1, direction === 'sale' ? '0301234567' : null, number, issued],
          );
        }
        await a.query(`UPDATE ludy_finance.portal_invoice_list SET status = 'done', row_count = $2 WHERE id = $1`, [id, numbers.length]);
      }
    });

  it('counts the tax-portal invoices that match no voucher once a list was read for the month, and not before', async () => {
    // A list that is still being read says nothing yet: the item does not apply.
    await portalList('2026-04', 'purchase', [], 'pending');
    expect(item(await close('2026-04'), 'invoices')).toBeUndefined();
    expect(item(await close('2026-05'), 'invoices')).toBeUndefined();
    await portalList('2026-05', 'purchase', ['101', '102']);
    // Two invoices of the portal's list that no voucher of the books matches.
    expect(item(await close('2026-05'), 'invoices')).toEqual({ key: 'invoices', count: 2, period: '2026-05' });
    expect(item(await close('2026-05', o.owner, o.orgId, branch), 'invoices')).toBeUndefined();
  });

  it('reads each direction from its own list: a quarterly filer\'s quarter list for purchases and the month\'s own list for sales, and opens the sales tab when only sales are unmatched', async () => {
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant SET vat_filing_period = 'quarter' WHERE org_id = $1`, [o.orgId]));
    // March ends the first quarter: a Q1 purchase list of two missing invoices, and a March sales list of one. Neither list is dropped for the other.
    await portalList('2026-Q1', 'purchase', ['201', '202']);
    await portalList('2026-03', 'sale', ['301']);
    // A March purchase list too: the quarter's list wins for purchases, so its invoices are not counted twice.
    await portalList('2026-03', 'purchase', ['401', '402', '403']);
    expect(item(await close('2026-03'), 'invoices')).toEqual({ key: 'invoices', count: 3, period: '2026-Q1' });
    // June: a read purchase list with nothing missing and a sales list of one: the count is the sales one, and the link says sales.
    await portalList('2026-Q2', 'purchase', []);
    await portalList('2026-06', 'sale', ['501']);
    expect(item(await close('2026-06'), 'invoices')).toEqual({ key: 'invoices', count: 1, period: '2026-06', direction: 'sale' });
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant SET vat_filing_period = NULL WHERE org_id = $1`, [o.orgId]));
  });

  type DeliveredLine = { deliveredAt?: string; sales: number; refund?: number; commission?: number; other?: number; tax?: number };

  // A settlement of one or more lines with delivery days, so its entry is known: sales, refund and net as given; a reversal of another settlement when `reversalOf` names it.
  async function insertDeliveredSettlement(platform: string, start: string, end: string, lines: readonly DeliveredLine[], reversalOf: string | null = null): Promise<string> {
    return admin(async (a) => {
      await a.query('BEGIN');
      const id = randomUUID();
      const reversalOrders = reversalOf
        ? (await a.query<{ order_id: string }>('SELECT order_id FROM ludy_finance.channel_settlement_line WHERE org_id = $1 AND settlement_id = $2 ORDER BY pg_catalog.length(line_key), line_key', [o.orgId, reversalOf])).rows.map((r) => r.order_id)
        : [];
      // A reversal mirrors its original line for line, marked as an adjustment; only its report net is the negative. A line's net is its sales less its deductions plus its other amount.
      const withNets = lines.map((line) => ({
        line,
        net: line.sales - (line.commission ?? 0) - (line.refund ?? 0) - (line.tax ?? 0) + (line.other ?? 0),
      }));
      const reportNet = withNets.reduce((sum, item) => sum + item.net, 0) * (reversalOf ? -1 : 1);
      await a.query('INSERT INTO ludy_finance.channel_settlement (org_id, id, legal_entity_id, platform, period_start, period_end, report_net, reversal_of) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [o.orgId, id, defaultEntity, platform, start, end, reportNet, reversalOf]);
      for (const [i, { line, net }] of withNets.entries()) {
        const lineKey = `L${i + 1}`;
        let order = reversalOrders[i];
        if (!order) {
          order = randomUUID();
          await a.query('INSERT INTO ludy_finance.channel_order (org_id, id, legal_entity_id, platform, order_no) VALUES ($1, $2, $3, $4, $5)', [o.orgId, order, defaultEntity, platform, `ST${randomUUID().slice(0, 12)}`]);
          await a.query("INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, quantity, stage, delivered_at) VALUES ($1, $2, 'L1', 1, 'completed', $3)", [o.orgId, order, line.deliveredAt ?? start]);
        }
        await a.query(
          'INSERT INTO ludy_finance.channel_settlement_line (org_id, id, legal_entity_id, settlement_id, order_id, line_key, sales, refund, commission, other, tax_withheld, net, adjustment) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)',
          [o.orgId, randomUUID(), defaultEntity, id, order, lineKey, line.sales, line.refund ?? 0, line.commission ?? 0, line.other ?? 0, line.tax ?? 0, net, reversalOf !== null],
        );
      }
      await a.query('COMMIT');
      return id;
    });
  }

  const deliveredSettlement = (platform: string, start: string, end: string, line: DeliveredLine, reversalOf: string | null = null) =>
    insertDeliveredSettlement(platform, start, end, [line], reversalOf);

  const insertReversalEntry = async (a: pg.Client, entryId: string) => {
    const rev = (
      await a.query<{ id: string }>(
        `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id)
         VALUES ($1, '2026-11-11', 'Dao', 'kernel.proposal', $2, $3, $4) RETURNING id`,
        [o.orgId, randomUUID(), entryId, defaultEntity],
      )
    ).rows[0]?.id as string;
    await a.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, 1, '131', 0, 10000), ($1, $2, 2, '511', 10000, 0)`, [o.orgId, rev]);
  };

  const postSettlementVoucher = async (settlementId: string, month: string | null, reverseAfter = false): Promise<string> =>
    admin(async (a) => {
      await a.query('BEGIN');
      const v = (
        await a.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_voucher (org_id, voucher_date, description, proposal_id, settlement_id, settlement_month, legal_entity_id)
           VALUES ($1, '2026-11-10', 'Ghi so ky doi soat', $2, $3, $4, $5) RETURNING id`,
          [o.orgId, randomUUID(), settlementId, month, defaultEntity],
        )
      ).rows[0]?.id as string;
      const e = (
        await a.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, '2026-11-10', 'Sàn', 'finance.journal_voucher', $2, $3) RETURNING id`,
          [o.orgId, v, defaultEntity],
        )
      ).rows[0]?.id as string;
      await a.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, 1, '131', 10000, 0), ($1, $2, 2, '511', 0, 10000)`, [o.orgId, e]);
      if (reverseAfter) await insertReversalEntry(a, e);
      await a.query('COMMIT');
      return e;
    });

  const reverseSettlementEntry = (entryId: string) =>
    admin(async (a) => {
      await a.query('BEGIN');
      await insertReversalEntry(a, entryId);
      await a.query('COMMIT');
    });

  it('does not count a settlement that posts nothing, a payout the payout command would refuse, or a settlement that was reversed', async () => {
    await admin((c) => c.query(`INSERT INTO ludy_finance.marketplace_vat_rate (org_id, legal_entity_id, effective_from, method) VALUES ($1, $2, '2000-01-01', 'none') ON CONFLICT DO NOTHING`, [o.orgId, defaultEntity]));
    // A settlement whose sales equal its refund (and no other amount) nets to nothing: there is no entry to post, so there is nothing to ask for.
    await deliveredSettlement('shopee', '2026-09-01', '2026-09-10', { sales: 10000, refund: 10000 });
    expect(count(await close('2026-09'), 'marketplace')).toBe(0);
    // One with money in it is still to post.
    const real = await deliveredSettlement('shopee', '2026-09-11', '2026-09-20', { sales: 10000, commission: 1000 });
    expect(count(await close('2026-09'), 'marketplace')).toBe(1);
    // Posted, its payout is still to record; posted with nothing received (net 0) or nothing to clear (sales equal to the refund) it is not, as the payout command refuses both.
    await voucherOf(real);
    expect(count(await close('2026-09'), 'marketplace')).toBe(1);
    const noCash = await deliveredSettlement('lazada', '2026-09-21', '2026-09-25', { sales: 10000, commission: 10000 });
    await voucherOf(noCash);
    const noReceivable = await deliveredSettlement('lazada', '2026-09-26', '2026-09-30', { sales: 5000, refund: 5000, other: 4000 });
    await voucherOf(noReceivable);
    expect(count(await close('2026-09'), 'marketplace')).toBe(1);
    // A settlement and its reversal both drop out of the count.
    const wrong = await deliveredSettlement('tiktok_shop', '2026-09-05', '2026-09-06', { sales: 10000, commission: 1000 });
    expect(count(await close('2026-09'), 'marketplace')).toBe(2);
    await deliveredSettlement('tiktok_shop', '2026-09-05', '2026-09-06', { sales: 10000, commission: 1000 }, wrong);
    expect(count(await close('2026-09'), 'marketplace')).toBe(1);
  });

  it('compares a pending proposal\'s settlement id without case, and leaves out a payout the worklist would not offer for a fraction of a dong of tax withheld', async () => {
    const real = await deliveredSettlement('shopee', '2026-07-01', '2026-07-05', { sales: 10000, commission: 1000 });
    await voucherOf(real);
    expect(count(await close('2026-07'), 'marketplace')).toBe(1);
    // A payload that keeps the id in capitals still holds the payout (the worklist's pendingOf lowers both sides).
    await proposal('finance.marketplace_payout.record', 'finance.journal_voucher', { settlementId: real.toUpperCase() }, '2026-07-20T03:00:00Z');
    expect(count(await close('2026-07'), 'marketplace')).toBe(0);
    // A seller that is no household must classify the tax withheld in whole dong: a fraction of a dong makes the worklist leave the settlement out, so it is not counted here either.
    const fraction = await deliveredSettlement('shopee', '2026-07-06', '2026-07-10', { sales: 10000, tax: 100.5 });
    await voucherOf(fraction);
    expect(count(await close('2026-07'), 'marketplace')).toBe(0);
    // Whole dong of tax withheld is something a person classifies: it is counted.
    const whole = await deliveredSettlement('lazada', '2026-07-11', '2026-07-15', { sales: 10000, tax: 100 });
    await voucherOf(whole);
    expect(count(await close('2026-07'), 'marketplace')).toBe(1);
  });

  it('counts a reversed settlement back as to-post and a re-posted settlement as awaiting payout (#3106)', async () => {
    // Unpayable (net 0) settlement leaves awaiting-payout at 0 so close count isolates to-post: 1 unposted -> 0 posted -> 1 reversed -> 0 re-posted.
    const noCash = await deliveredSettlement('shopee', '2026-04-01', '2026-04-10', { sales: 10000, commission: 10000 });
    expect(count(await close('2026-04'), 'marketplace')).toBe(1);
    await postSettlementVoucher(noCash, '2026-04-01', true);
    expect(count(await close('2026-04'), 'marketplace')).toBe(1);
    await postSettlementVoucher(noCash, '2026-04-01', false);
    expect(count(await close('2026-04'), 'marketplace')).toBe(0);

    // Payable settlement moves from to-post (1 on reverse) to awaiting-payout (1 on re-post, clearing to 0 once payout is recorded).
    const payable = await deliveredSettlement('lazada', '2026-04-11', '2026-04-20', { sales: 10000, commission: 1000 });
    await postSettlementVoucher(payable, '2026-04-01', true);
    expect(count(await close('2026-04'), 'marketplace')).toBe(1);
    await postSettlementVoucher(payable, '2026-04-01', false);
    expect(count(await close('2026-04'), 'marketplace')).toBe(1);
    const line = await bankLineId('2026-04-25');
    await voucherOf(payable, { bankLineId: line });
    expect(count(await close('2026-04'), 'marketplace')).toBe(0);
  });

  it('counts a settlement whose reversed monthly voucher is replaced by a live whole-settlement voucher as awaiting payout, while excluding genuinely half-reversed multi-month settlements (#5647)', async () => {
    // (a) A payable settlement whose reversed monthly voucher ('2026-04-01') is replaced by a live whole-settlement voucher (NULL) stands posted and awaits payout.
    expect(count(await close('2026-04'), 'marketplace')).toBe(0);
    const wholeReplaced = await deliveredSettlement('tiktok_shop', '2026-04-05', '2026-04-15', { sales: 10000, commission: 1000 });
    await postSettlementVoucher(wholeReplaced, '2026-04-01', true);
    expect(count(await close('2026-04'), 'marketplace')).toBe(1);
    await postSettlementVoucher(wholeReplaced, null, false);
    expect(count(await close('2026-04'), 'marketplace')).toBe(1);
    const paidWholeLine = await bankLineId('2026-04-26');
    await voucherOf(wholeReplaced, { bankLineId: paidWholeLine });
    expect(count(await close('2026-04'), 'marketplace')).toBe(0);

    // (b) A genuinely half-reversed multi-month settlement (one month reversed with no live replacement while another month still stands) is excluded from awaiting payout and from to-post while the live month remains.
    expect(count(await close('2026-12'), 'marketplace')).toBe(0);
    const halfReversed = await insertDeliveredSettlement('lazada', '2026-11-20', '2026-12-10', [
      { deliveredAt: '2026-11-25', sales: 10000, commission: 1000 },
      { deliveredAt: '2026-12-05', sales: 20000, commission: 2000 },
    ]);
    expect(count(await close('2026-12'), 'marketplace')).toBe(1);
    const novEntry = await postSettlementVoucher(halfReversed, '2026-11-01', false);
    const decEntry = await postSettlementVoucher(halfReversed, '2026-12-01', false);
    expect(count(await close('2026-12'), 'marketplace')).toBe(1);

    // Reverse only November: December still stands, so openMarketplace counts neither to-post nor awaiting payout.
    await reverseSettlementEntry(novEntry);
    expect(count(await close('2026-12'), 'marketplace')).toBe(0);

    // Replacing the reversed November voucher restores awaiting payout; reversing all remaining live vouchers moves it back to to-post, and replacing multiple reversed months with one live whole-settlement voucher restores awaiting payout until paid.
    const novReplacement = await postSettlementVoucher(halfReversed, '2026-11-01', false);
    expect(count(await close('2026-12'), 'marketplace')).toBe(1);

    await reverseSettlementEntry(novReplacement);
    await reverseSettlementEntry(decEntry);
    expect(count(await close('2026-12'), 'marketplace')).toBe(1);

    await postSettlementVoucher(halfReversed, null, false);
    expect(count(await close('2026-12'), 'marketplace')).toBe(1);

    const paidMultiLine = await bankLineId('2026-12-15');
    await voucherOf(halfReversed, { bankLineId: paidMultiLine });
    expect(count(await close('2026-12'), 'marketplace')).toBe(0);
  });

  it('excludes a bank line named in uppercase by a pending payout proposal, and reopens a line whose payout voucher was reversed', async () => {
    const proposedLine = await bankLineId('2026-01-10');
    const paidLine = await bankLineId('2026-01-15');
    expect(count(await close('2026-01'), 'bank')).toBe(2);

    await proposal('finance.marketplace_payout.record', 'finance.journal_voucher', { bankLineId: proposedLine.toUpperCase() }, '2026-01-20T03:00:00Z');
    expect(count(await close('2026-01'), 'bank')).toBe(1);

    await admin((c) => c.query(`UPDATE ludy_kernel.proposal SET status = 'rejected' WHERE org_id = $1 AND pg_catalog.lower(payload->>'bankLineId') = $2`, [o.orgId, proposedLine.toLowerCase()]));
    expect(count(await close('2026-01'), 'bank')).toBe(2);

    const payoutEntry = await voucherOf(randomUUID(), { bankLineId: paidLine });
    expect(count(await close('2026-01'), 'bank')).toBe(1);

    const revProposal = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.journal.reverse', input: { entryId: payoutEntry, entryDate: '2026-11-11', reason: 'Đảo khoản sàn trả' } },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: revProposal.proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('kernel.proposal.approve', { id: revProposal.proposalId, revision: detail.revision }, { actor: asMfa(o.owner), orgId: o.orgId });
    expect(count(await close('2026-01'), 'bank')).toBe(2);
  });

  // #6643: the depreciation and prepaid-cost allocation of the month, a yes or no item placed before the period lock. It reads the register and the depreciation lines (the rule of the depreciation
  // voucher and of the year-end item), and it is the last test of this file so the assets it adds touch no other test's items.
  it('asks for the month\'s depreciation while an asset has an amount for it and no depreciation line, and leaves the item out when the entity has no asset by the month (#6643)', async () => {
    const asset = async (kind: 'fixed_asset' | 'prepaid_cost', start: string, months: number, entity: string, ended: string | null = null) => {
      const id = randomUUID();
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_finance.fixed_asset (org_id, id, kind, name, cost, asset_account, accumulated_account, expense_account, start_month, months, legal_entity_id, ended_month, end_reason, ended_by)
           VALUES ($1, $2, $3, 'Tài sản thử', 1200000, $4, $5, '6422', $6, $7, $8, $9, $10, $11)`,
          [o.orgId, id, kind, kind === 'fixed_asset' ? '211' : '242', kind === 'fixed_asset' ? '214' : null, start, months, entity, ended, ended ? 'Thanh lý' : null, ended ? o.owner : null],
        ),
      );
      return id;
    };
    const post = (assetId: string, month: string, entity = defaultEntity) =>
      admin((c) => c.query('INSERT INTO ludy_finance.depreciation_line (org_id, asset_id, month, amount, entry_id, legal_entity_id) VALUES ($1, $2, $3, 100000, $4, $5)', [o.orgId, assetId, month, randomUUID(), entity]));
    const state = async (month: string, entity?: string) => item(await close(month, o.owner, o.orgId, entity), 'depreciation');

    // No fixed asset or prepaid cost: the item does not apply, so it is not there.
    expect(await state('2025-06')).toBeUndefined();

    const fixed = await asset('fixed_asset', '2025-03-01', 12, defaultEntity);
    // A month before the first one an asset starts in has nothing to depreciate and no asset by then: not there. The first month is open, and a month that is not over is not asked about yet.
    expect(await state('2025-02')).toBeUndefined();
    expect(await state('2025-03')).toEqual({ key: 'depreciation', count: 1, period: null });
    expect(await state('2099-01')).toBeUndefined();
    // The branch keeps no asset: the register is the entity's own.
    expect(await state('2025-03', branch)).toBeUndefined();

    // Posted: done (count 0), and the next month is open.
    await post(fixed, '2025-03-01');
    expect(await state('2025-03')).toEqual({ key: 'depreciation', count: 0, period: null });
    expect(await state('2025-04')).toEqual({ key: 'depreciation', count: 1, period: null });

    // A prepaid cost counts too: one asset posted and another not is still open, and it is done once both are.
    const prepaid = await asset('prepaid_cost', '2025-03-01', 6, defaultEntity);
    expect(await state('2025-03')).toEqual({ key: 'depreciation', count: 1, period: null });
    await post(prepaid, '2025-03-01');
    expect(await state('2025-03')).toEqual({ key: 'depreciation', count: 0, period: null });

    // After its schedule an asset has no amount: the item is there (the entity has assets) and done, never held open by it.
    expect(await state('2026-06')).toEqual({ key: 'depreciation', count: 0, period: null });

    // An asset stopped early: the month it was stopped in still counts, a later month does not.
    const stopped = await asset('fixed_asset', '2025-01-01', 12, branch, '2025-02-01');
    expect(await state('2025-02', branch)).toEqual({ key: 'depreciation', count: 1, period: null });
    expect(await state('2025-05', branch)).toEqual({ key: 'depreciation', count: 0, period: null });
    await post(stopped, '2025-02-01', branch);
    expect(await state('2025-02', branch)).toEqual({ key: 'depreciation', count: 0, period: null });

    // It sits right before the lock in the fixed order, and a viewer and an owner read the same checklist.
    const view = await close('2025-03');
    const keys = view.items.map((i) => i.key);
    expect(keys.indexOf('depreciation')).toBe(keys.indexOf('lock') - 1);
    expect(item(await close('2025-03', o.viewer), 'depreciation')).toEqual({ key: 'depreciation', count: 0, period: null });
    // Another org sees nothing of these assets.
    expect(item(await close('2025-03', other.owner, other.orgId), 'depreciation')).toBeUndefined();
  });

  it('counts distinct persons with an open staff advance (141) through the month end, folds duplicates, excludes reversals, unnamed lines and credit balances, and isolates entities and orgs (#6925)', async () => {
    const addParty = async (name: string, duplicateOf: string | null = null, orgId = o.orgId) => {
      const id = randomUUID();
      await admin((c) => c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name, duplicate_of) VALUES ($1, $2, 'person', $3, $4)`, [orgId, id, name, duplicateOf]));
      return id;
    };
    const post141 = async (
      date: string,
      account: string,
      debit: string,
      credit: string,
      partyId: string | null,
      entity = defaultEntity,
      reversesEntryId: string | null = null,
    ) => {
      const entryId = randomUUID();
      await admin(async (c) => {
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id, reverses_entry_id)
           VALUES ($1, $2, $3, 'Tạm ứng', 'finance.journal_voucher', $4, $5, $6)`,
          [o.orgId, entryId, date, randomUUID(), entity, reversesEntryId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, $3, $4, $5, $6, $7), ($1, $2, 2, '1121', $5, $4, NULL, $7)`,
          [o.orgId, entryId, account, debit, credit, partyId, entity],
        );
        await c.query('COMMIT');
      });
      return entryId;
    };

    // Use unlocked months after the earlier test's 2026-10 period lock.
    // Before any 141 entry: advances row is omitted (not shown as 0).
    expect(item(await close('2026-12'), 'advances')).toBeUndefined();

    // Person A: open advance on 141 in December, plus a duplicate party row folded into Person A (counts as 1 person).
    const personA = await addParty('Nhân viên A');
    const personADup = await addParty('Nhân viên A (trùng)', personA);
    await post141('2026-12-05', '141', '1000000', '0', personA);
    await post141('2026-12-10', '141', '500000', '0', personADup);

    // Person B: advance in December, fully reversed in December -> nets to 0, not counted.
    const personB = await addParty('Nhân viên B');
    const bEntry = await post141('2026-12-08', '141', '800000', '0', personB);
    await post141('2026-12-09', '141', '0', '800000', personB, defaultEntity, bEntry);

    // Person C: advance in December, settled in January -> open at December end, closed at January end.
    const personC = await addParty('Nhân viên C');
    await post141('2026-12-20', '141', '600000', '0', personC);
    await post141('2027-01-05', '141', '0', '600000', personC);

    // Person D: over-settled (credit balance) in December -> not counted.
    const personD = await addParty('Nhân viên D');
    await post141('2026-12-12', '141', '0', '300000', personD);

    // Unnamed 141 line (party_id IS NULL) -> not counted.
    await post141('2026-12-15', '141', '400000', '0', null);

    // Branch entity has its own separate person E.
    const personE = await addParty('Nhân viên Chi nhánh');
    await post141('2026-12-18', '141', '900000', '0', personE, branch);

    // December: Person A and Person C are open on defaultEntity (2 persons); branch has Person E (1 person); other org sees none.
    expect(item(await close('2026-12'), 'advances')).toEqual({ key: 'advances', count: 2, period: null });
    expect(item(await close('2026-12', o.viewer), 'advances')).toEqual({ key: 'advances', count: 2, period: null });
    expect(item(await close('2026-12', o.owner, o.orgId, branch), 'advances')).toEqual({ key: 'advances', count: 1, period: null });
    expect(item(await close('2026-12', other.owner, other.orgId), 'advances')).toBeUndefined();

    // November (before any advance): omitted.
    expect(item(await close('2026-11'), 'advances')).toBeUndefined();

    // January (Person C settled): only Person A remains open (1 person).
    expect(item(await close('2027-01'), 'advances')).toEqual({ key: 'advances', count: 1, period: null });
  });
});
