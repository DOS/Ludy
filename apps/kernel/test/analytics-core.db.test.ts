// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 Wave 1 Slice 1 DB tests (issue #9060, docs/plan/analytics-v1.md):
// - analytics.source.create and analytics.source.list execute through Runtime.execute() with role gates and tenant isolation
// - analytics.overview.get returns zero-setup cross-app Finance + CRM + Marketing summaries as decimal strings via @ludy/l10n-vn
// - ludy_analytics.query_usage_daily enforces D-3 default BigQuery scan-byte caps (1 GiB/query, 10 GiB/day)
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  ANALYTICS_DEFAULT_MAX_BYTES_PER_DAY,
  ANALYTICS_DEFAULT_MAX_BYTES_PER_QUERY,
  COWORKER_BY_MODULE,
  COWORKER_ROSTER,
  MODULE_CATALOG,
  ORG_KIND_APPS_OFF,
  type AnalyticsOverviewView,
  type AnalyticsSourceListView,
  type AnalyticsSourceView,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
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
});
