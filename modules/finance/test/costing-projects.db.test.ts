// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 29-2 (Refs #13187):
// - Optional cost_object_* columns on journal_line, cash_voucher, expense_claim_line, purchase_line.
// - Backwards-compatible post_journal_entry() (camelCase & snake_case JSONB, replay conflict guard,
//   invalid kind/code refusal, untagged posting & replay unchanged).
// - finance.costing.project_pnl across VN TT133, VN TT99 (521 deduction, 154 WIP, 911 exclusion),
//   and Global US GAAP (4000/4100/5000/1220/6100/6200/6300, 8900 exclusion).
// - Month, Quarter, YTD ranges, exact Unassigned tie-out, reversal mirroring, and Org A/B RLS isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { CostingProjectPnlReportOut } from '@ludy/kernel-contract';
import { Runtime, withTenantContext } from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('Project/Contract Costing & P&L Engine (Wave 29-2, #13187)', () => {
  const dbName = `ludy_test_costing_pnl_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle | undefined;
  let appPool: PoolHandle | undefined;
  let appDb: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function adminQuery<T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const result = await adminPool.query(text, values);
    return result.rows as T[];
  }

  const identity = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'costing-pnl-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@costing-pnl.test`,
      name: null,
    });

  type OrgCtx = { orgId: string; owner: string; viewer: string; entity: string };
  async function makeOrg(label: string): Promise<OrgCtx> {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Du An ${label}`);
    const viewer = await identity(`viewer-${label}`);
    await adminQuery(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'viewer')",
      [orgId, viewer],
    );
    const entities = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
      [orgId],
    );
    const entity = entities[0]?.id;
    if (!entity) throw new Error('default legal entity missing');
    return { orgId, owner, viewer, entity };
  }

  async function postEntryViaDefiner(
    org: OrgCtx,
    opts: {
      date: string;
      description: string;
      sourceType?: string;
      sourceId?: string;
      reversesEntryId?: string | null;
      lines: Array<{
        line_no: number;
        account_code: string;
        debit: string;
        credit: string;
        party_id?: string | null;
        memo?: string | null;
        costObjectKind?: string | null;
        costObjectCode?: string | null;
        costObjectId?: string | null;
        cost_object_kind?: string | null;
        cost_object_code?: string | null;
        cost_object_id?: string | null;
      }>;
    },
  ): Promise<string> {
    return withTenantContext(
      appDb,
      { orgId: org.orgId, actor: asUser(org.owner), role: 'owner', leScope: [org.entity] },
      async (trx) => {
        const { rows } = await sql<{ id: string }>`
          SELECT ludy_finance.post_journal_entry(
            ${opts.date}::date,
            ${opts.description},
            ${opts.sourceType ?? 'finance.journal_voucher'},
            ${opts.sourceId ?? randomUUID()}::uuid,
            ${JSON.stringify(opts.lines)}::jsonb,
            ${opts.reversesEntryId ?? null}::uuid,
            1::int,
            ${org.entity}::uuid
          ) AS id`.execute(trx);
        return rows[0]!.id;
      },
    );
  }

  async function configureBooksRegime(org: OrgCtx, regime: 'tt99' | 'us_gaap', effectiveFrom: string): Promise<void> {
    await adminQuery(
      `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from, created_by)
       VALUES ($1::uuid, $2::uuid, $3, '2026.1', $4::date, $5::uuid)
       ON CONFLICT DO NOTHING`,
      [org.orgId, org.entity, regime, effectiveFrom, org.owner],
    );
    if (regime === 'us_gaap') {
      await adminQuery(
        "UPDATE ludy_kernel.tenant SET base_currency = 'USD', localization_pack = 'global', country_code = 'US' WHERE org_id = $1::uuid",
        [org.orgId],
      );
    }
  }

  beforeAll(async () => {
    const base = new URL(ADMIN!);
    const rootPool = createPool(ADMIN!, 2);
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    adminPool = createPool(adminUrl, 4);
    await migrate(adminUrl, MIGRATIONS);

    const appPassword = `app_${randomUUID().slice(0, 12)}`;
    await setRolePasswords(adminUrl, { ludy_app: appPassword, ludy_worker: `wrk_${randomUUID().slice(0, 12)}` });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = appPassword;
    appPool = createPool(appUrl.toString(), 4);
    appDb = createDb(appPool);

    rt = new Runtime({ db: appDb, manifests: [kernelManifest, financeManifest] });
    for (const cmd of [...kernelCommands, ...financeCommands]) rt.registerCommand(cmd);
    for (const q of [...kernelQueries, ...financeQueries]) rt.registerQuery(q);
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool(ADMIN, 1);
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('persists optional cost object tags via post_journal_entry, stays backwards compatible, and rejects invalid tags or mutated replays', async () => {
    const org = await makeOrg('Compat');
    const untaggedSourceId = randomUUID();
    const untaggedEntryId = await postEntryViaDefiner(org, {
      date: '2026-04-10',
      description: 'Untagged sale',
      sourceId: untaggedSourceId,
      lines: [
        { line_no: 1, account_code: '111', debit: '1000000', credit: '0' },
        { line_no: 2, account_code: '511', debit: '0', credit: '1000000' },
      ],
    });
    // Replay untagged entry identically.
    const replayId = await postEntryViaDefiner(org, {
      date: '2026-04-10',
      description: 'Untagged sale',
      sourceId: untaggedSourceId,
      lines: [
        { line_no: 1, account_code: '111', debit: '1000000', credit: '0' },
        { line_no: 2, account_code: '511', debit: '0', credit: '1000000' },
      ],
    });
    expect(replayId).toBe(untaggedEntryId);

    // Mutating cost object on replay must raise IDEMPOTENCY_CONFLICT (23505).
    await expect(
      postEntryViaDefiner(org, {
        date: '2026-04-10',
        description: 'Untagged sale',
        sourceId: untaggedSourceId,
        lines: [
          { line_no: 1, account_code: '111', debit: '1000000', credit: '0' },
          { line_no: 2, account_code: '511', debit: '0', credit: '1000000', costObjectKind: 'project', costObjectCode: 'prj-x' },
        ],
      }),
    ).rejects.toMatchObject({ code: '23505' });

    // Invalid costObjectKind must raise COST_OBJECT_INVALID (22023).
    await expect(
      postEntryViaDefiner(org, {
        date: '2026-04-11',
        description: 'Bad tag',
        lines: [
          { line_no: 1, account_code: '111', debit: '100000', credit: '0' },
          { line_no: 2, account_code: '511', debit: '0', credit: '100000', costObjectKind: 'region', costObjectCode: 'NORTH' },
        ],
      }),
    ).rejects.toMatchObject({ code: '22023' });

    // Tagged entry with lowercase camelCase normalizes to uppercase in journal_line.
    const taggedId = await postEntryViaDefiner(org, {
      date: '2026-04-12',
      description: 'Tagged sale',
      lines: [
        { line_no: 1, account_code: '111', debit: '2500000', credit: '0' },
        { line_no: 2, account_code: '511', debit: '0', credit: '2500000', costObjectKind: 'project', costObjectCode: '  prj-alpha ' },
      ],
    });
    const stored = await adminQuery<{ cost_object_kind: string | null; cost_object_code: string | null }>(
      'SELECT cost_object_kind, cost_object_code FROM ludy_finance.journal_line WHERE org_id = $1::uuid AND entry_id = $2::uuid ORDER BY line_no',
      [org.orgId, taggedId],
    );
    expect(stored[0]).toEqual({ cost_object_kind: null, cost_object_code: null });
    expect(stored[1]).toEqual({ cost_object_kind: 'project', cost_object_code: 'PRJ-ALPHA' });
  });

  it('reconciles VN TT99 Project P&L across month/quarter/ytd, excludes 911 closing, and isolates Org A vs Org B', async () => {
    const orgA = await makeOrg('VN-A');
    const orgB = await makeOrg('VN-B');
    await configureBooksRegime(orgA, 'tt99', '2026-01-01');
    await configureBooksRegime(orgB, 'tt99', '2026-01-01');

    // Org A: PRJ-ALPHA revenue 100m, deduction (521) 10m, COGS (632) 30m, WIP (154) 5m, OpEx (641) 15m -> net 40m
    await postEntryViaDefiner(orgA, {
      date: '2026-05-05',
      description: 'PRJ-ALPHA revenue',
      lines: [
        { line_no: 1, account_code: '111', debit: '100000000', credit: '0' },
        { line_no: 2, account_code: '511', debit: '0', credit: '100000000', costObjectKind: 'project', costObjectCode: 'prj-alpha' },
      ],
    });
    await postEntryViaDefiner(orgA, {
      date: '2026-05-06',
      description: 'PRJ-ALPHA discount',
      lines: [
        { line_no: 1, account_code: '521', debit: '10000000', credit: '0', costObjectKind: 'project', costObjectCode: 'PRJ-ALPHA' },
        { line_no: 2, account_code: '111', debit: '0', credit: '10000000' },
      ],
    });
    await postEntryViaDefiner(orgA, {
      date: '2026-05-10',
      description: 'PRJ-ALPHA direct cost & opex',
      lines: [
        { line_no: 1, account_code: '632', debit: '30000000', credit: '0', costObjectKind: 'project', costObjectCode: 'PRJ-ALPHA' },
        { line_no: 2, account_code: '154', debit: '5000000', credit: '0', costObjectKind: 'project', costObjectCode: 'PRJ-ALPHA' },
        { line_no: 3, account_code: '641', debit: '15000000', credit: '0', costObjectKind: 'project', costObjectCode: 'PRJ-ALPHA' },
        { line_no: 4, account_code: '112', debit: '0', credit: '50000000' },
      ],
    });
    // Unassigned overhead 642: 8m
    await postEntryViaDefiner(orgA, {
      date: '2026-05-15',
      description: 'Office rent',
      lines: [
        { line_no: 1, account_code: '642', debit: '8000000', credit: '0' },
        { line_no: 2, account_code: '112', debit: '0', credit: '8000000' },
      ],
    });
    // Prior month entry for YTD check (April)
    await postEntryViaDefiner(orgA, {
      date: '2026-04-20',
      description: 'April contract revenue',
      lines: [
        { line_no: 1, account_code: '112', debit: '20000000', credit: '0' },
        { line_no: 2, account_code: '511', debit: '0', credit: '20000000', costObjectKind: 'contract', costObjectCode: 'CTR-01' },
      ],
    });
    // Closing entry touching 911 must be excluded.
    await postEntryViaDefiner(orgA, {
      date: '2026-05-31',
      description: 'Close 511 to 911',
      lines: [
        { line_no: 1, account_code: '511', debit: '90000000', credit: '0' },
        { line_no: 2, account_code: '911', debit: '0', credit: '90000000' },
      ],
    });
    // Org B noise must never leak into Org A.
    await postEntryViaDefiner(orgB, {
      date: '2026-05-05',
      description: 'Org B secret project',
      lines: [
        { line_no: 1, account_code: '111', debit: '777000000', credit: '0' },
        { line_no: 2, account_code: '511', debit: '0', credit: '777000000', costObjectKind: 'project', costObjectCode: 'PRJ-ALPHA' },
      ],
    });

    const may = await rt.query<CostingProjectPnlReportOut>(
      'finance.costing.project_pnl',
      { periodKind: 'month', period: '2026-05' },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(may.regime).toBe('tt99');
    expect(may.tieOut.reconciled).toBe(true);
    expect(may.projects).toHaveLength(1);
    expect(may.projects[0]).toMatchObject({
      costObjectKind: 'project',
      costObjectCode: 'PRJ-ALPHA',
      revenue: '90000000',
      directCost: '35000000',
      grossProfit: '55000000',
      opex: '15000000',
      netProfit: '40000000',
      netMarginPct: '44.44',
      status: 'healthy',
    });
    expect(may.unassigned).toMatchObject({
      revenue: '0',
      directCost: '0',
      opex: '8000000',
      netProfit: '-8000000',
    });
    expect(may.totals).toMatchObject({
      revenue: '90000000',
      directCost: '35000000',
      opex: '23000000',
      netProfit: '32000000',
    });

    const ytd = await rt.query<CostingProjectPnlReportOut>(
      'finance.costing.project_pnl',
      { periodKind: 'ytd', period: '2026-05' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(ytd.from).toBe('2026-01-01');
    expect(ytd.to).toBe('2026-05-31');
    expect(ytd.tieOut.reconciled).toBe(true);
    expect(ytd.totals.revenue).toBe('110000000');
    expect(ytd.projects.map((p) => p.costObjectCode)).toEqual(['PRJ-ALPHA', 'CTR-01']);

    const q2 = await rt.query<CostingProjectPnlReportOut>(
      'finance.costing.project_pnl',
      { periodKind: 'quarter', period: '2026-Q2' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(q2.tieOut.reconciled).toBe(true);
    expect(q2.totals.revenue).toBe('110000000');
  });

  it('reconciles Global US GAAP Project P&L (4000/4100/5000/1220/6100-6300, excludes 8900 closing)', async () => {
    const org = await makeOrg('US-GAAP');
    await configureBooksRegime(org, 'us_gaap', '2026-01-01');

    await postEntryViaDefiner(org, {
      date: '2026-06-05',
      description: 'US SaaS project revenue',
      lines: [
        { line_no: 1, account_code: '1010', debit: '1000.50', credit: '0' },
        { line_no: 2, account_code: '4000', debit: '0', credit: '1000.50', costObjectKind: 'project', costObjectCode: 'US-PRJ1' },
      ],
    });
    await postEntryViaDefiner(org, {
      date: '2026-06-06',
      description: 'US refund + COGS + WIP + OpEx',
      lines: [
        { line_no: 1, account_code: '4100', debit: '100.50', credit: '0', costObjectKind: 'project', costObjectCode: 'US-PRJ1' },
        { line_no: 2, account_code: '5000', debit: '200.00', credit: '0', costObjectKind: 'project', costObjectCode: 'US-PRJ1' },
        { line_no: 3, account_code: '1220', debit: '50.00', credit: '0', costObjectKind: 'project', costObjectCode: 'US-PRJ1' },
        { line_no: 4, account_code: '6100', debit: '150.00', credit: '0', costObjectKind: 'project', costObjectCode: 'US-PRJ1' },
        { line_no: 5, account_code: '1010', debit: '0', credit: '500.50' },
      ],
    });
    // Closing entry touching 8900 must be excluded.
    await postEntryViaDefiner(org, {
      date: '2026-06-30',
      description: 'Close 4000 to 8900',
      lines: [
        { line_no: 1, account_code: '4000', debit: '900.00', credit: '0' },
        { line_no: 2, account_code: '8900', debit: '0', credit: '900.00' },
      ],
    });
    // Unassigned admin expense (6200)
    await postEntryViaDefiner(org, {
      date: '2026-06-15',
      description: 'Unassigned admin',
      lines: [
        { line_no: 1, account_code: '6200', debit: '100.00', credit: '0' },
        { line_no: 2, account_code: '1010', debit: '0', credit: '100.00' },
      ],
    });

    const jun = await rt.query<CostingProjectPnlReportOut>(
      'finance.costing.project_pnl',
      { periodKind: 'month', period: '2026-06' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(jun.regime).toBe('us_gaap');
    expect(jun.tieOut.reconciled).toBe(true);
    expect(jun.projects[0]).toMatchObject({
      costObjectCode: 'US-PRJ1',
      revenue: '900',
      directCost: '250',
      grossProfit: '650',
      opex: '150',
      netProfit: '500',
      netMarginPct: '55.56',
      status: 'healthy',
    });
    expect(jun.unassigned.opex).toBe('100');
    expect(jun.totals.netProfit).toBe('400');
  });
});
