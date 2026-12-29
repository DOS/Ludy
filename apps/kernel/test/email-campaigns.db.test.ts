// SPDX-License-Identifier: AGPL-3.0-only
// Email E7 integration tests on PostgreSQL 17 (issue #544, Email plan sections 3.3, 3.6, 3.7, 3.11, 3.12, Exit criteria 2, 4, 5, 6):
// Audiences (lists & segments narrowed to subscribed minus suppressions), unverified domain blocking marketing,
// [QC] label enforcement, R2 human approval, agent/AI draft restrictions, four-eyes >500 default, revision/hash
// invalidation on edit, org-member-only test sends, 3-in-24h marketing cap (Decree 91/2020), pause/resume/cancel,
// crash-safe ambiguous non-retry, 7-day rolling complaint (>0.3%) & hard bounce (>5%) guard + owner R2 resume,
// List-Id / Feedback-ID / List-Unsubscribe headers, and org_purge cleanup.
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Database, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  vietnamDayBounds,
  vietnamToday,
  vietnamYesterday,
  type EmailAudience,
  type EmailAudienceDetail,
  type EmailCampaign,
  type EmailCampaignDetail,
  type EmailCampaignTestSendResult,
  type EmailContact,
  type EmailMarketingStatus,
  type EmailSenderDomain,
  type EmailTopic,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  generateVaultKey,
  mintContextToken,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import type { MailProvider, OutboundMail, SendResult } from '@ludy/mail';
import {
  EMAIL_DKIM_PROVIDER,
  configureEmail,
  emailCommands,
  emailQueries,
  newDomainMaterial,
} from '@ludy/mod-email';
import { loadConfig } from '../src/config.ts';
import { sweepEmailCampaigns } from '../src/email-campaigns.ts';
import { parseUnsubscribeKeyRing } from '../src/email-unsubscribe-tokens.ts';
import { processMailEvent } from '../src/mail-events.ts';
import { runMailJob, sweepMail, type MailJob } from '../src/mail-queue.ts';
import { MAIL_TEMPLATES } from '../src/mail-templates.ts';
import { orgPurgeCommand, runOrgPurge } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { inProcessExtract } from './extract-service.ts';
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

SUITE('email campaigns E7 end-to-end (#544)', () => {
  const dbName = `ludy_test_e7_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  let vault: CredentialVault;
  let tmpDir = '';
  const store = new MemoryStore();
  const unsubKey = randomBytes(32).toString('base64');

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID(), mfaAt: null });
  const runInRolledBackTx = async (
    targetPool: pg.Pool,
    setup: (client: pg.PoolClient) => Promise<void>,
    statement: string,
    params: unknown[] = [],
    onSuccess?: (client: pg.PoolClient) => Promise<void>,
  ): Promise<{ ok: true } | { ok: false; code?: string; message: string }> => {
    const client = await targetPool.connect();
    try {
      await client.query('BEGIN');
      await setup(client);
      await client.query(statement, params);
      if (onSuccess) await onSuccess(client);
      return { ok: true };
    } catch (error) {
      const err = error as { code?: string; message?: string };
      return {
        ok: false,
        ...(err.code !== undefined ? { code: err.code } : {}),
        message: String(err.message ?? error),
      };
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  };
  const runAsUserSql = (userId: string, orgId: string, statement: string, params: unknown[] = []) =>
    runInRolledBackTx(
      pool,
      async (client) => {
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
          orgId,
          mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '', {
            userId,
            orgId,
            sessionId: null,
            aal: 'aal1',
            mfaAt: null,
          }),
        ]);
      },
      statement,
      params,
    );
  const runAsWorkerSql = (
    orgId: string | null,
    statement: string,
    params: unknown[] = [],
    onSuccess?: (client: pg.PoolClient) => Promise<void>,
  ) =>
    runInRolledBackTx(
      workerPool,
      async (client) => {
        if (orgId) {
          await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
        }
      },
      statement,
      params,
      onSuccess,
    );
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

  async function drainQueuedMail(
    mailer: MailProvider,
    expectedOrgId?: string,
  ): Promise<number> {
    const cfg = loadConfig({
      DATABASE_URL: 'postgres://localhost/x',
      AUTH_JWT_SECRET: 'e7-unit-test-jwt-secret-0123456789abcdef',
      AUTH_ISSUER: 'ludy-auth',
      AUTH_SESSION_CHECK: 'jwt',
      PUBLIC_URL: 'https://ludy-test.example',
      PUBLIC_AUTH_URL: 'https://auth.ludy-test.example/auth/v1',
      EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      EMAIL_UNSUBSCRIBE_KEY: unsubKey,
    });
    const keyRing = parseUnsubscribeKeyRing(cfg);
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
          unsubscribeKeyRing: keyRing,
          templates: MAIL_TEMPLATES,
          publicUrl: 'https://ludy-test.example',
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
    await inProcessExtract();
    tmpDir = mkdtempSync(joinTmp());
  });

  function joinTmp() {
    return `${tmpdir()}/ludy-e7-${randomUUID().slice(0, 8)}`;
  }

  afterAll(async () => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces verified sender domain, [QC] label, R2 human approval, four-eyes >500 default, revision reset, member-only test sends, and List-Id/Feedback-ID/List-Unsubscribe headers', async () => {
    const owner = await seedOrg('E7Auth');
    const adminUser = await addMember(owner.orgId, 'admin', 'admin1');
    const outsider = await seedOrg('Outsider');

    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Bản tin tháng', preferenceText: 'Cập nhật mỗi tháng', isDefault: true },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const subContact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'khach-sub@example.test', name: 'Khách Đăng Ký', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const unsubContact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'khach-unsub@example.test', name: 'Khách Chưa Đăng Ký', topicIds: [], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const list = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Tệp Tháng 11' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute(
      'email.audience.members.add',
      { audienceId: list.id, contactPointIds: [subContact.id, unsubContact.id] },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    // Segment checks dynamic filtering + subscribed narrowing.
    const segment = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'segment', name: 'Phân khúc Người dùng', filter: { partyKind: 'person', topicId: topic.id } },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const segDetail = await api.query<EmailAudienceDetail>(
      'email.audience.get',
      { id: segment.id, topicId: topic.id },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(segDetail.eligibleCount).toBe(1);

    // [QC] auto-prepended without doubling.
    const camp = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Chiến dịch đầu tiên',
        topicId: topic.id,
        audienceId: list.id,
        locale: 'vi',
        fromLocalPart: 'news',
        subject: '[QC] Ưu đãi tháng 11 cho {{recipient_name}}',
        preheader: 'Tóm tắt ưu đãi',
        blocks: [{ type: 'text', text: 'Xin chào {{recipient_name}}' }],
      },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(camp.subject).toBe('[QC] Ưu đãi tháng 11 cho {{recipient_name}}');

    // Submit & approve R2.
    await api.execute('email.campaign.submit', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });

    // Agent actor cannot approve R2.
    await expect(
      worker.execute(
        'email.campaign.decide',
        { id: camp.id, decision: 'approved' },
        { actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() }, orgId: owner.orgId },
      ),
    ).rejects.toThrow();

    await api.execute(
      'email.campaign.decide',
      { id: camp.id, decision: 'approved', reason: 'Nội dung đạt chuẩn' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    // Unverified sender domain refuses schedule with MARKETING_DOMAIN_REQUIRED.
    await expect(
      api.execute('email.campaign.schedule', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId }),
    ).rejects.toThrow(/tên miền|MARKETING_DOMAIN_REQUIRED/);

    // Verify sender domain.
    await verifyDomain(owner.orgId, owner.userId, 'congty-e7.example.com');

    // Test send refuses non-member recipients and sends only to org's own members.
    await expect(
      api.execute(
        'email.campaign.test_send',
        { id: camp.id, memberUserIds: [outsider.userId] },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      ),
    ).rejects.toThrow(/thành viên/);

    const testRes = await api.execute<EmailCampaignTestSendResult>(
      'email.campaign.test_send',
      { id: camp.id, memberUserIds: [adminUser.userId, outsider.userId] },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(testRes.queuedCount).toBe(1);
    expect(testRes.mailedUserIds).toEqual([adminUser.userId]);
    expect(testRes.mailedEmails).toEqual([]);

    // External test-send accepts validated emails, deduplicates with members, respects marketing suppression,
    // rejects invalid/empty/>5 inputs, and leaves real send approval untouched (#13810).
    await expect(
      api.execute(
        'email.campaign.test_send',
        { id: camp.id, memberUserIds: [], emails: [] },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      ),
    ).rejects.toThrow();

    await expect(
      api.execute(
        'email.campaign.test_send',
        { id: camp.id, memberUserIds: [], emails: ['not-an-email'] },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      ),
    ).rejects.toThrow();

    await expect(
      api.execute(
        'email.campaign.test_send',
        {
          id: camp.id,
          memberUserIds: [],
          emails: ['a@example.test', 'b@example.test', 'c@example.test', 'd@example.test', 'e@example.test', 'f@example.test'],
        },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      ),
    ).rejects.toThrow();

    await api.execute(
      'kernel.mail.suppression.add',
      { email: 'suppressed-ext@example.test', scope: 'marketing' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    // Topic-unsubscribed contact (without mail_suppression row) must be skipped at both enqueue and render time.
    const optedOutEmail = 'opted-out-ext@example.test';
    const optedOutContact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: optedOutEmail, name: 'Opted Out', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute(
      'email.subscription.change',
      { contactPointId: optedOutContact.id, topicId: topic.id, action: 'opt_out' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const unsubTestRes = await api.execute<EmailCampaignTestSendResult>(
      'email.campaign.test_send',
      { id: camp.id, memberUserIds: [], emails: [optedOutEmail] },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(unsubTestRes.queuedCount).toBe(0);
    expect(unsubTestRes.skippedCount).toBe(1);
    expect(unsubTestRes.mailedEmails).toEqual([]);

    const unsubRender = await worker.query<{ sendable: boolean; skipReason?: string }>(
      'email.campaign.render_context',
      { campaignId: camp.id, testRecipientEmail: optedOutEmail, isExternalTest: true },
      { actor: SYSTEM, orgId: owner.orgId },
    );
    expect(unsubRender.sendable).toBe(false);
    expect(unsubRender.skipReason).toBe('unsubscribed');

    const extTestRes = await api.execute<EmailCampaignTestSendResult>(
      'email.campaign.test_send',
      {
        id: camp.id,
        memberUserIds: [adminUser.userId],
        emails: ['qa-ext@example.test', 'suppressed-ext@example.test'],
      },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(extTestRes.queuedCount).toBe(2);
    expect(extTestRes.skippedCount).toBe(1);
    expect(extTestRes.mailedUserIds).toEqual([adminUser.userId]);
    expect(extTestRes.mailedEmails).toEqual(['qa-ext@example.test']);

    const extMailRows = await admin<{ to_address: string; subject: string; stream: string; source: string; payload: string | Record<string, unknown> }>(
      `SELECT to_address, subject, stream, source, payload
         FROM ludy_kernel.mail_message
        WHERE org_id = $1::uuid
          AND source = 'email.campaign_test_external'
          AND to_address = 'qa-ext@example.test'`,
      [owner.orgId],
    );
    expect(extMailRows).toHaveLength(1);
    expect(extMailRows[0]!.subject).toMatch(/^\[TEST\] /);
    expect(extMailRows[0]!.stream).toBe('marketing');
    const parsedPayload =
      typeof extMailRows[0]!.payload === 'string'
        ? (JSON.parse(extMailRows[0]!.payload) as Record<string, unknown>)
        : extMailRows[0]!.payload;
    expect(parsedPayload.campaignRevision).toBe(camp.revision);
    expect(parsedPayload.contentHash).toBe(camp.contentHash);
    expect(parsedPayload.isExternalTest).toBe(true);
    expect(parsedPayload.testReplyTo).toBe(owner.email.toLowerCase());

    const replyToRender = await worker.query<{ sendable: boolean; replyTo: string | null; text: string }>(
      'email.campaign.render_context',
      {
        campaignId: camp.id,
        testRecipientEmail: 'qa-ext@example.test',
        isExternalTest: true,
        testReplyTo: owner.email.toLowerCase(),
      },
      { actor: SYSTEM, orgId: owner.orgId },
    );
    expect(replyToRender.sendable).toBe(true);
    expect(replyToRender.replyTo).toBe(owner.email.toLowerCase());
    expect(replyToRender.text).toMatch(/phản hồi email này|Reply to this email/i);

    // Pinned revision/contentHash refuses stale renders after draft edits.
    const staleRender = await worker.query<{ sendable: boolean; skipReason?: string }>(
      'email.campaign.render_context',
      {
        campaignId: camp.id,
        testRecipientEmail: 'qa-ext@example.test',
        campaignRevision: camp.revision + 1,
        expectedContentHash: '0'.repeat(64),
      },
      { actor: SYSTEM, orgId: owner.orgId },
    );
    expect(staleRender.sendable).toBe(false);
    expect(staleRender.skipReason).toBe('content_changed');

    // Audit log hashes external addresses (never plain PII).
    const auditRows = await admin<{ detail: Record<string, unknown> | string }>(
      `SELECT detail
         FROM ludy_kernel.audit_event
        WHERE org_id = $1::uuid
          AND command = 'email.campaign.test_send'
        ORDER BY occurred_at DESC
        LIMIT 1`,
      [owner.orgId],
    );
    expect(auditRows).toHaveLength(1);
    expect(JSON.stringify(auditRows[0]!.detail)).not.toContain('qa-ext@example.test');
    expect(JSON.stringify(auditRows[0]!.detail)).toContain('externalEmailHashes');

    // Enforce 24h per-address frequency cap (3 marketing mails/24h -> 4th external test is skipped).
    await api.execute(
      'email.campaign.test_send',
      { id: camp.id, memberUserIds: [], emails: ['qa-ext@example.test'] },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute(
      'email.campaign.test_send',
      { id: camp.id, memberUserIds: [], emails: ['qa-ext@example.test'] },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const freqCapRes = await api.execute<EmailCampaignTestSendResult>(
      'email.campaign.test_send',
      { id: camp.id, memberUserIds: [], emails: ['qa-ext@example.test'] },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(freqCapRes.queuedCount).toBe(0);
    expect(freqCapRes.skippedCount).toBe(1);
    expect(freqCapRes.mailedEmails).toEqual([]);

    // Canonical 24h cap counts old created_at rows when sent_at is recent (delayed queue delivery).
    const delayedSeedRes = await api.execute<EmailCampaignTestSendResult>(
      'email.campaign.test_send',
      { id: camp.id, memberUserIds: [], emails: ['delayed-freq@example.test'] },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(delayedSeedRes.queuedCount).toBe(1);
    const delayedSeedRows = await admin<{ id: string; to_hash: string }>(
      `SELECT id, to_hash
         FROM ludy_kernel.mail_message
        WHERE org_id = $1::uuid
          AND source = 'email.campaign_test_external'
          AND to_address = 'delayed-freq@example.test'`,
      [owner.orgId],
    );
    expect(delayedSeedRows).toHaveLength(1);
    const delayedHash = delayedSeedRows[0]!.to_hash;
    await admin(
      'DELETE FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND id = $2::uuid',
      [owner.orgId, delayedSeedRows[0]!.id],
    );
    const delayedFillerIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const did = randomUUID();
      delayedFillerIds.push(did);
      await admin(
        `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, message_id_header, status, created_at)
         VALUES ($1::uuid, $2::uuid, 'marketing', 'email.campaign_test_external', $3::uuid, 'email.campaign_test', 'delayed-freq@example.test', $4, '[TEST] delayed', $5, 'sending', now() - interval '48 hours')`,
        [owner.orgId, did, camp.id, delayedHash, `<${did}@example.test>`],
      );
      await admin(
        `UPDATE ludy_kernel.mail_message
            SET status = 'sent',
                sent_at = now() - interval '1 hour'
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [owner.orgId, did],
      );
    }
    const delayedFreqCapRes = await api.execute<EmailCampaignTestSendResult>(
      'email.campaign.test_send',
      { id: camp.id, memberUserIds: [], emails: ['delayed-freq@example.test'] },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(delayedFreqCapRes.queuedCount).toBe(0);
    expect(delayedFreqCapRes.skippedCount).toBe(1);
    expect(delayedFreqCapRes.mailedEmails).toEqual([]);
    await admin(
      'DELETE FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND id = ANY($2::uuid[])',
      [owner.orgId, delayedFillerIds],
    );

    // Enforce paused marketing guard on external test sends.
    const savedPause = await admin<{ guard_paused_at: Date | null }>(
      'SELECT guard_paused_at FROM ludy_email.marketing_setting WHERE org_id = $1::uuid',
      [owner.orgId],
    );
    await admin(
      `UPDATE ludy_email.marketing_setting SET guard_paused_at = now(), guard_pause_reason = 'complaint_rate' WHERE org_id = $1::uuid`,
      [owner.orgId],
    );
    await expect(
      api.execute(
        'email.campaign.test_send',
        { id: camp.id, memberUserIds: [], emails: ['guard-check@example.test'] },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      ),
    ).rejects.toThrow(/MARKETING_GUARD_PAUSED|guard/);
    const pausedRender = await worker.query<{ sendable: boolean; skipReason?: string }>(
      'email.campaign.render_context',
      { campaignId: camp.id, testRecipientEmail: 'guard-check@example.test', isExternalTest: true },
      { actor: SYSTEM, orgId: owner.orgId },
    );
    expect(pausedRender.sendable).toBe(false);
    expect(pausedRender.skipReason).toBe('paused');
    await admin(
      `UPDATE ludy_email.marketing_setting SET guard_paused_at = $2, guard_pause_reason = NULL WHERE org_id = $1::uuid`,
      [owner.orgId, savedPause[0]?.guard_paused_at ?? null],
    );

    // Enforce daily & monthly caps on external test sends.
    const savedCaps = await admin<{ warmup_daily_cap: number; max_daily_cap: number; monthly_send_cap: number | null }>(
      'SELECT warmup_daily_cap, max_daily_cap, monthly_send_cap FROM ludy_email.marketing_setting WHERE org_id = $1::uuid',
      [owner.orgId],
    );
    await admin(
      'UPDATE ludy_email.marketing_setting SET warmup_daily_cap = 1, max_daily_cap = 1 WHERE org_id = $1::uuid',
      [owner.orgId],
    );
    await expect(
      api.execute(
        'email.campaign.test_send',
        { id: camp.id, memberUserIds: [], emails: ['cap-day@example.test'] },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      ),
    ).rejects.toThrow(/DAILY_CAP_EXCEEDED|Daily send cap/);
    await admin(
      'UPDATE ludy_email.marketing_setting SET warmup_daily_cap = $2, max_daily_cap = $3, monthly_send_cap = 1 WHERE org_id = $1::uuid',
      [owner.orgId, savedCaps[0]!.warmup_daily_cap, savedCaps[0]!.max_daily_cap],
    );
    await expect(
      api.execute(
        'email.campaign.test_send',
        { id: camp.id, memberUserIds: [], emails: ['cap-month@example.test'] },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      ),
    ).rejects.toThrow(/MONTHLY_SEND_CAP_EXCEEDED|Monthly send cap/);
    await admin(
      'UPDATE ludy_email.marketing_setting SET monthly_send_cap = $2 WHERE org_id = $1::uuid',
      [owner.orgId, savedCaps[0]!.monthly_send_cap],
    );

    // Enforce rolling 20/hr org rate limit across test sends.
    const fillerIds: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const fid = randomUUID();
      fillerIds.push(fid);
      await admin(
        `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, message_id_header, status)
         VALUES ($1::uuid, $2::uuid, 'transactional', 'email.campaign_test', $3::uuid, 'email.campaign_test', $4, $5, '[TEST] filler', $6, 'queued')`,
        [owner.orgId, fid, camp.id, `filler-${i}@example.test`, sha256Hex(`filler-${i}`), `<${fid}@example.test>`],
      );
    }
    await expect(
      api.execute(
        'email.campaign.test_send',
        { id: camp.id, memberUserIds: [], emails: ['rate-limit@example.test'] },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      ),
    ).rejects.toThrow(/TEST_SEND_RATE_LIMITED|hourly limit/);
    await admin(
      'DELETE FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND id = ANY($2::uuid[])',
      [owner.orgId, fillerIds],
    );

    // A test mail loads a remote image for a person's own draft, and for a draft an AI app wrote shows each image as its description (#6481): no server outside learns when a member opens it.
    const imageBlocks = [
      { type: 'text', text: 'Xin chào {{recipient_name}}' },
      { type: 'image', url: 'https://tracker.example.net/open.gif?u=1', alt: 'Banner mùa thu' },
    ];
    const withImage = (name: string, aiDrafted: boolean) =>
      api.execute<EmailCampaign>(
        'email.campaign.create',
        { name, topicId: topic.id, audienceId: list.id, locale: 'vi', fromLocalPart: 'news', subject: `Thư có ảnh ${name}`, preheader: '', blocks: imageBlocks, ...(aiDrafted ? { aiDrafted: true } : {}) },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      );
    const testMail = (campaignId: string) =>
      worker.query<{ sendable: boolean; html: string; text: string }>(
        'email.campaign.render_context',
        { campaignId, testRecipientEmail: 'thanh-vien@example.test' },
        { actor: SYSTEM, orgId: owner.orgId },
      );
    const person = await testMail((await withImage('Ảnh của người', false)).id);
    expect(person.sendable).toBe(true);
    expect(person.html).toContain('<img src="https://tracker.example.net/open.gif?u=1"');
    const ai = await testMail((await withImage('Ảnh của trợ lý', true)).id);
    expect(ai.sendable).toBe(true);
    expect(ai.html).not.toContain('<img');
    expect(ai.html).not.toContain('tracker.example.net');
    expect(ai.html).toContain('Banner mùa thu');
    expect(ai.text).not.toContain('tracker.example.net');

    // Edit after approval bumps revision and returns to draft, clearing prior approval.
    const edited = await api.execute<EmailCampaign>(
      'email.campaign.update',
      {
        id: camp.id,
        name: 'Chiến dịch đầu tiên (sửa)',
        topicId: topic.id,
        audienceId: list.id,
        locale: 'vi',
        fromLocalPart: 'news',
        subject: 'Ưu đãi mới nhất',
        preheader: 'Mới cập nhật',
        blocks: [{ type: 'text', text: 'Chào {{recipient_name}}, ưu đãi mới!' }],
      },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(edited.status).toBe('draft');
    expect(edited.revision).toBe(2);
    expect(edited.subject).toBe('[QC] Ưu đãi mới nhất');

    // Re-submit and approve revision 2.
    await api.execute('email.campaign.submit', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });

    // Verify four-eyes rule using threshold = 0 (since eligibleCount = 1 > 0).
    await api.execute(
      'email.marketing_setting.update',
      { fourEyesEnabled: true, fourEyesAbove: 0 },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await expect(
      api.execute(
        'email.campaign.decide',
        { id: camp.id, decision: 'approved' },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      ),
    ).rejects.toThrow(/bốn mắt|FOUR_EYES_REQUIRED/);

    // Second owner/admin approves cleanly.
    await api.execute(
      'email.campaign.decide',
      { id: camp.id, decision: 'approved', reason: 'Người thứ hai duyệt' },
      { actor: asUser(adminUser.userId), orgId: owner.orgId },
    );

    // Schedule & sweep dispatch.
    await api.execute('email.campaign.schedule', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    const swept = await sweepEmailCampaigns(workerDb, worker);
    expect(swept).toBe(1);

    const sentOut: OutboundMail[] = [];
    const mockMailer: MailProvider = {
      name: 'resend',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send(mail) {
        sentOut.push(mail);
        return { status: 'accepted', providerMessageId: `prov-${sentOut.length}` };
      },
    };
    await drainQueuedMail(mockMailer, owner.orgId);

    // Should deliver campaign mail ONLY to subscribed contact + test mail to adminUser.
    const marketingSent = sentOut.filter((m) => m.to === 'khach-sub@example.test');
    expect(marketingSent).toHaveLength(1);
    const mail = marketingSent[0]!;
    expect(mail.subject).toBe('[QC] Ưu đãi mới nhất');
    expect(mail.fromAddress).toBe('news@congty-e7.example.com');
    expect(mail.listId).toBe(`<${topic.id}.congty-e7.example.com>`);
    expect(mail.feedbackId).toBe(`${camp.id}:${owner.orgId}:marketing:ludy`);
    expect(mail.listUnsubscribe?.some((u) => u.includes('/-/u/'))).toBe(true);
    expect(mail.listUnsubscribePost).toBe(true);
    expect(sentOut.some((m) => m.to === 'khach-unsub@example.test')).toBe(false);

    const detailAfter = await api.query<EmailCampaignDetail>(
      'email.campaign.get',
      { id: camp.id },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(detailAfter.campaign.status).toBe('sent');
    expect(detailAfter.counts.sent).toBe(1);
  });

  it('enforces 3-in-24h marketing cap per address, pause/resume, cancel, and never retries ambiguous sends', async () => {
    const owner = await seedOrg('E7Throttle');
    await verifyDomain(owner.orgId, owner.userId, 'throttle-e7.example.com');
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Khuyến mãi tuần', preferenceText: 'Tin khuyến mãi', isDefault: true },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const c1 = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'c1@example.test', name: 'C1', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const c2 = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'c2@example.test', name: 'C2', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const list = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Tệp Throttle' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute(
      'email.audience.members.add',
      { audienceId: list.id, contactPointIds: [c1.id, c2.id] },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const sent: OutboundMail[] = [];
    let forceAmbiguousForC2 = false;
    const mockMailer: MailProvider = {
      name: 'resend',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send(mail): Promise<SendResult> {
        if (forceAmbiguousForC2 && mail.to === 'c2@example.test') {
          return { status: 'unknown', code: 'SEND_TIMEOUT' };
        }
        sent.push(mail);
        return { status: 'accepted', providerMessageId: `msg-${randomUUID()}` };
      },
    };

    // Send 3 campaigns cleanly within 24h; on campaign 2 test ambiguous send on c2 (never retried),
    // and on campaign 4 verify 3-in-24h cap skips c1!
    for (let round = 1; round <= 4; round += 1) {
      const cp = await api.execute<EmailCampaign>(
        'email.campaign.create',
        {
          name: `Chiến dịch #${round}`,
          topicId: topic.id,
          audienceId: list.id,
          locale: 'vi',
          fromLocalPart: 'promo',
          subject: `Đợt ${round}`,
          preheader: '',
          blocks: [{ type: 'text', text: `Lần ${round}` }],
        },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      );
      await api.execute('email.campaign.submit', { id: cp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
      await api.execute('email.campaign.decide', { id: cp.id, decision: 'approved' }, { actor: asUser(owner.userId), orgId: owner.orgId });
      if (round === 4) {
        const c3 = await api.execute<EmailContact>(
          'email.contact.create',
          { email: 'c3@example.test', name: 'C3', topicIds: [topic.id], consentBasis: 'in_person' },
          { actor: asUser(owner.userId), orgId: owner.orgId },
        );
        await api.execute(
          'email.audience.members.add',
          { audienceId: list.id, contactPointIds: [c3.id] },
          { actor: asUser(owner.userId), orgId: owner.orgId },
        );
      }
      await api.execute('email.campaign.schedule', { id: cp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });

      if (round === 2) {
        // Test pause -> resume mid-schedule.
        await api.execute('email.campaign.pause', { id: cp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
        const pausedDetail = await api.query<EmailCampaignDetail>('email.campaign.get', { id: cp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
        expect(pausedDetail.campaign.status).toBe('paused');
        expect(pausedDetail.campaign.pauseReason).toBe('manual');
        await api.execute('email.campaign.resume', { id: cp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
        forceAmbiguousForC2 = true;
      } else {
        forceAmbiguousForC2 = false;
      }

      await worker.execute('email.campaign.dispatch', { campaignId: cp.id }, { actor: SYSTEM, orgId: owner.orgId });
      await drainQueuedMail(mockMailer, owner.orgId);

      // Re-running dispatch after ambiguous settle must never re-send c2!
      await worker.execute('email.campaign.dispatch', { campaignId: cp.id }, { actor: SYSTEM, orgId: owner.orgId });

      if (round === 2) {
        const d2 = await api.query<EmailCampaignDetail>('email.campaign.get', { id: cp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
        expect(d2.counts.ambiguous).toBe(1);
        expect(d2.counts.sent).toBe(1);
      }
      if (round === 4) {
        const d4 = await api.query<EmailCampaignDetail>('email.campaign.get', { id: cp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
        expect(d4.counts.skipped).toBe(2);
        expect(d4.counts.sent).toBe(1);
        const skippedC1 = d4.recipients.find((r) => r.email === 'c1@example.test');
        expect(skippedC1?.skipReason).toBe('freq_cap_24h');
        const skippedC2 = d4.recipients.find((r) => r.email === 'c2@example.test');
        expect(skippedC2?.skipReason).toBe('freq_cap_24h');
        const sentC3 = d4.recipients.find((r) => r.email === 'c3@example.test');
        expect(sentC3?.status).toBe('sent');
      }
    }

    // c1 received at most 3 marketing mails across 4 campaigns in 24h!
    expect(sent.filter((m) => m.to === 'c1@example.test')).toHaveLength(3);
  });

  it('auto-pauses org on 7-day complaint (>0.3%) or hard bounce (>5%) thresholds without affecting other orgs, requires owner R2 resume, and cleans up on org_purge', async () => {
    const orgA = await seedOrg('E7GuardA');
    const orgB = await seedOrg('E7GuardB');
    const adminA = await addMember(orgA.orgId, 'admin', 'guardadmin');
    const memberA = await addMember(orgA.orgId, 'member', 'guardmember');
    await verifyDomain(orgA.orgId, orgA.userId, 'guard-a.example.com');
    await verifyDomain(orgB.orgId, orgB.userId, 'guard-b.example.com');

    const topicA = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Tin A', preferenceText: 'Tin A', isDefault: true },
      { actor: asUser(orgA.userId), orgId: orgA.orgId },
    );
    const contactA = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'victim-a@example.test', name: 'A', topicIds: [topicA.id], consentBasis: 'in_person' },
      { actor: asUser(orgA.userId), orgId: orgA.orgId },
    );
    const listA = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'List A' },
      { actor: asUser(orgA.userId), orgId: orgA.orgId },
    );
    await api.execute('email.audience.members.add', { audienceId: listA.id, contactPointIds: [contactA.id] }, { actor: asUser(orgA.userId), orgId: orgA.orgId });

    const campA = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Camp A',
        topicId: topicA.id,
        audienceId: listA.id,
        locale: 'vi',
        fromLocalPart: 'news',
        subject: 'Gửi A',
        preheader: '',
        blocks: [{ type: 'text', text: 'Hello A' }],
      },
      { actor: asUser(orgA.userId), orgId: orgA.orgId },
    );
    await api.execute('email.campaign.submit', { id: campA.id }, { actor: asUser(orgA.userId), orgId: orgA.orgId });
    await api.execute('email.campaign.decide', { id: campA.id, decision: 'approved' }, { actor: asUser(orgA.userId), orgId: orgA.orgId });
    await api.execute('email.campaign.schedule', { id: campA.id }, { actor: asUser(orgA.userId), orgId: orgA.orgId });

    const providerMsgIds: string[] = [];
    const mailer: MailProvider = {
      name: 'resend',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send() {
        const pid = `resend-${randomUUID()}`;
        providerMsgIds.push(pid);
        return { status: 'accepted', providerMessageId: pid };
      },
    };
    await worker.execute('email.campaign.dispatch', { campaignId: campA.id }, { actor: SYSTEM, orgId: orgA.orgId });
    await drainQueuedMail(mailer, orgA.orgId);
    expect(providerMsgIds).toHaveLength(1);

    // Record synthetic complaint webhook event -> rate = 1/1 = 100% > 0.3% -> orgA paused automatically.
    await processMailEvent(
      { runtime: worker, workerDb },
      {
        provider: 'resend',
        providerEventId: `ev-${randomUUID()}`,
        providerMessageId: providerMsgIds[0]!,
        kind: 'complaint',
        occurredAt: new Date().toISOString(),
        detail: { reason: 'feedback_loop' },
      },
    );

    const statusA = await api.query<EmailMarketingStatus>('email.marketing.status', {}, { actor: asUser(orgA.userId), orgId: orgA.orgId });
    expect(statusA.setting.guardPausedAt).not.toBeNull();
    expect(statusA.setting.guardPauseReason).toBe('complaint_rate');
    expect(statusA.metrics.complaintsSupported).toBe(true);

    // Org B stays completely unaffected.
    const statusB = await api.query<EmailMarketingStatus>('email.marketing.status', {}, { actor: asUser(orgB.userId), orgId: orgB.orgId });
    expect(statusB.setting.guardPausedAt).toBeNull();

    // Subsequent campaign schedule on org A is blocked while guard paused.
    const campA2 = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Camp A2',
        topicId: topicA.id,
        audienceId: listA.id,
        locale: 'vi',
        fromLocalPart: 'news',
        subject: 'Gửi A2',
        preheader: '',
        blocks: [{ type: 'text', text: 'Hello A2' }],
      },
      { actor: asUser(orgA.userId), orgId: orgA.orgId },
    );
    await api.execute('email.campaign.submit', { id: campA2.id }, { actor: asUser(orgA.userId), orgId: orgA.orgId });
    await api.execute('email.campaign.decide', { id: campA2.id, decision: 'approved' }, { actor: asUser(orgA.userId), orgId: orgA.orgId });
    await expect(
      api.execute('email.campaign.schedule', { id: campA2.id }, { actor: asUser(orgA.userId), orgId: orgA.orgId }),
    ).rejects.toThrow(/bảo vệ|MARKETING_GUARD_PAUSED/);

    // Admin (non-owner) cannot resume marketing guard.
    await expect(
      api.execute('email.guard.resume', { reason: 'Admin trying' }, { actor: asUser(adminA.userId), orgId: orgA.orgId }),
    ).rejects.toThrow();

    // Direct SQL tampering with read-only rate columns and guard state is blocked (#6335).
    for (const actorId of [orgA.userId, adminA.userId]) {
      expect(
        await runAsUserSql(actorId, orgA.orgId, 'UPDATE ludy_email.marketing_setting SET guard_complaint_rate = 0 WHERE org_id = $1', [orgA.orgId]),
      ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/permission denied/) });
      expect(
        await runAsUserSql(actorId, orgA.orgId, 'UPDATE ludy_email.marketing_setting SET guard_bounce_rate = 0 WHERE org_id = $1', [orgA.orgId]),
      ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/permission denied/) });
      expect(
        await runAsUserSql(actorId, orgA.orgId, `UPDATE ludy_email.marketing_setting SET guard_pause_reason = 'both' WHERE org_id = $1`, [orgA.orgId]),
      ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/MARKETING_SETTING_SYSTEM_ONLY/) });
      expect(
        await runAsUserSql(actorId, orgA.orgId, 'UPDATE ludy_email.marketing_setting SET guard_pause_reason = NULL WHERE org_id = $1', [orgA.orgId]),
      ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/MARKETING_SETTING_SYSTEM_ONLY/) });
      expect(
        await runAsUserSql(actorId, orgA.orgId, `UPDATE ludy_email.marketing_setting SET guard_resume_reason = 'Forged' WHERE org_id = $1`, [orgA.orgId]),
      ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/MARKETING_GUARD_RESUME_OWNER_ONLY/) });
    }
    expect(
      await runAsUserSql(
        orgA.userId,
        orgA.orgId,
        `UPDATE ludy_email.marketing_setting
            SET guard_paused_at = NULL,
                guard_resumed_at = now(),
                guard_resumed_by = $2,
                guard_resume_reason = 'Incomplete clear'
          WHERE org_id = $1`,
        [orgA.orgId, orgA.userId],
      ),
    ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/MARKETING_GUARD_RESUME_OWNER_ONLY/) });
    expect(
      await runAsUserSql(
        orgA.userId,
        orgA.orgId,
        `UPDATE ludy_email.marketing_setting
            SET guard_paused_at = NULL,
                guard_pause_reason = 'both',
                guard_resumed_at = now(),
                guard_resumed_by = $2,
                guard_resume_reason = 'Tamper reason'
          WHERE org_id = $1`,
        [orgA.orgId, orgA.userId],
      ),
    ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/MARKETING_GUARD_RESUME_OWNER_ONLY/) });
    expect(
      await runAsUserSql(
        orgA.userId,
        orgA.orgId,
        `UPDATE ludy_email.marketing_setting
            SET guard_paused_at = NULL,
                guard_pause_reason = NULL,
                guard_resumed_at = now(),
                guard_resumed_by = $2,
                guard_resume_reason = 'Tamper rates',
                guard_complaint_rate = 0,
                guard_bounce_rate = 0
          WHERE org_id = $1`,
        [orgA.orgId, orgA.userId],
      ),
    ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/permission denied/) });
    expect(
      await runAsUserSql(
        orgA.userId,
        orgA.orgId,
        `SELECT ludy_email.marketing_guard_pause(now(), 'complaint_rate', 0.01::numeric, 0.0::numeric)`,
      ),
    ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/permission denied/) });
    expect(
      await runAsWorkerSql(
        null,
        `SELECT ludy_email.marketing_guard_pause(now(), 'complaint_rate', 0.01::numeric, 0.0::numeric)`,
      ),
    ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/NO_CONTEXT/) });
    expect(
      await runAsWorkerSql(orgA.orgId, 'UPDATE ludy_email.marketing_setting SET guard_complaint_rate = 0 WHERE org_id = $1', [orgA.orgId]),
    ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/permission denied/) });

    // Owner resumes with reason -> guard lifted, guardPauseReason cleared atomically, and window restarts cleanly.
    const resumed = await api.execute<EmailMarketingStatus>(
      'email.guard.resume',
      { reason: 'Đã làm sạch danh sách và kiểm tra DMARC' },
      { actor: asUser(orgA.userId), orgId: orgA.orgId },
    );
    expect(resumed.setting.guardPausedAt).toBeNull();
    expect(resumed.setting.guardPauseReason).toBeNull();
    expect(resumed.setting.guardResumeReason).toContain('làm sạch');
    expect(resumed.metrics.sentCount).toBe(0);

    // Post-resume direct tampering with guard columns remains blocked for tenant users.
    expect(
      await runAsUserSql(orgA.userId, orgA.orgId, `UPDATE ludy_email.marketing_setting SET guard_pause_reason = 'complaint_rate' WHERE org_id = $1`, [orgA.orgId]),
    ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/MARKETING_SETTING_SYSTEM_ONLY/) });
    expect(
      await runAsUserSql(orgA.userId, orgA.orgId, `UPDATE ludy_email.marketing_setting SET guard_resume_reason = 'Edited' WHERE org_id = $1`, [orgA.orgId]),
    ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/MARKETING_GUARD_RESUME_OWNER_ONLY/) });
    expect(
      await runAsUserSql(memberA.userId, orgA.orgId, 'UPDATE ludy_email.marketing_setting SET click_tracking_enabled = true WHERE org_id = $1', [orgA.orgId]),
    ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/MARKETING_SETTING_FORBIDDEN/) });
    expect(
      await runAsUserSql(orgA.userId, orgA.orgId, 'UPDATE ludy_email.marketing_setting SET click_tracking_enabled = true WHERE org_id = $1', [orgA.orgId]),
    ).toEqual({ ok: true });
    expect(
      await runAsWorkerSql(
        orgA.orgId,
        `SELECT ludy_email.marketing_guard_pause('2027-01-02T03:04:05.000Z'::timestamptz, 'hard_bounce_rate', 0.00123::numeric, 0.06789::numeric)`,
        [],
        async (client) => {
          const { rows } = await client.query<{
            guard_paused_at: Date | null;
            guard_pause_reason: string | null;
            guard_complaint_rate: string | null;
            guard_bounce_rate: string | null;
          }>(
            `SELECT guard_paused_at, guard_pause_reason, guard_complaint_rate, guard_bounce_rate
               FROM ludy_email.marketing_setting
              WHERE org_id = $1`,
            [orgA.orgId],
          );
          expect(rows[0]).toMatchObject({
            guard_paused_at: new Date('2027-01-02T03:04:05.000Z'),
            guard_pause_reason: 'hard_bounce_rate',
            guard_complaint_rate: '0.00123',
            guard_bounce_rate: '0.06789',
          });
        },
      ),
    ).toEqual({ ok: true });

    // Org purge cleans up all E7 tables cleanly when org is offboarding with aged export.
    const dayMs = 86_400_000;
    const cAdmin = new pg.Client({ connectionString: adminUrl });
    await cAdmin.connect();
    try {
      await cAdmin.query('BEGIN');
      await cAdmin.query('SET LOCAL session_replication_role = replica');
      await cAdmin.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA.orgId]);
      await cAdmin.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          orgA.orgId,
          new Date(Date.now() - 36 * dayMs),
          orgA.userId,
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
      [orgA.orgId, '--reason', 'E7 campaigns org_purge check'],
    );
    expect(purgeCode, purgeLogs.join('\n')).toBe(0);
    const remaining = await admin<{ cnt: string }>(
      `SELECT (
        (SELECT count(*) FROM ludy_email.audience WHERE org_id = $1) +
        (SELECT count(*) FROM ludy_email.campaign WHERE org_id = $1) +
        (SELECT count(*) FROM ludy_email.campaign_approval WHERE org_id = $1) +
        (SELECT count(*) FROM ludy_email.campaign_link WHERE org_id = $1) +
        (SELECT count(*) FROM ludy_email.campaign_recipient WHERE org_id = $1) +
        (SELECT count(*) FROM ludy_email.marketing_setting WHERE org_id = $1)
      )::text AS cnt`,
      [orgA.orgId],
    );
    expect(Number(remaining[0]?.cnt ?? '-1')).toBe(0);
  });

  it('pauses self-approved campaigns during worker dispatch when fourEyesAbove drops below recipient count and seals campaign_has_independent_approver', async () => {
    const owner = await seedOrg('E7FourEyesNeg');
    await verifyDomain(owner.orgId, owner.userId, 'foureyes-neg.example.com');
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Tin nội bộ', preferenceText: 'Tin nội bộ', isDefault: true },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const contact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'neg-sub@example.test', name: 'Sub', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const list = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'List Neg' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute(
      'email.audience.members.add',
      { audienceId: list.id, contactPointIds: [contact.id] },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const camp = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Self Approved Camp',
        topicId: topic.id,
        audienceId: list.id,
        locale: 'vi',
        fromLocalPart: 'news',
        subject: 'Kiểm tra bốn mắt',
        preheader: '',
        blocks: [{ type: 'text', text: 'Xin chào {{recipient_name}}' }],
      },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute('email.campaign.submit', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.campaign.decide', { id: camp.id, decision: 'approved' }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.campaign.schedule', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });

    // Lower fourEyesAbove below recipient count (1 > 0) after scheduling, before worker dispatch.
    await api.execute(
      'email.marketing_setting.update',
      { fourEyesEnabled: true, fourEyesAbove: 0 },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const swept = await sweepEmailCampaigns(workerDb, worker);
    expect(swept).toBe(1);

    const sentOut: OutboundMail[] = [];
    const mockMailer: MailProvider = {
      name: 'resend',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send(mail) {
        sentOut.push(mail);
        return { status: 'accepted', providerMessageId: 'neg-1' };
      },
    };
    const queuedCount = await drainQueuedMail(mockMailer, owner.orgId);
    expect(queuedCount).toBe(0);
    expect(sentOut).toHaveLength(0);

    const pausedDetail = await api.query<EmailCampaignDetail>(
      'email.campaign.get',
      { id: camp.id },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(pausedDetail.campaign.status).toBe('paused');
    expect(pausedDetail.campaign.pauseReason).toBe('manual');
    expect(pausedDetail.campaign.queuedCount).toBe(0);

    // Non-worker role (ludy_app) and unsealed ludy_worker without system context cannot call predicate.
    await expect(pool.query('SELECT ludy_email.campaign_has_independent_approver($1)', [camp.id])).rejects.toThrow();
    await expect(workerPool.query('SELECT ludy_email.campaign_has_independent_approver($1)', [camp.id])).rejects.toThrow(/NO_CONTEXT/);
  });

  it('scales warm-up cap only when yesterday (Vietnam day) reached half cap cleanly, never on a single send or dirty bounce rate (#8208)', async () => {
    const now = new Date();
    const todayVn = vietnamToday(now);
    const yesterdayVn = vietnamYesterday(now);
    const { start: yesterdayStart } = vietnamDayBounds(yesterdayVn);
    const yesterdayNoon = new Date(yesterdayStart.getTime() + 12 * 3_600_000);
    const threeDaysAgo = new Date(yesterdayStart.getTime() - 2 * 86_400_000 + 12 * 3_600_000);

    async function setupWarmupOrg(tag: string) {
      const owner = await seedOrg(`Warmup${tag}`);
      await verifyDomain(owner.orgId, owner.userId, `warmup-${tag.toLowerCase()}.example.com`);
      const topic = await api.execute<EmailTopic>(
        'email.topic.create',
        { name: `Tin ${tag}`, preferenceText: `Tin ${tag}`, isDefault: true },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      );
      const contact = await api.execute<EmailContact>(
        'email.contact.create',
        { email: `sub-${tag.toLowerCase()}@example.test`, name: 'Sub', topicIds: [topic.id], consentBasis: 'in_person' },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      );
      const list = await api.execute<EmailAudience>(
        'email.audience.create',
        { kind: 'list', name: `List ${tag}` },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      );
      await api.execute(
        'email.audience.members.add',
        { audienceId: list.id, contactPointIds: [contact.id] },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      );
      const camp = await api.execute<EmailCampaign>(
        'email.campaign.create',
        {
          name: `Camp ${tag}`,
          topicId: topic.id,
          audienceId: list.id,
          locale: 'vi',
          fromLocalPart: 'news',
          subject: `Warmup ${tag}`,
          preheader: '',
          blocks: [{ type: 'text', text: 'Xin chào' }],
        },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      );
      await api.execute('email.campaign.submit', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
      await api.execute('email.campaign.decide', { id: camp.id, decision: 'approved' }, { actor: asUser(owner.userId), orgId: owner.orgId });
      await api.execute('email.campaign.schedule', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
      await admin(
        `INSERT INTO ludy_email.marketing_setting (org_id, warmup_daily_cap, warmup_last_scaled_on)
         VALUES ($1, 50, $2::date)
         ON CONFLICT (org_id) DO UPDATE SET warmup_daily_cap = 50, warmup_last_scaled_on = $2::date`,
        [owner.orgId, yesterdayVn],
      );
      return { owner, camp };
    }

    async function seedSentMessages(orgId: string, count: number, sentAt: Date, hardBounces = 0) {
      const ids = Array.from({ length: count }, () => randomUUID());
      const hashes = ids.map((id) => sha256Hex(`${orgId}-${id}`));
      const headers = ids.map((id) => `<${id}@example.test>`);
      const bounceIds = ids.slice(0, hardBounces);
      // Step through mail_message_guard's valid state transitions (sending -> sent -> delivered/bounced).
      await admin(
        `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, template_key, to_hash, message_id_header, status, created_at, updated_at)
         SELECT $1::uuid, u.id, 'marketing', 'email.campaign', 'email.campaign', u.to_hash, u.header, 'sending', $5::timestamptz, $5::timestamptz
           FROM UNNEST($2::uuid[], $3::text[], $4::text[]) AS u(id, to_hash, header)`,
        [orgId, ids, hashes, headers, sentAt],
      );
      await admin(
        `UPDATE ludy_kernel.mail_message
            SET status = 'sent', sent_at = $3::timestamptz, updated_at = $3::timestamptz
          WHERE org_id = $1::uuid AND id = ANY($2::uuid[])`,
        [orgId, ids, sentAt],
      );
      await admin(
        `UPDATE ludy_kernel.mail_message
            SET status = CASE WHEN id = ANY($3::uuid[]) THEN 'bounced' ELSE 'delivered' END,
                updated_at = $4::timestamptz
          WHERE org_id = $1::uuid AND id = ANY($2::uuid[])`,
        [orgId, ids, bounceIds, sentAt],
      );
      if (hardBounces > 0) {
        const eventIds = bounceIds.map((id) => `ev-${id}`);
        await admin(
          `INSERT INTO ludy_kernel.mail_event (org_id, message_id, provider, provider_event_id, kind, occurred_at)
           SELECT $1::uuid, u.msg_id, 'resend', u.ev_id, 'bounce_hard', $4::timestamptz
             FROM UNNEST($2::uuid[], $3::text[]) AS u(msg_id, ev_id)`,
          [orgId, bounceIds, eventIds, sentAt],
        );
      }
    }

    // 1) Under half cap (1 test send yesterday out of cap 50): cap stays 50.
    const low = await setupWarmupOrg('Low');
    await seedSentMessages(low.owner.orgId, 1, yesterdayNoon);
    await worker.execute('email.campaign.dispatch', { campaignId: low.camp.id }, { actor: SYSTEM, orgId: low.owner.orgId });
    const lowStatus = await api.query<EmailMarketingStatus>('email.marketing.status', {}, { actor: asUser(low.owner.userId), orgId: low.owner.orgId });
    expect(lowStatus.setting.warmupDailyCap).toBe(50);

    // 2) Full clean day (25 clean sends = half of cap 50): cap doubles to 100 and last_scaled_on advances to today VN.
    const clean = await setupWarmupOrg('Clean');
    await seedSentMessages(clean.owner.orgId, 25, yesterdayNoon);
    await worker.execute('email.campaign.dispatch', { campaignId: clean.camp.id }, { actor: SYSTEM, orgId: clean.owner.orgId });
    const cleanStatus = await api.query<EmailMarketingStatus>('email.marketing.status', {}, { actor: asUser(clean.owner.userId), orgId: clean.owner.orgId });
    expect(cleanStatus.setting.warmupDailyCap).toBe(100);
    const cleanRow = await admin<{ last_scaled: string }>(
      `SELECT warmup_last_scaled_on::text AS last_scaled FROM ludy_email.marketing_setting WHERE org_id = $1`,
      [clean.owner.orgId],
    );
    expect(cleanRow[0]?.last_scaled).toBe(todayVn);

    // 3) Dirty yesterday (50 sends with 3 hard bounces = 6% >= 5%), even while 7-day rolling rate is kept < 5% by prior clean sends: cap stays 50.
    const dirty = await setupWarmupOrg('Dirty');
    await seedSentMessages(dirty.owner.orgId, 100, threeDaysAgo, 0);
    await seedSentMessages(dirty.owner.orgId, 50, yesterdayNoon, 3);
    await worker.execute('email.campaign.dispatch', { campaignId: dirty.camp.id }, { actor: SYSTEM, orgId: dirty.owner.orgId });
    const dirtyStatus = await api.query<EmailMarketingStatus>('email.marketing.status', {}, { actor: asUser(dirty.owner.userId), orgId: dirty.owner.orgId });
    expect(dirtyStatus.setting.guardPausedAt).toBeNull();
    expect(dirtyStatus.setting.warmupDailyCap).toBe(50);
  });

  it('settles campaign mails without full recipient recount until the last pending/queued row, and keeps counts exact under interleaved concurrent settles (#8203)', async () => {
    const owner = await seedOrg('E7PerfSettle');
    await verifyDomain(owner.orgId, owner.userId, 'perf-settle-e7.example.com');
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Perf settle', preferenceText: 'Updates', isDefault: true },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const cpIds: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const c = await api.execute<EmailContact>(
        'email.contact.create',
        { email: `perf-settle-${i}@example.test`, name: `Recipient ${i}`, topicIds: [topic.id], consentBasis: 'in_person' },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      );
      cpIds.push(c.id);
    }
    const list = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Perf settle list' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute(
      'email.audience.members.add',
      { audienceId: list.id, contactPointIds: cpIds },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const camp = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Perf settle campaign',
        topicId: topic.id,
        audienceId: list.id,
        locale: 'vi',
        fromLocalPart: 'news',
        subject: 'Perf settle subject',
        preheader: '',
        blocks: [{ type: 'text', text: 'Xin chào {{recipient_name}}' }],
      },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute('email.campaign.submit', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.campaign.decide', { id: camp.id, decision: 'approved' }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute('email.campaign.schedule', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });

    const dispatched = await worker.execute<{ action: string; queued: number; skipped: number }>(
      'email.campaign.dispatch',
      { campaignId: camp.id },
      { actor: SYSTEM, orgId: owner.orgId },
    );
    expect(dispatched).toEqual({ action: 'dispatched', queued: 6, skipped: 0 });

    const recRows = await admin<{ mail_message_id: string }>(
      `SELECT mail_message_id FROM ludy_email.campaign_recipient
        WHERE org_id = $1 AND campaign_id = $2 AND mail_message_id IS NOT NULL
        ORDER BY id ASC`,
      [owner.orgId, camp.id],
    );
    expect(recRows).toHaveLength(6);
    const mailIds = recRows.map((r) => r.mail_message_id);

    const recordedSql: string[] = [];
    const loggedWorkerDb = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: workerPool }),
      log(event) {
        if (event.level === 'query') recordedSql.push(event.query.sql);
      },
    });
    const loggedWorker = new Runtime(loggedWorkerDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register({
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: INBOUND_DOMAIN }), ...emailQueries],
    });

    const isFullRecount = (s: string) => s.includes('campaign_recipient') && s.toLowerCase().includes('group by');
    const isCampaignLock = (s: string) => s.includes('"ludy_email"."campaign"') && s.toLowerCase().includes('for update');

    // Settle the first 3 recipients: neither full recipient recount nor campaign row lock should run.
    for (let i = 0; i < 3; i += 1) {
      recordedSql.length = 0;
      const outcome = i === 0 ? 'failed' : 'sent';
      const res = await loggedWorker.execute<{ updated: boolean }>(
        'email.campaign.mail_settled',
        { mailMessageId: mailIds[i]!, outcome },
        { actor: SYSTEM, orgId: owner.orgId },
      );
      expect(res.updated).toBe(true);
      expect(recordedSql.filter(isFullRecount)).toHaveLength(0);
      expect(recordedSql.filter(isCampaignLock)).toHaveLength(0);
    }

    const midDetail = await api.query<EmailCampaignDetail>('email.campaign.get', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(midDetail.campaign.status).toBe('sending');

    // Settle the last 3 recipients concurrently (interleaved): campaign must finalize to 'sent' with exact counts.
    recordedSql.length = 0;
    const outcomes = ['sent', 'ambiguous', 'sent'] as const;
    await Promise.all(
      mailIds.slice(3).map((mailMessageId, idx) =>
        loggedWorker.execute<{ updated: boolean }>(
          'email.campaign.mail_settled',
          { mailMessageId, outcome: outcomes[idx]! },
          { actor: SYSTEM, orgId: owner.orgId },
        ),
      ),
    );
    expect(recordedSql.filter(isFullRecount).length).toBeGreaterThanOrEqual(1);

    const doneDetail = await api.query<EmailCampaignDetail>('email.campaign.get', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    expect(doneDetail.campaign.status).toBe('sent');
    expect(doneDetail.campaign.sentAt).not.toBeNull();
    expect(doneDetail.campaign.totalRecipients).toBe(6);
    expect(doneDetail.campaign.queuedCount).toBe(6);
    expect(doneDetail.campaign.skippedCount).toBe(0);
    expect(doneDetail.counts).toMatchObject({ total: 6, pending: 0, queued: 0, skipped: 0, sent: 4, failed: 1, ambiguous: 1 });

    // Replaying mail_settled on an already-sent campaign must stay idempotent and skip the full recount.
    recordedSql.length = 0;
    await loggedWorker.execute('email.campaign.mail_settled', { mailMessageId: mailIds[5]!, outcome: 'sent' }, { actor: SYSTEM, orgId: owner.orgId });
    expect(recordedSql.filter(isFullRecount)).toHaveLength(0);
  });
});
