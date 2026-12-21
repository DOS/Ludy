// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for CRM pipeline conversion funnel, lost-reason analytics, and zero-PII Dy insight source (#9084).
// Verifies 30/90/365d windows, NUMERIC decimal precision, avg cycle days, RLS cross-org isolation, role gates, and zero PII disclosure.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, DealAnalytics, PipelineStage } from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries, type DealInsightsSourceOutput } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('crm.deal.analytics on PostgreSQL (#9084)', () => {
  const dbName = `ludy_test_crm_analytics_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let workerPool: PoolHandle;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });

  async function org(locale?: { localizationPack?: 'vn' | 'global'; countryCode?: string; baseCurrency?: string }) {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Analytics Org ${randomUUID().slice(0, 6)}`, undefined, 'company', locale);
    const member = await identity('member');
    const viewer = await identity('viewer');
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
    const worker = new URL(adminUrl);
    worker.username = 'ludy_worker';
    worker.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: worker.toString(), max: 2 });
    const workerDb = createDb(workerPool);
    workerRt = new Runtime(workerDb, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  });

  afterAll(async () => {
    await workerPool?.end();
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('computes window-filtered funnel progression, fractional decimal sums, cycle days, lost reasons, and cross-org isolation', async () => {
    const orgA = await org();
    const orgB = await org();

    const stagesA = await exec<PipelineStage[]>(orgA, 'crm.pipeline.setup', {});
    await exec<PipelineStage[]>(orgB, 'crm.pipeline.setup', {});
    const stagesB = await rt.query<PipelineStage[]>('crm.stage.list', {}, { actor: asUser(orgB.owner), orgId: orgB.orgId });

    const s1 = stagesA[0]!;
    const s2 = stagesA[1]!;
    const sWon = stagesA.find((s) => s.kind === 'won')!;
    const sLost = stagesA.find((s) => s.kind === 'lost')!;

    const partyA = await exec<{ partyId: string }>(orgA, 'kernel.party.create', { kind: 'organization', name: 'Khach Hang A SECRET_PII' });
    const partyB = await exec<{ partyId: string }>(orgB, 'kernel.party.create', { kind: 'organization', name: 'Khach Hang B' });

    const dOpen1 = await exec<Deal>(orgA, 'crm.deal.create', { partyId: partyA.partyId, title: 'Secret Deal Title A1', amount: '1000000.25', expectedClose: null, stageId: s1.id });
    const dOpen2 = await exec<Deal>(orgA, 'crm.deal.create', { partyId: partyA.partyId, title: 'Secret Deal Title A2', amount: '2500000.75', expectedClose: null, stageId: s2.id });
    const dWonRecent = await exec<Deal>(orgA, 'crm.deal.create', { partyId: partyA.partyId, title: 'Won Recent', amount: '5000000.50', expectedClose: null, stageId: s1.id });
    await exec<Deal>(orgA, 'crm.deal.move', { dealId: dWonRecent.id, version: dWonRecent.version, stageId: sWon.id });
    const dLostRecent = await exec<Deal>(orgA, 'crm.deal.create', { partyId: partyA.partyId, title: 'Lost Recent', amount: '1200000.00', expectedClose: null, stageId: s1.id });
    await exec<Deal>(orgA, 'crm.deal.move', { dealId: dLostRecent.id, version: dLostRecent.version, stageId: sLost.id, lostReason: 'Giá cao quá mức dự kiến của Anh Minh' });
    const dLostOld = await exec<Deal>(orgA, 'crm.deal.create', { partyId: partyA.partyId, title: 'Lost 60d Ago', amount: '3000000.00', expectedClose: null, stageId: s1.id });
    await exec<Deal>(orgA, 'crm.deal.move', { dealId: dLostOld.id, version: dLostOld.version, stageId: sLost.id, lostReason: 'Chọn đối thủ khác' });

    // Seed exact creation & closed timestamps to verify 30d vs 90d vs 365d windows & cycle days:
    // dWonRecent: created 10d ago, closed now -> 10.0 cycle days.
    // dLostRecent: created 20d ago, closed now -> 20.0 cycle days (avg in 30d = 15.0 days).
    // dLostOld: created 60d ago, closed 50d ago -> 10.0 cycle days, excluded from 30d, included in 90d/365d.
    await adminPool.query("UPDATE ludy_crm.deal SET created_at = now() - interval '10 days', closed_at = now() WHERE org_id = $1 AND id = $2", [orgA.orgId, dWonRecent.id]);
    await adminPool.query("UPDATE ludy_crm.deal SET created_at = now() - interval '20 days', closed_at = now() WHERE org_id = $1 AND id = $2", [orgA.orgId, dLostRecent.id]);
    await adminPool.query("UPDATE ludy_crm.deal SET created_at = now() - interval '60 days', closed_at = now() - interval '50 days' WHERE org_id = $1 AND id = $2", [orgA.orgId, dLostOld.id]);
    expect(dOpen1.id).toBeTruthy();
    expect(dOpen2.id).toBeTruthy();

    // Seed Org B deal to ensure zero cross-org bleed.
    const bWon = stagesB.find((s) => s.kind === 'won')!;
    const dealB = await exec<Deal>(orgB, 'crm.deal.create', { partyId: partyB.partyId, title: 'Org B Deal', amount: '99999999', expectedClose: null });
    await exec<Deal>(orgB, 'crm.deal.move', { dealId: dealB.id, version: dealB.version, stageId: bWon.id });

    // 30d window (viewer may read analytics)
    const a30 = await rt.query<DealAnalytics>('crm.deal.analytics', { days: 30 }, { actor: asUser(orgA.viewer), orgId: orgA.orgId });
    expect(a30.days).toBe(30);
    expect(a30.totalDeals).toBe(4);
    expect(a30.totalAmount).toBe('9700001.5');
    expect(a30.openCount).toBe(2);
    expect(a30.wonCount).toBe(1);
    expect(a30.lostCount).toBe(1);
    expect(a30.winRatePct).toBe(50);
    expect(a30.avgCycleDays).toBe(15);
    expect(a30.lostReasons).toEqual([
      { reason: 'Giá cao quá mức dự kiến của Anh Minh', category: 'price', count: 1, amount: '1200000', sharePct: 100 },
    ]);

    // 90d window includes the 60d-ago lost deal
    const a90 = await rt.query<DealAnalytics>('crm.deal.analytics', { days: 90 }, { actor: asUser(orgA.member), orgId: orgA.orgId });
    expect(a90.totalDeals).toBe(5);
    expect(a90.totalAmount).toBe('12700001.5');
    expect(a90.lostCount).toBe(2);
    expect(a90.winRatePct).toBe(33.3);
    expect(a90.lostReasons).toHaveLength(2);

    // 365d window matches 90d here
    const a365 = await rt.query<DealAnalytics>('crm.deal.analytics', { days: 365 }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(a365.totalDeals).toBe(5);

    // Org B stays isolated
    const b90 = await rt.query<DealAnalytics>('crm.deal.analytics', { days: 90 }, { actor: asUser(orgB.owner), orgId: orgB.orgId });
    expect(b90.totalDeals).toBe(1);
    expect(b90.totalAmount).toBe('99999999');

    // crm.deal.insights_source: refuses viewer & agent, returns zero free-text PII to editor
    await expect(
      rt.query('crm.deal.insights_source', { days: 30 }, { actor: asUser(orgA.viewer), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<DomainError>);

    const source = await rt.query<DealInsightsSourceOutput>('crm.deal.insights_source', { days: 30 }, { actor: asUser(orgA.member), orgId: orgA.orgId });
    expect(source.aiStopped).toBe(false);
    expect(source.aggregatedLostReasons).toEqual([
      { category: 'price', count: 1, amount: '1200000', sharePct: 100 },
    ]);
    // Verify raw customer name, deal title, and raw lost_reason text never enter aggregatedLostReasons
    const serializedCategories = JSON.stringify(source.aggregatedLostReasons);
    expect(serializedCategories).not.toContain('Anh Minh');
    expect(serializedCategories).not.toContain('SECRET_PII');
    expect(serializedCategories).not.toContain('Secret Deal Title');
  });

  it('tracks deal_stage_history on create/move/create_from_lead and counts lost deals at furthest open stage reached (#9188)', async () => {
    const o = await org();
    const stages = await exec<PipelineStage[]>(o, 'crm.pipeline.setup', {});
    const openStages = stages.filter((s) => s.kind === 'open');
    const s1 = openStages[0]!;
    const s2 = openStages[1]!;
    const s3 = openStages[2]!;
    const s4 = openStages[3]!;
    const sLost = stages.find((s) => s.kind === 'lost')!;
    const party = await exec<{ partyId: string }>(o, 'kernel.party.create', { kind: 'organization', name: 'Cong Ty Lich Su' });

    // Deal 1: s1 -> s3 -> s2 (moved back) -> sLost. Furthest open stage reached is s3!
    const d1 = await exec<Deal>(o, 'crm.deal.create', {
      partyId: party.partyId,
      title: 'Lost After Quotation',
      amount: '4000000',
      expectedClose: null,
      stageId: s1.id,
    });
    const d1AtS3 = await exec<Deal>(o, 'crm.deal.move', { dealId: d1.id, version: d1.version, stageId: s3.id });
    const d1AtS2 = await exec<Deal>(o, 'crm.deal.move', { dealId: d1.id, version: d1AtS3.version, stageId: s2.id });
    await exec<Deal>(o, 'crm.deal.move', {
      dealId: d1.id,
      version: d1AtS2.version,
      stageId: sLost.id,
      lostReason: 'Khách tạm hoãn',
    });

    // Deal 2: created via crm.deal.create_from_lead (system actor) -> stays open at s1.
    const connId = randomUUID();
    const identId = randomUUID();
    const convId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'facebook_page', $3, 'Lead Page', $4)`,
      [o.orgId, connId, `fb-hist-${o.orgId.slice(0, 8)}`, o.owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'facebook_page', 'lead-user-1', 'Lead User', $3)`,
      [o.orgId, identId, party.partyId],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, status)
       VALUES ($1, $2, $3, 'lead', 'lead-th-1', $4, $5, 'new')`,
      [o.orgId, convId, connId, identId, party.partyId],
    );
    const leadDeal = await workerRt.execute<{ dealId: string; created: boolean }>(
      'crm.deal.create_from_lead',
      { conversationId: convId, partyId: party.partyId, formName: 'Lead Form A' },
      { actor: { type: 'system', component: 'test.lead' }, orgId: o.orgId },
    );
    expect(leadDeal.created).toBe(true);

    const histRows = await adminPool.query<{ deal_id: string; from_stage_id: string | null; to_stage_id: string }>(
      `SELECT deal_id, from_stage_id, to_stage_id
         FROM ludy_crm.deal_stage_history
        WHERE org_id = $1
        ORDER BY changed_at ASC, id ASC`,
      [o.orgId],
    );
    expect(histRows.rows.filter((r) => r.deal_id === d1.id)).toEqual([
      { deal_id: d1.id, from_stage_id: null, to_stage_id: s1.id },
      { deal_id: d1.id, from_stage_id: s1.id, to_stage_id: s3.id },
      { deal_id: d1.id, from_stage_id: s3.id, to_stage_id: s2.id },
      { deal_id: d1.id, from_stage_id: s2.id, to_stage_id: sLost.id },
    ]);
    expect(histRows.rows.filter((r) => r.deal_id === leadDeal.dealId)).toEqual([
      { deal_id: leadDeal.dealId, from_stage_id: null, to_stage_id: s1.id },
    ]);

    const analytics = await rt.query<DealAnalytics>('crm.deal.analytics', { days: 90 }, { actor: asUser(o.owner), orgId: o.orgId });
    const byId = new Map(analytics.funnel.map((f) => [f.stageId, f]));
    expect(byId.get(s1.id)?.reachedCount).toBe(2);
    expect(byId.get(s2.id)?.reachedCount).toBe(1);
    expect(byId.get(s2.id)?.reachedAmount).toBe('4000000');
    expect(byId.get(s3.id)?.reachedCount).toBe(1);
    expect(byId.get(s3.id)?.reachedAmount).toBe('4000000');
    expect(byId.get(s4.id)?.reachedCount).toBe(0);
    expect(byId.get(sLost.id)?.currentCount).toBe(1);
  });

  it('scopes deal analytics totals to org base_currency for USD Global Mode orgs and reports other currencies (#11193)', async () => {
    const usdOrg = await org({ localizationPack: 'global', countryCode: 'US', baseCurrency: 'USD' });
    const stages = await exec<PipelineStage[]>(usdOrg, 'crm.pipeline.setup', {});
    const openStage = stages.find((s) => s.kind === 'open')!;
    const lostStage = stages.find((s) => s.kind === 'lost')!;
    const party = await exec<{ partyId: string }>(usdOrg, 'kernel.party.create', { kind: 'organization', name: 'Global Funnel Co' });

    const dUsd = await exec<Deal>(usdOrg, 'crm.deal.create', {
      partyId: party.partyId,
      title: 'US Subscription',
      amount: '3200.50',
      expectedClose: null,
      stageId: openStage.id,
    });
    const dEur = await exec<Deal>(usdOrg, 'crm.deal.create', {
      partyId: party.partyId,
      title: 'EU Subscription',
      amount: '5000.00',
      currency: 'EUR',
      expectedClose: null,
      stageId: openStage.id,
    });
    await exec<Deal>(usdOrg, 'crm.deal.move', {
      dealId: dEur.id,
      version: dEur.version,
      stageId: lostStage.id,
      lostReason: 'Budget mismatch',
    });

    const analytics = await rt.query<DealAnalytics>('crm.deal.analytics', { days: 90 }, { actor: asUser(usdOrg.owner), orgId: usdOrg.orgId });
    expect(analytics.currency).toBe('USD');
    expect(analytics.otherCurrencyCount).toBe(1);
    expect(analytics.otherCurrencies).toEqual(['EUR']);
    expect(analytics.totalDeals).toBe(1);
    expect(analytics.totalAmount).toBe('3200.5');
    expect(dUsd.currency).toBe('USD');
  });
});
