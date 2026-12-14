// SPDX-License-Identifier: AGPL-3.0-only
// Email E4 on PostgreSQL (#541): block templates, immutable template_version triggers, org isolation,
// kernel.member.invite built-in default (email off) vs org override (email on), ticket-gated sandboxed
// preview (/api/email/preview + USER_CONTENT_URL), and message log search including hashed recipients.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import type { EmailMessageListResult, EmailStarterTemplateList, EmailTemplateDetail, EmailTemplateList, EmailTemplatePublishResult, EmailTemplateSummary } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, generateVaultKey, parseVaultKey, type BlobStore } from '@ludy/kernel-runtime';
import type { MailProvider, OutboundMail } from '@ludy/mail';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'test-only-jwt-secret-for-email-e4-templates-0123456789';
const ISSUER = 'ludy-auth';

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
  name: string;
}

interface Owner extends Account {
  orgId: string;
  orgSlug: string;
  orgName: string;
}

suite('email block templates, sandboxed preview, and message log on PostgreSQL (#541)', () => {
  const dbName = `ludy_test_email_e4_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let api: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  let ownerA: Owner;
  let ownerB: Owner;

  const sentMails: OutboundMail[] = [];
  let captured = 0;
  const fakeMailer: MailProvider = {
    name: 'capture',
    enabled: true,
    sendRetrySafety: 'never',
    async send(mail) {
      sentMails.push(mail);
      captured += 1;
      return { status: 'accepted', providerMessageId: `capture-${captured}` };
    },
  };

  const asUser = (o: Account) => ({ type: 'user' as const, userId: o.userId, sessionId: o.session, aal: 'aal1' as const });
  const asFreshUser = (o: Account) => ({
    type: 'user' as const,
    userId: o.userId,
    sessionId: o.session,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const admin = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return (await client.query<T>(text, params)).rows;
    } finally {
      await client.end();
    }
  };

  async function tokenFor(who: Account, options: { mfa?: boolean } = {}): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const mfa = options.mfa ? { aal: 'aal2', amr: [{ method: 'totp', timestamp: now }] } : {};
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal: 'aal1',
      is_anonymous: false,
      user_metadata: { full_name: who.name },
      ...mfa,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(path: string, token: string, input: unknown, org: string | null) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(org ? { 'x-ludy-org': org } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: Record<string, unknown> } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as Record<string, unknown> | null };
  }

  async function seedOwner(label: string): Promise<Owner> {
    const account: Account = {
      subject: randomUUID(),
      email: `owner-${label}-${randomUUID().slice(0, 8)}@mail.test`,
      session: randomUUID(),
      userId: '',
      name: `Owner ${label}`,
    };
    const token = await tokenFor(account);
    const me = await rpc('me/get', token, undefined, null);
    expect(me.status).toBe(200);
    account.userId = String(me.body?.userId);
    const created = await rpc('org/create', token, { name: `Org ${label}`, idempotencyKey: randomUUID() }, null);
    expect(created.status).toBe(200);
    return {
      ...account,
      orgId: String(created.body?.orgId),
      orgSlug: String(created.body?.slug),
      orgName: String(created.body?.name),
    };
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
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);
    const registered = { commands: [...kernelCommands, ...emailCommands], queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries] };
    api = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);
    const baseConfig = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
    });
    const config = {
      ...baseConfig,
      PUBLIC_URL: 'https://books.example.com',
      USER_CONTENT_URL: 'https://usercontent.example.com',
      CORS_ALLOWED_ORIGINS: ['https://books.example.com'],
    };
    app = createHttpApp({
      config,
      runtime: api,
      store: {} as BlobStore,
      authenticate: createAuthenticator(baseConfig, db),
      pool,
      aiEnabled: false,
      mailer: fakeMailer,
      broker: new CredentialVault([parseVaultKey(generateVaultKey())]),
    });
    ownerA = await seedOwner('a');
    ownerB = await seedOwner('b');
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('creates, updates, publishes immutable versions, and blocks unknown fields & transactional promos', async () => {
    await expect(
      api.execute(
        'email.template.create',
        {
          kind: 'transactional',
          slot: 'kernel.member.invite',
          locale: 'vi',
          name: 'Bad promo',
          subject: 'Hi {{org_name}}',
          preheader: '',
          blocks: [{ type: 'promo', title: 'Sale', body: 'Buy now' }],
        },
        { actor: asUser(ownerA), orgId: ownerA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'PROMOTIONAL_IN_TRANSACTIONAL', status: 422 });

    const draft = await api.execute<EmailTemplateSummary>(
      'email.template.create',
      {
        kind: 'transactional',
        slot: 'kernel.member.invite',
        locale: 'vi',
        name: 'Custom Invite Draft',
        subject: 'Chào mừng đến {{org_name}} ({{unknown_field}})',
        preheader: '',
        blocks: [{ type: 'text', text: 'Mời {{inviter}} vào {{org_name}} qua {{accept_url}} ({{expires_at}}, {{recipient_email}}, {{role_label}}, {{brand_name}}).' }],
      },
      { actor: asUser(ownerA), orgId: ownerA.orgId },
    );
    expect(draft.publishedVersion).toBeNull();
    expect(draft.lintIssues.some((i) => i.code === 'UNKNOWN_MERGE_FIELD')).toBe(true);

    // Unknown merge fields must block publish.
    await expect(
      api.execute('email.template.publish', { id: draft.id }, { actor: asUser(ownerA), orgId: ownerA.orgId }),
    ).rejects.toMatchObject({ code: 'TEMPLATE_LINT_FAILED', status: 422 });

    // Fix subject and publish v1.
    await api.execute<EmailTemplateSummary>(
      'email.template.update',
      {
        id: draft.id,
        name: 'Custom Invite v1',
        subject: '[CUSTOM INVITE] Gia nhập {{org_name}} trên {{brand_name}}',
        preheader: 'Thư mời riêng từ {{org_name}}',
        blocks: [
          { type: 'heading', level: 2, text: 'CUSTOM-HEADER {{org_name}}' },
          { type: 'text', text: '{{inviter}} mời bạn với vai trò {{role_label}} ({{recipient_email}}).' },
          { type: 'button', label: 'Chấp nhận ngay', url: '{{accept_url}}' },
          { type: 'text', tone: 'muted', text: 'Hết hạn lúc {{expires_at}}.' },
        ],
      },
      { actor: asUser(ownerA), orgId: ownerA.orgId },
    );

    const published = await api.execute<EmailTemplatePublishResult>(
      'email.template.publish',
      { id: draft.id },
      { actor: asUser(ownerA), orgId: ownerA.orgId },
    );
    expect(published.version.version).toBe(1);
    expect(published.version.textBody).toContain('CUSTOM-HEADER Org a');

    // Published template_version rows are immutable even for superuser/trigger bypass attempts.
    await expect(
      admin('UPDATE ludy_email.template_version SET subject = $1 WHERE id = $2', ['tampered', published.version.id]),
    ).rejects.toThrow(/TEMPLATE_VERSION_IMMUTABLE/);
    await expect(
      admin('DELETE FROM ludy_email.template_version WHERE id = $1', [published.version.id]),
    ).rejects.toThrow(/TEMPLATE_VERSION_IMMUTABLE/);

    // Cannot delete a published template (must archive); archiving puts it after active templates and frees slot for replacement draft.
    await expect(
      api.execute('email.template.delete', { id: draft.id }, { actor: asUser(ownerA), orgId: ownerA.orgId }),
    ).rejects.toMatchObject({ code: 'TEMPLATE_PUBLISHED_DELETE_FORBIDDEN', status: 409 });

    const activeDraft = await api.execute<EmailTemplateSummary>(
      'email.template.create',
      {
        kind: 'campaign',
        locale: 'vi',
        name: 'Campaign Draft',
        subject: 'Tin mới {{org_name}}',
        preheader: '',
        blocks: [{ type: 'text', text: 'Nội dung {{org_name}}' }],
      },
      { actor: asUser(ownerA), orgId: ownerA.orgId },
    );
    await api.execute<EmailTemplatePublishResult>('email.template.publish', { id: activeDraft.id }, { actor: asUser(ownerA), orgId: ownerA.orgId });
    const tokenForArchive = await tokenFor(ownerA, { mfa: true });
    const preArchiveTicketRes = await app.request('/api/email/preview/ticket', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenForArchive}`,
        'x-ludy-org': ownerA.orgSlug,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ source: 'template', templateId: activeDraft.id }),
    });
    expect(preArchiveTicketRes.status).toBe(200);
    const preArchivePreviewUrl = new URL(((await preArchiveTicketRes.json()) as { previewUrl: string }).previewUrl);
    await api.execute<EmailTemplateSummary>('email.template.archive', { id: activeDraft.id }, { actor: asUser(ownerA), orgId: ownerA.orgId });
    await expect(
      api.query('email.template.preview_html', { target: { source: 'template', templateId: activeDraft.id } }, { actor: asUser(ownerA), orgId: ownerA.orgId }),
    ).rejects.toMatchObject({ code: 'EMAIL_TEMPLATE_NOT_FOUND', status: 404 });
    const postArchivePreviewRes = await app.request(preArchivePreviewUrl.pathname + preArchivePreviewUrl.search);
    expect(postArchivePreviewRes.status).toBe(401);
    const afterArchive = await api.query<EmailTemplateList>('email.template.list', {}, { actor: asUser(ownerA), orgId: ownerA.orgId });
    expect(afterArchive.templates[0]?.id).toBe(draft.id);
    expect(afterArchive.templates[1]?.id).toBe(activeDraft.id);
    expect(afterArchive.templates[1]?.archivedAt).not.toBeNull();

    const listB = await api.query<EmailTemplateList>('email.template.list', {}, { actor: asUser(ownerB), orgId: ownerB.orgId });
    expect(listB.templates).toEqual([]);
    await expect(
      api.query<EmailTemplateDetail>('email.template.get', { id: draft.id }, { actor: asUser(ownerB), orgId: ownerB.orgId }),
    ).rejects.toMatchObject({ code: 'EMAIL_TEMPLATE_NOT_FOUND', status: 404 });
  });

  it('uses built-in invite default when email module is off and published override when email is on', async () => {
    const tokenA = await tokenFor(ownerA, { mfa: true });

    // 1. Turn email off for ownerA -> org.invite MUST still succeed using the built-in default template.
    await api.execute('kernel.org.set_app', { module: 'email', enabled: false }, { actor: asUser(ownerA), orgId: ownerA.orgId });
    sentMails.length = 0;
    const inviteOff = await rpc('org/invite', tokenA, { email: 'off-invite@example.test', role: 'member' }, ownerA.orgSlug);
    expect(inviteOff.status).toBe(200);
    expect(sentMails).toHaveLength(1);
    expect(sentMails[0]!.subject).toBe('Lời mời tham gia Org a trên Ludy');
    expect(sentMails[0]!.html).not.toContain('[CUSTOM INVITE]');

    // Preview ticket & GET must also obey MODULE_OFF gate (404) when email is off.
    const ticketOff = await app.request('/api/email/preview/ticket', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenA}`,
        'x-ludy-org': ownerA.orgSlug,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ source: 'builtin', slot: 'kernel.member.invite', locale: 'vi' }),
    });
    expect(ticketOff.status).toBe(404);

    // 2. Turn email back on for ownerA -> org.invite MUST render ownerA's published override!
    await api.execute('kernel.org.set_app', { module: 'email', enabled: true }, { actor: asUser(ownerA), orgId: ownerA.orgId });
    sentMails.length = 0;
    const inviteOn = await rpc('org/invite', tokenA, { email: 'on-invite@example.test', role: 'admin' }, ownerA.orgSlug);
    expect(inviteOn.status).toBe(200);
    expect(sentMails).toHaveLength(1);
    expect(sentMails[0]!.subject).toBe('[CUSTOM INVITE] Gia nhập Org a trên Ludy');
    expect(sentMails[0]!.html).toContain('CUSTOM-HEADER Org a');

    // 3. Mint ticket & load sandboxed HTML preview on USER_CONTENT_URL with strict sandbox CSP.
    const cfgRes = await app.request('/api/config');
    expect(cfgRes.status).toBe(200);
    expect(await cfgRes.json()).toMatchObject({ userContentUrl: 'https://usercontent.example.com' });

    const ticketRes = await app.request('/api/email/preview/ticket', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenA}`,
        'x-ludy-org': ownerA.orgSlug,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ source: 'builtin', slot: 'kernel.member.invite', locale: 'vi' }),
    });
    expect(ticketRes.status).toBe(200);
    const ticketBody = (await ticketRes.json()) as { previewUrl: string; expiresInSeconds: number };
    expect(ticketBody.previewUrl.startsWith('https://usercontent.example.com/api/email/preview?ticket=')).toBe(true);

    const previewPath = new URL(ticketBody.previewUrl).pathname + new URL(ticketBody.previewUrl).search;
    const previewRes = await app.request(previewPath);
    expect(previewRes.status).toBe(200);
    const csp = previewRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain('sandbox;');
    expect(csp).not.toContain('allow-scripts');
    expect(csp).not.toContain('allow-same-origin');
    expect(csp).toContain('frame-ancestors');
    expect(previewRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(previewRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(previewRes.headers.get('x-frame-options')).toBeNull();
    expect(await previewRes.text()).toContain('Lời mời tham gia Org a');

    // The same route for a campaign (#6481): a draft an AI app wrote loads no remote image (img-src data: only), a person's own draft may.
    const topic = await api.execute<{ id: string }>('email.topic.create', { name: 'Bản tin', preferenceText: 'Cập nhật mỗi tháng', isDefault: true }, { actor: asUser(ownerA), orgId: ownerA.orgId });
    const audience = await api.execute<{ id: string }>('email.audience.create', { kind: 'list', name: 'Tệp khách' }, { actor: asUser(ownerA), orgId: ownerA.orgId });
    const previewCsp = async (aiDrafted: boolean) => {
      const campaign = await api.execute<{ id: string }>(
        'email.campaign.create',
        {
          name: aiDrafted ? 'Bản của trợ lý' : 'Bản của người',
          topicId: topic.id,
          audienceId: audience.id,
          locale: 'vi',
          fromLocalPart: 'news',
          subject: 'Tin mới',
          preheader: '',
          blocks: [
            { type: 'text', text: 'Xin chào' },
            { type: 'image', url: 'https://tracker.example.net/open.gif', alt: 'Ảnh' },
          ],
          ...(aiDrafted ? { aiDrafted: true } : {}),
        },
        { actor: asUser(ownerA), orgId: ownerA.orgId },
      );
      const minted = await app.request('/api/email/preview/ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${tokenA}`, 'x-ludy-org': ownerA.orgSlug, 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'campaign', campaignId: campaign.id }),
      });
      expect(minted.status).toBe(200);
      const url = new URL(((await minted.json()) as { previewUrl: string }).previewUrl);
      const page = await app.request(url.pathname + url.search);
      expect(page.status).toBe(200);
      return page.headers.get('content-security-policy') ?? '';
    };
    const aiCsp = await previewCsp(true);
    expect(aiCsp).toContain('img-src data:;');
    expect(aiCsp).not.toMatch(/img-src[^;]*https:/);
    expect(await previewCsp(false)).toContain('img-src https: data:;');

    // Invalid ticket returns 401 EMAIL_PREVIEW_TICKET_INVALID.
    const badPreview = await app.request('/api/email/preview?ticket=invalid');
    expect(badPreview.status).toBe(401);

    // Turning email off after minting also refuses GET with uniform 401 EMAIL_PREVIEW_TICKET_INVALID.
    await api.execute('kernel.org.set_app', { module: 'email', enabled: false }, { actor: asUser(ownerA), orgId: ownerA.orgId });
    const previewDisabledRes = await app.request(previewPath);
    expect(previewDisabledRes.status).toBe(401);
    await api.execute('kernel.org.set_app', { module: 'email', enabled: true }, { actor: asUser(ownerA), orgId: ownerA.orgId });

    // 4. Message log search by status and recipient (including retention-purged row matched via mail_address_hash).
    const invitePurged = await rpc('org/invite', tokenA, { email: 'purged-user@example.test', role: 'viewer' }, ownerA.orgSlug);
    expect(invitePurged.status).toBe(200);
    await admin('UPDATE ludy_kernel.mail_message SET to_address = NULL, subject = NULL WHERE org_id = $1 AND to_address = $2', [
      ownerA.orgId,
      'purged-user@example.test',
    ]);

    const logAll = await api.query<EmailMessageListResult>('email.message.list', {}, { actor: asUser(ownerA), orgId: ownerA.orgId });
    expect(logAll.total).toBeGreaterThanOrEqual(3);

    const logByHash = await api.query<EmailMessageListResult>(
      'email.message.list',
      { recipient: 'purged-user@example.test' },
      { actor: asUser(ownerA), orgId: ownerA.orgId },
    );
    expect(logByHash.messages).toHaveLength(1);
    expect(logByHash.messages[0]?.toAddress).toBeNull();

    const logByPartial = await api.query<EmailMessageListResult>(
      'email.message.list',
      { recipient: 'on-invite', status: 'sent' },
      { actor: asUser(ownerA), orgId: ownerA.orgId },
    );
    expect(logByPartial.messages.some((m) => m.toAddress === 'on-invite@example.test')).toBe(true);

    // 5. Repeated ticket mint + verify succeeds under CredentialVault broker.derive (key zeroing does not corrupt shared key),
    //    and demoting or removing the ticket holder revokes access immediately with 401 EMAIL_PREVIEW_TICKET_INVALID.
    const ticketRes2 = await app.request('/api/email/preview/ticket', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenA}`,
        'x-ludy-org': ownerA.orgSlug,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ source: 'builtin', slot: 'kernel.member.invite', locale: 'en' }),
    });
    expect(ticketRes2.status).toBe(200);
    const ticketBody2 = (await ticketRes2.json()) as { previewUrl: string };
    const previewPath2 = new URL(ticketBody2.previewUrl).pathname + new URL(ticketBody2.previewUrl).search;
    const previewRes2 = await app.request(previewPath2);
    expect(previewRes2.status).toBe(200);

    const adminUser: Account = {
      subject: randomUUID(),
      email: `admin-${randomUUID().slice(0, 8)}@mail.test`,
      session: randomUUID(),
      userId: '',
      name: 'Temp Admin',
    };
    const adminToken = await tokenFor(adminUser);
    const adminMe = await rpc('me/get', adminToken, undefined, null);
    expect(adminMe.status).toBe(200);
    adminUser.userId = String(adminMe.body?.userId);
    const adminInvite = await api.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: adminUser.email, role: 'admin' },
      { actor: asFreshUser(ownerA), orgId: ownerA.orgId },
    );
    await api.executeOrgless(
      'kernel.member.invite.accept',
      { token: adminInvite.acceptPath.slice(adminInvite.acceptPath.indexOf('#') + 1) },
      { actor: asUser(adminUser) },
    );

    const adminTicketRes = await app.request('/api/email/preview/ticket', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminToken}`,
        'x-ludy-org': ownerA.orgSlug,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ source: 'builtin', slot: 'kernel.member.invite', locale: 'vi' }),
    });
    expect(adminTicketRes.status).toBe(200);
    const adminPreviewUrl = new URL(((await adminTicketRes.json()) as { previewUrl: string }).previewUrl);
    const adminPreviewPath = adminPreviewUrl.pathname + adminPreviewUrl.search;
    expect((await app.request(adminPreviewPath)).status).toBe(200);

    // Demote admin -> member: pre-minted ticket must be rejected with 401 EMAIL_PREVIEW_TICKET_INVALID.
    await api.execute(
      'kernel.member.change_role',
      { userId: adminUser.userId, role: 'member' },
      { actor: asFreshUser(ownerA), orgId: ownerA.orgId },
    );
    const demotedPreview = await app.request(adminPreviewPath);
    expect(demotedPreview.status).toBe(401);
    expect(await demotedPreview.json()).toEqual({ code: 'EMAIL_PREVIEW_TICKET_INVALID' });

    // Remove member: pre-minted ticket remains rejected with 401 EMAIL_PREVIEW_TICKET_INVALID.
    await api.execute(
      'kernel.member.remove',
      { userId: adminUser.userId },
      { actor: asFreshUser(ownerA), orgId: ownerA.orgId },
    );
    const removedPreview = await app.request(adminPreviewPath);
    expect(removedPreview.status).toBe(401);
    expect(await removedPreview.json()).toEqual({ code: 'EMAIL_PREVIEW_TICKET_INVALID' });

    // 6. Org with only an 'en' invite override resolves and sends the English invite template.
    const enInviteDraft = await api.execute<EmailTemplateSummary>(
      'email.template.create',
      {
        kind: 'transactional',
        slot: 'kernel.member.invite',
        locale: 'en',
        name: 'Invite EN override',
        subject: '[EN INVITE] Join {{org_name}}',
        preheader: '',
        blocks: [
          { type: 'heading', level: 1, text: 'Welcome to {{org_name}}' },
          { type: 'text', text: '{{inviter}} invited you as {{role_label}}. {{expires_at}}' },
          { type: 'button', label: 'Accept invite', url: '{{accept_url}}' },
        ],
      },
      { actor: asUser(ownerB), orgId: ownerB.orgId },
    );
    await api.execute('email.template.publish', { id: enInviteDraft.id }, { actor: asUser(ownerB), orgId: ownerB.orgId });
    sentMails.length = 0;
    const tokenB = await tokenFor(ownerB, { mfa: true });
    const enInviteRes = await rpc('org/invite', tokenB, { email: 'en-invite@example.test', role: 'admin' }, ownerB.orgSlug);
    expect(enInviteRes.status).toBe(200);
    expect(sentMails).toHaveLength(1);
    expect(sentMails[0]!.subject).toBe('[EN INVITE] Join Org b');
    expect(sentMails[0]!.html).toContain('invited you as admin.');
  });

  it('serves read-only SME Vietnam starter templates to org members via query and RPC (#8768)', async () => {
    const tokenA = await tokenFor(ownerA);
    const allRes = await rpc('email/templateStarters', tokenA, {}, ownerA.orgSlug);
    expect(allRes.status).toBe(200);
    const allStarters = (allRes.body as unknown as EmailStarterTemplateList).starters;
    expect(allStarters).toHaveLength(12);

    const viPromoRes = await rpc('email/templateStarters', tokenA, { locale: 'vi', category: 'promo' }, ownerA.orgSlug);
    expect(viPromoRes.status).toBe(200);
    const viPromo = (viPromoRes.body as unknown as EmailStarterTemplateList).starters;
    expect(viPromo).toHaveLength(1);
    expect(viPromo[0]?.id).toBe('seasonal_promo');
    expect(viPromo[0]?.locale).toBe('vi');

    // Verify a regular org member can also read starter templates via RPC.
    const memberUser: Account = {
      subject: randomUUID(),
      email: `member-starters-${randomUUID().slice(0, 8)}@mail.test`,
      session: randomUUID(),
      userId: '',
      name: 'Member Starters',
    };
    const memberToken = await tokenFor(memberUser);
    const memberMe = await rpc('me/get', memberToken, undefined, null);
    expect(memberMe.status).toBe(200);
    memberUser.userId = String(memberMe.body?.userId);
    const memberInvite = await api.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: memberUser.email, role: 'member' },
      { actor: asFreshUser(ownerA), orgId: ownerA.orgId },
    );
    await api.executeOrgless(
      'kernel.member.invite.accept',
      { token: memberInvite.acceptPath.slice(memberInvite.acceptPath.indexOf('#') + 1) },
      { actor: asUser(memberUser) },
    );
    const memberRes = await rpc('email/templateStarters', memberToken, { locale: 'en' }, ownerA.orgSlug);
    expect(memberRes.status).toBe(200);
    expect((memberRes.body as unknown as EmailStarterTemplateList).starters).toHaveLength(6);

    const starter = viPromo[0]!;
    const cloned = await api.execute<EmailTemplateSummary>(
      'email.template.create',
      {
        kind: 'campaign',
        slot: null,
        locale: starter.locale,
        name: starter.name,
        subject: starter.subject,
        preheader: starter.preheader,
        blocks: starter.blocks,
      },
      { actor: asUser(ownerA), orgId: ownerA.orgId },
    );
    expect(cloned.kind).toBe('campaign');
    expect(cloned.lintIssues).toEqual([]);
  });
});
