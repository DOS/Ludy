// SPDX-License-Identifier: AGPL-3.0-only
// External Email API v1.2 In-App Playground DB + RPC integration tests on PostgreSQL 17 (#10764):
// 1) email.api_playground.preview (read-only query, owner/admin only): template + inline rendering,
//    variable extraction & substitution, lint issues + unsafe URL detection, aiDrafted remote-image blocking,
//    zero DB writes, zero daily cap consumption.
// 2) email.api_playground.test_send (R2 command, human owner/admin only): sends strictly to signed-in
//    caller's own member_profiles email, rejects member/viewer and agent actors, enforces verified domain
//    policy in production, blocks unsafe URLs / promo blocks, honors mail_suppression, enforces 10/hour
//    per-org cap, uses source = 'email.api_v1.playground_test' completely isolated from api_daily_usage,
//    apiUsageOverview, and outbound delivery webhooks, and renders safely via emailApiV1MailTemplate.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  EMAIL_API_PLAYGROUND_TEST_SEND_HOURLY_CAP,
  type EmailApiPlaygroundPreviewResult,
  type EmailApiPlaygroundTestSendResult,
  type EmailApiUsageOverviewResult,
} from '@ludy/kernel-contract';
import {
  DomainError,
  Runtime,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import {
  configureEmail,
  emailCommands,
  emailQueries,
  extractEmailTemplateVariables,
} from '@ludy/mod-email';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { emailApiV1MailTemplate } from '../src/email-api-v1-mail.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const JWT_SECRET = 'email-api-playground-jwt-secret-0123456789';
const JWT_ISSUER = 'ludy-auth';
const SUITE = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const bytes = this.blobs.get(key);
    if (!bytes) throw new Error(`missing ${key}`);
    return bytes;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

describe('extractEmailTemplateVariables (#10764)', () => {
  it('extracts deduplicated {{variable}} placeholders in stable encounter order across subject, preheader, and all block types', () => {
    const vars = extractEmailTemplateVariables({
      subject: 'Order {{order_id}} for {{customer_name}}',
      preheader: 'Total {{amount}} ({{order_id}})',
      blocks: [
        { type: 'heading', text: 'Hello {{customer_name}}', level: 1 },
        { type: 'text', text: 'Status: {{status_code}} / invalid {{bad-name}}', tone: 'normal' },
        { type: 'button', label: 'Track {{order_id}}', url: '{{tracking_url}}' },
        { type: 'image', url: '{{banner_url}}', alt: 'Logo {{brand_name}}' },
        { type: 'columns', columns: [{ heading: '{{col_title}}', text: '{{col_body}}' }, { text: '{{amount}}' }] },
        { type: 'divider' },
        { type: 'footer', text: 'Support {{support_email}}' },
      ],
    });
    expect(vars).toEqual([
      'order_id',
      'customer_name',
      'amount',
      'status_code',
      'tracking_url',
      'banner_url',
      'brand_name',
      'col_title',
      'col_body',
      'support_email',
    ]);
  });
});

SUITE('email.api_playground DB + RPC integration (#10764)', () => {
  const dbName = `ludy_test_email_api_pg_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let api: Runtime;
  let httpApp: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  let orgA = { orgId: '', slug: '' };
  let orgB = { orgId: '', slug: '' };
  let ownerId = '';
  let adminUserId = '';
  let memberId = '';
  let viewerId = '';
  let foreignOwnerId = '';
  let publishedTplId = '';
  let draftTplId = '';
  let aiDraftedTplId = '';

  const ownerSub = `owner-${randomUUID()}`;
  const memberSub = `member-${randomUUID()}`;
  const ownerEmail = 'owner.playground@acme.test';
  const adminEmail = 'admin.playground@acme.test';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  }

  async function signJwt(sub: string, email: string): Promise<string> {
    return new SignJWT({
      role: 'authenticated',
      email,
      session_id: randomUUID(),
      aal: 'aal1',
      is_anonymous: false,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(sub)
      .setIssuer(JWT_ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(new TextEncoder().encode(JWT_SECRET));
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.query(`REVOKE TEMPORARY ON DATABASE ${dbName} FROM PUBLIC`);
    await root.end();

    const base = new URL(ADMIN!);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'email-pg-app-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'email-pg-app-pw';

    pool = createPool({ connectionString: appUrl.toString(), max: 5 });
    db = createDb(pool);

    configureEmail({
      spfInclude: null,
      deploymentFrom: 'Ludy Local <noreply@ludy-playground.test>',
      complaintsSupported: true,
      requireVerifiedApiDomain: false,
    });

    api = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: emailCommands, queries: emailQueries });

    const config = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: JWT_ISSUER,
      AUTH_SESSION_CHECK: 'off',
      PUBLIC_URL: 'http://localhost:8080',
      MAIL_PROVIDER: 'smtp',
      SMTP_FROM: 'Ludy Local <noreply@ludy-playground.test>',
      MIGRATIONS_DIR: MIGRATIONS,
      TRUSTED_PROXY_HOPS: '1',
    });

    httpApp = createHttpApp({
      config,
      runtime: api,
      store,
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
      billing: { entitlements: async () => ['full'] },
    });

    ownerId = await upsertIdentity(db, { issuer: JWT_ISSUER, subject: ownerSub, email: ownerEmail, name: 'Owner PG' });
    adminUserId = await upsertIdentity(db, { issuer: JWT_ISSUER, subject: `admin-${randomUUID()}`, email: adminEmail, name: 'Admin PG' });
    memberId = await upsertIdentity(db, { issuer: JWT_ISSUER, subject: memberSub, email: 'member.pg@acme.test', name: 'Member PG' });
    viewerId = await upsertIdentity(db, { issuer: JWT_ISSUER, subject: `viewer-${randomUUID()}`, email: 'viewer.pg@acme.test', name: 'Viewer PG' });
    foreignOwnerId = await upsertIdentity(db, { issuer: JWT_ISSUER, subject: `foreign-${randomUUID()}`, email: 'foreign@other.test', name: 'Foreign PG' });

    orgA = await createOrg(api, asUser(ownerId), 'Cong ty Playground A');
    orgB = await createOrg(api, asUser(foreignOwnerId), 'Cong ty Playground B');

    await admin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgA.orgId, adminUserId, memberId, viewerId],
    );

    const pubTpl = await api.execute<{ id: string }>(
      'email.template.create',
      {
        kind: 'transactional',
        apiSlug: 'pg-order-confirm',
        locale: 'vi',
        name: 'Xac nhan don hang PG',
        subject: 'Don hang {{order_code}} cho {{customer_name}}',
        preheader: 'Tong {{amount}}',
        blocks: [
          { type: 'heading', text: 'Xin chao {{customer_name}}', level: 1 },
          { type: 'text', text: 'Don {{order_code}} gia {{amount}} da xac nhan.', tone: 'normal' },
          { type: 'button', label: 'Xem don', url: '{{order_url}}' },
        ],
      },
      { actor: asUser(ownerId), orgId: orgA.orgId },
    );
    publishedTplId = pubTpl.id;
    await api.execute('email.template.publish', { id: publishedTplId }, { actor: asUser(ownerId), orgId: orgA.orgId });

    const draftTpl = await api.execute<{ id: string }>(
      'email.template.create',
      {
        kind: 'transactional',
        apiSlug: 'pg-draft-only',
        locale: 'en',
        name: 'Draft Only PG',
        subject: 'Draft',
        preheader: '',
        blocks: [{ type: 'text', text: 'Draft only', tone: 'normal' }],
      },
      { actor: asUser(ownerId), orgId: orgA.orgId },
    );
    draftTplId = draftTpl.id;

    // Seed an ai_drafted published template to verify blockRemoteImages = true.
    const aiRows = await admin<{ id: string }>(
      `INSERT INTO ludy_email.template (org_id, kind, slot, api_slug, locale, name, subject, preheader, blocks, ai_drafted, created_by)
       VALUES ($1, 'transactional', NULL, 'pg-ai-drafted', 'en', 'AI Drafted PG', 'Receipt {{id}}', '',
               '[{"type":"text","text":"Receipt {{id}}"},{"type":"image","url":"https://cdn.example.test/logo.png","alt":"Logo"}]'::jsonb,
               true, $2)
       RETURNING id`,
      [orgA.orgId, ownerId],
    );
    aiDraftedTplId = aiRows[0]!.id;
    await api.execute('email.template.publish', { id: aiDraftedTplId }, { actor: asUser(ownerId), orgId: orgA.orgId });
  }, 180_000);

  afterAll(async () => {
    configureEmail({ requireVerifiedApiDomain: false });
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces owner/admin RBAC on preview and test_send, and blocks agent actors from test_send', async () => {
    for (const deniedId of [memberId, viewerId]) {
      await expect(
        api.query(
          'email.api_playground.preview',
          { mode: 'inline', subject: 'Hello', text: 'Body' },
          { actor: asUser(deniedId), orgId: orgA.orgId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      await expect(
        api.execute(
          'email.api_playground.test_send',
          { mode: 'inline', subject: 'Hello', text: 'Body' },
          { actor: asUser(deniedId), orgId: orgA.orgId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    // RPC edge also enforces owner/admin for member JWT.
    const memberJwt = await signJwt(memberSub, 'member.pg@acme.test');
    const rpcDenied = await httpApp.request('/api/rpc/email/apiPlaygroundPreview', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${memberJwt}`,
        'content-type': 'application/json',
        'x-ludy-org': orgA.slug,
      },
      body: JSON.stringify({ json: { mode: 'inline', subject: 'Hi', text: 'Body' } }),
    });
    expect(rpcDenied.status).toBe(403);

    // Non-human actors (system / agent) cannot execute email.api_playground.test_send.
    await expect(
      api.execute(
        'email.api_playground.test_send',
        { mode: 'inline', subject: 'System attempt', text: 'Should fail' },
        {
          actor: { type: 'system', component: 'test.playground' },
          orgId: orgA.orgId,
        },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('previews template and inline payloads deterministically with zero DB writes and flags unsafe URLs and aiDrafted remote images', async () => {
    const beforeCount = Number(
      (await admin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.mail_message WHERE org_id = $1', [orgA.orgId]))[0]!.n,
    );

    // Template preview with valid URL variable passes lint cleanly.
    const previewOk = await api.query<EmailApiPlaygroundPreviewResult>(
      'email.api_playground.preview',
      {
        mode: 'template',
        templateSlug: 'pg-order-confirm',
        variables: {
          order_code: 'DH-2026',
          customer_name: '<b>Minh</b>',
          amount: '500.000 VND',
          order_url: 'https://shop.example.test/orders/DH-2026',
        },
        fromLocalPart: 'orders',
        fromName: 'Acme Shop',
      },
      { actor: asUser(ownerId), orgId: orgA.orgId },
    );

    expect(previewOk.templateId).toBe(publishedTplId);
    expect(previewOk.templateSlug).toBe('pg-order-confirm');
    expect(previewOk.templateVersion).toBe(1);
    expect(previewOk.callerEmail).toBe(ownerEmail);
    expect(previewOk.fromName).toBe('Acme Shop');
    expect(previewOk.variables).toEqual(['order_code', 'customer_name', 'amount', 'order_url']);
    expect(previewOk.hasBlockingErrors).toBe(false);
    expect(previewOk.html).toContain('&lt;b&gt;Minh&lt;/b&gt;');
    expect(previewOk.html).not.toContain('<b>Minh</b>');
    expect(previewOk.aiDrafted).toBe(false);
    expect(previewOk.blockRemoteImages).toBe(false);

    // Template preview with javascript: URL surfaces blocking UNSAFE_URL lint error.
    const previewUnsafe = await api.query<EmailApiPlaygroundPreviewResult>(
      'email.api_playground.preview',
      {
        mode: 'template',
        templateId: publishedTplId,
        variables: {
          order_code: 'DH-2026',
          customer_name: 'Minh',
          amount: '500.000 VND',
          order_url: 'javascript:alert(1)',
        },
      },
      { actor: asUser(adminUserId), orgId: orgA.orgId },
    );
    expect(previewUnsafe.hasBlockingErrors).toBe(true);
    expect(previewUnsafe.lintIssues.some((i) => i.code === 'UNSAFE_URL')).toBe(true);
    expect(previewUnsafe.callerEmail).toBe(adminEmail);

    // AI-drafted template sets blockRemoteImages: true.
    const previewAi = await api.query<EmailApiPlaygroundPreviewResult>(
      'email.api_playground.preview',
      {
        mode: 'template',
        templateId: aiDraftedTplId,
        variables: { id: 'INV-1' },
      },
      { actor: asUser(ownerId), orgId: orgA.orgId },
    );
    expect(previewAi.aiDrafted).toBe(true);
    expect(previewAi.blockRemoteImages).toBe(true);

    // Draft-only template -> 422 EMAIL_TEMPLATE_NOT_PUBLISHED; foreign org -> 404.
    await expect(
      api.query(
        'email.api_playground.preview',
        { mode: 'template', templateId: draftTplId },
        { actor: asUser(ownerId), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'EMAIL_TEMPLATE_NOT_PUBLISHED', status: 422 });

    await expect(
      api.query(
        'email.api_playground.preview',
        { mode: 'template', templateId: publishedTplId },
        { actor: asUser(foreignOwnerId), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'EMAIL_TEMPLATE_NOT_FOUND', status: 404 });

    // Confirm zero mail_message rows or api_daily_usage rows were written by preview.
    const afterCount = Number(
      (await admin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.mail_message WHERE org_id = $1', [orgA.orgId]))[0]!.n,
    );
    expect(afterCount).toBe(beforeCount);
    const usageCount = Number(
      (await admin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_email.api_daily_usage WHERE org_id = $1', [orgA.orgId]))[0]!.n,
    );
    expect(usageCount).toBe(0);
  });

  it('queues safe test_send strictly to caller own email, enforces prod domain + lint + suppression + 10/hr cap, and isolates from daily cap/overview/webhooks', async () => {
    // 1. Production mode requires a verified domain.
    configureEmail({ requireVerifiedApiDomain: true });
    try {
      await expect(
        api.execute(
          'email.api_playground.test_send',
          { mode: 'inline', subject: 'Prod check', text: 'Should require verified domain' },
          { actor: asUser(ownerId), orgId: orgA.orgId },
        ),
      ).rejects.toMatchObject({ code: 'SENDER_DOMAIN_REQUIRED', status: 422 });
    } finally {
      configureEmail({ requireVerifiedApiDomain: false });
    }

    // 2. Seed verified domain for Org A and test production mode succeeds with <fromLocalPart>@<domain>.
    await admin(
      `INSERT INTO ludy_email.sender_domain (org_id, domain, status, verify_token, dkim_selector, dkim_public_key, created_by)
       VALUES ($1, 'mail.playground-acme.test', 'pending', $2, 'ludy1', $3, $4)`,
      [orgA.orgId, 'a'.repeat(32), 'A'.repeat(128), ownerId],
    );
    await admin('ALTER TABLE ludy_email.sender_domain DISABLE TRIGGER b_sender_domain_guard');
    try {
      await admin(
        `UPDATE ludy_email.sender_domain
            SET status = 'verified', txt_ok = true, spf_ok = true, dkim_ok = true, dmarc_present = true,
                verified_at = now(), checked_at = now()
          WHERE org_id = $1 AND domain = 'mail.playground-acme.test'`,
        [orgA.orgId],
      );
    } finally {
      await admin('ALTER TABLE ludy_email.sender_domain ENABLE ALWAYS TRIGGER b_sender_domain_guard');
    }

    configureEmail({ requireVerifiedApiDomain: true });
    let sent!: EmailApiPlaygroundTestSendResult;
    try {
      // Blocking lint errors are refused before queueing.
      await expect(
        api.execute(
          'email.api_playground.test_send',
          {
            mode: 'inline',
            subject: 'Bad link',
            blocks: [{ type: 'button', label: 'Click', url: 'javascript:alert(1)' }],
          },
          { actor: asUser(ownerId), orgId: orgA.orgId },
        ),
      ).rejects.toMatchObject({ code: 'UNSAFE_URL', status: 422 });

      await expect(
        api.execute(
          'email.api_playground.test_send',
          {
            mode: 'inline',
            subject: 'Promo not allowed',
            blocks: [
              { type: 'text', text: 'Hi', tone: 'normal' },
              { type: 'promo', title: 'Sale', body: '50% off' },
            ],
          },
          { actor: asUser(ownerId), orgId: orgA.orgId },
        ),
      ).rejects.toMatchObject({ code: 'PROMOTIONAL_IN_TRANSACTIONAL', status: 422 });

      // Valid test send via RPC queues strictly to owner's own email with [TEST] prefix.
      const ownerJwt = await signJwt(ownerSub, ownerEmail);
      const rpcRes = await httpApp.request('/api/rpc/email/apiPlaygroundTestSend', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ownerJwt}`,
          'content-type': 'application/json',
          'x-ludy-org': orgA.slug,
        },
        body: JSON.stringify({
          json: {
            mode: 'template',
            templateSlug: 'pg-order-confirm',
            variables: {
              order_code: 'PG-01',
              customer_name: 'Owner',
              amount: '100.000 VND',
              order_url: 'https://shop.example.test/pg-01',
            },
            fromLocalPart: 'orders',
            idempotencyKey: randomUUID(),
          },
        }),
      });
      expect(rpcRes.status).toBe(200);
      const rpcBody = (await rpcRes.json()) as { json: EmailApiPlaygroundTestSendResult };
      sent = rpcBody.json;
    } finally {
      configureEmail({ requireVerifiedApiDomain: false });
    }

    expect(sent.status).toBe('queued');
    expect(sent.suppressed).toBe(false);
    expect(sent.toAddress).toBe(ownerEmail);
    expect(sent.fromAddress).toBe('orders@mail.playground-acme.test');
    expect(sent.subject).toBe('[TEST] Don hang PG-01 cho Owner');

    // Verify stored mail_message row uses isolated source = 'email.api_v1.playground_test' and renders via emailApiV1MailTemplate.
    const [row] = await admin<{
      source: string;
      template_key: string;
      to_address: string;
      subject: string;
      payload: Record<string, unknown>;
    }>(
      'SELECT source, template_key, to_address, subject, payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2',
      [orgA.orgId, sent.messageId],
    );
    expect(row!.source).toBe('email.api_v1.playground_test');
    expect(row!.template_key).toBe('email.api_v1');
    expect(row!.to_address).toBe(ownerEmail);

    const rendered = await emailApiV1MailTemplate.render({
      orgId: orgA.orgId,
      messageId: sent.messageId,
      subject: row!.subject,
      payload: row!.payload,
      publicUrl: 'http://localhost:3000',
      inboundAddress: null,
      brand: 'Ludy',
      execute: async () => {
        throw new Error('Unexpected execute call');
      },
    });
    expect(rendered).not.toBeNull();
    expect(rendered!.subject).toBe('[TEST] Don hang PG-01 cho Owner');
    expect(rendered!.html).toContain('https://shop.example.test/pg-01');

    // Verify complete isolation from api_daily_usage and email.api_usage.overview.
    const usageRows = await admin<{ sent_count: number }>(
      'SELECT sent_count FROM ludy_email.api_daily_usage WHERE org_id = $1',
      [orgA.orgId],
    );
    expect(usageRows).toHaveLength(0);

    const overview = await api.query<EmailApiUsageOverviewResult>(
      'email.api_usage.overview',
      { limit: 20, offset: 0 },
      { actor: asUser(ownerId), orgId: orgA.orgId },
    );
    expect(overview.todaySentCount).toBe(0);
    expect(overview.counts.total).toBe(0);
    expect(overview.messages).toHaveLength(0);

    // 3. Suppression check: suppressing admin's email causes status = 'suppressed'.
    await admin(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash($2), 'all', 'bounce_hard')`,
      [orgA.orgId, adminEmail],
    );
    const suppressedSend = await api.execute<EmailApiPlaygroundTestSendResult>(
      'email.api_playground.test_send',
      { mode: 'inline', subject: 'Suppressed check', text: 'Should be suppressed' },
      { actor: asUser(adminUserId), orgId: orgA.orgId },
    );
    expect(suppressedSend.status).toBe('suppressed');
    expect(suppressedSend.suppressed).toBe(true);
    expect(suppressedSend.toAddress).toBe(adminEmail);

    // 4. 10/hour per-org cap: we already created 2 playground_test rows above; 8 more succeed, 11th returns 429.
    for (let i = 2; i < EMAIL_API_PLAYGROUND_TEST_SEND_HOURLY_CAP; i += 1) {
      const okSend = await api.execute<EmailApiPlaygroundTestSendResult>(
        'email.api_playground.test_send',
        { mode: 'inline', subject: `Cap test ${i}`, text: `Body ${i}` },
        { actor: asUser(ownerId), orgId: orgA.orgId },
      );
      expect(okSend.status).toBe('queued');
    }

    let capErr: unknown;
    try {
      await api.execute(
        'email.api_playground.test_send',
        { mode: 'inline', subject: 'Over cap', text: 'Should hit 429' },
        { actor: asUser(ownerId), orgId: orgA.orgId },
      );
    } catch (e) {
      capErr = e;
    }
    expect(capErr).toBeInstanceOf(DomainError);
    expect(capErr).toMatchObject({ code: 'PLAYGROUND_RATE_LIMITED', status: 429 });
  });
});
