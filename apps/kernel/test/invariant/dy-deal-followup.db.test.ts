// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite for Dy AI CSKH & Sales Automation Slice 2 (#13463, docs/plan/dy-cskh-sales-automation.md):
// 1. Org-configurable stale-deal threshold (`crm.dy_cskh.stale_threshold_get` / `stale_threshold_set`):
//    - Zero-setup default 5 days; owner/admin can update 1..60 without mutating #2381 `deal_setting.stale_days`.
//    - Member, viewer, and MCP grants are rejected with 403.
// 2. Strictly org-scoped stale-deal detection (`crm.dy_cskh.stale_deals_list`):
//    - Cross-tenant isolation: Org A's stale deals NEVER appear in Org B's list, triage, or follow-up source (404).
//    - Excludes fresh open deals (< thresholdDays), closed/won/lost deals, PDPL-erased parties,
//      live `ludy_kernel.mail_suppression` (`all` / `followup` / `marketing`), unsubscribed `ludy_email.subscription`,
//      paused `ludy_email.sequence_enrollment`, and org-level #13305 `ludy_email.marketing_setting.guard_paused_at`.
// 3. Automatic safe internal stale-deal triage (`crm.dy_cskh.stale_deals_triage`):
//    - Persists `dy_stale_triage` strictly via Runtime.execute() using exact Decimal high-value logic without
//      bumping `deal.updated_at`; idempotent per `(dealId, activityWatermark, thresholdDays)`.
//    - Skips all writes when org Email sequence guard is paused; refuses viewer and MCP callers with 403.
// 4. Metered follow-up draft generation (`draftDealFollowupForDeal`):
//    - Never invokes LLM for closed/won/lost, suppressed, erased, or guard-paused deals.
//    - Metered `crm.deal_followup_draft` records usage, rejects fabricated prices/discounts fail-closed, and
//      falls back to grounded deterministic VI/EN template when AI is off, kill-switched, `auto_draft = false`,
//      or budget-exhausted (`AiBudgetExhaustedError`).
//    - Zero outbound messages created (`ludy_kernel.mail_message` = 0, outbound `conversation_message` = 0).
// Part of the invariant suite: self-contained under test/invariant/, importing only packages under test and ./fixtures/*.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  draftDealFollowupWithDy,
  withAiScope,
  type AiConfig,
  type AiMeter,
} from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zDyDealFollowupDraftResult,
  zDyStaleDealThreshold,
  zDyStaleDealsListResult,
  zDyStaleDealsTriageResult,
  type DyStaleDealThreshold,
  type DyStaleDealsListResult,
  type DyStaleDealsTriageResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { sweepDyStaleDealTriage } from '../../src/crm-worker.ts';
import {
  draftDealFollowupForDeal,
  dyCskhAi,
  listStaleDealsForWorkspace,
  triageStaleDealsForWorkspace,
} from '../../src/dy-cskh-ai.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const STUB_AI_CONFIG: AiConfig = { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm' };

suite('Dy AI CSKH & Sales Slice 2: stale-deal detection, safe triage & follow-up drafts (#13463)', () => {
  const dbName = `ludy_test_dy_cskh_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let rt: Runtime;
  let appPoolRef: pg.Pool;
  let workerPoolRef: pg.Pool;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  const queryAdmin = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  async function setupOrg(label: string) {
    const db = createDb(pools[0] as pg.Pool);
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-owner-${randomUUID().slice(0, 8)}@dy-s2.test`,
      name: null,
    });
    const admin = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-admin-${randomUUID().slice(0, 8)}@dy-s2.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-member-${randomUUID().slice(0, 8)}@dy-s2.test`,
      name: null,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-viewer-${randomUUID().slice(0, 8)}@dy-s2.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await queryAdmin(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, admin, member, viewer],
    );

    const grantId = randomUUID();
    await queryAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Dy', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'company', NULL)`,
      [orgId, grantId, owner, `client-${grantId}`, `oauth-${grantId}`],
    );
    const ownerMcp: UserActor = {
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: {
        grantId,
        clientId: `client-${grantId}`,
        clientName: 'Dy',
        scopes: ['ludy.read'],
        kind: 'company',
      },
    };

    // Provision default pipeline stages via CRM pipeline setup.
    const stages = await rt.execute<Array<{ id: string; kind: string; name: string }>>(
      'crm.pipeline.setup',
      {},
      { actor: asUser(owner), orgId },
    );
    const openStage = stages.find((s) => s.kind === 'open')!;
    const wonStage = stages.find((s) => s.kind === 'won')!;
    const lostStage = stages.find((s) => s.kind === 'lost')!;

    async function createParty(name: string, email: string | null) {
      const partyId = randomUUID();
      await queryAdmin(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
         VALUES ($1, $2, 'person', $3, $4)`,
        [orgId, partyId, name, email],
      );
      let contactPointId: string | null = null;
      if (email) {
        contactPointId = randomUUID();
        await queryAdmin(
          `INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm)
           VALUES ($1, $2, $3, 'email', lower(btrim($4)))`,
          [orgId, contactPointId, partyId, email],
        );
      }
      return { partyId, contactPointId };
    }

    async function createDeal(params: {
      title: string;
      partyId: string;
      stageId?: string;
      amount?: string;
      currency?: string;
      daysAgo: number;
      expectedClose?: string | null;
      closed?: boolean;
      ownerUserId?: string | null;
    }) {
      const dealId = randomUUID();
      const stageId = params.stageId ?? openStage.id;
      const closedAtSql = params.closed ? `now() - make_interval(days => $9::int)` : 'NULL';
      await queryAdmin(
        `INSERT INTO ludy_crm.deal (
           org_id, id, party_id, title, amount, currency, stage_id, sort_key,
           expected_close, owner_user_id, closed_at, created_by, created_at, updated_at
         )
         VALUES (
           $1, $2, $3, $4, $5::numeric, $6, $7, 'a0',
           $8::date, $10, ${closedAtSql}, $11,
           now() - make_interval(days => $9::int),
           now() - make_interval(days => $9::int)
         )`,
        [
          orgId,
          dealId,
          params.partyId,
          params.title,
          params.amount ?? '2500000',
          params.currency ?? 'VND',
          stageId,
          params.expectedClose ?? null,
          params.daysAgo,
          params.ownerUserId ?? owner,
          owner,
        ],
      );
      return dealId;
    }

    return {
      orgId,
      owner,
      admin,
      member,
      viewer,
      ownerMcp,
      openStage,
      wonStage,
      lostStage,
      createParty,
      createDeal,
    };
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' },
      dbIds,
    );
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    const appPool = createDbPool({ connectionString: appUrl.toString(), max: 6 }, dbIds);
    pools.push(appPool);
    appPoolRef = appPool;
    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, dbIds);
    pools.push(workerPool);
    workerPoolRef = workerPool;
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...emailQueries],
    });
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('enforces org-configurable threshold (default 5, owner/admin only) without altering #2381 stale_days', async () => {
    const org = await setupOrg('threshold');

    const initial = zDyStaleDealThreshold.parse(
      await rt.query<DyStaleDealThreshold>(
        'crm.dy_cskh.stale_threshold_get',
        {},
        { actor: asUser(org.viewer), orgId: org.orgId },
      ),
    );
    expect(initial).toEqual({ thresholdDays: 5, isDefault: true });

    // Member, viewer, and MCP cannot change the org threshold.
    expect(
      (
        await refusal(
          rt.execute(
            'crm.dy_cskh.stale_threshold_set',
            { thresholdDays: 7 },
            { actor: asUser(org.member), orgId: org.orgId },
          ),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await refusal(
          rt.execute(
            'crm.dy_cskh.stale_threshold_set',
            { thresholdDays: 7 },
            { actor: asUser(org.viewer), orgId: org.orgId },
          ),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await refusal(
          rt.execute(
            'crm.dy_cskh.stale_threshold_set',
            { thresholdDays: 7 },
            { actor: org.ownerMcp, orgId: org.orgId },
          ),
        )
      ).status,
    ).toBe(403);

    // Owner sets custom threshold (3 days); #2381 stale_days stays at default 14.
    const updated = zDyStaleDealThreshold.parse(
      await rt.execute<DyStaleDealThreshold>(
        'crm.dy_cskh.stale_threshold_set',
        { thresholdDays: 3 },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    );
    expect(updated).toEqual({ thresholdDays: 3, isDefault: false });

    const [settingRow] = await queryAdmin<{ stale_days: number; dy_stale_followup_days: number }>(
      'SELECT stale_days, dy_stale_followup_days FROM ludy_crm.deal_setting WHERE org_id = $1',
      [org.orgId],
    );
    expect(settingRow?.stale_days).toBe(14);
    expect(settingRow?.dy_stale_followup_days).toBe(3);

    // Admin can also update threshold.
    const adminUpdated = zDyStaleDealThreshold.parse(
      await rt.execute<DyStaleDealThreshold>(
        'crm.dy_cskh.stale_threshold_set',
        { thresholdDays: 10 },
        { actor: asUser(org.admin), orgId: org.orgId },
      ),
    );
    expect(adminUpdated).toEqual({ thresholdDays: 10, isDefault: false });
  });

  it('enforces cross-tenant isolation, closed-deal exclusion, mail suppression, Email unsubscribe, and #13305 sequence pause guards', async () => {
    const orgA = await setupOrg('alpha');
    const orgB = await setupOrg('beta');

    // Org A has a stale open deal that must NEVER leak into Org B.
    const partyA = await orgA.createParty('Alpha Secret Client', 'secret@alpha.test');
    const dealA = await orgA.createDeal({
      title: 'Alpha Secret Deal 999',
      partyId: partyA.partyId,
      amount: '50000000',
      daysAgo: 12,
    });

    // Org B deals covering every inclusion & exclusion rule:
    const partyEligible = await orgB.createParty('Chị Minh Anh', 'minhanh@beta.test');
    const dealEligible = await orgB.createDeal({
      title: 'Gói triển khai CRM doanh nghiệp',
      partyId: partyEligible.partyId,
      amount: '15000000',
      daysAgo: 8,
    });

    const partyFresh = await orgB.createParty('Anh Hoàng', 'hoang@beta.test');
    const dealFresh = await orgB.createDeal({
      title: 'Cơ hội mới hôm qua',
      partyId: partyFresh.partyId,
      amount: '4000000',
      daysAgo: 1,
    });

    const partyWon = await orgB.createParty('Chị Lan Won', 'lan-won@beta.test');
    const dealWon = await orgB.createDeal({
      title: 'Cơ hội đã thắng',
      partyId: partyWon.partyId,
      stageId: orgB.wonStage.id,
      amount: '20000000',
      daysAgo: 15,
      closed: true,
    });

    const partyLost = await orgB.createParty('Anh Nam Lost', 'nam-lost@beta.test');
    const dealLost = await orgB.createDeal({
      title: 'Cơ hội đã thua',
      partyId: partyLost.partyId,
      stageId: orgB.lostStage.id,
      amount: '12000000',
      daysAgo: 15,
      closed: true,
    });

    // Live mail_suppression (followup scope)
    const partySuppressed = await orgB.createParty('Khách chặn email', 'suppressed@beta.test');
    const dealSuppressed = await orgB.createDeal({
      title: 'Cơ hội bị chặn mail_suppression',
      partyId: partySuppressed.partyId,
      amount: '18000000',
      daysAgo: 10,
    });
    await queryAdmin(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash($2), 'followup', 'manual')`,
      [orgB.orgId, 'suppressed@beta.test'],
    );

    // Unsubscribed Email marketing subscription + Paused Email sequence enrollment (#13305)
    const topicId = randomUUID();
    await queryAdmin(
      `INSERT INTO ludy_email.topic (org_id, id, name, preference_text, is_default)
       VALUES ($1, $2, 'Newsletter', 'Updates', true)`,
      [orgB.orgId, topicId],
    );

    const partyUnsub = await orgB.createParty('Khách hủy đăng ký', 'unsub@beta.test');
    const dealUnsub = await orgB.createDeal({
      title: 'Cơ hội đã hủy nhận email',
      partyId: partyUnsub.partyId,
      amount: '11000000',
      daysAgo: 9,
    });
    const unsubEventId = randomUUID();
    await queryAdmin(
      `INSERT INTO ludy_email.consent_event (org_id, id, contact_point_id, topic_id, action, basis, source, evidence)
       VALUES ($1, $2, $3, $4, 'opt_out', 'form', 'unsubscribe:one_click', '{}'::jsonb)`,
      [orgB.orgId, unsubEventId, partyUnsub.contactPointId, topicId],
    );
    await queryAdmin(
      `INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id)
       VALUES ($1, $2, $3, 'unsubscribed', $4)`,
      [orgB.orgId, partyUnsub.contactPointId, topicId, unsubEventId],
    );

    const partySeqPaused = await orgB.createParty('Khách dừng chuỗi', 'seq-paused@beta.test');
    const dealSeqPaused = await orgB.createDeal({
      title: 'Cơ hội đang paused sequence',
      partyId: partySeqPaused.partyId,
      amount: '14000000',
      daysAgo: 9,
    });
    const sequenceId = randomUUID();
    await queryAdmin(
      `INSERT INTO ludy_email.sequence (org_id, id, name, topic_id, status, approved_content_hash, approved_by, approved_at)
       VALUES ($1, $2, 'Nurture', $3, 'active', repeat('a', 64), $4, now())`,
      [orgB.orgId, sequenceId, topicId, orgB.owner],
    );
    await queryAdmin(
      `INSERT INTO ludy_email.sequence_enrollment (org_id, sequence_id, contact_point_id, status)
       VALUES ($1, $2, $3, 'paused')`,
      [orgB.orgId, sequenceId, partySeqPaused.contactPointId],
    );

    // Parent sequence paused (`sequence.status = 'paused'`) with enrollment still `active` (#13305).
    const partyParentSeqPaused = await orgB.createParty(
      'Khách chuỗi cha tạm dừng',
      'parent-seq-paused@beta.test',
    );
    const dealParentSeqPaused = await orgB.createDeal({
      title: 'Cơ hội chuỗi cha đang paused',
      partyId: partyParentSeqPaused.partyId,
      amount: '13000000',
      daysAgo: 9,
    });
    const pausedParentSeqId = randomUUID();
    await queryAdmin(
      `INSERT INTO ludy_email.sequence (org_id, id, name, topic_id, status)
       VALUES ($1, $2, 'Paused Nurture', $3, 'paused')`,
      [orgB.orgId, pausedParentSeqId, topicId],
    );
    await queryAdmin(
      `INSERT INTO ludy_email.sequence_enrollment (org_id, sequence_id, contact_point_id, status)
       VALUES ($1, $2, $3, 'active')`,
      [orgB.orgId, pausedParentSeqId, partyParentSeqPaused.contactPointId],
    );

    // PDPL erased party
    const partyErased = await orgB.createParty('Khách đã xóa dữ liệu', 'erased@beta.test');
    const dealErased = await orgB.createDeal({
      title: 'Cơ hội khách đã xóa',
      partyId: partyErased.partyId,
      amount: '9000000',
      daysAgo: 10,
    });
    await queryAdmin(
      'UPDATE ludy_kernel.party SET erased_at = now() WHERE org_id = $1 AND id = $2',
      [orgB.orgId, partyErased.partyId],
    );

    // 1. Stale list in Org B returns ONLY dealEligible and counts the 4 suppressed/paused deals.
    const listB = zDyStaleDealsListResult.parse(
      await rt.query<DyStaleDealsListResult>(
        'crm.dy_cskh.stale_deals_list',
        { scope: 'all' },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    );
    expect(listB.thresholdDays).toBe(5);
    expect(listB.emailGuardPaused).toBe(false);
    expect(listB.excludedSuppressedCount).toBe(4);
    expect(listB.items.map((i) => i.dealId)).toEqual([dealEligible]);
    expect(listB.items[0]?.priority).toBe('high');
    expect(listB.items[0]?.tags).toContain('stale-deal');
    expect(listB.items[0]?.tags).toContain('high-value');
    expect(listB.items.map((i) => i.dealId)).not.toContain(dealA);
    expect(listB.items.map((i) => i.dealId)).not.toContain(dealFresh);
    expect(listB.items.map((i) => i.dealId)).not.toContain(dealWon);
    expect(listB.items.map((i) => i.dealId)).not.toContain(dealLost);
    expect(listB.items.map((i) => i.dealId)).not.toContain(dealSuppressed);
    expect(listB.items.map((i) => i.dealId)).not.toContain(dealUnsub);
    expect(listB.items.map((i) => i.dealId)).not.toContain(dealSeqPaused);
    expect(listB.items.map((i) => i.dealId)).not.toContain(dealParentSeqPaused);
    expect(listB.items.map((i) => i.dealId)).not.toContain(dealErased);

    // 2. Cross-org deal_followup_source returns 404.
    expect(
      (
        await refusal(
          rt.query(
            'crm.dy_cskh.deal_followup_source',
            { dealId: dealA },
            { actor: asUser(orgB.owner), orgId: orgB.orgId },
          ),
        )
      ).status,
    ).toBe(404);

    // Empty dealIds array must be a no-op (never silently widen to all org deals).
    const emptyIdsTriage = zDyStaleDealsTriageResult.parse(
      await rt.execute<DyStaleDealsTriageResult>(
        'crm.dy_cskh.stale_deals_triage',
        { dealIds: [], force: true },
        { actor: asUser(orgB.member), orgId: orgB.orgId },
      ),
    );
    expect(emptyIdsTriage.triagedCount).toBe(0);
    expect(emptyIdsTriage.items).toEqual([]);

    // 3. Safe internal triage persists dy_stale_triage WITHOUT bumping deal.updated_at and is idempotent.
    const [beforeDeal] = await queryAdmin<{ updated_at: Date }>(
      'SELECT updated_at FROM ludy_crm.deal WHERE org_id = $1 AND id = $2',
      [orgB.orgId, dealEligible],
    );
    const triage1 = zDyStaleDealsTriageResult.parse(
      await rt.execute<DyStaleDealsTriageResult>(
        'crm.dy_cskh.stale_deals_triage',
        {},
        { actor: asUser(orgB.member), orgId: orgB.orgId },
      ),
    );
    expect(triage1.triagedCount).toBe(1);
    expect(triage1.skippedCount).toBe(0);
    expect(triage1.items[0]?.triage?.priority).toBe('high');

    const [afterDeal] = await queryAdmin<{ updated_at: Date; dy_stale_triage: unknown }>(
      'SELECT updated_at, dy_stale_triage FROM ludy_crm.deal WHERE org_id = $1 AND id = $2',
      [orgB.orgId, dealEligible],
    );
    expect(afterDeal?.updated_at.toISOString()).toBe(beforeDeal?.updated_at.toISOString());
    expect(afterDeal?.dy_stale_triage).not.toBeNull();

    // Second run is idempotent (0 writes, 1 skipped).
    const triage2 = zDyStaleDealsTriageResult.parse(
      await rt.execute<DyStaleDealsTriageResult>(
        'crm.dy_cskh.stale_deals_triage',
        {},
        { actor: asUser(orgB.member), orgId: orgB.orgId },
      ),
    );
    expect(triage2.triagedCount).toBe(0);
    expect(triage2.skippedCount).toBe(1);

    // Viewer & MCP cannot run triage (403).
    expect(
      (
        await refusal(
          rt.execute(
            'crm.dy_cskh.stale_deals_triage',
            {},
            { actor: asUser(orgB.viewer), orgId: orgB.orgId },
          ),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await refusal(
          rt.execute(
            'crm.dy_cskh.stale_deals_triage',
            {},
            { actor: orgB.ownerMcp, orgId: orgB.orgId },
          ),
        )
      ).status,
    ).toBe(403);

    // 4. Draft calls for closed/suppressed/erased/paused deals NEVER invoke the LLM!
    let llmCalls = 0;
    const countingAi = dyCskhAi(
      {
        draftDealFollowup: async () => {
          llmCalls += 1;
          return { kind: 'ok', subject: 'Should not run', draft: 'Should not run' };
        },
      },
      new DraftBudget(),
      new DraftBudget(),
      new DraftBudget(),
    );

    const wonRes = zDyDealFollowupDraftResult.parse(
      await draftDealFollowupForDeal(rt, countingAi, orgB.orgId, asUser(orgB.owner), {
        dealId: dealWon,
      }),
    );
    expect(wonRes.eligible).toBe(false);
    expect(wonRes.blockedReason).toBe('closed_deal');
    expect(wonRes.ai).toBe('closed_deal');
    expect(wonRes.draft).toBeNull();

    const lostRes = zDyDealFollowupDraftResult.parse(
      await draftDealFollowupForDeal(rt, countingAi, orgB.orgId, asUser(orgB.owner), {
        dealId: dealLost,
      }),
    );
    expect(lostRes.blockedReason).toBe('closed_deal');

    const supRes = zDyDealFollowupDraftResult.parse(
      await draftDealFollowupForDeal(rt, countingAi, orgB.orgId, asUser(orgB.owner), {
        dealId: dealSuppressed,
      }),
    );
    expect(supRes.blockedReason).toBe('suppressed');

    const unsubRes = zDyDealFollowupDraftResult.parse(
      await draftDealFollowupForDeal(rt, countingAi, orgB.orgId, asUser(orgB.owner), {
        dealId: dealUnsub,
      }),
    );
    expect(unsubRes.blockedReason).toBe('suppressed');

    const seqPausedRes = zDyDealFollowupDraftResult.parse(
      await draftDealFollowupForDeal(rt, countingAi, orgB.orgId, asUser(orgB.owner), {
        dealId: dealSeqPaused,
      }),
    );
    expect(seqPausedRes.blockedReason).toBe('guard_paused');

    const parentSeqPausedRes = zDyDealFollowupDraftResult.parse(
      await draftDealFollowupForDeal(rt, countingAi, orgB.orgId, asUser(orgB.owner), {
        dealId: dealParentSeqPaused,
      }),
    );
    expect(parentSeqPausedRes.blockedReason).toBe('guard_paused');

    const erasedRes = zDyDealFollowupDraftResult.parse(
      await draftDealFollowupForDeal(rt, countingAi, orgB.orgId, asUser(orgB.owner), {
        dealId: dealErased,
      }),
    );
    expect(erasedRes.blockedReason).toBe('suppressed');
    expect(erasedRes.partyEmail).toBeNull();
    expect(llmCalls).toBe(0);

    // 5. Org-level #13305 Email sequence pause guard pauses list, triage, and eligible deal drafting.
    await queryAdmin(
      `INSERT INTO ludy_email.marketing_setting (org_id, guard_paused_at, guard_pause_reason)
       VALUES ($1, now(), 'complaint_rate')
       ON CONFLICT (org_id) DO UPDATE SET guard_paused_at = now(), guard_pause_reason = 'complaint_rate'`,
      [orgB.orgId],
    );

    const pausedList = zDyStaleDealsListResult.parse(
      await rt.query<DyStaleDealsListResult>(
        'crm.dy_cskh.stale_deals_list',
        {},
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    );
    expect(pausedList.emailGuardPaused).toBe(true);
    expect(pausedList.items).toEqual([]);

    const pausedTriage = zDyStaleDealsTriageResult.parse(
      await rt.execute<DyStaleDealsTriageResult>(
        'crm.dy_cskh.stale_deals_triage',
        { force: true },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    );
    expect(pausedTriage.emailGuardPaused).toBe(true);
    expect(pausedTriage.triagedCount).toBe(0);

    const pausedDraft = zDyDealFollowupDraftResult.parse(
      await draftDealFollowupForDeal(rt, countingAi, orgB.orgId, asUser(orgB.owner), {
        dealId: dealEligible,
      }),
    );
    expect(pausedDraft.eligible).toBe(false);
    expect(pausedDraft.blockedReason).toBe('guard_paused');
    expect(pausedDraft.ai).toBe('guard_paused');
    expect(llmCalls).toBe(0);
  });

  it('enforces metered AI drafting, fail-closed anti-fabrication guard, AI-off/kill-switch/budget fallback, and ZERO outbound sends', async () => {
    const org = await setupOrg('drafts');
    const party = await org.createParty('Anh Khoa', 'khoa@drafts.test');
    const dealId = await org.createDeal({
      title: 'Gói Phần Mềm Kế Toán',
      partyId: party.partyId,
      amount: '15000000',
      currency: 'VND',
      daysAgo: 7,
    });

    // 1. Metered AI success records `crm.deal_followup_draft` usage and returns grounded subject + draft.
    const meteredFeatures: string[] = [];
    const okMeter: AiMeter = {
      admit: async () => {},
      record: async (call) => {
        meteredFeatures.push(call.feature);
      },
    };
    const aiOk = dyCskhAi(
      {
        draftDealFollowup: (input) =>
          draftDealFollowupWithDy(STUB_AI_CONFIG, input, {
            generator: async () => ({
              output: {
                subject: 'Trao đổi tiếp về Gói Phần Mềm Kế Toán',
                draft:
                  'Chào Anh Khoa, bên mình hỏi thăm tiến độ Gói Phần Mềm Kế Toán sau 7 ngày. Anh có cần bên mình gửi thêm tài liệu không ạ?',
              },
              usage: { inputTokens: 150, outputTokens: 50 },
            }),
          }),
      },
      new DraftBudget(),
      new DraftBudget(),
      new DraftBudget(),
    );

    const aiRes = zDyDealFollowupDraftResult.parse(
      await withAiScope({ orgId: org.orgId, meter: okMeter }, () =>
        draftDealFollowupForDeal(rt, aiOk, org.orgId, asUser(org.owner), {
          dealId,
          channel: 'email',
          locale: 'vi',
        }),
      ),
    );
    expect(aiRes.ai).toBe('used');
    expect(aiRes.tainted).toBe(true);
    expect(aiRes.eligible).toBe(true);
    expect(aiRes.subject).toContain('Gói Phần Mềm Kế Toán');
    expect(aiRes.draft).toContain('7 ngày');
    expect(meteredFeatures).toEqual(['crm.deal_followup_draft']);

    // 1b. Model leaking unquoted internal pipeline deal.amount (no sent quote) is refused fail-closed.
    const aiLeakInternalAmount = dyCskhAi(
      {
        draftDealFollowup: (input) =>
          draftDealFollowupWithDy(STUB_AI_CONFIG, input, {
            generator: async () => ({
              output: {
                subject: 'Trao đổi tiếp về Gói Phần Mềm Kế Toán',
                draft:
                  'Chào Anh Khoa, bên mình hỏi thăm Gói Phần Mềm Kế Toán trị giá 15.000.000 VND sau 7 ngày.',
              },
              usage: { inputTokens: 120, outputTokens: 45 },
            }),
          }),
      },
      new DraftBudget(),
      new DraftBudget(),
      new DraftBudget(),
    );
    const leakedAmountRes = zDyDealFollowupDraftResult.parse(
      await withAiScope({ orgId: org.orgId, meter: okMeter }, () =>
        draftDealFollowupForDeal(rt, aiLeakInternalAmount, org.orgId, asUser(org.owner), {
          dealId,
          channel: 'email',
          locale: 'vi',
        }),
      ),
    );
    expect(leakedAmountRes.ai).toBe('refused');
    expect(leakedAmountRes.tainted).toBe(false);
    expect(leakedAmountRes.draft).not.toContain('15.000.000 VND');

    // 2. Model fabricating an ungrounded discount is rejected fail-closed and falls back to deterministic template!
    const aiFabricated = dyCskhAi(
      {
        draftDealFollowup: (input) =>
          draftDealFollowupWithDy(STUB_AI_CONFIG, input, {
            generator: async () => ({
              output: {
                subject: 'Ưu đãi giảm giá 50%',
                draft: 'Bên mình giảm giá 50% còn 7.500.000 VND cho Anh Khoa nhé!',
              },
              usage: { inputTokens: 100, outputTokens: 40 },
            }),
          }),
      },
      new DraftBudget(),
      new DraftBudget(),
      new DraftBudget(),
    );

    const refusedRes = zDyDealFollowupDraftResult.parse(
      await withAiScope({ orgId: org.orgId, meter: okMeter }, () =>
        draftDealFollowupForDeal(rt, aiFabricated, org.orgId, asUser(org.owner), {
          dealId,
          channel: 'email',
          locale: 'vi',
        }),
      ),
    );
    expect(refusedRes.ai).toBe('refused');
    expect(refusedRes.tainted).toBe(false);
    expect(refusedRes.draft).toContain('Gói Phần Mềm Kế Toán');
    expect(refusedRes.draft).not.toContain('15.000.000 VND');
    expect(refusedRes.draft).not.toContain('50%');

    // 3. AI off (reader: null) returns deterministic VI/EN template.
    const aiOff = dyCskhAi(null, new DraftBudget(), new DraftBudget(), new DraftBudget());
    const offEn = zDyDealFollowupDraftResult.parse(
      await draftDealFollowupForDeal(rt, aiOff, org.orgId, asUser(org.owner), {
        dealId,
        channel: 'chat',
        locale: 'en',
      }),
    );
    expect(offEn.ai).toBe('off');
    expect(offEn.tainted).toBe(false);
    expect(offEn.subject).toBeNull();
    expect(offEn.draft).toContain('Gói Phần Mềm Kế Toán');

    // 4. Budget exhaustion falls back cleanly without throwing.
    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('org', null);
      },
      record: async () => {},
    };
    const budgetRes = zDyDealFollowupDraftResult.parse(
      await withAiScope({ orgId: org.orgId, meter: exhaustedMeter }, () =>
        draftDealFollowupForDeal(rt, aiOk, org.orgId, asUser(org.owner), {
          dealId,
          channel: 'email',
          locale: 'vi',
        }),
      ),
    );
    expect(budgetRes.ai).toBe('budget');
    expect(budgetRes.tainted).toBe(false);
    expect(budgetRes.draft).toContain('Gói Phần Mềm Kế Toán');
    expect(budgetRes.draft).not.toContain('15.000.000 VND');

    // 5. Org kill-switch disables AI and serves deterministic fallback.
    await queryAdmin(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
       VALUES ($1, 'module', 'crm', 'incident', $2)`,
      [org.orgId, org.owner],
    );
    const killRes = zDyDealFollowupDraftResult.parse(
      await draftDealFollowupForDeal(rt, aiOk, org.orgId, asUser(org.owner), {
        dealId,
        channel: 'email',
        locale: 'vi',
      }),
    );
    expect(killRes.ai).toBe('off');
    expect(killRes.tainted).toBe(false);
    expect(killRes.draft).toContain('Gói Phần Mềm Kế Toán');
    expect(killRes.draft).not.toContain('15.000.000 VND');

    // 6. ZERO outbound messages created anywhere (strictly human-in-the-loop).
    const [mailCount] = await queryAdmin<{ count: string }>(
      'SELECT count(*)::text AS count FROM ludy_kernel.mail_message WHERE org_id = $1',
      [org.orgId],
    );
    const [outMsgCount] = await queryAdmin<{ count: string }>(
      "SELECT count(*)::text AS count FROM ludy_kernel.conversation_message WHERE org_id = $1 AND direction = 'out'",
      [org.orgId],
    );
    expect(Number(mailCount?.count ?? 0)).toBe(0);
    expect(Number(outMsgCount?.count ?? 0)).toBe(0);
  });

  it('worker sweep auto-triages 6-day-idle deals and deals with an existing open next step, while blocking non-worker callers', async () => {
    const org = await setupOrg('worker-sweep');
    const pSixDay = await org.createParty('Anh Hùng 6 ngày', 'hung6d@example.com');
    const pWithStep = await org.createParty('Chị Mai có next step', 'maistep@example.com');

    // 6-day-idle deal: past default 5-day Dy threshold, outside #2381 7-day deal_stale_orgs window.
    const dealSixDay = await org.createDeal({
      title: 'Gói CRM 6 ngày chưa phản hồi',
      partyId: pSixDay.partyId,
      daysAgo: 6,
      amount: '8000000',
    });

    // 10-day-idle deal that ALREADY has an open deal_next_step (skipped by deal_stale_orgs).
    const dealWithOpenStep = await org.createDeal({
      title: 'Gói ERP đã có bước tiếp theo',
      partyId: pWithStep.partyId,
      daysAgo: 10,
      amount: '18000000',
    });
    await queryAdmin(
      `INSERT INTO ludy_crm.deal_next_step (org_id, deal_id, reason, assignee_user_id, since_on, status)
       VALUES ($1, $2, 'no_activity', $3, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 10, 'open')`,
      [org.orgId, dealWithOpenStep, org.owner],
    );

    // Non-worker role (ludy_app) is refused with 42501 when calling ludy_crm.dy_stale_deal_orgs directly.
    await expect(
      appPoolRef.query('SELECT org_id FROM ludy_crm.dy_stale_deal_orgs(NULL, 50)'),
    ).rejects.toMatchObject({ code: '42501' });

    const workerDb = createDb(workerPoolRef);
    const workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...emailQueries],
    });

    const sweep = await sweepDyStaleDealTriage({ runtime: workerRt, workerDb });
    expect(sweep.orgs).toBeGreaterThanOrEqual(1);
    expect(sweep.triaged).toBeGreaterThanOrEqual(2);

    const rows = await queryAdmin<{ id: string; dy_stale_triage: { priority?: string; idleDays?: number } | null }>(
      `SELECT id, dy_stale_triage FROM ludy_crm.deal WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [org.orgId, [dealSixDay, dealWithOpenStep]],
    );
    const byId = new Map(rows.map((r) => [r.id, r.dy_stale_triage]));
    expect(byId.get(dealSixDay)?.idleDays).toBeGreaterThanOrEqual(5);
    expect(byId.get(dealWithOpenStep)?.priority).toBe('high');

    const [auditBefore] = await queryAdmin<{ count: string }>(
      `SELECT count(*)::text AS count FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.dy_cskh.stale_deals_triage'`,
      [org.orgId],
    );
    expect(Number(auditBefore?.count ?? 0)).toBe(1);

    // Re-running sweep skips the up-to-date org without writing another audit_event row.
    const secondSweep = await sweepDyStaleDealTriage({ runtime: workerRt, workerDb });
    expect(secondSweep.triaged).toBe(0);
    const [auditAfter] = await queryAdmin<{ count: string }>(
      `SELECT count(*)::text AS count FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.dy_cskh.stale_deals_triage'`,
      [org.orgId],
    );
    expect(Number(auditAfter?.count ?? 0)).toBe(1);
  });

  it('does not fail open on suppression for channel_access-restricted members and converges > 500 stale deals', async () => {
    const org = await setupOrg('restricted-and-500');

    // 1. Channel-restricted member suppression invariant:
    // Party has NO party.email and NO contact_point; its ONLY email is on an email conversation
    // attached to a restricted channel that `org.member` has no channel_access to.
    const allowedConnId = randomUUID();
    const restrictedConnId = randomUUID();
    await queryAdmin(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES
         ($1, $2, 'facebook', 'fb-allowed', 'Allowed Page', $4),
         ($1, $3, 'email', 'mail-restricted', 'Restricted Inbox', $4)`,
      [org.orgId, allowedConnId, restrictedConnId, org.owner],
    );
    await queryAdmin(
      `INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by)
       VALUES ($1, $2, $3, $4)`,
      [org.orgId, org.member, allowedConnId, org.owner],
    );

    const pHiddenSuppressed = await org.createParty('Khách ẩn trên kênh email', null);
    const suppressedEmail = 'hidden-suppressed@example.com';
    const identityId = randomUUID();
    await queryAdmin(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'email', $3, 'Hidden Email', $4)`,
      [org.orgId, identityId, suppressedEmail, pHiddenSuppressed.partyId],
    );
    await queryAdmin(
      `INSERT INTO ludy_kernel.conversation (org_id, channel_connection_id, kind, external_thread_id, identity_id, party_id)
       VALUES ($1, $2, 'direct', 'thread-hidden-1', $3, $4)`,
      [org.orgId, restrictedConnId, identityId, pHiddenSuppressed.partyId],
    );
    await queryAdmin(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash($2), 'followup', 'hard_bounce')`,
      [org.orgId, suppressedEmail],
    );

    const dealHiddenSuppressed = await org.createDeal({
      title: 'Cơ hội kênh email bị chặn',
      partyId: pHiddenSuppressed.partyId,
      ownerUserId: org.member,
      daysAgo: 8,
    });
    const pNormal = await org.createParty('Khách bình thường', 'normal@example.com');
    const dealVisible = await org.createDeal({
      title: 'Cơ hội hợp lệ cần bám sát',
      partyId: pNormal.partyId,
      ownerUserId: org.owner,
      daysAgo: 8,
    });

    // Owner sees every email channel under caller RLS: excludes dealHiddenSuppressed while keeping dealVisible.
    const ownerList = zDyStaleDealsListResult.parse(
      await listStaleDealsForWorkspace(rt, org.orgId, asUser(org.owner), {
        scope: 'all',
        limit: 20,
      }),
    );
    expect(ownerList.items.map((i) => i.dealId)).toContain(dealVisible);
    expect(ownerList.items.map((i) => i.dealId)).not.toContain(dealHiddenSuppressed);
    expect(ownerList.excludedSuppressedCount).toBe(1);

    const aiNoCall = dyCskhAi(null, new DraftBudget(), new DraftBudget(), new DraftBudget());
    const ownerVisibleDraft = zDyDealFollowupDraftResult.parse(
      await draftDealFollowupForDeal(rt, aiNoCall, org.orgId, asUser(org.owner), {
        dealId: dealVisible,
      }),
    );
    expect(ownerVisibleDraft.eligible).toBe(true);
    expect(ownerVisibleDraft.blockedReason).toBeNull();

    const ownerHiddenDraft = zDyDealFollowupDraftResult.parse(
      await draftDealFollowupForDeal(rt, aiNoCall, org.orgId, asUser(org.owner), {
        dealId: dealHiddenSuppressed,
      }),
    );
    expect(ownerHiddenDraft.eligible).toBe(false);
    expect(ownerHiddenDraft.blockedReason).toBe('suppressed');

    // Channel-restricted member lacks read access to the org's email channel while live suppressions exist -> fails closed.
    const restrictedList = zDyStaleDealsListResult.parse(
      await listStaleDealsForWorkspace(rt, org.orgId, asUser(org.member), {
        scope: 'all',
        limit: 20,
      }),
    );
    expect(restrictedList.items.map((i) => i.dealId)).not.toContain(dealHiddenSuppressed);
    expect(restrictedList.excludedSuppressedCount).toBeGreaterThanOrEqual(1);

    const restrictedTriage = zDyStaleDealsTriageResult.parse(
      await triageStaleDealsForWorkspace(rt, org.orgId, asUser(org.member), {}),
    );
    expect(restrictedTriage.items.map((i) => i.dealId)).not.toContain(dealHiddenSuppressed);
    const [hiddenTriageRow] = await queryAdmin<{ dy_stale_triage: unknown }>(
      `SELECT dy_stale_triage FROM ludy_crm.deal WHERE org_id = $1 AND id = $2`,
      [org.orgId, dealHiddenSuppressed],
    );
    expect(hiddenTriageRow?.dy_stale_triage).toBeNull();

    const restrictedDraft = zDyDealFollowupDraftResult.parse(
      await draftDealFollowupForDeal(rt, aiNoCall, org.orgId, asUser(org.member), {
        dealId: dealHiddenSuppressed,
      }),
    );
    expect(restrictedDraft.eligible).toBe(false);
    expect(restrictedDraft.blockedReason).toBe('suppressed');

    // 2. Large backlog convergence (> 500 eligible stale deals):
    // Insert 510 open stale deals in bulk and verify worker sweep triages ALL 510 past the 500-row scan cap.
    const bulkParty = await org.createParty('Khách hàng loạt 510', 'bulk510@example.com');
    await queryAdmin(
      `INSERT INTO ludy_crm.deal (
         org_id, id, party_id, title, amount, currency, stage_id, sort_key,
         owner_user_id, created_by, created_at, updated_at
       )
       SELECT
         $1::uuid,
         ludy_kernel.uuid_v7(),
         $2::uuid,
         'Bulk stale deal #' || g,
         2500000,
         'VND',
         $3::uuid,
         'z' || lpad(g::text, 6, '0'),
         $4::uuid,
         $4::uuid,
         now() - make_interval(days => 6 + (g % 8)),
         now() - make_interval(days => 6 + (g % 8))
       FROM generate_series(1, 510) AS g`,
      [org.orgId, bulkParty.partyId, org.openStage.id, org.owner],
    );

    const workerDb = createDb(workerPoolRef);
    const workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...emailQueries],
    });

    const firstSweep = await sweepDyStaleDealTriage({ runtime: workerRt, workerDb });
    expect(firstSweep.triaged).toBeGreaterThanOrEqual(510);

    const [untriagedRow] = await queryAdmin<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM ludy_crm.deal
       WHERE org_id = $1 AND party_id = $2 AND dy_stale_triage IS NULL`,
      [org.orgId, bulkParty.partyId],
    );
    expect(Number(untriagedRow?.count ?? -1)).toBe(0);

    const [auditBefore] = await queryAdmin<{ count: string }>(
      `SELECT count(*)::text AS count FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.dy_cskh.stale_deals_triage'`,
      [org.orgId],
    );
    const secondSweep = await sweepDyStaleDealTriage({ runtime: workerRt, workerDb });
    expect(secondSweep.triaged).toBe(0);
    const [auditAfter] = await queryAdmin<{ count: string }>(
      `SELECT count(*)::text AS count FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.dy_cskh.stale_deals_triage'`,
      [org.orgId],
    );
    expect(Number(auditAfter?.count ?? -1)).toBe(Number(auditBefore?.count ?? 0));
  });
});
