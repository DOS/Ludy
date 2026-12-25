// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for #12651 (scheduled pay-change payroll approval gate):
// 1. VN org: unapplied due scheduled pay change (effective_on <= YYYY-MM-01) blocks hr.payroll.run.approve
//    with 409 HR_PAYROLL_SCHEDULED_PAY_CHANGES_DUE, surfaces in hr.payroll.guided.state & brief; after
//    hr.job_pay_change.apply_due + hr.payroll.run.recalculate, approval succeeds on the new wage.
// 2. Non-blocking boundaries: job-only (title_change) scheduled change effective YYYY-MM-01, pay change
//    effective day 02 of month M (affects M+1), and ended employee's leftover scheduled pay change do NOT
//    falsely block month M; the day-02 pay change DOES block month M+1.
// 3. Global Mode (USD): same deterministic approval gate + guided blocker parity with zero VN leakage.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrJobPayChangeApplyDueResult,
  HrJobPayChangeView,
  HrPayrollGuidedBriefResult,
  HrPayrollGuidedStateResult,
  HrRunSheet,
  HrRunWritten,
  HrWritten,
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
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { createSessionStatusSource } from '../src/sessions.ts';
import { createTestDatabase, dropTestDatabase } from './fixtures/test-db.ts';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
    PAYROLL_POSTING_MAPS: Object.freeze(
      Object.fromEntries(
        Object.entries(real.PAYROLL_POSTING_MAPS).map(([regime, map]) => [
          regime,
          Object.freeze({
            ...map,
            status: 'confirmed' as const,
            adjustments: Object.freeze({ ...map.adjustments, status: 'confirmed' as const }),
          }),
        ]),
      ),
    ) as typeof real.PAYROLL_POSTING_MAPS,
  };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR #12651 Scheduled Pay-Change Payroll Approval Gate (VN + Global)', () => {
  const dbName = `ludy_test_hr12651_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(
    new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO),
  );

  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  beforeAll(async () => {
    await createTestDatabase(ADMIN as string, dbName);

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw', ludy_worker: 'worker_pw' });

    const appUrlObj = new URL(adminUrl);
    appUrlObj.username = 'ludy_app';
    appUrlObj.password = 'app_pw';
    appUrl = appUrlObj.toString();

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl, max: 4 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...hrCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([adminPool?.end(), appPool?.end()]);
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  });

  async function setupOrg(
    prefix: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
  ) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr12651',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr12651.test`,
        name,
      });

    const owner = await person('owner', `Owner 12651 ${tag}`);
    const admin = await person('admin', `Admin 12651 ${tag}`);

    const { orgId } = await createOrg(rt, asMfa(owner), `Org 12651 ${tag}`, undefined, undefined, locale);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin')`,
      [orgId, admin],
    );

    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: UserActor = asMfa(userId),
    ) => rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });

    const query = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: UserActor = asMfa(userId),
    ) => rt.query<O>(name, input, { actor, orgId });

    return {
      orgId,
      legalEntityId,
      owner,
      admin,
      exec,
      query,
    };
  }

  it('blocks VN payroll approval when a due scheduled pay change is unapplied, and approves on the new wage after apply_due + recalculate', async () => {
    const o = await setupOrg('vn-gate');

    const emp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Nguyen Van Raise',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '15000000',
        region: 'I',
      },
    });
    const employeeId = emp.employeeId as string;

    // Schedule and MFA-approve a raise effective on day 01 of 2030-08
    const raise = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId,
      changeKind: 'raise',
      effectiveOn: '2030-08-01',
      newBaseWage: '20000000',
      reasonCode: 'annual_review',
    });
    const scheduled = await o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', {
      changeId: raise.id,
    });
    expect(scheduled.status).toBe('scheduled');

    // Open draft payroll run for 2030-08 -> calculated on old wage (15,000,000)
    const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2030-08',
      legalEntityId: o.legalEntityId,
    });
    const beforeSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: run.runId,
    });
    expect(money(beforeSheet.lines[0]?.figures?.gross ?? '0').equals('15000000')).toBe(true);

    // Guided payroll state must surface the blocker with exact count and 4 deterministic checks
    const blockedState = await o.query<HrPayrollGuidedStateResult>(
      o.owner,
      'hr.payroll.guided.state',
      { runId: run.runId },
    );
    expect(blockedState.inputs.sources.scheduledPayChangesDue).toBe(1);
    expect(blockedState.inputs.run.approvable).toBe(false);
    expect(blockedState.inputs.run.obstacles).toContain('scheduled_pay_changes_due');
    expect(blockedState.finalize.canApprove).toBe(false);
    expect(blockedState.recommendedStep).toBe(1);
    expect(blockedState.variance.checks).toHaveLength(4);
    const unsyncedCheck = blockedState.variance.checks.find((c) => c.code === 'guided_unsynced_inputs');
    expect(unsyncedCheck?.severity).toBe('block');
    expect(unsyncedCheck?.count).toBeGreaterThanOrEqual(1);
    expect(unsyncedCheck?.summaryVi).toContain('thay đổi lương đến hạn chưa áp dụng: 1');
    expect(unsyncedCheck?.summaryEn).toContain('due scheduled pay changes not yet applied: 1');

    // Non-AI guided brief also highlights the action in VI and EN
    const briefVi = await o.query<HrPayrollGuidedBriefResult>(o.owner, 'hr.payroll.guided.brief', {
      runId: run.runId,
      lang: 'vi',
    });
    expect(briefVi.nextActions.some((a) => a.includes('1 thay đổi lương đã đến hạn'))).toBe(true);
    const briefEn = await o.query<HrPayrollGuidedBriefResult>(o.owner, 'hr.payroll.guided.brief', {
      runId: run.runId,
      lang: 'en',
    });
    expect(briefEn.nextActions.some((a) => a.includes('1 due scheduled pay change(s)'))).toBe(true);

    // Deterministic approval gate rejects approval on old wage even with acceptFlags: true
    await expect(
      o.exec(o.owner, 'hr.payroll.run.approve', {
        runId: run.runId,
        fingerprint: beforeSheet.fingerprint,
        acceptFlags: true,
      }),
    ).rejects.toMatchObject({
      code: 'HR_PAYROLL_SCHEDULED_PAY_CHANGES_DUE',
      status: 409,
    });

    // Human applies due scheduled changes, then recalculates the draft payroll run
    const applied = await o.exec<HrJobPayChangeApplyDueResult>(o.admin, 'hr.job_pay_change.apply_due', {
      asOfDate: '2030-08-01',
      employeeId,
    });
    expect(applied.appliedCount).toBe(1);

    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.recalculate', {
      runId: run.runId,
    });

    const clearedState = await o.query<HrPayrollGuidedStateResult>(
      o.owner,
      'hr.payroll.guided.state',
      { runId: run.runId },
    );
    expect(clearedState.inputs.sources.scheduledPayChangesDue).toBe(0);
    expect(clearedState.inputs.run.obstacles).not.toContain('scheduled_pay_changes_due');
    expect(clearedState.inputs.run.approvable).toBe(true);

    const afterSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: run.runId,
    });
    expect(money(afterSheet.lines[0]?.figures?.gross ?? '0').equals('20000000')).toBe(true);

    // Approval now succeeds on the new wage
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.approve', {
      runId: run.runId,
      fingerprint: afterSheet.fingerprint,
      acceptFlags: true,
    });
    const approvedSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: run.runId,
    });
    expect(approvedSheet.run.status).toBe('approved');
    expect(money(approvedSheet.lines[0]?.figures?.gross ?? '0').equals('20000000')).toBe(true);
  }, 60_000);

  it('does not falsely block on job-only changes, day-02 pay changes in month M, or ended employees; day-02 pay change blocks month M+1', async () => {
    const o = await setupOrg('vn-boundaries');

    const empA = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Tran Boundary Active',
      jobTitle: 'Analyst',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '15000000',
        region: 'I',
      },
    });
    const empB = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Le Boundary Ended',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '14000000',
        region: 'I',
      },
    });
    const empAId = empA.employeeId as string;
    const empBId = empB.employeeId as string;

    // 1. Job-only (title_change, no pay columns) effective 2030-09-01 -> must NOT block 2030-09
    const titleChange = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: empAId,
      changeKind: 'title_change',
      effectiveOn: '2030-09-01',
      newJobTitle: 'Senior Analyst',
    });
    const titleScheduled = await o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', {
      changeId: titleChange.id,
    });
    expect(titleScheduled.status).toBe('scheduled');

    // 2. Pay change effective 2030-09-02 (day 02 -> payrollEffectiveMonth 2030-10) -> must NOT block 2030-09
    const day02Raise = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: empAId,
      changeKind: 'raise',
      effectiveOn: '2030-09-02',
      newBaseWage: '18000000',
    });
    const day02Scheduled = await o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', {
      changeId: day02Raise.id,
    });
    expect(day02Scheduled.status).toBe('scheduled');

    // 3. Pay change for employee B effective 2030-09-01, then employee B ends on 2030-08-15 -> must NOT block 2030-09
    const endedEmpRaise = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: empBId,
      changeKind: 'raise',
      effectiveOn: '2030-09-01',
      newBaseWage: '17000000',
    });
    const endedEmpScheduled = await o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', {
      changeId: endedEmpRaise.id,
    });
    expect(endedEmpScheduled.status).toBe('scheduled');
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.end', {
      employeeId: empBId,
      endedOn: '2030-08-15',
    });

    // Month 2030-09 must have 0 due scheduled pay changes and approve cleanly
    const sepRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2030-09',
      legalEntityId: o.legalEntityId,
    });
    const sepState = await o.query<HrPayrollGuidedStateResult>(
      o.owner,
      'hr.payroll.guided.state',
      { runId: sepRun.runId },
    );
    expect(sepState.inputs.sources.scheduledPayChangesDue).toBe(0);
    expect(sepState.inputs.run.obstacles).not.toContain('scheduled_pay_changes_due');

    const sepSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: sepRun.runId,
    });
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.approve', {
      runId: sepRun.runId,
      fingerprint: sepSheet.fingerprint,
      acceptFlags: true,
    });

    // Month 2030-10 IS blocked by employee A's 2030-09-02 scheduled pay change (<= 2030-10-01)
    const octRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2030-10',
      legalEntityId: o.legalEntityId,
    });
    const octState = await o.query<HrPayrollGuidedStateResult>(
      o.owner,
      'hr.payroll.guided.state',
      { runId: octRun.runId },
    );
    expect(octState.inputs.sources.scheduledPayChangesDue).toBe(1);
    expect(octState.inputs.run.obstacles).toContain('scheduled_pay_changes_due');

    const octSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: octRun.runId,
    });
    await expect(
      o.exec(o.owner, 'hr.payroll.run.approve', {
        runId: octRun.runId,
        fingerprint: octSheet.fingerprint,
        acceptFlags: true,
      }),
    ).rejects.toMatchObject({
      code: 'HR_PAYROLL_SCHEDULED_PAY_CHANGES_DUE',
      status: 409,
    });
  }, 60_000);

  it('enforces the same scheduled pay-change payroll gate on Global Mode (USD) with zero VN statutory leakage', async () => {
    const us = await setupOrg('global-gate', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    const emp = await us.exec<HrWritten>(us.owner, 'hr.payroll.employee.add', {
      legalEntityId: us.legalEntityId,
      displayName: 'Alex Global Raise',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '5000.00',
        region: 'I',
      },
    });
    const employeeId = emp.employeeId as string;

    const raise = await us.exec<HrJobPayChangeView>(us.owner, 'hr.job_pay_change.create', {
      employeeId,
      changeKind: 'raise',
      effectiveOn: '2030-08-01',
      newBaseWage: '6000.00',
    });
    const scheduled = await us.exec<HrJobPayChangeView>(us.admin, 'hr.job_pay_change.approve', {
      changeId: raise.id,
    });
    expect(scheduled.status).toBe('scheduled');

    const run = await us.exec<HrRunWritten>(us.owner, 'hr.payroll.run.open', {
      month: '2030-08',
      legalEntityId: us.legalEntityId,
    });

    const state = await us.query<HrPayrollGuidedStateResult>(us.owner, 'hr.payroll.guided.state', {
      runId: run.runId,
    });
    expect(state.inputs.run.localizationPack).toBe('global');
    expect(state.inputs.run.currency).toBe('USD');
    expect(state.inputs.sources.scheduledPayChangesDue).toBe(1);
    expect(state.inputs.run.obstacles).toContain('scheduled_pay_changes_due');
    expect(state.variance.checks).toHaveLength(4);
    const unsyncedCheck = state.variance.checks.find((c) => c.code === 'guided_unsynced_inputs');
    expect(unsyncedCheck?.severity).toBe('block');
    for (const check of state.variance.checks) {
      expect(check.summaryEn).not.toMatch(/BHXH|BHYT|BHTN|CCCD|Mau 08/i);
      expect(check.summaryVi).not.toMatch(/BHXH|BHYT|BHTN|CCCD|Mau 08/i);
    }

    const beforeSheet = await us.query<HrRunSheet>(us.owner, 'hr.payroll.run.sheet', {
      runId: run.runId,
    });
    await expect(
      us.exec(us.owner, 'hr.payroll.run.approve', {
        runId: run.runId,
        fingerprint: beforeSheet.fingerprint,
        acceptFlags: true,
      }),
    ).rejects.toMatchObject({
      code: 'HR_PAYROLL_SCHEDULED_PAY_CHANGES_DUE',
      status: 409,
    });

    const applied = await us.exec<HrJobPayChangeApplyDueResult>(us.admin, 'hr.job_pay_change.apply_due', {
      asOfDate: '2030-08-01',
      employeeId,
    });
    expect(applied.appliedCount).toBe(1);

    await us.exec<HrRunWritten>(us.owner, 'hr.payroll.run.recalculate', {
      runId: run.runId,
    });
    const afterSheet = await us.query<HrRunSheet>(us.owner, 'hr.payroll.run.sheet', {
      runId: run.runId,
    });
    expect(money(afterSheet.lines[0]?.figures?.gross ?? '0').equals('6000')).toBe(true);

    await us.exec<HrRunWritten>(us.owner, 'hr.payroll.run.approve', {
      runId: run.runId,
      fingerprint: afterSheet.fingerprint,
      acceptFlags: true,
    });
    const approvedSheet = await us.query<HrRunSheet>(us.owner, 'hr.payroll.run.sheet', {
      runId: run.runId,
    });
    expect(approvedSheet.run.status).toBe('approved');
    expect(money(approvedSheet.lines[0]?.figures?.gross ?? '0').equals('6000')).toBe(true);
  }, 60_000);
});
