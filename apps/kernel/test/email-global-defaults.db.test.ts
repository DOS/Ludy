// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Email Global Mode compliance defaults (#11195):
// - Global orgs (localization_pack = 'global') default qc_label_enabled to false on read and lazy init,
//   while Vietnam orgs (localization_pack = 'vn') keep qc_label_enabled = true.
// - Org admins can still manually toggle qc_label_enabled either way.
// - Campaigns, drip sequences, starter templates, and previews resolve https://ludy.so, USD examples,
//   and country-aware legal address for global orgs while preserving https://ludy.vn, VND, and [QC] for VN orgs.
// - RFC 8058 unsubscribe footer and human R2 approval stay enforced for both packs.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  EmailAudience,
  EmailCampaign,
  EmailContact,
  EmailLintResult,
  EmailMarketingSetting,
  EmailMarketingStatus,
  EmailSenderDomain,
  EmailSequenceDetail,
  EmailStarterTemplateList,
  EmailTopic,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  generateVaultKey,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import {
  EMAIL_DKIM_PROVIDER,
  configureEmail,
  emailCommands,
  emailQueries,
  newDomainMaterial,
  type CampaignRenderContextResult,
} from '@ludy/mod-email';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const INBOUND_DOMAIN = 'in.ludy-global-email.example';
const SUITE = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'email.global_defaults_test' };

SUITE('Email Global Mode compliance defaults (#11195)', () => {
  const dbName = `ludy_test_email_global_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  let vault: CredentialVault;
  let ownerId = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
    mfaAt: null,
  });

  async function verifyDomain(orgId: string, domain: string): Promise<EmailSenderDomain> {
    const material = await newDomainMaterial();
    const sealed = vault.seal(material.privateKeyPem, {
      orgId,
      provider: EMAIL_DKIM_PROVIDER,
      externalAccountId: domain,
    });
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

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    workerDb = createDb(workerPool);

    configureEmail({
      spfInclude: null,
      deploymentFrom: 'noreply@ludy-test.example',
      complaintsSupported: true,
      publicUrl: null,
    });
    vault = new CredentialVault([parseVaultKey(generateVaultKey())]);

    const registered = {
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: INBOUND_DOMAIN }), ...emailQueries],
    };
    api = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);

    ownerId = await upsertIdentity(createDb(pool), {
      issuer: 'test',
      subject: `global-email-owner-${randomUUID().slice(0, 8)}`,
      email: 'owner@global-email.test',
      name: 'Global Owner',
    });
  });

  afterAll(async () => {
    configureEmail({ publicUrl: null });
    await pool?.end().catch(() => {});
    await workerPool?.end().catch(() => {});
    if (adminUrl) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
      await root.end();
    }
  });

  it('defaults qc_label_enabled to false for global orgs and true for VN orgs on read, lazy init, and manual toggle', async () => {
    const globalOrg = await createOrg(api, asUser(ownerId), 'Acme Global', randomUUID(), 'team', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const vnOrg = await createOrg(api, asUser(ownerId), 'Minh Phat VN', randomUUID(), 'team', {
      countryCode: 'VN',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });

    // Before any marketing_setting row exists, read defaults depend on localization_pack.
    const globalStatus = await api.query<EmailMarketingStatus>(
      'email.marketing.status',
      {},
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );
    expect(globalStatus.setting.qcLabelEnabled).toBe(false);

    const vnStatus = await api.query<EmailMarketingStatus>(
      'email.marketing.status',
      {},
      { actor: asUser(ownerId), orgId: vnOrg.orgId },
    );
    expect(vnStatus.setting.qcLabelEnabled).toBe(true);

    // Updating an unrelated setting lazily initializes marketing_setting without flipping global qc_label_enabled to true.
    const globalAfterClickToggle = await api.execute<EmailMarketingSetting>(
      'email.marketing_setting.update',
      { clickTrackingEnabled: true },
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );
    expect(globalAfterClickToggle.clickTrackingEnabled).toBe(true);
    expect(globalAfterClickToggle.qcLabelEnabled).toBe(false);

    // Org admin can still manually opt into [QC] on a global org and disable it again.
    const globalQcOn = await api.execute<EmailMarketingSetting>(
      'email.marketing_setting.update',
      { qcLabelEnabled: true },
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );
    expect(globalQcOn.qcLabelEnabled).toBe(true);

    const globalQcOff = await api.execute<EmailMarketingSetting>(
      'email.marketing_setting.update',
      { qcLabelEnabled: false },
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );
    expect(globalQcOff.qcLabelEnabled).toBe(false);

    // Vietnam org preserves true default on unrelated update and can manually toggle off.
    const vnAfterClickToggle = await api.execute<EmailMarketingSetting>(
      'email.marketing_setting.update',
      { clickTrackingEnabled: true },
      { actor: asUser(ownerId), orgId: vnOrg.orgId },
    );
    expect(vnAfterClickToggle.qcLabelEnabled).toBe(true);

    const vnQcOff = await api.execute<EmailMarketingSetting>(
      'email.marketing_setting.update',
      { qcLabelEnabled: false },
      { actor: asUser(ownerId), orgId: vnOrg.orgId },
    );
    expect(vnQcOff.qcLabelEnabled).toBe(false);
  });

  it('applies Global Mode defaults across campaigns, drip sequences, starter templates, and previews while keeping VN intact', async () => {
    const globalOrg = await createOrg(api, asUser(ownerId), 'Acme SaaS US', randomUUID(), 'team', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const vnOrg = await createOrg(api, asUser(ownerId), 'Cong Ty Viet', randomUUID(), 'team', {
      countryCode: 'VN',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });

    await verifyDomain(globalOrg.orgId, `global-${randomUUID().slice(0, 6)}.example.com`);
    await verifyDomain(vnOrg.orgId, `vn-${randomUUID().slice(0, 6)}.example.com`);

    // 1. Starter templates: global org gets ludy.so, USD ($50), and no [QC]; VN org gets ludy.vn, VND, and [QC].
    const globalStarters = await api.query<EmailStarterTemplateList>(
      'email.template.starters',
      { locale: 'en' },
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );
    expect(globalStarters.starters.length).toBeGreaterThan(0);
    for (const s of globalStarters.starters) {
      expect(s.subject.startsWith('[QC]')).toBe(false);
      expect(JSON.stringify(s.blocks)).toContain('https://ludy.so');
      expect(JSON.stringify(s.blocks)).not.toContain('https://ludy.vn');
      expect(JSON.stringify(s.blocks)).not.toContain('VND');
    }

    const vnStarters = await api.query<EmailStarterTemplateList>(
      'email.template.starters',
      { locale: 'vi' },
      { actor: asUser(ownerId), orgId: vnOrg.orgId },
    );
    for (const s of vnStarters.starters) {
      expect(s.subject.startsWith('[QC] ')).toBe(true);
      expect(JSON.stringify(s.blocks)).toContain('https://ludy.vn');
    }

    // 2. Builtin preview HTML uses USD + ludy.so for global and VND + ludy.vn for VN,
    // including when the kernel passes its Ludy Cloud APP_URL (https://app.ludy.vn).
    const globalPreview = await api.query<{ subject: string; html: string; text: string }>(
      'email.template.preview_html',
      { target: { source: 'builtin', slot: 'finance.payment_reminder', locale: 'en' }, brandName: 'Ludy' },
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );
    expect(globalPreview.html).toContain('$1,250');
    expect(globalPreview.html).toContain('https://ludy.so');
    expect(globalPreview.html).not.toContain('https://ludy.vn');
    expect(globalPreview.html).not.toContain('VND');

    const globalCloudPreview = await api.query<{ subject: string; html: string; text: string }>(
      'email.template.preview_html',
      {
        target: { source: 'builtin', slot: 'finance.payment_reminder', locale: 'en' },
        brandName: 'Ludy',
        publicUrl: 'https://app.ludy.vn',
      },
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );
    expect(globalCloudPreview.html).toContain('https://app.ludy.so/finance');
    expect(globalCloudPreview.html).not.toContain('ludy.vn');

    const vnPreview = await api.query<{ subject: string; html: string; text: string }>(
      'email.template.preview_html',
      { target: { source: 'builtin', slot: 'finance.payment_reminder', locale: 'vi' }, brandName: 'Ludy' },
      { actor: asUser(ownerId), orgId: vnOrg.orgId },
    );
    expect(vnPreview.html).toContain('12.500.000 VND');
    expect(vnPreview.html).toContain('https://ludy.vn');

    // 3. Campaign lint, creation, approval, and render_context for global vs VN org.
    const globalLint = await api.query<EmailLintResult>(
      'email.lint',
      {
        kind: 'campaign',
        subject: 'Spring release notes for {{recipient_name}}',
        preheader: 'See what is new this month',
        blocks: [{ type: 'text', text: 'Hello {{recipient_name}}' }],
      },
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );
    expect(globalLint.qcLabelEnabled).toBe(false);
    expect(globalLint.issues).toEqual([]);

    const globalTopic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Product Updates', preferenceText: 'Monthly release notes' },
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );
    const globalContact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'alex@acme-global.test', name: 'Alex Morgan', topicIds: [globalTopic.id], consentBasis: 'in_person' },
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );
    const globalAudience = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Global Subscribers' },
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );
    await api.execute(
      'email.audience.members.add',
      { audienceId: globalAudience.id, contactPointIds: [globalContact.id] },
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );

    const globalCampaign = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Global Launch',
        topicId: globalTopic.id,
        audienceId: globalAudience.id,
        locale: 'en',
        fromLocalPart: 'news',
        subject: 'Spring launch update for {{recipient_name}}',
        preheader: 'Fresh release notes',
        blocks: [{ type: 'text', text: 'Hi {{recipient_name}}, visit {{app_url}}.' }],
      },
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );
    expect(globalCampaign.subject).toBe('Spring launch update for {{recipient_name}}');
    expect(globalCampaign.subject.startsWith('[QC]')).toBe(false);

    const globalRendered = await worker.query<CampaignRenderContextResult>(
      'email.campaign.render_context',
      {
        campaignId: globalCampaign.id,
        contactPointId: globalContact.id,
        topicId: globalTopic.id,
      },
      { actor: SYSTEM, orgId: globalOrg.orgId },
    );
    expect(globalRendered.sendable).toBe(true);
    expect(globalRendered.subject).toBe('Spring launch update for Alex Morgan');
    expect(globalRendered.html).toContain('https://ludy.so');
    expect(globalRendered.html).toContain('United States');
    expect(globalRendered.html).toContain('Hủy đăng ký / Unsubscribe');
    expect(globalRendered.html).not.toContain('https://ludy.vn');
    expect(globalRendered.html).not.toContain('Vietnam');

    // Ludy Cloud APP_URL (https://app.ludy.vn) passed by mail-queue adapts to https://app.ludy.so for global orgs.
    const globalCloudRendered = await worker.query<CampaignRenderContextResult>(
      'email.campaign.render_context',
      {
        campaignId: globalCampaign.id,
        contactPointId: globalContact.id,
        topicId: globalTopic.id,
        publicUrl: 'https://app.ludy.vn',
      },
      { actor: SYSTEM, orgId: globalOrg.orgId },
    );
    expect(globalCloudRendered.sendable).toBe(true);
    expect(globalCloudRendered.html).toContain('https://app.ludy.so');
    expect(globalCloudRendered.html).not.toContain('ludy.vn');

    // Explicit localhost URL on local docker compose stacks is preserved verbatim.
    const localStackRendered = await worker.query<CampaignRenderContextResult>(
      'email.campaign.render_context',
      {
        campaignId: globalCampaign.id,
        contactPointId: globalContact.id,
        topicId: globalTopic.id,
        publicUrl: 'http://localhost:8080',
      },
      { actor: SYSTEM, orgId: globalOrg.orgId },
    );
    expect(localStackRendered.sendable).toBe(true);
    expect(localStackRendered.html).toContain('http://localhost:8080');

    // VN campaign gets [QC] prefix and ludy.vn fallback when publicUrl is omitted.
    const vnTopic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Bản tin tháng', preferenceText: 'Nhận bản tin tháng' },
      { actor: asUser(ownerId), orgId: vnOrg.orgId },
    );
    const vnContact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'lan@vn-org.test', name: 'Nguyễn Lan', topicIds: [vnTopic.id], consentBasis: 'in_person' },
      { actor: asUser(ownerId), orgId: vnOrg.orgId },
    );
    const vnAudience = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Khách hàng VN' },
      { actor: asUser(ownerId), orgId: vnOrg.orgId },
    );
    await api.execute(
      'email.audience.members.add',
      { audienceId: vnAudience.id, contactPointIds: [vnContact.id] },
      { actor: asUser(ownerId), orgId: vnOrg.orgId },
    );
    const vnCampaign = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Chiến dịch VN',
        topicId: vnTopic.id,
        audienceId: vnAudience.id,
        locale: 'vi',
        fromLocalPart: 'news',
        subject: 'Cập nhật tháng mới cho {{recipient_name}}',
        preheader: 'Điểm tin mới',
        blocks: [{ type: 'text', text: 'Chào {{recipient_name}}, xem tại {{app_url}}.' }],
      },
      { actor: asUser(ownerId), orgId: vnOrg.orgId },
    );
    expect(vnCampaign.subject).toBe('[QC] Cập nhật tháng mới cho {{recipient_name}}');

    const vnRendered = await worker.query<CampaignRenderContextResult>(
      'email.campaign.render_context',
      {
        campaignId: vnCampaign.id,
        contactPointId: vnContact.id,
        topicId: vnTopic.id,
      },
      { actor: SYSTEM, orgId: vnOrg.orgId },
    );
    expect(vnRendered.sendable).toBe(true);
    expect(vnRendered.subject).toBe('[QC] Cập nhật tháng mới cho Nguyễn Lan');
    expect(vnRendered.html).toContain('https://ludy.vn');
    expect(vnRendered.html).toContain('Việt Nam');

    // 4. Drip sequence render_context on global org omits [QC] and uses ludy.so + United States.
    const globalSeq = await api.execute<EmailSequenceDetail>(
      'email.sequence.create',
      {
        name: 'Global Onboarding',
        topicId: globalTopic.id,
        triggerKind: 'topic_subscribed',
        steps: [
          {
            stepOrder: 1,
            delayHours: 0,
            locale: 'en',
            subject: 'Welcome to {{org_name}}',
            preheader: 'Day 0',
            blocks: [{ type: 'text', text: 'Welcome {{recipient_name}} to {{org_name}}.' }],
          },
        ],
      },
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );
    const submittedSeq = await api.execute<EmailSequenceDetail>(
      'email.sequence.submit',
      { id: globalSeq.id },
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );
    const activeSeq = await api.execute<EmailSequenceDetail>(
      'email.sequence.decide',
      { id: globalSeq.id, decision: 'approve', expectedContentHash: submittedSeq.currentContentHash },
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );
    const seqRendered = await worker.query<CampaignRenderContextResult>(
      'email.sequence.render_context',
      {
        sequenceId: activeSeq.id,
        stepId: activeSeq.steps[0]!.id,
        contactPointId: globalContact.id,
        topicId: globalTopic.id,
      },
      { actor: SYSTEM, orgId: globalOrg.orgId },
    );
    expect(seqRendered.sendable).toBe(true);
    expect(seqRendered.subject).toBe('Welcome to Acme SaaS US');
    expect(seqRendered.subject.startsWith('[QC]')).toBe(false);
    expect(seqRendered.html).toContain('https://ludy.so');
    expect(seqRendered.html).toContain('United States');
    expect(seqRendered.html).toContain('Hủy đăng ký / Unsubscribe');

    const seqCloudRendered = await worker.query<CampaignRenderContextResult>(
      'email.sequence.render_context',
      {
        sequenceId: activeSeq.id,
        stepId: activeSeq.steps[0]!.id,
        contactPointId: globalContact.id,
        topicId: globalTopic.id,
        publicUrl: 'https://app.ludy.vn',
      },
      { actor: SYSTEM, orgId: globalOrg.orgId },
    );
    expect(seqCloudRendered.sendable).toBe(true);
    expect(seqCloudRendered.html).toContain('https://app.ludy.so');
    expect(seqCloudRendered.html).not.toContain('ludy.vn');

    // 5. Self-hosted custom PUBLIC_URL overrides Ludy brand defaults cleanly.
    configureEmail({ publicUrl: 'https://mail.selfhost.example' });
    try {
      const selfHostStarters = await api.query<EmailStarterTemplateList>(
        'email.template.starters',
        { locale: 'en' },
        { actor: asUser(ownerId), orgId: globalOrg.orgId },
      );
      expect(JSON.stringify(selfHostStarters.starters[0]!.blocks)).toContain('https://mail.selfhost.example');
    } finally {
      configureEmail({ publicUrl: null });
    }
  });
});
