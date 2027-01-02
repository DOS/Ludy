// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end DB tests for Wave D3 campaign landing pages (/p/<slug>) feeding CRM pipelines,
// genuine double-opt-in Email V2 sequence enrollment, anti-hijack contact safety, and Dy engage.lead_new wake (#12123).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  LANDING_PAGE_CONSENT_VERSION,
  type EmailSequenceDetail,
  type EmailTopic,
  type LandingPageDetail,
  type LandingPageSubmissionItem,
  type LandingPageSummary,
  type PipelineStage,
  type SalesPipeline,
} from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, parseVaultKey, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import {
  emailCommands,
  emailQueries,
  generateEphemeralOptInWrapKey,
  openEphemeralOptInToken,
} from '@ludy/mod-email';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { loadConfig } from '../src/config.ts';
import { runConversationIntake } from '../src/conversations-worker.ts';
import { emailSignupConfirmCommit } from '../src/email-signup.ts';
import { createHttpApp } from '../src/http.ts';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import { WindowRateLimiter } from '../src/public-edge.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('campaign landing pages end-to-end CRM + Email DOI + Dy wake (#12123)', () => {
  const dbName = `ludy_test_lp_e2e_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });

  const asMcpCompany = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: {
      grantId,
      clientId: `client-${grantId}`,
      clientName: 'Dy Wake Test',
      scopes: ['ludy.read'],
      kind: 'company',
    },
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function makeOrg(tag: string) {
    const owner = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${tag}-${randomUUID().slice(0, 8)}@lp-e2e.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${tag}`);
    return { orgId, owner };
  }

  async function createApprovedSequence(o: { orgId: string; owner: string }, label: string) {
    const topic = await rt.execute<EmailTopic>(
      'email.topic.create',
      { name: `Chủ đề ${label}`, preferenceText: `Nhận thông tin ${label}`, isDefault: true },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const created = await rt.execute<EmailSequenceDetail>(
      'email.sequence.create',
      {
        name: `Chuỗi ${label}`,
        topicId: topic.id,
        triggerKind: 'topic_subscribed',
        stopOnReply: true,
        stopOnUnsubscribe: true,
        steps: [
          {
            stepOrder: 1,
            delayHours: 0,
            locale: 'vi',
            subject: `Chào mừng ${label}`,
            preheader: 'Bước 1',
            blocks: [{ type: 'text', text: 'Xin chào {{recipient_name}}' }],
          },
        ],
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const submitted = await rt.execute<EmailSequenceDetail>(
      'email.sequence.submit',
      { id: created.id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const approved = await rt.execute<EmailSequenceDetail>(
      'email.sequence.decide',
      { id: created.id, decision: 'approve', expectedContentHash: submitted.currentContentHash },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(approved.status).toBe('active');
    return { topic, sequence: approved };
  }

  function makeApp() {
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'ludy-auth',
      AUTH_UPSTREAM_URL: 'http://127.0.0.1:9',
      TRUSTED_PROXY_HOPS: '0',
    });
    return createHttpApp({
      config,
      runtime: rt,
      store: {} as BlobStore,
      authenticate: async () => {
        throw new DomainError('UNAUTHENTICATED', 401, 'Unauthenticated');
      },
      pool: appPool,
      aiEnabled: false,
      landingPageLimits: {
        views: new RateLimiter({ perMinute: 1000 }),
        submits: new RateLimiter({ perMinute: 1000 }),
        perSlug: new RateLimiter({ perMinute: 1000 }),
        perIpPerSlugHour: new WindowRateLimiter({ limit: 1000, windowMs: 3_600_000 }),
      },
    });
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
    const urlFor = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };
    appPool = createPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 4 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);
    const registry = {
      commands: [...kernelCommands, ...socialCommands, ...crmCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries, ...crmQueries, ...emailQueries],
    };
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registry);
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('captures UTMs, creates CRM deal in chosen pipeline/stage, wakes Dy, and requires DOI before enrolling email sequences', async () => {
    const o = await makeOrg('flow');

    // Set up a secondary CRM pipeline & custom stage.
    const defaultStages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(defaultStages.length).toBeGreaterThan(0);
    const customPipeline = await rt.execute<SalesPipeline>(
      'crm.pipeline.create',
      { name: 'Phễu Marketing Tết' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const customStages = await rt.query<PipelineStage[]>(
      'crm.stage.list',
      { pipelineId: customPipeline.id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const targetStage = customStages.find((s) => s.kind === 'open')!;
    expect(targetStage).toBeTruthy();

    // Seed an active R2-approved Email V2 sequence via real commands.
    const { topic, sequence } = await createApprovedSequence(o, 'Tết 2027');

    // Create & publish landing page wired to custom pipeline/stage + active email sequence.
    const slug = `tet-campaign-${randomUUID().slice(0, 6)}`;
    const page = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug,
        title: 'Ưu đãi Tết 2027',
        headline: 'Giảm 20% gói kế toán SME',
        subheadline: 'Áp dụng cho đăng ký trong tháng này',
        benefits: ['Tư vấn 1-1', 'Báo giá minh bạch'],
        offerTitle: 'Ưu đãi sớm',
        offerHighlight: 'Miễn phí tháng đầu',
        faqs: [{ question: 'Có hợp đồng không?', answer: 'Có đầy đủ hợp đồng.' }],
        ctaLabel: 'Nhận tư vấn',
        pipelineId: customPipeline.id,
        stageId: targetStage.id,
        sourceTag: 'tet-2027-fb',
        emailSequenceId: sequence.id,
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const published = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: page.id, publish: true },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    const app = makeApp();
    // 1. Submit WITH email marketing opt-in + UTMs + Referer.
    const res1 = await app.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        referer: 'https://l.facebook.com/l.php?u=test',
      },
      body: JSON.stringify({
        pageId: page.id,
        pageUpdatedAt: published.updatedAt,
        name: 'Nguyễn Văn An',
        phone: '0901234567',
        email: 'an.nguyen@example.com',
        company: 'Cửa hàng An Khang',
        note: 'Cần tư vấn kế toán tháng',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        emailMarketingConsent: true,
        utm_source: 'facebook',
        utm_medium: 'cpc',
        utm_campaign: 'tet_2027',
      }),
    });
    expect(res1.status).toBe(202);

    // 2. Submit WITHOUT email marketing opt-in.
    const res2 = await app.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: page.id,
        pageUpdatedAt: published.updatedAt,
        name: 'Trần Thị Bình',
        phone: '0909876543',
        email: 'binh.tran@example.com',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        emailMarketingConsent: false,
        utm_source: 'zalo',
      }),
    });
    expect(res2.status).toBe(202);

    // Run worker intake to process both leads end-to-end.
    const intake = await runConversationIntake({ workerDb, runtime: workerRt, log: () => {} });
    expect(intake.stored).toBeGreaterThanOrEqual(2);
    expect(intake.dropped).toBe(0);

    // Verify submissions linked to conversations & deals, and NO premature sequence enrollment prior to DOI confirmation.
    const subsBefore = await rt.query<{ items: LandingPageSubmissionItem[] }>(
      'social.landing_page.submissions',
      { pageId: page.id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(subsBefore.items).toHaveLength(2);
    const optInSub = subsBefore.items.find((s) => s.emailMarketingConsent);
    const noOptInSub = subsBefore.items.find((s) => !s.emailMarketingConsent);
    expect(optInSub?.status).toBe('processed');
    expect(optInSub?.dealId).toBeTruthy();
    expect(optInSub?.conversationId).toBeTruthy();
    expect(optInSub?.emailEnrollmentId).toBeNull();
    expect(optInSub?.utmSource).toBe('facebook');
    expect(optInSub?.utmCampaign).toBe('tet_2027');
    expect(optInSub?.referrerHost).toBe('l.facebook.com');

    expect(noOptInSub?.status).toBe('processed');
    expect(noOptInSub?.dealId).toBeTruthy();
    expect(noOptInSub?.emailEnrollmentId).toBeNull();

    // Verify genuine DOI state: subscription is 'pending' and an email.signup_confirm mail is queued for an.nguyen@example.com only.
    const doiState = await admin(async (c) => {
      const sub = await c.query<{ status: string; contact_point_id: string }>(
        `SELECT s.status, s.contact_point_id
         FROM ludy_email.subscription s
         JOIN ludy_kernel.contact_point cp ON cp.org_id = s.org_id AND cp.id = s.contact_point_id
         WHERE s.org_id = $1 AND s.topic_id = $2 AND cp.value_norm = 'an.nguyen@example.com'`,
        [o.orgId, topic.id],
      );
      const mail = await c.query<{ id: string; source: string; template_key: string; status: string }>(
        `SELECT id, source, template_key, status
         FROM ludy_kernel.mail_message
         WHERE org_id = $1 AND source = 'email.landing_page.doi'`,
        [o.orgId],
      );
      return { sub: sub.rows[0], mails: mail.rows };
    });
    expect(doiState.sub?.status).toBe('pending');
    expect(doiState.mails).toHaveLength(1);
    expect(doiState.mails[0]).toMatchObject({
      source: 'email.landing_page.doi',
      template_key: 'email.signup_confirm',
      status: 'queued',
    });

    // Complete Double Opt-In confirmation: issue confirmation token like mail worker and commit via emailSignupConfirmCommit.
    const wrapKey = generateEphemeralOptInWrapKey();
    const issued = await workerRt.execute<{ sealedToken: string }>(
      'email.opt_in_token.issue',
      {
        contactPointId: doiState.sub!.contact_point_id,
        topicId: topic.id,
        messageId: doiState.mails[0]!.id,
        wrapKey,
      },
      { actor: { type: 'system', component: 'mail.worker' }, orgId: o.orgId },
    );
    const rawToken = openEphemeralOptInToken(
      issued.sealedToken,
      wrapKey,
      `email.opt_in_token:${doiState.sub!.contact_point_id}:${topic.id}`,
    );
    const confirmed = await emailSignupConfirmCommit(rt, rawToken);
    expect(confirmed?.confirmed).toBe(true);

    // After DOI confirmation, subscription is 'subscribed' and the landing page submission is enrolled in the sequence.
    const subsAfter = await rt.query<{ items: LandingPageSubmissionItem[] }>(
      'social.landing_page.submissions',
      { pageId: page.id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const optInAfter = subsAfter.items.find((s) => s.id === optInSub!.id);
    expect(optInAfter?.emailEnrollmentId).toBeTruthy();

    // Verify CRM Deal landed in the exact configured pipeline & stage.
    const dealRow = await admin((c) =>
      c.query<{ pipeline_id: string; stage_id: string }>(
        `SELECT s.pipeline_id, d.stage_id
         FROM ludy_crm.deal d
         JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
         WHERE d.org_id = $1 AND d.id = $2`,
        [o.orgId, optInSub!.dealId],
      ),
    );
    expect(dealRow.rows[0]?.pipeline_id).toBe(customPipeline.id);
    expect(dealRow.rows[0]?.stage_id).toBe(targetStage.id);

    // Verify rejecting emailMarketingConsent without email (422) and rejecting hidden email field with sequence (422).
    const rOptInNoEmail = await app.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: page.id,
        pageUpdatedAt: published.updatedAt,
        name: 'Khách Quên Email',
        phone: '0901234567',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        emailMarketingConsent: true,
      }),
    });
    expect(rOptInNoEmail.status).toBe(422);

    await expect(
      rt.execute(
        'social.landing_page.update',
        {
          id: page.id,
          formFields: { name: 'required', phone: 'required', email: 'hidden', company: 'optional', note: 'optional' },
        },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

    // Verify Dy's wake read (`kernel.wake.leads`) sees the new landing-page lead conversations.
    const dyGrantId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant
           (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'Dy Wake Test', 'client.example.com', $5::text[], $6, now(), now() + interval '30 days', $3, 'company', NULL)`,
        [o.orgId, dyGrantId, o.owner, `client-${dyGrantId}`, ['ludy.read'], `oauth-${dyGrantId}`],
      );
    });
    const wakeVault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const madeWake = makeWakeSecret(wakeVault, o.orgId, dyGrantId);
    await rt.execute(
      'kernel.mcp.wake.set',
      {
        grantId: dyGrantId,
        url: 'https://hooks.example.com/ludy',
        credential: madeWake.credential,
        schedule: 'off',
        enabled: true,
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const wakeLeads = await workerRt.query<{
      leads: Array<{ id: string; since: string }>;
    }>('kernel.wake.leads', {}, { actor: asMcpCompany(o.owner, dyGrantId), orgId: o.orgId });
    expect(wakeLeads.leads.map((l) => l.id)).toContain(optInSub!.conversationId);

    // Verify list summary aggregates conversion counts cleanly.
    const list = await rt.query<{ pages: LandingPageSummary[]; publishedCount: number }>(
      'social.landing_page.list',
      {},
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(list.publishedCount).toBe(1);
    expect(list.pages[0]?.submissionCount).toBe(2);
    expect(list.pages[0]?.dealCount).toBe(2);
    expect(list.pages[0]?.emailEnrolledCount).toBe(1);

    // Verify landing_page system channel is excluded from default Social channel pickers.
    const channels = await rt.query<Array<{ provider: string }>>(
      'kernel.channel.list',
      {},
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(channels.some((ch) => ch.provider === 'landing_page')).toBe(false);
  });

  it('falls back to default pipeline, skips suppressed emails, and refuses cross-email contact hijacking', async () => {
    const o = await makeOrg('fallback');
    const suppressedEmail = 'blocked@example.com';
    const { sequence } = await createApprovedSequence(o, 'Drip');

    // Seed a suppressed email via mail_address_hash and an existing customer with phone + email.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES ($1, ludy_kernel.mail_address_hash($2), 'marketing', 'unsubscribe_all')`,
        [o.orgId, suppressedEmail],
      );
    });
    await rt.execute(
      'kernel.party.create',
      {
        name: 'Khách Hiện Hữu',
        kind: 'person',
        phone: '0900000222',
        email: 'existing-owner@example.com',
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    const slug = `default-pipe-${randomUUID().slice(0, 6)}`;
    const page = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug,
        title: 'Zero-setup page',
        headline: 'Đăng ký nhanh',
        ctaLabel: 'Gửi ngay',
        emailSequenceId: sequence.id,
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const published = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: page.id, publish: true },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    const app = makeApp();
    // 1. Suppressed address -> deal still created in default pipeline, zero DOI mail / enrollment.
    const resSup = await app.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: page.id,
        pageUpdatedAt: published.updatedAt,
        name: 'Khách bị chặn email',
        phone: '0912345678',
        email: suppressedEmail,
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        emailMarketingConsent: true,
      }),
    });
    expect(resSup.status).toBe(202);

    // 2. Phone matching existing party, but mismatched email -> anti-hijack refuses email binding/DOI.
    const resHijack = await app.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: page.id,
        pageUpdatedAt: published.updatedAt,
        name: 'Attacker',
        phone: '0900000222',
        email: 'victim-third-party@example.com',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        emailMarketingConsent: true,
      }),
    });
    expect(resHijack.status).toBe(202);

    const intake = await runConversationIntake({ workerDb, runtime: workerRt, log: () => {} });
    expect(intake.stored).toBeGreaterThanOrEqual(2);
    expect(intake.dropped).toBe(0);

    const subs = await rt.query<{ items: LandingPageSubmissionItem[] }>(
      'social.landing_page.submissions',
      { pageId: page.id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(subs.items).toHaveLength(2);
    for (const item of subs.items) {
      expect(item.status).toBe('processed');
      expect(item.dealId).toBeTruthy();
      expect(item.emailEnrollmentId).toBeNull();
    }

    // Verify zero DOI mails were queued and zero hijacked contact_point was created for victim-third-party@example.com.
    const sideEffects = await admin(async (c) => {
      const mails = await c.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'email.landing_page.doi'`,
        [o.orgId],
      );
      const hijacked = await c.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_kernel.contact_point WHERE org_id = $1 AND value_norm = 'victim-third-party@example.com'`,
        [o.orgId],
      );
      return { mails: mails.rows[0]?.c, hijacked: hijacked.rows[0]?.c };
    });
    expect(sideEffects).toEqual({ mails: '0', hijacked: '0' });
  });

  it('refuses email binding on phone-only existing party, enforces 5/hr per-recipient DOI cap, hashes email consent wording, marks poison drops failed without PII, and protects published/submitted pages from deletion', async () => {
    const o = await makeOrg('hardening');
    const { topic, sequence } = await createApprovedSequence(o, 'Hardening');

    // Seed an existing phone-only party (email = null) to test phone-only hijack prevention.
    await rt.execute(
      'kernel.party.create',
      {
        name: 'Khách Chỉ Có SĐT',
        kind: 'person',
        phone: '0900000333',
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    const slug = `harden-${randomUUID().slice(0, 6)}`;
    const page = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug,
        title: 'Chiến dịch kiểm thử bảo mật',
        headline: 'Đăng ký nhận ưu đãi',
        ctaLabel: 'Đăng ký',
        emailSequenceId: sequence.id,
        emailConsentLabel: 'Nhận bản tin khuyến mãi quý 1',
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const publishedV1 = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: page.id, publish: true },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    // Deleting a published page must be refused.
    await expect(
      rt.execute('social.landing_page.delete', { id: page.id }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'LANDING_PAGE_DELETE_PUBLISHED', status: 409 });

    const app = makeApp();
    // 1. Phone-only existing party hijack attempt -> refused, zero DOI mail, zero contact_point.
    const hijackPhoneOnly = await app.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: page.id,
        pageUpdatedAt: publishedV1.updatedAt,
        name: 'Attacker',
        phone: '0900000333',
        email: 'unlinked-victim@example.com',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        emailMarketingConsent: true,
      }),
    });
    expect(hijackPhoneOnly.status).toBe(202);

    // 2. Per-recipient DOI cap: 6 opted-in submissions for the same pending email in 1 hour -> max 5 DOI mails & 5 consent events.
    for (let i = 0; i < 6; i++) {
      const r = await app.request(`/p/${slug}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          pageId: page.id,
          pageUpdatedAt: publishedV1.updatedAt,
          name: `Khách Flood ${i + 1}`,
          phone: '0900000444',
          email: 'doi-flood@example.com',
          consent: true,
          consentVersion: LANDING_PAGE_CONSENT_VERSION,
          emailMarketingConsent: true,
        }),
      });
      expect(r.status).toBe(202);
    }

    const intake1 = await runConversationIntake({ workerDb, runtime: workerRt, log: () => {} });
    expect(intake1.stored).toBeGreaterThanOrEqual(7);
    expect(intake1.dropped).toBe(0);

    const check1 = await admin(async (c) => {
      const victimCp = await c.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_kernel.contact_point WHERE org_id = $1 AND value_norm = 'unlinked-victim@example.com'`,
        [o.orgId],
      );
      const floodMails = await c.query<{ c: string; consent_ver: string | null }>(
        `SELECT count(*)::text AS c, min(payload->>'consentTextVersion') AS consent_ver
         FROM ludy_kernel.mail_message
         WHERE org_id = $1 AND source = 'email.landing_page.doi' AND to_hash = ludy_kernel.mail_address_hash('doi-flood@example.com')`,
        [o.orgId],
      );
      const floodConsent = await c.query<{ c: string; ver: string | null }>(
        `SELECT count(*)::text AS c, min(ce.evidence->>'consentTextVersion') AS ver
         FROM ludy_email.consent_event ce
         JOIN ludy_kernel.contact_point cp ON cp.org_id = ce.org_id AND cp.id = ce.contact_point_id
         WHERE ce.org_id = $1 AND ce.topic_id = $2 AND cp.value_norm = 'doi-flood@example.com'`,
        [o.orgId, topic.id],
      );
      return {
        victimCp: victimCp.rows[0]?.c,
        floodMails: floodMails.rows[0],
        floodConsent: floodConsent.rows[0],
      };
    });
    expect(check1.victimCp).toBe('0');
    expect(check1.floodMails?.c).toBe('5');
    expect(check1.floodConsent?.c).toBe('5');
    const consentVerV1 = check1.floodConsent?.ver ?? '';
    expect(consentVerV1).toMatch(/^legacy-[0-9a-f]{16}$/);
    expect(check1.floodMails?.consent_ver).toBe(consentVerV1);
    const subConsentV1 = await admin(async (c) => {
      const r = await c.query<{ consent_version: string }>(
        `SELECT consent_version FROM ludy_social.landing_page_submission WHERE org_id = $1 AND page_id = $2 AND email_marketing_consent = true ORDER BY created_at DESC LIMIT 1`,
        [o.orgId, page.id],
      );
      return r.rows[0]?.consent_version ?? '';
    });
    expect(subConsentV1).toContain('|lp-email-v1:');

    // 3. Changing emailConsentLabel changes the hashed consentTextVersion recorded in submission & consent_event.
    const updatedV2 = await rt.execute<LandingPageDetail>(
      'social.landing_page.update',
      { id: page.id, emailConsentLabel: 'Nhận bản tin khuyến mãi quý 2' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const resV2 = await app.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: page.id,
        pageUpdatedAt: updatedV2.updatedAt,
        name: 'Khách Quý 2',
        phone: '0900000555',
        email: 'q2-lead@example.com',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        emailMarketingConsent: true,
      }),
    });
    expect(resV2.status).toBe(202);
    await runConversationIntake({ workerDb, runtime: workerRt, log: () => {} });

    const q2Consent = await admin(async (c) => {
      const r = await c.query<{ ver: string | null }>(
        `SELECT ce.evidence->>'consentTextVersion' AS ver
         FROM ludy_email.consent_event ce
         JOIN ludy_kernel.contact_point cp ON cp.org_id = ce.org_id AND cp.id = ce.contact_point_id
         WHERE ce.org_id = $1 AND ce.topic_id = $2 AND cp.value_norm = 'q2-lead@example.com'`,
        [o.orgId, topic.id],
      );
      return r.rows[0]?.ver ?? '';
    });
    expect(q2Consent).toMatch(/^legacy-[0-9a-f]{16}$/);
    expect(q2Consent).not.toBe(consentVerV1);

    // 4. Dropped (poison) landing_page notice returns ONLY PII-free {orgId, submissionId} and marks submission 'failed'.
    const resPoison = await app.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: page.id,
        pageUpdatedAt: updatedV2.updatedAt,
        name: 'Secret PII Name',
        phone: '0900000666',
        email: 'secret-pii@example.com',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
      }),
    });
    expect(resPoison.status).toBe(202);
    const poisonSubId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_social.landing_page_submission WHERE org_id = $1 AND page_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
        [o.orgId, page.id],
      );
      return r.rows[0]!.id;
    });

    // Mark the pending row as poisoned (attempts = 5) and verify PII-free claim body + failed status.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.conversation_inbound_pending SET attempts = 5 WHERE provider = 'landing_page'`,
      );
    });
    const poisonIntake = await runConversationIntake({ workerDb, runtime: workerRt, log: () => {} });
    expect(poisonIntake.dropped).toBe(1);

    const poisonSub = await admin(async (c) => {
      const r = await c.query<{ status: string }>(
        `SELECT status FROM ludy_social.landing_page_submission WHERE org_id = $1 AND id = $2`,
        [o.orgId, poisonSubId],
      );
      return r.rows[0]?.status;
    });
    expect(poisonSub).toBe('failed');

    // Direct check: conversation_inbound_claim strips all PII from dropped landing_page rows.
    const directSubId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.conversation_inbound_pending (provider, bucket_key, body, attempts)
         VALUES ('landing_page', 'test-bucket', pg_catalog.convert_to($1, 'UTF8'), 5)`,
        [JSON.stringify({ orgId: o.orgId, submissionId: directSubId, name: 'Do Not Leak', email: 'leak@example.com', phone: '0900000777' })],
      );
    });
    const claimedDropped = await workerPool.query<{ body: Buffer | null; dropped: boolean; reason: string | null }>(
      `SELECT body, dropped, reason FROM ludy_kernel.conversation_inbound_claim(10, 60)`,
    );
    const lpDropped = claimedDropped.rows.find((r) => r.dropped && r.reason === 'poison');
    expect(lpDropped?.body).toBeTruthy();
    expect(JSON.parse(lpDropped!.body!.toString('utf8'))).toEqual({ orgId: o.orgId, submissionId: directSubId });

    // 5. Archiving a page with submissions still refuses hard delete; empty draft deletes cleanly.
    await rt.execute('social.landing_page.archive', { id: page.id }, { actor: asUser(o.owner), orgId: o.orgId });
    await expect(
      rt.execute('social.landing_page.delete', { id: page.id }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'LANDING_PAGE_HAS_SUBMISSIONS', status: 409 });

    const emptyDraft = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug: `empty-draft-${randomUUID().slice(0, 6)}`,
        title: 'Bản nháp rỗng',
        headline: 'Nháp xóa được',
        ctaLabel: 'Gửi',
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const deleted = await rt.execute<{ id: string; deleted: boolean }>(
      'social.landing_page.delete',
      { id: emptyDraft.id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(deleted).toEqual({ id: emptyDraft.id, deleted: true });
  });

  it('routes landing-page leads via Wave D4 smart routing rules and round-robin fallback without writing company to job_title', async () => {
    const o = await makeOrg('routing');
    const agentB = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `sales-b-${randomUUID().slice(0, 8)}@lp-e2e.test`,
      name: 'Sales B',
    });
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`,
        [o.orgId, agentB],
      );
    });

    // Enable Wave D4 routing with round_robin fallback.
    await rt.execute(
      'kernel.conversation.routing_settings_set',
      { routingEnabled: true, fallbackMode: 'round_robin', overdueReplyMinutes: null },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    // Add a deterministic rule matching provider='landing_page' + kind='lead' + keyword 'vip' -> agentB.
    await rt.execute(
      'kernel.conversation.routing_rule_create',
      {
        name: 'VIP Landing Page Leads',
        priority: 10,
        enabled: true,
        channelProvider: 'landing_page',
        channelConnectionId: null,
        conversationKind: 'lead',
        keywordTags: ['vip'],
        assignMode: 'member',
        assigneeUserId: agentB,
        poolUserIds: [],
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    const slug = `route-${randomUUID().slice(0, 6)}`;
    const page = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug,
        title: 'Chiến dịch định tuyến',
        headline: 'Tư vấn bán hàng',
        ctaLabel: 'Đăng ký',
        formFields: {
          name: 'required',
          phone: 'required',
          email: 'optional',
          company: 'optional',
          note: 'optional',
        },
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const published = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: page.id, publish: true },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    const app = makeApp();
    // 1. Lead matching VIP keyword rule -> assigned to agentB; company does NOT pollute party.job_title.
    const rVip = await app.request(`/p/${slug}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: page.id,
        pageUpdatedAt: published.updatedAt,
        name: 'Khách VIP',
        phone: '0900000111',
        company: 'Công ty TNHH Sao Mai',
        note: 'Cần gói VIP cho đội ngũ 20 người',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
      }),
    });
    expect(rVip.status).toBe(202);

    // 2. Two non-matching leads -> assigned by round_robin fallback across owner and agentB.
    for (const [idx, phone] of ['0900000888', '0900000999'].entries()) {
      const r = await app.request(`/p/${slug}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          pageId: page.id,
          pageUpdatedAt: published.updatedAt,
          name: `Khách thường ${idx + 1}`,
          phone,
          note: 'Cần tư vấn cơ bản',
          consent: true,
          consentVersion: LANDING_PAGE_CONSENT_VERSION,
        }),
      });
      expect(r.status).toBe(202);
    }

    const intake = await runConversationIntake({ workerDb, runtime: workerRt, log: () => {} });
    expect(intake.stored).toBeGreaterThanOrEqual(3);
    expect(intake.dropped).toBe(0);

    const routedRows = await admin(async (c) => {
      const convs = await c.query<{ assignee_user_id: string | null; body: string; job_title: string | null }>(
        `SELECT cv.assignee_user_id, cm.body, pt.job_title
         FROM ludy_kernel.conversation cv
         JOIN ludy_kernel.conversation_message cm ON cm.org_id = cv.org_id AND cm.conversation_id = cv.id AND cm.seq = 1
         LEFT JOIN ludy_kernel.party pt ON pt.org_id = cv.org_id AND pt.id = cv.party_id
         WHERE cv.org_id = $1 AND cv.lead_form_id = $2
         ORDER BY cv.created_at ASC`,
        [o.orgId, slug],
      );
      return convs.rows;
    });
    expect(routedRows).toHaveLength(3);
    const vipRow = routedRows.find((r) => r.body.includes('Khách VIP'));
    expect(vipRow?.assignee_user_id).toBe(agentB);
    expect(vipRow?.job_title).toBeNull();
    expect(vipRow?.body).toContain('Công ty: Công ty TNHH Sao Mai');

    const fallbackRows = routedRows.filter((r) => !r.body.includes('Khách VIP'));
    expect(fallbackRows).toHaveLength(2);
    const fallbackAssignees = fallbackRows.map((r) => r.assignee_user_id).sort();
    expect(fallbackAssignees).toEqual([o.owner, agentB].sort());
  });

  it('omits dangling offer aria-labelledby, ignores followup suppressions on DOI opt-in, reserves once-published slugs across orgs, and requires DOI before re-enrolling already-subscribed contacts (#12258)', async () => {
    const orgA = await makeOrg('p2-a');
    const { topic, sequence } = await createApprovedSequence(orgA, 'Polish12258');

    // 1. Offer section omits aria-labelledby when offerTitle is empty, and includes it when offerTitle is set.
    const slugNoTitle = `offer-notitle-${randomUUID().slice(0, 6)}`;
    const pageNoTitle = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug: slugNoTitle,
        title: 'Ưu đãi không tiêu đề',
        headline: 'Kiểm thử ARIA',
        offerHighlight: 'Giảm 15%',
        ctaLabel: 'Đăng ký',
        emailSequenceId: sequence.id,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const pubNoTitle = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: pageNoTitle.id, publish: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    const app = makeApp();
    const htmlNoTitle = await (await app.request(`/p/${slugNoTitle}`)).text();
    expect(htmlNoTitle).toContain('<section class="card offer">');
    expect(htmlNoTitle).not.toContain('aria-labelledby="offer-heading"');
    expect(htmlNoTitle).not.toContain('id="offer-heading"');

    const slugWithTitle = `offer-title-${randomUUID().slice(0, 6)}`;
    const pageWithTitle = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug: slugWithTitle,
        title: 'Ưu đãi có tiêu đề',
        headline: 'Kiểm thử ARIA có tiêu đề',
        offerTitle: 'Ưu đãi giới hạn',
        offerHighlight: 'Giảm 20%',
        ctaLabel: 'Đăng ký',
        emailSequenceId: sequence.id,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: pageWithTitle.id, publish: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const htmlWithTitle = await (await app.request(`/p/${slugWithTitle}`)).text();
    expect(htmlWithTitle).toContain('<section class="card offer" aria-labelledby="offer-heading">');
    expect(htmlWithTitle).toContain('<h2 id="offer-heading">Ưu đãi giới hạn</h2>');

    // 2. Active scope = 'followup' suppression (reason 'manual', matching kernel.mail.reply_stop) must NOT block
    //    landing-page DOI mail or sequence enrollment, while marketing/all suppressions remain blocked.
    const followupEmail = 'followup-only@example.com';
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES ($1, ludy_kernel.mail_address_hash($2), 'followup', 'manual')`,
        [orgA.orgId, followupEmail],
      );
    });
    const resFollowup = await app.request(`/p/${slugNoTitle}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: pageNoTitle.id,
        pageUpdatedAt: pubNoTitle.updatedAt,
        name: 'Khách Followup',
        phone: '0900000000',
        email: followupEmail,
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        emailMarketingConsent: true,
      }),
    });
    expect(resFollowup.status).toBe(202);
    const intakeFollowup = await runConversationIntake({ workerDb, runtime: workerRt, log: () => {} });
    expect(intakeFollowup.dropped).toBe(0);

    const followupMail = await admin(async (c) => {
      const sub = await c.query<{ contact_point_id: string; status: string }>(
        `SELECT s.contact_point_id, s.status
         FROM ludy_email.subscription s
         JOIN ludy_kernel.contact_point cp ON cp.org_id = s.org_id AND cp.id = s.contact_point_id
         WHERE s.org_id = $1 AND s.topic_id = $2 AND cp.value_norm = $3`,
        [orgA.orgId, topic.id, followupEmail],
      );
      const mail = await c.query<{ id: string; status: string }>(
        `SELECT id, status FROM ludy_kernel.mail_message
         WHERE org_id = $1 AND source = 'email.landing_page.doi'
           AND to_hash = ludy_kernel.mail_address_hash($2)
         ORDER BY created_at DESC LIMIT 1`,
        [orgA.orgId, followupEmail],
      );
      return { sub: sub.rows[0], mail: mail.rows[0] };
    });
    expect(followupMail.sub?.status).toBe('pending');
    expect(followupMail.mail?.status).toBe('queued');

    const wrapKey1 = generateEphemeralOptInWrapKey();
    const issued1 = await workerRt.execute<{ sealedToken: string }>(
      'email.opt_in_token.issue',
      {
        contactPointId: followupMail.sub!.contact_point_id,
        topicId: topic.id,
        messageId: followupMail.mail!.id,
        wrapKey: wrapKey1,
      },
      { actor: { type: 'system', component: 'mail.worker' }, orgId: orgA.orgId },
    );
    const rawToken1 = openEphemeralOptInToken(
      issued1.sealedToken,
      wrapKey1,
      `email.opt_in_token:${followupMail.sub!.contact_point_id}:${topic.id}`,
    );
    expect((await emailSignupConfirmCommit(rt, rawToken1))?.confirmed).toBe(true);

    const enrolledAfterFollowupConfirm = await admin(async (c) => {
      const r = await c.query<{ id: string; status: string }>(
        `SELECT id, status FROM ludy_email.sequence_enrollment
         WHERE org_id = $1 AND sequence_id = $2 AND contact_point_id = $3 AND status = 'active'`,
        [orgA.orgId, sequence.id, followupMail.sub!.contact_point_id],
      );
      return r.rows;
    });
    expect(enrolledAfterFollowupConfirm).toHaveLength(1);

    // 3. Repeat submission while enrollment is still 'active' -> returns already_enrolled without form consent or extra DOI mail.
    const resActiveRepeat = await app.request(`/p/${slugNoTitle}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: pageNoTitle.id,
        pageUpdatedAt: pubNoTitle.updatedAt,
        name: 'Khách Đang Học',
        phone: '0900000000',
        email: followupEmail,
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        emailMarketingConsent: true,
      }),
    });
    expect(resActiveRepeat.status).toBe(202);
    await runConversationIntake({ workerDb, runtime: workerRt, log: () => {} });
    const afterActiveRepeat = await admin(async (c) => {
      const formEvents = await c.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_email.consent_event
         WHERE org_id = $1 AND contact_point_id = $2 AND topic_id = $3 AND basis = 'form'`,
        [orgA.orgId, followupMail.sub!.contact_point_id, topic.id],
      );
      const doiMails = await c.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_kernel.mail_message
         WHERE org_id = $1 AND source = 'email.landing_page.doi'
           AND to_hash = ludy_kernel.mail_address_hash($2)`,
        [orgA.orgId, followupEmail],
      );
      return { formEvents: formEvents.rows[0]?.c, doiMails: doiMails.rows[0]?.c };
    });
    expect(afterActiveRepeat).toEqual({ formEvents: '0', doiMails: '1' });

    // 4. Repeat submission AFTER prior enrollment completed -> requires DOI proof, keeps subscription 'subscribed',
    //    records zero 'form' consent events, and enrolls only after DOI confirmation fires zz_landing_page_subscription_sync.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_email.sequence_enrollment
         SET status = 'completed', completed_at = now(), next_send_at = NULL
         WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, enrolledAfterFollowupConfirm[0]!.id],
      );
    });
    const resAfterComplete = await app.request(`/p/${slugNoTitle}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: pageNoTitle.id,
        pageUpdatedAt: pubNoTitle.updatedAt,
        name: 'Khách Quay Lại',
        phone: '0900000000',
        email: followupEmail,
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        emailMarketingConsent: true,
      }),
    });
    expect(resAfterComplete.status).toBe(202);
    await runConversationIntake({ workerDb, runtime: workerRt, log: () => {} });

    const beforeSecondDoi = await admin(async (c) => {
      const sub = await c.query<{ status: string }>(
        `SELECT status FROM ludy_email.subscription
         WHERE org_id = $1 AND contact_point_id = $2 AND topic_id = $3`,
        [orgA.orgId, followupMail.sub!.contact_point_id, topic.id],
      );
      const formEvents = await c.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_email.consent_event
         WHERE org_id = $1 AND contact_point_id = $2 AND topic_id = $3 AND basis = 'form'`,
        [orgA.orgId, followupMail.sub!.contact_point_id, topic.id],
      );
      const activeEnrs = await c.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_email.sequence_enrollment
         WHERE org_id = $1 AND sequence_id = $2 AND contact_point_id = $3 AND status = 'active'`,
        [orgA.orgId, sequence.id, followupMail.sub!.contact_point_id],
      );
      const mail = await c.query<{ id: string; status: string }>(
        `SELECT id, status FROM ludy_kernel.mail_message
         WHERE org_id = $1 AND source = 'email.landing_page.doi'
           AND to_hash = ludy_kernel.mail_address_hash($2)
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [orgA.orgId, followupEmail],
      );
      return {
        subStatus: sub.rows[0]?.status,
        formEvents: formEvents.rows[0]?.c,
        activeEnrs: activeEnrs.rows[0]?.c,
        latestMail: mail.rows[0],
      };
    });
    expect(beforeSecondDoi.subStatus).toBe('subscribed');
    expect(beforeSecondDoi.formEvents).toBe('0');
    expect(beforeSecondDoi.activeEnrs).toBe('0');
    expect(beforeSecondDoi.latestMail?.id).not.toBe(followupMail.mail!.id);
    expect(beforeSecondDoi.latestMail?.status).toBe('queued');

    const wrapKey2 = generateEphemeralOptInWrapKey();
    const issued2 = await workerRt.execute<{ sealedToken: string }>(
      'email.opt_in_token.issue',
      {
        contactPointId: followupMail.sub!.contact_point_id,
        topicId: topic.id,
        messageId: beforeSecondDoi.latestMail!.id,
        wrapKey: wrapKey2,
      },
      { actor: { type: 'system', component: 'mail.worker' }, orgId: orgA.orgId },
    );
    const rawToken2 = openEphemeralOptInToken(
      issued2.sealedToken,
      wrapKey2,
      `email.opt_in_token:${followupMail.sub!.contact_point_id}:${topic.id}`,
    );
    expect((await emailSignupConfirmCommit(rt, rawToken2))?.confirmed).toBe(true);

    const afterSecondDoi = await admin(async (c) => {
      const activeEnrs = await c.query<{ id: string }>(
        `SELECT id FROM ludy_email.sequence_enrollment
         WHERE org_id = $1 AND sequence_id = $2 AND contact_point_id = $3 AND status = 'active'`,
        [orgA.orgId, sequence.id, followupMail.sub!.contact_point_id],
      );
      const latestSub = await c.query<{ email_enrollment_id: string | null }>(
        `SELECT email_enrollment_id FROM ludy_social.landing_page_submission
         WHERE org_id = $1 AND page_id = $2 AND email_contact_point_id = $3
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [orgA.orgId, pageNoTitle.id, followupMail.sub!.contact_point_id],
      );
      return { activeEnrs: activeEnrs.rows, linkedEnrollmentId: latestSub.rows[0]?.email_enrollment_id };
    });
    expect(afterSecondDoi.activeEnrs).toHaveLength(1);
    expect(afterSecondDoi.linkedEnrollmentId).toBe(afterSecondDoi.activeEnrs[0]!.id);

    // 5. Already-subscribed contact with NO prior enrollment in a manual sequence also requires DOI (keeps 'subscribed'),
    //    unrelated subscription updates (welcome_sent_at) succeed while DOI is pending, and confirming DOI for sequence B
    //    enrolls ONLY sequence B (never sequence A on the same topic).
    const manualSeqBCreated = await rt.execute<EmailSequenceDetail>(
      'email.sequence.create',
      {
        name: 'Chuỗi Manual B',
        topicId: topic.id,
        triggerKind: 'manual',
        stopOnReply: true,
        stopOnUnsubscribe: true,
        steps: [
          { stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Chào B', preheader: 'B1', blocks: [{ type: 'text', text: 'B' }] },
        ],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const manualSeqBSub = await rt.execute<EmailSequenceDetail>(
      'email.sequence.submit',
      { id: manualSeqBCreated.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const manualSeqB = await rt.execute<EmailSequenceDetail>(
      'email.sequence.decide',
      { id: manualSeqBCreated.id, decision: 'approve', expectedContentHash: manualSeqBSub.currentContentHash },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    const slugSeqB = `manual-b-${randomUUID().slice(0, 6)}`;
    const pageSeqB = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      { slug: slugSeqB, title: 'Trang Manual B', headline: 'Ưu đãi B', ctaLabel: 'Đăng ký', emailSequenceId: manualSeqB.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const pubSeqB = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: pageSeqB.id, publish: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    const manualSeqCCreated = await rt.execute<EmailSequenceDetail>(
      'email.sequence.create',
      {
        name: 'Chuỗi Manual C',
        topicId: topic.id,
        triggerKind: 'manual',
        stopOnReply: true,
        stopOnUnsubscribe: true,
        steps: [
          { stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Chào C', preheader: 'C1', blocks: [{ type: 'text', text: 'C' }] },
        ],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const manualSeqCSub = await rt.execute<EmailSequenceDetail>(
      'email.sequence.submit',
      { id: manualSeqCCreated.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const manualSeqC = await rt.execute<EmailSequenceDetail>(
      'email.sequence.decide',
      { id: manualSeqCCreated.id, decision: 'approve', expectedContentHash: manualSeqCSub.currentContentHash },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    const slugSeqC = `manual-c-${randomUUID().slice(0, 6)}`;
    const pageSeqC = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      { slug: slugSeqC, title: 'Trang Manual C', headline: 'Ưu đãi C', ctaLabel: 'Đăng ký', emailSequenceId: manualSeqC.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const pubSeqC = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: pageSeqC.id, publish: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    const unEnrolledEmail = 'subscribed-no-enr@example.com';
    const partyRes = await rt.execute<{ id: string }>(
      'kernel.party.create',
      { name: 'Khách Đã Subscribed', kind: 'person', phone: '0999999999', email: unEnrolledEmail },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const seededCpId = await admin(async (c) => {
      const cp = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.contact_point WHERE org_id = $1 AND kind = 'email' AND value_norm = $2 LIMIT 1`,
        [orgA.orgId, unEnrolledEmail],
      );
      const ev = await c.query<{ id: string }>(
        `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
         VALUES ($1, $2, $3, 'opt_in', 'form', 'origin:web_form', '{"origin":"web_form"}'::jsonb, now()) RETURNING id`,
        [orgA.orgId, cp.rows[0]!.id, topic.id],
      );
      await c.query(
        `INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
         VALUES ($1, $2, $3, 'subscribed', $4, now(), now())`,
        [orgA.orgId, cp.rows[0]!.id, topic.id, ev.rows[0]!.id],
      );
      return cp.rows[0]!.id;
    });

    // Submit form B (pending DOI), then form C (pending DOI).
    for (const [slug, pgRow] of [[slugSeqB, pubSeqB], [slugSeqC, pubSeqC]] as const) {
      const r = await app.request(`/p/${slug}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          pageId: pgRow.id,
          pageUpdatedAt: pgRow.updatedAt,
          name: 'Khách Đã Subscribed',
          phone: '0999999999',
          email: unEnrolledEmail,
          consent: true,
          consentVersion: LANDING_PAGE_CONSENT_VERSION,
          emailMarketingConsent: true,
        }),
      });
      expect(r.status).toBe(202);
      await runConversationIntake({ workerDb, runtime: workerRt, log: () => {} });
    }

    const noPriorCheck = await admin(async (c) => {
      // Unrelated subscription update (welcome_sent_at) must succeed while DOI opt_in events are pending.
      await c.query(
        `UPDATE ludy_email.subscription SET welcome_sent_at = now(), updated_at = now()
         WHERE org_id = $1 AND contact_point_id = $2 AND topic_id = $3`,
        [orgA.orgId, seededCpId, topic.id],
      );
      const sub = await c.query<{ status: string }>(
        `SELECT status FROM ludy_email.subscription WHERE org_id = $1 AND contact_point_id = $2 AND topic_id = $3`,
        [orgA.orgId, seededCpId, topic.id],
      );
      const activeEnrs = await c.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_email.sequence_enrollment
         WHERE org_id = $1 AND contact_point_id = $2 AND sequence_id = ANY($3::uuid[])`,
        [orgA.orgId, seededCpId, [manualSeqB.id, manualSeqC.id]],
      );
      const latestMail = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.mail_message
         WHERE org_id = $1 AND source = 'email.landing_page.doi'
           AND to_hash = ludy_kernel.mail_address_hash($2)
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [orgA.orgId, unEnrolledEmail],
      );
      return { status: sub.rows[0]?.status, activeEnrs: activeEnrs.rows[0]?.c, latestMailId: latestMail.rows[0]!.id };
    });
    expect(noPriorCheck.status).toBe('subscribed');
    expect(noPriorCheck.activeEnrs).toBe('0');

    // Confirm ONLY form C's DOI token -> ONLY manualSeqC enrolls (manualSeqB stays unenrolled).
    const wrapKeyC = generateEphemeralOptInWrapKey();
    const issuedC = await workerRt.execute<{ sealedToken: string }>(
      'email.opt_in_token.issue',
      { contactPointId: seededCpId, topicId: topic.id, messageId: noPriorCheck.latestMailId, wrapKey: wrapKeyC },
      { actor: { type: 'system', component: 'mail.worker' }, orgId: orgA.orgId },
    );
    const rawTokenC = openEphemeralOptInToken(issuedC.sealedToken, wrapKeyC, `email.opt_in_token:${seededCpId}:${topic.id}`);
    expect((await emailSignupConfirmCommit(rt, rawTokenC))?.confirmed).toBe(true);

    const exactEnrollCheck = await admin(async (c) => {
      const r = await c.query<{ sequence_id: string }>(
        `SELECT sequence_id FROM ludy_email.sequence_enrollment
         WHERE org_id = $1 AND contact_point_id = $2 AND sequence_id = ANY($3::uuid[])`,
        [orgA.orgId, seededCpId, [manualSeqB.id, manualSeqC.id]],
      );
      return r.rows.map((x) => x.sequence_id);
    });
    expect(exactEnrollCheck).toEqual([manualSeqC.id]);

    // 6. Confirm-before-link recovery: reconcileOnly: true enrolls an already-subscribed contact whose DOI was confirmed
    //    before social.landing_page.submission_link persisted email_contact_point_id.
    const raceSubId = randomUUID();
    const raceArgs = {
      submissionId: raceSubId,
      sequenceId: manualSeqB.id,
      partyId: partyRes.id,
      email: unEnrolledEmail,
      name: 'Race Lead',
      consentVersion: LANDING_PAGE_CONSENT_VERSION,
      emailConsentTextVersion: null,
      consentedAt: new Date().toISOString(),
      pageSlug: slugSeqB,
      pageTitle: 'Trang Manual B',
    };
    const raceQueued = await workerRt.execute<{ enrolled: boolean; pendingConfirmation: boolean; contactPointId: string | null; enrollmentId: string | null }>(
      'email.sequence.enroll_from_landing_page',
      raceArgs,
      { actor: { type: 'system', component: 'mail.worker' }, orgId: orgA.orgId },
    );
    expect(raceQueued.enrolled).toBe(false);
    expect(raceQueued.pendingConfirmation).toBe(true);
    const raceMailId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.mail_message
         WHERE org_id = $1 AND source = 'email.landing_page.doi'
           AND to_hash = ludy_kernel.mail_address_hash($2)
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [orgA.orgId, unEnrolledEmail],
      );
      return r.rows[0]!.id;
    });
    const wrapKeyRace = generateEphemeralOptInWrapKey();
    const issuedRace = await workerRt.execute<{ sealedToken: string }>(
      'email.opt_in_token.issue',
      { contactPointId: seededCpId, topicId: topic.id, messageId: raceMailId, wrapKey: wrapKeyRace },
      { actor: { type: 'system', component: 'mail.worker' }, orgId: orgA.orgId },
    );
    const rawTokenRace = openEphemeralOptInToken(issuedRace.sealedToken, wrapKeyRace, `email.opt_in_token:${seededCpId}:${topic.id}`);
    expect((await emailSignupConfirmCommit(rt, rawTokenRace))?.confirmed).toBe(true);

    const reconciled = await workerRt.execute<{ enrolled: boolean; pendingConfirmation: boolean; enrollmentId: string | null }>(
      'email.sequence.enroll_from_landing_page',
      { ...raceArgs, reconcileOnly: true },
      { actor: { type: 'system', component: 'mail.worker' }, orgId: orgA.orgId },
    );
    expect(reconciled.enrolled).toBe(true);
    expect(reconciled.pendingConfirmation).toBe(false);
    expect(reconciled.enrollmentId).toBeTruthy();

    // 7. Confirm-dedupe idempotency when consent_event.created_at (clock_timestamp()) > enrollment.enrolled_at (now()):
    //    once that enrollment is completed, retrying enroll_from_landing_page must return already_enrolled without re-enrolling.
    //    ludy_email.consent_event is append-only (UPDATE blocked), so read the real confirm event created by signup_form_confirm
    //    (where created_at = clock_timestamp() > occurred_at = now()) and align enrolled_at = occurred_at.
    const confirmTimes = await admin(async (c) => {
      const ev = await c.query<{ occurred_at: Date; created_at: Date }>(
        `SELECT occurred_at, created_at
           FROM ludy_email.consent_event
          WHERE org_id = $1 AND contact_point_id = $2 AND topic_id = $3
            AND action = 'confirm' AND basis = 'double_opt_in'
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [orgA.orgId, seededCpId, topic.id],
      );
      await c.query(
        `UPDATE ludy_email.sequence_enrollment
            SET status = 'completed',
                completed_at = now(),
                next_send_at = NULL,
                enrolled_at = $2
          WHERE org_id = $1 AND id = $3`,
        [orgA.orgId, ev.rows[0]!.occurred_at, reconciled.enrollmentId],
      );
      return ev.rows[0]!;
    });
    expect(confirmTimes.created_at.getTime()).toBeGreaterThanOrEqual(confirmTimes.occurred_at.getTime());
    const retriedAfterComplete = await workerRt.execute<{
      enrolled: boolean;
      pendingConfirmation: boolean;
      enrollmentId: string | null;
      skippedReason: string | null;
    }>(
      'email.sequence.enroll_from_landing_page',
      raceArgs,
      { actor: { type: 'system', component: 'mail.worker' }, orgId: orgA.orgId },
    );
    expect(retriedAfterComplete).toMatchObject({
      enrolled: true,
      pendingConfirmation: false,
      enrollmentId: reconciled.enrollmentId,
      skippedReason: 'already_enrolled',
    });
    const activeCountAfterRetry = await admin(async (c) => {
      const r = await c.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_email.sequence_enrollment
          WHERE org_id = $1 AND sequence_id = $2 AND contact_point_id = $3 AND status = 'active'`,
        [orgA.orgId, manualSeqB.id, seededCpId],
      );
      return r.rows[0]?.c;
    });
    expect(activeCountAfterRetry).toBe('0');
  });
});
