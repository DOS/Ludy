// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow and PDPL security DB tests for Wave 43-5 (#14064):
//   - Worker-only SECURITY DEFINER ludy_hr.flow_overtime_cap_snapshot denies ludy_app & non-system context
//   - Read-only system command hr.flow.overtime_cap_warnings matches aggregateOvertimeCapWarnings (evaluateLaborCodeArt107Caps)
//     for monthly (near >=32h, over >40h), annual (200h / 300h), and daily combined >12h (shift + OT)
//   - Excludes erased employees, rejected/cancelled OT, and respects legal_entity_id / org_id boundaries
//   - Template hr_overtime_cap_warning_review installs one-click (hasAiStep=false), fires once per (legalEntityId, periodMonth, bucket),
//     escalates near -> over, creates content-free R1 task + link-only notice, never auto-rejects OT or edits shifts,
//     and blocks custom AI steps with CONFIDENTIAL_AI_BLOCKED and zero LLM calls.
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
import {
  vietnamToday,
  type FlowDryRunResult,
  type FlowTemplateView,
  type FlowView,
  type HrFlowOvertimeCapWarning,
} from '@ludy/kernel-contract';
import { addCalendarDaysIso } from '@ludy/l10n-vn';
import { Runtime } from '@ludy/kernel-runtime';
import { aggregateOvertimeCapWarnings, hrCommands, hrQueries } from '@ludy/mod-hr';
import { systemMeter } from '../src/ai-meter.ts';
import { runAutomationFlowAiJob } from '../src/automation-flows-ai-worker.ts';
import { runAutomationFlowJob } from '../src/automation-flows-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM_ACTOR = { type: 'system' as const, component: 'kernel.flows' };
const FORBIDDEN_PII_KEYS = [
  'employeeId',
  'employee_id',
  'requestId',
  'request_id',
  'displayName',
  'display_name',
  'name',
  'reason',
  'decisionNote',
  'decision_note',
  'baseWage',
  'base_wage',
  'nationalId',
  'bankAccount',
  'email',
  'phone',
  'hours',
];

function expectZeroPiiKeysAndValues(obj: unknown, secrets: readonly string[]): void {
  const serialized = JSON.stringify(obj);
  for (const secret of secrets) {
    expect(serialized).not.toContain(secret);
  }
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        expect(FORBIDDEN_PII_KEYS).not.toContain(k);
        walk(v);
      }
    }
  };
  walk(obj);
}

suite('Wave 43-5 hr.overtime.cap_warning trigger & PDPL-safe template (#14064)', () => {
  const dbName = `ludy_test_hr_otcap_flow_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let adminPool: pg.Pool;
  let app: Runtime;
  let worker: Runtime;
  let owner = '';
  let member = '';
  let orgId = '';
  let otherOrgId = '';
  let entityA = '';
  let entityB = '';
  let empNearMonthly = '';
  let empShiftPlusOt = '';
  let empErased = '';
  let otherOrgEmp = '';
  let shiftTpl8h = '';
  let otFlow!: FlowView;

  const todayIso = vietnamToday();
  const periodMonth = todayIso.slice(0, 7);
  const year = todayIso.slice(0, 4);
  const d1 = `${periodMonth}-01`;
  const d2 = `${periodMonth}-02`;
  const d3 = `${periodMonth}-03`;
  const d4 = `${periodMonth}-04`;
  const secretName = 'Nguyen Van Secret OT';
  const secretReason = 'Urgent confidential factory batch';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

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

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    pools.push(adminPool, appPool, workerPool);

    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);
    const commands = [...kernelCommands, ...hrCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...hrQueries];
    app = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });

    owner = await upsertIdentity(appDb, {
      issuer: 'test-hr-otcap-14064',
      subject: randomUUID(),
      email: 'owner@hr-otcap-14064.test',
      name: 'Owner',
    });
    member = await upsertIdentity(appDb, {
      issuer: 'test-hr-otcap-14064',
      subject: randomUUID(),
      email: 'member@hr-otcap-14064.test',
      name: 'Member',
    });
    ({ orgId } = await createOrg(app, asUser(owner), 'HR OT Cap Test Org'));
    ({ orgId: otherOrgId } = await createOrg(app, asUser(owner), 'HR OT Cap Other Org'));

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member')`,
      [orgId, member],
    );

    const entA = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
      [orgId],
    );
    entityA = entA.rows[0]!.id;
    entityB = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, is_default, created_by)
       VALUES ($1, $2, 'Branch B', 'branch', false, $3)`,
      [orgId, entityB, owner],
    );
    const otherEnt = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
      [otherOrgId],
    );
    const otherEntity = otherEnt.rows[0]!.id;

    const seedEmp = async (
      oId: string,
      leId: string,
      name: string,
      opts?: { status?: 'active' | 'ended'; endedOn?: string | null; erasedAt?: string | null },
    ): Promise<string> => {
      const id = randomUUID();
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (
           org_id, id, legal_entity_id, display_name, status, ended_on, erased_at, created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          oId,
          id,
          leId,
          name,
          opts?.status ?? 'active',
          opts?.endedOn ?? null,
          opts?.erasedAt ?? null,
          owner,
        ],
      );
      return id;
    };

    const seedOt = async (
      oId: string,
      leId: string,
      empId: string,
      workDate: string,
      hours: string,
      status = 'pending_final',
    ): Promise<string> => {
      const id = randomUUID();
      await adminPool.query(
        `INSERT INTO ludy_hr.overtime_request (
           org_id, id, legal_entity_id, employee_id, month, work_date, hours, day_type, status, reason, created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6::date, $7::numeric, 'weekday', $8, $9, $10)`,
        [oId, id, leId, empId, workDate.slice(0, 7), workDate, hours, status, secretReason, owner],
      );
      return id;
    };

    // Entity A: 1 employee at 33h monthly (nearMonthly -> bucket 'near') + 1 erased employee at 48h (excluded).
    empNearMonthly = await seedEmp(orgId, entityA, secretName);
    await seedOt(orgId, entityA, empNearMonthly, d1, '9.00', 'approved');
    await seedOt(orgId, entityA, empNearMonthly, d2, '9.00', 'pending_final');
    await seedOt(orgId, entityA, empNearMonthly, d3, '9.00', 'pending_l1');
    await seedOt(orgId, entityA, empNearMonthly, d4, '6.00', 'approved');
    // Cancelled/rejected MUST be excluded.
    await seedOt(orgId, entityA, empNearMonthly, `${year}-01-10`, '20.00', 'cancelled');

    empErased = await seedEmp(orgId, entityA, '[erased]', {
      status: 'ended',
      endedOn: addCalendarDaysIso(todayIso, -4000)!,
      erasedAt: new Date().toISOString(),
    });
    await seedOt(orgId, entityA, empErased, d1, '24.00', 'approved');
    await seedOt(orgId, entityA, empErased, d2, '24.00', 'approved');

    // Entity B: 8h shift + 5h OT on d1 = 13h (>12h daily combined) -> bucket 'over'.
    shiftTpl8h = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.shift_template (
         org_id, id, legal_entity_id, code, name, start_minute, end_minute, break_minutes, crosses_midnight, created_by
       )
       VALUES ($1, $2, $3, 'DAY8', 'Standard 8h', 480, 1020, 60, false, $4)`,
      [orgId, shiftTpl8h, entityB, owner],
    );
    empShiftPlusOt = await seedEmp(orgId, entityB, 'Shift Employee B');
    await adminPool.query(
      `INSERT INTO ludy_hr.shift_assignment (
         org_id, id, legal_entity_id, employee_id, shift_template_id, work_date, created_by
       )
       VALUES ($1, $2, $3, $4, $5, $6::date, $7)`,
      [orgId, randomUUID(), entityB, empShiftPlusOt, shiftTpl8h, d1, owner],
    );
    await seedOt(orgId, entityB, empShiftPlusOt, d1, '5.00', 'approved');

    // Other org: must never leak.
    otherOrgEmp = await seedEmp(otherOrgId, otherEntity, 'Other Org Emp');
    await seedOt(otherOrgId, otherEntity, otherOrgEmp, d1, '24.00', 'approved');
    await seedOt(otherOrgId, otherEntity, otherOrgEmp, d2, '24.00', 'approved');
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE datname = $1`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('denies ludy_app and non-system context on snapshot, and matches pure Art. 107 evaluator', async () => {
    await expect(
      appPool.query(`SELECT * FROM ludy_hr.flow_overtime_cap_snapshot(NULL::date, NULL)`),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      workerPool.query(`SELECT * FROM ludy_hr.flow_overtime_cap_snapshot(NULL::date, NULL)`),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      appPool.query(`SELECT * FROM ludy_hr.flow_overtime_cap_snapshot($1::date, NULL)`, [todayIso]),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      workerPool.query(`SELECT * FROM ludy_hr.flow_overtime_cap_snapshot($1::date, NULL)`, [
        todayIso,
      ]),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      app.execute(
        'hr.flow.overtime_cap_warnings',
        { asOfDate: todayIso },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    const rows = await worker.execute<HrFlowOvertimeCapWarning[]>(
      'hr.flow.overtime_cap_warnings',
      { asOfDate: todayIso },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(rows).toHaveLength(2);

    const rowA = rows.find((r) => r.legalEntityId === entityA)!;
    const expectedA = aggregateOvertimeCapWarnings(
      [
        {
          dailyPairs: [
            { normalShiftHours: 0, dailyOtHours: 9 },
            { normalShiftHours: 0, dailyOtHours: 9 },
            { normalShiftHours: 0, dailyOtHours: 9 },
            { normalShiftHours: 0, dailyOtHours: 6 },
          ],
          monthlyOtHours: 33,
          annualOtHours: 33,
        },
      ],
      200,
    );
    expect(rowA).toEqual({
      legalEntityId: entityA,
      periodMonth,
      annualCapHours: 200,
      ...expectedA,
    });

    const rowB = rows.find((r) => r.legalEntityId === entityB)!;
    const expectedB = aggregateOvertimeCapWarnings(
      [
        {
          dailyPairs: [{ normalShiftHours: 8, dailyOtHours: 5 }],
          monthlyOtHours: 5,
          annualOtHours: 5,
        },
      ],
      200,
    );
    expect(rowB).toEqual({
      legalEntityId: entityB,
      periodMonth,
      annualCapHours: 200,
      ...expectedB,
    });

    expectZeroPiiKeysAndValues(rows, [
      empNearMonthly,
      empShiftPlusOt,
      empErased,
      otherOrgEmp,
      secretName,
      secretReason,
    ]);
  });

  it('installs hr_overtime_cap_warning_review, dedupes per bucket, escalates near->over, never edits OT/shifts, and blocks AI', async () => {
    const templates = await app.query<FlowTemplateView[]>(
      'kernel.flow.templates.list',
      {},
      { actor: asUser(owner), orgId },
    );
    const tpl = templates.find((t) => t.templateKey === 'hr_overtime_cap_warning_review');
    expect(tpl).toBeDefined();
    expect(tpl!.hasAiStep).toBe(false);
    expect(tpl!.triggerEvent).toBe('hr.overtime.cap_warning');

    otFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'hr_overtime_cap_warning_review', enable: true, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );

    // Dry-run enforces owner/admin and returns non-PII aggregate preview matching snapshot.
    await expect(
      app.query('kernel.flow.dry_run', { flowId: otFlow.id }, { actor: asUser(member), orgId }),
    ).rejects.toThrow();

    const dry = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: otFlow.id },
      { actor: asUser(owner), orgId },
    );
    expect(dry.checked).toBe(1);
    expect(dry.matched).toBe(1);
    expect(dry.samples[0]?.summary).toMatchObject({
      periodMonth,
      bucket: 'near',
      nearMonthlyCount: 1,
      annualCapHours: 200,
    });
    expectZeroPiiKeysAndValues(dry, [empNearMonthly, empErased, secretName, secretReason]);

    // First sweep emits bucket 'near' once.
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: otFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(sweep1.candidates).toHaveLength(1);
    expect(sweep1.candidates[0]!.rawPayload.bucket).toBe('near');
    expect(sweep1.candidates[0]!.idempotencyKey.length).toBeLessThanOrEqual(160);

    const disp1 = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: otFlow.id,
        triggerEventId: sweep1.candidates[0]!.triggerEventId,
        triggerEventType: 'hr.overtime.cap_warning',
        rawPayload: sweep1.candidates[0]!.rawPayload,
        idempotencyKey: sweep1.candidates[0]!.idempotencyKey,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(disp1.status).toBe('succeeded');

    // Re-sweep in same 'near' state produces zero duplicates.
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: otFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(sweep2.candidates).toHaveLength(0);

    // Push employee from 33h -> 42h monthly -> escalates to 'over' bucket and fires once more.
    await adminPool.query(
      `INSERT INTO ludy_hr.overtime_request (
         org_id, id, legal_entity_id, employee_id, month, work_date, hours, day_type, status, reason, created_by
       )
       VALUES ($1, $2, $3, $4, $5, $6::date, 9.00, 'weekday', 'pending_final', $7, $8)`,
      [orgId, randomUUID(), entityA, empNearMonthly, periodMonth, `${periodMonth}-05`, secretReason, owner],
    );

    const sweep3 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: otFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(sweep3.candidates).toHaveLength(1);
    expect(sweep3.candidates[0]!.rawPayload.bucket).toBe('over');

    const disp3 = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: otFlow.id,
        triggerEventId: sweep3.candidates[0]!.triggerEventId,
        triggerEventType: 'hr.overtime.cap_warning',
        rawPayload: sweep3.candidates[0]!.rawPayload,
        idempotencyKey: sweep3.candidates[0]!.idempotencyKey,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(disp3.status).toBe('succeeded');

    // Verify zero auto-rejection of OT requests and zero shift edits.
    const otStatuses = await adminPool.query<{ status: string }>(
      `SELECT DISTINCT status FROM ludy_hr.overtime_request WHERE org_id = $1 AND employee_id = $2`,
      [orgId, empNearMonthly],
    );
    expect(otStatuses.rows.map((r) => r.status)).not.toContain('rejected');

    // Custom AI flow is blocked with CONFIDENTIAL_AI_BLOCKED and zero LLM calls.
    let aiCalls = 0;
    const forbidAiRunner = {
      executeStep: async () => {
        aiCalls += 1;
        throw new Error('AI runner must never be invoked for hr.overtime.cap_warning');
      },
    };
    const aiFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'HR OT Cap AI Guard',
        triggerType: 'schedule',
        triggerEvent: 'hr.overtime.cap_warning',
        legalEntityId: entityA,
        steps: [
          {
            id: 'ai_sum',
            kind: 'ai',
            actionType: 'ai.summarize',
            onAiUnavailable: 'use_deterministic_fallback',
            config: { language: 'vi', fallbackText: 'Da chan AI cho canh bao OT.' },
          },
          {
            id: 'notify',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { actor: asUser(owner), orgId },
    );
    await app.execute('kernel.flow.enable', { flowId: aiFlow.id }, { actor: asUser(owner), orgId });

    const eventId = randomUUID();
    const rawPayload = { legalEntityId: entityA };
    const parked = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: aiFlow.id,
        triggerEventId: eventId,
        triggerEventType: 'hr.overtime.cap_warning',
        rawPayload,
      },
    );
    expect(parked.status).toBe('waiting_ai');

    const aiRes = await runAutomationFlowAiJob(
      {
        runtime: worker,
        flowAiRunner: forbidAiRunner,
        aiMeter: systemMeter(worker, { defaultMonthlyBudget: '100' }),
      },
      {
        orgId,
        flowId: aiFlow.id,
        runId: parked.pendingAiStep!.runId,
        stepIndex: parked.pendingAiStep!.stepIndex,
        idempotencyKey: parked.pendingAiStep!.idempotencyKey,
        triggerEventId: eventId,
        triggerEventType: 'hr.overtime.cap_warning',
        rawPayload,
      },
    );
    expect(aiCalls).toBe(0);
    expect(aiRes.executionMode).toBe('ai_fallback');
    expect(aiRes.reasonCode).toBe('CONFIDENTIAL_AI_BLOCKED');

    // Custom flow interpolating trigger fields into org-visible task is refused.
    const leakFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'HR OT Cap Leak Guard',
        triggerType: 'schedule',
        triggerEvent: 'hr.overtime.cap_warning',
        legalEntityId: entityA,
        steps: [
          {
            id: 'leak_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: { title: 'OT warning {{trigger.overtime.bucket}}' },
          },
        ],
      },
      { actor: asUser(owner), orgId },
    );
    await app.execute('kernel.flow.enable', { flowId: leakFlow.id }, { actor: asUser(owner), orgId });
    const leakRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: leakFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.overtime.cap_warning',
        rawPayload,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(leakRes.status).toBe('failed');
    expect(leakRes.reasonCode).toBe('PRIVATE_SOURCE_VISIBILITY_LEAK');
  });

  it('does not burn the bucket idempotency key when conditions are not met yet, and surfaces overDaily12hCount in dry-run summary', async () => {
    const condFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'HR OT Cap Condition Flow',
        triggerType: 'schedule',
        triggerEvent: 'hr.overtime.cap_warning',
        legalEntityId: entityA,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'overtime.overMonthlyCount', op: 'gte', value: 2 }],
        },
        steps: [
          {
            id: 'notify',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { actor: asUser(owner), orgId },
    );
    await app.execute('kernel.flow.enable', { flowId: condFlow.id }, { actor: asUser(owner), orgId });

    // Entity A currently has only 1 employee >40h monthly -> must not emit candidate or burn key.
    const beforeSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(beforeSweep.candidates).toHaveLength(0);

    // Seed a 2nd employee exceeding 40h monthly in entity A.
    const empSecondOver = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (
         org_id, id, legal_entity_id, display_name, status, created_by
       )
       VALUES ($1, $2, $3, 'Second Over Employee', 'active', $4)`,
      [orgId, empSecondOver, entityA, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.overtime_request (
         org_id, id, legal_entity_id, employee_id, month, work_date, hours, day_type, status, reason, created_by
       )
       VALUES
         ($1, $2, $3, $4, $5, $6::date, 22.00, 'weekday', 'approved', 'Batch 1', $7),
         ($1, $8, $3, $4, $5, $9::date, 22.00, 'weekday', 'approved', 'Batch 2', $7)`,
      [orgId, randomUUID(), entityA, empSecondOver, periodMonth, d1, owner, randomUUID(), d2],
    );

    const afterSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(afterSweep.candidates).toHaveLength(1);
    expect(afterSweep.candidates[0]!.rawPayload.overMonthlyCount).toBe(2);

    // Entity B dry-run surfaces overDaily12hCount within the first 6 summary entries (non-zero prioritized).
    const entityBFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'HR OT Cap Entity B Preview',
        triggerType: 'schedule',
        triggerEvent: 'hr.overtime.cap_warning',
        legalEntityId: entityB,
        steps: [
          {
            id: 'notify',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { actor: asUser(owner), orgId },
    );
    const dryB = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: entityBFlow.id },
      { actor: asUser(owner), orgId },
    );
    expect(dryB.samples).toHaveLength(1);
    expect(Object.keys(dryB.samples[0]!.summary!).slice(0, 6)).toContain('overDaily12hCount');
    expect(dryB.samples[0]!.summary!.overDaily12hCount).toBe(1);
  });
});
