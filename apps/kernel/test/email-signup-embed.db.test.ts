// SPDX-License-Identifier: AGPL-3.0-only
// Integration & security tests on PostgreSQL 17 for embeddable website signup forms (#8946):
// - Default hosted /-/f/:form keeps frame-ancestors 'none'
// - ?embed=1 refuses with 403 + frame-ancestors 'none' when embed_enabled = false or origins empty
// - ?embed=1 emits exact validated frame-ancestors <origins>, removes X-Frame-Options, renders customization & optional fields
// - Rejects wildcard/non-HTTPS origins & javascript:/http: redirect_url at both command and DB constraint/trigger levels
// - Persists optional phone & company onto party / contact_point under org_id RLS without overwriting existing values
// - Preserves Decree 91 consent_text_version, formVersion binding, double opt-in confirm redirect_url, and single opt-in redirect_url
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EmailSignupForm, EmailTopic } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, generateVaultKey, parseVaultKey, type BlobStore } from '@ludy/kernel-runtime';
import type { MailProvider, OutboundMail } from '@ludy/mail';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { computeSignupFormVersion, emailSignupFormView } from '../src/email-signup.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface Owner {
  userId: string;
  orgId: string;
}

suite('email embeddable website signup forms (#8946)', () => {
  const dbName = `ludy_test_embed_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let api: Runtime;
  let a: Owner;
  let b: Owner;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  const admin = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return (await client.query<T>(text, params)).rows;
    } finally {
      await client.end();
    }
  };

  async function newOwner(label: string): Promise<Owner> {
    const tag = `${label}-${randomUUID().slice(0, 8)}`;
    const userId = await upsertIdentity(createDb(pool), { issuer: 'test', subject: tag, email: `${tag}@example.com`, name: null });
    const org = await createOrg(api, asUser(userId), `Công ty ${label}`, randomUUID());
    return { userId, orgId: org.orgId };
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
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    const registered = {
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
    };
    api = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register(registered);
    a = await newOwner('embed-a');
    b = await newOwner('embed-b');
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces origin-locked CSP, rejects unsafe origins/redirects at command and DB layers, and persists phone/company under org RLS', async () => {
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Bản tin Website', preferenceText: 'Nhận hướng dẫn và tin mới từ website', isDefault: true },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );

    // 1. Command rejects wildcard/non-HTTPS origins and non-HTTPS/javascript redirect URLs.
    await expect(
      api.execute(
        'email.signup_form.create',
        {
          slug: 'bad-origin-wildcard',
          title: 'Bad',
          topicId: topic.id,
          consentText: 'Đồng ý nhận tin',
          embedEnabled: true,
          embedAllowedOrigins: ['https://*.shop.vn'],
        },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 422 });

    await expect(
      api.execute(
        'email.signup_form.create',
        {
          slug: 'bad-origin-http',
          title: 'Bad',
          topicId: topic.id,
          consentText: 'Đồng ý nhận tin',
          embedEnabled: true,
          embedAllowedOrigins: ['http://shop.vn'],
        },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 422 });

    await expect(
      api.execute(
        'email.signup_form.create',
        {
          slug: 'bad-redirect-js',
          title: 'Bad',
          topicId: topic.id,
          consentText: 'Đồng ý nhận tin',
          redirectUrl: 'javascript:alert(1)',
        },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 422 });

    // 2. Create form with embed disabled initially.
    const slug = `embed-${randomUUID().slice(0, 8)}`;
    const created = await api.execute<EmailSignupForm>(
      'email.signup_form.create',
      {
        slug,
        title: 'Đăng ký nhận tài liệu',
        description: 'Gửi mỗi tuần một lần',
        topicId: topic.id,
        consentText: 'Tôi đồng ý nhận email tiếp thị theo Nghị định 91.',
        doubleOptIn: true,
        embedEnabled: false,
        embedAllowedOrigins: [],
        buttonLabel: 'Nhận tài liệu ngay',
        accentPreset: 'emerald',
        collectPhone: true,
        collectCompany: true,
        redirectUrl: 'https://shop.vn/cam-on',
      },
      { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
    );
    expect(created.embedEnabled).toBe(false);
    expect(created.accentPreset).toBe('emerald');
    expect(created.buttonLabel).toBe('Nhận tài liệu ngay');
    expect(created.collectPhone).toBe(true);
    expect(created.collectCompany).toBe(true);
    expect(created.redirectUrl).toBe('https://shop.vn/cam-on');

    // 3. DB trigger & CHECK constraints also block direct SQL injection of bad origins/redirects.
    await expect(
      admin(`UPDATE ludy_email.signup_form SET embed_allowed_origins = ARRAY['https://*.evil.vn'] WHERE org_id = $1 AND id = $2`, [a.orgId, created.id]),
    ).rejects.toThrow(/INVALID_EMBED_ORIGIN/);
    await expect(
      admin(`UPDATE ludy_email.signup_form SET redirect_url = 'javascript:alert(1)' WHERE org_id = $1 AND id = $2`, [a.orgId, created.id]),
    ).rejects.toThrow(/signup_form_redirect_url_ck/);

    const sentMails: OutboundMail[] = [];
    const fakeMailer: MailProvider = {
      name: 'smtp',
      enabled: true,
      sendRetrySafety: 'idempotent',
      send: async (msg) => {
        sentMails.push(msg);
        return { status: 'accepted', providerMessageId: `smtp-embed-${sentMails.length}` };
      },
    };

    const webDist = mkdtempSync(join(tmpdir(), 'ludy-embed-signup-web-'));
    try {
      writeFileSync(join(webDist, 'index.html'), '<!doctype html><title>Ludy</title>');
      const cfg = loadConfig({
        DATABASE_URL: 'postgres://localhost/x',
        AUTH_JWT_SECRET: 'embed-unit-test-jwt-secret-0123456789abcdef',
        AUTH_ISSUER: 'ludy-auth',
        AUTH_SESSION_CHECK: 'jwt',
        PUBLIC_URL: 'https://api.ludy-test.example',
        PUBLIC_AUTH_URL: 'https://auth.ludy-test.example/auth/v1',
        EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
        EMAIL_UNSUBSCRIBE_KEY: randomBytes(32).toString('base64'),
        WEB_DIST: webDist,
      });
      const httpRt = new Runtime(createDb(pool), {
        manifests: TEST_MANIFESTS,
        sessions: createSessionStatusSource('off'),
        entitlements: async () => ['full'],
      }).register({
        commands: [...kernelCommands, ...emailCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
      });
      const memStore: BlobStore = {
        async put() {
          return 'content:noop';
        },
        async get() {
          throw new Error('empty');
        },
        async delete() {},
      };
      const app = createHttpApp({
        config: cfg,
        runtime: httpRt,
        store: memStore,
        authenticate: createAuthenticator(cfg, createDb(pool)),
        pool,
        aiEnabled: false,
        mailer: fakeMailer,
        broker: new CredentialVault([parseVaultKey(generateVaultKey())]),
      });

      // 4. Default hosted GET /-/f/:form keeps frame-ancestors 'none'.
      const hostedRes = await app.request(`http://api.ludy-test.example/-/f/${slug}`);
      expect(hostedRes.status).toBe(200);
      expect(hostedRes.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");

      // 5. ?embed=1 refused (403 + frame-ancestors 'none') when embed_enabled = false.
      const refusedDisabled = await app.request(`http://api.ludy-test.example/-/f/${slug}?embed=1`);
      expect(refusedDisabled.status).toBe(403);
      expect(refusedDisabled.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");

      // 6. Still refused when embed_enabled = true but embed_allowed_origins is empty.
      await api.execute(
        'email.signup_form.update',
        { id: created.id, embedEnabled: true, embedAllowedOrigins: [] },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );
      const refusedEmpty = await app.request(`http://api.ludy-test.example/-/f/${slug}?embed=1`);
      expect(refusedEmpty.status).toBe(403);
      expect(refusedEmpty.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");

      // 7. Enable with validated HTTPS origins: ?embed=1 emits exact frame-ancestors and removes X-Frame-Options.
      await api.execute(
        'email.signup_form.update',
        { id: created.id, embedEnabled: true, embedAllowedOrigins: ['https://Shop.VN', 'https://www.shop.vn'] },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );
      const embedRes = await app.request(`http://api.ludy-test.example/-/f/${slug}?embed=1`);
      expect(embedRes.status).toBe(200);
      const embedCsp = embedRes.headers.get('content-security-policy') ?? '';
      expect(embedCsp).toContain('frame-ancestors https://shop.vn https://www.shop.vn');
      expect(embedCsp).toMatch(/script-src 'nonce-[A-Za-z0-9_-]+'/);
      expect(embedRes.headers.get('x-frame-options')).toBeNull();
      expect(embedRes.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
      const embedHtml = await embedRes.text();
      expect(embedHtml).toContain('data-embed="1"');
      expect(embedHtml).toContain('Nhận tài liệu ngay');
      expect(embedHtml).toContain('name="phone"');
      expect(embedHtml).toContain('name="company"');
      expect(embedHtml).toContain('ludy-signup-resize');
      expect(embedHtml).toContain('Tôi đồng ý nhận email tiếp thị theo Nghị định 91.');

      // Default hosted route STILL keeps frame-ancestors 'none' even after embed is enabled!
      const hostedAfter = await app.request(`http://api.ludy-test.example/-/f/${slug}`);
      expect(hostedAfter.status).toBe(200);
      expect(hostedAfter.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");

      // 8. Form version verification still enforces identically on ?embed=1 POST.
      const staleRes = await app.request(`http://api.ludy-test.example/-/f/${slug}?embed=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'email=lead%40example.com&name=Lan&phone=0901234567&company=Cong+ty+Lan&formVersion=00000000000000000000000000000000',
      });
      expect(staleRes.status).toBe(409);

      const view = (await emailSignupFormView(api, slug))!;
      const validVersion = computeSignupFormVersion(view);
      const submitRes = await app.request(`http://api.ludy-test.example/-/f/${slug}?embed=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `email=lead%40example.com&name=Lan&phone=0901234567&company=Cong+ty+Lan&formVersion=${validVersion}`,
      });
      expect(submitRes.status).toBe(202);
      const submitHtml = await submitRes.text();
      // Pending double opt-in does NOT redirect prematurely.
      expect(submitHtml).not.toContain('window.top.location.assign');

      // Verify phone & company persisted under org A only (zero leakage to org B).
      const partiesA = await admin<{ id: string; kind: string; name: string; email: string | null; phone: string | null; company_id: string | null }>(
        `SELECT id, kind, name, email, phone, company_id FROM ludy_kernel.party WHERE org_id = $1 ORDER BY created_at ASC`,
        [a.orgId],
      );
      const companyParty = partiesA.find((p) => p.kind === 'organization' && p.name === 'Cong ty Lan');
      const personParty = partiesA.find((p) => p.kind === 'person' && p.email === 'lead@example.com');
      expect(companyParty).toBeTruthy();
      expect(personParty?.phone).toBe('0901234567');
      expect(personParty?.company_id).toBe(companyParty!.id);

      const phoneCpsA = await admin<{ kind: string; value_norm: string }>(
        `SELECT kind, value_norm FROM ludy_kernel.contact_point WHERE org_id = $1 AND party_id = $2 AND kind = 'phone'`,
        [a.orgId, personParty!.id],
      );
      expect(phoneCpsA).toEqual([{ kind: 'phone', value_norm: '0901234567' }]);

      const partiesB = await admin<{ id: string }>(`SELECT id FROM ludy_kernel.party WHERE org_id = $1`, [b.orgId]);
      expect(partiesB).toHaveLength(0);

      // 8b. Unconfirmed DOI submit for an existing party NEVER mutates that existing party or attaches phone contact_point.
      const doiExistingParty = await api.execute<{ partyId: string }>(
        'kernel.party.create',
        { kind: 'person', name: 'DOI Existing', email: 'doi-existing@example.com' },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );
      const doiExistingSubmit = await app.request(`http://api.ludy-test.example/-/f/${slug}?embed=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `email=doi-existing%40example.com&phone=0911111111&company=Stranger+Co&formVersion=${validVersion}`,
      });
      expect(doiExistingSubmit.status).toBe(202);
      const [checkedDoiExisting] = await admin<{ phone: string | null; company_id: string | null }>(
        `SELECT phone, company_id FROM ludy_kernel.party WHERE org_id = $1 AND id = $2`,
        [a.orgId, doiExistingParty.partyId],
      );
      expect(checkedDoiExisting?.phone).toBeNull();
      expect(checkedDoiExisting?.company_id).toBeNull();
      const doiExistingPhoneCps = await admin<{ id: string }>(
        `SELECT id FROM ludy_kernel.contact_point WHERE org_id = $1 AND party_id = $2 AND kind = 'phone'`,
        [a.orgId, doiExistingParty.partyId],
      );
      expect(doiExistingPhoneCps).toHaveLength(0);

      // 9. Confirm double opt-in -> renders confirmed page with safe redirect_url.
      expect(sentMails).toHaveLength(2);
      const tokMatch = /\/-\/f\/confirm\/([A-Za-z0-9_-]+)/.exec(sentMails[0]!.text);
      expect(tokMatch?.[1]).toBeTruthy();
      const confirmRes = await app.request(`http://api.ludy-test.example/-/f/confirm/${tokMatch![1]!}`, {
        method: 'POST',
      });
      expect(confirmRes.status).toBe(200);
      const confirmHtml = await confirmRes.text();
      expect(confirmHtml).toContain('https://shop.vn/cam-on');
      expect(confirmHtml).toContain('window.top.location.assign');

      // 10. Single opt-in embed submit does NOT overwrite existing party's phone (nor attach stranger phone contact_point), and redirects immediately on success.
      const existingParty = await api.execute<{ partyId: string }>(
        'kernel.party.create',
        { kind: 'person', name: 'Existing Customer', email: 'existing@example.com', phone: '0988888888' },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );
      await api.execute(
        'email.signup_form.update',
        { id: created.id, doubleOptIn: false },
        { actor: asUser(a.userId), orgId: a.orgId, idempotencyKey: randomUUID() },
      );
      const soiView = (await emailSignupFormView(api, slug))!;
      const soiVer = computeSignupFormVersion(soiView);
      const soiRes = await app.request(`http://api.ludy-test.example/-/f/${slug}?embed=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `email=existing%40example.com&phone=0900000000&company=New+Co&formVersion=${soiVer}`,
      });
      expect(soiRes.status).toBe(200);
      const soiHtml = await soiRes.text();
      expect(soiHtml).toContain('https://shop.vn/cam-on');
      expect(soiHtml).toContain('window.top.location.assign');

      const [checkedParty] = await admin<{ phone: string | null; company_id: string | null }>(
        `SELECT phone, company_id FROM ludy_kernel.party WHERE org_id = $1 AND id = $2`,
        [a.orgId, existingParty.partyId],
      );
      // Existing phone preserved (never overwritten) and no stranger phone contact_point attached; previously null company_id backfilled cleanly.
      expect(checkedParty?.phone).toBe('0988888888');
      expect(checkedParty?.company_id).toBeTruthy();
      const existingPartyPhoneCps = await admin<{ value_norm: string }>(
        `SELECT value_norm FROM ludy_kernel.contact_point WHERE org_id = $1 AND party_id = $2 AND kind = 'phone'`,
        [a.orgId, existingParty.partyId],
      );
      expect(existingPartyPhoneCps.some((r) => r.value_norm === '0900000000')).toBe(false);
    } finally {
      rmSync(webDist, { recursive: true, force: true });
    }
  }, 120_000);
});
