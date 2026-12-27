// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Uy Autopilot (#13209, Wave K4):
//   - DB trigger `ludy_ads.autopilot_policy_guard` enforces approved R3 proposal + SHA-256 policy_hash on activation
//     and refuses silent parameter mutations without re-approval.
//   - Zero-conversion bleeder auto-pause runs deterministically with AI off (`noteWriter: null`), emits
//     `ads.manage.queued`, attaches deterministic Vietnamese commentary, and produces zero-PII wake items.
//   - CRITICAL lower-first rebalance safety invariant (both runtime and DB trigger `manage_change_guard`):
//     Phase 1 queues ONLY loser `budget_lower`; direct winner `budget_raise` before loser is `applied` or with
//     `raise > confirmedLowered` is refused at the DB layer (`ADS_MANAGE_FORBIDDEN`); Phase 2 queues winner raise
//     <= confirmedLowered only after loser is `applied`; if loser fails, winner raise is NEVER queued.
//   - Emergency kill switch `ads.pause_all` immediately pauses active policies (`paused_reason = 'kill_switch'`).
//   - Cross-tenant RLS isolates policies and actions across organizations.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  AdsAutopilotActionView,
  AdsAutopilotPolicyProposeInput,
  AdsAutopilotStateView,
  EngageWakeAdsAutopilot,
} from '@ludy/kernel-contract';
import { mintContextToken, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { addDays, adsCommands, adsQueries, autopilotPolicyHash, todayIn } from '@ludy/mod-ads';
import { runAdsAutopilotForOrg } from '../src/ads-autopilot.ts';
import { adsAutopilotItems } from '../src/mcp-wake-engage.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const PLAN_HASH = `sha256:${'a'.repeat(64)}`;
const ADS_WAKE_SCOPES = ['ludy.read', 'ludy.ads.draft'];

suite('Uy Autopilot guardrails and lower-first rebalance on PostgreSQL (Wave K4, #13209)', () => {
  const dbName = `ludy_test_ads_autopilot_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let worker: Runtime;
  let db: Db;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({ ...asUser(userId), aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);
  const person = async (name: string) =>
    (await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@autopilot.test`,
      name: null,
    })) as string;

  interface Org {
    orgId: string;
    entityId: string;
    owner: string;
    admin: string;
    member: string;
    accountId: string;
  }

  async function createTestOrg(): Promise<Org> {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Autopilot Org ${randomUUID().slice(0, 6)}`);
    const [adm, member] = [await person('admin'), await person('member')];
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')", [
      orgId,
      adm,
      member,
    ]);
    const entityId = (await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true', [orgId]))[0]
      ?.id as string;
    const connectionId = randomUUID();
    const accountId = randomUUID();
    await rows(
      "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox_ads', $3, 'Quảng cáo Autopilot', $4)",
      [orgId, connectionId, `act-${randomUUID().slice(0, 8)}`, owner],
    );
    await rows(
      "INSERT INTO ludy_ads.ad_account (org_id, id, legal_entity_id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone, result_kind) VALUES ($1, $2, $3, $4, 'sandbox_ads', $5, 'Tài khoản Autopilot', '2026-01-01', 'VND', 'Asia/Ho_Chi_Minh', 'purchase')",
      [orgId, accountId, entityId, connectionId, `act-${randomUUID().slice(0, 8)}`],
    );
    await rows(
      "INSERT INTO ludy_ads.ad_spend_cap (org_id, id, scope, period, amount, currency, set_by) VALUES ($1, $2, 'org', 'daily', '5000000', 'VND', $4), ($1, $3, 'org', 'monthly', '100000000', 'VND', $4)",
      [orgId, randomUUID(), randomUUID(), owner],
    );
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_org_setting DISABLE TRIGGER switch_guard');
      await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard');
      await c.query('INSERT INTO ludy_ads.ad_org_setting (org_id, write_enabled, launches_blocked) VALUES ($1, true, false)', [orgId]);
      await c.query('UPDATE ludy_ads.ad_account SET write_enabled = true WHERE org_id = $1 AND id = $2', [orgId, accountId]);
      await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
      await c.query('ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard');
      await c.query('COMMIT');
    });
    return { orgId, entityId, owner, admin: adm, member, accountId };
  }

  async function seedLiveLaunch(
    o: Org,
    params: { dailyBudget: string; campaignExtId: string; adSetExtId: string; campaignName: string },
  ): Promise<{ launchId: string; campaignExtId: string; adSetExtId: string }> {
    const draftId = randomUUID();
    const proposalId = randomUUID();
    const launchId = randomUUID();
    const today = todayIn('Asia/Ho_Chi_Minh', new Date());
    const startOn = addDays(today, -2);
    const endOn = addDays(today, 10);
    const totalAmount = String(Number(params.dailyBudget) * 13);
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_campaign_draft DISABLE TRIGGER campaign_draft_guard');
        await c.query('ALTER TABLE ludy_ads.ad_launch DISABLE TRIGGER launch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_object DISABLE TRIGGER object_guard');
        await c.query(
          `INSERT INTO ludy_ads.ad_campaign_draft
             (org_id, id, ad_account_id, legal_entity_id, name, objective, status, daily_budget, start_on, end_on, origin, proposal_id, approved_at, created_by)
           VALUES ($1, $2, $3, $4, $5, 'traffic', 'approved', $6, $7, $8, 'human', $9, pg_catalog.now(), $10)`,
          [o.orgId, draftId, o.accountId, o.entityId, params.campaignName, params.dailyBudget, startOn, endOn, proposalId, o.owner],
        );
        await c.query(
          `INSERT INTO ludy_ads.ad_launch
             (org_id, id, ad_account_id, legal_entity_id, draft_id, proposal_id, plan_hash, state, step, currency, daily_budget, start_on, end_on, amount, commit_until, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'live', 'live', 'VND', $8, $9, $10, $11, $10, $12)`,
          [o.orgId, launchId, o.accountId, o.entityId, draftId, proposalId, PLAN_HASH, params.dailyBudget, startOn, endOn, totalAmount, o.owner],
        );
        await c.query(
          `INSERT INTO ludy_ads.ad_object
             (org_id, id, ad_account_id, legal_entity_id, launch_id, slot, level, external_id, name, configured_status)
           VALUES ($1, $2, $3, $4, $5, 'campaign', 'campaign', $6, $7, 'paused'),
                  ($1, $8, $3, $4, $5, 'ad_set', 'ad_set', $9, $10, 'paused')`,
          [
            o.orgId,
            randomUUID(),
            o.accountId,
            o.entityId,
            launchId,
            params.campaignExtId,
            params.campaignName,
            randomUUID(),
            params.adSetExtId,
            `${params.campaignName} AdSet`,
          ],
        );
        await c.query('ALTER TABLE ludy_ads.ad_object ENABLE ALWAYS TRIGGER object_guard');
        await c.query('ALTER TABLE ludy_ads.ad_launch ENABLE ALWAYS TRIGGER launch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_campaign_draft ENABLE ALWAYS TRIGGER campaign_draft_guard');
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });
    return { launchId, campaignExtId: params.campaignExtId, adSetExtId: params.adSetExtId };
  }

  async function seedSpendDay(
    o: Org,
    params: { externalObjectId: string; objectName: string; spend: string; purchases: string | null; impressions?: number; clicks?: number; reach?: number },
  ): Promise<void> {
    const today = todayIn('Asia/Ho_Chi_Minh', new Date());
    await rows(
      `INSERT INTO ludy_ads.ad_spend_day
         (org_id, ad_account_id, legal_entity_id, level, external_object_id, object_name, day, currency, spend, impressions, clicks, reach, results)
       VALUES ($1, $2, $3, 'campaign', $4, $5, $6::date, 'VND', $7, $8, $9, $10, $11::jsonb)`,
      [
        o.orgId,
        o.accountId,
        o.entityId,
        params.externalObjectId,
        params.objectName,
        today,
        params.spend,
        params.impressions ?? 2000,
        params.clicks ?? 30,
        params.reach ?? 1500,
        params.purchases === null ? '{}' : JSON.stringify({ purchase: params.purchases }),
      ],
    );
  }

  async function activatePolicy(o: Org, over: Partial<AdsAutopilotPolicyProposeInput> = {}): Promise<string> {
    const input: AdsAutopilotPolicyProposeInput = {
      adAccountId: o.accountId,
      weeklyCap: '5000000',
      monthlyCap: '15000000',
      targetCpa: '100000',
      targetRoas: null,
      maxZeroResultSpend: '300000',
      autoPauseEnabled: true,
      autoRebalanceEnabled: true,
      maxShiftPct: '20',
      expiresAt: null,
      ...over,
    };
    const req = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.autopilot.policy_activate', input },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    await rt.execute('kernel.proposal.approve', { id: req.proposalId, revision: 1 }, { actor: asMfa(o.admin), orgId: o.orgId });
    const found = await rows<{ id: string }>('SELECT id FROM ludy_ads.ad_autopilot_policy WHERE org_id = $1 AND ad_account_id = $2', [
      o.orgId,
      o.accountId,
    ]);
    return found[0]?.id as string;
  }

  async function withTenantContext<T>(
    o: Org,
    actor: { type: 'user'; userId: string } | { type: 'system'; component: string },
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await (actor.type === 'system' ? workerPool : pool).connect();
    try {
      await client.query('BEGIN');
      if (actor.type === 'system') {
        await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
      } else {
        const token = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '', {
          userId: actor.userId,
          orgId: o.orgId,
          sessionId: null,
          aal: 'aal2',
          mfaAt: Math.floor(Date.now() / 1000),
        });
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, token]);
      }
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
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
    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    pool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 6 });
    db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 6 });
    const registered = {
      commands: [...kernelCommands, ...adsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registered);
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function createMcpWakeActor(o: Org): Promise<UserActor> {
    const grantId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $5, 'Uy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, 'company', NULL)`,
      [o.orgId, grantId, o.owner, `oauth-${grantId}`, `client-${grantId}`, ADS_WAKE_SCOPES],
    );
    return {
      type: 'user',
      userId: o.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Uy', scopes: ADS_WAKE_SCOPES },
    };
  }

  it('requires approved R3 proposal to activate and blocks direct unapproved activation or silent mutation via DB guard', async () => {
    const o = await createTestOrg();
    const fakeHash = autopilotPolicyHash({
      adAccountId: o.accountId,
      currency: 'VND',
      resultKind: 'purchase',
      weeklyCap: '5000000',
      monthlyCap: '15000000',
      targetCpa: '100000',
      targetRoas: null,
      maxZeroResultSpend: '300000',
      autoPauseEnabled: true,
      autoRebalanceEnabled: true,
      maxShiftPct: '20',
      expiresAt: null,
    });

    // targetRoas is cleanly rejected until per-campaign attributed revenue feeds exist.
    await expect(
      rt.execute(
        'ads.autopilot.policy_propose',
        {
          adAccountId: o.accountId,
          weeklyCap: '5000000',
          monthlyCap: '15000000',
          targetCpa: null,
          targetRoas: '2.5',
          maxZeroResultSpend: '300000',
          autoPauseEnabled: true,
          autoRebalanceEnabled: false,
          maxShiftPct: '20',
          expiresAt: null,
        },
        { actor: asMfa(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'ADS_AUTOPILOT_ROAS_UNSUPPORTED' });

    // Direct INSERT with status = 'active' without approved proposal is refused by autopilot_policy_guard.
    await expect(
      withTenantContext(o, { type: 'user', userId: o.owner }, (c) =>
        c.query(
          `INSERT INTO ludy_ads.ad_autopilot_policy
             (org_id, ad_account_id, legal_entity_id, weekly_cap, monthly_cap, currency, result_kind, target_cpa, max_zero_result_spend, auto_pause_enabled, auto_rebalance_enabled, max_shift_pct, status, policy_hash, proposal_id, approved_by, approved_at)
           VALUES ($1, $2, $3, '5000000', '15000000', 'VND', 'purchase', '100000', '300000', true, true, '20', 'active', $4, $5, $6, now())`,
          [o.orgId, o.accountId, o.entityId, fakeHash, randomUUID(), o.owner],
        ),
      ),
    ).rejects.toThrow(/ADS_AUTOPILOT_FORBIDDEN/);

    // Approved R3 proposal activates cleanly.
    const policyId = await activatePolicy(o);
    const state = await rt.query<AdsAutopilotStateView>('ads.autopilot.state', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(state.policies).toHaveLength(1);
    expect(state.policies[0]).toMatchObject({
      id: policyId,
      status: 'active',
      monthlyCap: '15000000.00',
      policyHash: fakeHash,
    });

    // Silent mutation of monthly_cap on active policy without re-approval is refused by DB trigger.
    await expect(
      withTenantContext(o, { type: 'user', userId: o.owner }, (c) =>
        c.query("UPDATE ludy_ads.ad_autopilot_policy SET monthly_cap = '99000000' WHERE org_id = $1 AND id = $2", [o.orgId, policyId]),
      ),
    ).rejects.toThrow(/ADS_AUTOPILOT_FORBIDDEN/);
  });

  it('auto-pauses zero-conversion bleeders with AI off, emits ads.manage.queued, and surfaces zero-PII wake items', async () => {
    const o = await createTestOrg();
    await activatePolicy(o, { autoRebalanceEnabled: false, maxZeroResultSpend: '300000' });
    await seedLiveLaunch(o, {
      dailyBudget: '200000',
      campaignExtId: 'camp_bleeder_1',
      adSetExtId: 'adset_bleeder_1',
      campaignName: 'Bleeder Campaign',
    });
    await seedSpendDay(o, {
      externalObjectId: 'camp_bleeder_1',
      objectName: 'Bleeder Campaign',
      spend: '350000',
      purchases: null,
    });

    // Run 100% with AI off (noteWriter: null, meter: null).
    const tally = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, o.orgId);
    expect(tally).toMatchObject({
      skipped: false,
      policiesEvaluated: 1,
      actionsCreated: 1,
      queuedChanges: 1,
      notesAttached: 1,
    });

    const actions = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      actionKind: 'auto_pause',
      reasonCode: 'zero_result_bleeder',
      state: 'queued',
    });
    expect(Number(actions[0]!.spendDelta)).toBeLessThanOrEqual(0);
    expect(actions[0]!.aiNote).toContain('350000.00 VND');
    expect(actions[0]!.manageChangeIds).toHaveLength(1);

    const queuedEvents = await rows<{ type: string }>(
      "SELECT type FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'ads.manage.queued' AND payload ->> 'changeId' = $2",
      [o.orgId, actions[0]!.manageChangeIds[0]],
    );
    expect(queuedEvents).toHaveLength(1);

    // Pause wake fires only once the platform confirms the pause (`state = 'applied'`).
    const mcpActor = await createMcpWakeActor(o);
    const wakeBeforeApply = await worker.query<EngageWakeAdsAutopilot>('ads.wake.autopilot', {}, { actor: mcpActor, orgId: o.orgId });
    expect(wakeBeforeApply.paused).toEqual([]);

    await withTenantContext(o, { type: 'system', component: 'ads.manage' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'applied' WHERE org_id = $1 AND id = $2", [o.orgId, actions[0]!.manageChangeIds[0]]),
    );
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, o.orgId);

    // Zero-PII wake read & item builder via authenticated company MCP grant (`ludy.read`); browser callers are refused.
    await expect(rt.query('ads.wake.autopilot', {}, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
    const wakeRead = await worker.query<EngageWakeAdsAutopilot>('ads.wake.autopilot', {}, { actor: mcpActor, orgId: o.orgId });
    expect(wakeRead.paused).toHaveLength(1);
    const wakeItems = adsAutopilotItems(wakeRead);
    expect(wakeItems[0]?.type).toBe('ads.autopilot_paused');
    expect(JSON.stringify(wakeItems[0]?.data)).not.toContain('Bleeder Campaign');
  });

  it('enforces lower-first paired rebalance in DB guard and runtime sweep (and never raises winner on loser failure)', async () => {
    const o = await createTestOrg();
    await activatePolicy(o, { targetCpa: '100000', autoPauseEnabled: true, autoRebalanceEnabled: true, maxShiftPct: '20' });
    const loser = await seedLiveLaunch(o, {
      dailyBudget: '200000',
      campaignExtId: 'camp_loser_1',
      adSetExtId: 'adset_loser_1',
      campaignName: 'Loser Campaign',
    });
    const winner = await seedLiveLaunch(o, {
      dailyBudget: '150000',
      campaignExtId: 'camp_winner_1',
      adSetExtId: 'adset_winner_1',
      campaignName: 'Winner Campaign',
    });
    // Loser CPA = 140k (> 100k target, < 150k pause); Winner CPA = 50k (<= 100k target).
    await seedSpendDay(o, { externalObjectId: 'camp_loser_1', objectName: 'Loser Campaign', spend: '280000', purchases: '2' });
    await seedSpendDay(o, { externalObjectId: 'camp_winner_1', objectName: 'Winner Campaign', spend: '200000', purchases: '4' });

    // Sweep 1: Phase 1 queues ONLY loser budget_lower (200k -> 160k, shift 40k).
    const sweep1 = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, o.orgId);
    expect(sweep1.actionsCreated).toBe(1);
    expect(sweep1.queuedChanges).toBe(1);

    const actionsAfter1 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(actionsAfter1[0]).toMatchObject({
      actionKind: 'auto_rebalance',
      reasonCode: 'loser_to_winner_rebalance',
      state: 'pending_lower',
    });
    const actionId = actionsAfter1[0]!.id;
    const loserChangeId = actionsAfter1[0]!.manageChangeIds[0]!;

    // DB lower-first invariant: trying to queue winner budget_raise BEFORE loser budget_lower is applied MUST FAIL.
    await expect(
      withTenantContext(o, { type: 'system', component: 'ads.autopilot' }, (c) =>
        c.query(
          `SELECT ludy_ads.autopilot_queue_manage_change($1, $2, $3, $4, 'budget_raise', 'ad_set', 'ad_set', $5, 150000, 190000)`,
          [actionId, winner.launchId, o.accountId, o.entityId, winner.adSetExtId],
        ),
      ),
    ).rejects.toThrow(/ADS_MANAGE_FORBIDDEN/);

    // Mark loser budget_lower as `applied` (as system worker would after platform confirms).
    await withTenantContext(o, { type: 'system', component: 'ads.manage' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'applied' WHERE org_id = $1 AND id = $2", [o.orgId, loserChangeId]),
    );

    // DB lower-first invariant: trying to raise winner by 40001 (> 40000 confirmed lowered) MUST FAIL.
    await expect(
      withTenantContext(o, { type: 'system', component: 'ads.autopilot' }, (c) =>
        c.query(
          `SELECT ludy_ads.autopilot_queue_manage_change($1, $2, $3, $4, 'budget_raise', 'ad_set', 'ad_set', $5, 150000, 190001)`,
          [actionId, winner.launchId, o.accountId, o.entityId, winner.adSetExtId],
        ),
      ),
    ).rejects.toThrow(/ADS_MANAGE_FORBIDDEN/);

    // Sweep 2: Phase 2 queues winner budget_raise (150k -> 190k, exactly 40k) and moves action to `pending_raise`.
    const sweep2 = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, o.orgId);
    expect(sweep2.actionsReconciled).toBe(1);
    expect(sweep2.queuedChanges).toBe(1);

    const actionsAfter2 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(actionsAfter2[0]).toMatchObject({
      state: 'pending_raise',
      spendDelta: '0.00',
    });
    expect(actionsAfter2[0]!.manageChangeIds).toHaveLength(2);
    const winnerChangeId = actionsAfter2[0]!.manageChangeIds[1]!;

    // Mark winner raise as `applied` -> Sweep 3 settles action as `applied`.
    await withTenantContext(o, { type: 'system', component: 'ads.manage' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'applied' WHERE org_id = $1 AND id = $2", [o.orgId, winnerChangeId]),
    );
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, o.orgId);
    const actionsAfter3 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(actionsAfter3[0]?.state).toBe('applied');

    // Partial provider failure case: loser lower fails -> action settles `failed` and winner raise is NEVER queued.
    const oFail = await createTestOrg();
    await activatePolicy(oFail, { targetCpa: '100000', autoPauseEnabled: true, autoRebalanceEnabled: true, maxShiftPct: '20' });
    await seedLiveLaunch(oFail, { dailyBudget: '200000', campaignExtId: 'camp_f_loser', adSetExtId: 'adset_f_loser', campaignName: 'Fail Loser' });
    await seedLiveLaunch(oFail, { dailyBudget: '150000', campaignExtId: 'camp_f_win', adSetExtId: 'adset_f_win', campaignName: 'Fail Winner' });
    await seedSpendDay(oFail, { externalObjectId: 'camp_f_loser', objectName: 'Fail Loser', spend: '280000', purchases: '2' });
    await seedSpendDay(oFail, { externalObjectId: 'camp_f_win', objectName: 'Fail Winner', spend: '200000', purchases: '4' });

    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oFail.orgId);
    const failActions1 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oFail.owner), orgId: oFail.orgId });
    const failLoserChange = failActions1[0]!.manageChangeIds[0]!;
    await withTenantContext(oFail, { type: 'system', component: 'ads.manage' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'failed', code = 'provider_error' WHERE org_id = $1 AND id = $2", [
        oFail.orgId,
        failLoserChange,
      ]),
    );
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oFail.orgId);
    const failActions2 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oFail.owner), orgId: oFail.orgId });
    expect(failActions2[0]).toMatchObject({ state: 'failed', spendDelta: '0.00' });
    expect(failActions2[0]!.manageChangeIds).toHaveLength(1);
    const raiseCount = await rows<{ n: string }>(
      "SELECT COUNT(*)::text AS n FROM ludy_ads.ad_manage_change WHERE org_id = $1 AND kind = 'budget_raise'",
      [oFail.orgId],
    );
    expect(raiseCount[0]?.n).toBe('0');
    expect(loser.launchId).not.toBe(winner.launchId);
  });

  it('halts active policies immediately on ads.pause_all kill switch and enforces cross-tenant RLS isolation', async () => {
    const orgA = await createTestOrg();
    const orgB = await createTestOrg();
    await activatePolicy(orgA);

    // Org B cannot see Org A's policy.
    const stateB = await rt.query<AdsAutopilotStateView>('ads.autopilot.state', {}, { actor: asUser(orgB.owner), orgId: orgB.orgId });
    expect(stateB.policies).toEqual([]);

    // Emergency kill switch `ads.pause_all` immediately pauses active autopilot policies.
    await rt.execute('ads.pause_all', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    const stateAfterKill = await rt.query<AdsAutopilotStateView>('ads.autopilot.state', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(stateAfterKill.policies[0]).toMatchObject({
      status: 'paused',
      pausedReason: 'kill_switch',
    });

    // Direct revoke transitions policy to `revoked`.
    await rt.execute('ads.autopilot.policy_revoke', { adAccountId: orgA.accountId }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    const stateAfterRevoke = await rt.query<AdsAutopilotStateView>('ads.autopilot.state', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(stateAfterRevoke.policies[0]?.status).toBe('revoked');
  });
});
