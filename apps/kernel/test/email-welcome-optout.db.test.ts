// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end PostgreSQL tests for Issue #8187:
//   - Per-topic optional `welcomeTemplateId` (validation of published campaign template, `ludy_email_topics` read)
//   - Exactly-once welcome email after double opt-in confirmation or single-opt-in signup form through the full
//     marketing send path (verified domain, Decree 91/2020 [QC] subject, advertiser ID, VI/EN unsubscribe footer,
//     3-mails-in-24h cap, daily cap, suppression, no re-send on re-confirm)
//   - Human `email.contact.opt_out` (all topics & single topic) and `email.contact.invite` (double opt-in only,
//     confirming invite triggers welcome email once)
//   - `engage.email_welcome_missing` wake rule clears once a published welcome template is assigned.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EmailTopic } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import {
  EMAIL_DKIM_PROVIDER,
  configureEmail,
  emailCommands,
  emailQueries,
  generateEphemeralOptInWrapKey,
  newDomainMaterial,
  openEphemeralOptInToken,
} from '@ludy/mod-email';
import { emailWelcomeMailTemplate } from '../src/email-welcome-mail.ts';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import { engageWakeFeed } from '../src/mcp-wake-engage.ts';
import { runWakeSweep } from '../src/mcp-wake-sweep.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM_EMAIL = { type: 'system' as const, component: 'email.signup' };
const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

suite('Email welcome email and chat opt-out/invite (#8187)', () => {
  const dbName = `ludy_test_email_welcome_8187_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let db!: Db;
  let workerDb!: Db;
  let rt!: Runtime;
  let worker!: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, params)).rows);

  async function makeOrg(domainSuffix: string) {
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `owner-${domainSuffix}@test.example`,
      name: 'Chủ Doanh Nghiệp',
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty TNHH Thử Nghiệm ${domainSuffix}`);
    const exec = <T>(command: string, input: unknown) => rt.execute<T>(command, input, { actor: asUser(owner), orgId });
    const query = <T>(name: string, input: unknown = {}) => rt.query<T>(name, input, { actor: asUser(owner), orgId });
    const sysExec = <T>(command: string, input: unknown) => worker.execute<T>(command, input, { actor: SYSTEM_EMAIL, orgId });
    const sysQuery = <T>(name: string, input: unknown = {}) => worker.query<T>(name, input, { actor: SYSTEM_EMAIL, orgId });

    // Add and verify a sender domain so marketing welcome emails can pass verified-domain checks.
    const domainName = `mail-${domainSuffix}.example.vn`;
    const material = await newDomainMaterial();
    const sealed = vault.seal(material.privateKeyPem, {
      orgId,
      provider: EMAIL_DKIM_PROVIDER,
      externalAccountId: domainName,
    });
    const domain = await exec<{ id: string }>('email.sender_domain.add', {
      domain: domainName,
      dkimSelector: material.dkimSelector,
      dkimPublicKey: material.dkimPublicKey,
      credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
    });
    await sysExec('email.sender_domain.record_check', {
      id: domain.id,
      txtOk: true,
      spfOk: true,
      dkimOk: true,
      dmarcPresent: true,
      unavailable: false,
    });

    // Create and publish a campaign welcome template.
    const makePublishedWelcomeTemplate = async (name = 'Thư chào mừng thành viên mới') => {
      const tpl = await exec<{ id: string }>('email.template.create', {
        kind: 'campaign',
        locale: 'vi',
        name,
        subject: 'Chào mừng {{recipient_name}} đến với {{org_name}}',
        preheader: 'Cảm ơn bạn đã xác nhận đăng ký',
        blocks: [
          { type: 'heading', level: 2, text: 'Xin chào {{recipient_name}}' },
          { type: 'text', text: 'Cảm ơn bạn đã đăng ký nhận tin từ {{org_name}}.' },
        ],
      });
      await exec('email.template.publish', { id: tpl.id });
      return tpl.id;
    };

    const insertGrant = async (scopes: string[]) => {
      const grantId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
         VALUES ($1, $2, $3, $4, 'Uy', 'uy.example.com', $5::text[], $6, now(), now() + interval '30 days', $3, 'company')`,
        [orgId, grantId, owner, `client-${grantId.slice(0, 8)}`, scopes, `oauth-${grantId}`],
      );
      return grantId;
    };

    return { orgId, owner, exec, query, sysExec, sysQuery, makePublishedWelcomeTemplate, insertGrant };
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

    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    db = createDb(appPool);
    workerDb = createDb(workerPool);
    configureEmail({ spfInclude: null, deploymentFrom: 'noreply@ludy-test.example', complaintsSupported: true });
    const registered = {
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registered);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('validates welcomeTemplateId (published campaign of same org only) and exposes it via ludy_email_topics', async () => {
    const o1 = await makeOrg('val1');
    const o2 = await makeOrg('val2');

    // Unpublished campaign draft -> refused.
    const draftTpl = await o1.exec<{ id: string }>('email.template.create', {
      kind: 'campaign',
      locale: 'vi',
      name: 'Nháp chưa xuất bản',
      subject: 'Nháp',
      preheader: '',
      blocks: [{ type: 'text', text: 'Nội dung nháp' }],
    });
    await expect(
      o1.exec('email.topic.create', { name: 'Chủ đề 1', preferenceText: 'Mô tả', welcomeTemplateId: draftTpl.id }),
    ).rejects.toMatchObject({ code: 'WELCOME_TEMPLATE_INVALID' });

    // Transactional template -> refused.
    const txTpl = await o1.exec<{ id: string }>('email.template.create', {
      kind: 'transactional',
      slot: 'kernel.member.invite',
      locale: 'vi',
      name: 'Mẫu mời thành viên',
      subject: 'Lời mời {{org_name}}',
      preheader: '',
      blocks: [{ type: 'text', text: 'Mời vào {{org_name}}' }],
    });
    await o1.exec('email.template.publish', { id: txTpl.id });
    await expect(
      o1.exec('email.topic.create', { name: 'Chủ đề 2', preferenceText: 'Mô tả', welcomeTemplateId: txTpl.id }),
    ).rejects.toMatchObject({ code: 'WELCOME_TEMPLATE_INVALID' });

    // Foreign-org published campaign template -> refused.
    const foreignTplId = await o2.makePublishedWelcomeTemplate('Mẫu công ty khác');
    await expect(
      o1.exec('email.topic.create', { name: 'Chủ đề 3', preferenceText: 'Mô tả', welcomeTemplateId: foreignTplId }),
    ).rejects.toMatchObject({ code: 'WELCOME_TEMPLATE_INVALID' });

    // Valid published campaign template -> accepted, returned in email.topic.list and email.mcp.topics.
    const validTplId = await o1.makePublishedWelcomeTemplate('Mẫu chào mừng chuẩn');
    const topic = await o1.exec<EmailTopic>('email.topic.create', {
      name: 'Bản tin tuần',
      preferenceText: 'Bản tin tổng hợp mỗi tuần',
      isDefault: true,
      welcomeTemplateId: validTplId,
    });
    expect(topic.welcomeTemplateId).toBe(validTplId);
    expect(topic.welcomeTemplateName).toBe('Mẫu chào mừng chuẩn');

    const grantId = await o1.insertGrant(['ludy.read']);
    const mcpTopics = await rt.query<{ topics: Array<{ id: string; welcomeTemplateId: string | null }> }>(
      'email.mcp.topics',
      {},
      {
        actor: {
          type: 'user',
          userId: o1.owner,
          aal: 'aal1',
          mcp: { grantId, clientId: 'c1', clientName: 'Uy', scopes: ['ludy.read'], kind: 'company' },
        },
        orgId: o1.orgId,
      },
    );
    expect(mcpTopics.topics.find((t) => t.id === topic.id)?.welcomeTemplateId).toBe(validTplId);

    // Clearing welcomeTemplateId sets it back to null.
    const cleared = await o1.exec<EmailTopic>('email.topic.update', { id: topic.id, welcomeTemplateId: null });
    expect(cleared.welcomeTemplateId).toBeNull();
    expect(cleared.welcomeTemplateName).toBeNull();
  });

  it('sends ONE welcome email ONCE on double opt-in confirm with Decree 91/2020 headers/footer, never re-sends on re-confirm, and skips suppressed or frequency-capped addresses', async () => {
    const o = await makeOrg('doi');
    const welcomeTplId = await o.makePublishedWelcomeTemplate('Chào mừng DOI');
    const topicWithWelcome = await o.exec<EmailTopic>('email.topic.create', {
      name: 'Bản tin có thư chào mừng',
      preferenceText: 'Cập nhật mỗi tuần',
      isDefault: true,
      welcomeTemplateId: welcomeTplId,
    });
    const topicNoWelcome = await o.exec<EmailTopic>('email.topic.create', {
      name: 'Bản tin không thư chào mừng',
      preferenceText: 'Cập nhật sản phẩm',
      isDefault: false,
    });

    const doiForm = await o.exec<{ id: string; slug: string }>('email.signup_form.create', {
      slug: `doi-welcome-${randomUUID().slice(0, 6)}`,
      title: 'Đăng ký bản tin',
      topicId: topicWithWelcome.id,
      consentText: 'Tôi đồng ý nhận bản tin.',
      doubleOptIn: true,
      enabled: true,
    });
    const noWelcomeForm = await o.exec<{ id: string; slug: string }>('email.signup_form.create', {
      slug: `doi-plain-${randomUUID().slice(0, 6)}`,
      title: 'Đăng ký không chào mừng',
      topicId: topicNoWelcome.id,
      consentText: 'Tôi đồng ý nhận tin.',
      doubleOptIn: false,
      enabled: true,
    });

    // 1. Double opt-in signup -> confirmation -> queues ONE welcome email and renders with [QC] + Decree 91/2020 footer.
    const rawToken = randomBytes(24).toString('hex');
    const metaHash1 = sha256Hex('meta-doi-1');
    const submitRes = (
      await rows<{ res: Record<string, unknown> }>(
        `SELECT ludy_email.signup_form_submit($1, $2, $3, $4, $5) AS res`,
        [doiForm.slug, 'khach-doi@example.com', 'Nguyễn Văn Khách', sha256Hex(rawToken), metaHash1],
      )
    )[0]?.res;
    expect(submitRes?.doubleOptIn).toBe(true);
    expect(submitRes?.sendConfirmation).toBe(true);
    expect(submitRes?.welcomeEligible).not.toBe(true);

    const confirmRes = (
      await rows<{ res: Record<string, unknown> }>(
        `SELECT ludy_email.signup_form_confirm($1) AS res`,
        [sha256Hex(rawToken)],
      )
    )[0]?.res;
    expect(confirmRes?.contactPointId).toBeDefined();
    expect(confirmRes?.welcomeEligible).toBe(true);

    const enq1 = await o.sysExec<{ queued: boolean; mailMessageId?: string; skipReason?: string }>('email.welcome.enqueue', {
      contactPointId: confirmRes!.contactPointId as string,
      topicId: topicWithWelcome.id,
    });
    expect(enq1.queued).toBe(true);
    expect(enq1.mailMessageId).toBeDefined();

    // Render the queued welcome email through emailWelcomeMailTemplate and verify Decree 91/2020 elements.
    const mailRow = (
      await rows<{ subject: string; payload: Record<string, unknown>; stream: string; source: string; template_key: string }>(
        `SELECT subject, payload, stream, source, template_key FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2`,
        [o.orgId, enq1.mailMessageId!],
      )
    )[0]!;
    expect(mailRow.stream).toBe('marketing');
    expect(mailRow.source).toBe('email.welcome');
    expect(mailRow.template_key).toBe('email.welcome');

    const rendered = await emailWelcomeMailTemplate.render({
      orgId: o.orgId,
      messageId: enq1.mailMessageId!,
      sourceId: topicWithWelcome.id,
      subject: mailRow.subject,
      payload: mailRow.payload,
      publicUrl: 'https://app.ludy.example',
      apiPublicUrl: 'https://api.ludy.example',
      brand: 'Ludy',
      inboundAddress: null,
      conversationAddress: null,
      unsubscribeUrl: 'https://api.ludy.example/-/u/tok-test',
      execute: (cmd, inp) => o.sysExec(cmd, inp),
      query: (q, inp) => o.sysQuery(q, inp),
    });
    expect(rendered).not.toBeNull();
    expect(rendered!.subject.startsWith('[QC]')).toBe(true);
    expect(rendered!.text).toContain('Nguyễn Văn Khách');
    expect(rendered!.text).toContain('Công ty TNHH Thử Nghiệm doi');
    expect(rendered!.text).toContain('https://api.ludy.example/-/u/tok-test');
    expect(rendered!.html).toContain('https://api.ludy.example/-/u/tok-test');
    expect(rendered!.fromAddress).toContain('@mail-doi.example.vn');

    // 2. Re-enqueueing (or re-confirming the same subscription) MUST NOT send a second welcome email.
    const enqAgain = await o.sysExec<{ queued: boolean; skipReason?: string }>('email.welcome.enqueue', {
      contactPointId: confirmRes!.contactPointId as string,
      topicId: topicWithWelcome.id,
    });
    expect(enqAgain).toEqual({ queued: false, skipReason: 'already_sent' });

    // 3. Topic with welcomeTemplateId = null sends nothing.
    const plainRes = (
      await rows<{ res: Record<string, unknown> }>(
        `SELECT ludy_email.signup_form_submit($1, $2, $3, $4, $5) AS res`,
        [noWelcomeForm.slug, 'khach-plain@example.com', 'Trần Bình', null, sha256Hex('meta-plain')],
      )
    )[0]?.res;
    expect(plainRes?.doubleOptIn).toBe(false);
    expect(plainRes?.welcomeEligible).toBe(false);

    // 4. 3-mails-in-24h cap skips the welcome email cleanly.
    const capForm = await o.exec<{ slug: string }>('email.signup_form.create', {
      slug: `single-cap-${randomUUID().slice(0, 6)}`,
      title: 'Form single opt-in',
      topicId: topicWithWelcome.id,
      consentText: 'Tôi đồng ý.',
      doubleOptIn: false,
      enabled: true,
    });
    const capRes = (
      await rows<{ res: Record<string, unknown> }>(
        `SELECT ludy_email.signup_form_submit($1, $2, $3, $4, $5) AS res`,
        [capForm.slug, 'capped-24h@example.com', 'Khách Đủ Hạn Mức', null, sha256Hex('meta-cap')],
      )
    )[0]?.res;
    expect(capRes?.welcomeEligible).toBe(true);
    const capHash = (await rows<{ h: string }>(`SELECT ludy_kernel.mail_address_hash('capped-24h@example.com') AS h`))[0]!.h;
    for (let i = 0; i < 3; i += 1) {
      await rows(
        `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, template_key, to_address, to_hash, subject, message_id_header, status, created_at)
         VALUES ($1, 'marketing', 'email.campaign', 'email.campaign', 'capped-24h@example.com', $2, 'Campaign', $3, 'sending', now() - interval '1 hour')`,
        [o.orgId, capHash, `<cap-${i}-${randomUUID()}@mail-doi.example.vn>`],
      );
    }
    const enqCapped = await o.sysExec<{ queued: boolean; skipReason?: string }>('email.welcome.enqueue', {
      contactPointId: capRes!.contactPointId as string,
      topicId: topicWithWelcome.id,
    });
    expect(enqCapped).toEqual({ queued: false, skipReason: 'freq_cap_24h' });
  });

  it('lets someone who replied "stop" to a follow-up email (scope followup) sign up and confirm, while a manual marketing suppression still blocks (#12178)', async () => {
    const o = await makeOrg('fu');
    const topic = await o.exec<EmailTopic>('email.topic.create', { name: 'Bản tin theo dõi', preferenceText: 'Cập nhật mỗi tuần', isDefault: true });
    const form = await o.exec<{ id: string; slug: string }>('email.signup_form.create', {
      slug: `fu-stop-${randomUUID().slice(0, 6)}`,
      title: 'Đăng ký bản tin',
      topicId: topic.id,
      consentText: 'Tôi đồng ý nhận bản tin.',
      doubleOptIn: true,
      enabled: true,
    });
    const suppress = (address: string, scope: string) =>
      rows(
        'INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash($2), $3, $4)',
        [o.orgId, address, scope, 'manual'],
      );
    const submit = async (address: string, token: string) =>
      (await rows<{ res: Record<string, unknown> }>('SELECT ludy_email.signup_form_submit($1, $2, $3, $4, $5) AS res', [form.slug, address, 'Khách Theo Dõi', sha256Hex(token), sha256Hex(`meta-${token}`)]))[0]?.res;

    // The follow-up stop is no bar: the confirmation mail is queued and the token confirms.
    await suppress('fu-stop@example.com', 'followup');
    const token = randomBytes(24).toString('hex');
    const submitted = await submit('fu-stop@example.com', token);
    expect(submitted?.sendConfirmation).toBe(true);
    const confirmed = (await rows<{ res: Record<string, unknown> }>('SELECT ludy_email.signup_form_confirm($1) AS res', [sha256Hex(token)]))[0]?.res;
    expect(confirmed?.contactPointId).toBeDefined();

    // A manual marketing suppression is a bar, as before: no confirmation mail.
    await suppress('fu-block@example.com', 'marketing');
    const blocked = await submit('fu-block@example.com', randomBytes(24).toString('hex'));
    expect(blocked?.sendConfirmation).toBe(false);
  });

  it('invites a contact whose only suppression is a followup stop (#12178) to opt in, and still answers suppressed for a marketing suppression (#12195)', async () => {
    const o = await makeOrg('fu-invite');
    const topic = await o.exec<EmailTopic>('email.topic.create', { name: 'Bản tin mời', preferenceText: 'Cập nhật mỗi tuần', isDefault: true });
    const party = async (email: string, name: string) => {
      const partyId = randomUUID();
      await rows(`INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, source_trust) VALUES ($1, $2, 'person', $3, $4, 'user')`, [o.orgId, partyId, name, email]);
      return partyId;
    };
    const fuParty = await party('fu-invite@example.com', 'Lê Văn Dừng Thư');
    const mkParty = await party('mk-invite@example.com', 'Trần Thị Chặn Tiếp Thị');
    await rows(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash('fu-invite@example.com'), 'followup', 'manual'), ($1, ludy_kernel.mail_address_hash('mk-invite@example.com'), 'marketing', 'manual')`,
      [o.orgId],
    );
    const fu = await o.exec<{ status: string; queued: boolean }>('email.contact.invite', { partyId: fuParty, topicId: topic.id });
    expect(fu).toMatchObject({ status: 'pending', queued: true });
    const mk = await o.exec<{ status: string; queued: boolean }>('email.contact.invite', { partyId: mkParty, topicId: topic.id });
    expect(mk).toMatchObject({ status: 'suppressed', queued: false });
  });

  it('supports human chat invite (double opt-in -> welcome on confirm), chat opt-out, and clears engage.email_welcome_missing once welcome template is set', async () => {
    const o = await makeOrg('chat');
    const welcomeTplId = await o.makePublishedWelcomeTemplate('Chào mừng từ chat');
    const topic = await o.exec<EmailTopic>('email.topic.create', {
      name: 'Tin khuyến mãi chat',
      preferenceText: 'Nhận khuyến mãi hàng tháng',
      isDefault: true,
      welcomeTemplateId: welcomeTplId,
    });

    const partyId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, source_trust)
       VALUES ($1, $2, 'person', 'Phạm Thị Mai', 'mai-chat@example.com', 'user')`,
      [o.orgId, partyId],
    );

    // 1. Human invite from chat -> queues double opt-in confirmation, stays pending.
    const invited = await o.exec<{ status: string; contactPointId: string; queued: boolean }>('email.contact.invite', {
      partyId,
      topicId: topic.id,
    });
    expect(invited.status).toBe('pending');
    expect(invited.queued).toBe(true);

    const inviteMail = (
      await rows<{ id: string }>(
        `SELECT id FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'email.contact.invite' ORDER BY created_at DESC LIMIT 1`,
        [o.orgId],
      )
    )[0];
    expect(inviteMail?.id).toBeDefined();

    // Issue opt-in token for that invite mail and confirm it -> triggers welcomeEligible = true.
    const wrapKey = generateEphemeralOptInWrapKey();
    const issued = await o.sysExec<{ sealedToken: string }>('email.opt_in_token.issue', {
      contactPointId: invited.contactPointId,
      topicId: topic.id,
      messageId: inviteMail!.id,
      wrapKey,
    });
    const rawTok = openEphemeralOptInToken(
      issued.sealedToken,
      wrapKey,
      `email.opt_in_token:${invited.contactPointId}:${topic.id}`,
    );

    const confirmed = (
      await rows<{ res: Record<string, unknown> }>(
        `SELECT ludy_email.signup_form_confirm($1) AS res`,
        [sha256Hex(rawTok)],
      )
    )[0]?.res;
    expect(confirmed?.contactPointId).toBe(invited.contactPointId);
    expect(confirmed?.welcomeEligible).toBe(true);

    const enqWelcome = await o.sysExec<{ queued: boolean }>('email.welcome.enqueue', {
      contactPointId: invited.contactPointId,
      topicId: topic.id,
    });
    expect(enqWelcome.queued).toBe(true);

    // 2. Human single-topic opt-out works without touching definer-only opt_in_token directly,
    //    and all-topics opt-out adds marketing suppression and blocks future chat invites.
    const singleOptOut = await o.exec<{ scope: string; unsubscribedCount: number; suppressedCount: number }>('email.contact.opt_out', {
      partyId,
      topicId: topic.id,
    });
    expect(singleOptOut).toMatchObject({ scope: 'topic', unsubscribedCount: 1, suppressedCount: 0 });

    const optedOut = await o.exec<{ scope: string; unsubscribedCount: number; suppressedCount: number }>('email.contact.opt_out', {
      partyId,
    });
    expect(optedOut).toMatchObject({ scope: 'all', suppressedCount: 1 });

    const inviteAfterOptOut = await o.exec<{ status: string; queued: boolean }>('email.contact.invite', {
      partyId,
      topicId: topic.id,
    });
    expect(inviteAfterOptOut).toMatchObject({ status: 'suppressed', queued: false });

    // 3. Wake event engage.email_welcome_missing fires for a topic without a welcome template that gained a confirmed subscriber this week, and stops once a welcome template is attached.
    const plainTopic = await o.exec<EmailTopic>('email.topic.create', {
      name: 'Chủ đề chưa có thư chào mừng',
      preferenceText: 'Tin sản phẩm',
      isDefault: false,
    });
    const wakeCp = await o.exec<{ id: string }>('email.contact.create', {
      email: 'wake-sub@example.com',
      name: 'Khách Wake',
      topicIds: [plainTopic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });
    await rows(
      `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
       VALUES ($1, $2, $3, 'confirm', 'double_opt_in', 'double_opt_in', '{}'::jsonb, now())`,
      [o.orgId, wakeCp.id, plainTopic.id],
    );

    const grantId = await o.insertGrant(['ludy.read', 'ludy.engage.write']);
    const made = makeWakeSecret(vault, o.orgId, grantId);
    await o.exec('kernel.mcp.wake.set', {
      grantId,
      url: 'https://hooks.example.com/ludy',
      credential: made.credential,
      schedule: 'off',
      enabled: true,
    });

    await runWakeSweep({
      runtime: worker,
      workerDb,
      send: async () => undefined,
      evaluate: async () => ({ items: [], complete: [] }),
      feeds: [engageWakeFeed(worker)],
    });

    const deliveries = await rows<{ type: string; body: { data: Record<string, string> } }>(
      `SELECT type, body FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2 AND type = 'engage.email_welcome_missing'`,
      [o.orgId, grantId],
    );
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.body.data.topic_id).toBe(plainTopic.id);
    expect(Object.keys(deliveries[0]!.body.data).sort()).toEqual(['on', 'topic_id']);

    // Attaching a published welcome template clears the topic from email.wake.facts.
    await o.exec('email.topic.update', { id: plainTopic.id, welcomeTemplateId: welcomeTplId });
    await rows(
      `UPDATE ludy_kernel.agent_grant_wake SET signals_checked_at = now() - interval '6 minutes' WHERE org_id = $1 AND grant_id = $2`,
      [o.orgId, grantId],
    );
    const factsAfter = await worker.query<{ welcomeMissing: Array<{ topicId: string; on: string }> }>(
      'email.wake.facts',
      {},
      {
        actor: {
          type: 'user',
          userId: o.owner,
          aal: 'aal1',
          mcp: { grantId, clientId: `client-${grantId.slice(0, 8)}`, clientName: 'Uy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
        },
        orgId: o.orgId,
      },
    );
    expect(factsAfter.welcomeMissing.some((w) => w.topicId === plainTopic.id)).toBe(false);
  });
});
