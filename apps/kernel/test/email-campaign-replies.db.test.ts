// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end campaign reply attribution, Reply-To defaulting, Uy opt-out suppression proposals,
// Dy reply-draft exclusion, and PDPL erasure on PostgreSQL 17 (#9834).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import type { ExtractClient } from '@ludy/extract-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  EMAIL_REPLY_SUPPRESS_KIND,
  type ConversationDetail,
  type ConversationListed,
  type EmailAudience,
  type EmailCampaign,
  type EmailCampaignDetail,
  type EmailContact,
  type EmailSenderDomain,
  type EmailTopic,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  generateVaultKey,
  inboundKey,
  newInboundBlobId,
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
import { systemMeter } from '../src/ai-meter.ts';
import { loadConfig } from '../src/config.ts';
import { sweepEmailCampaigns } from '../src/email-campaigns.ts';
import { runEmailCampaignReplyAi, runEmailCampaignReplyEval } from '../src/email-reply-worker.ts';
import { parseUnsubscribeKeyRing, type UnsubscribeKeyRing } from '../src/email-unsubscribe-tokens.ts';
import { processInboundEmail } from '../src/inbound.ts';
import { runMailJob, sweepMail, type MailJob } from '../src/mail-queue.ts';
import { MAIL_TEMPLATES } from '../src/mail-templates.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const INBOUND_DOMAIN = 'in.ludy-reply-test.example';
const AUTHSERV = 'mx.in.ludy-reply-test.example';
const SUITE = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'email.campaign_replies_test' };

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

function buildRawEmail(parts: {
  from: string;
  to: string;
  subject: string;
  body: string;
  inReplyTo?: string | undefined;
  references?: string | undefined;
  auth?: 'pass' | 'none';
}): Uint8Array {
  const fromDomain = /@([a-z0-9.-]+)/i.exec(parts.from)?.[1] ?? 'customer.test';
  const lines = [
    `From: ${parts.from}`,
    `To: ${parts.to}`,
    `Subject: ${parts.subject}`,
    `Message-ID: <${randomUUID()}@${fromDomain}>`,
    `Date: ${new Date().toUTCString()}`,
    ...(parts.inReplyTo ? [`In-Reply-To: ${parts.inReplyTo}`] : []),
    ...(parts.references ? [`References: ${parts.references}`] : []),
    ...(parts.auth === 'none'
      ? []
      : [`Authentication-Results: ${AUTHSERV}; dkim=pass header.d=${fromDomain}; dmarc=pass header.from=${fromDomain}`]),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    parts.body,
  ];
  return new TextEncoder().encode(lines.join('\r\n'));
}

SUITE('campaign replies in Hộp thư and Uy opt-out suppression (#9834)', () => {
  const dbName = `ludy_test_camp_replies_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  let vault: CredentialVault;
  let extract: ExtractClient;
  let ring: UnsubscribeKeyRing;
  const store = new MemoryStore();

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
    mfaAt: null,
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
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

  async function seedOrg(label: string, opts: { issueInboxAddress?: boolean } = {}) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`.toLowerCase();
    const userId = await upsertIdentity(createDb(pool), {
      issuer: 'test',
      subject: tag,
      email: `${tag}@example.com`,
      name: `Owner ${label}`,
    });
    const org = await createOrg(api, asUser(userId), `Công ty ${label}`, randomUUID());
    let conversationAddress: string | null = null;
    if (opts.issueInboxAddress !== false) {
      await api.execute('kernel.conversation.address_issue', {}, { actor: asUser(userId), orgId: org.orgId });
      const detail = await api.query<{ conversationAddress: string | null }>('kernel.org.get', {}, { actor: asUser(userId), orgId: org.orgId });
      conversationAddress = detail.conversationAddress;
    }
    return { userId, orgId: org.orgId, slug: org.slug, conversationAddress };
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

  async function drainMail(mailer: MailProvider, expectedOrgId: string): Promise<number> {
    const jobs: MailJob[] = [];
    const fakeBoss = {
      async send(_queue: string, data: MailJob) {
        if (data.orgId === expectedOrgId) jobs.push(data);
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
          publicUrl: 'https://app.ludy-reply-test.example',
          apiPublicUrl: 'https://api.ludy-reply-test.example',
          bounceDomain: INBOUND_DOMAIN,
          workerDb,
        },
        job,
      );
    }
    return jobs.length;
  }

  async function deliverInbound(to: string, raw: Uint8Array) {
    const blobId = newInboundBlobId();
    await store.put(inboundKey(blobId), raw);
    return processInboundEmail(
      { runtime: worker, store, domain: INBOUND_DOMAIN, extract, authservId: AUTHSERV },
      { blobId, sha256: sha256Hex(raw), sizeBytes: raw.byteLength, recipient: to },
    );
  }

  async function launchCampaign(params: {
    orgId: string;
    ownerId: string;
    topicId: string;
    audienceId: string;
    name: string;
    replyTo?: string | null;
    providerPrefix: string;
  }) {
    const camp = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: params.name,
        topicId: params.topicId,
        audienceId: params.audienceId,
        locale: 'vi',
        fromLocalPart: 'news',
        ...(params.replyTo !== undefined ? { replyTo: params.replyTo } : {}),
        subject: `Ưu đãi ${params.name}`,
        preheader: 'Chi tiết chương trình',
        blocks: [
          { type: 'heading', level: 2, text: 'Xin chào {{recipient_name}}' },
          { type: 'text', text: 'Cảm ơn bạn đã quan tâm.' },
        ],
      },
      { actor: asUser(params.ownerId), orgId: params.orgId },
    );
    await api.execute('email.campaign.submit', { id: camp.id }, { actor: asUser(params.ownerId), orgId: params.orgId });
    await api.execute('email.campaign.decide', { id: camp.id, decision: 'approved' }, { actor: asUser(params.ownerId), orgId: params.orgId });
    await api.execute('email.campaign.schedule', { id: camp.id }, { actor: asUser(params.ownerId), orgId: params.orgId });
    await sweepEmailCampaigns(workerDb, worker);

    const sent: OutboundMail[] = [];
    let seq = 0;
    const mailer: MailProvider = {
      name: 'ses',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send(mail) {
        seq += 1;
        sent.push(mail);
        return { status: 'accepted', providerMessageId: `${params.providerPrefix}-${seq}` };
      },
    };
    await drainMail(mailer, params.orgId);
    const mailRows = await admin<{ id: string; to_address: string; message_id_header: string; provider_message_id: string | null }>(
      `SELECT id, to_address, message_id_header, provider_message_id
         FROM ludy_kernel.mail_message
        WHERE org_id = $1 AND source_id = $2
        ORDER BY created_at, id`,
      [params.orgId, camp.id],
    );
    return { camp, sent, mailRows };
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

    configureEmail({ spfInclude: null, deploymentFrom: 'noreply@ludy-reply-test.example', complaintsSupported: true });
    vault = new CredentialVault([parseVaultKey(generateVaultKey())]);
    extract = inProcessExtract();

    const cfg = loadConfig({
      DATABASE_URL: 'postgres://localhost/x',
      AUTH_JWT_SECRET: randomBytes(32).toString('hex'),
      AUTH_ISSUER: 'ludy-auth',
      AUTH_SESSION_CHECK: 'jwt',
      PUBLIC_URL: 'https://api.ludy-reply-test.example',
      PUBLIC_AUTH_URL: 'https://auth.ludy-reply-test.example/auth/v1',
      EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      EMAIL_UNSUBSCRIBE_KEY: randomBytes(32).toString('base64'),
    });
    ring = parseUnsubscribeKeyRing(cfg);

    const registered = {
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: INBOUND_DOMAIN }), ...emailQueries],
    };
    api = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('defaults Reply-To to org inbound inbox address, preserves explicit override, and omits when no inbox address exists', async () => {
    const withInbox = await seedOrg('WithInbox', { issueInboxAddress: true });
    await verifyDomain(withInbox.orgId, withInbox.userId, 'with-inbox.example.com');
    const topic1 = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Tin tức', preferenceText: 'Bản tin', isDefault: true },
      { actor: asUser(withInbox.userId), orgId: withInbox.orgId },
    );
    const contact1 = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'alice@customer.test', name: 'Alice', topicIds: [topic1.id], consentBasis: 'in_person' },
      { actor: asUser(withInbox.userId), orgId: withInbox.orgId },
    );
    const audience1 = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'List 1' },
      { actor: asUser(withInbox.userId), orgId: withInbox.orgId },
    );
    await api.execute(
      'email.audience.members.add',
      { audienceId: audience1.id, contactPointIds: [contact1.id] },
      { actor: asUser(withInbox.userId), orgId: withInbox.orgId },
    );

    const defaulted = await launchCampaign({
      orgId: withInbox.orgId,
      ownerId: withInbox.userId,
      topicId: topic1.id,
      audienceId: audience1.id,
      name: 'Default Reply-To',
      replyTo: null,
      providerPrefix: 'ses-def',
    });
    expect(defaulted.sent).toHaveLength(1);
    expect(defaulted.sent[0]?.replyTo).toBe(withInbox.conversationAddress);

    const overridden = await launchCampaign({
      orgId: withInbox.orgId,
      ownerId: withInbox.userId,
      topicId: topic1.id,
      audienceId: audience1.id,
      name: 'Override Reply-To',
      replyTo: 'custom@with-inbox.example.com',
      providerPrefix: 'ses-ovr',
    });
    expect(overridden.sent).toHaveLength(1);
    expect(overridden.sent[0]?.replyTo).toBe('custom@with-inbox.example.com');

    // Org without inbound inbox address: Reply-To stays omitted when blank.
    const noInbox = await seedOrg('NoInbox', { issueInboxAddress: false });
    await verifyDomain(noInbox.orgId, noInbox.userId, 'no-inbox.example.com');
    const topic2 = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Tin tức', preferenceText: 'Bản tin', isDefault: true },
      { actor: asUser(noInbox.userId), orgId: noInbox.orgId },
    );
    const contact2 = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'bob@customer.test', name: 'Bob', topicIds: [topic2.id], consentBasis: 'in_person' },
      { actor: asUser(noInbox.userId), orgId: noInbox.orgId },
    );
    const audience2 = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'List 2' },
      { actor: asUser(noInbox.userId), orgId: noInbox.orgId },
    );
    await api.execute(
      'email.audience.members.add',
      { audienceId: audience2.id, contactPointIds: [contact2.id] },
      { actor: asUser(noInbox.userId), orgId: noInbox.orgId },
    );
    const omitted = await launchCampaign({
      orgId: noInbox.orgId,
      ownerId: noInbox.userId,
      topicId: topic2.id,
      audienceId: audience2.id,
      name: 'No Inbox Reply-To',
      replyTo: null,
      providerPrefix: 'ses-none',
    });
    expect(omitted.sent).toHaveLength(1);
    expect(omitted.sent[0]?.replyTo).toBeUndefined();
  });

  it('attributes verified replies (direct and SES-rewritten), updates analytics, stages Uy suppression proposals (AI off & AI on), skips Dy drafts on opt-out, suppresses future sends after approval, and honors PDPL erasure', async () => {
    const org = await seedOrg('RepliesFlow', { issueInboxAddress: true });
    const inboxAddr = org.conversationAddress as string;
    await verifyDomain(org.orgId, org.userId, 'replies-flow.example.com');

    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Ưu đãi tháng', preferenceText: 'Bản tin ưu đãi', isDefault: true },
      { actor: asUser(org.userId), orgId: org.orgId },
    );
    const cOptOut = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'optout@customer.test', name: 'Chị Lan', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(org.userId), orgId: org.orgId },
    );
    const cAiOptOut = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'aioptout@customer.test', name: 'Anh Minh', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(org.userId), orgId: org.orgId },
    );
    const cQuestion = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'question@customer.test', name: 'Chị Hoa', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(org.userId), orgId: org.orgId },
    );
    const audience = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Khách hàng chiến dịch' },
      { actor: asUser(org.userId), orgId: org.orgId },
    );
    await api.execute(
      'email.audience.members.add',
      { audienceId: audience.id, contactPointIds: [cOptOut.id, cAiOptOut.id, cQuestion.id] },
      { actor: asUser(org.userId), orgId: org.orgId },
    );

    const { camp, mailRows } = await launchCampaign({
      orgId: org.orgId,
      ownerId: org.userId,
      topicId: topic.id,
      audienceId: audience.id,
      name: 'Chiến dịch Tết 2027',
      replyTo: null,
      providerPrefix: 'ses-camp-reply',
    });
    const mailOptOut = mailRows.find((r) => r.to_address === 'optout@customer.test')!;
    const mailAi = mailRows.find((r) => r.to_address === 'aioptout@customer.test')!;
    const mailQuestion = mailRows.find((r) => r.to_address === 'question@customer.test')!;
    expect(mailOptOut).toBeDefined();
    expect(mailAi).toBeDefined();
    expect(mailQuestion).toBeDefined();

    // 1. Unverified reply (no auth header) must NOT be attributed to the campaign.
    await deliverInbound(
      inboxAddr,
      buildRawEmail({
        from: 'Chị Lan <optout@customer.test>',
        to: inboxAddr,
        subject: 'Re: Ưu đãi Chiến dịch Tết 2027',
        inReplyTo: mailOptOut.message_id_header,
        body: 'Ngừng gửi email cho tôi',
        auth: 'none',
      }),
    );
    const unverifiedConv = await admin<{ id: string; campaign_id: string | null }>(
      `SELECT id, campaign_id FROM ludy_kernel.conversation WHERE org_id = $1 AND sender_unverified = true`,
      [org.orgId],
    );
    expect(unverifiedConv).toHaveLength(1);
    expect(unverifiedConv[0]?.campaign_id).toBeNull();

    // 2. Verified deterministic opt-out reply (direct Message-ID) with AI OFF.
    await deliverInbound(
      inboxAddr,
      buildRawEmail({
        from: 'Chị Lan <optout@customer.test>',
        to: inboxAddr,
        subject: 'Re: Ưu đãi Chiến dịch Tết 2027',
        inReplyTo: mailOptOut.message_id_header,
        body: 'Vui lòng ngừng gửi email quảng cáo cho tôi nhé.\n\nOn Mon, Dec 14, 2026 Shop wrote:\n> Nội dung chiến dịch',
        auth: 'pass',
      }),
    );

    // 3. Verified SES-rewritten Message-ID reply for AI opt-out path (ambiguous wording, no deterministic keyword).
    const sesRewrittenId = `<${mailAi.provider_message_id}@ap-southeast-1.amazonses.com>`;
    await deliverInbound(
      inboxAddr,
      buildRawEmail({
        from: 'Anh Minh <aioptout@customer.test>',
        to: inboxAddr,
        subject: 'Re: Ưu đãi Chiến dịch Tết 2027',
        references: sesRewrittenId,
        body: 'Bên mình đã chuyển sang nhà cung cấp khác rồi, phiền bên bạn không liên lạc quảng cáo tiếp nhé.',
        auth: 'pass',
      }),
    );

    // 4. Verified normal product question reply (with unsubscribe footer in quoted text -> must NOT flag opt-out).
    await deliverInbound(
      inboxAddr,
      buildRawEmail({
        from: 'Chị Hoa <question@customer.test>',
        to: inboxAddr,
        subject: 'Re: Ưu đãi Chiến dịch Tết 2027',
        inReplyTo: mailQuestion.message_id_header,
        body: 'Chào shop, cho mình hỏi giá sỉ gói 10 hộp nhé!\n\nOn Mon, Dec 14, 2026 Shop wrote:\n> Nhấn hủy đăng ký để unsubscribe.',
        auth: 'pass',
      }),
    );

    // Verify campaign attribution on Hộp thư list and campaign analytics.
    const listed = await api.query<ConversationListed>(
      'kernel.conversation.list',
      { status: 'new' },
      { actor: asUser(org.userId), orgId: org.orgId },
    );
    const optOutThread = listed.conversations.find((c) => c.contact.address === 'optout@customer.test' && !c.senderUnverified);
    const aiThread = listed.conversations.find((c) => c.contact.address === 'aioptout@customer.test');
    const questionThread = listed.conversations.find((c) => c.contact.address === 'question@customer.test');
    expect(optOutThread?.campaign).toMatchObject({ id: camp.id, name: 'Chiến dịch Tết 2027' });
    expect(aiThread?.campaign).toMatchObject({ id: camp.id, name: 'Chiến dịch Tết 2027' });
    expect(questionThread?.campaign).toMatchObject({ id: camp.id, name: 'Chiến dịch Tết 2027' });

    // Check outbox events emitted with zero PII (only IDs).
    const replyEvents = await admin<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.conversation.campaign_reply_recorded' ORDER BY id`,
      [org.orgId],
    );
    expect(replyEvents).toHaveLength(3);
    expect(JSON.stringify(replyEvents)).not.toContain('optout@customer.test');
    expect(JSON.stringify(replyEvents)).not.toContain('ngừng gửi');

    // Run deterministic eval with AI OFF for all 3 replies.
    const evalOptOut = await runEmailCampaignReplyEval(
      { runtime: worker, hasAiWriter: false },
      {
        orgId: org.orgId,
        conversationId: optOutThread!.id,
        messageId: String(replyEvents.find((e) => e.payload.conversationId === optOutThread!.id)?.payload.messageId),
        campaignId: camp.id,
        campaignMailMessageId: mailOptOut.id,
      },
    );
    expect(evalOptOut).toEqual({ outcome: 'proposed_keyword', proposed: true });

    const evalQuestion = await runEmailCampaignReplyEval(
      { runtime: worker, hasAiWriter: false },
      {
        orgId: org.orgId,
        conversationId: questionThread!.id,
        messageId: String(replyEvents.find((e) => e.payload.conversationId === questionThread!.id)?.payload.messageId),
        campaignId: camp.id,
        campaignMailMessageId: mailQuestion.id,
      },
    );
    expect(evalQuestion).toEqual({ outcome: 'no_opt_out', proposed: false });

    // Run eval with AI ON for the ambiguous reply -> queues AI classify -> runEmailCampaignReplyAi stages proposal.
    const aiMsgId = String(replyEvents.find((e) => e.payload.conversationId === aiThread!.id)?.payload.messageId);
    const evalAi = await runEmailCampaignReplyEval(
      { runtime: worker, hasAiWriter: true },
      {
        orgId: org.orgId,
        conversationId: aiThread!.id,
        messageId: aiMsgId,
        campaignId: camp.id,
        campaignMailMessageId: mailAi.id,
      },
    );
    expect(evalAi).toEqual({ outcome: 'queued_ai', proposed: false });

    const fakeWriter = {
      async classify() {
        return { kind: 'classified' as const, isOptOut: true, confidence: 'high' as const, tainted: true as const };
      },
    };
    const meter = systemMeter(worker, {});
    const aiRes = await runEmailCampaignReplyAi(
      { runtime: worker, emailReplyOptOutWriter: fakeWriter, meter },
      { orgId: org.orgId, conversationId: aiThread!.id, messageId: aiMsgId, campaignId: camp.id },
    );
    expect(aiRes).toEqual({ outcome: 'proposed_ai', proposed: true });

    // Verify proposals hold zero raw email/body in payload or title, and conversation detail surfaces them.
    const proposals = await admin<{ id: string; kind: string; status: string; title: string; payload: Record<string, unknown>; tainted: boolean; revision: number }>(
      `SELECT id, kind, status, title, payload, tainted, revision
         FROM ludy_kernel.proposal
        WHERE org_id = $1 AND command = 'email.reply.suppress_approved'
        ORDER BY created_at, id`,
      [org.orgId],
    );
    expect(proposals).toHaveLength(2);
    for (const p of proposals) {
      expect(p.kind).toBe(EMAIL_REPLY_SUPPRESS_KIND);
      expect(p.status).toBe('pending');
      expect(p.tainted).toBe(true);
      expect(JSON.stringify(p.payload)).not.toContain('@customer.test');
      expect(p.title).not.toContain('@customer.test');
    }

    const optOutDetail = await api.query<ConversationDetail>(
      'kernel.conversation.get',
      { conversationId: optOutThread!.id },
      { actor: asUser(org.userId), orgId: org.orgId },
    );
    expect(optOutDetail.suppressionProposal).toMatchObject({ status: 'pending', detector: 'keyword' });

    // Dy auto-draft eligibility: questionThread is eligible; optOutThread & aiThread (with active suppression proposals) are skipped!
    await admin(`UPDATE ludy_kernel.conversation SET last_inbound_at = now() - interval '30 seconds' WHERE org_id = $1`, [org.orgId]);
    const dueRes = await workerPool.query<{ org_id: string; conversation_id: string }>(
      `SELECT org_id, conversation_id FROM ludy_kernel.conversation_draft_due(50)`,
    );
    const dueIds = dueRes.rows.filter((r) => r.org_id === org.orgId).map((r) => r.conversation_id);
    expect(dueIds).toContain(questionThread!.id);
    expect(dueIds).not.toContain(optOutThread!.id);
    expect(dueIds).not.toContain(aiThread!.id);

    // Campaign analytics shows replyCount = 3 and lists all 3 threads.
    const campDetail = await api.query<EmailCampaignDetail>(
      'email.campaign.get',
      { id: camp.id },
      { actor: asUser(org.userId), orgId: org.orgId },
    );
    expect(campDetail.analytics.replyCount).toBe(3);
    expect(campDetail.analytics.replies).toHaveLength(3);
    const optOutAnalyticsRow = campDetail.analytics.replies?.find((r) => r.conversationId === optOutThread!.id);
    expect(optOutAnalyticsRow?.suppressionStatus).toBe('pending');

    // Approve Uy's keyword suppression proposal as owner (with MFA) -> suppresses optout@customer.test + opts out subscription.
    const keywordProposal = proposals.find((p) => p.payload.detector === 'keyword')!;
    await api.execute(
      'kernel.proposal.approve',
      { id: keywordProposal.id, revision: keywordProposal.revision },
      { actor: asMfa(org.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const optOutAfter = await api.query<ConversationDetail>(
      'kernel.conversation.get',
      { conversationId: optOutThread!.id },
      { actor: asUser(org.userId), orgId: org.orgId },
    );
    expect(optOutAfter.suppressionProposal?.status).toBe('executed');

    // Subsequent campaign to the same audience skips optout@customer.test!
    const followUp = await launchCampaign({
      orgId: org.orgId,
      ownerId: org.userId,
      topicId: topic.id,
      audienceId: audience.id,
      name: 'Chiến dịch sau chặn',
      replyTo: null,
      providerPrefix: 'ses-after',
    });
    const followUpRecipients = followUp.sent.map((m) => m.to);
    expect(followUpRecipients).not.toContain('optout@customer.test');
    expect(followUpRecipients).toContain('question@customer.test');

    // PDPL erasure of aioptout@customer.test's conversation sweeps its pending email.reply.suppress_approved proposal.
    const aiProposal = proposals.find((p) => p.payload.detector === 'ai')!;
    await api.execute(
      'kernel.conversation.erase_contact',
      { conversationId: aiThread!.id, confirm: true },
      { actor: asMfa(org.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const aiProposalAfter = await admin<{ status: string; payload: Record<string, unknown>; decision_note: string | null }>(
      `SELECT status, payload, decision_note FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
      [org.orgId, aiProposal.id],
    );
    expect(aiProposalAfter[0]?.status).toBe('rejected');
    expect(aiProposalAfter[0]?.payload).toEqual({ erased: true });
    expect(aiProposalAfter[0]?.decision_note).toBe('conversation erased');
  });
});
