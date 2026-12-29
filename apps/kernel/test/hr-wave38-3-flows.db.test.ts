// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow and PDPL confidentiality DB tests for Wave 38-3 (#13796):
//   - Content-free hr.approval.waiting trigger with requestKind and legalEntityId filtering
//   - Starter templates hr_approval_waiting_notify & hr_payslip_published_close_tasks install one-click,
//     render cleanly in VI/EN, and execute deterministically with AI off (zero PII/salary/UUID leakage)
//   - HR confidential guard blocks ai.* steps on both hr.approval.waiting and hr.payslip.published
//     (zero LLM invocations, CONFIDENTIAL_AI_BLOCKED, redacted step summaries)
//   - Cross-entity filtering, PRIVATE_SOURCE_VISIBILITY_LEAK task guard, and tenant isolation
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
} from '@ludy/kernel';
import type { FlowTemplateView, FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { systemMeter } from '../src/ai-meter.ts';
import { runAutomationFlowAiJob } from '../src/automation-flows-ai-worker.ts';
import { runAutomationFlowJob } from '../src/automation-flows-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM_ACTOR = { type: 'system' as const, component: 'kernel.flows' };
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

suite('Wave 38-3 PDPL-safe hr.approval.waiting & hr.payslip.published Flows (#13796)', () => {
  const dbName = `ludy_test_hr_flows_13796_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let payrollRunA1 = '';
  let payrollRunA2 = '';
  let payrollRunB1 = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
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
        commands: [...kernelCommands, ...hrCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;

    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'hr-w38-3',
      subject: randomUUID(),
      email: 'owner-a@w38.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'hr-w38-3',
      subject: randomUUID(),
      email: 'owner-b@w38.test',
      name: 'Owner B',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Cong ty A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Cong ty B')).orgId;

    await admin(async (c) => {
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

      payrollRunA1 = randomUUID();
      payrollRunA2 = randomUUID();
      payrollRunB1 = randomUUID();
      await c.query(
        `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days)
         VALUES ($1, $2, $3, '2026-12', 'draft', 22),
                ($1, $4, $5, '2026-12', 'draft', 22),
                ($6, $7, $8, '2026-12', 'draft', 22)`,
        [orgA, payrollRunA1, entityA1, payrollRunA2, entityA2, orgB, payrollRunB1, entityB1],
      );
    });
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('installs both HR starter templates, runs deterministically with zero PII/UUID leakage, and enforces entity and tenant isolation', async () => {
    const templates = await app.query<FlowTemplateView[]>(
      'kernel.flow.templates.list',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    const apprTpl = templates.find((t) => t.templateKey === 'hr_approval_waiting_notify');
    const slipTpl = templates.find((t) => t.templateKey === 'hr_payslip_published_close_tasks');
    expect(apprTpl).toMatchObject({
      templateKey: 'hr_approval_waiting_notify',
      category: 'operations_hr',
      triggerType: 'event',
      triggerEvent: 'hr.approval.waiting',
      requiredModules: ['hr'],
      hasAiStep: false,
      maxRisk: 'R1',
      autoActionCount: 2,
      proposalActionCount: 0,
    });
    expect(slipTpl).toMatchObject({
      templateKey: 'hr_payslip_published_close_tasks',
      category: 'operations_hr',
      triggerType: 'event',
      triggerEvent: 'hr.payslip.published',
      requiredModules: ['hr'],
      hasAiStep: false,
      maxRisk: 'R1',
      autoActionCount: 2,
      proposalActionCount: 0,
    });

    const apprFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'hr_approval_waiting_notify', enable: true, legalEntityId: entityA1 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const slipFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'hr_payslip_published_close_tasks', enable: true, legalEntityId: entityA1 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(apprFlow.status).toBe('enabled');
    expect(slipFlow.status).toBe('enabled');

    // 1. Dispatch hr.approval.waiting with triggerActorUserId + extra injected PII keys; verify content-free task,
    // redacted triggerActorUserId in kernel.task.get/list (while preserved in DB for SoD), and redacted trace.
    const secretRequestId = randomUUID();
    const secretManagerId = randomUUID();
    const secretRequesterId = randomUUID();
    const apprRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: apprFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.approval.waiting',
        triggerActorUserId: secretRequesterId,
        rawPayload: {
          requestKind: 'salary_advance',
          requestId: secretRequestId,
          legalEntityId: entityA1,
          branchManagerUserId: secretManagerId,
          employeeName: 'Secret Employee Name',
          salary: '42000000',
          email: 'secret@corp.test',
          cccd: 'ID-SYNTHETIC-002',
          reason: 'Private medical reason',
        },
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(apprRes.status).toBe('succeeded');

    // 2. Dispatch hr.payslip.published twice (different event IDs, same runId); verify exactly one BHXH/PIT checklist task.
    const slipRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: slipFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.payslip.published',
        rawPayload: {
          runId: payrollRunA1,
          legalEntityId: entityA1,
          netTotal: '550000000',
          employeeName: 'Payroll Secret Name',
        },
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(slipRes.status).toBe('succeeded');

    const slipDup = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: slipFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.payslip.published',
        rawPayload: {
          runId: payrollRunA1,
          legalEntityId: entityA1,
        },
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(slipDup.deduplicated).toBe(true);

    // 3. Cross-entity & cross-tenant isolation checks.
    const apprWrongEntity = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: apprFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.approval.waiting',
        rawPayload: { requestKind: 'leave', requestId: randomUUID(), legalEntityId: entityA2 },
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(apprWrongEntity).toMatchObject({ status: 'blocked', reasonCode: 'RECORD_UNREADABLE' });

    const apprOtherTenant = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: apprFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.approval.waiting',
        rawPayload: { requestKind: 'leave', requestId: randomUUID(), legalEntityId: entityB1 },
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(apprOtherTenant).toMatchObject({ status: 'blocked', reasonCode: 'RECORD_UNREADABLE' });

    const apprInvalidKind = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: apprFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.approval.waiting',
        rawPayload: { requestKind: 'unknown_kind', requestId: randomUUID(), legalEntityId: entityA1 },
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(apprInvalidKind).toMatchObject({ status: 'blocked', reasonCode: 'RECORD_UNREADABLE' });

    const slipWrongEntity = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: slipFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.payslip.published',
        rawPayload: { runId: payrollRunA2, legalEntityId: entityA2 },
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(slipWrongEntity).toMatchObject({ status: 'blocked', reasonCode: 'RECORD_UNREADABLE' });

    const slipOtherTenant = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: slipFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.payslip.published',
        rawPayload: { runId: payrollRunB1, legalEntityId: entityB1 },
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(slipOtherTenant).toMatchObject({ status: 'blocked', reasonCode: 'RECORD_UNREADABLE' });

    let apprTaskId = '';
    await admin(async (c) => {
      const { rows: tasks } = await c.query<{ id: string; title: string; description: string; source_ref: Record<string, unknown> }>(
        'SELECT id, title, description, source_ref FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at ASC',
        [orgA],
      );
      expect(tasks).toHaveLength(2);
      const apprTaskRow = tasks.find((t) => t.source_ref?.flowId === apprFlow.id)!;
      expect(apprTaskRow.source_ref.triggerActorUserId).toBe(secretRequesterId);
      apprTaskId = apprTaskRow.id;
      const taskText = JSON.stringify(tasks.map((t) => ({ title: t.title, description: t.description })));
      expect(taskText).toContain('BHXH');
      expect(taskText).toContain('TNCN');
      expect(taskText).not.toMatch(UUID_RE);
      for (const secret of [
        secretRequestId,
        secretManagerId,
        secretRequesterId,
        payrollRunA1,
        'Secret Employee Name',
        '42000000',
        'secret@corp.test',
        'ID-SYNTHETIC-002',
        'Private medical reason',
        '550000000',
        'Payroll Secret Name',
      ]) {
        expect(taskText).not.toContain(secret);
      }

      const { rows: stepRows } = await c.query<{ input_summary: Record<string, unknown>; output_summary: Record<string, unknown> }>(
        `SELECT input_summary, output_summary
         FROM ludy_kernel.automation_flow_step_run
         WHERE org_id = $1 AND run_id IN ($2, $3)`,
        [orgA, apprRes.runId, slipRes.runId],
      );
      expect(stepRows).toHaveLength(4);
      for (const sr of stepRows) {
        expect(sr.input_summary).toEqual({ redacted: true });
        expect(sr.output_summary).toEqual({ redacted: true });
      }

      const { rows: orgBTasks } = await c.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_kernel.task WHERE org_id = $1',
        [orgB],
      );
      expect(orgBTasks[0]!.n).toBe('0');
    });

    // Verify kernel.task.list and kernel.task.get omit triggerActorUserId from sourceRef.
    const listed = await app.query<{ tasks: Array<{ id: string; sourceRef: Record<string, unknown> | null }> }>(
      'kernel.task.list',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    const listedAppr = listed.tasks.find((t) => t.id === apprTaskId)!;
    expect(listedAppr.sourceRef).not.toHaveProperty('triggerActorUserId');
    expect(JSON.stringify(listedAppr)).not.toContain(secretRequesterId);

    const fetched = await app.query<{ task: { id: string; sourceRef: Record<string, unknown> | null } }>(
      'kernel.task.get',
      { id: apprTaskId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(fetched.task.sourceRef).not.toHaveProperty('triggerActorUserId');
    expect(JSON.stringify(fetched.task)).not.toContain(secretRequesterId);

    // 4. Filter by requestKind.
    const filteredFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Filter salary advance only',
        triggerType: 'event',
        triggerEvent: 'hr.approval.waiting',
        legalEntityId: entityA1,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'approval.requestKind', op: 'eq', value: 'salary_advance' }],
        },
        steps: [{ id: 'notify', kind: 'action', actionType: 'kernel.notification.dispatch', config: {} }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await app.execute('kernel.flow.enable', { flowId: filteredFlow.id }, { actor: asUser(ownerA), orgId: orgA });

    const skippedLeave = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: filteredFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.approval.waiting',
        rawPayload: { requestKind: 'leave', requestId: randomUUID(), legalEntityId: entityA1 },
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(skippedLeave).toMatchObject({ status: 'skipped', reasonCode: 'CONDITIONS_NOT_MET' });

    const matchedAdvance = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: filteredFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.approval.waiting',
        rawPayload: { requestKind: 'salary_advance', requestId: randomUUID(), legalEntityId: entityA1 },
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(matchedAdvance.status).toBe('succeeded');
  });

  it('blocks ai.* steps (zero LLM calls) and refuses trigger interpolation into tasks on HR confidential events', async () => {
    let llmCalls = 0;
    const forbidAiRunner = {
      executeStep: async () => {
        llmCalls += 1;
        throw new Error('LLM must never be invoked for HR confidential events');
      },
    };

    const cases: Array<{
      name: string;
      event: 'hr.approval.waiting' | 'hr.payslip.published';
      rawPayload: Record<string, unknown>;
      taskToken: string;
    }> = [
      {
        name: 'HR approval AI guard',
        event: 'hr.approval.waiting',
        rawPayload: { requestKind: 'overtime', requestId: randomUUID(), legalEntityId: entityA1 },
        taskToken: '{{trigger.approval.requestKind}}',
      },
      {
        name: 'HR payslip AI guard',
        event: 'hr.payslip.published',
        rawPayload: { runId: payrollRunA1, legalEntityId: entityA1 },
        taskToken: '{{trigger.payroll.period}}',
      },
    ];

    for (const tc of cases) {
      const aiFlow = await app.execute<FlowView>(
        'kernel.flow.create',
        {
          name: tc.name,
          triggerType: 'event',
          triggerEvent: tc.event,
          legalEntityId: entityA1,
          steps: [
            {
              id: 'ai_sum',
              kind: 'ai',
              actionType: 'ai.summarize',
              onAiUnavailable: 'use_deterministic_fallback',
              config: {
                language: 'vi',
                fallbackText: 'Noi dung da duoc chan AI theo quy dinh bao mat nhan su.',
              },
            },
            {
              id: 'notify',
              kind: 'action',
              actionType: 'kernel.notification.dispatch',
              config: {},
            },
          ],
        },
        { actor: asUser(ownerA), orgId: orgA },
      );
      await app.execute('kernel.flow.enable', { flowId: aiFlow.id }, { actor: asUser(ownerA), orgId: orgA });

      // Async worker path: flowAiPreflight flags confidentialBlocked = true -> CONFIDENTIAL_AI_BLOCKED, zero LLM call.
      const eventId = randomUUID();
      const parked = await runAutomationFlowJob(
        { runtime: worker },
        {
          orgId: orgA,
          flowId: aiFlow.id,
          triggerEventId: eventId,
          triggerEventType: tc.event,
          rawPayload: tc.rawPayload,
        },
      );
      expect(parked.status).toBe('waiting_ai');
      expect(parked.pendingAiStep).toBeDefined();

      const aiRes = await runAutomationFlowAiJob(
        {
          runtime: worker,
          flowAiRunner: forbidAiRunner,
          aiMeter: systemMeter(worker, { defaultMonthlyBudget: '100' }),
        },
        {
          orgId: orgA,
          flowId: aiFlow.id,
          runId: parked.pendingAiStep!.runId,
          stepIndex: parked.pendingAiStep!.stepIndex,
          idempotencyKey: parked.pendingAiStep!.idempotencyKey,
          triggerEventId: eventId,
          triggerEventType: tc.event,
          rawPayload: tc.rawPayload,
        },
      );
      expect(aiRes.resume).toBe(true);
      expect(aiRes.executionMode).toBe('ai_fallback');
      expect(aiRes.reasonCode).toBe('CONFIDENTIAL_AI_BLOCKED');

      const resumed = await runAutomationFlowJob({ runtime: worker }, aiRes.dispatchJob!);
      expect(resumed.status).toBe('succeeded');

      // Sync direct path (deferAiSteps: false) also reports CONFIDENTIAL_AI_BLOCKED and redacts trace.
      const syncRes = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: aiFlow.id,
          triggerEventId: randomUUID(),
          triggerEventType: tc.event,
          rawPayload: tc.rawPayload,
          deferAiSteps: false,
        },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      );
      expect(syncRes.status).toBe('succeeded');

      await admin(async (c) => {
        const { rows: asyncStep } = await c.query<{ output_summary: Record<string, unknown>; error_code: string | null }>(
          `SELECT output_summary, error_code
           FROM ludy_kernel.automation_flow_step_run
           WHERE org_id = $1 AND run_id = $2 AND step_id = 'ai_sum'`,
          [orgA, parked.pendingAiStep!.runId],
        );
        expect(asyncStep[0]?.error_code).toBe('CONFIDENTIAL_AI_BLOCKED');
        expect(asyncStep[0]?.output_summary).toEqual({ redacted: true });

        const { rows: syncStep } = await c.query<{ output_summary: Record<string, unknown>; error_code: string | null }>(
          `SELECT output_summary, error_code
           FROM ludy_kernel.automation_flow_step_run
           WHERE org_id = $1 AND run_id = $2 AND step_id = 'ai_sum'`,
          [orgA, syncRes.runId],
        );
        expect(syncStep[0]?.error_code).toBe('CONFIDENTIAL_AI_BLOCKED');
        expect(syncStep[0]?.output_summary).toEqual({ redacted: true });
      });

      // Interpolating trigger fields into an org-visible task must be refused (PRIVATE_SOURCE_VISIBILITY_LEAK).
      const leakFlow = await app.execute<FlowView>(
        'kernel.flow.create',
        {
          name: `${tc.name} leak check`,
          triggerType: 'event',
          triggerEvent: tc.event,
          legalEntityId: entityA1,
          steps: [
            {
              id: 'leak_task',
              kind: 'action',
              actionType: 'kernel.flow.create_task',
              config: { title: `Check ${tc.taskToken}` },
            },
          ],
        },
        { actor: asUser(ownerA), orgId: orgA },
      );
      await app.execute('kernel.flow.enable', { flowId: leakFlow.id }, { actor: asUser(ownerA), orgId: orgA });

      const leakRes = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: leakFlow.id,
          triggerEventId: randomUUID(),
          triggerEventType: tc.event,
          rawPayload: tc.rawPayload,
        },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      );
      expect(leakRes).toMatchObject({ status: 'failed', reasonCode: 'PRIVATE_SOURCE_VISIBILITY_LEAK' });
      await admin(async (c) => {
        const { rows: sr } = await c.query<{ status: string; error_code: string | null }>(
          `SELECT status, error_code FROM ludy_kernel.automation_flow_step_run
           WHERE org_id = $1 AND run_id = $2 AND step_id = 'leak_task'`,
          [orgA, leakRes.runId],
        );
        expect(sr[0]).toEqual({ status: 'refused', error_code: 'PRIVATE_SOURCE_VISIBILITY_LEAK' });
      });
    }

    expect(llmCalls).toBe(0);
  });
});
