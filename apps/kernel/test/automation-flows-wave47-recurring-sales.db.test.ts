// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 47-1 (#14271):
//   - Scheduled trigger finance.recurring_sales.due and starter template recurring_sales_due_review
//   - Reuses evaluateRecurringSalesSummary (modules/finance/src/recurring-sales.ts) via read-only *_eval query
//   - Strictly returns non-PII aggregate counts and canonical decimal.js totals (zero customer names,
//     buyer tax codes, invoice IDs, schedule IDs, or line descriptions)
//   - Detects paused schedules holding overdue unissued drafts and recent failed runs
//   - Skips entities with only far-future schedules outside horizonDays and ended schedules with no drafts
//   - Zero nested R0 audit_event writes from finance.flow.recurring_sales_due_candidates_eval
//   - Evaluates flow.conditions before burning dedup keys (#14219 pattern)
//   - Applies excludeRunKeys before limit and escalates across urgency buckets (upcoming -> due_today -> failed_runs -> overdue)
//   - AI-off deterministic fallback creates R1 review task + link-only notice with ZERO auto-issued e-invoices
//   - Strict LLM allowlist excludes legalEntityId, monetary totals, and customer/invoice PII from flowAiPreflight
//   - Multi-entity SQL EXISTS pre-filter + keyset pagination finds active entities past #50
//   - Enforces tenant (LEGAL_ENTITY_NOT_ALLOWED) and legal-entity (blocked) isolation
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
  compactRecurringSalesRunKey,
  financeCommands,
  financeQueries,
  type FlowRecurringSalesDueCandidate,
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

suite('Ludy Flows Wave 47-1 finance.recurring_sales.due (#14271)', () => {
  const dbName = `ludy_test_flows_w47_rs_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function seedSchedule(opts: {
    orgId: string;
    legalEntityId: string;
    name: string;
    status: 'active' | 'paused' | 'ended';
    nextRunOn: string | null;
    unitPrice: string;
    buyerName?: string;
    buyerTaxCode?: string;
    buyerEmail?: string;
    lineDescription?: string;
    createdBy: string;
  }): Promise<string> {
    const id = randomUUID();
    const lines = JSON.stringify([
      {
        description: opts.lineDescription ?? 'Confidential monthly retainer',
        unit: 'thang',
        quantity: '1',
        unitPrice: opts.unitPrice,
        vatRate: '10%',
      },
    ]);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.recurring_sales_invoice (
           org_id, id, legal_entity_id, name, status, cadence, day_of_month,
           start_date, next_run_on, currency, buyer_kind, buyer_name, buyer_tax_code,
           buyer_email, lines, created_by
         ) VALUES (
           $1, $2, $3, $4, $5, 'monthly', 15,
           $6::date, $7::date, 'VND', 'business', $8, $9,
           $10, $11::jsonb, $12
         )`,
        [
          opts.orgId,
          id,
          opts.legalEntityId,
          opts.name,
          opts.status,
          addDaysUtc(todayIso, -60),
          opts.nextRunOn,
          opts.buyerName ?? 'Secret Customer Co',
          opts.buyerTaxCode ?? '0319876543',
          opts.buyerEmail ?? 'secret-buyer@example.com',
          lines,
          opts.createdBy,
        ],
      ),
    );
    return id;
  }

  async function seedOverdueDraftRun(opts: {
    orgId: string;
    legalEntityId: string;
    scheduleId: string;
    billingPeriod: string;
    invoiceDate: string;
    subtotal: string;
    vatAmount: string;
    total: string;
    buyerName: string;
    createdBy: string;
  }): Promise<string> {
    const draftId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.einvoice_draft (
             org_id, id, legal_entity_id, state, invoice_date, currency,
             buyer_kind, buyer_name, buyer_tax_code, subtotal, vat_amount, total, created_by
           ) VALUES (
             $1, $2, $3, 'draft', $4::date, 'VND',
             'business', $5, '0311112223', $6::numeric, $7::numeric, $8::numeric, $9
           )`,
          [
            opts.orgId,
            draftId,
            opts.legalEntityId,
            opts.invoiceDate,
            opts.buyerName,
            opts.subtotal,
            opts.vatAmount,
            opts.total,
            opts.createdBy,
          ],
        );
        await c.query(
          `INSERT INTO ludy_finance.recurring_sales_invoice_run (
             org_id, legal_entity_id, schedule_id, billing_period, run_date,
             trigger_kind, status, einvoice_draft_id, created_by
           ) VALUES (
             $1, $2, $3, $4, $5::date,
             'scheduled', 'generated', $6, $7
           )`,
          [
            opts.orgId,
            opts.legalEntityId,
            opts.scheduleId,
            opts.billingPeriod,
            opts.invoiceDate,
            draftId,
            opts.createdBy,
          ],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    return draftId;
  }

  async function seedFailedRun(opts: {
    orgId: string;
    legalEntityId: string;
    scheduleId: string;
    billingPeriod: string;
    runDate: string;
  }): Promise<void> {
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.recurring_sales_invoice_run (
           org_id, legal_entity_id, schedule_id, billing_period, run_date,
           trigger_kind, status, einvoice_draft_id, error_code
         ) VALUES (
           $1, $2, $3, $4, $5::date,
           'scheduled', 'failed', NULL, 'SERIES_MISSING'
         )`,
        [opts.orgId, opts.legalEntityId, opts.scheduleId, opts.billingPeriod, opts.runDate],
      ),
    );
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
      issuer: 'flows-w47-rs-test',
      subject: randomUUID(),
      email: 'owner-a@flows-w47.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w47-rs-test',
      subject: randomUUID(),
      email: 'owner-b@flows-w47.test',
      name: 'Owner B',
    });
    ownerMany = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w47-rs-test',
      subject: randomUUID(),
      email: 'owner-many@flows-w47.test',
      name: 'Owner Many',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Recurring Sales Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Recurring Sales Flow Org B')).orgId;
    orgMany = (await createOrg(app, asUser(ownerMany), 'Recurring Sales Many Entities Org')).orgId;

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
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('installs recurring_sales_due_review, emits non-PII canonical decimal aggregates, enforces isolation, and writes zero nested audits', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.recurring_sales.due');

    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'recurring_sales_due_review', enable: false, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(installed.triggerEvent).toBe('finance.recurring_sales.due');
    expect(installed.triggerConfig).toEqual({ horizonDays: 14 });
    expect(installed.status).toBe('draft');

    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const periodYm = todayIso.slice(0, 7);
    const yesterdayIso = addDaysUtc(todayIso, -1);
    const plus5Iso = addDaysUtc(todayIso, 5);
    const plus45Iso = addDaysUtc(todayIso, 45);

    // 1. Active schedule due today (1,000,000 + 10% VAT = 1,100,000 VND).
    const schedDueTodayId = await seedSchedule({
      orgId: orgA,
      legalEntityId: entityA1,
      name: 'Secret Schedule CEO Retainer',
      status: 'active',
      nextRunOn: todayIso,
      unitPrice: '1000000',
      buyerName: 'Secret VIP Alpha Co',
      buyerTaxCode: '0319000111',
      buyerEmail: 'alpha@example.com',
      lineDescription: 'Private advisory line item',
      createdBy: ownerA,
    });
    // 2. Active schedule upcoming within 14-day horizon (2,000,000 + 10% VAT = 2,200,000 VND).
    const schedUpcomingId = await seedSchedule({
      orgId: orgA,
      legalEntityId: entityA1,
      name: 'Secret Schedule Beta Support',
      status: 'active',
      nextRunOn: plus5Iso,
      unitPrice: '2000000',
      buyerName: 'Secret Beta Ltd',
      buyerTaxCode: '0319000222',
      buyerEmail: 'beta@example.com',
      lineDescription: 'Beta cloud hosting retainer',
      createdBy: ownerA,
    });
    // 3. Paused schedule holding an overdue unissued draft (500,000 + 50,000 VAT = 550,000 VND).
    const schedPausedId = await seedSchedule({
      orgId: orgA,
      legalEntityId: entityA1,
      name: 'Paused Schedule With Overdue Draft',
      status: 'paused',
      nextRunOn: null,
      unitPrice: '500000',
      buyerName: 'Secret Gamma Corp',
      buyerTaxCode: '0319000333',
      createdBy: ownerA,
    });
    const overdueDraftId = await seedOverdueDraftRun({
      orgId: orgA,
      legalEntityId: entityA1,
      scheduleId: schedPausedId,
      billingPeriod: yesterdayIso.slice(0, 7),
      invoiceDate: yesterdayIso,
      subtotal: '500000',
      vatAmount: '50000',
      total: '550000',
      buyerName: 'Secret Gamma Corp',
      createdBy: ownerA,
    });

    // 4. entityA2 active schedule (must stay isolated from entityA1 flow).
    const schedA2Id = await seedSchedule({
      orgId: orgA,
      legalEntityId: entityA2,
      name: 'Secret Branch A2 Schedule',
      status: 'active',
      nextRunOn: todayIso,
      unitPrice: '750000',
      buyerName: 'Secret A2 Customer',
      createdBy: ownerA,
    });

    // 5. orgB entity with only a far-future schedule (+45d > horizonDays=14) -> must return [].
    await seedSchedule({
      orgId: orgB,
      legalEntityId: entityB1,
      name: 'Far Future Schedule',
      status: 'active',
      nextRunOn: plus45Iso,
      unitPrice: '1000000',
      createdBy: ownerB,
    });
    const orgBEval = await worker.query<FlowRecurringSalesDueCandidate[]>(
      'finance.flow.recurring_sales_due_candidates_eval',
      { legalEntityId: entityB1, horizonDays: 14, limit: 10 },
      { orgId: orgB, actor: asSystem },
    );
    expect(orgBEval).toEqual([]);

    const auditCountBefore = await admin(async (c) =>
      (await c.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1', [orgA])).rows[0]!.cnt,
    );
    const draftCountBefore = await admin(async (c) =>
      (await c.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM ludy_finance.einvoice_draft WHERE org_id = $1', [orgA])).rows[0]!.cnt,
    );

    // 6. Read-only *_eval query writes ZERO nested audit_event rows and strips all PII.
    const evalRows = await worker.query<FlowRecurringSalesDueCandidate[]>(
      'finance.flow.recurring_sales_due_candidates_eval',
      { legalEntityId: entityA1, horizonDays: 14, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    const auditCountAfterEval = await admin(async (c) =>
      (await c.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1', [orgA])).rows[0]!.cnt,
    );
    expect(auditCountAfterEval).toBe(auditCountBefore);

    expect(evalRows).toHaveLength(1);
    expect(evalRows[0]).toMatchObject({
      legalEntityId: entityA1,
      hasData: true,
      status: 'active',
      asOfDate: todayIso,
      period: periodYm,
      horizonDays: 14,
      currency: 'VND',
      bucket: 'overdue',
      matchingBuckets: ['overdue', 'due_today', 'upcoming'],
      activeScheduleCount: 2,
      pausedScheduleCount: 1,
      endedScheduleCount: 0,
      dueTodayCount: 1,
      dueWithinHorizonCount: 2,
      dueWithinHorizonTotal: '3300000',
      unissuedCount: 1,
      unissuedTotal: '550000',
      overdueCount: 1,
      failedRunCount: 0,
      needsReview: true,
      truncated: false,
    });

    const evalSerialized = JSON.stringify(evalRows);
    for (const secret of [
      'Secret Schedule CEO Retainer',
      'Secret Schedule Beta Support',
      'Paused Schedule With Overdue Draft',
      'Secret VIP Alpha Co',
      'Secret Beta Ltd',
      'Secret Gamma Corp',
      '0319000111',
      '0319000222',
      '0319000333',
      'alpha@example.com',
      'beta@example.com',
      'Private advisory line item',
      'Beta cloud hosting retainer',
      schedDueTodayId,
      schedUpcomingId,
      schedPausedId,
      overdueDraftId,
      schedA2Id,
    ]) {
      expect(evalSerialized).not.toContain(secret);
    }

    // 7. excludeRunKeys applies before limit and falls through to the next matching urgency bucket (including upcoming).
    const excluded = await worker.query<FlowRecurringSalesDueCandidate[]>(
      'finance.flow.recurring_sales_due_candidates_eval',
      {
        legalEntityId: entityA1,
        horizonDays: 14,
        limit: 1,
        excludeRunKeys: [
          compactRecurringSalesRunKey(entityA1, 'overdue', periodYm),
          compactRecurringSalesRunKey(entityA1, 'due_today', periodYm),
          compactRecurringSalesRunKey(entityA1, 'upcoming', periodYm),
        ],
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(excluded).toEqual([]);
    const fallthrough = await worker.query<FlowRecurringSalesDueCandidate[]>(
      'finance.flow.recurring_sales_due_candidates_eval',
      {
        legalEntityId: entityA1,
        horizonDays: 14,
        limit: 1,
        excludeRunKeys: [compactRecurringSalesRunKey(entityA1, 'overdue', periodYm)],
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(fallthrough).toHaveLength(1);
    expect(fallthrough[0]!.bucket).toBe('due_today');
    expect(fallthrough[0]!.matchingBuckets).toEqual(['due_today', 'upcoming']);

    // Stale preferredBucket must return [] rather than silently falling through to another bucket.
    const stalePinned = await worker.query<FlowRecurringSalesDueCandidate[]>(
      'finance.flow.recurring_sales_due_candidates_eval',
      {
        legalEntityId: entityA1,
        horizonDays: 14,
        preferredBucket: 'failed_runs',
        limit: 1,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(stalePinned).toEqual([]);

    // 8. Cross-org lookup rejected with LEGAL_ENTITY_NOT_ALLOWED.
    await expect(
      worker.query<FlowRecurringSalesDueCandidate[]>(
        'finance.flow.recurring_sales_due_candidates_eval',
        { legalEntityId: entityB1, limit: 10 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    // 9. Cross-entity dispatch against entityA1 flow is blocked.
    const crossEntityDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.recurring_sales.due',
        rawPayload: { legalEntityId: entityA2, asOfDate: todayIso },
        idempotencyKey: `sched:${flow.id}:rs:cross-entity-test`,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossEntityDispatch.status).toBe('blocked');

    // 10. Scheduled sweep + deferAiSteps verifies strict LLM allowlist & deduplication.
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
      bucket: 'overdue',
    });

    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.recurring_sales.due',
        rawPayload: {
          ...cand.rawPayload,
          buyerName: 'SPOOFED_BUYER',
          dueWithinHorizonTotal: '1',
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
          buyerName: 'PREFLIGHT_SPOOF',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (preflight.proceed) {
      expect(preflight.request.kind).toBe('ai.summarize');
      if (preflight.request.kind === 'ai.summarize') {
        const reqSerialized = JSON.stringify({
          sourceText: preflight.request.sourceText,
          facts: preflight.request.facts,
        });
        for (const secret of [
          entityA1,
          'legalEntityId',
          'Secret VIP Alpha Co',
          'Secret Beta Ltd',
          'Secret Gamma Corp',
          'SPOOFED_BUYER',
          'PREFLIGHT_SPOOF',
          'Private advisory line item',
          schedDueTodayId,
          overdueDraftId,
          '3300000',
          '550000',
          'dueWithinHorizonTotal',
          'unissuedTotal',
        ]) {
          expect(reqSerialized).not.toContain(secret);
        }
        expect((preflight.request.fallbackText ?? '').length).toBeGreaterThan(0);
        expect((preflight.request.fallbackText ?? '').length).toBeLessThanOrEqual(600);
      }
    }

    // Deduplication: overdue + due_today + upcoming are active; failed_runs joins after seeding failure;
    // repeat sweep yields 0 candidates once all active buckets have been dispatched.
    const sweepDueToday = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweepDueToday.candidates).toHaveLength(1);
    expect(sweepDueToday.candidates[0]!.rawPayload).toEqual({
      legalEntityId: entityA1,
      asOfDate: todayIso,
      bucket: 'due_today',
    });
    const dispatchedDueToday = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: sweepDueToday.candidates[0]!.triggerEventId,
        triggerEventType: 'finance.recurring_sales.due',
        rawPayload: sweepDueToday.candidates[0]!.rawPayload,
        idempotencyKey: sweepDueToday.candidates[0]!.idempotencyKey,
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(dispatchedDueToday.status).toBe('waiting_ai');

    // A failed run appearing AFTER overdue was already dispatched MUST still fire failed_runs.
    await seedFailedRun({
      orgId: orgA,
      legalEntityId: entityA1,
      scheduleId: schedDueTodayId,
      billingPeriod: periodYm,
      runDate: todayIso,
    });
    const sweepFailedAfterOverdue = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweepFailedAfterOverdue.candidates).toHaveLength(1);
    expect(sweepFailedAfterOverdue.candidates[0]!.idempotencyKey).toContain(':failed_runs:');
    expect(sweepFailedAfterOverdue.candidates[0]!.rawPayload).toEqual({
      legalEntityId: entityA1,
      asOfDate: todayIso,
      bucket: 'failed_runs',
    });
    await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: sweepFailedAfterOverdue.candidates[0]!.triggerEventId,
        triggerEventType: 'finance.recurring_sales.due',
        rawPayload: sweepFailedAfterOverdue.candidates[0]!.rawPayload,
        idempotencyKey: sweepFailedAfterOverdue.candidates[0]!.idempotencyKey,
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );

    // upcoming is NOT suppressed by overdue/due_today/failed_runs when a future schedule exists inside horizon.
    const sweepUpcoming = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweepUpcoming.candidates).toHaveLength(1);
    expect(sweepUpcoming.candidates[0]!.idempotencyKey).toContain(':upcoming:');
    await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: sweepUpcoming.candidates[0]!.triggerEventId,
        triggerEventType: 'finance.recurring_sales.due',
        rawPayload: sweepUpcoming.candidates[0]!.rawPayload,
        idempotencyKey: sweepUpcoming.candidates[0]!.idempotencyKey,
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );

    const sweepRepeat = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweepRepeat.candidates).toEqual([]);

    // Archive entityA1 copy before installing again for entityA2.
    await app.execute(
      'kernel.flow.archive',
      { flowId: flow.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const installedA2 = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'recurring_sales_due_review', enable: false, legalEntityId: entityA2 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const flowA2 = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installedA2.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const sweepA2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flowA2.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweepA2.candidates).toHaveLength(1);
    const runA2 = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowA2.id,
        triggerEventId: sweepA2.candidates[0]!.triggerEventId,
        triggerEventType: 'finance.recurring_sales.due',
        rawPayload: { ...sweepA2.candidates[0]!.rawPayload, buyerName: 'SPOOFED_A2' },
        idempotencyKey: sweepA2.candidates[0]!.idempotencyKey,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(runA2.status).toBe('succeeded');

    await admin(async (c) => {
      const tasks = await c.query<{ title: string; description: string | null }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND legal_entity_id = $2`,
        [orgA, entityA2],
      );
      expect(tasks.rows).toHaveLength(1);
      const text = `${tasks.rows[0]!.title}\n${tasks.rows[0]!.description ?? ''}`;
      expect(text).toContain(periodYm);
      expect(text).toContain('Không tự phát hành');
      expect(text).toContain('825000');
      expect(text).not.toContain('Secret A2 Customer');
      expect(text).not.toContain('SPOOFED_A2');
      expect(text).not.toContain(schedA2Id);

      const draftCountAfter = (
        await c.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM ludy_finance.einvoice_draft WHERE org_id = $1', [orgA])
      ).rows[0]!.cnt;
      expect(draftCountAfter).toBe(draftCountBefore);
    });
  });

  it('escalates urgency buckets, evaluates flow.conditions before dedup burn, and paginates past >50 legal entities', async () => {
    const condOrg = (await createOrg(app, asUser(ownerA), 'RS Conditions Org')).orgId;
    const condEntity = await admin(async (c) =>
      (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [condOrg])).rows[0]!.id,
    );
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'recurring_sales_due_review', enable: false, legalEntityId: condEntity },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      {
        flowId: installed.id,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'recurringSales.dueTodayCount', op: 'gte', value: 1 }],
        },
      },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    const condFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: condOrg, actor: asUser(ownerA) },
    );

    const schedId = await seedSchedule({
      orgId: condOrg,
      legalEntityId: condEntity,
      name: 'Upcoming Only Schedule',
      status: 'active',
      nextRunOn: addDaysUtc(todayIso, 3),
      unitPrice: '1000000',
      createdBy: ownerA,
    });

    // Condition unmet -> 0 candidates, 0 runs inserted (dedup key NOT burned).
    const unmet = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: condOrg, actor: asSystem },
    );
    expect(unmet.candidates).toEqual([]);
    const runsAfterUnmet = await admin(async (c) =>
      (await c.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM ludy_kernel.automation_flow_run WHERE org_id = $1 AND flow_id = $2', [condOrg, condFlow.id])).rows[0]!.cnt,
    );
    expect(runsAfterUnmet).toBe(0);

    // Move schedule to today -> due_today meets condition -> emits and dispatches!
    await admin((c) =>
      c.query(
        'UPDATE ludy_finance.recurring_sales_invoice SET next_run_on = $1::date WHERE org_id = $2 AND id = $3',
        [todayIso, condOrg, schedId],
      ),
    );
    const met = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: condOrg, actor: asSystem },
    );
    expect(met.candidates).toHaveLength(1);
    expect(met.candidates[0]!.idempotencyKey).toContain(':due_today:');
    await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: condFlow.id,
        triggerEventId: met.candidates[0]!.triggerEventId,
        triggerEventType: 'finance.recurring_sales.due',
        rawPayload: met.candidates[0]!.rawPayload,
        idempotencyKey: met.candidates[0]!.idempotencyKey,
      },
      { orgId: condOrg, actor: asSystem },
    );

    // Escalation: recent failed run -> failed_runs bucket fires even though due_today already ran this month.
    await seedFailedRun({
      orgId: condOrg,
      legalEntityId: condEntity,
      scheduleId: schedId,
      billingPeriod: todayIso.slice(0, 7),
      runDate: todayIso,
    });
    const escalated = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: condOrg, actor: asSystem },
    );
    expect(escalated.candidates).toHaveLength(1);
    expect(escalated.candidates[0]!.idempotencyKey).toContain(':failed_runs:');

    // Verify condition on recurringSales.bucket matches due_today even while an overdue draft exists.
    const bucketCondOrg = (await createOrg(app, asUser(ownerA), 'RS Bucket Condition Org')).orgId;
    const bucketCondEntity = await admin(async (c) =>
      (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [bucketCondOrg])).rows[0]!.id,
    );
    const bucketCondInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'recurring_sales_due_review', enable: false, legalEntityId: bucketCondEntity },
      { orgId: bucketCondOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      {
        flowId: bucketCondInstalled.id,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'recurringSales.bucket', op: 'eq', value: 'due_today' }],
        },
      },
      { orgId: bucketCondOrg, actor: asUser(ownerA) },
    );
    const bucketCondFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: bucketCondInstalled.id },
      { orgId: bucketCondOrg, actor: asUser(ownerA) },
    );
    const bcSchedId = await seedSchedule({
      orgId: bucketCondOrg,
      legalEntityId: bucketCondEntity,
      name: 'Due Today Behind Overdue',
      status: 'active',
      nextRunOn: todayIso,
      unitPrice: '500000',
      createdBy: ownerA,
    });
    await seedOverdueDraftRun({
      orgId: bucketCondOrg,
      legalEntityId: bucketCondEntity,
      scheduleId: bcSchedId,
      billingPeriod: addDaysUtc(todayIso, -1).slice(0, 7),
      invoiceDate: addDaysUtc(todayIso, -1),
      subtotal: '500000',
      vatAmount: '50000',
      total: '550000',
      buyerName: 'Bucket Condition Co',
      createdBy: ownerA,
    });
    const bcSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: bucketCondFlow.id, limit: 10 },
      { orgId: bucketCondOrg, actor: asSystem },
    );
    expect(bcSweep.candidates).toHaveLength(1);
    expect(bcSweep.candidates[0]!.idempotencyKey).toContain(':due_today:');
    expect(bcSweep.candidates[0]!.rawPayload).toEqual({
      legalEntityId: bucketCondEntity,
      asOfDate: todayIso,
      bucket: 'due_today',
    });

    // Multi-entity pagination past 50 empty entities (55 empty + 1 active entity #56).
    const activeEntity = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        for (let i = 0; i < 55; i += 1) {
          await c.query(
            `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
             VALUES ($1, $2, $3, 'branch', $4)`,
            [orgMany, randomUUID(), `Empty Branch ${i}`, ownerMany],
          );
        }
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, 'Active Branch 56', 'branch', $3)`,
          [orgMany, activeEntity, ownerMany],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    await seedSchedule({
      orgId: orgMany,
      legalEntityId: activeEntity,
      name: 'Branch 56 Active Schedule',
      status: 'active',
      nextRunOn: todayIso,
      unitPrice: '1000000',
      createdBy: ownerMany,
    });

    const manyInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'recurring_sales_due_review', enable: false },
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
      bucket: 'due_today',
    });
  });
});
