// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Autonomous Ad Budget Optimization and Stop-Loss Guardrails Engine
// (Uy Autopilot, Wave K4, #13209):
//   1. `ludy_ads.autopilot_policy_guard` refuses direct unapproved activation (`status = 'active'`)
//      and refuses silent parameter mutations (caps, CPA, shift ceiling) on an active policy without R3 re-approval.
//   2. `ludy_ads.ad_autopilot_action` CHECK constraint refuses `spend_delta > 0` for all autonomous action kinds.
//   3. Lower-first DB guard on `ludy_ads.ad_manage_change` (`manage_change_guard`) refuses winner `budget_raise`
//      before the paired loser `budget_lower` is confirmed `applied`, and refuses any winner `budget_raise`
//      exceeding the confirmed lowered amount (`ADS_MANAGE_FORBIDDEN`).
//   4. Cross-org RLS isolates `ad_autopilot_policy` and `ad_autopilot_action`, and `ads.wake.autopilot`
//      refuses browser sessions (`403`) and cross-org MCP grants (`401`).
// Part of the invariant suite: imports only package code under test and ./fixtures/*, never helpers outside test/invariant/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdsAutopilotPolicyProposeInput } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { addDays, adsCommands, adsManifest, adsQueries, autopilotPolicyHash, todayIn } from '@ludy/mod-ads';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const PLAN_HASH = `sha256:${'b'.repeat(64)}`;
const ADS_WAKE_SCOPES = ['ludy.read', 'ludy.ads.draft'];

suite('Uy Autopilot security invariants (Wave K4, #13209)', () => {
  const dbName = `ludy_test_ads_autopilot_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1', sessionId: randomUUID() });
  const asMfa = (userId: string): UserActor => ({ ...asUser(userId), aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);
  const person = async (name: string) =>
    (await upsertIdentity(createDb(appPool), {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@autopilot-inv.test`,
      name: null,
    })) as string;

  interface OrgFixture {
    orgId: string;
    entityId: string;
    owner: string;
    admin: string;
    accountId: string;
  }

  async function withTenantContext<T>(
    org: OrgFixture,
    actor: { type: 'user'; userId: string } | { type: 'system'; component: string },
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const useWorker = actor.type === 'system';
    const client = await (useWorker ? workerPool : appPool).connect();
    try {
      await client.query('BEGIN');
      if (actor.type === 'system') {
        await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [org.orgId]);
      } else {
        const token = contextToken(actor.userId, org.orgId, { aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) });
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [org.orgId, token]);
      }
      const res = await fn(client);
      await client.query('COMMIT');
      return res;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function createTestOrg(tag: string): Promise<OrgFixture> {
    const owner = await person(`owner-${tag}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Autopilot Inv ${tag}`);
    const adm = await person(`admin-${tag}`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')", [orgId, adm]);
    const entityId = (await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true', [orgId]))[0]
      ?.id as string;
    const connectionId = randomUUID();
    const accountId = randomUUID();
    await rows(
      "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox_ads', $3, 'Quảng cáo Inv', $4)",
      [orgId, connectionId, `act-${randomUUID().slice(0, 8)}`, owner],
    );
    const today = todayIn('Asia/Ho_Chi_Minh', new Date());
    await rows(
      "INSERT INTO ludy_ads.ad_account (org_id, id, legal_entity_id, channel_connection_id, provider, external_account_id, name, backfill_from, synced_through, currency, time_zone, result_kind) VALUES ($1, $2, $3, $4, 'sandbox_ads', $5, 'Tài khoản Inv', '2026-01-01', $6::date, 'VND', 'Asia/Ho_Chi_Minh', 'purchase')",
      [orgId, accountId, entityId, connectionId, `act-${randomUUID().slice(0, 8)}`, today],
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
    return { orgId, entityId, owner, admin: adm, accountId };
  }

  async function activatePolicy(o: OrgFixture, over: Partial<AdsAutopilotPolicyProposeInput> = {}): Promise<string> {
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
    const made = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.autopilot.policy_activate', input },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    await rt.execute('kernel.proposal.approve', { id: made.proposalId, revision: 1 }, { actor: asMfa(o.admin), orgId: o.orgId });
    const [row] = await rows<{ id: string }>('SELECT id FROM ludy_ads.ad_autopilot_policy WHERE org_id = $1 AND ad_account_id = $2', [
      o.orgId,
      o.accountId,
    ]);
    return row?.id as string;
  }

  async function seedLiveLaunch(o: OrgFixture, tag: string, dailyBudget: string): Promise<{ launchId: string; adSetExtId: string }> {
    const draftId = randomUUID();
    const proposalId = randomUUID();
    const launchId = randomUUID();
    const adSetExtId = `adset_${tag}_${randomUUID().slice(0, 6)}`;
    const today = todayIn('Asia/Ho_Chi_Minh', new Date());
    const startOn = addDays(today, -2);
    const endOn = addDays(today, 10);
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_campaign_draft DISABLE TRIGGER campaign_draft_guard');
      await c.query('ALTER TABLE ludy_ads.ad_launch DISABLE TRIGGER launch_guard');
      await c.query('ALTER TABLE ludy_ads.ad_object DISABLE TRIGGER object_guard');
      await c.query(
        `INSERT INTO ludy_ads.ad_campaign_draft
           (org_id, id, ad_account_id, legal_entity_id, name, objective, status, daily_budget, start_on, end_on, origin, proposal_id, approved_at, created_by)
         VALUES ($1, $2, $3, $4, $5, 'traffic', 'approved', $6, $7, $8, 'human', $9, pg_catalog.now(), $10)`,
        [o.orgId, draftId, o.accountId, o.entityId, `Campaign ${tag}`, dailyBudget, startOn, endOn, proposalId, o.owner],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_launch
           (org_id, id, ad_account_id, legal_entity_id, draft_id, proposal_id, plan_hash, state, step, currency, daily_budget, start_on, end_on, amount, commit_until, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'live', 'live', 'VND', $8, $9, $10, $11, $10, $12)`,
        [o.orgId, launchId, o.accountId, o.entityId, draftId, proposalId, PLAN_HASH, dailyBudget, startOn, endOn, String(Number(dailyBudget) * 13), o.owner],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_object
           (org_id, id, ad_account_id, legal_entity_id, launch_id, slot, level, external_id, name, configured_status)
         VALUES ($1, $2, $3, $4, $5, 'campaign', 'campaign', $6, $7, 'active'),
                ($1, $8, $3, $4, $5, 'ad_set', 'ad_set', $9, $10, 'active'),
                ($1, $11, $3, $4, $5, 'ad_1', 'ad', $12, $13, 'active')`,
        [
          o.orgId,
          randomUUID(),
          o.accountId,
          o.entityId,
          launchId,
          `camp_${tag}_${randomUUID().slice(0, 6)}`,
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
    return { launchId, adSetExtId };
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

    const login = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(role) : role;
      u.password = pw;
      return u.toString();
    };
    appPool = createDbPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    pools.push(appPool, workerPool);

    const registered = {
      commands: [...kernelCommands, ...adsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries],
    };
    const manifests = [...TEST_MANIFESTS, adsManifest.tables];
    rt = new Runtime(createDb(appPool), { manifests, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests, mcpEntry: 'worker' }).register(registered);
  }, 180_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('pins DB guard refusal of unapproved activation, silent mutation, positive spend_delta, and unbacked lower-first budget_raise', async () => {
    const o = await createTestOrg('guard');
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

    // 1. Direct INSERT of an active policy without an approved R3 proposal is refused by autopilot_policy_guard.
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

    // Activate properly via R3 four-eyes approval.
    const policyId = await activatePolicy(o);
    const [polRow] = await rows<{ policy_hash: string; proposal_id: string }>(
      'SELECT policy_hash, proposal_id FROM ludy_ads.ad_autopilot_policy WHERE org_id = $1 AND id = $2',
      [o.orgId, policyId],
    );

    // 2. Silent mutation of cap/guardrail parameters on an active policy is refused by DB trigger.
    await expect(
      withTenantContext(o, { type: 'user', userId: o.owner }, (c) =>
        c.query("UPDATE ludy_ads.ad_autopilot_policy SET monthly_cap = '99000000' WHERE org_id = $1 AND id = $2", [o.orgId, policyId]),
      ),
    ).rejects.toThrow(/ADS_AUTOPILOT_FORBIDDEN/);

    // 3. Autonomous action guard + DB CHECK refuse positive spend_delta (> 0) for auto_pause, auto_budget_lower, and auto_rebalance.
    for (const kind of ['auto_pause', 'auto_budget_lower', 'auto_rebalance'] as const) {
      await expect(
        withTenantContext(o, { type: 'system', component: 'ads' }, (c) =>
          c.query(
            `INSERT INTO ludy_ads.ad_autopilot_action
               (org_id, policy_id, ad_account_id, legal_entity_id, idempotency_key, action_kind, target_object_ids, spend_delta, reason_code, metrics_snapshot, state, policy_hash, policy_proposal_id)
             VALUES ($1, $2, $3, $4, $5, $6, ARRAY['obj_1'], '1000.00', 'cpa_stop_loss', '{}'::jsonb, 'queued', $7, $8)`,
            [o.orgId, policyId, o.accountId, o.entityId, `pos-${kind}-${randomUUID()}`, kind, polRow!.policy_hash, polRow!.proposal_id],
          ),
        ),
      ).rejects.toThrow(/ADS_AUTOPILOT_FORBIDDEN|ad_autopilot_action_non_increasing_ck/);
    }
    const ckRows = await rows<{ conname: string }>(
      `SELECT conname FROM pg_constraint WHERE conrelid = 'ludy_ads.ad_autopilot_action'::regclass AND conname = 'ad_autopilot_action_non_increasing_ck'`,
    );
    expect(ckRows).toHaveLength(1);

    // 4. Lower-first DB guard on ad_manage_change refuses winner budget_raise while loser budget_lower is still queued,
    //    and refuses winner budget_raise exceeding confirmedLowered even after loser budget_lower is applied.
    const loser = await seedLiveLaunch(o, 'loser', '200000');
    const winner = await seedLiveLaunch(o, 'winner', '200000');
    const actionId = randomUUID();
    const loserChangeId = randomUUID();
    await withTenantContext(o, { type: 'system', component: 'ads' }, async (c) => {
      await c.query(
        `INSERT INTO ludy_ads.ad_autopilot_action
           (org_id, id, policy_id, ad_account_id, legal_entity_id, idempotency_key, action_kind, target_object_ids, spend_delta, reason_code, metrics_snapshot, state, policy_hash, policy_proposal_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'auto_rebalance', ARRAY[$7, $8], '-40000.00', 'loser_to_winner_rebalance', '{}'::jsonb, 'pending_lower', $9, $10)`,
        [o.orgId, actionId, policyId, o.accountId, o.entityId, `reb-${actionId}`, loser.adSetExtId, winner.adSetExtId, polRow!.policy_hash, polRow!.proposal_id],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_manage_change
           (org_id, id, ad_account_id, legal_entity_id, launch_id, kind, slot, level, object_id, state, from_budget, to_budget, autopilot_action_id)
         VALUES ($1, $2, $3, $4, $5, 'budget_lower', 'ad_set', 'ad_set', $6, 'queued', '200000', '160000', $7)`,
        [o.orgId, loserChangeId, o.accountId, o.entityId, loser.launchId, loser.adSetExtId, actionId],
      );
    });

    // Unapplied loser lower -> winner raise MUST be refused at DB layer.
    await expect(
      withTenantContext(o, { type: 'system', component: 'ads' }, (c) =>
        c.query(
          `INSERT INTO ludy_ads.ad_manage_change
             (org_id, id, ad_account_id, legal_entity_id, launch_id, kind, slot, level, object_id, state, from_budget, to_budget, autopilot_action_id)
           VALUES ($1, $2, $3, $4, $5, 'budget_raise', 'ad_set', 'ad_set', $6, 'queued', '200000', '240000', $7)`,
          [o.orgId, randomUUID(), o.accountId, o.entityId, winner.launchId, winner.adSetExtId, actionId],
        ),
      ),
    ).rejects.toThrow(/ADS_MANAGE_FORBIDDEN/);

    // Apply loser lower (confirmed lowered = 40000).
    await withTenantContext(o, { type: 'system', component: 'ads' }, (c) =>
      c.query("UPDATE ludy_ads.ad_manage_change SET state = 'applied' WHERE org_id = $1 AND id = $2", [o.orgId, loserChangeId]),
    );

    // Winner raise of 50000 (> confirmedLowered 40000) MUST still be refused at DB layer.
    await expect(
      withTenantContext(o, { type: 'system', component: 'ads' }, (c) =>
        c.query(
          `INSERT INTO ludy_ads.ad_manage_change
             (org_id, id, ad_account_id, legal_entity_id, launch_id, kind, slot, level, object_id, state, from_budget, to_budget, autopilot_action_id)
           VALUES ($1, $2, $3, $4, $5, 'budget_raise', 'ad_set', 'ad_set', $6, 'queued', '200000', '250000', $7)`,
          [o.orgId, randomUUID(), o.accountId, o.entityId, winner.launchId, winner.adSetExtId, actionId],
        ),
      ),
    ).rejects.toThrow(/ADS_MANAGE_FORBIDDEN/);

    // Winner raise of 40000 (== confirmedLowered 40000) is accepted by DB guard.
    await expect(
      withTenantContext(o, { type: 'system', component: 'ads' }, (c) =>
        c.query(
          `INSERT INTO ludy_ads.ad_manage_change
             (org_id, id, ad_account_id, legal_entity_id, launch_id, kind, slot, level, object_id, state, from_budget, to_budget, autopilot_action_id)
           VALUES ($1, $2, $3, $4, $5, 'budget_raise', 'ad_set', 'ad_set', $6, 'queued', '200000', '240000', $7)`,
          [o.orgId, randomUUID(), o.accountId, o.entityId, winner.launchId, winner.adSetExtId, actionId],
        ),
      ),
    ).resolves.toBeDefined();

    // 5. Reassigning ad_account.legal_entity_id via ads.account.configure cascades into ad_autopilot_policy,
    //    auto-pauses the policy, and immediately invalidates ludy_ads.autopilot_standing_now() so approval from LE A never carries into LE B.
    const entityB = (
      await rows<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh B', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    )[0]?.id as string;
    await rt.execute('ads.account.configure', { adAccountId: o.accountId, legalEntityId: entityB }, { actor: asUser(o.owner), orgId: o.orgId });
    const [afterMove] = await withTenantContext(o, { type: 'system', component: 'ads' }, async (c) => {
      const res = await c.query<{ status: string; legal_entity_id: string; standing: boolean }>(
        'SELECT status, legal_entity_id, ludy_ads.autopilot_standing_now(id) AS standing FROM ludy_ads.ad_autopilot_policy WHERE org_id = $1 AND id = $2',
        [o.orgId, policyId],
      );
      return res.rows;
    });
    expect(afterMove?.legal_entity_id).toBe(entityB);
    expect(afterMove?.status).toBe('paused');
    expect(afterMove?.standing).toBe(false);
  });

  it('enforces cross-org RLS isolation and ads.wake.autopilot caller boundaries', async () => {
    const a = await createTestOrg('rlsA');
    const b = await createTestOrg('rlsB');
    const policyA = await activatePolicy(a);

    const readFromB = await withTenantContext(b, { type: 'user', userId: b.owner }, (c) =>
      c.query('SELECT id FROM ludy_ads.ad_autopilot_policy WHERE id = $1', [policyA]),
    );
    expect(readFromB.rows).toHaveLength(0);

    // Browser caller is refused ads.wake.autopilot with 403.
    await expect(rt.query('ads.wake.autopilot', {}, { actor: asUser(a.owner), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });

    // Company MCP grant of Org A cannot read Org B's wake feed (401 MCP_GRANT_INVALID).
    const grantId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $5, 'Uy', 'client.example.com', $6::text[], $4, clock_timestamp(), now() + interval '30 days', $3, 'company', NULL)`,
      [a.orgId, grantId, a.owner, `oauth-${grantId}`, `client-${grantId}`, ADS_WAKE_SCOPES],
    );
    const made = makeWakeSecret(vault, a.orgId, grantId);
    await rt.execute(
      'kernel.mcp.wake.set',
      { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    const grantA: UserActor = {
      type: 'user',
      userId: a.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Uy', scopes: ADS_WAKE_SCOPES },
    };
    await expect(worker.query('ads.wake.autopilot', {}, { actor: grantA, orgId: b.orgId })).rejects.toMatchObject({ status: 401 });
    await expect(worker.query('ads.wake.autopilot', {}, { actor: grantA, orgId: a.orgId })).resolves.toEqual({ paused: [], escalations: [] });
  });
});
