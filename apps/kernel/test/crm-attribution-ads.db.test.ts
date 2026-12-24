// SPDX-License-Identifier: AGPL-3.0-only
// Real cross-module PostgreSQL test verifying `ads.attribution.spend` + `crm.attribution.report`
// with both a Meta Ads account and a Google Ads account in the same currency (#12390, Wave F4).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday, type AttributionReport, type Deal, type PipelineStage, type Quote } from '@ludy/kernel-contract';
import { Runtime, type Actor, type UserActor } from '@ludy/kernel-runtime';
import { adsCommands, adsManifest, adsQueries } from '@ludy/mod-ads';
import { crmCommands, crmManifest, crmQueries } from '@ludy/mod-crm';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('CRM attribution with real multi-provider ads.attribution.spend on PostgreSQL (#12390)', () => {
  const dbName = `ludy_test_crm_ads_attr_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let workerPool: PoolHandle;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });
  const SYSTEM: Actor = { type: 'system', component: 'crm.attribution.ads.test' };

  beforeAll(async () => {
    const root = createPool({ connectionString: ADMIN as string, max: 1 });
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const commands = [...kernelCommands, ...crmCommands, ...adsCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...adsQueries];
    rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables, adsManifest.tables] }).register({
      commands,
      queries,
    });
    workerRt = new Runtime(workerDb, { manifests: [kernelManifest.tables, crmManifest.tables, adsManifest.tables] }).register({
      commands,
      queries,
    });
  }, 60_000);

  afterAll(async () => {
    await workerPool?.end();
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const root = createPool({ connectionString: ADMIN, max: 1 });
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('keeps Meta Ads filter spend isolated from unmatched Google Ads account spend in the same currency', async () => {
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `owner-${randomUUID().slice(0, 8)}@crm-ads-attr.example`,
      name: 'Owner MultiAds',
    });
    const { orgId } = await createOrg(rt, asUser(owner), `MultiAds Org ${randomUUID().slice(0, 6)}`);
    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
    const openStage = stages.find((s) => s.kind === 'open')!;
    const wonStage = stages.find((s) => s.kind === 'won')!;
    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    // Seed one Meta Ads account (10M VND spend) and one Google Ads account (20M VND unmatched spend) in VND.
    const metaConnId = randomUUID();
    const googleConnId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, 'meta_ads', 'meta-conn-1', 'Meta Ads', 'active', $4),
              ($1, $3, 'google_ads', 'google-conn-1', 'Google Ads', 'active', $4)`,
      [orgId, metaConnId, googleConnId, owner],
    );

    const metaAccId = randomUUID();
    const googleAccId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_ads.ad_account (org_id, id, legal_entity_id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone)
       VALUES ($1, $2, $3, $4, 'meta_ads', 'act_meta_1', 'Meta Main', '2026-01-01', 'VND', 'Asia/Ho_Chi_Minh'),
              ($1, $5, $3, $6, 'google_ads', 'cust_google_1', 'Google Main', '2026-01-01', 'VND', 'Asia/Ho_Chi_Minh')`,
      [orgId, metaAccId, legalEntityId, metaConnId, googleAccId, googleConnId],
    );

    const today = vietnamToday(new Date());
    await adminPool.query(
      `INSERT INTO ludy_ads.ad_spend_day (org_id, id, ad_account_id, legal_entity_id, level, external_object_id, object_name, day, currency, spend, impressions, clicks)
       VALUES ($1, $2, $3, $4, 'account', 'act_meta_1', 'Meta Main', $7::date, 'VND', 10000000, 10000, 500),
              ($1, $8, $3, $4, 'campaign', 'camp_meta_tet', 'tet_meta', $7::date, 'VND', 6000000, 6000, 300),
              ($1, $5, $6, $4, 'account', 'cust_google_1', 'Google Main', $7::date, 'VND', 20000000, 15000, 700),
              ($1, $9, $6, $4, 'campaign', 'camp_google_search', 'search_brand', $7::date, 'VND', 20000000, 15000, 700)`,
      [orgId, randomUUID(), metaAccId, legalEntityId, randomUUID(), googleAccId, today, randomUUID(), randomUUID()],
    );

    // One paid landing_page deal attributed to Meta's `tet_meta` campaign (6M spend, 24M confirmed revenue -> 4.00x ROAS).
    // Meta still has 4M unmatched account spend (10M - 6M), while Google has 20M unmatched account spend.
    const party = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Anh Quân', email: 'quan@crm-ads-attr.example' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await workerRt.execute(
      'crm.attribution.record',
      {
        partyId: party.partyId,
        sourceKind: 'landing_page',
        utmSource: 'facebook',
        utmMedium: 'cpc',
        utmCampaign: 'tet_meta',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    const deal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: party.partyId, title: 'Meta LP Deal', amount: '24000000', currency: 'VND', expectedClose: null, stageId: openStage.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.deal.move',
      { dealId: deal.id, version: deal.version, stageId: wonStage.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const quote = await rt.execute<Quote>(
      'crm.quote.save',
      {
        dealId: deal.id,
        currency: 'VND',
        validUntil: '2028-12-31',
        lines: [{ kind: 'item', description: 'Gói dịch vụ', unit: 'gói', quantity: '1', unitPrice: '24000000', vatRate: '0%' }],
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.quote.send',
      { quoteId: quote.id, via: 'link', version: quote.version },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const sent = await rt.query<Quote>('crm.quote.get', { quoteId: quote.id }, { actor: asUser(owner), orgId });
    await rt.execute(
      'crm.quote.accept',
      { quoteId: quote.id, version: sent.version, acceptedVia: 'other' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // 1. Unfiltered view shows all-provider total (10M Meta + 20M Google = 30M VND).
    const full = await rt.query<AttributionReport>(
      'crm.attribution.report',
      { days: 30, model: 'first' },
      { actor: asUser(owner), orgId },
    );
    expect(full.hasConnectedAds).toBe(true);
    expect(full.totals.adSpendByCurrency).toEqual([{ currency: 'VND', spend: '30000000' }]);
    const lpRow = full.rows.find((r) => r.sourceKind === 'landing_page' && r.utmCampaign === 'tet_meta')!;
    expect(lpRow.adSpendByCurrency).toEqual([{ currency: 'VND', spend: '6000000' }]);
    expect(lpRow.roasByCurrency).toEqual([{ currency: 'VND', roas: '4.00' }]);

    // 2. Meta Ads filter starts from Meta account spend (10M) minus Meta spend allocated to landing_page (6M) = 4M VND.
    // Google's 20M VND is NEVER reported as Meta spend.
    const metaOnly = await rt.query<AttributionReport>(
      'crm.attribution.report',
      { days: 30, model: 'first', sourceKind: 'meta_ads' },
      { actor: asUser(owner), orgId },
    );
    expect(metaOnly.totals.adSpendByCurrency).toEqual([{ currency: 'VND', spend: '4000000' }]);
  });
});
