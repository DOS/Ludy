// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end PostgreSQL & guard tests for automatic Email UTM parameter tagging (#8945):
// - Campaign & sequence UTM persistence, defaults, and DB CHECK constraints (<= 120 chars, safe charset)
// - campaign_guard & sequence_guard freeze UTM fields after draft/approval (preserving owner/admin guards)
// - Content-hash invalidation when editing UTM fields on approved campaigns or active sequences
// - Rendered campaign links WITH and WITHOUT opt-in click tracking (UTM applied before /-/c/ wrap,
//   existing query params, #hash, and explicit utm_* preserved; /-/u/ unsubscribe and <img> untouched)
// - Rendered drip sequence links with step-N utm_content defaults and utmEnabled=false opt-out.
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
  EmailContact,
  EmailSequenceDetail,
  EmailTopic,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import {
  EMAIL_DKIM_PROVIDER,
  configureEmail,
  emailCommands,
  emailQueries,
  newDomainMaterial,
} from '@ludy/mod-email';
import { emailCampaignMailTemplate } from '../src/email-campaign-mail.ts';
import { sweepEmailCampaigns } from '../src/email-campaigns.ts';
import { resolveCampaignClickRedirect } from '../src/email-click.ts';
import { emailSequenceMailTemplate } from '../src/email-sequence-mail.ts';
import { parseUnsubscribeKeyRing, signCampaignClickToken } from '../src/email-unsubscribe-tokens.ts';
import { contextToken } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Email automatic UTM parameter tagging (#8945)', () => {
  const dbName = `ludy_test_email_utm_8945_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appPool!: pg.Pool;
  let db!: Db;
  let workerDb!: Db;
  let rt!: Runtime;
  let worker!: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const keyRing = parseUnsubscribeKeyRing({
    PUBLIC_URL: 'https://ludy.test',
    EMAIL_UNSUBSCRIBE_KEY: randomBytes(32).toString('base64'),
    EMAIL_UNSUBSCRIBE_KEY_FILE: undefined,
    EMAIL_UNSUBSCRIBE_KEY_PREVIOUS: undefined,
  });

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  const makeMailRenderInput = (params: {
    orgId: string;
    sourceId: string;
    subject: string;
    payload: Record<string, unknown>;
    unsubscribeUrl: string;
    campaignClickUrl?: (input: { campaignId: string; linkId: string; urlHash: string }) => string | null;
  }) => ({
    orgId: params.orgId,
    messageId: randomUUID(),
    sourceId: params.sourceId,
    subject: params.subject,
    payload: params.payload,
    brand: 'Ludy',
    publicUrl: 'https://ludy.test',
    apiPublicUrl: 'https://api.ludy.test',
    inboundAddress: null,
    conversationAddress: null,
    unsubscribeUrl: params.unsubscribeUrl,
    ...(params.campaignClickUrl ? { campaignClickUrl: params.campaignClickUrl } : {}),
    execute: <T>(cmd: string, input: unknown) =>
      worker.execute<T>(cmd, input, { actor: { type: 'system', component: 'mail' }, orgId: params.orgId }),
    query: <T>(name: string, input: unknown) =>
      worker.query<T>(name, input, { actor: { type: 'system', component: 'mail' }, orgId: params.orgId }),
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

  async function makeOrg(suffix: string) {
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `owner-utm-${suffix}@test.example`,
      name: 'Chủ Doanh Nghiệp',
    });
    const member = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `member-utm-${suffix}@test.example`,
      name: 'Nhân viên Marketing',
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty UTM ${suffix}`);
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, member]),
    );

    const exec = <T>(command: string, input: unknown, uid = owner) =>
      rt.execute<T>(command, input, { actor: asUser(uid), orgId });
    const query = <T>(name: string, input: unknown = {}, uid = owner) =>
      rt.query<T>(name, input, { actor: asUser(uid), orgId });

    const domainName = `utm-${suffix}.example.vn`;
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
    await worker.execute(
      'email.sender_domain.record_check',
      { id: domain.id, txtOk: true, spfOk: true, dkimOk: true, dmarcPresent: true, unavailable: false },
      { actor: { type: 'system', component: 'email.domain' }, orgId },
    );

    const topic = await exec<EmailTopic>('email.topic.create', {
      name: `Khuyến mãi ${suffix}`,
      preferenceText: 'Nhận thông tin ưu đãi',
      isDefault: true,
    });
    const contact = await exec<EmailContact>('email.contact.create', {
      email: `buyer-${suffix}@example.test`,
      name: 'Khách hàng A',
      topicIds: [topic.id],
      consentBasis: 'in_person',
    });
    const audience = await exec<EmailAudience>('email.audience.create', {
      kind: 'list',
      name: `Danh sách ${suffix}`,
    });
    await exec('email.audience.members.add', {
      audienceId: audience.id,
      contactPointIds: [contact.id],
    });

    return { orgId, owner, member, topic, contact, audience, exec, query };
  }

  beforeAll(async () => {
    configureEmail({ deploymentFrom: 'Ludy <noreply@ludy.test>' });
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const roleUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };
    appPool = createPool({ connectionString: roleUrl('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: roleUrl('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const reg = {
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(reg);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(reg);
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces campaign UTM CHECK constraints, freezes UTM after draft, invalidates hash on UTM edit, and tags links with & without click tracking', async () => {
    const org = await makeOrg('camp');

    // 1. Create campaign with default UTM enabled and verify DB CHECK rejects bad characters.
    const camp = await org.exec<EmailCampaign>('email.campaign.create', {
      name: 'Khuyến mãi Tết Đinh Mùi 2027',
      topicId: org.topic.id,
      audienceId: org.audience.id,
      locale: 'vi',
      fromLocalPart: 'news',
      subject: 'Ưu đãi Tết 2027',
      preheader: 'Xem ngay',
      blocks: [
        { type: 'heading', level: 2, text: 'Chào {{recipient_name}}' },
        { type: 'image', url: 'https://cdn.example.vn/hero.png', alt: 'Banner' },
        { type: 'button', label: 'Đặt hàng', url: 'https://shop.example.vn/tet?plan=sme#order' },
        {
          type: 'promo',
          title: 'Gói đối tác',
          body: 'Ưu đãi riêng',
          buttonLabel: 'Chi tiết',
          buttonUrl: 'https://shop.example.vn/partner?utm_source=manual_partner',
        },
      ],
    });
    expect(camp.utmEnabled).toBe(true);
    expect(camp.utmSource).toBeNull();
    expect(camp.utmCampaign).toBeNull();

    // DB CHECK refuses unsafe characters / >120 chars directly on ludy_email.campaign.
    await expect(
      admin((c) =>
        c.query(`UPDATE ludy_email.campaign SET utm_source = 'bad source&x=1' WHERE org_id = $1 AND id = $2`, [
          org.orgId,
          camp.id,
        ]),
      ),
    ).rejects.toThrow(/campaign_utm_source_ck/);

    // Submit & approve revision 1.
    await org.exec('email.campaign.submit', { id: camp.id });
    await org.exec('email.campaign.decide', { id: camp.id, decision: 'approved' });

    // b_campaign_guard freezes UTM columns once approved (direct SQL update without returning to draft).
    const cGuard = await appPool.connect();
    try {
      await cGuard.query('BEGIN');
      await cGuard.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        org.orgId,
        contextToken(org.owner, org.orgId),
      ]);
      await expect(
        cGuard.query(`UPDATE ludy_email.campaign SET utm_campaign = 'tampered' WHERE org_id = $1 AND id = $2`, [
          org.orgId,
          camp.id,
        ]),
      ).rejects.toThrow(/CAMPAIGN_CONTENT_FROZEN/);
      await cGuard.query('ROLLBACK');
    } finally {
      cGuard.release();
    }

    // Editing UTM via command resets status back to draft, bumps revision, and changes contentHash.
    const edited = await org.exec<EmailCampaign>('email.campaign.update', {
      id: camp.id,
      name: camp.name,
      topicId: org.topic.id,
      audienceId: org.audience.id,
      locale: 'vi',
      fromLocalPart: 'news',
      subject: 'Ưu đãi Tết 2027',
      preheader: 'Xem ngay',
      blocks: camp.blocks,
      utmEnabled: true,
      utmSource: 'ludy_newsletter',
      utmMedium: 'email',
      utmCampaign: 'tet_2027_vip',
      utmContent: 'primary_cta',
    });
    expect(edited.status).toBe('draft');
    expect(edited.revision).toBe(camp.revision + 1);
    expect(edited.contentHash).not.toBe(camp.contentHash);

    // Re-approve and render WITHOUT click tracking first via emailCampaignMailTemplate.
    await org.exec('email.campaign.submit', { id: edited.id });
    await org.exec('email.campaign.decide', { id: edited.id, decision: 'approved' });

    const renderedNoClick = await emailCampaignMailTemplate.render(
      makeMailRenderInput({
        orgId: org.orgId,
        sourceId: edited.id,
        subject: edited.subject,
        payload: {
          contactPointId: org.contact.id,
          topicId: org.topic.id,
          campaignRevision: edited.revision,
          clickTrackingEnabled: false,
        },
        unsubscribeUrl: 'https://api.ludy.test/-/u/unsub-123',
      }),
    );
    expect(renderedNoClick).not.toBeNull();
    const expectedOrderUrl =
      'https://shop.example.vn/tet?plan=sme&utm_source=ludy_newsletter&utm_medium=email&utm_campaign=tet_2027_vip&utm_content=primary_cta#order';
    const expectedPartnerUrl =
      'https://shop.example.vn/partner?utm_source=manual_partner&utm_medium=email&utm_campaign=tet_2027_vip&utm_content=primary_cta';
    expect(renderedNoClick!.text).toContain(expectedOrderUrl);
    expect(renderedNoClick!.text).toContain(expectedPartnerUrl);
    expect(renderedNoClick!.html).toContain('src="https://cdn.example.vn/hero.png"');
    expect(renderedNoClick!.html).toContain('href="https://api.ludy.test/-/u/unsub-123"');
    expect(renderedNoClick!.html).not.toContain('unsub-123?utm_');

    // Now enable opt-in click tracking, schedule & sweep -> campaign_link stores UTM-tagged URL BEFORE /-/c/ wrap!
    await org.exec('email.marketing_setting.update', { clickTrackingEnabled: true });
    await org.exec('email.campaign.schedule', { id: edited.id });
    expect(await sweepEmailCampaigns(workerDb, worker)).toBe(1);

    const links = await admin((c) =>
      c.query<{ id: string; url_sha256: string; target_url: string }>(
        `SELECT id, url_sha256, target_url FROM ludy_email.campaign_link WHERE org_id = $1 AND campaign_id = $2 ORDER BY target_url ASC`,
        [org.orgId, edited.id],
      ),
    );
    expect(links.rows.map((r) => r.target_url)).toEqual([expectedPartnerUrl, expectedOrderUrl]);

    const renderedClick = await emailCampaignMailTemplate.render(
      makeMailRenderInput({
        orgId: org.orgId,
        sourceId: edited.id,
        subject: edited.subject,
        payload: {
          contactPointId: org.contact.id,
          topicId: org.topic.id,
          campaignRevision: edited.revision,
          clickTrackingEnabled: true,
        },
        unsubscribeUrl: 'https://api.ludy.test/-/u/unsub-123',
        campaignClickUrl: ({ campaignId, linkId, urlHash }) => {
          const tok = signCampaignClickToken({ orgId: org.orgId, campaignId, linkId, urlHash }, keyRing);
          return tok ? `https://api.ludy.test/-/c/${tok}` : null;
        },
      }),
    );
    expect(renderedClick).not.toBeNull();
    expect(renderedClick!.html).toContain('https://api.ludy.test/-/c/');
    expect(renderedClick!.html).not.toContain('shop.example.vn/tet');
    expect(renderedClick!.html).toContain('href="https://api.ludy.test/-/u/unsub-123"');

    // Resolving the click token redirects to the UTM-tagged target URL!
    const tokenMatch = /href="https:\/\/api\.ludy\.test\/-\/c\/([A-Za-z0-9_-]+)"/.exec(renderedClick!.html);
    expect(tokenMatch).not.toBeNull();
    const resolved = await resolveCampaignClickRedirect(rt, tokenMatch![1]!, keyRing, Date.now(), 'Mozilla/5.0');
    expect([expectedOrderUrl, expectedPartnerUrl]).toContain(resolved?.targetUrl);

    // Campaign with utmEnabled = false leaves links untagged.
    const noUtmCamp = await org.exec<EmailCampaign>('email.campaign.create', {
      name: 'No UTM Campaign',
      topicId: org.topic.id,
      audienceId: org.audience.id,
      locale: 'vi',
      fromLocalPart: 'news',
      subject: 'Không gắn UTM',
      preheader: '',
      blocks: [{ type: 'button', label: 'Xem', url: 'https://shop.example.vn/raw?k=1' }],
      utmEnabled: false,
    });
    const noUtmRendered = await emailCampaignMailTemplate.render(
      makeMailRenderInput({
        orgId: org.orgId,
        sourceId: noUtmCamp.id,
        subject: noUtmCamp.subject,
        payload: {
          contactPointId: org.contact.id,
          topicId: org.topic.id,
          campaignRevision: noUtmCamp.revision,
          clickTrackingEnabled: false,
        },
        unsubscribeUrl: 'https://api.ludy.test/-/u/unsub-raw',
      }),
    );
    expect(noUtmRendered!.text).toContain('Xem: https://shop.example.vn/raw?k=1');
    expect(noUtmRendered!.html).not.toContain('utm_source=');
  });

  it('enforces sequence UTM guard freeze, invalidates approval on UTM edit, and tags step-N drip renders', async () => {
    const org = await makeOrg('seq');

    const seq = await org.exec<EmailSequenceDetail>('email.sequence.create', {
      name: 'Chào mừng khách hàng SME',
      topicId: org.topic.id,
      triggerKind: 'topic_subscribed',
      stopOnReply: true,
      stopOnUnsubscribe: true,
      steps: [
        {
          stepOrder: 1,
          delayHours: 0,
          locale: 'vi',
          subject: 'Chào mừng bạn',
          preheader: 'Bước 1',
          blocks: [
            { type: 'text', text: 'Xin chào {{recipient_name}}' },
            { type: 'button', label: 'Bắt đầu', url: 'https://shop.example.vn/start?src=app#welcome' },
          ],
        },
        {
          stepOrder: 2,
          delayHours: 72,
          locale: 'vi',
          subject: 'Hướng dẫn sử dụng',
          preheader: 'Bước 2',
          blocks: [
            { type: 'text', text: 'Mẹo dùng hiệu quả' },
            { type: 'button', label: 'Đọc hướng dẫn', url: 'https://shop.example.vn/guide' },
          ],
        },
      ],
    });
    expect(seq.utmEnabled).toBe(true);

    // DB CHECK refuses unsafe characters on ludy_email.sequence.
    await expect(
      admin((c) =>
        c.query(`UPDATE ludy_email.sequence SET utm_campaign = 'bad slug!' WHERE org_id = $1 AND id = $2`, [
          org.orgId,
          seq.id,
        ]),
      ),
    ).rejects.toThrow(/sequence_utm_campaign_ck/);

    // Submit & approve sequence.
    const submitted = await org.exec<EmailSequenceDetail>('email.sequence.submit', { id: seq.id });

    // b_sequence_guard freezes UTM columns once sequence leaves draft (pending_approval).
    const runAsUser = async (userId: string, fn: (c: pg.PoolClient) => Promise<void>) => {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
          org.orgId,
          contextToken(userId, org.orgId),
        ]);
        await fn(c);
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        c.release();
      }
    };

    await expect(
      runAsUser(org.owner, async (c) => {
        await c.query(`UPDATE ludy_email.sequence SET utm_campaign = 'tampered-pending' WHERE org_id = $1 AND id = $2`, [
          org.orgId,
          seq.id,
        ]);
      }),
    ).rejects.toThrow(/SEQUENCE_UTM_REQUIRES_DRAFT/);

    const approved = await org.exec<EmailSequenceDetail>('email.sequence.decide', {
      id: seq.id,
      decision: 'approve',
      expectedContentHash: submitted.currentContentHash,
    });
    expect(approved.status).toBe('active');

    // b_sequence_guard refuses direct UTM mutation on active sequence for owner (SEQUENCE_UTM_REQUIRES_DRAFT)
    // and preserves admin-only gate for member (SEQUENCE_APPROVAL_ADMIN_ONLY).
    await expect(
      runAsUser(org.owner, async (c) => {
        await c.query(`UPDATE ludy_email.sequence SET utm_campaign = 'tampered-active' WHERE org_id = $1 AND id = $2`, [
          org.orgId,
          seq.id,
        ]);
      }),
    ).rejects.toThrow(/SEQUENCE_UTM_REQUIRES_DRAFT/);

    await expect(
      runAsUser(org.owner, async (c) => {
        await c.query(`UPDATE ludy_email.sequence SET name = 'Tampered Active Rename' WHERE org_id = $1 AND id = $2`, [
          org.orgId,
          seq.id,
        ]);
      }),
    ).rejects.toThrow(/SEQUENCE_UTM_REQUIRES_DRAFT/);

    await expect(
      runAsUser(org.member, async (c) => {
        await c.query(`UPDATE ludy_email.sequence SET utm_campaign = 'member-tamper' WHERE org_id = $1 AND id = $2`, [
          org.orgId,
          seq.id,
        ]);
      }),
    ).rejects.toThrow(/SEQUENCE_APPROVAL_ADMIN_ONLY/);

    // Render step 1 & step 2 -> default utm_campaign folded from Vietnamese name, utm_content = step-1 / step-2!
    const step1 = approved.steps[0]!;
    const step2 = approved.steps[1]!;
    const rendered1 = await emailSequenceMailTemplate.render(
      makeMailRenderInput({
        orgId: org.orgId,
        sourceId: approved.id,
        subject: step1.subject,
        payload: {
          sequenceId: approved.id,
          stepId: step1.id,
          contactPointId: org.contact.id,
          topicId: org.topic.id,
        },
        unsubscribeUrl: 'https://api.ludy.test/-/u/seq-unsub',
      }),
    );
    expect(rendered1).not.toBeNull();
    expect(rendered1!.text).toContain(
      'https://shop.example.vn/start?src=app&utm_source=ludy_email&utm_medium=email&utm_campaign=chao-mung-khach-hang-sme&utm_content=step-1#welcome',
    );
    expect(rendered1!.html).toContain('href="https://api.ludy.test/-/u/seq-unsub"');
    expect(rendered1!.html).not.toContain('seq-unsub?utm_');

    const rendered2 = await emailSequenceMailTemplate.render(
      makeMailRenderInput({
        orgId: org.orgId,
        sourceId: approved.id,
        subject: step2.subject,
        payload: {
          sequenceId: approved.id,
          stepId: step2.id,
          contactPointId: org.contact.id,
          topicId: org.topic.id,
        },
        unsubscribeUrl: 'https://api.ludy.test/-/u/seq-unsub',
      }),
    );
    expect(rendered2!.text).toContain(
      'https://shop.example.vn/guide?utm_source=ludy_email&utm_medium=email&utm_campaign=chao-mung-khach-hang-sme&utm_content=step-2',
    );

    // Renaming an active sequence whose utm_campaign is auto-derived changes currentContentHash and rejects stale approval hashes.
    const renamed = await org.exec<EmailSequenceDetail>('email.sequence.update', {
      id: seq.id,
      name: 'Chuỗi khuyến mãi mùa hè',
    });
    expect(renamed.status).toBe('draft');
    expect(renamed.approvedContentHash).toBeNull();
    expect(renamed.currentContentHash).not.toBe(approved.currentContentHash);

    await org.exec<EmailSequenceDetail>('email.sequence.submit', { id: seq.id });
    await expect(
      org.exec('email.sequence.decide', {
        id: seq.id,
        decision: 'approve',
        expectedContentHash: approved.currentContentHash,
      }),
    ).rejects.toThrow();

    // Owner disabling UTM resets to draft with a new content hash and removes UTM params on render.
    const updated = await org.exec<EmailSequenceDetail>('email.sequence.update', {
      id: seq.id,
      utmEnabled: false,
    });
    expect(updated.status).toBe('draft');
    expect(updated.approvedContentHash).toBeNull();
    expect(updated.currentContentHash).not.toBe(renamed.currentContentHash);

    // Re-approve with utmEnabled=false and verify links have no UTM appended.
    const sub2 = await org.exec<EmailSequenceDetail>('email.sequence.submit', { id: seq.id });
    const app2 = await org.exec<EmailSequenceDetail>('email.sequence.decide', {
      id: seq.id,
      decision: 'approve',
      expectedContentHash: sub2.currentContentHash,
    });
    const renderedOff = await emailSequenceMailTemplate.render(
      makeMailRenderInput({
        orgId: org.orgId,
        sourceId: app2.id,
        subject: app2.steps[0]!.subject,
        payload: {
          sequenceId: app2.id,
          stepId: app2.steps[0]!.id,
          contactPointId: org.contact.id,
          topicId: org.topic.id,
        },
        unsubscribeUrl: 'https://api.ludy.test/-/u/seq-unsub',
      }),
    );
    expect(renderedOff!.text).toContain('Bắt đầu: https://shop.example.vn/start?src=app#welcome');
    expect(renderedOff!.html).not.toContain('utm_source=');
  });
});
