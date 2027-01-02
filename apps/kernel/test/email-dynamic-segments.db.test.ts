// SPDX-License-Identifier: AGPL-3.0-only
// Database integration tests for dynamic CRM and email-activity audience segments with live count preview (#8944):
// - CRM rules: dealStageIds, dealStatus (open|won|lost), companyIds, addressQuery (Vietnamese diacritic-folded),
//   hasTaxCode (B2B/B2C), createdWithinDays
// - Opt-in email activity rules (zero open-tracking pixels): receivedWithinDays, clickedWithinDays, neverEmailed
// - matchMode ('all' vs 'any') and 100% backward compatibility for legacy saved segments without matchMode
// - Strict org_id RLS isolation, Decree 91 topic subscription, suppression, and PDPL erasure
// - Exact parity between email.audience.preview_count, countSubscribedAudienceCandidates,
//   resolveSubscribedAudienceCandidates, and campaign schedule snapshot
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE,
  zEmailSegmentFilter,
  zId,
  type EmailAudience,
  type EmailAudiencePreviewCountResult,
  type EmailCampaign,
  type EmailCampaignDetail,
  type EmailSegmentFilter,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, defineQuery, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import {
  countSubscribedAudienceCandidates,
  emailCommands,
  emailQueries,
  resolveSubscribedAudienceCandidates,
  type AudienceRow,
} from '@ludy/mod-email';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { toolsFor } from '../src/mcp-endpoint.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SUITE = ADMIN ? describe : describe.skip;

SUITE('Email dynamic CRM & email-activity audience segments (#8944)', () => {
  const dbName = `ludy_test_email_dyn_seg_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let runtime!: Runtime;
  let orgA = '';
  let orgB = '';
  const users: Record<string, string> = {};

  let topicA = '';
  let topicB = '';
  let openStageA = '';
  let wonStageA = '';
  let lostStageA = '';
  let companyAlphaId = '';
  let companyBetaId = '';

  const contacts: Record<string, { id: string; partyId: string; email: string }> = {};

  const asUser = (who: string): UserActor => ({
    type: 'user',
    userId: users[who]!,
    sessionId: randomUUID(),
    aal: 'aal1',
  });

  async function adminQuery<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<pg.QueryResult<R>> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await client.query<R>(text, params);
    } finally {
      await client.end();
    }
  }

  const exec = async <T = Record<string, unknown>>(org: string, who: string, command: string, input: unknown): Promise<T> =>
    runtime.execute<T>(command, input, { actor: asUser(who), orgId: org });

  const query = async <T = Record<string, unknown>>(org: string, who: string, name: string, input: unknown): Promise<T> =>
    runtime.query<T>(name, input, { actor: asUser(who), orgId: org });

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.query(`REVOKE TEMPORARY ON DATABASE ${dbName} FROM PUBLIC`);
    await root.end();

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'dyn-seg-app-pw', ludy_worker: 'dyn-seg-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'dyn-seg-app-pw';
    const appPool = createPool({ connectionString: appUrl.toString(), max: 5 });
    pools.push(appPool);
    const db = createDb(appPool);
    const parityProbe = defineQuery({
      name: 'test.email.segment_parity_probe',
      input: z.strictObject({
        audienceId: zId,
        filter: zEmailSegmentFilter,
        topicId: zId,
      }),
      access: ['owner', 'admin', 'member'],
      handler: async (ctx, input) => {
        const fakeAudienceRow: Pick<AudienceRow, 'id' | 'kind' | 'filter'> = {
          id: input.audienceId,
          kind: 'segment',
          filter: input.filter,
        };
        const count = await countSubscribedAudienceCandidates(ctx, fakeAudienceRow, input.topicId);
        const candidates = await resolveSubscribedAudienceCandidates(ctx, fakeAudienceRow, input.topicId);
        return { count, candidateEmails: candidates.map((c) => c.email).sort() };
      },
    });
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...emailQueries, parityProbe],
    });

    for (const who of ['owner', 'member', 'foreign']) {
      users[who] = await upsertIdentity(db, {
        issuer: 'email-dyn-seg-test',
        subject: who,
        email: `${who}@dynseg.test`,
        name: `User ${who}`,
      });
    }

    orgA = (await createOrg(runtime, asUser('owner'), 'Cong ty Phan Khuc A')).orgId;
    orgB = (await createOrg(runtime, asUser('foreign'), 'Cong ty Phan Khuc B')).orgId;
    await adminQuery(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [
      orgA,
      users.member,
    ]);

    topicA = (
      await exec<{ id: string }>(orgA, 'owner', 'email.topic.create', {
        name: 'Bản tin sản phẩm',
        preferenceText: 'Đồng ý nhận bản tin sản phẩm',
        isDefault: true,
      })
    ).id;
    topicB = (
      await exec<{ id: string }>(orgB, 'foreign', 'email.topic.create', {
        name: 'Bản tin Org B',
        preferenceText: 'Đồng ý nhận bản tin Org B',
        isDefault: true,
      })
    ).id;

    // Pipeline stages in orgA and orgB.
    openStageA = (
      await adminQuery<{ id: string }>(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, name, kind, position) VALUES ($1, 'Báo giá', 'open', 1) RETURNING id`,
        [orgA],
      )
    ).rows[0]!.id;
    wonStageA = (
      await adminQuery<{ id: string }>(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, name, kind, position) VALUES ($1, 'Thắng', 'won', 2) RETURNING id`,
        [orgA],
      )
    ).rows[0]!.id;
    lostStageA = (
      await adminQuery<{ id: string }>(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, name, kind, position) VALUES ($1, 'Thua', 'lost', 3) RETURNING id`,
        [orgA],
      )
    ).rows[0]!.id;
    const openStageB = (
      await adminQuery<{ id: string }>(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, name, kind, position) VALUES ($1, 'Open B', 'open', 1) RETURNING id`,
        [orgB],
      )
    ).rows[0]!.id;

    // Two company parties in orgA.
    companyAlphaId = (
      await adminQuery<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, tax_code, address, created_at)
         VALUES ($1, 'organization', 'Công ty TNHH Alpha', '0101234567', '12 Phố Huế, Hai Bà Trưng, Hà Nội', now() - interval '5 days')
         RETURNING id`,
        [orgA],
      )
    ).rows[0]!.id;
    companyBetaId = (
      await adminQuery<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, tax_code, address, created_at)
         VALUES ($1, 'organization', 'Công ty Cổ phần Beta', '0309876543', '88 Nguyễn Huệ, Quận 1, TP. Hồ Chí Minh', now() - interval '120 days')
         RETURNING id`,
        [orgA],
      )
    ).rows[0]!.id;

    // 1) cOpenAlpha: person linked to Alpha, Hanoi address, open deal, subscribed, NEVER emailed, created 5 days ago
    const cOpenAlpha = await exec<{ id: string; partyId: string }>(orgA, 'owner', 'email.contact.create', {
      email: 'open-alpha@dynseg.test',
      name: 'Nguyễn Văn An',
      topicIds: [topicA],
      consentBasis: 'in_person',
    });
    contacts.openAlpha = { ...cOpenAlpha, email: 'open-alpha@dynseg.test' };
    await adminQuery(
      `UPDATE ludy_kernel.party
          SET company_id = $2, address = '12 Phố Huế, Quận Hai Bà Trưng, Hà Nội', created_at = now() - interval '5 days'
        WHERE org_id = $1 AND id = $3`,
      [orgA, companyAlphaId, cOpenAlpha.partyId],
    );
    await adminQuery(
      `INSERT INTO ludy_crm.deal (org_id, party_id, title, stage_id, sort_key, created_by)
       VALUES ($1, $2, 'Gói phần mềm Alpha', $3, 'a1', $4)`,
      [orgA, cOpenAlpha.partyId, openStageA, users.owner],
    );

    // 2) cWonB2b: organization party with tax code, Da Nang address, won deal, subscribed, received & clicked 10 days ago, created 60 days ago
    const cWonB2b = await exec<{ id: string; partyId: string }>(orgA, 'owner', 'email.contact.create', {
      email: 'won-b2b@dynseg.test',
      name: 'Công ty TNHH Sông Hàn',
      topicIds: [topicA],
      consentBasis: 'in_person',
    });
    contacts.wonB2b = { ...cWonB2b, email: 'won-b2b@dynseg.test' };
    await adminQuery(
      `UPDATE ludy_kernel.party
          SET kind = 'organization', tax_code = '0401112223', address = '45 Bạch Đằng, Hải Châu, Đà Nẵng', created_at = now() - interval '60 days'
        WHERE org_id = $1 AND id = $2`,
      [orgA, cWonB2b.partyId],
    );
    await adminQuery(
      `INSERT INTO ludy_crm.deal (org_id, party_id, title, stage_id, sort_key, closed_at, created_by)
       VALUES ($1, $2, 'Hợp đồng Sông Hàn', $3, 'a2', now() - interval '15 days', $4)`,
      [orgA, cWonB2b.partyId, wonStageA, users.owner],
    );

    // 3) cLostHcm: person linked to Beta, HCMC address, lost deal, NOT subscribed to topicA, received 100 days ago (no click), created 120 days ago
    const cLostHcm = await exec<{ id: string; partyId: string }>(orgA, 'owner', 'email.contact.create', {
      email: 'lost-hcm@dynseg.test',
      name: 'Trần Thị Bình',
      consentBasis: 'in_person',
    });
    contacts.lostHcm = { ...cLostHcm, email: 'lost-hcm@dynseg.test' };
    await adminQuery(
      `UPDATE ludy_kernel.party
          SET company_id = $2, address = '88 Nguyễn Huệ, Quận 1, TP. Hồ Chí Minh', created_at = now() - interval '120 days'
        WHERE org_id = $1 AND id = $3`,
      [orgA, companyBetaId, cLostHcm.partyId],
    );
    await adminQuery(
      `INSERT INTO ludy_crm.deal (org_id, party_id, title, stage_id, sort_key, closed_at, created_by)
       VALUES ($1, $2, 'Cơ hội Beta', $3, 'a3', now() - interval '80 days', $4)`,
      [orgA, cLostHcm.partyId, lostStageA, users.owner],
    );

    // 4) cSuppressedB2b: organization with tax code in Hanoi, subscribed to topicA, but suppressed in mail_suppression!
    const cSuppressedB2b = await exec<{ id: string; partyId: string }>(orgA, 'owner', 'email.contact.create', {
      email: 'suppressed-b2b@dynseg.test',
      name: 'Công ty TNHH Bị Chặn',
      topicIds: [topicA],
      consentBasis: 'in_person',
    });
    contacts.suppressedB2b = { ...cSuppressedB2b, email: 'suppressed-b2b@dynseg.test' };
    await adminQuery(
      `UPDATE ludy_kernel.party
          SET kind = 'organization', tax_code = '0109998887', address = '99 Cầu Giấy, Hà Nội', created_at = now() - interval '3 days'
        WHERE org_id = $1 AND id = $2`,
      [orgA, cSuppressedB2b.partyId],
    );
    await exec(orgA, 'owner', 'kernel.mail.suppression.add', {
      email: 'suppressed-b2b@dynseg.test',
      scope: 'all',
    });

    // 5) cErased: organization with tax code in Hanoi, PDPL-erased (must never appear in totalMatched or subscribedMailable)
    const cErased = await exec<{ id: string; partyId: string }>(orgA, 'owner', 'email.contact.create', {
      email: 'erased-b2b@dynseg.test',
      name: 'Công ty Đã Xóa',
      topicIds: [topicA],
      consentBasis: 'in_person',
    });
    contacts.erased = { ...cErased, email: 'erased-b2b@dynseg.test' };
    await adminQuery(
      `UPDATE ludy_kernel.party
          SET kind = 'organization', tax_code = '0107776665', address = '10 Hoàn Kiếm, Hà Nội'
        WHERE org_id = $1 AND id = $2`,
      [orgA, cErased.partyId],
    );
    await adminQuery(
      `UPDATE ludy_kernel.contact_point SET erased_at = now(), value_norm = NULL WHERE org_id = $1 AND id = $2`,
      [orgA, cErased.id],
    );

    // 6) Seed campaign + campaign_recipient + opt-in campaign_link clicks in orgA.
    const dummyAud = await exec<{ id: string }>(orgA, 'owner', 'email.audience.create', {
      kind: 'segment',
      name: 'Legacy segment without matchMode',
      filter: { partyKind: 'organization' },
    });
    const recentCampId = (
      await adminQuery<{ id: string }>(
        `INSERT INTO ludy_email.campaign
           (org_id, name, topic_id, audience_id, subject, blocks, content_hash, status, created_by)
         VALUES ($1, 'Chiến dịch tháng 12', $2, $3, '[QC] Tin tháng 12', '[{"type":"text","text":"Hi"}]'::jsonb, $4, 'sent', $5)
         RETURNING id`,
        [orgA, topicA, dummyAud.id, 'a'.repeat(64), users.owner],
      )
    ).rows[0]!.id;
    const oldCampId = (
      await adminQuery<{ id: string }>(
        `INSERT INTO ludy_email.campaign
           (org_id, name, topic_id, audience_id, subject, blocks, content_hash, status, created_by)
         VALUES ($1, 'Chiến dịch cũ', $2, $3, '[QC] Tin cũ', '[{"type":"text","text":"Old"}]'::jsonb, $4, 'sent', $5)
         RETURNING id`,
        [orgA, topicA, dummyAud.id, 'b'.repeat(64), users.owner],
      )
    ).rows[0]!.id;

    // wonB2b received recentCamp 10 days ago & recentCamp link was clicked 8 days ago.
    await adminQuery(
      `INSERT INTO ludy_email.campaign_recipient (org_id, campaign_id, contact_point_id, status, sent_at)
       VALUES ($1, $2, $3, 'delivered', now() - interval '10 days')`,
      [orgA, recentCampId, contacts.wonB2b.id],
    );
    const targetUrl = 'https://ludy.vn/promo';
    const urlSha = createHash('sha256').update(targetUrl, 'utf8').digest('hex');
    await adminQuery(
      `INSERT INTO ludy_email.campaign_link
         (org_id, campaign_id, revision, url_sha256, target_url, click_count, last_clicked_at, ab_variant)
       VALUES ($1, $2, 1, $3, $4, 3, now() - interval '8 days', '')`,
      [orgA, recentCampId, urlSha, targetUrl],
    );

    // openAlpha only had a SKIPPED recipient row -> still counts as neverEmailed!
    await adminQuery(
      `INSERT INTO ludy_email.campaign_recipient (org_id, campaign_id, contact_point_id, status, skip_reason)
       VALUES ($1, $2, $3, 'skipped', 'freq_cap_24h')`,
      [orgA, recentCampId, contacts.openAlpha.id],
    );

    // lostHcm received oldCamp 100 days ago (no click link).
    await adminQuery(
      `INSERT INTO ludy_email.campaign_recipient (org_id, campaign_id, contact_point_id, status, sent_at)
       VALUES ($1, $2, $3, 'sent', now() - interval '100 days')`,
      [orgA, oldCampId, contacts.lostHcm.id],
    );

    // 7) Seed foreign orgB contact matching identical criteria to prove strict org_id isolation.
    const cForeign = await exec<{ id: string; partyId: string }>(orgB, 'foreign', 'email.contact.create', {
      email: 'foreign-hanoi@dynseg.test',
      name: 'Công ty Org B',
      topicIds: [topicB],
      consentBasis: 'in_person',
    });
    await adminQuery(
      `UPDATE ludy_kernel.party
          SET kind = 'organization', tax_code = '0105554443', address = '1 Tràng Tiền, Hà Nội', created_at = now() - interval '2 days'
        WHERE org_id = $1 AND id = $2`,
      [orgB, cForeign.partyId],
    );
    await adminQuery(
      `INSERT INTO ludy_crm.deal (org_id, party_id, title, stage_id, sort_key, created_by)
       VALUES ($1, $2, 'Deal Org B', $3, 'b1', $4)`,
      [orgB, cForeign.partyId, openStageB, users.foreign],
    );
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const preview = (filter: EmailSegmentFilter, topicId?: string, who = 'owner') =>
    query<EmailAudiencePreviewCountResult>(orgA, who, 'email.audience.preview_count', {
      filter,
      ...(topicId ? { topicId } : {}),
    });

  it('evaluates every CRM rule (dealStageIds, dealStatus, companyIds, addressQuery, hasTaxCode, createdWithinDays) accurately', async () => {
    // dealStageIds (accessible to regular member too!)
    expect(await preview({ dealStageIds: [openStageA] }, topicA, 'member')).toEqual({
      totalMatched: 1,
      subscribedMailable: 1,
    });
    expect(await preview({ dealStageIds: [openStageA, wonStageA] }, topicA)).toEqual({
      totalMatched: 2,
      subscribedMailable: 2,
    });

    // dealStatus (open / won / lost)
    expect(await preview({ dealStatus: 'open' }, topicA)).toEqual({ totalMatched: 1, subscribedMailable: 1 });
    expect(await preview({ dealStatus: 'won' }, topicA)).toEqual({ totalMatched: 1, subscribedMailable: 1 });
    // lostHcm is NOT subscribed to topicA -> totalMatched 1, subscribedMailable 0.
    expect(await preview({ dealStatus: 'lost' }, topicA)).toEqual({ totalMatched: 1, subscribedMailable: 0 });

    // companyIds
    expect(await preview({ companyIds: [companyAlphaId] }, topicA)).toEqual({
      totalMatched: 1,
      subscribedMailable: 1,
    });
    expect(await preview({ companyIds: [companyBetaId] }, topicA)).toEqual({
      totalMatched: 1,
      subscribedMailable: 0,
    });

    // addressQuery (Vietnamese diacritic-folded substring match)
    // Hanoi matches openAlpha (subscribed) + suppressedB2b (subscribed but suppressed); erased is excluded!
    expect(await preview({ addressQuery: 'ha noi' }, topicA)).toEqual({
      totalMatched: 2,
      subscribedMailable: 1,
    });
    expect(await preview({ addressQuery: 'Hà Nội' }, topicA)).toEqual({
      totalMatched: 2,
      subscribedMailable: 1,
    });
    expect(await preview({ addressQuery: 'da nang' }, topicA)).toEqual({
      totalMatched: 1,
      subscribedMailable: 1,
    });
    expect(await preview({ addressQuery: 'ho chi minh' }, topicA)).toEqual({
      totalMatched: 1,
      subscribedMailable: 0,
    });

    // hasTaxCode (true = B2B: wonB2b + suppressedB2b; false = B2C: openAlpha + lostHcm)
    expect(await preview({ hasTaxCode: true }, topicA)).toEqual({
      totalMatched: 2,
      subscribedMailable: 1,
    });
    expect(await preview({ hasTaxCode: false }, topicA)).toEqual({
      totalMatched: 2,
      subscribedMailable: 1,
    });

    // createdWithinDays (30 days: openAlpha + suppressedB2b)
    expect(await preview({ createdWithinDays: 30 }, topicA)).toEqual({
      totalMatched: 2,
      subscribedMailable: 1,
    });
  });

  it('evaluates opt-in email activity rules (receivedWithinDays, clickedWithinDays, neverEmailed) with zero open-tracking', async () => {
    // receivedWithinDays: 30d -> only wonB2b; 120d -> wonB2b + lostHcm
    expect(await preview({ receivedWithinDays: 30 }, topicA)).toEqual({
      totalMatched: 1,
      subscribedMailable: 1,
    });
    expect(await preview({ receivedWithinDays: 120 }, topicA)).toEqual({
      totalMatched: 2,
      subscribedMailable: 1,
    });

    // clickedWithinDays: 15d -> wonB2b (clicked 8d ago); 5d -> 0
    expect(await preview({ clickedWithinDays: 15 }, topicA)).toEqual({
      totalMatched: 1,
      subscribedMailable: 1,
    });
    expect(await preview({ clickedWithinDays: 5 }, topicA)).toEqual({
      totalMatched: 0,
      subscribedMailable: 0,
    });

    // neverEmailed: openAlpha (only had 'skipped') + suppressedB2b (no recipient rows) -> totalMatched 2, subscribedMailable 1
    expect(await preview({ neverEmailed: true }, topicA)).toEqual({
      totalMatched: 2,
      subscribedMailable: 1,
    });
  });

  it('supports matchMode all vs any, backward compatibility, org_id isolation, and preview/snapshot parity', async () => {
    // matchMode 'all' (default): B2B with tax code AND open deal -> 0 (openAlpha has no tax code; wonB2b has won deal)
    expect(await preview({ hasTaxCode: true, dealStatus: 'open' }, topicA)).toEqual({
      totalMatched: 0,
      subscribedMailable: 0,
    });
    // matchMode 'any': B2B with tax code (wonB2b, suppressedB2b) OR open deal (openAlpha) -> 3 matched, 2 mailable
    expect(await preview({ matchMode: 'any', hasTaxCode: true, dealStatus: 'open' }, topicA)).toEqual({
      totalMatched: 3,
      subscribedMailable: 2,
    });

    // Cross-org topicId refused with 404
    let foreignErr: unknown;
    try {
      await preview({ hasTaxCode: true }, topicB);
    } catch (err) {
      foreignErr = err;
    }
    expect(foreignErr).toBeInstanceOf(DomainError);
    expect((foreignErr as DomainError).status).toBe(404);

    // Save dynamic segment and verify exact parity across:
    // 1) email.audience.preview_count
    // 2) email.audience.create memberCount
    // 3) email.audience.get eligibleCount
    // 4) countSubscribedAudienceCandidates & resolveSubscribedAudienceCandidates (used by campaign schedule snapshot)
    const complexFilter: EmailSegmentFilter = {
      matchMode: 'any',
      dealStageIds: [openStageA],
      clickedWithinDays: 30,
    };
    const previewRes = await preview(complexFilter, topicA);
    expect(previewRes).toEqual({ totalMatched: 2, subscribedMailable: 2 });

    const saved = await exec<EmailAudience>(orgA, 'owner', 'email.audience.create', {
      kind: 'segment',
      name: 'Open deal OR clicked 30d',
      filter: complexFilter,
    });
    expect(saved.memberCount).toBe(previewRes.totalMatched);

    const detail = await query<{ audience: EmailAudience; eligibleCount: number }>(orgA, 'owner', 'email.audience.get', {
      id: saved.id,
      topicId: topicA,
    });
    expect(detail.eligibleCount).toBe(previewRes.subscribedMailable);

    // Direct parity check against countSubscribedAudienceCandidates & resolveSubscribedAudienceCandidates
    const parity = await query<{ count: number; candidateEmails: string[] }>(
      orgA,
      'owner',
      'test.email.segment_parity_probe',
      {
        audienceId: saved.id,
        filter: saved.filter,
        topicId: topicA,
      },
    );
    expect(parity.count).toBe(2);
    expect(parity.candidateEmails).toEqual(['open-alpha@dynseg.test', 'won-b2b@dynseg.test']);

    // Campaign creation & detail estimatedEligibleCount parity (same resolver as campaign schedule snapshot)
    const camp = await exec<EmailCampaign>(orgA, 'owner', 'email.campaign.create', {
      name: 'Chiến dịch phân khúc động',
      topicId: topicA,
      audienceId: saved.id,
      locale: 'vi',
      fromLocalPart: 'news',
      subject: '[QC] Bản tin dành cho khách quan tâm',
      preheader: 'Cập nhật mới',
      blocks: [{ type: 'text', text: 'Xin chào {{recipient_name}}' }],
    });
    const campDetail = await query<EmailCampaignDetail>(orgA, 'owner', 'email.campaign.get', { id: camp.id });
    expect(campDetail.estimatedEligibleCount).toBe(previewRes.subscribedMailable);

    // Backward compatibility: legacy segment saved without matchMode works identically
    const listed = await query<{ audiences: EmailAudience[] }>(orgA, 'owner', 'email.audience.list', {
      includeArchived: false,
    });
    const legacy = listed.audiences.find((a) => a.name === 'Legacy segment without matchMode');
    expect(legacy).toBeDefined();
    expect(legacy?.filter).toEqual({ partyKind: 'organization' });
    // wonB2b + suppressedB2b (erased excluded, orgB excluded) = 2
    expect(legacy?.memberCount).toBe(2);
  });

  it('never exposes crm.segment.deal_parties as a public MCP tool and blocks member-bound MCP grants', async () => {
    const companyActor: UserActor = {
      type: 'user',
      userId: users.owner!,
      aal: 'aal1',
      mcp: { grantId: randomUUID(), clientId: 'c1', clientName: 'Test', scopes: ['ludy.read'], kind: 'company' },
    };
    const tools = toolsFor({} as unknown as Runtime, companyActor, orgA, new DraftBudget(), new McpWriteBudget()).map(
      (t) => t.name,
    );
    for (const name of tools) {
      expect(name).not.toMatch(/deal_parties/);
    }

    const grantId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, 'c-member', 'Member MCP', 'mcp.example.com', ARRAY['ludy.read'], 'o-member', clock_timestamp(), now() + interval '7 days', $3, 'member', $3)`,
      [orgA, grantId, users.owner!],
    );
    await adminQuery(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);

    let mcpErr: unknown;
    try {
      await runtime.query(
        'crm.segment.deal_parties',
        { dealStatus: 'open' },
        {
          orgId: orgA,
          actor: {
            type: 'user',
            userId: users.owner!,
            aal: 'aal1',
            mcp: { grantId, clientId: 'c-member', clientName: 'Member MCP', scopes: ['ludy.read'], kind: 'member' },
          },
        },
      );
    } catch (err) {
      mcpErr = err;
    }
    expect(mcpErr).toBeInstanceOf(DomainError);
    expect((mcpErr as DomainError).status).toBe(403);
  });

  it('scopes preview_count subscribedMailable to filter.topicId even under matchMode any when input.topicId is omitted', async () => {
    const topicA2 = (
      await exec<{ id: string }>(orgA, 'owner', 'email.topic.create', {
        name: 'Bản tin khuyến mãi phụ',
        preferenceText: 'Đồng ý nhận tin khuyến mãi phụ',
        isDefault: false,
      })
    ).id;
    const cTopic2B2b = await exec<{ id: string; partyId: string }>(orgA, 'owner', 'email.contact.create', {
      email: 'topic2-b2b@dynseg.test',
      name: 'Công ty Chỉ Đăng Ký Chủ Đề 2',
      topicIds: [topicA2],
      consentBasis: 'in_person',
    });
    await adminQuery(
      `UPDATE ludy_kernel.party
          SET kind = 'organization', tax_code = '0103334449'
        WHERE org_id = $1 AND id = $2`,
      [orgA, cTopic2B2b.partyId],
    );

    // matchMode 'any' with topicId=topicA OR hasTaxCode=true (no explicit input.topicId):
    // totalMatched = openAlpha (topicA) + wonB2b (both) + suppressedB2b (both) + cTopic2B2b (hasTaxCode) = 4
    // subscribedMailable must scope to filter.topicId (topicA) minus suppressions: openAlpha + wonB2b = 2 (excludes topicA2-only cTopic2B2b).
    expect(await preview({ matchMode: 'any', topicId: topicA, hasTaxCode: true })).toEqual({
      totalMatched: 4,
      subscribedMailable: 2,
    });
  });
  it('keeps a contact whose only suppression is a followup stop (#12178) in the mailable audience, and leaves out one with a marketing suppression (#12195)', async () => {
    const place = async (email: string, name: string, address: string, taxCode: string) => {
      const c = await exec<{ id: string; partyId: string }>(orgA, 'owner', 'email.contact.create', { email, name, topicIds: [topicA], consentBasis: 'in_person' });
      await adminQuery(`UPDATE ludy_kernel.party SET kind = 'organization', tax_code = $3, address = $4 WHERE org_id = $1 AND id = $2`, [orgA, c.partyId, taxCode, address]);
      return c;
    };
    await place('followup-stop@dynseg.test', 'Công ty Dừng Thư Theo Dõi', '7 Phố Dừng Thư Theo Dõi, Hà Nội', '0105551111');
    await place('marketing-stop@dynseg.test', 'Công ty Chặn Tiếp Thị', '9 Phố Chặn Tiếp Thị, Hà Nội', '0105552222');
    await adminQuery(`INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash($2), 'followup', 'manual')`, [orgA, 'followup-stop@dynseg.test']);
    await exec(orgA, 'owner', 'kernel.mail.suppression.add', { email: 'marketing-stop@dynseg.test', scope: 'marketing' });
    expect(await preview({ addressQuery: 'pho dung thu' }, topicA)).toEqual({ totalMatched: 1, subscribedMailable: 1 });
    expect(await preview({ addressQuery: 'pho chan tiep thi' }, topicA)).toEqual({ totalMatched: 1, subscribedMailable: 0 });
  });

  it('masks behaviour segments and presets by distinct canonical party count in MCP while leaving ordinary segments unmasked (#14447)', async () => {
    const orgMask = (await createOrg(runtime, asUser('owner'), 'Cong ty Masking 14447')).orgId;
    const topicMask = (
      await exec<{ id: string }>(orgMask, 'owner', 'email.topic.create', {
        name: 'Bản tin Masking 14447',
        preferenceText: 'Đồng ý nhận bản tin',
        isDefault: true,
      })
    ).id;
    const wonStageMask = (
      await adminQuery<{ id: string }>(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, name, kind, position) VALUES ($1, 'Thắng', 'won', 1) RETURNING id`,
        [orgMask],
      )
    ).rows[0]!.id;

    // Seed 9 distinct canonical parties with won deals and 11 live email contact points:
    // - 7 canonical parties with 1 email each (7 parties, 7 emails)
    // - 1 canonical party with 2 email contact points (1 party, 2 emails)
    // - 1 canonical party + 1 merged duplicate party, each with 1 email and a won deal (1 canonical party, 2 emails)
    const canonicalParties: string[] = [];
    for (let i = 0; i < EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE - 1; i += 1) {
      const c = await exec<{ id: string; partyId: string }>(orgMask, 'owner', 'email.contact.create', {
        email: `mask-buyer-${i}@dynseg.test`,
        name: `Mask Buyer ${i}`,
        topicIds: [topicMask],
        consentBasis: 'in_person',
      });
      canonicalParties.push(c.partyId);
      await adminQuery(
        `INSERT INTO ludy_crm.deal (org_id, party_id, title, stage_id, sort_key, closed_at, created_by)
         VALUES ($1, $2, $3, $4, $5, now() - interval '5 days', $6)`,
        [orgMask, c.partyId, `Won Mask ${i}`, wonStageMask, `m${i}`, users.owner],
      );
    }
    // Second email on party 7 (still 9 distinct canonical parties, now 10 email contact points).
    await adminQuery(
      `INSERT INTO ludy_kernel.contact_point (org_id, party_id, kind, value_norm, source_trust)
       VALUES ($1, $2, 'email', 'mask-buyer-7-alt@dynseg.test', 'user')`,
      [orgMask, canonicalParties[7]!],
    );
    // Merged duplicate of party 8 with its own email and won deal (still 9 distinct canonical parties, now 11 emails).
    const dupParty = await exec<{ id: string; partyId: string }>(orgMask, 'owner', 'email.contact.create', {
      email: 'mask-buyer-8-dup@dynseg.test',
      name: 'Mask Buyer 8 Dup',
      topicIds: [topicMask],
      consentBasis: 'in_person',
    });
    await adminQuery(
      `INSERT INTO ludy_crm.deal (org_id, party_id, title, stage_id, sort_key, closed_at, created_by)
       VALUES ($1, $2, 'Won Mask Dup', $3, 'mdup', now() - interval '5 days', $4)`,
      [orgMask, dupParty.partyId, wonStageMask, users.owner],
    );
    await exec(orgMask, 'owner', 'kernel.party.mark_duplicate', {
      partyId: dupParty.partyId,
      keepId: canonicalParties[8]!,
    });

    // Also add 2 organization contacts so an ordinary segment has a small non-masked count.
    for (let i = 0; i < 2; i += 1) {
      const orgContact = await exec<{ id: string; partyId: string }>(orgMask, 'owner', 'email.contact.create', {
        email: `mask-org-${i}@dynseg.test`,
        name: `Mask Org ${i}`,
        topicIds: [topicMask],
        consentBasis: 'in_person',
      });
      await adminQuery(`UPDATE ludy_kernel.party SET kind = 'organization' WHERE org_id = $1 AND id = $2`, [
        orgMask,
        orgContact.partyId,
      ]);
    }

    const boughtSeg = await exec<EmailAudience>(orgMask, 'owner', 'email.audience.create', {
      kind: 'segment',
      name: 'Khách đã mua 90d (14447)',
      filter: { behaviour: { preset: 'bought', withinDays: 90 } },
    });
    const ordinaryOrgSeg = await exec<EmailAudience>(orgMask, 'owner', 'email.audience.create', {
      kind: 'segment',
      name: 'Khách doanh nghiệp (14447)',
      filter: { partyKind: 'organization' },
    });

    // Human UI list shows exact unmasked contact counts (computeAudienceCounts skips COUNT(DISTINCT)).
    const humanList = await query<{ audiences: EmailAudience[] }>(orgMask, 'owner', 'email.audience.list', {
      includeArchived: false,
    });
    expect(humanList.audiences.find((a) => a.id === boughtSeg.id)?.memberCount).toBe(11);
    expect(humanList.audiences.find((a) => a.id === ordinaryOrgSeg.id)?.memberCount).toBe(2);

    const companyGrantMask = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, 'c-mask-14447', 'Mask MCP', 'mcp.example.com', ARRAY['ludy.read'], 'o-mask-14447', clock_timestamp(), now() + interval '7 days', $3, 'company', NULL)`,
      [orgMask, companyGrantMask, users.owner!],
    );
    const mcpMaskCtx = {
      orgId: orgMask,
      actor: {
        type: 'user' as const,
        userId: users.owner!,
        aal: 'aal1' as const,
        mcp: {
          grantId: companyGrantMask,
          clientId: 'c-mask-14447',
          clientName: 'Mask MCP',
          scopes: ['ludy.read'],
          kind: 'company' as const,
        },
      },
    };

    // With 9 distinct canonical parties (11 emails >= 10), MCP masks BOTH email.mcp.audiences and email.mcp.segment_presets.
    const maskedAudiences = await runtime.query<{ audiences: Array<{ id: string; memberCount: number }> }>(
      'email.mcp.audiences',
      {},
      mcpMaskCtx,
    );
    expect(maskedAudiences.audiences.find((a) => a.id === boughtSeg.id)?.memberCount).toBe(0);
    expect(maskedAudiences.audiences.find((a) => a.id === ordinaryOrgSeg.id)?.memberCount).toBe(2);

    const maskedPresets = await runtime.query<{
      presets: Array<{ preset: string; eligible: boolean; belowMinimum: boolean; count: number | null }>;
    }>('email.mcp.segment_presets', { withinDays: 90 }, mcpMaskCtx);
    expect(maskedPresets.presets.find((p) => p.preset === 'bought')).toEqual({
      preset: 'bought',
      eligible: false,
      belowMinimum: true,
      count: null,
    });

    // Adding the 10th distinct canonical party unmasks BOTH MCP reads to the exact contact-point count (12).
    const tenthBuyer = await exec<{ id: string; partyId: string }>(orgMask, 'owner', 'email.contact.create', {
      email: 'mask-buyer-9@dynseg.test',
      name: 'Mask Buyer 9',
      topicIds: [topicMask],
      consentBasis: 'in_person',
    });
    await adminQuery(
      `INSERT INTO ludy_crm.deal (org_id, party_id, title, stage_id, sort_key, closed_at, created_by)
       VALUES ($1, $2, 'Won Mask 9', $3, 'm9', now() - interval '5 days', $4)`,
      [orgMask, tenthBuyer.partyId, wonStageMask, users.owner],
    );

    const unmaskedAudiences = await runtime.query<{ audiences: Array<{ id: string; memberCount: number }> }>(
      'email.mcp.audiences',
      {},
      mcpMaskCtx,
    );
    expect(unmaskedAudiences.audiences.find((a) => a.id === boughtSeg.id)?.memberCount).toBe(12);
    expect(unmaskedAudiences.audiences.find((a) => a.id === ordinaryOrgSeg.id)?.memberCount).toBe(2);

    const unmaskedPresets = await runtime.query<{
      presets: Array<{ preset: string; eligible: boolean; belowMinimum: boolean; count: number | null }>;
    }>('email.mcp.segment_presets', { withinDays: 90 }, mcpMaskCtx);
    expect(unmaskedPresets.presets.find((p) => p.preset === 'bought')).toEqual({
      preset: 'bought',
      eligible: true,
      belowMinimum: false,
      count: 12,
    });

    // Cross-org isolation: orgB company MCP grant never sees orgMask's audiences.
    const companyGrantB = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, 'c-orgb-14447', 'OrgB MCP', 'mcp.example.com', ARRAY['ludy.read'], 'o-orgb-14447', clock_timestamp(), now() + interval '7 days', $3, 'company', NULL)`,
      [orgB, companyGrantB, users.foreign!],
    );
    const foreignAudiences = await runtime.query<{ audiences: Array<{ id: string }> }>(
      'email.mcp.audiences',
      {},
      {
        orgId: orgB,
        actor: {
          type: 'user',
          userId: users.foreign!,
          aal: 'aal1',
          mcp: {
            grantId: companyGrantB,
            clientId: 'c-orgb-14447',
            clientName: 'OrgB MCP',
            scopes: ['ludy.read'],
            kind: 'company',
          },
        },
      },
    );
    expect(foreignAudiences.audiences.some((a) => a.id === boughtSeg.id)).toBe(false);
  });
});
