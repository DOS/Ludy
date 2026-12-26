// SPDX-License-Identifier: AGPL-3.0-only
// Email E6 integration tests on PostgreSQL 17 (issue #543, Email plan docs/plan/email.md §3.8 & §3.11):
// RFC 8058 one-click POST, zero-PII topic preference page, unsubscribe_all suppression, immediate suppression across
// consecutive marketing batches (both topic one-click and unsubscribe_all), APP_URL vs PUBLIC_URL split link origin,
// List-Unsubscribe headers on marketing mail, identical generic output on forged/tampered/expired/revoked/off-app/bad-POST
// tokens, token revocation, mailto:unsubscribe+<token> inbound processing (surviving 30-day payload purge & obeying
// envelope recipient priority), key rotation overlap, PDPL erasure, and org_purge cleanup.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import type { ExtractClient } from '@ludy/extract-contract';
import { createMailMessage, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EmailContact, EmailContactList, EmailTopic } from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  defineCommand,
  generateVaultKey,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import type { MailProvider, OutboundMail } from '@ludy/mail';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { computePreferencesVersion, emailUnsubscribeApply, EMAIL_UNSUBSCRIBE_HEADERS, UNSUBSCRIBE_PREFS_MAX_BODY } from '../src/email-unsubscribe.ts';
import { emailSignupConfirmCommit, emailSignupFormSubmit } from '../src/email-signup.ts';
import {
  parseUnsubscribeKeyRing,
  signUnsubscribeMailtoToken,
  signUnsubscribeToken,
  unsubscribeTokenSha256,
  verifyUnsubscribeMailtoToken,
  verifyUnsubscribeToken,
} from '../src/email-unsubscribe-tokens.ts';
import { createHttpApp } from '../src/http.ts';
import { acceptInboundEmail, processInboundEmail } from '../src/inbound.ts';
import { runMailJob, type MailTemplates } from '../src/mail-queue.ts';
import { orgPurgeCommand, runOrgPurge } from '../src/org-purge.ts';
import { createRpcHandler } from '../src/rpc.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const INBOUND_DOMAIN = 'in.ludy-test.example';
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

const enqueueMarketingMail = defineCommand({
  sideEffect: 'internal',
  name: 'email.test_marketing.enqueue',
  input: z.object({
    to: z.string().email(),
    contactPointId: z.string().uuid(),
    topicId: z.string().uuid(),
    subject: z.string(),
  }),
  risk: 'R1',
  access: ['owner', 'admin', 'member'] as const,
  handler: async (ctx, input) => {
    return createMailMessage(ctx, {
      stream: 'marketing',
      source: 'email.test_marketing.enqueue',
      templateKey: 'email.test_marketing',
      to: input.to,
      subject: input.subject,
      status: 'queued',
      payload: { contactPointId: input.contactPointId, topicId: input.topicId },
    });
  },
});

const MARKETING_TEMPLATES: MailTemplates = {
  'email.test_marketing': {
    render: async (input) => ({
      subject: input.subject ?? 'Bản tin',
      text: `Hủy đăng ký: ${input.unsubscribeUrl ?? ''}`,
      html: `<p>Bản tin</p><a href="${input.unsubscribeUrl ?? ''}">Hủy đăng ký</a>`,
    }),
  },
};

function buildPlainMail(toAddress: string, fromAddress: string): Uint8Array {
  return Buffer.from(
    [
      `From: ${fromAddress}`,
      `To: ${toAddress}`,
      'Subject: Unsubscribe',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Please unsubscribe me.',
      '',
    ].join('\r\n'),
  );
}

SUITE('email one-click unsubscribe and preference page (#543)', () => {
  const dbName = `ludy_test_e6_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  let extract: ExtractClient;
  let webDistDir = '';
  const currentKey = randomBytes(32).toString('base64');
  const previousKey = randomBytes(32).toString('hex');
  const store = new MemoryStore();

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID(), mfaAt: null });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });
  const admin = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return (await client.query<T>(text, params)).rows;
    } finally {
      await client.end();
    }
  };

  async function seedOwner(label: string) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`;
    const userId = await upsertIdentity(createDb(pool), { issuer: 'test', subject: tag, email: `${tag}@example.com`, name: null });
    const org = await createOrg(api, asUser(userId), `Công ty ${label}`, randomUUID());
    return { userId, orgId: org.orgId, slug: org.slug };
  }

  function buildAppAndKeyRing(opts: { entitled?: boolean; key?: string; prevKey?: string } = {}) {
    const cfg = loadConfig({
      DATABASE_URL: 'postgres://localhost/x',
      AUTH_JWT_SECRET: 'e6-unit-test-jwt-secret-0123456789abcdef',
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
      commands: [...kernelCommands, ...emailCommands, enqueueMarketingMail],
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
      broker: new CredentialVault([parseVaultKey(generateVaultKey())]),
      unsubscribeKeyRing: ring,
    });
    return { app, ring, cfg };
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
    const registered = {
      commands: [...kernelCommands, ...emailCommands, enqueueMarketingMail],
      queries: [...kernelQueries({ inboundDomain: INBOUND_DOMAIN }), ...emailQueries],
    };
    api = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register({
      commands: [...registered.commands, orgPurgeCommand({ store })],
      queries: registered.queries,
    });
    extract = await inProcessExtract();
    webDistDir = mkdtempSync(join(tmpdir(), 'ludy-e6-web-'));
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

  it('handles RFC 8058 one-click POST, zero-PII preference toggles, unsubscribe_all, split APP_URL/PUBLIC_URL, and immediate stop between batches', async () => {
    const owner = await seedOwner('E6 Flow');
    const topicA = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Khuyến mãi', preferenceText: 'Ưu đãi định kỳ hằng tháng', isDefault: true },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const topicB = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Sản phẩm mới', preferenceText: 'Thông báo tính năng mới', isDefault: false },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const contact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'nguoinhan@example.com', name: 'Nguyễn Văn Nhận', topicIds: [topicA.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const { app, ring } = buildAppAndKeyRing({ key: currentKey, prevKey: previousKey });
    const sent: OutboundMail[] = [];
    const mailer: MailProvider = {
      name: 'smtp',
      enabled: true,
      sendRetrySafety: 'never',
      async send(m) {
        sent.push(m);
        return { status: 'accepted' };
      },
    };

    // Split APP_URL vs PUBLIC_URL: List-Unsubscribe points at API PUBLIC_URL (where /-/u/:token is served),
    // and missing unsubscribe key on marketing mail fails before calling provider.
    const mailNoKey = await api.execute<{ id: string }>(
      'email.test_marketing.enqueue',
      { to: 'nguoinhan@example.com', contactPointId: contact.id, topicId: topicA.id, subject: 'Thiếu khóa' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const noKeyRing = parseUnsubscribeKeyRing(
      loadConfig({
        DATABASE_URL: 'postgres://localhost/x',
        AUTH_JWT_SECRET: 'e6-unit-test-jwt-secret-0123456789abcdef',
        AUTH_ISSUER: 'ludy-auth',
        PUBLIC_URL: 'https://api.ludy-test.example',
        PUBLIC_AUTH_URL: 'https://auth.ludy-test.example/auth/v1',
      }),
    );
    const missingKeyRes = await runMailJob(
      {
        runtime: worker,
        mailer,
        templates: MARKETING_TEMPLATES,
        publicUrl: 'https://web.ludy-test.example',
        apiPublicUrl: 'https://api.ludy-test.example',
        bounceDomain: INBOUND_DOMAIN,
        workerDb,
        unsubscribeKeyRing: noKeyRing,
      },
      { orgId: owner.orgId, messageId: mailNoKey.id },
    );
    expect(missingKeyRes).toEqual({ action: 'recorded', outcome: 'failed', code: 'UNSUBSCRIBE_KEY_MISSING' });
    expect(sent).toHaveLength(0);

    // Batch 1: send marketing mail for topicA -> includes List-Unsubscribe URL (on apiPublicUrl) + mailto + List-Unsubscribe-Post.
    const mail1 = await api.execute<{ id: string; status: string }>(
      'email.test_marketing.enqueue',
      { to: 'nguoinhan@example.com', contactPointId: contact.id, topicId: topicA.id, subject: 'Đợt 1' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(mail1.status).toBe('queued');
    const run1 = await runMailJob(
      {
        runtime: worker,
        mailer,
        templates: MARKETING_TEMPLATES,
        publicUrl: 'https://web.ludy-test.example',
        apiPublicUrl: 'https://api.ludy-test.example',
        bounceDomain: INBOUND_DOMAIN,
        workerDb,
        unsubscribeKeyRing: ring,
      },
      { orgId: owner.orgId, messageId: mail1.id },
    );
    expect(run1).toEqual({ action: 'recorded', outcome: 'sent', code: null });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.listUnsubscribePost).toBe(true);
    expect(sent[0]?.listUnsubscribe).toHaveLength(2);
    const urlHeader = sent[0]!.listUnsubscribe![0]!;
    expect(urlHeader).toMatch(/^https:\/\/api\.ludy-test\.example\/-\/u\/[A-Za-z0-9_-]{140}$/);
    const token = urlHeader.split('/-/u/')[1]!;
    expect(verifyUnsubscribeToken(token, ring)).toMatchObject({
      orgId: owner.orgId,
      contactPointId: contact.id,
      topicId: topicA.id,
      mailId: mail1.id,
    });

    // Queue a topicA follow-up BEFORE one-click unsubscribe to verify topic-level immediate stop in Batch 2!
    const topicFollowUp = await api.execute<{ id: string; status: string }>(
      'email.test_marketing.enqueue',
      { to: 'nguoinhan@example.com', contactPointId: contact.id, topicId: topicA.id, subject: 'Đợt 2 cùng chủ đề' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(topicFollowUp.status).toBe('queued');

    // GET /-/u/:token renders zero PII and strict CSP/headers with a11y landmarks.
    const getRes = await app.request(`http://api.ludy-test.example/-/u/${token}`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('content-security-policy')).toBe(EMAIL_UNSUBSCRIBE_HEADERS['content-security-policy']);
    expect(getRes.headers.get('cache-control')).toBe('no-store');
    expect(getRes.headers.get('x-robots-tag')).toBe('noindex');
    const getHtml = await getRes.text();
    expect(getHtml).toContain('<html lang="vi">');
    expect(getHtml).toContain('<main>');
    expect(getHtml).toContain('<h1>');
    expect(getHtml).toContain('min-height: 44px');
    expect(getHtml).toContain('Khuyến mãi');
    expect(getHtml).toContain('Sản phẩm mới');
    expect(getHtml).not.toContain('nguoinhan@example.com');
    expect(getHtml).not.toContain('Nguyễn Văn Nhận');

    // Empty/unknown POST does not unsubscribe.
    const emptyPost = await app.request(`http://api.ludy-test.example/-/u/${token}`, { method: 'POST', body: '' });
    expect(emptyPost.status).toBe(200);
    const subStillActive = await admin<{ status: string }>(
      `SELECT status FROM ludy_email.subscription WHERE org_id = $1 AND contact_point_id = $2 AND topic_id = $3`,
      [owner.orgId, contact.id, topicA.id],
    );
    expect(subStillActive[0]?.status).toBe('subscribed');

    // RFC 8058 one-click POST without sign-in or cookies unsubscribes topicA idempotently.
    const postOneClick1 = await app.request(`http://api.ludy-test.example/-/u/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });
    expect(postOneClick1.status).toBe(200);
    const postOneClick2 = await app.request(`http://api.ludy-test.example/-/u/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });
    expect(postOneClick2.status).toBe(200);
    const eventsAfterOneClick = await admin<{ action: string; basis: string; source: string }>(
      `SELECT action, basis, source FROM ludy_email.consent_event WHERE org_id = $1 AND contact_point_id = $2 AND topic_id = $3 ORDER BY created_at ASC`,
      [owner.orgId, contact.id, topicA.id],
    );
    expect(eventsAfterOneClick.filter((e) => e.action === 'opt_out')).toHaveLength(1);
    expect(eventsAfterOneClick[1]).toMatchObject({ action: 'opt_out', basis: 'api', source: 'unsubscribe:one_click' });

    // Pre-queued Batch 2 message for topicA is suppressed immediately at send time even without unsubscribe_all.
    const runTopicFollowUp = await runMailJob(
      {
        runtime: worker,
        mailer,
        templates: MARKETING_TEMPLATES,
        publicUrl: 'https://web.ludy-test.example',
        apiPublicUrl: 'https://api.ludy-test.example',
        bounceDomain: INBOUND_DOMAIN,
        workerDb,
        unsubscribeKeyRing: ring,
      },
      { orgId: owner.orgId, messageId: topicFollowUp.id },
    );
    expect(runTopicFollowUp).toEqual({ action: 'suppressed' });
    expect(sent).toHaveLength(1);

    // Stale or missing prefsVersion re-renders the current preference form with a notice and applies no changes.
    let prefsVersion = /name="prefsVersion" value="([0-9a-f]{32})"/.exec(getHtml)?.[1];
    expect(prefsVersion).toMatch(/^[0-9a-f]{32}$/);
    for (const badPrefBody of [
      `action=preferences&prefsVersion=stale-version&shownTopics=${encodeURIComponent(topicB.id)}`,
      `action=preferences&shownTopics=${encodeURIComponent(topicB.id)}`,
    ]) {
      const staleRes = await app.request(`http://api.ludy-test.example/-/u/${token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: badPrefBody,
      });
      expect(staleRes.status).toBe(200);
      expect(await staleRes.text()).toContain('Topic options changed');
    }

    // Preference update on the same page switches topicB on while leaving topicA off,
    // and records consent evidence with mailId + preferenceTextSha256 and audit_event rows.
    const prefRes = await app.request(`http://api.ludy-test.example/-/u/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `action=preferences&prefsVersion=${prefsVersion}&topics=${encodeURIComponent(topicB.id)}`,
    });
    expect(prefRes.status).toBe(200);
    const subsAfterPref = await admin<{ topic_id: string; status: string }>(
      `SELECT topic_id, status FROM ludy_email.subscription WHERE org_id = $1 AND contact_point_id = $2 ORDER BY topic_id`,
      [owner.orgId, contact.id],
    );
    expect(new Map(subsAfterPref.map((r) => [r.topic_id, r.status]))).toEqual(
      new Map([
        [topicA.id, 'unsubscribed'],
        [topicB.id, 'subscribed'],
      ]),
    );
    const prefOptInEv = await admin<{ evidence: Record<string, unknown> }>(
      `SELECT evidence FROM ludy_email.consent_event WHERE org_id = $1 AND contact_point_id = $2 AND topic_id = $3 AND action = 'opt_in' ORDER BY occurred_at DESC LIMIT 1`,
      [owner.orgId, contact.id, topicB.id],
    );
    expect(prefOptInEv[0]?.evidence).toMatchObject({
      mailId: mail1.id,
      preferenceTextSha256: sha256Hex('Thông báo tính năng mới'),
    });
    expect(prefOptInEv[0]?.evidence).not.toHaveProperty('preferenceText');
    const auditRows = await admin<{ command: string; actor_type: string; target_id: string }>(
      `SELECT command, actor_type, target_id FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'email.unsubscribe.apply' ORDER BY occurred_at ASC`,
      [owner.orgId],
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(2);
    expect(auditRows[0]).toMatchObject({ command: 'email.unsubscribe.apply', actor_type: 'system', target_id: contact.id });

    // Renaming a topic changes computePreferencesVersion so stale prefsVersion is rejected while canResubscribe is true (#6327).
    const beforeRenameRes = await app.request(`http://api.ludy-test.example/-/u/${token}`);
    const beforeRenameVer = /name="prefsVersion" value="([0-9a-f]{32})"/.exec(await beforeRenameRes.text())?.[1];
    expect(beforeRenameVer).toMatch(/^[0-9a-f]{32}$/);
    await api.execute(
      'email.topic.update',
      { id: topicB.id, name: 'Sản phẩm mới (Đổi tên)' },
      { actor: asUser(owner.userId), orgId: owner.orgId, idempotencyKey: randomUUID() },
    );
    expect(
      computePreferencesVersion([
        { id: topicA.id, name: topicA.name, preferenceText: topicA.preferenceText, subscribed: false },
        { id: topicB.id, name: 'Sản phẩm mới (Đổi tên)', preferenceText: topicB.preferenceText, subscribed: true },
      ]),
    ).not.toBe(beforeRenameVer);
    const staleRenamePost = await app.request(`http://api.ludy-test.example/-/u/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `action=preferences&prefsVersion=${beforeRenameVer}&topics=${encodeURIComponent(topicB.id)}`,
    });
    expect(staleRenamePost.status).toBe(200);
    const staleRenameHtml = await staleRenamePost.text();
    expect(staleRenameHtml).toContain('Topic options changed');
    prefsVersion = /name="prefsVersion" value="([0-9a-f]{32})"/.exec(staleRenameHtml)?.[1];
    expect(prefsVersion).toMatch(/^[0-9a-f]{32}$/);

    // A contact without a 'subscribed' row for the topic is also suppressed at send time (requires status === 'subscribed').
    const unsubContact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'no-topic-sub@example.com', consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const unsubMail = await api.execute<{ id: string; status: string }>(
      'email.test_marketing.enqueue',
      { to: 'no-topic-sub@example.com', contactPointId: unsubContact.id, topicId: topicA.id, subject: 'Chưa đăng ký' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const runPending = await runMailJob(
      {
        runtime: worker,
        mailer,
        templates: MARKETING_TEMPLATES,
        publicUrl: 'https://web.ludy-test.example',
        apiPublicUrl: 'https://api.ludy-test.example',
        bounceDomain: INBOUND_DOMAIN,
        workerDb,
        unsubscribeKeyRing: ring,
      },
      { orgId: owner.orgId, messageId: unsubMail.id },
    );
    expect(runPending).toEqual({ action: 'suppressed' });
    expect(sent).toHaveLength(1);

    // Enqueue a second campaign mail for topicB BEFORE unsubscribe_all, then unsubscribe_all -> Batch 2 suppressed at send time.
    const preQueuedBatch2 = await api.execute<{ id: string; status: string }>(
      'email.test_marketing.enqueue',
      { to: 'nguoinhan@example.com', contactPointId: contact.id, topicId: topicB.id, subject: 'Đợt 2 chờ gửi' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(preQueuedBatch2.status).toBe('queued');

    const allRes = await app.request(`http://api.ludy-test.example/-/u/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=unsubscribe_all',
    });
    expect(allRes.status).toBe(200);
    const subsAfterAll = await admin<{ status: string }>(
      `SELECT status FROM ludy_email.subscription WHERE org_id = $1 AND contact_point_id = $2`,
      [owner.orgId, contact.id],
    );
    expect(subsAfterAll.every((s) => s.status === 'unsubscribed')).toBe(true);

    const runBatch2 = await runMailJob(
      {
        runtime: worker,
        mailer,
        templates: MARKETING_TEMPLATES,
        publicUrl: 'https://web.ludy-test.example',
        apiPublicUrl: 'https://api.ludy-test.example',
        bounceDomain: INBOUND_DOMAIN,
        workerDb,
        unsubscribeKeyRing: ring,
      },
      { orgId: owner.orgId, messageId: preQueuedBatch2.id },
    );
    expect(runBatch2).toEqual({ action: 'suppressed' });
    expect(sent).toHaveLength(1);

    const batch2 = await api.execute<{ id: string; status: string }>(
      'email.test_marketing.enqueue',
      { to: 'nguoinhan@example.com', contactPointId: contact.id, topicId: topicB.id, subject: 'Đợt 2' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(batch2.status).toBe('suppressed');

    const contacts = await api.query<EmailContactList>('email.contact.list', { query: 'nguoinhan@example.com' }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(contacts.contacts[0]?.suppressionScope).toBe('marketing');
    expect(contacts.contacts[0]?.suppressionReason).toBe('unsubscribe_all');

    // Preference toggles cannot bypass or lift active unsubscribe_all / complaint suppression.
    const cantReenable = await app.request(`http://api.ludy-test.example/-/u/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `action=preferences&prefsVersion=${prefsVersion}&topics=${encodeURIComponent(topicB.id)}`,
    });
    expect(cantReenable.status).toBe(200);
    const stillUnsub = await admin<{ status: string }>(
      `SELECT status FROM ludy_email.subscription WHERE org_id = $1 AND contact_point_id = $2 AND topic_id = $3`,
      [owner.orgId, contact.id, topicB.id],
    );
    expect(stillUnsub[0]?.status).toBe('unsubscribed');

    // Re-subscribe topicA via DOI then verify unsubscribe_apply supersedes an unredeemed opt_in_token (#6327).
    const doiSent: OutboundMail[] = [];
    const doiMailer: MailProvider = {
      name: 'smtp',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send(m) {
        doiSent.push(m);
        return { status: 'accepted' };
      },
    };
    const slugUnsub = `unsub-sup-${randomUUID().slice(0, 6)}`;
    await api.execute(
      'email.signup_form.create',
      { slug: slugUnsub, title: 'Form Unsub', topicId: topicA.id, consentText: 'Đồng ý', doubleOptIn: true, enabled: true },
      { actor: asUser(owner.userId), orgId: owner.orgId, idempotencyKey: randomUUID() },
    );
    await emailSignupFormSubmit(api, {
      slug: slugUnsub,
      email: 'nguoinhan@example.com',
      name: 'Nguyễn Văn Nhận',
      metaSha256: 'e'.repeat(64),
      mailer: doiMailer,
      publicUrl: 'https://api.ludy-test.example',
    });
    const unredeemedTok = /\/-\/f\/confirm\/([A-Za-z0-9_-]+)/.exec(doiSent[0]!.text)![1]!;
    const unsubPostAgain = await app.request(`http://api.ludy-test.example/-/u/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });
    expect(unsubPostAgain.status).toBe(200);
    expect(await emailSignupConfirmCommit(api, unredeemedTok)).toBeNull();

    // Shared-address unsubscribe_all supersedes unconsumed opt_in_token rows on sibling contact_point_ids (#6327).
    const sharedP1 = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Shared One', email: 'shared-unsub@example.com' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const sharedP2 = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Shared Two', email: 'shared-unsub@example.com' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const sharedCp1 = await api.execute<EmailContact>(
      'email.contact.create',
      { partyId: sharedP1.partyId, email: 'shared-unsub@example.com', topicIds: [topicA.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const sharedCp2 = await api.execute<EmailContact>(
      'email.contact.create',
      { partyId: sharedP2.partyId, email: 'shared-unsub@example.com' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(sharedCp1.id).not.toBe(sharedCp2.id);
    const sharedMail = await api.execute<{ id: string }>(
      'email.test_marketing.enqueue',
      { to: 'shared-unsub@example.com', contactPointId: sharedCp1.id, topicId: topicA.id, subject: 'Shared' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const sharedTokHash = 'c'.repeat(64);
    await admin(
      `INSERT INTO ludy_email.opt_in_token (org_id, contact_point_id, topic_id, token_sha256, source, consent_text_version, expires_at, created_at)
       VALUES ($1, $2, $3, $4, 'double_opt_in', 'v1', now() + interval '1 day', now() - interval '1 minute')`,
      [owner.orgId, sharedCp2.id, topicA.id, sharedTokHash],
    );
    const sharedUnsubTok = signUnsubscribeToken(
      { orgId: owner.orgId, contactPointId: sharedCp1.id, topicId: topicA.id, mailId: sharedMail.id },
      ring,
    )!;
    const sharedAllRes = await app.request(`http://api.ludy-test.example/-/u/${sharedUnsubTok}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=unsubscribe_all',
    });
    expect(sharedAllRes.status).toBe(200);
    const sharedTokenRows = await admin<{ consumed_at: Date | null }>(
      `SELECT consumed_at FROM ludy_email.opt_in_token WHERE org_id = $1 AND token_sha256 = $2`,
      [owner.orgId, sharedTokHash],
    );
    expect(sharedTokenRows[0]?.consumed_at).not.toBeNull();
    const confirmShared = await admin<{ res: unknown }>(
      `SELECT ludy_email.signup_form_confirm($1) AS res`,
      [sharedTokHash],
    );
    expect(confirmShared[0]?.res).toBeNull();

    // Alias variants (+tag sharing mail_address_hash) must also invalidate
    // pending opt_in_tokens when unsubscribe_all fires repeatedly after a variant requested DOI.
    const aliasBaseParty = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Alias Base', email: 'alias-unsub@example.com' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const aliasTagParty = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Alias Tag', email: 'alias-unsub+promo@example.com' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const aliasBaseCp = await api.execute<EmailContact>(
      'email.contact.create',
      { partyId: aliasBaseParty.partyId, email: 'alias-unsub@example.com', topicIds: [topicA.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const aliasTagCp = await api.execute<EmailContact>(
      'email.contact.create',
      { partyId: aliasTagParty.partyId, email: 'alias-unsub+promo@example.com' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const aliasMail = await api.execute<{ id: string }>(
      'email.test_marketing.enqueue',
      { to: 'alias-unsub@example.com', contactPointId: aliasBaseCp.id, topicId: topicA.id, subject: 'Alias Unsub' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const aliasUnsubTok = signUnsubscribeToken(
      { orgId: owner.orgId, contactPointId: aliasBaseCp.id, topicId: topicA.id, mailId: aliasMail.id },
      ring,
    )!;
    // First unsubscribe_all creates the marketing suppression row.
    expect(
      (
        await app.request(`http://api.ludy-test.example/-/u/${aliasUnsubTok}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'action=unsubscribe_all',
        })
      ).status,
    ).toBe(200);
    // Variant requests DOI after the first unsubscribe_all, issuing an unconsumed token.
    const aliasDoiEventId = randomUUID();
    const aliasTokHash = 'e'.repeat(64);
    await admin(
      `INSERT INTO ludy_email.consent_event (org_id, id, contact_point_id, topic_id, action, basis, source, evidence)
       VALUES ($1, $2, $3, $4, 'opt_in', 'double_opt_in', 'double_opt_in', '{"consentTextVersion":"v1"}'::jsonb)`,
      [owner.orgId, aliasDoiEventId, aliasTagCp.id, topicA.id],
    );
    await admin(
      `INSERT INTO ludy_email.opt_in_token (org_id, contact_point_id, topic_id, consent_event_id, to_hash, token_sha256, source, consent_text_version, expires_at)
       VALUES ($1, $2, $3, $4, ludy_kernel.mail_address_hash('alias-unsub+promo@example.com'), $5, 'double_opt_in', 'v1', now() + interval '1 day')`,
      [owner.orgId, aliasTagCp.id, topicA.id, aliasDoiEventId, aliasTokHash],
    );
    // Second unsubscribe_all on the base address invalidates the +tag variant's pending token too.
    expect(
      (
        await app.request(`http://api.ludy-test.example/-/u/${aliasUnsubTok}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'action=unsubscribe_all',
        })
      ).status,
    ).toBe(200);
    const aliasTokenAfter = await admin<{ consumed_at: Date | null }>(
      `SELECT consumed_at FROM ludy_email.opt_in_token WHERE org_id = $1 AND token_sha256 = $2`,
      [owner.orgId, aliasTokHash],
    );
    expect(aliasTokenAfter[0]?.consumed_at).not.toBeNull();
    const confirmAliasAfter = await admin<{ res: unknown }>(
      `SELECT ludy_email.signup_form_confirm($1) AS res`,
      [aliasTokHash],
    );
    expect(confirmAliasAfter[0]?.res).toBeNull();

    // Queued CSV DOI mail on a secondary alias before unsubscribe_all must remain blocked even after
    // another topic later confirms DOI and lifts the marketing mail_suppression row.
    const liftedBaseParty = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Lifted Base', email: 'lifted-alias@example.com' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const liftedTagParty = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Lifted Tag', email: 'lifted-alias+csv@example.com' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const liftedBaseCp = await api.execute<EmailContact>(
      'email.contact.create',
      { partyId: liftedBaseParty.partyId, email: 'lifted-alias@example.com', topicIds: [topicA.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const liftedTagCp = await api.execute<EmailContact>(
      'email.contact.create',
      { partyId: liftedTagParty.partyId, email: 'lifted-alias+csv@example.com' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute(
      'email.import.commit',
      {
        topicId: topicA.id,
        consentMode: 'double_opt_in',
        rows: [{ email: 'lifted-alias+csv@example.com', name: 'Lifted Tag' }],
      },
      { actor: asUser(owner.userId), orgId: owner.orgId, idempotencyKey: randomUUID() },
    );
    const queuedAliasCsvMail = (
      await admin<{ id: string }>(
        `SELECT id FROM ludy_kernel.mail_message
          WHERE org_id = $1 AND source = 'email.import.commit' AND to_address = 'lifted-alias+csv@example.com'
          ORDER BY created_at DESC LIMIT 1`,
        [owner.orgId],
      )
    )[0]!;
    const liftedBaseMail = await api.execute<{ id: string }>(
      'email.test_marketing.enqueue',
      { to: 'lifted-alias@example.com', contactPointId: liftedBaseCp.id, topicId: topicA.id, subject: 'Lifted Base' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const liftedBaseUnsubTok = signUnsubscribeToken(
      { orgId: owner.orgId, contactPointId: liftedBaseCp.id, topicId: topicA.id, mailId: liftedBaseMail.id },
      ring,
    )!;
    expect(
      (
        await app.request(`http://api.ludy-test.example/-/u/${liftedBaseUnsubTok}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'action=unsubscribe_all',
        })
      ).status,
    ).toBe(200);
    // Primary contact confirms DOI on topicB, lifting the marketing suppression row.
    const liftedSlug = `lifted-doi-${randomUUID().slice(0, 8)}`;
    await api.execute(
      'email.signup_form.create',
      {
        slug: liftedSlug,
        title: 'Lifted DOI',
        topicId: topicB.id,
        consentText: 'Đồng ý nhận tin',
        doubleOptIn: true,
        enabled: true,
      },
      { actor: asUser(owner.userId), orgId: owner.orgId, idempotencyKey: randomUUID() },
    );
    const liftedSent: OutboundMail[] = [];
    const liftedMailer: MailProvider = {
      name: 'smtp',
      enabled: true,
      sendRetrySafety: 'idempotent',
      send: async (mail) => {
        liftedSent.push(mail);
        return { status: 'accepted', providerMessageId: `lifted-${liftedSent.length}` };
      },
    };
    await emailSignupFormSubmit(api, {
      slug: liftedSlug,
      email: 'lifted-alias@example.com',
      name: 'Lifted Base',
      metaSha256: 'a'.repeat(64),
      mailer: liftedMailer,
      publicUrl: 'https://ludy.test',
    });
    const liftedConfirmTok = /\/-\/f\/confirm\/([A-Za-z0-9_-]+)/.exec(liftedSent[0]!.text)![1]!;
    expect(await emailSignupConfirmCommit(api, liftedConfirmTok)).toMatchObject({ confirmed: true });
    // Old queued CSV mail from before unsubscribe_all must still be rejected by opt_in_token_put.
    await expect(
      worker.execute(
        'email.opt_in_token.issue',
        { contactPointId: liftedTagCp.id, topicId: topicA.id, messageId: queuedAliasCsvMail.id, wrapKey: 'b'.repeat(64) },
        { actor: { type: 'system', component: 'email' }, orgId: owner.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'OPT_IN_SUPERSEDED', status: 409 });

    // Even when a manual suppression held the live row during unsubscribe_all and is later lifted,
    // last_unsubscribed_at preserves the unsubscribe timestamp and blocks pre-unsubscribe CSV mail.
    const manualParty = await api.execute<{ partyId: string; id: string }>(
      'email.contact.create',
      { email: 'manual-alias@example.com', name: 'Manual Base' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const manualTagCp = await api.execute<{ id: string }>(
      'email.contact.create',
      { partyId: manualParty.partyId, email: 'manual-alias+csv@example.com' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute(
      'email.import.commit',
      {
        topicId: topicA.id,
        consentMode: 'double_opt_in',
        rows: [{ email: 'manual-alias+csv@example.com', name: 'Manual Tag' }],
      },
      { actor: asUser(owner.userId), orgId: owner.orgId, idempotencyKey: randomUUID() },
    );
    const manualQueuedCsvMail = (
      await admin<{ id: string }>(
        `SELECT id FROM ludy_kernel.mail_message
          WHERE org_id = $1 AND source = 'email.import.commit' AND to_address = 'manual-alias+csv@example.com'
          ORDER BY created_at DESC LIMIT 1`,
        [owner.orgId],
      )
    )[0]!;
    await admin(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash('manual-alias@example.com'), 'marketing', 'manual')`,
      [owner.orgId],
    );
    const manualBaseMail = await api.execute<{ id: string }>(
      'email.test_marketing.enqueue',
      { to: 'manual-alias@example.com', contactPointId: manualParty.id, topicId: topicA.id, subject: 'Manual Base' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const manualUnsubTok = signUnsubscribeToken(
      { orgId: owner.orgId, contactPointId: manualParty.id, topicId: topicA.id, mailId: manualBaseMail.id },
      ring,
    )!;
    expect(
      (
        await app.request(`http://api.ludy-test.example/-/u/${manualUnsubTok}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'action=unsubscribe_all',
        })
      ).status,
    ).toBe(200);
    await admin(
      `UPDATE ludy_kernel.mail_suppression
          SET lifted_at = now(), lifted_by = $2, lift_reason = 'manual_cleared'
        WHERE org_id = $1 AND to_hash = ludy_kernel.mail_address_hash('manual-alias@example.com') AND lifted_at IS NULL`,
      [owner.orgId, owner.userId],
    );
    await expect(
      worker.execute(
        'email.opt_in_token.issue',
        { contactPointId: manualTagCp.id, topicId: topicA.id, messageId: manualQueuedCsvMail.id, wrapKey: 'b'.repeat(64) },
        { actor: { type: 'system', component: 'email' }, orgId: owner.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'OPT_IN_SUPERSEDED', status: 409 });
  });

  it('lets the preference page change topics for an address whose only suppression is a followup stop (#12178, #12195)', async () => {
    const owner = await seedOwner('E7 followup scope');
    const topicA = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Bản tin chính', preferenceText: 'Nhận bản tin chính', isDefault: true },
      { actor: asUser(owner.userId), orgId: owner.orgId, idempotencyKey: randomUUID() },
    );
    const topicB = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Khuyến mãi tháng', preferenceText: 'Nhận khuyến mãi tháng', isDefault: false },
      { actor: asUser(owner.userId), orgId: owner.orgId, idempotencyKey: randomUUID() },
    );
    const contact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'fu-prefs@example.com', topicIds: [topicA.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId, idempotencyKey: randomUUID() },
    );
    const mail = await api.execute<{ id: string }>(
      'email.test_marketing.enqueue',
      { to: 'fu-prefs@example.com', contactPointId: contact.id, topicId: topicA.id, subject: 'Bản tin' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    // A reply "stop" to a follow-up email of the org: the narrow scope `followup`, reason `manual`.
    await admin(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash($2), 'followup', 'manual')`,
      [owner.orgId, 'fu-prefs@example.com'],
    );
    const { app, ring } = buildAppAndKeyRing({ key: currentKey });
    const token = signUnsubscribeToken({ orgId: owner.orgId, contactPointId: contact.id, topicId: topicA.id, mailId: mail.id }, ring)!;
    const getRes = await app.request(`http://api.ludy-test.example/-/u/${token}`);
    expect(getRes.status).toBe(200);
    const getHtml = await getRes.text();
    const prefsVersion = /name="prefsVersion" value="([0-9a-f]{32})"/.exec(getHtml)?.[1];
    expect(prefsVersion).toMatch(/^[0-9a-f]{32}$/);
    // The page offers the preferences (the address is not read as suppressed) and the change is applied: topic B on, topic A off.
    const prefRes = await app.request(`http://api.ludy-test.example/-/u/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `action=preferences&prefsVersion=${prefsVersion}&topics=${encodeURIComponent(topicB.id)}`,
    });
    expect(prefRes.status).toBe(200);
    const subs = await admin<{ topic_id: string; status: string }>(
      `SELECT topic_id, status FROM ludy_email.subscription WHERE org_id = $1 AND contact_point_id = $2 ORDER BY topic_id`,
      [owner.orgId, contact.id],
    );
    expect(new Map(subs.map((r) => [r.topic_id, r.status]))).toEqual(
      new Map([
        [topicA.id, 'unsubscribed'],
        [topicB.id, 'subscribed'],
      ]),
    );
    // The follow-up stop itself is untouched by the page.
    const rows = await admin<{ scope: string; lifted_at: Date | null }>(
      `SELECT scope, lifted_at FROM ludy_kernel.mail_suppression WHERE org_id = $1 AND to_hash = ludy_kernel.mail_address_hash($2)`,
      [owner.orgId, 'fu-prefs@example.com'],
    );
    expect(rows).toEqual([{ scope: 'followup', lifted_at: null }]);
  });

  it('handles 200-topic preference submissions within UNSUBSCRIBE_PREFS_MAX_BODY (#6327)', async () => {
    expect(UNSUBSCRIBE_PREFS_MAX_BODY).toBeGreaterThanOrEqual(32 * 1024);
    const owner = await seedOwner('E6 200 Topics');
    const topicIds: string[] = [];
    for (let i = 0; i < 200; i += 1) {
      const tp = await api.execute<EmailTopic>(
        'email.topic.create',
        { name: `Topic ${String(i).padStart(3, '0')}`, preferenceText: `Preference ${i}`, isDefault: i === 0 },
        { actor: asUser(owner.userId), orgId: owner.orgId, idempotencyKey: randomUUID() },
      );
      topicIds.push(tp.id);
    }
    const contact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'many-topics@example.com', topicIds: [topicIds[0]!], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId, idempotencyKey: randomUUID() },
    );
    const mail = await api.execute<{ id: string }>(
      'email.test_marketing.enqueue',
      { to: 'many-topics@example.com', contactPointId: contact.id, topicId: topicIds[0]!, subject: '200 topics' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const { app, ring } = buildAppAndKeyRing({ key: currentKey });
    const token = signUnsubscribeToken(
      { orgId: owner.orgId, contactPointId: contact.id, topicId: topicIds[0]!, mailId: mail.id },
      ring,
    )!;
    const getRes = await app.request(`http://api.ludy-test.example/-/u/${token}`);
    expect(getRes.status).toBe(200);
    const getHtml = await getRes.text();
    const prefsVersion = /name="prefsVersion" value="([0-9a-f]{32})"/.exec(getHtml)![1]!;
    const shownTopics = /name="shownTopics" value="([^"]+)"/.exec(getHtml)![1]!;
    const params = new URLSearchParams();
    params.set('action', 'preferences');
    params.set('prefsVersion', prefsVersion);
    params.set('shownTopics', shownTopics);
    for (const id of topicIds) params.append('topics', id);
    const body = params.toString();
    expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(16_384);
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThan(UNSUBSCRIBE_PREFS_MAX_BODY);

    const postRes = await app.request(`http://api.ludy-test.example/-/u/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    expect(postRes.status).toBe(200);
    const subCount = await admin<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_email.subscription WHERE org_id = $1 AND contact_point_id = $2 AND status = 'subscribed'`,
      [owner.orgId, contact.id],
    );
    expect(subCount[0]?.n).toBe('200');

    // SQL-level PREFS_VERSION_CHANGED enforcement rejects stale prefsVersion inside unsubscribe_apply tx.
    await api.execute(
      'email.topic.update',
      { id: topicIds[1]!, name: 'Topic 001 Updated' },
      { actor: asUser(owner.userId), orgId: owner.orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      emailUnsubscribeApply(api, {
        rawToken: token,
        keyRing: ring,
        action: 'preferences',
        optInTopicIds: topicIds.slice(0, 2),
        optOutTopicIds: topicIds.slice(2),
        expectedPrefsVersion: prefsVersion,
      }),
    ).rejects.toMatchObject({ code: 'PREFS_VERSION_CHANGED', status: 409 });
    const subAfterStaleSql = await admin<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_email.subscription WHERE org_id = $1 AND contact_point_id = $2 AND status = 'subscribed'`,
      [owner.orgId, contact.id],
    );
    expect(subAfterStaleSql[0]?.n).toBe('200');
  });

  it('supports 12-month key rotation overlap, RPC token revocation, and PDPL erasure', async () => {
    const owner = await seedOwner('E6 Generic');
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Tin tức', preferenceText: 'Tin tức sản phẩm', isDefault: true },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const contact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'generic@example.com', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const mail = await api.execute<{ id: string }>(
      'email.test_marketing.enqueue',
      { to: 'generic@example.com', contactPointId: contact.id, topicId: topic.id, subject: 'Tin' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const { app } = buildAppAndKeyRing({ key: currentKey, prevKey: previousKey });
    const oldRing = parseUnsubscribeKeyRing(
      loadConfig({
        DATABASE_URL: 'postgres://localhost/x',
        AUTH_JWT_SECRET: 'e6-unit-test-jwt-secret-0123456789abcdef',
        AUTH_ISSUER: 'ludy-auth',
        EMAIL_UNSUBSCRIBE_KEY: previousKey,
      }),
    );

    const validToken = signUnsubscribeToken(
      { orgId: owner.orgId, contactPointId: contact.id, topicId: topic.id, mailId: mail.id },
      oldRing,
    )!;

    const baselineRes = await app.request('http://api.ludy-test.example/-/u/completely-forged-token');
    expect(baselineRes.status).toBe(200);
    const baselineBody = await baselineRes.text();

    // Token signed by previous key works during 12-month overlap until revoked!
    const validViewRes = await app.request(`http://api.ludy-test.example/-/u/${validToken}`);
    expect(validViewRes.status).toBe(200);
    expect(await validViewRes.text()).not.toBe(baselineBody);

    // Revoke token via oRPC email.revokeUnsubscribeToken -> identical generic page & zero mutation!
    const rpc = createRpcHandler(api);
    const rpcRes = await rpc.handle(
      new Request('https://api.ludy-test.example/api/rpc/email/revokeUnsubscribeToken', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          json: {
            tokenSha256: unsubscribeTokenSha256(validToken),
            contactPointId: contact.id,
            mailId: mail.id,
            reason: 'leaked',
            idempotencyKey: randomUUID(),
          },
        }),
      }),
      {
        prefix: '/api/rpc',
        context: {
          user: { userId: owner.userId, email: 'owner@example.com', name: null, aal: 'aal1', sessionId: randomUUID(), mfaAt: null },
          orgSlug: owner.slug,
        },
      },
    );
    expect(rpcRes.matched).toBe(true);
    expect(rpcRes.response?.status).toBe(200);
    expect(await rpcRes.response?.json()).toMatchObject({ json: { revoked: true } });

    const revokedGet = await app.request(`http://api.ludy-test.example/-/u/${validToken}`);
    expect(revokedGet.status).toBe(200);
    expect(await revokedGet.text()).toBe(baselineBody);

    // PDPL erasure removes unsubscribe_revocation rows for the contact point cleanly.
    await api.execute(
      'kernel.personal_data.erase',
      { value: 'generic@example.com' },
      { actor: asMfa(owner.userId), orgId: owner.orgId, idempotencyKey: randomUUID() },
    );
    const revLeft = await admin<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_email.unsubscribe_revocation WHERE org_id = $1`,
      [owner.orgId],
    );
    expect(revLeft[0]?.n).toBe('0');
  });

  it('processes mailto:unsubscribe+<token>@INBOUND_DOMAIN past 30-day retention, preserves envelope recipient priority, and cleans up via org_purge', async () => {
    const owner = await seedOwner('E6 Mailto');
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Cập nhật', preferenceText: 'Cập nhật dịch vụ', isDefault: true },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const contact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'mailto@example.com', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const mail = await api.execute<{ id: string }>(
      'email.test_marketing.enqueue',
      { to: 'mailto@example.com', contactPointId: contact.id, topicId: topic.id, subject: 'Mailto test' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const { ring } = buildAppAndKeyRing({ key: currentKey, prevKey: previousKey });
    const fakeMailer: MailProvider = {
      name: 'smtp',
      enabled: true,
      sendRetrySafety: 'never',
      async send() {
        return { status: 'accepted' };
      },
    };
    const sendMail = await runMailJob(
      {
        runtime: worker,
        mailer: fakeMailer,
        templates: MARKETING_TEMPLATES,
        publicUrl: 'https://web.ludy-test.example',
        apiPublicUrl: 'https://api.ludy-test.example',
        bounceDomain: INBOUND_DOMAIN,
        workerDb,
        unsubscribeKeyRing: ring,
      },
      { orgId: owner.orgId, messageId: mail.id },
    );
    expect(sendMail).toEqual({ action: 'recorded', outcome: 'sent', code: null });

    const oldRing = parseUnsubscribeKeyRing(
      loadConfig({
        DATABASE_URL: 'postgres://localhost/x',
        AUTH_JWT_SECRET: 'e6-unit-test-jwt-secret-0123456789abcdef',
        AUTH_ISSUER: 'ludy-auth',
        EMAIL_UNSUBSCRIBE_KEY: previousKey,
      }),
    );

    const mailtoTok = signUnsubscribeMailtoToken(mail.id, oldRing)!;
    expect(verifyUnsubscribeMailtoToken(mailtoTok, ring)?.mailId).toBe(mail.id);
    const recipient = `unsubscribe+${mailtoTok}@${INBOUND_DOMAIN}`;

    // Verify 30-day mail_retention_purge retains zero-PII marketing routing payload for 400-day mailto: resolution.
    await admin(`UPDATE ludy_kernel.mail_message SET sent_at = now() - interval '35 days', updated_at = now() - interval '35 days' WHERE id = $1`, [mail.id]);
    const workerPurgeConn = new pg.Client({
      connectionString: (() => {
        const u = new URL(adminUrl);
        u.username = 'ludy_worker';
        u.password = 'test-worker-pw';
        return u.toString();
      })(),
    });
    await workerPurgeConn.connect();
    try {
      await workerPurgeConn.query('SELECT * FROM ludy_kernel.mail_retention_purge(100)');
    } finally {
      await workerPurgeConn.end();
    }

    // Envelope recipient priority: when RCPT TO is the org's document/inbox token while To: mentions unsubscribe+,
    // inbox routing wins and does NOT opt out the subscription!
    const orgTenant = await admin<{ inbound_token: string }>(`SELECT inbound_token FROM ludy_kernel.tenant WHERE org_id = $1`, [owner.orgId]);
    const docAddress = `${orgTenant[0]!.inbound_token}@${INBOUND_DOMAIN}`;
    const hijackRaw = buildPlainMail(`${docAddress}, ${recipient}`, 'sender@example.com');
    await acceptInboundEmail({ runtime: api, store, domain: INBOUND_DOMAIN }, hijackRaw, docAddress);
    const hijackPending = await admin<{ blob_id: string; sha256: string; size_bytes: string; recipient: string | null }>(
      `SELECT blob_id, raw_sha256 AS sha256, size_bytes::text, recipient FROM ludy_kernel.inbound_pending ORDER BY seq DESC LIMIT 1`,
    );
    const hijackRes = await processInboundEmail(
      { runtime: worker, store, domain: INBOUND_DOMAIN, extract, unsubscribeKeyRing: ring },
      {
        blobId: hijackPending[0]!.blob_id,
        sha256: hijackPending[0]!.sha256,
        sizeBytes: Number(hijackPending[0]!.size_bytes),
        recipient: hijackPending[0]!.recipient,
      },
    );
    expect('unsubscribe' in hijackRes).toBe(false);
    const subBeforeMailto = await admin<{ status: string }>(
      `SELECT status FROM ludy_email.subscription WHERE org_id = $1 AND contact_point_id = $2 AND topic_id = $3`,
      [owner.orgId, contact.id, topic.id],
    );
    expect(subBeforeMailto[0]?.status).toBe('subscribed');

    // Accept & process authentic mailto:unsubscribe+<token> even with unrelated From: header after 35 days.
    const raw = buildPlainMail(recipient, 'attacker@evil.example');
    const accepted = await acceptInboundEmail({ runtime: api, store, domain: INBOUND_DOMAIN }, raw, recipient);
    expect(accepted.accepted).toBe(true);
    const pending = await admin<{ blob_id: string; sha256: string; size_bytes: string; recipient: string | null }>(
      `SELECT blob_id, raw_sha256 AS sha256, size_bytes::text, recipient FROM ludy_kernel.inbound_pending ORDER BY seq DESC LIMIT 1`,
    );
    const processed = await processInboundEmail(
      { runtime: worker, store, domain: INBOUND_DOMAIN, extract, unsubscribeKeyRing: ring },
      {
        blobId: pending[0]!.blob_id,
        sha256: pending[0]!.sha256,
        sizeBytes: Number(pending[0]!.size_bytes),
        recipient: pending[0]!.recipient,
      },
    );
    expect(processed).toMatchObject({ duplicate: false, fileIds: [], unsubscribe: 'applied' });

    const subAfterMailto = await admin<{ status: string }>(
      `SELECT status FROM ludy_email.subscription WHERE org_id = $1 AND contact_point_id = $2 AND topic_id = $3`,
      [owner.orgId, contact.id, topic.id],
    );
    expect(subAfterMailto[0]?.status).toBe('unsubscribed');

    // Forged mailto token drops cleanly with zero mutation.
    const forgedRecipient = `unsubscribe+${'a'.repeat(52)}@${INBOUND_DOMAIN}`;
    const forgedRaw = buildPlainMail(forgedRecipient, 'anyone@example.com');
    await acceptInboundEmail({ runtime: api, store, domain: INBOUND_DOMAIN }, forgedRaw, forgedRecipient);
    const forgedPending = await admin<{ blob_id: string; sha256: string; size_bytes: string; recipient: string | null }>(
      `SELECT blob_id, raw_sha256 AS sha256, size_bytes::text, recipient FROM ludy_kernel.inbound_pending ORDER BY seq DESC LIMIT 1`,
    );
    const forgedRes = await processInboundEmail(
      { runtime: worker, store, domain: INBOUND_DOMAIN, extract, unsubscribeKeyRing: ring },
      {
        blobId: forgedPending[0]!.blob_id,
        sha256: forgedPending[0]!.sha256,
        sizeBytes: Number(forgedPending[0]!.size_bytes),
        recipient: forgedPending[0]!.recipient,
      },
    );
    expect(forgedRes).toMatchObject({ duplicate: false, fileIds: [], unsubscribe: 'dropped' });

    // Record a revocation row and verify org_purge deletes ludy_email.unsubscribe_revocation cleanly via kernel.org.purge.
    await api.execute(
      'email.unsubscribe_token.revoke',
      { tokenSha256: sha256Hex('dummy-token'), contactPointId: contact.id, mailId: mail.id, reason: 'purge-check' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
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
      [owner.orgId, '--reason', 'E6 unsubscribe org_purge check'],
    );
    expect(purgeCode, purgeLogs.join('\n')).toBe(0);
    const revRemaining = await admin<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_email.unsubscribe_revocation WHERE org_id = $1`,
      [owner.orgId],
    );
    expect(revRemaining[0]?.n).toBe('0');
    const purgeAudit = await admin<{ deleted_count: string }>(
      `SELECT detail->'counts'->'deleted'->>'ludy_email.unsubscribe_revocation' AS deleted_count
         FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'kernel.org.purge' AND outcome = 'ok'`,
      [owner.orgId],
    );
    expect(purgeAudit[0]?.deleted_count).toBe('1');
  });
});
