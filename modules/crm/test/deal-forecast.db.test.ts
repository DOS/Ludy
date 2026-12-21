// SPDX-License-Identifier: AGPL-3.0-only
// Database and unit tests for dedicated Deals Analytics and weighted revenue forecast (#11029).
// Verifies decimal.js weighted pipeline by stage, Vietnam-timezone monthly bucketing (overdue, current + next 5 months,
// later, unscheduled), per-owner breakdown, period windows (30/90/365/all), optional owner filter, empty-org state,
// and strict cross-org tenant isolation across owner/member/viewer roles.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday, type Deal, type DealForecast, type PipelineStage } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { computeDealForecast, crmCommands, crmManifest, crmQueries, forecastMonthSequence } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

function addMonthsIsoDate(todayVn: string, monthOffset: number, day: number): string {
  const year = Number(todayVn.slice(0, 4));
  const month = Number(todayVn.slice(5, 7));
  const dt = new Date(Date.UTC(year, month - 1 + monthOffset, day));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDaysIsoDate(todayVn: string, dayOffset: number): string {
  const year = Number(todayVn.slice(0, 4));
  const month = Number(todayVn.slice(5, 7));
  const day = Number(todayVn.slice(8, 10));
  const dt = new Date(Date.UTC(year, month - 1, day + dayOffset));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

describe('forecastMonthSequence & computeDealForecast (#11029)', () => {
  it('computes 6-month sequences across year rollovers and leap-year February boundaries', () => {
    expect(forecastMonthSequence('2026-11-15')).toEqual({
      months: ['2026-11', '2026-12', '2027-01', '2027-02', '2027-03', '2027-04'],
      lastMonthEnd: '2027-04-30',
    });
    expect(forecastMonthSequence('2027-09-01')).toEqual({
      months: ['2027-09', '2027-10', '2027-11', '2027-12', '2028-01', '2028-02'],
      lastMonthEnd: '2028-02-29',
    });
  });

  it('computes exact decimal.js weighted totals beyond JS safe integer and preserves later/unscheduled buckets', () => {
    const s1 = '00000000-0000-4000-8000-000000000001';
    const s2 = '00000000-0000-4000-8000-000000000002';
    const sWon = '00000000-0000-4000-8000-000000000003';
    const ownerA = '00000000-0000-4000-8000-0000000000a1';
    const ownerB = '00000000-0000-4000-8000-0000000000b2';
    const stages: PipelineStage[] = [
      { id: s1, name: 'Mới', kind: 'open', position: 1, winProbability: 33 },
      { id: s2, name: 'Thương lượng', kind: 'open', position: 2, winProbability: 75 },
      { id: sWon, name: 'Thắng', kind: 'won', position: 3, winProbability: 100 },
    ];

    const result = computeDealForecast({
      days: 90,
      ownerUserId: null,
      todayVn: '2026-12-21',
      stages,
      rows: [
        // Exceeds JS Number.MAX_SAFE_INTEGER to prove decimal.js arithmetic
        { stage_kind: 'open', stage_id: s1, owner_user_id: ownerA, bucket_key: '2026-12', deal_count: 1, raw_amount: '900719925474099300.00' },
        { stage_kind: 'open', stage_id: s2, owner_user_id: ownerB, bucket_key: 'overdue', deal_count: 2, raw_amount: '1000000.33' },
        { stage_kind: 'open', stage_id: s2, owner_user_id: null, bucket_key: 'later', deal_count: 1, raw_amount: '2000000.00' },
        { stage_kind: 'open', stage_id: s1, owner_user_id: null, bucket_key: 'unscheduled', deal_count: 1, raw_amount: '300000.00' },
        { stage_kind: 'won', stage_id: sWon, owner_user_id: ownerB, bucket_key: 'closed', deal_count: 1, raw_amount: '5000000.00' },
      ],
      ownerNames: new Map([
        [ownerA, 'Lan Nguyen'],
        [ownerB, 'Minh Tran'],
      ]),
    });

    // 900719925474099300 * 33 / 100 = 297237575406452769
    // + 300000 * 33 / 100 = 99000 -> s1 weighted = 297237575406551769
    // s2: 1000000.33 * 0.75 = 750000.2475 -> rounded 750000.25; 2000000 * 0.75 = 1500000 -> s2 weighted = 2250000.25
    expect(result.pipelineByStage[0]).toMatchObject({
      stageId: s1,
      count: 2,
      rawValue: '900719925474399300',
      weightedValue: '297237575406551769',
    });
    expect(result.pipelineByStage[1]).toMatchObject({
      stageId: s2,
      count: 3,
      rawValue: '3000000.33',
      weightedValue: '2250000.25',
    });
    expect(result.totals.openCount).toBe(5);
    expect(result.totals.overdueCount).toBe(2);
    expect(result.totals.overdueValue).toBe('1000000.33');
    expect(result.totals.wonCount).toBe(1);
    expect(result.totals.wonValue).toBe('5000000');
    expect(result.totals.winRatePct).toBe(100);
    // Buckets: overdue + 6 months + later + unscheduled = 9
    expect(result.forecastByMonth.map((b) => b.key)).toEqual([
      'overdue',
      '2026-12',
      '2027-01',
      '2027-02',
      '2027-03',
      '2027-04',
      '2027-05',
      'later',
      'unscheduled',
    ]);
    // Owner sorting: weightedForecast desc -> ownerA, unassigned (1599000), ownerB (750000.25)
    expect(result.ownerBreakdown.map((o) => o.ownerUserId)).toEqual([ownerA, null, ownerB]);
    expect(result.ownerBreakdown[0]?.ownerName).toBe('Lan Nguyen');
    expect(result.ownerBreakdown[1]?.ownerName).toBeNull();
    expect(result.ownerBreakdown[2]?.winRatePct).toBe(100);
  });
});

suite('crm.deal.forecast on PostgreSQL (#11029)', () => {
  const dbName = `ludy_test_crm_forecast_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const identity = (name: string, displayName: string | null = null) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@forecast.test`,
      name: displayName,
    });

  async function org(locale?: { localizationPack?: 'vn' | 'global'; countryCode?: string; baseCurrency?: string }) {
    const owner = await identity('owner', 'Owner Rep');
    const { orgId } = await createOrg(rt, asUser(owner), `Forecast Org ${randomUUID().slice(0, 6)}`, undefined, 'company', locale);
    const member = await identity('member', 'Member Rep');
    const viewer = await identity('viewer', 'Viewer Rep');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')",
      [orgId, member, viewer],
    );
    return { orgId, owner, member, viewer };
  }

  type OrgCtx = Awaited<ReturnType<typeof org>>;

  const exec = <T>(o: OrgCtx, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });

  beforeAll(async () => {
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appPool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('returns zeroed forecast cleanly for an empty org before and after pipeline setup', async () => {
    const emptyOrg = await org();
    const beforeSetup = await rt.query<DealForecast>('crm.deal.forecast', {}, { actor: asUser(emptyOrg.viewer), orgId: emptyOrg.orgId });
    expect(beforeSetup.days).toBe(90);
    expect(beforeSetup.ownerUserId).toBeNull();
    expect(beforeSetup.currency).toBe('VND');
    expect(beforeSetup.pipelineByStage).toEqual([]);
    expect(beforeSetup.ownerBreakdown).toEqual([]);
    expect(beforeSetup.totals).toMatchObject({
      openCount: 0,
      openValue: '0',
      weightedOpenValue: '0',
      overdueCount: 0,
      overdueValue: '0',
      wonCount: 0,
      wonValue: '0',
      lostCount: 0,
      lostValue: '0',
      winRatePct: null,
      avgOpenDealSize: '0',
    });
    // Overdue + 6 monthly buckets + unscheduled = 8 (no `later` bucket when empty)
    expect(beforeSetup.forecastByMonth).toHaveLength(8);

    const stages = await exec<PipelineStage[]>(emptyOrg, 'crm.pipeline.setup', {});
    const afterSetup = await rt.query<DealForecast>('crm.deal.forecast', { days: null }, { actor: asUser(emptyOrg.owner), orgId: emptyOrg.orgId });
    expect(afterSetup.days).toBeNull();
    expect(afterSetup.pipelineByStage).toHaveLength(stages.filter((s) => s.kind === 'open').length);
    expect(afterSetup.pipelineByStage.every((s) => s.count === 0 && s.rawValue === '0' && s.weightedValue === '0')).toBe(true);
  });

  it('computes weighted forecast by stage, monthly buckets, owner breakdown, period windows, custom probabilities, and cross-org isolation', async () => {
    const orgA = await org();
    const orgB = await org();
    const todayVn = vietnamToday();
    const { months } = forecastMonthSequence(todayVn);

    const stagesA = await exec<PipelineStage[]>(orgA, 'crm.pipeline.setup', {});
    const stagesB = await exec<PipelineStage[]>(orgB, 'crm.pipeline.setup', {});

    const openA = stagesA.filter((s) => s.kind === 'open');
    const sNew = openA[0]!; // default 10%
    const sQuote = openA[2]!; // default 50%
    const sWon = stagesA.find((s) => s.kind === 'won')!;
    const sLost = stagesA.find((s) => s.kind === 'lost')!;

    // Customize sQuote probability to 60% to verify explicit win_probability overrides default
    await exec<PipelineStage[]>(orgA, 'crm.stage.set_probability', { stageId: sQuote.id, winProbability: 60 });

    const partyA = await exec<{ partyId: string }>(orgA, 'kernel.party.create', { kind: 'organization', name: 'Cong Ty A' });
    const partyB = await exec<{ partyId: string }>(orgB, 'kernel.party.create', { kind: 'organization', name: 'Cong Ty B' });

    const overdueDate = addDaysIsoDate(todayVn, -3);
    const currentMonthDate = todayVn;
    const plus2MonthDate = addMonthsIsoDate(todayVn, 2, 15);
    const laterDate = addMonthsIsoDate(todayVn, 8, 10);

    // Open deals in Org A:
    // 1. owner, sNew (10%), overdue, 10,000,000.50 -> weighted 1,000,000.05
    await exec<Deal>(orgA, 'crm.deal.create', {
      partyId: partyA.partyId,
      title: 'Overdue Deal',
      amount: '10000000.50',
      expectedClose: overdueDate,
      stageId: sNew.id,
      ownerUserId: orgA.owner,
    });
    // 2. member, sQuote (60%), current month, 20,000,000.00 -> weighted 12,000,000
    await exec<Deal>(orgA, 'crm.deal.create', {
      partyId: partyA.partyId,
      title: 'Current Month Deal',
      amount: '20000000.00',
      expectedClose: currentMonthDate,
      stageId: sQuote.id,
      ownerUserId: orgA.member,
    });
    // 3. member, sQuote (60%), +2 months, 5,000,000.00 -> weighted 3,000,000
    await exec<Deal>(orgA, 'crm.deal.create', {
      partyId: partyA.partyId,
      title: 'Plus Two Months Deal',
      amount: '5000000.00',
      expectedClose: plus2MonthDate,
      stageId: sQuote.id,
      ownerUserId: orgA.member,
    });
    // 4. unassigned, sNew (10%), later (+8 months), 8,000,000.00 -> weighted 800,000
    await exec<Deal>(orgA, 'crm.deal.create', {
      partyId: partyA.partyId,
      title: 'Far Horizon Deal',
      amount: '8000000.00',
      expectedClose: laterDate,
      stageId: sNew.id,
      ownerUserId: null,
    });
    // 5. owner, sNew (10%), unscheduled (null close), 2,000,000.00 -> weighted 200,000
    await exec<Deal>(orgA, 'crm.deal.create', {
      partyId: partyA.partyId,
      title: 'Unscheduled Deal',
      amount: '2000000.00',
      expectedClose: null,
      stageId: sNew.id,
      ownerUserId: orgA.owner,
    });

    // Closed deals in Org A:
    // 6. owner, won recent (5 days ago), 15,000,000
    const dWonRecent = await exec<Deal>(orgA, 'crm.deal.create', {
      partyId: partyA.partyId,
      title: 'Won Recent',
      amount: '15000000.00',
      expectedClose: todayVn,
      stageId: sNew.id,
      ownerUserId: orgA.owner,
    });
    await exec<Deal>(orgA, 'crm.deal.move', { dealId: dWonRecent.id, version: dWonRecent.version, stageId: sWon.id });
    await adminPool.query("UPDATE ludy_crm.deal SET closed_at = now() - interval '5 days' WHERE org_id = $1 AND id = $2", [orgA.orgId, dWonRecent.id]);

    // 7. member, lost 60 days ago (excluded from 30d, included in 90d), 4,000,000
    const dLost60 = await exec<Deal>(orgA, 'crm.deal.create', {
      partyId: partyA.partyId,
      title: 'Lost 60d Ago',
      amount: '4000000.00',
      expectedClose: todayVn,
      stageId: sNew.id,
      ownerUserId: orgA.member,
    });
    await exec<Deal>(orgA, 'crm.deal.move', { dealId: dLost60.id, version: dLost60.version, stageId: sLost.id, lostReason: 'Budget' });
    await adminPool.query("UPDATE ludy_crm.deal SET closed_at = now() - interval '60 days' WHERE org_id = $1 AND id = $2", [orgA.orgId, dLost60.id]);

    // 8. owner, won 400 days ago (excluded from 30/90/365, included in days=null), 9,000,000
    const dWonOld = await exec<Deal>(orgA, 'crm.deal.create', {
      partyId: partyA.partyId,
      title: 'Won 400d Ago',
      amount: '9000000.00',
      expectedClose: todayVn,
      stageId: sNew.id,
      ownerUserId: orgA.owner,
    });
    await exec<Deal>(orgA, 'crm.deal.move', { dealId: dWonOld.id, version: dWonOld.version, stageId: sWon.id });
    await adminPool.query("UPDATE ludy_crm.deal SET closed_at = now() - interval '400 days' WHERE org_id = $1 AND id = $2", [orgA.orgId, dWonOld.id]);

    // Seed Org B deal to ensure zero cross-org bleed
    await exec<Deal>(orgB, 'crm.deal.create', {
      partyId: partyB.partyId,
      title: 'Org B Secret Deal',
      amount: '999999999.00',
      expectedClose: todayVn,
      stageId: stagesB[0]!.id,
      ownerUserId: orgB.owner,
    });

    // Viewer can read Org A 30d forecast
    const f30 = await rt.query<DealForecast>('crm.deal.forecast', { days: 30 }, { actor: asUser(orgA.viewer), orgId: orgA.orgId });
    expect(f30.days).toBe(30);
    expect(f30.asOfDate).toBe(todayVn);
    expect(f30.totals).toEqual({
      openCount: 5,
      openValue: '45000000.5',
      weightedOpenValue: '17000000.05',
      overdueCount: 1,
      overdueValue: '10000000.5',
      wonCount: 1,
      wonValue: '15000000',
      lostCount: 0,
      lostValue: '0',
      winRatePct: 100,
      avgOpenDealSize: '9000000.1',
    });

    // Stage breakdown: sNew (3 deals, 20000000.5 raw, 2000000.05 weighted), sQuote (2 deals, 25000000 raw, 15000000 weighted)
    const stageNewRow = f30.pipelineByStage.find((s) => s.stageId === sNew.id)!;
    const stageQuoteRow = f30.pipelineByStage.find((s) => s.stageId === sQuote.id)!;
    expect(stageNewRow).toMatchObject({ winProbability: 10, count: 3, rawValue: '20000000.5', weightedValue: '2000000.05' });
    expect(stageQuoteRow).toMatchObject({ winProbability: 60, count: 2, rawValue: '25000000', weightedValue: '15000000' });

    // Monthly buckets: overdue + 6 months + later + unscheduled
    const bucketByKey = new Map(f30.forecastByMonth.map((b) => [b.key, b]));
    expect(bucketByKey.get('overdue')).toMatchObject({ count: 1, rawValue: '10000000.5', weightedValue: '1000000.05' });
    expect(bucketByKey.get(months[0]!)).toMatchObject({ count: 1, rawValue: '20000000', weightedValue: '12000000' });
    expect(bucketByKey.get(months[2]!)).toMatchObject({ count: 1, rawValue: '5000000', weightedValue: '3000000' });
    expect(bucketByKey.get('later')).toMatchObject({ count: 1, rawValue: '8000000', weightedValue: '800000' });
    expect(bucketByKey.get('unscheduled')).toMatchObject({ count: 1, rawValue: '2000000', weightedValue: '200000' });

    // 90d window includes the 60d-ago lost deal
    const f90 = await rt.query<DealForecast>('crm.deal.forecast', { days: 90 }, { actor: asUser(orgA.member), orgId: orgA.orgId });
    expect(f90.totals.wonCount).toBe(1);
    expect(f90.totals.lostCount).toBe(1);
    expect(f90.totals.lostValue).toBe('4000000');
    expect(f90.totals.winRatePct).toBe(50);
    // Owner breakdown ordered by weightedForecast desc: member (15M), owner (1.2M), unassigned (0.8M)
    expect(f90.ownerBreakdown).toEqual([
      {
        ownerUserId: orgA.member,
        ownerName: 'Member Rep',
        openCount: 2,
        openValue: '25000000',
        weightedForecast: '15000000',
        wonCount: 0,
        wonValue: '0',
        lostCount: 1,
        lostValue: '4000000',
        winRatePct: 0,
      },
      {
        ownerUserId: orgA.owner,
        ownerName: 'Owner Rep',
        openCount: 2,
        openValue: '12000000.5',
        weightedForecast: '1200000.05',
        wonCount: 1,
        wonValue: '15000000',
        lostCount: 0,
        lostValue: '0',
        winRatePct: 100,
      },
      {
        ownerUserId: null,
        ownerName: null,
        openCount: 1,
        openValue: '8000000',
        weightedForecast: '800000',
        wonCount: 0,
        wonValue: '0',
        lostCount: 0,
        lostValue: '0',
        winRatePct: null,
      },
    ]);

    // All-time (days: null) includes the 400d-ago won deal
    const fAll = await rt.query<DealForecast>('crm.deal.forecast', { days: null }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(fAll.totals.wonCount).toBe(2);
    expect(fAll.totals.wonValue).toBe('24000000');
    expect(fAll.totals.lostCount).toBe(1);
    expect(fAll.totals.winRatePct).toBe(66.7);

    // Optional ownerUserId filter narrows everything to that owner
    const fMember = await rt.query<DealForecast>(
      'crm.deal.forecast',
      { days: 90, ownerUserId: orgA.member },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(fMember.ownerUserId).toBe(orgA.member);
    expect(fMember.totals).toMatchObject({
      openCount: 2,
      openValue: '25000000',
      weightedOpenValue: '15000000',
      overdueCount: 0,
      wonCount: 0,
      lostCount: 1,
      winRatePct: 0,
    });
    expect(fMember.ownerBreakdown).toHaveLength(1);
    expect(fMember.ownerBreakdown[0]?.ownerUserId).toBe(orgA.member);

    // Org B stays strictly isolated from Org A
    const fOrgB = await rt.query<DealForecast>('crm.deal.forecast', { days: 90 }, { actor: asUser(orgB.owner), orgId: orgB.orgId });
    expect(fOrgB.totals.openCount).toBe(1);
    expect(fOrgB.totals.openValue).toBe('999999999');
  });

  it('uses org base_currency for USD Global Mode orgs and excludes other-currency deals from sums (#11193)', async () => {
    const usdOrg = await org({ localizationPack: 'global', countryCode: 'US', baseCurrency: 'USD' });
    const todayVn = vietnamToday();
    const stages = await exec<PipelineStage[]>(usdOrg, 'crm.pipeline.setup', {});
    const openStage = stages.find((s) => s.kind === 'open')!; // 10%
    const wonStage = stages.find((s) => s.kind === 'won')!;
    const party = await exec<{ partyId: string }>(usdOrg, 'kernel.party.create', { kind: 'organization', name: 'Acme US Inc' });

    const dUsdOpen = await exec<Deal>(usdOrg, 'crm.deal.create', {
      partyId: party.partyId,
      title: 'US Annual Plan',
      amount: '1200.50',
      expectedClose: todayVn,
      stageId: openStage.id,
      ownerUserId: usdOrg.owner,
    });
    expect(dUsdOpen.currency).toBe('USD');

    const dUsdWon = await exec<Deal>(usdOrg, 'crm.deal.create', {
      partyId: party.partyId,
      title: 'US Onboarding',
      amount: '500.25',
      expectedClose: todayVn,
      stageId: openStage.id,
      ownerUserId: usdOrg.owner,
    });
    await exec<Deal>(usdOrg, 'crm.deal.move', { dealId: dUsdWon.id, version: dUsdWon.version, stageId: wonStage.id });

    // Mixed-currency EUR deal must never be added into USD totals.
    const dEurOpen = await exec<Deal>(usdOrg, 'crm.deal.create', {
      partyId: party.partyId,
      title: 'EU Expansion',
      amount: '9000.00',
      currency: 'EUR',
      expectedClose: todayVn,
      stageId: openStage.id,
      ownerUserId: usdOrg.owner,
    });
    expect(dEurOpen.currency).toBe('EUR');

    const forecast = await rt.query<DealForecast>('crm.deal.forecast', { days: 90 }, { actor: asUser(usdOrg.owner), orgId: usdOrg.orgId });
    expect(forecast.currency).toBe('USD');
    expect(forecast.otherCurrencyCount).toBe(1);
    expect(forecast.otherCurrencies).toEqual(['EUR']);
    expect(forecast.totals).toMatchObject({
      openCount: 1,
      openValue: '1200.5',
      weightedOpenValue: '120.05',
      wonCount: 1,
      wonValue: '500.25',
      lostCount: 0,
      lostValue: '0',
    });
  });
});
