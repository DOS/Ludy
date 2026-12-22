// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for #11818:
// 1. Per-link click analytics breakdown (email.campaign.link_analytics & email.campaign.analytics clickShare),
//    ranked aggregation across revisions with zero recipient PII and cross-tenant isolation.
// 2. Org Suppression List Manager (email.suppression.list pagination/filters/hash lookup/PDPL erasure masking,
//    email.suppression.add delegating to kernel.mail.suppression.add, and email.suppression.remove safe R2 lift
//    allowing ONLY manual suppressions while strictly refusing complaint, hard_bounce, erasure, unsubscribe_all, provider).
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  EmailAudience,
  EmailCampaign,
  EmailCampaignAnalytics,
  EmailCampaignLinkBreakdown,
  EmailSuppressionAddResult,
  EmailSuppressionListResult,
  EmailSuppressionRemoveResult,
  EmailTopic,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { configureEmail, emailCommands, emailQueries } from '@ludy/mod-email';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SUITE = ADMIN ? describe : describe.skip;

async function expectDomainError(promise: Promise<unknown>, expectedCode: string, expectedStatus: number): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected DomainError ${expectedCode} (${expectedStatus}) but call succeeded`);
  } catch (err: unknown) {
    expect(err).toBeInstanceOf(DomainError);
    const de = err as DomainError;
    expect(de.code).toBe(expectedCode);
    expect(de.status).toBe(expectedStatus);
  }
}

SUITE('email per-link click breakdown and org suppression manager on PostgreSQL (#11818)', () => {
  const dbName = `ludy_test_11818_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let api: Runtime;

  let orgAId = '';
  let orgBId = '';
  let ownerAId = '';
  let adminAId = '';
  let memberAId = '';
  let ownerBId = '';
  let mcpGrantAId = '';

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMcpGrant = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: {
      grantId: mcpGrantAId,
      clientId: `client-${mcpGrantAId}`,
      clientName: 'Test MCP',
      scopes: ['ludy.read', 'ludy.engage.write'],
      kind: 'company',
    },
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

    const registered = {
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
    };
    api = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register(registered);

    configureEmail({
      spfInclude: 'amazonses.com',
      deploymentFrom: 'Ludy <noreply@ludy.test>',
      mailProvider: 'ses',
      complaintsSupported: true,
    });

    const db = createDb(pool);
    ownerAId = await upsertIdentity(db, {
      issuer: 'test',
      subject: `owner-a-${randomUUID().slice(0, 8)}`,
      email: `owner-a-${randomUUID().slice(0, 8)}@example.com`,
      name: 'Owner A',
    });
    adminAId = await upsertIdentity(db, {
      issuer: 'test',
      subject: `admin-a-${randomUUID().slice(0, 8)}`,
      email: `admin-a-${randomUUID().slice(0, 8)}@example.com`,
      name: 'Admin A',
    });
    memberAId = await upsertIdentity(db, {
      issuer: 'test',
      subject: `member-a-${randomUUID().slice(0, 8)}`,
      email: `member-a-${randomUUID().slice(0, 8)}@example.com`,
      name: 'Member A',
    });
    ownerBId = await upsertIdentity(db, {
      issuer: 'test',
      subject: `owner-b-${randomUUID().slice(0, 8)}`,
      email: `owner-b-${randomUUID().slice(0, 8)}@example.com`,
      name: 'Owner B',
    });

    const orgA = await createOrg(api, asUser(ownerAId), 'Org Analytics A', randomUUID());
    orgAId = orgA.orgId;
    await admin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`, [orgAId, adminAId]);
    await admin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgAId, memberAId]);

    const orgB = await createOrg(api, asUser(ownerBId), 'Org Analytics B', randomUUID());
    orgBId = orgB.orgId;

    mcpGrantAId = randomUUID();
    await admin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test MCP', 'mcp.example.org', ARRAY['ludy.read', 'ludy.engage.write']::text[], $5, now(), now() + interval '30 days', $3, 'company', NULL)`,
      [orgAId, mcpGrantAId, ownerAId, `client-${mcpGrantAId}`, `oauth-${mcpGrantAId}`],
    );
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('returns ranked per-URL click breakdown with clickShare and zero recipient PII, isolated per org', async () => {
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Link Breakdown Topic', preferenceText: 'Updates', isDefault: true },
      { actor: asUser(ownerAId), orgId: orgAId },
    );
    const audience = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Link Breakdown List' },
      { actor: asUser(ownerAId), orgId: orgAId },
    );
    const campaign = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Promo Links Q4',
        topicId: topic.id,
        audienceId: audience.id,
        locale: 'vi',
        subject: 'Ưu đãi tháng 12',
        blocks: [
          { type: 'text', text: 'Xin chào' },
          { type: 'button', label: 'Bảng giá', url: 'https://ludy.vn/pricing' },
        ],
      },
      { actor: asUser(ownerAId), orgId: orgAId },
    );

    // Before click tracking is enabled, query returns clickTrackingEnabled: false and empty links.
    const before = await api.query<EmailCampaignLinkBreakdown>(
      'email.campaign.link_analytics',
      { id: campaign.id },
      { actor: asUser(memberAId), orgId: orgAId },
    );
    expect(before).toEqual({
      campaignId: campaign.id,
      clickTrackingEnabled: false,
      totalClicks: 0,
      links: [],
    });

    await api.execute(
      'email.marketing_setting.update',
      { clickTrackingEnabled: true },
      { actor: asUser(ownerAId), orgId: orgAId },
    );

    // Seed zero-PII campaign_link rows across revisions/variants as superuser (simulating resolved clicks).
    const urlTop = 'https://ludy.vn/pricing';
    const urlSecond = 'https://ludy.vn/docs/guide';
    const urlZero = 'https://ludy.vn/about';
    const sha = (u: string) => createHash('sha256').update(u, 'utf8').digest('hex');

    await admin(
      `INSERT INTO ludy_email.campaign_link (org_id, campaign_id, revision, url_sha256, target_url, click_count, last_clicked_at, ab_variant)
       VALUES
         ($1, $2, 1, $3, $4, 4, '2026-12-20T08:00:00.000Z', 'A'),
         ($1, $2, 2, $3, $4, 11, '2026-12-20T12:30:00.000Z', 'B'),
         ($1, $2, 1, $5, $6, 5, '2026-12-20T10:15:00.000Z', 'A'),
         ($1, $2, 1, $7, $8, 0, NULL, 'A')`,
      [orgAId, campaign.id, sha(urlTop), urlTop, sha(urlSecond), urlSecond, sha(urlZero), urlZero],
    );

    const breakdown = await api.query<EmailCampaignLinkBreakdown>(
      'email.campaign.link_analytics',
      { id: campaign.id },
      { actor: asUser(ownerAId), orgId: orgAId },
    );
    expect(breakdown.campaignId).toBe(campaign.id);
    expect(breakdown.clickTrackingEnabled).toBe(true);
    expect(breakdown.totalClicks).toBe(20);
    expect(breakdown.links).toEqual([
      {
        rank: 1,
        url: urlTop,
        totalClicks: 15,
        uniqueClicks: null,
        clickShare: 0.75,
        lastClickedAt: '2026-12-20T12:30:00.000Z',
      },
      {
        rank: 2,
        url: urlSecond,
        totalClicks: 5,
        uniqueClicks: null,
        clickShare: 0.25,
        lastClickedAt: '2026-12-20T10:15:00.000Z',
      },
      {
        rank: 3,
        url: urlZero,
        totalClicks: 0,
        uniqueClicks: null,
        clickShare: 0,
        lastClickedAt: null,
      },
    ]);

    // Existing email.campaign.analytics also computes clickShare per row without exposing PII.
    const analytics = await api.query<EmailCampaignAnalytics>(
      'email.campaign.analytics',
      { id: campaign.id },
      { actor: asUser(ownerAId), orgId: orgAId },
    );
    expect(analytics.totalClicks).toBe(20);
    const rev2Top = analytics.links.find((l) => l.targetUrl === urlTop && l.revision === 2);
    expect(rev2Top?.clickCount).toBe(11);
    expect(rev2Top?.clickShare).toBe(0.55);

    // Cross-tenant isolation: Org B cannot read Org A's campaign link breakdown.
    await expectDomainError(
      api.query('email.campaign.link_analytics', { id: campaign.id }, { actor: asUser(ownerBId), orgId: orgBId }),
      'CAMPAIGN_NOT_FOUND',
      404,
    );
  });

  it('lists, adds, filters, and safely lifts ONLY manual suppressions while strictly refusing complaint, hard_bounce, erasure, and unsubscribe_all', async () => {
    // 1. RBAC: member and MCP cannot list, add, or remove org suppressions.
    await expectDomainError(
      api.query('email.suppression.list', {}, { actor: asUser(memberAId), orgId: orgAId }),
      'FORBIDDEN',
      403,
    );
    await expectDomainError(
      api.execute('email.suppression.add', { email: 'blocked@example.test', scope: 'marketing' }, { actor: asUser(memberAId), orgId: orgAId }),
      'FORBIDDEN',
      403,
    );
    await expectDomainError(
      api.query('email.suppression.list', {}, { actor: asMcpGrant(ownerAId), orgId: orgAId }),
      'FORBIDDEN',
      403,
    );

    // 2. Invalid email rejected with 422.
    await expectDomainError(
      api.execute('email.suppression.add', { email: 'not-an-email', scope: 'marketing' }, { actor: asUser(ownerAId), orgId: orgAId }),
      'INVALID_EMAIL',
      422,
    );

    // 3. Manual suppression add via email.suppression.add delegates to kernel.mail.suppression.add.
    const added1 = await api.execute<EmailSuppressionAddResult>(
      'email.suppression.add',
      { email: 'Manual.User@Example.Test', scope: 'marketing' },
      { actor: asUser(adminAId), orgId: orgAId },
    );
    expect(added1).toEqual({ added: true, scope: 'marketing' });

    // Re-adding same normalized email + scope is idempotent (added: false).
    const addedDup = await api.execute<EmailSuppressionAddResult>(
      'email.suppression.add',
      { email: 'manual.user@example.test', scope: 'marketing' },
      { actor: asUser(ownerAId), orgId: orgAId },
    );
    expect(addedDup).toEqual({ added: false, scope: 'marketing' });

    // 4. Seed complaint (with source_message_id for masked preview), hard_bounce, erasure (must stay null maskedEmail), and unsubscribe_all.
    const complaintMsgRows = await admin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (
         org_id, stream, source, template_key, to_address, to_hash, subject, payload, message_id_header, status
       )
       VALUES ($1, 'marketing', 'email.campaign', 'email.campaign', 'complainer@example.test', ludy_kernel.mail_address_hash('complainer@example.test'), 'Test', '{}'::jsonb, $2, 'queued')
       RETURNING id`,
      [orgAId, `<${randomUUID()}@example.test>`],
    );
    const complaintMsgId = complaintMsgRows[0]!.id;

    const erasureMsgRows = await admin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (
         org_id, stream, source, template_key, to_address, to_hash, subject, payload, message_id_header, status
       )
       VALUES ($1, 'marketing', 'email.campaign', 'email.campaign', 'erased-person@example.test', ludy_kernel.mail_address_hash('erased-person@example.test'), 'Test', '{}'::jsonb, $2, 'queued')
       RETURNING id`,
      [orgAId, `<${randomUUID()}@example.test>`],
    );
    const erasureMsgId = erasureMsgRows[0]!.id;

    const seeded = await admin<{ id: string; reason: string }>(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason, source_message_id)
       VALUES
         ($1, ludy_kernel.mail_address_hash('complainer@example.test'), 'marketing', 'complaint', $2),
         ($1, ludy_kernel.mail_address_hash('hardbounce@example.test'), 'all', 'hard_bounce', NULL),
         ($1, ludy_kernel.mail_address_hash('erased-person@example.test'), 'marketing', 'erasure', $3),
         ($1, ludy_kernel.mail_address_hash('unsub@example.test'), 'marketing', 'unsubscribe_all', NULL),
         ($1, ludy_kernel.mail_address_hash('providerblock@example.test'), 'all', 'provider', NULL)
       RETURNING id, reason`,
      [orgAId, complaintMsgId, erasureMsgId],
    );
    const idByReason = new Map(seeded.map((r) => [r.reason, r.id]));

    // 5. Paginated list & filters.
    const page1 = await api.query<EmailSuppressionListResult>(
      'email.suppression.list',
      { limit: 3, offset: 0 },
      { actor: asUser(ownerAId), orgId: orgAId },
    );
    expect(page1.total).toBe(6);
    expect(page1.suppressions).toHaveLength(3);
    expect(page1.limit).toBe(3);
    expect(page1.offset).toBe(0);

    const allRows = await api.query<EmailSuppressionListResult>(
      'email.suppression.list',
      { limit: 25, offset: 0 },
      { actor: asUser(adminAId), orgId: orgAId },
    );
    expect(allRows.total).toBe(6);
    expect(allRows.suppressions).toHaveLength(6);

    const manualItem = allRows.suppressions.find((s) => s.reason === 'manual')!;
    const complaintItem = allRows.suppressions.find((s) => s.reason === 'complaint')!;
    const hardBounceItem = allRows.suppressions.find((s) => s.reason === 'hard_bounce')!;
    const erasureItem = allRows.suppressions.find((s) => s.reason === 'erasure')!;

    expect(manualItem.canLift).toBe(true);
    expect(manualItem.toHashPrefix).toMatch(/^[0-9a-f]{12}$/);
    expect(complaintItem.canLift).toBe(false);
    expect(complaintItem.maskedEmail).toBe('c***r@example.test');
    expect(hardBounceItem.canLift).toBe(false);
    // PDPL erasure MUST NEVER expose maskedEmail even if source_message_id existed.
    expect(erasureItem.canLift).toBe(false);
    expect(erasureItem.maskedEmail).toBeNull();

    // Exact-email hash lookup finds the manual suppression without storing plaintext email.
    const lookup = await api.query<EmailSuppressionListResult>(
      'email.suppression.list',
      { email: 'MANUAL.USER@EXAMPLE.TEST' },
      { actor: asUser(ownerAId), orgId: orgAId },
    );
    expect(lookup.total).toBe(1);
    expect(lookup.suppressions[0]!.id).toBe(manualItem.id);

    // Filter by scope = 'all' returns only hard_bounce + provider.
    const scopeAll = await api.query<EmailSuppressionListResult>(
      'email.suppression.list',
      { scope: 'all' },
      { actor: asUser(ownerAId), orgId: orgAId },
    );
    expect(scopeAll.total).toBe(2);
    expect(scopeAll.suppressions.every((s) => s.scope === 'all')).toBe(true);

    // Cross-tenant isolation: Org B sees 0 of Org A's suppressions and gets 404 trying to lift Org A's row.
    const orgBList = await api.query<EmailSuppressionListResult>(
      'email.suppression.list',
      {},
      { actor: asUser(ownerBId), orgId: orgBId },
    );
    expect(orgBList.total).toBe(0);
    await expectDomainError(
      api.execute(
        'email.suppression.remove',
        { id: manualItem.id, reason: 'Cross tenant attempt' },
        { actor: asUser(ownerBId), orgId: orgBId },
      ),
      'SUPPRESSION_NOT_FOUND',
      404,
    );

    // 6. Strict refusal on complaint, hard_bounce, erasure, unsubscribe_all, provider.
    await expectDomainError(
      api.execute(
        'email.suppression.remove',
        { id: idByReason.get('complaint')!, reason: 'Trying to lift complaint' },
        { actor: asUser(ownerAId), orgId: orgAId },
      ),
      'MAIL_COMPLAINT_LIFT',
      409,
    );
    await expectDomainError(
      api.execute(
        'email.suppression.remove',
        { id: idByReason.get('hard_bounce')!, reason: 'Trying to lift hard bounce' },
        { actor: asUser(ownerAId), orgId: orgAId },
      ),
      'MAIL_HARD_BOUNCE_LIFT',
      409,
    );
    await expectDomainError(
      api.execute(
        'email.suppression.remove',
        { id: idByReason.get('erasure')!, reason: 'Trying to lift erasure' },
        { actor: asUser(ownerAId), orgId: orgAId },
      ),
      'MAIL_ERASURE_LIFT',
      409,
    );
    await expectDomainError(
      api.execute(
        'email.suppression.remove',
        { id: idByReason.get('unsubscribe_all')!, reason: 'Trying to lift unsub' },
        { actor: asUser(ownerAId), orgId: orgAId },
      ),
      'SUPPRESSION_LIFT_FORBIDDEN',
      409,
    );
    await expectDomainError(
      api.execute(
        'email.suppression.remove',
        { id: idByReason.get('provider')!, reason: 'Trying to lift provider block' },
        { actor: asUser(ownerAId), orgId: orgAId },
      ),
      'SUPPRESSION_LIFT_FORBIDDEN',
      409,
    );

    // 7. Member and MCP cannot lift even a manual suppression.
    await expectDomainError(
      api.execute(
        'email.suppression.remove',
        { id: manualItem.id, reason: 'Member attempt' },
        { actor: asUser(memberAId), orgId: orgAId },
      ),
      'FORBIDDEN',
      403,
    );
    await expectDomainError(
      api.execute(
        'email.suppression.remove',
        { id: manualItem.id, reason: 'MCP attempt' },
        { actor: asMcpGrant(ownerAId), orgId: orgAId },
      ),
      'FORBIDDEN',
      403,
    );

    // 8. Owner safely lifts the manual suppression (R2).
    const lifted = await api.execute<EmailSuppressionRemoveResult>(
      'email.suppression.remove',
      { id: manualItem.id, reason: 'Khách xác nhận muốn nhận lại bản tin' },
      { actor: asUser(ownerAId), orgId: orgAId },
    );
    expect(lifted.id).toBe(manualItem.id);
    expect(lifted.lifted).toBe(true);
    expect(lifted.liftedAt).toBeTruthy();

    // Lifted row no longer appears in live list and cannot be lifted a second time.
    const afterLift = await api.query<EmailSuppressionListResult>(
      'email.suppression.list',
      { reason: 'manual' },
      { actor: asUser(ownerAId), orgId: orgAId },
    );
    expect(afterLift.total).toBe(0);
    await expectDomainError(
      api.execute(
        'email.suppression.remove',
        { id: manualItem.id, reason: 'Second lift attempt' },
        { actor: asUser(ownerAId), orgId: orgAId },
      ),
      'SUPPRESSION_NOT_FOUND',
      404,
    );

    // 9. A live manual row that subsequently absorbs a spam complaint, hard bounce (last_blocked_at),
    // or unsubscribe_all (last_unsubscribed_at) MUST report canLift: false and be strictly refused on remove.
    // Insert plain manual rows first (mail_suppression_guard forbids non-null timestamps on INSERT),
    // then stamp last_blocked_at / last_unsubscribed_at via UPDATE as triggers do when later events arrive.
    const absorbedComplaintRows = await admin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash('manual-then-complaint@example.test'), 'marketing', 'manual')
       RETURNING id`,
      [orgAId],
    );
    const absorbedBounceRows = await admin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash('manual-then-bounce@example.test'), 'all', 'manual')
       RETURNING id`,
      [orgAId],
    );
    const absorbedUnsubRows = await admin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash('manual-then-unsub@example.test'), 'marketing', 'manual')
       RETURNING id`,
      [orgAId],
    );
    const absorbedComplaintId = absorbedComplaintRows[0]!.id;
    const absorbedBounceId = absorbedBounceRows[0]!.id;
    const absorbedUnsubId = absorbedUnsubRows[0]!.id;

    await admin(
      `UPDATE ludy_kernel.mail_suppression
          SET last_blocked_at = GREATEST(created_at, pg_catalog.clock_timestamp())
        WHERE org_id = $1 AND id IN ($2::uuid, $3::uuid)`,
      [orgAId, absorbedComplaintId, absorbedBounceId],
    );
    await admin(
      `UPDATE ludy_kernel.mail_suppression
          SET last_unsubscribed_at = GREATEST(created_at, pg_catalog.clock_timestamp())
        WHERE org_id = $1 AND id = $2::uuid`,
      [orgAId, absorbedUnsubId],
    );

    const afterAbsorb = await api.query<EmailSuppressionListResult>(
      'email.suppression.list',
      { reason: 'manual' },
      { actor: asUser(ownerAId), orgId: orgAId },
    );
    expect(afterAbsorb.total).toBe(3);
    expect(afterAbsorb.suppressions.every((s) => s.canLift === false)).toBe(true);

    await expectDomainError(
      api.execute(
        'email.suppression.remove',
        { id: absorbedComplaintId, reason: 'Try lift manual after complaint' },
        { actor: asUser(ownerAId), orgId: orgAId },
      ),
      'MAIL_COMPLAINT_LIFT',
      409,
    );
    await expectDomainError(
      api.execute(
        'email.suppression.remove',
        { id: absorbedBounceId, reason: 'Try lift manual after hard bounce' },
        { actor: asUser(ownerAId), orgId: orgAId },
      ),
      'MAIL_HARD_BOUNCE_LIFT',
      409,
    );
    await expectDomainError(
      api.execute(
        'email.suppression.remove',
        { id: absorbedUnsubId, reason: 'Try lift manual after unsubscribe' },
        { actor: asUser(ownerAId), orgId: orgAId },
      ),
      'SUPPRESSION_LIFT_FORBIDDEN',
      409,
    );
  });
});
