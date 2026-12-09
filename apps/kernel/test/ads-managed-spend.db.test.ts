// SPDX-License-Identifier: AGPL-3.0-only
// Real PostgreSQL tests for monthly Ludy-managed vs external ad spend attribution (#7749, ADR-0027):
// verifies exact join attribution between `ludy_ads.ad_spend_day` and Ludy's launch ledger
// (`ludy_ads.ad_object` + `ludy_ads.ad_launch`), ignoring account-level rows, multi-currency separation,
// month filtering, RLS tenant isolation, and the read-only HTTP route `GET /api/orgs/:orgId/ads/managed-spend`.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdsManagedSpendSummary } from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import { adsCommands, adsQueries } from '@ludy/mod-ads';
import { mountAdsManagedSpendRoutes } from '../src/ads-managed-spend.ts';
import type { AuthUser } from '../src/auth.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const PLAN_HASH = `sha256:${'a'.repeat(64)}`;

suite('ads.spend.managed & GET /api/orgs/:orgId/ads/managed-spend (#7749)', () => {
  const dbName = `ludy_test_ads_managed_spend_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let api: Runtime;
  let ownerA = '';
  let viewerA = '';
  let ownerB = '';
  let orgA = '';
  let orgB = '';
  let accountVndA = '';
  let accountUsdA = '';
  let accountB = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function seedAccount(orgId: string, who: string, currency: 'VND' | 'USD'): Promise<{ accountId: string; entity: string }> {
    const connectionId = randomUUID();
    const accountId = randomUUID();
    return admin(async (c) => {
      const entity = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true', [orgId])).rows[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, scopes, connected_by)
         VALUES ($1, $2, 'sandbox_ads', $3, $4, '{}', $5)`,
        [orgId, connectionId, `act-${connectionId.slice(0, 8)}`, `Sandbox Ads ${currency}`, who],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_account (org_id, id, legal_entity_id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone)
         VALUES ($1, $2, $3, $4, 'sandbox_ads', $5, $6, '2026-01-01', $7, 'Asia/Ho_Chi_Minh')`,
        [orgId, accountId, entity, connectionId, `act-${connectionId.slice(0, 8)}`, `Ads ${currency}`, currency],
      );
      return { accountId, entity };
    });
  }

  async function seedLaunchedCampaign(orgId: string, who: string, accountId: string, currency: 'VND' | 'USD', externalCampaignId: string): Promise<void> {
    const draftId = randomUUID();
    const proposalId = randomUUID();
    const launchId = randomUUID();
    await admin(async (c) => {
      const entity = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true', [orgId])).rows[0]?.id as string;
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_campaign_draft DISABLE TRIGGER campaign_draft_guard');
        await c.query('ALTER TABLE ludy_ads.ad_launch DISABLE TRIGGER launch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_object DISABLE TRIGGER object_guard');
        await c.query(
          `INSERT INTO ludy_ads.ad_campaign_draft
             (org_id, id, ad_account_id, legal_entity_id, name, objective, status, daily_budget, start_on, end_on, origin, proposal_id, approved_at, created_by)
           VALUES ($1, $2, $3, $4, 'Managed Campaign', 'traffic', 'approved', '100000', '2026-12-01', '2026-12-31', 'human', $5, pg_catalog.now(), $6)`,
          [orgId, draftId, accountId, entity, proposalId, who],
        );
        await c.query(
          `INSERT INTO ludy_ads.ad_launch
             (org_id, id, ad_account_id, legal_entity_id, draft_id, proposal_id, plan_hash, state, step, currency, daily_budget, start_on, end_on, amount, commit_until, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'live', 'live', $8, '100000', '2026-12-01', '2026-12-31', '3100000', '2026-12-31', $9)`,
          [orgId, launchId, accountId, entity, draftId, proposalId, PLAN_HASH, currency, who],
        );
        await c.query(
          `INSERT INTO ludy_ads.ad_object
             (org_id, id, ad_account_id, legal_entity_id, launch_id, slot, level, external_id, name, configured_status)
           VALUES ($1, $2, $3, $4, $5, 'campaign', 'campaign', $6, 'Ludy Managed Campaign', 'paused')`,
          [orgId, randomUUID(), accountId, entity, launchId, externalCampaignId],
        );
        await c.query('ALTER TABLE ludy_ads.ad_object ENABLE ALWAYS TRIGGER object_guard');
        await c.query('ALTER TABLE ludy_ads.ad_launch ENABLE ALWAYS TRIGGER launch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_campaign_draft ENABLE ALWAYS TRIGGER campaign_draft_guard');
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });
  }

  async function seedSpendDay(
    orgId: string,
    accountId: string,
    level: 'account' | 'campaign',
    externalObjectId: string,
    day: string,
    currency: 'VND' | 'USD',
    spend: string,
  ): Promise<void> {
    await admin(async (c) => {
      const entity = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true', [orgId])).rows[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_ads.ad_spend_day
           (org_id, ad_account_id, legal_entity_id, level, external_object_id, object_name, day, currency, spend, impressions, clicks)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1000, 50)`,
        [orgId, accountId, entity, level, externalObjectId, externalObjectId, day, currency, spend],
      );
    });
  }

  function createRouteApp(user: AuthUser): Hono<{ Variables: { user: AuthUser } }> {
    const app = new Hono<{ Variables: { user: AuthUser } }>();
    app.use('/api/*', async (c, next) => {
      c.set('user', user);
      await next();
    });
    mountAdsManagedSpendRoutes(app, {
      runtime: api,
      problem: (c, error) => {
        if (error instanceof DomainError) {
          return c.json({ code: error.code, message: error.message }, error.status as 400 | 403 | 404 | 422);
        }
        return c.json({ code: 'INTERNAL', message: 'Internal error' }, 500);
      },
    });
    return app;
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    pool = createPool({ connectionString: url.toString(), max: 4 });
    const db = createDb(pool);
    api = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...adsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries],
    });
    const identity = (tag: string) =>
      upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${tag}-${randomUUID().slice(0, 8)}@managed-spend.test`, name: null });
    ownerA = await identity('owner-a');
    viewerA = await identity('viewer-a');
    ownerB = await identity('owner-b');
    orgA = (await createOrg(api, asUser(ownerA), 'Org A Managed Spend')).orgId;
    orgB = (await createOrg(api, asUser(ownerB), 'Org B Managed Spend')).orgId;
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')", [orgA, viewerA]);
    });

    accountVndA = (await seedAccount(orgA, ownerA, 'VND')).accountId;
    accountUsdA = (await seedAccount(orgA, ownerA, 'USD')).accountId;
    accountB = (await seedAccount(orgB, ownerB, 'VND')).accountId;

    // Org A: one Ludy-managed VND campaign, one external VND campaign, one Ludy-managed USD campaign.
    await seedLaunchedCampaign(orgA, ownerA, accountVndA, 'VND', 'cmp-ludy-vnd-1');
    await seedLaunchedCampaign(orgA, ownerA, accountUsdA, 'USD', 'cmp-ludy-usd-1');

    // December 2026 campaign spend rows for Org A.
    await seedSpendDay(orgA, accountVndA, 'campaign', 'cmp-ludy-vnd-1', '2026-12-01', 'VND', '1200000');
    await seedSpendDay(orgA, accountVndA, 'campaign', 'cmp-ludy-vnd-1', '2026-12-02', 'VND', '800000');
    await seedSpendDay(orgA, accountVndA, 'campaign', 'cmp-ext-vnd-1', '2026-12-02', 'VND', '500000');
    // Account-level row MUST NOT be double-counted.
    await seedSpendDay(orgA, accountVndA, 'account', 'account', '2026-12-02', 'VND', '2500000');
    // Different month (November 2026) MUST NOT leak into December 2026.
    await seedSpendDay(orgA, accountVndA, 'campaign', 'cmp-ludy-vnd-1', '2026-11-30', 'VND', '999999');

    // USD managed + external spend for Org A in December 2026.
    await seedSpendDay(orgA, accountUsdA, 'campaign', 'cmp-ludy-usd-1', '2026-12-05', 'USD', '10.10');
    await seedSpendDay(orgA, accountUsdA, 'campaign', 'cmp-ludy-usd-1', '2026-12-06', 'USD', '20.20');
    await seedSpendDay(orgA, accountUsdA, 'campaign', 'cmp-ext-usd-1', '2026-12-06', 'USD', '45.70');

    // Org B uses the SAME external campaign ID ('cmp-ludy-vnd-1') without launching it through Ludy in Org B:
    // RLS + org_id join MUST treat it as external in Org B and never leak Org A's rows.
    await seedSpendDay(orgB, accountB, 'campaign', 'cmp-ludy-vnd-1', '2026-12-02', 'VND', '300000');
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('attributes Ludy-managed vs external spend accurately per currency and excludes account-level and other-month rows', async () => {
    const summary = await api.query<AdsManagedSpendSummary>('ads.spend.managed', { month: '2026-12' }, { actor: asUser(ownerA), orgId: orgA });
    expect(summary).toEqual({
      month: '2026-12',
      currencies: [
        {
          currency: 'USD',
          ludyManagedSpend: '30.30',
          externalSpend: '45.70',
          totalSpend: '76.00',
          managedCampaignCount: 1,
          externalCampaignCount: 1,
        },
        {
          currency: 'VND',
          ludyManagedSpend: '2000000',
          externalSpend: '500000',
          totalSpend: '2500000',
          managedCampaignCount: 1,
          externalCampaignCount: 1,
        },
      ],
    });
  });

  it('enforces org_id and RLS isolation between tenants even when external campaign IDs match', async () => {
    const summaryB = await api.query<AdsManagedSpendSummary>('ads.spend.managed', { month: '2026-12' }, { actor: asUser(ownerB), orgId: orgB });
    expect(summaryB).toEqual({
      month: '2026-12',
      currencies: [
        {
          currency: 'VND',
          ludyManagedSpend: '0',
          externalSpend: '300000',
          totalSpend: '300000',
          managedCampaignCount: 0,
          externalCampaignCount: 1,
        },
      ],
    });

    // Cross-tenant read by ownerB against orgA MUST be refused.
    await expect(
      api.query<AdsManagedSpendSummary>('ads.spend.managed', { month: '2026-12' }, { actor: asUser(ownerB), orgId: orgA }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('serves GET /api/orgs/:orgId/ads/managed-spend?month=YYYY-MM with auth, member scope, and strict month validation', async () => {
    const viewerApp = createRouteApp({
      userId: viewerA,
      email: 'viewer-a@managed-spend.test',
      name: null,
      aal: 'aal2',
      sessionId: randomUUID(),
      mfaAt: Math.floor(Date.now() / 1000),
    });
    const okRes = await viewerApp.request(`/api/orgs/${orgA}/ads/managed-spend?month=2026-12`);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('cache-control')).toBe('no-store');
    expect(await okRes.json()).toEqual({
      month: '2026-12',
      currencies: [
        {
          currency: 'USD',
          ludyManagedSpend: '30.30',
          externalSpend: '45.70',
          totalSpend: '76.00',
          managedCampaignCount: 1,
          externalCampaignCount: 1,
        },
        {
          currency: 'VND',
          ludyManagedSpend: '2000000',
          externalSpend: '500000',
          totalSpend: '2500000',
          managedCampaignCount: 1,
          externalCampaignCount: 1,
        },
      ],
    });

    // Invalid month returns 422.
    const badMonthRes = await viewerApp.request(`/api/orgs/${orgA}/ads/managed-spend?month=2026-13`);
    expect(badMonthRes.status).toBe(422);

    // Non-member returns 403.
    const outsiderApp = createRouteApp({
      userId: ownerB,
      email: 'owner-b@managed-spend.test',
      name: null,
      aal: 'aal2',
      sessionId: randomUUID(),
      mfaAt: Math.floor(Date.now() / 1000),
    });
    const forbiddenRes = await outsiderApp.request(`/api/orgs/${orgA}/ads/managed-spend?month=2026-12`);
    expect(forbiddenRes.status).toBe(403);

    // Extension token returns 403.
    const extApp = createRouteApp({
      userId: ownerA,
      email: 'owner-a@managed-spend.test',
      name: null,
      aal: 'aal2',
      sessionId: '',
      mfaAt: null,
      extension: {
        tokenId: randomUUID(),
        orgId: orgA,
        userId: ownerA,
        scopes: [],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    });
    const extRes = await extApp.request(`/api/orgs/${orgA}/ads/managed-spend?month=2026-12`);
    expect(extRes.status).toBe(403);
  });
});
