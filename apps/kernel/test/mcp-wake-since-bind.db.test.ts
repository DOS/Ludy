// SPDX-License-Identifier: AGPL-3.0-only
// Bound PL/pgSQL timestamp predicates and concurrent wake-clear/disable guards in mcp_wake_enqueue,
// mcp_wake_test, and mcp_wake_record (#4629, follow-up from #4549).
// Verifies against PostgreSQL 17:
//   1. EXPLAIN (FORMAT JSON) puts created_at in Index Cond on agent_wake_delivery_grant_idx when bound,
//      whereas VOLATILE clock_timestamp() falls back to a heap/index Filter;
//   2. Hourly cap enforcement in mcp_wake_enqueue (3/hr per meeting, 60/hr per grant) and mcp_wake_test
//      (1/min, 10/hr) plus 30-day retention pruning in mcp_wake_record with bound timestamps;
//   3. Disabled grants and concurrent mcp_wake_clear / disable while FOR UPDATE is held raise
//      MCP_WAKE_GRANT (mapped to MCP_WAKE_GRANT_NOT_FOUND) and store nothing.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const MINUTES_TYPE = 'meetings.minutes_published';
const SYSTEM_ACTOR = { type: 'system' as const, component: 'kernel.mcp.wake' };

interface PlanNode {
  'Node Type'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Filter?: string;
  Plans?: PlanNode[];
}

function collectPlanNodes(root: PlanNode): PlanNode[] {
  const nodes: PlanNode[] = [root];
  for (const child of root.Plans ?? []) nodes.push(...collectPlanNodes(child));
  return nodes;
}

suite('mcp_wake bound timestamp predicates and concurrent clear/disable guards (#4629)', () => {
  const dbName = `ludy_test_mcp_wake_since_bind_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let worker: Runtime;
  let raceWorkerPool: pg.Pool;
  let raceAppPool: pg.Pool;
  let raceWorker: Runtime;
  let raceApp: Runtime;
  let orgId = '';
  let ownerId = '';
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const owner = (): UserActor => ({ type: 'user', userId: ownerId, aal: 'aal1' });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function wakeUp(enabled = true): Promise<string> {
    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by)
         VALUES ($1, $2, $3, $5, 'Test client', 'client.example.com', ARRAY['ludy.read'], $4, now(), now() + interval '30 days', $3)`,
        [orgId, grantId, ownerId, `oauth-${grantId}`, `client-${grantId}`],
      ),
    );
    const made = makeWakeSecret(vault, orgId, grantId);
    await runtime.execute(
      'kernel.mcp.wake.set',
      { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, enabled },
      { actor: owner(), orgId },
    );
    return grantId;
  }

  function minutesBody(id: string, grantId: string, meetingId: string) {
    return {
      id,
      type: MINUTES_TYPE,
      created_at: '2026-11-18T03:00:00.000Z',
      org: orgId,
      grant: grantId,
      data: { meeting_id: meetingId, published_at: '2026-11-18T02:59:58.123Z' },
    };
  }

  const deliveries = (grantId: string) =>
    admin((c) =>
      c
        .query<{ id: string; type: string; status: string }>(
          'SELECT id, type, status FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2 ORDER BY created_at, id',
          [orgId, grantId],
        )
        .then((r) => r.rows),
    );

  async function runWhileWakeLocked(
    grantId: string,
    mutationSql: string,
    racePool: pg.Pool,
    call: () => Promise<unknown>,
  ): Promise<void> {
    const pidRow = (await racePool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0];
    expect(pidRow).toBeDefined();
    const pid = (pidRow as { pid: number }).pid;
    const blocker = new pg.Client({ connectionString: adminUrl });
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(mutationSql, [orgId, grantId]);
      const pending = call();
      let waitingOnLock = false;
      for (let i = 0; i < 200; i += 1) {
        const { rows } = await blocker.query<{ wait_event_type: string | null }>(
          'SELECT wait_event_type FROM pg_catalog.pg_stat_activity WHERE pid = $1',
          [pid],
        );
        if (rows[0]?.wait_event_type === 'Lock') {
          waitingOnLock = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(waitingOnLock).toBe(true);
      await blocker.query('COMMIT');
      await expect(pending).rejects.toMatchObject({ code: 'MCP_WAKE_GRANT_NOT_FOUND', status: 404 });
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      await blocker.end().catch(() => {});
    }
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
    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    raceAppPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 1 });
    raceWorkerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 1 });
    pools.push(appPool, workerPool, raceAppPool, raceWorkerPool);
    const defs = { commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(defs);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(defs);
    raceApp = new Runtime(createDb(raceAppPool), { manifests: TEST_MANIFESTS }).register(defs);
    raceWorker = new Runtime(createDb(raceWorkerPool), { manifests: TEST_MANIFESTS }).register(defs);
    ownerId = await upsertIdentity(createDb(appPool), {
      issuer: 'mcp-wake-since-bind',
      subject: 'owner',
      email: 'owner@mcp-wake-since-bind.test',
      name: null,
    });
    orgId = (await createOrg(runtime, owner(), 'Org A')).orgId;
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('uses agent_wake_delivery_grant_idx Index Cond for bound timestamps in EXPLAIN (FORMAT JSON), unlike VOLATILE clock_timestamp()', async () => {
    const grantId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL enable_seqscan = off');
        await c.query('SET LOCAL plan_cache_mode = force_generic_plan');

        const explainJson = async (prepareName: string, paramTypes: string, prepareSql: string, executeArgsSql: string) => {
          await c.query(`PREPARE ${prepareName} ${paramTypes} ${prepareSql}`);
          const { rows } = await c.query<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(
            `EXPLAIN (FORMAT JSON) EXECUTE ${prepareName}${executeArgsSql}`,
          );
          const rootPlan = rows[0]?.['QUERY PLAN'][0]?.Plan;
          expect(rootPlan).toBeDefined();
          return collectPlanNodes(rootPlan as PlanNode);
        };

        const boundEnqueue = await explainJson(
          'q_enqueue_bound',
          '(uuid, uuid, timestamptz)',
          `AS SELECT pg_catalog.count(*)::integer
           FROM ludy_kernel.agent_wake_delivery d
           WHERE d.org_id = $1 AND d.grant_id = $2 AND d.type = 'meetings.minutes_published' AND d.created_at > $3`,
          `('${orgId}', '${grantId}', '2026-11-29T00:00:00Z')`,
        );
        const boundIdx = boundEnqueue.find((n) => n['Index Name'] === 'agent_wake_delivery_grant_idx');
        expect(boundIdx).toBeDefined();
        expect(boundIdx?.['Index Cond']).toContain('created_at');
        for (const n of boundEnqueue) expect(n.Filter ?? '').not.toContain('created_at');

        const volatileEnqueue = await explainJson(
          'q_enqueue_volatile',
          '(uuid, uuid)',
          `AS SELECT pg_catalog.count(*)::integer
           FROM ludy_kernel.agent_wake_delivery d
           WHERE d.org_id = $1 AND d.grant_id = $2 AND d.type = 'meetings.minutes_published' AND d.created_at > pg_catalog.clock_timestamp() - interval '1 hour'`,
          `('${orgId}', '${grantId}')`,
        );
        const volatileIdx = volatileEnqueue.find((n) => n['Index Name'] === 'agent_wake_delivery_grant_idx');
        expect(volatileIdx).toBeDefined();
        expect(volatileIdx?.['Index Cond'] ?? '').not.toContain('created_at');

        const boundTest = await explainJson(
          'q_test_bound',
          '(uuid, uuid, timestamptz)',
          `AS SELECT 1
           FROM ludy_kernel.agent_wake_delivery d
           WHERE d.org_id = $1 AND d.grant_id = $2 AND d.type = 'ping' AND d.created_at > $3`,
          `('${orgId}', '${grantId}', '2026-11-29T00:00:00Z')`,
        );
        const testIdx = boundTest.find((n) => n['Index Name'] === 'agent_wake_delivery_grant_idx');
        expect(testIdx).toBeDefined();
        expect(testIdx?.['Index Cond']).toContain('created_at');
        for (const n of boundTest) expect(n.Filter ?? '').not.toContain('created_at');

        const boundRecord = await explainJson(
          'q_record_bound',
          '(uuid, uuid, timestamptz)',
          `AS DELETE FROM ludy_kernel.agent_wake_delivery d
           WHERE d.org_id = $1 AND d.grant_id = $2 AND d.status <> 'queued' AND d.created_at < $3`,
          `('${orgId}', '${grantId}', '2026-10-30T00:00:00Z')`,
        );
        const recordIdx = boundRecord.find((n) => n['Index Name'] === 'agent_wake_delivery_grant_idx');
        expect(recordIdx).toBeDefined();
        expect(recordIdx?.['Index Cond']).toContain('created_at');
        for (const n of boundRecord) expect(n.Filter ?? '').not.toContain('created_at');
      } finally {
        await c.query('ROLLBACK');
      }
    });
  });

  it('enforces the hourly minutes cap (3 per meeting, 60 per grant) with bound v_since', async () => {
    const grantId = await wakeUp();
    const meetingA = randomUUID();
    const meetingB = randomUUID();

    // Seed 2 recent wakes (5 min ago) and 1 stale wake (65 min ago) for meetingA: only the 2 recent ones count.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_wake_delivery (org_id, id, grant_id, type, body, created_at)
         SELECT $1::uuid, x.id, $2::uuid, $3::text,
                pg_catalog.jsonb_build_object(
                  'id', x.id::text, 'type', $3::text, 'created_at', '2026-11-18T03:00:00.000Z',
                  'org', $1::text, 'grant', $2::text,
                  'data', pg_catalog.jsonb_build_object('meeting_id', $4::text, 'published_at', '2026-11-18T02:59:58.123Z')),
                x.at
         FROM (VALUES
           (pg_catalog.gen_random_uuid(), pg_catalog.now() - interval '5 minutes'),
           (pg_catalog.gen_random_uuid(), pg_catalog.now() - interval '4 minutes'),
           (pg_catalog.gen_random_uuid(), pg_catalog.now() - interval '65 minutes')
         ) AS x(id, at)`,
        [orgId, grantId, MINUTES_TYPE, meetingA],
      ),
    );

    const thirdId = randomUUID();
    const third = await worker.execute<{ stored: boolean }>(
      'kernel.mcp.wake.enqueue',
      { id: thirdId, grantId, type: MINUTES_TYPE, body: minutesBody(thirdId, grantId, meetingA) },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(third.stored).toBe(true);

    const fourthId = randomUUID();
    const fourth = await worker.execute<{ stored: boolean }>(
      'kernel.mcp.wake.enqueue',
      { id: fourthId, grantId, type: MINUTES_TYPE, body: minutesBody(fourthId, grantId, meetingA) },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(fourth.stored).toBe(false);

    // Fill the remaining 57 slots within the hour (total 60 in the last hour) on other meetings.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_wake_delivery (org_id, id, grant_id, type, body, created_at)
         SELECT $1::uuid, g.id, $2::uuid, $3::text,
                pg_catalog.jsonb_build_object(
                  'id', g.id::text, 'type', $3::text, 'created_at', '2026-11-18T03:00:00.000Z',
                  'org', $1::text, 'grant', $2::text,
                  'data', pg_catalog.jsonb_build_object('meeting_id', pg_catalog.gen_random_uuid()::text, 'published_at', '2026-11-18T02:59:58.123Z')),
                pg_catalog.now() - interval '10 minutes'
         FROM (SELECT pg_catalog.gen_random_uuid() AS id FROM pg_catalog.generate_series(1, 57)) AS g`,
        [orgId, grantId, MINUTES_TYPE],
      ),
    );

    const cappedAllId = randomUUID();
    const cappedAll = await worker.execute<{ stored: boolean }>(
      'kernel.mcp.wake.enqueue',
      { id: cappedAllId, grantId, type: MINUTES_TYPE, body: minutesBody(cappedAllId, grantId, meetingB) },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(cappedAll.stored).toBe(false);
    expect(await deliveries(grantId)).toHaveLength(61);
  });

  it('enforces ping limits in mcp_wake_test and 30-day retention pruning in mcp_wake_record with bound timestamps', async () => {
    const grantId = await wakeUp();
    // 9 pings within the last hour (older than 1 min) and 1 ping older than 1 hour.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_wake_delivery (org_id, id, grant_id, type, body, created_at)
         SELECT $1::uuid, g.id, $2::uuid, 'ping',
                pg_catalog.jsonb_build_object('id', g.id::text, 'type', 'ping', 'created_at', '2026-11-18T03:00:00.000Z', 'org', $1::text, 'grant', $2::text, 'data', '{}'::jsonb),
                CASE WHEN g.n <= 9 THEN pg_catalog.now() - interval '10 minutes' ELSE pg_catalog.now() - interval '65 minutes' END
         FROM (SELECT pg_catalog.gen_random_uuid() AS id, s.n FROM pg_catalog.generate_series(1, 10) AS s(n)) AS g`,
        [orgId, grantId],
      ),
    );

    // 10th ping in the last hour succeeds.
    const ping = await runtime.execute<{ eventId: string; queued: true }>('kernel.mcp.wake.test', { grantId }, { actor: owner(), orgId });
    expect(ping.queued).toBe(true);

    // Backdate that ping past 1 minute so only the 10/hr cap applies.
    await admin((c) => c.query(`UPDATE ludy_kernel.agent_wake_delivery SET created_at = now() - interval '2 minutes' WHERE id = $1`, [ping.eventId]));
    await expect(runtime.execute('kernel.mcp.wake.test', { grantId }, { actor: owner(), orgId })).rejects.toMatchObject({
      code: 'MCP_WAKE_TOO_SOON',
      status: 429,
    });

    // Test 30-day pruning in mcp_wake_record: old settled is deleted, recent settled and old queued stay.
    const recordGrant = await wakeUp();
    const oldSettledId = randomUUID();
    const recentSettledId = randomUUID();
    const oldQueuedId = randomUUID();
    const settleNowId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_wake_delivery (org_id, id, grant_id, type, body, status, created_at)
         VALUES
           ($1::uuid, $3::uuid, $2::uuid, 'ping', pg_catalog.jsonb_build_object('id', $3::text, 'type', 'ping', 'created_at', '2026-10-01T00:00:00.000Z', 'org', $1::text, 'grant', $2::text, 'data', '{}'::jsonb), 'sent', now() - interval '31 days'),
           ($1::uuid, $4::uuid, $2::uuid, 'ping', pg_catalog.jsonb_build_object('id', $4::text, 'type', 'ping', 'created_at', '2026-11-01T00:00:00.000Z', 'org', $1::text, 'grant', $2::text, 'data', '{}'::jsonb), 'sent', now() - interval '29 days'),
           ($1::uuid, $5::uuid, $2::uuid, 'ping', pg_catalog.jsonb_build_object('id', $5::text, 'type', 'ping', 'created_at', '2026-10-01T00:00:00.000Z', 'org', $1::text, 'grant', $2::text, 'data', '{}'::jsonb), 'queued', now() - interval '31 days'),
           ($1::uuid, $6::uuid, $2::uuid, 'ping', pg_catalog.jsonb_build_object('id', $6::text, 'type', 'ping', 'created_at', '2026-11-29T00:00:00.000Z', 'org', $1::text, 'grant', $2::text, 'data', '{}'::jsonb), 'queued', now())`,
        [orgId, recordGrant, oldSettledId, recentSettledId, oldQueuedId, settleNowId],
      ),
    );
    const recorded = await worker.execute<{ recorded: boolean }>(
      'kernel.mcp.wake.record',
      { id: settleNowId, outcome: 'sent', code: 200 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(recorded.recorded).toBe(true);
    const remainingIds = (await deliveries(recordGrant)).map((r) => r.id);
    expect(remainingIds).not.toContain(oldSettledId);
    expect(remainingIds).toContain(recentSettledId);
    expect(remainingIds).toContain(oldQueuedId);
    expect(remainingIds).toContain(settleNowId);
  });

  it('refuses disabled grants and concurrent mcp_wake_clear or disable under FOR UPDATE without storing deliveries', async () => {
    // 1. Pre-disabled wake-up raises MCP_WAKE_GRANT_NOT_FOUND on enqueue and test.
    const disabledGrant = await wakeUp(false);
    const disabledEvent = randomUUID();
    await expect(
      worker.execute(
        'kernel.mcp.wake.enqueue',
        { id: disabledEvent, grantId: disabledGrant, type: MINUTES_TYPE, body: minutesBody(disabledEvent, disabledGrant, randomUUID()) },
        { actor: SYSTEM_ACTOR, orgId },
      ),
    ).rejects.toMatchObject({ code: 'MCP_WAKE_GRANT_NOT_FOUND', status: 404 });
    await expect(runtime.execute('kernel.mcp.wake.test', { grantId: disabledGrant }, { actor: owner(), orgId })).rejects.toMatchObject({
      code: 'MCP_WAKE_GRANT_NOT_FOUND',
      status: 404,
    });
    expect(await deliveries(disabledGrant)).toHaveLength(0);

    // 2. Concurrent mcp_wake_clear (DELETE on agent_grant_wake) while mcp_wake_enqueue waits on FOR UPDATE.
    const clearedGrant = await wakeUp(true);
    const clearedEvent = randomUUID();
    await runWhileWakeLocked(
      clearedGrant,
      'DELETE FROM ludy_kernel.agent_grant_wake WHERE org_id = $1 AND grant_id = $2',
      raceWorkerPool,
      () =>
        raceWorker.execute(
          'kernel.mcp.wake.enqueue',
          { id: clearedEvent, grantId: clearedGrant, type: MINUTES_TYPE, body: minutesBody(clearedEvent, clearedGrant, randomUUID()) },
          { actor: SYSTEM_ACTOR, orgId },
        ),
    );
    expect(await deliveries(clearedGrant)).toHaveLength(0);

    // 3. Concurrent disable (enabled = false) while mcp_wake_enqueue waits on FOR UPDATE.
    const toggledGrant = await wakeUp(true);
    const toggledEvent = randomUUID();
    await runWhileWakeLocked(
      toggledGrant,
      'UPDATE ludy_kernel.agent_grant_wake SET enabled = false WHERE org_id = $1 AND grant_id = $2',
      raceWorkerPool,
      () =>
        raceWorker.execute(
          'kernel.mcp.wake.enqueue',
          { id: toggledEvent, grantId: toggledGrant, type: MINUTES_TYPE, body: minutesBody(toggledEvent, toggledGrant, randomUUID()) },
          { actor: SYSTEM_ACTOR, orgId },
        ),
    );
    expect(await deliveries(toggledGrant)).toHaveLength(0);

    // 4. Concurrent disable while mcp_wake_test waits on FOR UPDATE.
    const testRaceGrant = await wakeUp(true);
    await runWhileWakeLocked(
      testRaceGrant,
      'UPDATE ludy_kernel.agent_grant_wake SET enabled = false WHERE org_id = $1 AND grant_id = $2',
      raceAppPool,
      () => raceApp.execute('kernel.mcp.wake.test', { grantId: testRaceGrant }, { actor: owner(), orgId }),
    );
    expect(await deliveries(testRaceGrant)).toHaveLength(0);
  });
});
