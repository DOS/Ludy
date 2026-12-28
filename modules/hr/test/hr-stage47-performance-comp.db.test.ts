// SPDX-License-Identifier: AGPL-3.0-only
// Stage 47 S47-2 (#13211): Integration tests on PostgreSQL 17 for the KPI/OKR
// performance-linked compensation engine:
// - non-finalized appraisal refused by command and DB trigger;
// - cycle_workbench aggregates OKR progress, active allowances, linked proposal/bonus, and budget;
// - simulate calculates exact decimal.js VN + Global pay/allowance/bonus deltas and budget headroom;
// - propose creates canonical Stage 43 employee_lifecycle_change (+ optional addendum draft) and
//   optional 1-time kpi_commission_entry bonus draft with zero raw amounts/names in audit_event;
// - duplicate-raise guard, duplicate-bonus guard;
// - atomic history-preserving recurring_allowance upsert/deactivate
//   -> prior-month (July) payroll keeps old allowance AND target month (August) pays new allowance;
// - 2 content-free Vy watches (`hr-perf-comp-pending-proposal`, `hr-perf-comp-unsigned-addendum`);
// - per_worked_day budget fallback, explicit null-rate noDelta, allowance-only ceiling check, addendum summary;
// - brief_read zero-PII pseudonymization + Global Mode zero-VN-wording.
// (Security invariants live in apps/kernel/test/invariant/hr-stage47-performance-comp.db.test.ts.)
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrAppraisalCycleView,
  HrAppraisalListResult,
  HrJobPayChangeApplyDueResult,
  HrJobPayChangeView,
  HrPerformanceCompCycleWorkbenchResult,
  HrPerformanceCompProposeResult,
  HrPerformanceCompSimulateResult,
  HrRecurringAllowanceActionResult,
  HrRunSheet,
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
import { money } from '@ludy/l10n-vn';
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
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    const shipped = ['kernel', 'hr'] as const;
    rt = new Runtime(createDb(appPool), {
      manifests: [kernelManifest.tables, hrManifest.tables],
      subjectVault: new SubjectVault(
        new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(SUBJECT_WRAP_INFO),
      ),
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...hrCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...hrQueries,
      ],
    });
  }, 420_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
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

    const createFinalizedReview = async (employeeId: string, finalize = true, periodLabel = '2026-H1') => {
      const cycle = await exec<HrAppraisalCycleView>(owner, 'hr.appraisal.cycle.create', {
        legalEntityId,
        title: `Cycle ${tag} ${periodLabel}`,
        periodLabel,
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

  it('runs end-to-end VN appraisal -> simulate -> propose -> MFA approve -> preserves July allowance & updates August payroll + Vy watches', async () => {
    const o = await setupOrg('vn-e2e');
    const empId = await o.addEmployee('Nguyen Thi Perf S47', '18000000', o.staff);

    // Seed an existing phone allowance active from Jan 2026.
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

    // Annual budget plan + tight Aug 2026 monthly budget plan.
    await o.exec(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: null,
      scopeType: 'org',
      payrollCapVnd: '360000000',
      employerBurdenIncluded: true,
    });
    await o.exec(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-08',
      scopeType: 'org',
      payrollCapVnd: '22000000',
      employerBurdenIncluded: true,
    });

    const { cycleId, participantId } = await o.createFinalizedReview(empId, true);

    const wb = await o.query<HrPerformanceCompCycleWorkbenchResult>(o.owner, 'hr.performance_comp.cycle_workbench', {
      cycleId,
    });
    expect(wb.items).toHaveLength(1);
    expect(wb.items[0]!.reviewParticipantId).toBe(participantId);
    expect(wb.items[0]!.activeAllowances).toHaveLength(1);
    expect(wb.budgetSummary).not.toBeNull();

    const sim = await o.query<HrPerformanceCompSimulateResult>(o.owner, 'hr.performance_comp.simulate', {
      reviewParticipantId: participantId,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      newBaseWage: '22000000',
      allowanceChanges: [
        {
          op: 'upsert',
          allowanceId: oldPhone.allowanceId,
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

    const proposal = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: participantId,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      newBaseWage: '22000000',
      allowanceChanges: [
        {
          op: 'upsert',
          allowanceId: oldPhone.allowanceId,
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
    expect(proposal.change?.reviewParticipantId).toBe(participantId);
    expect(proposal.change?.allowanceChanges).toHaveLength(2);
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

    // Pending approval emits the pending-proposal watch; unsigned-addendum watch waits until the change is scheduled
    // so its count matches its destination queue (`filter=scheduled_changes`).
    const todayPending = await o.query<TodayItem[]>(o.owner, 'hr.today', {});
    const pendingWatch = todayPending.find((i) => i.id === WATCH_PENDING);
    expect(pendingWatch).toMatchObject({ count: 1, title: { key: 'hr.perfCompPendingProposal', params: { count: 1 } } });
    expect(todayPending.find((i) => i.id === WATCH_UNSIGNED)).toBeUndefined();
    expect(JSON.stringify(pendingWatch)).not.toContain('Nguyen Thi Perf S47');
    expect(JSON.stringify(pendingWatch)).not.toContain('22000000');

    // Approve before the effective date -> transitions to `scheduled`, emitting the unsigned-addendum watch.
    const approved = await withVietnamDate('2026-07-15', () =>
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId }, asMfa(o.admin)),
    );
    expect(approved.status).toBe('scheduled');

    const todayScheduled = await o.query<TodayItem[]>(o.owner, 'hr.today', {});
    expect(todayScheduled.find((i) => i.id === WATCH_PENDING)).toBeUndefined();
    const unsignedWatch = todayScheduled.find((i) => i.id === WATCH_UNSIGNED);
    expect(unsignedWatch).toMatchObject({ count: 1, title: { key: 'hr.perfCompUnsignedAddendum', params: { count: 1 } } });
    expect(JSON.stringify(unsignedWatch)).not.toContain('Nguyen Thi Perf S47');
    expect(JSON.stringify(unsignedWatch)).not.toContain('22000000');

    // Apply on effective date -> applies employment + history-preserving recurring_allowance atomically!
    const applied = await withVietnamDate('2026-08-01', () =>
      o.exec<HrJobPayChangeApplyDueResult>(o.admin, 'hr.job_pay_change.apply_due', { changeId }),
    );
    expect(applied.appliedCount).toBe(1);

    // History check: July 2026 unpaid run STILL pays the old 300,000 phone allowance (not lost!).
    const julyRun = await o.exec<{ runId: string }>(o.owner, 'hr.payroll.run.open', {
      legalEntityId: o.legalEntityId,
      month: '2026-07',
    });
    const julyLine = await adminPool.query<{ gross: string; inputs: { allowances?: Array<{ amount: string }> } }>(
      `SELECT gross::text, inputs FROM ludy_hr.payroll_line WHERE org_id = $1 AND run_id = $2 AND employee_id = $3`,
      [o.orgId, julyRun.runId, empId],
    );
    const julyAllowanceSum = (julyLine.rows[0]?.inputs.allowances ?? []).reduce(
      (acc, a) => acc.plus(money(a.amount)),
      money('0'),
    );
    expect(julyAllowanceSum.toFixed()).toBe('300000');
    expect(money(julyLine.rows[0]!.gross).toFixed()).toBe('18300000');

    // August 2026 draft run pays the NEW 500,000 phone + 730,000 lunch = 1,230,000 + 22,000,000 base.
    const augRun = await o.exec<{ runId: string }>(o.owner, 'hr.payroll.run.open', {
      legalEntityId: o.legalEntityId,
      month: '2026-08',
    });
    const augLine = await adminPool.query<{ gross: string; inputs: { allowances?: Array<{ amount: string }> } }>(
      `SELECT gross::text, inputs FROM ludy_hr.payroll_line WHERE org_id = $1 AND run_id = $2 AND employee_id = $3`,
      [o.orgId, augRun.runId, empId],
    );
    const augAllowanceSum = (augLine.rows[0]?.inputs.allowances ?? []).reduce(
      (acc, a) => acc.plus(money(a.amount)),
      money('0'),
    );
    expect(augAllowanceSum.toFixed()).toBe('1230000');
    expect(money(augLine.rows[0]!.gross).toFixed()).toBe('23230000');

    // Watches clear once proposal is applied.
    const todayAfter = await o.query<TodayItem[]>(o.owner, 'hr.today', {});
    expect(todayAfter.find((i) => i.id === WATCH_PENDING)).toBeUndefined();
    expect(todayAfter.find((i) => i.id === WATCH_UNSIGNED)).toBeUndefined();
  }, 180_000);

  it('computes per_worked_day budget fallback, ignores explicit null rates in noDelta, checks ceilings on allowance-only changes, and states allowance terms in addendum summary', async () => {
    const o = await setupOrg('vn-p2');
    // Include an unused hourlyRate on the monthly employment row to verify explicit null rates stay no-ops.
    const addedP2 = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Tran Van P2 S47',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        payBasis: 'monthly',
        baseWage: '46000000',
        hourlyRate: '100000',
      },
    });
    const empId = addedP2.employeeId as string;

    // Seed a per_worked_day lunch allowance (100,000/day, cap 26 -> 2,600,000/month fallback).
    await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: empId,
      code: 'lunch',
      label: 'Daily meal',
      amount: '100000',
      taxExemptAmount: '0',
      namedInContract: false,
      calcBasis: 'per_worked_day',
      prorateCapDays: '26',
      effectiveFrom: '2026-01-01',
    });
    await o.exec(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-08',
      scopeType: 'org',
      payrollCapVnd: '50000000',
      employerBurdenIncluded: false,
    });

    const { participantId } = await o.createFinalizedReview(empId, true);

    await expect(
      o.exec(o.owner, 'hr.performance_comp.propose', {
        reviewParticipantId: participantId,
        effectiveOn: '2026-08-01',
        newHourlyRate: null,
        newPieceRate: null,
      }),
    ).rejects.toMatchObject({ code: 'HR_PERF_COMP_NO_DELTA', status: 422 });

    // No payroll run exists yet: budget fallback must include 26 * 100,000 = 2,600,000, not 100,000.
    const sim = await o.query<HrPerformanceCompSimulateResult>(o.owner, 'hr.performance_comp.simulate', {
      reviewParticipantId: participantId,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      allowanceChanges: [
        {
          op: 'upsert',
          code: 'responsibility',
          label: 'Lead stipend',
          amount: '2000000',
          taxExemptAmount: '0',
          namedInContract: true,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-08-01',
          effectiveTo: '2026-12-31',
        },
      ],
    });
    expect(sim.hasPayChange).toBe(false);
    expect(sim.hasAllowanceChange).toBe(true);
    expect(money(sim.budgetImpact!.currentCommittedMonthly).toFixed()).toBe('48600000');

    // Allowance-only change with namedInContract=true crossing the 2026-07+ social insurance ceiling (20 * 2,530,000 = 50,600,000) must be flagged.
    const briefSrc = await o.query<HrPerformanceCompBriefSourceData>(o.owner, 'hr.performance_comp.brief_read', {
      reviewParticipantId: participantId,
      effectiveOn: '2026-08-01',
      allowanceChanges: [
        {
          op: 'upsert',
          code: 'responsibility',
          label: 'Lead stipend',
          amount: '5000000',
          taxExemptAmount: '0',
          namedInContract: true,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-08-01',
          effectiveTo: '2026-12-31',
        },
      ],
      lang: 'vi',
      checksOnly: true,
    });
    expect(briefSrc.source.hasPayChange).toBe(false);
    expect(briefSrc.source.crossesSocialCeiling).toBe(true);

    // Addendum changeSummary must state calcBasis, prorateCapDays, and effectiveTo for the PDF.
    const proposal = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: participantId,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      allowanceChanges: [
        {
          op: 'upsert',
          code: 'phone',
          label: 'Field phone',
          amount: '50000',
          taxExemptAmount: '0',
          namedInContract: false,
          calcBasis: 'per_worked_day',
          prorateCapDays: '22',
          effectiveFrom: '2026-08-01',
          effectiveTo: '2026-12-31',
        },
      ],
      createAddendumDraft: true,
    });
    const addendum = await adminPool.query<{ change_summary: string }>(
      `SELECT change_summary FROM ludy_hr.contract_addendum WHERE org_id = $1 AND id = $2`,
      [o.orgId, proposal.contractAddendumId],
    );
    const summary = addendum.rows[0]!.change_summary;
    expect(summary).toContain('/ngày công');
    expect(summary).toContain('22');
    expect(summary).toContain('2026-12-31');
  }, 180_000);

  it('supports Global Mode USD decimals, zero VN statutory wording in brief_read, and rejects 3-decimal storage truncation', async () => {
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
    expect(VN_STATUTORY_RE.test(JSON.stringify(briefSrc.source))).toBe(false);
    expect(briefSrc.source.belowMinimumWage).toBe(false);
    expect(briefSrc.source.crossesSocialCeiling).toBe(false);
    expect(briefSrc.source.crossesUnemploymentCeiling).toBe(false);
  }, 180_000);

  it('rejects stale superseded allowanceId across sequential proposals targeting the same other allowance row (#13246)', async () => {
    const o = await setupOrg('other-superseded');
    const emp1 = await o.addEmployee('Le Van Other One', '18000000');
    const origOther = await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: emp1,
      code: 'other',
      label: 'Parking stipend',
      amount: '400000',
      taxExemptAmount: '0',
      namedInContract: false,
      calcBasis: 'flat_monthly',
      effectiveFrom: '2026-01-01',
    });

    const { participantId: rp1 } = await o.createFinalizedReview(emp1, true, '2026-H1');
    const p1 = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rp1,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      allowanceChanges: [
        {
          op: 'upsert',
          allowanceId: origOther.allowanceId,
          code: 'other',
          label: 'Parking stipend v2',
          amount: '600000',
          taxExemptAmount: '0',
          namedInContract: false,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-08-01',
        },
      ],
    });
    const approved1 = await withVietnamDate('2026-08-01', () =>
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: p1.change!.id }, asMfa(o.admin)),
    );
    expect(approved1.status).toBe('applied');

    const rowsAfter1 = await adminPool.query<{ id: string; effective_from: Date | string; effective_to: Date | string | null; amount: string }>(
      `SELECT id, effective_from, effective_to, amount::text
         FROM ludy_hr.recurring_allowance
        WHERE org_id = $1 AND employee_id = $2 AND code = 'other'
        ORDER BY effective_from ASC`,
      [o.orgId, emp1],
    );
    expect(rowsAfter1.rows).toHaveLength(2);
    const v2Id = rowsAfter1.rows[1]!.id;
    expect(String(rowsAfter1.rows[0]!.effective_to).slice(0, 10)).toBe('2026-07-31');

    // Stale superseded allowanceId must fail on both simulate and propose (same month and later month).
    const { participantId: rp2 } = await o.createFinalizedReview(emp1, true, '2026-H2');
    for (const effOn of ['2026-08-01', '2026-09-01']) {
      await expect(
        o.query(o.owner, 'hr.performance_comp.simulate', {
          reviewParticipantId: rp2,
          changeKind: 'raise',
          effectiveOn: effOn,
          allowanceChanges: [
            {
              op: 'upsert',
              allowanceId: origOther.allowanceId,
              code: 'other',
              label: 'Parking stipend stale',
              amount: '750000',
              taxExemptAmount: '0',
              namedInContract: false,
              calcBasis: 'flat_monthly',
              effectiveFrom: effOn,
            },
          ],
        }),
      ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_SUPERSEDED', status: 409 });
      await expect(
        o.exec(o.owner, 'hr.performance_comp.propose', {
          reviewParticipantId: rp2,
          changeKind: 'raise',
          effectiveOn: effOn,
          allowanceChanges: [
            {
              op: 'upsert',
              allowanceId: origOther.allowanceId,
              code: 'other',
              label: 'Parking stipend stale',
              amount: '750000',
              taxExemptAmount: '0',
              namedInContract: false,
              calcBasis: 'flat_monthly',
              effectiveFrom: effOn,
            },
          ],
        }),
      ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_SUPERSEDED', status: 409 });
    }

    // Current row ID (v2) succeeds cleanly.
    const p2 = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rp2,
      changeKind: 'raise',
      effectiveOn: '2026-09-01',
      allowanceChanges: [
        {
          op: 'upsert',
          allowanceId: v2Id,
          code: 'other',
          label: 'Parking stipend v3',
          amount: '750000',
          taxExemptAmount: '0',
          namedInContract: false,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-09-01',
        },
      ],
    });
    const approved2 = await withVietnamDate('2026-09-01', () =>
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: p2.change!.id }, asMfa(o.admin)),
    );
    expect(approved2.status).toBe('applied');

    // Concurrent-pending sequential case: both proposals reference r3 while active;
    // approving A supersedes r3, so approving B must reject with HR_ALLOWANCE_SUPERSEDED and insert no duplicate row.
    const emp2 = await o.addEmployee('Le Van Other Two', '18000000');
    const r3 = await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: emp2,
      code: 'other',
      label: 'Uniform stipend',
      amount: '300000',
      taxExemptAmount: '0',
      namedInContract: false,
      calcBasis: 'flat_monthly',
      effectiveFrom: '2026-01-01',
    });
    const { participantId: rpA } = await o.createFinalizedReview(emp2, true, '2026-H1-A');
    const { participantId: rpB } = await o.createFinalizedReview(emp2, true, '2026-H2-B');

    const propA = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rpA,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      allowanceChanges: [
        {
          op: 'upsert',
          allowanceId: r3.allowanceId,
          code: 'other',
          label: 'Uniform stipend A',
          amount: '500000',
          taxExemptAmount: '0',
          namedInContract: false,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-08-01',
        },
      ],
    });
    const propB = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rpB,
      changeKind: 'raise',
      effectiveOn: '2026-09-01',
      allowanceChanges: [
        {
          op: 'upsert',
          allowanceId: r3.allowanceId,
          code: 'other',
          label: 'Uniform stipend B',
          amount: '700000',
          taxExemptAmount: '0',
          namedInContract: false,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-09-01',
        },
      ],
    });

    // Approving A and B BEFORE either takes effect (both scheduled): A schedules, B must be rejected
    // with HR_ALLOWANCE_SCHEDULED_CONFLICT so B cannot later fail apply_due and block payroll approval.
    const appA = await withVietnamDate('2026-07-15', () =>
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: propA.change!.id }, asMfa(o.admin)),
    );
    expect(appA.status).toBe('scheduled');

    await expect(
      withVietnamDate('2026-07-15', () =>
        o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: propB.change!.id }, asMfa(o.admin)),
      ),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_SCHEDULED_CONFLICT', status: 409 });

    // Apply due A on 2026-08-01; B still rejects on both early and on-date approve.
    await withVietnamDate('2026-08-01', () =>
      o.exec(o.admin, 'hr.job_pay_change.apply_due', { asOfDate: '2026-08-01' }, asMfa(o.admin)),
    );

    await expect(
      withVietnamDate('2026-08-01', () =>
        o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: propB.change!.id }, asMfa(o.admin)),
      ),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_SUPERSEDED', status: 409 });

    await expect(
      withVietnamDate('2026-09-01', () =>
        o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: propB.change!.id }, asMfa(o.admin)),
      ),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_SUPERSEDED', status: 409 });

    const emp2Rows = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_hr.recurring_allowance WHERE org_id = $1 AND employee_id = $2 AND code = 'other'`,
      [o.orgId, emp2],
    );
    expect(emp2Rows.rows).toHaveLength(2);

    // Stale deactivate targeting an already-superseded allowanceId (both later month and same-month boundary) must reject.
    const { participantId: rpDeactLater } = await o.createFinalizedReview(emp1, true, '2026-D1');
    await expect(
      o.exec(o.owner, 'hr.performance_comp.propose', {
        reviewParticipantId: rpDeactLater,
        changeKind: 'pay_adjustment',
        effectiveOn: '2026-09-01',
        allowanceChanges: [
          {
            op: 'deactivate',
            allowanceId: origOther.allowanceId,
            code: 'other',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_SUPERSEDED', status: 409 });
    await expect(
      o.exec(o.owner, 'hr.performance_comp.propose', {
        reviewParticipantId: rpDeactLater,
        changeKind: 'pay_adjustment',
        effectiveOn: '2026-08-01',
        allowanceChanges: [
          {
            op: 'deactivate',
            allowanceId: origOther.allowanceId,
            code: 'other',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_SUPERSEDED', status: 409 });

    // Non-'other' codes (e.g. phone): sequential August + October scheduled upserts both succeed and apply in order;
    // and resolving after apply still finds the current row by code when a newer row covers effFrom.
    const emp3 = await o.addEmployee('Le Van Phone Chain', '18000000');
    const oldPhone = await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: emp3,
      code: 'phone',
      label: 'Phone v1',
      amount: '200000',
      taxExemptAmount: '200000',
      namedInContract: false,
      calcBasis: 'flat_monthly',
      effectiveFrom: '2026-01-01',
    });
    const { participantId: rpP1 } = await o.createFinalizedReview(emp3, true, '2026-P1');
    const { participantId: rpP2 } = await o.createFinalizedReview(emp3, true, '2026-P2');
    const pPhone1 = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rpP1,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      allowanceChanges: [
        {
          op: 'upsert',
          allowanceId: oldPhone.allowanceId,
          code: 'phone',
          label: 'Phone v2',
          amount: '300000',
          taxExemptAmount: '300000',
          namedInContract: false,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-08-01',
        },
      ],
    });
    const pPhone2 = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rpP2,
      changeKind: 'raise',
      effectiveOn: '2026-10-01',
      allowanceChanges: [
        {
          op: 'upsert',
          allowanceId: oldPhone.allowanceId,
          code: 'phone',
          label: 'Phone v3',
          amount: '400000',
          taxExemptAmount: '400000',
          namedInContract: false,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-10-01',
        },
      ],
    });
    const schedPhone1 = await withVietnamDate('2026-07-15', () =>
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: pPhone1.change!.id }, asMfa(o.admin)),
    );
    const schedPhone2 = await withVietnamDate('2026-07-15', () =>
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: pPhone2.change!.id }, asMfa(o.admin)),
    );
    expect(schedPhone1.status).toBe('scheduled');
    expect(schedPhone2.status).toBe('scheduled');
    await withVietnamDate('2026-08-01', () =>
      o.exec(o.admin, 'hr.job_pay_change.apply_due', { asOfDate: '2026-08-01' }, asMfa(o.admin)),
    );
    await withVietnamDate('2026-10-01', () =>
      o.exec(o.admin, 'hr.job_pay_change.apply_due', { asOfDate: '2026-10-01' }, asMfa(o.admin)),
    );
    const phoneRows = await adminPool.query<{ amount: string; effective_from: Date | string }>(
      `SELECT amount::text, effective_from FROM ludy_hr.recurring_allowance
        WHERE org_id = $1 AND employee_id = $2 AND code = 'phone' AND active = true
        ORDER BY effective_from ASC`,
      [o.orgId, emp3],
    );
    expect(phoneRows.rows).toHaveLength(3);

    // Out-of-order apply guard: overdue scheduled A (08-01) blocks immediate approve of B (09-01)
    // AND blocks apply_due targeting B (10-01) first so A can never become stuck on HR_ALLOWANCE_DATE_OVERLAP.
    const empO = await o.addEmployee('Le Van Out Of Order', '18000000');
    await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: empO,
      code: 'phone',
      label: 'Phone base',
      amount: '200000',
      taxExemptAmount: '200000',
      namedInContract: false,
      calcBasis: 'flat_monthly',
      effectiveFrom: '2026-01-01',
    });
    const { participantId: rpO1 } = await o.createFinalizedReview(empO, true, '2026-OOO1');
    const { participantId: rpO2 } = await o.createFinalizedReview(empO, true, '2026-OOO2');
    const { participantId: rpO3 } = await o.createFinalizedReview(empO, true, '2026-OOO3');
    const pO1 = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rpO1,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      allowanceChanges: [
        { op: 'upsert', code: 'phone', label: 'Phone Aug', amount: '300000', taxExemptAmount: '300000', namedInContract: false, calcBasis: 'flat_monthly', effectiveFrom: '2026-08-01' },
      ],
    });
    const pO2 = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rpO2,
      changeKind: 'raise',
      effectiveOn: '2026-09-01',
      allowanceChanges: [
        { op: 'upsert', code: 'phone', label: 'Phone Sep', amount: '400000', taxExemptAmount: '400000', namedInContract: false, calcBasis: 'flat_monthly', effectiveFrom: '2026-09-01' },
      ],
    });
    const pO3 = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rpO3,
      changeKind: 'raise',
      effectiveOn: '2026-10-01',
      allowanceChanges: [
        { op: 'upsert', code: 'phone', label: 'Phone Oct', amount: '500000', taxExemptAmount: '500000', namedInContract: false, calcBasis: 'flat_monthly', effectiveFrom: '2026-10-01' },
      ],
    });
    await withVietnamDate('2026-07-15', () =>
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: pO1.change!.id }, asMfa(o.admin)),
    );
    await withVietnamDate('2026-07-15', () =>
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: pO3.change!.id }, asMfa(o.admin)),
    );
    // Immediate approve of B (09-01) while A (08-01) is overdue scheduled must reject.
    await expect(
      withVietnamDate('2026-09-01', () =>
        o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: pO2.change!.id }, asMfa(o.admin)),
      ),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_SCHEDULED_CONFLICT', status: 409 });
    // apply_due targeting C (10-01) before A (08-01) must reject with HR_ALLOWANCE_SCHEDULED_CONFLICT.
    await expect(
      withVietnamDate('2026-10-01', () =>
        o.exec<HrJobPayChangeApplyDueResult>(
          o.admin,
          'hr.job_pay_change.apply_due',
          { asOfDate: '2026-10-01', changeId: pO3.change!.id },
          asMfa(o.admin),
        ),
      ),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_SCHEDULED_CONFLICT', status: 409 });

    // Scheduled deactivate with allowanceId paired with same-code non-'other' upsert without allowanceId
    // must reject with HR_ALLOWANCE_SCHEDULED_CONFLICT in both approval orders.
    const emp4 = await o.addEmployee('Le Van Mixed Conflict', '18000000');
    const mixedPhone = await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: emp4,
      code: 'phone',
      label: 'Phone mixed',
      amount: '250000',
      taxExemptAmount: '250000',
      namedInContract: false,
      calcBasis: 'flat_monthly',
      effectiveFrom: '2026-01-01',
    });
    const { participantId: rpM1 } = await o.createFinalizedReview(emp4, true, '2026-M1');
    const { participantId: rpM2 } = await o.createFinalizedReview(emp4, true, '2026-M2');
    const mUpsertNoId = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rpM1,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      allowanceChanges: [
        {
          op: 'upsert',
          code: 'phone',
          label: 'Phone new no id',
          amount: '350000',
          taxExemptAmount: '350000',
          namedInContract: false,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-08-01',
        },
      ],
    });
    const mDeactWithId = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rpM2,
      changeKind: 'pay_adjustment',
      effectiveOn: '2026-10-01',
      allowanceChanges: [
        {
          op: 'deactivate',
          allowanceId: mixedPhone.allowanceId,
          code: 'phone',
        },
      ],
    });
    await withVietnamDate('2026-07-15', () =>
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: mUpsertNoId.change!.id }, asMfa(o.admin)),
    );
    await expect(
      withVietnamDate('2026-07-15', () =>
        o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: mDeactWithId.change!.id }, asMfa(o.admin)),
      ),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_SCHEDULED_CONFLICT', status: 409 });

    // Reverse approval order (deactivate with id approved first, upsert without id approved second):
    const emp4b = await o.addEmployee('Le Van Mixed Reverse', '18000000');
    const mixedPhoneB = await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: emp4b,
      code: 'phone',
      label: 'Phone mixed B',
      amount: '250000',
      taxExemptAmount: '250000',
      namedInContract: false,
      calcBasis: 'flat_monthly',
      effectiveFrom: '2026-01-01',
    });
    const { participantId: rpMB1 } = await o.createFinalizedReview(emp4b, true, '2026-MB1');
    const { participantId: rpMB2 } = await o.createFinalizedReview(emp4b, true, '2026-MB2');
    const mbDeactWithId = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rpMB1,
      changeKind: 'pay_adjustment',
      effectiveOn: '2026-10-01',
      allowanceChanges: [{ op: 'deactivate', allowanceId: mixedPhoneB.allowanceId, code: 'phone' }],
    });
    const mbUpsertNoId = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rpMB2,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      allowanceChanges: [
        {
          op: 'upsert',
          code: 'phone',
          label: 'Phone new B',
          amount: '350000',
          taxExemptAmount: '350000',
          namedInContract: false,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-08-01',
        },
      ],
    });
    await withVietnamDate('2026-07-15', () =>
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: mbDeactWithId.change!.id }, asMfa(o.admin)),
    );
    await expect(
      withVietnamDate('2026-07-15', () =>
        o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: mbUpsertNoId.change!.id }, asMfa(o.admin)),
      ),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_SCHEDULED_CONFLICT', status: 409 });

    // Scheduled deactivate whose target was subsequently deactivated directly (active = false, no successor)
    // must still complete cleanly in apply_due even when an unrelated 'other' allowance exists.
    const emp5 = await o.addEmployee('Le Van Already Off', '18000000');
    const offAllow = await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: emp5,
      code: 'other',
      label: 'Temp parking',
      amount: '200000',
      taxExemptAmount: '0',
      namedInContract: false,
      calcBasis: 'flat_monthly',
      effectiveFrom: '2026-01-01',
    });
    // Unrelated second 'other' row ("Uniform") must NOT be treated as a successor for "Temp parking".
    await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: emp5,
      code: 'other',
      label: 'Uniform stipend',
      amount: '150000',
      taxExemptAmount: '0',
      namedInContract: false,
      calcBasis: 'flat_monthly',
      effectiveFrom: '2026-01-01',
    });
    const { participantId: rpOff } = await o.createFinalizedReview(emp5, true, '2026-O1');
    const pOff = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rpOff,
      changeKind: 'pay_adjustment',
      effectiveOn: '2026-09-01',
      allowanceChanges: [
        {
          op: 'deactivate',
          allowanceId: offAllow.allowanceId,
          code: 'other',
        },
      ],
    });
    const schedOff = await withVietnamDate('2026-07-15', () =>
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: pOff.change!.id }, asMfa(o.admin)),
    );
    expect(schedOff.status).toBe('scheduled');
    await o.exec(o.owner, 'hr.payroll.allowance.deactivate', { allowanceId: offAllow.allowanceId });
    const dueRes = await withVietnamDate('2026-09-01', () =>
      o.exec<HrJobPayChangeApplyDueResult>(
        o.admin,
        'hr.job_pay_change.apply_due',
        { asOfDate: '2026-09-01', changeId: pOff.change!.id },
        asMfa(o.admin),
      ),
    );
    expect(dueRes.items).toEqual([expect.objectContaining({ changeId: pOff.change!.id, outcome: 'applied' })]);

    // Scheduled deactivate whose target stays active=true but has effectiveTo shortened earlier via allowance.update
    // must also complete cleanly in apply_due (no regression).
    const emp6 = await o.addEmployee('Le Van Shortened End', '18000000');
    const shortAllow = await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: emp6,
      code: 'other',
      label: 'Temp tool',
      amount: '200000',
      taxExemptAmount: '0',
      namedInContract: false,
      calcBasis: 'flat_monthly',
      effectiveFrom: '2026-01-01',
    });
    const { participantId: rpShort } = await o.createFinalizedReview(emp6, true, '2026-S1');
    const pShort = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rpShort,
      changeKind: 'pay_adjustment',
      effectiveOn: '2026-10-01',
      allowanceChanges: [
        {
          op: 'deactivate',
          allowanceId: shortAllow.allowanceId,
          code: 'other',
        },
      ],
    });
    await withVietnamDate('2026-07-15', () =>
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: pShort.change!.id }, asMfa(o.admin)),
    );
    await o.exec(o.owner, 'hr.payroll.allowance.update', {
      allowanceId: shortAllow.allowanceId,
      effectiveTo: '2026-08-31',
    });
    const dueShort = await withVietnamDate('2026-10-01', () =>
      o.exec<HrJobPayChangeApplyDueResult>(
        o.admin,
        'hr.job_pay_change.apply_due',
        { asOfDate: '2026-10-01', changeId: pShort.change!.id },
        asMfa(o.admin),
      ),
    );
    expect(dueShort.items).toEqual([expect.objectContaining({ changeId: pShort.change!.id, outcome: 'applied' })]);
  }, 180_000);

  it('aligns computeBudgetImpactForScope fallback with termsInForceForMonth for mid-month term changes (#13246)', async () => {
    const o = await setupOrg('mid-month-fallback');
    const emp1 = await o.addEmployee('Pham Mid Month One', '20000000');

    // Add a mid-month employment term change effective 2026-08-15 (28,000,000).
    // Under termsInForceForMonth('2026-08'), the 2026-01-01 term (20,000,000) stays in force for August.
    const midChange = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: emp1,
      changeKind: 'raise',
      effectiveOn: '2026-08-15',
      newBaseWage: '28000000',
    });
    const approvedMid = await withVietnamDate('2026-08-15', () =>
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: midChange.id }, asMfa(o.admin)),
    );
    expect(approvedMid.status).toBe('applied');

    // Mid-month new hire starting 2026-08-15 with no prior row must still be included via termsInForceForMonth fallback.
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Pham Mid Month Hire',
      employment: { effectiveFrom: '2026-08-15', contractType: 'indefinite', region: 'I', baseWage: '15000000' },
    });

    await o.exec(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-08',
      scopeType: 'org',
      payrollCapVnd: '50000000',
      employerBurdenIncluded: false,
    });

    const runCount = await adminPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM ludy_hr.payroll_run WHERE org_id = $1`,
      [o.orgId],
    );
    expect(runCount.rows[0]!.cnt).toBe('0');

    const { participantId } = await o.createFinalizedReview(emp1, true);
    const sim = await o.query<HrPerformanceCompSimulateResult>(o.owner, 'hr.performance_comp.simulate', {
      reviewParticipantId: participantId,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      newBaseWage: '22000000',
    });
    // Must be 20,000,000 + 15,000,000 = 35,000,000 (not 28,000,000 + 15,000,000 = 43,000,000).
    expect(money(sim.budgetImpact!.currentCommittedMonthly).toFixed()).toBe('35000000');
  }, 180_000);

  it('recomputes temporary allowances expiring before bonusPeriodMonth in separate bonus-month budget check (#13246)', async () => {
    const o = await setupOrg('temp-bonus-month');
    const empId = await o.addEmployee('Hoang Temp Bonus', '20000000');

    await o.exec(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-08',
      scopeType: 'org',
      payrollCapVnd: '30000000',
      employerBurdenIncluded: false,
    });
    await o.exec(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-10',
      scopeType: 'org',
      payrollCapVnd: '28000000',
      employerBurdenIncluded: false,
    });

    const { participantId } = await o.createFinalizedReview(empId, true);
    const simInput = {
      reviewParticipantId: participantId,
      changeKind: 'raise' as const,
      effectiveOn: '2026-08-01',
      newBaseWage: '24000000',
      allowanceChanges: [
        {
          op: 'upsert' as const,
          code: 'responsibility' as const,
          label: 'Temp project lead',
          amount: '2000000',
          taxExemptAmount: '0',
          namedInContract: false,
          calcBasis: 'flat_monthly' as const,
          effectiveFrom: '2026-08-01',
          effectiveTo: '2026-09-30',
        },
      ],
      kpiBonusAmount: '3000000',
      bonusPeriodMonth: '2026-10',
    };

    // August delta is +6M (20M + 6M = 26M <= 30M).
    // October excludes the temp allowance expired 2026-09-30: 20M + 4M + 3M = 27M <= 28M (not 29M > 28M).
    const sim = await o.query<HrPerformanceCompSimulateResult>(o.owner, 'hr.performance_comp.simulate', simInput);
    expect(money(sim.deltas.gross).toFixed()).toBe('6000000');
    expect(sim.budgetImpact!.periodMonth).toBe('2026-08');
    expect(sim.budgetImpact!.exceedsCap).toBe(false);

    // Tightening October cap to 26.5M makes 27M genuinely exceed cap, showing exact +4M delta (not +6M).
    await o.exec(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-10',
      scopeType: 'org',
      payrollCapVnd: '26500000',
      employerBurdenIncluded: false,
    });
    const simTight = await o.query<HrPerformanceCompSimulateResult>(o.owner, 'hr.performance_comp.simulate', simInput);
    expect(simTight.budgetImpact!.periodMonth).toBe('2026-10');
    expect(simTight.budgetImpact!.exceedsCap).toBe(true);
    expect(money(simTight.budgetImpact!.proposedMonthlyIncrease).toFixed()).toBe('4000000');
    expect(money(simTight.budgetImpact!.projectedTotal).toFixed()).toBe('27000000');

    // Case 2: a newer employment term in force for bonusPeriodMonth (2026-10-01 at 28M) supersedes
    // an August pay reduction (20M -> 16M + 4M temp allowance ending 2026-09-30): October delta is 0 (not -4M).
    const octTermChange = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: empId,
      changeKind: 'raise',
      effectiveOn: '2026-10-01',
      newBaseWage: '28000000',
    });
    await withVietnamDate('2026-10-01', () =>
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: octTermChange.id }, asMfa(o.admin)),
    );
    await o.exec(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-10',
      scopeType: 'org',
      payrollCapVnd: '30000000',
      employerBurdenIncluded: false,
    });
    const simSupersededTerm = await o.query<HrPerformanceCompSimulateResult>(o.owner, 'hr.performance_comp.simulate', {
      reviewParticipantId: participantId,
      changeKind: 'pay_adjustment',
      effectiveOn: '2026-08-01',
      newBaseWage: '16000000',
      allowanceChanges: [
        {
          op: 'upsert',
          code: 'responsibility',
          label: 'Temp bridge stipend',
          amount: '4000000',
          taxExemptAmount: '0',
          namedInContract: false,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-08-01',
          effectiveTo: '2026-09-30',
        },
      ],
      kpiBonusAmount: '3000000',
      bonusPeriodMonth: '2026-10',
    });
    expect(simSupersededTerm.budgetImpact!.periodMonth).toBe('2026-10');
    expect(simSupersededTerm.budgetImpact!.exceedsCap).toBe(true);
    expect(money(simSupersededTerm.budgetImpact!.proposedMonthlyIncrease).toFixed()).toBe('0');
    expect(money(simSupersededTerm.budgetImpact!.projectedTotal).toFixed()).toBe('31000000');

    // Case 3: prior approved payroll_run (2026-07) includes a 2M allowance expiring 2026-09-30.
    // Deactivating it from 2026-08-01 with a 3M bonus in 2026-10 must reconcile the 2026-07 run baseline
    // so October projects 20M + 3M = 23M (not 22M + 3M = 25M).
    const oBase = await setupOrg('base-run-reconcile');
    const empBase = await oBase.addEmployee('Do Base Run Reconcile', '20000000');
    const tempAllow = await oBase.exec<HrRecurringAllowanceActionResult>(oBase.owner, 'hr.payroll.allowance.create', {
      employeeId: empBase,
      code: 'responsibility',
      label: 'Expiring stipend',
      amount: '2000000',
      taxExemptAmount: '0',
      namedInContract: false,
      calcBasis: 'flat_monthly',
      effectiveFrom: '2026-01-01',
      effectiveTo: '2026-09-30',
    });
    const julyRun = await oBase.exec<{ runId: string }>(oBase.owner, 'hr.payroll.run.open', {
      legalEntityId: oBase.legalEntityId,
      month: '2026-07',
    });
    const julySheet = await oBase.query<HrRunSheet>(oBase.owner, 'hr.payroll.run.sheet', { runId: julyRun.runId });
    await oBase.exec(
      oBase.admin,
      'hr.payroll.run.approve',
      { runId: julyRun.runId, fingerprint: julySheet.fingerprint, acceptFlags: true },
      asMfa(oBase.admin),
    );

    await oBase.exec(oBase.owner, 'hr.budget.plan.upsert', {
      legalEntityId: oBase.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-08',
      scopeType: 'org',
      payrollCapVnd: '30000000',
      employerBurdenIncluded: false,
    });
    await oBase.exec(oBase.owner, 'hr.budget.plan.upsert', {
      legalEntityId: oBase.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-10',
      scopeType: 'org',
      payrollCapVnd: '24000000',
      employerBurdenIncluded: false,
    });

    const { participantId: rpBase } = await oBase.createFinalizedReview(empBase, true);
    const simBaseRun = await oBase.query<HrPerformanceCompSimulateResult>(oBase.owner, 'hr.performance_comp.simulate', {
      reviewParticipantId: rpBase,
      changeKind: 'pay_adjustment',
      effectiveOn: '2026-08-01',
      allowanceChanges: [
        {
          op: 'deactivate',
          allowanceId: tempAllow.allowanceId,
          code: 'responsibility',
          effectiveTo: '2026-07-31',
        },
      ],
      kpiBonusAmount: '3000000',
      bonusPeriodMonth: '2026-10',
    });
    // 23M <= 24M cap -> must NOT falsely exceed October cap (old bug gave 25M > 24M).
    expect(simBaseRun.budgetImpact!.periodMonth).toBe('2026-08');
    expect(simBaseRun.budgetImpact!.exceedsCap).toBe(false);

    await oBase.exec(oBase.owner, 'hr.budget.plan.upsert', {
      legalEntityId: oBase.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-10',
      scopeType: 'org',
      payrollCapVnd: '22500000',
      employerBurdenIncluded: false,
    });
    const simBaseRunTight = await oBase.query<HrPerformanceCompSimulateResult>(oBase.owner, 'hr.performance_comp.simulate', {
      reviewParticipantId: rpBase,
      changeKind: 'pay_adjustment',
      effectiveOn: '2026-08-01',
      allowanceChanges: [
        {
          op: 'deactivate',
          allowanceId: tempAllow.allowanceId,
          code: 'responsibility',
          effectiveTo: '2026-07-31',
        },
      ],
      kpiBonusAmount: '3000000',
      bonusPeriodMonth: '2026-10',
    });
    expect(simBaseRunTight.budgetImpact!.periodMonth).toBe('2026-10');
    expect(simBaseRunTight.budgetImpact!.exceedsCap).toBe(true);
    expect(money(simBaseRunTight.budgetImpact!.currentCommittedMonthly).toFixed()).toBe('20000000');
    expect(money(simBaseRunTight.budgetImpact!.proposedMonthlyIncrease).toFixed()).toBe('0');
    expect(money(simBaseRunTight.budgetImpact!.projectedTotal).toFixed()).toBe('23000000');

    // Case 4: hard-deactivated allowance after approved July run (active = false) AND primaryBudgetImpact
    // with baseRun (2026-07) < budgetTargetMonth (2026-10) must adjust committed from July's actual line (22M)
    // to October's baseline (20M), keeping proposedMonthlyIncrease = +1M (matching deltas.gross) and projected = 21M.
    await oBase.exec(oBase.owner, 'hr.payroll.allowance.deactivate', { allowanceId: tempAllow.allowanceId });
    await oBase.exec(oBase.owner, 'hr.budget.plan.upsert', {
      legalEntityId: oBase.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-10',
      scopeType: 'org',
      payrollCapVnd: '22000000',
      employerBurdenIncluded: false,
    });
    const simPrimaryBaseRun = await oBase.query<HrPerformanceCompSimulateResult>(oBase.owner, 'hr.performance_comp.simulate', {
      reviewParticipantId: rpBase,
      changeKind: 'raise',
      effectiveOn: '2026-10-01',
      newBaseWage: '21000000',
    });
    expect(simPrimaryBaseRun.budgetImpact!.periodMonth).toBe('2026-10');
    expect(simPrimaryBaseRun.budgetImpact!.exceedsCap).toBe(false);
    expect(money(simPrimaryBaseRun.budgetImpact!.currentCommittedMonthly).toFixed()).toBe('20000000');
    expect(money(simPrimaryBaseRun.budgetImpact!.proposedMonthlyIncrease).toFixed()).toBe('1000000');
    expect(money(simPrimaryBaseRun.budgetImpact!.projectedTotal).toFixed()).toBe('21000000');

    // Case 5: piece-rate employees skip base-run reconciliation so committed keeps the actual approved run line
    // (1,000 units * 10,000 = 10,000,000) instead of collapsing to pieceCount: '1' (~10,000).
    const oPiece = await setupOrg('piece-base-run');
    const addedPiece = await oPiece.exec<HrWritten>(oPiece.owner, 'hr.payroll.employee.add', {
      legalEntityId: oPiece.legalEntityId,
      displayName: 'Tran Piece Worker',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        payBasis: 'piece_rate',
        baseWage: '0',
        pieceRate: '10000',
      },
    });
    const pieceEmp = addedPiece.employeeId as string;
    const pieceJulyRun = await oPiece.exec<{ runId: string }>(oPiece.owner, 'hr.payroll.run.open', {
      legalEntityId: oPiece.legalEntityId,
      month: '2026-07',
    });
    const initialPieceSheet = await oPiece.query<HrRunSheet>(oPiece.owner, 'hr.payroll.run.sheet', {
      runId: pieceJulyRun.runId,
    });
    const pieceLine = initialPieceSheet.lines.find((l) => l.employeeId === pieceEmp)!;
    await oPiece.exec(oPiece.owner, 'hr.payroll.line.inputs.set', {
      lineId: pieceLine.id,
      inputs: { pieceCount: '1000' },
    });
    const pieceJulySheet = await oPiece.query<HrRunSheet>(oPiece.owner, 'hr.payroll.run.sheet', {
      runId: pieceJulyRun.runId,
    });
    await oPiece.exec(
      oPiece.admin,
      'hr.payroll.run.approve',
      { runId: pieceJulyRun.runId, fingerprint: pieceJulySheet.fingerprint, acceptFlags: true },
      asMfa(oPiece.admin),
    );
    await oPiece.exec(oPiece.owner, 'hr.budget.plan.upsert', {
      legalEntityId: oPiece.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-08',
      scopeType: 'org',
      payrollCapVnd: '12000000',
      employerBurdenIncluded: false,
    });
    const { participantId: rpPiece } = await oPiece.createFinalizedReview(pieceEmp, true);
    const simPiece = await oPiece.query<HrPerformanceCompSimulateResult>(oPiece.owner, 'hr.performance_comp.simulate', {
      reviewParticipantId: rpPiece,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      newPieceRate: '12000',
    });
    expect(money(simPiece.budgetImpact!.currentCommittedMonthly).toFixed()).toBe('10000000');

    // Case 6: part-time hourly employees also skip base-run reconciliation so actual workedHours
    // (80h * 50,000 = 4,000,000) is preserved instead of inflated to full-time scheduled hours.
    const oHourly = await setupOrg('hourly-base-run');
    const addedHourly = await oHourly.exec<HrWritten>(oHourly.owner, 'hr.payroll.employee.add', {
      legalEntityId: oHourly.legalEntityId,
      displayName: 'Tran Hourly Worker',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        payBasis: 'hourly',
        baseWage: '0',
        hourlyRate: '50000',
      },
    });
    const hourlyEmp = addedHourly.employeeId as string;
    const hourlyJulyRun = await oHourly.exec<{ runId: string }>(oHourly.owner, 'hr.payroll.run.open', {
      legalEntityId: oHourly.legalEntityId,
      month: '2026-07',
    });
    const initialHourlySheet = await oHourly.query<HrRunSheet>(oHourly.owner, 'hr.payroll.run.sheet', {
      runId: hourlyJulyRun.runId,
    });
    const hourlyLine = initialHourlySheet.lines.find((l) => l.employeeId === hourlyEmp)!;
    await oHourly.exec(oHourly.owner, 'hr.payroll.line.inputs.set', {
      lineId: hourlyLine.id,
      inputs: { workedHours: '80' },
    });
    const hourlyJulySheet = await oHourly.query<HrRunSheet>(oHourly.owner, 'hr.payroll.run.sheet', {
      runId: hourlyJulyRun.runId,
    });
    await oHourly.exec(
      oHourly.admin,
      'hr.payroll.run.approve',
      { runId: hourlyJulyRun.runId, fingerprint: hourlyJulySheet.fingerprint, acceptFlags: true },
      asMfa(oHourly.admin),
    );
    await oHourly.exec(oHourly.owner, 'hr.budget.plan.upsert', {
      legalEntityId: oHourly.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-08',
      scopeType: 'org',
      payrollCapVnd: '6000000',
      employerBurdenIncluded: false,
    });
    const { participantId: rpHourly } = await oHourly.createFinalizedReview(hourlyEmp, true);
    const simHourly = await oHourly.query<HrPerformanceCompSimulateResult>(oHourly.owner, 'hr.performance_comp.simulate', {
      reviewParticipantId: rpHourly,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      newHourlyRate: '55000',
    });
    expect(money(simHourly.budgetImpact!.currentCommittedMonthly).toFixed()).toBe('4000000');
  }, 180_000);

  it('normalizes allowance UUID case when storing and checking other-allowance conflicts (#13319)', async () => {
    const o = await setupOrg('other-uuid-case');
    const emp = await o.addEmployee('Nguyen UUID Case', '18000000');
    const origOther = await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: emp,
      code: 'other',
      label: 'Parking case stipend',
      amount: '400000',
      taxExemptAmount: '0',
      namedInContract: false,
      calcBasis: 'flat_monthly',
      effectiveFrom: '2026-01-01',
    });
    const lowerId = origOther.allowanceId.toLowerCase();
    const upperId = origOther.allowanceId.toUpperCase();

    // 1. Same proposal: duplicate upsert and deactivate+upsert with mixed-case UUIDs reject.
    const { participantId: rpDup } = await o.createFinalizedReview(emp, true, '2026-UC-DUP');
    await expect(
      o.exec(o.owner, 'hr.performance_comp.propose', {
        reviewParticipantId: rpDup,
        changeKind: 'raise',
        effectiveOn: '2026-08-01',
        allowanceChanges: [
          {
            op: 'upsert',
            allowanceId: upperId,
            code: 'other',
            label: 'Parking A',
            amount: '500000',
            taxExemptAmount: '0',
            namedInContract: false,
            calcBasis: 'flat_monthly',
            effectiveFrom: '2026-08-01',
          },
          {
            op: 'upsert',
            allowanceId: lowerId,
            code: 'other',
            label: 'Parking B',
            amount: '600000',
            taxExemptAmount: '0',
            namedInContract: false,
            calcBasis: 'flat_monthly',
            effectiveFrom: '2026-08-01',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_DUPLICATE_ACTIVE', status: 422 });

    await expect(
      o.exec(o.owner, 'hr.performance_comp.propose', {
        reviewParticipantId: rpDup,
        changeKind: 'raise',
        effectiveOn: '2026-08-01',
        allowanceChanges: [
          {
            op: 'deactivate',
            allowanceId: upperId,
            code: 'other',
          },
          {
            op: 'upsert',
            allowanceId: lowerId,
            code: 'other',
            label: 'Parking conflict',
            amount: '500000',
            taxExemptAmount: '0',
            namedInContract: false,
            calcBasis: 'flat_monthly',
            effectiveFrom: '2026-08-01',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_CONFLICT', status: 422 });

    // 2. Storage normalization + scheduled conflict across uppercase and lowercase proposals.
    const { participantId: rpA } = await o.createFinalizedReview(emp, true, '2026-UC-A');
    const { participantId: rpB } = await o.createFinalizedReview(emp, true, '2026-UC-B');
    const propA = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rpA,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      allowanceChanges: [
        {
          op: 'upsert',
          allowanceId: upperId,
          code: 'other',
          label: 'Parking v2 upper',
          amount: '550000',
          taxExemptAmount: '0',
          namedInContract: false,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-08-01',
        },
      ],
    });
    const storedA = await adminPool.query<{ allowance_id: string }>(
      `SELECT allowance_changes -> 0 ->> 'allowanceId' AS allowance_id
         FROM ludy_hr.employee_lifecycle_change
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, propA.change!.id],
    );
    expect(storedA.rows[0]?.allowance_id).toBe(lowerId);

    const propB = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rpB,
      changeKind: 'raise',
      effectiveOn: '2026-09-01',
      allowanceChanges: [
        {
          op: 'upsert',
          allowanceId: lowerId,
          code: 'other',
          label: 'Parking v3 lower',
          amount: '650000',
          taxExemptAmount: '0',
          namedInContract: false,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-09-01',
        },
      ],
    });

    const schedA = await withVietnamDate('2026-07-15', () =>
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: propA.change!.id }, asMfa(o.admin)),
    );
    expect(schedA.status).toBe('scheduled');

    await expect(
      withVietnamDate('2026-07-15', () =>
        o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId: propB.change!.id }, asMfa(o.admin)),
      ),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_SCHEDULED_CONFLICT', status: 409 });

    // 3. Pre-fix legacy scheduled row with uppercase allowanceId still blocks lowercase approval.
    const empLegacy = await o.addEmployee('Tran Legacy Uppercase', '18000000');
    const legacyOther = await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: empLegacy,
      code: 'other',
      label: 'Legacy parking',
      amount: '400000',
      taxExemptAmount: '0',
      namedInContract: false,
      calcBasis: 'flat_monthly',
      effectiveFrom: '2026-01-01',
    });
    const legacyLowerId = legacyOther.allowanceId.toLowerCase();
    const legacyUpperId = legacyOther.allowanceId.toUpperCase();
    const legacySchedChanges = JSON.stringify([
      {
        op: 'upsert',
        allowanceId: legacyUpperId,
        code: 'other',
        label: 'Legacy scheduled uppercase',
        amount: '500000.00',
        taxExemptAmount: '0.00',
        namedInContract: false,
        calcBasis: 'flat_monthly',
        prorateCapDays: null,
        effectiveFrom: '2026-08-01',
        effectiveTo: null,
      },
    ]);
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_lifecycle_change (
         org_id, legal_entity_id, employee_id, change_kind, effective_on, status, currency,
         allowance_changes, approved_by, approved_at, created_by
       ) VALUES ($1, $2, $3, 'raise', '2026-08-01', 'scheduled', 'VND', $4::jsonb, $5, now(), $6)`,
      [o.orgId, o.legalEntityId, empLegacy, legacySchedChanges, o.admin, o.owner],
    );
    const { participantId: rpLegacySched } = await o.createFinalizedReview(empLegacy, true, '2026-UC-LS');
    const propLegacySched = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: rpLegacySched,
      changeKind: 'raise',
      effectiveOn: '2026-09-01',
      allowanceChanges: [
        {
          op: 'upsert',
          allowanceId: legacyLowerId,
          code: 'other',
          label: 'Conflicts with legacy uppercase scheduled',
          amount: '600000',
          taxExemptAmount: '0',
          namedInContract: false,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-09-01',
        },
      ],
    });
    await expect(
      withVietnamDate('2026-07-15', () =>
        o.exec<HrJobPayChangeView>(
          o.admin,
          'hr.job_pay_change.approve',
          { changeId: propLegacySched.change!.id },
          asMfa(o.admin),
        ),
      ),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_SCHEDULED_CONFLICT', status: 409 });

    // 4. Pre-fix legacy applied row with uppercase allowanceId is matched by hasAppliedOtherAllowanceSuccessor.
    const empLegacyApp = await o.addEmployee('Le Legacy Applied', '18000000');
    const legacyAppOther = await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: empLegacyApp,
      code: 'other',
      label: 'Legacy applied parking',
      amount: '400000',
      taxExemptAmount: '0',
      namedInContract: false,
      calcBasis: 'flat_monthly',
      effectiveFrom: '2026-01-01',
    });
    await o.exec(o.owner, 'hr.payroll.allowance.update', {
      allowanceId: legacyAppOther.allowanceId,
      effectiveTo: '2026-07-31',
    });
    const legacyAppChanges = JSON.stringify([
      {
        op: 'upsert',
        allowanceId: legacyAppOther.allowanceId.toUpperCase(),
        code: 'other',
        label: 'Legacy applied uppercase successor',
        amount: '550000.00',
        taxExemptAmount: '0.00',
        namedInContract: false,
        calcBasis: 'flat_monthly',
        prorateCapDays: null,
        effectiveFrom: '2026-08-01',
        effectiveTo: null,
      },
    ]);
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_lifecycle_change (
         org_id, legal_entity_id, employee_id, change_kind, effective_on, status, currency,
         allowance_changes, approved_by, approved_at, applied_by, applied_at, created_by
       ) VALUES ($1, $2, $3, 'raise', '2026-08-01', 'applied', 'VND', $4::jsonb, $5, now(), $5, now(), $6)`,
      [o.orgId, o.legalEntityId, empLegacyApp, legacyAppChanges, o.admin, o.owner],
    );
    const { participantId: rpLegacyApp } = await o.createFinalizedReview(empLegacyApp, true, '2026-UC-LA');
    await expect(
      o.exec(o.owner, 'hr.performance_comp.propose', {
        reviewParticipantId: rpLegacyApp,
        changeKind: 'pay_adjustment',
        effectiveOn: '2026-08-01',
        allowanceChanges: [
          {
            op: 'deactivate',
            allowanceId: legacyAppOther.allowanceId.toLowerCase(),
            code: 'other',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_SUPERSEDED', status: 409 });
    await expect(
      o.exec(o.owner, 'hr.performance_comp.propose', {
        reviewParticipantId: rpLegacyApp,
        changeKind: 'pay_adjustment',
        effectiveOn: '2026-08-01',
        allowanceChanges: [
          {
            op: 'deactivate',
            allowanceId: legacyAppOther.allowanceId.toUpperCase(),
            code: 'other',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_SUPERSEDED', status: 409 });
  }, 180_000);
});
