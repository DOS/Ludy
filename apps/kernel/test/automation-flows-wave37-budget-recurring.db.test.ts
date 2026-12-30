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
  let appDb: ReturnType<typeof createDb>;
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
    appDb = appBuilt.db;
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
      { legalEntityId: entityA1, month: currentMonth, category: 'ads', budgetAmount: '10000000', warningPct: 70 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    await app.execute(
      'finance.expense_budget.set',
      { legalEntityId: entityA1, month: currentMonth, category: 'office_other', budgetAmount: '20000000' },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    await app.execute(
      'finance.expense_budget.set',
      { legalEntityId: entityA2, month: currentMonth, category: 'ads', budgetAmount: '5000000' },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    await postExpense(orgA, entityA1, todayIso, '6421', '7500000'); // 75% warning (custom warningPct: 70)
    await postExpense(orgA, entityA1, todayIso, '6422', '21000000'); // 105% over
    await postExpense(orgA, entityA2, todayIso, '6421', '4500000'); // 90% warning (entity A2 only)

    const alertsA1 = await worker.execute<FlowBudgetAlertCandidate[]>(
      'finance.flow.budget_alerts',
      { legalEntityId: entityA1, month: currentMonth, minThreshold: 'warning', limit: 25 },
      { orgId: orgA, actor: asSystem },
    );
    expect(alertsA1.map((a) => `${a.category}:${a.status}:${a.thresholdBucket}`).sort()).toEqual([
      'ads:warning:t80',
      'office_other:over:t100',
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
    expect(alertsOverOnly[0]?.category).toBe('office_other');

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
    expect(sweep.candidates).toHaveLength(2);
    expect(sweep.candidates.every((c) => c.rawPayload.legalEntityId === entityA1)).toBe(true);

    // Custom warningPct: 70 must succeed (never skipped as CONDITIONS_NOT_MET), record deterministic fallback,
    // and include structured detail in notification without duplicating the base notice.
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
      const notices = await c.query<{ detail: Record<string, string> }>(
        `SELECT detail FROM ludy_kernel.notification WHERE org_id = $1 AND detail->>'runId' = $2`,
        [orgA, dispatch.runId],
      );
      expect(notices.rows[0]?.detail).toMatchObject({
        category: 'ads',
        status: 'warning',
        percentUsed: '75.0',
        month: currentMonth,
        threshold: '70',
      });
      // Default AI-off fallback must not duplicate the localized base notice.
      expect(notices.rows[0]?.detail.summary).toBeUndefined();

      const steps = await c.query<{ execution_mode: string; output_summary: { summary?: string } }>(
        `SELECT execution_mode, output_summary FROM ludy_kernel.automation_flow_step_run WHERE org_id = $1 AND run_id = $2 ORDER BY step_index`,
        [orgA, dispatch.runId],
      );
      expect(steps.rows[0]?.execution_mode).toBe('ai_fallback');
      expect(steps.rows[0]?.output_summary.summary).toContain('75.0%');
      expect(steps.rows[0]?.output_summary.summary).toContain('70%');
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
        category: 'office_other',
        voucherType: 'bank_debit',
        amount: '15000000',
        expenseAccount: '6422',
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
        category: 'office_other',
        voucherType: 'bank_debit',
        amount: '1000000',
        expenseAccount: '6422',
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

  it('adds cumulative recurring template editors into proposal.authors for scheduled flow SoD (#13776)', async () => {
    const owner = await upsertIdentity(appDb, {
      issuer: 'flows-w37',
      subject: randomUUID(),
      email: `owner-sod-${randomUUID().slice(0, 8)}@w37.test`,
      name: 'Owner SoD',
    });
    const adminA = await upsertIdentity(appDb, {
      issuer: 'flows-w37',
      subject: randomUUID(),
      email: `admin-a-sod-${randomUUID().slice(0, 8)}@w37.test`,
      name: 'Admin A SoD',
    });
    const adminB = await upsertIdentity(appDb, {
      issuer: 'flows-w37',
      subject: randomUUID(),
      email: `admin-b-sod-${randomUUID().slice(0, 8)}@w37.test`,
      name: 'Admin B SoD',
    });
    const sodOrg = (await createOrg(app, asUser(owner), 'Công ty SoD Flow')).orgId;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'admin')`,
        [sodOrg, adminA, adminB],
      ),
    );
    const sodEntity = await admin(
      async (c) => (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`, [sodOrg])).rows[0]!.id,
    );

    // Owner creates the template and enables the scheduled flow; adminA later edits the template.
    const tpl = await app.execute<{ id: string }>(
      'finance.recurring_expense_template.set',
      {
        legalEntityId: sodEntity,
        label: 'Thuê kho trung tâm',
        category: 'rent',
        voucherType: 'bank_debit',
        amount: '12000000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 1,
        active: true,
      },
      { orgId: sodOrg, actor: asUser(owner) },
    );
    await app.execute(
      'finance.recurring_expense_template.set',
      {
        id: tpl.id,
        legalEntityId: sodEntity,
        label: 'Thuê kho trung tâm (cập nhật)',
        category: 'rent',
        voucherType: 'bank_debit',
        amount: '14000000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 1,
        active: true,
      },
      { orgId: sodOrg, actor: asUser(adminA) },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'recurring_expense_due_voucher_draft', enable: true, legalEntityId: sodEntity },
      { orgId: sodOrg, actor: asUser(owner) },
    );
    const sweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: sodOrg, actor: asSystem },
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
      { orgId: sodOrg, actor: asSystem },
    );
    expect(dispatch.status).toBe('waiting_approval');
    const proposalId = dispatch.proposalsEnqueued[0]!;

    // proposal.authors must carry both owner (flow/template author) and adminA (later template editor).
    const authorIds = await admin(async (c) => {
      const r = await c.query<{ authors: Array<{ type: string; id?: string }>; template_editor_ids: string[] }>(
        `SELECT p.authors, g.template_editor_ids
           FROM ludy_kernel.proposal p
           JOIN ludy_finance.recurring_expense_generation g ON g.org_id = p.org_id AND g.proposal_id = p.id
          WHERE p.org_id = $1 AND p.id = $2`,
        [sodOrg, proposalId],
      );
      return {
        userAuthors: (r.rows[0]?.authors ?? []).filter((a) => a.type === 'user' && a.id).map((a) => a.id as string),
        templateEditors: r.rows[0]?.template_editor_ids ?? [],
      };
    });
    expect(authorIds.userAuthors).toContain(owner);
    expect(authorIds.userAuthors).toContain(adminA);
    expect(authorIds.userAuthors).not.toContain(adminB);
    expect(authorIds.templateEditors).toEqual([owner, adminA]);

    // Neither owner nor adminA can approve while adminB remains an eligible independent approver.
    await expect(
      app.execute(
        'kernel.proposal.approve',
        { id: proposalId, revision: 1 },
        { orgId: sodOrg, actor: asUser(adminA), idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });
    await expect(
      app.execute(
        'kernel.proposal.approve',
        { id: proposalId, revision: 1 },
        { orgId: sodOrg, actor: asUser(owner), idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });

    // Independent approver adminB approves and posts the voucher.
    await app.execute(
      'kernel.proposal.approve',
      { id: proposalId, revision: 1 },
      { orgId: sodOrg, actor: asUser(adminB), idempotencyKey: randomUUID() },
    );
    const posted = await admin((c) =>
      c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_finance.cash_voucher WHERE org_id = $1 AND proposal_id = $2`, [sodOrg, proposalId]),
    );
    expect(posted.rows[0]?.n).toBe(1);

    // Solo-owner SME org keeps self_approved ergonomics on scheduled recurring flow drafts.
    const soloOwner = await upsertIdentity(appDb, {
      issuer: 'flows-w37',
      subject: randomUUID(),
      email: `solo-sod-${randomUUID().slice(0, 8)}@w37.test`,
      name: 'Solo Owner SoD',
    });
    const soloOrg = (await createOrg(app, asUser(soloOwner), 'Cửa hàng Solo Flow')).orgId;
    const soloEntity = await admin(
      async (c) => (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`, [soloOrg])).rows[0]!.id,
    );
    await app.execute(
      'finance.recurring_expense_template.set',
      {
        legalEntityId: soloEntity,
        label: 'Thuê mặt bằng nhỏ',
        category: 'rent',
        voucherType: 'bank_debit',
        amount: '5000000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 1,
        active: true,
      },
      { orgId: soloOrg, actor: asUser(soloOwner) },
    );
    const soloFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'recurring_expense_due_voucher_draft', enable: true, legalEntityId: soloEntity },
      { orgId: soloOrg, actor: asUser(soloOwner) },
    );
    const soloSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: soloFlow.id, limit: 10 },
      { orgId: soloOrg, actor: asSystem },
    );
    const soloCand = soloSweep.candidates[0]!;
    const soloDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: soloFlow.id,
        triggerEventId: soloCand.triggerEventId,
        triggerEventType: soloCand.triggerEventType,
        idempotencyKey: soloCand.idempotencyKey,
        rawPayload: soloCand.rawPayload,
      },
      { orgId: soloOrg, actor: asSystem },
    );
    await app.execute(
      'kernel.proposal.approve',
      { id: soloDispatch.proposalsEnqueued[0]!, revision: 1 },
      { orgId: soloOrg, actor: asUser(soloOwner), idempotencyKey: randomUUID() },
    );
    const soloPosted = await admin((c) =>
      c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_finance.cash_voucher WHERE org_id = $1 AND proposal_id = $2`, [soloOrg, soloDispatch.proposalsEnqueued[0]!]),
    );
    expect(soloPosted.rows[0]?.n).toBe(1);

    // Two-approver org (owner + admin): when owner enables the flow and admin edits the template, both are in
    // proposal.authors, so admin is blocked while owner can approve via owner_override.
    const twoOwner = await upsertIdentity(appDb, {
      issuer: 'flows-w37',
      subject: randomUUID(),
      email: `two-owner-sod-${randomUUID().slice(0, 8)}@w37.test`,
      name: 'Two Owner SoD',
    });
    const twoAdmin = await upsertIdentity(appDb, {
      issuer: 'flows-w37',
      subject: randomUUID(),
      email: `two-admin-sod-${randomUUID().slice(0, 8)}@w37.test`,
      name: 'Two Admin SoD',
    });
    const twoOrg = (await createOrg(app, asUser(twoOwner), 'Công ty Hai Người Flow')).orgId;
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`, [twoOrg, twoAdmin]),
    );
    const twoEntity = await admin(
      async (c) => (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`, [twoOrg])).rows[0]!.id,
    );
    const twoTpl = await app.execute<{ id: string }>(
      'finance.recurring_expense_template.set',
      {
        legalEntityId: twoEntity,
        label: 'Phí phần mềm kế toán',
        category: 'saas_software',
        voucherType: 'bank_debit',
        amount: '1500000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 1,
        active: true,
      },
      { orgId: twoOrg, actor: asUser(twoOwner) },
    );
    await app.execute(
      'finance.recurring_expense_template.set',
      {
        id: twoTpl.id,
        legalEntityId: twoEntity,
        label: 'Phí phần mềm kế toán v2',
        category: 'saas_software',
        voucherType: 'bank_debit',
        amount: '1800000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 1,
        active: true,
      },
      { orgId: twoOrg, actor: asUser(twoAdmin) },
    );
    const twoFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'recurring_expense_due_voucher_draft', enable: true, legalEntityId: twoEntity },
      { orgId: twoOrg, actor: asUser(twoOwner) },
    );
    const twoSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: twoFlow.id, limit: 10 },
      { orgId: twoOrg, actor: asSystem },
    );
    const twoCand = twoSweep.candidates[0]!;
    const twoDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: twoFlow.id,
        triggerEventId: twoCand.triggerEventId,
        triggerEventType: twoCand.triggerEventType,
        idempotencyKey: twoCand.idempotencyKey,
        rawPayload: twoCand.rawPayload,
      },
      { orgId: twoOrg, actor: asSystem },
    );
    const twoProposalId = twoDispatch.proposalsEnqueued[0]!;
    await expect(
      app.execute(
        'kernel.proposal.approve',
        { id: twoProposalId, revision: 1 },
        { orgId: twoOrg, actor: asUser(twoAdmin), idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });
    await app.execute(
      'kernel.proposal.approve',
      { id: twoProposalId, revision: 1 },
      { orgId: twoOrg, actor: asUser(twoOwner), idempotencyKey: randomUUID() },
    );
    const twoPosted = await admin((c) =>
      c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_finance.cash_voucher WHERE org_id = $1 AND proposal_id = $2`, [twoOrg, twoProposalId]),
    );
    expect(twoPosted.rows[0]?.n).toBe(1);

    // Custom flow step omitting templateId/month must STILL resolve the triggering template from automation_flow_run,
    // add its editors to proposal.authors, link recurring_expense_generation, and enforce SoD.
    const customTpl = await app.execute<{ id: string }>(
      'finance.recurring_expense_template.set',
      {
        legalEntityId: sodEntity,
        label: 'Dịch vụ chữ ký số',
        category: 'saas_software',
        voucherType: 'bank_debit',
        amount: '2100000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 1,
        active: true,
      },
      { orgId: sodOrg, actor: asUser(adminA) },
    );
    const customFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Custom recurring voucher without templateId',
        triggerType: 'schedule',
        triggerEvent: 'finance.recurring_expense.due',
        triggerConfig: {},
        conditions: { combinator: 'and', rules: [] },
        legalEntityId: sodEntity,
        steps: [
          {
            id: 's1',
            kind: 'action',
            actionType: 'finance.voucher.record',
            config: {
              payload: {
                type: '{{trigger.recurring.voucherType}}',
                date: '{{trigger.recurring.voucherDate}}',
                cashAccount: '{{trigger.recurring.cashAccount}}',
                description: '{{trigger.recurring.description}}',
                lines: [{ account: '{{trigger.recurring.expenseAccount}}', amount: '{{trigger.recurring.amount}}' }],
              },
            },
          },
        ],
      },
      { orgId: sodOrg, actor: asUser(owner) },
    );
    await app.execute(
      'kernel.flow.enable',
      { flowId: customFlow.id },
      { orgId: sodOrg, actor: asUser(owner) },
    );
    const customSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: customFlow.id, limit: 10 },
      { orgId: sodOrg, actor: asSystem },
    );
    const customCand = customSweep.candidates.find((c) => c.idempotencyKey.includes(customTpl.id.replace(/-/g, '').toLowerCase()));
    expect(customCand).toBeDefined();
    const customDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: customFlow.id,
        triggerEventId: customCand!.triggerEventId,
        triggerEventType: customCand!.triggerEventType,
        idempotencyKey: customCand!.idempotencyKey,
        rawPayload: customCand!.rawPayload,
      },
      { orgId: sodOrg, actor: asSystem },
    );
    expect(customDispatch.status).toBe('waiting_approval');
    const customProposalId = customDispatch.proposalsEnqueued[0]!;
    const customAuthors = await admin(async (c) => {
      const r = await c.query<{ authors: Array<{ type: string; id?: string }>; template_id: string | null }>(
        `SELECT p.authors, g.template_id
           FROM ludy_kernel.proposal p
           JOIN ludy_finance.recurring_expense_generation g ON g.org_id = p.org_id AND g.proposal_id = p.id
          WHERE p.org_id = $1 AND p.id = $2`,
        [sodOrg, customProposalId],
      );
      return {
        userAuthors: (r.rows[0]?.authors ?? []).filter((a) => a.type === 'user' && a.id).map((a) => a.id as string),
        templateId: r.rows[0]?.template_id ?? null,
      };
    });
    expect(customAuthors.templateId).toBe(customTpl.id);
    expect(customAuthors.userAuthors).toContain(adminA);
    expect(customAuthors.userAuthors).toContain(owner);
    await expect(
      app.execute(
        'kernel.proposal.approve',
        { id: customProposalId, revision: 1 },
        { orgId: sodOrg, actor: asUser(adminA), idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });

    // Multi-voucher custom recurring flow (two finance.voucher.record steps in one run):
    // step 2 must NOT be blocked by step 1's proposal from the same flowRunId, and both inherit template editors.
    const splitTpl = await app.execute<{ id: string }>(
      'finance.recurring_expense_template.set',
      {
        legalEntityId: sodEntity,
        label: 'Hợp đồng chia 2 kỳ',
        category: 'office_other',
        voucherType: 'bank_debit',
        amount: '3000000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 1,
        active: true,
      },
      { orgId: sodOrg, actor: asUser(adminA) },
    );
    const splitFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Split recurring vouchers',
        triggerType: 'schedule',
        triggerEvent: 'finance.recurring_expense.due',
        triggerConfig: {},
        conditions: { combinator: 'and', rules: [] },
        legalEntityId: sodEntity,
        steps: [
          {
            id: 's1',
            kind: 'action',
            actionType: 'finance.voucher.record',
            config: {
              payload: {
                type: '{{trigger.recurring.voucherType}}',
                date: '{{trigger.recurring.voucherDate}}',
                cashAccount: '{{trigger.recurring.cashAccount}}',
                description: 'Kỳ 1',
                lines: [{ account: '{{trigger.recurring.expenseAccount}}', amount: '1000000' }],
              },
            },
          },
          {
            id: 's2',
            kind: 'action',
            actionType: 'finance.voucher.record',
            config: {
              payload: {
                type: '{{trigger.recurring.voucherType}}',
                date: '{{trigger.recurring.voucherDate}}',
                cashAccount: '{{trigger.recurring.cashAccount}}',
                description: 'Kỳ 2',
                lines: [{ account: '{{trigger.recurring.expenseAccount}}', amount: '2000000' }],
              },
            },
          },
        ],
      },
      { orgId: sodOrg, actor: asUser(owner) },
    );
    await app.execute(
      'kernel.flow.enable',
      { flowId: splitFlow.id },
      { orgId: sodOrg, actor: asUser(owner) },
    );
    const splitSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: splitFlow.id, limit: 10 },
      { orgId: sodOrg, actor: asSystem },
    );
    const splitCand = splitSweep.candidates.find((c) => c.idempotencyKey.includes(splitTpl.id.replace(/-/g, '').toLowerCase()));
    expect(splitCand).toBeDefined();
    const splitDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: splitFlow.id,
        triggerEventId: splitCand!.triggerEventId,
        triggerEventType: splitCand!.triggerEventType,
        idempotencyKey: splitCand!.idempotencyKey,
        rawPayload: splitCand!.rawPayload,
      },
      { orgId: sodOrg, actor: asSystem },
    );
    expect(splitDispatch.status).toBe('waiting_approval');
    expect(splitDispatch.proposalsEnqueued).toHaveLength(2);
    for (const pid of splitDispatch.proposalsEnqueued) {
      await expect(
        app.execute(
          'kernel.proposal.approve',
          { id: pid, revision: 1 },
          { orgId: sodOrg, actor: asUser(adminA), idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });
    }
  });
});
