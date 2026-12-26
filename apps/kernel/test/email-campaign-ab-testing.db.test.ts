// SPDX-License-Identifier: AGPL-3.0-only
// Email campaign subject A/B testing end-to-end DB tests on PostgreSQL 17 (#8769):
// 1. Dual-variant [QC] normalization, content linting, content_hash invalidation on Subject B edit,
//    and minimum 20 eligible recipients refusal.
// 2. Deterministic stratified test split (A/B) holding remainder, wait window enforcement,
//    zero-PII per-variant opt-in click tracking, automatic winner decision, and remainder send
//    honoring mid-flight suppression and 3-in-24h cap.
// 3. R2 human early winner pick (email.campaign.pick_winner), role/immutability guards, and immediate remainder release.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  EmailAudience,
  EmailCampaign,
  EmailCampaignDetail,
  EmailContact,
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
import { resolveCampaignClickRedirect } from '../src/email-click.ts';
import { parseUnsubscribeKeyRing, signCampaignClickToken } from '../src/email-unsubscribe-tokens.ts';
import { processMailEvent } from '../src/mail-events.ts';
import { runMailJob, sweepMail, type MailJob } from '../src/mail-queue.ts';
import { MAIL_TEMPLATES } from '../src/mail-templates.ts';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const INBOUND_DOMAIN = 'in.ludy-ab.example';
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

SUITE('email campaign subject A/B testing end-to-end (#8769)', () => {
  const dbName = `ludy_test_email_ab_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  let vault: CredentialVault;
  const store = new MemoryStore();
  const unsubKey = randomBytes(32).toString('base64');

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

  function makeKeyRing() {
    const cfg = loadConfig({
      DATABASE_URL: 'postgres://localhost/x',
      AUTH_JWT_SECRET: 'ab-unit-test-jwt-secret-0123456789abcdef',
      AUTH_ISSUER: 'ludy-auth',
      AUTH_SESSION_CHECK: 'jwt',
      PUBLIC_URL: 'https://ludy-ab.example',
      PUBLIC_AUTH_URL: 'https://auth.ludy-ab.example/auth/v1',
      EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      EMAIL_UNSUBSCRIBE_KEY: unsubKey,
    });
    return parseUnsubscribeKeyRing(cfg);
  }

  async function seedOrg(label: string) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`.toLowerCase();
    const userId = await upsertIdentity(createDb(pool), {
      issuer: 'test',
      subject: tag,
      email: `${tag}@example.com`,
      name: `Owner ${label}`,
    });
    const org = await createOrg(api, asUser(userId), `Công ty ${label}`, randomUUID());
    return { userId, orgId: org.orgId, slug: org.slug };
  }

  async function addMember(orgId: string, role: 'admin' | 'member', label: string) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`.toLowerCase();
    const userId = await upsertIdentity(createDb(pool), {
      issuer: 'test',
      subject: tag,
      email: `${tag}@example.com`,
      name: `User ${label}`,
    });
    await admin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)`, [orgId, userId, role]);
    return { userId };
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

  async function drainQueuedMail(mailer: MailProvider, expectedOrgId?: string): Promise<number> {
    const keyRing = makeKeyRing();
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
          publicUrl: 'https://ludy-ab.example',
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

    configureEmail({ spfInclude: null, deploymentFrom: 'noreply@ludy-ab.example', complaintsSupported: true });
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
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces dual-variant [QC], lint, hash invalidation, min-20 recipients, stratified split, opt-in click auto-winner, and remainder compliance', async () => {
    const owner = await seedOrg('AbAuto');
    await verifyDomain(owner.orgId, owner.userId, 'ab-auto.example.com');
    await api.execute(
      'email.marketing_setting.update',
      { clickTrackingEnabled: true },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Khuyến mãi AB', preferenceText: 'Nhận tin ưu đãi', isDefault: true },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const smallAudience = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Nhóm nhỏ' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const fullAudience = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Nhóm 24 khách' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const contacts: EmailContact[] = [];
    for (let i = 0; i < 24; i += 1) {
      const domain = i % 2 === 0 ? 'gmail-ab.test' : 'sme-ab.test';
      const c = await api.execute<EmailContact>(
        'email.contact.create',
        { email: `khach-${i}@${domain}`, name: `Khách ${i}`, topicIds: [topic.id], consentBasis: 'in_person' },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      );
      contacts.push(c);
    }
    await api.execute(
      'email.audience.members.add',
      { audienceId: smallAudience.id, contactPointIds: contacts.slice(0, 10).map((c) => c.id) },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute(
      'email.audience.members.add',
      { audienceId: fullAudience.id, contactPointIds: contacts.map((c) => c.id) },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const blocks = [
      { type: 'heading' as const, level: 2 as const, text: 'Ưu đãi cuối năm' },
      { type: 'text' as const, text: 'Xin chào {{recipient_name}}' },
      { type: 'button' as const, label: 'Xem ngay', url: 'https://ludy.vn/ab-offer' },
    ];

    // Subject B malformed merge field is rejected on create.
    await expect(
      api.execute(
        'email.campaign.create',
        {
          name: 'Bad B',
          topicId: topic.id,
          audienceId: fullAudience.id,
          subject: 'Bản A hợp lệ',
          preheader: 'Xem trước A',
          blocks,
          abEnabled: true,
          abSubjectB: 'Bản B lỗi {{bad_tag',
          abSplitPercent: 25,
          abWaitHours: 4,
          abWinnerMetric: 'clicks',
        },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      ),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_TEMPLATE_INVALID' });

    // Create with < 20 audience -> submit refused with CAMPAIGN_AB_MIN_RECIPIENTS.
    const smallCamp = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Nhỏ quá',
        topicId: topic.id,
        audienceId: smallAudience.id,
        subject: 'Bản A nhỏ',
        preheader: 'Pre A',
        blocks,
        abEnabled: true,
        abSubjectB: 'Bản B nhỏ',
        abSplitPercent: 25,
        abWaitHours: 4,
        abWinnerMetric: 'clicks',
      },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(smallCamp.subject).toBe('[QC] Bản A nhỏ');
    expect(smallCamp.abSubjectB).toBe('[QC] Bản B nhỏ');
    await expect(
      api.execute('email.campaign.submit', { id: smallCamp.id }, { actor: asUser(owner.userId), orgId: owner.orgId }),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_AB_MIN_RECIPIENTS' });

    // Create valid A/B campaign on 24 eligible recipients, approve, edit Subject B -> resets approval & changes hash!
    const created = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Chiến dịch A/B chính',
        topicId: topic.id,
        audienceId: fullAudience.id,
        subject: 'Tiêu đề bản A gốc',
        preheader: 'Xem trước A',
        blocks,
        abEnabled: true,
        abSubjectB: 'Tiêu đề bản B bản 1',
        abPreheaderB: 'Xem trước B bản 1',
        abSplitPercent: 25,
        abWaitHours: 4,
        abWinnerMetric: 'clicks',
      },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute('email.campaign.submit', { id: created.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute(
      'email.campaign.decide',
      { id: created.id, decision: 'approved', revision: created.revision, contentHash: created.contentHash },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const edited = await api.execute<EmailCampaign>(
      'email.campaign.update',
      {
        id: created.id,
        name: created.name,
        topicId: topic.id,
        audienceId: fullAudience.id,
        subject: 'Tiêu đề bản A gốc',
        preheader: 'Xem trước A',
        blocks,
        abEnabled: true,
        abSubjectB: 'Tiêu đề bản B hấp dẫn hơn',
        abPreheaderB: 'Xem trước B mới',
        abSplitPercent: 25,
        abWaitHours: 4,
        abWinnerMetric: 'clicks',
      },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(edited.status).toBe('draft');
    expect(edited.revision).toBe(created.revision + 1);
    expect(edited.contentHash).not.toBe(created.contentHash);
    expect(edited.abSubjectB).toBe('[QC] Tiêu đề bản B hấp dẫn hơn');

    // Scheduling without re-approving the edited Subject B must be refused.
    await expect(
      api.execute('email.campaign.schedule', { id: edited.id }, { actor: asUser(owner.userId), orgId: owner.orgId }),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_APPROVAL_REQUIRED' });

    // Re-submit, re-approve, and schedule now.
    await api.execute('email.campaign.submit', { id: edited.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute(
      'email.campaign.decide',
      { id: edited.id, decision: 'approved', revision: edited.revision, contentHash: edited.contentHash },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute('email.campaign.schedule', { id: edited.id }, { actor: asUser(owner.userId), orgId: owner.orgId });

    // First sweep dispatches ONLY the 6 test recipients (3 A + 3 B) and holds 18 remainder pending.
    await sweepEmailCampaigns(workerDb, worker);

    const sentMails: OutboundMail[] = [];
    const mailer: MailProvider = {
      name: 'mock',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send(mail): Promise<SendResult> {
        sentMails.push(mail);
        return { status: 'accepted', providerMessageId: `prov-${sentMails.length}` };
      },
    };
    const testDrained = await drainQueuedMail(mailer, owner.orgId);
    expect(testDrained).toBe(6);
    expect(sentMails.filter((m) => m.subject === '[QC] Tiêu đề bản A gốc')).toHaveLength(3);
    expect(sentMails.filter((m) => m.subject === '[QC] Tiêu đề bản B hấp dẫn hơn')).toHaveLength(3);

    // Mark all 6 test messages delivered via webhook processor.
    const testMsgs = await admin<{ id: string; provider_message_id: string }>(
      `SELECT id, provider_message_id FROM ludy_kernel.mail_message WHERE org_id = $1 AND source_id = $2`,
      [owner.orgId, edited.id],
    );
    expect(testMsgs).toHaveLength(6);
    for (const m of testMsgs) {
      await processMailEvent(
        { runtime: worker, workerDb },
        {
          provider: 'mock',
          providerMessageId: m.provider_message_id,
          providerEventId: `ev-${m.id}`,
          kind: 'delivered',
          occurredAt: new Date().toISOString(),
          detail: { test: 'true' },
        },
      );
    }

    // While inside the 4h wait window, dispatch must wait and NOT send remainder!
    const waitRes = await worker.execute<{ action: string; queued: number }>(
      'email.campaign.dispatch',
      { campaignId: edited.id },
      { actor: SYSTEM, orgId: owner.orgId },
    );
    expect(waitRes.action).toBe('ab_waiting');
    expect(waitRes.queued).toBe(0);

    // Record 2 opt-in clicks on Variant B's campaign_link via the real public click redirect resolver.
    const linkRows = await admin<{ id: string; ab_variant: string; url_sha256: string }>(
      `SELECT id, ab_variant, url_sha256 FROM ludy_email.campaign_link WHERE org_id = $1 AND campaign_id = $2`,
      [owner.orgId, edited.id],
    );
    const linkB = linkRows.find((r) => r.ab_variant === 'B');
    expect(linkB).toBeTruthy();
    const clickTokenB = signCampaignClickToken(
      { orgId: owner.orgId, campaignId: edited.id, linkId: linkB!.id, urlHash: linkB!.url_sha256 },
      makeKeyRing(),
    );
    expect(clickTokenB).toBeTruthy();
    const click1 = await resolveCampaignClickRedirect(api, clickTokenB!, makeKeyRing(), Date.now(), 'Mozilla/5.0');
    const click2 = await resolveCampaignClickRedirect(api, clickTokenB!, makeKeyRing(), Date.now(), 'Mozilla/5.0');
    const expectedTaggedAbUrl =
      'https://ludy.vn/ab-offer?utm_source=ludy_email&utm_medium=email&utm_campaign=chien-dich-a-b-chinh&utm_content=variant-b';
    expect(click1?.targetUrl).toBe(expectedTaggedAbUrl);
    expect(click2?.targetUrl).toBe(expectedTaggedAbUrl);

    // Suppress 1 remainder recipient, unsubscribe 1, and apply 3-in-24h cap to another before winner release.
    const remRows = await admin<{ contact_point_id: string; party_id: string; email: string }>(
      `SELECT r.contact_point_id, cp.party_id, cp.value_norm AS email
         FROM ludy_email.campaign_recipient r
         JOIN ludy_kernel.contact_point cp ON cp.org_id = r.org_id AND cp.id = r.contact_point_id
        WHERE r.org_id = $1 AND r.campaign_id = $2 AND r.ab_phase = 'remainder'
        ORDER BY r.id ASC`,
      [owner.orgId, edited.id],
    );
    expect(remRows).toHaveLength(18);
    await api.execute(
      'email.contact.opt_out',
      { partyId: remRows[0]!.party_id, topicId: topic.id },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await admin(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash($2), 'marketing', 'manual')`,
      [owner.orgId, remRows[1]!.email],
    );
    // A fourth remainder recipient whose only suppression is a follow-up stop (scope `followup`, #12178) is still mailed (#12195): it does not count among the skipped.
    await admin(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash($2), 'followup', 'manual')`,
      [owner.orgId, remRows[3]!.email],
    );
    for (let k = 0; k < 3; k += 1) {
      await admin(
        `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, template_key, to_hash, message_id_header, status)
         VALUES ($1, 'marketing', 'email.campaign', 'email.campaign', ludy_kernel.mail_address_hash($2), $3, 'sending')`,
        [owner.orgId, remRows[2]!.email, `<prior-${k}-${randomUUID()}@ab-auto.example.com>`],
      );
    }

    // Advance ab_test_started_at by 5 hours (> 4h wait window) and sweep -> picks Variant B & dispatches remainder!
    await admin(
      `UPDATE ludy_email.campaign SET ab_test_started_at = pg_catalog.now() - interval '5 hours' WHERE org_id = $1 AND id = $2`,
      [owner.orgId, edited.id],
    );
    await sweepEmailCampaigns(workerDb, worker);

    const remDrained = await drainQueuedMail(mailer, owner.orgId);
    // 18 remainder minus 3 skipped (1 unsubscribed, 1 suppressed, 1 freq_cap_24h) = 15 sent with Variant B!
    expect(remDrained).toBe(15);
    const remSentMails = sentMails.slice(6);
    expect(remSentMails).toHaveLength(15);
    expect(remSentMails.every((m) => m.subject === '[QC] Tiêu đề bản B hấp dẫn hơn')).toBe(true);

    const detail = await api.query<EmailCampaignDetail>(
      'email.campaign.get',
      { id: edited.id },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(detail.campaign.status).toBe('sent');
    expect(detail.campaign.abWinner).toBe('B');
    expect(detail.campaign.abWinnerReason).toBe('higher_click_rate');
    expect(detail.analytics.ab?.variantA).toMatchObject({ total: 3, sent: 3, delivered: 3, clicked: 0 });
    expect(detail.analytics.ab?.variantB).toMatchObject({ total: 3, sent: 3, delivered: 3, clicked: 2 });
    expect(detail.analytics.ab?.remainder).toMatchObject({ total: 18, sent: 15 });
    expect(detail.recipients.find((r) => r.contactPointId === remRows[0]!.contact_point_id)?.skipReason).toBe('unsubscribed');
    expect(detail.recipients.find((r) => r.contactPointId === remRows[1]!.contact_point_id)?.skipReason).toBe('suppressed');
    expect(detail.recipients.find((r) => r.contactPointId === remRows[2]!.contact_point_id)?.skipReason).toBe('freq_cap_24h');
    expect(detail.recipients.find((r) => r.contactPointId === remRows[3]!.contact_point_id)?.skipReason ?? null).toBeNull();
  });

  it('supports R2 human early pick (email.campaign.pick_winner) and refuses members, duplicate picks, and non-A/B campaigns', async () => {
    const owner = await seedOrg('AbManual');
    const member = await addMember(owner.orgId, 'member', 'mem');
    await verifyDomain(owner.orgId, owner.userId, 'ab-manual.example.com');

    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Bản tin AB thủ công', preferenceText: 'Nhận bản tin', isDefault: true },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const audience = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Nhóm 20 khách' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const cpIds: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const c = await api.execute<EmailContact>(
        'email.contact.create',
        { email: `manual-${i}@company.test`, name: `Manual ${i}`, topicIds: [topic.id], consentBasis: 'in_person' },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      );
      cpIds.push(c.id);
    }
    await api.execute(
      'email.audience.members.add',
      { audienceId: audience.id, contactPointIds: cpIds },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const blocks = [{ type: 'text' as const, text: 'Chào {{recipient_name}} từ {{org_name}}' }];
    const camp = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Chiến dịch chọn sớm',
        topicId: topic.id,
        audienceId: audience.id,
        subject: 'Tiêu đề bản A thủ công',
        preheader: 'Pre A',
        blocks,
        abEnabled: true,
        abSubjectB: 'Tiêu đề bản B thủ công',
        abSplitPercent: 20,
        abWaitHours: 12,
        abWinnerMetric: 'delivered',
      },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute('email.campaign.submit', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });
    await api.execute(
      'email.campaign.decide',
      { id: camp.id, decision: 'approved', revision: camp.revision, contentHash: camp.contentHash },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    await api.execute('email.campaign.schedule', { id: camp.id }, { actor: asUser(owner.userId), orgId: owner.orgId });

    // Sweep snapshots 20 recipients: 2 A + 2 B test, 16 remainder held.
    await sweepEmailCampaigns(workerDb, worker);

    // Member cannot pick winner (R2 owner/admin only).
    await expect(
      api.execute(
        'email.campaign.pick_winner',
        { id: camp.id, winner: 'A' },
        { actor: asUser(member.userId), orgId: owner.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Owner picks Variant A early before the 12h window elapses!
    const picked = await api.execute<EmailCampaignDetail>(
      'email.campaign.pick_winner',
      { id: camp.id, winner: 'A', reason: 'Bản A rõ ràng hơn' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    expect(picked.campaign.abWinner).toBe('A');
    expect(picked.campaign.abWinnerReason).toBe('manual_pick:Bản A rõ ràng hơn');

    // Second pick is refused (immutable once decided).
    await expect(
      api.execute(
        'email.campaign.pick_winner',
        { id: camp.id, winner: 'B' },
        { actor: asUser(owner.userId), orgId: owner.orgId },
      ),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_AB_WINNER_ALREADY_DECIDED' });

    // Sweep immediately releases all 16 remainder recipients with Variant A without waiting 12 hours!
    await sweepEmailCampaigns(workerDb, worker);
    const sentSubjects: string[] = [];
    const mailer: MailProvider = {
      name: 'mock_manual',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send(mail): Promise<SendResult> {
        sentSubjects.push(mail.subject);
        return { status: 'accepted', providerMessageId: `man-${sentSubjects.length}` };
      },
    };
    const drained = await drainQueuedMail(mailer, owner.orgId);
    expect(drained).toBe(20);
    // 2 test A + 16 remainder winner A = 18 A, plus 2 test B.
    expect(sentSubjects.filter((s) => s === '[QC] Tiêu đề bản A thủ công')).toHaveLength(18);
    expect(sentSubjects.filter((s) => s === '[QC] Tiêu đề bản B thủ công')).toHaveLength(2);
  });
});
