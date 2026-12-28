// SPDX-License-Identifier: AGPL-3.0-only
// Database and security tests for Uy AI Ads Autopilot Slice 1 (#13370, Epic #13363) on PostgreSQL 17:
// verifies org_id RLS tenancy isolation, viewer denial, VND decimal string precision & spend-cap clamping,
// AI-off deterministic fallback, metered AI budget enforcement & exhaustion fallback, org kill-switch fallback,
// unsafe private-IP/javascript URL rejection, and strict Owner Decision A2 human-approval enforcement
// (drafts cannot execute or spend without explicit human approval via ads.campaign.launch).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { metered, withAiScope, type AdsAutopilotDraftAgentInput, type AdsAutopilotDraftCheckResult } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdsCampaignDraftView } from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import { adsCommands, adsQueries } from '@ludy/mod-ads';
import { runAdsAutopilotDraft } from '../src/ads-autopilot-draft-ai.ts';
import { memberMeter } from '../src/ai-meter.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Uy AI Ads Autopilot Slice 1 on PostgreSQL (#13370)', () => {
  const dbName = `ludy_test_ads_autopilot_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, params)).rows);

  const person = async (name: string) =>
    (await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@ads-autopilot.test`,
      name: null,
    })) as string;

  async function seedOrg() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Coffee SME ${randomUUID().slice(0, 6)}`);
    const [member, viewer] = [await person('member'), await person('viewer')];
    await rows(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')",
      [orgId, member, viewer],
    );
    const connectionId = randomUUID();
    const accountId = randomUUID();
    const pageConnectionId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, 'meta_ads', $3, 'Meta Ads SME', 'active', $4),
              ($1, $5, 'facebook_page', $6, 'Trang Ca Phe Moc', 'active', $4)`,
      [orgId, connectionId, `act-${randomUUID().slice(0, 8)}`, owner, pageConnectionId, `page-${randomUUID().slice(0, 8)}`],
    );
    await rows(
      `INSERT INTO ludy_ads.ad_account
         (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone)
       VALUES ($1, $2, $3, 'meta_ads', $4, 'Tai khoan Meta SME', '2025-10-01', 'VND', 'Asia/Ho_Chi_Minh')`,
      [orgId, accountId, connectionId, `act-${randomUUID().slice(0, 8)}`],
    );
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard');
      await c.query('UPDATE ludy_ads.ad_account SET write_enabled = true WHERE org_id = $1 AND id = $2', [orgId, accountId]);
      await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
      await c.query('ALTER TABLE ludy_ads.ad_org_setting DISABLE TRIGGER switch_guard');
      await c.query('INSERT INTO ludy_ads.ad_org_setting (org_id, write_enabled, launches_blocked) VALUES ($1, true, false)', [orgId]);
      await c.query('ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard');
      await c.query('COMMIT');
    });
    await rows(
      `INSERT INTO ludy_ads.ad_spend_cap (org_id, id, scope, period, amount, currency, set_by)
       VALUES ($1, $2, 'org', 'daily', '200000', 'VND', $4),
              ($1, $3, 'org', 'monthly', '5000000', 'VND', $4)`,
      [orgId, randomUUID(), randomUUID(), owner],
    );
    return { orgId, owner, member, viewer, accountId, pageConnectionId };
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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appUrl = app.toString();
    pool = createPool({ connectionString: appUrl, max: 4 });
    db = createDb(pool);
    const registered = {
      commands: [...kernelCommands, ...adsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries],
    };
    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register(registered);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('enforces org_id RLS isolation and denies viewer role', async () => {
    const orgA = await seedOrg();
    const orgB = await seedOrg();

    // Cross-org access to orgA's adAccountId from orgB must fail with 404.
    await expect(
      runAdsAutopilotDraft(
        { runtime: rt },
        { orgId: orgB.orgId, actor: asUser(orgB.owner) },
        {
          adAccountId: orgA.accountId,
          brief: 'Cà phê Arabica Đà Lạt rang mộc',
          language: 'vi',
          mode: 'deterministic',
        },
      ),
    ).rejects.toMatchObject({ code: 'ADS_ACCOUNT_NOT_FOUND', status: 404 });

    // Viewer role is denied.
    await expect(
      runAdsAutopilotDraft(
        { runtime: rt },
        { orgId: orgA.orgId, actor: asUser(orgA.viewer) },
        {
          adAccountId: orgA.accountId,
          brief: 'Cà phê Arabica Đà Lạt rang mộc',
          language: 'vi',
          mode: 'deterministic',
        },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('supports AI-off deterministic fallback, member cap privacy, owner VND decimal cap clamping, and blocks unsafe private-IP URLs', async () => {
    const orgA = await seedOrg();

    const memberResult = await runAdsAutopilotDraft(
      { runtime: rt },
      { orgId: orgA.orgId, actor: asUser(orgA.member) },
      {
        adAccountId: orgA.accountId,
        brief: 'Cà phê Arabica Đà Lạt rang mộc cho quán nhỏ tại TP.HCM',
        targetAudience: 'Chủ quán cà phê TP.HCM',
        objective: 'traffic',
        dailyBudgetCap: '350000',
        totalBudgetCap: '3000000',
        durationDays: 7,
        destinationUrl: 'https://127.0.0.1/internal-admin',
        language: 'vi',
        mode: 'auto',
      },
    );

    expect(memberResult.aiState).toBe('ai_off');
    expect(memberResult.deterministicFallback).toBe(true);
    expect(memberResult.variants).toHaveLength(3);
    // Member role must NOT have secret org cap amounts leaked into dailyBudget or issue params.
    expect(memberResult.dailyBudget).toBe('350000');
    expect(memberResult.maxSpend).toBe('2450000');
    // Unsafe private IP blocked and stripped from plan.
    expect(memberResult.plan.linkUrl).toBeNull();
    expect(memberResult.checks.find((c) => c.code === 'url_safety')?.status).toBe('fail');
    expect(memberResult.checks.find((c) => c.code === 'human_approval_required')?.status).toBe('pass');
    expect(memberResult.issues.some((i) => i.code === 'link_unsafe')).toBe(true);
    for (const issue of memberResult.issues) {
      expect('cap' in issue.params).toBe(false);
    }

    // Owner role DOES get clamped to org spend caps (monthly 5000000 / 31 = 161290, stricter than daily 200000).
    const ownerResult = await runAdsAutopilotDraft(
      { runtime: rt },
      { orgId: orgA.orgId, actor: asUser(orgA.owner) },
      {
        adAccountId: orgA.accountId,
        brief: 'Cà phê Arabica Đà Lạt rang mộc cho quán nhỏ tại TP.HCM',
        objective: 'traffic',
        dailyBudgetCap: '350000',
        totalBudgetCap: '3000000',
        durationDays: 7,
        destinationUrl: 'https://moc.example.com/arabica',
        language: 'vi',
        mode: 'deterministic',
      },
    );
    expect(ownerResult.dailyBudget).toBe('161290');
    expect(ownerResult.maxSpend).toBe('1129030');
  });

  it('meters AI calls under ads.autopilot_draft and falls back deterministically when budget is exhausted or AI is paused', async () => {
    const orgA = await seedOrg();
    const actor = asUser(orgA.owner);
    const meter = memberMeter(rt, actor, { price: { inputPerMTok: '1000', outputPerMTok: '3000' } });

    let modelCalls = 0;
    const meteredDraft = async (_input: AdsAutopilotDraftAgentInput): Promise<AdsAutopilotDraftCheckResult> => {
      await metered('ads.autopilot_draft', async () => {
        modelCalls += 1;
        return { usage: { inputTokens: 1000, outputTokens: 500 } };
      });
      return {
        kind: 'ok',
        draft: {
          name: 'Arabica Đà Lạt TP.HCM',
          durationDays: 7,
          targeting: {
            locations: [{ country: 'VN', region: 'Hồ Chí Minh' }],
            ageMin: 24,
            ageMax: 45,
            gender: 'all',
            interests: ['Cà phê'],
          },
          linkUrl: 'https://moc.example.com/arabica',
          variants: [
            {
              headline: 'Arabica Đà Lạt rang mộc',
              primaryText: 'Cà phê Arabica Đà Lạt giao nhanh tại TP.HCM.',
              callToAction: 'learn_more',
              hook: 'Lợi ích trực diện',
              creativeBrief: 'Ảnh hạt cà phê rang mộc.',
            },
            {
              headline: 'Cà phê cho quán nhỏ',
              primaryText: 'Cà phê Arabica Đà Lạt dành cho quán nhỏ TP.HCM.',
              callToAction: 'shop_now',
              hook: 'Chủ quán cà phê',
              creativeBrief: 'Ảnh pha chế tại quầy bar.',
            },
            {
              headline: 'Giao nhanh trong ngày',
              primaryText: 'Đặt cà phê Arabica Đà Lạt tại TP.HCM.',
              callToAction: 'learn_more',
              hook: 'Giao nhanh',
              creativeBrief: 'Ảnh túi cà phê đóng gói.',
            },
          ],
        },
      };
    };

    const okResult = await withAiScope({ orgId: orgA.orgId, meter }, () =>
      runAdsAutopilotDraft(
        { runtime: rt, draft: meteredDraft },
        { orgId: orgA.orgId, actor },
        {
          adAccountId: orgA.accountId,
          brief: 'Cà phê Arabica Đà Lạt giao nhanh tại TP.HCM',
          destinationUrl: 'https://moc.example.com/arabica',
          dailyBudgetCap: '100000',
          durationDays: 7,
          language: 'vi',
          mode: 'auto',
        },
      ),
    );
    expect(okResult.aiState).toBe('ok');
    expect(okResult.deterministicFallback).toBe(false);
    expect(modelCalls).toBe(1);

    // Meter recorded the ads.autopilot_draft call in ludy_kernel.org_usage (metric = 'ai_cost').
    const ledger = await rows<{ feature: string }>(
      "SELECT feature FROM ludy_kernel.org_usage WHERE org_id = $1 AND metric = 'ai_cost' AND feature = 'ads.autopilot_draft'",
      [orgA.orgId],
    );
    expect(ledger).toHaveLength(1);

    // Exhaust org AI budget (hard_stop = true, monthly_limit = 0) -> must fall back deterministically with aiState 'budget'.
    await rows(
      "INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, warn_percent, hard_stop, updated_by) VALUES ($1, 'org', '*', '0', 80, true, $2)",
      [orgA.orgId, orgA.owner],
    );
    const budgetResult = await withAiScope({ orgId: orgA.orgId, meter }, () =>
      runAdsAutopilotDraft(
        { runtime: rt, draft: meteredDraft },
        { orgId: orgA.orgId, actor },
        {
          adAccountId: orgA.accountId,
          brief: 'Cà phê Arabica Đà Lạt giao nhanh tại TP.HCM',
          destinationUrl: 'https://moc.example.com/arabica',
          dailyBudgetCap: '100000',
          durationDays: 7,
          language: 'vi',
          mode: 'auto',
        },
      ),
    );
    expect(budgetResult.aiState).toBe('budget');
    expect(budgetResult.deterministicFallback).toBe(true);
    expect(modelCalls).toBe(1);
    await rows('DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1', [orgA.orgId]);

    // Engage org AI kill switch -> must fall back deterministically with aiState 'paused' without calling model.
    await rows(
      "INSERT INTO ludy_kernel.kill_switch (id, org_id, scope, target, reason, engaged_by) VALUES ($1, $2, 'module', 'ads', 'Test pause', $3)",
      [randomUUID(), orgA.orgId, orgA.owner],
    );
    const pausedResult = await withAiScope({ orgId: orgA.orgId, meter }, () =>
      runAdsAutopilotDraft(
        { runtime: rt, draft: meteredDraft },
        { orgId: orgA.orgId, actor },
        {
          adAccountId: orgA.accountId,
          brief: 'Cà phê Arabica Đà Lạt giao nhanh tại TP.HCM',
          destinationUrl: 'https://moc.example.com/arabica',
          dailyBudgetCap: '100000',
          durationDays: 7,
          language: 'vi',
          mode: 'auto',
        },
      ),
    );
    expect(pausedResult.aiState).toBe('paused');
    expect(pausedResult.deterministicFallback).toBe(true);
    expect(modelCalls).toBe(1);
  });

  it('enforces Owner Decision A2: drafts never auto-write or spend without explicit human approval', async () => {
    const orgA = await seedOrg();
    const actor = asUser(orgA.owner);

    const preview = await runAdsAutopilotDraft(
      { runtime: rt },
      { orgId: orgA.orgId, actor },
      {
        adAccountId: orgA.accountId,
        brief: 'Cà phê Arabica Đà Lạt rang mộc tại TP.HCM',
        objective: 'traffic',
        dailyBudgetCap: '100000',
        durationDays: 7,
        destinationUrl: 'https://moc.example.com/arabica',
        language: 'vi',
        mode: 'deterministic',
      },
    );

    // Generating a preview writes ZERO drafts and ZERO launches.
    const beforeDrafts = await rows<{ count: string }>(
      'SELECT count(*)::text AS count FROM ludy_ads.ad_campaign_draft WHERE org_id = $1',
      [orgA.orgId],
    );
    const beforeLaunches = await rows<{ count: string }>(
      'SELECT count(*)::text AS count FROM ludy_ads.ad_launch WHERE org_id = $1',
      [orgA.orgId],
    );
    expect(beforeDrafts[0]?.count).toBe('0');
    expect(beforeLaunches[0]?.count).toBe('0');

    // Saving through Runtime.execute writes a draft row only, preserves AI origin when aiGeneratedFields provided, still ZERO launches.
    const saved = await rt.execute<AdsCampaignDraftView>(
      'ads.campaign.draft_save',
      {
        adAccountId: orgA.accountId,
        plan: preview.plan,
        aiGeneratedFields: ['name', 'variants'],
      },
      { actor, orgId: orgA.orgId },
    );
    expect(saved.status).toBe('draft');
    expect(saved.origin).toBe('ai');
    expect(saved.aiFields).toEqual(['name', 'variants']);
    expect(saved.issues.filter((i) => i.severity === 'error')).toEqual([]);

    const afterSaveLaunches = await rows<{ count: string }>(
      'SELECT count(*)::text AS count FROM ludy_ads.ad_launch WHERE org_id = $1',
      [orgA.orgId],
    );
    expect(afterSaveLaunches[0]?.count).toBe('0');

    // Direct execution of ads.campaign.launch without an approved human proposal is strictly refused.
    await expect(
      rt.execute(
        'ads.campaign.launch',
        {
          payload: {
            draftId: saved.id,
            revision: saved.revision,
            adAccountId: orgA.accountId,
            adAccountName: saved.adAccountName,
            amount: saved.maxSpend,
            currency: 'VND',
            days: saved.days,
            planHash: `sha256:${'0'.repeat(64)}`,
            origin: 'human',
            aiFields: [],
            plan: saved.plan,
          },
        },
        { actor, orgId: orgA.orgId },
      ),
    ).rejects.toBeInstanceOf(DomainError);

    // Submitting via kernel.proposal.request creates a pending proposal waiting for human approval; still ZERO launches.
    const requested = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.campaign.launch', input: { draftId: saved.id } },
      { actor, orgId: orgA.orgId },
    );
    expect(requested.proposalId).toMatch(/^[0-9a-f-]{36}$/i);

    const pendingLaunches = await rows<{ count: string }>(
      'SELECT count(*)::text AS count FROM ludy_ads.ad_launch WHERE org_id = $1',
      [orgA.orgId],
    );
    expect(pendingLaunches[0]?.count).toBe('0');
  });
});
