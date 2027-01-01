// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow and PDPL security DB tests for Wave 42-5 (#14048):
//   - Worker-only SECURITY DEFINER ludy_hr.flow_overdue_journey_candidates_snapshot denies ludy_app & non-system context
//   - Read-only system command hr.flow.overdue_journey_candidates rejects non-system actors, enforces org_id &
//     legal_entity_id scope, excludes is_sensitive=true, erased employees, and undisclosed exits (#13735),
//     and returns strictly non-PII fields (zero title, description, employeeId, names, salary, CCCD, BHXH)
//   - Template hr_journey_overdue_followup installs one-click (hasAiStep=false), fires once per (journeyItemId, bucket),
//     creates content-free R1 task + link-only notification, never auto-terminates employees, and blocks AI steps.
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
  type HrFlowOverdueJourneyCandidate,
} from '@ludy/kernel-contract';
import { addCalendarDaysIso } from '@ludy/l10n-vn';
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
const FORBIDDEN_PII_KEYS = [
  'employeeId',
  'employee_id',
  'title',
  'description',
  'assignedUserId',
  'assigned_user_id',
  'displayName',
  'display_name',
  'name',
  'baseWage',
  'base_wage',
  'email',
  'phone',
  'nationalId',
  'bankAccount',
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

suite('Wave 42-5 hr.journey.overdue trigger & PDPL-safe template (#14048)', () => {
  const dbName = `ludy_test_hr_jrn_flow_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  let onboardEmpId = '';
  let exitDisclosedEmpId = '';
  let exitUndisclosedEmpId = '';
  let erasedEmpId = '';
  let otherOrgEmpId = '';

  let overdueD1ItemId = '';
  let overdueD7ItemId = '';
  let overdueD14ItemId = '';
  let exitDisclosedItemId = '';
  let sensitiveItemId = '';
  let exitUndisclosedItemId = '';
  let erasedItemId = '';
  let completedItemId = '';
  let futureItemId = '';
  let tooOldItemId = '';
  let entityBItemId = '';
  let otherOrgItemId = '';
  let journeyFlow: FlowView;

  const secretEmpName = 'Nguyen Van Journey Secret';
  const secretTitle = 'Secret Laptop Handover Serial 9988';
  const secretDesc = 'Confidential exit meeting room note';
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
      status?: 'active' | 'ended';
      endedOn?: string | null;
      erasedAt?: string | null;
    },
  ): Promise<string> {
    const id = randomUUID();
    await c.query(
      `INSERT INTO ludy_hr.payroll_employee (
         org_id, id, legal_entity_id, display_name, status, ended_on, erased_at, created_by
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        args.orgId,
        id,
        args.legalEntityId,
        args.displayName,
        args.status ?? 'active',
        args.endedOn ?? null,
        args.erasedAt ?? null,
        args.createdBy,
      ],
    );
    return id;
  }

  async function seedJourneyItem(
    c: pg.Client,
    args: {
      orgId: string;
      legalEntityId: string;
      employeeId: string;
      journeyKind: 'onboarding' | 'exit';
      milestone: 'day_1' | 'day_30' | 'day_60' | 'day_90' | 'exit';
      ownerRole: 'hr' | 'manager' | 'it' | 'employee' | 'finance';
      title: string;
      description?: string | null;
      dueOn: string;
      status?: 'pending' | 'completed';
      isSensitive?: boolean;
      createdBy: string;
    },
  ): Promise<string> {
    const id = randomUUID();
    const status = args.status ?? 'pending';
    await c.query(
      `INSERT INTO ludy_hr.employee_journey_item (
         org_id, id, legal_entity_id, employee_id, journey_kind, milestone, category,
         title, description, owner_role, due_on, status, is_sensitive, completed_at, completed_by, created_by
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'paperwork', $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        args.orgId,
        id,
        args.legalEntityId,
        args.employeeId,
        args.journeyKind,
        args.milestone,
        args.title,
        args.description ?? null,
        args.ownerRole,
        args.dueOn,
        status,
        args.isSensitive ?? false,
        status === 'completed' ? new Date().toISOString() : null,
        status === 'completed' ? args.createdBy : null,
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
      issuer: 'hr-journey-flow-14048',
      subject: randomUUID(),
      email: 'owner@hr-journey-flow-14048.test',
      name: 'Owner',
    });
    member = await upsertIdentity(appDb, {
      issuer: 'hr-journey-flow-14048',
      subject: randomUUID(),
      email: 'member@hr-journey-flow-14048.test',
      name: 'Member',
    });

    ({ orgId } = await createOrg(app, asUser(owner), 'HR Journey Flows Org A'));
    ({ orgId: otherOrgId } = await createOrg(app, asUser(owner), 'HR Journey Flows Org B'));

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

      onboardEmpId = await seedEmployee(c, {
        orgId,
        legalEntityId: entityA,
        displayName: secretEmpName,
        createdBy: owner,
      });
      exitDisclosedEmpId = await seedEmployee(c, {
        orgId,
        legalEntityId: entityA,
        displayName: 'Disclosed Exit Emp',
        status: 'ended',
        endedOn: plusDays(-2),
        createdBy: owner,
      });
      exitUndisclosedEmpId = await seedEmployee(c, {
        orgId,
        legalEntityId: entityA,
        displayName: 'Undisclosed Exit Emp',
        status: 'active',
        endedOn: null,
        createdBy: owner,
      });
      erasedEmpId = await seedEmployee(c, {
        orgId,
        legalEntityId: entityA,
        displayName: '[erased]',
        status: 'ended',
        endedOn: plusDays(-4000),
        erasedAt: new Date().toISOString(),
        createdBy: owner,
      });
      const entityBEmpId = await seedEmployee(c, {
        orgId,
        legalEntityId: entityB,
        displayName: 'Entity B Emp',
        createdBy: owner,
      });
      otherOrgEmpId = await seedEmployee(c, {
        orgId: otherOrgId,
        legalEntityId: otherEntityId,
        displayName: 'Other Org Emp',
        createdBy: owner,
      });

      // Eligible overdue rows in entity A
      overdueD1ItemId = await seedJourneyItem(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: onboardEmpId,
        journeyKind: 'onboarding',
        milestone: 'day_1',
        ownerRole: 'it',
        title: secretTitle,
        description: secretDesc,
        dueOn: plusDays(-2),
        createdBy: owner,
      });
      overdueD7ItemId = await seedJourneyItem(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: onboardEmpId,
        journeyKind: 'onboarding',
        milestone: 'day_30',
        ownerRole: 'manager',
        title: 'Day 30 Check-in',
        dueOn: plusDays(-8),
        createdBy: owner,
      });
      overdueD14ItemId = await seedJourneyItem(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: onboardEmpId,
        journeyKind: 'onboarding',
        milestone: 'day_60',
        ownerRole: 'hr',
        title: 'Day 60 Review',
        dueOn: plusDays(-15),
        createdBy: owner,
      });
      exitDisclosedItemId = await seedJourneyItem(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: exitDisclosedEmpId,
        journeyKind: 'exit',
        milestone: 'exit',
        ownerRole: 'finance',
        title: 'Final settlement review',
        dueOn: plusDays(-3),
        createdBy: owner,
      });

      // Strictly excluded rows
      sensitiveItemId = await seedJourneyItem(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: onboardEmpId,
        journeyKind: 'onboarding',
        milestone: 'day_1',
        ownerRole: 'hr',
        title: 'Sensitive HR Note',
        dueOn: plusDays(-10),
        isSensitive: true,
        createdBy: owner,
      });
      exitUndisclosedItemId = await seedJourneyItem(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: exitUndisclosedEmpId,
        journeyKind: 'exit',
        milestone: 'exit',
        ownerRole: 'hr',
        title: 'Pre-seeded confidential exit',
        dueOn: plusDays(-5),
        createdBy: owner,
      });
      erasedItemId = await seedJourneyItem(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: erasedEmpId,
        journeyKind: 'onboarding',
        milestone: 'day_90',
        ownerRole: 'hr',
        title: '[erased]',
        dueOn: plusDays(-20),
        createdBy: owner,
      });
      completedItemId = await seedJourneyItem(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: onboardEmpId,
        journeyKind: 'onboarding',
        milestone: 'day_1',
        ownerRole: 'it',
        title: 'Already completed step',
        dueOn: plusDays(-5),
        status: 'completed',
        createdBy: owner,
      });
      futureItemId = await seedJourneyItem(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: onboardEmpId,
        journeyKind: 'onboarding',
        milestone: 'day_90',
        ownerRole: 'manager',
        title: 'Due today',
        dueOn: todayIso,
        createdBy: owner,
      });
      tooOldItemId = await seedJourneyItem(c, {
        orgId,
        legalEntityId: entityA,
        employeeId: onboardEmpId,
        journeyKind: 'onboarding',
        milestone: 'day_90',
        ownerRole: 'manager',
        title: 'Past 90-day retention cap',
        dueOn: plusDays(-95),
        createdBy: owner,
      });
      entityBItemId = await seedJourneyItem(c, {
        orgId,
        legalEntityId: entityB,
        employeeId: entityBEmpId,
        journeyKind: 'onboarding',
        milestone: 'day_1',
        ownerRole: 'hr',
        title: 'Branch B overdue',
        dueOn: plusDays(-4),
        createdBy: owner,
      });
      otherOrgItemId = await seedJourneyItem(c, {
        orgId: otherOrgId,
        legalEntityId: otherEntityId,
        employeeId: otherOrgEmpId,
        journeyKind: 'onboarding',
        milestone: 'day_1',
        ownerRole: 'hr',
        title: 'Other Org overdue',
        dueOn: plusDays(-4),
        createdBy: owner,
      });
    });
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('denies ludy_app and non-system actors on the SECURITY DEFINER snapshot and command', async () => {
    const appClient = await appPool.connect();
    try {
      await expect(
        appClient.query(
          `SELECT * FROM ludy_hr.flow_overdue_journey_candidates_snapshot($1::date)`,
          [todayIso],
        ),
      ).rejects.toThrow(/permission denied|42501/i);
    } finally {
      appClient.release();
    }

    const workerClient = await workerPool.connect();
    try {
      await expect(
        workerClient.query(
          `SELECT * FROM ludy_hr.flow_overdue_journey_candidates_snapshot($1::date)`,
          [todayIso],
        ),
      ).rejects.toThrow(/NO_CONTEXT|42501/i);
    } finally {
      workerClient.release();
    }

    await expect(
      app.execute(
        'hr.flow.overdue_journey_candidates',
        { asOfDate: todayIso },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
  });

  it('returns strictly non-PII overdue candidates and fails closed on sensitive, erased, undisclosed exit, entity, and org', async () => {
    const rows = await worker.execute<HrFlowOverdueJourneyCandidate[]>(
      'hr.flow.overdue_journey_candidates',
      { asOfDate: todayIso, legalEntityId: entityA, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId },
    );

    const ids = rows.map((r) => r.journeyItemId);
    expect(ids).toHaveLength(4);
    expect(ids).toContain(overdueD1ItemId);
    expect(ids).toContain(overdueD7ItemId);
    expect(ids).toContain(overdueD14ItemId);
    expect(ids).toContain(exitDisclosedItemId);

    // Strictly excluded items
    expect(ids).not.toContain(sensitiveItemId);
    expect(ids).not.toContain(exitUndisclosedItemId);
    expect(ids).not.toContain(erasedItemId);
    expect(ids).not.toContain(completedItemId);
    expect(ids).not.toContain(futureItemId);
    expect(ids).not.toContain(tooOldItemId);
    expect(ids).not.toContain(entityBItemId);
    expect(ids).not.toContain(otherOrgItemId);

    expect(rows.find((r) => r.journeyItemId === overdueD1ItemId)?.bucket).toBe('d1');
    expect(rows.find((r) => r.journeyItemId === overdueD7ItemId)?.bucket).toBe('d7');
    expect(rows.find((r) => r.journeyItemId === overdueD14ItemId)?.bucket).toBe('d14');
    expect(rows.find((r) => r.journeyItemId === exitDisclosedItemId)?.bucket).toBe('d1');

    expectZeroPiiKeysAndValues(rows, [
      onboardEmpId,
      exitDisclosedEmpId,
      exitUndisclosedEmpId,
      erasedEmpId,
      otherOrgEmpId,
      secretEmpName,
      secretTitle,
      secretDesc,
    ]);
  });

  it('installs hr_journey_overdue_followup, sweeps once per bucket, creates content-free task & link-only notice, and never auto-terminates', async () => {
    const templates = await app.query<FlowTemplateView[]>(
      'kernel.flow.templates.list',
      {},
      { actor: asUser(owner), orgId },
    );
    const tpl = templates.find((t) => t.templateKey === 'hr_journey_overdue_followup');
    expect(tpl).toBeDefined();
    expect(tpl!.hasAiStep).toBe(false);
    expect(tpl!.triggerEvent).toBe('hr.journey.overdue');
    expect(tpl!.requiredModules).toEqual(['hr']);

    journeyFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'hr_journey_overdue_followup', enable: true, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(journeyFlow.status).toBe('enabled');

    // Dry-run enforces owner/admin scope and returns non-PII samples.
    await expect(
      app.query('kernel.flow.dry_run', { flowId: journeyFlow.id }, { actor: asUser(member), orgId }),
    ).rejects.toThrow();

    const dry = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: journeyFlow.id },
      { actor: asUser(owner), orgId },
    );
    expect(dry.checked).toBe(4);
    expect(dry.matched).toBe(4);
    expectZeroPiiKeysAndValues(dry, [
      onboardEmpId,
      exitDisclosedEmpId,
      secretEmpName,
      secretTitle,
      secretDesc,
    ]);

    // First scheduled sweep yields 4 eligible candidates with <=160 char idempotency keys.
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: journeyFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(sweep1.candidates).toHaveLength(4);
    expectZeroPiiKeysAndValues(sweep1.candidates, [
      onboardEmpId,
      exitDisclosedEmpId,
      secretEmpName,
      secretTitle,
      secretDesc,
    ]);

    for (const cand of sweep1.candidates) {
      expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);
      const disp = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: journeyFlow.id,
          triggerEventId: cand.triggerEventId,
          triggerEventType: 'hr.journey.overdue',
          rawPayload: cand.rawPayload,
          idempotencyKey: cand.idempotencyKey,
          deferAiSteps: false,
        },
        { actor: SYSTEM_ACTOR, orgId },
      );
      expect(disp.status).toBe('succeeded');
    }

    // Re-sweeping deduplicates all 4 (journeyItemId, bucket) pairs.
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: journeyFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(sweep2.candidates).toHaveLength(0);

    // Verify bucket progression (d1 -> d7) fires once for the next bucket on the same item.
    const d1Cand = sweep1.candidates.find((c) => c.rawPayload.journeyItemId === overdueD1ItemId)!;
    expect(d1Cand.rawPayload.bucket).toBe('d1');
    const progRows = await worker.execute<HrFlowOverdueJourneyCandidate[]>(
      'hr.flow.overdue_journey_candidates',
      {
        asOfDate: plusDays(5),
        legalEntityId: entityA,
        journeyItemId: overdueD1ItemId,
        excludeRunKeys: [d1Cand.idempotencyKey.replace(`sched:${journeyFlow.id}:jrn:`, '').toLowerCase()],
      },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(progRows).toHaveLength(1);
    expect(progRows[0]!.bucket).toBe('d7');

    // Verify stale bucket and stale dueOn payloads are blocked before executing actions.
    const staleBucketRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: journeyFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.journey.overdue',
        rawPayload: {
          journeyItemId: overdueD7ItemId,
          legalEntityId: entityA,
          dueOn: plusDays(-8),
          bucket: 'd1',
        },
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(staleBucketRes.status).toBe('blocked');
    expect(staleBucketRes.reasonCode).toBe('RECORD_UNREADABLE');

    const staleDueRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: journeyFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.journey.overdue',
        rawPayload: {
          journeyItemId: overdueD7ItemId,
          legalEntityId: entityA,
          dueOn: plusDays(-2),
          bucket: 'd7',
        },
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(staleDueRes.status).toBe('blocked');
    expect(staleDueRes.reasonCode).toBe('RECORD_UNREADABLE');

    // Verify tasks and link-only notifications contain ZERO PII/title/description/UUIDs,
    // and onboarding employee was NEVER auto-terminated.
    await admin(async (c) => {
      const { rows: tasks } = await c.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1`,
        [orgId],
      );
      expect(tasks).toHaveLength(4);
      for (const t of tasks) {
        expect(t.title).not.toMatch(UUID_RE);
        expect(t.description).not.toMatch(UUID_RE);
        expect(t.title).not.toContain(secretTitle);
        expect(t.description).not.toContain(secretDesc);
        expect(t.description).not.toContain(secretEmpName);
      }

      const { rows: notices } = await c.query<{ kind: string; detail: Record<string, unknown> }>(
        `SELECT kind, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'kernel.flow_notice'`,
        [orgId],
      );
      expect(notices).toHaveLength(4);
      for (const n of notices) {
        expect(Object.keys(n.detail).sort()).toEqual(['flowId', 'runId']);
      }

      const { rows: empRows } = await c.query<{ status: string; ended_on: string | null }>(
        `SELECT status, ended_on::text FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
        [orgId, onboardEmpId],
      );
      expect(empRows[0]!.status).toBe('active');
      expect(empRows[0]!.ended_on).toBeNull();
    });
  });

  it('blocks custom AI steps on hr.journey.overdue with CONFIDENTIAL_AI_BLOCKED and zero LLM calls', async () => {
    let aiCalls = 0;
    const forbidAiRunner = {
      executeStep: async () => {
        aiCalls += 1;
        throw new Error('AI runner must never be invoked for hr.journey.overdue');
      },
    };

    const aiFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'HR Journey AI Guard Test',
        triggerType: 'schedule',
        triggerEvent: 'hr.journey.overdue',
        legalEntityId: entityA,
        steps: [
          {
            id: 'ai_sum',
            kind: 'ai',
            actionType: 'ai.summarize',
            onAiUnavailable: 'use_deterministic_fallback',
            config: {
              language: 'vi',
              fallbackText: 'Da chan AI cho du lieu hanh trinh nhan su.',
            },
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
    const rawPayload = { journeyItemId: overdueD1ItemId, legalEntityId: entityA };
    const parked = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: aiFlow.id,
        triggerEventId: eventId,
        triggerEventType: 'hr.journey.overdue',
        rawPayload,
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
        orgId,
        flowId: aiFlow.id,
        runId: parked.pendingAiStep!.runId,
        stepIndex: parked.pendingAiStep!.stepIndex,
        idempotencyKey: parked.pendingAiStep!.idempotencyKey,
        triggerEventId: eventId,
        triggerEventType: 'hr.journey.overdue',
        rawPayload,
      },
    );
    expect(aiCalls).toBe(0);
    expect(aiRes.resume).toBe(true);
    expect(aiRes.executionMode).toBe('ai_fallback');
    expect(aiRes.reasonCode).toBe('CONFIDENTIAL_AI_BLOCKED');

    const resumed = await runAutomationFlowJob({ runtime: worker }, aiRes.dispatchJob!);
    expect(resumed.status).toBe('succeeded');

    // Sync direct path (deferAiSteps: false) also blocks AI and never invokes LLM.
    const syncRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: aiFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.journey.overdue',
        rawPayload,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(syncRes.status).toBe('succeeded');
    expect(aiCalls).toBe(0);

    // Custom flow interpolating trigger fields into org-visible task is refused.
    const leakFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'HR Journey Leak Guard Test',
        triggerType: 'schedule',
        triggerEvent: 'hr.journey.overdue',
        legalEntityId: entityA,
        steps: [
          {
            id: 'leak_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: 'Overdue {{trigger.journey.bucket}}',
            },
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
        triggerEventType: 'hr.journey.overdue',
        rawPayload,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(leakRes.status).toBe('failed');
    expect(leakRes.reasonCode).toBe('PRIVATE_SOURCE_VISIBILITY_LEAK');
  });

  it('evaluates custom hr.journey.overdue conditions before recording dedup run keys (#14178)', async () => {
    const thresholdFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'HR Journey 21d Threshold Test',
        triggerType: 'schedule',
        triggerEvent: 'hr.journey.overdue',
        legalEntityId: entityA,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'journey.daysOverdue', op: 'gte', value: 21 }],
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
    await app.execute(
      'kernel.flow.enable',
      { flowId: thresholdFlow.id },
      { actor: asUser(owner), orgId },
    );

    // overdueD14ItemId is currently 15 days overdue (bucket d14, below threshold 21).
    const beforeSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: thresholdFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(beforeSweep.candidates.some((c) => c.rawPayload.journeyItemId === overdueD14ItemId)).toBe(false);

    // Verify no CONDITIONS_NOT_MET run row was recorded for the d14 bucket.
    await admin(async (c) => {
      const { rows } = await c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM ludy_kernel.automation_flow_run
          WHERE org_id = $1 AND flow_id = $2`,
        [orgId, thresholdFlow.id],
      );
      expect(rows[0]!.cnt).toBe(0);

      // Advance due_on so the item is now 21 days overdue (still in the same d14 bucket).
      await c.query(
        `UPDATE ludy_hr.employee_journey_item SET due_on = $3::date WHERE org_id = $1 AND id = $2`,
        [orgId, overdueD14ItemId, plusDays(-21)],
      );
    });

    const afterSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: thresholdFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId },
    );
    const hit = afterSweep.candidates.find((c) => c.rawPayload.journeyItemId === overdueD14ItemId);
    expect(hit).toBeDefined();
    expect(hit!.rawPayload.daysOverdue).toBe(21);
    expect(hit!.rawPayload.bucket).toBe('d14');

    const dispatched = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: thresholdFlow.id,
        triggerEventId: hit!.triggerEventId,
        triggerEventType: 'hr.journey.overdue',
        rawPayload: hit!.rawPayload,
        idempotencyKey: hit!.idempotencyKey,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(dispatched.status).toBe('succeeded');
  });
});
