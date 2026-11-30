// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for posting stored marketplace settlements (#2516, #3098, #3106) on PostgreSQL 17, as the real login roles:
// - proposal tampering: finance.marketplace_settlement.record rebuilds the entry from stored settlement lines in the approver's context and refuses any stored proposal that differs
//   (tampered amounts, accounts, entity, party, memo, or settlement lines added after request), writing no voucher or party;
// - four-eyes authorization: the requester cannot approve their own proposal, a member cannot approve, and another eligible approver approves with fresh MFA;
// - database live-slot enforcement (ludy_finance.journal_voucher_settlement_slot(), trigger c_journal_voucher_settlement_slot):
//   - SECURITY DEFINER, search_path = pg_catalog, pg_temp, ENABLE ALWAYS TRIGGER on BEFORE INSERT OR UPDATE, owner has BYPASSRLS/superuser, revoked from PUBLIC and all runtime roles;
//   - at most one unreversed whole-settlement voucher OR at most one unreversed monthly voucher per (org_id, settlement_id, settlement_month), never mixing whole and monthly live;
//   - enforced across staff, ludy_app owner, RLS-blind branch-scoped member, unposted vouchers before their entry is stored, replica replication mode INSERT/UPDATE, and concurrent writers;
//   - reversing the original journal entry (reverses_entry_id) frees the slot so whole or monthly re-posting succeeds cleanly.
// Part of the invariant suite: keep it self-contained (package code under test and ./fixtures/* only). Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { money, toMoney } from '@ludy/l10n-vn';
import { MARKETPLACE_POSTING_MAPS, createMarketplaceSettlementCommands, financeCommands, financeQueries, type MarketplacePostingMap } from '@ludy/mod-finance';
import { contextToken } from './fixtures/context-token.ts';
import { auditRoleFunctionExecute, createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const confirmedMaps = (): Record<string, MarketplacePostingMap> => {
  const base = MARKETPLACE_POSTING_MAPS.tt133 as MarketplacePostingMap;
  const c = <T extends { status: string }>(r: T): T => ({ ...r, status: 'confirmed' });
  return {
    tt133: {
      ...base,
      status: 'confirmed',
      receivable: c(base.receivable),
      revenue: c(base.revenue),
      salesReturn: c(base.salesReturn),
      cash: c(base.cash),
      feePayable: c(base.feePayable),
      feeAwaitingInvoice: c(base.feeAwaitingInvoice),
      taxWithheld: c(base.taxWithheld),
      vatPayable: c(base.vatPayable),
      pitPayable: c(base.pitPayable),
      pitOwnerEquity: c(base.pitOwnerEquity),
      feeExpense: c(base.feeExpense),
      accruedExpense: c(base.accruedExpense),
      outputVat: c(base.outputVat),
    },
  };
};
const notMarketplace = (name: string) => !name.startsWith('finance.marketplace_settlement.');

interface SeedLine {
  delivered?: string | null;
  sales: string;
  discount?: string;
  refund?: string;
  tax?: string;
}

const TWO: SeedLine[] = [
  { sales: '100000', discount: '5000' },
  { sales: '250000', discount: '10000' },
];

const ENTRY_LINES = JSON.stringify([
  { line_no: 1, account_code: '131', debit: '100000', credit: '0' },
  { line_no: 2, account_code: '5111', debit: '0', credit: '100000' },
]);
const MIRROR_LINES = JSON.stringify([
  { line_no: 1, account_code: '131', debit: '0', credit: '100000' },
  { line_no: 2, account_code: '5111', debit: '100000', credit: '0' },
]);

suite('marketplace settlement security invariants (#3098, #3106)', () => {
  const dbName = `ludy_test_mkt_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  let pool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds, { canonicalizeCatalog: false });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => withAdmin(async (c) => (await c.query<T>(sql, params)).rows);

  async function org() {
    const tag = randomUUID().slice(0, 8);
    const person = (name: string) => upsertIdentity(createDb(pool), { issuer: 'mktinv', subject: `${name}-${tag}`, email: `${name}-${tag}@mkt.test`, name: null });
    const owner = await person('owner');
    const admin = await person('admin');
    const member = await person('member');
    const { orgId } = await createOrg(rt, asUser(owner), `Sàn Inv ${tag}`);
    await withAdmin((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`, [orgId, admin, member]));
    const entity = (await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))[0]?.id as string;
    await withAdmin((c) => c.query("INSERT INTO ludy_finance.marketplace_vat_rate (org_id, legal_entity_id, effective_from, method) VALUES ($1, $2, '2000-01-01', 'none')", [orgId, entity]));
    return { orgId, owner, admin, member, entity };
  }
  type Org = Awaited<ReturnType<typeof org>>;

  async function seed(o: Org, platform: string, start: string, end: string, lines: SeedLine[]): Promise<string> {
    const id = randomUUID();
    await withAdmin(async (c) => {
      const lineNet = (l: SeedLine) => money(l.sales).minus(l.discount ?? '0').minus(l.refund ?? '0').minus(l.tax ?? '0');
      const net = toMoney(lines.reduce((n, l) => n.plus(lineNet(l)), money('0')));
      await c.query('BEGIN');
      await c.query('INSERT INTO ludy_finance.channel_settlement (org_id, id, platform, period_start, period_end, report_net) VALUES ($1, $2, $3, $4, $5, $6)', [o.orgId, id, platform, start, end, net]);
      for (const [i, l] of lines.entries()) {
        const orderId = randomUUID();
        await c.query('INSERT INTO ludy_finance.channel_order (org_id, id, platform, order_no) VALUES ($1, $2, $3, $4)', [o.orgId, orderId, platform, `MK${randomUUID().slice(0, 12)}`]);
        if (l.delivered !== null) await c.query("INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, quantity, stage, delivered_at) VALUES ($1, $2, 'L1', 1, 'completed', $3)", [o.orgId, orderId, l.delivered ?? start]);
        await c.query(
          'INSERT INTO ludy_finance.channel_settlement_line (org_id, id, settlement_id, order_id, line_key, sales, seller_discount, refund, tax_withheld, net) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
          [o.orgId, randomUUID(), id, orderId, `K${i}`, l.sales, l.discount ?? '0', l.refund ?? '0', l.tax ?? '0', toMoney(lineNet(l))],
        );
      }
      await c.query('COMMIT');
    });
    return id;
  }

  const ask = (o: Org, settlementId: string, user = o.admin) =>
    rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.marketplace_settlement.record', input: { settlementId } }, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  async function approve(o: Org, proposalId: string, user = o.owner) {
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(user), orgId: o.orgId });
    return rt.execute<{ voucherId: string; journalEntryId: string; code: string }>('kernel.proposal.approve', { id: proposalId, revision: detail.revision }, { actor: asMfa(user), orgId: o.orgId });
  }
  const vouchersOf = (o: Org, settlementId: string) => rows<{ id: string; proposal_id: string }>('SELECT id, proposal_id FROM ludy_finance.journal_voucher WHERE org_id = $1 AND settlement_id = $2', [o.orgId, settlementId]);
  const parties = (o: Org, name: string) => rows<{ id: string }>('SELECT id FROM ludy_kernel.party WHERE org_id = $1 AND name = $2', [o.orgId, name]);

  beforeAll(async () => {
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`CREATE DATABASE ${dbName}`);
    await rootDb.end();
    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    appUrl = url.toString();
    pool = createDbPool({ connectionString: appUrl, max: 6 }, dbIds, { canonicalizeCatalog: false });
    rt = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands.filter((c) => notMarketplace(c.name)), ...createMarketplaceSettlementCommands({ maps: confirmedMaps() }).commands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootDb.end();
  });

  it('refuses a stored proposal that differs from the settlement, however it got there', async () => {
    const o = await org();
    const settlement = await seed(o, 'shopee', '2026-10-01', '2026-10-15', TWO);
    const tamper = async (sql: string, ...extra: unknown[]) => {
      const { proposalId } = await ask(o, settlement);
      await rows(sql, [o.orgId, proposalId, ...extra]);
      await expect(approve(o, proposalId), sql).rejects.toMatchObject({ code: 'MARKETPLACE_SETTLEMENT_MISMATCH', status: 422 });
      await rt.execute('kernel.proposal.reject', { id: proposalId }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    };
    // Larger amounts (balanced, so only the rebuild catches it), other accounts, another entity, a party the link does not hold, changed memo.
    await tamper(`UPDATE ludy_kernel.proposal SET payload = jsonb_set(jsonb_set(jsonb_set(payload, '{lines,0,debit}', '"999000"'), '{lines,1,credit}', '"999000"'), '{total}', '"999000"') WHERE org_id = $1 AND id = $2`);
    await tamper(`UPDATE ludy_kernel.proposal SET payload = jsonb_set(payload, '{lines,1,account}', '"511"') WHERE org_id = $1 AND id = $2`);
    await tamper(`UPDATE ludy_kernel.proposal SET payload = jsonb_set(payload, '{legalEntityId}', to_jsonb($3::text)) WHERE org_id = $1 AND id = $2`, randomUUID());
    await tamper(`UPDATE ludy_kernel.proposal SET payload = jsonb_set(payload, '{lines,0,party}', jsonb_build_object('id', $3::text, 'name', 'Shopee', 'taxCode', null)) WHERE org_id = $1 AND id = $2`, randomUUID());
    await tamper(`UPDATE ludy_kernel.proposal SET payload = jsonb_set(payload, '{lines,1,memo}', '"khac"') WHERE org_id = $1 AND id = $2`);
    expect(await vouchersOf(o, settlement)).toHaveLength(0);
    expect(await parties(o, 'Shopee')).toHaveLength(0);
    // Lines the settlement does not hold: a line added to the stored settlement after the proposal changes the rebuilt amount (the table is append-only for tenants, so a superuser adds it).
    const { proposalId } = await ask(o, settlement);
    await withAdmin(async (c) => {
      const orderId = randomUUID();
      await c.query('INSERT INTO ludy_finance.channel_order (org_id, id, platform, order_no) VALUES ($1, $2, $3, $4)', [o.orgId, orderId, 'shopee', `MK${randomUUID().slice(0, 12)}`]);
      await c.query("INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, quantity, stage, delivered_at) VALUES ($1, $2, 'L1', 1, 'completed', $3)", [o.orgId, orderId, '2026-10-02']);
      await c.query('INSERT INTO ludy_finance.channel_settlement_line (org_id, id, settlement_id, order_id, line_key, sales, net) VALUES ($1, $2, $3, $4, $5, 1000, 1000)', [o.orgId, randomUUID(), settlement, orderId, 'KX']);
    });
    await expect(approve(o, proposalId)).rejects.toMatchObject({ code: 'MARKETPLACE_SETTLEMENT_MISMATCH' });
    expect(await vouchersOf(o, settlement)).toHaveLength(0);
  });

  it('takes the four-eyes rule of every ledger command: the requester does not approve while another may, a member cannot approve', async () => {
    const o = await org();
    const settlement = await seed(o, 'shopee', '2026-10-01', '2026-10-15', TWO);
    const { proposalId } = await ask(o, settlement, o.admin);
    await expect(approve(o, proposalId, o.admin)).rejects.toMatchObject({ status: 403 });
    await expect(approve(o, proposalId, o.member)).rejects.toMatchObject({ status: 403 });
    expect(await vouchersOf(o, settlement)).toHaveLength(0);
    await expect(approve(o, proposalId, o.owner)).resolves.toMatchObject({ voucherId: expect.any(String) });
    expect(await vouchersOf(o, settlement)).toHaveLength(1);
  });

  it('pins journal_voucher_settlement_slot() security metadata, ENABLE ALWAYS trigger, and lookup index (#3106)', async () => {
    await withAdmin(async (c) => {
      const fn = await c.query<{ prosecdef: boolean; proconfig: string[] | null; public_exec: boolean; owner_ok: boolean }>(
        `SELECT p.prosecdef,
                p.proconfig,
                pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                NOT EXISTS (
                  SELECT 1 FROM pg_catalog.pg_class c
                  WHERE c.oid IN ('ludy_finance.journal_voucher'::pg_catalog.regclass, 'ludy_finance.journal_entry'::pg_catalog.regclass)
                    AND NOT (r.rolsuper OR r.rolbypassrls OR (c.relowner = p.proowner AND NOT c.relforcerowsecurity))
                ) AS owner_ok
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
         WHERE p.oid = 'ludy_finance.journal_voucher_settlement_slot()'::pg_catalog.regprocedure`,
      );
      expect(fn.rows).toEqual([
        {
          prosecdef: true,
          proconfig: ['search_path=pg_catalog, pg_temp'],
          public_exec: false,
          owner_ok: true,
        },
      ]);

      const { rows: execRows } = await auditRoleFunctionExecute(c, dbIds, 'ludy_finance.journal_voucher_settlement_slot()', [], 'brand');
      expect(execRows.filter((r) => r.ok !== r.expected)).toEqual([]);

      const trg = await c.query<{ tgname: string; tgenabled: string; tgtype: number; def: string }>(
        `SELECT t.tgname, t.tgenabled::text AS tgenabled, t.tgtype::int AS tgtype, pg_catalog.pg_get_triggerdef(t.oid) AS def
         FROM pg_catalog.pg_trigger t
         WHERE t.tgrelid = 'ludy_finance.journal_voucher'::pg_catalog.regclass
           AND NOT t.tgisinternal
           AND t.tgfoid = 'ludy_finance.journal_voucher_settlement_slot()'::pg_catalog.regprocedure`,
      );
      expect(trg.rows).toHaveLength(1);
      expect(trg.rows[0]?.tgenabled).toBe('A');
      expect(trg.rows[0]?.def).toContain('BEFORE INSERT OR UPDATE');

      const idx = await c.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef
         FROM pg_catalog.pg_indexes
         WHERE schemaname = 'ludy_finance'
           AND tablename = 'journal_voucher'
           AND indexname IN ('journal_voucher_settlement_ix', 'journal_voucher_settlement_whole_uq', 'journal_voucher_settlement_month_uq')
         ORDER BY indexname`,
      );
      expect(idx.rows).toHaveLength(1);
      expect(idx.rows[0]?.indexname).toBe('journal_voucher_settlement_ix');
      expect(idx.rows[0]?.indexdef).not.toContain('UNIQUE');
    });
  });

  it('enforces one live settlement slot (whole or monthly, never mixed) in the DB trigger, bypasses RLS for the check, runs in replica mode, and frees the slot upon reversal (#3106)', async () => {
    const o = await org();
    const branch = await withAdmin(async (c) => {
      const { rows: inserted } = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhanh', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      );
      const branchId = inserted[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [o.orgId, o.member, branchId, o.owner],
      );
      return branchId;
    });

    const appClient = () => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
      url.password = 'test-app-pw';
      return createDbClient({ connectionString: url.toString() }, dbIds, { canonicalizeCatalog: false });
    };

    const approvedProposal = (command: string, entityId: string | null = null, decider = o.owner) =>
      withAdmin(
        async (c) =>
          (
            await c.query<{ id: string }>(
              `INSERT INTO ludy_kernel.proposal (org_id, kind, command, status, title, payload, eligible_approvers, authors, decided_by, decided_at, executed_command_id, legal_entity_id)
               VALUES ($1, 'finance.journal_voucher', $2, 'approved', 'T3106', '{"n": 1}', ARRAY[$3::uuid], '[]', $3::uuid, now(), gen_random_uuid(),
                       COALESCE($4::uuid, (SELECT e.id FROM ludy_kernel.legal_entity e WHERE e.org_id = $1 AND e.is_default))) RETURNING id`,
              [o.orgId, command, decider, entityId],
            )
          ).rows[0]?.id as string,
      );

    // Inserts and commits a settlement voucher with its journal entry (and optionally reverses it) as `userId` on `ludy_app`.
    const postVoucherAsUser = async (
      userId: string,
      settlementId: string,
      month: string | null,
      entityId: string = o.entity,
    ): Promise<{ voucherId: string; entryId: string }> => {
      const propId = await approvedProposal('finance.marketplace_settlement.record', entityId, userId);
      const c = appClient();
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(userId, o.orgId)]);
        const v = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_voucher (org_id, legal_entity_id, voucher_date, description, proposal_id, settlement_id, settlement_month)
           VALUES ($1, $2, '2026-10-15', 'Doi soat', $3, $4, $5) RETURNING id`,
          [o.orgId, entityId, propId, settlementId, month],
        );
        const voucherId = v.rows[0]?.id as string;
        const e = await c.query<{ id: string }>(
          `SELECT ludy_finance.post_journal_entry('2026-10-15'::date, 'Doi soat', 'finance.journal_voucher', $1::uuid, $2::jsonb, NULL::uuid, 1, $3::uuid) AS id`,
          [voucherId, ENTRY_LINES, entityId],
        );
        await c.query('COMMIT');
        return { voucherId, entryId: e.rows[0]?.id as string };
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        await c.end();
      }
    };

    const insertOnlyAsUser = async (
      userId: string,
      settlementId: string,
      month: string | null,
      entityId: string = o.entity,
    ): Promise<void> => {
      const propId = await approvedProposal('finance.marketplace_settlement.record', entityId, userId);
      const c = appClient();
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(userId, o.orgId)]);
        await c.query(
          `INSERT INTO ludy_finance.journal_voucher (org_id, legal_entity_id, voucher_date, description, proposal_id, settlement_id, settlement_month)
           VALUES ($1, $2, '2026-10-15', 'Doi soat', $3, $4, $5)`,
          [o.orgId, entityId, propId, settlementId, month],
        );
      } finally {
        await c.query('ROLLBACK').catch(() => {});
        await c.end();
      }
    };

    const reverseEntryAsUser = async (userId: string, entryId: string, entityId: string = o.entity): Promise<void> => {
      const propId = await approvedProposal('finance.journal.reverse', entityId, userId);
      const c = appClient();
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(userId, o.orgId)]);
        await c.query(
          `SELECT ludy_finance.post_journal_entry('2026-10-15'::date, 'Dao doi soat', 'kernel.proposal', $1::uuid, $2::jsonb, $3::uuid, 1, $4::uuid)`,
          [propId, MIRROR_LINES, entryId, entityId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        await c.end();
      }
    };

    // 1. Whole-settlement live slot: duplicate whole and mixing whole->monthly both fail 23505 (staff, owner, and RLS-blind branch member).
    const sWhole = randomUUID();
    const whole1 = await postVoucherAsUser(o.owner, sWhole, null);
    await expect(insertOnlyAsUser(o.owner, sWhole, null)).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_settlement_whole_uq' });
    await expect(insertOnlyAsUser(o.member, sWhole, null, branch)).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_settlement_whole_uq' });
    await expect(insertOnlyAsUser(o.owner, sWhole, '2026-10-01')).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_settlement_whole_uq' });
    await expect(insertOnlyAsUser(o.member, sWhole, '2026-10-01', branch)).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_settlement_whole_uq' });
    await expect(
      rows(
        `INSERT INTO ludy_finance.journal_voucher (org_id, voucher_date, description, proposal_id, settlement_id, settlement_month)
         VALUES ($1, '2026-10-15', 'staff', $2, $3, NULL)`,
        [o.orgId, await approvedProposal('finance.marketplace_settlement.record'), sWhole],
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_settlement_whole_uq' });

    // Reversing the whole-settlement voucher frees the slot for whole OR monthly re-posting.
    await reverseEntryAsUser(o.owner, whole1.entryId);
    const whole2 = await postVoucherAsUser(o.owner, sWhole, null);
    expect(whole2.voucherId).not.toBe(whole1.voucherId);
    await expect(insertOnlyAsUser(o.owner, sWhole, null)).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_settlement_whole_uq' });
    await reverseEntryAsUser(o.owner, whole2.entryId);
    await expect(postVoucherAsUser(o.owner, sWhole, '2026-10-01')).resolves.toMatchObject({ voucherId: expect.any(String) });

    // 2. Monthly live slots: multiple distinct months allowed, duplicate same month refused, mixing monthly->whole refused, partial reversal frees only the reversed month.
    const sMonthly = randomUUID();
    const mSep = await postVoucherAsUser(o.owner, sMonthly, '2026-09-01');
    const mOct = await postVoucherAsUser(o.owner, sMonthly, '2026-10-01');
    await expect(insertOnlyAsUser(o.owner, sMonthly, '2026-09-01')).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_settlement_month_uq' });
    await expect(insertOnlyAsUser(o.member, sMonthly, '2026-10-01', branch)).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_settlement_month_uq' });
    await expect(insertOnlyAsUser(o.owner, sMonthly, null)).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_settlement_whole_uq' });
    await expect(insertOnlyAsUser(o.member, sMonthly, null, branch)).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_settlement_whole_uq' });

    // Reverse only September: September is free, October is still held, and whole-settlement is still refused while October stands.
    await reverseEntryAsUser(o.owner, mSep.entryId);
    await expect(insertOnlyAsUser(o.owner, sMonthly, '2026-10-01')).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_settlement_month_uq' });
    await expect(insertOnlyAsUser(o.owner, sMonthly, null)).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_settlement_whole_uq' });
    const mSep2 = await postVoucherAsUser(o.owner, sMonthly, '2026-09-01');
    expect(mSep2.voucherId).not.toBe(mSep.voucherId);

    // Reverse both remaining months: now whole-settlement re-posting succeeds cleanly.
    await reverseEntryAsUser(o.owner, mSep2.entryId);
    await reverseEntryAsUser(o.owner, mOct.entryId);
    await expect(postVoucherAsUser(o.owner, sMonthly, null)).resolves.toMatchObject({ voucherId: expect.any(String) });

    // 3. Replica replication mode (ENABLE ALWAYS TRIGGER) + BEFORE UPDATE enforcement:
    // even when append_only_row is skipped in replica mode, both INSERT and UPDATE of live settlement rows are still enforced.
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL session_replication_role = replica');
        await expect(
          c.query(
            `INSERT INTO ludy_finance.journal_voucher (org_id, legal_entity_id, voucher_date, description, proposal_id, settlement_id, settlement_month)
             VALUES ($1, $2, '2026-10-15', 'replica-dup', $3, $4, NULL)`,
            [o.orgId, o.entity, randomUUID(), sMonthly],
          ),
        ).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_settlement_whole_uq' });
        await c.query('ROLLBACK');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw err;
      }

      // Live voucher UPDATE moving into an already-live settlement slot fails with 23505; updating an already-reversed row succeeds in replica mode.
      const sOther = randomUUID();
      const liveOther = await postVoucherAsUser(o.owner, sOther, '2026-11-01');
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query('SAVEPOINT sp_update_live');
        await expect(
          c.query(`UPDATE ludy_finance.journal_voucher SET settlement_id = $2, settlement_month = NULL WHERE org_id = $1 AND id = $3`, [o.orgId, sMonthly, liveOther.voucherId]),
        ).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_settlement_whole_uq' });
        await c.query('ROLLBACK TO SAVEPOINT sp_update_live');

        await expect(
          c.query(`UPDATE ludy_finance.journal_voucher SET settlement_month = '2026-09-01' WHERE org_id = $1 AND id = $2`, [o.orgId, mOct.voucherId]),
        ).resolves.toBeDefined();
      } finally {
        await c.query('ROLLBACK').catch(() => {});
      }
    });

    // 4. Concurrent writers across distinct entities serialize on the slot advisory lock, and an unposted voucher (before its entry) counts as live.
    const sRace = randomUUID();
    const [propA1, propA2, propB] = await Promise.all([
      approvedProposal('finance.marketplace_settlement.record'),
      approvedProposal('finance.marketplace_settlement.record'),
      approvedProposal('finance.marketplace_settlement.record', branch, o.member),
    ]);
    const writerA = appClient();
    const writerB = appClient();
    await Promise.all([writerA.connect(), writerB.connect()]);
    try {
      await writerA.query('BEGIN');
      await writerA.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(o.owner, o.orgId)]);
      const insertedA = await writerA.query<{ id: string }>(
        `INSERT INTO ludy_finance.journal_voucher (org_id, legal_entity_id, voucher_date, description, proposal_id, settlement_id, settlement_month)
         VALUES ($1, $2, '2026-10-15', 'Doi soat', $3, $4, '2026-10-01') RETURNING id`,
        [o.orgId, o.entity, propA1, sRace],
      );
      await writerA.query('SAVEPOINT before_entry');
      await expect(
        writerA.query(
          `INSERT INTO ludy_finance.journal_voucher (org_id, legal_entity_id, voucher_date, description, proposal_id, settlement_id, settlement_month)
           VALUES ($1, $2, '2026-10-15', 'Doi soat', $3, $4, '2026-10-01')`,
          [o.orgId, o.entity, propA2, sRace],
        ),
      ).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_settlement_month_uq' });
      await writerA.query('ROLLBACK TO SAVEPOINT before_entry');
      await writerA.query(
        `SELECT ludy_finance.post_journal_entry('2026-10-15'::date, 'Doi soat', 'finance.journal_voucher', $1::uuid, $2::jsonb, NULL::uuid, 1, $3::uuid)`,
        [insertedA.rows[0]?.id, ENTRY_LINES, o.entity],
      );

      await writerB.query('BEGIN');
      await writerB.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(o.member, o.orgId)]);
      expect((await writerB.query<{ n: number }>('SELECT count(*)::int AS n FROM ludy_finance.journal_voucher WHERE org_id = $1 AND settlement_id = $2', [o.orgId, sRace])).rows[0]?.n).toBe(0);
      let bSettled = false;
      const bAttempt = writerB
        .query(
          `INSERT INTO ludy_finance.journal_voucher (org_id, legal_entity_id, voucher_date, description, proposal_id, settlement_id, settlement_month)
           VALUES ($1, $2, '2026-10-15', 'Doi soat', $3, $4, '2026-10-01')`,
          [o.orgId, branch, propB, sRace],
        )
        .finally(() => {
          bSettled = true;
        });
      bAttempt.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(bSettled).toBe(false);

      await writerA.query('COMMIT');
      await expect(bAttempt).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_settlement_month_uq' });
      expect(bSettled).toBe(true);
    } finally {
      await Promise.all([writerA, writerB].map((c) => c.query('ROLLBACK').catch(() => {})));
      await Promise.all([writerA.end(), writerB.end()]);
    }
  });
});
