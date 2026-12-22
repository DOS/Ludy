// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 Wave 1 Slice 2B DB tests (issue #9128, docs/plan/analytics-v1.md D-2 & D-3):
// - BigQuery read-only live query push-down with injectable BigQueryClientPort (network I/O outside DB transactions)
// - D-3 scan-byte caps: 1 GiB/query default maximumBytesBilled & 10 GiB/day per-org atomic cap in query_usage_daily
// - Owner/admin configurable budget via analytics.bigquery.budget.set, tenant isolation, MODULE_OFF gating, zero credential leakage
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  ANALYTICS_DEFAULT_MAX_BYTES_PER_DAY,
  ANALYTICS_DEFAULT_MAX_BYTES_PER_QUERY,
  type AnalyticsBigQueryUsageView,
  type AnalyticsSourceView,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  BigQueryByteCapExceededError,
  analyticsCommands,
  analyticsQueries,
  executeBigQueryLiveQuery,
  type BigQueryClientPort,
  type BigQueryClientQueryRequest,
  type BigQueryClientQueryResponse,
} from '@ludy/mod-analytics';
import { TEST_MANIFESTS } from './manifests.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './invariant/fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const GIB = 1_073_741_824;

suite('Analytics V1 Wave 1 Slice 2B BigQuery push-down and D-3 byte caps (#9128)', () => {
  const dbName = `ludy_test_analytics_bq_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  function makeFakeBigQueryClient(
    responder?: (req: BigQueryClientQueryRequest, callIndex: number) => Promise<BigQueryClientQueryResponse> | BigQueryClientQueryResponse,
  ): { client: BigQueryClientPort; calls: BigQueryClientQueryRequest[] } {
    const calls: BigQueryClientQueryRequest[] = [];
    const client: BigQueryClientPort = {
      query: async (req) => {
        calls.push(req);
        if (responder) {
          return responder(req, calls.length);
        }
        return {
          jobId: `bq-job-${calls.length}`,
          columns: [
            { name: 'day', type: 'DATE' },
            { name: 'dau', type: 'INT64' },
          ],
          rows: [{ day: '2026-12-15', dau: 420 }],
          totalRows: 1,
          bytesBilled: 10_485_760,
          cacheHit: false,
        };
      },
    };
    return { client, calls };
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    pool = createDbPool({ connectionString: url.toString(), max: 6 }, dbIds);

    rt = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...analyticsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...analyticsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('executes read-only BigQuery queries with 1 GiB/query cap, records daily usage, and writes ID/byte-count-only audit logs', async () => {
    const db = createDb(pool);
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `bq-owner-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });
    const org = await createOrg(rt, asUser(owner), `BQ Org ${randomUUID().slice(0, 6)}`);

    // Deliberately include a stray secret-like key in config_json to verify zero credential leakage.
    const source = await rt.execute<AnalyticsSourceView>(
      'analytics.source.create',
      {
        kind: 'bigquery',
        layer: 'live_query',
        name: 'Game Telemetry BQ',
        configJson: {
          projectId: 'ludy-demo-bq',
          location: 'asia-southeast1',
          defaultDataset: 'telemetry',
          private_key: 'SUPER-SECRET-PRIVATE-KEY-MUST-NEVER-LEAK',
          serviceAccountJson: '{"client_email":"service-account@example.com"}',
        },
      },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const sealedCredentialId = randomUUID();
    await withAdmin((c) =>
      c.query(`UPDATE ludy_analytics.data_source SET credential_id = $1 WHERE org_id = $2 AND id = $3`, [
        sealedCredentialId,
        org.orgId,
        source.id,
      ]),
    );

    const fake = makeFakeBigQueryClient();
    const sqlQuery = 'SELECT day, COUNT(DISTINCT user_id) AS dau FROM `ludy-demo-bq.telemetry.events` WHERE country = @country GROUP BY 1';
    const result = await executeBigQueryLiveQuery({
      runtime: rt,
      client: fake.client,
      orgId: org.orgId,
      actor: asUser(owner),
      input: {
        connectionId: source.id,
        sql: sqlQuery,
        parameters: [{ name: 'country', type: 'STRING', value: 'VN' }],
        usageDate: '2026-12-15',
        idempotencyKey: randomUUID(),
      },
    });

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({
      orgId: org.orgId,
      connectionId: source.id,
      projectId: 'ludy-demo-bq',
      location: 'asia-southeast1',
      defaultDataset: 'telemetry',
      credentialId: sealedCredentialId,
      maximumBytesBilled: ANALYTICS_DEFAULT_MAX_BYTES_PER_QUERY,
      maxResults: 1000,
    });

    expect(result.jobId).toBe('bq-job-1');
    expect(result.bytesBilled).toBe(10_485_760);
    expect(result.rows).toEqual([{ day: '2026-12-15', dau: 420 }]);
    expect(result.usage).toEqual({
      queryCount: 1,
      bytesBilledToday: 10_485_760,
      maxBytesPerQuery: ANALYTICS_DEFAULT_MAX_BYTES_PER_QUERY,
      maxBytesPerDay: ANALYTICS_DEFAULT_MAX_BYTES_PER_DAY,
      remainingBytesToday: ANALYTICS_DEFAULT_MAX_BYTES_PER_DAY - 10_485_760,
    });

    // Zero raw credentials in returned result or usage view.
    expect(JSON.stringify(result)).not.toContain('SUPER-SECRET-PRIVATE-KEY');
    expect(JSON.stringify(result)).not.toContain('serviceAccountJson');

    const usageView = await rt.execute<AnalyticsBigQueryUsageView>(
      'analytics.bigquery.usage',
      { connectionId: source.id, usageDate: '2026-12-15' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(usageView.queryCount).toBe(1);
    expect(usageView.bytesBilled).toBe(10_485_760);
    expect(usageView.hasCredential).toBe(true);
    expect(usageView.credentialId).toBe(sealedCredentialId);
    expect(JSON.stringify(usageView)).not.toContain('SUPER-SECRET-PRIVATE-KEY');

    // Audit log carries IDs and byte counts only (never SQL text or credentials).
    const auditRows = await withAdmin(async (c) => {
      const { rows } = await c.query<{ command: string; detail: Record<string, unknown> }>(
        `SELECT command, detail FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'analytics.bigquery.query'
         ORDER BY occurred_at DESC, id DESC LIMIT 1`,
        [org.orgId],
      );
      return rows;
    });
    expect(auditRows).toHaveLength(1);
    const auditJson = JSON.stringify(auditRows[0]!.detail);
    expect(auditRows[0]!.detail).toMatchObject({
      connectionId: source.id,
      usageDate: '2026-12-15',
      jobId: 'bq-job-1',
      bytesBilled: 10_485_760,
      totalBytesBilledToday: 10_485_760,
      queryCount: 1,
      rowCount: 1,
    });
    expect(auditJson).not.toContain('SELECT day');
    expect(auditJson).not.toContain('SUPER-SECRET-PRIVATE-KEY');
  });

  it('enforces D-3 1 GiB/query rejection and 10 GiB/day exhaustion before hitting BigQuery', async () => {
    const db = createDb(pool);
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `bq-caps-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });
    const org = await createOrg(rt, asUser(owner), `BQ Caps Org ${randomUUID().slice(0, 6)}`);

    const source = await rt.execute<AnalyticsSourceView>(
      'analytics.source.create',
      { kind: 'bigquery', layer: 'live_query', name: 'Caps BQ' },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const fake = makeFakeBigQueryClient((req, idx) => ({
      jobId: `cap-job-${idx}`,
      columns: [{ name: 'n', type: 'INT64' }],
      rows: [{ n: idx }],
      totalRows: 1,
      bytesBilled: req.maximumBytesBilled,
      cacheHit: false,
    }));

    // 1. Forbidden SQL is blocked before any network call.
    await expect(
      executeBigQueryLiveQuery({
        runtime: rt,
        client: fake.client,
        orgId: org.orgId,
        actor: asUser(owner),
        input: { connectionId: source.id, sql: 'DROP TABLE prod.events', usageDate: '2026-12-16' },
      }),
    ).rejects.toMatchObject({ code: 'ANALYTICS_SQL_INVALID', status: 422 });
    expect(fake.calls).toHaveLength(0);

    // 2. Requesting maxBytesBilled > 1 GiB default cap is rejected before any network call.
    await expect(
      executeBigQueryLiveQuery({
        runtime: rt,
        client: fake.client,
        orgId: org.orgId,
        actor: asUser(owner),
        input: {
          connectionId: source.id,
          sql: 'SELECT 1',
          maxBytesBilled: GIB + 1,
          usageDate: '2026-12-16',
        },
      }),
    ).rejects.toMatchObject({ code: 'ANALYTICS_QUERY_BYTE_CAP_EXCEEDED', status: 422 });
    expect(fake.calls).toHaveLength(0);

    // 3. BigQueryByteCapExceededError from upstream translates to 422 and records zero usage.
    const capErrorClient: BigQueryClientPort = {
      query: async (req) => {
        throw new BigQueryByteCapExceededError(req.maximumBytesBilled, GIB * 3);
      },
    };
    await expect(
      executeBigQueryLiveQuery({
        runtime: rt,
        client: capErrorClient,
        orgId: org.orgId,
        actor: asUser(owner),
        input: { connectionId: source.id, sql: 'SELECT 1', usageDate: '2026-12-16' },
      }),
    ).rejects.toMatchObject({ code: 'ANALYTICS_QUERY_BYTE_CAP_EXCEEDED', status: 422 });

    const usageAfterFail = await rt.execute<AnalyticsBigQueryUsageView>(
      'analytics.bigquery.usage',
      { connectionId: source.id, usageDate: '2026-12-16' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(usageAfterFail.queryCount).toBe(0);
    expect(usageAfterFail.bytesBilled).toBe(0);

    // 4. Exhaust the 10 GiB/day default cap across 10 x 1 GiB queries.
    for (let i = 0; i < 10; i += 1) {
      await executeBigQueryLiveQuery({
        runtime: rt,
        client: fake.client,
        orgId: org.orgId,
        actor: asUser(owner),
        input: {
          connectionId: source.id,
          sql: 'SELECT 1',
          usageDate: '2026-12-16',
          idempotencyKey: randomUUID(),
        },
      });
    }
    expect(fake.calls).toHaveLength(10);

    // 5. 11th query is rejected with 429 BEFORE hitting BigQuery client.
    await expect(
      executeBigQueryLiveQuery({
        runtime: rt,
        client: fake.client,
        orgId: org.orgId,
        actor: asUser(owner),
        input: { connectionId: source.id, sql: 'SELECT 1', usageDate: '2026-12-16' },
      }),
    ).rejects.toMatchObject({ code: 'ANALYTICS_DAILY_BYTE_BUDGET_EXCEEDED', status: 429 });
    expect(fake.calls).toHaveLength(10);

    // 6. If an upstream response ever reports bytesBilled above effectiveMaxBytesBilled,
    // actual incurred spend is STILL durably recorded in query_usage_daily before throwing 422.
    const overBilledClient: BigQueryClientPort = {
      query: async () => ({
        jobId: 'overbilled-job',
        columns: [{ name: 'n', type: 'INT64' }],
        rows: [{ n: 1 }],
        totalRows: 1,
        bytesBilled: GIB * 2,
        cacheHit: false,
      }),
    };
    await expect(
      executeBigQueryLiveQuery({
        runtime: rt,
        client: overBilledClient,
        orgId: org.orgId,
        actor: asUser(owner),
        input: { connectionId: source.id, sql: 'SELECT 1', usageDate: '2026-12-19' },
      }),
    ).rejects.toMatchObject({ code: 'ANALYTICS_QUERY_BYTE_CAP_EXCEEDED', status: 422 });

    const usageAfterOverBill = await rt.execute<AnalyticsBigQueryUsageView>(
      'analytics.bigquery.usage',
      { connectionId: source.id, usageDate: '2026-12-19' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(usageAfterOverBill.queryCount).toBe(1);
    expect(usageAfterOverBill.bytesBilled).toBe(GIB * 2);
  });

  it('allows owner/admin budget updates, enforces role gates, tenant isolation, and MODULE_OFF', async () => {
    const db = createDb(pool);
    const ownerA = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `bq-a-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });
    const memberA = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `bq-member-a-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });
    const ownerB = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `bq-b-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });

    const orgA = await createOrg(rt, asUser(ownerA), `BQ Org A ${randomUUID().slice(0, 6)}`);
    const orgB = await createOrg(rt, asUser(ownerB), `BQ Org B ${randomUUID().slice(0, 6)}`);

    await withAdmin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [
        orgA.orgId,
        memberA,
      ]),
    );

    const sourceA = await rt.execute<AnalyticsSourceView>(
      'analytics.source.create',
      { kind: 'bigquery', layer: 'live_query', name: 'Org A BQ' },
      { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Member cannot update BigQuery budgets (owner/admin only).
    await expect(
      rt.execute(
        'analytics.bigquery.budget.set',
        {
          connectionId: sourceA.id,
          maxBytesPerQuery: GIB * 2,
          maxBytesPerDay: GIB * 20,
          usageDate: '2026-12-17',
        },
        { actor: asUser(memberA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Invalid budget where daily < per-query is rejected.
    await expect(
      rt.execute(
        'analytics.bigquery.budget.set',
        {
          connectionId: sourceA.id,
          maxBytesPerQuery: GIB * 4,
          maxBytesPerDay: GIB * 2,
          usageDate: '2026-12-17',
        },
        { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_BUDGET', status: 422 });

    // Owner updates budget to 2 GiB/query and 20 GiB/day.
    const updated = await rt.execute<AnalyticsBigQueryUsageView>(
      'analytics.bigquery.budget.set',
      {
        connectionId: sourceA.id,
        maxBytesPerQuery: GIB * 2,
        maxBytesPerDay: GIB * 20,
        usageDate: '2026-12-17',
      },
      { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(updated.maxBytesPerQuery).toBe(GIB * 2);
    expect(updated.maxBytesPerDay).toBe(GIB * 20);
    expect(updated.remainingBytesToday).toBe(GIB * 20);

    // Future dates inherit the persisted budget from data_source.config_json.
    const nextDayUsage = await rt.execute<AnalyticsBigQueryUsageView>(
      'analytics.bigquery.usage',
      { connectionId: sourceA.id, usageDate: '2026-12-18' },
      { actor: asUser(memberA), orgId: orgA.orgId },
    );
    expect(nextDayUsage.maxBytesPerQuery).toBe(GIB * 2);
    expect(nextDayUsage.maxBytesPerDay).toBe(GIB * 20);

    // Tenant isolation: Org B cannot inspect, update, or query Org A's BigQuery connection.
    const fake = makeFakeBigQueryClient();
    await expect(
      rt.execute(
        'analytics.bigquery.usage',
        { connectionId: sourceA.id, usageDate: '2026-12-17' },
        { actor: asUser(ownerB), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(
      executeBigQueryLiveQuery({
        runtime: rt,
        client: fake.client,
        orgId: orgB.orgId,
        actor: asUser(ownerB),
        input: { connectionId: sourceA.id, sql: 'SELECT 1', usageDate: '2026-12-17' },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(fake.calls).toHaveLength(0);

    // MODULE_OFF gating: disabling analytics blocks all BigQuery commands before any network call.
    await rt.execute(
      'kernel.org.set_app',
      { module: 'analytics', enabled: false },
      { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    await expect(
      rt.execute(
        'analytics.bigquery.usage',
        { connectionId: sourceA.id, usageDate: '2026-12-17' },
        { actor: asUser(ownerA), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });

    await expect(
      executeBigQueryLiveQuery({
        runtime: rt,
        client: fake.client,
        orgId: orgA.orgId,
        actor: asUser(ownerA),
        input: { connectionId: sourceA.id, sql: 'SELECT 1', usageDate: '2026-12-17' },
      }),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
    expect(fake.calls).toHaveLength(0);
  });

  it('reserves daily byte quota atomically under concurrent bursts and reconciles actual billed bytes (#9229)', async () => {
    const db = createDb(pool);
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `bq-race-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });
    const org = await createOrg(rt, asUser(owner), `BQ Race Org ${randomUUID().slice(0, 6)}`);

    const source = await rt.execute<AnalyticsSourceView>(
      'analytics.source.create',
      { kind: 'bigquery', layer: 'live_query', name: 'Concurrent Caps BQ' },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // Configure a 3 GiB/day budget with 1 GiB/query cap so 5 concurrent 1 GiB queries contend for 3 slots.
    await rt.execute<AnalyticsBigQueryUsageView>(
      'analytics.bigquery.budget.set',
      {
        connectionId: source.id,
        maxBytesPerQuery: GIB,
        maxBytesPerDay: GIB * 3,
        usageDate: '2026-12-20',
      },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const actualBilledPerQuery = 100 * 1_048_576; // 100 MiB actual vs 1 GiB reserved.
    let barrierReleased = false;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    let arrived = 0;
    let rejectedBeforeBarrier = 0;
    let markAllDecided!: () => void;
    const allDecided = new Promise<void>((resolve) => {
      markAllDecided = resolve;
    });

    const fake = makeFakeBigQueryClient(async (req, idx) => {
      arrived += 1;
      if (!barrierReleased && arrived + rejectedBeforeBarrier === 5) {
        markAllDecided();
      }
      await barrier;
      return {
        jobId: req.jobId,
        columns: [{ name: 'n', type: 'INT64' }],
        rows: [{ n: idx }],
        totalRows: 1,
        bytesBilled: actualBilledPerQuery,
        cacheHit: false,
      };
    });

    const attempts = Array.from({ length: 5 }, (_, idx) =>
      executeBigQueryLiveQuery({
        runtime: rt,
        client: fake.client,
        orgId: org.orgId,
        actor: asUser(owner),
        input: {
          connectionId: source.id,
          sql: `SELECT ${idx + 1} AS n`,
          usageDate: '2026-12-20',
          idempotencyKey: randomUUID(),
        },
      }).catch((error: unknown) => {
        if (!barrierReleased) {
          rejectedBeforeBarrier += 1;
          if (arrived + rejectedBeforeBarrier === 5) {
            markAllDecided();
          }
        }
        throw error;
      }),
    );

    const settledPromise = Promise.allSettled(attempts);

    try {
      // Wait until all 5 concurrent attempts have either entered client.query() (parked at barrier)
      // or rejected with 429; releasing barrier earlier lets a reconciled 100 MiB query free quota
      // before a lagging 4th/5th attempt reaches analytics.bigquery.reserve.
      await allDecided;

      expect(arrived).toBe(3);
      expect(rejectedBeforeBarrier).toBe(2);

      // While 3 queries are still in-flight, all 3 GiB are reserved so remainingBytesToday is 0.
      const midUsage = await rt.execute<AnalyticsBigQueryUsageView>(
        'analytics.bigquery.usage',
        { connectionId: source.id, usageDate: '2026-12-20' },
        { actor: asUser(owner), orgId: org.orgId },
      );
      expect(midUsage.bytesBilled).toBe(GIB * 3);
      expect(midUsage.remainingBytesToday).toBe(0);
      expect(midUsage.queryCount).toBe(0);
    } finally {
      barrierReleased = true;
      releaseBarrier();
    }
    const settled = await settledPromise;

    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(3);
    expect(rejected).toHaveLength(2);
    for (const r of rejected) {
      expect(r.reason).toMatchObject({ code: 'ANALYTICS_DAILY_BYTE_BUDGET_EXCEEDED', status: 429 });
    }
    // Only the 3 reserved queries ever invoked client.query().
    expect(fake.calls).toHaveLength(3);

    // After completion, unused reserved bytes are returned to the daily pool.
    const finalUsage = await rt.execute<AnalyticsBigQueryUsageView>(
      'analytics.bigquery.usage',
      { connectionId: source.id, usageDate: '2026-12-20' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(finalUsage.queryCount).toBe(3);
    expect(finalUsage.bytesBilled).toBe(actualBilledPerQuery * 3);
    expect(finalUsage.remainingBytesToday).toBe(GIB * 3 - actualBilledPerQuery * 3);
  });

  it('deduplicates idempotent BigQuery queries before billed network calls with deterministic jobId (#9229)', async () => {
    const db = createDb(pool);
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `bq-idem-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });
    const org = await createOrg(rt, asUser(owner), `BQ Idem Org ${randomUUID().slice(0, 6)}`);

    const source = await rt.execute<AnalyticsSourceView>(
      'analytics.source.create',
      { kind: 'bigquery', layer: 'live_query', name: 'Idem BQ' },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const fake = makeFakeBigQueryClient();
    const replayKey = randomUUID();

    // 1. First execution sends a deterministic jobId and records usage once.
    const first = await executeBigQueryLiveQuery({
      runtime: rt,
      client: fake.client,
      orgId: org.orgId,
      actor: asUser(owner),
      input: {
        connectionId: source.id,
        sql: 'SELECT 1 AS ok',
        usageDate: '2026-12-21',
        idempotencyKey: replayKey,
      },
    });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.jobId).toMatch(/^ludy_bq_[0-9a-f]{48}$/);

    // 2. Retry with the same idempotencyKey replays the stored result without calling client.query() or throwing IDEMPOTENCY_MISMATCH.
    const replayed = await executeBigQueryLiveQuery({
      runtime: rt,
      client: fake.client,
      orgId: org.orgId,
      actor: asUser(owner),
      input: {
        connectionId: source.id,
        sql: 'SELECT 1 AS ok',
        usageDate: '2026-12-21',
        idempotencyKey: replayKey,
      },
    });
    expect(fake.calls).toHaveLength(1);
    expect(replayed).toEqual(first);

    // 3. Reusing the same idempotencyKey with a different SQL query throws IDEMPOTENCY_MISMATCH before any network call.
    await expect(
      executeBigQueryLiveQuery({
        runtime: rt,
        client: fake.client,
        orgId: org.orgId,
        actor: asUser(owner),
        input: {
          connectionId: source.id,
          sql: 'SELECT 2 AS different',
          usageDate: '2026-12-21',
          idempotencyKey: replayKey,
        },
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_MISMATCH', status: 422 });
    expect(fake.calls).toHaveLength(1);

    // 4. Concurrent in-flight duplicate with the same idempotencyKey returns 409 RETRY without double-executing.
    let finishInFlight!: () => void;
    const inFlightGate = new Promise<void>((resolve) => {
      finishInFlight = resolve;
    });
    let startedInFlight!: () => void;
    const inFlightStarted = new Promise<void>((resolve) => {
      startedInFlight = resolve;
    });
    const slowFake = makeFakeBigQueryClient(async (req) => {
      startedInFlight();
      await inFlightGate;
      return {
        jobId: req.jobId,
        columns: [{ name: 'v', type: 'INT64' }],
        rows: [{ v: 99 }],
        totalRows: 1,
        bytesBilled: 2_097_152,
        cacheHit: false,
      };
    });
    const concurrentKey = randomUUID();
    const firstInFlight = executeBigQueryLiveQuery({
      runtime: rt,
      client: slowFake.client,
      orgId: org.orgId,
      actor: asUser(owner),
      input: {
        connectionId: source.id,
        sql: 'SELECT 99 AS v',
        usageDate: '2026-12-21',
        idempotencyKey: concurrentKey,
      },
    });
    await inFlightStarted;

    await expect(
      executeBigQueryLiveQuery({
        runtime: rt,
        client: slowFake.client,
        orgId: org.orgId,
        actor: asUser(owner),
        input: {
          connectionId: source.id,
          sql: 'SELECT 99 AS v',
          usageDate: '2026-12-21',
          idempotencyKey: concurrentKey,
        },
      }),
    ).rejects.toMatchObject({ code: 'RETRY', status: 409 });
    expect(slowFake.calls).toHaveLength(1);

    finishInFlight();
    const completedInFlight = await firstInFlight;
    expect(completedInFlight.rows).toEqual([{ v: 99 }]);

    // 5. Transient network failure releases reservation and idempotency claim; retry reuses the exact same deterministic jobId.
    let transientCalls = 0;
    const flakyFake = makeFakeBigQueryClient(async (req) => {
      transientCalls += 1;
      if (transientCalls === 1) {
        throw new Error('transient upstream timeout');
      }
      return {
        jobId: req.jobId,
        columns: [{ name: 'ok', type: 'INT64' }],
        rows: [{ ok: 1 }],
        totalRows: 1,
        bytesBilled: 1_048_576,
        cacheHit: false,
      };
    });
    const retryKey = randomUUID();
    await expect(
      executeBigQueryLiveQuery({
        runtime: rt,
        client: flakyFake.client,
        orgId: org.orgId,
        actor: asUser(owner),
        input: {
          connectionId: source.id,
          sql: 'SELECT 1 AS ok',
          usageDate: '2026-12-22',
          idempotencyKey: retryKey,
        },
      }),
    ).rejects.toThrow('transient upstream timeout');

    const usageAfterTransient = await rt.execute<AnalyticsBigQueryUsageView>(
      'analytics.bigquery.usage',
      { connectionId: source.id, usageDate: '2026-12-22' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(usageAfterTransient.bytesBilled).toBe(0);
    expect(usageAfterTransient.queryCount).toBe(0);

    const retried = await executeBigQueryLiveQuery({
      runtime: rt,
      client: flakyFake.client,
      orgId: org.orgId,
      actor: asUser(owner),
      input: {
        connectionId: source.id,
        sql: 'SELECT 1 AS ok',
        usageDate: '2026-12-22',
        idempotencyKey: retryKey,
      },
    });
    expect(flakyFake.calls).toHaveLength(2);
    expect(flakyFake.calls[0]?.jobId).toBe(flakyFake.calls[1]?.jobId);
    expect(retried.bytesBilled).toBe(1_048_576);
    expect(retried.usage.queryCount).toBe(1);

    // 6. Repeated or forged release calls cannot drain bytes_billed below actual billed spend.
    const dupRelease = await rt.execute<{ releasedBytes: number }>(
      'analytics.bigquery.release',
      {
        connectionId: source.id,
        usageDate: '2026-12-22',
        reservationKey: retryKey,
        reservedBytes: GIB,
      },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(dupRelease.releasedBytes).toBe(0);

    const forgedRelease = await rt.execute<{ releasedBytes: number }>(
      'analytics.bigquery.release',
      {
        connectionId: source.id,
        usageDate: '2026-12-22',
        reservedBytes: GIB,
      },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(forgedRelease.releasedBytes).toBe(0);

    const usageAfterForgedRelease = await rt.execute<AnalyticsBigQueryUsageView>(
      'analytics.bigquery.usage',
      { connectionId: source.id, usageDate: '2026-12-22' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(usageAfterForgedRelease.bytesBilled).toBe(1_048_576);

    // 7. Distinct actors using the same idempotencyKey produce distinct deterministic jobIds.
    const member = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `bq-idem-member-${randomUUID().slice(0, 8)}@analytics.test`,
      name: null,
    });
    await withAdmin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [
        org.orgId,
        member,
      ]),
    );
    const sharedKey = randomUUID();
    const actorFake = makeFakeBigQueryClient();
    await executeBigQueryLiveQuery({
      runtime: rt,
      client: actorFake.client,
      orgId: org.orgId,
      actor: asUser(owner),
      input: { connectionId: source.id, sql: 'SELECT 1 AS a', usageDate: '2026-12-23', idempotencyKey: sharedKey },
    });
    await executeBigQueryLiveQuery({
      runtime: rt,
      client: actorFake.client,
      orgId: org.orgId,
      actor: asUser(member),
      input: { connectionId: source.id, sql: 'SELECT 2 AS b', usageDate: '2026-12-23', idempotencyKey: sharedKey },
    });
    expect(actorFake.calls).toHaveLength(2);
    expect(actorFake.calls[0]?.jobId).not.toBe(actorFake.calls[1]?.jobId);
  });
});
