// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow and security DB tests for Wave 37-4 (#13754):
//   - Worker-only SECURITY DEFINER ludy_hr.flow_lifecycle_candidates_snapshot denies ludy_app & non-system context
//   - Read-only hr.flow.lifecycle_candidates enforces MANAGERS RBAC, org_id + legal_entity_id scoping,
//     Labor Code 2019 Art. 25 probation & Art. 20(2) 2-term cap, and zero salary/PII/name leakage
//   - Both starter templates (hr_probation_ending_review, hr_contract_expiring_renewal) install one-click,
//     sweep candidates deterministically, dry-run cleanly, run AI-off Vietnamese deterministic fallback,
//     create tasks + link-only notifications (zero salary/PDF/PII), and never auto-decide or auto-renew.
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
  type HrFlowLifecycleCandidate,
} from '@ludy/kernel-contract';
import { addCalendarDaysIso } from '@ludy/l10n-vn';
import { Runtime } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM_ACTOR = { type: 'system' as const, component: 'kernel.flows' };
const FORBIDDEN_PII_KEYS = [
  'displayName',
  'display_name',
  'name',
  'baseWage',
  'base_wage',
  'probationWage',
  'probation_wage',
  'hourlyRate',
  'hourly_rate',
  'pieceRate',
  'piece_rate',
  'nationalId',
  'national_id_sealed',
  'bankAccount',
  'bank_account_sealed',
  'address',
  'email',
  'phone',
  'reviewNote',
  'review_note',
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

suite('Wave 37-4 HR probation & contract expiry Ludy Flows (#13754)', () => {
  const dbName = `ludy_test_hr_flows_13754_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let app: Runtime;
  let worker: Runtime;
  let owner = '';
  let member = '';
  let orgId = '';
  let otherOrgId = '';
  let entityA = '';
  let entityB = '';
  let probEmpId = '';
  let probPassedEmpId = '';
  let probOtherEntityEmpId = '';
  let probOtherOrgEmpId = '';
  let contract1EmpId = '';
  let contract2EmpId = '';
  let contractRenewedEmpId = '';
  let probFlow: FlowView;
  let contractFlow: FlowView;

  const secretNameProb = 'Nguyen Van Thu Viec Secret';
  const secretNameContract1 = 'Tran Thi Hop Dong Mot';
  const secretNameContract2 = 'Le Van Hop Dong Hai';
  const secretWage = '48500000';
  const secretProbWage = '41225000';
  const todayIso = vietnamToday();
  const plusDays = (n: number): string => addCalendarDaysIso(todayIso, n)!;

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

  async function seedEmployee(
    c: pg.Client,
    args: {
      orgId: string;
      legalEntityId: string;
      displayName: string;
      createdBy: string;
    },
  ): Promise<string> {
    const id = randomUUID();
    await c.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES ($1, $2, $3, $4, 'active', $5)`,
      [args.orgId, id, args.legalEntityId, args.displayName, args.createdBy],
    );
    return id;
  }

  async function seedEmployment(
    c: pg.Client,
    args: {
      orgId: string;
      legalEntityId: string;
      employeeId: string;
      effectiveFrom: string;
      contractType: 'indefinite' | 'fixed_term' | 'none';
      baseWage?: string;
      termMonths?: number | null;
      contractEndOn?: string | null;
      fixedTermSequence?: number | null;
      probationEndOn?: string | null;
      probationWage?: string | null;
      createdBy: string;
    },
  ): Promise<string> {
    const id = randomUUID();
    await c.query(
      `INSERT INTO ludy_hr.payroll_employment (
         org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region,
         base_wage, term_months, contract_end_on, fixed_term_sequence, probation_end_on,
         probation_wage, created_by
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'I', $7, $8, $9, $10, $11, $12, $13)`,
      [
        args.orgId,
        id,
        args.legalEntityId,
        args.employeeId,
        args.effectiveFrom,
        args.contractType,
        args.baseWage ?? secretWage,
        args.termMonths ?? null,
        args.contractEndOn ?? null,
        args.fixedTermSequence ?? null,
        args.probationEndOn ?? null,
        args.probationWage ?? null,
        args.createdBy,
      ],
    );
    return id;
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

    appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 6 });
    pools.push(appPool, workerPool);

    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);
    const commands = [...kernelCommands, ...hrCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...hrQueries];

    app = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });

    owner = await upsertIdentity(appDb, {
      issuer: 'hr-flows-13754',
      subject: randomUUID(),
      email: 'owner@hr-flows-13754.test',
      name: 'Owner',
    });
    member = await upsertIdentity(appDb, {
      issuer: 'hr-flows-13754',
      subject: randomUUID(),
      email: 'member@hr-flows-13754.test',
      name: 'Member',
    });

    ({ orgId } = await createOrg(app, asUser(owner), 'HR Flows Org A'));
    ({ orgId: otherOrgId } = await createOrg(app, asUser(owner), 'HR Flows Org B'));

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member')`,
        [orgId, member],
      );
      const { rows: entARows } = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC LIMIT 1`,
        [orgId],
      );
      entityA = entARows[0]!.id;

      entityB = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, is_default, created_by)
         VALUES ($1, $2, 'Branch B', 'branch', false, $3)`,
        [orgId, entityB, owner],
      );

      const { rows: otherEntRows } = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC LIMIT 1`,
        [otherOrgId],
      );
      const otherEntityId = otherEntRows[0]!.id;

      // 1. Active probation ending in 10 days (bucket d14) -> MUST be returned
      probEmpId = await seedEmployee(c, {
        orgId,
        legalEntityId: entityA,
        displayName: secretNameProb,
        createdBy: owner,
      });
      await seedEmployment(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: probEmpId,
        effectiveFrom: plusDays(-50),
        contractType: 'fixed_term',
        termMonths: 12,
        fixedTermSequence: 1,
        probationEndOn: plusDays(10),
        probationWage: secretProbWage,
        createdBy: owner,
      });

      // 2. Probation already passed -> MUST NOT be returned
      probPassedEmpId = await seedEmployee(c, {
        orgId,
        legalEntityId: entityA,
        displayName: 'Passed Probation Employee',
        createdBy: owner,
      });
      await seedEmployment(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: probPassedEmpId,
        effectiveFrom: plusDays(-55),
        contractType: 'fixed_term',
        termMonths: 12,
        fixedTermSequence: 1,
        probationEndOn: plusDays(5),
        probationWage: secretProbWage,
        createdBy: owner,
      });
      await c.query(
        `INSERT INTO ludy_hr.probation_review (
           org_id, legal_entity_id, employee_id, reviewer_user_id, probation_end_on,
           period_start, period_end, decision, decided_at, created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $5, 'pass', now(), $4)`,
        [orgId, entityA, probPassedEmpId, owner, plusDays(5), plusDays(-55)],
      );

      // 3. Probation in entity B (should be excluded when scoped to entityA)
      probOtherEntityEmpId = await seedEmployee(c, {
        orgId,
        legalEntityId: entityB,
        displayName: 'Entity B Probation Employee',
        createdBy: owner,
      });
      await seedEmployment(c, {
        orgId,
        legalEntityId: entityB,
        employeeId: probOtherEntityEmpId,
        effectiveFrom: plusDays(-40),
        contractType: 'fixed_term',
        termMonths: 12,
        probationEndOn: plusDays(20),
        probationWage: secretProbWage,
        createdBy: owner,
      });

      // 4. Probation in other org (tenant isolation)
      probOtherOrgEmpId = await seedEmployee(c, {
        orgId: otherOrgId,
        legalEntityId: otherEntityId,
        displayName: 'Other Org Probation Employee',
        createdBy: owner,
      });
      await seedEmployment(c, {
        orgId: otherOrgId,
        legalEntityId: otherEntityId,
        employeeId: probOtherOrgEmpId,
        effectiveFrom: plusDays(-40),
        contractType: 'fixed_term',
        termMonths: 12,
        probationEndOn: plusDays(6),
        probationWage: secretProbWage,
        createdBy: owner,
      });

      // 5. Fixed-term #1 expiring in 12 days (bucket d15, art20CapReached = false)
      contract1EmpId = await seedEmployee(c, {
        orgId,
        legalEntityId: entityA,
        displayName: secretNameContract1,
        createdBy: owner,
      });
      await seedEmployment(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: contract1EmpId,
        effectiveFrom: plusDays(-353),
        contractType: 'fixed_term',
        termMonths: 12,
        contractEndOn: plusDays(12),
        fixedTermSequence: 1,
        createdBy: owner,
      });

      // 6. Fixed-term #2 expiring in 5 days with a mid-term wage amendment
      //    -> MUST count as consecutiveFixedTermCount = 2 (NOT 3), art20CapReached = true
      contract2EmpId = await seedEmployee(c, {
        orgId,
        legalEntityId: entityA,
        displayName: secretNameContract2,
        createdBy: owner,
      });
      await seedEmployment(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: contract2EmpId,
        effectiveFrom: plusDays(-725),
        contractType: 'fixed_term',
        termMonths: 12,
        contractEndOn: plusDays(-360),
        fixedTermSequence: 1,
        createdBy: owner,
      });
      await seedEmployment(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: contract2EmpId,
        effectiveFrom: plusDays(-359),
        contractType: 'fixed_term',
        termMonths: 12,
        contractEndOn: plusDays(5),
        fixedTermSequence: 2,
        createdBy: owner,
      });
      // Mid-term wage amendment within term 2 (same contractEndOn & sequence)
      await seedEmployment(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: contract2EmpId,
        effectiveFrom: plusDays(-120),
        contractType: 'fixed_term',
        baseWage: '55000000',
        termMonths: 12,
        contractEndOn: plusDays(5),
        fixedTermSequence: 2,
        createdBy: owner,
      });

      // 7. Fixed-term contract with future renewal already recorded -> MUST NOT be returned
      contractRenewedEmpId = await seedEmployee(c, {
        orgId,
        legalEntityId: entityA,
        displayName: 'Already Renewed Employee',
        createdBy: owner,
      });
      await seedEmployment(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: contractRenewedEmpId,
        effectiveFrom: plusDays(-355),
        contractType: 'fixed_term',
        termMonths: 12,
        contractEndOn: plusDays(10),
        fixedTermSequence: 1,
        createdBy: owner,
      });
      await seedEmployment(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: contractRenewedEmpId,
        effectiveFrom: plusDays(11),
        contractType: 'indefinite',
        createdBy: owner,
      });
    });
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

  it('denies ludy_app and non-system context on worker-only flow_lifecycle_candidates_snapshot', async () => {
    await expect(
      appPool.query(
        `SELECT employee_id FROM ludy_hr.flow_lifecycle_candidates_snapshot('probation', $1::date, NULL, 60, 25, NULL, NULL)`,
        [todayIso],
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      workerPool.query(
        `SELECT employee_id FROM ludy_hr.flow_lifecycle_candidates_snapshot('probation', $1::date, NULL, 60, 25, NULL, NULL)`,
        [todayIso],
      ),
    ).rejects.toThrow(/NO_CONTEXT/i);
  });

  it('enforces MANAGERS RBAC, entity/org scoping, Art. 20(2) count, and zero PII on hr.flow.lifecycle_candidates', async () => {
    await expect(
      app.query('hr.flow.lifecycle_candidates', { kind: 'probation', horizonDays: 60 }, { actor: asUser(member), orgId }),
    ).rejects.toMatchObject({ status: 403 });

    const probAll = await app.query<HrFlowLifecycleCandidate[]>(
      'hr.flow.lifecycle_candidates',
      { kind: 'probation', horizonDays: 60, limit: 25 },
      { actor: asUser(owner), orgId },
    );
    expect(probAll.map((c) => c.employeeId).sort()).toEqual([probEmpId, probOtherEntityEmpId].sort());
    expect(probAll.map((c) => c.employeeId)).not.toContain(probPassedEmpId);
    expect(probAll.map((c) => c.employeeId)).not.toContain(probOtherOrgEmpId);

    const probEntityA = await app.query<HrFlowLifecycleCandidate[]>(
      'hr.flow.lifecycle_candidates',
      { kind: 'probation', legalEntityId: entityA, horizonDays: 60, limit: 25 },
      { actor: asUser(owner), orgId },
    );
    expect(probEntityA).toHaveLength(1);
    expect(probEntityA[0]!.employeeId).toBe(probEmpId);
    expect(probEntityA[0]!.daysLeftBucket).toBe('d14');

    const contracts = await app.query<HrFlowLifecycleCandidate[]>(
      'hr.flow.lifecycle_candidates',
      { kind: 'contract', legalEntityId: entityA, horizonDays: 30, limit: 25 },
      { actor: asUser(owner), orgId },
    );
    expect(contracts.map((c) => c.employeeId).sort()).toEqual([contract1EmpId, contract2EmpId].sort());
    expect(contracts.map((c) => c.employeeId)).not.toContain(contractRenewedEmpId);

    const c1 = contracts.find((c) => c.employeeId === contract1EmpId)!;
    expect(c1.daysLeftBucket).toBe('d15');
    expect(c1.fixedTermSequence).toBe(1);
    expect(c1.consecutiveFixedTermCount).toBe(1);
    expect(c1.art20CapReached).toBe(false);

    const c2 = contracts.find((c) => c.employeeId === contract2EmpId)!;
    expect(c2.daysLeftBucket).toBe('d7');
    expect(c2.fixedTermSequence).toBe(2);
    expect(c2.consecutiveFixedTermCount).toBe(2);
    expect(c2.art20CapReached).toBe(true);

    expectZeroPiiKeysAndValues(
      { probAll, probEntityA, contracts },
      [secretNameProb, secretNameContract1, secretNameContract2, secretWage, secretProbWage, '55000000'],
    );
  });

  it('installs both starter templates, sweeps, dry-runs, and dispatches AI-off Vietnamese fallback with zero auto-decision', async () => {
    const templates = await app.query<FlowTemplateView[]>(
      'kernel.flow.templates.list',
      {},
      { actor: asUser(owner), orgId },
    );
    const probTpl = templates.find((t) => t.templateKey === 'hr_probation_ending_review');
    const ctrTpl = templates.find((t) => t.templateKey === 'hr_contract_expiring_renewal');
    expect(probTpl).toBeDefined();
    expect(probTpl!.triggerType).toBe('schedule');
    expect(probTpl!.triggerEvent).toBe('hr.probation.ending_soon');
    expect(probTpl!.hasAiStep).toBe(true);
    expect(probTpl!.requiredModules).toEqual(['hr']);

    expect(ctrTpl).toBeDefined();
    expect(ctrTpl!.triggerType).toBe('schedule');
    expect(ctrTpl!.triggerEvent).toBe('hr.contract.expiring_soon');
    expect(ctrTpl!.hasAiStep).toBe(true);
    expect(ctrTpl!.requiredModules).toEqual(['hr']);

    probFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'hr_probation_ending_review', enable: true, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(probFlow.status).toBe('enabled');

    contractFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'hr_contract_expiring_renewal', enable: true, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(contractFlow.status).toBe('enabled');

    // Dry-run works under owner actor.
    const probDry = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: probFlow.id },
      { actor: asUser(owner), orgId },
    );
    expect(probDry.checked).toBe(1);
    expect(probDry.matched).toBe(1);
    expectZeroPiiKeysAndValues(probDry, [secretNameProb, secretWage, secretProbWage]);

    const ctrDry = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: contractFlow.id },
      { actor: asUser(owner), orgId },
    );
    expect(ctrDry.checked).toBe(2);
    expect(ctrDry.matched).toBe(2);
    expectZeroPiiKeysAndValues(ctrDry, [secretNameContract1, secretNameContract2, secretWage, '55000000']);

    // Worker scheduled sweep under system actor finds exact non-PII candidates with <=160 char keys.
    const probSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: probFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(probSweep.candidates).toHaveLength(1);
    const probCand = probSweep.candidates[0]!;
    expect(probCand.idempotencyKey.length).toBeLessThanOrEqual(160);
    expect(probCand.rawPayload.employeeId).toBe(probEmpId);
    expectZeroPiiKeysAndValues(probCand, [secretNameProb, secretWage, secretProbWage]);

    const ctrSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: contractFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(ctrSweep.candidates).toHaveLength(2);
    for (const cand of ctrSweep.candidates) {
      expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);
    }
    const sweptC2 = ctrSweep.candidates.find((c) => c.rawPayload.employeeId === contract2EmpId)!;
    expect(sweptC2.rawPayload.consecutiveFixedTermCount).toBe(2);
    expect(sweptC2.rawPayload.art20CapReached).toBe(true);
    expectZeroPiiKeysAndValues(ctrSweep.candidates, [
      secretNameContract1,
      secretNameContract2,
      secretWage,
      '55000000',
    ]);

    // Dispatch with AI off executes deterministic Vietnamese fallback, creates task + link-only notice.
    const probDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: probFlow.id,
        triggerEventId: probCand.triggerEventId,
        triggerEventType: 'hr.probation.ending_soon',
        rawPayload: probCand.rawPayload,
        idempotencyKey: probCand.idempotencyKey,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(probDispatch.status).toBe('succeeded');

    const ctrDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: contractFlow.id,
        triggerEventId: sweptC2.triggerEventId,
        triggerEventType: 'hr.contract.expiring_soon',
        rawPayload: sweptC2.rawPayload,
        idempotencyKey: sweptC2.idempotencyKey,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(ctrDispatch.status).toBe('succeeded');

    // Verify dedupe excludes already-dispatched bucket keys from the next sweep.
    const probSweepAgain = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: probFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(probSweepAgain.candidates).toHaveLength(0);

    // Verify tasks and link-only notifications contain ZERO PII/salary, and NO auto-decision/auto-renewal happened.
    await admin(async (c) => {
      const { rows: tasks } = await c.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1`,
        [orgId],
      );
      expect(tasks).toHaveLength(2);
      const taskText = JSON.stringify(tasks);
      expect(taskText).toContain('hr.probation.decide');
      expect(taskText).toContain('hr.contract.renew');
      expect(taskText).not.toContain(probEmpId);
      expect(taskText).not.toContain(contract2EmpId);
      expect(taskText).not.toContain(secretNameProb);
      expect(taskText).not.toContain(secretNameContract2);
      expect(taskText).not.toContain(secretWage);
      expect(taskText).not.toContain(secretProbWage);

      const { rows: notices } = await c.query<{ kind: string; detail: Record<string, unknown> }>(
        `SELECT kind, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'kernel.flow_notice'`,
        [orgId],
      );
      expect(notices.length).toBeGreaterThanOrEqual(2);
      for (const n of notices) {
        expect(Object.keys(n.detail).sort()).toEqual(['flowId', 'runId']);
      }

      const { rows: reviews } = await c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM ludy_hr.probation_review WHERE org_id = $1 AND employee_id = $2`,
        [orgId, probEmpId],
      );
      expect(reviews[0]!.count).toBe('0');

      const { rows: empTerms } = await c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM ludy_hr.payroll_employment WHERE org_id = $1 AND employee_id = $2`,
        [orgId, contract2EmpId],
      );
      expect(empTerms[0]!.count).toBe('3');
    });

    // Verify NULL fixed_term_sequence 2nd consecutive fixed-term contract excludes cleanly before LIMIT 1.
    let nullSeqEmpId = '';
    await admin(async (c) => {
      nullSeqEmpId = await seedEmployee(c, {
        orgId,
        legalEntityId: entityA,
        displayName: 'Null Seq Two Term Employee',
        createdBy: owner,
      });
      await seedEmployment(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: nullSeqEmpId,
        effectiveFrom: plusDays(-730),
        contractType: 'fixed_term',
        termMonths: 12,
        contractEndOn: plusDays(-366),
        fixedTermSequence: null,
        createdBy: owner,
      });
      await seedEmployment(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: nullSeqEmpId,
        effectiveFrom: plusDays(-365),
        contractType: 'fixed_term',
        termMonths: 12,
        contractEndOn: plusDays(2),
        fixedTermSequence: null,
        createdBy: owner,
      });
    });

    const nullSweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: contractFlow.id, limit: 1 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(nullSweep1.candidates).toHaveLength(1);
    const nullCand = nullSweep1.candidates[0]!;
    expect(nullCand.rawPayload.employeeId).toBe(nullSeqEmpId);
    expect(nullCand.rawPayload.consecutiveFixedTermCount).toBe(2);
    expect(nullCand.rawPayload.art20CapReached).toBe(true);

    const nullDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: contractFlow.id,
        triggerEventId: nullCand.triggerEventId,
        triggerEventType: 'hr.contract.expiring_soon',
        rawPayload: nullCand.rawPayload,
        idempotencyKey: nullCand.idempotencyKey,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(nullDispatch.status).toBe('succeeded');

    // Subsequent limit: 1 sweep MUST skip nullSeqEmpId before LIMIT and return contract1EmpId instead.
    const nullSweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: contractFlow.id, limit: 1 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(nullSweep2.candidates).toHaveLength(1);
    expect(nullSweep2.candidates[0]!.rawPayload.employeeId).toBe(contract1EmpId);

    // Verify active 'terminate' probation review excludes fixed-term contract from both query and sweep,
    // and NULL raw contract_end_on with a future term ending on the same derived date stays eligible.
    let termRevEmpId = '';
    let nullEndEmpId = '';
    await admin(async (c) => {
      termRevEmpId = await seedEmployee(c, {
        orgId,
        legalEntityId: entityA,
        displayName: 'Terminated Probation Employee',
        createdBy: owner,
      });
      await seedEmployment(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: termRevEmpId,
        effectiveFrom: plusDays(-355),
        contractType: 'fixed_term',
        termMonths: 12,
        contractEndOn: plusDays(10),
        fixedTermSequence: 1,
        probationEndOn: plusDays(-295),
        createdBy: owner,
      });
      await c.query(
        `INSERT INTO ludy_hr.probation_review (
           org_id, legal_entity_id, employee_id, reviewer_user_id, probation_end_on,
           period_start, period_end, decision, decided_at, created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $5, 'terminate', now(), $4)`,
        [orgId, entityA, termRevEmpId, owner, plusDays(-295), plusDays(-355)],
      );

      // Fixed-term starting 364 days ago with termMonths = 12 -> derived dueDate = today + 0 (or -1 depending on month length).
      // Use explicit 1-month window computed from DB make_interval so test is calendar-exact.
      const { rows: [dates] } = await c.query<{ eff: string; derived_end: string }>(
        `SELECT ($1::date - 20)::text AS eff, (($1::date - 20) + make_interval(months => 1) - make_interval(days => 1))::date::text AS derived_end`,
        [todayIso],
      );
      nullEndEmpId = await seedEmployee(c, {
        orgId,
        legalEntityId: entityA,
        displayName: 'Null Raw End Employee',
        createdBy: owner,
      });
      await seedEmployment(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: nullEndEmpId,
        effectiveFrom: dates!.eff,
        contractType: 'fixed_term',
        termMonths: 1,
        contractEndOn: null,
        fixedTermSequence: 1,
        createdBy: owner,
      });
      await seedEmployment(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: nullEndEmpId,
        effectiveFrom: plusDays(1),
        contractType: 'fixed_term',
        baseWage: '52000000',
        termMonths: 1,
        contractEndOn: dates!.derived_end,
        fixedTermSequence: 1,
        createdBy: owner,
      });
    });

    const contractsAfter = await app.query<HrFlowLifecycleCandidate[]>(
      'hr.flow.lifecycle_candidates',
      { kind: 'contract', legalEntityId: entityA, horizonDays: 30, limit: 25 },
      { actor: asUser(owner), orgId },
    );
    expect(contractsAfter.map((c) => c.employeeId)).not.toContain(termRevEmpId);
    expect(contractsAfter.map((c) => c.employeeId)).toContain(nullEndEmpId);

    const sweepAfter = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: contractFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    const sweptAfterIds = sweepAfter.candidates.map((c) => c.rawPayload.employeeId);
    expect(sweptAfterIds).not.toContain(termRevEmpId);
    expect(sweptAfterIds).toContain(nullEndEmpId);
  });
});
