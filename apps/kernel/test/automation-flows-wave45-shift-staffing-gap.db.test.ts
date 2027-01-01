// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow and PDPL security DB tests for Wave 45-4 (#14191):
//   - hr.flow.shift_staffing_gaps_eval matches hr.shift.coverage.branchGaps (includeCandidates=false)
//     for criticalCount, warnCount, totalGaps, and legalEntityId
//   - Template shift_staffing_gap_review installs one-click (hasAiStep=false), fires once per
//     (legalEntityId, weekStart, bucket), escalates warn -> critical, creates content-free R1 task +
//     link-only notice, never mutates shift_assignment, and blocks custom AI steps with CONFIDENTIAL_AI_BLOCKED
//   - Custom flow interpolating confidential fields into org-visible tasks fails with PRIVATE_SOURCE_VISIBILITY_LEAK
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
  type HrFlowShiftStaffingGap,
  type HrShiftCoverageBranchGapsResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { defaultStaffingGapWeekWindow, hrCommands, hrQueries } from '@ludy/mod-hr';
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
  'displayName',
  'display_name',
  'name',
  'candidates',
  'workLocationId',
  'work_location_id',
  'workLocationName',
  'work_location_name',
  'workLocationCode',
  'work_location_code',
  'departmentId',
  'department_id',
  'departmentName',
  'department_name',
  'shiftCode',
  'shiftName',
  'nationalId',
  'bankAccount',
  'email',
  'phone',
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

suite('Wave 45-4 hr.shift.staffing_gap trigger & PDPL-safe template (#14191)', () => {
  const dbName = `ludy_hr_shiftgap_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let owner = '';
  let member = '';
  let orgId = '';
  let entityA = '';
  let entityB = '';
  let locA = '';
  let tplA = '';
  let empA = '';
  let gapFlow!: FlowView;

  const { dateFrom, dateTo } = defaultStaffingGapWeekWindow(vietnamToday());
  const secretEmployeeName = 'Tran Thi Secret Candidate';
  const secretBranchName = 'Chi nhanh Nguyen Hue Secret';
  const secretShiftName = 'Ca Sang Secret';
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
      issuer: 'test-hr-shiftgap-14191',
      subject: randomUUID(),
      email: 'owner@hr-shiftgap-14191.test',
      name: 'Owner',
    });
    member = await upsertIdentity(appDb, {
      issuer: 'test-hr-shiftgap-14191',
      subject: randomUUID(),
      email: 'member@hr-shiftgap-14191.test',
      name: 'Member',
    });
    ({ orgId } = await createOrg(app, asUser(owner), 'HR Shift Gap Test Org'));
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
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
       VALUES ($1, $2, 'Entity B Branch', 'branch', false, $3)`,
      [orgId, entityB, owner],
    );

    locA = randomUUID();
    tplA = randomUUID();
    empA = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.work_location (org_id, id, legal_entity_id, code, name, created_by)
       VALUES ($1, $2, $3, 'NH', $4, $5)`,
      [orgId, locA, entityA, secretBranchName, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.shift_template (
         org_id, id, legal_entity_id, code, name, start_minute, end_minute, break_minutes, created_by
       )
       VALUES ($1, $2, $3, 'AM', $4, 480, 1020, 60, $5)`,
      [orgId, tplA, entityA, secretShiftName, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES ($1, $2, $3, $4, 'active', $5)`,
      [orgId, empA, entityA, secretEmployeeName, owner],
    );
    // Monday (day_of_week = 1): min 1, target 2 with 1 assigned -> warn gap!
    await adminPool.query(
      `INSERT INTO ludy_hr.shift_staffing_target (
         org_id, id, legal_entity_id, work_location_id, shift_template_id, day_of_week, min_headcount, target_headcount, created_by
       )
       VALUES ($1, $2, $3, $4, $5, 1, 1, 2, $6)`,
      [orgId, randomUUID(), entityA, locA, tplA, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.shift_assignment (
         org_id, id, legal_entity_id, employee_id, work_location_id, shift_template_id, work_date, created_by
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8)`,
      [orgId, randomUUID(), entityA, empA, locA, tplA, dateFrom, owner],
    );

    // Entity B: no targets -> must return zero rows.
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

  it('matches loadBranchStaffingGaps (includeCandidates=false) parity with zero PII', async () => {
    const branchGaps = await app.query<HrShiftCoverageBranchGapsResult>(
      'hr.shift.coverage.branchGaps',
      { legalEntityId: entityA, dateFrom, dateTo, includeCandidates: false },
      { actor: asUser(owner), orgId },
    );
    const evalRows = await worker.query<HrFlowShiftStaffingGap[]>(
      'hr.flow.shift_staffing_gaps_eval',
      { legalEntityId: entityA, dateFrom, dateTo },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(evalRows).toEqual([
      {
        legalEntityId: branchGaps.legalEntityId,
        dateFrom,
        dateTo,
        criticalCount: branchGaps.criticalCount,
        warnCount: branchGaps.warnCount,
        totalGaps: branchGaps.totalGaps,
        bucket: 'warn',
      },
    ]);
    expectZeroPiiKeysAndValues(evalRows, [
      empA,
      secretEmployeeName,
      secretBranchName,
      secretShiftName,
    ]);
  });

  it('installs shift_staffing_gap_review, dedupes per bucket, escalates warn->critical, never mutates shifts, and blocks AI/leaks', async () => {
    const templates = await app.query<FlowTemplateView[]>(
      'kernel.flow.templates.list',
      {},
      { actor: asUser(owner), orgId },
    );
    const tpl = templates.find((t) => t.templateKey === 'shift_staffing_gap_review');
    expect(tpl).toBeDefined();
    expect(tpl!.hasAiStep).toBe(false);
    expect(tpl!.triggerEvent).toBe('hr.shift.staffing_gap');

    gapFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'shift_staffing_gap_review', enable: true, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );

    await expect(
      app.query('kernel.flow.dry_run', { flowId: gapFlow.id }, { actor: asUser(member), orgId }),
    ).rejects.toThrow();

    const dry = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: gapFlow.id },
      { actor: asUser(owner), orgId },
    );
    expect(dry.checked).toBe(1);
    expect(dry.matched).toBe(1);
    expect(dry.samples[0]?.summary).toMatchObject({
      dateFrom,
      dateTo,
      bucket: 'warn',
      criticalCount: 0,
      warnCount: 1,
      totalGaps: 1,
    });
    expectZeroPiiKeysAndValues(dry, [empA, secretEmployeeName, secretBranchName, secretShiftName]);

    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: gapFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(sweep1.candidates).toHaveLength(1);
    expect(sweep1.candidates[0]!.rawPayload.bucket).toBe('warn');
    expect(sweep1.candidates[0]!.idempotencyKey.length).toBeLessThanOrEqual(160);
    expectZeroPiiKeysAndValues(sweep1.candidates, [
      empA,
      secretEmployeeName,
      secretBranchName,
      secretShiftName,
    ]);

    const disp1 = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: gapFlow.id,
        triggerEventId: sweep1.candidates[0]!.triggerEventId,
        triggerEventType: 'hr.shift.staffing_gap',
        rawPayload: sweep1.candidates[0]!.rawPayload,
        idempotencyKey: sweep1.candidates[0]!.idempotencyKey,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(disp1.status).toBe('succeeded');

    // Re-sweep in same 'warn' state produces zero duplicates.
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: gapFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(sweep2.candidates).toHaveLength(0);

    // Raise Monday min_headcount from 1 -> 2 (assigned = 1 < min 2) -> escalates to 'critical' and fires once more.
    await adminPool.query(
      `UPDATE ludy_hr.shift_staffing_target SET min_headcount = 2 WHERE org_id = $1 AND legal_entity_id = $2`,
      [orgId, entityA],
    );

    const sweep3 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: gapFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(sweep3.candidates).toHaveLength(1);
    expect(sweep3.candidates[0]!.rawPayload.bucket).toBe('critical');

    const disp3 = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: gapFlow.id,
        triggerEventId: sweep3.candidates[0]!.triggerEventId,
        triggerEventType: 'hr.shift.staffing_gap',
        rawPayload: sweep3.candidates[0]!.rawPayload,
        idempotencyKey: sweep3.candidates[0]!.idempotencyKey,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(disp3.status).toBe('succeeded');

    // Zero shift mutations occurred.
    const shiftCount = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM ludy_hr.shift_assignment WHERE org_id = $1`,
      [orgId],
    );
    expect(shiftCount.rows[0]!.cnt).toBe('1');

    // Custom AI flow is blocked with CONFIDENTIAL_AI_BLOCKED and zero LLM calls.
    let aiCalls = 0;
    const forbidAiRunner = {
      executeStep: async () => {
        aiCalls += 1;
        throw new Error('AI runner must never be invoked for hr.shift.staffing_gap');
      },
    };
    const aiFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'HR Shift Gap AI Guard',
        triggerType: 'schedule',
        triggerEvent: 'hr.shift.staffing_gap',
        legalEntityId: entityA,
        steps: [
          {
            id: 'ai_sum',
            kind: 'ai',
            actionType: 'ai.summarize',
            onAiUnavailable: 'use_deterministic_fallback',
            config: { language: 'vi', fallbackText: 'Da chan AI cho canh bao thieu nhan su ca.' },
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
    const rawPayload = { legalEntityId: entityA, dateFrom, dateTo };
    const parked = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: aiFlow.id,
        triggerEventId: eventId,
        triggerEventType: 'hr.shift.staffing_gap',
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
        triggerEventType: 'hr.shift.staffing_gap',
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
        name: 'HR Shift Gap Leak Guard',
        triggerType: 'schedule',
        triggerEvent: 'hr.shift.staffing_gap',
        legalEntityId: entityA,
        steps: [
          {
            id: 'leak_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: { title: 'Shift gap {{trigger.staffingGap.bucket}}' },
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
        triggerEventType: 'hr.shift.staffing_gap',
        rawPayload,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(leakRes.status).toBe('failed');
    expect(leakRes.reasonCode).toBe('PRIVATE_SOURCE_VISIBILITY_LEAK');
  });

  it('does not burn the bucket idempotency key when conditions are not met yet', async () => {
    const condFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'HR Shift Gap Condition Flow',
        triggerType: 'schedule',
        triggerEvent: 'hr.shift.staffing_gap',
        legalEntityId: entityA,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'staffingGap.criticalCount', op: 'gte', value: 2 }],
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

    // Entity A currently has only 1 critical gap -> must not emit candidate or burn key.
    const beforeSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(beforeSweep.candidates).toHaveLength(0);

    // Add a Tuesday (day_of_week = 2) critical target -> now criticalCount = 2!
    await adminPool.query(
      `INSERT INTO ludy_hr.shift_staffing_target (
         org_id, id, legal_entity_id, work_location_id, shift_template_id, day_of_week, min_headcount, target_headcount, created_by
       )
       VALUES ($1, $2, $3, $4, $5, 2, 1, 2, $6)`,
      [orgId, randomUUID(), entityA, locA, tplA, owner],
    );

    const afterSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(afterSweep.candidates).toHaveLength(1);
    expect(afterSweep.candidates[0]!.rawPayload.criticalCount).toBe(2);
  });
});
