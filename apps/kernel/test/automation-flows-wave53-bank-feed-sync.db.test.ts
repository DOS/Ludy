// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 53-2 (#14459):
//   - Scheduled trigger finance.bank_feed.sync_attention and starter template
//     bank_feed_sync_attention_review (51 -> 52 templates)
//   - Reuses ludy_finance.bank_feed_account and existing indexes
//     (bank_feed_account_entity_idx, bank_feed_account_org_entity_acct_idx) via
//     read-only finance.flow.bank_feed_sync_attention_eval query
//   - Mirrors bank-feed-stop.ts outcome classes and 2-day staleness threshold:
//     action_required (credentials, clock, config, bad_page, too_many_lines) ->
//     transient_failure (rate_limited, upstream) ->
//     stale_or_never_synced (null/ok last_pull_outcome with COALESCE(last_synced_at, created_at) > 2 days)
//   - Excludes revoked connections, freshly mapped accounts (<=2d), and freshly synced ok accounts (<=2d)
//   - Zero nested R0 audit_event writes from finance.flow.bank_feed_sync_attention_eval (#14104)
//   - Strictly emits closed outcome-bucket counts only: zero bank_account, external_account_id,
//     account_number, cursor, display_name, status_reason, connection/user/row UUIDs in eval or ai_preflight
//   - Evaluates flow.conditions per bucket before burning dedup keys (#14219 pattern)
//   - Rejects stale preferredBucket on dispatch
//   - AI-off deterministic fallback creates R1 review task + link-only notice with zero mail,
//     zero JE, zero credential/sync/bank_feed_account mutations, and fallbackTainted parity
//   - Midnight Vietnam-time rollover protection for explicit yesterday asOfDate
//   - Multi-entity SQL EXISTS pre-filter + keyset pagination finds active entities past #50
//   - Enforces tenant (LEGAL_ENTITY_NOT_ALLOWED), module-off, and cross-org dispatch isolation
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowAiPreflightResult,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
} from '@ludy/kernel';
import {
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  compactBankFeedSyncAttentionRunKey,
  financeCommands,
  financeQueries,
  type FlowBankFeedSyncAttentionCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 53-2 finance.bank_feed.sync_attention (#14459)', () => {
  const dbName = `ludy_test_flows_w53_bankfeed_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let orgMany = '';
  let orgOff = '';
  let ownerA = '';
  let ownerB = '';
  let ownerMany = '';
  let ownerOff = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';
  let entityOff1 = '';
  let connA1 = '';
  let connA1Expired = '';
  let connA1Revoked = '';
  let connA2 = '';
  let connB1 = '';
  let connOff1 = '';
  let todayIso = '';
  let periodYm = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = { type: 'system' as const, component: 'kernel.flows' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedBankFeedConnection(
    orgId: string,
    connectedBy: string,
    opts?: {
      status?: 'active' | 'expired' | 'revoked' | 'error';
      displayName?: string;
      statusReason?: string | null;
      externalAccountId?: string;
    },
  ): Promise<string> {
    const connectionId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (
           org_id, id, provider, external_account_id, display_name, status, status_reason, connected_by
         ) VALUES ($1, $2, 'bank_sandbox', $3, $4, $5, $6, $7)`,
        [
          orgId,
          connectionId,
          opts?.externalAccountId ?? `ext-conn-${connectionId.slice(0, 8)}`,
          opts?.displayName ?? 'Bank Feed Test Connection',
          opts?.status ?? 'active',
          opts?.statusReason ?? null,
          connectedBy,
        ],
      );
    });
    return connectionId;
  }

  async function seedBankFeedAccount(opts: {
    orgId: string;
    legalEntityId: string;
    connectionId: string;
    externalAccountId?: string;
    bankAccount?: string;
    cursor?: string | null;
    lastSyncedAtSql?: string;
    lastPullOutcome?:
      | 'ok'
      | 'credentials'
      | 'clock'
      | 'rate_limited'
      | 'upstream'
      | 'config'
      | 'bad_page'
      | 'too_many_lines'
      | null;
    lastPullOutcomeAtSql?: string;
    lastPullItem?: number | null;
    createdAtSql?: string;
    createdBy?: string | null;
  }): Promise<{ id: string; externalAccountId: string; bankAccount: string }> {
    const id = randomUUID();
    const externalAccountId = opts.externalAccountId ?? `EXT-ACCT-${id.slice(0, 8).toUpperCase()}`;
    const bankAccount = opts.bankAccount ?? '1121';
    const outcome = opts.lastPullOutcome ?? null;
    const outcomeAtSql =
      outcome === null ? 'NULL' : (opts.lastPullOutcomeAtSql ?? 'pg_catalog.now()');
    const item = outcome === 'bad_page' ? (opts.lastPullItem ?? 0) : null;
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.bank_feed_account (
           org_id, id, legal_entity_id, channel_connection_id, external_account_id,
           bank_account, cursor, last_synced_at, created_by, created_at,
           last_pull_outcome, last_pull_outcome_at, last_pull_item
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, ${opts.lastSyncedAtSql ?? 'NULL'}, $8, ${opts.createdAtSql ?? 'pg_catalog.now()'},
           $9, ${outcomeAtSql}, $10
         )`,
        [
          opts.orgId,
          id,
          opts.legalEntityId,
          opts.connectionId,
          externalAccountId,
          bankAccount,
          opts.cursor ?? null,
          opts.createdBy ?? null,
          outcome,
          item,
        ],
      );
    });
    return { id, externalAccountId, bankAccount };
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
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };

    const buildRuntime = (url: string) => {
      const pool = createPool({ connectionString: url, max: 4 });
      pools.push(pool);
      const db = createDb(pool);
      const rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;

    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w53-bankfeed-test',
      subject: randomUUID(),
      email: 'bankfeed-owner-a@example.com',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w53-bankfeed-test',
      subject: randomUUID(),
      email: 'bankfeed-owner-b@example.com',
      name: 'Owner B',
    });
    ownerMany = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w53-bankfeed-test',
      subject: randomUUID(),
      email: 'bankfeed-owner-many@example.com',
      name: 'Owner Many',
    });
    ownerOff = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w53-bankfeed-test',
      subject: randomUUID(),
      email: 'bankfeed-owner-off@example.com',
      name: 'Owner Off',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Bank Feed Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Bank Feed Flow Org B')).orgId;
    orgMany = (await createOrg(app, asUser(ownerMany), 'Bank Feed Many Entities Org')).orgId;
    orgOff = (await createOrg(app, asUser(ownerOff), 'Bank Feed Finance Off Org')).orgId;

    await admin(async (c) => {
      const vnNow = await c.query<{ today: string }>(
        `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today`,
      );
      todayIso = vnNow.rows[0]!.today;
      periodYm = todayIso.slice(0, 7);

      entityA1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      entityA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Bank Feed Branch 2', 'branch', $3)`,
        [orgA, entityA2, ownerA],
      );
      entityB1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgB],
        )
      ).rows[0]!.id;
      entityOff1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgOff],
        )
      ).rows[0]!.id;
    });

    connA1 = await seedBankFeedConnection(orgA, ownerA, {
      displayName: 'SECRET-VCB-DISPLAY-NAME',
      statusReason: 'SECRET-STATUS-REASON-999',
    });
    connA1Expired = await seedBankFeedConnection(orgA, ownerA, {
      status: 'expired',
      displayName: 'EXPIRED-FEED-FROZEN-UPSTREAM',
      statusReason: 'SECRET-EXPIRED-REASON',
    });
    connA1Revoked = await seedBankFeedConnection(orgA, ownerA, {
      status: 'revoked',
      displayName: 'REVOKED-FEED',
    });
    connA2 = await seedBankFeedConnection(orgA, ownerA, {
      displayName: 'BRANCH-2-FEED',
    });
    connB1 = await seedBankFeedConnection(orgB, ownerB, {
      displayName: 'ORG-B-SECRET-FEED',
    });
    connOff1 = await seedBankFeedConnection(orgOff, ownerOff, {
      displayName: 'FINANCE-OFF-FEED',
    });
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!adminUrl) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        `SELECT pg_catalog.pg_terminate_backend(pid)
         FROM pg_catalog.pg_stat_activity
         WHERE datname = $1 AND pid <> pg_catalog.pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('registers finance.bank_feed.sync_attention, covers all non-ok outcomes and stale/null sync, excludes revoked/fresh rows, writes zero nested R0 audit rows, drops all PII, falls back safely with AI off, and paginates past 50', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.bank_feed.sync_attention');

    // Non-system access forbidden; cross-org entity rejected.
    await expect(
      app.query(
        'finance.flow.bank_feed_sync_attention_eval',
        { legalEntityId: entityA1 },
        { orgId: orgA, actor: asUser(ownerA) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      worker.query(
        'finance.flow.bank_feed_sync_attention_eval',
        { legalEntityId: entityB1 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    // Non-attention rows in orgA entityA1 (must ALL be excluded).
    await seedBankFeedAccount({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      externalAccountId: 'FRESH-OK-ACCT',
      lastSyncedAtSql: "pg_catalog.now() - interval '6 hours'",
      lastPullOutcome: 'ok',
    });
    await seedBankFeedAccount({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      externalAccountId: 'FRESH-NEW-ACCT',
      createdAtSql: "pg_catalog.now() - interval '2 hours'",
      lastSyncedAtSql: 'NULL',
      lastPullOutcome: null,
    });
    // Single fresh transient failure (synced 1 hour ago, <= 2 days) must NOT alert or burn dedup key.
    await seedBankFeedAccount({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      externalAccountId: 'FRESH-BLIP-UPSTREAM-ACCT',
      lastSyncedAtSql: "pg_catalog.now() - interval '1 hour'",
      lastPullOutcome: 'upstream',
    });
    await seedBankFeedAccount({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1Revoked,
      externalAccountId: 'REVOKED-CREDS-ACCT',
      lastSyncedAtSql: "pg_catalog.now() - interval '10 days'",
      lastPullOutcome: 'credentials',
    });

    const emptyEval = await worker.query<FlowBankFeedSyncAttentionCandidate[]>(
      'finance.flow.bank_feed_sync_attention_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    expect(emptyEval).toEqual([]);

    // OrgB row to verify tenant isolation.
    await seedBankFeedAccount({
      orgId: orgB,
      legalEntityId: entityB1,
      connectionId: connB1,
      externalAccountId: 'ORG-B-SECRET-ACCT',
      lastPullOutcome: 'credentials',
    });

    // Seed all 7 non-ok outcomes + 1 stale synced + 1 never synced (>2d) in orgA entityA1.
    const rCreds = await seedBankFeedAccount({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      externalAccountId: 'SECRET-VCB-0071001111',
      bankAccount: '1121',
      cursor: 'SECRET-CURSOR-CREDS',
      lastSyncedAtSql: "pg_catalog.now() - interval '5 days'",
      lastPullOutcome: 'credentials',
      createdBy: ownerA,
    });
    const rClock = await seedBankFeedAccount({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      externalAccountId: 'SECRET-TCB-0071002222',
      lastPullOutcome: 'clock',
    });
    const rConfig = await seedBankFeedAccount({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      externalAccountId: 'SECRET-ACB-0071003333',
      lastPullOutcome: 'config',
    });
    const rBadPage = await seedBankFeedAccount({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      externalAccountId: 'SECRET-MBB-0071004444',
      lastPullOutcome: 'bad_page',
      lastPullItem: 3,
    });
    const rTooMany = await seedBankFeedAccount({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      externalAccountId: 'SECRET-BIDV-0071005555',
      lastPullOutcome: 'too_many_lines',
    });
    const rExpiredFrozen = await seedBankFeedAccount({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1Expired,
      externalAccountId: 'SECRET-EXP-FROZEN-0071000000',
      lastSyncedAtSql: "pg_catalog.now() - interval '1 hour'",
      lastPullOutcome: 'upstream',
    });
    const rRate = await seedBankFeedAccount({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      externalAccountId: 'SECRET-CTG-0071006666',
      lastSyncedAtSql: "pg_catalog.now() - interval '3 days'",
      lastPullOutcome: 'rate_limited',
    });
    const rUpstream = await seedBankFeedAccount({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      externalAccountId: 'SECRET-VPB-0071007777',
      lastSyncedAtSql: "pg_catalog.now() - interval '3 days'",
      lastPullOutcome: 'upstream',
    });
    const rStale = await seedBankFeedAccount({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      externalAccountId: 'SECRET-STB-0071008888',
      lastSyncedAtSql: "pg_catalog.now() - interval '4 days'",
      lastPullOutcome: 'ok',
    });
    const rNever = await seedBankFeedAccount({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      externalAccountId: 'SECRET-HDB-0071009999',
      lastSyncedAtSql: 'NULL',
      createdAtSql: "pg_catalog.now() - interval '3 days'",
      lastPullOutcome: null,
    });

    // Branch 2 row (verifies entity scoping).
    await seedBankFeedAccount({
      orgId: orgA,
      legalEntityId: entityA2,
      connectionId: connA2,
      externalAccountId: 'BRANCH-2-SECRET-ACCT',
      lastPullOutcome: 'rate_limited',
    });

    // 1. Read-only eval writes ZERO nested R0 audit_event rows (#14104).
    const auditBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const evalRows = await worker.query<FlowBankFeedSyncAttentionCandidate[]>(
      'finance.flow.bank_feed_sync_attention_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    const auditAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    expect(auditAfter).toBe(auditBefore);

    expect(evalRows).toHaveLength(1);
    const c0 = evalRows[0]!;
    expect(c0.legalEntityId).toBe(entityA1);
    expect(c0.bucket).toBe('action_required');
    expect(c0.matchingBuckets).toEqual([
      'action_required',
      'transient_failure',
      'stale_or_never_synced',
    ]);
    expect(c0.bucketAccountCount).toBe(6);
    expect(c0.attentionTotalCount).toBe(10);
    expect(c0.actionRequiredCount).toBe(6);
    expect(c0.connectionInactiveCount).toBe(1);
    expect(c0.credentialsCount).toBe(1);
    expect(c0.clockCount).toBe(1);
    expect(c0.configCount).toBe(1);
    expect(c0.badPageCount).toBe(1);
    expect(c0.tooManyLinesCount).toBe(1);
    expect(c0.transientFailureCount).toBe(2);
    expect(c0.rateLimitedCount).toBe(1);
    expect(c0.upstreamCount).toBe(1);
    expect(c0.staleOrNeverSyncedCount).toBe(2);
    expect(c0.staleSyncedCount).toBe(1);
    expect(c0.neverSyncedCount).toBe(1);
    expect(c0.maxDaysStale).toBeGreaterThanOrEqual(4);
    expect(c0.runKey).toBe(
      compactBankFeedSyncAttentionRunKey(entityA1, 'action_required', periodYm),
    );

    const evalJson = JSON.stringify(evalRows);
    for (const secret of [
      connA1,
      connA1Expired,
      connA1Revoked,
      connA2,
      ownerA,
      'SECRET-VCB-DISPLAY-NAME',
      'SECRET-STATUS-REASON-999',
      'SECRET-EXPIRED-REASON',
      'SECRET-CURSOR-CREDS',
      rCreds.id,
      rCreds.externalAccountId,
      rExpiredFrozen.id,
      rExpiredFrozen.externalAccountId,
      rClock.id,
      rClock.externalAccountId,
      rConfig.id,
      rConfig.externalAccountId,
      rBadPage.id,
      rBadPage.externalAccountId,
      rTooMany.id,
      rTooMany.externalAccountId,
      rRate.id,
      rRate.externalAccountId,
      rUpstream.id,
      rUpstream.externalAccountId,
      rStale.id,
      rStale.externalAccountId,
      rNever.id,
      rNever.externalAccountId,
      'ORG-B-SECRET-ACCT',
      'BRANCH-2-SECRET-ACCT',
    ]) {
      expect(evalJson).not.toContain(secret);
    }

    // 2. Install zero-setup bank_feed_sync_attention_review template.
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'bank_feed_sync_attention_review',
        enable: false,
        legalEntityId: entityA1,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const mailCountBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const jeCountBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );

    // 3. Schedule sweep emits highest-urgency bucket (action_required).
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const cand = sweep1.candidates[0]!;
    expect(cand.idempotencyKey).toContain(':bankfeed:');
    expect(cand.idempotencyKey).toContain(`:action_required:${periodYm}`);
    expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);
    expect(cand.rawPayload).toEqual({
      legalEntityId: entityA1,
      asOfDate: todayIso,
      period: periodYm,
      bucket: 'action_required',
    });

    // 4. Deferred dispatch -> ai_preflight strict allowlist (zero UUIDs, zero runKey, zero PII, fallbackTainted false).
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.bank_feed.sync_attention',
        idempotencyKey: cand.idempotencyKey,
        rawPayload: {
          ...cand.rawPayload,
          bank_account: '112199',
          external_account_id: 'SPOOFED-EXT-ACCT',
          account_number: 'SPOOFED-0071000',
          attentionTotalCount: 987654,
        },
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(deferred.status).toBe('waiting_ai');
    expect(deferred.runId).toBeTruthy();

    const preflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: deferred.runId!,
        stepIndex: 0,
        rawPayload: {
          ...cand.rawPayload,
          external_account_id: 'SPOOFED-PREFLIGHT-ACCT',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (!preflight.proceed) throw new Error('expected preflight to proceed');
    expect(preflight.request.kind).toBe('ai.summarize');
    if (preflight.request.kind !== 'ai.summarize') throw new Error('expected ai.summarize');
    expect(preflight.fallbackTainted).toBe(false);
    const facts = preflight.request.facts;
    expect(Object.keys(facts)).not.toContain('bankFeed.legalEntityId');
    expect(Object.keys(facts)).not.toContain('bankFeed.runKey');
    expect(facts['bankFeed.bucket']).toBe('action_required');
    expect(facts['bankFeed.attentionTotalCount']).toBe(10);
    expect(facts['bankFeed.actionRequiredCount']).toBe(6);
    expect(facts['bankFeed.connectionInactiveCount']).toBe(1);
    expect(facts['bankFeed.transientFailureCount']).toBe(2);
    expect(facts['bankFeed.staleOrNeverSyncedCount']).toBe(2);

    const preflightJson = JSON.stringify(preflight.request);
    for (const secret of [
      entityA1,
      connA1,
      c0.runKey,
      rCreds.id,
      rCreds.externalAccountId,
      'SECRET-VCB-DISPLAY-NAME',
      'SECRET-STATUS-REASON-999',
      'SECRET-CURSOR-CREDS',
      '112199',
      'SPOOFED-EXT-ACCT',
      'SPOOFED-0071000',
      'SPOOFED-PREFLIGHT-ACCT',
      '987654',
    ]) {
      expect(preflightJson).not.toContain(secret);
    }
    expect(preflight.request.fallbackText).toContain('Cần xử lý ngay');
    expect(preflight.request.fallbackText).toContain('10 tổng cần rà soát');

    // 5. Non-deferred dispatch with AI unavailable -> deterministic fallback creates R1 task,
    // zero mail, zero JE, zero mutation on bank_feed_account or channel_connection.
    const completed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.bank_feed.sync_attention',
        rawPayload: cand.rawPayload,
        idempotencyKey: `sched:${flow.id}:bankfeed:ai-off-fallback-${periodYm}`,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(completed.status).toBe('succeeded');

    const tasks = await admin(async (c) =>
      (
        await c.query<{ title: string; description: string }>(
          `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at DESC LIMIT 5`,
          [orgA],
        )
      ).rows,
    );
    expect(tasks.length).toBeGreaterThanOrEqual(1);
    expect(tasks[0]!.title).toContain('Cần xử lý ngay');
    expect(tasks[0]!.description).toContain('không tự động kết nối lại');

    const mailCountAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const jeCountAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const feedAfter = await admin(async (c) =>
      (
        await c.query<{ id: string; last_pull_outcome: string | null }>(
          `SELECT id, last_pull_outcome FROM ludy_finance.bank_feed_account WHERE org_id = $1 AND id = $2`,
          [orgA, rCreds.id],
        )
      ).rows[0],
    );
    const connAfter = await admin(async (c) =>
      (
        await c.query<{ status: string }>(
          `SELECT status FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2`,
          [orgA, connA1],
        )
      ).rows[0],
    );
    expect(mailCountAfter).toBe(mailCountBefore);
    expect(jeCountAfter).toBe(jeCountBefore);
    expect(feedAfter?.last_pull_outcome).toBe('credentials');
    expect(connAfter?.status).toBe('active');

    // 6. Escalation: after action_required has run, next sweep returns transient_failure.
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep2.candidates).toHaveLength(1);
    expect(sweep2.candidates[0]!.idempotencyKey).toContain(`:transient_failure:${periodYm}`);

    // 7. Per-bucket condition evaluation matches stale_or_never_synced behind action_required without burning dedup keys.
    const condOrg = (await createOrg(app, asUser(ownerA), 'Bank Feed Cond Org')).orgId;
    const condEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [condOrg],
        )
      ).rows[0]!.id,
    );
    const condConn = await seedBankFeedConnection(condOrg, ownerA);
    await seedBankFeedAccount({
      orgId: condOrg,
      legalEntityId: condEntity,
      connectionId: condConn,
      lastPullOutcome: 'credentials',
    });
    await seedBankFeedAccount({
      orgId: condOrg,
      legalEntityId: condEntity,
      connectionId: condConn,
      lastSyncedAtSql: "pg_catalog.now() - interval '5 days'",
      lastPullOutcome: 'ok',
    });
    const condInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'bank_feed_sync_attention_review',
        enable: false,
        legalEntityId: condEntity,
      },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      {
        flowId: condInstalled.id,
        conditions: {
          combinator: 'and',
          rules: [
            {
              kind: 'rule',
              field: 'bankFeed.bucket',
              op: 'eq',
              value: 'stale_or_never_synced',
            },
          ],
        },
      },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    const condFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: condInstalled.id },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    const condSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: condOrg, actor: asSystem },
    );
    expect(condSweep.candidates).toHaveLength(1);
    expect(condSweep.candidates[0]!.idempotencyKey).toContain(
      `:stale_or_never_synced:${periodYm}`,
    );

    // 8. Stale preferredBucket rejected on dispatch.
    const staleDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: condFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.bank_feed.sync_attention',
        idempotencyKey: `sched:${condFlow.id}:bankfeed:stale-bucket-test`,
        rawPayload: {
          legalEntityId: condEntity,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'transient_failure',
        },
      },
      { orgId: condOrg, actor: asSystem },
    );
    expect(staleDispatch.status).toBe('blocked');

    // 9. Cross-org dispatch returns blocked.
    const crossOrgDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.bank_feed.sync_attention',
        idempotencyKey: `sched:${flow.id}:bankfeed:cross-org-test`,
        rawPayload: {
          legalEntityId: entityB1,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'action_required',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossOrgDispatch.status).toBe('blocked');

    // 10. Finance app disabled -> Runtime refuses eval with MODULE_OFF (404).
    await seedBankFeedAccount({
      orgId: orgOff,
      legalEntityId: entityOff1,
      connectionId: connOff1,
      lastPullOutcome: 'credentials',
    });
    await app.execute(
      'kernel.org.set_app',
      { module: 'finance', enabled: false },
      { orgId: orgOff, actor: asUser(ownerOff) },
    );
    await expect(
      worker.query<FlowBankFeedSyncAttentionCandidate[]>(
        'finance.flow.bank_feed_sync_attention_eval',
        { legalEntityId: entityOff1 },
        { orgId: orgOff, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });

    // 10b. Midnight Vietnam-time rollover: explicit yesterday asOfDate uses end-of-day capped at now().
    const rolloverOrg = (await createOrg(app, asUser(ownerA), 'Bank Feed Rollover Org')).orgId;
    const rolloverEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [rolloverOrg],
        )
      ).rows[0]!.id,
    );
    const rolloverConn = await seedBankFeedConnection(rolloverOrg, ownerA);
    const yesterdayIso = await admin(async (c) =>
      (
        await c.query<{ d: string }>(
          `SELECT pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1, 'YYYY-MM-DD') AS d`,
        )
      ).rows[0]!.d,
    );
    // Row synced at yesterday 12:00 VN minus 2 days: stale under end-of-yesterday cutoff
    // (today 00:00 VN - 2d), NOT stale under start-of-yesterday cutoff (yesterday 00:00 VN - 2d).
    await seedBankFeedAccount({
      orgId: rolloverOrg,
      legalEntityId: rolloverEntity,
      connectionId: rolloverConn,
      lastSyncedAtSql: `('${yesterdayIso} 12:00:00'::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh') - interval '2 days'`,
      lastPullOutcome: 'ok',
    });
    // Row synced at today 00:00 VN minus 47 hours: NOT stale under end-of-yesterday cutoff
    // (proves cutoff is capped at end of yesterday rather than live now() after 01:00 VN).
    await seedBankFeedAccount({
      orgId: rolloverOrg,
      legalEntityId: rolloverEntity,
      connectionId: rolloverConn,
      lastSyncedAtSql: `('${todayIso} 00:00:00'::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh') - interval '47 hours'`,
      lastPullOutcome: 'ok',
    });
    const rolloverEval = await worker.query<FlowBankFeedSyncAttentionCandidate[]>(
      'finance.flow.bank_feed_sync_attention_eval',
      { legalEntityId: rolloverEntity, asOfDate: yesterdayIso },
      { orgId: rolloverOrg, actor: asSystem },
    );
    expect(rolloverEval).toHaveLength(1);
    expect(rolloverEval[0]!.bucket).toBe('stale_or_never_synced');
    expect(rolloverEval[0]!.staleSyncedCount).toBe(1);

    // 11. Multi-entity SQL EXISTS pre-filter + keyset pagination past 50 empty entities (55 empty + #56 active).
    const activeEntity = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        for (let i = 0; i < 55; i += 1) {
          await c.query(
            `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
             VALUES ($1, $2, $3, 'branch', $4)`,
            [orgMany, randomUUID(), `Empty Bank Feed Branch ${i}`, ownerMany],
          );
        }
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, 'Active Bank Feed Branch 56', 'branch', $3)`,
          [orgMany, activeEntity, ownerMany],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    const manyConn = await seedBankFeedConnection(orgMany, ownerMany);
    await seedBankFeedAccount({
      orgId: orgMany,
      legalEntityId: activeEntity,
      connectionId: manyConn,
      lastSyncedAtSql: "pg_catalog.now() - interval '3 days'",
      lastPullOutcome: 'upstream',
    });

    const manyInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'bank_feed_sync_attention_review', enable: false },
      { orgId: orgMany, actor: asUser(ownerMany) },
    );
    const manyFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: manyInstalled.id },
      { orgId: orgMany, actor: asUser(ownerMany) },
    );
    const manySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: manyFlow.id, limit: 10 },
      { orgId: orgMany, actor: asSystem },
    );
    expect(manySweep.candidates).toHaveLength(1);
    expect(manySweep.candidates[0]?.rawPayload).toEqual({
      legalEntityId: activeEntity,
      asOfDate: todayIso,
      period: periodYm,
      bucket: 'transient_failure',
    });
  });
});
