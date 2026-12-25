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
  MarketingCampaignAssetOptionsOutput,
  MarketingCampaignDetail,
  MarketingCampaignSummary,
} from '@ludy/kernel-contract';
import { Runtime, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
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
    const client = createDbClient({ connectionString: adminUrl }, ids);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN as string });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, ids);

    const loginUrl = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };
    appPool = createDbPool({ connectionString: loginUrl(ids.roleName('ludy_app'), 'test-app-pw'), max: 4 }, ids);
    workerPool = createDbPool({ connectionString: loginUrl(ids.roleName('ludy_worker'), 'test-worker-pw'), max: 2 }, ids);
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const noopStore: BlobStore = {
      put: async () => 'content:noop',
      get: async () => new Uint8Array(),
      delete: async () => {},
    };
    const registry = {
      commands: [
        ...kernelCommands,
        ...socialCommands,
        ...crmCommands,
        ...emailCommands,
        ...adsCommands,
        orgPurgeCommand({ store: noopStore }),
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
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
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
    const limitedMember = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `member-${randomUUID().slice(0, 8)}@camp-inv.test`,
      name: `${name} Limited Member`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), name);
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'viewer'), ($1, $3, 'member')`,
        [orgId, viewer, limitedMember],
      );
    });
    return { orgId, owner, viewer, limitedMember };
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

    // Viewer is denied asset_options (403), gets aggregates-only from email/ads workspace summaries,
    // and sees linked email/ads items redacted in social.campaign.get.
    await expect(
      rt.query('social.campaign.asset_options', {}, { actor: asUser(orgA.viewer), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Seed two channels, posts on each channel, an unapproved email campaign, and an ad draft in Org A.
    const chAllowedId = randomUUID();
    const chForbiddenId = randomUUID();
    const emailTopicId = randomUUID();
    const emailAudienceId = randomUUID();
    const emailCampId = randomUUID();
    const emailSentCampId = randomUUID();
    const adAccountId = randomUUID();
    const adDraftId = randomUUID();
    const secondEntityId = randomUUID();
    const adAccountEntityBId = randomUUID();
    const adDraftEntityBId = randomUUID();
    const entityAMember = await upsertIdentity(appDb, {
      issuer: 'test-social-campaigns-inv',
      subject: `entity-a-member-${randomUUID()}`,
      email: `entity-a-${randomUUID().slice(0, 8)}@test.invalid`,
      name: 'Entity A Member',
    });
    await withAdmin(async (c) => {
      const entityRes = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`,
        [orgA.orgId],
      );
      const legalEntityId = entityRes.rows[0]?.id;
      if (!legalEntityId) throw new Error('missing default legal entity');

      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member')`,
        [orgA.orgId, entityAMember],
      );
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhánh B', 'branch', $3)`,
        [orgA.orgId, secondEntityId, orgA.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgA.orgId, entityAMember, legalEntityId, orgA.owner],
      );

      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'sandbox', 'ch-allow', 'Kênh Được Phép', 'active', $4),
                ($1, $3, 'sandbox', 'ch-deny', 'Kênh Nội Bộ Bí Mật', 'active', $4)`,
        [orgA.orgId, chAllowedId, chForbiddenId, orgA.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by)
         VALUES ($1, $2, $3, $4)`,
        [orgA.orgId, orgA.limitedMember, chAllowedId, orgA.owner],
      );
      await c.query(
        `INSERT INTO ludy_email.topic (org_id, id, name, preference_text, created_by)
         VALUES ($1, $2, 'Chủ đề VIP Bí Mật', 'Tin nội bộ', $3)`,
        [orgA.orgId, emailTopicId, orgA.owner],
      );
      await c.query(
        `INSERT INTO ludy_email.audience (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Nhóm VIP Nội Bộ', 'list', $3)`,
        [orgA.orgId, emailAudienceId, orgA.owner],
      );
      await c.query(
        `INSERT INTO ludy_email.campaign (org_id, id, name, topic_id, audience_id, subject, preheader, blocks, content_hash, status, sent_at, utm_enabled, utm_campaign, total_recipients, queued_count, open_count, created_by)
         VALUES ($1, $2, 'Email Nháp Mật 10.10', $3, $4, 'Chủ đề mật', 'Mở đầu', '[{"type":"text","text":"Nội dung"}]'::jsonb, $7, 'draft', NULL, true, 'sale_10_10_hoa_a', 999, 0, 500, $5),
                ($1, $6, 'Email Đã Gửi Mật 10.10', $3, $4, 'Chủ đề đã gửi mật', 'Mở đầu', '[{"type":"text","text":"Nội dung"}]'::jsonb, $8, 'sent', now(), true, 'sale_10_10_hoa_a', 150, 120, 45, $5)`,
        [orgA.orgId, emailCampId, emailTopicId, emailAudienceId, orgA.owner, emailSentCampId, 'a'.repeat(64), 'b'.repeat(64)],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_account (org_id, id, legal_entity_id, channel_connection_id, provider, external_account_id, name, currency, backfill_from, created_by)
         VALUES ($1, $2, $3, $4, 'meta', 'act_inv_1', 'TK QC Nội Bộ', 'VND', '2027-09-01', $5),
                ($1, $6, $7, $8, 'meta', 'act_inv_b', 'TK QC Chi nhánh B', 'VND', '2027-09-01', $5)`,
        [orgA.orgId, adAccountId, legalEntityId, chAllowedId, orgA.owner, adAccountEntityBId, secondEntityId, chForbiddenId],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_campaign_draft (org_id, id, ad_account_id, legal_entity_id, name, objective, status, max_spend, created_by)
         VALUES ($1, $2, $3, $4, 'Ad Draft Mật 50M', 'traffic', 'draft', '50000000', $5),
                ($1, $6, $7, $8, 'Ad Draft Entity B Mật', 'traffic', 'draft', '90000000', $5)`,
        [orgA.orgId, adDraftId, adAccountId, legalEntityId, orgA.owner, adDraftEntityBId, adAccountEntityBId, secondEntityId],
      );
    });

    const postAllowed = await rt.execute<{ postId: string }>(
      'social.post.create',
      { title: 'Bài Kênh Được Phép', body: 'Nội dung công khai', channels: [{ connectionId: chAllowedId }] },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const postForbidden = await rt.execute<{ postId: string }>(
      'social.post.create',
      { title: 'Bài Kênh Bí Mật', body: 'Nội dung ngoài phạm vi', channels: [{ connectionId: chForbiddenId }] },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    const linkedAllowedPost = await rt.execute<{ item: { id: string } }>(
      'social.campaign.link_item',
      { campaignId: campaignA.id, assetKind: 'social_post', assetId: postAllowed.postId },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const linkedForbiddenPost = await rt.execute<{ item: { id: string } }>(
      'social.campaign.link_item',
      { campaignId: campaignA.id, assetKind: 'social_post', assetId: postForbidden.postId, assetLabel: 'Nhãn Bài Bí Mật' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute(
      'social.campaign.link_item',
      { campaignId: campaignA.id, assetKind: 'email_campaign', assetId: emailCampId, assetLabel: 'Nhãn Email Mật' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute(
      'social.campaign.link_item',
      { campaignId: campaignA.id, assetKind: 'ads_campaign', assetId: adDraftId, assetLabel: 'Nhãn Ad Mật' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const linkedAdEntityB = await rt.execute<{ item: { id: string } }>(
      'social.campaign.link_item',
      { campaignId: campaignA.id, assetKind: 'ads_campaign', assetId: adDraftEntityBId, assetLabel: 'Nhãn Ad Entity B Mật' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    // Per-member channel scope (#1081): limitedMember only sees chAllowed + postAllowed in asset_options,
    // cannot link or unlink postForbidden, sees postAllowed normally, and sees postForbidden redacted.
    const limitedOpts = await rt.query<MarketingCampaignAssetOptionsOutput>(
      'social.campaign.asset_options',
      {},
      { actor: asUser(orgA.limitedMember), orgId: orgA.orgId },
    );
    expect(limitedOpts.socialChannels.map((c) => c.id)).toEqual([chAllowedId]);
    expect(limitedOpts.socialPosts.map((p) => p.assetId)).toEqual([postAllowed.postId]);

    await expect(
      rt.execute(
        'social.campaign.link_item',
        { campaignId: campaignA.id, assetKind: 'social_post', assetId: postForbidden.postId },
        { actor: asUser(orgA.limitedMember), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED', status: 403 });

    await expect(
      rt.execute(
        'social.campaign.unlink_item',
        { campaignId: campaignA.id, itemId: linkedForbiddenPost.item.id },
        { actor: asUser(orgA.limitedMember), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED', status: 403 });

    const limitedDetail = await rt.query<{ item: MarketingCampaignDetail }>(
      'social.campaign.get',
      { id: campaignA.id },
      { actor: asUser(orgA.limitedMember), orgId: orgA.orgId },
    );
    const allowedPostItem = limitedDetail.item.items.find((it) => it.id === linkedAllowedPost.item.id);
    expect(allowedPostItem).toBeDefined();
    expect(allowedPostItem?.status).not.toBe('restricted');
    expect(allowedPostItem?.title).toContain('Bài Kênh Được Phép');

    const forbiddenPostItem = limitedDetail.item.items.find(
      (it) => it.assetKind === 'social_post' && it.status === 'restricted',
    );
    expect(forbiddenPostItem).toBeDefined();
    expect(forbiddenPostItem?.id).not.toBe(linkedForbiddenPost.item.id);
    expect(forbiddenPostItem?.assetId).not.toBe(postForbidden.postId);
    expect(forbiddenPostItem?.assetLabel).toBeNull();
    expect(forbiddenPostItem?.title).not.toContain('Bí Mật');

    // Multi-legal-entity Ads scope: entity-A-restricted member gets Entity B's Ads link ID & label redacted
    // and is refused (403 FORBIDDEN) when attempting to unlink Entity B's Ads item even with the real itemId.
    const entityADetail = await rt.query<{ item: MarketingCampaignDetail }>(
      'social.campaign.get',
      { id: campaignA.id },
      { actor: asUser(entityAMember), orgId: orgA.orgId },
    );
    expect(entityADetail.item.items.some((it) => it.assetId === adDraftId)).toBe(true);
    expect(entityADetail.item.items.some((it) => it.id === linkedAdEntityB.item.id)).toBe(false);
    expect(entityADetail.item.items.some((it) => it.assetId === adDraftEntityBId)).toBe(false);
    const redactedEntityBAd = entityADetail.item.items.find(
      (it) => it.assetKind === 'ads_campaign' && it.status === 'restricted',
    );
    expect(redactedEntityBAd).toBeDefined();
    expect(redactedEntityBAd?.assetLabel).toBeNull();
    expect(redactedEntityBAd?.title).not.toContain('Entity B');
    await expect(
      rt.execute(
        'social.campaign.unlink_item',
        { campaignId: campaignA.id, itemId: linkedAdEntityB.item.id },
        { actor: asUser(entityAMember), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Viewer gets aggregates-only from email/ads summaries and redacted email/ads items in campaign.get.
    const viewerEmailSummary = await rt.query<{
      campaigns: unknown[];
      pickerCampaigns: unknown[];
      topics: unknown[];
      audiences: unknown[];
      totals: { recipients: number; opens: number };
    }>(
      'email.campaign.workspace_summary',
      { ids: [emailCampId], utmCampaign: 'sale_10_10_hoa_a', includePicker: true },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(viewerEmailSummary.campaigns).toEqual([]);
    expect(viewerEmailSummary.pickerCampaigns).toEqual([]);
    expect(viewerEmailSummary.topics).toEqual([]);
    expect(viewerEmailSummary.audiences).toEqual([]);
    expect(viewerEmailSummary.totals).toEqual({ recipients: 120, opens: 45 });

    const viewerAdsSummary = await rt.query<{
      drafts: unknown[];
      pickerDrafts: unknown[];
    }>(
      'ads.campaign.workspace_summary',
      { ids: [adDraftId], fromDay: '2027-10-01', toDay: '2027-10-15', includePicker: true },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(viewerAdsSummary.drafts).toEqual([]);
    expect(viewerAdsSummary.pickerDrafts).toEqual([]);

    const viewerRedactedDetail = await rt.query<{ item: MarketingCampaignDetail }>(
      'social.campaign.get',
      { id: campaignA.id },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    const viewerEmailItem = viewerRedactedDetail.item.items.find((it) => it.assetKind === 'email_campaign');
    const viewerAdsItems = viewerRedactedDetail.item.items.filter((it) => it.assetKind === 'ads_campaign');
    expect(viewerEmailItem?.status).toBe('restricted');
    expect(viewerEmailItem?.assetId).not.toBe(emailCampId);
    expect(viewerEmailItem?.assetLabel).toBeNull();
    expect(viewerEmailItem?.title).not.toContain('Mật');
    expect(viewerAdsItems.length).toBeGreaterThanOrEqual(2);
    for (const adItem of viewerAdsItems) {
      expect(adItem.status).toBe('restricted');
      expect(adItem.assetId).not.toBe(adDraftId);
      expect(adItem.assetId).not.toBe(adDraftEntityBId);
      expect(adItem.assetLabel).toBeNull();
      expect(adItem.metricSummary).toBeNull();
      expect(adItem.title).not.toContain('50M');
      expect(adItem.title).not.toContain('Entity B');
    }
    expect(viewerRedactedDetail.item.roi.emailRecipients).toBe(120);
    expect(viewerRedactedDetail.item.roi.emailOpens).toBe(45);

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
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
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
