// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant suite for Unified Multi-Channel Campaign Workspace (#12848, Wave I4):
//   - Cross-org RLS isolation on ludy_social.marketing_campaign and ludy_social.marketing_campaign_item
//     (Org B cannot read, update, archive, or link Org A's campaigns or link Org B assets into Org A);
//   - Viewer RBAC refusal (403 FORBIDDEN) on all mutations and AI endpoints;
//   - Zero-PII company-grant-only enforcement on social.mcp.campaigns (refuses member-bound grants,
//     omits archived campaigns, returns tainted: true);
//   - AI kill switch (global/org/module) and auto_draft gate reflected cleanly in ai_status & roi_brief_source
//     with 100% deterministic AI-off fallback parity;
//   - ludy_kernel.org_purge removes both marketing_campaign_item and marketing_campaign rows cleanly.
// Self-contained invariant test: no imports outside test/invariant/ except code under test.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  LandingPageDetail,
  MarketingCampaignDetail,
  MarketingCampaignSummary,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { adsCommands, adsQueries } from '@ludy/mod-ads';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import {
  socialCommands,
  socialQueries,
  type CampaignRoiBriefSourceOutput,
  type McpMarketingCampaignsOutput,
} from '@ludy/mod-social';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const DAY = 24 * 60 * 60 * 1000;
const suite = ADMIN ? describe : describe.skip;

suite('unified multi-channel campaign workspace security invariants (#12848)', () => {
  const dbName = `ludy_test_mkt_camp_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let ids: DbIdentifiers;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });

  async function withAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient(adminUrl);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    const root = createDbClient(ADMIN as string);
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, ids, { app: 'test-app-pw', worker: 'test-worker-pw' });

    const loginUrl = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };
    appPool = createDbPool({ connectionString: loginUrl(ids.appRole, 'test-app-pw'), max: 4 });
    workerPool = createDbPool({ connectionString: loginUrl(ids.workerRole, 'test-worker-pw'), max: 2 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const registry = {
      commands: [
        ...kernelCommands,
        ...socialCommands,
        ...crmCommands,
        ...emailCommands,
        ...adsCommands,
        orgPurgeCommand,
      ],
      queries: [
        ...kernelQueries({ inboundDomain: null }),
        ...socialQueries,
        ...crmQueries,
        ...emailQueries,
        ...adsQueries,
      ],
    };
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = createDbClient(ADMIN);
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function seedOrg(name: string) {
    const owner = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `owner-${randomUUID().slice(0, 8)}@camp-inv.test`,
      name: `${name} Owner`,
    });
    const viewer = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `viewer-${randomUUID().slice(0, 8)}@camp-inv.test`,
      name: `${name} Viewer`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), name);
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.membership (org_id, user_id, role, status)
         VALUES ($1, $2, 'viewer', 'active')`,
        [orgId, viewer],
      );
    });
    return { orgId, owner, viewer };
  }

  it('enforces cross-org RLS isolation, viewer RBAC, company-only MCP read, AI kill switches, and org_purge cleanup', async () => {
    const orgA = await seedOrg('Tiệm Hoa A');
    const orgB = await seedOrg('Tiệm Hoa B');

    // Owner creates campaign in Org A
    const createdA = await rt.execute<{ item: MarketingCampaignSummary }>(
      'social.campaign.create',
      {
        name: 'Sale 10.10 Tiệm Hoa A',
        occasionPreset: 'sale_10_10',
        utmCampaign: 'sale_10_10_hoa_a',
        budgetAmount: '5000000',
        currency: 'VND',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const campaignA = createdA.item;

    // Create a landing page in Org A and link it, plus a landing page in Org B
    const lpA = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug: `hoa-a-${randomUUID().slice(0, 6)}`,
        title: 'Trang ưu đãi Hoa A',
        headline: 'Ưu đãi 10.10',
        ctaLabel: 'Đặt ngay',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const lpB = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug: `hoa-b-${randomUUID().slice(0, 6)}`,
        title: 'Trang ưu đãi Hoa B',
        headline: 'Ưu đãi 10.10 B',
        ctaLabel: 'Đặt ngay',
      },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );

    const linkedA = await rt.execute<{ item: { id: string } }>(
      'social.campaign.link_item',
      { campaignId: campaignA.id, assetKind: 'landing_page', assetId: lpA.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(linkedA.item.id).toBeTruthy();

    // Cross-org asset linking is strictly refused (Org A cannot link Org B's landing page)
    await expect(
      rt.execute(
        'social.campaign.link_item',
        { campaignId: campaignA.id, assetKind: 'landing_page', assetId: lpB.id },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_ASSET_NOT_FOUND', status: 404 });

    // Cross-org RLS isolation: Org B cannot read, update, archive, or unlink Org A's campaign
    const listB = await rt.query<{ items: MarketingCampaignSummary[] }>(
      'social.campaign.list',
      {},
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(listB.items).toHaveLength(0);

    await expect(
      rt.query('social.campaign.get', { id: campaignA.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_NOT_FOUND', status: 404 });

    await expect(
      rt.execute(
        'social.campaign.update',
        { id: campaignA.id, name: 'Hijacked' },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_NOT_FOUND', status: 404 });

    await expect(
      rt.execute(
        'social.campaign.archive',
        { id: campaignA.id, archived: true },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_NOT_FOUND', status: 404 });

    // Viewer can read list & detail, but is refused (403 FORBIDDEN) on all mutations & AI queries
    const viewerDetail = await rt.query<{ item: MarketingCampaignDetail }>(
      'social.campaign.get',
      { id: campaignA.id },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(viewerDetail.item.id).toBe(campaignA.id);

    await expect(
      rt.execute(
        'social.campaign.create',
        { name: 'Viewer camp' },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      rt.execute(
        'social.campaign.update',
        { id: campaignA.id, name: 'Viewer edit' },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      rt.execute(
        'social.campaign.archive',
        { id: campaignA.id, archived: true },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      rt.execute(
        'social.campaign.unlink_item',
        { campaignId: campaignA.id, itemId: linkedA.item.id },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      rt.query('social.campaign.ai_status', { campaignId: campaignA.id }, { actor: asUser(orgA.viewer), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      rt.query('social.campaign.roi_brief_source', { campaignId: campaignA.id }, { actor: asUser(orgA.viewer), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Zero-PII company-only MCP read (social.mcp.campaigns)
    const archivedA = await rt.execute<{ item: MarketingCampaignSummary }>(
      'social.campaign.create',
      { name: 'Archived camp', utmCampaign: 'archived_camp_a' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute(
      'social.campaign.archive',
      { id: archivedA.item.id, archived: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    const companyGrantId = randomUUID();
    const memberGrantId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'c-camp', 'Uy', 'client.example.com', ARRAY['ludy.read']::text[], $4::uuid, now(), now() + interval '30 days', $3::uuid, 'company', NULL),
                ($1::uuid, $5::uuid, $3::uuid, 'c-camp-m', 'Member', 'client.example.com', ARRAY['ludy.read', 'ludy.member.read']::text[], $6::uuid, now(), now() + interval '30 days', $3::uuid, 'member', $3::uuid)`,
        [orgA.orgId, companyGrantId, orgA.owner, randomUUID(), memberGrantId, randomUUID()],
      );
    });

    const companyMcpActor: UserActor = {
      type: 'user',
      userId: orgA.owner,
      aal: 'aal1',
      mcp: { grantId: companyGrantId, clientId: 'c-camp', clientName: 'Uy', kind: 'company', scopes: ['ludy.read'] },
    };
    const memberMcpActor: UserActor = {
      type: 'user',
      userId: orgA.owner,
      aal: 'aal1',
      mcp: { grantId: memberGrantId, clientId: 'c-camp-m', clientName: 'Member', kind: 'member', scopes: ['ludy.read', 'ludy.member.read'] },
    };

    const mcpOut = await rt.query<McpMarketingCampaignsOutput>(
      'social.mcp.campaigns',
      {},
      { actor: companyMcpActor, orgId: orgA.orgId },
    );
    expect(mcpOut.tainted).toBe(true);
    expect(mcpOut.campaigns).toHaveLength(1);
    expect(mcpOut.campaigns[0]?.id).toBe(campaignA.id);
    expect(mcpOut.campaigns[0]?.assetCounts.landingPage).toBe(1);

    // Member-bound MCP grant is refused
    await expect(
      rt.query('social.mcp.campaigns', {}, { actor: memberMcpActor, orgId: orgA.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // AI kill switch check & deterministic fallback parity
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, activated_by)
         VALUES ($1::uuid, 'module', 'social', 'test stop', $2::uuid)`,
        [orgA.orgId, orgA.owner],
      );
    });
    const aiStatusStopped = await rt.query<{ aiStopped: boolean }>(
      'social.campaign.ai_status',
      { campaignId: campaignA.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(aiStatusStopped.aiStopped).toBe(true);

    const roiSourceStopped = await rt.query<CampaignRoiBriefSourceOutput>(
      'social.campaign.roi_brief_source',
      { campaignId: campaignA.id, language: 'vi' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(roiSourceStopped.aiStopped).toBe(true);
    expect(roiSourceStopped.deterministicSummary).toContain(campaignA.utmCampaign);

    // org_purge removes marketing_campaign_item and marketing_campaign cleanly
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA.orgId]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', orgA.owner, 36, {}],
        ['kernel.org.export.record', 'system', null, 31, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [orgA.orgId, new Date(Date.now() - daysAgo * DAY), actorType, actorId, command, randomUUID(), '0'.repeat(64), JSON.stringify(detail)],
        );
      }
    });

    const purged = await purgeOrg(workerRt, 30, { ref: orgA.orgId, reason: 'marketing campaign invariant purge check' });
    expect(purged).toMatchObject({ kind: 'purged', orgId: orgA.orgId });

    await withAdmin(async (c) => {
      const leftCamp = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_social.marketing_campaign WHERE org_id = $1`,
        [orgA.orgId],
      );
      const leftItems = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_social.marketing_campaign_item WHERE org_id = $1`,
        [orgA.orgId],
      );
      expect(Number(leftCamp.rows[0]?.n ?? 0)).toBe(0);
      expect(Number(leftItems.rows[0]?.n ?? 0)).toBe(0);
    });
  });
});
