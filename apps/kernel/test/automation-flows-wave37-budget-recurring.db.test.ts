// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 37-1 (#13751):
//   - finance.flow.budget_alerts read-only system command (org_id + legal_entity_id scoped, zero PII, decimal.js thresholds)
//   - finance.flow.recurring_candidates read-only system command (org_id + legal_entity_id scoped, active/due/blocking filters)
//   - One-click starter templates: expense_budget_threshold_alert (AI-off fallback + owner notify) and
//     recurring_expense_due_voucher_draft (proposal-only finance.voucher.record via finance.flow.prepare_voucher, never auto-posts)
//   - Duplicate prevention via recurring_expense_generation + cross-tenant/cross-entity isolation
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
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
} from '@ludy/kernel';
import type { FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, type FlowBudgetAlertCandidate, type FlowRecurringExpenseCandidate } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 37-1 budget alerts & recurring expense drafts (#13751)', () => {
  const dbName = `ludy_test_flows_w37_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let currentMonth = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });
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

  async function postExpense(orgId: string, entityId: string, date: string, accountCode: string, amount: string): Promise<void> {
    await admin(async (c) => {
      const entry = randomUUID();
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'Chi phí kiểm thử', 'finance.journal_voucher', $4, $5)`,
        [orgId, entry, date, randomUUID(), entityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, $3, $4, 0, $5), ($1, $2, 2, '1121', 0, $4, $5)`,
        [orgId, entry, accountCode, amount, entityId],
      );
      await c.query('COMMIT');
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
      issuer: 'flows-w37',
      subject: randomUUID(),
      email: 'owner-a@w37.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w37',
      subject: randomUUID(),
      email: 'owner-b@w37.test',
      name: 'Owner B',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Công ty A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Công ty B')).orgId;

    await admin(async (c) => {
      todayIso = (await c.query<{ d: string }>(`SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS d`)).rows[0]!.d;
      currentMonth = todayIso.slice(0, 7);

      entityA1 = (
        await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgA])
      ).rows[0]!.id;
      entityA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Chi nhánh A2', 'branch', $3)`,
        [orgA, entityA2, ownerA],
      );
      entityB1 = (
        await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgB])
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

  it('returns aggregate-only zero-PII budget alerts scoped by org and legal entity, and dispatches deterministic AI-off fallback', async () => {
    await app.execute(
      'finance.expense_budget.set',
      { legalEntityId: entityA1, month: currentMonth, category: 'ads', budgetAmount: '10000000' },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    await app.execute(
      'finance.expense_budget.set',
      { legalEntityId: entityA1, month: currentMonth, category: 'rent', budgetAmount: '20000000' },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    await app.execute(
      'finance.expense_budget.set',
      { legalEntityId: entityA1, month: currentMonth, category: 'saas_software', budgetAmount: '10000000', warningPct: 70 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    await app.execute(
      'finance.expense_budget.set',
      { legalEntityId: entityA2, month: currentMonth, category: 'logistics', budgetAmount: '5000000' },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    await postExpense(orgA, entityA1, todayIso, '6421', '8500000'); // 85% warning
    await postExpense(orgA, entityA1, todayIso, '64227', '21000000'); // 105% over
    await postExpense(orgA, entityA1, todayIso, '64223', '7500000'); // 75% warning (custom warningPct: 70)
    await postExpense(orgA, entityA2, todayIso, '64217', '4500000'); // 90% warning (entity A2 only)

    const alertsA1 = await worker.execute<FlowBudgetAlertCandidate[]>(
      'finance.flow.budget_alerts',
      { legalEntityId: entityA1, month: currentMonth, minThreshold: 'warning', limit: 25 },
      { orgId: orgA, actor: asSystem },
    );
    expect(alertsA1.map((a) => `${a.category}:${a.status}:${a.thresholdBucket}`).sort()).toEqual([
      'ads:warning:t80',
      'rent:over:t100',
      'saas_software:warning:t80',
    ]);
    for (const row of alertsA1) {
      expect(row.legalEntityId).toBe(entityA1);
      expect(Object.keys(row)).not.toContain('partyName');
      expect(Object.keys(row)).not.toContain('taxCode');
      expect(Object.keys(row)).not.toContain('label');
    }

    const alertsOverOnly = await worker.execute<FlowBudgetAlertCandidate[]>(
      'finance.flow.budget_alerts',
      { legalEntityId: entityA1, month: currentMonth, minThreshold: 'over', limit: 25 },
      { orgId: orgA, actor: asSystem },
    );
    expect(alertsOverOnly).toHaveLength(1);
    expect(alertsOverOnly[0]?.category).toBe('rent');

    // Cross-tenant isolation: org B sees zero alerts from org A.
    const alertsB = await worker.execute<FlowBudgetAlertCandidate[]>(
      'finance.flow.budget_alerts',
      { month: currentMonth, minThreshold: 'warning', limit: 25 },
      { orgId: orgB, actor: asSystem },
    );
    expect(alertsB).toHaveLength(0);

    // Install starter template scoped to entityA1 and run sweep + synchronous AI-off dispatch.
    const flow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'expense_budget_threshold_alert', enable: true, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(flow.status).toBe('enabled');

    const sweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep.candidates).toHaveLength(3);
    expect(sweep.candidates.every((c) => c.rawPayload.legalEntityId === entityA1)).toBe(true);

    // Custom warningPct: 70 must succeed (never skipped as CONDITIONS_NOT_MET) and include structured detail in notification.
    const saasCandidate = sweep.candidates.find((c) => c.rawPayload.category === 'saas_software')!;
    const saasDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: saasCandidate.triggerEventId,
        triggerEventType: saasCandidate.triggerEventType,
        idempotencyKey: saasCandidate.idempotencyKey,
        rawPayload: saasCandidate.rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(saasDispatch.status).toBe('succeeded');
    await admin(async (c) => {
      const notices = await c.query<{ detail: Record<string, string> }>(
        `SELECT detail FROM ludy_kernel.notification WHERE org_id = $1 AND detail->>'runId' = $2`,
        [orgA, saasDispatch.runId],
      );
      expect(notices.rows[0]?.detail).toMatchObject({
        category: 'saas_software',
        status: 'warning',
        percentUsed: '75.0',
        month: currentMonth,
        threshold: '70',
      });
      // Default AI-off fallback must not duplicate the localized base notice.
      expect(notices.rows[0]?.detail.summary).toBeUndefined();
    });

    const candidate = sweep.candidates.find((c) => c.rawPayload.category === 'ads')!;
    const dispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: candidate.triggerEventId,
        triggerEventType: candidate.triggerEventType,
        idempotencyKey: candidate.idempotencyKey,
        rawPayload: candidate.rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(dispatch.status).toBe('succeeded');

    await admin(async (c) => {
      const steps = await c.query<{ execution_mode: string; output_summary: { summary?: string } }>(
        `SELECT execution_mode, output_summary FROM ludy_kernel.automation_flow_step_run WHERE org_id = $1 AND run_id = $2 ORDER BY step_index`,
        [orgA, dispatch.runId],
      );
      expect(steps.rows[0]?.execution_mode).toBe('ai_fallback');
      expect(steps.rows[0]?.output_summary.summary).toContain('85.0%');
      expect(steps.rows[0]?.output_summary.summary).toContain('80%');
      expect(steps.rows[1]?.execution_mode).toBe('auto_executed');
    });

    // Cross-entity candidate cannot be read when flow is scoped to entityA2.
    const crossFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Entity A2 alert',
        triggerType: 'schedule',
        triggerEvent: 'finance.expense_budget.threshold_crossed',
        legalEntityId: entityA2,
        steps: [{ id: 'n1', kind: 'action', actionType: 'kernel.notification.dispatch', config: {} }],
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    await app.execute('kernel.flow.enable', { flowId: crossFlow.id }, { orgId: orgA, actor: asUser(ownerA) });
    const blocked = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: crossFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.expense_budget.threshold_crossed',
        rawPayload: candidate.rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(blocked.status).toBe('blocked');
    expect(blocked.reasonCode).toBe('RECORD_UNREADABLE');
  });

  it('queues proposal-only recurring voucher drafts via finance.flow.prepare_voucher, never auto-posts, and prevents duplicates', async () => {
    const dueTpl = await app.execute<{ id: string }>(
      'finance.recurring_expense_template.set',
      {
        legalEntityId: entityA1,
        label: 'Thuê văn phòng Q4',
        category: 'rent',
        voucherType: 'bank_debit',
        amount: '15000000',
        expenseAccount: '64227',
        cashAccount: '1121',
        dayOfMonth: 1,
        active: true,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    await app.execute(
      'finance.recurring_expense_template.set',
      {
        legalEntityId: entityA2,
        label: 'Internet chi nhánh A2',
        category: 'utilities',
        voucherType: 'bank_debit',
        amount: '1000000',
        expenseAccount: '64227',
        cashAccount: '1121',
        dayOfMonth: 1,
        active: true,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const candidatesA1 = await worker.execute<FlowRecurringExpenseCandidate[]>(
      'finance.flow.recurring_candidates',
      { legalEntityId: entityA1, month: currentMonth, asOfDate: todayIso, limit: 25 },
      { orgId: orgA, actor: asSystem },
    );
    expect(candidatesA1).toHaveLength(1);
    expect(candidatesA1[0]?.templateId).toBe(dueTpl.id);
    expect(candidatesA1[0]?.description).toBe(`Chi phí định kỳ: Thuê văn phòng Q4 (${currentMonth})`);

    const candidatesB = await worker.execute<FlowRecurringExpenseCandidate[]>(
      'finance.flow.recurring_candidates',
      { legalEntityId: entityB1, month: currentMonth, asOfDate: todayIso, limit: 25 },
      { orgId: orgB, actor: asSystem },
    );
    expect(candidatesB).toHaveLength(0);

    const flow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'recurring_expense_due_voucher_draft', enable: true, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(flow.status).toBe('enabled');

    const sweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep.candidates).toHaveLength(1);

    const cand = sweep.candidates[0]!;
    const dispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: cand.triggerEventType,
        idempotencyKey: cand.idempotencyKey,
        rawPayload: cand.rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(dispatch.status).toBe('waiting_approval');
    expect(dispatch.proposalsEnqueued).toHaveLength(1);

    const proposalId = dispatch.proposalsEnqueued[0]!;
    await admin(async (c) => {
      const prop = await c.query<{ command: string; status: string; legal_entity_id: string }>(
        `SELECT command, status, legal_entity_id FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
        [orgA, proposalId],
      );
      expect(prop.rows[0]).toEqual({
        command: 'finance.voucher.record',
        status: 'pending',
        legal_entity_id: entityA1,
      });

      const vouchers = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_finance.cash_voucher WHERE org_id = $1`,
        [orgA],
      );
      expect(vouchers.rows[0]?.n).toBe(0);

      const gens = await c.query<{ template_id: string; proposal_id: string; period_ym: string }>(
        `SELECT template_id, proposal_id, period_ym FROM ludy_finance.recurring_expense_generation WHERE org_id = $1 AND template_id = $2`,
        [orgA, dueTpl.id],
      );
      expect(gens.rows).toEqual([
        { template_id: dueTpl.id, proposal_id: proposalId, period_ym: currentMonth },
      ]);
    });

    // Once queued, recurring_candidates excludes the template for the same month.
    const afterCandidates = await worker.execute<FlowRecurringExpenseCandidate[]>(
      'finance.flow.recurring_candidates',
      { legalEntityId: entityA1, month: currentMonth, asOfDate: todayIso, limit: 25 },
      { orgId: orgA, actor: asSystem },
    );
    expect(afterCandidates).toHaveLength(0);

    // Cross-month leadDays boundary using a fixed future date that cannot collide with currentMonth.
    const crossMonth = await worker.execute<FlowRecurringExpenseCandidate[]>(
      'finance.flow.recurring_candidates',
      { legalEntityId: entityA1, asOfDate: '2031-12-29', leadDays: 5, limit: 25 },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossMonth.some((c) => c.templateId === dueTpl.id && c.month === '2032-01' && c.voucherDate === '2032-01-01')).toBe(true);

    // Grace period check: on the 2nd of a month, an ungenerated day-31 template from the previous month is still surfaced.
    const endOfMonthTpl = await app.execute<{ id: string }>(
      'finance.recurring_expense_template.set',
      {
        legalEntityId: entityA1,
        label: 'Phí vận hành cuối tháng',
        category: 'office_other',
        voucherType: 'bank_debit',
        amount: '2000000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 31,
        active: true,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const graceCandidates = await worker.execute<FlowRecurringExpenseCandidate[]>(
      'finance.flow.recurring_candidates',
      { legalEntityId: entityA1, asOfDate: '2032-02-02', leadDays: 0, limit: 25 },
      { orgId: orgA, actor: asSystem },
    );
    expect(graceCandidates.some((c) => c.templateId === endOfMonthTpl.id && c.month === '2032-01' && c.voucherDate === '2032-01-31')).toBe(true);

    // Negative grace check 1: a day-5 template from the previous month is older than the 5-day window and must NOT backfill.
    const day5Tpl = await app.execute<{ id: string }>(
      'finance.recurring_expense_template.set',
      {
        legalEntityId: entityA1,
        label: 'Phí ngày 5 tháng trước',
        category: 'office_other',
        voucherType: 'bank_debit',
        amount: '500000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 5,
        active: true,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const graceCheckNoDay5 = await worker.execute<FlowRecurringExpenseCandidate[]>(
      'finance.flow.recurring_candidates',
      { legalEntityId: entityA1, asOfDate: '2032-02-02', leadDays: 0, limit: 25 },
      { orgId: orgA, actor: asSystem },
    );
    expect(graceCheckNoDay5.some((c) => c.templateId === day5Tpl.id && c.month === '2032-01')).toBe(false);

    // Negative grace check 2: never backfill bills before the flow's enabledSinceDate or template created_at.
    const graceBlockedByEnabled = await worker.execute<FlowRecurringExpenseCandidate[]>(
      'finance.flow.recurring_candidates',
      { legalEntityId: entityA1, asOfDate: '2032-02-02', enabledSinceDate: '2032-02-01', leadDays: 0, limit: 25 },
      { orgId: orgA, actor: asSystem },
    );
    expect(graceBlockedByEnabled.some((c) => c.templateId === endOfMonthTpl.id && c.month === '2032-01')).toBe(false);

    // Daily retry backoff test using a dedicated due template: a failed run 1h ago suppresses immediate retry,
    // while the same failed run aged past 24h yields :r1.
    const retryTpl = await app.execute<{ id: string }>(
      'finance.recurring_expense_template.set',
      {
        legalEntityId: entityA1,
        label: 'Phí thử nghiệm retry',
        category: 'office_other',
        voucherType: 'bank_debit',
        amount: '300000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 1,
        active: true,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const retryKeyBase = `sched:${flow.id}:rec:${retryTpl.id.replace(/-/g, '').toLowerCase()}:${currentMonth}`;
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_run (
           org_id, flow_id, flow_version, trigger_event_id, trigger_event_type, idempotency_key,
           causation_root_event_id, acting_user_id, status, reason_code, started_at, finished_at
         ) VALUES (
           $1, $2, 1, $3, 'finance.recurring_expense.due', $4,
           $3, $5, 'failed', 'PERIOD_LOCKED', pg_catalog.now() - interval '1 hour', pg_catalog.now() - interval '1 hour'
         )`,
        [orgA, flow.id, randomUUID(), retryKeyBase, ownerA],
      );
    });
    const sweepRecentFail = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweepRecentFail.candidates.some((c) => c.idempotencyKey.startsWith(retryKeyBase))).toBe(false);

    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.automation_flow_run
            SET started_at = pg_catalog.now() - interval '25 hours',
                finished_at = pg_catalog.now() - interval '25 hours'
          WHERE org_id = $1 AND flow_id = $2 AND idempotency_key = $3`,
        [orgA, flow.id, retryKeyBase],
      );
    });
    const sweepRetryDue = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweepRetryDue.candidates.some((c) => c.idempotencyKey === `${retryKeyBase}:r1`)).toBe(true);

    // Direct duplicate dispatch with a fresh triggerEventId is refused without incrementing consecutive_fails.
    const dupDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.recurring_expense.due',
        rawPayload: cand.rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(dupDispatch.proposalsEnqueued).toHaveLength(0);
    expect(dupDispatch.reasonCode).toBe('RECURRING_ALREADY_GENERATED');
    await admin(async (c) => {
      const f = await c.query<{ consecutive_fails: number }>(
        `SELECT consecutive_fails FROM ludy_kernel.automation_flow WHERE org_id = $1 AND id = $2`,
        [orgA, flow.id],
      );
      expect(f.rows[0]?.consecutive_fails).toBe(0);
    });
  });
});
