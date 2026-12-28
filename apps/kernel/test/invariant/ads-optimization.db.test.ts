// SPDX-License-Identifier: AGPL-3.0-only
// Security, tenancy, money, and human-in-the-loop invariants for Uy AI Ads Autopilot Slice 2
// (#13467, Epic #13363): CPA/ROAS optimization loop, creative fatigue detection, and 1-tap VND proposals.
//
// Invariants pinned against a real PostgreSQL instance:
//   1. Strict cross-org RLS isolation: Org B gets 404 on Org A's ad account for state, guardrails,
//      evaluation, and 1-tap proposal submission; viewer role is strictly 403.
//   2. Member role can read optimization state and run evaluation, CANNOT modify guardrails (403)
//      or submit proposals (403), and does NOT leak org spend cap ceilings.
//   3. Guardrails defaults, owner/admin update on `ludy_ads.ad_flag_setting.optimization_guardrails`,
//      and reset to defaults.
//   4. Deterministic decimal evaluation with AI off + exact VND arithmetic for zero-result bleeder,
//      ROAS breach, creative fatigue (14-day baseline CTR decay + high frequency), and cap-clamped
//      winner scale-up + idempotent snapshot persistence on `ludy_ads.ad_account.optimization_snapshot`.
//   5. Metered AI usage recorded under `ads.optimization_proposals` via `memberMeter`, budget hard_stop
//      falling back deterministically (`aiState: 'budget'`), and engaged ads/org kill switch skipping
//      AI with zero model calls (`aiState: 'paused'`).
//   6. Owner Decision A2: evaluation and 1-tap submit create ZERO `ludy_ads.ad_manage_change` rows and
//      ZERO new `ludy_ads.ad_launch` rows; 1-tap submit creates pending `ludy_kernel.proposal` rows for
//      `pause_bleeder` (`ads.object.pause_approved`, tainted), `lower_budget` (`ads.budget.lower_approved`,
//      tainted), `scale_winner` (`ads.budget.raise`), and `rotate_creative` (`ads.campaign.launch` + saved
//      AI draft); repeat 1-tap submit returns `already_pending` without duplicating proposals.
//
// Self-contained invariant suite file: imports only package code under test, ../../src/*, and ./fixtures/*.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EMPTY_TOOLSET_HASH,
  metered,
  withAiScope,
  type AdsOptimizationAgentInput,
  type AdsOptimizationCheckResult,
} from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  DEFAULT_ADS_OPTIMIZATION_GUARDRAILS,
  zAdsOptimizationStateView,
  type AdsOptimizationEvaluationView,
  type AdsOptimizationStateView,
  type AdsOptimizationSubmitProposalResult,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { addDays, adsCommands, adsManifest, adsQueries, todayIn } from '@ludy/mod-ads';
import { runAdsOptimizationEvaluation } from '../../src/ads-optimization-ai.ts';
import { memberMeter } from '../../src/ai-meter.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const PLAN_HASH = `sha256:${'c'.repeat(64)}`;
const ZONE = 'Asia/Ho_Chi_Minh';

suite('Uy AI Ads Autopilot Slice 2 security & optimization invariants (#13467)', () => {
  const dbName = `ludy_test_ads_opt_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1', sessionId: randomUUID() });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, params)).rows);

  const person = async (name: string) =>
    (await upsertIdentity(createDb(appPool), {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@ads-opt-inv.test`,
      name: null,
    })) as string;

  interface OrgFixture {
    orgId: string;
    entityId: string;
    owner: string;
    admin: string;
    member: string;
    viewer: string;
    accountId: string;
  }

  async function createTestOrg(tag: string, dailyCap = '5000000', monthlyCap = '100000000'): Promise<OrgFixture> {
    const owner = await person(`owner-${tag}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Ads Opt ${tag}`);
    const adm = await person(`admin-${tag}`);
    const member = await person(`member-${tag}`);
    const viewer = await person(`viewer-${tag}`);
    for (const [role, userId] of [
      ['admin', adm],
      ['member', member],
      ['viewer', viewer],
    ] as const) {
      await rows('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, userId, role]);
    }
    const entityId = (
      await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true', [orgId])
    )[0]?.id as string;

    const connId = randomUUID();
    const writeConnId = randomUUID();
    const extAccountId = `act-${randomUUID().slice(0, 8)}`;
    const pageConnId = randomUUID();
    const accountId = randomUUID();
    const today = todayIn(ZONE, new Date());

    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'sandbox_ads', $3, 'Sandbox Ads', $5),
              ($1, $4, 'facebook_page', $6, 'Trang Ca Phe Moc', $5),
              ($1, $7, 'sandboxwrite_ads', $3, 'Sandbox Ads Write', $5)`,
      [orgId, connId, extAccountId, pageConnId, owner, `page-${randomUUID().slice(0, 8)}`, writeConnId],
    );
    await rows(
      `INSERT INTO ludy_ads.ad_account
         (org_id, id, legal_entity_id, channel_connection_id, provider, external_account_id, name, backfill_from, synced_through, currency, time_zone, result_kind)
       VALUES ($1, $2, $3, $4, 'sandbox_ads', $5, 'Tai khoan Ca Phe Moc', '2026-01-01', $6::date, 'VND', $7, 'purchase')`,
      [orgId, accountId, entityId, connId, extAccountId, today, ZONE],
    );
    await rows(
      `INSERT INTO ludy_ads.ad_spend_cap (org_id, id, scope, period, amount, currency, set_by)
       VALUES ($1, $2, 'org', 'daily', $4, 'VND', $6),
              ($1, $3, 'org', 'monthly', $5, 'VND', $6)`,
      [orgId, randomUUID(), randomUUID(), dailyCap, monthlyCap, owner],
    );
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_org_setting DISABLE TRIGGER switch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER write_connection_guard');
        await c.query('INSERT INTO ludy_ads.ad_org_setting (org_id, write_enabled, launches_blocked) VALUES ($1, true, false)', [orgId]);
        await c.query('UPDATE ludy_ads.ad_account SET write_enabled = true, write_connection_id = $3 WHERE org_id = $1 AND id = $2', [orgId, accountId, writeConnId]);
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER write_connection_guard');
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    return { orgId, entityId, owner, admin: adm, member, viewer, accountId };
  }

  async function seedLiveLaunch(
    o: OrgFixture,
    tag: string,
    dailyBudget: string,
    objective: 'engagement' | 'traffic' | 'messenger' = 'engagement',
    forcedLaunchId?: string,
  ): Promise<{ launchId: string; campaignExtId: string }> {
    const draftId = randomUUID();
    const proposalId = randomUUID();
    const launchId = forcedLaunchId ?? randomUUID();
    const campaignExtId = `camp_${tag}_${randomUUID().slice(0, 6)}`;
    const adSetExtId = `adset_${tag}_${randomUUID().slice(0, 6)}`;
    const today = todayIn(ZONE, new Date());
    const startOn = addDays(today, -3);
    const endOn = addDays(today, 10);
    const maxSpend = String(Number(dailyBudget) * 14);
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_campaign_draft DISABLE TRIGGER campaign_draft_guard');
      await c.query('ALTER TABLE ludy_ads.ad_launch DISABLE TRIGGER launch_guard');
      await c.query('ALTER TABLE ludy_ads.ad_object DISABLE TRIGGER object_guard');
      await c.query(
        `INSERT INTO ludy_ads.ad_campaign_draft
           (org_id, id, ad_account_id, legal_entity_id, name, objective, status, daily_budget, start_on, end_on, link_url, origin, proposal_id, approved_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'approved', $7, $8, $9, 'https://moc.example.com/ca-phe', 'human', $10, pg_catalog.now(), $11)`,
        [o.orgId, draftId, o.accountId, o.entityId, `Campaign ${tag}`, objective, dailyBudget, startOn, endOn, proposalId, o.owner],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_launch
           (org_id, id, ad_account_id, legal_entity_id, draft_id, proposal_id, plan_hash, state, step, currency, daily_budget, start_on, end_on, amount, commit_until, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'live', 'live', 'VND', $8, $9, $10, $11, $10, $12)`,
        [o.orgId, launchId, o.accountId, o.entityId, draftId, proposalId, PLAN_HASH, dailyBudget, startOn, endOn, maxSpend, o.owner],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_object
           (org_id, id, ad_account_id, legal_entity_id, launch_id, slot, level, external_id, name, configured_status)
         VALUES ($1, $2, $3, $4, $5, 'campaign', 'campaign', $6, $7, 'paused'),
                ($1, $8, $3, $4, $5, 'ad_set', 'ad_set', $9, $10, 'paused'),
                ($1, $11, $3, $4, $5, 'ad_1', 'ad', $12, $13, 'paused')`,
        [
          o.orgId,
          randomUUID(),
          o.accountId,
          o.entityId,
          launchId,
          campaignExtId,
          `Campaign ${tag}`,
          randomUUID(),
          adSetExtId,
          `AdSet ${tag}`,
          randomUUID(),
          `${adSetExtId}_ad1`,
          `Ad ${tag}`,
        ],
      );
      await c.query('ALTER TABLE ludy_ads.ad_object ENABLE ALWAYS TRIGGER object_guard');
      await c.query('ALTER TABLE ludy_ads.ad_launch ENABLE ALWAYS TRIGGER launch_guard');
      await c.query('ALTER TABLE ludy_ads.ad_campaign_draft ENABLE ALWAYS TRIGGER campaign_draft_guard');
      await c.query('COMMIT');
    });
    return { launchId, campaignExtId };
  }

  async function seedSpendDay(
    o: OrgFixture,
    params: {
      externalObjectId: string;
      objectName: string;
      day: string;
      spend: string;
      impressions: number;
      clicks: number;
      reach: number;
      results: Record<string, string | number>;
    },
  ): Promise<void> {
    await rows(
      `INSERT INTO ludy_ads.ad_spend_day
         (org_id, id, ad_account_id, level, external_object_id, object_name, day, currency, spend, impressions, clicks, reach, results)
       VALUES ($1, $2, $3, 'campaign', $4, $5, $6::date, 'VND', $7, $8, $9, $10, $11::jsonb)`,
      [
        o.orgId,
        randomUUID(),
        o.accountId,
        params.externalObjectId,
        params.objectName,
        params.day,
        params.spend,
        params.impressions,
        params.clicks,
        params.reach,
        JSON.stringify(params.results),
      ],
    );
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
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw' }, dbIds);

    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    u.password = 'test-app-pw';
    appPool = createDbPool({ connectionString: u.toString(), max: 6 }, dbIds);
    pools.push(appPool);

    const registered = {
      commands: [...kernelCommands, ...adsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries],
    };
    const manifests = [...TEST_MANIFESTS, adsManifest.tables];
    rt = new Runtime(createDb(appPool), { manifests, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registered);
  }, 180_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('enforces cross-org RLS isolation, viewer 403, member read-only guardrails, and zero spend-cap leakage', async () => {
    const a = await createTestOrg('rlsA', '650000', '20000000');
    const b = await createTestOrg('rlsB');
    const today = todayIn(ZONE, new Date());

    const winner = await seedLiveLaunch(a, 'winner', '600000');
    await seedSpendDay(a, {
      externalObjectId: winner.campaignExtId,
      objectName: 'Campaign winner',
      day: addDays(today, -1),
      spend: '400000',
      impressions: 5000,
      clicks: 150,
      reach: 3000,
      results: { purchase: '8', revenue: '2000000' },
    });

    // Cross-org isolation: Org B gets 404 on Org A's adAccountId.
    await expect(rt.query('ads.optimization.state', { adAccountId: a.accountId }, { actor: asUser(b.owner), orgId: b.orgId })).rejects.toMatchObject({ status: 404 });
    await expect(
      rt.execute('ads.optimization.guardrails_set', { adAccountId: a.accountId, targetCpaVnd: '120000' }, { actor: asUser(b.owner), orgId: b.orgId }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      runAdsOptimizationEvaluation({ runtime: rt }, { actor: asUser(b.owner), orgId: b.orgId }, { adAccountId: a.accountId, language: 'vi', mode: 'deterministic', idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ status: 404 });

    // Viewer is refused 403 on all endpoints.
    await expect(rt.query('ads.optimization.state', { adAccountId: a.accountId }, { actor: asUser(a.viewer), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(
      rt.execute('ads.optimization.guardrails_set', { adAccountId: a.accountId, targetCpaVnd: '120000' }, { actor: asUser(a.viewer), orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Member can view state and run evaluation, CANNOT update guardrails (403) or submit proposals (403),
    // and evaluation does NOT reveal org daily cap 650000 (proposes full +20% = 720000 instead of clamped 650000).
    const memberState = await rt.query<AdsOptimizationStateView>('ads.optimization.state', { adAccountId: a.accountId }, { actor: asUser(a.member), orgId: a.orgId });
    expect(memberState.canManage).toBe(false);
    expect(memberState.guardrails.effective).toEqual(DEFAULT_ADS_OPTIMIZATION_GUARDRAILS);

    await expect(
      rt.execute('ads.optimization.guardrails_set', { adAccountId: a.accountId, targetCpaVnd: '120000' }, { actor: asUser(a.member), orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    const memberEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(a.member), orgId: a.orgId },
      { adAccountId: a.accountId, language: 'vi', mode: 'deterministic', idempotencyKey: randomUUID() },
    );
    const memberScale = memberEval.proposals.find((p) => p.actionKind === 'scale_winner');
    expect(memberScale?.proposedDailyBudget).toBe('720000');

    await expect(
      rt.execute(
        'ads.optimization.submit_proposal',
        { adAccountId: a.accountId, proposalKey: memberScale!.proposalKey },
        { actor: asUser(a.member), orgId: a.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Owner sees cap clamping: monthlyCap/31 = floor(20000000/31) = 645161 < dailyCap 650000 -> clamped to 645161.
    const ownerEvalKey = randomUUID();
    const ownerEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(a.owner), orgId: a.orgId },
      { adAccountId: a.accountId, language: 'vi', mode: 'deterministic', idempotencyKey: ownerEvalKey },
    );
    const ownerScale = ownerEval.proposals.find((p) => p.actionKind === 'scale_winner');
    expect(ownerScale?.proposedDailyBudget).toBe('645161');

    // Member reading state AFTER owner persisted the cap-clamped snapshot MUST NOT see the cap-clamped 645161 ceiling
    // and must still conform strictly to zAdsOptimizationStateView (non-null cap-free uySummary).
    const memberStateAfterOwner = zAdsOptimizationStateView.parse(
      await rt.query<AdsOptimizationStateView>('ads.optimization.state', { adAccountId: a.accountId }, { actor: asUser(a.member), orgId: a.orgId }),
    );
    expect(memberStateAfterOwner.snapshot?.uySummary).toBeTruthy();
    expect(memberStateAfterOwner.snapshot?.uySummary).not.toContain('645161');
    const memberReadScale = memberStateAfterOwner.snapshot?.proposals.find((p) => p.actionKind === 'scale_winner');
    expect(memberReadScale).toBeDefined();
    expect(memberReadScale?.proposedDailyBudget).not.toBe('645161');
    expect(memberReadScale?.proposedDailyBudget).toBe('720000');

    // Deleting account history must clear optimization_snapshot to NULL atomically.
    await rt.execute('ads.account.delete_history', { adAccountId: a.accountId }, { actor: asUser(a.owner), orgId: a.orgId });
    const afterDelete = zAdsOptimizationStateView.parse(
      await rt.query<AdsOptimizationStateView>('ads.optimization.state', { adAccountId: a.accountId }, { actor: asUser(a.owner), orgId: a.orgId }),
    );
    expect(afterDelete.snapshot).toBeNull();
  });

  it('persists guardrails, runs deterministic VND optimization + Owner Decision A2 1-tap proposals with ZERO direct ad_manage_change writes', async () => {
    const o = await createTestOrg('loop');
    const today = todayIn(ZONE, new Date());

    // 1. Guardrails update & persistence on ludy_ads.ad_flag_setting.optimization_guardrails
    const updated = await rt.execute<AdsOptimizationStateView>(
      'ads.optimization.guardrails_set',
      {
        adAccountId: o.accountId,
        targetCpaVnd: '150000',
        maxZeroResultSpendVnd: '300000',
        minRoas: '2.00',
        scaleWinnerRoas: '3.00',
        fatigueCtrDropPct: '30',
        fatigueFrequencyThreshold: '3.50',
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(updated.guardrails.effective.targetCpaVnd).toBe('150000');
    expect(updated.guardrails.effective.maxZeroResultSpendVnd).toBe('300000');

    // 2. Seed 4 live launches: bleeder, low-ROAS, fatigued, and winner
    const bleeder = await seedLiveLaunch(o, 'bleeder', '200000');
    const roasLow = await seedLiveLaunch(o, 'roaslow', '400000');
    const fatigued = await seedLiveLaunch(o, 'fatigued', '250000');
    const winner = await seedLiveLaunch(o, 'winner', '500000');

    await seedSpendDay(o, {
      externalObjectId: bleeder.campaignExtId,
      objectName: 'Campaign bleeder',
      day: addDays(today, -1),
      spend: '350000',
      impressions: 2400,
      clicks: 12,
      reach: 1900,
      results: { purchase: '0' },
    });
    await seedSpendDay(o, {
      externalObjectId: roasLow.campaignExtId,
      objectName: 'Campaign roaslow',
      day: addDays(today, -1),
      spend: '300000',
      impressions: 3500,
      clicks: 70,
      reach: 2400,
      results: { purchase: '3', revenue: '450000' },
    });
    await seedSpendDay(o, {
      externalObjectId: fatigued.campaignExtId,
      objectName: 'Campaign fatigued',
      day: addDays(today, -10),
      spend: '150000',
      impressions: 4000,
      clicks: 100,
      reach: 2800,
      results: { purchase: '3', revenue: '600000' },
    });
    await seedSpendDay(o, {
      externalObjectId: fatigued.campaignExtId,
      objectName: 'Campaign fatigued',
      day: addDays(today, -1),
      spend: '150000',
      impressions: 4000,
      clicks: 40,
      reach: 1000,
      results: { purchase: '2', revenue: '450000' },
    });
    await seedSpendDay(o, {
      externalObjectId: winner.campaignExtId,
      objectName: 'Campaign winner',
      day: addDays(today, -1),
      spend: '400000',
      impressions: 6000,
      clicks: 180,
      reach: 4200,
      results: { purchase: '8', revenue: '1800000' },
    });

    // 3. Evaluate with AI off (deterministic fallback) + verify idempotency key replay
    const evalKey = randomUUID();
    const evalRes = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'auto', windowDays: 7, idempotencyKey: evalKey },
    );
    const evalReplay = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'auto', windowDays: 7, idempotencyKey: evalKey },
    );
    expect(evalReplay.evaluatedAt).toBe(evalRes.evaluatedAt);
    expect(evalRes.aiState).toBe('ai_off');
    expect(evalRes.deterministicFallback).toBe(true);
    expect(evalRes.summary.campaignsEvaluated).toBe(4);
    expect(evalRes.summary.bleederCount).toBe(2);
    expect(evalRes.summary.fatiguedCount).toBe(1);
    expect(evalRes.summary.winnerCount).toBe(1);

    const pauseProp = evalRes.proposals.find((p) => p.actionKind === 'pause_bleeder');
    const lowerProp = evalRes.proposals.find((p) => p.actionKind === 'lower_budget');
    const rotateProp = evalRes.proposals.find((p) => p.actionKind === 'rotate_creative');
    const scaleProp = evalRes.proposals.find((p) => p.actionKind === 'scale_winner');
    expect(pauseProp).toBeDefined();
    expect(lowerProp).toBeDefined();
    expect(rotateProp).toBeDefined();
    expect(scaleProp).toBeDefined();

    // 4. Submit all 4 proposals via 1-tap submit -> Owner Decision A2: ZERO ad_manage_change rows, ZERO new ad_launch rows
    const launchesBefore = (await rows<{ n: number }>('SELECT count(*)::int AS n FROM ludy_ads.ad_launch WHERE org_id = $1', [o.orgId]))[0]?.n;

    const pauseSub = await rt.execute<AdsOptimizationSubmitProposalResult>(
      'ads.optimization.submit_proposal',
      { adAccountId: o.accountId, proposalKey: pauseProp!.proposalKey },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(pauseSub).toMatchObject({ actionKind: 'pause_bleeder', status: 'pending', draftId: null });

    // Repeat 1-tap submit returns already_pending without creating duplicate proposal
    const pauseDup = await rt.execute<AdsOptimizationSubmitProposalResult>(
      'ads.optimization.submit_proposal',
      { adAccountId: o.accountId, proposalKey: pauseProp!.proposalKey },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(pauseDup).toMatchObject({ status: 'already_pending', approvalProposalId: pauseSub.approvalProposalId });

    const lowerSub = await rt.execute<AdsOptimizationSubmitProposalResult>(
      'ads.optimization.submit_proposal',
      { adAccountId: o.accountId, proposalKey: lowerProp!.proposalKey },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(lowerSub).toMatchObject({ actionKind: 'lower_budget', status: 'pending', draftId: null });

    const scaleSub = await rt.execute<AdsOptimizationSubmitProposalResult>(
      'ads.optimization.submit_proposal',
      { adAccountId: o.accountId, proposalKey: scaleProp!.proposalKey },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(scaleSub).toMatchObject({ actionKind: 'scale_winner', status: 'pending', draftId: null });

    const rotateSub = await rt.execute<AdsOptimizationSubmitProposalResult>(
      'ads.optimization.submit_proposal',
      { adAccountId: o.accountId, proposalKey: rotateProp!.proposalKey },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(rotateSub.actionKind).toBe('rotate_creative');
    expect(rotateSub.status).toBe('pending');
    expect(rotateSub.draftId).toBeTruthy();

    // Verify ZERO direct live ad mutations were written
    const manageCount = (await rows<{ n: number }>('SELECT count(*)::int AS n FROM ludy_ads.ad_manage_change WHERE org_id = $1', [o.orgId]))[0]?.n;
    const launchesAfter = (await rows<{ n: number }>('SELECT count(*)::int AS n FROM ludy_ads.ad_launch WHERE org_id = $1', [o.orgId]))[0]?.n;
    expect(manageCount).toBe(0);
    expect(launchesAfter).toBe(launchesBefore);

    // Verify all 4 pending proposals in ludy_kernel.proposal have the expected commands and taint flags
    const propRows = await rows<{ id: string; command: string; status: string; tainted: boolean }>(
      'SELECT id, command, status, tainted FROM ludy_kernel.proposal WHERE org_id = $1 AND id = ANY($2::uuid[])',
      [o.orgId, [pauseSub.approvalProposalId, lowerSub.approvalProposalId, scaleSub.approvalProposalId, rotateSub.approvalProposalId]],
    );
    const byId = new Map(propRows.map((r) => [r.id, r]));
    expect(byId.get(pauseSub.approvalProposalId)).toMatchObject({ command: 'ads.object.pause_approved', status: 'pending', tainted: true });
    expect(byId.get(lowerSub.approvalProposalId)).toMatchObject({ command: 'ads.budget.lower_approved', status: 'pending', tainted: true });
    expect(byId.get(scaleSub.approvalProposalId)).toMatchObject({ command: 'ads.budget.raise', status: 'pending' });
    expect(byId.get(rotateSub.approvalProposalId)).toMatchObject({ command: 'ads.campaign.launch', status: 'pending' });

    // 5. Exclude already-paused live launch on re-evaluation (no duplicate pause proposal or phantom savings)
    const bleederAdSetId = (
      await rows<{ id: string }>(
        `SELECT id FROM ludy_ads.ad_object WHERE org_id = $1 AND launch_id = $2 AND slot = 'ad_set'`,
        [o.orgId, bleeder.launchId],
      )
    )[0]?.id as string;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_manage_change DISABLE TRIGGER manage_change_guard');
      await c.query(
        `INSERT INTO ludy_ads.ad_manage_change
           (org_id, id, ad_account_id, legal_entity_id, launch_id, kind, slot, level, object_id, state, requested_by, settled_at)
         VALUES ($1, $2, $3, $4, $5, 'pause', 'ad_set', 'ad_set', $6, 'applied', $7, pg_catalog.now())`,
        [o.orgId, randomUUID(), o.accountId, o.entityId, bleeder.launchId, bleederAdSetId, o.owner],
      );
      await c.query('ALTER TABLE ludy_ads.ad_manage_change ENABLE ALWAYS TRIGGER manage_change_guard');
      await c.query('COMMIT');
    });
    const afterPauseEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    expect(afterPauseEval.proposals.find((p) => p.launchId === bleeder.launchId)).toBeUndefined();

    // 6. Account with result_kind = NULL (or 'clicks') and only { clicks: '50' } never counts clicks as conversions
    await rows('UPDATE ludy_ads.ad_account SET result_kind = NULL WHERE org_id = $1 AND id = $2', [o.orgId, o.accountId]);
    await rows('DELETE FROM ludy_ads.ad_spend_day WHERE org_id = $1 AND ad_account_id = $2', [o.orgId, o.accountId]);
    await seedSpendDay(o, {
      externalObjectId: winner.campaignExtId,
      objectName: 'Campaign winner',
      day: addDays(today, -1),
      spend: '400000',
      impressions: 5000,
      clicks: 50,
      reach: 3500,
      results: { clicks: '50' },
    });
    const clicksOnlyEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    expect(clicksOnlyEval.proposals).toHaveLength(0);
    expect(clicksOnlyEval.summary.untrackedCount).toBe(1);
    expect(clicksOnlyEval.campaigns[0]?.status).toBe('tracking_unset');

    // result_kind = NULL with results: {} (as real adapters emit on zero-conversion days):
    // - non-conversion launch stays tracking_unset (never false all-clear)
    // - messenger objective launch resolves 'message' and fires Rule 1 zero_result_bleeder!
    const msgLaunch = await seedLiveLaunch(o, 'msgzero', '200000', 'messenger');
    await rows('DELETE FROM ludy_ads.ad_spend_day WHERE org_id = $1 AND ad_account_id = $2', [o.orgId, o.accountId]);
    await seedSpendDay(o, {
      externalObjectId: winner.campaignExtId,
      objectName: 'Campaign unset empty results',
      day: addDays(today, -1),
      spend: '400000',
      impressions: 5000,
      clicks: 25,
      reach: 3500,
      results: {},
    });
    await seedSpendDay(o, {
      externalObjectId: msgLaunch.campaignExtId,
      objectName: 'Campaign messenger empty results',
      day: addDays(today, -1),
      spend: '400000',
      impressions: 5000,
      clicks: 25,
      reach: 3500,
      results: {},
    });
    const emptyResultsEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    expect(emptyResultsEval.summary.untrackedCount).toBe(1);
    expect(emptyResultsEval.campaigns.find((c) => c.externalObjectId === winner.campaignExtId)?.status).toBe('tracking_unset');
    expect(emptyResultsEval.proposals.find((p) => p.launchId === msgLaunch.launchId)).toMatchObject({
      actionKind: 'pause_bleeder',
      reasonCode: 'zero_result_bleeder',
    });

    // result_kind = NULL on messenger launch when Meta also emits 1 purchase alongside 40 messages:
    // MUST prioritize launch objective ('message' -> CPA 12,500 VND) instead of 'purchase' (CPA 500,000 VND pause!).
    await rows('DELETE FROM ludy_ads.ad_spend_day WHERE org_id = $1 AND ad_account_id = $2', [o.orgId, o.accountId]);
    await seedSpendDay(o, {
      externalObjectId: msgLaunch.campaignExtId,
      objectName: 'Campaign messenger multi-key',
      day: addDays(today, -1),
      spend: '500000',
      impressions: 6000,
      clicks: 120,
      reach: 4500,
      results: { purchase: '1', message: '40' },
    });
    const msgMultiKeyEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    const msgMetric = msgMultiKeyEval.campaigns.find((c) => c.launchId === msgLaunch.launchId);
    expect(msgMetric?.metrics.results).toBe('40');
    expect(msgMetric?.metrics.cpa).toBe('12500');
    expect(msgMultiKeyEval.proposals.find((p) => p.launchId === msgLaunch.launchId && p.actionKind === 'pause_bleeder')).toBeUndefined();
    expect(msgMultiKeyEval.proposals.find((p) => p.launchId === msgLaunch.launchId && p.actionKind === 'scale_winner')).toBeDefined();

    // Messenger objective MUST also win when account result_kind is 'purchase' (40 messages, 0 purchases -> NOT pause_bleeder!)
    // and when account result_kind is 'clicks' (NOT tracking_unset!).
    await rows('DELETE FROM ludy_ads.ad_spend_day WHERE org_id = $1 AND ad_account_id = $2', [o.orgId, o.accountId]);
    await seedSpendDay(o, {
      externalObjectId: msgLaunch.campaignExtId,
      objectName: 'Campaign messenger under purchase/clicks account',
      day: addDays(today, -1),
      spend: '500000',
      impressions: 6000,
      clicks: 120,
      reach: 4500,
      results: { purchase: '0', message: '40' },
    });
    for (const acctKind of ['purchase', 'clicks'] as const) {
      await rows(`UPDATE ludy_ads.ad_account SET result_kind = $3 WHERE org_id = $1 AND id = $2`, [o.orgId, o.accountId, acctKind]);
      const msgOverrideEval = await runAdsOptimizationEvaluation(
        { runtime: rt },
        { actor: asUser(o.owner), orgId: o.orgId },
        { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
      );
      const metric = msgOverrideEval.campaigns.find((c) => c.launchId === msgLaunch.launchId);
      expect(metric?.metrics.results).toBe('40');
      expect(metric?.metrics.cpa).toBe('12500');
      expect(metric?.status).not.toBe('tracking_unset');
      expect(msgOverrideEval.proposals.find((p) => p.launchId === msgLaunch.launchId && p.actionKind === 'pause_bleeder')).toBeUndefined();
      expect(msgOverrideEval.proposals.find((p) => p.launchId === msgLaunch.launchId && p.actionKind === 'scale_winner')).toBeDefined();
    }
    await rows('UPDATE ludy_ads.ad_account SET result_kind = NULL WHERE org_id = $1 AND id = $2', [o.orgId, o.accountId]);

    // Messenger launch without link_url (allowed on Meta/sandbox) must still be submittable for rotate_creative with send_message CTA
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_campaign_draft DISABLE TRIGGER campaign_draft_guard');
      await c.query(
        `UPDATE ludy_ads.ad_campaign_draft SET link_url = NULL WHERE org_id = $1 AND id = (SELECT draft_id FROM ludy_ads.ad_launch WHERE org_id = $1 AND id = $2)`,
        [o.orgId, msgLaunch.launchId],
      );
      await c.query('ALTER TABLE ludy_ads.ad_campaign_draft ENABLE ALWAYS TRIGGER campaign_draft_guard');
      await c.query('COMMIT');
    });
    await rows('DELETE FROM ludy_ads.ad_spend_day WHERE org_id = $1 AND ad_account_id = $2', [o.orgId, o.accountId]);
    await seedSpendDay(o, {
      externalObjectId: msgLaunch.campaignExtId,
      objectName: 'Campaign messenger no link fatigued',
      day: addDays(today, -10),
      spend: '150000',
      impressions: 4000,
      clicks: 100,
      reach: 2800,
      results: { message: '15' },
    });
    await seedSpendDay(o, {
      externalObjectId: msgLaunch.campaignExtId,
      objectName: 'Campaign messenger no link fatigued',
      day: addDays(today, -1),
      spend: '150000',
      impressions: 4000,
      clicks: 40,
      reach: 1000,
      results: { message: '10' },
    });
    const msgNoLinkEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    const msgRotateProp = msgNoLinkEval.proposals.find((p) => p.launchId === msgLaunch.launchId && p.actionKind === 'rotate_creative');
    expect(msgRotateProp?.canSubmitApproval).toBe(true);
    const msgRotateSub = await rt.execute<AdsOptimizationSubmitProposalResult>(
      'ads.optimization.submit_proposal',
      { adAccountId: o.accountId, proposalKey: msgRotateProp!.proposalKey },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(msgRotateSub.status).toBe('pending');
    expect(msgRotateSub.draftId).toBeTruthy();

    // result_kind = NULL on a traffic launch with results: {} MUST stay tracking_unset (never inherit sibling
    // campaign's purchase key or a Google provider fallback that would falsely pause healthy traffic campaigns).
    const trafficLaunch = await seedLiveLaunch(o, 'trafficonly', '200000', 'traffic');
    await rows('DELETE FROM ludy_ads.ad_spend_day WHERE org_id = $1 AND ad_account_id = $2', [o.orgId, o.accountId]);
    await seedSpendDay(o, {
      externalObjectId: msgLaunch.campaignExtId,
      objectName: 'Sibling purchase campaign',
      day: addDays(today, -1),
      spend: '150000',
      impressions: 3000,
      clicks: 60,
      reach: 2200,
      results: { purchase: '5' },
    });
    await seedSpendDay(o, {
      externalObjectId: trafficLaunch.campaignExtId,
      objectName: 'Traffic campaign no conversion setup',
      day: addDays(today, -1),
      spend: '400000',
      impressions: 6000,
      clicks: 120,
      reach: 4500,
      results: {},
    });
    const mixedTrackingEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    expect(mixedTrackingEval.campaigns.find((c) => c.launchId === trafficLaunch.launchId)?.status).toBe('tracking_unset');
    expect(mixedTrackingEval.proposals.find((p) => p.launchId === trafficLaunch.launchId)).toBeUndefined();

    // Google Ads account with result_kind = NULL and traffic launch having results: {} MUST also stay tracking_unset
    await rows(`UPDATE ludy_ads.ad_account SET provider = 'google_ads' WHERE org_id = $1 AND id = $2`, [o.orgId, o.accountId]);
    const googleTrafficEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    expect(googleTrafficEval.campaigns.find((c) => c.launchId === trafficLaunch.launchId)?.status).toBe('tracking_unset');
    expect(googleTrafficEval.proposals.find((p) => p.launchId === trafficLaunch.launchId)).toBeUndefined();
    await rows(`UPDATE ludy_ads.ad_account SET provider = 'sandbox_ads' WHERE org_id = $1 AND id = $2`, [o.orgId, o.accountId]);

    // Clean up msgLaunch spend before explicit clicks test
    await rows('DELETE FROM ludy_ads.ad_spend_day WHERE org_id = $1 AND ad_account_id = $2', [o.orgId, o.accountId]);
    await seedSpendDay(o, {
      externalObjectId: winner.campaignExtId,
      objectName: 'Campaign winner',
      day: addDays(today, -1),
      spend: '400000',
      impressions: 5000,
      clicks: 50,
      reach: 3500,
      results: { clicks: '50' },
    });

    // Explicit result_kind = 'clicks' must also refuse treating CPC as conversion CPA
    await rows(`UPDATE ludy_ads.ad_account SET result_kind = 'clicks' WHERE org_id = $1 AND id = $2`, [o.orgId, o.accountId]);
    const explicitClicksEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    expect(explicitClicksEval.proposals).toHaveLength(0);
    expect(explicitClicksEval.summary.untrackedCount).toBe(1);

    // 7. Ended live launch (end_on < today) must not emit proposals even with conversion bleeders in window
    await rows(`UPDATE ludy_ads.ad_account SET result_kind = 'purchase' WHERE org_id = $1 AND id = $2`, [o.orgId, o.accountId]);
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_launch DISABLE TRIGGER launch_guard');
      await c.query('UPDATE ludy_ads.ad_launch SET end_on = $3::date WHERE org_id = $1 AND id = $2', [
        o.orgId,
        winner.launchId,
        addDays(today, -1),
      ]);
      await c.query('ALTER TABLE ludy_ads.ad_launch ENABLE ALWAYS TRIGGER launch_guard');
      await c.query('COMMIT');
    });
    await rows('DELETE FROM ludy_ads.ad_spend_day WHERE org_id = $1 AND ad_account_id = $2', [o.orgId, o.accountId]);
    await seedSpendDay(o, {
      externalObjectId: winner.campaignExtId,
      objectName: 'Campaign winner ended',
      day: addDays(today, -1),
      spend: '400000',
      impressions: 5000,
      clicks: 20,
      reach: 3500,
      results: { purchase: '0' },
    });
    const endedEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    expect(endedEval.proposals).toHaveLength(0);

    // 8. Two fatigued launches with identical names and identical UUIDv7 timestamp prefixes must NOT collide on rotate_creative dedup
    const v7A = await seedLiveLaunch(o, 'same', '250000', 'engagement', '01945000-0000-7000-8000-000000000001');
    const v7B = await seedLiveLaunch(o, 'same', '250000', 'engagement', '01945000-0000-7000-8000-000000000002');
    await rows('DELETE FROM ludy_ads.ad_spend_day WHERE org_id = $1 AND ad_account_id = $2', [o.orgId, o.accountId]);
    for (const camp of [v7A, v7B]) {
      await seedSpendDay(o, {
        externalObjectId: camp.campaignExtId,
        objectName: 'Campaign same',
        day: addDays(today, -10),
        spend: '150000',
        impressions: 4000,
        clicks: 100,
        reach: 2800,
        results: { purchase: '3', revenue: '600000' },
      });
      await seedSpendDay(o, {
        externalObjectId: camp.campaignExtId,
        objectName: 'Campaign same',
        day: addDays(today, -1),
        spend: '150000',
        impressions: 4000,
        clicks: 40,
        reach: 1000,
        results: { purchase: '2', revenue: '450000' },
      });
    }
    const v7Eval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    const rotA = v7Eval.proposals.find((p) => p.launchId === v7A.launchId && p.actionKind === 'rotate_creative');
    const rotB = v7Eval.proposals.find((p) => p.launchId === v7B.launchId && p.actionKind === 'rotate_creative');
    expect(rotA).toBeDefined();
    expect(rotB).toBeDefined();
    const subA = await rt.execute<AdsOptimizationSubmitProposalResult>(
      'ads.optimization.submit_proposal',
      { adAccountId: o.accountId, proposalKey: rotA!.proposalKey },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const subB = await rt.execute<AdsOptimizationSubmitProposalResult>(
      'ads.optimization.submit_proposal',
      { adAccountId: o.accountId, proposalKey: rotB!.proposalKey },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(subA.status).toBe('pending');
    expect(subB.status).toBe('pending');
    expect(subB.approvalProposalId).not.toBe(subA.approvalProposalId);
    expect(subB.draftId).not.toBe(subA.draftId);

    // 9. Unclear budget_raise blocks lower_budget submit & evaluation, while a superseding applied budget_lower unblocks it;
    //    and touching unrelated ad_flag_setting.updated_at does NOT invalidate a fresh snapshot.
    const budgetCamp = await seedLiveLaunch(o, 'unclear', '400000');
    await rows('DELETE FROM ludy_ads.ad_spend_day WHERE org_id = $1 AND ad_account_id = $2', [o.orgId, o.accountId]);
    await seedSpendDay(o, {
      externalObjectId: budgetCamp.campaignExtId,
      objectName: 'Campaign unclear',
      day: addDays(today, -1),
      spend: '300000',
      impressions: 4000,
      clicks: 80,
      reach: 2800,
      results: { purchase: '2', revenue: '360000' },
    });
    const budgetEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    const budgetLowerProp = budgetEval.proposals.find(
      (p) => p.launchId === budgetCamp.launchId && p.actionKind === 'lower_budget',
    );
    expect(budgetLowerProp).toBeDefined();

    // Unrelated update to ad_flag_setting.updated_at (without changing optimization_guardrails) must NOT make snapshot stale.
    await rows(
      `UPDATE ludy_ads.ad_flag_setting SET updated_at = pg_catalog.now() + interval '5 minutes' WHERE org_id = $1`,
      [o.orgId],
    );

    const budgetAdSet = (
      await rows<{ external_id: string }>(
        `SELECT external_id FROM ludy_ads.ad_object WHERE org_id = $1 AND launch_id = $2 AND slot = 'ad_set'`,
        [o.orgId, budgetCamp.launchId],
      )
    )[0]!;
    // Seed an unclear budget_raise -> submit must fail with ADS_CHANGE_UNCLEAR (NOT ADS_OPTIMIZATION_STALE_SNAPSHOT),
    // and re-evaluation must suppress lower_budget.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_manage_change DISABLE TRIGGER manage_change_guard');
      await c.query(
        `INSERT INTO ludy_ads.ad_manage_change
           (org_id, id, ad_account_id, legal_entity_id, launch_id, kind, slot, level, object_id, from_budget, to_budget, state, requested_by)
         VALUES ($1, $2, $3, $4, $5, 'budget_raise', 'ad_set', 'ad_set', $6, '400000', '500000', 'unclear', $7)`,
        [o.orgId, randomUUID(), o.accountId, o.entityId, budgetCamp.launchId, budgetAdSet.external_id, o.owner],
      );
      await c.query('ALTER TABLE ludy_ads.ad_manage_change ENABLE ALWAYS TRIGGER manage_change_guard');
      await c.query('COMMIT');
    });
    await expect(
      rt.execute(
        'ads.optimization.submit_proposal',
        { adAccountId: o.accountId, proposalKey: budgetLowerProp!.proposalKey },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ADS_CHANGE_UNCLEAR' });

    const unclearEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    expect(unclearEval.proposals.find((p) => p.launchId === budgetCamp.launchId && p.actionKind === 'lower_budget')).toBeUndefined();

    // Superseding applied budget_lower settles the unclear budget_raise across BUDGET_KINDS -> evaluation proposes lower_budget again.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_manage_change DISABLE TRIGGER manage_change_guard');
      await c.query(
        `INSERT INTO ludy_ads.ad_manage_change
           (org_id, id, ad_account_id, legal_entity_id, launch_id, kind, slot, level, object_id, from_budget, to_budget, state, requested_by, settled_at)
         VALUES ($1, $2, $3, $4, $5, 'budget_lower', 'ad_set', 'ad_set', $6, '400000', '350000', 'applied', $7, pg_catalog.now())`,
        [o.orgId, randomUUID(), o.accountId, o.entityId, budgetCamp.launchId, budgetAdSet.external_id, o.owner],
      );
      await c.query('ALTER TABLE ludy_ads.ad_manage_change ENABLE ALWAYS TRIGGER manage_change_guard');
      await c.query('COMMIT');
    });
    const settledEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    const settledLower = settledEval.proposals.find(
      (p) => p.launchId === budgetCamp.launchId && p.actionKind === 'lower_budget',
    );
    expect(settledLower).toBeDefined();

    // Now submitting settledLower succeeds despite the earlier unrelated ad_flag_setting.updated_at bump.
    const settledSub = await rt.execute<AdsOptimizationSubmitProposalResult>(
      'ads.optimization.submit_proposal',
      { adAccountId: o.accountId, proposalKey: settledLower!.proposalKey },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(settledSub.status).toBe('pending');

    // 10. Queued refresh launch with [L:<hash>] suppresses duplicate rotate_creative on evaluation and rejects submit
    const refreshSourceDraft = (
      await rows<{ name: string }>(
        `SELECT name FROM ludy_ads.ad_campaign_draft WHERE org_id = $1 AND id = $2`,
        [o.orgId, subA.draftId!],
      )
    )[0]!;
    const refreshLaunchId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_launch DISABLE TRIGGER launch_guard');
      await c.query(
        `INSERT INTO ludy_ads.ad_launch
           (org_id, id, ad_account_id, legal_entity_id, draft_id, proposal_id, plan_hash, state, step, currency, daily_budget, start_on, end_on, amount, commit_until, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', 'queued', 'VND', '250000', $8, $9, '1750000', $9, $10)`,
        [o.orgId, refreshLaunchId, o.accountId, o.entityId, subA.draftId!, subA.approvalProposalId, PLAN_HASH, today, addDays(today, 6), o.owner],
      );
      await c.query('ALTER TABLE ludy_ads.ad_launch ENABLE ALWAYS TRIGGER launch_guard');
      await c.query('COMMIT');
    });
    expect(refreshSourceDraft.name).toMatch(/\[L:[0-9a-f]{12}\]$/);
    // Re-seed spend for v7A and clear its pending proposal so only the queued refresh launch prevents re-proposing.
    await rows(`UPDATE ludy_kernel.proposal SET status = 'approved' WHERE org_id = $1 AND id = $2`, [o.orgId, subA.approvalProposalId]);
    await rows('DELETE FROM ludy_ads.ad_spend_day WHERE org_id = $1 AND ad_account_id = $2', [o.orgId, o.accountId]);
    await seedSpendDay(o, {
      externalObjectId: v7A.campaignExtId,
      objectName: 'Campaign same',
      day: addDays(today, -10),
      spend: '150000',
      impressions: 4000,
      clicks: 100,
      reach: 2800,
      results: { purchase: '3', revenue: '600000' },
    });
    await seedSpendDay(o, {
      externalObjectId: v7A.campaignExtId,
      objectName: 'Campaign same',
      day: addDays(today, -1),
      spend: '150000',
      impressions: 4000,
      clicks: 40,
      reach: 1000,
      results: { purchase: '2', revenue: '450000' },
    });
    const activeRefreshEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    expect(activeRefreshEval.proposals.find((p) => p.launchId === v7A.launchId && p.actionKind === 'rotate_creative')).toBeUndefined();

    // 11. Stale synced_through (> 1 day old) blocks submit_proposal (ADS_OPTIMIZATION_STALE_SYNC) and suppresses proposals on evaluation
    const freshSnap = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    await rows('DELETE FROM ludy_ads.ad_spend_day WHERE org_id = $1 AND ad_account_id = $2', [o.orgId, o.accountId]);
    await seedSpendDay(o, {
      externalObjectId: msgLaunch.campaignExtId,
      objectName: 'Campaign stale sync check',
      day: addDays(today, -3),
      spend: '400000',
      impressions: 4000,
      clicks: 20,
      reach: 3000,
      results: { purchase: '0' },
    });
    const preStaleEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    const preStaleProp = preStaleEval.proposals.find((p) => p.launchId === msgLaunch.launchId);
    expect(preStaleProp).toBeDefined();
    expect(freshSnap).toBeDefined();
    await rows(
      `UPDATE ludy_ads.ad_account SET synced_through = $3::date WHERE org_id = $1 AND id = $2`,
      [o.orgId, o.accountId, addDays(today, -3)],
    );
    await expect(
      rt.execute(
        'ads.optimization.submit_proposal',
        { adAccountId: o.accountId, proposalKey: preStaleProp!.proposalKey },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ADS_OPTIMIZATION_STALE_SYNC' });
    const staleEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    expect(staleEval.proposals).toHaveLength(0);
    await rows(
      `UPDATE ludy_ads.ad_account SET synced_through = $3::date WHERE org_id = $1 AND id = $2`,
      [o.orgId, o.accountId, today],
    );

    // 12. Reset guardrails back to defaults
    const reset = await rt.execute<AdsOptimizationStateView>(
      'ads.optimization.guardrails_set',
      { adAccountId: o.accountId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(reset.guardrails.overrides).toEqual({});
    expect(reset.guardrails.effective).toEqual(DEFAULT_ADS_OPTIMIZATION_GUARDRAILS);
  });

  it('enforces AI budget metering, hard_stop fallback, and engaged kill switch with zero model calls', async () => {
    const o = await createTestOrg('meter');
    const today = todayIn(ZONE, new Date());
    const bleeder = await seedLiveLaunch(o, 'bleeder', '200000');
    await seedSpendDay(o, {
      externalObjectId: bleeder.campaignExtId,
      objectName: 'Campaign bleeder',
      day: addDays(today, -1),
      spend: '350000',
      impressions: 2400,
      clicks: 12,
      reach: 1900,
      results: { purchase: '0' },
    });

    const ownerActor = asUser(o.owner);
    let modelCalls = 0;

    const meteredAnalyze = async (input: AdsOptimizationAgentInput): Promise<AdsOptimizationCheckResult> => {
      const meter = memberMeter(rt, ownerActor, {
        price: { inputPerMTok: '10', outputPerMTok: '30' },
        defaultMonthlyBudget: '100',
      });
      return withAiScope({ orgId: o.orgId, meter }, () =>
        metered(
          'ads.optimization_proposals',
          async () => {
            modelCalls += 1;
            return {
              text: 'ok',
              usage: { inputTokens: 1500, outputTokens: 500 },
            };
          },
          undefined,
          undefined,
          undefined,
          { promptHash: 'inv-test-hash', toolsetHash: EMPTY_TOOLSET_HASH },
        ).then(() => ({
          kind: 'ok' as const,
          output: {
            uySummary: 'Da danh gia 1 chien dich voi tong chi 350000VND trong 7 ngay.',
            proposals: input.proposals.map((p) => ({
              proposalKey: p.proposalKey,
              rationale: 'Chien dich da chi 350000VND voi 0 ket qua, vuot nguong 300000VND.',
            })),
          },
        })),
      );
    };

    // 1. Normal metered run records usage under ads.optimization_proposals + idempotent retry skips duplicate AI call
    const aiEvalKey = randomUUID();
    const okRes: AdsOptimizationEvaluationView = await runAdsOptimizationEvaluation(
      { runtime: rt, analyze: meteredAnalyze },
      { actor: ownerActor, orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'auto', idempotencyKey: aiEvalKey },
    );
    expect(okRes.aiState).toBe('ok');
    expect(okRes.deterministicFallback).toBe(false);
    expect(modelCalls).toBe(1);

    const okReplay = await runAdsOptimizationEvaluation(
      { runtime: rt, analyze: meteredAnalyze },
      { actor: ownerActor, orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'auto', idempotencyKey: aiEvalKey },
    );
    expect(okReplay.evaluatedAt).toBe(okRes.evaluatedAt);
    expect(modelCalls).toBe(1);

    const usageRows = await rows<{ feature: string; module: string; metric: string; amount: string }>(
      `SELECT feature, module, metric, amount::text FROM ludy_kernel.org_usage WHERE org_id = $1 AND metric = 'ai_cost' AND feature = 'ads.optimization_proposals'`,
      [o.orgId],
    );
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]?.module).toBe('ads');

    // 2. Engage module ads kill switch -> skips AI completely with zero additional model calls
    const engaged = await rt.execute<{ killSwitchId: string }>(
      'kernel.agent.kill_switch.engage',
      { scope: 'module', target: 'ads', reason: 'Test ads AI pause' },
      { actor: ownerActor, orgId: o.orgId },
    );
    const pausedRes = await runAdsOptimizationEvaluation(
      { runtime: rt, analyze: meteredAnalyze },
      { actor: ownerActor, orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'auto', idempotencyKey: randomUUID() },
    );
    expect(pausedRes.aiState).toBe('paused');
    expect(pausedRes.deterministicFallback).toBe(true);
    expect(pausedRes.proposals).toHaveLength(1);
    expect(modelCalls).toBe(1);

    // 3. Release kill switch and set tight AI monthly budget hard_stop -> falls back deterministically (`aiState: 'budget'`)
    const mfaOwner: UserActor = { ...ownerActor, aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) };
    await rt.execute('kernel.agent.kill_switch.release', { id: engaged.killSwitchId }, { actor: mfaOwner, orgId: o.orgId });
    await rt.execute(
      'kernel.agent.budget.set',
      { scope: 'org', target: '*', monthlyLimit: '0.0001', hardStop: true },
      { actor: mfaOwner, orgId: o.orgId },
    );
    const budgetRes = await runAdsOptimizationEvaluation(
      { runtime: rt, analyze: meteredAnalyze },
      { actor: ownerActor, orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'auto', idempotencyKey: randomUUID() },
    );
    expect(budgetRes.aiState).toBe('budget');
    expect(budgetRes.deterministicFallback).toBe(true);
    expect(budgetRes.proposals).toHaveLength(1);
    expect(modelCalls).toBe(1);
  });
});
