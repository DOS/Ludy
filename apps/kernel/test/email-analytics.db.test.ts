// SPDX-License-Identifier: AGPL-3.0-only
// Email E8 integration tests on PostgreSQL 17 (issue #545, Email plan sections 3.8, 3.11, 4):
// Per-campaign analytics (delivered, hard/soft bounces, complaints, unsubscribes via mail_event + mail_message +
// consent_event), opt-in click tracking (off by default per PDPL, no open pixel), HTML link rewriting to /-/c/:token
// without rewriting /-/u/:token, GET /-/c/:token safe redirect + tamper/arbitrary-URL/app-off/entitlement 404 refusals,
// 12-month key rotation overlap, click-count pause when toggled off, and org_purge cleanup.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  EmailAudience,
  EmailCampaign,
  EmailCampaignAnalytics,
  EmailCampaignDetail,
  EmailContact,
  EmailMarketingSetting,
  EmailMarketingStatus,
  EmailSenderDomain,
  EmailTopic,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  generateVaultKey,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import type { MailProvider, OutboundMail } from '@ludy/mail';
import {
  EMAIL_DKIM_PROVIDER,
  configureEmail,
  emailCommands,
  emailQueries,
  newDomainMaterial,
} from '@ludy/mod-email';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { sweepEmailCampaigns } from '../src/email-campaigns.ts';
import { EMAIL_CLICK_HEADERS } from '../src/email-click.ts';
import {
  parseUnsubscribeKeyRing,
  signCampaignClickToken,
  signUnsubscribeToken,
  type UnsubscribeKeyRing,
} from '../src/email-unsubscribe-tokens.ts';
import { createHttpApp } from '../src/http.ts';
import { processMailEvent } from '../src/mail-events.ts';
import { runMailJob, sweepMail, type MailJob } from '../src/mail-queue.ts';
import { MAIL_TEMPLATES } from '../src/mail-templates.ts';
import { orgPurgeCommand, runOrgPurge } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const INBOUND_DOMAIN = 'in.ludy-test.example';
const SUITE = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'email.campaign' };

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

SUITE('email campaign analytics and opt-in click tracking E8 (#545)', () => {
  const dbName = `ludy_test_e8_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  let vault: CredentialVault;
  let webDistDir = '';
  const store = new MemoryStore();
  const currentKey = randomBytes(32).toString('base64');
  const nextKey = randomBytes(32).toString('hex');

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID(), mfaAt: null });
  const admin = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return (await client.query<T>(text, params)).rows;
    } finally {
      await client.end();
    }
  };

  async function seedOrg(label: string) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`.toLowerCase();
    const userId = await upsertIdentity(createDb(pool), {
      issuer: 'test',
      subject: tag,
      email: `${tag}@example.com`,
      name: `Owner ${label}`,
    });
    const org = await createOrg(api, asUser(userId), `Công ty ${label}`, randomUUID());
    return { userId, orgId: org.orgId, slug: org.slug, email: `${tag}@example.com` };
  }

  async function addMember(orgId: string, role: 'admin' | 'member', label: string) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`.toLowerCase();
    const userId = await upsertIdentity(createDb(pool), {
      issuer: 'test',
      subject: tag,
      email: `${tag}@example.com`,
      name: `User ${label}`,
    });
    await admin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)`,
      [orgId, userId, role],
    );
    return { userId, email: `${tag}@example.com` };
  }

  async function verifyDomain(orgId: string, ownerId: string, domain: string): Promise<EmailSenderDomain> {
    const material = await newDomainMaterial();
    const sealed = vault.seal(material.privateKeyPem, { orgId, provider: EMAIL_DKIM_PROVIDER, externalAccountId: domain });
    const created = await api.execute<EmailSenderDomain>(
      'email.sender_domain.add',
      {
        domain,
        dkimSelector: material.dkimSelector,
        dkimPublicKey: material.dkimPublicKey,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(ownerId), orgId },
    );
    await worker.execute(
      'email.sender_domain.record_check',
      { id: created.id, txtOk: true, spfOk: true, dkimOk: true, dmarcPresent: true, unavailable: false },
      { actor: SYSTEM, orgId },
    );
    return created;
  }

  function buildHttpAndKeyRing(opts: { entitled?: boolean; key?: string; prevKey?: string } = {}) {
    const cfg = loadConfig({
      DATABASE_URL: 'postgres://localhost/x',
      AUTH_JWT_SECRET: 'e8-unit-test-jwt-secret-0123456789abcdef',
      AUTH_ISSUER: 'ludy-auth',
      AUTH_SESSION_CHECK: 'jwt',
      PUBLIC_URL: 'https://api.ludy-test.example',
      PUBLIC_AUTH_URL: 'https://auth.ludy-test.example/auth/v1',
      EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      EMAIL_UNSUBSCRIBE_KEY: opts.key ?? currentKey,
      ...(opts.prevKey ? { EMAIL_UNSUBSCRIBE_KEY_PREVIOUS: opts.prevKey } : {}),
      WEB_DIST: webDistDir,
    });
    const rt = new Runtime(createDb(pool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      entitlements: async () => (opts.entitled === false ? [] : ['full']),
    }).register({
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: INBOUND_DOMAIN }), ...emailQueries],
    });
    const ring = parseUnsubscribeKeyRing(cfg);
    const fakeMailer: MailProvider = {
      name: 'smtp',
      enabled: false,
      sendRetrySafety: 'never',
      async send() {
        return { status: 'accepted' };
      },
    };
    const app = createHttpApp({
      config: cfg,
      runtime: rt,
      store,
      authenticate: createAuthenticator(cfg, createDb(pool)),
      pool,
      aiEnabled: false,
      mailer: fakeMailer,
      broker: vault,
      unsubscribeKeyRing: ring,
    });
    return { app, ring };
  }

  async function drainCampaignMail(
    mailer: MailProvider,
    ring: UnsubscribeKeyRing,
    expectedOrgId?: string,
  ): Promise<number> {
    const jobs: MailJob[] = [];
    const fakeBoss = {
      async send(_queue: string, data: MailJob) {
        if (!expectedOrgId || data.orgId === expectedOrgId) {
          jobs.push(data);
        }
      },
    };
    await sweepMail(fakeBoss, workerDb, worker, mailer);
    for (const job of jobs) {
      await runMailJob(
        {
          runtime: worker,
          mailer,
          unsubscribeKeyRing: ring,
          templates: MAIL_TEMPLATES,
          publicUrl: 'https://app.ludy-test.example',
          apiPublicUrl: 'https://api.ludy-test.example',
          bounceDomain: INBOUND_DOMAIN,
          workerDb,
        },
        job,
      );
    }
    return jobs.length;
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
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    workerDb = createDb(workerPool);

    configureEmail({ spfInclude: null, deploymentFrom: 'noreply@ludy-test.example', complaintsSupported: true });
    vault = new CredentialVault([parseVaultKey(generateVaultKey())]);

    const registered = {
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: INBOUND_DOMAIN }), ...emailQueries],
    };
    api = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register({
      commands: [...registered.commands, orgPurgeCommand({ store })],
      queries: registered.queries,
    });
    webDistDir = mkdtempSync(join(tmpdir(), 'ludy-e8-web-'));
    writeFileSync(join(webDistDir, 'index.html'), '<!doctype html><title>Ludy</title>');
  });

  afterAll(async () => {
    if (webDistDir) rmSync(webDistDir, { recursive: true, force: true });
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('keeps click tracking off by default with zero link rewriting or open pixels, and aggregates delivered/bounced/complained/unsubscribed analytics', async () => {
    const owner = await seedOrg('E8Default');
    const member = await addMember(owner.orgId, 'member', 'member1');
    await verifyDomain(owner.orgId, owner.userId, 'e8-default.example.com');

    const status = await api.query<EmailMarketingStatus>('email.marketing.status', {}, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(status.setting.clickTrackingEnabled).toBe(false);

    // Members cannot change click tracking setting (even on a brand-new org with no setting row yet).
    await expect(
      api.execute('email.marketing_setting.update', { clickTrackingEnabled: true }, { actor: asUser(member.userId), orgId: owner.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Tin tức', preferenceText: 'Bản tin định kỳ', isDefault: true },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const topic2 = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Khuyến mãi', preferenceText: 'Ưu đãi tháng', isDefault: false },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const contacts: EmailContact[] = [];
    for (const em of ['d1@example.test', 'b1@example.test', 'c1@example.test', 'u1@example.test']) {
      contacts.push(
        await api.execute<EmailContact>(
          'email.contact.create',
          { email: em, name: em, topicIds: [topic.id, topic2.id], consentBasis: 'in_person' },
          { actor: asUser(owner.userId), orgId: owner.orgId },
        ),
      );
    }
    const list = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'E8 Default List' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute(
      'email.audience.members.add',
      { audienceId: list.id, contactPointIds: contacts.map((c) => c.id) },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const ctaUrl = 'https://product.example.com/launch?ref=default';
    const camp = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Default Off Campaign',
        topicId: topic.id,
        audienceId: list.id,
        locale: 'vi',
        fromLocalPart: 'news',
        subject: 'Ra mắt mới',
        preheader: 'Chi tiết bên trong',
        blocks: [
          { type: 'heading', level: 2, text: 'Xin chào {{recipient_name}}' },
          { type: 'button', label: 'Xem ngay', url: ctaUrl },
        ],
      },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute('email.campaign.submit', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.campaign.decide', { id: camp.id, decision: 'approved' }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.campaign.schedule', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });

    expect(await sweepEmailCampaigns(workerDb, worker)).toBe(1);

    const sentMails: OutboundMail[] = [];
    let seq = 0;
    const { app, ring } = buildHttpAndKeyRing();
    const mockMailer: MailProvider = {
      name: 'resend',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send(mail) {
        seq += 1;
        sentMails.push(mail);
        return { status: 'accepted', providerMessageId: `e8-def-${seq}` };
      },
    };
    expect(await drainCampaignMail(mockMailer, ring, owner.orgId)).toBe(4);
    expect(sentMails).toHaveLength(4);

    // Off by default: original URL preserved, zero /-/c/ links, zero campaign_link rows, and zero open-tracking pixels.
    for (const mail of sentMails) {
      expect(mail.html).toContain('https://product.example.com/launch?ref=default');
      expect(mail.html).not.toContain('/-/c/');
      expect(mail.html).not.toMatch(/<img\b/i);
      expect(mail.html).toContain('/-/u/');
    }
    const linkRows = await admin<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM ludy_email.campaign_link WHERE org_id = $1 AND campaign_id = $2`,
      [owner.orgId, camp.id],
    );
    expect(Number(linkRows[0]?.cnt)).toBe(0);

    // Record delivery, soft bounce, hard bounce, complaint, and unsubscribe_all (multi-topic opt_out should count once!).
    const msgRows = await admin<{ id: string; to_address: string; provider_message_id: string }>(
      `SELECT id, to_address, provider_message_id
         FROM ludy_kernel.mail_message
        WHERE org_id = $1 AND source = 'email.campaign' AND source_id = $2`,
      [owner.orgId, camp.id],
    );
    const byAddr = new Map(msgRows.map((m) => [m.to_address, m]));

    await processMailEvent(
      { runtime: worker, workerDb },
      {
        provider: 'resend',
        providerEventId: 'ev-d1',
        providerMessageId: byAddr.get('d1@example.test')!.provider_message_id,
        kind: 'delivered',
        occurredAt: new Date().toISOString(),
        detail: {},
      },
    );
    await processMailEvent(
      { runtime: worker, workerDb },
      {
        provider: 'resend',
        providerEventId: 'ev-u1-deliv',
        providerMessageId: byAddr.get('u1@example.test')!.provider_message_id,
        kind: 'delivered',
        occurredAt: new Date().toISOString(),
        detail: {},
      },
    );
    await processMailEvent(
      { runtime: worker, workerDb },
      {
        provider: 'resend',
        providerEventId: 'ev-b1-soft',
        providerMessageId: byAddr.get('b1@example.test')!.provider_message_id,
        kind: 'bounce_soft',
        occurredAt: new Date().toISOString(),
        detail: { smtp_code: '450' },
      },
    );
    await processMailEvent(
      { runtime: worker, workerDb },
      {
        provider: 'resend',
        providerEventId: 'ev-b1-hard',
        providerMessageId: byAddr.get('b1@example.test')!.provider_message_id,
        kind: 'bounce_hard',
        occurredAt: new Date().toISOString(),
        detail: { smtp_code: '550' },
      },
    );
    await processMailEvent(
      { runtime: worker, workerDb },
      {
        provider: 'resend',
        providerEventId: 'ev-c1-deliv',
        providerMessageId: byAddr.get('c1@example.test')!.provider_message_id,
        kind: 'delivered',
        occurredAt: new Date().toISOString(),
        detail: {},
      },
    );
    await processMailEvent(
      { runtime: worker, workerDb },
      {
        provider: 'resend',
        providerEventId: 'ev-c1-comp',
        providerMessageId: byAddr.get('c1@example.test')!.provider_message_id,
        kind: 'complaint',
        occurredAt: new Date().toISOString(),
        detail: {},
      },
    );

    // Unsubscribe u1@example.test via /-/u/:token with unsubscribe_all (writes 2 consent_event rows for 2 topics).
    const u1Mail = sentMails.find((m) => m.to === 'u1@example.test')!;
    const unsubMatch = /href="([^"]*\/-\/u\/([^"]+))"/.exec(u1Mail.html);
    expect(unsubMatch?.[2]).toBeTruthy();
    const unsubRes = await app.request(`/-/u/${unsubMatch![2]!}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=unsubscribe_all',
    });
    expect(unsubRes.status).toBe(200);

    const detail = await api.query<EmailCampaignDetail>('email.campaign.get', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    const analytics = await api.query<EmailCampaignAnalytics>('email.campaign.analytics', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(detail.analytics).toEqual(analytics);
    expect(analytics).toEqual({
      sentCount: 4,
      deliveredCount: 3, // d1, u1, and c1 (even after c1 later complained)
      bouncedCount: 1, // b1 distinct across soft + hard bounce
      hardBouncedCount: 1,
      softBouncedCount: 1,
      complainedCount: 1,
      unsubscribedCount: 1, // distinct contact point despite 2 topics opted out
      clickTrackingEnabled: false,
      totalClicks: 0,
      openTrackingEnabled: false,
      openCount: 0,
      links: [],
      replyCount: 0,
      replies: [],
    });
  });

  it('rewrites campaign links when click tracking is enabled, safely redirects /-/c/:token, blocks tampering/open-redirects/off-org/unentitled, supports key rotation, and cleans up on org_purge', async () => {
    const owner = await seedOrg('E8Tracking');
    await verifyDomain(owner.orgId, owner.userId, 'e8-track.example.com');

    const updatedSetting = await api.execute<EmailMarketingSetting>(
      'email.marketing_setting.update',
      { clickTrackingEnabled: true },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(updatedSetting.clickTrackingEnabled).toBe(true);

    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Sản phẩm', preferenceText: 'Cập nhật sản phẩm', isDefault: true },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const contact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'reader@example.test', name: 'Reader', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const list = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'E8 Tracking List' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute(
      'email.audience.members.add',
      { audienceId: list.id, contactPointIds: [contact.id] },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const primaryUrl = 'https://ludy.vn/pricing?plan=sme&utm_source=email';
    const expectedPrimaryUrl = 'https://ludy.vn/pricing?plan=sme&utm_source=email&utm_medium=email&utm_campaign=tracked-campaign';
    const promoUrl = 'https://ludy.vn/docs/guide';
    const expectedPromoUrl = 'https://ludy.vn/docs/guide?utm_source=ludy_email&utm_medium=email&utm_campaign=tracked-campaign';
    const camp = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Tracked Campaign',
        topicId: topic.id,
        audienceId: list.id,
        locale: 'vi',
        fromLocalPart: 'news',
        subject: 'Bảng giá mới',
        preheader: '',
        blocks: [
          { type: 'heading', level: 2, text: 'Chào {{recipient_name}}' },
          { type: 'button', label: 'Xem bảng giá', url: primaryUrl },
          { type: 'promo', badge: 'Mới', title: 'Hướng dẫn', body: 'Đọc ngay', buttonLabel: 'Tài liệu', buttonUrl: promoUrl },
        ],
      },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute('email.campaign.submit', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.campaign.decide', { id: camp.id, decision: 'approved' }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.campaign.schedule', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });

    expect(await sweepEmailCampaigns(workerDb, worker)).toBe(1);

    const sentMails: OutboundMail[] = [];
    const { app, ring } = buildHttpAndKeyRing();
    const mockMailer: MailProvider = {
      name: 'resend',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send(mail) {
        sentMails.push(mail);
        return { status: 'accepted', providerMessageId: 'e8-track-1' };
      },
    };
    expect(await drainCampaignMail(mockMailer, ring, owner.orgId)).toBe(1);
    const html = sentMails[0]!.html;
    const text = sentMails[0]!.text;

    // Outbound links rewritten in both HTML and plain-text bodies to /-/c/<token>; unsubscribe link untouched; no open pixel.
    expect(html).not.toContain('https://ludy.vn/pricing?plan=sme');
    expect(html).not.toContain('https://ludy.vn/docs/guide');
    expect(text).not.toContain('https://ludy.vn/pricing?plan=sme');
    expect(text).not.toContain('https://ludy.vn/docs/guide');
    expect(html).not.toMatch(/<img\b/i);
    const clickMatches = [...html.matchAll(/href="https:\/\/api\.ludy-test\.example\/-\/c\/([A-Za-z0-9_-]{162})"/g)];
    expect(clickMatches).toHaveLength(2);
    expect(text).toContain(`https://api.ludy-test.example/-/c/${clickMatches[0]![1]!}`);
    expect(text).toContain(`https://api.ludy-test.example/-/c/${clickMatches[1]![1]!}`);
    const unsubMatches = [...html.matchAll(/href="https:\/\/api\.ludy-test\.example\/-\/u\/([A-Za-z0-9_-]{140})"/g)];
    expect(unsubMatches.length).toBeGreaterThanOrEqual(1);
    expect(text).toContain(`https://api.ludy-test.example/-/u/${unsubMatches[0]![1]!}`);

    // Query parameter open-redirect attempts are ignored; redirect strictly returns recorded URL + security headers.
    const firstToken = clickMatches[0]![1]!;
    const secondToken = clickMatches[1]![1]!;
    const humanHeaders = {
      'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
    };
    const zaloInAppHeaders = {
      'user-agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36 Zalo android/240501 ZaloTheme/light',
    };
    const res1 = await app.request(`/-/c/${firstToken}?url=https://evil.example/phish&redirect=https://evil.example`, {
      headers: humanHeaders,
    });
    expect(res1.status).toBe(302);
    expect(res1.headers.get('location')).toBe(expectedPrimaryUrl);
    for (const [k, v] of Object.entries(EMAIL_CLICK_HEADERS)) {
      expect(res1.headers.get(k)).toBe(v);
    }

    const res2 = await app.request(`/-/c/${firstToken}`, { headers: zaloInAppHeaders });
    expect(res2.status).toBe(302);
    expect(res2.headers.get('location')).toBe(expectedPrimaryUrl);

    const resPromo = await app.request(`/-/c/${secondToken}`, { headers: humanHeaders });
    expect(resPromo.status).toBe(302);
    expect(resPromo.headers.get('location')).toBe(expectedPromoUrl);

    // Mail scanners, preview fetchers, and missing UA still receive a safe 302 redirect, without inflating click counts (#8199, C5).
    for (const botUa of [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/110.0.0.0 Edg/110.0.1587.63 SafeLinks',
      'Microsoft Office/16.0 (Windows NT 10.0; Microsoft Outlook 16.0.14326; Pro)',
      'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)',
      'facebookexternalhit/1.1',
      'Zalo-Bot/1.0',
      undefined,
    ]) {
      const botRes = await app.request(
        `/-/c/${firstToken}`,
        botUa !== undefined ? { headers: { 'user-agent': botUa } } : undefined,
      );
      expect(botRes.status).toBe(302);
      expect(botRes.headers.get('location')).toBe(expectedPrimaryUrl);
    }

    // MAC-tampered, non-canonical trailing Base64URL, garbage, unsubscribe token on /-/c/, unknown linkId, and forged arbitrary URL token -> 404.
    const midChar = firstToken.charAt(130);
    const tamperedMac = `${firstToken.slice(0, 130)}${midChar === 'A' ? 'B' : 'A'}${firstToken.slice(131)}`;
    const tamperedTail = `${firstToken.slice(0, -1)}${firstToken.endsWith('A') ? 'B' : 'A'}`;
    const unsubTok = signUnsubscribeToken(
      { orgId: owner.orgId, contactPointId: contact.id, topicId: topic.id, mailId: randomUUID() },
      ring,
    )!;
    const arbitraryUrlToken = signCampaignClickToken(
      {
        orgId: owner.orgId,
        campaignId: camp.id,
        linkId: randomUUID(),
        urlHash: createHash('sha256').update('https://evil.example/arbitrary', 'utf8').digest('hex'),
      },
      ring,
    )!;
    const expiredToken = signCampaignClickToken(
      {
        orgId: owner.orgId,
        campaignId: camp.id,
        linkId: randomUUID(),
        urlHash: createHash('sha256').update(primaryUrl, 'utf8').digest('hex'),
      },
      ring,
      Date.now() - 10_000,
      1,
    )!;

    for (const badToken of [tamperedMac, tamperedTail, 'not-a-valid-token', unsubTok, arbitraryUrlToken, expiredToken]) {
      const badRes = await app.request(`/-/c/${badToken}`);
      expect(badRes.status).toBe(404);
      expect(badRes.headers.get('location')).toBeNull();
      expect(badRes.headers.get('cache-control')).toBe('no-store');
      expect(badRes.headers.get('x-robots-tag')).toBe('noindex');
    }

    // Verify analytics shows totalClicks = 3 (2 on primaryUrl, 1 on promoUrl).
    const analytics1 = await api.query<EmailCampaignAnalytics>('email.campaign.analytics', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(analytics1.clickTrackingEnabled).toBe(true);
    expect(analytics1.totalClicks).toBe(3);
    expect(analytics1.links).toHaveLength(2);
    expect(analytics1.links.find((l) => l.targetUrl === expectedPrimaryUrl)?.clickCount).toBe(2);
    expect(analytics1.links.find((l) => l.targetUrl === expectedPrimaryUrl)?.lastClickedAt).not.toBeNull();
    expect(analytics1.links.find((l) => l.targetUrl === expectedPromoUrl)?.clickCount).toBe(1);

    // When email app is turned off, /-/c/:token returns opaque 404 and increments zero clicks.
    await api.execute('kernel.org.set_app', { module: 'email', enabled: false }, { actor: asUser(owner.userId), orgId: owner.orgId });
    const offRes = await app.request(`/-/c/${firstToken}`);
    expect(offRes.status).toBe(404);
    expect(offRes.headers.get('location')).toBeNull();
    await api.execute('kernel.org.set_app', { module: 'email', enabled: true }, { actor: asUser(owner.userId), orgId: owner.orgId });

    // Unentitled org returns opaque 404 and increments zero clicks.
    const { app: unentitledApp } = buildHttpAndKeyRing({ entitled: false });
    const unentRes = await unentitledApp.request(`/-/c/${firstToken}`);
    expect(unentRes.status).toBe(404);
    expect(unentRes.headers.get('location')).toBeNull();

    // Turning click tracking off stops counting clicks while still safely redirecting existing links.
    await api.execute('email.marketing_setting.update', { clickTrackingEnabled: false }, { actor: asUser(owner.userId), orgId: owner.orgId });
    const resPaused = await app.request(`/-/c/${firstToken}`);
    expect(resPaused.status).toBe(302);
    expect(resPaused.headers.get('location')).toBe(expectedPrimaryUrl);

    const analyticsAfterOff = await api.query<EmailCampaignAnalytics>('email.campaign.analytics', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(analyticsAfterOff.clickTrackingEnabled).toBe(false);
    expect(analyticsAfterOff.totalClicks).toBe(3);

    // Key rotation overlap: turning click tracking back on and rotating key still resolves old link and increments count.
    await api.execute('email.marketing_setting.update', { clickTrackingEnabled: true }, { actor: asUser(owner.userId), orgId: owner.orgId });
    const { app: rotatedApp } = buildHttpAndKeyRing({ key: nextKey, prevKey: currentKey });
    const rotatedRes = await rotatedApp.request(`/-/c/${firstToken}`, { headers: humanHeaders });
    expect(rotatedRes.status).toBe(302);
    expect(rotatedRes.headers.get('location')).toBe(expectedPrimaryUrl);

    const analyticsRotated = await api.query<EmailCampaignAnalytics>('email.campaign.analytics', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(analyticsRotated.totalClicks).toBe(4);

    // HEAD requests on /-/c/:token never increment click counts.
    const headRes = await rotatedApp.request(`/-/c/${firstToken}`, { method: 'HEAD' });
    expect(headRes.status).toBe(405);
    const analyticsAfterHead = await api.query<EmailCampaignAnalytics>('email.campaign.analytics', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(analyticsAfterHead.totalClicks).toBe(4);

    // Turning tracking on between dispatch (while off) and mail drain keeps queued messages consistent with dispatch.
    const queuedToggleOrg = await seedOrg('E8QueuedToggle');
    await verifyDomain(queuedToggleOrg.orgId, queuedToggleOrg.userId, 'e8-toggle.example.com');
    const toggleTopic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Thông báo', preferenceText: 'Thông báo hệ thống', isDefault: true },
      { actor: asUser(queuedToggleOrg.userId), orgId: queuedToggleOrg.orgId },
    );
    const toggleContact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'queued@example.test', name: 'Queued', topicIds: [toggleTopic.id], consentBasis: 'in_person' },
      { actor: asUser(queuedToggleOrg.userId), orgId: queuedToggleOrg.orgId },
    );
    const toggleList = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Toggle List' },
      { actor: asUser(queuedToggleOrg.userId), orgId: queuedToggleOrg.orgId },
    );
    await api.execute(
      'email.audience.members.add',
      { audienceId: toggleList.id, contactPointIds: [toggleContact.id] },
      { actor: asUser(queuedToggleOrg.userId), orgId: queuedToggleOrg.orgId },
    );
    const sharedBrandUrl = 'https://ludy.vn/promo?brand={{brand_name}}';
    const toggleCamp = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Snapshot Toggle',
        topicId: toggleTopic.id,
        audienceId: toggleList.id,
        locale: 'vi',
        fromLocalPart: 'news',
        subject: 'Kiểm tra snapshot',
        preheader: '',
        blocks: [{ type: 'button', label: 'Mở', url: sharedBrandUrl }],
      },
      { actor: asUser(queuedToggleOrg.userId), orgId: queuedToggleOrg.orgId },
    );
    await api.execute('email.campaign.submit', { id: toggleCamp.id }, { actor: asUser(queuedToggleOrg.userId), orgId: queuedToggleOrg.orgId });
    await api.execute('email.campaign.decide', { id: toggleCamp.id, decision: 'approved' }, { actor: asUser(queuedToggleOrg.userId), orgId: queuedToggleOrg.orgId });
    await api.execute('email.campaign.schedule', { id: toggleCamp.id }, { actor: asUser(queuedToggleOrg.userId), orgId: queuedToggleOrg.orgId });
    expect(await sweepEmailCampaigns(workerDb, worker)).toBe(1);
    // Flip setting on after dispatch, then drain queued mail.
    await api.execute('email.marketing_setting.update', { clickTrackingEnabled: true }, { actor: asUser(queuedToggleOrg.userId), orgId: queuedToggleOrg.orgId });
    const toggleMails: OutboundMail[] = [];
    expect(
      await drainCampaignMail(
        {
          name: 'resend',
          enabled: true,
          sendRetrySafety: 'idempotent',
          async send(mail) {
            toggleMails.push(mail);
            return { status: 'accepted', providerMessageId: 'e8-toggle-1' };
          },
        },
        ring,
        queuedToggleOrg.orgId,
      ),
    ).toBe(1);
    expect(toggleMails[0]!.html).not.toContain('/-/c/');
    expect(toggleMails[0]!.html).toContain('brand=Ludy');

    // Queued messages pinned to dispatched revision still resolve revision-1 campaign_link rows if campaign.revision bumps.
    const revUrl = 'https://ludy.vn/promo/rev1';
    const revCamp = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Revision Pin Campaign',
        topicId: toggleTopic.id,
        audienceId: toggleList.id,
        locale: 'vi',
        fromLocalPart: 'news',
        subject: 'Kiểm tra revision',
        preheader: '',
        blocks: [{ type: 'button', label: 'Xem ngay', url: revUrl }],
      },
      { actor: asUser(queuedToggleOrg.userId), orgId: queuedToggleOrg.orgId },
    );
    await api.execute('email.campaign.submit', { id: revCamp.id }, { actor: asUser(queuedToggleOrg.userId), orgId: queuedToggleOrg.orgId });
    await api.execute('email.campaign.decide', { id: revCamp.id, decision: 'approved' }, { actor: asUser(queuedToggleOrg.userId), orgId: queuedToggleOrg.orgId });
    await api.execute('email.campaign.schedule', { id: revCamp.id }, { actor: asUser(queuedToggleOrg.userId), orgId: queuedToggleOrg.orgId });
    expect(await sweepEmailCampaigns(workerDb, worker)).toBe(1);
    await admin(`UPDATE ludy_email.campaign SET revision = 2 WHERE org_id = $1 AND id = $2`, [queuedToggleOrg.orgId, revCamp.id]);
    const revMails: OutboundMail[] = [];
    expect(
      await drainCampaignMail(
        {
          name: 'resend',
          enabled: true,
          sendRetrySafety: 'idempotent',
          async send(mail) {
            revMails.push(mail);
            return { status: 'accepted', providerMessageId: 'e8-rev-1' };
          },
        },
        ring,
        queuedToggleOrg.orgId,
      ),
    ).toBe(1);
    const revMatch = /href="https:\/\/api\.ludy-test\.example\/-\/c\/([A-Za-z0-9_-]{162})"/.exec(revMails[0]!.html);
    expect(revMatch).not.toBeNull();
    expect(revMails[0]!.text).toContain(`https://api.ludy-test.example/-/c/${revMatch![1]!}`);
    const revClickRes = await rotatedApp.request(`/-/c/${revMatch![1]!}`, { headers: humanHeaders });
    expect(revClickRes.status).toBe(302);
    expect(revClickRes.headers.get('location')).toBe(
      'https://ludy.vn/promo/rev1?utm_source=ludy_email&utm_medium=email&utm_campaign=revision-pin-campaign',
    );
    const revAnalytics = await api.query<EmailCampaignAnalytics>('email.campaign.analytics', { id: revCamp.id }, { actor: asUser(queuedToggleOrg.userId), orgId: queuedToggleOrg.orgId });
    expect(revAnalytics.totalClicks).toBe(1);
    expect(revAnalytics.links[0]?.revision).toBe(1);

    // Org purge cleans up ludy_email.campaign_link cleanly.
    const dayMs = 86_400_000;
    const cAdmin = new pg.Client({ connectionString: adminUrl });
    await cAdmin.connect();
    try {
      await cAdmin.query('BEGIN');
      await cAdmin.query('SET LOCAL session_replication_role = replica');
      await cAdmin.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [owner.orgId]);
      await cAdmin.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          owner.orgId,
          new Date(Date.now() - 36 * dayMs),
          owner.userId,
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
    const purgeLogs: string[] = [];
    const purgeCode = await runOrgPurge(
      { runtime: worker, minDays: 30, log: (l) => purgeLogs.push(l), error: (l) => purgeLogs.push(l) },
      [owner.orgId, '--reason', 'E8 analytics org_purge check'],
    );
    expect(purgeCode, purgeLogs.join('\n')).toBe(0);
    const remaining = await admin<{ cnt: string }>(
      `SELECT (SELECT count(*) FROM ludy_email.campaign_link WHERE org_id = $1)::text AS cnt`,
      [owner.orgId],
    );
    expect(Number(remaining[0]?.cnt ?? '-1')).toBe(0);
  });
});
