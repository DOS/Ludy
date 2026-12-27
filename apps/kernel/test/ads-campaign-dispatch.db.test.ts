// SPDX-License-Identifier: AGPL-3.0-only
// Multi-platform campaign bundle, MCP creativeAssetId/bundleId drafts, and server-prepared MCP launch proposal
// security matrix (Wave K3, issue #13208):
//   1. `ads.campaign.bundle_save` saves synchronized drafts across connected Meta, Google, and TikTok accounts
//      under one shared `bundleId`, enforces `adProviderCampaignRules` (objective/page/CTA/text adaptations),
//      computes `totalsByCurrency` with `decimal.js`, resolves `creativeAssetId` against org social files,
//      refuses conflicting `creativeAssetId` + `mediaFileId`, and keeps `bundle_id` immutable on updates.
//   2. `ads.mcp.campaign_draft_save` accepts optional `creativeAssetId` and `bundleId` under `ludy.ads.draft`,
//      stamping `origin = 'ai'`, and refuses conflicts or non-social files.
//   3. Server-prepared `ludy_ads_campaign_launch_propose` (`ads.campaign.launch` with `mode: 'prepared_proposal'`)
//      runs `ads.campaign.prepare_launch` exclusively server-side so `maxSpend`, `planHash`, `legalEntityId`,
//      write switches, `launches_blocked`, and org/account spend caps cannot be bypassed or spoofed by AI/MCP.
//      MCP cannot approve/reject its own proposal; only human owner/admin with fresh MFA approves -> queues 1 launch.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdsCampaignBundleSaved, AdsCampaignDraftView } from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { addDays, adsCommands, adsQueries, todayIn } from '@ludy/mod-ads';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const ZONE = 'Asia/Ho_Chi_Minh';

suite('multi-platform campaign bundle & Vy-to-Uy MCP launch dispatch (#13208, Wave K3)', () => {
  const dbName = `ludy_test_ads_k3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let app: Runtime;

  let orgA = '';
  const users = { owner: '', admin: '', member: '', viewer: '' };
  type RoleKey = keyof typeof users;

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);

  const asUser = (who: RoleKey): UserActor => ({ type: 'user', userId: users[who], aal: 'aal1', sessionId: randomUUID() });
  const asMfa = (who: RoleKey): UserActor => ({ ...asUser(who), aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) });

  async function insertGrant(
    org: string,
    who: RoleKey,
    scopes: string[],
    kind: 'company' | 'member' = 'company',
  ): Promise<{ grantId: string; actor: UserActor }> {
    const id = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Vy Dispatch', 'vy.example.test', $5::text[], $6, clock_timestamp(), now() + interval '30 days', $3, $7, $8)`,
      [org, id, users[who], `client-${id}`, scopes, `oauth-${id}`, kind, kind === 'member' ? users[who] : null],
    );
    return {
      grantId: id,
      actor: {
        type: 'user',
        userId: users[who],
        aal: 'aal1',
        mcp: { grantId: id, clientId: `client-${id}`, clientName: 'Vy Dispatch', scopes, kind },
      },
    };
  }

  async function seedChannel(org: string, ownerId: string, provider: string, name: string, externalId: string): Promise<string> {
    const id = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, $3, $4, $5, 'active', $6)`,
      [org, id, provider, externalId, name, ownerId],
    );
    return id;
  }

  async function seedAdAccount(opts: {
    org: string;
    ownerId: string;
    provider: 'meta_ads' | 'google_ads' | 'tiktok_ads' | 'sandbox_ads';
    name: string;
    currency: string;
    writeEnabled?: boolean;
  }): Promise<{ adAccountId: string; legalEntityId: string }> {
    const readConnId = await seedChannel(opts.org, opts.ownerId, opts.provider, `${opts.name} Read`, `ext-${randomUUID().slice(0, 8)}`);
    const adAccountId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER write_connection_guard');
        await c.query(
          `INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone, write_enabled)
           VALUES ($1, $2, $3, $4, $5, $6, '2025-10-01', $7, $8, $9)`,
          [opts.org, adAccountId, readConnId, opts.provider, `acc-${randomUUID().slice(0, 8)}`, opts.name, opts.currency, ZONE, opts.writeEnabled ?? true],
        );
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER write_connection_guard');
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    const entity = await rows<{ legal_entity_id: string }>(`SELECT legal_entity_id FROM ludy_ads.ad_account WHERE org_id = $1 AND id = $2`, [opts.org, adAccountId]);
    return { adAccountId, legalEntityId: entity[0]!.legal_entity_id };
  }

  async function seedFile(org: string, ownerId: string, source: 'social' | 'upload'): Promise<string> {
    const id = randomUUID();
    const sha = randomBytes(32).toString('hex');
    await rows(
      `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by)
       VALUES ($1, $2, $3, $4, $5, 'creative.png', 'image/png', 1024, $6, $7)`,
      [org, id, sha, `org/${org}/${sha}`, `content:${sha}`, source, ownerId],
    );
    return id;
  }

  async function setOrgSwitch(org: string, writeEnabled: boolean, launchesBlocked = false) {
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_org_setting DISABLE TRIGGER switch_guard');
        await c.query(`UPDATE ludy_ads.ad_org_setting SET write_enabled = $2, launches_blocked = $3 WHERE org_id = $1`, [org, writeEnabled, launchesBlocked]);
        await c.query('ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
  }

  async function setAccountWrite(org: string, adAccountId: string, writeEnabled: boolean) {
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard');
        await c.query(`UPDATE ludy_ads.ad_account SET write_enabled = $3 WHERE org_id = $1 AND id = $2`, [org, adAccountId, writeEnabled]);
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
  }

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'k3-app-pw', ludy_worker: 'k3-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'k3-app-pw';
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    const appDb = createDb(appPool);

    app = new Runtime(appDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register({
      commands: [...kernelCommands, ...adsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries],
    });

    for (const key of ['owner', 'admin', 'member', 'viewer'] as const) {
      users[key] = await upsertIdentity(appDb, {
        issuer: 'ads-k3-test',
        subject: key,
        email: `${key}@ads-k3.test`,
        name: `User ${key}`,
      });
    }

    orgA = (await createOrg(app, asUser('owner'), 'Org Ads K3')).orgId;
    await rows(`INSERT INTO ludy_ads.ad_org_setting (org_id) VALUES ($1) ON CONFLICT DO NOTHING`, [orgA]);
    await rows(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);

    // Enable Ads writing and set org caps via real owner-only proposals while owner is sole owner/admin (P10).
    const { proposalId: enableId } = await app.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.write.enable', input: {} },
      { actor: asUser('owner'), orgId: orgA },
    );
    await app.execute('kernel.proposal.approve', { id: enableId, revision: 1 }, { actor: asMfa('owner'), orgId: orgA });

    const { proposalId: dailyId } = await app.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.cap.set', input: { scope: 'org', period: 'daily', amount: '500000', currency: 'VND' } },
      { actor: asUser('owner'), orgId: orgA },
    );
    await app.execute('kernel.proposal.approve', { id: dailyId, revision: 1 }, { actor: asMfa('owner'), orgId: orgA });

    const { proposalId: monthlyId } = await app.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.cap.set', input: { scope: 'org', period: 'monthly', amount: '10000000', currency: 'VND' } },
      { actor: asUser('owner'), orgId: orgA },
    );
    await app.execute('kernel.proposal.approve', { id: monthlyId, revision: 1 }, { actor: asMfa('owner'), orgId: orgA });

    // Add admin/member/viewer after sole-owner bootstrap so subsequent launch proposals enforce four-eyes.
    await rows(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgA, users.admin, users.member, users.viewer],
    );
  }, 300_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('saves synchronized Meta, Google, and TikTok drafts under one bundleId with provider adaptations, decimal totals, creativeAssetId verification, and immutable bundle_id', async () => {
    const meta = await seedAdAccount({ org: orgA, ownerId: users.owner, provider: 'meta_ads', name: 'Meta Store', currency: 'VND' });
    const google = await seedAdAccount({ org: orgA, ownerId: users.owner, provider: 'google_ads', name: 'Google Store', currency: 'VND' });
    const tiktok = await seedAdAccount({ org: orgA, ownerId: users.owner, provider: 'tiktok_ads', name: 'TikTok Store', currency: 'VND' });
    const usdAccount = await seedAdAccount({ org: orgA, ownerId: users.owner, provider: 'google_ads', name: 'US Store', currency: 'USD' });
    const fbPageId = await seedChannel(orgA, users.owner, 'facebook_page', 'Shop Page', `fb-${randomUUID().slice(0, 8)}`);
    const socialFileId = await seedFile(orgA, users.owner, 'social');
    const uploadFileId = await seedFile(orgA, users.owner, 'upload');

    const startOn = addDays(todayIn(ZONE, new Date()), 2);
    const endOn = addDays(startOn, 4); // 5 days -> 100000 * 5 = 500000 VND per account -> 1500000 VND total across 3 accounts
    const longHeadline = 'Uu dai khai truong mua he danh rieng cho khach hang moi tai cua hang';
    const longPrimary = 'Chuong trinh khuyen mai dac biet ap dung cho tat ca san pham trong tuan le khai truong cua hang moi tai TP HCM.'; // > 100 chars for TikTok

    // Mixed-currency bundle is refused 422 before writing any draft so VND budgets are never copied to USD.
    const currencyMismatch = await refusal(
      app.execute(
        'ads.campaign.bundle_save',
        {
          adAccountIds: [meta.adAccountId, usdAccount.adAccountId],
          plan: {
            name: 'Mixed currency bundle',
            objective: 'traffic',
            dailyBudget: '100000',
            startOn,
            endOn,
            linkUrl: 'https://example.com/offer',
            pageConnectionId: fbPageId,
          },
        },
        { actor: asUser('owner'), orgId: orgA },
      ),
    );
    expect(currencyMismatch.status).toBe(422);
    expect(currencyMismatch.code).toBe('ADS_BUNDLE_CURRENCY_MISMATCH');

    // Conflicting creativeAssetId and mediaFileId is refused 422.
    const conflict = await refusal(
      app.execute(
        'ads.campaign.bundle_save',
        {
          adAccountIds: [meta.adAccountId, google.adAccountId],
          plan: {
            name: 'Conflict bundle',
            objective: 'traffic',
            dailyBudget: '100000',
            startOn,
            endOn,
            linkUrl: 'https://example.com/offer',
            pageConnectionId: fbPageId,
            mediaFileId: socialFileId,
            creativeAssetId: uploadFileId,
          },
        },
        { actor: asUser('owner'), orgId: orgA },
      ),
    );
    expect(conflict.status).toBe(422);
    expect(conflict.code).toBe('ADS_CREATIVE_CONFLICT');

    // Non-social file passed as creativeAssetId is refused by campaign draft validation.
    const badFile = await refusal(
      app.execute(
        'ads.campaign.bundle_save',
        {
          adAccountIds: [meta.adAccountId],
          plan: {
            name: 'Bad creative bundle',
            objective: 'traffic',
            dailyBudget: '100000',
            startOn,
            endOn,
            linkUrl: 'https://example.com/offer',
            pageConnectionId: fbPageId,
            creativeAssetId: uploadFileId,
          },
        },
        { actor: asUser('owner'), orgId: orgA },
      ),
    );
    expect(badFile.status).toBe(422);

    // Save 3-platform bundle: Messenger objective + Facebook Page + send_message CTA + long copy + creativeAssetId.
    const saved = await app.execute<AdsCampaignBundleSaved>(
      'ads.campaign.bundle_save',
      {
        adAccountIds: [meta.adAccountId, google.adAccountId, tiktok.adAccountId],
        plan: {
          name: 'Khai truong da kenh',
          objective: 'messenger',
          dailyBudget: '100000',
          startOn,
          endOn,
          linkUrl: 'https://example.com/khai-truong',
          pageConnectionId: fbPageId,
          mediaFileId: null,
          creativeAssetId: socialFileId,
          targeting: { locations: [{ country: 'VN', region: 'TP.HCM' }], ageMin: 22, ageMax: 45, gender: 'all', interests: [] },
          variants: [{ headline: longHeadline, primaryText: longPrimary, callToAction: 'send_message' }],
        },
      },
      { actor: asUser('owner'), orgId: orgA },
    );

    expect(saved.bundleId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(saved.drafts).toHaveLength(3);
    expect(saved.totalsByCurrency).toEqual({ VND: '1500000' });

    const metaDraft = saved.drafts.find((d) => d.adAccountId === meta.adAccountId)!;
    const googleDraft = saved.drafts.find((d) => d.adAccountId === google.adAccountId)!;
    const tiktokDraft = saved.drafts.find((d) => d.adAccountId === tiktok.adAccountId)!;

    for (const d of [metaDraft, googleDraft, tiktokDraft]) {
      expect(d.bundleId).toBe(saved.bundleId);
      expect(d.maxSpend).toBe('500000');
      expect(d.days).toBe(5);
    }
    // Meta preserves messenger + pageConnectionId + creativeAssetId + send_message CTA.
    expect(metaDraft.plan.objective).toBe('messenger');
    expect(metaDraft.plan.pageConnectionId).toBe(fbPageId);
    expect(metaDraft.plan.mediaFileId).toBe(socialFileId);
    expect(metaDraft.plan.variants?.[0]?.callToAction).toBe('send_message');

    // Google adapts messenger -> traffic, clears pageConnectionId and unsupported mediaFileId, and maps unsupported CTA.
    expect(googleDraft.plan.objective).toBe('traffic');
    expect(googleDraft.plan.pageConnectionId).toBeNull();
    expect(googleDraft.plan.mediaFileId).toBeNull();
    const googleAdapt = saved.adaptations.find((a) => a.adAccountId === google.adAccountId)!;
    expect(googleAdapt.platform).toBe('google_ads');
    expect(googleAdapt.adaptations).toEqual(expect.arrayContaining(['objective_mapped', 'page_cleared', 'media_cleared', 'cta_mapped']));

    // TikTok adapts messenger -> traffic, clears pageConnectionId, keeps mediaFileId, maps send_message -> learn_more, trims primaryText <= 100.
    expect(tiktokDraft.plan.objective).toBe('traffic');
    expect(tiktokDraft.plan.pageConnectionId).toBeNull();
    expect(tiktokDraft.plan.mediaFileId).toBe(socialFileId);
    expect(tiktokDraft.plan.variants?.[0]?.callToAction).toBe('learn_more');
    expect([...(tiktokDraft.plan.variants?.[0]?.primaryText ?? '')].length).toBeLessThanOrEqual(100);
    const tiktokAdapt = saved.adaptations.find((a) => a.adAccountId === tiktok.adAccountId)!;
    expect(tiktokAdapt.platform).toBe('tiktok_ads');
    expect(tiktokAdapt.adaptations).toEqual(expect.arrayContaining(['objective_mapped', 'page_cleared', 'cta_mapped', 'primary_text_trimmed']));

    // Immutability check: updating the draft cannot overwrite bundle_id via Runtime or trigger.
    const updated = await app.execute<AdsCampaignDraftView>(
      'ads.campaign.draft_save',
      {
        draftId: metaDraft.id,
        adAccountId: meta.adAccountId,
        expectedRevision: metaDraft.revision,
        bundleId: randomUUID(),
        plan: { ...metaDraft.plan, name: 'Khai truong da kenh v2' },
      },
      { actor: asUser('owner'), orgId: orgA },
    );
    expect(updated.bundleId).toBe(saved.bundleId);
    await expect(
      rows(`UPDATE ludy_ads.ad_campaign_draft SET bundle_id = $1 WHERE org_id = $2 AND id = $3`, [randomUUID(), orgA, metaDraft.id]),
    ).rejects.toThrow(/ADS_DRAFT_FORBIDDEN/);
  });

  it('enforces server-prepared MCP launch proposals: locks maxSpend/planHash/caps server-side, blocks bypasses, and executes once only after human MFA approval', async () => {
    const tiktok = await seedAdAccount({ org: orgA, ownerId: users.owner, provider: 'tiktok_ads', name: 'TikTok Launch Acc', currency: 'VND' });
    const socialFileId = await seedFile(orgA, users.owner, 'social');
    const adsGrant = await insertGrant(orgA, 'owner', ['ludy.read', 'ludy.ads.draft'], 'company');
    const engageOnlyGrant = await insertGrant(orgA, 'owner', ['ludy.read', 'ludy.engage.write'], 'company');
    const readOnlyGrant = await insertGrant(orgA, 'owner', ['ludy.read'], 'company');
    const memberGrant = await insertGrant(orgA, 'member', ['ludy.member.read'], 'member');

    const startOn = addDays(todayIn(ZONE, new Date()), 2);
    const endOn = addDays(startOn, 3); // 4 days * 150000 = 600000 VND
    const bundleId = randomUUID();

    // 1. MCP saves an AI campaign draft with creativeAssetId and bundleId on a media-capable account.
    const mcpDraft = await app.execute<AdsCampaignDraftView>(
      'ads.mcp.campaign_draft_save',
      {
        adAccountId: tiktok.adAccountId,
        creativeAssetId: socialFileId,
        bundleId,
        plan: {
          name: 'Vy -> Uy TikTok Launch',
          objective: 'traffic',
          dailyBudget: '150000',
          startOn,
          endOn,
          linkUrl: 'https://example.com/landing',
          mediaFileId: null,
          targeting: { locations: [{ country: 'VN', region: 'TP.HCM' }], ageMin: 22, ageMax: 45, gender: 'all', interests: [] },
          variants: [{ headline: 'Uu dai thang nay', primaryText: 'Dat hang truc tuyen nhan uu dai ngay.', callToAction: 'learn_more' }],
        },
      },
      { actor: adsGrant.actor, orgId: orgA },
    );
    expect(mcpDraft.origin).toBe('ai');
    expect(mcpDraft.plan.mediaFileId).toBe(socialFileId);
    expect(mcpDraft.bundleId).toBe(bundleId);
    expect(mcpDraft.maxSpend).toBe('600000');

    // 2. Client/AI cannot smuggle spend, planHash, payload, or acceptFailedChecks into ads.campaign.launch.
    for (const badInput of [
      { draftId: mcpDraft.id, amount: '1' },
      { draftId: mcpDraft.id, planHash: `sha256:${'0'.repeat(64)}` },
      { draftId: mcpDraft.id, acceptFailedChecks: true },
      { payload: { draftId: mcpDraft.id, amount: '1', currency: 'VND', planHash: `sha256:${'0'.repeat(64)}` } },
    ]) {
      const err = await refusal(app.execute('ads.campaign.launch', badInput, { actor: adsGrant.actor, orgId: orgA }));
      expect(err.status, JSON.stringify(badInput)).toBe(422);
    }

    // Direct call to kernel.mcp.propose with raw payload for a server-prepared command is refused.
    const rawProposeErr = await refusal(
      app.execute(
        'kernel.mcp.propose',
        { command: 'ads.campaign.launch', payload: { draftId: mcpDraft.id, amount: '1', currency: 'VND' } },
        { actor: adsGrant.actor, orgId: orgA },
      ),
    );
    expect(rawProposeErr.status).toBe(403);

    // 3. Wrong scopes and member-bound grants are refused (0 proposals created).
    for (const actor of [readOnlyGrant.actor, engageOnlyGrant.actor, memberGrant.actor]) {
      const err = await refusal(app.execute('ads.campaign.launch', { draftId: mcpDraft.id }, { actor, orgId: orgA }));
      expect(err.status).toBe(403);
    }

    // 4. Org write switch off, launches_blocked, account write switch off, and over-cap drafts are all refused with exact issue codes.
    await setOrgSwitch(orgA, false, false);
    const writeOffErr = await refusal(app.execute('ads.campaign.launch', { draftId: mcpDraft.id }, { actor: adsGrant.actor, orgId: orgA }));
    expect(writeOffErr.status).toBe(422);
    expect(writeOffErr.code).toBe('ADS_DRAFT_INVALID');
    expect(writeOffErr.message).toContain('writing_off');

    await setOrgSwitch(orgA, true, true);
    const blockedErr = await refusal(app.execute('ads.campaign.launch', { draftId: mcpDraft.id }, { actor: adsGrant.actor, orgId: orgA }));
    expect(blockedErr.status).toBe(422);
    expect(blockedErr.code).toBe('ADS_DRAFT_INVALID');
    expect(blockedErr.message).toContain('launches_blocked');
    await setOrgSwitch(orgA, true, false);

    await setAccountWrite(orgA, tiktok.adAccountId, false);
    const accOffErr = await refusal(app.execute('ads.campaign.launch', { draftId: mcpDraft.id }, { actor: adsGrant.actor, orgId: orgA }));
    expect(accOffErr.status).toBe(422);
    expect(accOffErr.code).toBe('ADS_DRAFT_INVALID');
    expect(accOffErr.message).toContain('account_not_enabled');
    await setAccountWrite(orgA, tiktok.adAccountId, true);

    // Over daily org cap (daily cap is 500000 VND; draft asks for 900000/day).
    const overCapDraft = await app.execute<AdsCampaignDraftView>(
      'ads.mcp.campaign_draft_save',
      {
        adAccountId: tiktok.adAccountId,
        plan: {
          name: 'Over cap draft',
          objective: 'traffic',
          dailyBudget: '900000',
          startOn,
          endOn,
          linkUrl: 'https://example.com/over-cap',
          targeting: { locations: [{ country: 'VN' }], ageMin: 22, ageMax: 45, gender: 'all', interests: [] },
          variants: [{ headline: 'Over cap', primaryText: 'Over cap test text', callToAction: 'learn_more' }],
        },
      },
      { actor: adsGrant.actor, orgId: orgA },
    );
    const capErr = await refusal(app.execute('ads.campaign.launch', { draftId: overCapDraft.id }, { actor: adsGrant.actor, orgId: orgA }));
    expect(capErr.status).toBe(422);
    expect(capErr.code).toBe('ADS_DRAFT_INVALID');
    expect(capErr.message).toContain('daily_cap_exceeded');

    // Direct SQL boundary check on ludy_ads.launch_commitments_except under sealed MCP proposal contexts:
    // allowed for ludy.ads.draft with live owner/admin grantor, refused (ADS_LAUNCH_FORBIDDEN) for ludy.engage.write.
    const adsClient = await appPool.connect();
    try {
      await adsClient.query('BEGIN');
      await adsClient.query(`SELECT ludy_kernel.enter_mcp_company_proposal_context($1::uuid, $2::uuid, 'ludy.ads.draft')`, [orgA, adsGrant.grantId]);
      const allowedRows = await adsClient.query(`SELECT * FROM ludy_ads.launch_commitments_except('VND', $1::date, $2::date, NULL::uuid)`, [startOn, endOn]);
      expect(Array.isArray(allowedRows.rows)).toBe(true);
      await adsClient.query('ROLLBACK');
    } finally {
      adsClient.release();
    }
    const engageClient = await appPool.connect();
    try {
      await engageClient.query('BEGIN');
      await engageClient.query(`SELECT ludy_kernel.enter_mcp_company_proposal_context($1::uuid, $2::uuid, 'ludy.engage.write')`, [orgA, engageOnlyGrant.grantId]);
      await expect(
        engageClient.query(`SELECT * FROM ludy_ads.launch_commitments_except('VND', $1::date, $2::date, NULL::uuid)`, [startOn, endOn]),
      ).rejects.toThrow(/ADS_LAUNCH_FORBIDDEN/);
      await engageClient.query('ROLLBACK');
    } finally {
      engageClient.release();
    }

    // 5. Happy path: MCP proposes launch -> server runs ads.campaign.prepare_launch and creates ONE pending tainted R3 proposal.
    const proposed = await app.execute<{ proposalId: string; status: string }>(
      'ads.campaign.launch',
      { draftId: mcpDraft.id },
      { actor: adsGrant.actor, orgId: orgA },
    );
    expect(proposed.status).toBe('pending');
    expect(proposed.proposalId).toMatch(/^[0-9a-f-]{36}$/i);

    // Zero launches exist yet, draft is still 'draft', proposal carries server-computed amount, planHash, legal_entity_id, tainted=true, requested_by_grant.
    const launchesBefore = await rows(`SELECT id FROM ludy_ads.ad_launch WHERE org_id = $1 AND draft_id = $2`, [orgA, mcpDraft.id]);
    expect(launchesBefore).toHaveLength(0);

    const propRows = await rows<{
      status: string;
      command: string;
      kind: string;
      tainted: boolean;
      requested_by_grant: string | null;
      legal_entity_id: string | null;
      payload: { draftId: string; amount: string; currency: string; planHash: string };
    }>(
      `SELECT status, command, kind, tainted, requested_by_grant, legal_entity_id, payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
      [orgA, proposed.proposalId],
    );
    expect(propRows).toHaveLength(1);
    expect(propRows[0]).toMatchObject({
      status: 'pending',
      command: 'ads.campaign.launch',
      kind: 'ads.campaign_launch',
      tainted: true,
      requested_by_grant: adsGrant.grantId,
      legal_entity_id: tiktok.legalEntityId,
    });
    expect(propRows[0]!.payload.draftId).toBe(mcpDraft.id);
    expect(propRows[0]!.payload.amount).toBe('600000');
    expect(propRows[0]!.payload.currency).toBe('VND');
    expect(propRows[0]!.payload.planHash).toMatch(/^sha256:[0-9a-f]{64}$/);

    // Proposal view includes provider for platform normalization in Web & Mobile Approvals.
    const changeView = await app.query<{ provider: string | null; change: { change: string; amount: string } }>(
      'ads.proposal.change',
      { id: proposed.proposalId },
      { actor: asUser('owner'), orgId: orgA },
    );
    expect(changeView.provider).toBe('tiktok_ads');
    expect(changeView.change.change).toBe('campaign_launch');
    expect(changeView.change.amount).toBe('600000');

    // 6. MCP actor CANNOT approve or reject its own proposal.
    const mcpApproveErr = await refusal(
      app.execute('kernel.proposal.approve', { id: proposed.proposalId, revision: 1 }, { actor: adsGrant.actor, orgId: orgA }),
    );
    expect(mcpApproveErr.status).toBe(403);
    const mcpRejectErr = await refusal(
      app.execute('kernel.proposal.reject', { id: proposed.proposalId, revision: 1, reason: 'nope' }, { actor: adsGrant.actor, orgId: orgA }),
    );
    expect(mcpRejectErr.status).toBe(403);

    // Human without fresh MFA (aal1) is refused with STEP_UP_REQUIRED.
    const noMfaErr = await refusal(
      app.execute('kernel.proposal.approve', { id: proposed.proposalId, revision: 1 }, { actor: asUser('admin'), orgId: orgA }),
    );
    expect(noMfaErr.code).toBe('STEP_UP_REQUIRED');

    // Grantor owner cannot self-approve when another eligible approver (admin) exists (four-eyes).
    const fourEyesErr = await refusal(
      app.execute('kernel.proposal.approve', { id: proposed.proposalId, revision: 1 }, { actor: asMfa('owner'), orgId: orgA }),
    );
    expect(fourEyesErr.status).toBe(403);

    // 7. Independent human admin with fresh MFA approves -> ads.campaign.launch executes once, marks draft 'approved', queues 1 ad_launch.
    await app.execute('kernel.proposal.approve', { id: proposed.proposalId, revision: 1 }, { actor: asMfa('admin'), orgId: orgA });

    const launchesAfter = await rows<{ state: string; amount: string; currency: string }>(
      `SELECT state, amount::text AS amount, currency FROM ludy_ads.ad_launch WHERE org_id = $1 AND draft_id = $2`,
      [orgA, mcpDraft.id],
    );
    expect(launchesAfter).toHaveLength(1);
    expect(launchesAfter[0]).toMatchObject({ state: 'queued', currency: 'VND' });
    expect(launchesAfter[0]!.amount.replace(/\.0+$/, '')).toBe('600000');

    const draftAfter = await rows<{ status: string }>(`SELECT status FROM ludy_ads.ad_campaign_draft WHERE org_id = $1 AND id = $2`, [orgA, mcpDraft.id]);
    expect(draftAfter[0]?.status).toBe('approved');

    // 8. Org kill switch and revoked grant are refused (401) on new proposals.
    const draft2 = await app.execute<AdsCampaignDraftView>(
      'ads.mcp.campaign_draft_save',
      {
        adAccountId: tiktok.adAccountId,
        plan: {
          name: 'Second draft for kill switch check',
          objective: 'traffic',
          dailyBudget: '100000',
          startOn,
          endOn,
          linkUrl: 'https://example.com/second',
          targeting: { locations: [{ country: 'VN' }], ageMin: 22, ageMax: 45, gender: 'all', interests: [] },
          variants: [{ headline: 'Second', primaryText: 'Second campaign body copy', callToAction: 'learn_more' }],
        },
      },
      { actor: adsGrant.actor, orgId: orgA },
    );

    await rows(`INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1::uuid, 'org', '*', $2)`, [orgA, users.owner]);
    try {
      const killErr = await refusal(app.execute('ads.campaign.launch', { draftId: draft2.id }, { actor: adsGrant.actor, orgId: orgA }));
      expect(killErr.status).toBe(401);
    } finally {
      await rows(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND released_at IS NULL`, [orgA, users.owner]);
    }

    await rows(`UPDATE ludy_kernel.agent_grant SET revoked_at = now() WHERE org_id = $1 AND id = $2`, [orgA, adsGrant.grantId]);
    const revokedErr = await refusal(app.execute('ads.campaign.launch', { draftId: draft2.id }, { actor: adsGrant.actor, orgId: orgA }));
    expect(revokedErr.status).toBe(401);
  });
});
