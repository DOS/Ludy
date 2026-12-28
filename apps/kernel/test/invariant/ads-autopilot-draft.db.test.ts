// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Uy AI Ads Autopilot Slice 1 (#13370, Epic #13363):
//   1. Cross-org org_id RLS isolation refuses reading another organization's ad account (404),
//      and viewer role is strictly refused (403).
//   2. Member spend-cap privacy never leaks org cap ceilings into budget output or issue params,
//      and unsafe private-IP or javascript: URLs are stripped and flagged as failing url_safety.
//   3. Metered AI calls record under ads.autopilot_draft, and budget exhaustion (hard_stop) or
//      an engaged org/module ads kill switch falls back deterministically with zero model calls.
//   4. Owner Decision A2: generating or saving a campaign draft never executes or spends,
//      direct ads.campaign.launch without an approved proposal is refused, and submitting for
//      approval creates a pending proposal with zero ad launches.
// Part of the invariant suite: imports only package code under test and ./fixtures/*, never helpers outside test/invariant/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { metered, withAiScope, type AdsAutopilotDraftAgentInput, type AdsAutopilotDraftCheckResult } from '@ludy/agent';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdsCampaignDraftView } from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { adsCommands, adsManifest, adsQueries } from '@ludy/mod-ads';
import { runAdsAutopilotDraft } from '../../src/ads-autopilot-draft-ai.ts';
import { memberMeter } from '../../src/ai-meter.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Uy AI Ads Autopilot Slice 1 security invariants (#13370)', () => {
  const dbName = `ludy_test_ads_autopilot_s1_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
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
      email: `${name}-${randomUUID().slice(0, 8)}@ads-autopilot-inv.test`,
      name: null,
    })) as string;

  async function seedOrg() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Autopilot Inv SME ${randomUUID().slice(0, 6)}`);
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
       VALUES ($1, $2, 'meta_ads', $3, 'Meta Ads Inv', 'active', $4),
              ($1, $5, 'facebook_page', $6, 'Trang Ca Phe Inv', 'active', $4)`,
      [orgId, connectionId, `act-${randomUUID().slice(0, 8)}`, owner, pageConnectionId, `page-${randomUUID().slice(0, 8)}`],
    );
    await rows(
      `INSERT INTO ludy_ads.ad_account
         (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone)
       VALUES ($1, $2, $3, 'meta_ads', $4, 'Tai khoan Meta Inv', '2025-10-01', 'VND', 'Asia/Ho_Chi_Minh')`,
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
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const app = new URL(adminUrl);
    app.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    app.password = 'test-app-pw';
    appPool = createDbPool({ connectionString: app.toString(), max: 4 }, dbIds);
    db = createDb(appPool);
    const registered = {
      commands: [...kernelCommands, ...adsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries],
    };
    rt = new Runtime(db, {
      manifests: [...TEST_MANIFESTS, adsManifest.tables],
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register(registered);
  }, 180_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('enforces org_id RLS isolation and denies viewer role', async () => {
    const orgA = await seedOrg();
    const orgB = await seedOrg();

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

  it('protects org spend caps from member disclosure and blocks unsafe private-IP/javascript URLs', async () => {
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
    expect(memberResult.dailyBudget).toBe('350000');
    expect(memberResult.maxSpend).toBe('2450000');
    expect(memberResult.plan.linkUrl).toBeNull();
    expect(memberResult.checks.find((c) => c.code === 'url_safety')?.status).toBe('fail');
    expect(memberResult.checks.find((c) => c.code === 'human_approval_required')?.status).toBe('pass');
    expect(memberResult.issues.some((i) => i.code === 'link_unsafe')).toBe(true);
    for (const issue of memberResult.issues) {
      expect('cap' in issue.params).toBe(false);
    }

    const jsUrlResult = await runAdsAutopilotDraft(
      { runtime: rt },
      { orgId: orgA.orgId, actor: asUser(orgA.owner) },
      {
        adAccountId: orgA.accountId,
        brief: 'Cà phê Arabica Đà Lạt rang mộc',
        objective: 'traffic',
        destinationUrl: 'javascript:alert(1)',
        language: 'vi',
        mode: 'deterministic',
      },
    );
    expect(jsUrlResult.plan.linkUrl).toBeNull();
    expect(jsUrlResult.checks.find((c) => c.code === 'url_safety')?.status).toBe('fail');
  });

  it('enforces AI budget hard-stop and ads kill switch with deterministic fallback', async () => {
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

    const ledger = await rows<{ feature: string }>(
      "SELECT feature FROM ludy_kernel.org_usage WHERE org_id = $1 AND metric = 'ai_cost' AND feature = 'ads.autopilot_draft'",
      [orgA.orgId],
    );
    expect(ledger).toHaveLength(1);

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

    await rows(
      "INSERT INTO ludy_kernel.kill_switch (id, org_id, scope, target, reason, engaged_by) VALUES ($1, $2, 'module', 'ads', 'Invariant pause', $3)",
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

    const afterSaveLaunches = await rows<{ count: string }>(
      'SELECT count(*)::text AS count FROM ludy_ads.ad_launch WHERE org_id = $1',
      [orgA.orgId],
    );
    expect(afterSaveLaunches[0]?.count).toBe('0');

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
