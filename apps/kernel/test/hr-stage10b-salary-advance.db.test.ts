// SPDX-License-Identifier: AGPL-3.0-only
// Stage 10B DB integration tests (#6406, S10-2) on real PostgreSQL 17:
// 1. Agreed company cap policy (default 50% reject vs warn mode) vs Labor Code Art. 101(2) civic-duty 100% ceiling.
// 2. Live informational net-pay & earned-days preview (`hr.self.salary_advance.preview`) across member RLS via SECURITY DEFINER basis reader.
// 3. Multi-run installment schedule (`ludy_hr.salary_advance_installment`) with remainder-safe decimal.js split, draft payroll auto-offset across months,
//    finalized `runApprove` immutability (`status = 'deducted'`), manual override unlink, and locked-month guards.
// 4. RLS (`owner`/`admin`/linked self/L1 dept manager/cross-org/`le_scope`), PDPL `employeeErase`, `org_purge`, and `Ly` (`summarizeSelfSalaryAdvance` + `AiBudgetExhaustedError('module', 'monthly')`).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, InboxReader, metered } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrAdvanceActionResult,
  HrAdvanceRequestView,
  HrAdvanceSettings,
  HrRunSheet,
  HrRunWritten,
  HrSelfAdvanceListResult,
  HrSelfAdvancePreviewResult,
  HrSelfAdvanceSubmitResult,
  HrWritten,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { PAYROLL_POSTING_MAPS, PAYROLL_RULES, money, type PayrollBreakdown } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries, type HrSalaryAdvanceAiSource, type HrSelfAiStatusContext } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { hrSalaryAdvanceAi, summarizeSelfSalaryAdvance } from '../src/hr-salary-advance-ai.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

class EmptyBlobStore implements BlobStore {
  async put(_key: string, bytes: Uint8Array) {
    return `content:${sha256Hex(bytes)}`;
  }
  async get(): Promise<Uint8Array> {
    throw new Error('unused');
  }
  async delete(): Promise<void> {}
}

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: real.PAYROLL_RULES.map((row) => ({ ...row })),
    PAYROLL_POSTING_MAPS: Object.fromEntries(
      Object.entries(real.PAYROLL_POSTING_MAPS).map(([regime, map]) => [regime, { ...map }]),
    ) as typeof real.PAYROLL_POSTING_MAPS,
  };
});

const setPayrollConfirmed = (confirmed: boolean) => {
  const status = confirmed ? 'confirmed' : 'commentary';
  for (const row of PAYROLL_RULES) (row as { status: string }).status = status;
  for (const map of Object.values(PAYROLL_POSTING_MAPS)) {
    (map as { status: string }).status = status;
    (map.adjustments as { status: string }).status = status;
  }
};

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 10B salary advance cap, preview, and multi-run installment offset (#6406)', () => {
  const dbName = `ludy_test_hr10b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const mkUser = (name: string) =>
      upsertIdentity(db, { issuer: 'hr10b', subject: `${name}-${tag}`, email: `${name}-${tag}@hr.test`, name });
    const owner = await mkUser('owner');
    const admin = await mkUser('admin');
    const mgr = await mkUser('mgr');
    const staff = await mkUser('staff');
    const viewer = await mkUser('viewer');

    const { orgId } = await createOrg(rt, asUser(owner), `HR Stage 10B ${tag}`);
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
        [orgId, admin, mgr, staff, viewer],
      ),
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    const dept = await exec<{ departmentId: string }>(owner, 'hr.department.add', {
      name: 'Kinh doanh',
      payFunction: 'admin',
    });
    await exec(owner, 'hr.department.set_manager', { departmentId: dept.departmentId, managerUserId: mgr });

    const staffEmp = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyễn Thị Lan Canary',
      departmentId: dept.departmentId,
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '10000000' },
    });
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: staffEmp.employeeId, userId: staff });

    const defaultEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true`,
        [orgId],
      )
    ).rows[0]!.id;

    return {
      orgId,
      owner,
      admin,
      mgr,
      staff,
      viewer,
      defaultEntityId,
      deptId: dept.departmentId,
      staffEmployeeId: staffEmp.employeeId,
      exec,
      query,
      mkUser,
    };
  }

  afterEach(() => {
    setPayrollConfirmed(false);
  });

  beforeAll(async () => {
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`CREATE DATABASE ${dbName}`);
    await rootDb.end();
    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
      ludy_prober: 'test-prober-pw',
      ludy_reporter: 'test-reporter-pw',
    });

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    appPool = createPool({ connectionString: appUrl.toString(), max: 8 });
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
    }).register({
      commands: [...kernelCommands, ...hrCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...financeQueries],
    });
    workerRt = new Runtime(createDb(workerPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
    }).register({
      commands: [orgPurgeCommand({ store: new EmptyBlobStore() })],
      queries: [],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootDb.end();
  });

  it('enforces agreed cap policy (50% reject vs warn), Art. 101(2) civic-duty 100% ceiling, and informational preview', async () => {
    const o = await setupOrg();
    const month = '2026-04';

    // Default settings are 50% / reject.
    const defaultSettings = await o.query<HrAdvanceSettings>(o.staff, 'hr.salary_advance.settings.get', {});
    expect(defaultSettings).toEqual({ capPercent: '50', capMode: 'reject' });

    // Non-manager member cannot mutate cap policy.
    await expect(
      o.exec(o.staff, 'hr.salary_advance.settings.set', { capPercent: '80', capMode: 'warn' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Submit 3,000,000 (30% <= 50%) succeeds.
    const adv1 = await o.exec<HrSelfAdvanceSubmitResult>(o.staff, 'hr.self.salary_advance.submit', {
      month,
      amount: '3000000',
      reason: 'Chi phí y tế gia đình',
    });
    expect(adv1.status).toBe('pending_l1');
    expect(adv1.capWarning).toBe(false);

    // Live preview for an additional 2,500,000 shows cumulative exposure 5,500,000 > 5,000,000 (blocked).
    const blockedPreview = await o.query<HrSelfAdvancePreviewResult>(o.staff, 'hr.self.salary_advance.preview', {
      month,
      amount: '2500000',
      installmentMonths: 2,
      advanceReasonKind: 'general',
    });
    expect(blockedPreview.monthlySalaryBasis).toBe('10000000');
    expect(blockedPreview.statutoryMaxAmount).toBe('5000000');
    expect(blockedPreview.activeUnOffsetBalance).toBe('3000000');
    expect(blockedPreview.remainingCapHeadroom).toBe('2000000');
    expect(blockedPreview.exceedsStatutoryCap).toBe(true);
    expect(blockedPreview.blockedByCap).toBe(true);
    expect(money(blockedPreview.estimatedNetBeforeAdvance).lessThan(blockedPreview.estimatedGross)).toBe(true);
    expect(
      money(blockedPreview.estimatedNetAfterFirstInstallment).equals(
        money(blockedPreview.estimatedNetBeforeAdvance).minus('1250000'),
      ),
    ).toBe(true);
    expect(blockedPreview.installmentSchedule).toEqual([
      { installmentNo: 1, month: '2026-04', amount: '1250000' },
      { installmentNo: 2, month: '2026-05', amount: '1250000' },
    ]);

    // Submitting 2,500,000 ordinary advance fails under default 50% reject policy.
    await expect(
      o.exec(o.staff, 'hr.self.salary_advance.submit', {
        month,
        amount: '2500000',
        reason: 'Vượt hạn mức',
      }),
    ).rejects.toMatchObject({ code: 'HR_SALARY_ADVANCE_CAP_EXCEEDED' });

    // Under Labor Code Art. 101(2), civic-duty leave allows up to 100% (10,000,000) -> 3,000,000 + 2,500,000 = 5,500,000 <= 10,000,000 succeeds.
    const civicAdv = await o.exec<HrSelfAdvanceSubmitResult>(o.staff, 'hr.self.salary_advance.submit', {
      month,
      amount: '2500000',
      advanceReasonKind: 'civic_duty',
      reason: 'Nghỉ thực hiện nghĩa vụ công dân',
    });
    expect(civicAdv.capWarning).toBe(false);

    // Request exceeding 100% (even for civic_duty) is still blocked by Art. 101(2) ceiling.
    await expect(
      o.exec(o.staff, 'hr.self.salary_advance.submit', {
        month,
        amount: '5000000',
        advanceReasonKind: 'civic_duty',
        reason: 'Vượt 1 tháng lương',
      }),
    ).rejects.toMatchObject({ code: 'HR_SALARY_ADVANCE_CAP_EXCEEDED' });

    // Owner switches policy to warn mode (capPercent = 50, capMode = 'warn') -> ordinary request > 50% succeeds with capWarning=true.
    const updatedSettings = await o.exec<HrAdvanceSettings>(o.owner, 'hr.salary_advance.settings.set', {
      capPercent: '50',
      capMode: 'warn',
    });
    expect(updatedSettings).toEqual({ capPercent: '50', capMode: 'warn' });

    const warnedAdv = await o.exec<HrSelfAdvanceSubmitResult>(o.staff, 'hr.self.salary_advance.submit', {
      month,
      amount: '1000000',
      capOverrideNote: 'Chi phí khẩn cấp đã trao đổi trước với quản lý',
      reason: 'Tạm ứng vượt ngưỡng cảnh báo',
    });
    expect(warnedAdv.capWarning).toBe(true);

    // Rejecting adv1 marks its installment row cancelled so exposure drops immediately.
    await o.exec(o.mgr, 'hr.salary_advance.reject', { requestId: adv1.requestId, note: 'Từ chối' });
    const instStatus = (
      await adminPool.query<{ status: string }>(
        `SELECT status FROM ludy_hr.salary_advance_installment WHERE request_id = $1`,
        [adv1.requestId],
      )
    ).rows[0]?.status;
    expect(instStatus).toBe('cancelled');
  });

  it('splits multi-month installments with decimal.js remainder accuracy, syncs across monthly draft runs, and marks deducted on finalize', async () => {
    setPayrollConfirmed(true);
    const o = await setupOrg();

    // Raise cap to 100% warn or 50% reject (1,000,000 <= 5,000,000 fits default 50%!).
    // Non-divisible 1,000,000 across 3 months: 333,333 + 333,333 + 333,334 = 1,000,000 exact.
    const adv = await o.exec<HrSelfAdvanceSubmitResult>(o.staff, 'hr.self.salary_advance.submit', {
      month: '2026-05',
      amount: '1000000',
      installmentMonths: 3,
      reason: 'Chia 3 kỳ khấu trừ lương',
    });
    expect(adv.installmentMonths).toBe(3);

    const listRes = await o.query<HrSelfAdvanceListResult>(o.staff, 'hr.self.salary_advance.list', {});
    const item = listRes.items.find((r) => r.id === adv.requestId)!;
    expect(item.installments).toHaveLength(3);
    expect(item.installments!.map((i) => ({ no: i.installmentNo, m: i.month, amt: i.amount, s: i.status }))).toEqual([
      { no: 1, m: '2026-05', amt: '333333', s: 'scheduled' },
      { no: 2, m: '2026-06', amt: '333333', s: 'scheduled' },
      { no: 3, m: '2026-07', amt: '333334', s: 'scheduled' },
    ]);

    // Invalid custom installment sum fails deterministically with HR_ADVANCE_SCHEDULE_INVALID.
    await expect(
      o.exec(o.staff, 'hr.self.salary_advance.submit', {
        month: '2026-05',
        amount: '1000000',
        installmentMonths: 2,
        installments: [
          { month: '2026-05', amount: '500000' },
          { month: '2026-06', amount: '400000' },
        ],
        reason: 'Lệch tổng',
      }),
    ).rejects.toMatchObject({ code: 'HR_ADVANCE_SCHEDULE_INVALID' });

    // Open May draft run before final approval, then final approve -> May run automatically syncs installment 1 (333,333).
    const runMay = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-05' });
    await o.exec<HrAdvanceActionResult>(o.mgr, 'hr.salary_advance.approve_l1', { requestId: adv.requestId });
    const finalRes = await o.exec<HrAdvanceActionResult>(o.owner, 'hr.salary_advance.approve_final', { requestId: adv.requestId });
    expect(finalRes.status).toBe('approved');
    expect(finalRes.payrollSynced).toBe(true);

    const maySheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: runMay.runId });
    expect(maySheet.lines[0]?.inputs.advance).toBe('333333');
    const mayBd = maySheet.lines[0]?.breakdown as unknown as PayrollBreakdown | null;
    expect(mayBd?.deductions.advance).toBe('333333');

    // Approve May run (R3 MFA) -> installment 1 becomes 'deducted', installments 2 & 3 remain 'scheduled'.
    await o.exec(o.owner, 'hr.payroll.run.approve', { runId: runMay.runId, fingerprint: maySheet.fingerprint, acceptFlags: true }, asMfa(o.owner));

    const afterMayInst = (
      await adminPool.query<{ installment_no: number; status: string }>(
        `SELECT installment_no, status FROM ludy_hr.salary_advance_installment WHERE request_id = $1 ORDER BY installment_no ASC`,
        [adv.requestId],
      )
    ).rows;
    expect(afterMayInst).toEqual([
      { installment_no: 1, status: 'deducted' },
      { installment_no: 2, status: 'scheduled' },
      { installment_no: 3, status: 'scheduled' },
    ]);

    // Active un-offset balance dropped from 1,000,000 to 666,667 (333,333 + 333,334)!
    const junePreview = await o.query<HrSelfAdvancePreviewResult>(o.staff, 'hr.self.salary_advance.preview', {
      month: '2026-06',
      amount: '0',
      installmentMonths: 1,
      advanceReasonKind: 'general',
    });
    expect(junePreview.activeUnOffsetBalance).toBe('666667');

    // Open June & July draft runs -> June offsets 333,333; July gets manual override before finalize so July stays 'scheduled'!
    const runJune = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-06' });
    const juneSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: runJune.runId });
    expect(juneSheet.lines[0]?.inputs.advance).toBe('333333');

    const runJuly = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-07' });
    const julySheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: runJuly.runId });
    expect(julySheet.lines[0]?.inputs.advance).toBe('333334');

    // Manual override on July line unlinks installment 3 payroll_run_id -> approving July keeps installment 3 'scheduled'.
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', { lineId: julySheet.lines[0]!.id, inputs: { advance: '0' } });
    const julyAfterOverride = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: runJuly.runId });
    await o.exec(o.owner, 'hr.payroll.run.approve', { runId: runJuly.runId, fingerprint: julyAfterOverride.fingerprint, acceptFlags: true }, asMfa(o.owner));
    const inst3Status = (
      await adminPool.query<{ status: string; payroll_run_id: string | null }>(
        `SELECT status, payroll_run_id FROM ludy_hr.salary_advance_installment WHERE request_id = $1 AND installment_no = 3`,
        [adv.requestId],
      )
    ).rows[0]!;
    expect(inst3Status).toEqual({ status: 'scheduled', payroll_run_id: null });

    // Trying to submit an advance whose installment lands in finalized May fails with HR_RUN_NOT_DRAFT.
    await expect(
      o.exec(o.staff, 'hr.self.salary_advance.submit', {
        month: '2026-05',
        amount: '500000',
        reason: 'Tháng 5 đã chốt',
      }),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_DRAFT' });
  });

  it('enforces RLS, cross-org/le_scope isolation, PDPL employeeErase, and org_purge on salary_advance_installment', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    await o.exec(o.owner, 'hr.salary_advance.settings.set', { capPercent: '50', capMode: 'warn' });
    const adv = await o.exec<HrSelfAdvanceSubmitResult>(o.staff, 'hr.self.salary_advance.submit', {
      month: '2026-08',
      amount: '6000000',
      installmentMonths: 2,
      capOverrideNote: 'Ghi chú PII cần xóa khi nghỉ việc',
      reason: 'Tạm ứng cần xóa PII',
    });

    // Direct INSERT (installment_no > installment_months) and direct UPDATE to 'cancelled' on an active parent reject with 42501.
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await enterUser(client, o.staff, o.orgId);
      await expect(
        client.query(
          `INSERT INTO ludy_hr.salary_advance_installment (org_id, request_id, employee_id, installment_no, month, amount, status)
           VALUES ($1, $2, $3, 3, '2026-10', 100000, 'scheduled')`,
          [o.orgId, adv.requestId, o.staffEmployeeId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');

      await client.query('BEGIN');
      await enterUser(client, o.staff, o.orgId);
      await expect(
        client.query(
          `UPDATE ludy_hr.salary_advance_installment
              SET status = 'cancelled'
            WHERE org_id = $1 AND request_id = $2 AND installment_no = 1`,
          [o.orgId, adv.requestId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    // Approved request installments also block direct UPDATE ... SET status = 'cancelled' even by owner/staff.
    const advApproved = await o.exec<HrSelfAdvanceSubmitResult>(o.staff, 'hr.self.salary_advance.submit', {
      month: '2026-11',
      amount: '1000000',
      installmentMonths: 2,
      reason: 'Tạm ứng đã duyệt chặn hủy trực tiếp kỳ trả góp',
    });
    await o.exec(o.mgr, 'hr.salary_advance.approve_l1', { requestId: advApproved.requestId });
    await o.exec(o.owner, 'hr.salary_advance.approve_final', { requestId: advApproved.requestId });
    const approvedClient = await appPool.connect();
    try {
      await approvedClient.query('BEGIN');
      await enterUser(approvedClient, o.staff, o.orgId);
      await expect(
        approvedClient.query(
          `UPDATE ludy_hr.salary_advance_installment
              SET status = 'cancelled'
            WHERE org_id = $1 AND request_id = $2 AND installment_no = 2`,
          [o.orgId, advApproved.requestId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await approvedClient.query('ROLLBACK');

      await approvedClient.query('BEGIN');
      await enterUser(approvedClient, o.owner, o.orgId);
      await expect(
        approvedClient.query(
          `UPDATE ludy_hr.salary_advance_installment
              SET status = 'cancelled'
            WHERE org_id = $1 AND request_id = $2 AND installment_no = 2`,
          [o.orgId, advApproved.requestId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await approvedClient.query('ROLLBACK');
    } finally {
      approvedClient.release();
    }

    // Cross-org isolation.
    const o2List = await o2.query<HrAdvanceRequestView[]>(o2.owner, 'hr.salary_advance.list', {});
    expect(o2List.some((r) => r.id === adv.requestId)).toBe(false);

    // End staffEmployee past retention window and run PDPL employeeErase.
    await withAdmin((c) =>
      c.query(`UPDATE ludy_hr.payroll_employee SET status = 'ended', ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`, [
        o.orgId,
        o.staffEmployeeId,
      ]),
    );
    await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: o.staffEmployeeId }, asMfa(o.owner));

    const erasedReq = (
      await adminPool.query<{ status: string; reason: string | null; cap_override_note: string | null }>(
        `SELECT status, reason, cap_override_note FROM ludy_hr.salary_advance_request WHERE id = $1`,
        [adv.requestId],
      )
    ).rows[0]!;
    expect(erasedReq).toEqual({ status: 'cancelled', reason: null, cap_override_note: null });

    const erasedInsts = (
      await adminPool.query<{ status: string; note: string | null }>(
        `SELECT status, note FROM ludy_hr.salary_advance_installment WHERE request_id = $1`,
        [adv.requestId],
      )
    ).rows;
    expect(erasedInsts).toEqual([
      { status: 'cancelled', note: null },
      { status: 'cancelled', note: null },
    ]);

    // org_purge cleans ludy_hr.salary_advance_installment cleanly ahead of salary_advance_request.
    const dayMs = 24 * 60 * 60 * 1000;
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await c.query('COMMIT');
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          o.orgId,
          new Date(Date.now() - 40 * dayMs),
          o.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    });
    const purgeResult = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 10B purge cleanup test' });
    expect(purgeResult.kind).toBe('purged');
    const instCount = await adminPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_hr.salary_advance_installment WHERE org_id = $1`,
      [o.orgId],
    );
    expect(instCount.rows[0]?.n).toBe('0');
  });

  it('orchestrates Ly summarizeSelfSalaryAdvance with pseudonymized E1 payload and AiBudgetExhaustedError("module", "monthly")', async () => {
    const o = await setupOrg();
    const reader = new InboxReader(
      { baseURL: 'https://model.example/v1', apiKey: 'test-key', model: 'test-model' },
      {
        hrSalaryAdvanceSummary: async () => {
          const m = await metered('hr.salary_advance_summary', async () => ({
            output: {
              summary: 'E1 đề nghị 2,000,000 VND trên cơ sở 10,000,000 VND (hạn mức thỏa thuận 50% là 5,000,000 VND).',
              highlights: ['Hạn mức 5,000,000 VND, còn dư khả dụng 5,000,000 VND.'],
            },
            usage: { inputTokens: 80, outputTokens: 25 },
          }));
          return { output: m.output, usage: { inputTokens: 80, outputTokens: 25 } };
        },
      },
    );
    const ports = {
      readSource: (input: { month: string; amount: string; installmentMonths: number; advanceReasonKind: 'general' | 'civic_duty' }) =>
        rt.query<HrSalaryAdvanceAiSource>('hr.self.salary_advance.ai_source', input, { actor: asUser(o.staff), orgId: o.orgId }),
      readAiStatus: () =>
        rt.query<HrSelfAiStatusContext>('hr.self.ai_status', { includeNotes: false }, { actor: asUser(o.staff), orgId: o.orgId }),
      isAiStopped: async () =>
        (await rt.query<HrSelfAiStatusContext>('hr.self.ai_status', { includeNotes: false }, { actor: asUser(o.staff), orgId: o.orgId })).aiStopped,
    };

    const usedRes = await summarizeSelfSalaryAdvance(
      hrSalaryAdvanceAi({ hrSalaryAdvanceSummary: reader.hrSalaryAdvanceSummary.bind(reader) }, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      asUser(o.staff),
      { month: '2026-04', amount: '2000000', installmentMonths: 1, advanceReasonKind: 'general', lang: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(usedRes.status).toBe('used');
    expect(usedRes.summary).toContain('E1');
    expect(usedRes.summary).not.toContain('Nguyễn Thị Lan Canary');

    const budgetRes = await summarizeSelfSalaryAdvance(
      hrSalaryAdvanceAi({ hrSalaryAdvanceSummary: reader.hrSalaryAdvanceSummary.bind(reader) }, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      asUser(o.staff),
      { month: '2026-04', amount: '2000000', installmentMonths: 1, advanceReasonKind: 'general', lang: 'vi' },
      {
        admit: async () => {
          throw new AiBudgetExhaustedError('module', 'monthly');
        },
        record: async () => {},
      },
    );
    expect(budgetRes.status).toBe('budget');
    expect(budgetRes.summary).toBeNull();
    expect(budgetRes.deterministicSummary).toContain('5,000,000 VND');
  });
});
