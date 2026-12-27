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
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  AdsAutopilotActionView,
  AdsAutopilotPolicyProposeInput,
  AdsAutopilotStateView,
  EngageWakeAdsAutopilot,
  TodayItem,
} from '@ludy/kernel-contract';
import { CredentialVault, DomainError, mintContextToken, parseVaultKey, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { addDays, adsCommands, adsQueries, autopilotPolicyHash, todayIn, type ManageBegin } from '@ludy/mod-ads';
import { runAdsAutopilotForOrg } from '../src/ads-autopilot.ts';
import { adsAutopilotItems } from '../src/mcp-wake-engage.ts';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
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
    externalAccountId: string;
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
    const writeConnectionId = randomUUID();
    const accountId = randomUUID();
    const externalAccountId = `act-${randomUUID().slice(0, 8)}`;
    await rows(
      "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox_ads', $4, 'Quảng cáo Autopilot', $5), ($1, $3, 'sandboxwrite_ads', $4, 'Quảng cáo Autopilot Ghi', $5)",
      [orgId, connectionId, writeConnectionId, externalAccountId, owner],
    );
    const today = todayIn('Asia/Ho_Chi_Minh', new Date());
    await rows(
      "INSERT INTO ludy_ads.ad_account (org_id, id, legal_entity_id, channel_connection_id, provider, external_account_id, name, backfill_from, synced_through, currency, time_zone, result_kind) VALUES ($1, $2, $3, $4, 'sandbox_ads', $5, 'Tài khoản Autopilot', '2026-01-01', $6::date, 'VND', 'Asia/Ho_Chi_Minh', 'purchase')",
      [orgId, accountId, entityId, connectionId, externalAccountId, today],
    );
    await rows(
      "INSERT INTO ludy_ads.ad_spend_cap (org_id, id, scope, period, amount, currency, set_by) VALUES ($1, $2, 'org', 'daily', '5000000', 'VND', $4), ($1, $3, 'org', 'monthly', '100000000', 'VND', $4)",
      [orgId, randomUUID(), randomUUID(), owner],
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
          writeConnectionId,
        ]);
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER write_connection_guard');
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    });
    return { orgId, entityId, owner, admin: adm, member, accountId, externalAccountId };
  }

  async function seedLiveLaunch(
    o: Org,
    params: {
      dailyBudget: string;
      campaignExtId: string;
      adSetExtId: string;
      campaignName: string;
      startOnOffsetDays?: number;
      endOnOffsetDays?: number;
    },
  ): Promise<{ launchId: string; campaignExtId: string; adSetExtId: string }> {
    const draftId = randomUUID();
    const proposalId = randomUUID();
    const launchId = randomUUID();
    const today = todayIn('Asia/Ho_Chi_Minh', new Date());
    const startOffset = params.startOnOffsetDays ?? -2;
    const endOffset = params.endOnOffsetDays ?? 10;
    const startOn = addDays(today, startOffset);
    const endOn = addDays(today, endOffset);
    const totalDays = Math.max(1, endOffset - startOffset + 1);
    const totalAmount = new Decimal(params.dailyBudget).mul(totalDays).toFixed();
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
                  ($1, $8, $3, $4, $5, 'ad_set', 'ad_set', $9, $10, 'paused'),
                  ($1, $11, $3, $4, $5, 'ad_1', 'ad', $12, $13, 'paused')`,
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
            randomUUID(),
            `${params.adSetExtId}_ad1`,
            `${params.campaignName} Ad 1`,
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

  async function seedAccountSpendDay(o: Org, params: { spend: string; dayOffset?: number }): Promise<void> {
    const day = addDays(todayIn('Asia/Ho_Chi_Minh', new Date()), params.dayOffset ?? 0);
    await rows(
      `INSERT INTO ludy_ads.ad_spend_day
         (org_id, ad_account_id, legal_entity_id, level, external_object_id, object_name, day, currency, spend, impressions, clicks, reach, results)
       VALUES ($1, $2, $3, 'account', $4, '', $5::date, 'VND', $6, 2000, 30, 1500, '{}'::jsonb)
       ON CONFLICT (org_id, ad_account_id, level, external_object_id, day)
       DO UPDATE SET spend = EXCLUDED.spend`,
      [o.orgId, o.accountId, o.entityId, o.externalAccountId, day, params.spend],
    );
  }

  async function seedSpendDay(
    o: Org,
    params: {
      externalObjectId: string;
      objectName: string;
      spend: string;
      purchases: string | null;
      impressions?: number;
      clicks?: number;
      reach?: number;
      dayOffset?: number;
      skipAccountRow?: boolean;
    },
  ): Promise<void> {
    const day = addDays(todayIn('Asia/Ho_Chi_Minh', new Date()), params.dayOffset ?? 0);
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
        day,
        params.spend,
        params.impressions ?? 2000,
        params.clicks ?? 30,
        params.reach ?? 1500,
        params.purchases === null ? '{}' : JSON.stringify({ purchase: params.purchases }),
      ],
    );
    if (!params.skipAccountRow) {
      await rows(
        `INSERT INTO ludy_ads.ad_spend_day
           (org_id, ad_account_id, legal_entity_id, level, external_object_id, object_name, day, currency, spend, impressions, clicks, reach, results)
         VALUES ($1, $2, $3, 'account', $4, '', $5::date, 'VND', $6, $7, $8, $9, '{}'::jsonb)
         ON CONFLICT (org_id, ad_account_id, level, external_object_id, day)
         DO UPDATE SET spend = ludy_ads.ad_spend_day.spend + EXCLUDED.spend`,
        [
          o.orgId,
          o.accountId,
          o.entityId,
          o.externalAccountId,
          day,
          params.spend,
          params.impressions ?? 2000,
          params.clicks ?? 30,
          params.reach ?? 1500,
        ],
      );
    }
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

  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  async function createMcpWakeActor(o: Org): Promise<UserActor> {
    const grantId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $5, 'Uy', 'client.example.com', $6::text[], $4, clock_timestamp(), now() + interval '30 days', $3, 'company', NULL)`,
      [o.orgId, grantId, o.owner, `oauth-${grantId}`, `client-${grantId}`, ADS_WAKE_SCOPES],
    );
    const made = makeWakeSecret(vault, o.orgId, grantId);
    await rt.execute(
      'kernel.mcp.wake.set',
      { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true },
      { actor: asUser(o.owner), orgId: o.orgId },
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

  it('pages past >50 ended live launches, ignores paused-ad-set losers, handles superseded unclear changes, retries failed pauses, and formats expiresAt cleanly', async () => {
    const o = await createTestOrg();
    const expiry = '2029-07-01T00:00:00Z';
    const policyId = await activatePolicy(o, {
      targetCpa: '100000',
      autoPauseEnabled: true,
      autoRebalanceEnabled: true,
      maxZeroResultSpend: '300000',
      maxShiftPct: '20',
      expiresAt: expiry,
    });

    // State query returns UTC second-precision expiresAt (no .000Z) so editing a policy with expiry round-trips cleanly.
    const stateWithExpiry = await rt.query<AdsAutopilotStateView>('ads.autopilot.state', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(stateWithExpiry.policies[0]?.expiresAt).toBe(expiry);
    const rePropose = await rt.execute<{ payload: { expiresAt: string | null } }>(
      'ads.autopilot.policy_propose',
      {
        adAccountId: o.accountId,
        weeklyCap: '5000000',
        monthlyCap: '15000000',
        targetCpa: '100000',
        targetRoas: null,
        maxZeroResultSpend: '300000',
        autoPauseEnabled: true,
        autoRebalanceEnabled: true,
        maxShiftPct: '25',
        expiresAt: stateWithExpiry.policies[0]!.expiresAt,
      },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    expect(rePropose.payload.expiresAt).toBe(expiry);

    // 1. Seed 55 ended `live` launches (end_on = today - 1) plus 1 active bleeder with a superseded unclear budget_raise.
    for (let i = 0; i < 55; i++) {
      await seedLiveLaunch(o, {
        dailyBudget: '100000',
        campaignExtId: `camp_ended_${i}`,
        adSetExtId: `adset_ended_${i}`,
        campaignName: `Ended Launch ${i}`,
        startOnOffsetDays: -10,
        endOnOffsetDays: -1,
      });
    }
    const bleeder = await seedLiveLaunch(o, {
      dailyBudget: '200000',
      campaignExtId: 'camp_active_bleeder_56',
      adSetExtId: 'adset_active_bleeder_56',
      campaignName: 'Active Bleeder 56',
    });
    await seedSpendDay(o, { externalObjectId: 'camp_ended_0', objectName: 'Ended Launch 0', spend: '500000', purchases: null });
    await seedSpendDay(o, { externalObjectId: 'camp_active_bleeder_56', objectName: 'Active Bleeder 56', spend: '400000', purchases: null });

    const policyRow = (
      await rows<{ policy_hash: string; proposal_id: string }>('SELECT policy_hash, proposal_id FROM ludy_ads.ad_autopilot_policy WHERE org_id = $1 AND id = $2', [
        o.orgId,
        policyId,
      ])
    )[0]!;

    // Seed an old `unclear` budget_raise superseded by a newer `applied` budget_raise on the bleeder.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_manage_change DISABLE TRIGGER manage_change_guard');
      await c.query(
        `INSERT INTO ludy_ads.ad_manage_change
           (org_id, id, ad_account_id, legal_entity_id, launch_id, kind, slot, level, object_id, from_budget, to_budget, proposal_id, state, settled_at, requested_by)
         VALUES
           ($1, $2, $3, $4, $5, 'budget_raise', 'ad_set', 'ad_set', $6, 200000, 220000, $8, 'unclear', pg_catalog.now(), $7),
           ($1, $9, $3, $4, $5, 'budget_raise', 'ad_set', 'ad_set', $6, 200000, 210000, $8, 'applied', pg_catalog.now(), $7)`,
        [o.orgId, randomUUID(), o.accountId, o.entityId, bleeder.launchId, bleeder.adSetExtId, o.owner, policyRow.proposal_id, randomUUID()],
      );
      await c.query('ALTER TABLE ludy_ads.ad_manage_change ENABLE ALWAYS TRIGGER manage_change_guard');
      await c.query('COMMIT');
    });

    // 2. Seed a loser whose ad_set is paused (`applied`) + an active winner -> must NOT rebalance.
    const pausedLoser = await seedLiveLaunch(o, {
      dailyBudget: '200000',
      campaignExtId: 'camp_paused_adset_loser',
      adSetExtId: 'adset_paused_adset_loser',
      campaignName: 'Paused AdSet Loser',
    });
    const activeWinner = await seedLiveLaunch(o, {
      dailyBudget: '150000',
      campaignExtId: 'camp_active_winner_solo',
      adSetExtId: 'adset_active_winner_solo',
      campaignName: 'Active Winner Solo',
    });
    await seedSpendDay(o, { externalObjectId: 'camp_paused_adset_loser', objectName: 'Paused AdSet Loser', spend: '280000', purchases: '2' });
    await seedSpendDay(o, { externalObjectId: 'camp_active_winner_solo', objectName: 'Active Winner Solo', spend: '200000', purchases: '4' });
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_manage_change DISABLE TRIGGER manage_change_guard');
      await c.query(
        `INSERT INTO ludy_ads.ad_manage_change
           (org_id, id, ad_account_id, legal_entity_id, launch_id, kind, slot, level, object_id, state, settled_at, requested_by)
         VALUES ($1, $2, $3, $4, $5, 'pause', 'ad_set', 'ad_set', $6, 'applied', pg_catalog.now(), $7)`,
        [o.orgId, randomUUID(), o.accountId, o.entityId, pausedLoser.launchId, pausedLoser.adSetExtId, o.owner],
      );
      await c.query('ALTER TABLE ludy_ads.ad_manage_change ENABLE ALWAYS TRIGGER manage_change_guard');
      await c.query('COMMIT');
    });

    // Sweep finds the 56th active bleeder (ignoring all 55 ended launches and the paused-ad-set loser).
    const sweep1 = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, o.orgId);
    expect(sweep1.actionsCreated).toBe(1);
    const actions1 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(actions1).toHaveLength(1);
    expect(actions1[0]).toMatchObject({
      actionKind: 'auto_pause',
      reasonCode: 'zero_result_bleeder',
      targetObjectIds: ['camp_active_bleeder_56'],
      state: 'queued',
    });

    // 3. Failed auto_pause retries same day with bounded key (:r1); human-cancelled pause (`code = 'cancelled'`) does NOT retry.
    const firstChangeId = actions1[0]!.manageChangeIds[0]!;
    await withTenantContext(o, { type: 'system', component: 'ads.manage' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'failed', code = 'token_expired' WHERE org_id = $1 AND id = $2", [o.orgId, firstChangeId]),
    );
    const sweepRetry = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, o.orgId);
    expect(sweepRetry.actionsReconciled).toBe(1);
    expect(sweepRetry.actionsCreated).toBe(1);
    const actions2 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(actions2).toHaveLength(2);
    const retryAction = actions2.find((a) => a.state === 'queued')!;
    const retryRow = (
      await rows<{ idempotency_key: string }>('SELECT idempotency_key FROM ludy_ads.ad_autopilot_action WHERE org_id = $1 AND id = $2', [
        o.orgId,
        retryAction.id,
      ])
    )[0]!;
    expect(retryRow.idempotency_key).toMatch(/:r1$/);

    // Human cancels the retry change -> next sweep settles `cancelled` and does NOT retry again.
    await rt.execute('ads.manage.cancel', { changeId: retryAction.manageChangeIds[0]! }, { actor: asUser(o.owner), orgId: o.orgId });
    const sweepAfterHumanCancel = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, o.orgId);
    expect(sweepAfterHumanCancel.actionsReconciled).toBe(1);
    expect(sweepAfterHumanCancel.actionsCreated).toBe(0);

    // 4. DB manage_change_guard refuses an autopilot winner raise paired with a loser whose ad_set was already paused when budget_lower was queued.
    const badActionId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_autopilot_action DISABLE TRIGGER autopilot_action_guard');
      await c.query('ALTER TABLE ludy_ads.ad_manage_change DISABLE TRIGGER manage_change_guard');
      await c.query(
        `INSERT INTO ludy_ads.ad_autopilot_action
           (org_id, id, policy_id, ad_account_id, legal_entity_id, idempotency_key, action_kind, target_object_ids, spend_delta, reason_code, policy_hash, policy_proposal_id, state)
         VALUES ($1, $2, $3, $4, $5, $6, 'auto_rebalance', ARRAY[$7, $8], -40000, 'loser_to_winner_rebalance', $9, $10, 'pending_lower')`,
        [o.orgId, badActionId, policyId, o.accountId, o.entityId, `paused-loser-test-${badActionId}`, pausedLoser.adSetExtId, activeWinner.adSetExtId, policyRow.policy_hash, policyRow.proposal_id],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_manage_change
           (org_id, id, ad_account_id, legal_entity_id, launch_id, kind, slot, level, object_id, from_budget, to_budget, state, settled_at, requested_by, autopilot_action_id)
         VALUES ($1, $2, $3, $4, $5, 'budget_lower', 'ad_set', 'ad_set', $6, 200000, 160000, 'applied', pg_catalog.now(), $7, $8)`,
        [o.orgId, randomUUID(), o.accountId, o.entityId, pausedLoser.launchId, pausedLoser.adSetExtId, o.owner, badActionId],
      );
      await c.query('ALTER TABLE ludy_ads.ad_manage_change ENABLE ALWAYS TRIGGER manage_change_guard');
      await c.query('ALTER TABLE ludy_ads.ad_autopilot_action ENABLE ALWAYS TRIGGER autopilot_action_guard');
      await c.query('COMMIT');
    });
    await expect(
      withTenantContext(o, { type: 'system', component: 'ads.autopilot' }, (c) =>
        c.query(
          `SELECT ludy_ads.autopilot_queue_manage_change($1, $2, $3, $4, 'budget_raise', 'ad_set', 'ad_set', $5, 150000, 190000)`,
          [badActionId, activeWinner.launchId, o.accountId, o.entityId, activeWinner.adSetExtId],
        ),
      ),
    ).rejects.toThrow(/ADS_MANAGE_FORBIDDEN/);
  });

  it('respects an owner-approved campaign resume on the next-day sweep and purges cleanly via ludy_kernel.org_purge', async () => {
    const o = await createTestOrg();
    const policyId = await activatePolicy(o, { autoRebalanceEnabled: false, maxZeroResultSpend: '300000' });
    const policyRow = (
      await rows<{ proposal_id: string }>('SELECT proposal_id FROM ludy_ads.ad_autopilot_policy WHERE org_id = $1 AND id = $2', [o.orgId, policyId])
    )[0]!;

    const resumedLaunch = await seedLiveLaunch(o, {
      dailyBudget: '200000',
      campaignExtId: 'camp_resumed_1',
      adSetExtId: 'adset_resumed_1',
      campaignName: 'Resumed Campaign',
      startOnOffsetDays: -5,
      endOnOffsetDays: 10,
    });
    const today = todayIn('Asia/Ho_Chi_Minh', new Date());
    const twoDaysAgo = addDays(today, -2);
    const yesterday = addDays(today, -1);

    // Pre-resume bleeder spend (2 days ago) followed by an applied pause and an owner-approved applied resume settled yesterday.
    await seedSpendDay(o, {
      externalObjectId: 'camp_resumed_1',
      objectName: 'Resumed Campaign',
      spend: '400000',
      purchases: null,
      dayOffset: -2,
    });
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_manage_change DISABLE TRIGGER manage_change_guard');
      await c.query(
        `INSERT INTO ludy_ads.ad_manage_change
           (org_id, id, ad_account_id, legal_entity_id, launch_id, kind, slot, level, object_id, proposal_id, state, settled_on, settled_at, requested_by)
         VALUES
           ($1, $2, $3, $4, $5, 'pause', 'campaign', 'campaign', $6, NULL, 'applied', $7::date, pg_catalog.now(), $9),
           ($1, $10, $3, $4, $5, 'resume', 'campaign', 'campaign', $6, $11, 'applied', $8::date, pg_catalog.now(), $9)`,
        [o.orgId, randomUUID(), o.accountId, o.entityId, resumedLaunch.launchId, resumedLaunch.campaignExtId, twoDaysAgo, yesterday, o.owner, randomUUID(), policyRow.proposal_id],
      );
      await c.query('ALTER TABLE ludy_ads.ad_manage_change ENABLE ALWAYS TRIGGER manage_change_guard');
      await c.query('COMMIT');
    });

    // Next-day sweep: pre-resume spend on day <= settled_on is ignored so Autopilot does NOT undo the approved resume.
    const nextDaySweep = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, o.orgId);
    expect(nextDaySweep.actionsCreated).toBe(0);

    // Fresh post-resume bleeder spend today (day > settled_on) triggers auto_pause as expected.
    await seedSpendDay(o, {
      externalObjectId: 'camp_resumed_1',
      objectName: 'Resumed Campaign',
      spend: '350000',
      purchases: null,
      dayOffset: 0,
    });
    const postResumeSweep = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, o.orgId);
    expect(postResumeSweep.actionsCreated).toBe(1);

    // Verify stale or unsynced account figures (`synced_through` older than yesterday or NULL) are skipped cleanly.
    const oStale = await createTestOrg();
    await activatePolicy(oStale, { autoRebalanceEnabled: false, maxZeroResultSpend: '300000' });
    await seedLiveLaunch(oStale, {
      dailyBudget: '200000',
      campaignExtId: 'camp_stale_1',
      adSetExtId: 'adset_stale_1',
      campaignName: 'Stale Campaign',
    });
    await seedSpendDay(oStale, { externalObjectId: 'camp_stale_1', objectName: 'Stale Campaign', spend: '450000', purchases: null });
    await rows('UPDATE ludy_ads.ad_account SET synced_through = $3::date WHERE org_id = $1 AND id = $2', [
      oStale.orgId,
      oStale.accountId,
      addDays(today, -3),
    ]);
    const staleSweep = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oStale.orgId);
    expect(staleSweep.actionsCreated).toBe(0);
    await rows('UPDATE ludy_ads.ad_account SET synced_through = NULL WHERE org_id = $1 AND id = $2', [oStale.orgId, oStale.accountId]);
    const nullSyncSweep = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oStale.orgId);
    expect(nullSyncSweep.actionsCreated).toBe(0);

    // Verify ludy_kernel.org_purge succeeds cleanly with an activated policy + action + manage change (no FK violation on proposal).
    const dayMs = 86_400_000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1 AND status = 'active'", [o.orgId]);
      await c.query('COMMIT');
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}'::jsonb)`,
        [o.orgId, new Date(Date.now() - 40 * dayMs), o.owner, randomUUID(), '0'.repeat(64), new Date(Date.now() - 31 * dayMs), randomUUID()],
      );
    });
    const purgeClient = await workerPool.connect();
    try {
      await purgeClient.query('BEGIN');
      await purgeClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
      const res = await purgeClient.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        'SELECT outcome, counts FROM ludy_kernel.org_purge(30)',
      );
      const purgeResult = res.rows[0];
      expect(purgeResult?.outcome).toBe('ok');
      expect(purgeResult?.counts.deleted['ludy_ads.ad_autopilot_policy']).toBe(1);
      expect(purgeResult?.counts.deleted['ludy_ads.ad_autopilot_action']).toBeGreaterThanOrEqual(1);
      expect(purgeResult?.counts.deleted['ludy_ads.ad_manage_change']).toBeGreaterThanOrEqual(1);
      const remaining = await purgeClient.query<{ n: string }>(
        'SELECT COUNT(*)::text AS n FROM ludy_ads.ad_autopilot_policy WHERE org_id = $1',
        [o.orgId],
      );
      expect(remaining.rows[0]?.n).toBe('0');
      // Roll back so tenant_close_requires_purge (which requires the full kernel.org.purge audit command) is not triggered.
      await purgeClient.query('ROLLBACK');
    } finally {
      purgeClient.release();
    }
  });

  it('surfaces lost standing on approver demotion or result_kind change, allows identical re-propose, and validates budget_cap_reached wake payload', async () => {
    // 1. Wake event catalog accepts reason_code = 'budget_cap_reached' for 'ads.autopilot_paused'.
    const wakeId = randomUUID();
    const wakeOrg = randomUUID();
    const wakeGrant = randomUUID();
    const wakeBodyPayload = {
      id: wakeId,
      type: 'ads.autopilot_paused',
      created_at: new Date().toISOString(),
      org: wakeOrg,
      grant: wakeGrant,
      data: {
        policy_id: randomUUID(),
        ad_account_id: randomUUID(),
        action_id: randomUUID(),
        reason_code: 'budget_cap_reached',
        paused_on: new Date().toISOString().slice(0, 10),
      },
    };
    const wakeCheck = await rows<{ ok: boolean }>(
      `SELECT ludy_kernel.mcp_wake_body_ok($1::jsonb, $2::uuid, $3::uuid, $4::uuid, 'ads.autopilot_paused') AS ok`,
      [JSON.stringify(wakeBodyPayload), wakeId, wakeOrg, wakeGrant],
    );
    expect(wakeCheck[0]?.ok).toBe(true);

    // 2. Approver demotion drops standing to false, stops sweeps, and allows owner to re-propose identical settings without 409.
    const o = await createTestOrg();
    const identicalInput: AdsAutopilotPolicyProposeInput = {
      adAccountId: o.accountId,
      weeklyCap: '2000000',
      monthlyCap: '8000000',
      targetCpa: '100000',
      targetRoas: null,
      maxZeroResultSpend: '300000',
      autoPauseEnabled: true,
      autoRebalanceEnabled: false,
      maxShiftPct: '20',
      expiresAt: null,
    };
    const policyId = await activatePolicy(o, identicalInput);
    const beforeDemote = await rt.query<AdsAutopilotStateView>('ads.autopilot.state', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(beforeDemote.policies[0]?.status).toBe('active');
    expect(beforeDemote.policies[0]?.standing).toBe(true);

    // While standing holds, re-proposing the exact same config is refused with 409 ADS_AUTOPILOT_UNCHANGED.
    await expect(
      rt.execute(
        'kernel.proposal.request',
        { command: 'ads.autopilot.policy_activate', input: identicalInput },
        { actor: asMfa(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ADS_AUTOPILOT_UNCHANGED' });

    await seedLiveLaunch(o, {
      dailyBudget: '200000',
      campaignExtId: 'camp_standing_1',
      adSetExtId: 'adset_standing_1',
      campaignName: 'Standing Check Campaign',
    });
    await seedSpendDay(o, { externalObjectId: 'camp_standing_1', objectName: 'Standing Check Campaign', spend: '450000', purchases: null });

    // Demote the admin who approved the standing policy to 'member'.
    await rows("UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2", [o.orgId, o.admin]);
    const afterDemote = await rt.query<AdsAutopilotStateView>('ads.autopilot.state', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(afterDemote.policies[0]?.id).toBe(policyId);
    expect(afterDemote.policies[0]?.status).toBe('active');
    expect(afterDemote.policies[0]?.standing).toBe(false);

    // Sweep skips the non-standing policy.
    const demotedSweep = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, o.orgId);
    expect(demotedSweep.actionsCreated).toBe(0);

    // Owner can immediately re-propose the exact same configuration without hitting 409 ADS_AUTOPILOT_UNCHANGED.
    const reproposed = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.autopilot.policy_activate', input: identicalInput },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    expect(reproposed.proposalId).toMatch(/^[0-9a-f-]{36}$/);

    // 3. Account result_kind change also drops standing to false and stops sweeps.
    const oKind = await createTestOrg();
    await activatePolicy(oKind, { autoRebalanceEnabled: false, maxZeroResultSpend: '300000' });
    await seedLiveLaunch(oKind, {
      dailyBudget: '200000',
      campaignExtId: 'camp_kind_1',
      adSetExtId: 'adset_kind_1',
      campaignName: 'Result Kind Campaign',
    });
    await seedSpendDay(oKind, { externalObjectId: 'camp_kind_1', objectName: 'Result Kind Campaign', spend: '450000', purchases: null });

    await rows("UPDATE ludy_ads.ad_account SET result_kind = 'lead' WHERE org_id = $1 AND id = $2", [oKind.orgId, oKind.accountId]);
    const afterKindChange = await rt.query<AdsAutopilotStateView>('ads.autopilot.state', {}, { actor: asUser(oKind.owner), orgId: oKind.orgId });
    expect(afterKindChange.policies[0]?.status).toBe('active');
    expect(afterKindChange.policies[0]?.standing).toBe(false);

    const kindSweep = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oKind.orgId);
    expect(kindSweep.actionsCreated).toBe(0);
  });

  it('enforces authoritative level=account spend caps and fails closed when account-level spend rows are missing (#13261)', async () => {
    // 1. Account-level spend exceeds weeklyCap while campaign-level rows under-report below cap:
    //    Step 3 must trigger budget_cap_reached stop-loss pause and suppress rebalance.
    const oCap = await createTestOrg();
    await activatePolicy(oCap, {
      weeklyCap: '1000000',
      monthlyCap: '5000000',
      targetCpa: '100000',
      autoPauseEnabled: true,
      autoRebalanceEnabled: true,
      maxShiftPct: '20',
    });
    await seedLiveLaunch(oCap, { dailyBudget: '200000', campaignExtId: 'camp_cap_loser', adSetExtId: 'adset_cap_loser', campaignName: 'Cap Loser' });
    await seedLiveLaunch(oCap, { dailyBudget: '150000', campaignExtId: 'camp_cap_win', adSetExtId: 'adset_cap_win', campaignName: 'Cap Winner' });
    await seedSpendDay(oCap, { externalObjectId: 'camp_cap_loser', objectName: 'Cap Loser', spend: '280000', purchases: '2', skipAccountRow: true });
    await seedSpendDay(oCap, { externalObjectId: 'camp_cap_win', objectName: 'Cap Winner', spend: '200000', purchases: '4', skipAccountRow: true });
    // Campaign sum = 480,000 (< 1,000,000), but authoritative account-level spend = 1,200,000 (> 1,000,000).
    await seedAccountSpendDay(oCap, { spend: '1200000' });

    const capSweep = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oCap.orgId);
    expect(capSweep.actionsCreated).toBe(2);
    const capActions = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oCap.owner), orgId: oCap.orgId });
    expect(capActions).toHaveLength(2);
    expect(capActions.every((a) => a.actionKind === 'auto_pause' && a.reasonCode === 'budget_cap_reached')).toBe(true);

    // 2. Missing level='account' rows (campaign rows only): Step 3 fails closed and refuses auto_rebalance.
    const oMissing = await createTestOrg();
    await activatePolicy(oMissing, {
      weeklyCap: '5000000',
      monthlyCap: '15000000',
      targetCpa: '100000',
      autoPauseEnabled: false,
      autoRebalanceEnabled: true,
      maxShiftPct: '20',
    });
    await seedLiveLaunch(oMissing, { dailyBudget: '200000', campaignExtId: 'camp_miss_loser', adSetExtId: 'adset_miss_loser', campaignName: 'Missing Account Loser' });
    await seedLiveLaunch(oMissing, { dailyBudget: '150000', campaignExtId: 'camp_miss_win', adSetExtId: 'adset_miss_win', campaignName: 'Missing Account Winner' });
    await seedSpendDay(oMissing, { externalObjectId: 'camp_miss_loser', objectName: 'Missing Account Loser', spend: '280000', purchases: '2', skipAccountRow: true });
    await seedSpendDay(oMissing, { externalObjectId: 'camp_miss_win', objectName: 'Missing Account Winner', spend: '200000', purchases: '4', skipAccountRow: true });

    const missingSweep = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oMissing.orgId);
    expect(missingSweep.actionsCreated).toBe(0);

    // 3. Phase 2 and ads.manage.begin block autonomous budget_raise when level='account' exceeds cap or is missing.
    const oExecCap = await createTestOrg();
    await activatePolicy(oExecCap, {
      weeklyCap: '1000000',
      monthlyCap: '5000000',
      targetCpa: '100000',
      autoPauseEnabled: false,
      autoRebalanceEnabled: true,
      maxShiftPct: '20',
    });
    await seedLiveLaunch(oExecCap, { dailyBudget: '200000', campaignExtId: 'camp_ec_loser', adSetExtId: 'adset_ec_loser', campaignName: 'Exec Cap Loser' });
    await seedLiveLaunch(oExecCap, { dailyBudget: '150000', campaignExtId: 'camp_ec_win', adSetExtId: 'adset_ec_win', campaignName: 'Exec Cap Winner' });
    await seedSpendDay(oExecCap, { externalObjectId: 'camp_ec_loser', objectName: 'Exec Cap Loser', spend: '280000', purchases: '2' });
    await seedSpendDay(oExecCap, { externalObjectId: 'camp_ec_win', objectName: 'Exec Cap Winner', spend: '200000', purchases: '4' });

    // Phase 1 queues loser lower (200k -> 160k); apply loser lower, then Phase 2 queues winner raise (150k -> 190k).
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oExecCap.orgId);
    const execActions1 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oExecCap.owner), orgId: oExecCap.orgId });
    const loserChangeId = execActions1[0]!.manageChangeIds[0]!;
    await withTenantContext(oExecCap, { type: 'system', component: 'ads.manage' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'applied' WHERE org_id = $1 AND id = $2", [oExecCap.orgId, loserChangeId]),
    );
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oExecCap.orgId);
    const execActions2 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oExecCap.owner), orgId: oExecCap.orgId });
    expect(execActions2[0]?.state).toBe('pending_raise');
    const winnerChangeId = execActions2[0]!.manageChangeIds[1]!;

    // Account-level spend jumps to 980,000 (980k + 40k raise > 1,000,000 weeklyCap) while campaign rows stay at 480,000.
    await seedAccountSpendDay(oExecCap, { spend: '980000' });
    const beginOverCap = await worker.execute<ManageBegin>(
      'ads.manage.begin',
      { changeId: winnerChangeId, providers: ['sandboxwrite_ads'] },
      { actor: { type: 'system', component: 'ads.manage' }, orgId: oExecCap.orgId },
    );
    expect(beginOverCap).toEqual({ action: 'none', reason: 'autopilot_cap_reached' });
    const [cancelledOverCap] = await rows<{ state: string; code: string | null }>(
      'SELECT state, code FROM ludy_ads.ad_manage_change WHERE org_id = $1 AND id = $2',
      [oExecCap.orgId, winnerChangeId],
    );
    expect(cancelledOverCap).toEqual({ state: 'cancelled', code: 'autopilot_cap_reached' });

    // Missing account row before Phase 2 aborts as partial_lower_only; missing account row before ads.manage.begin cancels with autopilot_spend_missing.
    const oPhase2Missing = await createTestOrg();
    await activatePolicy(oPhase2Missing, {
      weeklyCap: '5000000',
      monthlyCap: '15000000',
      targetCpa: '100000',
      autoPauseEnabled: false,
      autoRebalanceEnabled: true,
      maxShiftPct: '20',
    });
    await seedLiveLaunch(oPhase2Missing, { dailyBudget: '200000', campaignExtId: 'camp_p2m_loser', adSetExtId: 'adset_p2m_loser', campaignName: 'P2M Loser' });
    await seedLiveLaunch(oPhase2Missing, { dailyBudget: '150000', campaignExtId: 'camp_p2m_win', adSetExtId: 'adset_p2m_win', campaignName: 'P2M Winner' });
    await seedSpendDay(oPhase2Missing, { externalObjectId: 'camp_p2m_loser', objectName: 'P2M Loser', spend: '280000', purchases: '2' });
    await seedSpendDay(oPhase2Missing, { externalObjectId: 'camp_p2m_win', objectName: 'P2M Winner', spend: '200000', purchases: '4' });
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oPhase2Missing.orgId);
    const p2mActions1 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oPhase2Missing.owner), orgId: oPhase2Missing.orgId });
    await withTenantContext(oPhase2Missing, { type: 'system', component: 'ads.manage' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'applied' WHERE org_id = $1 AND id = $2", [oPhase2Missing.orgId, p2mActions1[0]!.manageChangeIds[0]]),
    );
    await rows("DELETE FROM ludy_ads.ad_spend_day WHERE org_id = $1 AND level = 'account'", [oPhase2Missing.orgId]);
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oPhase2Missing.orgId);
    const p2mActions2 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oPhase2Missing.owner), orgId: oPhase2Missing.orgId });
    expect(p2mActions2[0]?.state).toBe('partial_lower_only');
    expect(p2mActions2[0]?.manageChangeIds).toHaveLength(1);

    const oBeginMissing = await createTestOrg();
    await activatePolicy(oBeginMissing, {
      weeklyCap: '5000000',
      monthlyCap: '15000000',
      targetCpa: '100000',
      autoPauseEnabled: false,
      autoRebalanceEnabled: true,
      maxShiftPct: '20',
    });
    await seedLiveLaunch(oBeginMissing, { dailyBudget: '200000', campaignExtId: 'camp_bm_loser', adSetExtId: 'adset_bm_loser', campaignName: 'BM Loser' });
    await seedLiveLaunch(oBeginMissing, { dailyBudget: '150000', campaignExtId: 'camp_bm_win', adSetExtId: 'adset_bm_win', campaignName: 'BM Winner' });
    await seedSpendDay(oBeginMissing, { externalObjectId: 'camp_bm_loser', objectName: 'BM Loser', spend: '280000', purchases: '2' });
    await seedSpendDay(oBeginMissing, { externalObjectId: 'camp_bm_win', objectName: 'BM Winner', spend: '200000', purchases: '4' });
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oBeginMissing.orgId);
    const bmActions1 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oBeginMissing.owner), orgId: oBeginMissing.orgId });
    await withTenantContext(oBeginMissing, { type: 'system', component: 'ads.manage' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'applied' WHERE org_id = $1 AND id = $2", [oBeginMissing.orgId, bmActions1[0]!.manageChangeIds[0]]),
    );
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oBeginMissing.orgId);
    const bmActions2 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oBeginMissing.owner), orgId: oBeginMissing.orgId });
    const bmWinnerChangeId = bmActions2[0]!.manageChangeIds[1]!;
    await rows("DELETE FROM ludy_ads.ad_spend_day WHERE org_id = $1 AND level = 'account'", [oBeginMissing.orgId]);
    const beginMissing = await worker.execute<ManageBegin>(
      'ads.manage.begin',
      { changeId: bmWinnerChangeId, providers: ['sandboxwrite_ads'] },
      { actor: { type: 'system', component: 'ads.manage' }, orgId: oBeginMissing.orgId },
    );
    expect(beginMissing).toEqual({ action: 'none', reason: 'autopilot_spend_missing' });
  });

  it('re-verifies live loser budget savings in Phase 2 and ads.manage.begin execution guard (#13261)', async () => {
    const insertLoserRestore = async (
      o: Org,
      loser: { launchId: string; adSetExtId: string },
      policyId: string,
      fromBudget: string,
      toBudget: string,
      state: 'applied' | 'queued' = 'applied',
    ) => {
      const [pol] = await rows<{ proposal_id: string }>('SELECT proposal_id FROM ludy_ads.ad_autopilot_policy WHERE org_id = $1 AND id = $2', [o.orgId, policyId]);
      await admin(async (c) => {
        await c.query('BEGIN');
        await c.query('ALTER TABLE ludy_ads.ad_manage_change DISABLE TRIGGER manage_change_guard');
        await c.query(
          `INSERT INTO ludy_ads.ad_manage_change
             (org_id, id, ad_account_id, legal_entity_id, launch_id, kind, slot, level, object_id, from_budget, to_budget, proposal_id, state, settled_at, requested_by)
           VALUES ($1, $2, $3, $4, $5, 'budget_raise', 'ad_set', 'ad_set', $6, $7, $8, $9, $10, CASE WHEN $10 = 'applied' THEN pg_catalog.now() ELSE NULL END, $11)`,
          [o.orgId, randomUUID(), o.accountId, o.entityId, loser.launchId, loser.adSetExtId, fromBudget, toBudget, pol!.proposal_id, state, o.owner],
        );
        await c.query('ALTER TABLE ludy_ads.ad_manage_change ENABLE ALWAYS TRIGGER manage_change_guard');
        await c.query('COMMIT');
      });
    };

    // 1. Loser fully restored (160k -> 200k) BEFORE Phase 2 sweep -> settles partial_lower_only, 0 winner raise queued.
    const oFullRestore = await createTestOrg();
    const fullPolId = await activatePolicy(oFullRestore, { targetCpa: '100000', autoPauseEnabled: false, autoRebalanceEnabled: true, maxShiftPct: '20' });
    const fullLoser = await seedLiveLaunch(oFullRestore, { dailyBudget: '200000', campaignExtId: 'camp_fr_loser', adSetExtId: 'adset_fr_loser', campaignName: 'FR Loser' });
    await seedLiveLaunch(oFullRestore, { dailyBudget: '150000', campaignExtId: 'camp_fr_win', adSetExtId: 'adset_fr_win', campaignName: 'FR Winner' });
    await seedSpendDay(oFullRestore, { externalObjectId: 'camp_fr_loser', objectName: 'FR Loser', spend: '280000', purchases: '2' });
    await seedSpendDay(oFullRestore, { externalObjectId: 'camp_fr_win', objectName: 'FR Winner', spend: '200000', purchases: '4' });

    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oFullRestore.orgId);
    const frActions1 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oFullRestore.owner), orgId: oFullRestore.orgId });
    await withTenantContext(oFullRestore, { type: 'system', component: 'ads.manage' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'applied' WHERE org_id = $1 AND id = $2", [oFullRestore.orgId, frActions1[0]!.manageChangeIds[0]]),
    );
    // Owner restores loser budget back to 200k before Phase 2 runs.
    await insertLoserRestore(oFullRestore, fullLoser, fullPolId, '160000', '200000', 'applied');

    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oFullRestore.orgId);
    const frActions2 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oFullRestore.owner), orgId: oFullRestore.orgId });
    expect(frActions2[0]?.state).toBe('partial_lower_only');
    expect(frActions2[0]?.manageChangeIds).toHaveLength(1);
    const frRaises = await rows<{ n: string }>(
      "SELECT COUNT(*)::text AS n FROM ludy_ads.ad_manage_change WHERE org_id = $1 AND autopilot_action_id = $2 AND kind = 'budget_raise'",
      [oFullRestore.orgId, frActions2[0]!.id],
    );
    expect(frRaises[0]?.n).toBe('0');

    // 2. Loser partially restored (160k -> 185k, leaving 15k preserved) BEFORE Phase 2 -> winner raise strictly capped to +15k (150k -> 165k).
    const oPartial = await createTestOrg();
    const partialPolId = await activatePolicy(oPartial, { targetCpa: '100000', autoPauseEnabled: false, autoRebalanceEnabled: true, maxShiftPct: '20' });
    const partialLoser = await seedLiveLaunch(oPartial, { dailyBudget: '200000', campaignExtId: 'camp_pr_loser', adSetExtId: 'adset_pr_loser', campaignName: 'PR Loser' });
    await seedLiveLaunch(oPartial, { dailyBudget: '150000', campaignExtId: 'camp_pr_win', adSetExtId: 'adset_pr_win', campaignName: 'PR Winner' });
    await seedSpendDay(oPartial, { externalObjectId: 'camp_pr_loser', objectName: 'PR Loser', spend: '280000', purchases: '2' });
    await seedSpendDay(oPartial, { externalObjectId: 'camp_pr_win', objectName: 'PR Winner', spend: '200000', purchases: '4' });

    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oPartial.orgId);
    const prActions1 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oPartial.owner), orgId: oPartial.orgId });
    await withTenantContext(oPartial, { type: 'system', component: 'ads.manage' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'applied' WHERE org_id = $1 AND id = $2", [oPartial.orgId, prActions1[0]!.manageChangeIds[0]]),
    );
    await insertLoserRestore(oPartial, partialLoser, partialPolId, '160000', '185000', 'applied');

    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oPartial.orgId);
    const prActions2 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oPartial.owner), orgId: oPartial.orgId });
    expect(prActions2[0]).toMatchObject({ state: 'pending_raise', spendDelta: '0.00' });
    const prWinnerChangeId = prActions2[0]!.manageChangeIds[1]!;
    const [prWinnerChange] = await rows<{ from_budget: string; to_budget: string }>(
      'SELECT from_budget::text, to_budget::text FROM ludy_ads.ad_manage_change WHERE org_id = $1 AND id = $2',
      [oPartial.orgId, prWinnerChangeId],
    );
    expect(new Decimal(prWinnerChange!.from_budget).eq('150000')).toBe(true);
    expect(new Decimal(prWinnerChange!.to_budget).eq('165000')).toBe(true);
    // Positive control: ads.manage.begin allows dispatching the 15k capped winner raise when 15k savings are still preserved.
    const prBeginOk = await worker.execute<ManageBegin>(
      'ads.manage.begin',
      { changeId: prWinnerChangeId, providers: ['sandboxwrite_ads'] },
      { actor: { type: 'system', component: 'ads.manage' }, orgId: oPartial.orgId },
    );
    expect(prBeginOk.action).toBe('call');

    // 3. Loser restored AFTER Phase 2 queued winner raise (150k -> 190k) but BEFORE ads.manage.begin runs ->
    //    execution guard blocks dispatch, cancels winner raise with autopilot_loser_restored, and creates no external_call.
    const oPostQueue = await createTestOrg();
    const pqPolId = await activatePolicy(oPostQueue, { targetCpa: '100000', autoPauseEnabled: false, autoRebalanceEnabled: true, maxShiftPct: '20' });
    const pqLoser = await seedLiveLaunch(oPostQueue, { dailyBudget: '200000', campaignExtId: 'camp_pq_loser', adSetExtId: 'adset_pq_loser', campaignName: 'PQ Loser' });
    await seedLiveLaunch(oPostQueue, { dailyBudget: '150000', campaignExtId: 'camp_pq_win', adSetExtId: 'adset_pq_win', campaignName: 'PQ Winner' });
    await seedSpendDay(oPostQueue, { externalObjectId: 'camp_pq_loser', objectName: 'PQ Loser', spend: '280000', purchases: '2' });
    await seedSpendDay(oPostQueue, { externalObjectId: 'camp_pq_win', objectName: 'PQ Winner', spend: '200000', purchases: '4' });

    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oPostQueue.orgId);
    const pqActions1 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oPostQueue.owner), orgId: oPostQueue.orgId });
    await withTenantContext(oPostQueue, { type: 'system', component: 'ads.manage' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'applied' WHERE org_id = $1 AND id = $2", [oPostQueue.orgId, pqActions1[0]!.manageChangeIds[0]]),
    );
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oPostQueue.orgId);
    const pqActions2 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oPostQueue.owner), orgId: oPostQueue.orgId });
    expect(pqActions2[0]?.state).toBe('pending_raise');
    const pqWinnerChangeId = pqActions2[0]!.manageChangeIds[1]!;

    // Owner restores loser budget (even queued/in-flight) before ads.manage.begin runs on the winner raise.
    await insertLoserRestore(oPostQueue, pqLoser, pqPolId, '160000', '200000', 'queued');

    const blockedBegin = await worker.execute<ManageBegin>(
      'ads.manage.begin',
      { changeId: pqWinnerChangeId, providers: ['sandboxwrite_ads'] },
      { actor: { type: 'system', component: 'ads.manage' }, orgId: oPostQueue.orgId },
    );
    expect(blockedBegin).toEqual({ action: 'none', reason: 'autopilot_loser_restored' });
    const [pqWinnerRow] = await rows<{ state: string; code: string | null }>(
      'SELECT state, code FROM ludy_ads.ad_manage_change WHERE org_id = $1 AND id = $2',
      [oPostQueue.orgId, pqWinnerChangeId],
    );
    expect(pqWinnerRow).toEqual({ state: 'cancelled', code: 'autopilot_loser_restored' });
    const extCalls = await rows<{ n: string }>(
      "SELECT COUNT(*)::text AS n FROM ludy_kernel.external_call WHERE org_id = $1 AND key = $2",
      [oPostQueue.orgId, `ads.manage:${pqWinnerChangeId}:apply`],
    );
    expect(extCalls[0]?.n).toBe('0');

    // Subsequent sweep cleanly reconciles the action to partial_lower_only.
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oPostQueue.orgId);
    const pqActions3 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oPostQueue.owner), orgId: oPostQueue.orgId });
    expect(pqActions3[0]?.state).toBe('partial_lower_only');

    // 4. Loser paused after Phase 2 queued winner raise -> execution guard blocks winner raise too.
    const oPausedLoser = await createTestOrg();
    await activatePolicy(oPausedLoser, { targetCpa: '100000', autoPauseEnabled: false, autoRebalanceEnabled: true, maxShiftPct: '20' });
    const pausedLoser = await seedLiveLaunch(oPausedLoser, { dailyBudget: '200000', campaignExtId: 'camp_pl_loser', adSetExtId: 'adset_pl_loser', campaignName: 'PL Loser' });
    await seedLiveLaunch(oPausedLoser, { dailyBudget: '150000', campaignExtId: 'camp_pl_win', adSetExtId: 'adset_pl_win', campaignName: 'PL Winner' });
    await seedSpendDay(oPausedLoser, { externalObjectId: 'camp_pl_loser', objectName: 'PL Loser', spend: '280000', purchases: '2' });
    await seedSpendDay(oPausedLoser, { externalObjectId: 'camp_pl_win', objectName: 'PL Winner', spend: '200000', purchases: '4' });

    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oPausedLoser.orgId);
    const plActions1 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oPausedLoser.owner), orgId: oPausedLoser.orgId });
    await withTenantContext(oPausedLoser, { type: 'system', component: 'ads.manage' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'applied' WHERE org_id = $1 AND id = $2", [oPausedLoser.orgId, plActions1[0]!.manageChangeIds[0]]),
    );
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oPausedLoser.orgId);
    const plActions2 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oPausedLoser.owner), orgId: oPausedLoser.orgId });
    const plWinnerChangeId = plActions2[0]!.manageChangeIds[1]!;

    // Owner pauses loser campaign before ads.manage.begin runs on the winner raise.
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_manage_change DISABLE TRIGGER manage_change_guard');
        await c.query(
          `INSERT INTO ludy_ads.ad_manage_change
             (org_id, id, ad_account_id, legal_entity_id, launch_id, kind, slot, level, object_id, state, settled_at, requested_by)
           VALUES ($1, $2, $3, $4, $5, 'pause', 'campaign', 'campaign', $6, 'applied', pg_catalog.now(), $7)`,
          [oPausedLoser.orgId, randomUUID(), oPausedLoser.accountId, oPausedLoser.entityId, pausedLoser.launchId, pausedLoser.campaignExtId, oPausedLoser.owner],
        );
        await c.query('ALTER TABLE ludy_ads.ad_manage_change ENABLE ALWAYS TRIGGER manage_change_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    });
    const pausedLoserBegin = await worker.execute<ManageBegin>(
      'ads.manage.begin',
      { changeId: plWinnerChangeId, providers: ['sandboxwrite_ads'] },
      { actor: { type: 'system', component: 'ads.manage' }, orgId: oPausedLoser.orgId },
    );
    expect(pausedLoserBegin).toEqual({ action: 'none', reason: 'autopilot_loser_restored' });
  });

  it('paginates active autopilot policies cleanly past 50 via keyset cursor (#13261)', async () => {
    const o = await createTestOrg();
    // Real activated policy gets a UUIDv7 (sorts after 00000000-... seeded policies, placing it on page 2 as #55).
    await activatePolicy(o, { autoPauseEnabled: true, autoRebalanceEnabled: false, maxZeroResultSpend: '300000' });
    await seedLiveLaunch(o, {
      dailyBudget: '200000',
      campaignExtId: 'camp_page2_bleeder',
      adSetExtId: 'adset_page2_bleeder',
      campaignName: 'Page 2 Bleeder',
    });
    await seedSpendDay(o, {
      externalObjectId: 'camp_page2_bleeder',
      objectName: 'Page 2 Bleeder',
      spend: '400000',
      purchases: null,
    });

    const today = todayIn('Asia/Ho_Chi_Minh', new Date());
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER write_connection_guard');
        await c.query('ALTER TABLE ludy_kernel.proposal DISABLE TRIGGER proposal_status_guard');
        await c.query('ALTER TABLE ludy_ads.ad_autopilot_policy DISABLE TRIGGER autopilot_policy_guard');
        for (let i = 1; i <= 54; i++) {
          const suffix = String(i).padStart(12, '0');
          const policyId = `00000000-0000-4000-8000-${suffix}`;
          const accId = `00000000-0000-4001-8000-${suffix}`;
          const connId = `00000000-0000-4002-8000-${suffix}`;
          const writeConnId = `00000000-0000-4004-8000-${suffix}`;
          const propId = `00000000-0000-4003-8000-${suffix}`;
          const extId = `act-page-${i}`;
          const hash = autopilotPolicyHash({
            adAccountId: accId,
            currency: 'VND',
            resultKind: 'purchase',
            weeklyCap: '5000000',
            monthlyCap: '15000000',
            targetCpa: '100000',
            targetRoas: null,
            maxZeroResultSpend: '300000',
            autoPauseEnabled: true,
            autoRebalanceEnabled: false,
            maxShiftPct: '20',
            expiresAt: null,
          });
          await c.query(
            `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
             VALUES ($1, $2, 'sandbox_ads', $4, $5, $6), ($1, $3, 'sandboxwrite_ads', $4, $5, $6)`,
            [o.orgId, connId, writeConnId, extId, `Conn ${i}`, o.owner],
          );
          await c.query(
            `INSERT INTO ludy_ads.ad_account
               (org_id, id, legal_entity_id, channel_connection_id, write_connection_id, provider, external_account_id, name, backfill_from, synced_through, currency, time_zone, result_kind, write_enabled)
             VALUES ($1, $2, $3, $4, $5, 'sandbox_ads', $6, $7, '2026-01-01', $8::date, 'VND', 'Asia/Ho_Chi_Minh', 'purchase', true)`,
            [o.orgId, accId, o.entityId, connId, writeConnId, extId, `Account ${i}`, today],
          );
          await c.query(
            `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload, legal_entity_id, decided_by, decided_at)
             VALUES ($1, $2, 'ads.autopilot_policy_activate', 'ads.autopilot.policy_activate', 'executed', $3, $4::jsonb, $5, $6, pg_catalog.now())`,
            [o.orgId, propId, `Policy ${i}`, JSON.stringify({ policyHash: hash, monthlyCap: '15000000', adAccountId: accId }), o.entityId, o.admin],
          );
          await c.query(
            `INSERT INTO ludy_ads.ad_autopilot_policy
               (org_id, id, ad_account_id, legal_entity_id, weekly_cap, monthly_cap, currency, result_kind, target_cpa, max_zero_result_spend, auto_pause_enabled, auto_rebalance_enabled, max_shift_pct, status, policy_hash, proposal_id, approved_by, approved_at)
             VALUES ($1, $2, $3, $4, '5000000', '15000000', 'VND', 'purchase', '100000', '300000', true, false, '20', 'active', $5, $6, $7, pg_catalog.now())`,
            [o.orgId, policyId, accId, o.entityId, hash, propId, o.admin],
          );
        }
        await c.query('ALTER TABLE ludy_ads.ad_autopilot_policy ENABLE ALWAYS TRIGGER autopilot_policy_guard');
        await c.query('ALTER TABLE ludy_kernel.proposal ENABLE ALWAYS TRIGGER proposal_status_guard');
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER write_connection_guard');
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    });

    const tally = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, o.orgId);
    expect(tally.policiesEvaluated).toBe(55);
    expect(tally.actionsCreated).toBe(1);
    const actions = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      adAccountId: o.accountId,
      actionKind: 'auto_pause',
      reasonCode: 'zero_result_bleeder',
      targetObjectIds: ['camp_page2_bleeder'],
    });
  });

  it('notifies owners/admins with dedupe, surfaces Home Today items with AI off and no MCP grant, reports stale figures, and logs refused sweeps (#13256)', async () => {
    // 1. Deduplicated in-app notification on applied budget_cap_reached auto_pause (AI off, zero MCP grants) + Home Today item.
    const oPause = await createTestOrg();
    await activatePolicy(oPause, {
      weeklyCap: '1000000',
      monthlyCap: '5000000',
      targetCpa: '100000',
      autoPauseEnabled: true,
      autoRebalanceEnabled: false,
    });
    await seedLiveLaunch(oPause, { dailyBudget: '200000', campaignExtId: 'camp_not_1', adSetExtId: 'adset_not_1', campaignName: 'Notice Camp 1' });
    await seedLiveLaunch(oPause, { dailyBudget: '150000', campaignExtId: 'camp_not_2', adSetExtId: 'adset_not_2', campaignName: 'Notice Camp 2' });
    await seedAccountSpendDay(oPause, { spend: '1200000' });

    const sweep1 = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oPause.orgId);
    expect(sweep1.actionsCreated).toBe(2);
    const pauseActions = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oPause.owner), orgId: oPause.orgId });
    expect(pauseActions).toHaveLength(2);

    // Apply first pause change, reconcile -> emits 1 outbox event and delivers 1 notification per owner/admin.
    await withTenantContext(oPause, { type: 'system', component: 'ads.manage' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'applied' WHERE org_id = $1 AND id = $2", [oPause.orgId, pauseActions[0]!.manageChangeIds[0]]),
    );
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oPause.orgId);

    const firstEvents = await rows<{ id: string; payload: Record<string, unknown> }>(
      "SELECT id, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'ads.autopilot.notified' ORDER BY created_at ASC, id ASC",
      [oPause.orgId],
    );
    expect(firstEvents).toHaveLength(1);
    expect(firstEvents[0]!.payload).toMatchObject({
      adAccountId: oPause.accountId,
      noticeKind: 'paused',
      reasonCode: 'budget_cap_reached',
      legalEntityId: oPause.entityId,
    });

    const dispatched1 = await worker.execute<{ sent: number }>(
      'kernel.notification.dispatch',
      { eventId: firstEvents[0]!.id },
      { actor: { type: 'system', component: 'notify' }, orgId: oPause.orgId },
    );
    expect(dispatched1.sent).toBe(2); // owner + admin; never member.

    const ownerList = await rt.query<{ items: Array<{ kind: string; detail: Record<string, string> }> }>(
      'kernel.notification.list',
      {},
      { actor: asUser(oPause.owner), orgId: oPause.orgId },
    );
    const adminList = await rt.query<{ items: Array<{ kind: string; detail: Record<string, string> }> }>(
      'kernel.notification.list',
      {},
      { actor: asUser(oPause.admin), orgId: oPause.orgId },
    );
    const memberList = await rt.query<{ items: Array<{ kind: string }> }>(
      'kernel.notification.list',
      {},
      { actor: asUser(oPause.member), orgId: oPause.orgId },
    );
    expect(ownerList.items.filter((n) => n.kind === 'ads.autopilot_paused')).toHaveLength(1);
    expect(ownerList.items.find((n) => n.kind === 'ads.autopilot_paused')?.detail).toMatchObject({
      adAccountId: oPause.accountId,
      reasonCode: 'budget_cap_reached',
    });
    expect(adminList.items.filter((n) => n.kind === 'ads.autopilot_paused')).toHaveLength(1);
    expect(memberList.items.filter((n) => n.kind === 'ads.autopilot_paused')).toHaveLength(0);

    // Apply second pause change the same day, reconcile and dispatch -> dedupe key prevents duplicate notifications.
    await withTenantContext(oPause, { type: 'system', component: 'ads.manage' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'applied' WHERE org_id = $1 AND id = $2", [oPause.orgId, pauseActions[1]!.manageChangeIds[0]]),
    );
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oPause.orgId);
    const allPauseEvents = await rows<{ id: string }>(
      "SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'ads.autopilot.notified' ORDER BY created_at ASC, id ASC",
      [oPause.orgId],
    );
    expect(allPauseEvents).toHaveLength(2);
    const dispatched2 = await worker.execute<{ sent: number }>(
      'kernel.notification.dispatch',
      { eventId: allPauseEvents[1]!.id },
      { actor: { type: 'system', component: 'notify' }, orgId: oPause.orgId },
    );
    expect(dispatched2.sent).toBe(0);

    // Earlier zero_result_bleeder pause on the same day must NEVER hide a later budget_cap_reached pause (#13256).
    const oMixed = await createTestOrg();
    await activatePolicy(oMixed, {
      weeklyCap: '1000000',
      monthlyCap: '5000000',
      targetCpa: '100000',
      maxZeroResultSpend: '300000',
      autoPauseEnabled: true,
      autoRebalanceEnabled: false,
    });
    await seedLiveLaunch(oMixed, { dailyBudget: '200000', campaignExtId: 'camp_mix_bleed', adSetExtId: 'adset_mix_bleed', campaignName: 'Mixed Bleeder' });
    await seedLiveLaunch(oMixed, { dailyBudget: '150000', campaignExtId: 'camp_mix_win', adSetExtId: 'adset_mix_win', campaignName: 'Mixed Winner' });
    await seedSpendDay(oMixed, { externalObjectId: 'camp_mix_bleed', objectName: 'Mixed Bleeder', spend: '400000', purchases: null, skipAccountRow: true });
    await seedSpendDay(oMixed, { externalObjectId: 'camp_mix_win', objectName: 'Mixed Winner', spend: '100000', purchases: '2', skipAccountRow: true });
    await seedAccountSpendDay(oMixed, { spend: '500000' });

    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oMixed.orgId);
    const mixActions1 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oMixed.owner), orgId: oMixed.orgId });
    expect(mixActions1).toHaveLength(1);
    expect(mixActions1[0]?.reasonCode).toBe('zero_result_bleeder');
    await withTenantContext(oMixed, { type: 'system', component: 'ads.manage' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'applied' WHERE org_id = $1 AND id = $2", [oMixed.orgId, mixActions1[0]!.manageChangeIds[0]]),
    );
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oMixed.orgId);
    const mixEvents1 = await rows<{ id: string }>(
      "SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'ads.autopilot.notified' ORDER BY created_at ASC, id ASC",
      [oMixed.orgId],
    );
    expect(mixEvents1).toHaveLength(1);
    const mixDispatched1 = await worker.execute<{ sent: number }>(
      'kernel.notification.dispatch',
      { eventId: mixEvents1[0]!.id },
      { actor: { type: 'system', component: 'notify' }, orgId: oMixed.orgId },
    );
    expect(mixDispatched1.sent).toBe(2);

    // Later the same day, whole-account spend reaches the weekly cap and pauses the remaining winner campaign.
    await seedAccountSpendDay(oMixed, { spend: '1200000' });
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oMixed.orgId);
    const mixActions2 = await rt.query<AdsAutopilotActionView[]>('ads.autopilot.actions', {}, { actor: asUser(oMixed.owner), orgId: oMixed.orgId });
    const capPauseAction = mixActions2.find((a) => a.reasonCode === 'budget_cap_reached');
    expect(capPauseAction).toBeDefined();
    await withTenantContext(oMixed, { type: 'system', component: 'ads.manage' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'applied' WHERE org_id = $1 AND id = $2", [oMixed.orgId, capPauseAction!.manageChangeIds[0]]),
    );
    await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oMixed.orgId);
    const mixEvents2 = await rows<{ id: string; payload: Record<string, unknown> }>(
      "SELECT id, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'ads.autopilot.notified' ORDER BY created_at ASC, id ASC",
      [oMixed.orgId],
    );
    expect(mixEvents2).toHaveLength(2);
    expect(mixEvents2[1]!.payload).toMatchObject({ noticeKind: 'paused', reasonCode: 'budget_cap_reached' });
    const mixDispatched2 = await worker.execute<{ sent: number }>(
      'kernel.notification.dispatch',
      { eventId: mixEvents2[1]!.id },
      { actor: { type: 'system', component: 'notify' }, orgId: oMixed.orgId },
    );
    expect(mixDispatched2.sent).toBe(2);
    const mixOwnerList = await rt.query<{ items: Array<{ kind: string; detail: Record<string, string> }> }>(
      'kernel.notification.list',
      {},
      { actor: asUser(oMixed.owner), orgId: oMixed.orgId },
    );
    const mixPauseReasons = mixOwnerList.items
      .filter((n) => n.kind === 'ads.autopilot_paused')
      .map((n) => n.detail.reasonCode)
      .sort();
    expect(mixPauseReasons).toEqual(['budget_cap_reached', 'zero_result_bleeder']);

    // Home Today returns deduplicated pause warning for owner/admin and nothing for member.
    const ownerToday = await rt.query<TodayItem[]>('ads.today', {}, { actor: asUser(oPause.owner), orgId: oPause.orgId });
    expect(ownerToday.filter((i) => i.id === `autopilot:pause:${oPause.accountId}`)).toEqual([
      {
        kind: 'flag',
        app: 'ads',
        id: `autopilot:pause:${oPause.accountId}`,
        title: { key: 'ads.autopilotPaused', params: { account: 'Tài khoản Autopilot' } },
        severity: 'warn',
        href: '/ads',
      },
    ]);
    const memberToday = await rt.query<TodayItem[]>('ads.today', {}, { actor: asUser(oPause.member), orgId: oPause.orgId });
    expect(memberToday).toEqual([]);

    // 2. Escalation (cap_constrained_winner) emits deduplicated ads.autopilot_escalated notification + Home Today item.
    const oEsc = await createTestOrg();
    await activatePolicy(oEsc, {
      weeklyCap: '1000000',
      monthlyCap: '5000000',
      targetCpa: '100000',
      autoPauseEnabled: true,
      autoRebalanceEnabled: false,
    });
    await seedLiveLaunch(oEsc, { dailyBudget: '200000', campaignExtId: 'camp_esc_1', adSetExtId: 'adset_esc_1', campaignName: 'Cap Winner' });
    await seedSpendDay(oEsc, { externalObjectId: 'camp_esc_1', objectName: 'Cap Winner', spend: '200000', purchases: '4', skipAccountRow: true });
    await seedAccountSpendDay(oEsc, { spend: '920000' });

    const escSweep = await runAdsAutopilotForOrg({ runtime: worker, noteWriter: null, meter: null }, oEsc.orgId);
    expect(escSweep.actionsCreated).toBe(1);
    const escEvents = await rows<{ id: string; payload: Record<string, unknown> }>(
      "SELECT id, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'ads.autopilot.notified'",
      [oEsc.orgId],
    );
    expect(escEvents).toHaveLength(1);
    expect(escEvents[0]!.payload).toMatchObject({
      adAccountId: oEsc.accountId,
      noticeKind: 'escalated',
      reasonCode: 'cap_constrained_winner',
    });
    const escDispatched = await worker.execute<{ sent: number }>(
      'kernel.notification.dispatch',
      { eventId: escEvents[0]!.id },
      { actor: { type: 'system', component: 'notify' }, orgId: oEsc.orgId },
    );
    expect(escDispatched.sent).toBe(2);
    const escOwnerList = await rt.query<{ items: Array<{ kind: string; detail: Record<string, string> }> }>(
      'kernel.notification.list',
      {},
      { actor: asUser(oEsc.owner), orgId: oEsc.orgId },
    );
    expect(escOwnerList.items.filter((n) => n.kind === 'ads.autopilot_escalated')).toHaveLength(1);
    const escToday = await rt.query<TodayItem[]>('ads.today', {}, { actor: asUser(oEsc.owner), orgId: oEsc.orgId });
    expect(escToday.filter((i) => i.id === `autopilot:escalate:${oEsc.accountId}`)).toHaveLength(1);

    // 3. ads.autopilot.state surfaces syncedThrough and figuresStale accurately.
    const freshState = await rt.query<AdsAutopilotStateView>('ads.autopilot.state', {}, { actor: asUser(oEsc.owner), orgId: oEsc.orgId });
    const today = todayIn('Asia/Ho_Chi_Minh', new Date());
    expect(freshState.policies[0]?.syncedThrough).toBe(today);
    expect(freshState.policies[0]?.figuresStale).toBe(false);

    const staleDay = addDays(today, -3);
    await rows('UPDATE ludy_ads.ad_account SET synced_through = $3::date WHERE org_id = $1 AND id = $2', [oEsc.orgId, oEsc.accountId, staleDay]);
    const staleState = await rt.query<AdsAutopilotStateView>('ads.autopilot.state', {}, { actor: asUser(oEsc.owner), orgId: oEsc.orgId });
    expect(staleState.policies[0]?.syncedThrough).toBe(staleDay);
    expect(staleState.policies[0]?.figuresStale).toBe(true);

    await rows('UPDATE ludy_ads.ad_account SET synced_through = NULL WHERE org_id = $1 AND id = $2', [oEsc.orgId, oEsc.accountId]);
    const nullSyncState = await rt.query<AdsAutopilotStateView>('ads.autopilot.state', {}, { actor: asUser(oEsc.owner), orgId: oEsc.orgId });
    expect(nullSyncState.policies[0]?.syncedThrough).toBeNull();
    expect(nullSyncState.policies[0]?.figuresStale).toBe(true);

    // 4. Proposal title for autoPauseEnabled: false does not present caps as spend limits.
    const oTitle = await createTestOrg();
    const noPauseProposal = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'ads.autopilot.policy_activate',
        input: {
          adAccountId: oTitle.accountId,
          weeklyCap: '2000000',
          monthlyCap: '8000000',
          targetCpa: '100000',
          targetRoas: null,
          maxZeroResultSpend: '300000',
          autoPauseEnabled: false,
          autoRebalanceEnabled: true,
          maxShiftPct: '20',
          expiresAt: null,
        } satisfies AdsAutopilotPolicyProposeInput,
      },
      { actor: asMfa(oTitle.owner), orgId: oTitle.orgId },
    );
    const [propRow] = await rows<{ title: string }>('SELECT title FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2', [
      oTitle.orgId,
      noPauseProposal.proposalId,
    ]);
    expect(propRow?.title).toContain('giới hạn tự phân bổ');
    expect(propRow?.title).toContain('không tự tắt chiến dịch');
    expect(propRow?.title).not.toMatch(/trần tuần|trần tháng/i);

    // 5. runAdsAutopilotForOrg logs error.code (zero PII/message leakage) on non-retryable DomainError.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const dueRefusedRt = {
        query: vi.fn().mockRejectedValue(new DomainError('ADS_DUE_REFUSED_TEST', 422, 'private-secret-text')),
        execute: vi.fn(),
      } as unknown as Runtime;
      const resDue = await runAdsAutopilotForOrg({ runtime: dueRefusedRt, noteWriter: null, meter: null }, oEsc.orgId);
      expect(resDue.skipped).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('ADS_DUE_REFUSED_TEST'));
      expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('private-secret-text');

      warnSpy.mockClear();
      const runRefusedRt = {
        query: vi.fn().mockResolvedValue({ activeCount: 1, openActionCount: 0 }),
        execute: vi.fn().mockRejectedValue(new DomainError('ADS_RUN_REFUSED_TEST', 422, 'another-secret-text')),
      } as unknown as Runtime;
      const resRun = await runAdsAutopilotForOrg({ runtime: runRefusedRt, noteWriter: null, meter: null }, oEsc.orgId);
      expect(resRun.skipped).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('ADS_RUN_REFUSED_TEST'));
      expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('another-secret-text');
    } finally {
      warnSpy.mockRestore();
    }
  });
});
