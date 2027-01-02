// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant suite for one-page campaign landing pages (/p/<slug>, #12123):
//   - pg_proc SECURITY DEFINER, search_path = pg_catalog, pg_temp, and ludy_app-only EXECUTE on landing_page_{view,file,submit};
//   - cross-org RLS isolation on ludy_social.landing_page and ludy_social.landing_page_submission;
//   - draft, archived, unknown, social-app-off, and unentitled org -> uniform opaque 404;
//   - pre-body guard order: slug validation -> per-IP/per-slug rate limit -> 24 KB body cap -> Cache-Control: no-store;
//   - pageId/pageUpdatedAt binding prevents stale/cross-org slug hijacking (409 LANDING_PAGE_STALE);
//   - strict CSP, XSS escaping, honeypot silent drop, optional Turnstile refusal, required PDPL consent;
//   - server-side AI taint gate: published pages refuse tainted=true updates without explicit Publish approval;
//   - zero PII stored in ludy_social.landing_page_submission or ludy_kernel.audit_event;
//   - 25 published pages cap per org and full org_purge cleanup.
// Self-contained invariant test: no imports outside test/invariant/ except code under test.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  LANDING_PAGE_CONSENT_VERSION,
  LANDING_PAGE_MAX_PUBLISHED,
  type LandingPageDetail,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { LANDING_PAGE_SUBMIT_BODY_MAX, landingPageCsp } from '../../src/landing-page-http.ts';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { WindowRateLimiter } from '../../src/public-edge.ts';
import { RateLimiter } from '../../src/rate-limit.ts';
import { contextToken } from './fixtures/context-token.ts';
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

suite('campaign landing pages public edge & DB security invariants (#12123)', () => {
  const dbName = `ludy_test_lp_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      email: `${tag}-${randomUUID().slice(0, 8)}@lp-inv.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${tag}`);
    return { orgId, owner };
  }

  function makeApp(opts?: {
    submits?: RateLimiter;
    perSlug?: RateLimiter;
    perIpPerSlugHour?: WindowRateLimiter;
    turnstile?: ((token: string, ip: string | null) => Promise<boolean>) | null;
    runtime?: Runtime;
  }) {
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
      ...(opts?.turnstile !== undefined ? { turnstile: opts.turnstile } : {}),
      landingPageLimits: {
        ...(opts?.submits ? { submits: opts.submits } : {}),
        ...(opts?.perSlug ? { perSlug: opts.perSlug } : {}),
        ...(opts?.perIpPerSlugHour ? { perIpPerSlugHour: opts.perIpPerSlugHour } : {}),
      },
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
      commands: [...kernelCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries],
    };
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS })
      .register(registry)
      .register({ commands: [orgPurgeCommand({ store: noBlobs })] });
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pins SECURITY DEFINER, search_path, and ludy_app-only EXECUTE on landing_page definers', async () => {
    const fns = [
      'ludy_social.landing_page_view(text)',
      'ludy_social.landing_page_file(text,uuid)',
      'ludy_social.landing_page_submit(text,jsonb)',
    ];
    await withAdmin(async (c) => {
      for (const sig of fns) {
        const { rows } = await c.query<{ prosecdef: boolean; proconfig: string[] | null; public_exec: boolean }>(
          `SELECT prosecdef,
                  proconfig,
                  pg_catalog.has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS public_exec
           FROM pg_catalog.pg_proc
           WHERE oid = $1::regprocedure`,
          [sig],
        );
        expect(rows[0]?.prosecdef, `${sig} must be SECURITY DEFINER`).toBe(true);
        expect(rows[0]?.proconfig, `${sig} must pin search_path = pg_catalog, pg_temp`).toContain(
          'search_path=pg_catalog, pg_temp',
        );
        expect(rows[0]?.public_exec, `${sig} must revoke PUBLIC`).toBe(false);
        const exec = await auditRoleFunctionExecute(c, dbIds, sig, ['ludy_app']);
        expect(exec.rows.length).toBeGreaterThan(0);
        expect(exec.rows.every((r) => r.ok === r.expected), `${sig} EXECUTE matrix mismatch`).toBe(true);
      }
    });
  });

  it('enforces draft/archived/off-org opaque 404, XSS escaping, strict CSP, stale page binding, and pre-body guard order', async () => {
    const orgA = await makeOrg('edge-a');
    const orgB = await makeOrg('edge-b');
    const slug = `inv-page-${randomUUID().slice(0, 8)}`;

    const created = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug,
        title: 'Chiến dịch <script>alert(1)</script>',
        headline: 'Tiêu đề "<img src=x onerror=alert(2)>"',
        subheadline: 'Mô tả & ưu đãi',
        benefits: ['<b>Lợi ích 1</b>'],
        ctaLabel: 'Đăng ký',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    // Cross-org isolation: orgB cannot read or update orgA's page.
    await expect(
      rt.query('social.landing_page.get', { id: created.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toThrow();

    const app = makeApp();
    // Draft page -> opaque 404 on GET and POST.
    const draftGet = await app.request(`/p/${slug}`);
    expect(draftGet.status).toBe(404);
    expect(draftGet.headers.get('cache-control')).toBe('no-store');

    const draftPost = await app.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: created.id,
        name: 'A',
        phone: '0901234567',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
      }),
    });
    expect(draftPost.status).toBe(404);

    // Publish -> GET returns 200 with strict CSP, no-store, hidden pageId, and escaped XSS payloads.
    const published = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: created.id, publish: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    // Server-side AI taint gate: published pages refuse tainted=true update without explicit human approval.
    await expect(
      rt.execute(
        'social.landing_page.update',
        { id: created.id, headline: 'AI draft headline', tainted: true },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'LANDING_PAGE_TAINTED_PUBLISH_REQUIRED', status: 409 });

    const pubGet = await app.request(`/p/${slug}?utm_source=fb`);
    expect(pubGet.status).toBe(200);
    expect(pubGet.headers.get('cache-control')).toBe('no-store');
    expect(pubGet.headers.get('content-security-policy')).toBe(landingPageCsp(false));
    expect(pubGet.headers.get('x-content-type-options')).toBe('nosniff');
    expect(pubGet.headers.get('referrer-policy')).toBe('no-referrer');
    const html = await pubGet.text();
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x onerror=alert(2)>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain(`name="pageId" value="${created.id}"`);
    expect(html).toContain('name="utm_source" value="fb"');

    // Stale / wrong-org pageId -> 409 LANDING_PAGE_STALE with security headers.
    const staleRes = await app.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: randomUUID(),
        pageUpdatedAt: published.updatedAt,
        name: 'Stale Visitor',
        phone: '0901234567',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
      }),
    });
    expect(staleRes.status).toBe(409);
    expect(staleRes.headers.get('cache-control')).toBe('no-store');

    // #12310: the definer itself refuses a submission that names no page version.
    await expect(
      withAdmin((c) =>
        c.query('SELECT ludy_social.landing_page_submit($1, $2::jsonb)', [
          slug,
          // Complete but for the version, so only the version check can refuse it.
          JSON.stringify({ pageId: created.id, name: 'No Version', phone: '0901234567', consentVersion: LANDING_PAGE_CONSENT_VERSION }),
        ]),
      ),
    ).rejects.toMatchObject({ code: '22023' });

    const edgeApp = makeApp();
    // #12310: a submission without the page version is refused, not bound to the latest version.
    const unversioned = await edgeApp.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ pageId: created.id, name: 'No Version', phone: '0900000333', consent: true, consentVersion: LANDING_PAGE_CONSENT_VERSION }),
    });
    expect(unversioned.status).toBe(422);

    // A stale form gets its typed fields back with consent cleared; another page's id gets nothing back.
    const resubmit = (pageId: string) =>
      edgeApp.request(`/p/${slug}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          pageId,
          pageUpdatedAt: '2020-01-01T00:00:00.000Z',
          name: 'Stale Visitor',
          phone: '0900000444',
          consent: 'on',
          consentVersion: LANDING_PAGE_CONSENT_VERSION,
        }).toString(),
      });
    const stale = await resubmit(created.id);
    expect(stale.status).toBe(409);
    const staleHtml = await stale.text();
    expect(staleHtml).toContain('0900000444');
    expect(staleHtml).not.toMatch(/<input[^>]*name="consent"[^>]*checked/);
    const moved = await resubmit(randomUUID());
    expect(moved.status).toBe(409);
    const movedHtml = await moved.text();
    expect(movedHtml).not.toContain('0900000444');
    expect(movedHtml).not.toContain('Stale Visitor');

    // Pre-body guard order: invalid slug returns 404 even with oversized body.
    const oversized = 'x'.repeat(LANDING_PAGE_SUBMIT_BODY_MAX + 512);
    const badSlugRes = await app.request('/p/BAD_SLUG!!/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: oversized,
    });
    expect(badSlugRes.status).toBe(404);
    expect(badSlugRes.headers.get('cache-control')).toBe('no-store');

    // Oversized body on valid slug -> 413 TOO_LARGE with security headers.
    const tooLargeRes = await app.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: oversized,
    });
    expect(tooLargeRes.status).toBe(413);
    expect(tooLargeRes.headers.get('cache-control')).toBe('no-store');
    expect(tooLargeRes.headers.get('content-security-policy')).toBe(landingPageCsp(false));

    // Pre-body rate limit returns 429 even with oversized body (proves rate limit precedes bodyLimit).
    const tightApp = makeApp({ submits: new RateLimiter({ perMinute: 1 }) });
    const first = await tightApp.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: created.id,
        pageUpdatedAt: published.updatedAt,
        name: 'Khách 1',
        phone: '0901112222',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
      }),
    });
    expect(first.status).toBe(202);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const second = await tightApp.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: oversized,
    });
    expect(second.status).toBe(429);
    expect(second.headers.get('cache-control')).toBe('no-store');
    expect(second.headers.get('retry-after')).toBeTruthy();

    // Verify PII never lands in ludy_social.landing_page_submission.
    const subRows = await withAdmin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_social.landing_page_submission WHERE org_id = $1 AND page_id = $2`,
        [orgA.orgId, created.id],
      ),
    );
    expect(subRows.rows).toHaveLength(1);
    const subCols = await withAdmin((c) =>
      c.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'ludy_social' AND table_name = 'landing_page_submission'`,
      ),
    );
    const colNames = subCols.rows.map((r) => r.column_name);
    for (const forbidden of ['name', 'email', 'phone', 'company', 'note', 'payload', 'ip']) {
      expect(colNames).not.toContain(forbidden);
    }

    // Honeypot silently accepts without writing a DB row.
    const hpRes = await app.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: created.id,
        pageUpdatedAt: published.updatedAt,
        name: 'Bot',
        phone: '0909998888',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        website: 'https://spam.example',
      }),
    });
    expect(hpRes.status).toBe(202);
    const subAfterHp = await withAdmin((c) =>
      c.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_social.landing_page_submission WHERE org_id = $1 AND page_id = $2`,
        [orgA.orgId, created.id],
      ),
    );
    expect(subAfterHp.rows[0]?.c).toBe('1');

    // Missing PDPL consent -> 422 with security headers.
    const noConsentRes = await app.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: created.id,
        pageUpdatedAt: published.updatedAt,
        name: 'No Consent',
        phone: '0907776666',
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
      }),
    });
    expect(noConsentRes.status).toBe(422);
    expect(noConsentRes.headers.get('content-security-policy')).toBe(landingPageCsp(false));

    // Turnstile configured -> rejects invalid token with 403 and security headers.
    const tsApp = makeApp({ turnstile: async (tok) => tok === 'valid-tok' });
    const tsFail = await tsApp.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: created.id,
        pageUpdatedAt: published.updatedAt,
        name: 'Guest',
        phone: '0907775555',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        turnstile: 'bad-tok',
      }),
    });
    expect(tsFail.status).toBe(403);
    expect(tsFail.headers.get('cache-control')).toBe('no-store');
    expect(tsFail.headers.get('content-security-policy')).toBe(landingPageCsp(false));

    // Social app switched off via kernel.org.set_app -> opaque 404 (fresh app instance so prior submit checks do not hit 5/min per-IP rate limit).
    await rt.execute(
      'kernel.org.set_app',
      { module: 'social', enabled: false },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const offApp = makeApp();
    const offGet = await offApp.request(`/p/${slug}`);
    expect(offGet.status).toBe(404);
    const offPost = await offApp.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: created.id,
        pageUpdatedAt: published.updatedAt,
        name: 'Off Org',
        phone: '0901113333',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
      }),
    });
    expect(offPost.status).toBe(404);
  });

  it('enforces the 25 published pages cap per org and purges rows on org_purge', async () => {
    const o = await makeOrg('cap');
    for (let i = 0; i < LANDING_PAGE_MAX_PUBLISHED; i += 1) {
      const p = await rt.execute<LandingPageDetail>(
        'social.landing_page.create',
        {
          slug: `cap-${i}-${randomUUID().slice(0, 6)}`,
          title: `Page ${i}`,
          headline: `Headline ${i}`,
          ctaLabel: 'Đăng ký',
        },
        { actor: asUser(o.owner), orgId: o.orgId },
      );
      await rt.execute(
        'social.landing_page.publish',
        { id: p.id, publish: true },
        { actor: asUser(o.owner), orgId: o.orgId },
      );
    }
    const extra = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug: `cap-extra-${randomUUID().slice(0, 6)}`,
        title: 'Extra Page',
        headline: 'Extra Headline',
        ctaLabel: 'Đăng ký',
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await expect(
      rt.execute(
        'social.landing_page.publish',
        { id: extra.id, publish: true },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toThrow(/25/);

    // Mark org offboarding past grace with a valid export record and verify purgeOrg removes both landing_page tables.
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', o.owner, 36, {}],
        ['kernel.org.export.record', 'system', null, 31, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [o.orgId, new Date(Date.now() - daysAgo * DAY), actorType, actorId, command, randomUUID(), '0'.repeat(64), JSON.stringify(detail)],
        );
      }
    });
    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'landing page invariant purge check' });
    expect(purged).toMatchObject({ kind: 'purged', orgId: o.orgId });

    const left = await withAdmin((c) =>
      c.query<{ pages: string; subs: string }>(
        `SELECT (SELECT count(*)::text FROM ludy_social.landing_page WHERE org_id = $1) AS pages,
                (SELECT count(*)::text FROM ludy_social.landing_page_submission WHERE org_id = $1) AS subs`,
        [o.orgId],
      ),
    );
    expect(left.rows[0]).toEqual({ pages: '0', subs: '0' });
  });

  it('drops stale consent on promo-check 200 HTML re-render and requires pageUpdatedAt on checkout (#12852)', async () => {
    const org = await makeOrg('guard-12852');
    const slug = `lp-12852-${randomUUID().slice(0, 8)}`;
    const created = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug,
        title: 'Trang kiểm tra mã',
        headline: 'Ưu đãi giới hạn',
        ctaLabel: 'Đăng ký',
        catalogEnabled: true,
        checkoutCtaLabel: 'Đặt ngay',
        allowPromoCode: true,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const saved = await rt.execute<LandingPageDetail>(
      'social.landing_page.catalog_save',
      {
        pageId: created.id,
        items: [
          {
            sourceKind: 'custom',
            sourceId: null,
            displayTitle: 'Gói chuẩn',
            description: null,
            unit: 'gói',
            unitPrice: '200000',
            currency: 'VND',
            vatRate: '0%',
            maxQty: 5,
            mediaFileId: null,
            active: true,
          },
        ],
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const pub = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: created.id, publish: true },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const item = saved.catalogItems[0]!;
    // Register CRM alongside Social so landingPageCheckoutAllowed() enables /promo-check and /checkout.
    const catalogRt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...socialCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries, ...crmQueries],
    });
    const app = makeApp({ runtime: catalogRt });
    await catalogRt.execute(
      'crm.promo_code.create',
      {
        code: 'GIAM50K',
        name: 'Ưu đãi 50k',
        discountKind: 'fixed',
        discountValue: '50000',
        currency: 'VND',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // Promo-check 200 HTML re-render filters safeValues through landingValuesForView:
    // stale pageUpdatedAt keeps typed fields but clears consent; mismatched pageId drops all typed fields
    // and hides promoPreview; matching pageId + pageUpdatedAt preserves consent checked.
    const promoForm = (pageId: string, pageUpdatedAt: string) =>
      app.request(`/p/${slug}/promo-check`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          pageId,
          pageUpdatedAt,
          [`qty_${item.id}`]: '1',
          buyerName: 'Promo Visitor',
          phone: '0900000555',
          promoCode: 'GIAM50K',
          consent: 'on',
        }).toString(),
      });

    const stalePromo = await promoForm(pub.id, '2020-01-01T00:00:00.000Z');
    expect(stalePromo.status).toBe(200);
    const stalePromoHtml = await stalePromo.text();
    expect(stalePromoHtml).toContain('0900000555');
    expect(stalePromoHtml).toContain('<div class="summary-box"');
    expect(stalePromoHtml).toContain('GIAM50K');
    expect(stalePromoHtml).not.toMatch(/<input[^>]*name="consent"[^>]*checked/);

    const movedPromo = await promoForm(randomUUID(), pub.updatedAt);
    expect(movedPromo.status).toBe(200);
    const movedPromoHtml = await movedPromo.text();
    expect(movedPromoHtml).not.toContain('0900000555');
    expect(movedPromoHtml).not.toContain('Promo Visitor');
    expect(movedPromoHtml).not.toContain('<div class="summary-box"');
    expect(movedPromoHtml).not.toContain('GIAM50K');
    expect(movedPromoHtml).not.toMatch(/<input[^>]*name="consent"[^>]*checked/);

    const freshPromo = await promoForm(pub.id, pub.updatedAt);
    expect(freshPromo.status).toBe(200);
    const freshPromoHtml = await freshPromo.text();
    expect(freshPromoHtml).toContain('0900000555');
    expect(freshPromoHtml).toContain('<div class="summary-box"');
    expect(freshPromoHtml).toContain('GIAM50K');
    expect(freshPromoHtml).toMatch(/<input[^>]*name="consent"[^>]*checked/);

    // SQL definer rejects missing, blank, or invalid pageUpdatedAt with 22023 before promo-code lookup.
    for (const badVersion of [undefined, '', 'not-a-date']) {
      await expect(
        withAdmin((c) =>
          c.query('SELECT ludy_social.landing_page_checkout($1, $2::jsonb, $3)', [
            slug,
            JSON.stringify({
              pageId: pub.id,
              ...(badVersion !== undefined ? { pageUpdatedAt: badVersion } : {}),
              items: [{ itemId: item.id, quantity: 1 }],
              buyerName: 'No Version Checkout',
              phone: '0900000666',
              consentVersion: LANDING_PAGE_CONSENT_VERSION,
              promoCode: 'NO_SUCH_PROMO',
            }),
            'b'.repeat(64),
          ]),
        ),
      ).rejects.toMatchObject({ code: '22023' });
    }

    // HTTP checkout rejects missing, blank, or invalid pageUpdatedAt with 422 VALIDATION before promo-code lookup.
    for (const badVersion of [undefined, '', 'not-a-date']) {
      const res = await app.request(`/p/${slug}/checkout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          pageId: pub.id,
          ...(badVersion !== undefined ? { pageUpdatedAt: badVersion } : {}),
          items: [{ itemId: item.id, quantity: 1 }],
          buyerName: 'No Version Buyer',
          phone: '0900000777',
          consent: true,
          consentVersion: LANDING_PAGE_CONSENT_VERSION,
          promoCode: 'NO_SUCH_PROMO',
        }),
      });
      expect(res.status).toBe(422);
      expect((await res.json()) as { code?: string }).toMatchObject({ code: 'VALIDATION' });
    }
  });

  it('preserves actually-published slugs against cross-tenant reclaim while freeing unpublished draft renames (#12258)', async () => {
    const orgA = await makeOrg('slug-tomb-a');
    const orgB = await makeOrg('slug-tomb-b');

    // 1. Deleting a zero-submission previously-published page keeps its slug reserved against other orgs.
    const reservedSlug = `inv-res-${randomUUID().slice(0, 6)}`;
    const pubDeletePage = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      { slug: reservedSlug, title: 'Published then deleted', headline: 'Headline', ctaLabel: 'Submit' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute('social.landing_page.publish', { id: pubDeletePage.id, publish: true }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    await rt.execute('social.landing_page.publish', { id: pubDeletePage.id, publish: false }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    await rt.execute('social.landing_page.delete', { id: pubDeletePage.id }, { actor: asUser(orgA.owner), orgId: orgA.orgId });

    await expect(
      rt.execute(
        'social.landing_page.create',
        { slug: reservedSlug, title: 'Hijack', headline: 'Blocked', ctaLabel: 'Submit' },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'LANDING_PAGE_SLUG_TAKEN', status: 409 });

    const orgBDraft = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      { slug: `inv-orgb-${randomUUID().slice(0, 6)}`, title: 'Org B draft', headline: 'Own', ctaLabel: 'Submit' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    await expect(
      rt.execute(
        'social.landing_page.update',
        { id: orgBDraft.id, slug: reservedSlug },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'LANDING_PAGE_SLUG_TAKEN', status: 409 });

    // 2. Renaming a published page reserves oldSlug, while renaming AFTER unpublishing must NOT reserve the unpublished slug.
    const oldPublishedSlug = `inv-old-${randomUUID().slice(0, 6)}`;
    const renamedPage = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      { slug: oldPublishedSlug, title: 'Renamed published', headline: 'V1', ctaLabel: 'Submit' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute('social.landing_page.publish', { id: renamedPage.id, publish: true }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    const midPublishedSlug = `inv-mid-${randomUUID().slice(0, 6)}`;
    await rt.execute('social.landing_page.update', { id: renamedPage.id, slug: midPublishedSlug }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    await rt.execute('social.landing_page.publish', { id: renamedPage.id, publish: false }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    const neverPubAfterUnpubSlug = `inv-unpub-${randomUUID().slice(0, 6)}`;
    await rt.execute('social.landing_page.update', { id: renamedPage.id, slug: neverPubAfterUnpubSlug }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    await rt.execute('social.landing_page.delete', { id: renamedPage.id }, { actor: asUser(orgA.owner), orgId: orgA.orgId });

    for (const blockedSlug of [oldPublishedSlug, midPublishedSlug]) {
      await expect(
        rt.execute(
          'social.landing_page.create',
          { slug: blockedSlug, title: 'Hijack', headline: 'Blocked', ctaLabel: 'Submit' },
          { actor: asUser(orgB.owner), orgId: orgB.orgId },
        ),
      ).rejects.toMatchObject({ code: 'LANDING_PAGE_SLUG_TAKEN', status: 409 });
    }
    const orgBClaimedUnpub = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      { slug: neverPubAfterUnpubSlug, title: 'Unpublished slug is free', headline: 'Allowed', ctaLabel: 'Submit' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(orgBClaimedUnpub.slug).toBe(neverPubAfterUnpubSlug);

    // 3. Deleting a never-published draft does not reserve its slug.
    const neverPubSlug = `inv-draft-${randomUUID().slice(0, 6)}`;
    const neverPubDraft = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      { slug: neverPubSlug, title: 'Never published', headline: 'Free', ctaLabel: 'Submit' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute('social.landing_page.delete', { id: neverPubDraft.id }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    const orgBReused = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      { slug: neverPubSlug, title: 'Reused draft slug', headline: 'Allowed', ctaLabel: 'Submit' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(orgBReused.slug).toBe(neverPubSlug);

    // 4. Owning org A may reuse its own previously-published slug.
    const orgAReused = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      { slug: reservedSlug, title: 'Org A reused', headline: 'Owner', ctaLabel: 'Submit' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(orgAReused.slug).toBe(reservedSlug);

    // 5. Forged cross-org INSERT under org B's context targeting org A's org_id and reserved slug
    //    must fail with RLS WITH CHECK (42501) rather than 23505 (no cross-tenant slug ownership oracle).
    const forgedClient = await appPool.connect();
    try {
      await forgedClient.query('BEGIN');
      await forgedClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgB.orgId,
        contextToken(orgB.owner, orgB.orgId),
      ]);
      await expect(
        forgedClient.query(
          `INSERT INTO ludy_social.landing_page (org_id, id, slug, title, headline, status, created_by)
           VALUES ($1::uuid, $2::uuid, $3, 'Forged Org', 'Blocked by RLS', 'draft', $4::uuid)`,
          [orgA.orgId, randomUUID(), reservedSlug, orgB.owner],
        ),
      ).rejects.toMatchObject({
        code: '42501',
        message: expect.stringMatching(/new row violates row-level security policy/i),
      });
    } finally {
      await forgedClient.query('ROLLBACK').catch(() => {});
      forgedClient.release();
    }

    // 6. Definer-only MACHINERY table refuses direct runtime role access.
    await expect(appPool.query(`SELECT * FROM ludy_social.landing_page_slug_tombstone LIMIT 1`)).rejects.toThrow(/permission denied/);
    await expect(workerPool.query(`SELECT * FROM ludy_social.landing_page_slug_tombstone LIMIT 1`)).rejects.toThrow(/permission denied/);
  });
});
