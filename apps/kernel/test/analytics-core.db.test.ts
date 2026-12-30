// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 Wave 1 Slice 1 DB tests (issue #9060, docs/plan/analytics-v1.md):
// - analytics.source.create and analytics.source.list execute through Runtime.execute() with role gates and tenant isolation
// - analytics.overview.get returns zero-setup cross-app Finance + CRM + Marketing summaries as decimal strings via @ludy/l10n-vn
// - ludy_analytics.query_usage_daily enforces D-3 default BigQuery scan-byte caps (1 GiB/query, 10 GiB/day)
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  ANALYTICS_CSV_MAX_ROWS,
  ANALYTICS_DEFAULT_MAX_BYTES_PER_DAY,
  ANALYTICS_DEFAULT_MAX_BYTES_PER_QUERY,
  COWORKER_BY_MODULE,
  COWORKER_ROSTER,
  MODULE_CATALOG,
  ORG_KIND_APPS_OFF,
  type AnalyticsAlertListView,
  type AnalyticsAlertView,
  type AnalyticsMetricImportCsvResult,
  type AnalyticsOverviewSeriesView,
  type AnalyticsOverviewView,
  type AnalyticsSourceListView,
  type AnalyticsSourceView,
} from '@ludy/kernel-contract';
import { Runtime, type QueryDef, type UserActor } from '@ludy/kernel-runtime';
import { adsCommands, adsQueries } from '@ludy/mod-ads';
import { analyticsCommands, analyticsQueries } from '@ludy/mod-analytics';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './invariant/fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Analytics V1 Wave 1 Slice 1 core commands and schema (#9060)', () => {
  const dbName = `ludy_test_analytics_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    pool = createDbPool({ connectionString: url.toString(), max: 4 }, dbIds);

    rt = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands, ...crmCommands, ...adsCommands, ...analyticsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...crmQueries, ...adsQueries, ...analyticsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('registers analytics app (OFF by default per org) and coworker Ky in contracts', () => {
    expect(MODULE_CATALOG.analytics).toEqual({ app: 'analytics', switchable: true });
    expect(ORG_KIND_APPS_OFF.solo).toContain('analytics');
    expect(ORG_KIND_APPS_OFF.team).toContain('analytics');
    expect(COWORKER_ROSTER.analytics).toBe('Ky');
    expect(COWORKER_BY_MODULE.analytics).toBe('analytics');
  });

  it('enforces role gates and tenant isolation on analytics.source.create and analytics.source.list', async () => {
    const db = createDb(pool);
    const ownerA = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-a-${randomUUID().slice(0, 8)}@analytics.test`, name: null });
    const memberA = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `member-a-${randomUUID().slice(0, 8)}@analytics.test`, name: null });
    const ownerB = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-b-${randomUUID().slice(0, 8)}@analytics.test`, name: null });

    const orgA = await createOrg(rt, asUser(ownerA), `Analytics Org A ${randomUUID().slice(0, 6)}`);
    const orgB = await createOrg(rt, asUser(ownerB), `Analytics Org B ${randomUUID().slice(0, 6)}`);

    await withAdmin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgA.orgId, memberA]),
    );

    // Members cannot create sources (owner/admin only).
    await expect(
      rt.execute(
        'analytics.source.create',
        { kind: 'ga4', layer: 'rollup', name: 'Blocked Member Source' },
        { actor: asUser(memberA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Owner A creates a BigQuery live_query source.
    const createdA = await rt.execute<AnalyticsSourceView>(
      'analytics.source.create',
      { kind: 'bigquery', layer: 'live_query', name: 'Production BigQuery', refreshCadence: 'hourly', configJson: { dataset: 'analytics_prod' } },
      { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(createdA.kind).toBe('bigquery');
    expect(createdA.layer).toBe('live_query');
    expect(createdA.status).toBe('active');
    expect(createdA.refreshCadence).toBe('hourly');
    expect(createdA.createdBy).toBe(ownerA);

    // Member A can list Org A's sources.
    const listA = await rt.execute<AnalyticsSourceListView>(
      'analytics.source.list',
      {},
      { actor: asUser(memberA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(listA.items.map((s) => s.id)).toEqual([createdA.id]);

    // Org B sees none of Org A's sources.
    const listB = await rt.execute<AnalyticsSourceListView>(
      'analytics.source.list',
      {},
      { actor: asUser(ownerB), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    expect(listB.items).toEqual([]);

    // D-3 default scan-byte caps on ludy_analytics.query_usage_daily (1 GiB/query, 10 GiB/day).
    const usage = await withAdmin(async (c) => {
      const { rows } = await c.query<{ max_bytes_per_query: string; max_bytes_per_day: string }>(
        `INSERT INTO ludy_analytics.query_usage_daily (org_id, connection_id, usage_date)
         VALUES ($1, $2, '2026-12-15')
         RETURNING max_bytes_per_query::text, max_bytes_per_day::text`,
        [orgA.orgId, createdA.id],
      );
      return rows[0];
    });
    expect(usage).toEqual({
      max_bytes_per_query: String(ANALYTICS_DEFAULT_MAX_BYTES_PER_QUERY),
      max_bytes_per_day: String(ANALYTICS_DEFAULT_MAX_BYTES_PER_DAY),
    });
  });

  it('returns zero-setup cross-app overview with decimal-string money fields through Runtime.execute()', async () => {
    const db = createDb(pool);
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `overview-${randomUUID().slice(0, 8)}@analytics.test`, name: null });
    const org = await createOrg(rt, asUser(owner), `Overview Org ${randomUUID().slice(0, 6)}`);

    await rt.execute<AnalyticsSourceView>(
      'analytics.source.create',
      { kind: 'ludy_internal', layer: 'rollup', name: 'Ludy Internal' },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const overview = await rt.execute<AnalyticsOverviewView>(
      'analytics.overview.get',
      { month: '2026-12' },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    expect(overview.month).toBe('2026-12');
    expect(overview.currencyCode).toBe('VND');
    expect(overview.sources).toEqual({ total: 1, active: 1 });
    expect(overview.alerts).toEqual({ unacknowledgedCount: 0 });
    expect(overview.finance.revenue).toMatch(/^-?\d+(\.\d+)?$/);
    expect(overview.finance.expenses).toMatch(/^-?\d+(\.\d+)?$/);
    expect(overview.finance.profit).toMatch(/^-?\d+(\.\d+)?$/);
    expect(overview.finance.cash).toMatch(/^-?\d+(\.\d+)?$/);
    expect(overview.crm.pipelineAmount).toMatch(/^-?\d+(\.\d+)?$/);
    expect(overview.crm.wonAmount).toMatch(/^-?\d+(\.\d+)?$/);
    expect(overview.marketing.adSpend).toMatch(/^-?\d+(\.\d+)?$/);
  });

  it('imports CSV metrics idempotently with decimal precision, row cap, RBAC/tenant isolation, and ID/count-only audit (#9127)', async () => {
    const db = createDb(pool);
    const ownerA = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `csv-owner-a-${randomUUID().slice(0, 8)}@analytics.test`, name: null });
    const memberA = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `csv-member-a-${randomUUID().slice(0, 8)}@analytics.test`, name: null });
    const ownerB = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `csv-owner-b-${randomUUID().slice(0, 8)}@analytics.test`, name: null });

    const orgA = await createOrg(rt, asUser(ownerA), `CSV Org A ${randomUUID().slice(0, 6)}`);
    const orgB = await createOrg(rt, asUser(ownerB), `CSV Org B ${randomUUID().slice(0, 6)}`);

    await withAdmin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgA.orgId, memberA]),
    );

    const sourceA = await rt.execute<AnalyticsSourceView>(
      'analytics.source.create',
      { kind: 'csv', layer: 'fallback', name: 'Shopee Daily CSV' },
      { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    const initialCsv = [
      'date,metric,value,currency,sample_count,channel',
      '2026-12-01,revenue,15000000.123456,VND,42,shopee',
      '2026-12-01,revenue,5000000.500000,VND,15,tiktok',
      '2026-12-02,orders,30,VND,30,shopee',
    ].join('\n');

    // Member is blocked (owner/admin only).
    await expect(
      rt.execute(
        'analytics.metric.import_csv',
        { sourceId: sourceA.id, csv: initialCsv },
        { actor: asUser(memberA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Org B cannot import into Org A's source.
    await expect(
      rt.execute(
        'analytics.metric.import_csv',
        { sourceId: sourceA.id, csv: initialCsv },
        { actor: asUser(ownerB), orgId: orgB.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // Rejects > 500 rows per call.
    const tooManyRows = ['date,metric,value'];
    for (let i = 0; i < ANALYTICS_CSV_MAX_ROWS + 1; i += 1) {
      tooManyRows.push(`2026-12-01,m_${i},10`);
    }
    await expect(
      rt.execute(
        'analytics.metric.import_csv',
        { sourceId: sourceA.id, csv: tooManyRows.join('\n') },
        { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 400 });

    // Rejects invalid decimal format (comma-grouped or non-numeric).
    await expect(
      rt.execute(
        'analytics.metric.import_csv',
        { sourceId: sourceA.id, csv: 'date,metric,value\n2026-12-01,revenue,"1,000"' },
        { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 400 });

    // Owner A imports initial CSV.
    const firstImport = await rt.execute<AnalyticsMetricImportCsvResult>(
      'analytics.metric.import_csv',
      { sourceId: sourceA.id, csv: initialCsv },
      { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(firstImport).toEqual({
      sourceId: sourceA.id,
      rowsProcessed: 3,
      rowsUpserted: 3,
      metricKeys: ['orders', 'revenue'],
      dateRange: { from: '2026-12-01', to: '2026-12-02' },
    });

    // Re-importing the same key updates value idempotently without duplicating rows.
    const updateCsv = [
      'date,metric,value,currency,sample_count,channel',
      '2026-12-01,revenue,16000000.123456,VND,45,shopee',
    ].join('\n');
    const secondImport = await rt.execute<AnalyticsMetricImportCsvResult>(
      'analytics.metric.import_csv',
      { sourceId: sourceA.id, csv: updateCsv },
      { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(secondImport.rowsUpserted).toBe(1);

    // Audit detail keeps IDs and counts only (never raw CSV dimension values like "shopee").
    const auditRow = await withAdmin(async (c) => {
      const { rows } = await c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'analytics.metric.import_csv'
         ORDER BY occurred_at DESC LIMIT 1`,
        [orgA.orgId],
      );
      return rows[0];
    });
    expect(auditRow?.detail).toMatchObject({
      sourceId: sourceA.id,
      rowsProcessed: 1,
      rowsUpserted: 1,
      metricKeyCount: 1,
    });
    expect(JSON.stringify(auditRow?.detail ?? {})).not.toContain('shopee');

    // analytics.overview.series returns aggregated daily series with exact decimal precision.
    const seriesA = await rt.query<AnalyticsOverviewSeriesView>(
      'analytics.overview.series',
      { from: '2026-12-01', to: '2026-12-02' },
      { actor: asUser(memberA), orgId: orgA.orgId },
    );
    expect(seriesA.from).toBe('2026-12-01');
    expect(seriesA.to).toBe('2026-12-02');
    expect(seriesA.metricKeys).toEqual(['orders', 'revenue']);
    expect(seriesA.series).toEqual([
      {
        date: '2026-12-01',
        metricKey: 'revenue',
        currencyCode: 'VND',
        value: '21000000.623456',
        sampleCount: 60,
        rowCount: 2,
      },
      {
        date: '2026-12-02',
        metricKey: 'orders',
        currencyCode: 'VND',
        value: '30',
        sampleCount: 30,
        rowCount: 1,
      },
    ]);

    // Filter by metricKey.
    const filteredA = await rt.query<AnalyticsOverviewSeriesView>(
      'analytics.overview.series',
      { from: '2026-12-01', to: '2026-12-02', metricKey: 'orders' },
      { actor: asUser(memberA), orgId: orgA.orgId },
    );
    expect(filteredA.series.map((p) => p.metricKey)).toEqual(['orders']);

    // Tenant isolation: Org B sees empty series.
    const seriesB = await rt.query<AnalyticsOverviewSeriesView>(
      'analytics.overview.series',
      { from: '2026-12-01', to: '2026-12-02' },
      { actor: asUser(ownerB), orgId: orgB.orgId },
    );
    expect(seriesB.series).toEqual([]);

    // Series rejects > 366 days window.
    await expect(
      rt.query(
        'analytics.overview.series',
        { from: '2025-01-01', to: '2026-01-02' },
        { actor: asUser(ownerA), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 400 });

    // MODULE_OFF gate blocks both import_csv and overview.series when analytics is switched off.
    await rt.execute(
      'kernel.org.set_app',
      { module: 'analytics', enabled: false },
      { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      rt.execute(
        'analytics.metric.import_csv',
        { sourceId: sourceA.id, csv: updateCsv },
        { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF' });
    await expect(
      rt.query(
        'analytics.overview.series',
        { from: '2026-12-01', to: '2026-12-02' },
        { actor: asUser(ownerA), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF' });
  });

  it('aggregates live CRM stageKind deals and Ads account array spend in overview.get and overview.series (#9229)', async () => {
    const db = createDb(pool);
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `overview-live-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });
    const org = await createOrg(rt, asUser(owner), `Overview Live Org ${randomUUID().slice(0, 6)}`);

    // Seed a party and CRM deals across open, won, and lost stages.
    const party = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { name: 'Khach hang mau', kind: 'organization' },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const openStageId = randomUUID();
    const wonStageId = randomUUID();
    const lostStageId = randomUUID();
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position)
         VALUES ($1, $2, 'Moi', 'open', 1), ($1, $3, 'Thang', 'won', 2), ($1, $4, 'Thua', 'lost', 3)`,
        [org.orgId, openStageId, wonStageId, lostStageId],
      ),
    );

    // Two open deals: 15,000,000 + 25,000,000 = 40,000,000 VND pipeline.
    await rt.execute(
      'crm.deal.create',
      { partyId: party.partyId, title: 'Open Deal 1', amount: '15000000', expectedClose: null, stageId: openStageId },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.deal.create',
      { partyId: party.partyId, title: 'Open Deal 2', amount: '25000000', expectedClose: null, stageId: openStageId },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // One won deal: 60,000,000 VND.
    const toWin = await rt.execute<{ id: string; version: number }>(
      'crm.deal.create',
      { partyId: party.partyId, title: 'Won Deal 1', amount: '60000000', expectedClose: null, stageId: openStageId },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.deal.move',
      { dealId: toWin.id, version: toWin.version, stageId: wonStageId },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // One lost deal (must not be counted in open or won totals).
    const toLose = await rt.execute<{ id: string; version: number }>(
      'crm.deal.create',
      { partyId: party.partyId, title: 'Lost Deal 1', amount: '9000000', expectedClose: null, stageId: openStageId },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.deal.move',
      { dealId: toLose.id, version: toLose.version, stageId: lostStageId },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // Seed two VND Ads accounts plus one USD Ads account (USD spend must not be mixed raw into VND totals).
    const conn1 = randomUUID();
    const conn2 = randomUUID();
    const conn3 = randomUUID();
    const adAccount1 = randomUUID();
    const adAccount2 = randomUUID();
    const adAccountUsd = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES ($1, $2, 'sandbox_ads', 'ext-1', 'Meta Ads', $5),
                ($1, $3, 'sandbox_ads', 'ext-2', 'Google Ads', $5),
                ($1, $4, 'sandbox_ads', 'ext-3', 'TikTok USD', $5)`,
        [org.orgId, conn1, conn2, conn3, owner],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone)
         VALUES ($1, $2, $5, 'sandbox_ads', 'act-1', 'Meta Account', '2026-01-01', 'VND', 'Asia/Ho_Chi_Minh'),
                ($1, $3, $6, 'sandbox_ads', 'act-2', 'Google Account', '2026-01-01', 'VND', 'Asia/Ho_Chi_Minh'),
                ($1, $4, $7, 'sandbox_ads', 'act-3', 'TikTok USD Account', '2026-01-01', 'USD', 'Asia/Ho_Chi_Minh')`,
        [org.orgId, adAccount1, adAccount2, adAccountUsd, conn1, conn2, conn3],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_spend_day (org_id, ad_account_id, level, external_object_id, object_name, day, currency, spend, impressions, clicks, results)
         VALUES ($1, $2, 'account', 'act-1', 'Meta Account', '2026-12-05', 'VND', '1200000', 5000, 120, '{}'::jsonb),
                ($1, $3, 'account', 'act-2', 'Google Account', '2026-12-10', 'VND', '800000', 3000, 80, '{}'::jsonb),
                ($1, $4, 'account', 'act-3', 'TikTok USD Account', '2026-12-12', 'USD', '500', 1000, 40, '{}'::jsonb)`,
        [org.orgId, adAccount1, adAccount2, adAccountUsd],
      );
    });

    const overview = await rt.execute<AnalyticsOverviewView>(
      'analytics.overview.get',
      { month: '2026-12' },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(overview.crm).toEqual({
      available: true,
      openDealsCount: 2,
      wonDealsCount: 1,
      pipelineAmount: '40000000',
      wonAmount: '60000000',
    });
    expect(overview.marketing).toEqual({
      available: true,
      adAccountsCount: 3,
      adSpend: '2000000',
    });

    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-31T12:00:00Z') });
    let series: AnalyticsOverviewSeriesView;
    try {
      series = await rt.query<AnalyticsOverviewSeriesView>(
        'analytics.overview.series',
        { from: '2026-12-01', to: '2026-12-31' },
        { actor: asUser(owner), orgId: org.orgId },
      );
    } finally {
      vi.useRealTimers();
    }
    expect(series.crm).toEqual({
      available: true,
      openDealsCount: 2,
      wonDealsCount: 1,
      pipelineAmount: '40000000',
      wonAmount: '60000000',
    });
    expect(series.marketing).toEqual({
      available: true,
      adAccountsCount: 3,
      adSpend: '2000000',
      blendedRoas: '0',
    });
  });

  it('returns period-over-period comparison deltas and org base currency / timezone handling (#13848)', async () => {
    const db = createDb(pool);
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `overview-delta-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });
    const org = await createOrg(rt, asUser(owner), `Overview Delta Org ${randomUUID().slice(0, 6)}`);

    // Switch org base currency to USD to verify non-VND orgs are never hardcoded to VND.
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.tenant SET base_currency = 'USD' WHERE org_id = $1`, [org.orgId]);
      const connUsd = randomUUID();
      const connVnd = randomUUID();
      const adAccountUsd = randomUUID();
      const adAccountVnd = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES ($1, $2, 'sandbox_ads', 'delta-ext-usd', 'Meta USD', $4),
                ($1, $3, 'sandbox_ads', 'delta-ext-vnd', 'Meta VND', $4)`,
        [org.orgId, connUsd, connVnd, owner],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone)
         VALUES ($1, $2, $4, 'sandbox_ads', 'delta-act-usd', 'Meta USD', '2026-01-01', 'USD', 'UTC'),
                ($1, $3, $5, 'sandbox_ads', 'delta-act-vnd', 'Meta VND', '2026-01-01', 'VND', 'UTC')`,
        [org.orgId, adAccountUsd, adAccountVnd, connUsd, connVnd],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_spend_day (org_id, ad_account_id, level, external_object_id, object_name, day, currency, spend, impressions, clicks, results)
         VALUES ($1, $2, 'account', 'delta-act-usd', 'Meta USD', '2026-12-03', 'USD', '125', 500, 10, '{}'::jsonb),
                ($1, $2, 'account', 'delta-act-usd', 'Meta USD', '2026-11-26', 'USD', '100', 400, 8, '{}'::jsonb),
                ($1, $3, 'account', 'delta-act-vnd', 'Meta VND', '2026-12-03', 'VND', '999999', 500, 10, '{}'::jsonb)`,
        [org.orgId, adAccountUsd, adAccountVnd],
      );
    });

    // Seed CRM pipeline and >50 deals (50 newer open + 2 older won deals on opposite sides of the UTC vs Asia/Ho_Chi_Minh midnight boundary).
    const party = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { name: 'Delta Customer', kind: 'organization' },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const openStageId = randomUUID();
    const wonStageId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position)
         VALUES ($1, $2, 'Open', 'open', 1), ($1, $3, 'Won', 'won', 2)`,
        [org.orgId, openStageId, wonStageId],
      );
      // 2 older won deals (beyond the first 50-row page ordered by created_at DESC):
      // - wonBoundary: 2026-11-30T22:00:00Z -> 2026-11-30 in UTC (prior window), 2026-12-01 in Asia/Ho_Chi_Minh (current window).
      // - wonCurrent: 2026-12-03T10:00:00Z -> 2026-12-03 in both time zones (current window).
      await c.query(
        `INSERT INTO ludy_crm.deal (org_id, id, party_id, stage_id, sort_key, title, amount, currency, created_by, created_at, closed_at)
         VALUES ($1, $2, $4, $5, 'a0', 'Boundary Won USD', '100', 'USD', $6, '2026-10-01T00:00:00Z', '2026-11-30T22:00:00Z'),
                ($1, $3, $4, $5, 'a1', 'Current Won USD', '250', 'USD', $6, '2026-10-02T00:00:00Z', '2026-12-03T10:00:00Z')`,
        [org.orgId, randomUUID(), randomUUID(), party.partyId, wonStageId, owner],
      );
      // 50 newer open deals so page 1 alone would miss both won deals.
      const values: string[] = [];
      const params: unknown[] = [org.orgId, party.partyId, openStageId, owner];
      for (let i = 0; i < 50; i += 1) {
        const ts = new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString();
        params.push(randomUUID(), `Open Fill ${i}`, ts, `b${String(i).padStart(3, '0')}`);
        const baseIdx = 4 + i * 4;
        values.push(`($1, $${baseIdx + 1}, $2, $3, $${baseIdx + 4}, $${baseIdx + 2}, '10', 'USD', $4, $${baseIdx + 3})`);
      }
      await c.query(
        `INSERT INTO ludy_crm.deal (org_id, id, party_id, stage_id, sort_key, title, amount, currency, created_by, created_at)
         VALUES ${values.join(', ')}`,
        params,
      );
    });

    await expect(
      rt.query(
        'analytics.overview.series',
        { from: '2026-12-01', to: '2026-12-07', timeZone: 'Invalid/Zone' },
        { actor: asUser(owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 400 });

    const seriesUtc = await rt.query<AnalyticsOverviewSeriesView>(
      'analytics.overview.series',
      { from: '2026-12-01', to: '2026-12-07', timeZone: 'UTC' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(seriesUtc.currencyCode).toBe('USD');
    expect(seriesUtc.marketing.adSpend).toBe('125');
    expect(seriesUtc.comparison?.timeZone).toBe('UTC');
    expect(seriesUtc.comparison?.previousFrom).toBe('2026-11-24');
    expect(seriesUtc.comparison?.previousTo).toBe('2026-11-30');
    expect(seriesUtc.comparison?.marketing.adSpend).toEqual({
      current: '125',
      previous: '100',
      delta: '25',
      deltaPct: '25',
    });
    // Mid-month Finance months[] deltas are withheld honestly as null.
    expect(seriesUtc.comparison?.finance.revenue.deltaPct).toBeNull();
    expect(seriesUtc.comparison?.finance.expenses.deltaPct).toBeNull();
    // Snapshot bounds honestly match finance.overview's this_month bounds as of 2026-12-07.
    expect(seriesUtc.comparison?.finance.snapshotFrom).toBe('2026-12-01');
    expect(seriesUtc.comparison?.finance.snapshotTo).toBe('2026-12-07');
    expect(seriesUtc.comparison?.finance.snapshotPreviousFrom).toBe('2026-11-01');
    expect(seriesUtc.comparison?.finance.snapshotPreviousTo).toBe('2026-11-07');
    // Cursor pagination reads past 50 deals; in UTC, wonBoundary falls in prior window (Nov 30).
    expect(seriesUtc.crm.openDealsCount).toBe(50);
    expect(seriesUtc.crm.wonDealsCount).toBe(2);
    expect(seriesUtc.comparison?.crm.truncated).toBe(false);
    expect(seriesUtc.comparison?.crm.wonDealsCount).toEqual({
      current: '1',
      previous: '1',
      delta: '0',
      deltaPct: '0',
    });
    expect(seriesUtc.comparison?.crm.wonAmount).toEqual({
      current: '250',
      previous: '100',
      delta: '150',
      deltaPct: '150',
    });
    // 7-day marketing window does not match monthly finance window, so blendedRoas delta is omitted honestly.
    expect(seriesUtc.comparison?.marketing.blendedRoas).toBeNull();

    // In Asia/Ho_Chi_Minh, 2026-11-30T22:00:00Z is 2026-12-01 (current window), so both won deals land in current window.
    const seriesVn = await rt.query<AnalyticsOverviewSeriesView>(
      'analytics.overview.series',
      { from: '2026-12-01', to: '2026-12-07', timeZone: 'Asia/Ho_Chi_Minh' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(seriesVn.comparison?.timeZone).toBe('Asia/Ho_Chi_Minh');
    expect(seriesVn.comparison?.crm.wonDealsCount).toEqual({
      current: '2',
      previous: '0',
      delta: '2',
      deltaPct: null,
    });
    expect(seriesVn.comparison?.crm.wonAmount).toEqual({
      current: '350',
      previous: '0',
      delta: '350',
      deltaPct: null,
    });

    // Cross-month custom range (Jan 31 to Feb 1) does not match a full revenue month, so blendedRoas is null (#13916).
    await withAdmin(async (c) => {
      const entityRes = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
        [org.orgId],
      );
      const entityId = entityRes.rows[0]?.id;
      const entryFeb = randomUUID();
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.journal_entry
             (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, '2026-02-15'::date, 'Feb revenue for ROAS test', 'finance.journal_voucher', $3::uuid, $4::uuid)`,
          [org.orgId, entryFeb, randomUUID(), entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line
             (org_id, entry_id, line_no, account_code, debit, credit, memo, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, 1, '111', '500', '0', 'Cash Feb', $3::uuid),
                  ($1::uuid, $2::uuid, 2, '511', '0', '500', 'Revenue Feb', $3::uuid)`,
          [org.orgId, entryFeb, entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.period_balance_delta
             (org_id, entry_id, account_code, period_month, debit, credit, line_count, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, '111', '2026-02-01'::date, '500', '0', 1, $3::uuid),
                  ($1::uuid, $2::uuid, '511', '2026-02-01'::date, '0', '500', 1, $3::uuid)`,
          [org.orgId, entryFeb, entityId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
      const connRoas = randomUUID();
      const adAccountRoas = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES ($1, $2, 'sandbox_ads', 'roas-ext-usd', 'Roas USD', $3)`,
        [org.orgId, connRoas, owner],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone)
         VALUES ($1, $2, $3, 'sandbox_ads', 'roas-act-usd', 'Roas USD', '2026-01-01', 'USD', 'UTC')`,
        [org.orgId, adAccountRoas, connRoas],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_spend_day (org_id, ad_account_id, level, external_object_id, object_name, day, currency, spend, impressions, clicks, results)
         VALUES ($1, $2, 'account', 'roas-act-usd', 'Roas USD', '2026-02-01', 'USD', '100', 100, 10, '{}'::jsonb)`,
        [org.orgId, adAccountRoas],
      );
    });

    const crossMonthSeries = await rt.query<AnalyticsOverviewSeriesView>(
      'analytics.overview.series',
      { from: '2026-01-31', to: '2026-02-01', timeZone: 'UTC' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(crossMonthSeries.marketing.adSpend).toBe('100');
    expect(crossMonthSeries.marketing.blendedRoas).toBeNull();

    // Full completed month (Feb 1..28) still computes blendedRoas normally (500 / 100 = 5).
    const fullFebSeries = await rt.query<AnalyticsOverviewSeriesView>(
      'analytics.overview.series',
      { from: '2026-02-01', to: '2026-02-28', timeZone: 'UTC' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(fullFebSeries.marketing.adSpend).toBe('100');
    expect(fullFebSeries.marketing.blendedRoas).toBe('5');

    // Completed full calendar month (Nov 1..30) compares against full previous month (Oct 1..31), not Oct 2..31.
    const seriesCompletedMonth = await rt.query<AnalyticsOverviewSeriesView>(
      'analytics.overview.series',
      { from: '2026-11-01', to: '2026-11-30', timeZone: 'UTC' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(seriesCompletedMonth.comparison?.previousFrom).toBe('2026-10-01');
    expect(seriesCompletedMonth.comparison?.previousTo).toBe('2026-10-31');

    // Full-month series request for the current incomplete month (Dec 1..31) clamps against pinned today (Dec 15)
    // and withholds months[] % deltas and ROAS comparison (never a date-dependent time bomb after Dec 31).
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-15T12:00:00Z') });
    try {
      const seriesCurrentMonth = await rt.query<AnalyticsOverviewSeriesView>(
        'analytics.overview.series',
        { from: '2026-12-01', to: '2026-12-31', timeZone: 'UTC' },
        { actor: asUser(owner), orgId: org.orgId },
      );
      expect(seriesCurrentMonth.comparison?.previousFrom).toBe('2026-11-01');
      expect(seriesCurrentMonth.comparison?.previousTo).toBe('2026-11-15');
      expect(seriesCurrentMonth.comparison?.finance.revenue.deltaPct).toBeNull();
      expect(seriesCurrentMonth.comparison?.finance.expenses.deltaPct).toBeNull();
      expect(seriesCurrentMonth.comparison?.marketing.blendedRoas).toBeNull();

      // Future month (2027-01) withholds deltaPct on all KPIs rather than emitting -100% against December.
      const futureOverview = await rt.execute<AnalyticsOverviewView>(
        'analytics.overview.get',
        { month: '2027-01', timeZone: 'UTC' },
        { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
      );
      expect(futureOverview.comparison?.marketing.adSpend.deltaPct).toBeNull();
      expect(futureOverview.comparison?.crm.wonDealsCount.deltaPct).toBeNull();
      expect(futureOverview.comparison?.crm.wonAmount.deltaPct).toBeNull();
      expect(futureOverview.comparison?.marketing.blendedRoas).toBeNull();

      // Non-full-month series spanning today (Dec 1..20 with today = Dec 15) clamps KPI bounds to Dec 1..15 vs Nov 16..30.
      const partialFutureSeries = await rt.query<AnalyticsOverviewSeriesView>(
        'analytics.overview.series',
        { from: '2026-12-01', to: '2026-12-20', timeZone: 'UTC' },
        { actor: asUser(owner), orgId: org.orgId },
      );
      expect(partialFutureSeries.comparison?.previousFrom).toBe('2026-11-16');
      expect(partialFutureSeries.comparison?.previousTo).toBe('2026-11-30');
      expect(partialFutureSeries.comparison?.finance.snapshotTo).toBe('2026-12-15');
    } finally {
      vi.useRealTimers();
    }
  });

  it('includes prior month-end day when a completed month is shorter than the previous month (#13848)', async () => {
    const db = createDb(pool);
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `overview-monthend-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });
    const org = await createOrg(rt, asUser(owner), `Overview MonthEnd Org ${randomUUID().slice(0, 6)}`);

    await withAdmin(async (c) => {
      const entityRes = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
        [org.orgId],
      );
      const entityId = entityRes.rows[0]?.id;
      await c.query('BEGIN');
      try {
        const entryOct = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry
             (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, '2026-10-31'::date, 'Oct 31 month-end revenue', 'finance.journal_voucher', $3::uuid, $4::uuid)`,
          [org.orgId, entryOct, randomUUID(), entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line
             (org_id, entry_id, line_no, account_code, debit, credit, memo, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, 1, '111', '500', '0', 'Cash Oct 31', $3::uuid),
                  ($1::uuid, $2::uuid, 2, '511', '0', '500', 'Revenue Oct 31', $3::uuid)`,
          [org.orgId, entryOct, entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.period_balance_delta
             (org_id, entry_id, account_code, period_month, debit, credit, line_count, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, '111', '2026-10-01'::date, '500', '0', 1, $3::uuid),
                  ($1::uuid, $2::uuid, '511', '2026-10-01'::date, '0', '500', 1, $3::uuid)`,
          [org.orgId, entryOct, entityId],
        );
        // Seed non-zero November revenue (300) and expense (100) so the incomplete-month guard is meaningfully exercised.
        const entryNov = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry
             (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, '2026-11-15'::date, 'Nov revenue and opex', 'finance.journal_voucher', $3::uuid, $4::uuid)`,
          [org.orgId, entryNov, randomUUID(), entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line
             (org_id, entry_id, line_no, account_code, debit, credit, memo, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, 1, '111', '200', '0', 'Cash Nov 15', $3::uuid),
                  ($1::uuid, $2::uuid, 2, '642', '100', '0', 'Expense Nov 15', $3::uuid),
                  ($1::uuid, $2::uuid, 3, '511', '0', '300', 'Revenue Nov 15', $3::uuid)`,
          [org.orgId, entryNov, entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.period_balance_delta
             (org_id, entry_id, account_code, period_month, debit, credit, line_count, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, '111', '2026-11-01'::date, '200', '0', 1, $3::uuid),
                  ($1::uuid, $2::uuid, '642', '2026-11-01'::date, '100', '0', 1, $3::uuid),
                  ($1::uuid, $2::uuid, '511', '2026-11-01'::date, '0', '300', 1, $3::uuid)`,
          [org.orgId, entryNov, entityId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
      // Seed fractional VND ad spend across 3 days (0.4 each -> 1 total via total.spend, not 0 via rounded days[].spend).
      const connVnd = randomUUID();
      const adAccountVnd = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES ($1, $2, 'sandbox_ads', 'frac-ext-vnd', 'Meta Frac VND', $3)`,
        [org.orgId, connVnd, owner],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone)
         VALUES ($1, $2, $3, 'sandbox_ads', 'frac-act-vnd', 'Meta Frac VND', '2026-01-01', 'VND', 'UTC')`,
        [org.orgId, adAccountVnd, connVnd],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_spend_day (org_id, ad_account_id, level, external_object_id, object_name, day, currency, spend, impressions, clicks, results)
         VALUES ($1, $2, 'account', 'frac-act-vnd', 'Meta Frac VND', '2026-10-10', 'VND', '0.4', 10, 1, '{}'::jsonb),
                ($1, $2, 'account', 'frac-act-vnd', 'Meta Frac VND', '2026-10-11', 'VND', '0.4', 10, 1, '{}'::jsonb),
                ($1, $2, 'account', 'frac-act-vnd', 'Meta Frac VND', '2026-10-12', 'VND', '0.4', 10, 1, '{}'::jsonb)`,
        [org.orgId, adAccountVnd],
      );
    });

    const overview = await rt.execute<AnalyticsOverviewView>(
      'analytics.overview.get',
      { month: '2026-11', timeZone: 'UTC' },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(overview.comparison?.finance.snapshotPreviousFrom).toBe('2026-10-01');
    expect(overview.comparison?.finance.snapshotPreviousTo).toBe('2026-10-31');
    expect(overview.comparison?.finance.revenue.previous).toBe('500');
    expect(overview.comparison?.finance.profit.previous).toBe('500');
    expect(overview.comparison?.finance.cash.previous).toBe('500');
    expect(overview.comparison?.marketing.adSpend.previous).toBe('1');

    // Pin Date mid-December so non-zero Nov revenue (300) and expenses (100) prove incomplete-month deltaPct is withheld.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-15T12:00:00Z') });
    try {
      const decSeries = await rt.query<AnalyticsOverviewSeriesView>(
        'analytics.overview.series',
        { from: '2026-12-01', to: '2026-12-31', timeZone: 'UTC' },
        { actor: asUser(owner), orgId: org.orgId },
      );
      expect(decSeries.comparison?.finance.revenue.previous).toBe('300');
      expect(decSeries.comparison?.finance.revenue.deltaPct).toBeNull();
      expect(decSeries.comparison?.finance.expenses.previous).toBe('100');
      expect(decSeries.comparison?.finance.expenses.deltaPct).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists and acknowledges anomaly alerts with RBAC, tenant isolation, idempotency, safe audit, and MODULE_OFF gating (#13848)', async () => {
    const db = createDb(pool);
    const ownerA = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `alert-owner-a-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });
    const memberA = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `alert-member-a-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });
    const viewerA = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `alert-viewer-a-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });
    const ownerB = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `alert-owner-b-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });

    const orgA = await createOrg(rt, asUser(ownerA), `Alert Org A ${randomUUID().slice(0, 6)}`);
    const orgB = await createOrg(rt, asUser(ownerB), `Alert Org B ${randomUUID().slice(0, 6)}`);

    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
        [orgA.orgId, memberA, viewerA],
      ),
    );

    const sourceA = await rt.execute<AnalyticsSourceView>(
      'analytics.source.create',
      { kind: 'ludy_internal', layer: 'rollup', name: 'Alert Source A' },
      { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    const alert1 = randomUUID();
    const alert2 = randomUUID();
    const alertB = randomUUID();
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_analytics.anomaly_alert
           (org_id, id, source_id, metric_key, metric_date, baseline_numeric, actual_numeric, delta_pct, currency_code, severity, ai_summary, acknowledged_at)
         VALUES
           ($1, $3, $5, 'revenue', '2026-12-20', '1000.000000', '1500.250000', '50.0250', 'VND', 'critical', 'Sensitive explanation text', NULL),
           ($1, $4, NULL, 'orders', '2026-12-19', '10.000000', '10.000000', '0.0000', 'VND', 'info', NULL, now()),
           ($2, $6, NULL, 'revenue', '2026-12-21', '500.000000', '200.000000', '-60.0000', 'VND', 'warning', NULL, NULL)`,
        [orgA.orgId, orgB.orgId, alert1, alert2, sourceA.id, alertB],
      ),
    );

    // Viewer can list Org A's alerts (filtered and ordered newest first).
    const allA = await rt.query<AnalyticsAlertListView>(
      'analytics.alert.list',
      {},
      { actor: asUser(viewerA), orgId: orgA.orgId },
    );
    expect(allA.unacknowledgedCount).toBe(1);
    expect(allA.items.map((a) => a.id)).toEqual([alert1, alert2]);
    expect(allA.items[0]).toMatchObject({
      sourceId: sourceA.id,
      metricKey: 'revenue',
      metricDate: '2026-12-20',
      baselineValue: '1000',
      actualValue: '1500.25',
      deltaPct: '50.025',
      severity: 'critical',
      acknowledgedAt: null,
    });

    const unackedA = await rt.query<AnalyticsAlertListView>(
      'analytics.alert.list',
      { unacknowledgedOnly: true, severity: 'critical', metricKey: 'revenue', sourceId: sourceA.id },
      { actor: asUser(memberA), orgId: orgA.orgId },
    );
    expect(unackedA.items.map((a) => a.id)).toEqual([alert1]);

    // Limit bound works.
    const limitedA = await rt.query<AnalyticsAlertListView>(
      'analytics.alert.list',
      { limit: 1 },
      { actor: asUser(ownerA), orgId: orgA.orgId },
    );
    expect(limitedA.items).toHaveLength(1);
    expect(limitedA.unacknowledgedCount).toBe(1);

    // Viewer cannot acknowledge (403).
    await expect(
      rt.execute(
        'analytics.alert.acknowledge',
        { alertId: alert1 },
        { actor: asUser(viewerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-tenant acknowledge fails with 404.
    await expect(
      rt.execute(
        'analytics.alert.acknowledge',
        { alertId: alert1 },
        { actor: asUser(ownerB), orgId: orgB.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // Member acknowledges alert1 cleanly.
    const ackedFirst = await rt.execute<AnalyticsAlertView>(
      'analytics.alert.acknowledge',
      { alertId: alert1 },
      { actor: asUser(memberA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(ackedFirst.acknowledgedAt).not.toBeNull();

    // Idempotent second acknowledge preserves original acknowledgedAt timestamp.
    const ackedSecond = await rt.execute<AnalyticsAlertView>(
      'analytics.alert.acknowledge',
      { alertId: alert1 },
      { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(ackedSecond.acknowledgedAt).toBe(ackedFirst.acknowledgedAt);

    // Audit detail omits ai_summary and raw numeric values.
    const auditRow = await withAdmin(async (c) => {
      const { rows } = await c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'analytics.alert.acknowledge'
         ORDER BY occurred_at DESC LIMIT 1`,
        [orgA.orgId],
      );
      return rows[0];
    });
    expect(auditRow?.detail).toMatchObject({
      alertId: alert1,
      metricKey: 'revenue',
      severity: 'critical',
      alreadyAcknowledged: true,
    });
    expect(JSON.stringify(auditRow?.detail ?? {})).not.toContain('Sensitive explanation text');

    const afterListA = await rt.query<AnalyticsAlertListView>(
      'analytics.alert.list',
      { unacknowledgedOnly: true },
      { actor: asUser(ownerA), orgId: orgA.orgId },
    );
    expect(afterListA.items).toEqual([]);
    expect(afterListA.unacknowledgedCount).toBe(0);

    // Org B's alert remains untouched.
    const listB = await rt.query<AnalyticsAlertListView>(
      'analytics.alert.list',
      { unacknowledgedOnly: true },
      { actor: asUser(ownerB), orgId: orgB.orgId },
    );
    expect(listB.items.map((a) => a.id)).toEqual([alertB]);

    // MODULE_OFF gate blocks both alert.list and alert.acknowledge.
    await rt.execute(
      'kernel.org.set_app',
      { module: 'analytics', enabled: false },
      { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      rt.query('analytics.alert.list', {}, { actor: asUser(ownerA), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'MODULE_OFF' });
    await expect(
      rt.execute(
        'analytics.alert.acknowledge',
        { alertId: alert1 },
        { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF' });
  });

  it('skips cross-app KPI queries when analytics.overview.series is called with includeKpis: false (#13910)', async () => {
    const db = createDb(pool);
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `skip-kpis-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });
    const org = await createOrg(rt, asUser(owner), `Skip KPIs Org ${randomUUID().slice(0, 6)}`);

    const source = await rt.execute<AnalyticsSourceView>(
      'analytics.source.create',
      { kind: 'csv', layer: 'fallback', name: 'Series Only CSV' },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute<AnalyticsMetricImportCsvResult>(
      'analytics.metric.import_csv',
      {
        sourceId: source.id,
        csv: 'date,metric_key,value,currency,sample_count\n2026-10-15,orders,12,VND,12\n2026-10-16,orders,15,VND,15',
      },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const crossAppNames = new Set([
      'finance.overview',
      'crm.deal.list',
      'ads.account.list',
      'ads.spend.summary',
    ]);
    const crossAppCalls: string[] = [];
    const wrapCrossApp = (queries: readonly unknown[]): QueryDef<unknown, unknown>[] =>
      (queries as readonly QueryDef<unknown, unknown>[]).map((q) =>
        crossAppNames.has(q.name)
          ? {
              ...q,
              handler: async (ctx, input, sink) => {
                crossAppCalls.push(q.name);
                return sink === undefined ? q.handler(ctx, input) : q.handler(ctx, input, sink);
              },
            }
          : q,
      );

    const spiedRt = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands, ...crmCommands, ...adsCommands, ...analyticsCommands],
      queries: [
        ...kernelQueries({ inboundDomain: null }),
        ...wrapCrossApp(financeQueries),
        ...wrapCrossApp(crmQueries),
        ...wrapCrossApp(adsQueries),
        ...analyticsQueries,
      ],
    });

    const seriesOnly = await spiedRt.query<AnalyticsOverviewSeriesView>(
      'analytics.overview.series',
      { from: '2026-10-01', to: '2026-10-31', timeZone: 'UTC', includeKpis: false },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(crossAppCalls).toEqual([]);
    expect(seriesOnly.metricKeys).toEqual(['orders']);
    expect(seriesOnly.series).toHaveLength(2);
    expect(seriesOnly.finance.available).toBe(false);
    expect(seriesOnly.crm.available).toBe(false);
    expect(seriesOnly.marketing.available).toBe(false);
    expect(seriesOnly.comparison).toBeUndefined();

    const withKpis = await spiedRt.query<AnalyticsOverviewSeriesView>(
      'analytics.overview.series',
      { from: '2026-10-01', to: '2026-10-31', timeZone: 'UTC' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(crossAppCalls).toContain('finance.overview');
    expect(crossAppCalls).toContain('crm.deal.list');
    expect(crossAppCalls).toContain('ads.account.list');
    expect(withKpis.comparison).toBeDefined();
  });
});
