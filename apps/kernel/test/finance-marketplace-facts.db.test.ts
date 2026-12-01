// SPDX-License-Identifier: AGPL-3.0-only
// The facts behind the coworker's line on the Sàn screen (#2516 slice E), on PostgreSQL 17: finance.marketplace.facts counts the stored settlements that stand and have no posting voucher (a reversed
// one and its reversal do not count, a posted one does not), and sums the balance rows (slice D). Every role reads it, another org sees nothing, an entity filter narrows it, and it writes nothing.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import type { MarketplaceFacts } from '@ludy/kernel-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the Sàn line facts on PostgreSQL (#2516 slice E)', () => {
  const dbName = `ludy_test_mkt_facts_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let rt: Runtime;
  let owner = '';
  let member = '';
  let viewer = '';
  let stranger = '';
  let orgA = '';
  let orgB = '';
  let entity = '';
  let branch = '';
  let shopee = '';

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const actor = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const facts = (userId = owner, orgId = orgA, input: { legalEntityId?: string } = {}) => rt.query<MarketplaceFacts>('finance.marketplace.facts', input, { actor: actor(userId), orgId });
  // A settlement of an entity with one line; `reversalOf` makes it the reversal of another (one transaction: the guard checks at commit that it mirrors its original).
  async function settlement(org: string, forEntity: string, platform: string, start: string, end: string, reversalOf: string | null = null): Promise<string> {
    return admin(async (a) => {
      await a.query('BEGIN');
      const id = randomUUID();
      let order: string = randomUUID();
      if (reversalOf) order = (await a.query<{ order_id: string }>('SELECT order_id FROM ludy_finance.channel_settlement_line WHERE org_id = $1 AND settlement_id = $2', [org, reversalOf])).rows[0]?.order_id as string;
      else await a.query('INSERT INTO ludy_finance.channel_order (org_id, id, legal_entity_id, platform, order_no) VALUES ($1, $2, $3, $4, $5)', [org, order, forEntity, platform, `ST${randomUUID().slice(0, 12)}`]);
      await a.query('INSERT INTO ludy_finance.channel_settlement (org_id, id, legal_entity_id, platform, period_start, period_end, report_net, reversal_of) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [org, id, forEntity, platform, start, end, reversalOf ? -9000 : 9000, reversalOf]);
      await a.query('INSERT INTO ludy_finance.channel_settlement_line (org_id, id, legal_entity_id, settlement_id, order_id, line_key, sales, tax_withheld, net, adjustment) VALUES ($1, $2, $3, $4, $5, $6, 10000, 1000, 9000, $7)', [org, randomUUID(), forEntity, id, order, 'L1', reversalOf !== null]);
      await a.query('COMMIT');
      return id;
    });
  }
  // The posting voucher of a settlement as the record command leaves it (the unique link `settlement_id`), with its entry on the same date in the same transaction.
  const posted = (settlementId: string, org = orgA) =>
    admin(async (a) => {
      await a.query('BEGIN');
      const v = (
        await a.query<{ id: string }>(
          "INSERT INTO ludy_finance.journal_voucher (org_id, voucher_date, description, proposal_id, settlement_id, legal_entity_id) VALUES ($1, '2026-11-10', 'Ghi sổ kỳ đối soát', $2, $3, $4) RETURNING id",
          [org, randomUUID(), settlementId, entity],
        )
      ).rows[0]?.id;
      const e = (
        await a.query<{ id: string }>(
          "INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, '2026-11-10', 'Ghi sổ kỳ đối soát', 'finance.journal_voucher', $2, $3) RETURNING id",
          [org, v, entity],
        )
      ).rows[0]?.id;
      await a.query("INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, 1, '131', 10000, 0), ($1, $2, 2, '511', 0, 10000)", [org, e]);
      await a.query('COMMIT');
    });
  const post = (lines: Array<[string, number, number, string | null]>) =>
    admin(async (c) => {
      await c.query('BEGIN');
      const { rows } = await c.query<{ id: string }>(
        "INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id) VALUES ($1, '2026-11-05', 'Sàn', 'test', $2) RETURNING id",
        [orgA, randomUUID()],
      );
      let lineNo = 1;
      for (const [account, debit, credit, partyId] of lines) await c.query('INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id) VALUES ($1, $2, $3, $4, $5, $6, $7)', [orgA, rows[0]?.id, lineNo++, account, debit, credit, partyId]);
      await c.query('COMMIT');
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
    rt = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS, contextTokenKey: process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? null }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    const db = createDb(pool);
    const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}@mkt-facts.test`, name: null });
    owner = await person('owner');
    member = await person('member');
    viewer = await person('viewer');
    stranger = await person('stranger');
    ({ orgId: orgA } = await createOrg(rt, actor(owner), 'Công ty A'));
    ({ orgId: orgB } = await createOrg(rt, actor(stranger), 'Công ty B'));
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [orgA, member, viewer]));
    entity = (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgA]))).rows[0]?.id as string;
    branch = randomUUID();
    await admin((c) => c.query("INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Chi nhánh', 'branch', $3)", [orgA, branch, owner]));
    shopee = randomUUID();
    await admin((c) => c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Shopee')", [orgA, shopee]));
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('is all zeros while nothing is stored, posted or linked', async () => {
    expect(await facts()).toEqual({ settlementsToPost: 0, payoutsToMatch: 0, settlementsHalfReversed: 0, awaitingPayout: '0', feesAwaitingInvoice: '0' });
  });

  it('counts the stored settlements that stand and are not posted, leaving out a posted one, a reversed one and its reversal', async () => {
    const open = await settlement(orgA, entity, 'shopee', '2026-11-01', '2026-11-07');
    const done = await settlement(orgA, entity, 'shopee', '2026-11-08', '2026-11-14');
    const wrong = await settlement(orgA, entity, 'lazada', '2026-11-01', '2026-11-07');
    await settlement(orgA, entity, 'lazada', '2026-11-01', '2026-11-07', wrong);
    await settlement(orgA, branch, 'tiktok_shop', '2026-11-01', '2026-11-07');
    expect(open).not.toBe(done);
    expect((await facts()).settlementsToPost).toBe(3);
    // Posting one takes it off the list; the unique link is the posting's own record.
    await posted(done);
    expect((await facts()).settlementsToPost).toBe(2);
    // A filter by entity narrows the count to that entity's settlements.
    expect((await facts(owner, orgA, { legalEntityId: entity })).settlementsToPost).toBe(1);
    expect((await facts(owner, orgA, { legalEntityId: branch })).settlementsToPost).toBe(1);
    expect((await facts(owner, orgA, { legalEntityId: randomUUID() })).settlementsToPost).toBe(0);
  });

  it('sums what the platforms still owe and the fees awaiting an invoice from the balance rows', async () => {
    await admin((c) => c.query("INSERT INTO ludy_finance.marketplace_party (org_id, platform, party_id) VALUES ($1, 'shopee', $2)", [orgA, shopee]));
    await post([['131', 1_000_000, 0, shopee], ['511', 0, 1_000_000, null]]);
    await post([['112', 880_000, 0, null], ['331', 120_000, 0, shopee], ['131', 0, 1_000_000, shopee]]);
    await post([['131', 500_000, 0, shopee], ['511', 0, 500_000, null]]);
    const f = await facts();
    expect(f.awaitingPayout).toBe('500000');
    expect(f.feesAwaitingInvoice).toBe('120000');
  });

  it('does not net a platform that was overpaid against one that owes, nor count a negative fee balance', async () => {
    const tiktok = randomUUID();
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'TikTok Shop')", [orgA, tiktok]);
      await c.query("INSERT INTO ludy_finance.marketplace_party (org_id, platform, party_id) VALUES ($1, 'tiktok_shop', $2)", [orgA, tiktok]);
    });
    // TikTok was paid out 300000 more than it was owed, and the platform's 331 holds a credit (an invoice no fee waited for): both negative.
    await post([['131', 100_000, 0, tiktok], ['511', 0, 100_000, null]]);
    await post([['112', 400_000, 0, null], ['131', 0, 400_000, tiktok]]);
    await post([['112', 50_000, 0, null], ['331', 0, 50_000, tiktok]]);
    const f = await facts();
    // Shopee still owes 500000 and 120000 of its fees await an invoice; TikTok's negative balances are not waiting and do not reduce them.
    expect(f.awaitingPayout).toBe('500000');
    expect(f.feesAwaitingInvoice).toBe('120000');
    // Alone, an overpaid platform is no news.
    const only = await facts(owner, orgA, { legalEntityId: branch });
    expect(only).toEqual({ settlementsToPost: 1, payoutsToMatch: 0, settlementsHalfReversed: 0, awaitingPayout: '0', feesAwaitingInvoice: '0' });
  });

  it('is read by every role, never shows another org anything, and writes nothing', async () => {
    for (const who of [owner, member, viewer]) expect((await facts(who)).settlementsToPost).toBe(2);
    expect(await facts(stranger, orgB)).toEqual({ settlementsToPost: 0, payoutsToMatch: 0, settlementsHalfReversed: 0, awaitingPayout: '0', feesAwaitingInvoice: '0' });
    const before = await admin(async (c) => (await c.query<{ n: string }>('SELECT (SELECT count(*) FROM ludy_finance.journal_voucher) + (SELECT count(*) FROM ludy_finance.journal_entry) AS n')).rows[0]?.n);
    await facts();
    expect(await admin(async (c) => (await c.query<{ n: string }>('SELECT (SELECT count(*) FROM ludy_finance.journal_voucher) + (SELECT count(*) FROM ludy_finance.journal_entry) AS n')).rows[0]?.n)).toBe(before);
  });

  it('resolves separate-return regimes across multiple unposted settlements via cached entity books rows (#5658)', async () => {
    const entityB = (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgB]))).rows[0]?.id as string;
    await admin(async (a) => {
      await a.query('BEGIN');
      await a.query("INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt99', '2026.1', '2027-01-01')", [orgB, entityB]);
      await a.query("INSERT INTO ludy_finance.marketplace_vat_rate (org_id, legal_entity_id, effective_from, method) VALUES ($1, $2, '2000-01-01', 'none')", [orgB, entityB]);
      for (const [platform, start, end, delivered] of [
        ['shopee', '2026-12-01', '2026-12-15', '2026-12-05'],
        ['shopee', '2027-01-01', '2027-01-15', '2027-01-05'],
        ['lazada', '2027-02-01', '2027-02-15', '2027-02-05'],
      ] as const) {
        const sid = randomUUID();
        const oid = randomUUID();
        await a.query('INSERT INTO ludy_finance.channel_order (org_id, id, legal_entity_id, platform, order_no) VALUES ($1, $2, $3, $4, $5)', [orgB, oid, entityB, platform, `BK${randomUUID().slice(0, 12)}`]);
        await a.query("INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, quantity, stage, delivered_at) VALUES ($1, $2, 'L1', 1, 'completed', $3)", [orgB, oid, delivered]);
        await a.query('INSERT INTO ludy_finance.channel_settlement (org_id, id, legal_entity_id, platform, period_start, period_end, report_net) VALUES ($1, $2, $3, $4, $5, $6, 0)', [orgB, sid, entityB, platform, start, end]);
        await a.query('INSERT INTO ludy_finance.channel_settlement_line (org_id, id, legal_entity_id, settlement_id, order_id, line_key, sales, refund, net) VALUES ($1, $2, $3, $4, $5, $6, 10000, 10000, 0)', [orgB, randomUUID(), entityB, sid, oid, 'L1']);
      }
      await a.query('COMMIT');
    });
    // Pre-switch 2026-12 zero-net refund settles to 5111 under TT133 (nothing to post); the two 2027 TT99 settlements split 521 from 511 and both wait to post.
    expect((await facts(stranger, orgB)).settlementsToPost).toBe(2);
  });

  it('counts half-reversed settlements with entity filtering, whole-settlement replacement symmetry, settlement reversal guard, and uncapped count past 200 (#5658)', async () => {
    const postMonth = (settlementId: string, month: string | null, reverseAfter: boolean): Promise<string> =>
      admin(async (a) => {
        await a.query('BEGIN');
        const v = (
          await a.query<{ id: string }>(
            "INSERT INTO ludy_finance.journal_voucher (org_id, voucher_date, description, proposal_id, settlement_id, settlement_month, legal_entity_id) VALUES ($1, '2026-11-10', 'Settlement posting', $2, $3, $4, $5) RETURNING id",
            [orgA, randomUUID(), settlementId, month, entity],
          )
        ).rows[0]?.id as string;
        const e = (
          await a.query<{ id: string }>(
            "INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, '2026-11-10', 'Settlement posting', 'finance.journal_voucher', $2, $3) RETURNING id",
            [orgA, v, entity],
          )
        ).rows[0]?.id as string;
        await a.query("INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, 1, '131', 10000, 0), ($1, $2, 2, '511', 0, 10000)", [orgA, e]);
        if (reverseAfter) {
          const rev = (
            await a.query<{ id: string }>(
              "INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id) VALUES ($1, '2026-11-11', 'Reversal', 'kernel.proposal', $2, $3, $4) RETURNING id",
              [orgA, randomUUID(), e, entity],
            )
          ).rows[0]?.id as string;
          await a.query("INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, 1, '131', 0, 10000), ($1, $2, 2, '511', 10000, 0)", [orgA, rev]);
        }
        await a.query('COMMIT');
        return e;
      });

    const replaceWithWhole = (settlementId: string, standingEntryId: string) =>
      admin(async (a) => {
        await a.query('BEGIN');
        const rev = (
          await a.query<{ id: string }>(
            "INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id) VALUES ($1, '2026-11-11', 'Reversal', 'kernel.proposal', $2, $3, $4) RETURNING id",
            [orgA, randomUUID(), standingEntryId, entity],
          )
        ).rows[0]?.id as string;
        await a.query("INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, 1, '131', 0, 10000), ($1, $2, 2, '511', 10000, 0)", [orgA, rev]);
        const v = (
          await a.query<{ id: string }>(
            "INSERT INTO ludy_finance.journal_voucher (org_id, voucher_date, description, proposal_id, settlement_id, settlement_month, legal_entity_id) VALUES ($1, '2026-11-12', 'Whole settlement repost', $2, $3, NULL, $4) RETURNING id",
            [orgA, randomUUID(), settlementId, entity],
          )
        ).rows[0]?.id as string;
        const e = (
          await a.query<{ id: string }>(
            "INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, '2026-11-12', 'Whole settlement repost', 'finance.journal_voucher', $2, $3) RETURNING id",
            [orgA, v, entity],
          )
        ).rows[0]?.id as string;
        await a.query("INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, 1, '131', 10000, 0), ($1, $2, 2, '511', 0, 10000)", [orgA, e]);
        await a.query('COMMIT');
      });

    expect((await facts()).settlementsHalfReversed).toBe(0);

    // 1. Half-reversed settlement (2026-09 reversed, 2026-10 standing) counts 1 and respects legalEntityId filtering.
    const s1 = await settlement(orgA, entity, 'shopee', '2026-09-01', '2026-09-15');
    await postMonth(s1, '2026-09-01', true);
    const octEntry = await postMonth(s1, '2026-10-01', false);
    expect((await facts()).settlementsHalfReversed).toBe(1);
    expect((await facts(owner, orgA, { legalEntityId: entity })).settlementsHalfReversed).toBe(1);
    expect((await facts(owner, orgA, { legalEntityId: branch })).settlementsHalfReversed).toBe(0);

    // 2. Drops to 0 when the settlement's reversed monthly postings are replaced by a live whole-settlement voucher (settlement_month IS NULL).
    await replaceWithWhole(s1, octEntry);
    expect((await facts()).settlementsHalfReversed).toBe(0);

    // 3. Drops to 0 when a separate half-reversed settlement itself is reversed via reversal_of.
    const s2 = await settlement(orgA, entity, 'lazada', '2026-08-01', '2026-08-15');
    await postMonth(s2, '2026-08-01', true);
    await postMonth(s2, '2026-09-01', false);
    expect((await facts()).settlementsHalfReversed).toBe(1);
    await settlement(orgA, entity, 'lazada', '2026-08-01', '2026-08-15', s2);
    expect((await facts()).settlementsHalfReversed).toBe(0);

    // 4. Bulk insert 205 half-reversed settlements with disjoint 1-day periods to prove uncapped count past MAX_HALF_REVERSED = 200.
    await admin(async (a) => {
      await a.query('BEGIN');
      await a.query(
        `CREATE TEMP TABLE tmp_bulk_hr ON COMMIT DROP AS
         SELECT gen_random_uuid() AS s_id,
                gen_random_uuid() AS v_rev_id,
                gen_random_uuid() AS v_live_id,
                gen_random_uuid() AS e_rev_orig_id,
                gen_random_uuid() AS e_live_orig_id,
                gen_random_uuid() AS e_rev_id,
                i
         FROM pg_catalog.generate_series(1, 205) AS i`,
      );
      await a.query(
        `INSERT INTO ludy_finance.channel_settlement (org_id, id, legal_entity_id, platform, period_start, period_end, report_net)
         SELECT $1::uuid, s_id, $2::uuid, 'shopee', (DATE '2020-01-01' + i), (DATE '2020-01-01' + i), 9000 FROM tmp_bulk_hr`,
        [orgA, entity],
      );
      await a.query(
        `INSERT INTO ludy_finance.journal_voucher (org_id, id, voucher_date, description, proposal_id, settlement_id, settlement_month, legal_entity_id)
         SELECT $1::uuid, v_rev_id, DATE '2026-11-10', 'Reversed month', gen_random_uuid(), s_id, DATE '2026-09-01', $2::uuid FROM tmp_bulk_hr
         UNION ALL
         SELECT $1::uuid, v_live_id, DATE '2026-11-10', 'Standing month', gen_random_uuid(), s_id, DATE '2026-10-01', $2::uuid FROM tmp_bulk_hr`,
        [orgA, entity],
      );
      await a.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         SELECT $1::uuid, e_rev_orig_id, DATE '2026-11-10', 'Settlement posting', 'finance.journal_voucher', v_rev_id, $2::uuid FROM tmp_bulk_hr
         UNION ALL
         SELECT $1::uuid, e_live_orig_id, DATE '2026-11-10', 'Settlement posting', 'finance.journal_voucher', v_live_id, $2::uuid FROM tmp_bulk_hr`,
        [orgA, entity],
      );
      await a.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id)
         SELECT $1::uuid, e_rev_id, DATE '2026-11-11', 'Reversal', 'kernel.proposal', gen_random_uuid(), e_rev_orig_id, $2::uuid FROM tmp_bulk_hr`,
        [orgA, entity],
      );
      await a.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
         SELECT $1::uuid, e_rev_orig_id, 1, '131', 10000, 0 FROM tmp_bulk_hr
         UNION ALL SELECT $1::uuid, e_rev_orig_id, 2, '511', 0, 10000 FROM tmp_bulk_hr
         UNION ALL SELECT $1::uuid, e_live_orig_id, 1, '131', 10000, 0 FROM tmp_bulk_hr
         UNION ALL SELECT $1::uuid, e_live_orig_id, 2, '511', 0, 10000 FROM tmp_bulk_hr
         UNION ALL SELECT $1::uuid, e_rev_id, 1, '131', 0, 10000 FROM tmp_bulk_hr
         UNION ALL SELECT $1::uuid, e_rev_id, 2, '511', 10000, 0 FROM tmp_bulk_hr`,
        [orgA],
      );
      await a.query('COMMIT');
    });
    expect((await facts()).settlementsHalfReversed).toBe(205);
    expect((await facts(owner, orgA, { legalEntityId: entity })).settlementsHalfReversed).toBe(205);
    expect((await facts(owner, orgA, { legalEntityId: branch })).settlementsHalfReversed).toBe(0);
  });
});
