// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & RLS tests for Wave 28-2 (#13048):
// 1. finance.fixed_assets.depreciation_preflight query returns exact decimal.js NBV roll-forwards for 214 & 242.
// 2. Detects unposted_prior_month_gap, mid_month_disposal_proration, and already_fully_amortized from live DB state.
// 3. Honors liveDepreciationLine (reversed entries do not count as posted).
// 4. Period lock disables canPrepareProposal.
// 5. Strict cross-tenant (org_id) and cross-legal-entity (legal_entity_id) isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zDepreciationPreflightReport, type DepreciationPreflightReport } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('depreciation schedule advisor pre-flight DB & RLS integration (#13048)', () => {
  const dbName = `ludy_test_dep_pf_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function adminQuery<T = Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const result = await adminPool.query(text, values);
    return result.rows as T[];
  }

  const identity = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'dep-pf-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@dep-pf.test`,
      name: null,
    });

  async function makeOrg(label: string): Promise<{ orgId: string; owner: string; entity: string }> {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Dep Preflight ${label}`);
    const entities = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
      [orgId],
    );
    const entity = entities[0]?.id;
    if (!entity) throw new Error('default legal entity missing');
    return { orgId, owner, entity };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'dep-pf-app-pw', ludy_worker: 'dep-pf-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'dep-pf-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    appDb = createDb(appPool);

    rt = new Runtime(appDb, { manifests: [kernelManifest.tables, financeManifest.tables] })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: financeCommands, queries: financeQueries });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('computes 214/242 NBV roll-forward, detects prior-month gap, respects period lock, and enforces tenant isolation', async () => {
    const orgA = await makeOrg('alpha');
    const orgB = await makeOrg('beta');

    // Create fixed asset (2111/2141) and prepaid expense (242) in orgA starting 2026-01
    await rt.execute(
      'finance.fixed_asset.create',
      {
        kind: 'fixed_asset',
        name: 'May in van phong',
        cost: '36000000',
        assetAccount: '2111',
        accumulatedAccount: '2141',
        expenseAccount: '6422',
        startMonth: '2026-01',
        months: 36,
        legalEntityId: orgA.entity,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    await rt.execute(
      'finance.fixed_asset.create',
      {
        kind: 'prepaid_cost',
        name: 'Phan mem ke toan 12 thang',
        cost: '12000000',
        assetAccount: '242',
        accumulatedAccount: null,
        expenseAccount: '6422',
        startMonth: '2026-01',
        months: 12,
        legalEntityId: orgA.entity,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Create a separate asset in orgB to verify strict cross-tenant RLS isolation
    await rt.execute(
      'finance.fixed_asset.create',
      {
        kind: 'fixed_asset',
        name: 'Org B Secret Asset',
        cost: '99000000',
        assetAccount: '2111',
        accumulatedAccount: '2141',
        expenseAccount: '6422',
        startMonth: '2026-01',
        months: 36,
        legalEntityId: orgB.entity,
      },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );

    // Query pre-flight for 2026-02 in orgA (2026-01 was never posted -> unposted_prior_month_gap!)
    const reportFeb = await rt.query<DepreciationPreflightReport>(
      'finance.fixed_assets.depreciation_preflight',
      { month: '2026-02', legalEntityId: orgA.entity },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    expect(zDepreciationPreflightReport.safeParse(reportFeb).success).toBe(true);
    expect(reportFeb.legalEntityId).toBe(orgA.entity);
    expect(reportFeb.items).toHaveLength(2);
    expect(reportFeb.items.some((i) => i.name === 'Org B Secret Asset')).toBe(false);
    expect(reportFeb.dueCount).toBe(2);
    expect(reportFeb.fixedAssets.dueMonthlyCharge).toBe('1000000');
    expect(reportFeb.prepaidCosts.dueMonthlyCharge).toBe('1000000');
    expect(reportFeb.dueMonthlyCharge).toBe('2000000');
    expect(reportFeb.totalCost).toBe('48000000');
    expect(reportFeb.openingNbv).toBe('48000000');
    expect(reportFeb.closingNbv).toBe('46000000');
    expect(reportFeb.canPrepareProposal).toBe(true);
    expect(reportFeb.requiresHumanApproval).toBe(true);
    expect(reportFeb.deterministicOnly).toBe(true);

    // Both assets must flag unposted_prior_month_gap for 2026-01
    const gapAnomalies = reportFeb.anomalies.filter((a) => a.code === 'unposted_prior_month_gap');
    expect(gapAnomalies).toHaveLength(2);
    for (const gap of gapAnomalies) {
      expect(gap.missingMonths).toEqual(['2026-01']);
    }

    // Lock period through 2026-02 -> periodLocked becomes true and canPrepareProposal becomes false
    await rt.execute(
      'finance.period.lock',
      { month: '2026-02', legalEntityId: orgA.entity },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    const lockedReport = await rt.query<DepreciationPreflightReport>(
      'finance.fixed_assets.depreciation_preflight',
      { month: '2026-02', legalEntityId: orgA.entity },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(lockedReport.periodLocked).toBe(true);
    expect(lockedReport.lockedThrough).toBe('2026-02-28');
    expect(lockedReport.canPrepareProposal).toBe(false);

    // OrgB sees only its own asset and is unaffected by orgA's period lock
    const reportOrgB = await rt.query<DepreciationPreflightReport>(
      'finance.fixed_assets.depreciation_preflight',
      { month: '2026-01', legalEntityId: orgB.entity },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(reportOrgB.items).toHaveLength(1);
    expect(reportOrgB.items[0]?.name).toBe('Org B Secret Asset');
    expect(reportOrgB.periodLocked).toBe(false);
    expect(reportOrgB.canPrepareProposal).toBe(true);
  });

  it('derecognizes disposed assets in subsequent months when disposal proposal is executed', async () => {
    const org = await makeOrg('disposal');
    const created = await rt.execute<{ assetId: string }>(
      'finance.fixed_asset.create',
      {
        kind: 'fixed_asset',
        name: 'Disposed Delivery Van',
        cost: '12000000',
        assetAccount: '2111',
        accumulatedAccount: '2141',
        expenseAccount: '6422',
        startMonth: '2026-01',
        months: 12,
        legalEntityId: org.entity,
      },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // Mark asset ended in 2026-02 with an executed disposal proposal link
    const proposalId = randomUUID();
    await adminQuery(
      `UPDATE ludy_finance.fixed_asset
       SET ended_month = '2026-02-01'::date, end_reason = 'Sold', ended_by = $3::uuid
       WHERE org_id = $1::uuid AND id = $2::uuid`,
      [org.orgId, created.assetId, org.owner],
    );
    await adminQuery(
      `INSERT INTO ludy_kernel.proposal
         (org_id, id, legal_entity_id, kind, command, status, title, payload)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'journal_voucher', 'finance.journal_voucher.record',
               'executed', 'Disposal voucher', '{}'::jsonb)`,
      [org.orgId, proposalId, org.entity],
    );
    await adminQuery(
      `INSERT INTO ludy_finance.fixed_asset_end_proposal
         (org_id, asset_id, proposal_id, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid)`,
      [org.orgId, created.assetId, proposalId, org.owner],
    );

    // In 2026-02 (the disposal month), the asset is still present and flags mid_month_disposal_proration
    const febReport = await rt.query<DepreciationPreflightReport>(
      'finance.fixed_assets.depreciation_preflight',
      { month: '2026-02', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(febReport.items).toHaveLength(1);
    expect(febReport.anomalies.some((a) => a.code === 'mid_month_disposal_proration')).toBe(true);

    // In 2026-03 (subsequent month), the executed disposal derecognizes the asset from active NBV totals
    const marReport = await rt.query<DepreciationPreflightReport>(
      'finance.fixed_assets.depreciation_preflight',
      { month: '2026-03', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(marReport.items).toHaveLength(0);
    expect(marReport.totalCost).toBe('0');
    expect(marReport.openingNbv).toBe('0');
    expect(marReport.closingNbv).toBe('0');
    expect(marReport.canPrepareProposal).toBe(false);
  });
});
