// SPDX-License-Identifier: AGPL-3.0-only
// Open-core AiMeter commercial cap, Top-up balance ceiling, lock-serialized overage recording,
// and signed batch overage reporting on PostgreSQL 17 (Slice 1B, Refs #12738,
// docs/plan/ludy-cloud-billing-entitlements.md Section 4.2).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { createHmac, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, metered, withAiScope } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  DEPLOYMENT_DEFAULT_SETTER,
  buildKernelCommands,
  createOrg,
  kernelQueries,
  upsertIdentity,
  type BillingSnapshotForAi,
} from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { memberMeter, systemMeter } from '../src/ai-meter.ts';
import {
  BILLING_HEADER_KEY_ID,
  BILLING_HEADER_SIGNATURE,
  BILLING_HEADER_TIMESTAMP,
  currentVietnamMonth,
  sha256Hex,
} from '../src/billing-http.ts';
import {
  buildBillingOverageCanonical,
  sweepBillingOverageReports,
  type BillingOverageBatchPayload,
} from '../src/billing-overage-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const TEST_PRICE = { inputPerMTok: '1000000', outputPerMTok: '1000000' };
const NO_PROJECTION = { inputTokens: 0, outputTokens: 0 };

suite('open-core AiMeter commercial ceiling and overage reporting on PostgreSQL (#12738 Slice 1B)', () => {
  const dbName = `ludy_test_ai_commercial_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  const snapshots = new Map<string, BillingSnapshotForAi>();
  const system = { type: 'system' as const, component: 'test' };
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const billingSnapshot = async (orgId: string): Promise<BillingSnapshotForAi> =>
    snapshots.get(orgId) ?? { kind: 'self_host' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function createTestOrg(): Promise<{ orgId: string; owner: string }> {
    const owner = await upsertIdentity(db, {
      issuer: 'test-commercial',
      subject: randomUUID(),
      email: `owner-${randomUUID().slice(0, 8)}@billing.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    return { orgId, owner };
  }

  function makeCommercialSnapshot(params: {
    monthlyCap: string;
    topUpBalance: string;
    topUpDeductedThisPeriod: string;
    currency?: 'VND' | 'USD';
    kind?: 'fresh' | 'stale';
    billingPeriod?: string;
    fetchedAt?: number;
  }): BillingSnapshotForAi {
    return {
      kind: params.kind ?? 'fresh',
      ...(params.fetchedAt !== undefined ? { fetchedAt: params.fetchedAt } : {}),
      snapshot: {
        aiBudget: {
          currency: params.currency ?? 'VND',
          billingPeriod: params.billingPeriod ?? currentVietnamMonth(),
          monthlyCap: params.monthlyCap,
          topUpBalance: params.topUpBalance,
          topUpDeductedThisPeriod: params.topUpDeductedThisPeriod,
          topUpExpiresAt: '2027-12-31T23:59:59Z',
        },
      },
    };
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

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(appPool);

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 6 });
    workerDb = createDb(workerPool);

    const registry = {
      commands: buildKernelCommands({ billingSnapshot }),
      queries: kernelQueries({ inboundDomain: 'in.test', billingSnapshot }),
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('(a) enforces multi-report Top-up settlement without double-counting topUpDeductedThisPeriod', async () => {
    const o = await createTestOrg();
    // monthlyCap = 80,000; topUpBalance = 150,000; topUpDeductedThisPeriod = 0 -> ceiling = 230,000.
    snapshots.set(
      o.orgId,
      makeCommercialSnapshot({
        monthlyCap: '80000.000000',
        topUpBalance: '150000.000000',
        topUpDeductedThisPeriod: '0.000000',
      }),
    );

    const meter = systemMeter(worker, { price: TEST_PRICE, billingSnapshot });
    // Call 1: 80,000 -> reaches monthlyCap exactly, 0 overage.
    await withAiScope({ orgId: o.orgId, meter }, () =>
      metered('social.draft', async () => ({ usage: { inputTokens: 80_000, outputTokens: 0 } }), undefined, NO_PROJECTION),
    );
    // Call 2: 75,000 -> pushes total to 155,000, creating 75,000 overage.
    await withAiScope({ orgId: o.orgId, meter }, () =>
      metered('social.draft', async () => ({ usage: { inputTokens: 75_000, outputTokens: 0 } }), undefined, NO_PROJECTION),
    );

    const firstEvents = await admin((c) =>
      c.query<{ id: string; amount: string; reported_at: Date | null }>(
        'SELECT id, amount::text, reported_at FROM ludy_kernel.ai_overage_event WHERE org_id = $1 ORDER BY created_at, id',
        [o.orgId],
      ),
    );
    expect(firstEvents.rows).toHaveLength(1);
    expect(firstEvents.rows[0]?.amount).toBe('75000.000000');
    expect(firstEvents.rows[0]?.reported_at).toBeNull();

    // Report first batch via background overage worker and verify HMAC signature + Idempotency-Key.
    const posted: Array<{ headers: Headers; body: string }> = [];
    const secret = 'test-billing-overage-secret-32-bytes';
    const sweep1 = await sweepBillingOverageReports({
      workerDb,
      runtime: worker,
      config: { url: 'https://billing.example.test/v1/usage/ai-overage', keyId: 'kid-1', secret },
      fetch: async (_url, init) => {
        posted.push({ headers: new Headers(init?.headers), body: String(init?.body ?? '') });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    expect(sweep1).toEqual({ orgsProcessed: 1, eventsReported: 1, batchesFailed: 0 });
    expect(posted).toHaveLength(1);
    const req1 = posted[0]!;
    expect(req1.headers.get(BILLING_HEADER_KEY_ID)).toBe('kid-1');
    expect(req1.headers.get('idempotency-key')).toMatch(/^ai-overage-v1:/);
    const ts1 = req1.headers.get(BILLING_HEADER_TIMESTAMP)!;
    const expectedSig1 = `v1=${createHmac('sha256', secret)
      .update(buildBillingOverageCanonical('/v1/usage/ai-overage', o.orgId, ts1, sha256Hex(req1.body)))
      .digest('hex')}`;
    expect(req1.headers.get(BILLING_HEADER_SIGNATURE)).toBe(expectedSig1);
    const parsed1 = JSON.parse(req1.body) as BillingOverageBatchPayload;
    expect(parsed1.events).toHaveLength(1);
    expect(parsed1.events[0]?.amount).toBe('75000.000000');

    // Simulate Cloud settling the 75,000 overage: topUpBalance drops to 75,000, topUpDeductedThisPeriod rises to 75,000.
    // Ceiling stays 80,000 + 75,000 + 75,000 = 230,000; remaining spendable = 75,000.
    snapshots.set(
      o.orgId,
      makeCommercialSnapshot({
        monthlyCap: '80000.000000',
        topUpBalance: '75000.000000',
        topUpDeductedThisPeriod: '75000.000000',
      }),
    );

    // Projecting 75,000 reaches 230,000 (>=) and must be refused.
    const refusedAtCeiling = await worker.execute<{ allowed: boolean; scope?: string }>(
      'kernel.ai.budget.reserve',
      { module: 'social', agentId: null, feature: 'social.draft', projectedCost: '75000.000000' },
      { actor: system, orgId: o.orgId },
    );
    expect(refusedAtCeiling).toMatchObject({ allowed: false, scope: 'org' });

    // Projecting 50,000 (155,000 + 50,000 = 205,000 < 230,000) is admitted and produces a second overage of 50,000.
    await withAiScope({ orgId: o.orgId, meter }, () =>
      metered(
        'social.draft',
        async () => ({ usage: { inputTokens: 50_000, outputTokens: 0 } }),
        undefined,
        { inputTokens: 50_000, outputTokens: 0 },
      ),
    );

    const secondEvents = await admin((c) =>
      c.query<{ amount: string; reported_at: Date | null }>(
        'SELECT amount::text, reported_at FROM ludy_kernel.ai_overage_event WHERE org_id = $1 ORDER BY created_at, id',
        [o.orgId],
      ),
    );
    expect(secondEvents.rows).toHaveLength(2);
    expect(secondEvents.rows[0]?.reported_at).not.toBeNull();
    expect(secondEvents.rows[1]?.amount).toBe('50000.000000');
    expect(secondEvents.rows[1]?.reported_at).toBeNull();

    // Report second batch and settle it: topUpBalance = 25,000, topUpDeductedThisPeriod = 125,000 -> ceiling still 230,000.
    const sweep2 = await sweepBillingOverageReports({
      workerDb,
      runtime: worker,
      config: { url: 'https://billing.example.test/v1/usage/ai-overage', keyId: 'kid-1', secret },
      fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });
    expect(sweep2).toEqual({ orgsProcessed: 1, eventsReported: 1, batchesFailed: 0 });

    snapshots.set(
      o.orgId,
      makeCommercialSnapshot({
        monthlyCap: '80000.000000',
        topUpBalance: '25000.000000',
        topUpDeductedThisPeriod: '125000.000000',
      }),
    );

    const okRemaining = await worker.execute<{ allowed: boolean; reservationId?: string }>(
      'kernel.ai.budget.reserve',
      { module: 'social', agentId: null, feature: 'social.draft', projectedCost: '24000.000000' },
      { actor: system, orgId: o.orgId },
    );
    expect(okRemaining.allowed).toBe(true);
    if (okRemaining.reservationId) {
      await worker.execute('kernel.ai.budget.release', { reservationId: okRemaining.reservationId }, { actor: system, orgId: o.orgId });
    }

    const refusedRemaining = await worker.execute<{ allowed: boolean; scope?: string }>(
      'kernel.ai.budget.reserve',
      { module: 'social', agentId: null, feature: 'social.draft', projectedCost: '25000.000000' },
      { actor: system, orgId: o.orgId },
    );
    expect(refusedRemaining).toMatchObject({ allowed: false, scope: 'org' });
  });

  it('(b) serializes concurrent record calls straddling monthlyCap with exact incremental overage', async () => {
    const o = await createTestOrg();
    snapshots.set(
      o.orgId,
      makeCommercialSnapshot({
        monthlyCap: '100.000000',
        topUpBalance: '500.000000',
        topUpDeductedThisPeriod: '0.000000',
      }),
    );

    // Baseline spend of 80 (below monthlyCap = 100 -> 0 overage).
    await worker.execute(
      'kernel.ai.usage.record',
      { feature: 'social.draft', module: 'social', agentId: null, inputTokens: 80, outputTokens: 0, cost: '80.000000' },
      { actor: system, orgId: o.orgId },
    );

    // Fire two concurrent record calls of 30 each straddling monthlyCap = 100.
    // Total spend = 140 -> exact cumulative overage must be 40 (one row 10, one row 30).
    await Promise.all([
      worker.execute(
        'kernel.ai.usage.record',
        { feature: 'social.draft', module: 'social', agentId: null, inputTokens: 30, outputTokens: 0, cost: '30.000000' },
        { actor: system, orgId: o.orgId },
      ),
      rt.execute(
        'kernel.ai.usage.record_member',
        { feature: 'social.draft', module: 'social', agentId: null, inputTokens: 30, outputTokens: 0, cost: '30.000000' },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ]);

    const overages = await admin((c) =>
      c.query<{ amount: string }>(
        'SELECT amount::text FROM ludy_kernel.ai_overage_event WHERE org_id = $1 ORDER BY amount::numeric ASC',
        [o.orgId],
      ),
    );
    expect(overages.rows.map((r) => r.amount)).toEqual(['10.000000', '30.000000']);
    // Mark test (b)'s overage events reported so later sweep tests only see their own orgs.
    await admin((c) => c.query('UPDATE ludy_kernel.ai_overage_event SET reported_at = pg_catalog.now() WHERE org_id = $1', [o.orgId]));
  });

  it('(c) ignores DEPLOYMENT_DEFAULT_SETTER under commercial snapshot while still enforcing owner hard-stop policy', async () => {
    const o = await createTestOrg();
    // Seed a low DEPLOYMENT_DEFAULT_SETTER org budget_policy (10.000000).
    await worker.execute('kernel.ai.budget.ensure_default', { monthlyLimit: '10.000000' }, { actor: system, orgId: o.orgId });

    // Switch to commercial snapshot with monthlyCap = 100.000000.
    snapshots.set(
      o.orgId,
      makeCommercialSnapshot({
        monthlyCap: '100.000000',
        topUpBalance: '0.000000',
        topUpDeductedThisPeriod: '0.000000',
      }),
    );

    // Spend 50 (far above the 10 deployment default, but below the 100 commercial cap).
    await worker.execute(
      'kernel.ai.usage.record',
      { feature: 'social.draft', module: 'social', agentId: null, inputTokens: 50, outputTokens: 0, cost: '50.000000' },
      { actor: system, orgId: o.orgId },
    );

    // System reserve, member reserve, and coworker preflight must all IGNORE DEPLOYMENT_DEFAULT_SETTER and admit.
    const sysRes = await worker.execute<{ allowed: boolean; reservationId?: string }>(
      'kernel.ai.budget.reserve',
      { module: 'social', agentId: null, feature: 'social.draft', projectedCost: '10.000000', defaultMonthlyBudget: '10.000000' },
      { actor: system, orgId: o.orgId },
    );
    expect(sysRes.allowed).toBe(true);
    if (sysRes.reservationId) {
      await worker.execute('kernel.ai.budget.release', { reservationId: sysRes.reservationId }, { actor: system, orgId: o.orgId });
    }

    const memRes = await rt.execute<{ allowed: boolean; reservationId?: string }>(
      'kernel.ai.budget.reserve_member',
      { module: 'social', agentId: null, feature: 'social.draft', projectedCost: '10.000000' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(memRes.allowed).toBe(true);
    if (memRes.reservationId) {
      await rt.execute('kernel.ai.budget.release_member', { reservationId: memRes.reservationId }, { actor: asUser(o.owner), orgId: o.orgId });
    }

    await expect(
      rt.query(
        'kernel.coworker.chat.preflight',
        { coworkerKey: 'gm', mode: 'create_thread', requireConfigured: false },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).resolves.toBeDefined();

    // Now owner sets their own hard-stop budget_policy at 60 (updated_by = o.owner <> DEPLOYMENT_DEFAULT_SETTER).
    await rt.execute(
      'kernel.agent.budget.set',
      { scope: 'org', target: '*', monthlyLimit: '60.000000' },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );

    // 50 spent + 10 projected >= 60 owner hard-stop -> MUST be refused even though commercial ceiling is 100.
    const refusedOwnerCap = await rt.execute<{ allowed: boolean; scope?: string }>(
      'kernel.ai.budget.reserve_member',
      { module: 'social', agentId: null, feature: 'social.draft', projectedCost: '10.000000' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(refusedOwnerCap).toMatchObject({ allowed: false, scope: 'org' });

    // Confirm policy row setter was updated away from DEPLOYMENT_DEFAULT_SETTER.
    const pol = await admin((c) =>
      c.query<{ updated_by: string }>(`SELECT updated_by::text FROM ludy_kernel.budget_policy WHERE org_id = $1 AND scope = 'org'`, [o.orgId]),
    );
    expect(pol.rows[0]?.updated_by).not.toBe(DEPLOYMENT_DEFAULT_SETTER);
  });

  it('(d) preserves 100% self_host and unavailable fail-open parity and isolates per-org overage report errors', async () => {
    const oSelf = await createTestOrg();
    const oUnavail = await createTestOrg();
    snapshots.set(oSelf.orgId, { kind: 'self_host' });
    snapshots.set(oUnavail.orgId, { kind: 'unavailable', reason: 'timeout' });

    // Under self_host, defaultMonthlyBudget seeds DEPLOYMENT_DEFAULT_SETTER and enforces it, with zero overage events.
    const selfMeter = systemMeter(worker, { price: TEST_PRICE, defaultMonthlyBudget: '20.000000', billingSnapshot });
    await withAiScope({ orgId: oSelf.orgId, meter: selfMeter }, () =>
      metered('social.draft', async () => ({ usage: { inputTokens: 20, outputTokens: 0 } }), undefined, NO_PROJECTION),
    );
    await expect(
      withAiScope({ orgId: oSelf.orgId, meter: selfMeter }, () =>
        metered('social.draft', async () => ({ usage: { inputTokens: 5, outputTokens: 0 } }), undefined, NO_PROJECTION),
      ),
    ).rejects.toBeInstanceOf(AiBudgetExhaustedError);

    // Under unavailable, commercial quotas fail open without seeding DEPLOYMENT_DEFAULT_SETTER or writing overage events,
    // while owner-configured hard-stop policies remain enforced.
    await rt.execute(
      'kernel.agent.budget.set',
      { scope: 'org', target: '*', monthlyLimit: '20.000000' },
      { actor: asMfa(oUnavail.owner), orgId: oUnavail.orgId },
    );
    const unavailMeter = systemMeter(worker, { price: TEST_PRICE, defaultMonthlyBudget: '10.000000', billingSnapshot });
    await withAiScope({ orgId: oUnavail.orgId, meter: unavailMeter }, () =>
      metered('social.draft', async () => ({ usage: { inputTokens: 20, outputTokens: 0 } }), undefined, NO_PROJECTION),
    );
    await expect(
      withAiScope({ orgId: oUnavail.orgId, meter: unavailMeter }, () =>
        metered('social.draft', async () => ({ usage: { inputTokens: 5, outputTokens: 0 } }), undefined, NO_PROJECTION),
      ),
    ).rejects.toBeInstanceOf(AiBudgetExhaustedError);

    for (const o of [oSelf, oUnavail]) {
      const overageCount = await admin((c) =>
        c.query<{ n: number }>('SELECT count(*)::int AS n FROM ludy_kernel.ai_overage_event WHERE org_id = $1', [o.orgId]),
      );
      expect(overageCount.rows[0]?.n).toBe(0);
    }

    // Per-org error isolation in sweepBillingOverageReports + secret-free logs.
    const oFail = await createTestOrg();
    const oPass = await createTestOrg();
    snapshots.set(oFail.orgId, makeCommercialSnapshot({ monthlyCap: '10.000000', topUpBalance: '100.000000', topUpDeductedThisPeriod: '0.000000' }));
    snapshots.set(oPass.orgId, makeCommercialSnapshot({ monthlyCap: '10.000000', topUpBalance: '100.000000', topUpDeductedThisPeriod: '0.000000' }));

    for (const o of [oFail, oPass]) {
      const meter = memberMeter(rt, asUser(o.owner), { price: TEST_PRICE, billingSnapshot });
      await withAiScope({ orgId: o.orgId, meter }, () =>
        metered('social.draft', async () => ({ usage: { inputTokens: 25, outputTokens: 0 } }), undefined, NO_PROJECTION),
      );
    }

    const secret = 'super-secret-do-not-log-value';
    const warnings: string[] = [];
    const sweep = await sweepBillingOverageReports({
      workerDb,
      runtime: worker,
      config: { url: 'https://billing.example.test/v1/usage/ai-overage', keyId: 'kid-1', secret },
      warn: (msg) => warnings.push(msg),
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as BillingOverageBatchPayload;
        if (body.orgId === oFail.orgId) return new Response('unavailable', { status: 503 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    expect(sweep).toEqual({ orgsProcessed: 2, eventsReported: 1, batchesFailed: 1 });
    expect(warnings.some((w) => w.includes('http_503'))).toBe(true);
    expect(warnings.every((w) => !w.includes(secret) && !w.includes('https://billing.example.test'))).toBe(true);

    const failRow = await admin((c) =>
      c.query<{ attempts: number; last_error: string | null; reported_at: Date | null }>(
        'SELECT attempts, last_error, reported_at FROM ludy_kernel.ai_overage_event WHERE org_id = $1',
        [oFail.orgId],
      ),
    );
    expect(failRow.rows[0]).toMatchObject({ attempts: 1, last_error: 'http_503', reported_at: null });

    const passRow = await admin((c) =>
      c.query<{ reported_at: Date | null }>('SELECT reported_at FROM ludy_kernel.ai_overage_event WHERE org_id = $1', [oPass.orgId]),
    );
    expect(passRow.rows[0]?.reported_at).not.toBeNull();
  });

  it('(e) does not double-charge overage when monthlyCap increases mid-month', async () => {
    const o = await createTestOrg();
    // Initial plan: monthlyCap = 100, topUpBalance = 500, topUpDeductedThisPeriod = 0.
    snapshots.set(
      o.orgId,
      makeCommercialSnapshot({
        monthlyCap: '100.000000',
        topUpBalance: '500.000000',
        topUpDeductedThisPeriod: '0.000000',
      }),
    );

    // Spend 150 -> records 50 overage.
    await worker.execute(
      'kernel.ai.usage.record',
      { feature: 'social.draft', module: 'social', agentId: null, inputTokens: 150, outputTokens: 0, cost: '150.000000' },
      { actor: system, orgId: o.orgId },
    );

    // Org upgrades mid-month to monthlyCap = 200 (with 50 already settled from Top-up).
    snapshots.set(
      o.orgId,
      makeCommercialSnapshot({
        monthlyCap: '200.000000',
        topUpBalance: '450.000000',
        topUpDeductedThisPeriod: '50.000000',
      }),
    );

    // Spend 100 more (total spent = 250; cumulative overage above 200 is 50, which was ALREADY recorded -> 0 new overage).
    await worker.execute(
      'kernel.ai.usage.record',
      { feature: 'social.draft', module: 'social', agentId: null, inputTokens: 100, outputTokens: 0, cost: '100.000000' },
      { actor: system, orgId: o.orgId },
    );

    // Spend 30 more (total spent = 280; cumulative overage above 200 is 80 -> 30 new overage).
    await worker.execute(
      'kernel.ai.usage.record',
      { feature: 'social.draft', module: 'social', agentId: null, inputTokens: 30, outputTokens: 0, cost: '30.000000' },
      { actor: system, orgId: o.orgId },
    );

    const rows = await admin((c) =>
      c.query<{ amount: string }>(
        'SELECT amount::text FROM ludy_kernel.ai_overage_event WHERE org_id = $1 ORDER BY created_at, id',
        [o.orgId],
      ),
    );
    expect(rows.rows.map((r) => r.amount)).toEqual(['50.000000', '30.000000']);
  });

  it('(f) re-arms DEPLOYMENT_DEFAULT_SETTER when snapshot transitions commercial -> unavailable and subtracts unreported prior-month overage on rollover', async () => {
    const o = await createTestOrg();
    // Seed a 10.000000 deployment default row.
    await worker.execute('kernel.ai.budget.ensure_default', { monthlyLimit: '10.000000' }, { actor: system, orgId: o.orgId });

    // Under commercial snapshot (monthlyCap = 100), spend 50 -> reserve disarms the legacy default row and admits.
    snapshots.set(
      o.orgId,
      makeCommercialSnapshot({ monthlyCap: '100.000000', topUpBalance: '50.000000', topUpDeductedThisPeriod: '0.000000' }),
    );
    await worker.execute(
      'kernel.ai.usage.record',
      { feature: 'social.draft', module: 'social', agentId: null, inputTokens: 50, outputTokens: 0, cost: '50.000000' },
      { actor: system, orgId: o.orgId },
    );
    const commRes = await worker.execute<{ allowed: boolean; reservationId?: string }>(
      'kernel.ai.budget.reserve',
      { module: 'social', agentId: null, feature: 'social.draft', projectedCost: '5.000000' },
      { actor: system, orgId: o.orgId },
    );
    expect(commRes.allowed).toBe(true);
    if (commRes.reservationId) {
      await worker.execute('kernel.ai.budget.release', { reservationId: commRes.reservationId }, { actor: system, orgId: o.orgId });
    }

    // Transition to transient unavailable -> enforces DEPLOYMENT_DEFAULT_SETTER (10.000000) without flipping hard_stop back on
    // in the database (so restarted API processes enforce fail-open parity while workers holding stale snapshots stay unblocked).
    snapshots.set(o.orgId, { kind: 'unavailable', reason: 'outage' });
    const unavailRes = await worker.execute<{ allowed: boolean; scope?: string }>(
      'kernel.ai.budget.reserve',
      { module: 'social', agentId: null, feature: 'social.draft', projectedCost: '5.000000' },
      { actor: system, orgId: o.orgId },
    );
    expect(unavailRes).toMatchObject({ allowed: false, scope: 'org' });

    // Confirm hard_stop stayed false in DB during unavailable (no cross-process flapping).
    const polDuringOutage = await admin((c) =>
      c.query<{ hard_stop: boolean }>(`SELECT hard_stop FROM ludy_kernel.budget_policy WHERE org_id = $1 AND scope = 'org'`, [o.orgId]),
    );
    expect(polDuringOutage.rows[0]?.hard_stop).toBe(false);

    // Explicit transition back to self_host -> re-arms hard_stop = true and refuses (50 >= 10).
    snapshots.set(o.orgId, { kind: 'self_host' });
    const selfHostRes = await worker.execute<{ allowed: boolean; scope?: string }>(
      'kernel.ai.budget.reserve',
      { module: 'social', agentId: null, feature: 'social.draft', projectedCost: '5.000000' },
      { actor: system, orgId: o.orgId },
    );
    expect(selfHostRes).toMatchObject({ allowed: false, scope: 'org' });

    // Rollover protection: seed a prior-period overage of 50 -> available Top-up (50 - 50 = 0),
    // so effectiveCommercialCeiling = 100 + 0 = 100 (100 projected >= 100 -> refused both before and
    // right after reporting while a cached snapshot fetched before reporting is still in use).
    const oRoll = await createTestOrg();
    const preReportFetchedAt = Date.now() - 5_000;
    snapshots.set(
      oRoll.orgId,
      makeCommercialSnapshot({
        monthlyCap: '100.000000',
        topUpBalance: '50.000000',
        topUpDeductedThisPeriod: '0.000000',
        fetchedAt: preReportFetchedAt,
      }),
    );
    await admin(async (c) => {
      const usageId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.org_usage (org_id, id, metric, amount, feature, module, input_tokens, output_tokens, created_at)
         VALUES ($1, $2, 'ai_cost', '50.000000', 'social.draft', 'social', 50, 0, '2025-01-15T00:00:00Z')`,
        [oRoll.orgId, usageId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_overage_event (org_id, usage_id, billing_period, currency, amount, monthly_cap, feature, module)
         VALUES ($1, $2, '2025-01', 'VND', '50.000000', '100.000000', 'social.draft', 'social')`,
        [oRoll.orgId, usageId],
      );
    });
    const rollRefused = await worker.execute<{ allowed: boolean; scope?: string }>(
      'kernel.ai.budget.reserve',
      { module: 'social', agentId: null, feature: 'social.draft', projectedCost: '100.000000' },
      { actor: system, orgId: oRoll.orgId },
    );
    expect(rollRefused).toMatchObject({ allowed: false, scope: 'org' });

    // Even after the prior-period overage is reported, a process holding the pre-report snapshot must still refuse.
    await sweepBillingOverageReports({
      workerDb,
      runtime: worker,
      config: { url: 'https://billing.example.test/v1/usage/ai-overage', keyId: 'kid-1', secret: 'test-rollover-secret' },
      fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });
    const rollStillRefused = await worker.execute<{ allowed: boolean; scope?: string }>(
      'kernel.ai.budget.reserve',
      { module: 'social', agentId: null, feature: 'social.draft', projectedCost: '100.000000' },
      { actor: system, orgId: oRoll.orgId },
    );
    expect(rollStillRefused).toMatchObject({ allowed: false, scope: 'org' });
  });
});
