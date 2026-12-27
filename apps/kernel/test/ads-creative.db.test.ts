// SPDX-License-Identifier: AGPL-3.0-only
// Creative Asset Studio on PostgreSQL 17 (Wave K2, issue #13207):
// - Migration, RLS cross-org isolation, and column/trigger guards on ludy_ads.ad_creative_asset & ad_creative_request
// - One write path (ads.creative.generate_request, ads.creative.save, ads.creative.archive) + worker persistence via Runtime.execute()
// - Metered AI-on path + deterministic AI-off fallback (writer: null)
// - Tainted AI visual rejection before BlobStore/file persistence
// - Media library binding (social image only; refuses finance files)
// - Per-variant creativeAssetId/mediaFileId validation in ads.campaign.draft_save (active org asset allowed; archived/cross-org refused)
// - Request timeout sweep and org_purge cleanup
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  metered,
  renderTemplateBannerPng,
  type AdsCreativeRequest,
  type AdsCreativeResult,
  type AiUsage,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  AdsCampaignDraftView,
  AdsCreativeAssetView,
  AdsCreativeGenerateAsked,
  AdsCreativeRequestView,
} from '@ludy/kernel-contract';
import { LocalDiskStore, Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { adsCommands, adsQueries } from '@ludy/mod-ads';
import { runAdsCreative, sweepAdsCreativeRequests } from '../src/ads-creative-worker.ts';
import { systemMeter } from '../src/ai-meter.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const BRIEF = 'Quán cà phê Mộc giới thiệu dòng rang mộc Đà Lạt cho khách văn phòng, đặt tại https://moc.example.com/ca-phe.';

suite('Creative Asset Studio on PostgreSQL (Wave K2, #13207)', () => {
  const dbName = `ludy_test_ads_creative_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let blobDir = '';
  let store: LocalDiskStore;
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);

  type Org = { orgId: string; owner: string; member: string; viewer: string; connectionId: string; accountId: string };
  const person = async (name: string) =>
    (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@ads.test`, name: null })) as string;

  async function makeOrg(): Promise<Org> {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Studio Org ${randomUUID().slice(0, 6)}`);
    const [member, viewer] = [await person('member'), await person('viewer')];
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [orgId, member, viewer]);
    const connectionId = randomUUID();
    const accountId = randomUUID();
    await rows(
      "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox_ads', $3, 'Quảng cáo thử', $4)",
      [orgId, connectionId, `act-${randomUUID().slice(0, 8)}`, owner],
    );
    await rows(
      "INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone) VALUES ($1, $2, $3, 'sandbox_ads', $4, 'Tài khoản thử', '2025-10-01', 'VND', 'Asia/Ho_Chi_Minh')",
      [orgId, accountId, connectionId, `act-${randomUUID().slice(0, 8)}`],
    );
    return { orgId, owner, member, viewer, connectionId, accountId };
  }

  async function seedFile(o: Org, source: 'social' | 'upload', contentType = 'image/png'): Promise<string> {
    const id = randomUUID();
    const sha256 = createHash('sha256').update(id).digest('hex');
    const key = `org/${o.orgId}/${sha256}`;
    await rows(
      `INSERT INTO ludy_kernel.file (org_id, id, storage_key, generation, sha256, filename, content_type, size_bytes, created_by, source)
       VALUES ($1, $2, $3, $4, $5, 'banner.png', $6, 1024, $7, $8)`,
      [o.orgId, id, key, `content:${sha256}`, sha256, contentType, o.member, source],
    );
    return id;
  }

  beforeAll(async () => {
    blobDir = await mkdtemp(join(tmpdir(), 'ludy-ads-creative-'));
    store = new LocalDiskStore(blobDir);
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    pool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
    workerDb = createDb(workerPool);
    const registered = { commands: [...kernelCommands, ...adsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    await rm(blobDir, { recursive: true, force: true }).catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('generates deterministic template visual and 3 copy variants when AI is off (writer: null)', async () => {
    const o = await makeOrg();
    await expect(
      rt.execute('ads.creative.generate_request', { objective: 'traffic', aspectRatio: '1:1', mode: 'template', brief: BRIEF }, { actor: asUser(o.viewer), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const asked = await rt.execute<AdsCreativeGenerateAsked>(
      'ads.creative.generate_request',
      { objective: 'traffic', aspectRatio: '4:5', mode: 'template', brief: BRIEF },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(asked.state).toBe('requested');

    // Second open request by same member is blocked by advisory lock.
    await expect(
      rt.execute('ads.creative.generate_request', { objective: 'traffic', aspectRatio: '1:1', mode: 'template', brief: BRIEF }, { actor: asUser(o.member), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'ADS_CREATIVE_REQUEST_OPEN' });

    const outcome = await runAdsCreative(
      { runtime: worker, store, writer: null, meter: systemMeter(worker, { price: { inputPerMTok: '1000', outputPerMTok: '3000', imagePerUnit: '1000' } }) },
      { orgId: o.orgId, requestId: asked.requestId },
    );
    expect(outcome).toBe('written');

    const reqs = await rt.query<AdsCreativeRequestView[]>('ads.creative.requests', {}, { actor: asUser(o.member), orgId: o.orgId });
    expect(reqs[0]).toMatchObject({ id: asked.requestId, state: 'written', code: null });
    const assets = await rt.query<AdsCreativeAssetView[]>('ads.creative.list', {}, { actor: asUser(o.member), orgId: o.orgId });
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatchObject({ id: reqs[0]?.assetId, aspectRatio: '4:5', origin: 'template', status: 'draft' });
    expect(assets[0]?.copyVariants).toHaveLength(3);

    // Deterministic mode must record zero AI cost.
    const aiRows = await rows("SELECT id FROM ludy_kernel.org_usage WHERE org_id = $1 AND metric = 'ai_cost'", [o.orgId]);
    expect(aiRows).toHaveLength(0);
  });

  it('runs metered AI path, persists verified asset, and refuses tainted image bytes without writing a file', async () => {
    const o = await makeOrg();
    const validPng = renderTemplateBannerPng('9:16', 'messenger', 'ai-path');
    const usage: AiUsage = { inputTokens: 400, outputTokens: 200, imageCount: 1 };
    const goodWriter = {
      generate: async (_req: AdsCreativeRequest): Promise<AdsCreativeResult> => {
        await metered('ads.creative_image', async () => ({ usage }));
        return {
          kind: 'creative',
          creative: {
            imageBytes: validPng,
            contentType: 'image/png',
            width: 512,
            height: 896,
            filename: 'ai-9x16.png',
            variants: [
              { headline: 'Cà phê rang mộc Đà Lạt', primaryText: 'Gửi tin nhắn cho quán Mộc để chọn gu rang.', callToAction: 'send_message' },
              { headline: 'Cà phê Mộc cho văn phòng', primaryText: 'Xem chi tiết tại https://moc.example.com/ca-phe.', callToAction: 'learn_more' },
              { headline: 'Hương vị cà phê Đà Lạt', primaryText: 'Rang mộc mỗi tuần, giao tiện lợi cho văn phòng.', callToAction: 'contact_us' },
            ],
            promptSummary: 'Banner dọc giới thiệu cà phê rang mộc Đà Lạt',
            origin: 'ai',
          },
        };
      },
    };

    const asked = await rt.execute<AdsCreativeGenerateAsked>(
      'ads.creative.generate_request',
      { objective: 'messenger', aspectRatio: '9:16', mode: 'ai', brief: BRIEF },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const outcome = await runAdsCreative(
      { runtime: worker, store, writer: goodWriter, meter: systemMeter(worker, { price: { inputPerMTok: '1000', outputPerMTok: '3000', imagePerUnit: '1000' } }) },
      { orgId: o.orgId, requestId: asked.requestId },
    );
    expect(outcome).toBe('written');

    const aiUsage = await rows<{ feature: string }>("SELECT feature FROM ludy_kernel.org_usage WHERE org_id = $1 AND metric = 'ai_cost'", [o.orgId]);
    expect(aiUsage.map((u) => u.feature)).toContain('ads.creative_image');

    // Tainted SVG bytes returned by writer must be rejected before ingesting a file or creative asset.
    const badAsked = await rt.execute<AdsCreativeGenerateAsked>(
      'ads.creative.generate_request',
      { objective: 'traffic', aspectRatio: '1:1', mode: 'ai', brief: BRIEF },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const badWriter = {
      generate: async (): Promise<AdsCreativeResult> => ({
        kind: 'creative',
        creative: {
          imageBytes: new TextEncoder().encode('<svg><script>alert(1)</script></svg>'),
          contentType: 'image/png',
          width: 512,
          height: 512,
          filename: 'bad.png',
          variants: [{ headline: 'Bad', primaryText: 'Bad', callToAction: 'learn_more' }],
          promptSummary: 'Bad',
          origin: 'ai',
        },
      }),
    };
    const badOutcome = await runAdsCreative(
      { runtime: worker, store, writer: badWriter, meter: systemMeter(worker, { price: { inputPerMTok: '1000', outputPerMTok: '3000', imagePerUnit: '1000' } }) },
      { orgId: o.orgId, requestId: badAsked.requestId },
    );
    expect(badOutcome).toBe('none');
    const reqs = await rt.query<AdsCreativeRequestView[]>('ads.creative.requests', {}, { actor: asUser(o.member), orgId: o.orgId });
    expect(reqs.find((r) => r.id === badAsked.requestId)).toMatchObject({ state: 'none', code: 'IMAGE_INVALID_TYPE', assetId: null });

    // Persistence failure after AI generation must settle cleanly as STORAGE_ERROR without throwing (prevents pg-boss double-billing).
    const storageAsked = await rt.execute<AdsCreativeGenerateAsked>(
      'ads.creative.generate_request',
      { objective: 'traffic', aspectRatio: '1:1', mode: 'ai', brief: BRIEF },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    let generateCalls = 0;
    const oneShotWriter = {
      generate: async (): Promise<AdsCreativeResult> => {
        generateCalls += 1;
        return {
          kind: 'creative',
          creative: {
            imageBytes: renderTemplateBannerPng('1:1', 'traffic', 'storage-fail'),
            contentType: 'image/png',
            width: 1024,
            height: 1024,
            filename: 'ads-ai-1x1.png',
            variants: [{ headline: 'Cà phê Mộc', primaryText: 'Cà phê rang mộc Đà Lạt cho văn phòng.', callToAction: 'learn_more' }],
            promptSummary: 'Cà phê rang mộc Đà Lạt',
            origin: 'ai',
          },
        };
      },
    };
    const failingStore: BlobStore = {
      put: async () => {
        throw new Error('disk full');
      },
      get: store.get.bind(store),
      delete: store.delete.bind(store),
    };
    const storageOutcome = await runAdsCreative(
      { runtime: worker, store: failingStore, writer: oneShotWriter, meter: systemMeter(worker, { price: { inputPerMTok: '1000', outputPerMTok: '3000', imagePerUnit: '1000' } }) },
      { orgId: o.orgId, requestId: storageAsked.requestId },
    );
    expect(storageOutcome).toBe('error');
    expect(generateCalls).toBe(1);
    const reqsAfterStorage = await rt.query<AdsCreativeRequestView[]>('ads.creative.requests', {}, { actor: asUser(o.member), orgId: o.orgId });
    expect(reqsAfterStorage.find((r) => r.id === storageAsked.requestId)).toMatchObject({ state: 'none', code: 'STORAGE_ERROR', assetId: null });
  });

  it('binds media library social images only, enforces RLS across orgs, validates draft variants, sweeps stale requests, and purges on org_purge', async () => {
    const o1 = await makeOrg();
    const o2 = await makeOrg();
    const socialFile = await seedFile(o1, 'social');
    const svgSocialFile = await seedFile(o1, 'social', 'image/svg+xml');
    const financeFile = await seedFile(o1, 'upload');

    // Finance upload file and SVG social file are refused as ad creatives.
    await expect(
      rt.execute(
        'ads.creative.save',
        { fileId: financeFile, aspectRatio: '1:1', headline: 'H', primaryText: 'P', cta: 'learn_more' },
        { actor: asUser(o1.member), orgId: o1.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ADS_CREATIVE_FILE_INVALID' });

    await expect(
      rt.execute(
        'ads.creative.save',
        { fileId: svgSocialFile, aspectRatio: '1:1', headline: 'H', primaryText: 'P', cta: 'learn_more' },
        { actor: asUser(o1.member), orgId: o1.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ADS_CREATIVE_FILE_INVALID' });

    const saved = await rt.execute<AdsCreativeAssetView>(
      'ads.creative.save',
      { fileId: socialFile, aspectRatio: '1.91:1', headline: 'Tiêu đề thư viện', primaryText: 'Nội dung mẫu từ thư viện ảnh.', cta: 'shop_now', origin: 'upload' },
      { actor: asUser(o1.member), orgId: o1.orgId },
    );
    expect(saved).toMatchObject({ fileId: socialFile, aspectRatio: '1.91:1', origin: 'upload', status: 'draft' });

    // Channel-restricted members fail closed in ads.creative.media_library, ads.creative.list, save, and archive:
    // they cannot list, create, update, archive, or verify-bind Social upload assets (only Ads-generated ai/template visuals).
    const restrictedMember = await person('restricted-member');
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [o1.orgId, restrictedMember]);
    await rows('INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by) VALUES ($1, $2, $3, $4)', [
      o1.orgId,
      restrictedMember,
      o1.connectionId,
      o1.owner,
    ]);
    const restrictedLib = await rt.query<Array<{ fileId: string }>>('ads.creative.media_library', { limit: 20 }, { actor: asUser(restrictedMember), orgId: o1.orgId });
    expect(restrictedLib.map((m) => m.fileId)).not.toContain(socialFile);
    await expect(
      rt.query('ads.creative.media_library', { fileIds: [socialFile], verifyAccess: true }, { actor: asUser(restrictedMember), orgId: o1.orgId }),
    ).rejects.toMatchObject({ code: 'MEDIA_NOT_ALLOWED', status: 403 });
    const restrictedAssets = await rt.query<AdsCreativeAssetView[]>('ads.creative.list', {}, { actor: asUser(restrictedMember), orgId: o1.orgId });
    expect(restrictedAssets.map((a) => a.id)).not.toContain(saved.id);
    await expect(
      rt.execute(
        'ads.creative.save',
        { assetId: saved.id, headline: 'Sửa trái phép', primaryText: 'Không được phép', cta: 'shop_now' },
        { actor: asUser(restrictedMember), orgId: o1.orgId },
      ),
    ).rejects.toMatchObject({ code: 'MEDIA_NOT_ALLOWED', status: 403 });
    await expect(
      rt.execute('ads.creative.archive', { assetId: saved.id }, { actor: asUser(restrictedMember), orgId: o1.orgId }),
    ).rejects.toMatchObject({ code: 'MEDIA_NOT_ALLOWED', status: 403 });
    await expect(
      rt.execute(
        'ads.creative.save',
        { fileId: socialFile, aspectRatio: '1:1', headline: 'Tạo từ ảnh kênh khác', primaryText: 'Không được phép', cta: 'shop_now', origin: 'upload' },
        { actor: asUser(restrictedMember), orgId: o1.orgId },
      ),
    ).rejects.toMatchObject({ code: 'MEDIA_NOT_ALLOWED', status: 403 });
    // Unrestricted members still see the full org media library when Social is off.
    const unrestrictedLib = await rt.query<Array<{ fileId: string }>>('ads.creative.media_library', { limit: 20 }, { actor: asUser(o1.member), orgId: o1.orgId });
    expect(unrestrictedLib.map((m) => m.fileId)).toContain(socialFile);
    expect(await rt.query('ads.creative.media_library', { fileIds: [socialFile], verifyAccess: true }, { actor: asUser(o1.member), orgId: o1.orgId })).toEqual([]);

    // Cross-org isolation: o2 cannot see o1's creative or attach it to a campaign draft.
    expect(await rt.query<AdsCreativeAssetView[]>('ads.creative.list', {}, { actor: asUser(o2.member), orgId: o2.orgId })).toHaveLength(0);
    await expect(
      rt.execute(
        'ads.campaign.draft_save',
        {
          adAccountId: o2.accountId,
          plan: {
            name: 'Cross org test',
            objective: 'traffic',
            variants: [{ headline: 'H', primaryText: 'P', callToAction: 'learn_more', creativeAssetId: saved.id }],
          },
        },
        { actor: asUser(o2.member), orgId: o2.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ADS_DRAFT_REFERENCE' });

    // Mismatched variant creativeAssetId and mediaFileId (or missing mediaFileId alongside creativeAssetId) is refused.
    const otherSocialFile = await seedFile(o1, 'social');
    await expect(
      rt.execute(
        'ads.campaign.draft_save',
        {
          adAccountId: o1.accountId,
          plan: {
            name: 'Chiến dịch lệch tệp',
            objective: 'traffic',
            variants: [{ headline: 'H', primaryText: 'P', callToAction: 'shop_now', creativeAssetId: saved.id, mediaFileId: otherSocialFile }],
          },
        },
        { actor: asUser(o1.member), orgId: o1.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ADS_DRAFT_REFERENCE' });

    // Same-org draft save succeeds with matching per-variant creativeAssetId and mediaFileId.
    const draft = await rt.execute<AdsCampaignDraftView>(
      'ads.campaign.draft_save',
      {
        adAccountId: o1.accountId,
        plan: {
          name: 'Chiến dịch gắn mẫu',
          objective: 'traffic',
          variants: [{ headline: saved.headline, primaryText: saved.primaryText, callToAction: 'shop_now', creativeAssetId: saved.id, mediaFileId: socialFile }],
        },
      },
      { actor: asUser(o1.member), orgId: o1.orgId },
    );
    expect(draft.plan.variants?.[0]).toMatchObject({ creativeAssetId: saved.id, mediaFileId: socialFile });

    // Archiving locks the asset and prevents attaching to new drafts, while keeping edits to existing drafts working.
    const archived = await rt.execute<{ assetId: string; status: 'archived' }>('ads.creative.archive', { assetId: saved.id }, { actor: asUser(o1.member), orgId: o1.orgId });
    expect(archived).toEqual({ assetId: saved.id, status: 'archived' });
    const updatedExisting = await rt.execute<AdsCampaignDraftView>(
      'ads.campaign.draft_save',
      {
        draftId: draft.id,
        adAccountId: o1.accountId,
        plan: { name: 'Chiến dịch gắn mẫu', objective: 'traffic', dailyBudget: '250000' },
      },
      { actor: asUser(o1.member), orgId: o1.orgId },
    );
    expect(updatedExisting.plan.dailyBudget).toBe('250000');
    expect(updatedExisting.plan.variants?.[0]).toMatchObject({ creativeAssetId: saved.id, mediaFileId: socialFile });
    await expect(
      rt.execute(
        'ads.campaign.draft_save',
        {
          adAccountId: o1.accountId,
          plan: {
            name: 'Chiến dịch mẫu cũ',
            objective: 'traffic',
            variants: [{ headline: 'H', primaryText: 'P', callToAction: 'learn_more', creativeAssetId: saved.id, mediaFileId: socialFile }],
          },
        },
        { actor: asUser(o1.member), orgId: o1.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ADS_DRAFT_REFERENCE' });

    // Deleting a referenced ad_style_profile succeeds via ON DELETE SET NULL (style_profile_id) even for settled requests and archived assets.
    const styleProfileId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_ads.ad_style_profile (org_id, id, tone, headline_length, cta_style)
         VALUES ($1, $2, 'friendly', 'short', 'auto')`,
        [o1.orgId, styleProfileId],
      );
    });
    const styledReq = await rt.execute<AdsCreativeGenerateAsked>(
      'ads.creative.generate_request',
      { objective: 'traffic', aspectRatio: '1:1', mode: 'template', brief: BRIEF },
      { actor: asUser(o1.member), orgId: o1.orgId },
    );
    expect(await runAdsCreative({ runtime: worker, store, writer: null }, { orgId: o1.orgId, requestId: styledReq.requestId })).toBe('written');
    const styledReqRow = (await rows<{ asset_id: string; style_profile_id: string | null }>('SELECT asset_id, style_profile_id FROM ludy_ads.ad_creative_request WHERE org_id = $1 AND id = $2', [o1.orgId, styledReq.requestId]))[0]!;
    expect(styledReqRow.style_profile_id).toBe(styleProfileId);
    const beforeStyleDeleteAsset = await rows<{ style_profile_id: string | null }>('SELECT style_profile_id FROM ludy_ads.ad_creative_asset WHERE org_id = $1 AND id = $2', [o1.orgId, styledReqRow.asset_id]);
    expect(beforeStyleDeleteAsset[0]?.style_profile_id).toBe(styleProfileId);
    await rt.execute('ads.creative.archive', { assetId: styledReqRow.asset_id }, { actor: asUser(o1.member), orgId: o1.orgId });
    await admin(async (c) => {
      await c.query('DELETE FROM ludy_ads.ad_style_profile WHERE org_id = $1 AND id = $2', [o1.orgId, styleProfileId]);
    });
    const afterStyleDeleteReq = await rows<{ style_profile_id: string | null }>('SELECT style_profile_id FROM ludy_ads.ad_creative_request WHERE org_id = $1 AND id = $2', [o1.orgId, styledReq.requestId]);
    const afterStyleDeleteAsset = await rows<{ style_profile_id: string | null }>('SELECT style_profile_id FROM ludy_ads.ad_creative_asset WHERE org_id = $1 AND id = $2', [o1.orgId, styledReqRow.asset_id]);
    expect(afterStyleDeleteReq[0]?.style_profile_id).toBeNull();
    expect(afterStyleDeleteAsset[0]?.style_profile_id).toBeNull();

    // Stale request sweep closes requests older than 15 minutes.
    const stale = await rt.execute<AdsCreativeGenerateAsked>(
      'ads.creative.generate_request',
      { objective: 'traffic', aspectRatio: '1:1', mode: 'template', brief: BRIEF },
      { actor: asUser(o1.member), orgId: o1.orgId },
    );
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_creative_request DISABLE TRIGGER creative_request_guard');
      await c.query("UPDATE ludy_ads.ad_creative_request SET requested_at = now() - interval '20 minutes' WHERE org_id = $1 AND id = $2", [o1.orgId, stale.requestId]);
      await c.query('ALTER TABLE ludy_ads.ad_creative_request ENABLE ALWAYS TRIGGER creative_request_guard');
      await c.query('COMMIT');
    });
    expect(await sweepAdsCreativeRequests({ workerDb, force: true })).toBeGreaterThanOrEqual(1);
    const swept = await rt.query<AdsCreativeRequestView[]>('ads.creative.requests', {}, { actor: asUser(o1.member), orgId: o1.orgId });
    expect(swept.find((r) => r.id === stale.requestId)).toMatchObject({ state: 'none', code: 'EXPIRED' });

    // org_purge cleans both creative tables cleanly under worker system context.
    const dayMs = 86_400_000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o1.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [o1.orgId, new Date(Date.now() - 36 * dayMs), o1.owner, randomUUID(), '0'.repeat(64), new Date(Date.now() - 31 * dayMs), randomUUID()],
      );
      await c.query('COMMIT');
    });
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const wc = new pg.Client({ connectionString: workerUrl.toString() });
    await wc.connect();
    try {
      await wc.query('BEGIN');
      await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o1.orgId]);
      const purged = await wc.query<{ outcome: string; counts: { deleted: Record<string, number> } }>('SELECT outcome, counts FROM ludy_kernel.org_purge(30)');
      expect(purged.rows[0]?.outcome).toBe('ok');
      expect(purged.rows[0]?.counts.deleted['ludy_ads.ad_creative_asset']).toBeGreaterThanOrEqual(1);
      expect(purged.rows[0]?.counts.deleted['ludy_ads.ad_creative_request']).toBeGreaterThanOrEqual(1);
      await wc.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, pg_catalog.now(), 'system', NULL, 'kernel.org.purge', $2::uuid, 'ok', $3, '{}'::jsonb)`,
        [o1.orgId, randomUUID(), '0'.repeat(64)],
      );
      await wc.query('COMMIT');
    } finally {
      await wc.end();
    }
    const leftAssets = await rows('SELECT id FROM ludy_ads.ad_creative_asset WHERE org_id = $1', [o1.orgId]);
    const leftReqs = await rows('SELECT id FROM ludy_ads.ad_creative_request WHERE org_id = $1', [o1.orgId]);
    expect(leftAssets).toHaveLength(0);
    expect(leftReqs).toHaveLength(0);
  });
});
