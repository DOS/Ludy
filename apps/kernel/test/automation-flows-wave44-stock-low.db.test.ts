// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 44-5 (#14168):
//   - Scheduled trigger finance.stock.low and starter template stock_low_reorder_review
//   - Reuses lowStockItems (modules/finance/src/stock-low.ts) via finance.flow.low_stock_candidates and _eval
//   - Skips orgs and entities with zero stock moves
//   - Supports leadDays triggerConfig override (#14103) and falls back to org stock_lead_days setting
//   - Deduplicates by (legalEntityId, itemId, asOfDate, bucket) with excludeRunKeys applied before limit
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

    // 4. excludeRunKeys is applied BEFORE limit so excluding OUT1 surfaces CRIT1.
    const excludedOut = compactStockLowRunKey(entityA1, outItem, todayIso, 'out_of_stock');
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
    if (preflight.proceed && preflight.request.kind === 'ai.summarize') {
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
});
