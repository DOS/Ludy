// SPDX-License-Identifier: AGPL-3.0-only
// Stage 47 S47-2 (#13211): Integration tests on PostgreSQL 17 for the KPI/OKR
// performance-linked compensation engine:
// - non-finalized appraisal refused by command and DB trigger;
// - cycle_workbench aggregates OKR progress, active allowances, linked proposal/bonus, and budget;
// - simulate calculates exact decimal.js VN + Global pay/allowance/bonus deltas and budget headroom;
// - propose creates canonical Stage 43 employee_lifecycle_change (+ optional addendum draft) and
//   optional 1-time kpi_commission_entry bonus draft with zero raw amounts/names in audit_event;
// - duplicate-raise guard, duplicate-bonus guard, cross-entity FK, immutability triggers;
// - R3 MFA + anti-self-approval + atomic recurring_allowance upsert/deactivate -> payroll.run.open;
// - 2 content-free Vy watches (`hr-perf-comp-pending-proposal`, `hr-perf-comp-unsigned-addendum`);
// - Ly 4-check brief with AI off + Global Mode zero-VN-wording + RBAC + tenancy isolation.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { askPerformanceCompBrief, PayrollPromptLeakError } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrAppraisalCycleView,
  HrAppraisalListResult,
  HrJobPayChangeView,
  HrPerformanceCompCycleWorkbenchResult,
  HrPerformanceCompProposeResult,
  HrPerformanceCompSimulateResult,
  HrRecurringAllowanceActionResult,
  HrWritten,
  TodayItem,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type UserActor,
} from '@ludy/kernel-runtime';
import {
  hrCommands,
  hrManifest,
  hrQueries,
  type HrPerformanceCompBriefSourceData,
} from '../src/index.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
  };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

const WATCH_PENDING = 'hr-perf-comp-pending-proposal';
const WATCH_UNSIGNED = 'hr-perf-comp-unsigned-addendum';
const VN_STATUTORY_RE = /BHXH|BHYT|BHTN|KPCĐ|KPCD|minimum wage|tối thiểu vùng|bảo hiểm/iu;

async function withVietnamDate<T>(dateIso: string, work: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${dateIso}T03:00:00Z`));
  try {
    return await work();
  } finally {
    vi.useRealTimers();
  }
}

suite('Stage 47 S47-2 performance-linked compensation (#13211)', () => {
  const dbName = `ludy_test_hr47_2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string, ageSec = 0): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000) - ageSec,
  });

  beforeAll(async () => {
    const rootClient = createPool(ADMIN as string);
    await rootClient.query(`CREATE DATABASE ${dbName}`);
    await rootClient.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createPool(adminUrl);
    appPool = createPool(appUrl.toString());

    rt = new Runtime(createDb(appPool), {
      manifests: [kernelManifest, hrManifest],
      subjectVault: new SubjectVault(
        new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(SUBJECT_WRAP_INFO),
      ),
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...buildKernelCommands({ store: null }), ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.allSettled([adminPool?.end(), appPool?.end()]);
    if (ADMIN) {
      const rootClient = createPool(ADMIN);
      await rootClient.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await rootClient.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await rootClient.end();
    }
  });

  async function setupOrg(
    prefix: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
  ) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string) =>
      upsertIdentity(db, {
        issuer: 'hr47-2',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr47-2.test`,
        name: `${role} S47`,
      });
    const owner = await person('owner');
    const admin = await person('admin');
    const staff = await person('staff');
    const viewer = await person('viewer');

    const created = await createOrg(rt, asUser(owner), `Org ${tag}`, undefined, undefined, locale);
    const orgId = created.orgId;
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, admin, staff, viewer],
    );
    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(userId: string, name: string, input: unknown = {}, actor = asMfa(userId)) =>
      rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}, actor = asUser(userId)) =>
      rt.query<O>(name, input, { actor, orgId });

    const addEmployee = async (displayName: string, baseWage: string, userId?: string) => {
      const added = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
        legalEntityId,
        displayName,
        ...(userId ? { userId } : {}),
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage },
      });
      return added.employeeId as string;
    };

    const createFinalizedReview = async (employeeId: string, finalize = true) => {
      const cycle = await exec<HrAppraisalCycleView>(owner, 'hr.appraisal.cycle.create', {
        legalEntityId,
        title: `Cycle ${tag}`,
        periodLabel: '2026-H1',
        okrQuarter: '2026-Q2',
        startsOn: '2026-01-01',
        endsOn: '2026-06-30',
        employeeIds: [employeeId],
        openImmediately: true,
      });
      const list = await query<HrAppraisalListResult>(owner, 'hr.appraisal.list', {
        cycleId: cycle.id,
        limit: 10,
      });
      const participant = list.participants[0]!;
      await exec(owner, 'hr.appraisal.manager.submit', {
        participantId: participant.id,
        managerSummary: 'Consistent delivery across sprint targets.',
        managerRatingBand: 'exceeds',
      });
      if (finalize) {
        await exec(owner, 'hr.appraisal.finalize', {
          participantId: participant.id,
          finalRatingBand: 'exceeds',
          finalOutcome: 'commend',
        });
      }
      return { cycleId: cycle.id, participantId: participant.id };
    };

    return {
      orgId,
      legalEntityId,
      owner,
      admin,
      staff,
      viewer,
      exec,
      query,
      addEmployee,
      createFinalizedReview,
    };
  }

  it('runs end-to-end VN appraisal -> simulate -> propose (pay + allowance + bonus + addendum) -> MFA approve -> payroll sync & Vy watches', async () => {
    const o = await setupOrg('vn-e2e');
    const empId = await o.addEmployee('Nguyen Thi Perf S47', '18000000', o.staff);

    // Seed an existing phone allowance to deactivate/replace, and a lunch allowance to keep.
    const oldPhone = await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: empId,
      code: 'phone',
      label: 'Phone old',
      amount: '300000',
      taxExemptAmount: '300000',
      namedInContract: true,
      calcBasis: 'flat_monthly',
      effectiveFrom: '2026-01-01',
    });

    // Configure org monthly budget cap tight enough to trigger exceedsCap warning.
    await o.exec(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-08',
      scopeType: 'org',
      payrollCapVnd: '22000000',
      employerBurdenIncluded: true,
    });

    const { cycleId, participantId } = await o.createFinalizedReview(empId, true);

    // Workbench shows finalized appraisal, active allowance, and budget summary.
    const wb = await o.query<HrPerformanceCompCycleWorkbenchResult>(o.owner, 'hr.performance_comp.cycle_workbench', {
      cycleId,
    });
    expect(wb.items).toHaveLength(1);
    expect(wb.items[0]!.reviewParticipantId).toBe(participantId);
    expect(wb.items[0]!.activeAllowances).toHaveLength(1);
    expect(wb.budgetSummary).not.toBeNull();

    // Simulate pay raise + phone allowance upsert + lunch allowance insert + 1-time KPI bonus.
    const sim = await o.query<HrPerformanceCompSimulateResult>(o.owner, 'hr.performance_comp.simulate', {
      reviewParticipantId: participantId,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      newBaseWage: '22000000',
      allowanceChanges: [
        {
          op: 'deactivate',
          allowanceId: oldPhone.allowanceId,
          code: 'phone',
          effectiveTo: '2026-07-31',
        },
        {
          op: 'upsert',
          code: 'phone',
          label: 'Phone revised',
          amount: '500000',
          taxExemptAmount: '500000',
          namedInContract: true,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-08-01',
        },
        {
          op: 'upsert',
          code: 'lunch',
          label: 'Lunch allowance',
          amount: '730000',
          taxExemptAmount: '730000',
          namedInContract: true,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-08-01',
        },
      ],
      kpiBonusAmount: '3000000',
      bonusPeriodMonth: '2026-08',
    });
    expect(sim.localizationPack).toBe('vn');
    expect(sim.hasPayChange).toBe(true);
    expect(sim.hasAllowanceChange).toBe(true);
    expect(sim.hasBonusProposal).toBe(true);
    expect(sim.budgetImpact?.exceedsCap).toBe(true);
    expect(sim.allowanceMonthlyBefore).toBe('300000');
    expect(sim.allowanceMonthlyAfter).toBe('1230000');
    expect(sim.allowanceMonthlyDelta).toBe('930000');

    // RBAC: member and viewer refused on all performance_comp endpoints.
    for (const userId of [o.staff, o.viewer]) {
      await expect(
        o.query(userId, 'hr.performance_comp.cycle_workbench', { cycleId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.query(userId, 'hr.performance_comp.simulate', {
          reviewParticipantId: participantId,
          effectiveOn: '2026-08-01',
          newBaseWage: '22000000',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.exec(userId, 'hr.performance_comp.propose', {
          reviewParticipantId: participantId,
          effectiveOn: '2026-08-01',
          newBaseWage: '22000000',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    // Propose creates Stage 43 change + addendum draft + KPI bonus draft.
    const proposal = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: participantId,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      newBaseWage: '22000000',
      allowanceChanges: [
        {
          op: 'deactivate',
          allowanceId: oldPhone.allowanceId,
          code: 'phone',
          effectiveTo: '2026-07-31',
        },
        {
          op: 'upsert',
          code: 'phone',
          label: 'Phone revised',
          amount: '500000',
          taxExemptAmount: '500000',
          namedInContract: true,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-08-01',
        },
        {
          op: 'upsert',
          code: 'lunch',
          label: 'Lunch allowance',
          amount: '730000',
          taxExemptAmount: '730000',
          namedInContract: true,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-08-01',
        },
      ],
      kpiBonusAmount: '3000000',
      bonusPeriodMonth: '2026-08',
      createAddendumDraft: true,
    });
    expect(proposal.change).not.toBeNull();
    expect(proposal.bonusEntry).not.toBeNull();
    expect(proposal.contractAddendumId).not.toBeNull();
    const changeId = proposal.change!.id;

    // Audit trail holds zero raw amounts or employee names.
    const auditRows = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.performance_comp.propose'`,
      [o.orgId],
    );
    const auditText = JSON.stringify(auditRows.rows);
    expect(auditText).not.toContain('22000000');
    expect(auditText).not.toContain('3000000');
    expect(auditText).not.toContain('Nguyen Thi Perf S47');

    // Duplicate-raise and duplicate-bonus guards block second proposal.
    await expect(
      o.exec(o.owner, 'hr.performance_comp.propose', {
        reviewParticipantId: participantId,
        effectiveOn: '2026-09-01',
        newBaseWage: '23000000',
      }),
    ).rejects.toMatchObject({ code: 'HR_PERF_COMP_DUPLICATE_PROPOSAL', status: 409 });
    await expect(
      o.exec(o.owner, 'hr.performance_comp.propose', {
        reviewParticipantId: participantId,
        effectiveOn: '2026-09-01',
        kpiBonusAmount: '1000000',
      }),
    ).rejects.toMatchObject({ code: 'HR_PERF_COMP_DUPLICATE_BONUS', status: 409 });

    // 2 content-free Vy watches emit while pending approval & unsigned addendum.
    const todayBefore = await o.query<TodayItem[]>(o.owner, 'hr.today', {});
    const pendingWatch = todayBefore.find((i) => i.id === WATCH_PENDING);
    const unsignedWatch = todayBefore.find((i) => i.id === WATCH_UNSIGNED);
    expect(pendingWatch).toMatchObject({ count: 1, title: { key: 'hr.perfCompPendingProposal', params: { count: 1 } } });
    expect(unsignedWatch).toMatchObject({ count: 1, title: { key: 'hr.perfCompUnsignedAddendum', params: { count: 1 } } });
    expect(JSON.stringify([pendingWatch, unsignedWatch])).not.toContain('Nguyen Thi Perf S47');
    expect(JSON.stringify([pendingWatch, unsignedWatch])).not.toContain('22000000');

    // R3 fresh MFA and anti-self-approval enforced on approve.
    await expect(
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId }, asUser(o.admin)),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });
    await expect(
      o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.approve', { changeId }, asMfa(o.owner)),
    ).rejects.toMatchObject({ code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 });

    // Approve on effective date applies employment + recurring_allowance atomically!
    const approved = await withVietnamDate('2026-08-01', () =>
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId }, asMfa(o.admin)),
    );
    expect(approved.status).toBe('applied');

    const activeAllowances = await adminPool.query<{ code: string; amount: string; active: boolean }>(
      `SELECT code, amount::text, active FROM ludy_hr.recurring_allowance
        WHERE org_id = $1 AND employee_id = $2 ORDER BY code, active DESC`,
      [o.orgId, empId],
    );
    expect(activeAllowances.rows.filter((r) => r.active)).toEqual([
      { code: 'lunch', amount: '730000.00', active: true },
      { code: 'phone', amount: '500000.00', active: true },
    ]);

    // Opening draft payroll for 2026-08 pulls the updated base wage AND recurring allowances automatically!
    const run = await o.exec<{ runId: string; lines: number }>(o.owner, 'hr.payroll.run.open', {
      legalEntityId: o.legalEntityId,
      month: '2026-08',
    });
    const lineRes = await adminPool.query<{ gross: string; inputs: { allowances?: Array<{ amount: string }> } }>(
      `SELECT gross::text, inputs FROM ludy_hr.payroll_line WHERE org_id = $1 AND run_id = $2 AND employee_id = $3`,
      [o.orgId, run.runId, empId],
    );
    const allowanceSum = (lineRes.rows[0]?.inputs.allowances ?? []).reduce((acc, a) => acc + Number(a.amount), 0);
    expect(allowanceSum).toBe(1230000);
    expect(Number(lineRes.rows[0]?.gross)).toBe(23230000);

    // Watches clear once proposal is applied.
    const todayAfter = await o.query<TodayItem[]>(o.owner, 'hr.today', {});
    expect(todayAfter.find((i) => i.id === WATCH_PENDING)).toBeUndefined();
    expect(todayAfter.find((i) => i.id === WATCH_UNSIGNED)).toBeUndefined();

    // Immutability triggers block changing review_participant_id or allowance_changes post-insert.
    await expect(
      adminPool.query(
        `UPDATE ludy_hr.employee_lifecycle_change SET review_participant_id = NULL WHERE org_id = $1 AND id = $2`,
        [o.orgId, changeId],
      ),
    ).rejects.toThrow(/HR_LIFECYCLE_CHANGE_IMMUTABLE_COLUMN/);
    await expect(
      adminPool.query(
        `UPDATE ludy_hr.kpi_commission_entry SET review_participant_id = NULL WHERE org_id = $1 AND id = $2`,
        [o.orgId, proposal.bonusEntry!.id],
      ),
    ).rejects.toThrow(/HR_KPI_COMMISSION_IMMUTABLE_COLUMN/);
  }, 180_000);

  it('blocks non-finalized appraisals, cross-entity links, and self-proposals', async () => {
    const o = await setupOrg('guards');
    const empId = await o.addEmployee('Le Van Guard S47', '15000000');
    const adminEmpId = await o.addEmployee('Admin Subject S47', '16000000', o.admin);
    const { participantId: unfinalizedRp } = await o.createFinalizedReview(empId, false);
    const { participantId: adminRp } = await o.createFinalizedReview(adminEmpId, true);

    await expect(
      o.exec(o.owner, 'hr.performance_comp.propose', {
        reviewParticipantId: unfinalizedRp,
        effectiveOn: '2026-08-01',
        newBaseWage: '17000000',
      }),
    ).rejects.toMatchObject({ code: 'HR_PERF_COMP_REVIEW_NOT_FINALIZED', status: 409 });

    // Self-proposal blocked in multi-member org.
    await expect(
      o.exec(o.admin, 'hr.performance_comp.propose', {
        reviewParticipantId: adminRp,
        effectiveOn: '2026-08-01',
        newBaseWage: '18000000',
      }),
    ).rejects.toMatchObject({ code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 });

    // Direct SQL INSERT linking non-finalized review_participant in user context rejected by write guard.
    await expect(
      createDb(adminPool)
        .transaction()
        .execute(async (trx) => {
          await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
            'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.owner}::uuid,
            'role', 'owner', 'le_scope', jsonb_build_array('*'), 'flags', '[]'::jsonb
          ))`.execute(trx);
          await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
          await sql`
            INSERT INTO ludy_hr.employee_lifecycle_change (
              org_id, legal_entity_id, employee_id, change_kind, effective_on,
              status, currency, review_participant_id, created_by
            ) VALUES (
              ${o.orgId}::uuid, ${o.legalEntityId}::uuid, ${empId}::uuid, 'raise', '2026-08-01',
              'pending_approval', 'VND', ${unfinalizedRp}::uuid, ${o.owner}::uuid
            )
          `.execute(trx);
        }),
    ).rejects.toThrow(/HR_LIFECYCLE_CHANGE_REVIEW_INVALID/);

    // Cross-entity composite FK blocks linking a review_participant from legal entity A on a row in legal entity B.
    const otherLe = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, is_default) VALUES ($1, 'Entity B S47', false) RETURNING id`,
        [o.orgId],
      )
    ).rows[0]!.id;
    const empB = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: otherLe,
      displayName: 'Entity B Staff',
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '15000000' },
    });
    await expect(
      adminPool.query(
        `INSERT INTO ludy_hr.employee_lifecycle_change (
           org_id, legal_entity_id, employee_id, change_kind, effective_on,
           status, currency, review_participant_id
         ) VALUES ($1, $2, $3, 'raise', '2026-08-01', 'pending_approval', 'VND', $4)`,
        [o.orgId, otherLe, empB.employeeId, adminRp],
      ),
    ).rejects.toThrow(/employee_lifecycle_change_review_participant_fk/);
  }, 180_000);

  it('supports Global Mode orgs with USD decimals, AI-off 4-check brief, zero VN wording, and PayrollPromptLeakError', async () => {
    const o = await setupOrg('global', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const empId = await o.addEmployee('Global Secret Name S47', '4000.00');
    const { participantId } = await o.createFinalizedReview(empId, true);

    const sim = await o.query<HrPerformanceCompSimulateResult>(o.owner, 'hr.performance_comp.simulate', {
      reviewParticipantId: participantId,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      newBaseWage: '4600.00',
      allowanceChanges: [
        {
          op: 'upsert',
          code: 'housing',
          label: 'Remote stipend',
          amount: '250.00',
          namedInContract: true,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-08-01',
        },
      ],
      kpiBonusAmount: '500.00',
    });
    expect(sim.localizationPack).toBe('global');
    expect(sim.currency).toBe('USD');
    expect(sim.before.gross).toBe('4000.00');
    expect(sim.after.gross).toBe('4850.00');
    expect(sim.allowanceMonthlyAfter).toBe('250.00');

    const briefSrc = await o.query<HrPerformanceCompBriefSourceData>(o.owner, 'hr.performance_comp.brief_read', {
      reviewParticipantId: participantId,
      effectiveOn: '2026-08-01',
      newBaseWage: '4600.00',
      lang: 'en',
      checksOnly: true,
    });
    expect(briefSrc.forbiddenTerms).toContain('Global Secret Name S47');
    expect(JSON.stringify(briefSrc.source)).not.toContain('Global Secret Name S47');

    const outcome = await askPerformanceCompBrief(
      { language: 'en', source: briefSrc.source },
      { skip: 'off', forbidden: briefSrc.forbiddenTerms },
    );
    expect(outcome.checks).toHaveLength(4);
    expect(outcome.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(VN_STATUTORY_RE.test(JSON.stringify(outcome))).toBe(false);

    // If a forbidden term somehow sneaks into the source, prompt builder throws PayrollPromptLeakError.
    await expect(
      askPerformanceCompBrief(
        { language: 'en', source: { ...briefSrc.source, employeeAlias: 'Global Secret Name S47' } },
        { skip: 'off', forbidden: briefSrc.forbiddenTerms },
      ),
    ).rejects.toThrow(PayrollPromptLeakError);
  }, 180_000);
});
