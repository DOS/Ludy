// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow PostgreSQL tests for Uy AI Ads Autopilot Slice 2 (#13467, Epic #13363):
// guardrails defaults & persistence, deterministic VND optimization loop, CRM won-deal ROAS
// attribution, committed-spend daily cap headroom clamping, Messenger/unset/clicks tracking rules,
// UUIDv7 creative refresh dedup, unclear budget_raise settlement, and active refresh launch dedup.
//
// Security, RLS, RBAC, Owner Decision A2, and AI metering invariants live in
// apps/kernel/test/invariant/ads-optimization.db.test.ts.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  DEFAULT_ADS_OPTIMIZATION_GUARDRAILS,
  type AdsOptimizationStateView,
  type AdsOptimizationSubmitProposalResult,
} from '@ludy/kernel-contract';
import { Runtime, type Actor, type UserActor } from '@ludy/kernel-runtime';
import { addDays, adsCommands, adsManifest, adsQueries, todayIn } from '@ludy/mod-ads';
import { crmCommands, crmManifest, crmQueries } from '@ludy/mod-crm';
import { runAdsOptimizationEvaluation } from '../src/ads-optimization-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const PLAN_HASH = `sha256:${'d'.repeat(64)}`;
const ZONE = 'Asia/Ho_Chi_Minh';

suite('Uy AI Ads Autopilot Slice 2 product flows (#13467)', () => {
  const dbName = `ludy_test_ads_opt_flow_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: ReturnType<typeof createPool>;
  let workerPool: ReturnType<typeof createPool>;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1', sessionId: randomUUID() });
  const SYSTEM: Actor = { type: 'system', component: 'ads.optimization.flow.test' };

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

  const person = async (name: string) =>
    (await upsertIdentity(createDb(appPool), {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@ads-opt-flow.test`,
      name: null,
    })) as string;

  interface OrgFixture {
    orgId: string;
    entityId: string;
    owner: string;
    accountId: string;
    pageConnId: string;
  }

  async function createTestOrg(
    tag: string,
    dailyCap = '5000000',
    monthlyCap = '100000000',
    opts?: { baseCurrency?: string; accountCurrency?: string; timeZone?: string },
  ): Promise<OrgFixture> {
    const baseCurrency = opts?.baseCurrency ?? 'VND';
    const accountCurrency = opts?.accountCurrency ?? 'VND';
    const zone = opts?.timeZone ?? ZONE;
    const owner = await person(`owner-${tag}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Ads Flow ${tag}`);
    if (baseCurrency !== 'VND') {
      await rows(`UPDATE ludy_kernel.tenant SET base_currency = $2 WHERE org_id = $1`, [orgId, baseCurrency]);
    }
    const entityId = (
      await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true', [orgId])
    )[0]?.id as string;

    const connId = randomUUID();
    const writeConnId = randomUUID();
    const extAccountId = `act-${randomUUID().slice(0, 8)}`;
    const pageConnId = randomUUID();
    const accountId = randomUUID();
    const today = todayIn(zone, new Date());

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
       VALUES ($1, $2, $3, $4, 'sandbox_ads', $5, 'Tai khoan Ca Phe Moc', '2026-01-01', $6::date, $8, $7, 'purchase')`,
      [orgId, accountId, entityId, connId, extAccountId, today, zone, accountCurrency],
    );
    await rows(
      `INSERT INTO ludy_ads.ad_spend_cap (org_id, id, scope, period, amount, currency, set_by)
       VALUES ($1, $2, 'org', 'daily', $4, $7, $6),
              ($1, $3, 'org', 'monthly', $5, $7, $6)`,
      [orgId, randomUUID(), randomUUID(), dailyCap, monthlyCap, owner, accountCurrency],
    );
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_org_setting DISABLE TRIGGER switch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER write_connection_guard');
        await c.query('INSERT INTO ludy_ads.ad_org_setting (org_id, write_enabled, launches_blocked) VALUES ($1, true, false)', [orgId]);
        await c.query('UPDATE ludy_ads.ad_account SET write_enabled = true, write_connection_id = $3 WHERE org_id = $1 AND id = $2', [
          orgId,
          accountId,
          writeConnId,
        ]);
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER write_connection_guard');
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    return { orgId, entityId, owner, accountId, pageConnId };
  }

  async function seedLiveLaunch(
    o: OrgFixture,
    tag: string,
    dailyBudget: string,
    objective: 'engagement' | 'traffic' | 'messenger' = 'engagement',
    forcedLaunchId?: string,
    currency = 'VND',
  ): Promise<{ launchId: string; campaignExtId: string; adExtId: string }> {
    const draftId = randomUUID();
    const proposalId = randomUUID();
    const launchId = forcedLaunchId ?? randomUUID();
    const campaignExtId = `camp_${tag}_${randomUUID().slice(0, 6)}`;
    const adSetExtId = `adset_${tag}_${randomUUID().slice(0, 6)}`;
    const adExtId = `${adSetExtId}_ad1`;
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
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'live', 'live', $13, $8, $9, $10, $11, $10, $12)`,
        [o.orgId, launchId, o.accountId, o.entityId, draftId, proposalId, PLAN_HASH, dailyBudget, startOn, endOn, maxSpend, o.owner, currency],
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
          adExtId,
          `Ad ${tag}`,
        ],
      );
      await c.query('ALTER TABLE ludy_ads.ad_object ENABLE ALWAYS TRIGGER object_guard');
      await c.query('ALTER TABLE ludy_ads.ad_launch ENABLE ALWAYS TRIGGER launch_guard');
      await c.query('ALTER TABLE ludy_ads.ad_campaign_draft ENABLE ALWAYS TRIGGER campaign_draft_guard');
      await c.query('COMMIT');
    });
    return { launchId, campaignExtId, adExtId };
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
      currency?: string;
    },
  ): Promise<void> {
    await rows(
      `INSERT INTO ludy_ads.ad_spend_day
         (org_id, id, ad_account_id, level, external_object_id, object_name, day, currency, spend, impressions, clicks, reach, results)
       VALUES ($1, $2, $3, 'campaign', $4, $5, $6::date, $12, $7, $8, $9, $10, $11::jsonb)`,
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
        params.currency ?? 'VND',
      ],
    );
  }

  async function seedWonDeal(opts: {
    orgId: string;
    ownerId: string;
    partyId: string;
    title: string;
    amount: string;
    closedAt: string;
    currency?: string;
  }): Promise<void> {
    let stageId = (await rows<{ id: string }>(`SELECT id FROM ludy_crm.pipeline_stage WHERE org_id = $1 AND kind = 'won' LIMIT 1`, [opts.orgId]))[0]?.id;
    if (!stageId) {
      stageId = randomUUID();
      await rows(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1, $2, 'Won', 'won', 10)`,
        [opts.orgId, stageId],
      );
    }
    await rows(
      `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, currency, stage_id, sort_key, closed_at, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $10, $6, $7, $8::timestamptz, $9, $9)`,
      [opts.orgId, randomUUID(), opts.partyId, opts.title, opts.amount, stageId, `a${randomUUID().slice(0, 6)}`, opts.closedAt, opts.ownerId, opts.currency ?? 'VND'],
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 3 });

    const registered = {
      commands: [...kernelCommands, ...crmCommands, ...adsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...adsQueries],
    };
    const manifests = [kernelManifest.tables, crmManifest.tables, adsManifest.tables];
    rt = new Runtime(createDb(appPool), { manifests, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registered);
    workerRt = new Runtime(createDb(workerPool), { manifests, sessions: createSessionStatusSource('off') }).register(registered);
  }, 180_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('persists guardrails, evaluates real CRM won-deal ROAS attribution, and clamps scale_winner to committed cap headroom', async () => {
    const o = await createTestOrg('crm-caps', '1000000', '100000000');
    const today = todayIn(ZONE, new Date());

    // 1. Guardrails defaults, update, and reset
    const initial = await rt.query<AdsOptimizationStateView>(
      'ads.optimization.state',
      { adAccountId: o.accountId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(initial.guardrails.effective).toEqual(DEFAULT_ADS_OPTIMIZATION_GUARDRAILS);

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

    // 2. Seed another live launch committing 890,000 VND/day against the 1,000,000 VND org daily cap,
    //    plus a winner launch at 100,000 VND/day whose revenue comes from a REAL CRM won deal (no `revenue` key in ad_spend_day.results!).
    await seedLiveLaunch(o, 'othercap', '890000');
    const crmWinner = await seedLiveLaunch(o, 'crmwinner', '100000', 'messenger');

    await seedSpendDay(o, {
      externalObjectId: crmWinner.campaignExtId,
      objectName: 'Campaign CRM Winner',
      day: addDays(today, -1),
      spend: '300000',
      impressions: 5000,
      clicks: 120,
      reach: 3500,
      results: { message: '6' },
    });

    const partyId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'Khach Hang Ca Phe')`,
      [o.orgId, partyId],
    );
    const yesterdayIso = `${addDays(today, -1)}T03:00:00.000Z`;
    await workerRt.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.pageConnId,
        events: [
          {
            kind: 'direct',
            threadId: 'thread_crm_winner_1',
            messageId: 'mid_crm_winner_1',
            direction: 'in',
            contact: { id: 'cust_crm_winner_1', name: 'Khach Hang Ca Phe' },
            text: 'Cho minh dat ca phe',
            at: yesterdayIso,
            referralAdId: crmWinner.adExtId,
          },
        ],
      },
      { actor: SYSTEM, orgId: o.orgId },
    );
    await rows(
      `UPDATE ludy_kernel.conversation SET opened_at = $2::timestamptz, party_id = $3 WHERE org_id = $1 AND external_thread_id = 'thread_crm_winner_1'`,
      [o.orgId, yesterdayIso, partyId],
    );
    await seedWonDeal({
      orgId: o.orgId,
      ownerId: o.owner,
      partyId,
      title: 'Don hang ca phe 1.2M',
      amount: '1200000.00',
      closedAt: `${today}T02:00:00.000Z`,
    });

    const evalRes = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    const winnerMetric = evalRes.campaigns.find((c) => c.launchId === crmWinner.launchId);
    expect(winnerMetric?.metrics.revenue).toBe('1200000');
    expect(winnerMetric?.metrics.roas).toBe('4.00');

    // Committed cap headroom = 1,000,000 - 890,000 = 110,000 VND (clamped down from 120,000 VND),
    // and submitting it via ads.optimization.submit_proposal -> ads.budget.prepare_raise MUST SUCCEED!
    const scaleProp = evalRes.proposals.find((p) => p.launchId === crmWinner.launchId && p.actionKind === 'scale_winner');
    expect(scaleProp).toBeDefined();
    expect(scaleProp?.reasonCode).toBe('winner_roas_efficiency');
    expect(scaleProp?.proposedDailyBudget).toBe('110000');
    expect(scaleProp?.canSubmitApproval).toBe(true);

    const scaleSub = await rt.execute<AdsOptimizationSubmitProposalResult>(
      'ads.optimization.submit_proposal',
      { adAccountId: o.accountId, proposalKey: scaleProp!.proposalKey },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(scaleSub.status).toBe('pending');

    // 3. Reset guardrails back to defaults
    const reset = await rt.execute<AdsOptimizationStateView>(
      'ads.optimization.guardrails_set',
      { adAccountId: o.accountId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(reset.guardrails.overrides).toEqual({});
    expect(reset.guardrails.effective).toEqual(DEFAULT_ADS_OPTIMIZATION_GUARDRAILS);
  });

  it('handles conversion tracking priority, paused/ended launches, UUIDv7 refresh dedup, unclear budget settlement, and active refresh suppression', async () => {
    const o = await createTestOrg('edges');
    const today = todayIn(ZONE, new Date());

    const bleeder = await seedLiveLaunch(o, 'bleeder', '200000');
    const winner = await seedLiveLaunch(o, 'winner', '500000');

    // 1. Idempotent evaluation replay & paused launch exclusion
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
    const evalKey = randomUUID();
    const evalFirst = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'auto', windowDays: 7, idempotencyKey: evalKey },
    );
    const evalReplay = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'auto', windowDays: 7, idempotencyKey: evalKey },
    );
    expect(evalReplay.evaluatedAt).toBe(evalFirst.evaluatedAt);
    expect(evalFirst.proposals.find((p) => p.launchId === bleeder.launchId && p.actionKind === 'pause_bleeder')).toBeDefined();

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

    // 2. Clicks-only and unset result_kind never treat CPC as CPA; Messenger objective prioritizes 'message'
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

    const msgLaunch = await seedLiveLaunch(o, 'msgzero', '200000', 'messenger');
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
      expect(msgOverrideEval.proposals.find((p) => p.launchId === msgLaunch.launchId && p.actionKind === 'pause_bleeder')).toBeUndefined();
      expect(msgOverrideEval.proposals.find((p) => p.launchId === msgLaunch.launchId && p.actionKind === 'scale_winner')).toBeDefined();
    }
    await rows('UPDATE ludy_ads.ad_account SET result_kind = NULL WHERE org_id = $1 AND id = $2', [o.orgId, o.accountId]);

    // Linkless Messenger refresh submission works with send_message CTA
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

    // Traffic launch with results: {} stays tracking_unset on both Meta/Sandbox and Google Ads
    const trafficLaunch = await seedLiveLaunch(o, 'trafficonly', '200000', 'traffic');
    await rows('DELETE FROM ludy_ads.ad_spend_day WHERE org_id = $1 AND ad_account_id = $2', [o.orgId, o.accountId]);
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
    for (const provider of ['sandbox_ads', 'google_ads'] as const) {
      await rows(`UPDATE ludy_ads.ad_account SET provider = $3 WHERE org_id = $1 AND id = $2`, [o.orgId, o.accountId, provider]);
      const trafficEval = await runAdsOptimizationEvaluation(
        { runtime: rt },
        { actor: asUser(o.owner), orgId: o.orgId },
        { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
      );
      expect(trafficEval.campaigns.find((c) => c.launchId === trafficLaunch.launchId)?.status).toBe('tracking_unset');
      expect(trafficEval.proposals.find((p) => p.launchId === trafficLaunch.launchId)).toBeUndefined();
    }
    await rows(`UPDATE ludy_ads.ad_account SET provider = 'sandbox_ads', result_kind = 'purchase' WHERE org_id = $1 AND id = $2`, [
      o.orgId,
      o.accountId,
    ]);

    // 3. Ended live launch must not emit proposals
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_launch DISABLE TRIGGER launch_guard');
      await c.query(
        'UPDATE ludy_ads.ad_launch SET end_on = $3::date, commit_until = $3::date, amount = daily_budget * ($3::date - start_on + 1) WHERE org_id = $1 AND id = $2',
        [o.orgId, winner.launchId, addDays(today, -1)],
      );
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

    // 4. UUIDv7 collision-safe rotate_creative dedup + active queued refresh launch suppression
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
    expect(subB.approvalProposalId).not.toBe(subA.approvalProposalId);
    expect(subB.draftId).not.toBe(subA.draftId);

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
    await rows(`UPDATE ludy_kernel.proposal SET status = 'approved' WHERE org_id = $1 AND id = $2`, [o.orgId, subA.approvalProposalId]);
    const activeRefreshEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(o.owner), orgId: o.orgId },
      { adAccountId: o.accountId, language: 'vi', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    expect(activeRefreshEval.proposals.find((p) => p.launchId === v7A.launchId && p.actionKind === 'rotate_creative')).toBeUndefined();

    // 5. Unclear budget_raise blocks lower_budget, applied budget_lower settles it, and unrelated ad_flag_setting.updated_at bump does not stale snapshot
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
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_manage_change DISABLE TRIGGER manage_change_guard');
      await c.query(
        `INSERT INTO ludy_ads.ad_manage_change
           (org_id, id, ad_account_id, legal_entity_id, launch_id, kind, slot, level, object_id, from_budget, to_budget, proposal_id, state, requested_by, settled_at)
         VALUES ($1, $2, $3, $4, $5, 'budget_raise', 'ad_set', 'ad_set', $6, '400000', '500000', $7, 'unclear', $8, pg_catalog.now())`,
        [o.orgId, randomUUID(), o.accountId, o.entityId, budgetCamp.launchId, budgetAdSet.external_id, randomUUID(), o.owner],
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
    const settledSub = await rt.execute<AdsOptimizationSubmitProposalResult>(
      'ads.optimization.submit_proposal',
      { adAccountId: o.accountId, proposalKey: settledLower!.proposalKey },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(settledSub.status).toBe('pending');
  });

  it('fails closed on CRM base_currency mismatch and computes exact ROAS when currencies match (#13504)', async () => {
    const today = todayIn(ZONE, new Date());
    const yesterdayIso = `${addDays(today, -1)}T03:00:00.000Z`;

    // 1. USD-base org with a VND ad account: USD won-deal amounts must never be mixed into VND ROAS.
    const mismatchOrg = await createTestOrg('usd-base-vnd-acct', '1000000', '100000000', {
      baseCurrency: 'USD',
      accountCurrency: 'VND',
    });
    await rt.execute<AdsOptimizationStateView>(
      'ads.optimization.guardrails_set',
      {
        adAccountId: mismatchOrg.accountId,
        targetCpaVnd: '150000',
        maxZeroResultSpendVnd: '300000',
        minRoas: '2.00',
        scaleWinnerRoas: '3.00',
      },
      { actor: asUser(mismatchOrg.owner), orgId: mismatchOrg.orgId },
    );
    const mismatchLaunch = await seedLiveLaunch(mismatchOrg, 'mismatch', '100000', 'messenger', undefined, 'VND');
    await seedSpendDay(mismatchOrg, {
      externalObjectId: mismatchLaunch.campaignExtId,
      objectName: 'Campaign Mismatch USD-VND',
      day: addDays(today, -1),
      spend: '300000',
      impressions: 5000,
      clicks: 120,
      reach: 3500,
      results: { message: '6' },
      currency: 'VND',
    });
    const mismatchParty = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'USD Customer')`,
      [mismatchOrg.orgId, mismatchParty],
    );
    await workerRt.execute(
      'kernel.conversation.ingest',
      {
        connectionId: mismatchOrg.pageConnId,
        events: [
          {
            kind: 'direct',
            threadId: 'thread_mismatch_1',
            messageId: 'mid_mismatch_1',
            direction: 'in',
            contact: { id: 'cust_mismatch_1', name: 'USD Customer' },
            text: 'Interested in coffee beans',
            at: yesterdayIso,
            referralAdId: mismatchLaunch.adExtId,
          },
        ],
      },
      { actor: SYSTEM, orgId: mismatchOrg.orgId },
    );
    await rows(
      `UPDATE ludy_kernel.conversation SET opened_at = $2::timestamptz, party_id = $3 WHERE org_id = $1 AND external_thread_id = 'thread_mismatch_1'`,
      [mismatchOrg.orgId, yesterdayIso, mismatchParty],
    );
    await seedWonDeal({
      orgId: mismatchOrg.orgId,
      ownerId: mismatchOrg.owner,
      partyId: mismatchParty,
      title: 'USD Deal 100',
      amount: '100.00',
      closedAt: `${today}T02:00:00.000Z`,
      currency: 'USD',
    });

    const mismatchEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(mismatchOrg.owner), orgId: mismatchOrg.orgId },
      { adAccountId: mismatchOrg.accountId, language: 'en', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    const mismatchMetric = mismatchEval.campaigns.find((c) => c.launchId === mismatchLaunch.launchId);
    expect(mismatchMetric?.metrics.revenue).toBeNull();
    expect(mismatchMetric?.metrics.roas).toBeNull();
    expect(mismatchEval.proposals.find((p) => p.launchId === mismatchLaunch.launchId && p.reasonCode === 'roas_below_guardrail')).toBeUndefined();

    // 2. Matching USD-base org with a USD ad account: preserves decimal cents and computes exact ROAS via decimal.js.
    const matchUsdOrg = await createTestOrg('usd-base-usd-acct', '500.00', '10000.00', {
      baseCurrency: 'USD',
      accountCurrency: 'USD',
    });
    const matchUsdLaunch = await seedLiveLaunch(matchUsdOrg, 'matchusd', '25.00', 'messenger', undefined, 'USD');
    await seedSpendDay(matchUsdOrg, {
      externalObjectId: matchUsdLaunch.campaignExtId,
      objectName: 'Campaign Match USD',
      day: addDays(today, -1),
      spend: '50.00',
      impressions: 5000,
      clicks: 120,
      reach: 3500,
      results: { message: '6' },
      currency: 'USD',
    });
    const matchUsdParty = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'USD Matched Customer')`,
      [matchUsdOrg.orgId, matchUsdParty],
    );
    await workerRt.execute(
      'kernel.conversation.ingest',
      {
        connectionId: matchUsdOrg.pageConnId,
        events: [
          {
            kind: 'direct',
            threadId: 'thread_match_usd_1',
            messageId: 'mid_match_usd_1',
            direction: 'in',
            contact: { id: 'cust_match_usd_1', name: 'USD Matched Customer' },
            text: 'Ready to order',
            at: yesterdayIso,
            referralAdId: matchUsdLaunch.adExtId,
          },
        ],
      },
      { actor: SYSTEM, orgId: matchUsdOrg.orgId },
    );
    await rows(
      `UPDATE ludy_kernel.conversation SET opened_at = $2::timestamptz, party_id = $3 WHERE org_id = $1 AND external_thread_id = 'thread_match_usd_1'`,
      [matchUsdOrg.orgId, yesterdayIso, matchUsdParty],
    );
    await seedWonDeal({
      orgId: matchUsdOrg.orgId,
      ownerId: matchUsdOrg.owner,
      partyId: matchUsdParty,
      title: 'USD Deal 100.50',
      amount: '100.50',
      closedAt: `${today}T02:00:00.000Z`,
      currency: 'USD',
    });

    const matchUsdEval = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(matchUsdOrg.owner), orgId: matchUsdOrg.orgId },
      { adAccountId: matchUsdOrg.accountId, language: 'en', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    const matchUsdMetric = matchUsdEval.campaigns.find((c) => c.launchId === matchUsdLaunch.launchId);
    expect(matchUsdMetric?.metrics.revenue).toBe('100.50');
    expect(matchUsdMetric?.metrics.roas).toBe('2.01');
  });

  it('does not flag zero_result_bleeder when CRM won-deal revenue is attributed with unset result_kind (Refs #13504)', async () => {
    const today = todayIn(ZONE, new Date());
    const yesterdayIso = `${addDays(today, -1)}T03:00:00.000Z`;
    const org = await createTestOrg('crm-rev-zero-res');
    await rows('UPDATE ludy_ads.ad_account SET result_kind = NULL WHERE org_id = $1 AND id = $2', [
      org.orgId,
      org.accountId,
    ]);
    await rt.execute<AdsOptimizationStateView>(
      'ads.optimization.guardrails_set',
      {
        adAccountId: org.accountId,
        targetCpaVnd: '150000',
        maxZeroResultSpendVnd: '300000',
        minRoas: '2.00',
        scaleWinnerRoas: '3.00',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    const launch = await seedLiveLaunch(org, 'crmrev', '300000', 'engagement', undefined, 'VND');
    await seedSpendDay(org, {
      externalObjectId: launch.campaignExtId,
      objectName: 'CRM Revenue Unset Kind',
      day: addDays(today, -1),
      spend: '300000',
      impressions: 5000,
      clicks: 120,
      reach: 3500,
      results: {},
      currency: 'VND',
    });

    const partyId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'CRM Winner')`,
      [org.orgId, partyId],
    );
    await workerRt.execute(
      'kernel.conversation.ingest',
      {
        connectionId: org.pageConnId,
        events: [
          {
            kind: 'direct',
            threadId: 'thread_crmrev_1',
            messageId: 'mid_crmrev_1',
            direction: 'in',
            contact: { id: 'cust_crmrev_1', name: 'CRM Winner' },
            text: 'Buying wholesale order',
            at: yesterdayIso,
            referralAdId: launch.adExtId,
          },
        ],
      },
      { actor: SYSTEM, orgId: org.orgId },
    );
    await rows(
      `UPDATE ludy_kernel.conversation SET opened_at = $2::timestamptz, party_id = $3 WHERE org_id = $1 AND external_thread_id = 'thread_crmrev_1'`,
      [org.orgId, yesterdayIso, partyId],
    );
    await seedWonDeal({
      orgId: org.orgId,
      ownerId: org.owner,
      partyId,
      title: 'Wholesale Won Deal 50M',
      amount: '50000000',
      closedAt: `${today}T02:00:00.000Z`,
      currency: 'VND',
    });

    const evalResult = await runAdsOptimizationEvaluation(
      { runtime: rt },
      { actor: asUser(org.owner), orgId: org.orgId },
      { adAccountId: org.accountId, language: 'en', mode: 'deterministic', windowDays: 7, idempotencyKey: randomUUID() },
    );
    const metric = evalResult.campaigns.find((c) => c.launchId === launch.launchId);
    expect(metric?.metrics.results).toBe('0');
    expect(metric?.metrics.revenue).toBe('50000000');
    expect(metric?.metrics.roas).toBe('166.67');
    expect(metric?.status).toBe('healthy');
    expect(evalResult.proposals.find((p) => p.launchId === launch.launchId)).toBeUndefined();
  });

  it('buckets attribution conversations and won deals in a non-ICT ad account time zone (#14331)', async () => {
    const nyZone = 'America/New_York';
    const nyToday = todayIn(nyZone, new Date());
    const targetDay = addDays(nyToday, -2);
    // 20:00Z / 21:00Z fall on `targetDay` in New York (UTC-5 / UTC-4), but on `targetDay + 1` in Vietnam (UTC+7).
    const convAt = `${targetDay}T20:00:00.000Z`;
    const dealClosedAt = `${targetDay}T21:00:00.000Z`;

    const nyOrg = await createTestOrg('ny-tz-attr', '500.00', '10000.00', {
      baseCurrency: 'USD',
      accountCurrency: 'USD',
      timeZone: nyZone,
    });
    const launch = await seedLiveLaunch(nyOrg, 'nytz', '25.00', 'messenger', undefined, 'USD');
    await seedSpendDay(nyOrg, {
      externalObjectId: launch.campaignExtId,
      objectName: 'NY Time Zone Campaign',
      day: targetDay,
      spend: '40.00',
      impressions: 2000,
      clicks: 60,
      reach: 1500,
      results: { message: '1' },
      currency: 'USD',
    });
    const partyId = randomUUID();
    await rows(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'NY Buyer')`, [
      nyOrg.orgId,
      partyId,
    ]);
    await workerRt.execute(
      'kernel.conversation.ingest',
      {
        connectionId: nyOrg.pageConnId,
        events: [
          {
            kind: 'direct',
            threadId: 'thread_nytz_1',
            messageId: 'mid_nytz_1',
            direction: 'in',
            contact: { id: 'cust_nytz_1', name: 'NY Buyer' },
            text: 'Buying from NY',
            at: convAt,
            referralAdId: launch.adExtId,
          },
        ],
      },
      { actor: SYSTEM, orgId: nyOrg.orgId },
    );
    await rows(
      `UPDATE ludy_kernel.conversation SET opened_at = $2::timestamptz, party_id = $3 WHERE org_id = $1 AND external_thread_id = 'thread_nytz_1'`,
      [nyOrg.orgId, convAt, partyId],
    );
    await seedWonDeal({
      orgId: nyOrg.orgId,
      ownerId: nyOrg.owner,
      partyId,
      title: 'NY Deal 120.50',
      amount: '120.50',
      closedAt: dealClosedAt,
      currency: 'USD',
    });

    const report = await rt.query<{
      campaigns: Array<{ campaignExternalId: string; conversations: number; wonDeals: number; wonAmount: string }>;
    }>(
      'ads.attribution.report',
      { adAccountId: nyOrg.accountId, from: targetDay, to: targetDay },
      { actor: asUser(nyOrg.owner), orgId: nyOrg.orgId },
    );
    const camp = report.campaigns.find((c) => c.campaignExternalId === launch.campaignExtId);
    expect(camp?.conversations).toBe(1);
    expect(camp?.wonDeals).toBe(1);
    expect(camp?.wonAmount).toBe('120.50');
  });

  it('canonicalizes IANA zones and falls back to Vietnam time when ad account stores CST (#14406)', async () => {
    // 2026-07-15T05:30:00Z is 2026-07-15 00:30 in America/Chicago (CDT, UTC-5),
    // 2026-07-14 23:30 in PostgreSQL fixed CST (UTC-6), and 2026-07-15 12:30 in Vietnam (UTC+7).
    const julyInstant = '2026-07-15T05:30:00.000Z';
    // 2026-01-15T05:30:00Z is 2026-01-14 23:30 in America/Chicago (CST, UTC-6) and 2026-01-15 12:30 in Vietnam (UTC+7).
    const janInstant = '2026-01-15T05:30:00.000Z';

    const seedSingleTouch = async (org: OrgFixture, tag: string, at: string, amount: string) => {
      const launch = await seedLiveLaunch(org, tag, '25.00', 'messenger', undefined, 'USD');
      const partyId = randomUUID();
      await rows(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', $3)`, [
        org.orgId,
        partyId,
        `Buyer ${tag}`,
      ]);
      await workerRt.execute(
        'kernel.conversation.ingest',
        {
          connectionId: org.pageConnId,
          events: [
            {
              kind: 'direct',
              threadId: `thread_${tag}`,
              messageId: `mid_${tag}`,
              direction: 'in',
              contact: { id: `cust_${tag}`, name: `Buyer ${tag}` },
              text: 'Buying',
              at,
              referralAdId: launch.adExtId,
            },
          ],
        },
        { actor: SYSTEM, orgId: org.orgId },
      );
      await rows(
        `UPDATE ludy_kernel.conversation SET opened_at = $2::timestamptz, party_id = $3 WHERE org_id = $1 AND external_thread_id = $4`,
        [org.orgId, at, partyId, `thread_${tag}`],
      );
      await seedWonDeal({
        orgId: org.orgId,
        ownerId: org.owner,
        partyId,
        title: `Deal ${tag}`,
        amount,
        closedAt: at,
        currency: 'USD',
      });
      return launch;
    };

    const chicagoOrg = await createTestOrg('chi-tz-attr', '500.00', '10000.00', {
      baseCurrency: 'USD',
      accountCurrency: 'USD',
      timeZone: 'America/Chicago',
    });
    const julyLaunch = await seedSingleTouch(chicagoOrg, 'chijuly', julyInstant, '50.00');
    const janLaunch = await seedSingleTouch(chicagoOrg, 'chijan', janInstant, '75.00');

    const julyChi = await rt.query<{
      campaigns: Array<{ campaignExternalId: string; conversations: number; wonDeals: number }>;
    }>(
      'ads.attribution.report',
      { adAccountId: chicagoOrg.accountId, from: '2026-07-15', to: '2026-07-15' },
      { actor: asUser(chicagoOrg.owner), orgId: chicagoOrg.orgId },
    );
    expect(julyChi.campaigns.find((c) => c.campaignExternalId === julyLaunch.campaignExtId)).toMatchObject({
      conversations: 1,
      wonDeals: 1,
    });

    const janChi = await rt.query<{
      campaigns: Array<{ campaignExternalId: string; conversations: number; wonDeals: number }>;
    }>(
      'ads.attribution.report',
      { adAccountId: chicagoOrg.accountId, from: '2026-01-14', to: '2026-01-14' },
      { actor: asUser(chicagoOrg.owner), orgId: chicagoOrg.orgId },
    );
    expect(janChi.campaigns.find((c) => c.campaignExternalId === janLaunch.campaignExtId)).toMatchObject({
      conversations: 1,
      wonDeals: 1,
    });

    // Ambiguous 'CST' on the ad account must NOT be sent to PostgreSQL or JS Intl; it falls back to Asia/Ho_Chi_Minh,
    // so both July and January 05:30Z timestamps land on the 15th in both conversation and won-deal queries.
    const cstOrg = await createTestOrg('cst-tz-attr', '500.00', '10000.00', {
      baseCurrency: 'USD',
      accountCurrency: 'USD',
      timeZone: 'CST',
    });
    const cstJulyLaunch = await seedSingleTouch(cstOrg, 'cstjuly', julyInstant, '60.00');
    const cstJanLaunch = await seedSingleTouch(cstOrg, 'cstjan', janInstant, '80.00');

    const cstJuly = await rt.query<{
      campaigns: Array<{ campaignExternalId: string; conversations: number; wonDeals: number }>;
    }>(
      'ads.attribution.report',
      { adAccountId: cstOrg.accountId, from: '2026-07-15', to: '2026-07-15' },
      { actor: asUser(cstOrg.owner), orgId: cstOrg.orgId },
    );
    expect(cstJuly.campaigns.find((c) => c.campaignExternalId === cstJulyLaunch.campaignExtId)).toMatchObject({
      conversations: 1,
      wonDeals: 1,
    });
    const cstJan = await rt.query<{
      campaigns: Array<{ campaignExternalId: string; conversations: number; wonDeals: number }>;
    }>(
      'ads.attribution.report',
      { adAccountId: cstOrg.accountId, from: '2026-01-15', to: '2026-01-15' },
      { actor: asUser(cstOrg.owner), orgId: cstOrg.orgId },
    );
    expect(cstJan.campaigns.find((c) => c.campaignExternalId === cstJanLaunch.campaignExtId)).toMatchObject({
      conversations: 1,
      wonDeals: 1,
    });
  });
});
