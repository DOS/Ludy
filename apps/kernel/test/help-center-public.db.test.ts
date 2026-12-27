// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end HTTP + DB tests for Public Customer Support Help Center routes (#13306):
// - GET /api/help-center/:orgSlug (list + accent-insensitive Vietnamese search)
// - GET /api/help-center/:orgSlug/articles/:articleSlug (single published article + related)
// - POST /api/help-center/:orgSlug/articles/:articleSlug/vote (helpfulness counter + isAutomated bot drop + 1 KB cap + rate limit)
// - Security contract: strict headers, zero org_id/updated_by/draft/archived leaks, uniform opaque 404 when disabled, crm off, or unentitled.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HelpArticleItem,
  HelpCenterPublicArticleResponse,
  HelpCenterPublicList,
  HelpCenterPublicVoteResult,
  HelpCenterSettings,
  HelpCenterStarterSeedResult,
  HelpCollectionItem,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Public Customer Support Help Center HTTP edge (#13306)', () => {
  const dbName = `ludy_test_help_public_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
  });

  function makeHttp(
    runtime: Runtime,
    overrides?: {
      listLimit?: RateLimiter;
      articleLimit?: RateLimiter;
      voteLimit?: RateLimiter;
      voteTargetLimit?: RateLimiter;
    },
  ) {
    const webDist = mkdtempSync(join(tmpdir(), 'ludy-help-public-'));
    writeFileSync(join(webDist, 'index.html'), '<!doctype html><title>Ludy</title>');
    const config = loadConfig({
      DATABASE_URL: 'postgres://localhost/x',
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'ludy-auth',
      AUTH_UPSTREAM_URL: 'http://127.0.0.1:9',
      WEB_DIST: webDist,
    });
    return createHttpApp({
      config,
      runtime,
      store: {} as never,
      authenticate: async () => {
        throw new Error('unauthenticated');
      },
      pool: appPool,
      aiEnabled: false,
      ...(overrides?.listLimit ? { helpCenterListLimit: overrides.listLimit } : {}),
      ...(overrides?.articleLimit ? { helpCenterArticleLimit: overrides.articleLimit } : {}),
      ...(overrides?.voteLimit ? { helpCenterVoteLimit: overrides.voteLimit } : {}),
      ...(overrides?.voteTargetLimit ? { helpCenterVoteTargetLimit: overrides.voteTargetLimit } : {}),
    });
  }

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
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    try {
      await rootPool.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await rootPool.end();
    }
  });

  it('serves published FAQs, hides drafts/archived/disabled/crm-off with opaque 404, enforces headers, bot-drops votes, and rate-limits', async () => {
    const owner = await upsertIdentity(db, {
      issuer: 'test-help-public',
      subject: randomUUID(),
      email: `owner-${randomUUID().slice(0, 8)}@help-public.test`,
      name: 'Chủ Shop Trợ Giúp',
    });
    const { orgId, slug } = await createOrg(rt, asUser(owner), `Public Help ${randomUUID().slice(0, 6)}`);
    const actor = asUser(owner);

    const http = makeHttp(rt);

    // Disabled by default -> uniform opaque 404 with strict headers.
    const disabledRes = await http.request(`/api/help-center/${slug}`);
    expect(disabledRes.status).toBe(404);
    expect(disabledRes.headers.get('cache-control')).toBe('no-store');
    expect(disabledRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(disabledRes.headers.get('x-robots-tag')).toBe('noindex');

    // Enable portal and seed 4 VN starter FAQs + 1 draft article + 1 archived collection article.
    await rt.execute<HelpCenterSettings>(
      'crm.help_center.settings_save',
      { enabled: true, title: 'Trung tâm trợ giúp Test', subtitle: 'Hỗ trợ 24/7', supportEmail: 'support@example.com' },
      { actor, orgId },
    );
    await rt.execute<HelpCenterStarterSeedResult>('crm.help_center.starter_seed', { publish: true }, { actor, orgId });

    const draft = await rt.execute<HelpArticleItem>(
      'crm.help_center.article_create',
      { title: 'Bài nháp nội bộ', slug: 'bai-nhap-noi-bo', bodyMd: 'Không công khai', status: 'draft' },
      { actor, orgId },
    );
    const archivedCol = await rt.execute<HelpCollectionItem>(
      'crm.help_center.collection_create',
      { title: 'Chủ đề cũ' },
      { actor, orgId },
    );
    await rt.execute<HelpArticleItem>(
      'crm.help_center.article_create',
      { collectionId: archivedCol.id, title: 'Bài trong chủ đề ẩn', slug: 'bai-chu-de-an', bodyMd: 'Ẩn', status: 'published' },
      { actor, orgId },
    );
    await rt.execute<HelpCollectionItem>(
      'crm.help_center.collection_archive',
      { id: archivedCol.id, archived: true },
      { actor, orgId },
    );

    // GET list returns only the 4 published articles in active collections, zero orgId or internal fields.
    const listRes = await http.request(`/api/help-center/${slug}`);
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get('cache-control')).toBe('no-store');
    expect(listRes.headers.get('content-security-policy')).toBeTruthy();
    const listBody = (await listRes.json()) as HelpCenterPublicList;
    expect(listBody.portal.orgSlug).toBe(slug);
    expect(listBody.articles.length).toBe(4);
    expect(listBody.articles.some((a) => a.slug === draft.slug)).toBe(false);
    expect(listBody.articles.some((a) => a.slug === 'bai-chu-de-an')).toBe(false);
    expect(JSON.stringify(listBody)).not.toContain(orgId);
    expect(JSON.stringify(listBody)).not.toContain(owner);

    // Accent-insensitive Vietnamese search works via ?q=.
    const searchRes = await http.request(`/api/help-center/${slug}?q=bao%20hanh`);
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as HelpCenterPublicList;
    expect(searchBody.articles.some((a) => a.slug === 'chinh-sach-bao-hanh')).toBe(true);

    // GET published article returns body + related; draft & archived-collection articles return opaque 404.
    const artRes = await http.request(`/api/help-center/${slug}/articles/chinh-sach-doi-tra`);
    expect(artRes.status).toBe(200);
    const artBody = (await artRes.json()) as HelpCenterPublicArticleResponse;
    expect(artBody.article.slug).toBe('chinh-sach-doi-tra');
    expect(artBody.related.length).toBeGreaterThan(0);

    expect((await http.request(`/api/help-center/${slug}/articles/${draft.slug}`)).status).toBe(404);
    expect((await http.request(`/api/help-center/${slug}/articles/bai-chu-de-an`)).status).toBe(404);

    // POST vote increments counter for human browser UA.
    const voteRes = await http.request(`/api/help-center/${slug}/articles/chinh-sach-doi-tra/vote`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
      },
      body: JSON.stringify({ helpful: true }),
    });
    expect(voteRes.status).toBe(200);
    const voteBody = (await voteRes.json()) as HelpCenterPublicVoteResult;
    expect(voteBody.recorded).toBe(true);
    expect(voteBody.helpfulYes).toBe(1);

    // Bot User-Agent is silently dropped without incrementing counters.
    const botVoteRes = await http.request(`/api/help-center/${slug}/articles/chinh-sach-doi-tra/vote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' },
      body: JSON.stringify({ helpful: true }),
    });
    expect(botVoteRes.status).toBe(200);
    const botVoteBody = (await botVoteRes.json()) as HelpCenterPublicVoteResult;
    expect(botVoteBody.recorded).toBe(false);

    // Confirm counter did not increment from bot vote.
    const afterBotRes = await http.request(`/api/help-center/${slug}/articles/chinh-sach-doi-tra`);
    const afterBotBody = (await afterBotRes.json()) as HelpCenterPublicArticleResponse;
    expect(afterBotBody.article.helpfulYes).toBe(1);

    // Bot vote against a missing or draft article still returns uniform opaque 404.
    const botMissingRes = await http.request(`/api/help-center/${slug}/articles/bai-nhap-noi-bo/vote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' },
      body: JSON.stringify({ helpful: true }),
    });
    expect(botMissingRes.status).toBe(404);

    // Oversized vote payload > 1 KB is refused with 413.
    const bigRes = await http.request(`/api/help-center/${slug}/articles/chinh-sach-doi-tra/vote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' },
      body: JSON.stringify({ helpful: true, pad: 'x'.repeat(2048) }),
    });
    expect(bigRes.status).toBe(413);

    // Rate limiting returns 429 cleanly.
    const tightHttp = makeHttp(rt, { listLimit: new RateLimiter({ perMinute: 1 }) });
    expect((await tightHttp.request(`/api/help-center/${slug}`)).status).toBe(200);
    expect((await tightHttp.request(`/api/help-center/${slug}`)).status).toBe(429);

    // Turning off CRM module for the org returns uniform opaque 404.
    await rt.execute('kernel.org.set_app', { module: 'crm', enabled: false }, { actor, orgId });
    expect((await http.request(`/api/help-center/${slug}`)).status).toBe(404);
    expect((await http.request(`/api/help-center/${slug}/articles/chinh-sach-doi-tra`)).status).toBe(404);
  });
});
