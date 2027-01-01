// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 47-2 (#14272):
//   - Scheduled trigger finance.stock_lot.expiring_soon and starter template stock_lot_expiring_soon_review
//   - Reuses stockLotExpiring (modules/finance/src/stock-lot.ts) and addDaysIsoDate (stock-lot-fefo.ts)
//     via read-only finance.flow.stock_lot_expiring_candidates_eval system query
//   - Strictly emits compact runKey, expiredCount, expiringCount, and warnDays only (zero supplier names,
//     lot codes, item names, internal lot/item UUIDs, or monetary totals)
//   - Excludes zero-balance, inactive, far-future, and untracked lots
//   - Zero nested R0 audit_event writes from finance.flow.stock_lot_expiring_candidates_eval (#14104)
//   - Evaluates flow.conditions per bucket before burning dedup keys (#14219, #14272)
//   - Applies excludeRunKeys before limit, escalates expired -> expiring, and pins preferredBucket
//   - AI-off deterministic fallback creates R1 review task + link-only notice with ZERO stock_move mutations
//   - Strict LLM allowlist excludes legalEntityId, supplier names, lot codes, item names, and internal UUIDs
//   - Respects org stock_expiry_warn_days setting when triggerConfig is {} and triggerConfig.warnDays override
//   - Multi-entity SQL EXISTS pre-filter + keyset pagination finds active entities past #50
//   - Enforces tenant (LEGAL_ENTITY_NOT_ALLOWED), cross-entity (blocked), and system-only (FORBIDDEN) guards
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
  compactStockLotExpiringRunKey,
  financeCommands,
  financeQueries,
  type FlowStockLotExpiringCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function addDaysUtc(isoDate: string, delta: number): string {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return `${String(dt.getUTCFullYear()).padStart(4, '0')}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

suite('Ludy Flows Wave 47-2 finance.stock_lot.expiring_soon (#14272)', () => {
  const dbName = `ludy_test_flows_w47_lot_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let orgMany = '';
  let ownerA = '';
  let ownerB = '';
  let ownerMany = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';
  let todayIso = '';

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

  async function seedTrackedItemAndLot(opts: {
    orgId: string;
    ownerId: string;
    legalEntityId: string;
    code: string;
    name: string;
    lotCode: string;
    expiryDate: string;
    quantity: string;
    active?: boolean;
    note?: string;
  }): Promise<{ itemId: string; lotId: string }> {
    const item = await app.execute<{ id: string }>(
      'finance.stock_item.save',
      {
        itemId: null,
        legalEntityId: opts.legalEntityId,
        code: opts.code,
        name: opts.name,
        unit: 'hop',
        stockAccount: '156',
        trade: 'goods',
        trackLots: true,
      },
      { orgId: opts.orgId, actor: asUser(opts.ownerId), idempotencyKey: randomUUID() },
    );
    const lot = await app.execute<{ id: string }>(
      'finance.stock_lot.save',
      {
        itemId: item.id,
        lotCode: opts.lotCode,
        expiryDate: opts.expiryDate,
        note: opts.note ?? null,
        active: opts.active ?? true,
      },
      { orgId: opts.orgId, actor: asUser(opts.ownerId), idempotencyKey: randomUUID() },
    );
    if (opts.quantity !== '0') {
      await app.execute(
        'finance.stock_move.record',
        {
          itemId: item.id,
          date: addDaysUtc(todayIso, -5),
          quantity: opts.quantity,
          lotId: lot.id,
        },
        { orgId: opts.orgId, actor: asUser(opts.ownerId), idempotencyKey: randomUUID() },
      );
    }
    return { itemId: item.id, lotId: lot.id };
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
      issuer: 'flows-w47-lot-test',
      subject: randomUUID(),
      email: 'owner-a@example.com',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w47-lot-test',
      subject: randomUUID(),
      email: 'owner-b@example.com',
      name: 'Owner B',
    });
    ownerMany = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w47-lot-test',
      subject: randomUUID(),
      email: 'owner-many@example.com',
      name: 'Owner Many',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'FEFO Lot Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'FEFO Lot Flow Org B')).orgId;
    orgMany = (await createOrg(app, asUser(ownerMany), 'FEFO Many Entities Org')).orgId;

    await admin(async (c) => {
      const vnNow = await c.query<{ today: string }>(
        `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today`,
      );
      todayIso = vnNow.rows[0]!.today;

      entityA1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      entityA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhanh A2', 'branch', $3)`,
        [orgA, entityA2, ownerA],
      );
      entityB1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgB],
        )
      ).rows[0]!.id;
    });
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('installs stock_lot_expiring_soon_review, counts FEFO lots with zero PII/audit writes, enforces isolation, and falls back with AI off', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.stock_lot.expiring_soon');

    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'stock_lot_expiring_soon_review', enable: false, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );
    expect(installed.triggerEvent).toBe('finance.stock_lot.expiring_soon');
    expect(installed.triggerConfig).toEqual({});
    expect(installed.status).toBe('draft');

    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: orgA, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );

    const periodYm = todayIso.slice(0, 7);

    // 1. Expired lot with positive balance (counted in expiredCount).
    const expired1 = await seedTrackedItemAndLot({
      orgId: orgA,
      ownerId: ownerA,
      legalEntityId: entityA1,
      code: 'CLINIC-SERUM',
      name: 'Secret Clinic Serum Alpha',
      lotCode: 'SECRET-EXP-001',
      expiryDate: addDaysUtc(todayIso, -4),
      quantity: '5',
      note: 'Supplier: Secret Pharma Co',
    });
    // 2. Expiring-soon lot within default 30d window (counted in expiringCount).
    const soon1 = await seedTrackedItemAndLot({
      orgId: orgA,
      ownerId: ownerA,
      legalEntityId: entityA1,
      code: 'FNB-MILK',
      name: 'Organic Milk Secret Brand',
      lotCode: 'SECRET-SOON-002',
      expiryDate: addDaysUtc(todayIso, 10),
      quantity: '12',
      note: 'Supplier: Secret Dairy Ltd',
    });
    // 3. Second expiring-soon lot at +45 days (outside default 30d window, inside 60d override).
    await seedTrackedItemAndLot({
      orgId: orgA,
      ownerId: ownerA,
      legalEntityId: entityA1,
      code: 'COS-CREAM',
      name: 'Vitamin C Cream',
      lotCode: 'SECRET-FAR-003',
      expiryDate: addDaysUtc(todayIso, 45),
      quantity: '6',
    });
    // 4. Expired lot with zero on-hand balance (must NOT be counted).
    await seedTrackedItemAndLot({
      orgId: orgA,
      ownerId: ownerA,
      legalEntityId: entityA1,
      code: 'ZERO-LOT',
      name: 'Sold Out Item',
      lotCode: 'ZERO-EXP-004',
      expiryDate: addDaysUtc(todayIso, -10),
      quantity: '0',
    });
    // 5. Inactive expired lot with positive balance (must NOT be counted).
    await seedTrackedItemAndLot({
      orgId: orgA,
      ownerId: ownerA,
      legalEntityId: entityA1,
      code: 'INACT-LOT',
      name: 'Inactive Lot Item',
      lotCode: 'INACT-EXP-005',
      expiryDate: addDaysUtc(todayIso, -8),
      quantity: '3',
      active: false,
    });
    // 6. Untracked item without lots (must NOT affect counts).
    await app.execute(
      'finance.stock_item.save',
      {
        itemId: null,
        legalEntityId: entityA1,
        code: 'PLAIN-SKU',
        name: 'Untracked Item',
        unit: 'cai',
        stockAccount: '156',
        trade: 'goods',
      },
      { orgId: orgA, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );

    const stockMovesBefore = await admin(async (c) => {
      const res = await c.query<{ cnt: number }>(
        'SELECT pg_catalog.count(*)::int AS cnt FROM ludy_finance.stock_move WHERE org_id = $1',
        [orgA],
      );
      return res.rows[0]!.cnt;
    });

    // Non-system actor is refused.
    await expect(
      app.query(
        'finance.flow.stock_lot_expiring_candidates_eval',
        { legalEntityId: entityA1, limit: 5 },
        { orgId: orgA, actor: asUser(ownerA) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Audit count before read-only *_eval query.
    const auditBefore = await admin(async (c) => {
      const res = await c.query<{ cnt: number }>(
        `SELECT pg_catalog.count(*)::int AS cnt FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'finance.flow.stock_lot_expiring_candidates_eval'`,
        [orgA],
      );
      return res.rows[0]!.cnt;
    });

    // Default warnDays (30): 1 expired, 1 expiring.
    const rowsDefault = await worker.query<FlowStockLotExpiringCandidate[]>(
      'finance.flow.stock_lot_expiring_candidates_eval',
      { legalEntityId: entityA1, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(rowsDefault).toHaveLength(1);
    const c1 = rowsDefault[0]!;
    expect(c1).toMatchObject({
      legalEntityId: entityA1,
      hasData: true,
      status: 'active',
      asOfDate: todayIso,
      period: periodYm,
      warnDays: 30,
      bucket: 'expired',
      matchingBuckets: ['expired', 'expiring'],
      expiredCount: 1,
      expiringCount: 1,
      totalFlaggedCount: 2,
      needsReview: true,
    });
    expect(c1.runKey).toMatch(
      new RegExp(`^${entityA1.replace(/-/g, '').toLowerCase()}:expired:${periodYm}:w30:[0-9a-f]{16}$`),
    );

    // Verify strictly zero supplier names, lot codes, item names, or internal lot/item UUIDs leaked.
    const serialized = JSON.stringify(rowsDefault);
    for (const secret of [
      'Secret Pharma Co',
      'Secret Dairy Ltd',
      'SECRET-EXP-001',
      'SECRET-SOON-002',
      'SECRET-FAR-003',
      'Secret Clinic Serum Alpha',
      'Organic Milk Secret Brand',
      expired1.itemId,
      expired1.lotId,
      soon1.itemId,
      soon1.lotId,
    ]) {
      expect(serialized).not.toContain(secret);
    }

    // warnDays override (60) picks up the +45 day lot.
    const rows60 = await worker.query<FlowStockLotExpiringCandidate[]>(
      'finance.flow.stock_lot_expiring_candidates_eval',
      { legalEntityId: entityA1, warnDays: 60, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(rows60[0]?.warnDays).toBe(60);
    expect(rows60[0]?.expiredCount).toBe(1);
    expect(rows60[0]?.expiringCount).toBe(2);
    expect(rows60[0]?.totalFlaggedCount).toBe(3);

    // Org-level stock_expiry_warn_days setting respected when warnDays omitted.
    await app.execute(
      'finance.stock_setting.set',
      { expiryWarnDays: 60 },
      { orgId: orgA, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );
    const rowsOrgSetting = await worker.query<FlowStockLotExpiringCandidate[]>(
      'finance.flow.stock_lot_expiring_candidates_eval',
      { legalEntityId: entityA1, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(rowsOrgSetting[0]?.warnDays).toBe(60);
    expect(rowsOrgSetting[0]?.expiringCount).toBe(2);

    // Reset org setting back to default 30 days.
    await app.execute(
      'finance.stock_setting.set',
      { expiryWarnDays: 30 },
      { orgId: orgA, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );

    // Zero nested R0 audit_event writes from *_eval query (#14104).
    const auditAfter = await admin(async (c) => {
      const res = await c.query<{ cnt: number }>(
        `SELECT pg_catalog.count(*)::int AS cnt FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'finance.flow.stock_lot_expiring_candidates_eval'`,
        [orgA],
      );
      return res.rows[0]!.cnt;
    });
    expect(auditAfter).toBe(auditBefore);

    // excludeRunKeys escalates from expired -> expiring.
    const escalated = await worker.query<FlowStockLotExpiringCandidate[]>(
      'finance.flow.stock_lot_expiring_candidates_eval',
      {
        legalEntityId: entityA1,
        excludeRunKeys: [compactStockLotExpiringRunKey(entityA1, 'expired', periodYm)],
        limit: 10,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(escalated).toHaveLength(1);
    expect(escalated[0]?.bucket).toBe('expiring');
    expect(escalated[0]?.matchingBuckets).toEqual(['expiring']);

    // Excluding both buckets yields [].
    const bothExcluded = await worker.query<FlowStockLotExpiringCandidate[]>(
      'finance.flow.stock_lot_expiring_candidates_eval',
      {
        legalEntityId: entityA1,
        excludeRunKeys: [
          compactStockLotExpiringRunKey(entityA1, 'expired', periodYm),
          compactStockLotExpiringRunKey(entityA1, 'expiring', periodYm),
        ],
        limit: 10,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(bothExcluded).toEqual([]);

    // Stale preferredBucket must return [] rather than substituting another bucket.
    const stalePinned = await worker.query<FlowStockLotExpiringCandidate[]>(
      'finance.flow.stock_lot_expiring_candidates_eval',
      {
        legalEntityId: entityA1,
        warnDays: 5,
        preferredBucket: 'expiring',
        limit: 1,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(stalePinned).toEqual([]);

    // Cross-org query rejected with LEGAL_ENTITY_NOT_ALLOWED.
    await expect(
      worker.query<FlowStockLotExpiringCandidate[]>(
        'finance.flow.stock_lot_expiring_candidates_eval',
        { legalEntityId: entityB1, limit: 5 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    // Cross-entity dispatch against entityA1 flow is blocked.
    const crossEntityDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.stock_lot.expiring_soon',
        rawPayload: { legalEntityId: entityA2, asOfDate: todayIso },
        idempotencyKey: `sched:${flow.id}:lot:cross-entity-test`,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossEntityDispatch.status).toBe('blocked');

    // Scheduled sweep + deferAiSteps verifies strict LLM allowlist & dedup key length.
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const cand = sweep1.candidates[0]!;
    expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);
    expect(cand.rawPayload).toEqual({
      legalEntityId: entityA1,
      asOfDate: todayIso,
      bucket: 'expired',
    });

    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.stock_lot.expiring_soon',
        rawPayload: {
          ...cand.rawPayload,
          supplierName: 'SPOOFED_SUPPLIER',
          lotCode: 'SPOOFED-LOT',
          expiredCount: 999,
        },
        idempotencyKey: cand.idempotencyKey,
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
          supplierName: 'PREFLIGHT_SPOOF',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (preflight.proceed && preflight.request.kind === 'ai.summarize') {
      const reqSerialized = JSON.stringify({
        sourceText: preflight.request.sourceText,
        facts: preflight.request.facts,
      });
      for (const secret of [
        entityA1,
        'legalEntityId',
        'Secret Pharma Co',
        'Secret Dairy Ltd',
        'SECRET-EXP-001',
        'SECRET-SOON-002',
        'SPOOFED_SUPPLIER',
        'SPOOFED-LOT',
        'PREFLIGHT_SPOOF',
        '999',
        expired1.itemId,
        expired1.lotId,
        soon1.itemId,
        soon1.lotId,
      ]) {
        expect(reqSerialized).not.toContain(secret);
      }
      expect(preflight.request.facts['stockLot.expiredCount']).toBe(1);
      expect(preflight.request.facts['stockLot.expiringCount']).toBe(1);
      expect(preflight.request.facts['stockLot.warnDays']).toBe(30);
    }

    // Complete with AI unavailable (deterministic fallback) -> creates R1 review task + notice, zero stock mutations.
    const completed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.stock_lot.expiring_soon',
        rawPayload: cand.rawPayload,
        idempotencyKey: `sched:${flow.id}:lot:ai-off-fallback-${periodYm}`,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(completed.status).toBe('succeeded');
    expect(completed.runId).toBeTruthy();

    const stepRows = await admin(async (c) => {
      const res = await c.query<{
        step_id: string;
        execution_mode: string;
        tainted_output: boolean;
        output_summary: { summary?: string };
      }>(
        `SELECT step_id, execution_mode, tainted_output, output_summary
         FROM ludy_kernel.automation_flow_step_run
         WHERE org_id = $1 AND run_id = $2
         ORDER BY step_index ASC`,
        [orgA, completed.runId],
      );
      return res.rows;
    });
    expect(stepRows[0]?.execution_mode).toBe('ai_fallback');
    expect(stepRows[0]?.tainted_output).toBe(false);
    expect(stepRows[0]?.output_summary.summary).toContain('FEFO');

    // Verify task created and zero stock_move mutations.
    const tasksAfter = await admin(async (c) => {
      const res = await c.query<{ title: string }>(
        `SELECT title FROM ludy_kernel.task WHERE org_id = $1 AND title LIKE '%FEFO%'`,
        [orgA],
      );
      return res.rows;
    });
    expect(tasksAfter.length).toBeGreaterThanOrEqual(1);

    const stockMovesAfter = await admin(async (c) => {
      const res = await c.query<{ cnt: number }>(
        'SELECT pg_catalog.count(*)::int AS cnt FROM ludy_finance.stock_move WHERE org_id = $1',
        [orgA],
      );
      return res.rows[0]!.cnt;
    });
    expect(stockMovesAfter).toBe(stockMovesBefore);

    // Repeat sweep escalates from expired (dispatched above) to expiring.
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep2.candidates).toHaveLength(1);
    expect(sweep2.candidates[0]?.rawPayload.bucket).toBe('expiring');
  }, 60_000);

  it('re-alerts on new, restocked, or widened-window lots in the same month, and ignores pure removals', async () => {
    const dynOrg = (await createOrg(app, asUser(ownerA), 'FEFO Dynamic Org')).orgId;
    const dynEntity = await admin(async (c) => {
      const res = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
        [dynOrg],
      );
      return res.rows[0]!.id;
    });
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'stock_lot_expiring_soon_review', enable: false, legalEntityId: dynEntity },
      { orgId: dynOrg, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: dynOrg, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );

    const lotB = await seedTrackedItemAndLot({
      orgId: dynOrg,
      ownerId: ownerA,
      legalEntityId: dynEntity,
      code: 'DYN-B',
      name: 'Dynamic Lot B',
      lotCode: 'DYN-LOT-B',
      expiryDate: addDaysUtc(todayIso, 10),
      quantity: '5',
    });
    const lotC = await seedTrackedItemAndLot({
      orgId: dynOrg,
      ownerId: ownerA,
      legalEntityId: dynEntity,
      code: 'DYN-C',
      name: 'Dynamic Lot C',
      lotCode: 'DYN-LOT-C',
      expiryDate: addDaysUtc(todayIso, 12),
      quantity: '5',
    });
    // Existing lot at +45d: outside default 30d window, inside widened 60d window.
    await seedTrackedItemAndLot({
      orgId: dynOrg,
      ownerId: ownerA,
      legalEntityId: dynEntity,
      code: 'DYN-W45',
      name: 'Dynamic Lot W45',
      lotCode: 'DYN-LOT-W45',
      expiryDate: addDaysUtc(todayIso, 45),
      quantity: '3',
    });

    // 1. First sweep surfaces expiring lot set {B, C} at w30 and dispatches it.
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: dynOrg, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const firstKey = sweep1.candidates[0]!.idempotencyKey;
    expect(firstKey).toMatch(/:expiring:\d{4}-\d{2}:w30:[0-9a-f]{16}$/);
    const dispatch1 = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: sweep1.candidates[0]!.triggerEventId,
        triggerEventType: 'finance.stock_lot.expiring_soon',
        rawPayload: sweep1.candidates[0]!.rawPayload,
        idempotencyKey: firstKey,
      },
      { orgId: dynOrg, actor: asSystem },
    );
    expect(dispatch1.status).toBe('succeeded');

    // 2. Unchanged lot set returns [].
    const sweepUnchanged = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: dynOrg, actor: asSystem },
    );
    expect(sweepUnchanged.candidates).toEqual([]);

    // 3. Selling out lot B (pure removal leaving already-alerted lot C) must NOT re-trigger.
    await app.execute(
      'finance.stock_move.record',
      {
        itemId: lotB.itemId,
        date: todayIso,
        quantity: '-5',
        lotId: lotB.lotId,
      },
      { orgId: dynOrg, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );
    const sweepRemoved = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: dynOrg, actor: asSystem },
    );
    expect(sweepRemoved.candidates).toEqual([]);

    // 4. Restocking the sold-out lot B (same lot ID, new positive move) MUST re-trigger.
    await app.execute(
      'finance.stock_move.record',
      {
        itemId: lotB.itemId,
        date: todayIso,
        quantity: '4',
        lotId: lotB.lotId,
      },
      { orgId: dynOrg, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );
    const sweepRestocked = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: dynOrg, actor: asSystem },
    );
    expect(sweepRestocked.candidates).toHaveLength(1);
    const restockKey = sweepRestocked.candidates[0]!.idempotencyKey;
    expect(restockKey).not.toBe(firstKey);
    await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: sweepRestocked.candidates[0]!.triggerEventId,
        triggerEventType: 'finance.stock_lot.expiring_soon',
        rawPayload: sweepRestocked.candidates[0]!.rawPayload,
        idempotencyKey: restockKey,
      },
      { orgId: dynOrg, actor: asSystem },
    );

    // 5. Widening warnDays 30 -> 60 MUST surface existing lot DYN-W45 (+45d) with :w60: key.
    await app.execute<FlowView>(
      'kernel.flow.update',
      { flowId: flow.id, triggerConfig: { warnDays: 60 } },
      { orgId: dynOrg, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );
    const sweepWidened = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: dynOrg, actor: asSystem },
    );
    expect(sweepWidened.candidates).toHaveLength(1);
    expect(sweepWidened.candidates[0]!.idempotencyKey).toMatch(/:expiring:\d{4}-\d{2}:w60:[0-9a-f]{16}$/);
    await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: sweepWidened.candidates[0]!.triggerEventId,
        triggerEventType: 'finance.stock_lot.expiring_soon',
        rawPayload: sweepWidened.candidates[0]!.rawPayload,
        idempotencyKey: sweepWidened.candidates[0]!.idempotencyKey,
      },
      { orgId: dynOrg, actor: asSystem },
    );

    // 6. Receiving a new expiring lot D in the same month MUST re-trigger with a distinct key.
    await seedTrackedItemAndLot({
      orgId: dynOrg,
      ownerId: ownerA,
      legalEntityId: dynEntity,
      code: 'DYN-D',
      name: 'Dynamic Lot D',
      lotCode: 'DYN-LOT-D',
      expiryDate: addDaysUtc(todayIso, 6),
      quantity: '4',
    });
    const sweepNew = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: dynOrg, actor: asSystem },
    );
    expect(sweepNew.candidates).toHaveLength(1);
    expect(sweepNew.candidates[0]!.rawPayload.bucket).toBe('expiring');
    expect(sweepNew.candidates[0]!.idempotencyKey).not.toBe(restockKey);
    await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: sweepNew.candidates[0]!.triggerEventId,
        triggerEventType: 'finance.stock_lot.expiring_soon',
        rawPayload: sweepNew.candidates[0]!.rawPayload,
        idempotencyKey: sweepNew.candidates[0]!.idempotencyKey,
      },
      { orgId: dynOrg, actor: asSystem },
    );

    // 7. Standalone note-only edit on an already-alerted lot (same fingerprint) must NOT re-trigger.
    await app.execute(
      'finance.stock_lot.save',
      {
        lotId: lotC.lotId,
        itemId: lotC.itemId,
        lotCode: 'DYN-LOT-C',
        expiryDate: addDaysUtc(todayIso, 12),
        note: 'Updated shelf label only',
      },
      { orgId: dynOrg, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );
    const sweepNoteOnly = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: dynOrg, actor: asSystem },
    );
    expect(sweepNoteOnly.candidates).toEqual([]);
  }, 60_000);

  it('evaluates flow.conditions per bucket without burning dedup keys or masking expiring bucket', async () => {
    const condOrg = (await createOrg(app, asUser(ownerA), 'FEFO Conditions Org')).orgId;
    const condEntity = await admin(async (c) => {
      const res = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
        [condOrg],
      );
      return res.rows[0]!.id;
    });
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'stock_lot_expiring_soon_review', enable: false, legalEntityId: condEntity },
      { orgId: condOrg, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );
    const updated = await app.execute<FlowView>(
      'kernel.flow.update',
      {
        flowId: installed.id,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'stockLot.bucket', op: 'eq', value: 'expiring' }],
        },
      },
      { orgId: condOrg, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: updated.id },
      { orgId: condOrg, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );

    // Seed BOTH expired and expiring lots in condEntity.
    await seedTrackedItemAndLot({
      orgId: condOrg,
      ownerId: ownerA,
      legalEntityId: condEntity,
      code: 'COND-EXP',
      name: 'Condition Expired',
      lotCode: 'COND-LOT-EXP',
      expiryDate: addDaysUtc(todayIso, -2),
      quantity: '2',
    });
    await seedTrackedItemAndLot({
      orgId: condOrg,
      ownerId: ownerA,
      legalEntityId: condEntity,
      code: 'COND-SOON',
      name: 'Condition Expiring',
      lotCode: 'COND-LOT-SOON',
      expiryDate: addDaysUtc(todayIso, 7),
      quantity: '4',
    });

    // Condition bucket == 'expiring' must skip 'expired' without masking 'expiring'.
    const sweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: condOrg, actor: asSystem },
    );
    expect(sweep.candidates).toHaveLength(1);
    expect(sweep.candidates[0]?.rawPayload.bucket).toBe('expiring');

    // No CONDITIONS_NOT_MET run was burned for the skipped 'expired' bucket.
    const runs = await admin(async (c) => {
      const res = await c.query<{ cnt: number }>(
        'SELECT pg_catalog.count(*)::int AS cnt FROM ludy_kernel.automation_flow_run WHERE org_id = $1 AND flow_id = $2',
        [condOrg, flow.id],
      );
      return res.rows[0]!.cnt;
    });
    expect(runs).toBe(0);
  }, 60_000);

  it('pre-filters in SQL EXISTS and keyset-paginates past 50 legal entities', async () => {
    const entityIds: string[] = [];
    await admin(async (c) => {
      for (let i = 0; i < 55; i += 1) {
        const id = randomUUID();
        entityIds.push(id);
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, $3, 'branch', $4)`,
          [orgMany, id, `Branch ${String(i + 1).padStart(2, '0')}`, ownerMany],
        );
      }
    });
    const lastEntityId = entityIds[entityIds.length - 1]!;
    await seedTrackedItemAndLot({
      orgId: orgMany,
      ownerId: ownerMany,
      legalEntityId: lastEntityId,
      code: 'MANY-55',
      name: 'Late Entity Lot Item',
      lotCode: 'MANY-LOT-55',
      expiryDate: addDaysUtc(todayIso, 5),
      quantity: '9',
    });

    const found = await worker.query<FlowStockLotExpiringCandidate[]>(
      'finance.flow.stock_lot_expiring_candidates_eval',
      { limit: 10 },
      { orgId: orgMany, actor: asSystem },
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.legalEntityId).toBe(lastEntityId);
    expect(found[0]?.bucket).toBe('expiring');
    expect(found[0]?.expiringCount).toBe(1);
  }, 60_000);
});
