// SPDX-License-Identifier: AGPL-3.0-only
// Retention pruning of ads object state-read rows in ludy_kernel.external_call (#3385, #3419), on real PostgreSQL:
// - Settled ads.state:<launch>:<ms> rows older than ADS_STATE_READ_RETENTION_DAYS are pruned by pruneAdsStateReads
//   through the system command ads.object.prune_state_reads.
// - The newest settled state_read row of each launch is ALWAYS kept even when older than retention, so the Campaigns
//   screen query (ads.campaign.drafts) still shows when Ludy last asked the platform (#3419).
// - Recent settled rows, unsettled rows (started, ambiguous), ads.launch:, ads.pause:, ads.manage:, and unrelated
//   external_call rows are never touched; an unsettled row never displaces the newest settled row.
// - Tenancy, role/context guards, cutoff and batch limits, and per-org Ads app gating are all enforced.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { ADS_STATE_READ_RETENTION_DAYS, type AdsCampaignDraftView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { adsCommands, adsQueries } from '@ludy/mod-ads';
import { pruneAdsStateReads } from '../src/ads-state-prune.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM = { type: 'system' as const, component: 'ads.state_prune' };
const PLAN_HASH = `sha256:${'a'.repeat(64)}`;

suite('ads state-read external_call pruning (#3385, #3419)', () => {
  const dbName = `ludy_test_ads_state_prune_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  let ownerA = '';
  let memberA = '';
  let ownerB = '';
  let orgA = '';
  let orgB = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const rows = <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, values)).rows);

  const quietLog = () => {
    const lines: string[] = [];
    return {
      lines,
      log: {
        log: (...args: unknown[]) => void lines.push(args.join(' ')),
        error: (...args: unknown[]) => void lines.push(args.join(' ')),
      },
    };
  };

  async function seedCall(input: {
    orgId: string;
    key: string;
    module?: string;
    target?: string;
    step?: string;
    retrySafety?: 'safe' | 'idempotent' | 'reconcile_only' | 'never';
    state: 'started' | 'ambiguous' | 'succeeded' | 'failed';
    ageDays: number;
    finishedAtIso?: string;
  }): Promise<string> {
    const id = randomUUID();
    const settled = input.state === 'succeeded' || input.state === 'failed';
    const finishedExpr = input.finishedAtIso
      ? '$10::timestamptz'
      : settled
        ? 'pg_catalog.now() - pg_catalog.make_interval(days => $9)'
        : 'NULL';
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_kernel.external_call
           (org_id, id, key, module, target, step, retry_safety, state, started_at, finished_at, updated_at)
         VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8,
           pg_catalog.now() - pg_catalog.make_interval(days => $9),
           ${finishedExpr},
           pg_catalog.now() - pg_catalog.make_interval(days => $9)
         )`,
        input.finishedAtIso
          ? [
              input.orgId,
              id,
              input.key,
              input.module ?? 'ads',
              input.target ?? 'launch',
              input.step ?? 'state_read',
              input.retrySafety ?? 'safe',
              input.state,
              input.ageDays,
              input.finishedAtIso,
            ]
          : [
              input.orgId,
              id,
              input.key,
              input.module ?? 'ads',
              input.target ?? 'launch',
              input.step ?? 'state_read',
              input.retrySafety ?? 'safe',
              input.state,
              input.ageDays,
            ],
      );
      await c.query('COMMIT');
    });
    return id;
  }

  async function seedLaunch(orgId: string, ownerId: string): Promise<{ accountId: string; draftId: string; launchId: string }> {
    const connectionId = randomUUID();
    const accountId = randomUUID();
    const draftId = randomUUID();
    const launchId = randomUUID();
    const proposalId = randomUUID();
    await admin(async (c) => {
      const entity = (
        await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true', [orgId])
      ).rows[0]?.id as string;
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query(
          `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, scopes, connected_by)
           VALUES ($1, $2, 'sandbox_ads', $3, 'Sandbox Ads', '{}', $4)`,
          [orgId, connectionId, `act-${connectionId.slice(0, 8)}`, ownerId],
        );
        await c.query(
          `INSERT INTO ludy_ads.ad_account (org_id, id, legal_entity_id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone)
           VALUES ($1, $2, $3, $4, 'sandbox_ads', $5, 'Sandbox Account', '2025-10-01', 'VND', 'Asia/Ho_Chi_Minh')`,
          [orgId, accountId, entity, connectionId, `act-${connectionId.slice(0, 8)}`],
        );
        await c.query('ALTER TABLE ludy_ads.ad_campaign_draft DISABLE TRIGGER campaign_draft_guard');
        await c.query('ALTER TABLE ludy_ads.ad_launch DISABLE TRIGGER launch_guard');
        await c.query(
          `INSERT INTO ludy_ads.ad_campaign_draft
             (org_id, id, ad_account_id, legal_entity_id, name, objective, status, proposal_id, approved_at, created_by)
           VALUES ($1, $2, $3, $4, 'Retention Launch', 'traffic', 'approved', $5, pg_catalog.now(), $6)`,
          [orgId, draftId, accountId, entity, proposalId, ownerId],
        );
        await c.query(
          `INSERT INTO ludy_ads.ad_launch
             (org_id, id, ad_account_id, legal_entity_id, draft_id, proposal_id, plan_hash, state, step, currency, daily_budget, start_on, end_on, amount, commit_until, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'live', 'live', 'VND', '100000', '2026-10-01', '2026-10-07', '700000', '2026-10-07', $8)`,
          [orgId, launchId, accountId, entity, draftId, proposalId, PLAN_HASH, ownerId],
        );
        await c.query('ALTER TABLE ludy_ads.ad_launch ENABLE ALWAYS TRIGGER launch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_campaign_draft ENABLE ALWAYS TRIGGER campaign_draft_guard');
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });
    return { accountId, draftId, launchId };
  }

  const keysOf = async (orgId: string, prefix?: string): Promise<string[]> => {
    const out = prefix
      ? await rows<{ key: string }>('SELECT key FROM ludy_kernel.external_call WHERE org_id = $1 AND key LIKE $2 ORDER BY key', [orgId, `${prefix}%`])
      : await rows<{ key: string }>('SELECT key FROM ludy_kernel.external_call WHERE org_id = $1 ORDER BY key', [orgId]);
    return out.map((r) => r.key);
  };

  async function clearExternalCalls() {
    await admin(async (c) => {
      await c.query('DELETE FROM ludy_kernel.external_call WHERE org_id = ANY($1::uuid[])', [[orgA, orgB]]);
    });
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
    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    appUrl = login('ludy_app', 'test-app-pw');
    workerUrl = login('ludy_worker', 'test-worker-pw');
    pool = createPool({ connectionString: appUrl, max: 4 });
    workerPool = createPool({ connectionString: workerUrl, max: 2 });
    const db = createDb(pool);
    workerDb = createDb(workerPool);
    const register = (target: Db) =>
      new Runtime(target, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...adsCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries],
      });
    api = register(db);
    worker = register(workerDb);
    ownerA = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-a-${randomUUID().slice(0, 8)}@ads.test`, name: null });
    memberA = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `member-a-${randomUUID().slice(0, 8)}@ads.test`, name: null });
    ownerB = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-b-${randomUUID().slice(0, 8)}@ads.test`, name: null });
    orgA = (await createOrg(api, asUser(ownerA), 'Org A Ads State Prune')).orgId;
    orgB = (await createOrg(api, asUser(ownerB), 'Org B Ads State Prune')).orgId;
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgA, memberA]);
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

  it('prunes older settled state_read rows while always keeping the newest settled row per launch, unsettled/recent rows, and non-state-read ledger keys', async () => {
    await clearExternalCalls();
    const { accountId, draftId, launchId: launchAllOld } = await seedLaunch(orgA, ownerA);
    const launchMixed = randomUUID();
    const launchSingleOld = randomUUID();
    const launchTied = randomUUID();

    // Launch 1 (real launch wired to Campaigns screen): 3 old settled rows (all > retention) + 2 unsettled rows ('started' and 'ambiguous').
    // Must delete the 2 older settled rows, keep the newest settled row (40 days old, failed), AND keep both unsettled rows.
    const kOld1 = `ads.state:${launchAllOld}:20260901000000001`;
    const kOld2 = `ads.state:${launchAllOld}:20260905000000002`;
    const kOldNewest = `ads.state:${launchAllOld}:20260910000000003`;
    const kUnsettledStarted = `ads.state:${launchAllOld}:20260915000000004`;
    const kUnsettledAmbiguous = `ads.state:${launchAllOld}:20260916000000005`;
    await seedCall({ orgId: orgA, key: kOld1, state: 'succeeded', ageDays: ADS_STATE_READ_RETENTION_DAYS + 30 });
    await seedCall({ orgId: orgA, key: kOld2, state: 'failed', ageDays: ADS_STATE_READ_RETENTION_DAYS + 20 });
    const newestIso = new Date(Date.now() - (ADS_STATE_READ_RETENTION_DAYS + 10) * 86_400_000).toISOString();
    await seedCall({ orgId: orgA, key: kOldNewest, state: 'failed', ageDays: ADS_STATE_READ_RETENTION_DAYS + 10, finishedAtIso: newestIso });
    await seedCall({ orgId: orgA, key: kUnsettledStarted, state: 'started', ageDays: ADS_STATE_READ_RETENTION_DAYS + 5 });
    await seedCall({ orgId: orgA, key: kUnsettledAmbiguous, state: 'ambiguous', ageDays: ADS_STATE_READ_RETENTION_DAYS + 5 });

    // Launch 2: 2 old settled rows + 2 recent settled rows (within retention).
    // Must delete the 2 old settled rows and keep both recent rows.
    const kMixedOld1 = `ads.state:${launchMixed}:20260901000000001`;
    const kMixedOld2 = `ads.state:${launchMixed}:20260902000000002`;
    const kMixedRecent1 = `ads.state:${launchMixed}:20261125000000003`;
    const kMixedRecent2 = `ads.state:${launchMixed}:20261128000000004`;
    await seedCall({ orgId: orgA, key: kMixedOld1, state: 'succeeded', ageDays: ADS_STATE_READ_RETENTION_DAYS + 25 });
    await seedCall({ orgId: orgA, key: kMixedOld2, state: 'succeeded', ageDays: ADS_STATE_READ_RETENTION_DAYS + 15 });
    await seedCall({ orgId: orgA, key: kMixedRecent1, state: 'succeeded', ageDays: 5 });
    await seedCall({ orgId: orgA, key: kMixedRecent2, state: 'succeeded', ageDays: 1 });

    // Launch 3: only 1 settled row, older than retention -> MUST be kept.
    const kSingleOld = `ads.state:${launchSingleOld}:20260801000000001`;
    await seedCall({ orgId: orgA, key: kSingleOld, state: 'succeeded', ageDays: ADS_STATE_READ_RETENTION_DAYS + 60 });

    // Launch 4: two old settled rows with identical finished_at -> tie-broken deterministically, keeping higher key.
    const tiedIso = new Date(Date.now() - (ADS_STATE_READ_RETENTION_DAYS + 12) * 86_400_000).toISOString();
    const kTiedLow = `ads.state:${launchTied}:20260908000000001`;
    const kTiedHigh = `ads.state:${launchTied}:20260908000000002`;
    await seedCall({ orgId: orgA, key: kTiedLow, state: 'succeeded', ageDays: ADS_STATE_READ_RETENTION_DAYS + 12, finishedAtIso: tiedIso });
    await seedCall({ orgId: orgA, key: kTiedHigh, state: 'succeeded', ageDays: ADS_STATE_READ_RETENTION_DAYS + 12, finishedAtIso: tiedIso });

    // Non-state-read rows in the same org (all old and settled): activation, launch, pause, manage, social, finance, mail.
    const preservedNonStateKeys = [
      `ads.launch:${launchAllOld}:1:campaign`,
      `ads.launch:${launchAllOld}:1:activate_campaign`,
      `ads.pause:${launchAllOld}:1`,
      `ads.manage:${randomUUID()}:apply`,
      `social.publish:${randomUUID()}:1:1:publish`,
      `einvoice:issue:${randomUUID()}`,
      `mail:${randomUUID()}:1`,
    ];
    await seedCall({ orgId: orgA, key: preservedNonStateKeys[0] as string, module: 'ads', target: 'launch', step: 'campaign', retrySafety: 'reconcile_only', state: 'succeeded', ageDays: 180 });
    await seedCall({ orgId: orgA, key: preservedNonStateKeys[1] as string, module: 'ads', target: 'launch', step: 'activate_campaign', retrySafety: 'idempotent', state: 'succeeded', ageDays: 180 });
    await seedCall({ orgId: orgA, key: preservedNonStateKeys[2] as string, module: 'ads', target: 'launch', step: 'pause', retrySafety: 'idempotent', state: 'succeeded', ageDays: 180 });
    await seedCall({ orgId: orgA, key: preservedNonStateKeys[3] as string, module: 'ads', target: 'launch', step: 'manage_pause', retrySafety: 'idempotent', state: 'succeeded', ageDays: 180 });
    await seedCall({ orgId: orgA, key: preservedNonStateKeys[4] as string, module: 'social', target: 'facebook', step: 'publish', retrySafety: 'reconcile_only', state: 'succeeded', ageDays: 180 });
    await seedCall({ orgId: orgA, key: preservedNonStateKeys[5] as string, module: 'finance', target: 'einvoice', step: 'issue', retrySafety: 'reconcile_only', state: 'succeeded', ageDays: 180 });
    await seedCall({ orgId: orgA, key: preservedNonStateKeys[6] as string, module: 'kernel', target: 'mail', step: 'send', retrySafety: 'idempotent', state: 'succeeded', ageDays: 180 });

    const beforeView = (await api.query<AdsCampaignDraftView[]>('ads.campaign.drafts', { adAccountId: accountId }, { actor: asUser(ownerA), orgId: orgA })).find((d) => d.id === draftId)?.launch;
    expect(beforeView).toMatchObject({ statesReadAt: newestIso, statesReadOk: false });

    const out = quietLog();
    const first = await pruneAdsStateReads({ runtime: worker, workerDb, log: out.log });
    expect(first).toEqual({ orgs: 1, removed: 5, skipped: 0, failed: 0 });

    expect(await keysOf(orgA, `ads.state:${launchAllOld}:`)).toEqual([kOldNewest, kUnsettledStarted, kUnsettledAmbiguous].sort());
    expect(await keysOf(orgA, `ads.state:${launchMixed}:`)).toEqual([kMixedRecent1, kMixedRecent2].sort());
    expect(await keysOf(orgA, `ads.state:${launchSingleOld}:`)).toEqual([kSingleOld]);
    expect(await keysOf(orgA, `ads.state:${launchTied}:`)).toEqual([kTiedHigh]);

    // Every non-state-read row (including activation and pause ledger rows) is untouched.
    const remainingAll = new Set(await keysOf(orgA));
    for (const k of preservedNonStateKeys) expect(remainingAll.has(k), `preserved ${k}`).toBe(true);

    // Campaigns screen still sees the exact newest settled state read for launchAllOld (#3419).
    const afterView = (await api.query<AdsCampaignDraftView[]>('ads.campaign.drafts', { adAccountId: accountId }, { actor: asUser(ownerA), orgId: orgA })).find((d) => d.id === draftId)?.launch;
    expect(afterView).toMatchObject({ statesReadAt: newestIso, statesReadOk: false });

    // Audit row written once with count only; a second sweep sees no org due and writes no new audit row.
    const auditsBefore = await rows<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'ads.object.prune_state_reads' AND outcome = 'ok'",
      [orgA],
    );
    expect(auditsBefore).toHaveLength(1);
    expect(auditsBefore[0]?.detail).toMatchObject({ removed: 5 });

    const second = await pruneAdsStateReads({ runtime: worker, workerDb, log: out.log });
    expect(second).toEqual({ orgs: 0, removed: 0, skipped: 0, failed: 0 });
    const auditsAfter = await rows<{ n: string }>(
      "SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'ads.object.prune_state_reads' AND outcome = 'ok'",
      [orgA],
    );
    expect(Number(auditsAfter[0]?.n)).toBe(1);
  });

  it('enforces cross-org isolation, per-org Ads app gating, and bounded batching', async () => {
    await clearExternalCalls();
    const launchA = randomUUID();
    const launchB = randomUUID();

    // Seed 5 old settled rows for Org A (4 prunable, 1 newest kept) and 3 old settled rows for Org B (2 prunable, 1 newest kept).
    for (let i = 1; i <= 5; i++) {
      await seedCall({ orgId: orgA, key: `ads.state:${launchA}:2026090${i}00000000${i}`, state: 'succeeded', ageDays: ADS_STATE_READ_RETENTION_DAYS + (10 - i) });
    }
    for (let i = 1; i <= 3; i++) {
      await seedCall({ orgId: orgB, key: `ads.state:${launchB}:2026090${i}00000000${i}`, state: 'succeeded', ageDays: ADS_STATE_READ_RETENTION_DAYS + (10 - i) });
    }

    // Running the command directly for Org A must NEVER touch Org B, and obeys batchSize.
    const step1 = await worker.execute<{ removed: number }>('ads.object.prune_state_reads', { batchSize: 2 }, { actor: SYSTEM, orgId: orgA });
    expect(step1).toEqual({ removed: 2 });
    expect(await keysOf(orgA, `ads.state:${launchA}:`)).toHaveLength(3);
    expect(await keysOf(orgB, `ads.state:${launchB}:`)).toHaveLength(3);

    // Switch Ads off for Org B: sweep prunes Org A's remaining 2 rows and skips Org B completely.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY['ads']::text[] WHERE org_id = $1", [orgB]);
      await c.query('COMMIT');
    });
    const out = quietLog();
    const bounded = await pruneAdsStateReads({ runtime: worker, workerDb, batchSize: 1, maxBatchesPerOrg: 1, log: out.log });
    expect(bounded).toEqual({ orgs: 1, removed: 1, skipped: 0, failed: 0 });
    expect(await keysOf(orgA, `ads.state:${launchA}:`)).toHaveLength(2);
    expect(await keysOf(orgB, `ads.state:${launchB}:`)).toHaveLength(3);

    // Direct command on Org B while Ads is off fails with MODULE_OFF.
    await expect(worker.execute('ads.object.prune_state_reads', {}, { actor: SYSTEM, orgId: orgB })).rejects.toMatchObject({ code: 'MODULE_OFF' });

    // Turn Ads back on for Org B: sweep drains Org A's last prunable row AND Org B's 2 prunable rows.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query('UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[] WHERE org_id = $1', [orgB]);
      await c.query('COMMIT');
    });
    const drain = await pruneAdsStateReads({ runtime: worker, workerDb, batchSize: 2, maxBatchesPerOrg: 5, log: out.log });
    expect(drain).toEqual({ orgs: 2, removed: 3, skipped: 0, failed: 0 });
    expect(await keysOf(orgA, `ads.state:${launchA}:`)).toEqual([`ads.state:${launchA}:20260905000000005`]);
    expect(await keysOf(orgB, `ads.state:${launchB}:`)).toEqual([`ads.state:${launchB}:20260903000000003`]);
  });

  it('enforces command access control, worker-only SQL definers, cutoff/limit guards, and no tenant DELETE on external_call', async () => {
    // Non-system actors cannot run the prune command.
    await expect(api.execute('ads.object.prune_state_reads', {}, { actor: asUser(ownerA), orgId: orgA })).rejects.toMatchObject({ status: 403 });
    await expect(api.execute('ads.object.prune_state_reads', {}, { actor: asUser(memberA), orgId: orgA })).rejects.toMatchObject({ status: 403 });

    // ludy_app / ludy_tenant still has NO DELETE privilege on ludy_kernel.external_call and NO EXECUTE on either definer.
    const privs = await rows<{ role: string; del: boolean; due_exec: boolean; org_exec: boolean }>(
      `SELECT r AS role,
              pg_catalog.has_table_privilege(r, 'ludy_kernel.external_call', 'DELETE') AS del,
              pg_catalog.has_function_privilege(r, 'ludy_ads.state_read_prune_due(uuid,timestamptz,integer)', 'EXECUTE') AS due_exec,
              pg_catalog.has_function_privilege(r, 'ludy_ads.state_read_prune_org(uuid,timestamptz,integer)', 'EXECUTE') AS org_exec
       FROM pg_catalog.unnest(ARRAY['ludy_tenant', 'ludy_app', 'ludy_worker']) r`,
    );
    expect(privs).toEqual([
      { role: 'ludy_tenant', del: false, due_exec: false, org_exec: false },
      { role: 'ludy_app', del: false, due_exec: false, org_exec: false },
      { role: 'ludy_worker', del: false, due_exec: true, org_exec: true },
    ]);

    const appClient = new pg.Client({ connectionString: appUrl });
    await appClient.connect();
    try {
      await expect(appClient.query("SELECT * FROM ludy_ads.state_read_prune_due(NULL, now() - interval '30 days', 10)")).rejects.toMatchObject({ code: '42501' });
      await expect(appClient.query("SELECT ludy_ads.state_read_prune_org($1, now() - interval '30 days', 10)", [orgA])).rejects.toMatchObject({ code: '42501' });
    } finally {
      await appClient.end();
    }

    // Worker-only definers enforce context, org match, cutoff floor, and limit bounds.
    const workerClient = new pg.Client({ connectionString: workerUrl });
    await workerClient.connect();
    try {
      // Cutoff within last 1 day is refused on due.
      await expect(workerClient.query("SELECT * FROM ludy_ads.state_read_prune_due(NULL, now() - interval '1 hour', 10)")).rejects.toThrow('ADS_PRUNE_CUTOFF');

      // state_read_prune_org outside context is refused.
      await expect(workerClient.query("SELECT ludy_ads.state_read_prune_org($1, now() - interval '30 days', 10)", [orgA])).rejects.toThrow('ADS_STATE_READ_PRUNE_WORKER_ONLY');

      // Inside Org A's system context: due is refused, wrong org is refused, bad cutoff/limit are refused.
      await workerClient.query('BEGIN');
      await workerClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA]);
      await workerClient.query('SAVEPOINT sp1');
      await expect(workerClient.query("SELECT * FROM ludy_ads.state_read_prune_due(NULL, now() - interval '30 days', 10)")).rejects.toThrow('ADS_STATE_READ_PRUNE_WORKER_ONLY');
      await workerClient.query('ROLLBACK TO SAVEPOINT sp1');

      await expect(workerClient.query("SELECT ludy_ads.state_read_prune_org($1, now() - interval '30 days', 10)", [orgB])).rejects.toThrow('ADS_STATE_READ_PRUNE_WORKER_ONLY');
      await workerClient.query('ROLLBACK TO SAVEPOINT sp1');

      await expect(workerClient.query("SELECT ludy_ads.state_read_prune_org($1, now() - interval '1 hour', 10)", [orgA])).rejects.toThrow('ADS_PRUNE_CUTOFF');
      await workerClient.query('ROLLBACK TO SAVEPOINT sp1');

      await expect(workerClient.query("SELECT ludy_ads.state_read_prune_org($1, now() - interval '30 days', 0)", [orgA])).rejects.toThrow('ADS_PRUNE_LIMIT');
      await workerClient.query('ROLLBACK TO SAVEPOINT sp1');

      await expect(workerClient.query("SELECT ludy_ads.state_read_prune_org($1, now() - interval '30 days', 5001)", [orgA])).rejects.toThrow('ADS_PRUNE_LIMIT');
      await workerClient.query('ROLLBACK');
    } finally {
      await workerClient.end();
    }
  });
});
