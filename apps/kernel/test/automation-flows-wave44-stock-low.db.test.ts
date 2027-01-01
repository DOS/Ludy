// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 44-5 (#14168):
//   - Scheduled trigger finance.stock.low and starter template stock_low_reorder_review
//   - Reuses lowStockItems (modules/finance/src/stock-low.ts) via finance.flow.low_stock_candidates and _eval
//   - Skips orgs and entities with zero stock moves
//   - Supports leadDays triggerConfig override (#14103) and falls back to org stock_lead_days setting
//   - Deduplicates by (legalEntityId, itemId, bucket, YYYY-MM) with excludeRunKeys and filterItemId applied before limit
//   - AI-off deterministic fallback creates R1 reorder review task + link-only notice with ZERO auto-PO or outbound sends
//   - Strictly excludes item names, SKU codes, supplier details, prices, and raw quantities from runKey and LLM preflight
//   - Enforces tenant & legal-entity isolation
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
  getDefaultFlowTriggerConfig,
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  compactStockLowRunKey,
  financeCommands,
  financeQueries,
  type FlowStockLowCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 44-5 finance.stock.low (#14168)', () => {
  const dbName = `ludy_test_flows_w44_sl_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let ownerB = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';
  let todayIso = '';
  let serial = 0;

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

  async function makeItem(opts: {
    orgId: string;
    legalEntityId: string;
    owner: string;
    code: string;
    name?: string;
  }): Promise<string> {
    const res = await app.execute<{ id: string }>(
      'finance.stock_item.save',
      {
        itemId: null,
        legalEntityId: opts.legalEntityId,
        code: opts.code,
        name: opts.name ?? `Hang ${opts.code}`,
        unit: 'cai',
        stockAccount: '156',
        trade: 'goods',
      },
      { orgId: opts.orgId, actor: asUser(opts.owner), idempotencyKey: randomUUID() },
    );
    return res.id;
  }

  async function seedParty(orgId: string, name: string, email: string | null = null): Promise<string> {
    return admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        'INSERT INTO ludy_kernel.party (org_id, name, email) VALUES ($1, $2, $3) RETURNING id',
        [orgId, name, email],
      );
      return rows[0]!.id;
    });
  }

  async function seedDocMove(opts: {
    orgId: string;
    legalEntityId: string;
    itemId: string;
    partyId: string;
    direction: 'purchase' | 'sale';
    daysAgo: number;
    quantity: string;
  }): Promise<void> {
    serial += 1;
    await admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      const doc = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, legal_entity_id, party_id, invoice_series, invoice_number,
             invoice_date, subtotal, vat_amount, total, direction
           ) VALUES (
             $1, $2, $3, 'AA', $4,
             (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - $5::int,
             100, 0, 100, $6
           ) RETURNING id`,
          [opts.orgId, opts.legalEntityId, opts.partyId, String(serial).padStart(6, '0'), opts.daysAgo, opts.direction],
        )
      ).rows[0]!;
      await c.query(
        `INSERT INTO ludy_finance.purchase_line (
           org_id, document_id, line_no, description, unit, quantity, amount, ${opts.direction === 'sale' ? 'credit_account' : 'debit_account'}
         ) VALUES ($1, $2, 1, 'Hang hoa', 'cai', $3, 100, $4)`,
        [opts.orgId, doc.id, opts.quantity.replace('-', ''), opts.direction === 'sale' ? '5111' : '156'],
      );
      await c.query(
        `INSERT INTO ludy_finance.stock_move (
           org_id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt
         ) VALUES (
           $1, $2, $3, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - $4::int,
           $5, 'document_line', $6, 1, 1
         )`,
        [opts.orgId, opts.legalEntityId, opts.itemId, opts.daysAgo, opts.quantity, doc.id],
      );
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
      issuer: 'flows-w44-sl-test',
      subject: randomUUID(),
      email: 'owner-a@flows-w44.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w44-sl-test',
      subject: randomUUID(),
      email: 'owner-b@flows-w44.test',
      name: 'Owner B',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Stock Low Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Stock Low Flow Org B')).orgId;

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
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('skips zero-move orgs, respects leadDays, dedupes per item/day/bucket, scrubs LLM facts, and creates zero POs', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.stock.low');

    const flow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'stock_low_reorder_review', enable: true, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );
    expect(flow.status).toBe('enabled');
    expect(flow.triggerEvent).toBe('finance.stock.low');
    expect(getDefaultFlowTriggerConfig('finance.stock.low')).toEqual({});
    expect(flow.triggerConfig).toEqual({});

    // 1. Org with zero stock moves stays quiet.
    const emptySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(emptySweep.candidates).toEqual([]);

    const emptyCandidates = await worker.query<FlowStockLowCandidate[]>(
      'finance.flow.low_stock_candidates_eval',
      { limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(emptyCandidates).toEqual([]);

    // 2. Seed items in entityA1 (58-day history -> 56-day observed window, dailyOut = 1/day each).
    const supplierA = await seedParty(orgA, 'Secret Supplier Co', 'secret-supplier@example.test');
    const customerA = await seedParty(orgA, 'Walk-in Customer');
    const outItem = await makeItem({
      orgId: orgA,
      legalEntityId: entityA1,
      owner: ownerA,
      code: 'OUT1',
      name: 'Secret Widget Out',
    });
    const critItem = await makeItem({
      orgId: orgA,
      legalEntityId: entityA1,
      owner: ownerA,
      code: 'CRIT1',
      name: 'Secret Widget Crit',
    });
    const warnItem = await makeItem({
      orgId: orgA,
      legalEntityId: entityA1,
      owner: ownerA,
      code: 'WARN1',
      name: 'Secret Widget Warn',
    });
    const safeItem = await makeItem({
      orgId: orgA,
      legalEntityId: entityA1,
      owner: ownerA,
      code: 'SAFE1',
      name: 'Safe Item',
    });

    await seedDocMove({ orgId: orgA, legalEntityId: entityA1, itemId: outItem, partyId: supplierA, direction: 'purchase', daysAgo: 58, quantity: '56' });
    await seedDocMove({ orgId: orgA, legalEntityId: entityA1, itemId: outItem, partyId: customerA, direction: 'sale', daysAgo: 10, quantity: '-56' });
    await seedDocMove({ orgId: orgA, legalEntityId: entityA1, itemId: critItem, partyId: supplierA, direction: 'purchase', daysAgo: 58, quantity: '58' });
    await seedDocMove({ orgId: orgA, legalEntityId: entityA1, itemId: critItem, partyId: customerA, direction: 'sale', daysAgo: 10, quantity: '-56' });
    await seedDocMove({ orgId: orgA, legalEntityId: entityA1, itemId: warnItem, partyId: supplierA, direction: 'purchase', daysAgo: 58, quantity: '66' });
    await seedDocMove({ orgId: orgA, legalEntityId: entityA1, itemId: warnItem, partyId: customerA, direction: 'sale', daysAgo: 10, quantity: '-56' });
    await seedDocMove({ orgId: orgA, legalEntityId: entityA1, itemId: safeItem, partyId: supplierA, direction: 'purchase', daysAgo: 58, quantity: '200' });
    await seedDocMove({ orgId: orgA, legalEntityId: entityA1, itemId: safeItem, partyId: customerA, direction: 'sale', daysAgo: 10, quantity: '-56' });

    // Seed an item in Org B to prove tenant isolation.
    const supplierB = await seedParty(orgB, 'Org B Supplier');
    const customerB = await seedParty(orgB, 'Org B Customer');
    const itemB = await makeItem({ orgId: orgB, legalEntityId: entityB1, owner: ownerB, code: 'ORG-B-1' });
    await seedDocMove({ orgId: orgB, legalEntityId: entityB1, itemId: itemB, partyId: supplierB, direction: 'purchase', daysAgo: 58, quantity: '56' });
    await seedDocMove({ orgId: orgB, legalEntityId: entityB1, itemId: itemB, partyId: customerB, direction: 'sale', daysAgo: 10, quantity: '-56' });

    const docCountBefore = await admin(async (c) => {
      const { rows } = await c.query<{ cnt: number }>(
        'SELECT count(*)::int AS cnt FROM ludy_finance.purchase_document WHERE org_id = $1',
        [orgA],
      );
      return rows[0]!.cnt;
    });

    // 3. leadDays override narrows candidate list: WARN1 (10 days cover) is excluded at leadDays=7.
    const auditBeforeEval = await admin(async (c) => {
      const { rows } = await c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.flow.low_stock_candidates_eval'`,
        [orgA],
      );
      return rows[0]!.cnt;
    });
    const narrowed = await worker.query<FlowStockLowCandidate[]>(
      'finance.flow.low_stock_candidates_eval',
      { legalEntityId: entityA1, leadDays: 7, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(narrowed.map((c) => c.itemCode)).toEqual(['OUT1', 'CRIT1']);
    const auditAfterEval = await admin(async (c) => {
      const { rows } = await c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.flow.low_stock_candidates_eval'`,
        [orgA],
      );
      return rows[0]!.cnt;
    });
    expect(auditAfterEval).toBe(auditBeforeEval);

    // 3b. Omitting leadDays falls back to the org's stock_lead_days setting (temporarily set to 20, then restored to 14).
    await app.execute(
      'finance.stock_setting.set',
      { leadDays: 20 },
      { orgId: orgA, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );
    const withOrgSetting = await worker.query<FlowStockLowCandidate[]>(
      'finance.flow.low_stock_candidates_eval',
      { legalEntityId: entityA1, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(withOrgSetting[0]?.leadDays).toBe(20);
    await app.execute(
      'finance.stock_setting.set',
      { leadDays: 14 },
      { orgId: orgA, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );

    // 4. Monthly run key format (entity:item:bucket:YYYY-MM) and excludeRunKeys applied BEFORE limit.
    const excludedOut = compactStockLowRunKey(entityA1, outItem, todayIso, 'out_of_stock');
    const periodYm = todayIso.slice(0, 7);
    expect(excludedOut).toBe(
      `${entityA1.replace(/-/g, '').toLowerCase()}:${outItem.replace(/-/g, '').toLowerCase()}:out_of_stock:${periodYm}`,
    );
    expect(excludedOut.length).toBeLessThanOrEqual(86);
    expect(compactStockLowRunKey(entityA1, outItem, `${periodYm}-01`, 'out_of_stock')).toBe(
      compactStockLowRunKey(entityA1, outItem, `${periodYm}-28`, 'out_of_stock'),
    );
    expect(compactStockLowRunKey(entityA1, outItem, '2026-12-31', 'out_of_stock')).not.toBe(
      compactStockLowRunKey(entityA1, outItem, '2027-01-01', 'out_of_stock'),
    );
    const afterExclude = await worker.execute<FlowStockLowCandidate[]>(
      'finance.flow.low_stock_candidates',
      { legalEntityId: entityA1, limit: 1, excludeRunKeys: [excludedOut] },
      { orgId: orgA, actor: asSystem },
    );
    expect(afterExclude).toHaveLength(1);
    expect(afterExclude[0]?.itemCode).toBe('CRIT1');
    expect(afterExclude[0]?.bucket).toBe('critical');
    expect(afterExclude[0]?.runKey).not.toContain('CRIT1');
    expect(afterExclude[0]?.runKey).not.toContain('Secret');

    // 5. Scheduler emits 3 candidates in urgency order (OUT1, CRIT1, WARN1), never SAFE1 or ORG-B-1.
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(3);
    expect(sweep1.candidates.map((c) => c.rawPayload.bucket)).toEqual([
      'out_of_stock',
      'critical',
      'warning',
    ]);
    for (const cand of sweep1.candidates) {
      expect(cand.triggerEventType).toBe('finance.stock.low');
      expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);
      expect(Object.keys(cand.rawPayload).sort()).toEqual([
        'asOfDate',
        'bucket',
        'itemId',
        'legalEntityId',
      ]);
    }

    // 6. Dispatch OUT1 with AI off (spoofed payload ignored) -> R1 task, zero purchase documents created.
    const outCand = sweep1.candidates[0]!;
    const resOut = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: outCand.triggerEventId,
        triggerEventType: 'finance.stock.low',
        rawPayload: {
          ...outCand.rawPayload,
          itemName: 'Spoofed Item Name',
          suggestedQuantity: '999999',
          supplierEmail: 'spoof@attacker.test',
        },
        idempotencyKey: outCand.idempotencyKey,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(resOut.status).toBe('succeeded');
    expect(resOut.deduplicated).toBe(false);

    await admin(async (c) => {
      const tasks = await c.query<{ title: string; description: string | null }>(
        'SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at ASC',
        [orgA],
      );
      expect(tasks.rows).toHaveLength(1);
      const text = `${tasks.rows[0]!.title}\n${tasks.rows[0]!.description ?? ''}`;
      expect(text).toContain('OUT1');
      expect(text).toContain('hết hàng (0 ngày)');
      expect(text).toContain('không tự tạo đơn đặt hàng');
      expect(text).not.toContain('Spoofed Item Name');
      expect(text).not.toContain('999999');
      expect(text).not.toContain('spoof@attacker.test');
      expect(text).not.toContain('Secret Supplier Co');

      const docCountAfter = await c.query<{ cnt: number }>(
        'SELECT count(*)::int AS cnt FROM ludy_finance.purchase_document WHERE org_id = $1',
        [orgA],
      );
      expect(docCountAfter.rows[0]!.cnt).toBe(docCountBefore);
    });

    // 7. Deduplication: duplicate dispatch deduplicates; next sweep omits OUT1.
    const dupOut = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: outCand.triggerEventId,
        triggerEventType: 'finance.stock.low',
        rawPayload: outCand.rawPayload,
        idempotencyKey: outCand.idempotencyKey,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(dupOut.deduplicated).toBe(true);

    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep2.candidates).toHaveLength(2);
    const critCand = sweep2.candidates[0]!;
    expect(critCand.rawPayload.itemId).toBe(critItem);

    // 8. LLM preflight strictly excludes item name, SKU code, supplier details, and raw quantities.
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: critCand.triggerEventId,
        triggerEventType: 'finance.stock.low',
        rawPayload: critCand.rawPayload,
        idempotencyKey: critCand.idempotencyKey,
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(deferred.status).toBe('waiting_ai');

    const preflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: deferred.runId!,
        stepIndex: 0,
        rawPayload: {
          ...critCand.rawPayload,
          supplierEmail: 'leak@secret.test',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (!preflight.proceed) return;
    expect(preflight.request.kind).toBe('ai.summarize');
    if (preflight.request.kind === 'ai.summarize') {
      const serialized = JSON.stringify({
        sourceText: preflight.request.sourceText,
        facts: preflight.request.facts,
        fallbackText: preflight.request.fallbackText,
      });
      expect(serialized).not.toContain('CRIT1');
      expect(serialized).not.toContain('Secret Widget Crit');
      expect(serialized).not.toContain('Secret Supplier Co');
      expect(serialized).not.toContain('secret-supplier@example.test');
      expect(serialized).not.toContain('leak@secret.test');
      expect(serialized).not.toContain('suggestedQuantity');
      expect(serialized).not.toContain('onHand');
      expect(serialized).not.toContain('dailyOut');
      expect(preflight.request.facts?.['stockLow.bucket']).toBe('critical');
      expect(preflight.request.fallbackText).toContain('Không tự động tạo đơn đặt hàng');
    }

    // 8b. Widened 35-day lookback: backdating OUT1's completed monthly run by 10 days still suppresses repeat sweeps.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.automation_flow_run
         SET started_at = pg_catalog.now() - interval '10 days'
         WHERE org_id = $1 AND flow_id = $2 AND idempotency_key = $3`,
        [orgA, flow.id, outCand.idempotencyKey],
      );
    });
    const sweepAfterBackdate = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweepAfterBackdate.candidates.map((c) => c.rawPayload.itemId)).not.toContain(outItem);

    // 8c. Period-aligned midnight safety:
    //     - Same-month different day succeeds using live hydrated data (never poisons the monthly key).
    //     - Cross-month rollover blocks on both dispatch and AI preflight (prevents alerting next month under last month's key).
    const sameMonthOtherDay = todayIso.endsWith('-01') ? `${periodYm}-02` : `${periodYm}-01`;
    const prevMonthDate = new Date(Date.parse(`${periodYm}-01T00:00:00Z`) - 86_400_000)
      .toISOString()
      .slice(0, 10);

    const midMonthDeferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.stock.low',
        rawPayload: {
          legalEntityId: entityA1,
          itemId: warnItem,
          asOfDate: todayIso,
          bucket: 'warning',
        },
        idempotencyKey: `mid-month-preflight:${randomUUID()}`,
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(midMonthDeferred.status).toBe('waiting_ai');
    expect(midMonthDeferred.runId).toBeTruthy();

    const midMonthPreflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: midMonthDeferred.runId!,
        stepIndex: 0,
        rawPayload: {
          legalEntityId: entityA1,
          itemId: warnItem,
          asOfDate: sameMonthOtherDay,
          bucket: 'warning',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(midMonthPreflight.proceed).toBe(true);
    if (!midMonthPreflight.proceed) return;
    expect(midMonthPreflight.request.kind).toBe('ai.summarize');

    const midMonthDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.stock.low',
        rawPayload: {
          legalEntityId: entityA1,
          itemId: warnItem,
          asOfDate: sameMonthOtherDay,
          bucket: 'warning',
        },
        idempotencyKey: `mid-month:${randomUUID()}`,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(midMonthDispatch.status).toBe('succeeded');

    const staleDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.stock.low',
        rawPayload: {
          legalEntityId: entityA1,
          itemId: warnItem,
          asOfDate: prevMonthDate,
          bucket: 'warning',
        },
        idempotencyKey: `stale-month:${randomUUID()}`,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(staleDispatch.status).toBe('blocked');
    expect(staleDispatch.reasonCode).toBe('RECORD_UNREADABLE');

    const staleDeferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.stock.low',
        rawPayload: {
          legalEntityId: entityA1,
          itemId: outItem,
          asOfDate: todayIso,
          bucket: 'out_of_stock',
        },
        idempotencyKey: `stale-month-preflight:${randomUUID()}`,
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(staleDeferred.status).toBe('waiting_ai');
    expect(staleDeferred.runId).toBeTruthy();

    const stalePreflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: staleDeferred.runId!,
        stepIndex: 0,
        rawPayload: {
          legalEntityId: entityA1,
          itemId: outItem,
          asOfDate: prevMonthDate,
          bucket: 'out_of_stock',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(stalePreflight.proceed).toBe(false);
    if (!stalePreflight.proceed) {
      expect(stalePreflight.reasonCode).toBe('RECORD_UNREADABLE');
    }

    // 9. Cross-org and cross-entity isolation.
    await expect(
      worker.execute<FlowStockLowCandidate[]>(
        'finance.flow.low_stock_candidates',
        { legalEntityId: entityB1, limit: 10 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    const crossEntityDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.stock.low',
        rawPayload: {
          legalEntityId: entityA2,
          itemId: outItem,
          asOfDate: todayIso,
          bucket: 'out_of_stock',
        },
        idempotencyKey: `cross-entity:${randomUUID()}`,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossEntityDispatch.status).toBe('blocked');
  });

  it('surfaces eligible items and filterItemId matches past index 200 when >200 low-stock items exist (#14203)', async () => {
    const entityBulk = randomUUID();
    const bulkSupplier = await seedParty(orgA, 'Bulk Supplier');
    const bulkCustomer = await seedParty(orgA, 'Bulk Customer');
    const bulkItems: Array<{ id: string; code: string }> = [];
    for (let i = 0; i < 205; i++) {
      bulkItems.push({ id: randomUUID(), code: `BULK-${String(i).padStart(3, '0')}` });
    }

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhanh Bulk', 'branch', $3)`,
        [orgA, entityBulk, ownerA],
      );
      await c.query('SET session_replication_role = replica');

      const ids = bulkItems.map((b) => b.id);
      const codes = bulkItems.map((b) => b.code);
      await c.query(
        `INSERT INTO ludy_finance.stock_item (
           org_id, id, legal_entity_id, code, name, unit, kind, stock_account, trade, active, created_by
         )
         SELECT $1, u.id, $2, u.code, 'Hang ' || u.code, 'cai', 'goods', '156', 'goods', true, $3
         FROM unnest($4::uuid[], $5::text[]) AS u(id, code)`,
        [orgA, entityBulk, ownerA, ids, codes],
      );

      const buyDoc = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, legal_entity_id, party_id, invoice_series, invoice_number,
             invoice_date, subtotal, vat_amount, total, direction
           ) VALUES (
             $1, $2, $3, 'BK', '000001',
             (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 58,
             100, 0, 100, 'purchase'
           ) RETURNING id`,
          [orgA, entityBulk, bulkSupplier],
        )
      ).rows[0]!;
      const sellDoc = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, legal_entity_id, party_id, invoice_series, invoice_number,
             invoice_date, subtotal, vat_amount, total, direction
           ) VALUES (
             $1, $2, $3, 'BK', '000002',
             (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 10,
             100, 0, 100, 'sale'
           ) RETURNING id`,
          [orgA, entityBulk, bulkCustomer],
        )
      ).rows[0]!;

      await c.query(
        `INSERT INTO ludy_finance.purchase_line (
           org_id, document_id, line_no, description, unit, quantity, amount, debit_account
         )
         SELECT $1, $2, u.ord::int, 'Hang bulk', 'cai', 56, 100, '156'
         FROM unnest($3::uuid[]) WITH ORDINALITY AS u(id, ord)`,
        [orgA, buyDoc.id, ids],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_line (
           org_id, document_id, line_no, description, unit, quantity, amount, credit_account
         )
         SELECT $1, $2, u.ord::int, 'Hang bulk', 'cai', 56, 100, '5111'
         FROM unnest($3::uuid[]) WITH ORDINALITY AS u(id, ord)`,
        [orgA, sellDoc.id, ids],
      );
      await c.query(
        `INSERT INTO ludy_finance.stock_move (
           org_id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt
         )
         SELECT $1, $2, u.id, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 58,
                56, 'document_line', $3, u.ord::int, 1
         FROM unnest($4::uuid[]) WITH ORDINALITY AS u(id, ord)`,
        [orgA, entityBulk, buyDoc.id, ids],
      );
      await c.query(
        `INSERT INTO ludy_finance.stock_move (
           org_id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt
         )
         SELECT $1, $2, u.id, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 10,
                -56, 'document_line', $3, u.ord::int, 1
         FROM unnest($4::uuid[]) WITH ORDINALITY AS u(id, ord)`,
        [orgA, entityBulk, sellDoc.id, ids],
      );
    });

    const excludedFirst201 = bulkItems
      .slice(0, 201)
      .map((item) => compactStockLowRunKey(entityBulk, item.id, todayIso, 'out_of_stock'));
    const afterBulkExclude = await worker.query<FlowStockLowCandidate[]>(
      'finance.flow.low_stock_candidates_eval',
      { legalEntityId: entityBulk, limit: 10, excludeRunKeys: excludedFirst201 },
      { orgId: orgA, actor: asSystem },
    );
    expect(afterBulkExclude.map((c) => c.itemCode)).toEqual([
      'BULK-201',
      'BULK-202',
      'BULK-203',
      'BULK-204',
    ]);

    const exactPast200 = await worker.query<FlowStockLowCandidate[]>(
      'finance.flow.low_stock_candidates_eval',
      { legalEntityId: entityBulk, limit: 1, filterItemId: bulkItems[204]!.id },
      { orgId: orgA, actor: asSystem },
    );
    expect(exactPast200.map((c) => c.itemCode)).toEqual(['BULK-204']);
  });

  it('does not consume the monthly run key when flow conditions fail before later matching in the same bucket (#14203)', async () => {
    const orgCond = (await createOrg(app, asUser(ownerA), 'Stock Low Cond Org')).orgId;
    const entityCond = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
        [orgCond],
      );
      return rows[0]!.id;
    });
    const supplier = await seedParty(orgCond, 'Cond Supplier');
    const customer = await seedParty(orgCond, 'Cond Customer');
    const item = await makeItem({
      orgId: orgCond,
      legalEntityId: entityCond,
      owner: ownerA,
      code: 'COND1',
      name: 'Cond Widget',
    });
    // 56 sold over 56 days -> dailyOut = 1; 62 bought - 56 sold = 6 on hand -> coverDays = 6 (bucket: low).
    await seedDocMove({ orgId: orgCond, legalEntityId: entityCond, itemId: item, partyId: supplier, direction: 'purchase', daysAgo: 58, quantity: '62' });
    await seedDocMove({ orgId: orgCond, legalEntityId: entityCond, itemId: item, partyId: customer, direction: 'sale', daysAgo: 10, quantity: '-56' });

    const condFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'stock_low_reorder_review', enable: true, legalEntityId: entityCond },
      { orgId: orgCond, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );
    await app.execute<FlowView>(
      'kernel.flow.update',
      {
        flowId: condFlow.id,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'stockLow.coverDays', op: 'lte', value: 5 }],
        },
      },
      { orgId: orgCond, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );

    // coverDays = 6 fails condition <= 5: sweep suppresses it before creating any run row.
    const beforeSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: orgCond, actor: asSystem },
    );
    expect(beforeSweep.candidates).toEqual([]);

    // One more sale drops onHand to 5 and raises sold to 57 (coverDays = floor(5 * 56 / 57) = 4, still bucket 'low' in the same month).
    await seedDocMove({ orgId: orgCond, legalEntityId: entityCond, itemId: item, partyId: customer, direction: 'sale', daysAgo: 1, quantity: '-1' });

    const afterSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: orgCond, actor: asSystem },
    );
    expect(afterSweep.candidates).toHaveLength(1);
    expect(afterSweep.candidates[0]?.rawPayload.bucket).toBe('low');

    const res = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: condFlow.id,
        triggerEventId: afterSweep.candidates[0]!.triggerEventId,
        triggerEventType: 'finance.stock.low',
        rawPayload: afterSweep.candidates[0]!.rawPayload,
        idempotencyKey: afterSweep.candidates[0]!.idempotencyKey,
        deferAiSteps: false,
      },
      { orgId: orgCond, actor: asSystem },
    );
    expect(res.status).toBe('succeeded');
  });

  it('reaches item #51+ when 2,000 prior-period or active-month runs exist and first 50 items fail conditions (#14329)', async () => {
    const orgPag = (await createOrg(app, asUser(ownerA), 'Stock Low Pagination Cap Org')).orgId;
    const entityPag = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
        [orgPag],
      );
      return rows[0]!.id;
    });
    const supplier = await seedParty(orgPag, 'Pag Supplier');
    const customer = await seedParty(orgPag, 'Pag Customer');

    const itemIds: string[] = [];
    const itemCodes: string[] = [];
    const buyQtys: number[] = [];
    for (let i = 0; i < 51; i++) {
      itemIds.push(randomUUID());
      itemCodes.push(`PG-${String(i + 1).padStart(3, '0')}`);
      // First 50 items: 56 bought - 56 sold = 0 on hand (coverDays=0, out_of_stock).
      // Item #51: 58 bought - 56 sold = 2 on hand (coverDays=2, critical).
      buyQtys.push(i < 50 ? 56 : 58);
    }

    await admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_finance.stock_item (
           org_id, id, legal_entity_id, code, name, unit, kind, stock_account, trade, active, created_by
         )
         SELECT $1, u.id, $2, u.code, 'Hang ' || u.code, 'cai', 'goods', '156', 'goods', true, $3
         FROM unnest($4::uuid[], $5::text[]) AS u(id, code)`,
        [orgPag, entityPag, ownerA, itemIds, itemCodes],
      );
      const buyDoc = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, legal_entity_id, party_id, invoice_series, invoice_number,
             invoice_date, subtotal, vat_amount, total, direction
           ) VALUES (
             $1, $2, $3, 'PG', '000001',
             (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 58,
             100, 0, 100, 'purchase'
           ) RETURNING id`,
          [orgPag, entityPag, supplier],
        )
      ).rows[0]!;
      const sellDoc = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, legal_entity_id, party_id, invoice_series, invoice_number,
             invoice_date, subtotal, vat_amount, total, direction
           ) VALUES (
             $1, $2, $3, 'PG', '000002',
             (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 10,
             100, 0, 100, 'sale'
           ) RETURNING id`,
          [orgPag, entityPag, customer],
        )
      ).rows[0]!;
      await c.query(
        `INSERT INTO ludy_finance.purchase_line (
           org_id, document_id, line_no, description, unit, quantity, amount, debit_account
         )
         SELECT $1, $2, u.ord::int, 'Hang pg', 'cai', u.qty::numeric, 100, '156'
         FROM unnest($3::uuid[], $4::int[]) WITH ORDINALITY AS u(id, qty, ord)`,
        [orgPag, buyDoc.id, itemIds, buyQtys],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_line (
           org_id, document_id, line_no, description, unit, quantity, amount, credit_account
         )
         SELECT $1, $2, u.ord::int, 'Hang pg', 'cai', 56, 100, '5111'
         FROM unnest($3::uuid[]) WITH ORDINALITY AS u(id, ord)`,
        [orgPag, sellDoc.id, itemIds],
      );
      await c.query(
        `INSERT INTO ludy_finance.stock_move (
           org_id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt
         )
         SELECT $1, $2, u.id, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 58,
                u.qty::numeric, 'document_line', $3, u.ord::int, 1
         FROM unnest($4::uuid[], $5::int[]) WITH ORDINALITY AS u(id, qty, ord)`,
        [orgPag, entityPag, buyDoc.id, itemIds, buyQtys],
      );
      await c.query(
        `INSERT INTO ludy_finance.stock_move (
           org_id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt
         )
         SELECT $1, $2, u.id, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 10,
                -56, 'document_line', $3, u.ord::int, 1
         FROM unnest($4::uuid[]) WITH ORDINALITY AS u(id, ord)`,
        [orgPag, entityPag, sellDoc.id, itemIds],
      );
    });

    const pagFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'stock_low_reorder_review', enable: true, legalEntityId: entityPag },
      { orgId: orgPag, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );
    await app.execute<FlowView>(
      'kernel.flow.update',
      {
        flowId: pagFlow.id,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'stockLow.coverDays', op: 'gte', value: 2 }],
        },
      },
      { orgId: orgPag, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );

    const [y, m] = todayIso.slice(0, 7).split('-').map(Number) as [number, number];
    const prevIdx = y * 12 + (m - 1) - 1;
    const prevYm = `${String(Math.floor(prevIdx / 12)).padStart(4, '0')}-${String((prevIdx % 12) + 1).padStart(2, '0')}`;
    const curYm = todayIso.slice(0, 7);
    const compactEnt = entityPag.replace(/-/g, '').toLowerCase();

    // Case A: 2,000 prior-month runs inside the 35-day window must not fill excludeRunKeys or starve PG-051.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_run (
           org_id, flow_id, flow_version, trigger_event_id, trigger_event_type,
           idempotency_key, causation_root_event_id, acting_user_id, status,
           started_at, updated_at, finished_at
         )
         SELECT
           $1::uuid, $2::uuid, 1, pg_catalog.gen_random_uuid(), 'finance.stock.low',
           'sched:' || $2::text || ':sl:' || $3::text || ':' || pg_catalog.lpad(gs::text, 32, '0') || ':out_of_stock:' || $4::text,
           pg_catalog.gen_random_uuid(), $5::uuid, 'succeeded',
           pg_catalog.now() - interval '32 days', pg_catalog.now() - interval '32 days', pg_catalog.now() - interval '32 days'
         FROM pg_catalog.generate_series(1, 2000) AS gs`,
        [orgPag, pagFlow.id, compactEnt, prevYm, ownerA],
      );
    });

    const priorSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: pagFlow.id, limit: 10 },
      { orgId: orgPag, actor: asSystem },
    );
    expect(priorSweep.candidates).toHaveLength(1);
    expect(priorSweep.candidates[0]?.rawPayload.itemId).toBe(itemIds[50]);

    // Case B: Even with 2,000 active-month runs filling excludeRunKeys to its hard cap,
    // decoupled offset pagination still reaches PG-051 past the 50 failing items.
    await admin(async (c) => {
      await c.query(
        `DELETE FROM ludy_kernel.automation_flow_run WHERE org_id = $1 AND flow_id = $2`,
        [orgPag, pagFlow.id],
      );
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_run (
           org_id, flow_id, flow_version, trigger_event_id, trigger_event_type,
           idempotency_key, causation_root_event_id, acting_user_id, status,
           started_at, updated_at, finished_at
         )
         SELECT
           $1::uuid, $2::uuid, 1, pg_catalog.gen_random_uuid(), 'finance.stock.low',
           'sched:' || $2::text || ':sl:' || $3::text || ':' || pg_catalog.lpad(gs::text, 32, 'a') || ':out_of_stock:' || $4::text,
           pg_catalog.gen_random_uuid(), $5::uuid, 'succeeded',
           pg_catalog.now() - interval '1 hour', pg_catalog.now() - interval '1 hour', pg_catalog.now() - interval '1 hour'
         FROM pg_catalog.generate_series(1, 2000) AS gs`,
        [orgPag, pagFlow.id, compactEnt, curYm, ownerA],
      );
    });

    const activeSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: pagFlow.id, limit: 10 },
      { orgId: orgPag, actor: asSystem },
    );
    expect(activeSweep.candidates).toHaveLength(1);
    expect(activeSweep.candidates[0]?.rawPayload.itemId).toBe(itemIds[50]);
  });
});
