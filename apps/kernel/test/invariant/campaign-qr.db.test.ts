// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant suite for Offline-to-Online Campaign QR Studio (/q/:code, #12630, Wave H4):
//   - buildSafeCampaignQrRedirect rejects external URLs, protocol-relative URLs, path traversal,
//     CRLF/header injection, non-whitelisted internal routes, and malformed UTM/fragments;
//   - pg_proc SECURITY DEFINER, search_path = pg_catalog, pg_temp, and ludy_app-only EXECUTE on
//     ludy_social.campaign_qr_resolve(text,boolean,boolean);
//   - ludy_tenant SELECT-only privilege on ludy_social.campaign_qr_scan_daily (zero direct writes, zero PII);
//   - cross-org RLS isolation and viewer RBAC refusal on mutations;
//   - /q/:code enforces Cache-Control: no-store, Referrer-Policy: no-referrer, X-Content-Type-Options: nosniff,
//     per-IP rate limit, bot-UA non-counting, immediate 404 when archived or target unpublished,
//     and uniform opaque 404 when social app/entitlement (or crm for booking_page targets) is disabled;
//   - ludy_kernel.org_purge removes both campaign_qr and campaign_qr_scan_daily rows cleanly.
// Self-contained invariant test: no imports outside test/invariant/ except code under test.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { CampaignQrDetail, CampaignQrSummary, LandingPageDetail } from '@ludy/kernel-contract';
import { DomainError, Runtime, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { buildSafeCampaignQrRedirect } from '../../src/campaign-qr-link.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { RateLimiter } from '../../src/rate-limit.ts';
import {
  auditRoleFunctionExecute,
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

const noBlobs: BlobStore = {
  put: async () => {
    throw new Error('not used');
  },
  get: async () => {
    throw new Error('not used');
  },
  delete: async () => {},
};

describe('buildSafeCampaignQrRedirect open-redirect prevention (#12630)', () => {
  it('allows only verified internal org routes with sanitized offline QR UTM parameters', () => {
    expect(
      buildSafeCampaignQrRedirect({
        targetKind: 'landing_page',
        targetPath: '/p/khai-truong',
        utmCampaign: 'standee_q1',
        placement: 'counter_standee',
      }),
    ).toBe('/p/khai-truong?utm_source=qr&utm_medium=offline&utm_campaign=standee_q1&utm_content=counter_standee');

    expect(
      buildSafeCampaignQrRedirect({
        targetKind: 'bio_page',
        targetPath: '/b/tiem-banh',
        utmCampaign: 'hop-hang',
        placement: 'packaging_card',
      }),
    ).toBe('/b/tiem-banh?utm_source=qr&utm_medium=offline&utm_campaign=hop-hang&utm_content=packaging_card');

    expect(
      buildSafeCampaignQrRedirect({
        targetKind: 'booking_page',
        targetPath: '/-/b/tiem-banh/tu-van',
        utmCampaign: 'dat-lich-quay',
        placement: 'counter_standee',
      }),
    ).toBe('/-/b/tiem-banh/tu-van?utm_source=qr&utm_medium=offline&utm_campaign=dat-lich-quay&utm_content=counter_standee');

    // Split hosting: booking_page prefixes APP_URL when valid; /p/ and /b/ remain relative; invalid origins are ignored.
    expect(
      buildSafeCampaignQrRedirect(
        {
          targetKind: 'booking_page',
          targetPath: '/-/b/tiem-banh/tu-van',
          utmCampaign: 'dat-lich-quay',
          placement: 'counter_standee',
        },
        'https://app.ludy.vn',
      ),
    ).toBe('https://app.ludy.vn/-/b/tiem-banh/tu-van?utm_source=qr&utm_medium=offline&utm_campaign=dat-lich-quay&utm_content=counter_standee');

    expect(
      buildSafeCampaignQrRedirect(
        {
          targetKind: 'landing_page',
          targetPath: '/p/khai-truong',
          utmCampaign: 'standee_q1',
          placement: 'counter_standee',
        },
        'https://app.ludy.vn',
      ),
    ).toBe('/p/khai-truong?utm_source=qr&utm_medium=offline&utm_campaign=standee_q1&utm_content=counter_standee');

    expect(
      buildSafeCampaignQrRedirect(
        {
          targetKind: 'booking_page',
          targetPath: '/-/b/tiem-banh/tu-van',
          utmCampaign: 'dat-lich-quay',
          placement: 'counter_standee',
        },
        'javascript:alert(1)',
      ),
    ).toBe('/-/b/tiem-banh/tu-van?utm_source=qr&utm_medium=offline&utm_campaign=dat-lich-quay&utm_content=counter_standee');

    // Rejects 7+ consecutive digits in utmCampaign (which landing-page UTM sanitization strips)
    expect(
      buildSafeCampaignQrRedirect({
        targetKind: 'landing_page',
        targetPath: '/p/khai-truong',
        utmCampaign: 'promo20261225',
        placement: 'counter_standee',
      }),
    ).toBeNull();

    expect(
      buildSafeCampaignQrRedirect({
        targetKind: 'feedback',
        targetPath: '/b/tiem-banh',
        utmCampaign: 'gop-y-hop',
        placement: 'packaging_card',
        fragment: 'inquiry',
      }),
    ).toBe('/b/tiem-banh?utm_source=qr&utm_medium=offline&utm_campaign=gop-y-hop&utm_content=feedback#inquiry');
  });

  it('rejects external URLs, protocol-relative URLs, path traversal, CRLF, javascript:, and non-whitelisted paths', () => {
    const badTargets = [
      'https://evil.example/phish',
      'http://evil.example/phish',
      '//evil.example/phish',
      '/\\evil.example',
      'javascript:alert(1)',
      '/p/valid/../admin',
      '/p/valid?utm_source=override',
      '/p/valid\r\nSet-Cookie: a=1',
      '/admin/settings',
      '/api/auth/session',
      '/-/b/only-one-segment',
      '/p/',
      '',
    ];
    for (const targetPath of badTargets) {
      expect(
        buildSafeCampaignQrRedirect({
          targetKind: 'landing_page',
          targetPath,
          utmCampaign: 'safe-utm',
          placement: 'counter_standee',
        }),
        `must reject ${JSON.stringify(targetPath)}`,
      ).toBeNull();
    }

    // Mismatched targetKind vs targetPath prefix
    expect(
      buildSafeCampaignQrRedirect({
        targetKind: 'landing_page',
        targetPath: '/b/bio-slug',
        utmCampaign: 'safe-utm',
        placement: 'counter_standee',
      }),
    ).toBeNull();

    // Invalid UTM or fragment injection
    expect(
      buildSafeCampaignQrRedirect({
        targetKind: 'landing_page',
        targetPath: '/p/valid',
        utmCampaign: 'BAD UTM!!',
        placement: 'counter_standee',
      }),
    ).toBeNull();
    expect(
      buildSafeCampaignQrRedirect({
        targetKind: 'feedback',
        targetPath: '/b/tiem-banh',
        utmCampaign: 'safe-utm',
        placement: 'packaging_card',
        fragment: 'bad\r\nheader',
      }),
    ).toBeNull();
    expect(
      buildSafeCampaignQrRedirect({
        targetKind: 'landing_page',
        targetPath: '/p/valid',
        utmCampaign: 'safe-utm',
        placement: 'counter_standee',
        fragment: 'inquiry',
      }),
    ).toBeNull();
  });
});

suite('campaign QR studio public edge & DB security invariants (#12630)', () => {
  const dbName = `ludy_test_cqr_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1', sessionId: randomUUID() });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function makeOrg(tag: string) {
    const owner = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${tag}-${randomUUID().slice(0, 8)}@cqr-inv.test`,
      name: null,
    });
    const viewer = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `viewer-${tag}-${randomUUID().slice(0, 8)}@cqr-inv.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${tag}`);
    await withAdmin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
        orgId,
        viewer,
      ]);
    });
    return { orgId, owner, viewer };
  }

  function makeApp(opts?: { campaignQrLimit?: RateLimiter; runtime?: Runtime }) {
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'ludy-auth',
      AUTH_UPSTREAM_URL: 'http://127.0.0.1:9',
      TRUSTED_PROXY_HOPS: '0',
    });
    return createHttpApp({
      config,
      runtime: opts?.runtime ?? rt,
      store: noBlobs,
      authenticate: async () => {
        throw new DomainError('UNAUTHENTICATED', 401, 'Unauthenticated');
      },
      pool: appPool,
      aiEnabled: false,
      ...(opts?.campaignQrLimit ? { campaignQrLimit: opts.campaignQrLimit } : {}),
    });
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
    const loginUrl = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds!.roleName(role);
      u.password = pw;
      return u.toString();
    };
    appPool = createDbPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 2 }, dbIds);
    appDb = createDb(appPool);
    const registry = {
      commands: [...kernelCommands, ...socialCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries, ...crmQueries],
    };
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS })
      .register(registry)
      .register({ commands: [orgPurgeCommand({ store: noBlobs })] });
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pins SECURITY DEFINER, search_path, ludy_app-only EXECUTE, and ludy_tenant read-only scan counters', async () => {
    const sig = 'ludy_social.campaign_qr_resolve(text,boolean,boolean)';
    await withAdmin(async (c) => {
      const { rows } = await c.query<{ prosecdef: boolean; proconfig: string[] | null; public_exec: boolean }>(
        `SELECT prosecdef,
                proconfig,
                pg_catalog.has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS public_exec
         FROM pg_catalog.pg_proc
         WHERE oid = $1::regprocedure`,
        [sig],
      );
      expect(rows[0]?.prosecdef).toBe(true);
      expect(rows[0]?.proconfig).toContain('search_path=pg_catalog, pg_temp');
      expect(rows[0]?.public_exec).toBe(false);

      const exec = await auditRoleFunctionExecute(c, dbIds, sig, ['ludy_app']);
      expect(exec.rows.length).toBeGreaterThan(0);
      expect(exec.rows.every((r) => r.ok === r.expected)).toBe(true);

      const tenantRole = dbIds!.roleName('ludy_tenant');
      const privs = await c.query<{ sel: boolean; ins: boolean; upd: boolean; del: boolean }>(
        `SELECT pg_catalog.has_table_privilege($1, 'ludy_social.campaign_qr_scan_daily', 'SELECT') AS sel,
                pg_catalog.has_table_privilege($1, 'ludy_social.campaign_qr_scan_daily', 'INSERT') AS ins,
                pg_catalog.has_table_privilege($1, 'ludy_social.campaign_qr_scan_daily', 'UPDATE') AS upd,
                pg_catalog.has_table_privilege($1, 'ludy_social.campaign_qr_scan_daily', 'DELETE') AS del`,
        [tenantRole],
      );
      expect(privs.rows[0]).toEqual({ sel: true, ins: false, upd: false, del: false });

      // Regression guard: restated ludy_social.public_page_org preserves every SocialPublicPageKind including web_chat (#12307).
      for (const kind of ['review_link', 'report_link', 'short_link', 'bio', 'landing_page', 'web_chat', 'calendar_feed', 'campaign_qr']) {
        const res = await c.query<{ org_id: string | null }>(
          `SELECT ludy_social.public_page_org($1, 'invalid-key') AS org_id`,
          [kind],
        );
        expect(res.rows[0]?.org_id, `public_page_org(${kind}) should return null, not 22023`).toBeNull();
      }
    });
  });

  it('enforces cross-org RLS, viewer RBAC, security headers, bot non-counting, archive/app-off 404, rate limit, and org_purge', async () => {
    const orgA = await makeOrg('qr-a');
    const orgB = await makeOrg('qr-b');
    const slug = `qr-inv-lp-${randomUUID().slice(0, 8)}`;

    const lp = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug,
        title: 'Chiến dịch QR bảo mật',
        headline: 'Ưu đãi tại quầy',
        benefits: ['Quét nhanh'],
        ctaLabel: 'Đăng ký',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute(
      'social.landing_page.publish',
      { id: lp.id, publish: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    // Viewer RBAC refusal on create
    await expect(
      rt.execute(
        'social.campaign_qr.create',
        {
          name: 'Viewer QR',
          placement: 'counter_standee',
          targetKind: 'landing_page',
          targetSlug: slug,
        },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Owner creates active QR
    const { item: qr } = await rt.execute<{ item: CampaignQrSummary }>(
      'social.campaign_qr.create',
      {
        name: 'Standee Quầy A',
        placement: 'counter_standee',
        targetKind: 'landing_page',
        targetSlug: slug,
        utmCampaign: 'standee_a',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(qr.status).toBe('active');
    expect(qr.publicPath).toBe(`/q/${qr.code}`);

    // Viewer RBAC refusal on update & archive
    await expect(
      rt.execute('social.campaign_qr.update', { id: qr.id, name: 'Hijack' }, { actor: asUser(orgA.viewer), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      rt.execute('social.campaign_qr.archive', { id: qr.id, archived: true }, { actor: asUser(orgA.viewer), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-org isolation: orgB cannot read, update, or archive orgA's QR
    await expect(
      rt.query('social.campaign_qr.get', { id: qr.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_QR_NOT_FOUND', status: 404 });
    await expect(
      rt.execute('social.campaign_qr.archive', { id: qr.id, archived: true }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_QR_NOT_FOUND', status: 404 });

    const app = makeApp();

    // Active QR redirects 302 with Referrer-Policy: no-referrer, Cache-Control: no-store, X-Content-Type-Options: nosniff
    const hit1 = await app.request(`/q/${qr.code}`, {
      headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' },
    });
    expect(hit1.status).toBe(302);
    expect(hit1.headers.get('location')).toBe(
      `/p/${slug}?utm_source=qr&utm_medium=offline&utm_campaign=standee_a&utm_content=counter_standee`,
    );
    expect(hit1.headers.get('cache-control')).toBe('no-store');
    expect(hit1.headers.get('referrer-policy')).toBe('no-referrer');
    expect(hit1.headers.get('x-content-type-options')).toBe('nosniff');

    // Bot UA redirects 302 but does NOT increment daily scans
    const botHit = await app.request(`/q/${qr.code}`, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' },
    });
    expect(botHit.status).toBe(302);

    const { item: detailAfterHits } = await rt.query<{ item: CampaignQrDetail }>(
      'social.campaign_qr.get',
      { id: qr.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(detailAfterHits.totalScans).toBe(1);

    // Unknown and malformed codes return uniform opaque 404
    const missing = await app.request('/q/NotARealCode99');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('no-store');
    const badCode = await app.request('/q/bad_code!!');
    expect(badCode.status).toBe(404);

    // Archive immediately stops redirect (opaque 404)
    await rt.execute('social.campaign_qr.archive', { id: qr.id, archived: true }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    const archivedRes = await app.request(`/q/${qr.code}`, {
      headers: { 'user-agent': 'Mozilla/5.0' },
    });
    expect(archivedRes.status).toBe(404);
    expect(archivedRes.headers.get('cache-control')).toBe('no-store');

    // Restore re-enables redirect
    await rt.execute('social.campaign_qr.archive', { id: qr.id, archived: false }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    const restoredRes = await app.request(`/q/${qr.code}`, {
      headers: { 'user-agent': 'Mozilla/5.0' },
    });
    expect(restoredRes.status).toBe(302);

    // Social app turned off -> opaque 404
    await rt.execute(
      'kernel.org.set_app',
      { module: 'social', enabled: false },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const appOffRes = await app.request(`/q/${qr.code}`, { headers: { 'user-agent': 'Mozilla/5.0' } });
    expect(appOffRes.status).toBe(404);
    await rt.execute(
      'kernel.org.set_app',
      { module: 'social', enabled: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Rate limit enforcement (429 + Retry-After)
    const tightApp = makeApp({ campaignQrLimit: new RateLimiter({ perMinute: 1 }) });
    expect((await tightApp.request(`/q/${qr.code}`, { headers: { 'user-agent': 'Mozilla/5.0' } })).status).toBe(302);
    const limited = await tightApp.request(`/q/${qr.code}`, { headers: { 'user-agent': 'Mozilla/5.0' } });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();

    // org_purge removes both campaign_qr and campaign_qr_scan_daily rows cleanly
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
    const purged = await purgeOrg(workerRt, 30, { ref: orgA.orgId, reason: 'campaign qr invariant purge check' });
    expect(purged).toMatchObject({ kind: 'purged', orgId: orgA.orgId });
    await withAdmin(async (c) => {
      const leftQr = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_social.campaign_qr WHERE org_id = $1`,
        [orgA.orgId],
      );
      const leftScans = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_social.campaign_qr_scan_daily WHERE org_id = $1`,
        [orgA.orgId],
      );
      expect(Number(leftQr.rows[0]?.n ?? 0)).toBe(0);
      expect(Number(leftScans.rows[0]?.n ?? 0)).toBe(0);
    });
  });
});
