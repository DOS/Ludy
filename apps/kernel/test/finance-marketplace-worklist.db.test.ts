// SPDX-License-Identifier: AGPL-3.0-only
// What the Sàn screen lets a person act on (#2516 slice F, plan stock-and-marketplaces.md section 8.4) on a real PostgreSQL 17: the read `finance.marketplace.worklist` and the new fact
// `payoutsToMatch` of `finance.marketplace.facts`:
// - the gate: `postingConfirmed` is false while the account map is `commentary` (the shipped read) and true where it is confirmed;
// - the settlements to post: stored settlements that stand and are not posted, with the net their entry would post; a posted one leaves the list;
// - the payouts to match: a posted settlement with no payout voucher, with the bank lines it may be (the entity's, money in, equal to the net, not before the period, free), and gone once its payout
//   is posted; a settlement with a deduction nobody can classify is not offered, one with money to classify is offered with those lines (#4303 S4);
// - the invoices to clear: a platform's posted fee invoice while fees wait on 1388, with what a clearing would take; gone once cleared, and another supplier's or a reversed invoice is not offered;
// - the facts count the posted settlements without a payout, and no more once the payout is posted.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; the run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Database } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { MARKETPLACE_POSTING_MAPS, createMarketplaceFeeClearingCommands, createMarketplacePayoutCommands, createMarketplaceSettlementCommands, createMarketplaceWorklist, financeCommands, financeQueries, type MarketplacePostingMap } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// A copy of the shipped map with every row confirmed, for the runtime that posts.
const confirmedMaps = (feeCode = '331'): Record<string, MarketplacePostingMap> => {
  const base = MARKETPLACE_POSTING_MAPS.tt133 as MarketplacePostingMap;
  const c = <T extends { status: string }>(r: T): T => ({ ...r, status: 'confirmed' });
  return { tt133: { ...base, status: 'confirmed', receivable: c(base.receivable), revenue: c(base.revenue), salesReturn: c(base.salesReturn), cash: c(base.cash), feePayable: c({ ...base.feePayable, code: feeCode }), feeAwaitingInvoice: c(base.feeAwaitingInvoice), taxWithheld: c(base.taxWithheld), vatPayable: c(base.vatPayable), pitPayable: c(base.pitPayable), pitOwnerEquity: c(base.pitOwnerEquity), feeExpense: c(base.feeExpense), accruedExpense: c(base.accruedExpense), outputVat: c(base.outputVat) } };
};
const notMarketplace = (name: string) => !name.startsWith('finance.marketplace_settlement.') && !name.startsWith('finance.marketplace_payout.') && !name.startsWith('finance.marketplace_fee_clearing.');

interface SeedLine {
  // The day the line's order was delivered; the first day of the period when absent, no order line (no delivery day) when null.
  delivered?: string | null;
  sales: string;
  discount?: string;
  refund?: string;
  commission?: string;
  service?: string;
  payment?: string;
  shipping?: string;
  tax?: string;
  other?: string;
}
const netOf = (l: SeedLine) => Number(l.sales) - Number(l.discount ?? 0) - Number(l.refund ?? 0) - Number(l.commission ?? 0) - Number(l.service ?? 0) - Number(l.payment ?? 0) - Number(l.shipping ?? 0) - Number(l.tax ?? 0) + Number(l.other ?? 0);

suite("the Sàn screen's work list on PostgreSQL (#2516)", () => {
  const dbName = `ludy_test_mkt_work_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let rt: Runtime;
  let rtShipped: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => withAdmin(async (c) => (await c.query<T>(sql, params)).rows);

  // An org with an owner, an admin (who asks) and a member.
  async function org(regime: 'tt133' | 'tt99' = 'tt133', household = true) {
    const tag = randomUUID().slice(0, 8);
    const person = (name: string) => upsertIdentity(createDb(pool), { issuer: 'mktrecord', subject: `${name}-${tag}`, email: `${name}-${tag}@mkt.test`, name: null });
    const owner = await person('owner');
    const admin = await person('admin');
    const member = await person('member');
    const { orgId } = await createOrg(rt, asUser(owner), `Đối soát sàn ${tag}`);
    await withAdmin((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`, [orgId, admin, member]));
    if (regime === 'tt99') {
      await withAdmin((c) =>
        c.query(`INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) SELECT $1, id, 'tt99', '2026.1', '2026-01-01' FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`, [orgId]),
      );
    }
    const entity = (await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))[0]?.id as string;
    // Method `none` from the start: these tests are about posting, not about VAT, so a sale posts VAT-inclusive revenue as before (#4303 S3b; the VAT split has its own test).
    await withAdmin((c) => c.query("INSERT INTO ludy_finance.marketplace_vat_rate (org_id, legal_entity_id, effective_from, method) VALUES ($1, $2, '2000-01-01', 'none')", [orgId, entity]));
    // A household seller of one line of business with its rates confirmed for the test: the withheld tax is split into VAT and PIT at the settlement's posting (slice C2) and the payout debits it.
    if (household) {
      await withAdmin(async (c) => {
        await c.query("UPDATE ludy_kernel.legal_entity SET kind = 'household' WHERE org_id = $1 AND id = $2", [orgId, entity]);
        await c.query("INSERT INTO ludy_finance.household_profile (org_id, legal_entity_id, effective_from, tax_group, pit_method, trades) VALUES ($1, $2, '2026-01-01', 2, 'percentage', ARRAY['goods']::text[])", [orgId, entity]);
        await c.query("UPDATE ludy_finance.household_trade_rate SET status = 'confirmed' WHERE trade = 'goods'");
      });
    }
    return { orgId, owner, admin, member, entity };
  }
  type Org = Awaited<ReturnType<typeof org>>;

  // A settlement as an importer leaves it: the row and one line per order, every amount a decimal string.
  async function seed(o: Org, platform: string, start: string, end: string, lines: SeedLine[], legalEntityId = o.entity): Promise<string> {
    const id = randomUUID();
    await withAdmin(async (c) => {
      const net = lines.reduce((n, l) => n + netOf(l), 0);
      await c.query('BEGIN');
      await c.query('INSERT INTO ludy_finance.channel_settlement (org_id, id, legal_entity_id, platform, period_start, period_end, report_net) VALUES ($1, $2, $3, $4, $5, $6, $7)', [o.orgId, id, legalEntityId, platform, start, end, net]);
      for (const [i, l] of lines.entries()) {
        const orderId = randomUUID();
        await c.query('INSERT INTO ludy_finance.channel_order (org_id, id, legal_entity_id, platform, order_no) VALUES ($1, $2, $3, $4, $5)', [o.orgId, orderId, legalEntityId, platform, `MK${randomUUID().slice(0, 12)}`]);
        if (l.delivered !== null) await c.query("INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, quantity, stage, delivered_at) VALUES ($1, $2, 'L1', 1, 'completed', $3)", [o.orgId, orderId, l.delivered ?? start]);
        await c.query(
          'INSERT INTO ludy_finance.channel_settlement_line (org_id, id, legal_entity_id, settlement_id, order_id, line_key, sales, seller_discount, commission, service_fee, payment_fee, shipping, tax_withheld, refund, other, net) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)',
          [o.orgId, randomUUID(), legalEntityId, id, orderId, `K${i}`, l.sales, l.discount ?? '0', l.commission ?? '0', l.service ?? '0', l.payment ?? '0', l.shipping ?? '0', l.tax ?? '0', l.refund ?? '0', l.other ?? '0', netOf(l)],
        );
      }
      await c.query('COMMIT');
    });
    return id;
  }
  // A bank line of the entity's bank account (1121), money in unless the amount is negative.
  async function bankLine(o: Org, date: string, amount: string | number, account = '1121'): Promise<string> {
    const [line] = await rows<{ id: string }>(
      `INSERT INTO ludy_finance.bank_line (org_id, bank_account, import_id, position, value_date, description, amount, bank_ref) VALUES ($1, $2, $3, 1, $4, 'Shopee thanh toan', $5, $6) RETURNING id`,
      [o.orgId, account, randomUUID(), date, String(amount), `FT${randomUUID().slice(0, 8)}`],
    );
    return line?.id as string;
  }

  const askSettlement = (o: Org, settlementId: string, user = o.admin, runtime = rt) =>
    runtime.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.marketplace_settlement.record', input: { settlementId } }, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  const ask = (o: Org, settlementId: string, bankLineId: string, user = o.admin, runtime = rt, adjustments?: { kind: 'withheld_in_error'; lineId: string; amount: string }[]) =>
    runtime.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.marketplace_payout.record', input: { settlementId, bankLineId, ...(adjustments ? { adjustments } : {}) } }, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  async function approve(o: Org, proposalId: string, user = o.owner, runtime = rt) {
    const detail = await runtime.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(user), orgId: o.orgId });
    return runtime.execute<{ voucherId: string; journalEntryId: string; code: string }>('kernel.proposal.approve', { id: proposalId, revision: detail.revision }, { actor: asMfa(user), orgId: o.orgId });
  }
  // The settlement posted (Dr 131 / Cr 5111), the state a payout needs.
  const post = async (o: Org, settlementId: string) => approve(o, (await askSettlement(o, settlementId)).proposalId);
  const partyOf = async (o: Org, platform: string) => (await rows<{ party_id: string }>('SELECT party_id FROM ludy_finance.marketplace_party WHERE org_id = $1 AND legal_entity_id = $2 AND platform = $3', [o.orgId, o.entity, platform]))[0]?.party_id;

  // Two orders: sales 100 000 + 250 000, seller discounts 5 000 + 10 000 (the settlement posts Dr 131 335 000); fees 10 000 + 18 000, withheld tax 3 000: money received 85 000 + 219 000 = 304 000.
  const PAID: SeedLine[] = [
    { sales: '100000', discount: '5000', commission: '6000', service: '2000', payment: '1000', shipping: '1000' },
    { sales: '250000', discount: '10000', commission: '12000', service: '3000', payment: '2000', shipping: '1000', tax: '3000' },
  ];
  const RECEIVED = '304000';
  // The org with the settlement posted and a bank line for its transfer, the usual start.
  async function posted(platform = 'shopee', lines: SeedLine[] = PAID, received: string | number = RECEIVED) {
    const o = await org();
    const settlement = await seed(o, platform, '2026-10-01', '2026-10-15', lines);
    await post(o, settlement);
    const line = await bankLine(o, '2026-10-20', received);
    return { o, settlement, line };
  }

  const askFee = (o: Org, purchaseDocumentId: string, user = o.admin, runtime = rt) =>
    runtime.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.marketplace_fee_clearing.record', input: { purchaseDocumentId } }, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  // The platform's fee invoice as the purchase path leaves it: the document and its standing entry, Dr expense and Dr 1331, Cr 331 naming the party (one transaction, the deferred checks run at commit).
  async function invoice(o: Org, partyId: string, over: { total?: number; vat?: number; date?: string; direction?: string; currency?: string; credit?: string } = {}): Promise<string> {
    const total = over.total ?? 30800;
    const vat = over.vat ?? 2800;
    const docId = randomUUID();
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      const foreign = (over.currency ?? 'VND') !== 'VND';
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, direction, currency, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total)
         VALUES ($1, $2, $3, '1C26TPF', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [o.orgId, docId, partyId, randomUUID().slice(0, 8), over.date ?? '2026-10-25', total - vat, vat, total, over.direction ?? 'purchase', over.currency ?? 'VND', foreign ? 25000 : null, foreign ? 'entered' : null, foreign ? 1 : null, foreign ? 0 : null, foreign ? 1 : null],
      );
      {
        const entryId = randomUUID();
        await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id) VALUES ($1, $2, $3, 'Phí sàn', 'finance.purchase_document', $4)`, [o.orgId, entryId, over.date ?? '2026-10-25', docId]);
        await c.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id) VALUES ($1, $2, 1, '6422', $3, 0, NULL)`, [o.orgId, entryId, total - vat]);
        if (vat > 0) await c.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id) VALUES ($1, $2, 2, '1331', $3, 0, NULL)`, [o.orgId, entryId, vat]);
        await c.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id) VALUES ($1, $2, 3, $3, 0, $4, $5)`, [o.orgId, entryId, over.credit ?? '331', total, partyId]);
      }
      await c.query('SET CONSTRAINTS ALL IMMEDIATE');
      await c.query('COMMIT');
    });
    return docId;
  }
  // The org with the settlement posted and its payout posted too: the platform's fees (28 000) wait on 1388.
  async function paid() {
    const base = await posted();
    await approve(base.o, (await ask(base.o, base.settlement, base.line)).proposalId);
    return { ...base, party: (await partyOf(base.o, 'shopee')) as string };
  }
  const worklist = (o: Org, runtime = rt, legalEntityId?: string) =>
    runtime.query<{
      postingConfirmed: boolean;
      salesPostingConfirmed: boolean;
      settlements: { id: string; platform: string; platformName: string; periodFrom: string; periodTo: string; months: string[]; net: string; waitingLines: number; waitingVatMonths: string[]; spansBooksSwitch?: boolean; proposalId: string | null }[];
      payouts: { settlementId: string; received: string; proposalId: string | null; candidates: { id: string; date: string; amount: string; reference: string | null }[]; adjustable: { lineId: string; source: string; amount: string; suggestedCostAmount?: string }[] }[];
      invoices: { documentId: string; clearable: string; invoice: string; proposalId: string | null }[];
      halfReversed: { settlementId: string; standingMonths: number; reversedMonths: number }[];
      accruals: { legalEntityId: string; platform: string; month: string; date: string; amount: string; expenseAccount: string; accruedAccount: string; description: string; proposalId: string | null }[];
    }>('finance.marketplace.worklist', legalEntityId === undefined ? {} : { legalEntityId }, { actor: asUser(o.owner), orgId: o.orgId });
  const facts = (o: Org) => rt.query<{ settlementsToPost: number; payoutsToMatch: number }>('finance.marketplace.facts', {}, { actor: asUser(o.owner), orgId: o.orgId });

  beforeAll(async () => {
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`CREATE DATABASE ${dbName}`);
    await rootDb.end();
    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    pool = createPool({ connectionString: url.toString(), max: 6 });
    const base = { queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] };
    // The runtime that posts reads the worklist over a confirmed map; the shipped one reads it over the shipped (commentary) map.
    const confirmedBase = { queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries.filter((q) => q.name !== 'finance.marketplace.worklist'), createMarketplaceWorklist({ maps: confirmedMaps(), feeClearing: true })] };
    // The runtime that posts registers both marketplace command sets over a confirmed map; the other, the shipped sets.
    rt = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands.filter((c) => notMarketplace(c.name)), ...createMarketplaceSettlementCommands({ maps: confirmedMaps() }).commands, ...createMarketplacePayoutCommands({ maps: confirmedMaps('1388') }).commands, ...createMarketplaceFeeClearingCommands({ maps: confirmedMaps(), retired: false }).commands],
      ...confirmedBase,
    });
    rtShipped = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], ...base });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootDb.end();
  });

  it('says whether posting is open: closed on the shipped map, open on a confirmed one', async () => {
    const o = await org();
    expect((await worklist(o, rtShipped)).postingConfirmed).toBe(false);
    expect((await worklist(o)).postingConfirmed).toBe(true);
    // The sales path alone (#4303 S3b): open on the shipped map, where the payout and fee accrual rows are still commentary, so the settlement rows are not held by them.
    expect((await worklist(o, rtShipped)).salesPostingConfirmed).toBe(true);
    expect((await worklist(o)).salesPostingConfirmed).toBe(true);
    // A chart whose map is not in the injected set (TT99; the shipped TT99 map is commentary, #3711 slice 4) is closed too, and an entity the caller does not name is not looked at.
    const tt99 = await org('tt99');
    expect((await worklist(tt99)).postingConfirmed).toBe(false);
    expect((await worklist(tt99)).salesPostingConfirmed).toBe(false);
    expect((await worklist(o, rt, o.entity)).postingConfirmed).toBe(true);
    expect((await worklist(o, rt, o.entity)).salesPostingConfirmed).toBe(true);
    // Closed on the shipped map though its sales path is applied (#4303 S3b): the payout and fee accrual rows are still commentary, and the gate reads all three.
    expect(MARKETPLACE_POSTING_MAPS.tt133?.cash.status).toBe('commentary');
  });

  it('lists the settlements to post with the net their entry would post, and drops one once it is posted', async () => {
    const o = await org();
    const a = await seed(o, 'shopee', '2026-10-01', '2026-10-15', PAID);
    const b = await seed(o, 'tiktok_shop', '2026-10-01', '2026-10-15', [{ sales: '90000', discount: '10000', refund: '5000' }]);
    const list = await worklist(o);
    expect(list.settlements.map((s) => [s.id, s.platformName, s.periodFrom, s.periodTo, s.net]).sort()).toEqual(
      [[a, 'Shopee', '2026-10-01', '2026-10-15', '335000'], [b, 'TikTok Shop', '2026-10-01', '2026-10-15', '75000']].sort(),
    );
    expect((await facts(o)).settlementsToPost).toBe(2);
    // A pending proposal for a settlement is carried on its row, so the screen links to it; the other has none.
    expect(list.settlements.every((s) => s.proposalId === null)).toBe(true);
    const asked = await askSettlement(o, b);
    expect((await worklist(o)).settlements.find((s) => s.id === b)?.proposalId).toBe(asked.proposalId);
    expect((await worklist(o)).settlements.find((s) => s.id === a)?.proposalId).toBeNull();
    await post(o, a);
    expect((await worklist(o)).settlements.map((s) => s.id)).toEqual([b]);
    // A zero net posts nothing and is not offered.
    await seed(o, 'lazada', '2026-10-01', '2026-10-15', [{ sales: '5000', discount: '5000' }]);
    expect((await worklist(o)).settlements.map((s) => s.id)).toEqual([b]);
    // Another org sees none of it.
    expect((await worklist(await org())).settlements).toEqual([]);
  });

  it('lists a settlement once with its months of delivery, and one that waits for a delivery day with nothing to ask for', async () => {
    const o = await org();
    const two = await seed(o, 'shopee', '2026-10-01', '2026-10-15', [{ sales: '100000', delivered: '2026-09-28' }, { sales: '200000', delivered: '2026-10-02' }]);
    const waits = await seed(o, 'tiktok_shop', '2026-10-01', '2026-10-15', [{ sales: '90000' }, { sales: '10000', delivered: null }, { sales: '5000', delivered: null }]);
    const list = await worklist(o);
    expect(list.settlements.map((s) => [s.id === two ? 'two' : s.id === waits ? 'waits' : 'other', s.months, s.net, s.waitingLines]).sort()).toEqual(
      [['two', ['2026-09', '2026-10'], '300000', 0], ['waits', [], '0', 2]].sort(),
    );
    expect((await facts(o)).settlementsToPost).toBe(2);
    // A pending proposal is carried on the row; a settlement that waits has none to carry.
    const asked = await askSettlement(o, two);
    expect((await worklist(o)).settlements.find((s) => s.id === two)?.proposalId).toBe(asked.proposalId);
    await expect(askSettlement(o, waits)).rejects.toMatchObject({ code: 'MARKETPLACE_SETTLEMENT_WAITING_DELIVERY' });
    // One approval posts both months: the row goes, the settlement is offered for its payout, and counts once there.
    await approve(o, asked.proposalId);
    expect((await worklist(o)).settlements.map((s) => s.id)).toEqual([waits]);
    expect((await worklist(o)).payouts.map((p) => p.settlementId)).toContain(two);
    expect((await facts(o)).payoutsToMatch).toBe(1);
    expect((await facts(o)).settlementsToPost).toBe(1);
  });

  it('lists a posted settlement with the bank lines its payout may be, and drops it once its payout is posted', async () => {
    const o = await org();
    const settlement = await seed(o, 'shopee', '2026-10-01', '2026-10-15', PAID);
    // Not offered before its posting.
    expect((await worklist(o)).payouts).toEqual([]);
    await post(o, settlement);
    expect((await facts(o)).payoutsToMatch).toBe(1);
    const right = await bankLine(o, '2026-10-20', RECEIVED);
    const later = await bankLine(o, '2026-10-22', RECEIVED);
    await bankLine(o, '2026-10-20', '303999');
    await bankLine(o, '2026-09-30', RECEIVED);
    await bankLine(o, '2026-10-20', `-${RECEIVED}`);
    const taken = await bankLine(o, '2026-10-21', RECEIVED);
    // A bank voucher already proposed for a line takes it out of the list.
    await rt.execute('kernel.proposal.request', { command: 'finance.voucher.record', input: { type: 'bank_credit', date: '2026-10-21', cashAccount: '1121', description: 'thu', lines: [{ account: '711', amount: RECEIVED }], bankLineId: taken } }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    const [item] = (await worklist(o)).payouts;
    expect(item).toMatchObject({ settlementId: settlement, received: '304000' });
    expect(item?.candidates.map((c) => [c.id, c.date, c.amount])).toEqual([[right, '2026-10-20', '304000'], [later, '2026-10-22', '304000']]);
    expect(item?.candidates[0]?.reference).toMatch(/^FT/);
    await approve(o, (await ask(o, settlement, right)).proposalId);
    expect((await worklist(o)).payouts).toEqual([]);
    expect((await facts(o)).payoutsToMatch).toBe(0);
  });

  it('carries the pending proposal of a payout and of a clearing on its row', async () => {
    const { o, settlement, line, party } = await (async () => {
      const base = await posted();
      return { ...base, party: (await partyOf(base.o, 'shopee')) as string };
    })();
    const pendingPayout = await ask(o, settlement, line);
    const [item] = (await worklist(o)).payouts;
    expect(item?.proposalId).toBe(pendingPayout.proposalId);
    // The line its proposal holds is not offered to another.
    expect(item?.candidates.map((c) => c.id)).not.toContain(line);
    await approve(o, pendingPayout.proposalId);
    const doc = await invoice(o, party);
    expect((await worklist(o)).invoices.map((i) => [i.documentId, i.proposalId])).toEqual([[doc, null]]);
    const pendingClearing = await askFee(o, doc);
    expect((await worklist(o)).invoices.map((i) => [i.documentId, i.proposalId])).toEqual([[doc, pendingClearing.proposalId]]);
  });

  it('does not offer a payout the command would refuse: a deduction nobody can classify, nothing to collect', async () => {
    const o = await org();
    // Money the report does not explain, below zero in one line and not adding up to zero: a person cannot classify a deduction, so the settlement is not offered (the accountant handles it).
    const odd = await seed(o, 'shopee', '2026-10-01', '2026-10-15', [{ sales: '100000', other: '500' }, { sales: '50000', other: '-200' }]);
    await post(o, odd);
    await bankLine(o, '2026-10-20', '150300');
    expect((await worklist(o)).payouts).toEqual([]);
  });

  it('lists the lines a person must classify (#4303 S4): money paid beyond the sales, and tax withheld from a seller that is no household; nothing for an offsetting pair or a household\'s tax', async () => {
    const lineIds = async (o: Org, settlement: string) => (await rows<{ id: string; line_key: string }>('SELECT id, line_key FROM ludy_finance.channel_settlement_line WHERE org_id = $1 AND settlement_id = $2 ORDER BY line_key', [o.orgId, settlement]));
    const company = await org('tt133', false);
    const s1 = await seed(company, 'shopee', '2026-10-01', '2026-10-15', [{ sales: '100000', other: '500' }, { sales: '50000', tax: '1500' }, { sales: '20000' }]);
    await post(company, s1);
    await bankLine(company, '2026-10-20', '169000');
    const ids = await lineIds(company, s1);
    const [item] = (await worklist(company)).payouts;
    expect(item?.settlementId).toBe(s1);
    expect(item?.adjustable).toEqual([
      { lineId: ids[0]?.id, source: 'other', amount: '500' },
      { lineId: ids[1]?.id, source: 'withheld', amount: '1500' },
    ].sort((a, b) => String(a.lineId).localeCompare(String(b.lineId))));
    // A household's withheld tax goes through 3331 and 3335: only the other money is offered.
    const house = await org();
    const s2 = await seed(house, 'shopee', '2026-10-01', '2026-10-15', [{ sales: '100000', other: '500', tax: '1000' }]);
    await post(house, s2);
    await bankLine(house, '2026-10-20', '99500');
    expect((await worklist(house)).payouts[0]?.adjustable).toEqual([{ lineId: (await lineIds(house, s2))[0]?.id, source: 'other', amount: '500' }]);
    // An offsetting pair is no adjustment: offered as before, with nothing to classify.
    const pair = await org();
    const s3 = await seed(pair, 'shopee', '2026-10-01', '2026-10-15', [{ sales: '100000', other: '500' }, { sales: '50000', other: '-500' }]);
    await post(pair, s3);
    await bankLine(pair, '2026-10-20', '150000');
    expect((await worklist(pair)).payouts.map((p) => [p.settlementId, p.adjustable])).toEqual([[s3, []]]);
    // A line with a fraction of a dong cannot be classified (an adjustment is whole dong): the settlement is not offered, never a request that fails validation.
    const frac = await org('tt133', false);
    const s5 = await seed(frac, 'shopee', '2026-10-01', '2026-10-15', [{ sales: '100000', other: '6000.5' }]);
    await post(frac, s5);
    await bankLine(frac, '2026-10-20', '106000.5');
    expect((await worklist(frac)).payouts).toEqual([]);
    // More lines than a request can carry: not offered (an accountant's), never cut short.
    const many = await org('tt133', false);
    const s4 = await seed(many, 'shopee', '2026-10-01', '2026-10-15', Array.from({ length: 101 }, () => ({ sales: '1000', other: '10' })));
    await post(many, s4);
    await bankLine(many, '2026-10-20', '102010');
    expect((await worklist(many)).payouts).toEqual([]);
  });

  it('suggests lost-goods cost from ship-date weighted average stock cost for other lines only, respecting closed months and unassignment (#4337)', async () => {
    const o = await org('tt133', false);
    const makeItem = (code: string) =>
      rt.execute<{ id: string }>(
        'finance.stock_item.save',
        { itemId: null, legalEntityId: null, code, name: `Hàng ${code}`, unit: 'cái', stockAccount: '156', trade: 'goods' },
        { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      ).then((r) => r.id);
    const purchase = (itemId: string, date: string, quantity: number, amount: number) =>
      withAdmin(async (c) => {
        await c.query('BEGIN');
        try {
          const [sup] = (await c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name) VALUES ($1, 'NCC Kho') RETURNING id", [o.orgId])).rows;
          const [doc] = (
            await c.query<{ id: string }>(
              "INSERT INTO ludy_finance.purchase_document (org_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, direction, legal_entity_id) VALUES ($1, $2, 'AA', $3, $4, $5, 0, $5, 'purchase', $6) RETURNING id",
              [o.orgId, sup?.id, randomUUID().slice(0, 8), date, amount, o.entity],
            )
          ).rows;
          const docId = doc?.id as string;
          await c.query("INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, amount, debit_account) VALUES ($1, $2, 1, 'Nhập hàng', $3, '156')", [o.orgId, docId, amount]);
          await c.query(
            "INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt) VALUES ($1, $2, $3, $4, $5, 'document_line', $6, 1, 1)",
            [o.orgId, o.entity, itemId, date, quantity, docId],
          );
          const [je] = (
            await c.query<{ id: string }>(
              "INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, 'Mua hàng', 'finance.purchase_document', $3, $4) RETURNING id",
              [o.orgId, date, docId, o.entity],
            )
          ).rows;
          await c.query(
            "INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, 1, '156', $3, 0), ($1, $2, 2, '331', 0, $3)",
            [o.orgId, je?.id, amount],
          );
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK');
          throw err;
        }
      });
    const shipMove = (itemId: string, date: string, quantity: number, orderLineId: string) =>
      rows(
        "INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type, order_line_id, order_move, order_attempt) VALUES ($1, $2, $3, $4, $5, 'order_line', $6, 'ship', 1)",
        [o.orgId, o.entity, itemId, date, quantity, orderLineId],
      );

    const itemA = await makeItem('SP-A');
    const itemB = await makeItem('SP-B');
    const itemC = await makeItem('SP-C');
    // September: 10 units @ 10,000 = 100,000.
    await purchase(itemA, '2026-09-05', 10, 100000);

    const s = await seed(o, 'shopee', '2026-10-01', '2026-10-15', [
      { sales: '100000', other: '6000' }, // K0: shipped 2 of A in closed 2026-09 -> 20000
      { sales: '100000', other: '4000' }, // K1: multi-line Oct ship (1*10000.5 + 3*5000 = 25000.5) -> 25001
      { sales: '50000', other: '2000' }, // K2: priced B + unpriced C -> omitted
      { sales: '50000', other: '700' }, // K3: no ship move -> omitted
      { sales: '50000', other: '900' }, // K4: unassigned after ship -> omitted
      { sales: '50000', tax: '1500' }, // K5: withheld tax line, never gets suggestedCostAmount
      { sales: '50000', other: '800' }, // K6: multi-line order where one shipped line is unassigned -> whole order omitted
      { sales: '50000', other: '600' }, // K7: multi-line order where L2 was cancelled before shipping -> L1 cost suggested
    ]);
    const seeded = await rows<{ sl_id: string; line_key: string; order_id: string; ol_id: string }>(
      `SELECT sl.id AS sl_id, sl.line_key, sl.order_id, ol.id AS ol_id
       FROM ludy_finance.channel_settlement_line sl
       JOIN ludy_finance.channel_order_line ol ON ol.org_id = sl.org_id AND ol.order_id = sl.order_id
       WHERE sl.org_id = $1 AND sl.settlement_id = $2
       ORDER BY sl.line_key`,
      [o.orgId, s],
    );
    const byKey = new Map(seeded.map((r) => [r.line_key, r]));

    // Close 2026-09 with K0's September ship move included: unitCost = 10000, closing = 8 units / 80000.
    await shipMove(itemA, '2026-09-20', -2, byKey.get('K0')?.ol_id as string);
    const closeAsk = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.stock.close_period', input: { month: '2026-09' } },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const closeDetail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: closeAsk.proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('kernel.proposal.approve', { id: closeAsk.proposalId, revision: closeDetail.revision }, { actor: asMfa(o.owner), orgId: o.orgId });

    // October purchases + later November purchases that must not leak into October's average:
    // Item A in Oct: opening (8 / 80000) + purchase (2 / 20005) = 10 / 100005 -> unitCost 10000.5.
    // Item B in Oct: 10 / 50000 -> unitCost 5000. Item C: no purchases.
    await purchase(itemA, '2026-10-05', 2, 20005);
    await purchase(itemA, '2026-11-01', 10, 990000);
    await purchase(itemB, '2026-10-04', 10, 50000);
    await purchase(itemB, '2026-11-01', 5, 95000);

    // K1 gets a second order line so one order combines item A and item B across two ship moves.
    const k1SecondLine = (
      await rows<{ id: string }>(
        "INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, quantity, stage, delivered_at) VALUES ($1, $2, 'L2', 1, 'completed', '2026-10-01') RETURNING id",
        [o.orgId, byKey.get('K1')?.order_id],
      )
    )[0]?.id as string;
    await shipMove(itemA, '2026-10-10', -1, byKey.get('K1')?.ol_id as string);
    await shipMove(itemB, '2026-10-10', -3, k1SecondLine);

    // K2 ships a priced item and an unpriced item: missing unit cost omits the whole order's suggestion.
    const k2SecondLine = (
      await rows<{ id: string }>(
        "INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, quantity, stage, delivered_at) VALUES ($1, $2, 'L2', 1, 'completed', '2026-10-01') RETURNING id",
        [o.orgId, byKey.get('K2')?.order_id],
      )
    )[0]?.id as string;
    await shipMove(itemB, '2026-10-10', -1, byKey.get('K2')?.ol_id as string);
    await shipMove(itemC, '2026-10-10', -1, k2SecondLine);

    // K4 ships item A, then is unassigned so its old ship move is reversed and no longer live.
    await shipMove(itemA, '2026-10-10', -1, byKey.get('K4')?.ol_id as string);
    await rt.execute('finance.marketplace.unassign', { lineId: byKey.get('K4')?.ol_id }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() });

    // K5 has withheld tax and also a priced ship move: withheld items must never carry suggestedCostAmount.
    await shipMove(itemA, '2026-10-10', -1, byKey.get('K5')?.ol_id as string);

    // K6 has two completed lines: L1 stays shipped with itemA, L2 is unassigned (no live ship move) -> whole order omitted instead of under-suggesting L1 alone.
    const k6SecondLine = (
      await rows<{ id: string }>(
        "INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, quantity, stage, delivered_at) VALUES ($1, $2, 'L2', 1, 'completed', '2026-10-01') RETURNING id",
        [o.orgId, byKey.get('K6')?.order_id],
      )
    )[0]?.id as string;
    await shipMove(itemA, '2026-10-10', -1, byKey.get('K6')?.ol_id as string);
    await shipMove(itemB, '2026-10-10', -1, k6SecondLine);
    await rt.execute('finance.marketplace.unassign', { lineId: k6SecondLine }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() });

    // K7 has L1 shipped with itemB and L2 cancelled before shipping (no ship move): L2 does not block suggesting L1's cost.
    await shipMove(itemB, '2026-10-10', -1, byKey.get('K7')?.ol_id as string);
    await rows(
      "INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, quantity, stage, delivered_at) VALUES ($1, $2, 'L2', 1, 'cancelled', NULL)",
      [o.orgId, byKey.get('K7')?.order_id],
    );

    await post(o, s);
    await bankLine(o, '2026-10-20', '513500');

    const [payout] = (await worklist(o)).payouts;
    expect(payout?.settlementId).toBe(s);
    const adjById = new Map((payout?.adjustable ?? []).map((a) => [a.lineId, a]));
    expect(adjById.get(byKey.get('K0')?.sl_id as string)).toEqual({
      lineId: byKey.get('K0')?.sl_id,
      source: 'other',
      amount: '6000',
      suggestedCostAmount: '20000',
    });
    expect(adjById.get(byKey.get('K1')?.sl_id as string)).toEqual({
      lineId: byKey.get('K1')?.sl_id,
      source: 'other',
      amount: '4000',
      suggestedCostAmount: '25001',
    });
    expect(adjById.get(byKey.get('K2')?.sl_id as string)).toEqual({
      lineId: byKey.get('K2')?.sl_id,
      source: 'other',
      amount: '2000',
    });
    expect(adjById.get(byKey.get('K3')?.sl_id as string)).toEqual({
      lineId: byKey.get('K3')?.sl_id,
      source: 'other',
      amount: '700',
    });
    expect(adjById.get(byKey.get('K4')?.sl_id as string)).toEqual({
      lineId: byKey.get('K4')?.sl_id,
      source: 'other',
      amount: '900',
    });
    expect(adjById.get(byKey.get('K5')?.sl_id as string)).toEqual({
      lineId: byKey.get('K5')?.sl_id,
      source: 'withheld',
      amount: '1500',
    });
    expect(adjById.get(byKey.get('K6')?.sl_id as string)).toEqual({
      lineId: byKey.get('K6')?.sl_id,
      source: 'other',
      amount: '800',
    });
    expect(adjById.get(byKey.get('K7')?.sl_id as string)).toEqual({
      lineId: byKey.get('K7')?.sl_id,
      source: 'other',
      amount: '600',
      suggestedCostAmount: '5000',
    });
    // Cross-org isolation: another org sees none of these payouts or suggested costs.
    expect((await worklist(await org('tt133', false))).payouts).toEqual([]);
  });

  it("lists the platform's fee invoices that can clear while fees wait, with the amount a clearing would take, and drops them once cleared", async () => {
    const { o, party } = await paid();
    const doc = await invoice(o, party);
    const small = await invoice(o, party, { total: 10000, vat: 0 });
    // Another supplier's invoice and a reversed one are not offered.
    const [other] = await rows<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, kind, name) VALUES ($1, 'organization', 'Nhà cung cấp khác') RETURNING id`, [o.orgId]);
    await invoice(o, other?.id as string);
    const gone = await invoice(o, party);
    const [entry] = await rows<{ id: string }>(`SELECT id FROM ludy_finance.journal_entry WHERE org_id = $1 AND source_type = 'finance.purchase_document' AND source_id = $2`, [o.orgId, gone]);
    const asked = await rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.journal.reverse', input: { entryId: entry?.id, entryDate: '2026-10-26', reason: 'Nhập nhầm' } }, { actor: asUser(o.admin), orgId: o.orgId, idempotencyKey: randomUUID() });
    await approve(o, asked.proposalId);
    const listed = (await worklist(o)).invoices;
    expect(listed.map((i) => [i.documentId, i.clearable]).sort()).toEqual([[doc, '28000'], [small, '10000']].sort());
    // Clearing the small invoice leaves 18 000 waiting: the big one can take only that.
    await approve(o, (await askFee(o, small)).proposalId);
    expect((await worklist(o)).invoices.map((i) => [i.documentId, i.clearable])).toEqual([[doc, '18000']]);
    await approve(o, (await askFee(o, doc)).proposalId);
    expect((await worklist(o)).invoices).toEqual([]);
  });

  it('never treats tax withheld by mistake on 1388 as fees awaiting an invoice even when feeClearing is enabled (#4336)', async () => {
    const rtPayout331 = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands.filter((c) => notMarketplace(c.name)), ...createMarketplaceSettlementCommands({ maps: confirmedMaps() }).commands, ...createMarketplacePayoutCommands({ maps: confirmedMaps() }).commands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries.filter((q) => q.name !== 'finance.marketplace.worklist'), createMarketplaceWorklist({ maps: confirmedMaps(), feeClearing: true })],
    });
    // Under the current 331 fee path, a company's withheld_in_error debits 1388 for 2 000 while fees go to 331.
    const o1 = await org('tt133', false);
    const s1 = await seed(o1, 'shopee', '2026-10-01', '2026-10-15', [{ sales: '100000', commission: '10000', tax: '2000' }]);
    await approve(o1, (await askSettlement(o1, s1, o1.admin, rtPayout331)).proposalId, o1.owner, rtPayout331);
    const b1 = await bankLine(o1, '2026-10-20', '88000');
    const [line1] = await rows<{ id: string }>('SELECT id FROM ludy_finance.channel_settlement_line WHERE org_id = $1 AND settlement_id = $2', [o1.orgId, s1]);
    await approve(o1, (await ask(o1, s1, b1, o1.admin, rtPayout331, [{ kind: 'withheld_in_error', lineId: line1?.id as string, amount: '2000' }])).proposalId, o1.owner, rtPayout331);
    const party1 = (await partyOf(o1, 'shopee')) as string;
    await invoice(o1, party1);
    expect((await worklist(o1, rtPayout331)).invoices).toEqual([]);
    expect((await worklist(o1, rt)).invoices).toEqual([]);

    // Even when a payout puts both fees (10 000) and withheld_in_error (2 000) on 1388, only the 10 000 fees are offered for clearing.
    const o2 = await org('tt133', false);
    const s2 = await seed(o2, 'shopee', '2026-10-01', '2026-10-15', [{ sales: '100000', commission: '10000', tax: '2000' }]);
    await post(o2, s2);
    const b2 = await bankLine(o2, '2026-10-20', '88000');
    const [line2] = await rows<{ id: string }>('SELECT id FROM ludy_finance.channel_settlement_line WHERE org_id = $1 AND settlement_id = $2', [o2.orgId, s2]);
    await approve(o2, (await ask(o2, s2, b2, o2.admin, rt, [{ kind: 'withheld_in_error', lineId: line2?.id as string, amount: '2000' }])).proposalId);
    const party2 = (await partyOf(o2, 'shopee')) as string;
    const doc2 = await invoice(o2, party2);
    expect((await worklist(o2)).invoices.map((i) => [i.documentId, i.clearable])).toEqual([[doc2, '10000']]);
  });

  it('shows nothing to anyone who may not see the entity, and every role may read it', async () => {
    const { o } = await paid();
    for (const who of [o.owner, o.admin, o.member]) {
      expect((await rt.query<{ postingConfirmed: boolean }>('finance.marketplace.worklist', {}, { actor: asUser(who), orgId: o.orgId })).postingConfirmed).toBe(true);
    }
    expect((await worklist(o, rt, randomUUID())).settlements).toEqual([]);
  });

  it('excludes half-reversed settlements before the 200-row cap so older eligible payouts and whole-settlement replacements stay visible (#5658)', async () => {
    const o = await org();
    const older = await seed(o, 'shopee', '2024-01-01', '2024-01-05', [{ sales: '100000', commission: '10000' }]);
    await post(o, older);
    const olderLine = await bankLine(o, '2024-01-10', '90000');

    // Settlement whose reversed monthly voucher ('2024-02-01') is replaced by a live whole-settlement voucher (NULL).
    const wholeReplaced = await seed(o, 'lazada', '2024-02-01', '2024-02-05', [{ sales: '120000', commission: '10000' }]);
    const wholeLine = await bankLine(o, '2024-02-15', '110000');
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      try {
        const revVoucherId = randomUUID();
        const revOrigEntryId = randomUUID();
        const revEntryId = randomUUID();
        const wholeVoucherId = randomUUID();
        const wholeEntryId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_voucher (org_id, id, voucher_date, description, proposal_id, settlement_id, settlement_month, legal_entity_id)
           VALUES ($1, $2, '2024-02-10', 'Post settlement month', $3, $4, '2024-02-01', $5)`,
          [o.orgId, revVoucherId, randomUUID(), wholeReplaced, o.entity],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, '2024-02-10', 'Marketplace entry', 'finance.journal_voucher', $3, $4)`,
          [o.orgId, revOrigEntryId, revVoucherId, o.entity],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           VALUES ($1, $2, 1, '131', 120000, 0), ($1, $2, 2, '511', 0, 120000)`,
          [o.orgId, revOrigEntryId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id)
           VALUES ($1, $2, '2024-02-11', 'Reversal', 'kernel.proposal', $3, $4, $5)`,
          [o.orgId, revEntryId, randomUUID(), revOrigEntryId, o.entity],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           VALUES ($1, $2, 1, '131', 0, 120000), ($1, $2, 2, '511', 120000, 0)`,
          [o.orgId, revEntryId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_voucher (org_id, id, voucher_date, description, proposal_id, settlement_id, settlement_month, legal_entity_id)
           VALUES ($1, $2, '2024-02-12', 'Post whole settlement', $3, $4, NULL, $5)`,
          [o.orgId, wholeVoucherId, randomUUID(), wholeReplaced, o.entity],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, '2024-02-12', 'Marketplace whole entry', 'finance.journal_voucher', $3, $4)`,
          [o.orgId, wholeEntryId, wholeVoucherId, o.entity],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           VALUES ($1, $2, 1, '131', 120000, 0), ($1, $2, 2, '511', 0, 120000)`,
          [o.orgId, wholeEntryId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    // Bulk-insert 205 newer half-reversed settlements (> MAX_SETTLEMENTS * 4 = 200) in one transaction.
    const count = 205;
    const sids = Array.from({ length: count }, () => randomUUID());
    const oids = Array.from({ length: count }, () => randomUUID());
    const pids = Array.from({ length: count }, () => randomUUID());
    const liveVids = Array.from({ length: count }, () => randomUUID());
    const revVids = Array.from({ length: count }, () => randomUUID());
    const liveEids = Array.from({ length: count }, () => randomUUID());
    const revOrigEids = Array.from({ length: count }, () => randomUUID());
    const revEids = Array.from({ length: count }, () => randomUUID());
    const revPids = Array.from({ length: count }, () => randomUUID());
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.channel_settlement (org_id, id, legal_entity_id, platform, period_start, period_end, report_net)
           SELECT $1::uuid, u.sid, $2::uuid, 'shopee', ('2025-01-01'::date + u.idx::int), ('2025-01-01'::date + u.idx::int), 10000
           FROM pg_catalog.unnest($3::uuid[]) WITH ORDINALITY AS u(sid, idx)`,
          [o.orgId, o.entity, sids],
        );
        await c.query(
          `INSERT INTO ludy_finance.channel_order (org_id, id, legal_entity_id, platform, order_no)
           SELECT $1::uuid, u.oid, $2::uuid, 'shopee', 'HR-' || u.idx::text
           FROM pg_catalog.unnest($3::uuid[]) WITH ORDINALITY AS u(oid, idx)`,
          [o.orgId, o.entity, oids],
        );
        await c.query(
          `INSERT INTO ludy_finance.channel_settlement_line (org_id, legal_entity_id, settlement_id, order_id, line_key, sales, net)
           SELECT $1::uuid, $2::uuid, u.sid, u.oid, 'L1', 10000, 10000
           FROM unnest($3::uuid[], $4::uuid[]) AS u(sid, oid)`,
          [o.orgId, o.entity, sids, oids],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_voucher (org_id, id, voucher_date, description, proposal_id, settlement_id, settlement_month, legal_entity_id)
           SELECT $1::uuid, u.vid, '2025-02-10'::date, 'Post settlement month', u.pid, u.sid, u.smonth, $2::uuid
           FROM (
             SELECT vid, pid, sid, '2025-02-01'::date AS smonth FROM unnest($3::uuid[], $4::uuid[], $5::uuid[]) AS t(vid, pid, sid)
             UNION ALL
             SELECT vid, pid, sid, '2025-01-01'::date AS smonth FROM unnest($6::uuid[], $4::uuid[], $5::uuid[]) AS t(vid, pid, sid)
           ) u`,
          [o.orgId, o.entity, liveVids, pids, sids, revVids],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           SELECT $1::uuid, u.eid, '2025-02-10'::date, 'Marketplace entry', 'finance.journal_voucher', u.vid, $2::uuid
           FROM (
             SELECT eid, vid FROM unnest($3::uuid[], $4::uuid[]) AS t(eid, vid)
             UNION ALL
             SELECT eid, vid FROM unnest($5::uuid[], $6::uuid[]) AS t(eid, vid)
           ) u`,
          [o.orgId, o.entity, liveEids, liveVids, revOrigEids, revVids],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id)
           SELECT $1::uuid, u.reid, '2025-02-11'::date, 'Reversal', 'kernel.proposal', u.pid, u.oeid, $2::uuid
           FROM unnest($3::uuid[], $4::uuid[], $5::uuid[]) AS u(reid, pid, oeid)`,
          [o.orgId, o.entity, revEids, revPids, revOrigEids],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           SELECT $1::uuid, e.eid, l.line_no, l.account_code, l.debit, l.credit
           FROM pg_catalog.unnest($2::uuid[]) AS e(eid)
           CROSS JOIN (VALUES (1, '131', 10000::numeric, 0::numeric), (2, '511', 0::numeric, 10000::numeric)) AS l(line_no, account_code, debit, credit)`,
          [o.orgId, [...liveEids, ...revOrigEids]],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           SELECT $1::uuid, e.eid, l.line_no, l.account_code, l.debit, l.credit
           FROM pg_catalog.unnest($2::uuid[]) AS e(eid)
           CROSS JOIN (VALUES (1, '131', 0::numeric, 10000::numeric), (2, '511', 10000::numeric, 0::numeric)) AS l(line_no, account_code, debit, credit)`,
          [o.orgId, revEids],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const list = await worklist(o);
    expect(list.payouts.map((p) => p.settlementId)).toEqual([wholeReplaced, older]);
    expect(list.payouts.find((p) => p.settlementId === wholeReplaced)?.candidates.map((c) => c.id)).toEqual([wholeLine]);
    expect(list.payouts.find((p) => p.settlementId === older)?.candidates.map((c) => c.id)).toEqual([olderLine]);
    expect(list.settlements).toEqual([]);
    expect(list.halfReversed).toHaveLength(200);
  });

  it('reuses cached books rows across multiple unposted settlements on one entity (including scheduled TT133 to TT99 switch) and fee clearing (#5658)', async () => {
    const o = await org();
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1, $2, 'tt99', '2026.1', '2027-01-01')`,
        [o.orgId, o.entity],
      ),
    );
    // Zero-net settlement before the TT99 switch is empty under TT133 (5111 === 5111) and excluded, while the same zero-net refund after the switch is kept under TT99 (521 !== 511).
    await seed(o, 'shopee', '2026-12-01', '2026-12-10', [{ sales: '10000', refund: '10000' }]);
    const decSale = await seed(o, 'tiktok_shop', '2026-12-11', '2026-12-20', [{ sales: '100000', discount: '5000' }]);
    const janZero = await seed(o, 'shopee', '2027-01-01', '2027-01-10', [{ sales: '10000', refund: '10000' }]);
    const janSale = await seed(o, 'lazada', '2027-01-11', '2027-01-20', [{ sales: '200000', refund: '20000' }]);

    const switched = await worklist(o, rtShipped);
    expect(switched.settlements.map((s) => [s.id, s.months, s.net])).toEqual([
      [janSale, ['2027-01'], '180000'],
      [janZero, ['2027-01'], '0'],
      [decSale, ['2026-12'], '95000'],
    ]);

    // Shared readRegime cache across standingRows and feeClearing on the same entity.
    const { o: oFee, party } = await paid();
    const doc = await invoice(oFee, party);
    await seed(oFee, 'tiktok_shop', '2026-10-16', '2026-10-20', [{ sales: '5000', refund: '5000' }]);
    const sPost = await seed(oFee, 'lazada', '2026-10-21', '2026-10-25', [{ sales: '50000' }]);

    const feeList = await worklist(oFee, rt);
    expect(feeList.settlements.map((s) => [s.id, s.net])).toEqual([[sPost, '50000']]);
    expect(feeList.invoices.map((i) => [i.documentId, i.clearable])).toEqual([[doc, '28000']]);
  });

  it('reuses entity lookup, today, and booksCache across settlements, postingConfirmed, and salesPostingConfirmed for multi-entity orgs (#5680)', async () => {
    const recordedSql: string[] = [];
    const loggedDb = new Kysely<Database>({
      dialect: new PostgresDialect({ pool }),
      log(event) {
        if (event.level === 'query') recordedSql.push(event.query.sql);
      },
    });
    const todayRef = { value: '2026-12-31' };
    const tt133Confirmed = confirmedMaps();
    const splitMaps: Record<string, MarketplacePostingMap> = {
      ...tt133Confirmed,
      // Shipped TT99 confirms `sales` (511/521/33311) while leaving `payout` and `fee_accrual` commentary.
      tt99: MARKETPLACE_POSTING_MAPS.tt99 as MarketplacePostingMap,
    };
    const makeRt = (maps: Record<string, MarketplacePostingMap>, todayOption?: string | (() => string)) =>
      new Runtime(loggedDb, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [
          ...kernelQueries({ inboundDomain: null }),
          ...financeQueries.filter((q) => q.name !== 'finance.marketplace.worklist'),
          createMarketplaceWorklist(todayOption === undefined ? { maps } : { maps, today: todayOption }),
        ],
      });
    const rtSplit = makeRt(splitMaps, () => todayRef.value);
    const rtTt133Only = makeRt(tt133Confirmed, () => todayRef.value);
    const rtDefaultToday = makeRt(splitMaps);

    const countEntityQueries = () => recordedSql.filter((q) => /FROM\s+"?ludy_kernel"?\."?legal_entity"?\b/i.test(q)).length;
    const countBooksQueries = () => recordedSql.filter((q) => /legal_entity_books\b/i.test(q)).length;
    const countTodayQueries = () => recordedSql.filter((q) => /to_char\s*\(\s*pg_catalog\.now\(/i.test(q)).length;

    const o = await org();
    const branch = randomUUID();
    await withAdmin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Chi nhanh 2', 'branch', $3)", [o.orgId, branch, o.owner]);
      await c.query("INSERT INTO ludy_finance.marketplace_vat_rate (org_id, legal_entity_id, effective_from, method) VALUES ($1, $2, '2000-01-01', 'none')", [o.orgId, branch]);
      await c.query("INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt99', '2026.1', '2027-01-01')", [o.orgId, branch]);
    });

    // Before any settlements exist, postingConfirmed and salesPostingConfirmed share one entity query and one books read per entity.
    recordedSql.length = 0;
    const emptyBefore = await worklist(o, rtSplit);
    expect(emptyBefore.postingConfirmed).toBe(true);
    expect(emptyBefore.salesPostingConfirmed).toBe(true);
    expect(countEntityQueries()).toBe(1);
    expect(countBooksQueries()).toBe(2);
    expect(countTodayQueries()).toBe(0);

    // Seed settlements across both entities (2026-12 zero-net on branch is empty under TT133; 2027-01 zero-net on branch is kept under TT99).
    const defaultSale = await seed(o, 'shopee', '2026-12-05', '2026-12-15', [{ sales: '100000' }], o.entity);
    await seed(o, 'shopee', '2026-12-01', '2026-12-10', [{ sales: '10000', refund: '10000' }], branch);
    const branchJanZero = await seed(o, 'tiktok_shop', '2027-01-01', '2027-01-10', [{ sales: '10000', refund: '10000' }], branch);
    const branchJanSale = await seed(o, 'lazada', '2027-01-11', '2027-01-20', [{ sales: '150000' }], branch);

    // On 2026-12-31 both entities are on TT133; booksCache serves 4 settlements + both confirmation flags with 2 books queries total.
    recordedSql.length = 0;
    const preSwitch = await worklist(o, rtSplit);
    expect(preSwitch.postingConfirmed).toBe(true);
    expect(preSwitch.salesPostingConfirmed).toBe(true);
    expect(preSwitch.settlements.map((s) => s.id).sort()).toEqual([defaultSale, branchJanZero, branchJanSale].sort());
    expect(countEntityQueries()).toBe(1);
    expect(countBooksQueries()).toBe(2);
    expect(countTodayQueries()).toBe(0);

    // On 2027-01-01 branch switches to TT99: payout/fee_accrual are commentary while sales stays confirmed.
    todayRef.value = '2027-01-01';
    recordedSql.length = 0;
    const postSwitch = await worklist(o, rtSplit);
    expect(postSwitch.postingConfirmed).toBe(false);
    expect(postSwitch.salesPostingConfirmed).toBe(true);
    expect(countEntityQueries()).toBe(1);
    expect(countBooksQueries()).toBe(2);

    // Filtering to a single entity queries books only for that entity (shared across its 2026/2027 settlements and both flags).
    recordedSql.length = 0;
    const branchOnly = await worklist(o, rtSplit, branch);
    expect(branchOnly.postingConfirmed).toBe(false);
    expect(branchOnly.salesPostingConfirmed).toBe(true);
    expect(branchOnly.settlements.map((s) => s.id).sort()).toEqual([branchJanZero, branchJanSale].sort());
    expect(countEntityQueries()).toBe(1);
    expect(countBooksQueries()).toBe(1);

    recordedSql.length = 0;
    const defaultOnly = await worklist(o, rtSplit, o.entity);
    expect(defaultOnly.postingConfirmed).toBe(true);
    expect(defaultOnly.salesPostingConfirmed).toBe(true);
    expect(defaultOnly.settlements.map((s) => s.id)).toEqual([defaultSale]);
    expect(countEntityQueries()).toBe(1);
    expect(countBooksQueries()).toBe(1);

    // When a regime (tt99) has no map entry at all, requireConfirmedMarketplaceMap errors are caught as false for both flags.
    recordedSql.length = 0;
    const missingMap = await worklist(o, rtTt133Only);
    expect(missingMap.postingConfirmed).toBe(false);
    expect(missingMap.salesPostingConfirmed).toBe(false);
    expect(countEntityQueries()).toBe(1);
    expect(countBooksQueries()).toBe(2);

    // Filtering to a non-existent entity yields entities.length === 0 => false without querying books.
    recordedSql.length = 0;
    const unknownEntity = await worklist(o, rtSplit, randomUUID());
    expect(unknownEntity.postingConfirmed).toBe(false);
    expect(unknownEntity.salesPostingConfirmed).toBe(false);
    expect(unknownEntity.settlements).toEqual([]);
    expect(countEntityQueries()).toBe(1);
    expect(countBooksQueries()).toBe(0);

    // Without options.today, databaseToday is queried once per request and reused for both confirmation flags.
    recordedSql.length = 0;
    await worklist(o, rtDefaultToday);
    expect(countEntityQueries()).toBe(1);
    expect(countBooksQueries()).toBe(2);
    expect(countTodayQueries()).toBe(1);

    // Fee accrual offers across multiple platforms on a non-household entity share booksCache with settlements and confirmation flags across dates.
    const branchShopee = randomUUID();
    const branchLazada = randomUUID();
    await withAdmin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Shopee Branch'), ($1, $3, 'organization', 'Lazada Branch')", [o.orgId, branchShopee, branchLazada]);
      await c.query("INSERT INTO ludy_finance.marketplace_party (org_id, legal_entity_id, platform, party_id) VALUES ($1, $2, 'shopee', $3), ($1, $2, 'lazada', $4)", [o.orgId, branch, branchShopee, branchLazada]);
      await c.query(
        `WITH e AS (INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, '2026-12-20', 'Phi san T12', 'test', $2, $3) RETURNING id)
         INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         SELECT $1, e.id, v.n, v.account, v.debit, v.credit, v.party, $3 FROM e, (VALUES (1, '331', 12000, 0, $4::uuid), (2, '131', 0, 12000, $4::uuid), (3, '331', 8000, 0, $5::uuid), (4, '131', 0, 8000, $5::uuid)) AS v(n, account, debit, credit, party)`,
        [o.orgId, randomUUID(), branch, branchShopee, branchLazada],
      );
    });

    todayRef.value = '2027-01-01';
    recordedSql.length = 0;
    const accrualsPreSwitch = await worklist(o, rtSplit);
    expect(accrualsPreSwitch.accruals.map((a) => [a.legalEntityId, a.platform, a.month, a.amount, a.expenseAccount])).toEqual([
      [branch, 'lazada', '2026-12', '8000', '6421'],
      [branch, 'shopee', '2026-12', '12000', '6421'],
    ]);
    expect(countBooksQueries()).toBe(2);

    todayRef.value = '2027-02-01';
    recordedSql.length = 0;
    const accrualsPostSwitch = await worklist(o, rtSplit, branch);
    expect(accrualsPostSwitch.accruals.map((a) => [a.legalEntityId, a.platform, a.month, a.amount, a.expenseAccount])).toEqual([
      [branch, 'lazada', '2027-01', '8000', '6417'],
      [branch, 'shopee', '2027-01', '12000', '6417'],
    ]);
    expect(countBooksQueries()).toBe(1);
  });

  it('flags standing settlements spanning a TT133 -> TT99 switch with spansBooksSwitch: true and proposalId: null without blocking single-books settlements (#5443, #5337)', async () => {
    const o = await org();
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1, $2, 'tt99', '2026.1', '2027-01-01')`,
        [o.orgId, o.entity],
      ),
    );
    const cross = await seed(o, 'shopee', '2026-12-20', '2027-01-10', [
      { sales: '100000', delivered: '2026-12-28' },
      { sales: '200000', delivered: '2027-01-05' },
    ]);
    const singleBefore = await seed(o, 'tiktok_shop', '2026-12-01', '2026-12-31', [{ sales: '150000', delivered: '2026-12-15' }]);
    const singleAfter = await seed(o, 'lazada', '2027-01-01', '2027-01-15', [{ sales: '180000', delivered: '2027-01-05' }]);

    const initial = await worklist(o, rtShipped);
    const crossRow = initial.settlements.find((s) => s.id === cross);
    const beforeRow = initial.settlements.find((s) => s.id === singleBefore);
    const afterRow = initial.settlements.find((s) => s.id === singleAfter);
    expect(crossRow).toMatchObject({
      id: cross,
      months: ['2026-12', '2027-01'],
      net: '300000',
      waitingLines: 0,
      waitingVatMonths: [],
      spansBooksSwitch: true,
      proposalId: null,
    });
    expect(beforeRow).toMatchObject({ id: singleBefore, months: ['2026-12'], net: '150000', waitingLines: 0, waitingVatMonths: [], proposalId: null });
    expect(beforeRow?.spansBooksSwitch).toBeUndefined();
    expect(afterRow).toMatchObject({ id: singleAfter, months: ['2027-01'], net: '180000', waitingLines: 0, waitingVatMonths: [], proposalId: null });
    expect(afterRow?.spansBooksSwitch).toBeUndefined();

    // Single-books settlements on either side of the switch can still be proposed normally.
    const askedBefore = await askSettlement(o, singleBefore, o.admin, rtShipped);
    const askedAfter = await askSettlement(o, singleAfter, o.admin, rtShipped);
    const afterAsk = await worklist(o, rtShipped);
    expect(afterAsk.settlements.find((s) => s.id === singleBefore)?.proposalId).toBe(askedBefore.proposalId);
    expect(afterAsk.settlements.find((s) => s.id === singleAfter)?.proposalId).toBe(askedAfter.proposalId);
    expect(afterAsk.settlements.find((s) => s.id === cross)).toMatchObject({ spansBooksSwitch: true, proposalId: null });
  });
});
