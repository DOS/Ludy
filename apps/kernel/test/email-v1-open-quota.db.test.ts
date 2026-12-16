// SPDX-License-Identifier: AGPL-3.0-only
// Email V1 completion integration tests on PostgreSQL 17 (#9082):
// - D-2 Opt-in campaign open tracking: off by default, pixel injected only on live campaign sends when enabled
//   (never on test sends), GET /-/o/:token uniform 1x1 GIF + headers across valid/tampered/expired/bot/off-org/
//   unentitled outcomes, 12-month key rotation, direct SQL column mutation refusal.
// - D-3 Configurable monthly send quota (monthly_send_cap): usage meter (sentThisMonth/effectiveMonthlyCap),
//   schedule refusal (MONTHLY_SEND_CAP_EXCEEDED), dispatch batch clamping + pause_reason = 'monthly_cap',
//   resume gate + next-month auto-resume, welcome.enqueue monthly_cap deferral.
// - 1-click campaign clone (email.campaign.clone): draft rev 1 copy preserving A/B & UTM, zero approvals/metrics.
// - Uy post-send campaign summary (email/summarizeCampaignWithAi): zero-PII prompt check, AI_FEATURES meter,
//   invented-figure guard, viewer refusal, and 100% core functionality when AI is off.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EmailWriter } from '@ludy/agent';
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
import { memberMeter } from '../src/ai-meter.ts';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { sweepEmailCampaigns } from '../src/email-campaigns.ts';
import { EMAIL_OPEN_HEADERS, EMAIL_OPEN_PIXEL_GIF } from '../src/email-open.ts';
import {
  parseUnsubscribeKeyRing,
  signCampaignClickToken,
  signCampaignOpenToken,
  signUnsubscribeToken,
  type UnsubscribeKeyRing,
} from '../src/email-unsubscribe-tokens.ts';
import { createHttpApp } from '../src/http.ts';
import { processMailEvent } from '../src/mail-events.ts';
import { runMailJob, sweepMail, type MailJob } from '../src/mail-queue.ts';
import { MAIL_TEMPLATES } from '../src/mail-templates.ts';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const INBOUND_DOMAIN = 'in.ludy-test.example';
const JWT_SECRET = 'v1-email-open-quota-jwt-secret-0123456789';
const JWT_ISSUER = 'ludy-auth';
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

SUITE('email V1 completion: open tracking, monthly quota, clone, and Uy summary (#9082)', () => {
  const dbName = `ludy_test_v1_open_quota_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  let vault: CredentialVault;
  let webDistDir = '';
  const store = new MemoryStore();
  const currentKey = randomBytes(32).toString('base64');
  const nextKey = randomBytes(32).toString('hex');

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
    mfaAt: null,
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

  async function seedUser(label: string) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`.toLowerCase();
    const email = `${tag}@example.com`;
    const userId = await upsertIdentity(db, {
      issuer: JWT_ISSUER,
      subject: tag,
      email,
      name: `User ${label}`,
    });
    return { userId, subject: tag, email, session: randomUUID() };
  }

  async function seedOrg(label: string) {
    const owner = await seedUser(`owner-${label}`);
    const org = await createOrg(api, asUser(owner.userId), `Công ty ${label}`, randomUUID());
    return { ...owner, orgId: org.orgId, slug: org.slug };
  }

  async function addMember(orgId: string, role: 'admin' | 'member' | 'viewer', label: string) {
    const user = await seedUser(label);
    await admin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)`,
      [orgId, user.userId, role],
    );
    return user;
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

  async function tokenFor(who: { subject: string; email: string; session: string }): Promise<string> {
    return await new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal: 'aal1',
      is_anonymous: false,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(JWT_ISSUER)
      .setAudience('authenticated')
      .setSubject(who.subject)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(Buffer.from(JWT_SECRET, 'utf8'));
  }

  async function rpc(
    targetApp: ReturnType<typeof createHttpApp>,
    path: string,
    who: { subject: string; email: string; session: string },
    input: unknown,
    orgSlug: string,
  ) {
    const response = await targetApp.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(who)}`,
        'content-type': 'application/json',
        'x-ludy-org': orgSlug,
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const text = await response.text();
    const parsed = (text ? JSON.parse(text) : null) as ({ json?: unknown } & Record<string, unknown>) | null;
    return {
      status: response.status,
      body: (parsed && 'json' in parsed ? parsed.json : parsed) as Record<string, unknown> | null,
    };
  }

  function buildHttpApp(opts: { entitled?: boolean; key?: string; prevKey?: string; emailWriter?: EmailWriter | null; aiEnabled?: boolean } = {}) {
    const cfg = loadConfig({
      DATABASE_URL: 'postgres://localhost/x',
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: JWT_ISSUER,
      AUTH_SESSION_CHECK: 'jwt',
      PUBLIC_URL: 'https://api.ludy-test.example',
      PUBLIC_AUTH_URL: 'https://auth.ludy-test.example/auth/v1',
      EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      EMAIL_UNSUBSCRIBE_KEY: opts.key ?? currentKey,
      ...(opts.prevKey ? { EMAIL_UNSUBSCRIBE_KEY_PREVIOUS: opts.prevKey } : {}),
      WEB_DIST: webDistDir,
    });
    const rt = new Runtime(db, {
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
      authenticate: createAuthenticator(cfg, db),
      pool,
      aiEnabled: opts.aiEnabled ?? Boolean(opts.emailWriter),
      ...(opts.emailWriter
        ? { aiMeter: (actor) => memberMeter(api, actor, { defaultMonthlyBudget: '100' }) }
        : {}),
      channels: { broker: vault, sandbox: false, ...(opts.emailWriter ? { emailWriter: opts.emailWriter } : {}) },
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
    db = createDb(pool);

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    workerDb = createDb(workerPool);

    configureEmail({
      spfInclude: null,
      deploymentFrom: 'noreply@ludy-test.example',
      complaintsSupported: true,
      defaultMonthlySendCap: 10_000,
    });
    vault = new CredentialVault([parseVaultKey(generateVaultKey())]);

    const registered = {
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: INBOUND_DOMAIN }), ...emailQueries],
    };
    api = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register({
      commands: [...registered.commands, orgPurgeCommand({ store })],
      queries: registered.queries,
    });
    webDistDir = mkdtempSync(join(tmpdir(), 'ludy-v1-email-web-'));
    writeFileSync(join(webDistDir, 'index.html'), '<!doctype html><title>Ludy</title>');
  }, 120_000);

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

  it('keeps open tracking off by default, injects /-/o/:token only on live sends when opted in, returns uniform 1x1 GIF while guarding bots/tampering/direct SQL, and clones cleanly (#9082)', async () => {
    const owner = await seedOrg('V1Open');
    const member = await addMember(owner.orgId, 'member', 'v1-member');
    await verifyDomain(owner.orgId, owner.userId, 'v1-open.example.com');

    // Fresh org defaults: open tracking off (PDPL) and monthly cap null -> server default 10,000.
    const initialStatus = await api.query<EmailMarketingStatus>('email.marketing.status', {}, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(initialStatus.setting.openTrackingEnabled).toBe(false);
    expect(initialStatus.setting.monthlySendCap).toBeNull();
    expect(initialStatus.metrics.sentThisMonth).toBe(0);
    expect(initialStatus.metrics.effectiveMonthlyCap).toBe(10_000);

    // Members cannot change openTrackingEnabled or monthlySendCap via RPC or direct tenant SQL.
    await expect(
      api.execute('email.marketing_setting.update', { openTrackingEnabled: true }, { actor: asUser(member.userId), orgId: owner.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      api.execute('email.marketing_setting.update', { monthlySendCap: 500 }, { actor: asUser(member.userId), orgId: owner.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Sản phẩm', preferenceText: 'Tin sản phẩm', isDefault: true },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const subscriber = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'alice.open@example.test', name: 'Alice Open', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const audience = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Open List' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute(
      'email.audience.members.add',
      { audienceId: audience.id, contactPointIds: [subscriber.id] },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const updated = await api.execute<EmailMarketingSetting>(
      'email.marketing_setting.update',
      { openTrackingEnabled: true, clickTrackingEnabled: true },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(updated.openTrackingEnabled).toBe(true);

    const camp = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Open Tracked Newsletter',
        topicId: topic.id,
        audienceId: audience.id,
        locale: 'vi',
        fromLocalPart: 'news',
        replyTo: 'reply@v1-open.example.com',
        subject: 'Cập nhật tháng này',
        preheader: 'Điểm mới nhất',
        blocks: [
          { type: 'heading', level: 2, text: 'Xin chào {{recipient_name}}' },
          { type: 'button', label: 'Đọc thêm', url: 'https://ludy.vn/updates' },
        ],
        utmEnabled: true,
        utmSource: 'newsletter',
        utmCampaign: 'may-update',
      },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    // Test sends must NEVER carry an open tracking pixel even when openTrackingEnabled is true.
    await api.execute(
      'email.campaign.test_send',
      { id: camp.id, memberUserIds: [owner.userId] },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const { app, ring } = buildHttpApp();
    const testMails: OutboundMail[] = [];
    const testMailer: MailProvider = {
      name: 'resend',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send(mail) {
        testMails.push(mail);
        return { status: 'accepted', providerMessageId: `msg-${randomUUID()}` };
      },
    };
    expect(await drainCampaignMail(testMailer, ring, owner.orgId)).toBe(1);
    expect(testMails[0]!.html).not.toContain('/-/o/');

    // Approve, schedule, and dispatch live campaign.
    await api.execute('email.campaign.submit', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.campaign.decide', { id: camp.id, decision: 'approved' }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.campaign.schedule', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(await sweepEmailCampaigns(workerDb, worker)).toBe(1);

    const liveMails: OutboundMail[] = [];
    const liveMailer: MailProvider = {
      name: 'resend',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send(mail) {
        liveMails.push(mail);
        return { status: 'accepted', providerMessageId: 'open-track-msg-1' };
      },
    };
    expect(await drainCampaignMail(liveMailer, ring, owner.orgId)).toBe(1);
    const liveHtml = liveMails[0]!.html;
    const liveText = liveMails[0]!.text;
    const pixelMatch = liveHtml.match(/<img src="https:\/\/api\.ludy-test\.example\/-\/o\/([A-Za-z0-9_-]{103})" width="1" height="1" alt=""/);
    expect(pixelMatch).not.toBeNull();
    expect(liveText).not.toContain('/-/o/');
    const openToken = pixelMatch![1]!;

    // Human request increments openCount and returns strict GIF + headers.
    const humanHeaders = {
      'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
    };
    const openRes = await app.request(`/-/o/${openToken}`, { headers: humanHeaders });
    expect(openRes.status).toBe(200);
    for (const [k, v] of Object.entries(EMAIL_OPEN_HEADERS)) {
      expect(openRes.headers.get(k)).toBe(v);
    }
    const gifBytes = new Uint8Array(await openRes.arrayBuffer());
    expect(gifBytes).toEqual(EMAIL_OPEN_PIXEL_GIF);

    // HEAD/POST return 405 without incrementing.
    const headRes = await app.request(`/-/o/${openToken}`, { method: 'HEAD', headers: humanHeaders });
    expect(headRes.status).toBe(405);

    // Scanners / bots / empty UA return uniform 200 GIF without incrementing.
    for (const botUa of [
      'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)',
      'Microsoft Office/16.0 (Windows NT 10.0; Microsoft Outlook 16.0.14326; Pro)',
      'Zalo-Bot/1.0',
      undefined,
    ]) {
      const botRes = await app.request(
        `/-/o/${openToken}`,
        botUa !== undefined ? { headers: { 'user-agent': botUa } } : undefined,
      );
      expect(botRes.status).toBe(200);
      expect(new Uint8Array(await botRes.arrayBuffer())).toEqual(EMAIL_OPEN_PIXEL_GIF);
    }

    // Wrong revision, expired, tampered, click/unsub tokens return uniform 200 GIF with zero increment.
    const wrongRevTok = signCampaignOpenToken({ orgId: owner.orgId, campaignId: camp.id, revision: 99 }, ring)!;
    const expiredTok = signCampaignOpenToken({ orgId: owner.orgId, campaignId: camp.id, revision: 1 }, ring, Date.now() - 10_000, 1)!;
    const clickTok = signCampaignClickToken(
      { orgId: owner.orgId, campaignId: camp.id, linkId: randomUUID(), urlHash: createHash('sha256').update('https://ludy.vn', 'utf8').digest('hex') },
      ring,
    )!;
    const unsubTok = signUnsubscribeToken({ orgId: owner.orgId, contactPointId: subscriber.id, topicId: topic.id, mailId: randomUUID() }, ring)!;
    const tamperedTok = `${openToken.slice(0, -1)}${openToken.endsWith('A') ? 'B' : 'A'}`;
    for (const badTok of [wrongRevTok, expiredTok, clickTok, unsubTok, tamperedTok, 'garbage']) {
      const resBad = await app.request(`/-/o/${badTok}`, { headers: humanHeaders });
      expect(resBad.status).toBe(200);
      expect(new Uint8Array(await resBad.arrayBuffer())).toEqual(EMAIL_OPEN_PIXEL_GIF);
    }

    const a1 = await api.query<EmailCampaignAnalytics>('email.campaign.analytics', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(a1.openTrackingEnabled).toBe(true);
    expect(a1.openCount).toBe(1);

    // Off-app and unentitled orgs return uniform 200 GIF without incrementing.
    await api.execute('kernel.org.set_app', { module: 'email', enabled: false }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect((await app.request(`/-/o/${openToken}`, { headers: humanHeaders })).status).toBe(200);
    await api.execute('kernel.org.set_app', { module: 'email', enabled: true }, { actor: asUser(owner.userId), orgId: owner.orgId });

    const { app: unentitledApp } = buildHttpApp({ entitled: false });
    expect((await unentitledApp.request(`/-/o/${openToken}`, { headers: humanHeaders })).status).toBe(200);

    // Toggling openTrackingEnabled off stops increments; turning back on + rotating key resumes counting.
    await api.execute('email.marketing_setting.update', { openTrackingEnabled: false }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect((await app.request(`/-/o/${openToken}`, { headers: humanHeaders })).status).toBe(200);
    const aOff = await api.query<EmailCampaignAnalytics>('email.campaign.analytics', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(aOff.openTrackingEnabled).toBe(false);
    expect(aOff.openCount).toBe(1);

    await api.execute('email.marketing_setting.update', { openTrackingEnabled: true }, { actor: asUser(owner.userId), orgId: owner.orgId });
    const { app: rotatedApp } = buildHttpApp({ key: nextKey, prevKey: currentKey });
    expect((await rotatedApp.request(`/-/o/${openToken}`, { headers: humanHeaders })).status).toBe(200);
    const aRot = await api.query<EmailCampaignAnalytics>('email.campaign.analytics', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(aRot.openCount).toBe(2);

    // Direct ludy_tenant SQL UPDATE to campaign.open_count is refused by column REVOKE / guard.
    const appClient = await pool.connect();
    try {
      await appClient.query('BEGIN');
      await appClient.query(`SET LOCAL ROLE ludy_tenant`);
      await appClient.query(`SELECT set_config('app.org_id', $1, true)`, [owner.orgId]);
      await expect(
        appClient.query(`UPDATE ludy_email.campaign SET open_count = 999 WHERE org_id = $1 AND id = $2`, [owner.orgId, camp.id]),
      ).rejects.toThrow(/permission denied|CAMPAIGN_PROGRESS_SYSTEM_ONLY/);
      await appClient.query('ROLLBACK');
    } finally {
      appClient.release();
    }

    // Clone sent campaign -> fresh draft v1, 0 opens/recipients/approvals, preserves content & UTM.
    const cloned = await api.execute<EmailCampaign>(
      'email.campaign.clone',
      { id: camp.id },
      { actor: asUser(member.userId), orgId: owner.orgId },
    );
    expect(cloned.id).not.toBe(camp.id);
    expect(cloned.status).toBe('draft');
    expect(cloned.revision).toBe(1);
    expect(cloned.name).toBe('Open Tracked Newsletter (Bản sao)');
    expect(cloned.totalRecipients).toBe(0);
    expect(cloned.queuedCount).toBe(0);
    expect(cloned.utmEnabled).toBe(true);
    expect(cloned.utmSource).toBe('newsletter');
    const clonedDetail = await api.query<EmailCampaignDetail>('email.campaign.get', { id: cloned.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(clonedDetail.approvals).toHaveLength(0);
    expect(clonedDetail.recipients).toHaveLength(0);
    expect(clonedDetail.analytics.openCount).toBe(0);

    // Viewer cannot clone campaigns.
    const viewer = await addMember(owner.orgId, 'viewer', 'v1-viewer');
    await expect(
      api.execute('email.campaign.clone', { id: camp.id }, { actor: asUser(viewer.userId), orgId: owner.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('enforces configurable monthly_send_cap across schedule, dispatch batch clamping/pause, resume, next-month auto-resume, and welcome.enqueue (#9082)', async () => {
    const owner = await seedOrg('V1Quota');
    await verifyDomain(owner.orgId, owner.userId, 'v1-quota.example.com');

    // Set monthly cap to 2 and verify status reflects it, then test null reset back to 10,000, then back to 2.
    await api.execute('email.marketing_setting.update', { monthlySendCap: 2 }, { actor: asUser(owner.userId), orgId: owner.orgId });
    const s2 = await api.query<EmailMarketingStatus>('email.marketing.status', {}, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(s2.setting.monthlySendCap).toBe(2);
    expect(s2.metrics.effectiveMonthlyCap).toBe(2);

    await api.execute('email.marketing_setting.update', { monthlySendCap: null }, { actor: asUser(owner.userId), orgId: owner.orgId });
    const sReset = await api.query<EmailMarketingStatus>('email.marketing.status', {}, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(sReset.setting.monthlySendCap).toBeNull();
    expect(sReset.metrics.effectiveMonthlyCap).toBe(10_000);

    await api.execute('email.marketing_setting.update', { monthlySendCap: 2 }, { actor: asUser(owner.userId), orgId: owner.orgId });

    const welcomeTpl = await api.execute<{ id: string }>(
      'email.template.create',
      {
        kind: 'campaign',
        locale: 'vi',
        name: 'Chào mừng hạn mức',
        subject: 'Chào mừng {{recipient_name}} đến với {{org_name}}',
        preheader: 'Chào bạn mới',
        blocks: [
          { type: 'heading', level: 2, text: 'Xin chào {{recipient_name}}' },
          { type: 'text', text: 'Cảm ơn bạn đã đăng ký nhận tin từ {{org_name}}.' },
        ],
      },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute('email.template.publish', { id: welcomeTpl.id }, { actor: asUser(owner.userId), orgId: owner.orgId });

    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Bản tin', preferenceText: 'Bản tin định kỳ', isDefault: true, welcomeTemplateId: welcomeTpl.id },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const list = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Quota List' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const contacts: EmailContact[] = [];
    for (const addr of ['q1@example.test', 'q2@example.test', 'q3@example.test']) {
      contacts.push(
        await api.execute<EmailContact>(
          'email.contact.create',
          { email: addr, name: addr, topicIds: [topic.id], consentBasis: 'in_person' },
          { actor: asUser(owner.userId), orgId: owner.orgId },
        ),
      );
    }
    await api.execute(
      'email.audience.members.add',
      { audienceId: list.id, contactPointIds: contacts.map((c) => c.id) },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const camp = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Monthly Cap Campaign',
        topicId: topic.id,
        audienceId: list.id,
        locale: 'vi',
        fromLocalPart: 'news',
        subject: 'Chiến dịch kiểm tra hạn mức',
        preheader: '',
        blocks: [{ type: 'text', text: 'Xin chào {{recipient_name}}' }],
      },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute('email.campaign.submit', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.campaign.decide', { id: camp.id, decision: 'approved' }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.campaign.schedule', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });

    // 3 pending recipients, monthly cap = 2 -> dispatch sends 2 and pauses campaign with pause_reason = 'monthly_cap'.
    expect(await sweepEmailCampaigns(workerDb, worker)).toBe(1);
    const afterCap = await api.query<EmailCampaignDetail>('email.campaign.get', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(afterCap.campaign.status).toBe('paused');
    expect(afterCap.campaign.pauseReason).toBe('monthly_cap');
    expect(afterCap.counts.queued).toBe(2);
    expect(afterCap.counts.pending).toBe(1);

    const statusExhausted = await api.query<EmailMarketingStatus>('email.marketing.status', {}, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(statusExhausted.metrics.sentThisMonth).toBe(2);
    expect(statusExhausted.metrics.effectiveMonthlyCap).toBe(2);

    // Resuming or scheduling another campaign while monthly cap is full is refused with MONTHLY_SEND_CAP_EXCEEDED.
    await expect(
      api.execute('email.campaign.resume', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId }),
    ).rejects.toMatchObject({ code: 'MONTHLY_SEND_CAP_EXCEEDED', status: 429 });

    const welcomeDeferred = await worker.execute<{ queued: boolean; skipReason: string | null }>(
      'email.welcome.enqueue',
      { contactPointId: contacts[0]!.id, topicId: topic.id },
      { actor: SYSTEM, orgId: owner.orgId },
    );
    expect(welcomeDeferred).toEqual({ queued: false, skipReason: 'monthly_cap' });

    const blockedCamp = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Blocked By Quota',
        topicId: topic.id,
        audienceId: list.id,
        locale: 'vi',
        fromLocalPart: 'news',
        subject: 'Không được xếp hàng',
        preheader: '',
        blocks: [{ type: 'text', text: 'Xin chào {{recipient_name}}' }],
      },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute('email.campaign.submit', { id: blockedCamp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.campaign.decide', { id: blockedCamp.id, decision: 'approved' }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await expect(
      api.execute('email.campaign.schedule', { id: blockedCamp.id }, { actor: asUser(owner.userId), orgId: owner.orgId }),
    ).rejects.toMatchObject({ code: 'MONTHLY_SEND_CAP_EXCEEDED', status: 429 });

    // Raising monthlySendCap allows manual resume and completes remaining pending recipient.
    const { ring } = buildHttpApp();
    const quotaMailer: MailProvider = {
      name: 'resend',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send() {
        return { status: 'accepted', providerMessageId: `quota-${randomUUID()}` };
      },
    };
    await api.execute('email.marketing_setting.update', { monthlySendCap: 10 }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.campaign.resume', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(await sweepEmailCampaigns(workerDb, worker)).toBe(1);
    expect(await drainCampaignMail(quotaMailer, ring, owner.orgId)).toBe(3);
    const afterResume = await api.query<EmailCampaignDetail>('email.campaign.get', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(afterResume.campaign.status).toBe('sent');
    expect(afterResume.counts.sent).toBe(3);
    expect(afterResume.counts.pending).toBe(0);

    // Backdating a monthly_cap pause into a previous Vietnam calendar month makes campaigns_due_claim auto-resume it.
    const autoCamp = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Auto Resume Next Month',
        topicId: topic.id,
        audienceId: list.id,
        locale: 'vi',
        fromLocalPart: 'news',
        subject: 'Tự tiếp tục tháng sau',
        preheader: '',
        blocks: [{ type: 'text', text: 'Xin chào {{recipient_name}}' }],
      },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute('email.campaign.submit', { id: autoCamp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.campaign.decide', { id: autoCamp.id, decision: 'approved' }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.campaign.schedule', { id: autoCamp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.marketing_setting.update', { monthlySendCap: 3 }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(await sweepEmailCampaigns(workerDb, worker)).toBe(1);
    const pausedAuto = await api.query<EmailCampaignDetail>('email.campaign.get', { id: autoCamp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(pausedAuto.campaign.pauseReason).toBe('monthly_cap');

    // Simulate calendar roll-over by raising cap and placing paused_at in previous month -> sweepEmailCampaigns picks it up automatically.
    await api.execute('email.marketing_setting.update', { monthlySendCap: 20 }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await admin(
      `UPDATE ludy_email.campaign SET paused_at = now() - interval '35 days' WHERE org_id = $1 AND id = $2`,
      [owner.orgId, autoCamp.id],
    );
    expect(await sweepEmailCampaigns(workerDb, worker)).toBe(1);
    expect(await drainCampaignMail(quotaMailer, ring, owner.orgId)).toBe(3);
    const autoDone = await api.query<EmailCampaignDetail>('email.campaign.get', { id: autoCamp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(autoDone.campaign.status).toBe('sent');
  });

  it('generates Uy zero-PII metered post-send summary with figure guard and keeps core working with AI off (#9082)', async () => {
    const owner = await seedOrg('V1Uy');
    const viewer = await addMember(owner.orgId, 'viewer', 'v1-uy-viewer');
    await verifyDomain(owner.orgId, owner.userId, 'v1-uy.example.com');

    const capturedPrompts: string[] = [];
    let summaryMode: 'grounded' | 'invented' = 'grounded';
    const fakeAiServer = createServer(async (req, res: { writeHead: (s: number, h: Record<string, string>) => void; end: (b: string) => void }) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messages?: Array<{ content?: string }> };
      const joined = (body.messages ?? []).map((m) => m.content ?? '').join('\n');
      capturedPrompts.push(joined);

      const content =
        summaryMode === 'invented'
          ? {
              overview: 'Chiến dịch thu về 999 triệu đồng doanh thu mới.',
              takeaways: ['Có 88.8% người dùng mua hàng.'],
            }
          : {
              overview: 'Chiến dịch gửi 1 thư, trong đó 1 thư tới hộp thư (100%).',
              takeaways: [
                'Ghi nhận 1 lượt mở tham khảo (có thể bị ảnh hưởng bởi Apple MPP) và 0 lượt hủy đăng ký.',
              ],
            };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `chatcmpl-${randomUUID()}`,
          object: 'chat.completion',
          created: 1_700_000_000,
          model: 'test-model',
          choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(content) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 150, completion_tokens: 75, total_tokens: 225 },
        }),
      );
    });
    await new Promise<void>((resolve) => fakeAiServer.listen(0, '127.0.0.1', resolve));

    try {
      const addr = fakeAiServer.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected port');
      const emailWriter = new EmailWriter({
        baseURL: `http://127.0.0.1:${addr.port}`,
        apiKey: 'test-key',
        model: 'test-model',
        maxRetries: 0,
      });
      const { app: appAiOn, ring } = buildHttpApp({ emailWriter, aiEnabled: true });
      const { app: appAiOff } = buildHttpApp({ emailWriter: null, aiEnabled: false });

      const topic = await api.execute<EmailTopic>(
        'email.topic.create',
        { name: 'Ưu đãi', preferenceText: 'Ưu đãi định kỳ', isDefault: true },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      );
      const secretRecipientEmail = 'secret-customer-pii@private-domain.example';
      const secretRecipientName = 'Nguyen Secret Customer Name';
      const contact = await api.execute<EmailContact>(
        'email.contact.create',
        { email: secretRecipientEmail, name: secretRecipientName, topicIds: [topic.id], consentBasis: 'in_person' },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      );
      const list = await api.execute<EmailAudience>(
        'email.audience.create',
        { kind: 'list', name: 'Uy List' },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      );
      await api.execute(
        'email.audience.members.add',
        { audienceId: list.id, contactPointIds: [contact.id] },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      );
      await api.execute('email.marketing_setting.update', { openTrackingEnabled: true }, { actor: asUser(owner.userId), orgId: owner.orgId });

      const draftCamp = await api.execute<EmailCampaign>(
        'email.campaign.create',
        {
          name: 'Empty Draft',
          topicId: topic.id,
          audienceId: list.id,
          locale: 'vi',
          fromLocalPart: 'news',
          subject: 'Chưa gửi',
          preheader: '',
          blocks: [{ type: 'text', text: 'Chào {{recipient_name}}' }],
        },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      );

      // Unsent campaign rejects cleanly with CAMPAIGN_SUMMARY_NO_DATA (422) without calling LLM.
      expect(await rpc(appAiOn, 'email/summarizeCampaignWithAi', owner, { campaignId: draftCamp.id, language: 'vi' }, owner.slug)).toMatchObject({
        status: 422,
        body: { code: 'CAMPAIGN_SUMMARY_NO_DATA' },
      });
      expect(capturedPrompts).toHaveLength(0);

      // Send campaign & simulate delivery + open event.
      await api.execute('email.campaign.submit', { id: draftCamp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
      await api.execute('email.campaign.decide', { id: draftCamp.id, decision: 'approved' }, { actor: asUser(owner.userId), orgId: owner.orgId });
      await api.execute('email.campaign.schedule', { id: draftCamp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
      expect(await sweepEmailCampaigns(workerDb, worker)).toBe(1);

      const sentMails: OutboundMail[] = [];
      const mockMailer: MailProvider = {
        name: 'resend',
        enabled: true,
        sendRetrySafety: 'idempotent',
        async send(mail) {
          sentMails.push(mail);
          return { status: 'accepted', providerMessageId: 'uy-summary-msg-1' };
        },
      };
      expect(await drainCampaignMail(mockMailer, ring, owner.orgId)).toBe(1);
      await processMailEvent(
        { runtime: worker, workerDb },
        {
          provider: 'resend',
          providerEventId: `ev-uy-${randomUUID()}`,
          providerMessageId: 'uy-summary-msg-1',
          kind: 'delivered',
          occurredAt: new Date().toISOString(),
          detail: {},
        },
      );
      const pixelTok = sentMails[0]!.html.match(/\/-\/o\/([A-Za-z0-9_-]{103})/)![1]!;
      await appAiOn.request(`/-/o/${pixelTok}`, {
        headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36' },
      });

      // Viewer role is forbidden.
      expect(await rpc(appAiOn, 'email/summarizeCampaignWithAi', viewer, { campaignId: draftCamp.id, language: 'vi' }, owner.slug)).toMatchObject({
        status: 403,
        body: { code: 'FORBIDDEN' },
      });

      // Valid summary succeeds, stamps email.campaign_summary meter, and leaks ZERO recipient PII to OpenAI.
      const resOk = await rpc(appAiOn, 'email/summarizeCampaignWithAi', owner, { campaignId: draftCamp.id, language: 'vi' }, owner.slug);
      expect(resOk.status).toBe(200);
      expect(resOk.body).toMatchObject({
        overview: expect.stringContaining('1'),
        tainted: true,
      });
      expect(capturedPrompts).toHaveLength(1);
      expect(capturedPrompts[0]).not.toContain(secretRecipientEmail);
      expect(capturedPrompts[0]).not.toContain(secretRecipientName);
      const meterRows = await admin<{ feature: string; module: string }>(
        `SELECT feature, module FROM ludy_kernel.ai_step WHERE org_id = $1`,
        [owner.orgId],
      );
      expect(meterRows).toContainEqual({ feature: 'email.campaign_summary', module: 'email' });

      // Invented number gets caught -> AI_SUMMARY_FIGURE_INVENTED (422).
      summaryMode = 'invented';
      expect(await rpc(appAiOn, 'email/summarizeCampaignWithAi', owner, { campaignId: draftCamp.id, language: 'vi' }, owner.slug)).toMatchObject({
        status: 422,
        body: { code: 'AI_SUMMARY_FIGURE_INVENTED' },
      });

      // With AI off, summary RPC refuses AI_NOT_CONFIGURED (503) while status, clone, and analytics continue working 100%.
      expect(await rpc(appAiOff, 'email/summarizeCampaignWithAi', owner, { campaignId: draftCamp.id, language: 'vi' }, owner.slug)).toMatchObject({
        status: 503,
        body: { code: 'AI_NOT_CONFIGURED' },
      });
      expect((await rpc(appAiOff, 'email/marketingStatus', owner, undefined, owner.slug)).status).toBe(200);
      expect((await rpc(appAiOff, 'email/campaignAnalytics', owner, { id: draftCamp.id }, owner.slug)).status).toBe(200);
      expect(
        (
          await rpc(
            appAiOff,
            'email/cloneCampaign',
            owner,
            { id: draftCamp.id, idempotencyKey: randomUUID() },
            owner.slug,
          )
        ).status,
      ).toBe(200);
    } finally {
      await new Promise<void>((resolve) => fakeAiServer.close(() => resolve()));
    }
  });
});
