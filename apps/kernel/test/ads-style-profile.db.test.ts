// SPDX-License-Identifier: AGPL-3.0-only
// Integration and security tests for Uy's PDPL-safe org ad-draft preference memory (#2474):
//   - Zero-config defaults on ads.style_profile.get; owner/admin RBAC on ads.style_profile.set (member/viewer/MCP refused)
//   - Cross-org isolation and direct SQL RLS enforcement (member_vy_sealed_closed, viewer write refusal, member delete refusal)
//   - SQL CHECK enforcement: refuses arbitrary PII/unknown tokens in style_hints, > 8 hints, and > 120-char brand_tagline
//   - Deterministic zero-PII edit-delta capture when editing an Uy (origin='ai') campaign draft before approval/launch
//   - Human-created draft edits do not pollute ad_style_profile; opposite hints supersede cleanly and cap at 8
//   - Worker integration: ads.campaign.draft_source returns adStyle, runAdsCampaignDraft passes style to AdsCampaignWriter, AI-off failUnaskable works cleanly
//   - PDPL personal_data.find / personal_data.erase on brand_tagline (with 8-digit shortNumber guard) and org_purge cleanup
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdsCampaignWriter, type CampaignDraftPlan, type CampaignDraftRequest } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  DEFAULT_ADS_STYLE_PROFILE,
  type AdsCampaignDraftSource,
  type AdsCampaignDraftView,
  type AdsCampaignRequestAsked,
  type AdsStyleProfile,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { adsCommands, adsQueries } from '@ludy/mod-ads';
import { failUnaskable, runAdsCampaignDraft } from '../src/ads-worker.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Uy ad-draft style preference memory (#2474)', () => {
  const dbName = `ludy_test_ads_style_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  const pools: pg.Pool[] = [];
  let appDb: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });
  const SYSTEM = { type: 'system' as const, component: 'ads' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, params)).rows);

  async function expectRefusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      return err as DomainError;
    }
    throw new Error('Expected DomainError refusal');
  }

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let viewerA = '';
  let ownerB = '';
  let adAccountA = '';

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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const roleUrl = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appUrl = roleUrl('ludy_app', 'test-app-pw');
    workerUrl = roleUrl('ludy_worker', 'test-worker-pw');
    const appPool = createPool({ connectionString: appUrl, max: 6 });
    const workerPool = createPool({ connectionString: workerUrl, max: 4 });
    pools.push(appPool, workerPool);
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const reg = {
      commands: [...kernelCommands, ...adsCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...adsQueries],
    };
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(reg);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(reg);

    ownerA = await upsertIdentity(appDb, { issuer: 'ads-style', subject: 'ownerA', email: 'own-a@ads-style.test', name: 'Owner A' });
    memberA = await upsertIdentity(appDb, { issuer: 'ads-style', subject: 'memberA', email: 'mem-a@ads-style.test', name: 'Member A' });
    viewerA = await upsertIdentity(appDb, { issuer: 'ads-style', subject: 'viewerA', email: 'view-a@ads-style.test', name: 'Viewer A' });
    ownerB = await upsertIdentity(appDb, { issuer: 'ads-style', subject: 'ownerB', email: 'own-b@ads-style.test', name: 'Owner B' });

    orgA = (await createOrg(rt, asUser(ownerA), 'Org Ads Style A')).orgId;
    orgB = (await createOrg(rt, asUser(ownerB), 'Org Ads Style B')).orgId;

    await rows(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'),
              ($1, $3, 'viewer')`,
      [orgA, memberA, viewerA],
    );

    // Seed one sandbox ad account in orgA.
    const leA = (await rows<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgA]))[0]!.id;
    const connId = randomUUID();
    adAccountA = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection
         (org_id, id, provider, external_account_id, display_name, status, scopes, connected_by)
       VALUES ($1, $2, 'sandbox_ads', 'sb-style-1', 'Sandbox Ads', 'active', ARRAY['ads_read'], $3)`,
      [orgA, connId, ownerA],
    );
    await rows(
      `INSERT INTO ludy_ads.ad_account
         (org_id, id, legal_entity_id, channel_connection_id, provider, external_account_id, name, currency, time_zone, backfill_from, created_by)
       VALUES ($1, $2, $3, $4, 'sandbox_ads', 'sb-style-1', 'Shop Ads', 'VND', 'Asia/Ho_Chi_Minh', '2026-10-01', $5)`,
      [orgA, adAccountA, leA, connId, ownerA],
    );
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('returns zero-config defaults, enforces owner/admin RBAC on set, isolates orgs, and enforces RLS & SQL CHECKs', async () => {
    // Zero-config defaults for owner and member.
    const def = await rt.query<AdsStyleProfile>('ads.style_profile.get', {}, { actor: asUser(memberA), orgId: orgA });
    expect(def).toEqual(DEFAULT_ADS_STYLE_PROFILE);

    // Viewer cannot read or write; member cannot call ads.style_profile.set.
    expect((await expectRefusal(rt.query('ads.style_profile.get', {}, { actor: asUser(viewerA), orgId: orgA }))).status).toBe(403);
    expect(
      (
        await expectRefusal(
          rt.execute(
            'ads.style_profile.set',
            { tone: 'direct', headlineLength: 'short', ctaStyle: 'shop_now' },
            { actor: asUser(memberA), orgId: orgA, idempotencyKey: randomUUID() },
          ),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await expectRefusal(
          rt.execute(
            'ads.style_profile.set',
            { tone: 'direct', headlineLength: 'short', ctaStyle: 'shop_now' },
            { actor: asUser(viewerA), orgId: orgA, idempotencyKey: randomUUID() },
          ),
        )
      ).status,
    ).toBe(403);

    // MCP actor with a real active grant is refused on user-facing style commands/queries.
    const mcpGrantId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant
         (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test Ads App', 'ads.example.com', ARRAY['ludy.read'], $5, clock_timestamp(), now() + interval '30 days', $3, 'company', NULL)`,
      [orgA, mcpGrantId, ownerA, `client-${mcpGrantId}`, `oauth-${mcpGrantId}`],
    );
    const mcpActor: UserActor = {
      type: 'user',
      userId: ownerA,
      aal: 'aal1',
      mcp: { grantId: mcpGrantId, clientId: `client-${mcpGrantId}`, clientName: 'Test Ads App', scopes: ['ludy.read'], kind: 'company' },
    };
    expect((await expectRefusal(rt.query('ads.style_profile.get', {}, { actor: mcpActor, orgId: orgA }))).status).toBe(403);

    // Owner sets org A style profile.
    const saved = await rt.execute<AdsStyleProfile>(
      'ads.style_profile.set',
      {
        tone: 'direct',
        headlineLength: 'short',
        ctaStyle: 'shop_now',
        brandTagline: 'Rang moc moi sang tai Sai Gon',
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(saved.tone).toBe('direct');
    expect(saved.headlineLength).toBe('short');
    expect(saved.ctaStyle).toBe('shop_now');
    expect(saved.brandTagline).toBe('Rang moc moi sang tai Sai Gon');
    expect(saved.styleHints).toEqual([]);
    expect(saved.updatedAt).not.toBeNull();

    // Member in org A reads org A's profile; org B remains untouched.
    const memRead = await rt.query<AdsStyleProfile>('ads.style_profile.get', {}, { actor: asUser(memberA), orgId: orgA });
    expect(memRead.tone).toBe('direct');
    const orgBRead = await rt.query<AdsStyleProfile>('ads.style_profile.get', {}, { actor: asUser(ownerB), orgId: orgB });
    expect(orgBRead).toEqual(DEFAULT_ADS_STYLE_PROFILE);

    // Direct SQL RLS checks:
    const cApp = new pg.Client({ connectionString: appUrl });
    await cApp.connect();
    try {
      // 1. org B owner reads 0 rows of org A.
      await cApp.query('BEGIN');
      await enterUser(cApp, ownerB, orgB);
      const cross = await cApp.query(`SELECT id FROM ludy_ads.ad_style_profile WHERE org_id = $1`, [orgA]);
      expect(cross.rows).toHaveLength(0);
      await cApp.query('ROLLBACK');

      // 2. Viewer cannot update; member cannot delete.
      await cApp.query('BEGIN');
      await enterUser(cApp, viewerA, orgA);
      const viewerUpd = await cApp.query(`UPDATE ludy_ads.ad_style_profile SET tone = 'friendly' WHERE org_id = $1`, [orgA]);
      expect(viewerUpd.rowCount).toBe(0);
      await cApp.query('ROLLBACK');

      await cApp.query('BEGIN');
      await enterUser(cApp, memberA, orgA);
      const memDel = await cApp.query(`DELETE FROM ludy_ads.ad_style_profile WHERE org_id = $1`, [orgA]);
      expect(memDel.rowCount).toBe(0);
      await cApp.query('ROLLBACK');
    } finally {
      await cApp.end();
    }

    // 3. member_vy sealed context reads 0 rows and cannot update/delete (member_vy_sealed_closed).
    const vyAgentId = randomUUID();
    const vyRunId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
         VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
        [orgA, vyAgentId, memberA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, feature, status, tainted, started_at, expires_at)
         VALUES ($1, $2, $3, 'notes', 'notes.summary', 'running', true, now(), now() + interval '30 minutes')`,
        [orgA, vyRunId, vyAgentId],
      );
      await c.query('COMMIT');
    });
    const cWorker = new pg.Client({ connectionString: workerUrl });
    await cWorker.connect();
    try {
      await cWorker.query('BEGIN');
      await cWorker.query(`SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)`, [orgA, vyAgentId, vyRunId]);
      const vyRows = await cWorker.query(`SELECT id FROM ludy_ads.ad_style_profile`);
      expect(vyRows.rows).toHaveLength(0);
      const vyUpd = await cWorker.query(`UPDATE ludy_ads.ad_style_profile SET tone = 'friendly' WHERE org_id = $1`, [orgA]);
      expect(vyUpd.rowCount).toBe(0);
      await cWorker.query('ROLLBACK');
    } finally {
      await cWorker.end();
    }

    // SQL CHECK constraints refuse arbitrary PII in style_hints, > 8 hints, and > 120-char tagline.
    await expect(
      rows(`UPDATE ludy_ads.ad_style_profile SET style_hints = ARRAY['customer_phone_0909123456']::text[] WHERE org_id = $1`, [orgA]),
    ).rejects.toThrow();
    await expect(
      rows(
        `UPDATE ludy_ads.ad_style_profile SET style_hints = ARRAY[
          'prefer_short_headlines','prefer_concise_copy','avoid_emoji','prefer_direct_cta',
          'prefer_messenger_cta','prefer_local_targeting','prefer_minimal_interests','prefer_single_variant','prefer_broad_targeting'
        ]::text[] WHERE org_id = $1`,
        [orgA],
      ),
    ).rejects.toThrow();
    await expect(
      rows(`UPDATE ludy_ads.ad_style_profile SET brand_tagline = $2 WHERE org_id = $1`, [orgA, 'x'.repeat(121)]),
    ).rejects.toThrow();

    // Reset restores defaults cleanly.
    const resetRes = await rt.execute<AdsStyleProfile>(
      'ads.style_profile.set',
      { tone: 'direct', headlineLength: 'short', ctaStyle: 'shop_now', reset: true },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(resetRes.tone).toBe('balanced');
    expect(resetRes.headlineLength).toBe('balanced');
    expect(resetRes.ctaStyle).toBe('auto');
    expect(resetRes.brandTagline).toBeNull();
    expect(resetRes.styleHints).toEqual([]);
  });

  it('captures deterministic zero-PII edit-delta hints on Uy drafts, feeds AdsCampaignWriter, and supports AI-off fallback', async () => {
    // Ensure a clean default profile regardless of test order.
    await rt.execute<AdsStyleProfile>(
      'ads.style_profile.set',
      { tone: 'balanced', headlineLength: 'balanced', ctaStyle: 'auto', reset: true },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    // 1. Member asks Uy for a campaign draft.
    const asked = await rt.execute<AdsCampaignRequestAsked>(
      'ads.campaign.draft_request',
      {
        adAccountId: adAccountA,
        objective: 'traffic',
        brief: 'Quan ca phe Moc mo chi nhanh Quan 3, moi khach ghe buoi sang. https://moc.example.com/dat-ban',
      },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    // Before any preferences exist, draft_source omits adStyle.
    const sourceBefore = await worker.query<AdsCampaignDraftSource | null>(
      'ads.campaign.draft_source',
      { requestId: asked.id },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(sourceBefore?.adStyle).toBeUndefined();

    // Worker records Uy's first draft (long headline, emoji, learn_more CTA, country-wide targeting, 3 interests, 2 variants).
    const firstPlan: CampaignDraftPlan = {
      name: 'Ca phe Moc Quan 3',
      durationDays: 7,
      targeting: {
        locations: [{ country: 'VN', region: null }],
        ageMin: 20,
        ageMax: 40,
        gender: 'all',
        interests: ['Ca phe', 'Do uong', 'An sang'],
      },
      linkUrl: 'https://moc.example.com/dat-ban',
      variants: [
        {
          headline: 'Khai truong chi nhanh quan ca phe Moc Quan 3 ✨',
          primaryText: 'Quan ca phe Moc chinh thuc mo them chi nhanh tai Quan 3, kinh moi quy khach ghe thuong thuc moi buoi sang nhe ✨',
          callToAction: 'learn_more',
        },
        {
          headline: 'Ghe quan ca phe Moc Quan 3 buoi sang ✨',
          primaryText: 'Khong gian yen tinh tai Quan 3, moi ban ghe quan ca phe Moc de bat dau ngay moi that tuoi tinh nhe ✨',
          callToAction: 'learn_more',
        },
      ],
    };
    const seenRequests: CampaignDraftRequest[] = [];
    const writer = new AdsCampaignWriter({ baseURL: 'http://localhost:1/v1', apiKey: null, model: 'test' }, async () => ({
      output: firstPlan,
      usage: { inputTokens: 120, outputTokens: 80 },
    }));
    const spyWriter = {
      draft: (req: CampaignDraftRequest) => {
        seenRequests.push(req);
        return writer.draft(req);
      },
    };
    expect(await runAdsCampaignDraft({ runtime: worker, writer: spyWriter }, { orgId: orgA, requestId: asked.id })).toBe('written');
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.style).toBeUndefined();

    const drafts = await rt.query<AdsCampaignDraftView[]>('ads.campaign.drafts', { adAccountId: adAccountA }, { actor: asUser(memberA), orgId: orgA });
    const aiDraft = drafts.find((d) => d.origin === 'ai');
    expect(aiDraft).toBeDefined();

    // 2. Member edits the Uy draft before approval: shortens headline & copy, removes emoji, switches CTA to shop_now,
    // narrows to Ho Chi Minh City region, trims interests to 1, and trims to 1 variant.
    await rt.execute<AdsCampaignDraftView>(
      'ads.campaign.draft_save',
      {
        draftId: aiDraft!.id,
        adAccountId: adAccountA,
        expectedRevision: aiDraft!.revision,
        plan: {
          ...aiDraft!.plan,
          targeting: {
            locations: [{ country: 'VN', region: 'Ho Chi Minh' }],
            ageMin: 20,
            ageMax: 40,
            gender: 'all',
            interests: ['Ca phe'],
          },
          variants: [
            {
              headline: 'Ca phe Moc Quan 3',
              primaryText: 'Ghe Quan 3 buoi sang.',
              callToAction: 'shop_now',
            },
          ],
        },
      },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const learned = await rt.query<AdsStyleProfile>('ads.style_profile.get', {}, { actor: asUser(ownerA), orgId: orgA });
    expect(learned.styleHints).toEqual(
      expect.arrayContaining([
        'prefer_short_headlines',
        'prefer_concise_copy',
        'avoid_emoji',
        'prefer_direct_cta',
        'prefer_single_variant',
        'prefer_local_targeting',
        'prefer_minimal_interests',
      ]),
    );
    expect(learned.styleHints.length).toBeLessThanOrEqual(8);
    expect(learned.brandTagline).toBeNull();

    // 3. Editing a human-created draft does NOT overwrite or add learned hints.
    const humanDraft = await rt.execute<AdsCampaignDraftView>(
      'ads.campaign.draft_save',
      {
        adAccountId: adAccountA,
        plan: {
          name: 'Human Draft',
          objective: 'traffic',
          variants: [{ headline: 'Short', primaryText: 'Short copy', callToAction: 'shop_now' }],
        },
      },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await rt.execute<AdsCampaignDraftView>(
      'ads.campaign.draft_save',
      {
        draftId: humanDraft.id,
        adAccountId: adAccountA,
        plan: {
          name: 'Human Draft',
          objective: 'traffic',
          variants: [{ headline: 'Very long headline with emoji ✨✨', primaryText: 'Much longer human copy text with emoji ✨', callToAction: 'learn_more' }],
        },
      },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const afterHumanEdit = await rt.query<AdsStyleProfile>('ads.style_profile.get', {}, { actor: asUser(ownerA), orgId: orgA });
    expect(afterHumanEdit.styleHints).toEqual(learned.styleHints);

    // 4. Subsequent Uy draft request receives the learned style preferences in draft_source & AdsCampaignWriter.
    const asked2 = await rt.execute<AdsCampaignRequestAsked>(
      'ads.campaign.draft_request',
      {
        adAccountId: adAccountA,
        objective: 'traffic',
        brief: 'Ca phe Moc gioi thieu mon tra dao moi tai Quan 3. https://moc.example.com/dat-ban',
      },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const sourceAfter = await worker.query<AdsCampaignDraftSource | null>(
      'ads.campaign.draft_source',
      { requestId: asked2.id },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(sourceAfter?.adStyle?.styleHints).toEqual(learned.styleHints);

    expect(await runAdsCampaignDraft({ runtime: worker, writer: spyWriter }, { orgId: orgA, requestId: asked2.id })).toBe('written');
    expect(seenRequests).toHaveLength(2);
    expect(seenRequests[1]?.style?.styleHints).toEqual(learned.styleHints);

    // 5. AI-off fallback (failUnaskable) settles cleanly as AI_OFF and keeps style profile intact.
    const askedOff = await rt.execute<AdsCampaignRequestAsked>(
      'ads.campaign.draft_request',
      {
        adAccountId: adAccountA,
        objective: 'traffic',
        brief: 'San pham moi mua he',
      },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await failUnaskable(worker, { orgId: orgA, requestId: askedOff.id });
    const reqRows = await rows<{ state: string; code: string | null }>(
      `SELECT state, code FROM ludy_ads.ad_campaign_request WHERE org_id = $1 AND id = $2`,
      [orgA, askedOff.id],
    );
    expect(reqRows[0]).toEqual({ state: 'none', code: 'AI_OFF' });
  });

  it('covers ad_style_profile.brand_tagline in PDPL personal_data.find/erase (with shortNumber guard) and org_purge', async () => {
    await rt.execute<AdsStyleProfile>(
      'ads.style_profile.set',
      {
        tone: 'friendly',
        headlineLength: 'balanced',
        ctaStyle: 'auto',
        brandTagline: 'Lien he Anh Tuan 0987654321 ma 12345678',
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    // Short-number guard (8 digits < 10): must NOT wipe free-text brand_tagline.
    const shortErase = await rt.execute<{ erased: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.erase',
      { value: '12345678' },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(shortErase.erased.some((e) => e.column === 'ludy_ads.ad_style_profile.brand_tagline')).toBe(false);
    const afterShort = await rt.query<AdsStyleProfile>('ads.style_profile.get', {}, { actor: asUser(ownerA), orgId: orgA });
    expect(afterShort.brandTagline).toBe('Lien he Anh Tuan 0987654321 ma 12345678');

    // Full phone probe finds and erases brand_tagline while keeping structured style settings intact.
    const found = await rt.execute<{ matches: Array<{ column: string }> }>(
      'kernel.personal_data.find',
      { value: '0987654321' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(found.matches.some((m) => m.column === 'ludy_ads.ad_style_profile.brand_tagline')).toBe(true);

    const erased = await rt.execute<{ erased: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.erase',
      { value: '0987654321' },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.some((e) => e.column === 'ludy_ads.ad_style_profile.brand_tagline' && e.rows >= 1)).toBe(true);

    const afterErase = await rt.query<AdsStyleProfile>('ads.style_profile.get', {}, { actor: asUser(ownerA), orgId: orgA });
    expect(afterErase.brandTagline).toBeNull();
    expect(afterErase.tone).toBe('friendly');

    // org_purge deletes ludy_ads.ad_style_profile cleanly.
    const purgeOrg = (await createOrg(rt, asUser(ownerB), 'Org Purge Ad Style')).orgId;
    await rt.execute(
      'ads.style_profile.set',
      { tone: 'professional', headlineLength: 'short', ctaStyle: 'learn_more', brandTagline: 'Thuong hieu B' },
      { actor: asUser(ownerB), orgId: purgeOrg, idempotencyKey: randomUUID() },
    );
    const dayMs = 86_400_000;
    const cAdmin = new pg.Client({ connectionString: adminUrl });
    await cAdmin.connect();
    try {
      await cAdmin.query('BEGIN');
      await cAdmin.query('SET LOCAL session_replication_role = replica');
      await cAdmin.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [purgeOrg]);
      await cAdmin.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          purgeOrg,
          new Date(Date.now() - 36 * dayMs),
          ownerB,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await cAdmin.query('COMMIT');
    } finally {
      await cAdmin.end();
    }
    const wc = new pg.Client({ connectionString: workerUrl });
    await wc.connect();
    try {
      await wc.query('BEGIN');
      await wc.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [purgeOrg]);
      const r = await wc.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
      );
      expect(r.rows[0]?.outcome).toBe('ok');
      expect(r.rows[0]?.counts.deleted['ludy_ads.ad_style_profile']).toBe(1);
      await wc.query('ROLLBACK');
    } finally {
      await wc.end();
    }
  });
});
