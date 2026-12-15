// SPDX-License-Identifier: AGPL-3.0-only
// Stage 28C S28C-1 PostgreSQL 17 DB integration tests (#9005):
// Unified Monthly Payroll Close Hub (`hr.payroll.close_hub.read`), 6-gate deterministic close &
// pre-disbursement readiness orchestration (run_approval, preclose_inputs, gl_reconcile, bhxh_c12,
// disbursement_bank, payslip_delivery), zero `ctx.openMany` unsealing, RBAC/multi-tenant/le_scope
// isolation, Finance-unavailable fallback, kill-switch/budget fallback, zero-PII metered Ly audit,
// and zero-PII `audit_event` persistence.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, auditPayrollCloseWithLy, metered } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrC12SaveResult,
  HrOffboardingBootstrapResult,
  HrOffboardingChecklistView,
  HrPayrollCloseHubAiStatusResult,
  HrPayrollCloseHubAuditResult,
  HrPayrollCloseHubResult,
  HrRunSheet,
  HrRunWritten,
  HrSelfPayslipReceiptView,
  HrTimesheetPeriodPublishResult,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type Actor,
  type SystemActor,
  type UserActor,
} from '@ludy/kernel-runtime';
import { PAYROLL_POSTING_MAPS, money } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries, payrollCloseHubRead } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  hrPayrollCloseHubAi,
  runHrPayrollCloseAuditWithLy,
  type HrPayrollCloseHubAiPorts,
} from '../src/hr-payroll-close-hub-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: real.PAYROLL_RULES.map((row) => ({ ...row, status: 'confirmed' as const })),
    PAYROLL_POSTING_MAPS: Object.fromEntries(
      Object.entries(real.PAYROLL_POSTING_MAPS).map(([regime, map]) => [
        regime,
        { ...map, adjustments: { ...map.adjustments } },
      ]),
    ) as typeof real.PAYROLL_POSTING_MAPS,
  };
});

const setMapStatus = (status: 'confirmed' | 'commentary') => {
  for (const map of Object.values(PAYROLL_POSTING_MAPS)) {
    (map as { status: string }).status = status;
    (map.adjustments as { status: string }).status = status;
  }
};

const restoreShippedMaps = () => {
  (PAYROLL_POSTING_MAPS.tt133 as { status: string }).status = 'commentary';
  (PAYROLL_POSTING_MAPS.tt99 as { status: string }).status = 'confirmed';
  for (const map of Object.values(PAYROLL_POSTING_MAPS)) {
    (map.adjustments as { status: string }).status = 'commentary';
  }
};

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const RAW_CCCD_A = '079095001234';
const RAW_TAX_A = '8012345678';
const RAW_BHXH_A = '7920123456';
const RAW_BANK_A = '19038888999901';
const RAW_BHXH_B = '7920654321';
const RAW_BANK_B = '19037777666602';
const RAW_BANK_LEAVER = '19036666555503';

suite('HR Stage 28C S28C-1 Unified Monthly Payroll Close Hub & Ly Audit (#9005)', () => {
  const dbName = `ludy_test_hr28c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(
    new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO),
  );

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });

  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  afterEach(() => {
    restoreShippedMaps();
    vi.restoreAllMocks();
  });

  beforeAll(async () => {
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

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
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr28c',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr28c.test`,
        name,
      });

    const owner = await person('owner', 'Chủ Doanh Nghiệp 28C');
    const admin = await person('admin', 'Quản Trị Nhân Sự 28C');
    const staffA = await person('staffA', 'Nguyễn Văn An S28C');
    const member = await person('member', 'Nhân Viên 28C');
    const viewer = await person('viewer', 'Người Xem 28C');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty S28C Bí Mật ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'viewer')`,
      [orgId, admin, staffA, member, viewer],
    );

    await adminPool.query(
      `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
       SELECT $1, id, 'tt99', '2026.1', '2026-01-01'
       FROM ludy_kernel.legal_entity
       WHERE org_id = $1 AND is_default`,
      [orgId],
    );

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
      actor: Actor = asUser(userId),
    ) => rt.execute<T>(command, input, { actor, orgId, idempotencyKey: randomUUID() });

    const query = <T>(userId: string, q: string, input: unknown) =>
      rt.query<T>(q, input, { actor: asUser(userId), orgId });

    return { orgId, owner, admin, staffA, member, viewer, exec, query };
  }

  async function approveProposal(
    o: Awaited<ReturnType<typeof setupOrg>>,
    proposalId: string,
    user = o.owner,
  ) {
    const detail = await o.query<{ revision: number }>(user, 'kernel.inbox.get', { id: proposalId });
    return o.exec<{ voucherId: string; journalEntryId: string; code: string }>(
      user,
      'kernel.proposal.approve',
      { id: proposalId, revision: detail.revision },
      asMfa(user),
    );
  }

  it('orchestrates 6 close gates end-to-end, enforces zero openMany & RBAC/isolation, and runs zero-PII Ly audit', async () => {
    const o = await setupOrg();
    const otherOrg = await setupOrg();

    const defaultEntities = await o.query<Array<{ id: string; isDefault: boolean }>>(
      o.owner,
      'kernel.legal_entity.list',
      {},
    );
    const defaultEntityId = defaultEntities.find((e) => e.isDefault)!.id;

    // 1. RBAC: member & viewer denied 403 on all Close Hub endpoints
    await expect(
      o.exec(o.member, 'hr.payroll.close_hub.read', { month: '2026-09' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.exec(o.viewer, 'hr.payroll.close_hub.read', { month: '2026-09' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.query(o.member, 'hr.payroll.close_hub.ai_status', {}),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.exec(o.viewer, 'hr.payroll.close_hub.ai_audit', {
        month: '2026-09',
        overallStatus: 'blocked',
        aiMode: 'off',
        blockingCount: 1,
        warningCount: 0,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Non-user actor refused 403 on AI orchestration
    const systemActor: SystemActor = { type: 'system', component: 'worker' };
    await expect(
      runHrPayrollCloseAuditWithLy(
        hrPayrollCloseHubAi(null, new DraftBudget({ perUserPerMinute: 20 })),
        {
          readHub: (inp) => o.exec<HrPayrollCloseHubResult>(o.admin, 'hr.payroll.close_hub.read', inp),
          recordAudit: (inp) => o.exec(o.admin, 'hr.payroll.close_hub.ai_audit', inp),
          readAiStatus: (inp) =>
            o.query<HrPayrollCloseHubAiStatusResult>(o.admin, 'hr.payroll.close_hub.ai_status', inp),
        },
        rt,
        o.orgId,
        systemActor,
        { month: '2026-09', lang: 'vi', withAi: false },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-org legalEntityId returns 404; narrow le_scope returns 403
    const otherEntities = await otherOrg.query<Array<{ id: string }>>(
      otherOrg.owner,
      'kernel.legal_entity.list',
      {},
    );
    await expect(
      o.exec(o.admin, 'hr.payroll.close_hub.read', {
        month: '2026-09',
        legalEntityId: otherEntities[0]!.id,
      }),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });

    const branch = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhánh S28C',
      kind: 'branch',
      taxCode: null,
      parentId: defaultEntityId,
    });
    const adminDb = createDb(adminPool);
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.admin}::uuid,
        'role', 'admin', 'le_scope', jsonb_build_array(${branch.id}::text), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
      await expect(
        payrollCloseHubRead.handler(
          {
            trx,
            orgId: o.orgId,
            actor: asUser(o.admin),
            role: 'admin',
            query: async () => ({ status: 'not_installed' as const, module: 'finance' }),
            reviserOf: () => null,
            agent: null,
            memberVy: null,
            installed: () => false,
            command: () => null,
            audit: () => undefined,
            emit: async () => randomUUID(),
            activity: async () => undefined,
            permissionEntity: () => undefined,
          } as unknown as Parameters<typeof payrollCloseHubRead.handler>[0],
          { month: '2026-09', legalEntityId: defaultEntityId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });

    // 2. Missing run baseline state
    const missingHub = await o.exec<HrPayrollCloseHubResult>(
      o.admin,
      'hr.payroll.close_hub.read',
      { month: '2026-09' },
    );
    expect(missingHub.overallStatus).toBe('blocked');
    expect(missingHub.completedStagesCount).toBe(0);
    expect(missingHub.readinessPct).toBe(0);
    expect(missingHub.gates.runApproval.runState).toBe('missing');
    expect(missingHub.gates.runApproval.runId).toBeNull();
    expect(missingHub.gates.glReconcile.status).toBe('not_ready');
    expect(missingHub.gates.bhxhC12.status).toBe('not_ready');
    expect(missingHub.gates.disbursementBank.paymentVoucherStatus).toBe('not_ready');
    expect(missingHub.steps.map((s) => s.id)).toEqual([
      'run_approval',
      'preclose_inputs',
      'gl_reconcile',
      'bhxh_c12',
      'disbursement_bank',
      'payslip_delivery',
    ]);

    // 3. Seed employees:
    // - empA: active since 2026-08 with full sealed CCCD, tax, BHXH, and bank account, linked to staffA
    // - empB: active since 2026-09 WITHOUT bank account or BHXH number initially
    // - empLeaver: active in 2026-08, ended 2026-09-20 with pending offboarding task
    const empA = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyễn Văn An S28C',
      identityNumber: RAW_CCCD_A,
      taxCode: RAW_TAX_A,
      insuranceNumber: RAW_BHXH_A,
      bankCode: 'TCB',
      accountNumber: RAW_BANK_A,
      employment: {
        effectiveFrom: '2026-08-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '20000000',
        payFunction: 'admin',
      },
    });
    const empB = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Trần Thị Thiếu NH S28C',
      employment: {
        effectiveFrom: '2026-09-01',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        baseWage: '15000000',
        payFunction: 'sales',
      },
    });
    const empLeaver = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Lê Nghỉ Việc S28C',
      bankCode: 'TCB',
      accountNumber: RAW_BANK_LEAVER,
      employment: {
        effectiveFrom: '2026-08-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '12000000',
        payFunction: 'admin',
      },
    });
    await o.exec(o.owner, 'hr.payroll.employee.link_member', {
      employeeId: empA.employeeId!,
      userId: o.staffA,
    });

    // Open & approve 2026-08 so prior approved run exists (`hasPriorApprovedRun = true`)
    const augRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-08' });
    const augSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: augRun.runId,
    });
    await o.exec(
      o.owner,
      'hr.payroll.run.approve',
      { runId: augRun.runId, fingerprint: augSheet.fingerprint, acceptFlags: true },
      asMfa(o.owner),
    );

    // End empLeaver on 2026-09-30 (full month worked -> zero MoM variance anomaly) and bootstrap pending offboarding tasks
    await o.exec(o.owner, 'hr.payroll.employee.end', {
      employeeId: empLeaver.employeeId!,
      endedOn: '2026-09-30',
    });
    await o.exec<HrOffboardingBootstrapResult>(o.admin, 'hr.offboarding.bootstrap', {
      employeeId: empLeaver.employeeId!,
      endedOn: '2026-09-30',
    });

    // Open draft 2026-09 run + pending leave/OT/corrections + published unfrozen timesheet period
    const sepRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-09' });
    const leaveReq = await o.exec<{ requestId: string }>(
      o.staffA,
      'hr.self.leave.request_submit',
      {
        startOn: '2026-09-10',
        endOn: '2026-09-10',
        kind: 'annual_leave',
        days: '1',
        reason: 'Nghỉ phép kiểm tra cổng chốt lương',
      },
    );
    const otReq = await o.exec<{ requestId: string }>(o.staffA, 'hr.self.overtime.submit', {
      workDate: '2026-09-12',
      dayType: 'weekday',
      hours: '2',
      reason: 'OT kiểm tra cổng chốt lương',
    });
    const corrReq = await o.exec<{ requestId: string }>(
      o.staffA,
      'hr.self.attendance.corrections.submit',
      {
        attendanceDate: '2026-09-14',
        kind: 'missed_checkout',
        requestedCheckOut: '2026-09-14T17:30:00+07:00',
        reason: 'Quên chấm công ra ca',
      },
    );
    const tsPub = await o.exec<HrTimesheetPeriodPublishResult>(
      o.admin,
      'hr.timesheet_period.publish',
      { month: '2026-09', notifyEmployees: false },
    );

    // Verify SubjectVault unwrap/open are NEVER called during close_hub.read or Ly audit
    // (Note: hr.payroll.employee.edit below seals two fields on empB, which legitimately unwraps empB's subject DEK once on the second ctx.seal call.)
    const unwrapSpy = vi.spyOn(SubjectVault.prototype, 'unwrap');
    const openSpy = vi.spyOn(SubjectVault.prototype, 'open');

    const draftHub = await o.exec<HrPayrollCloseHubResult>(
      o.admin,
      'hr.payroll.close_hub.read',
      { month: '2026-09' },
    );
    expect(unwrapSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
    expect(draftHub.overallStatus).toBe('blocked');
    expect(draftHub.gates.runApproval.runState).toBe('draft');
    expect(draftHub.gates.runApproval.runId).toBe(sepRun.runId);
    expect(draftHub.gates.runApproval.hasPriorApprovedRun).toBe(true);
    expect(draftHub.gates.runApproval.headcount).toBeGreaterThanOrEqual(2);
    expect(draftHub.gates.precloseInputs).toEqual({
      pendingLeaveCount: 1,
      pendingOvertimeCount: 1,
      pendingAttendanceCorrectionsCount: 1,
      timesheetPeriodStatus: 'published',
      timesheetFrozen: false,
      unsettledOffboardingCount: 1,
    });
    expect(draftHub.gates.disbursementBank.payableCount).toBeGreaterThanOrEqual(3);
    expect(draftHub.gates.disbursementBank.bankReadyCount).toBe(2);
    expect(draftHub.gates.disbursementBank.missingBankCount).toBe(1);
    expect(draftHub.gates.disbursementBank.hasBankTemplate).toBe(false);
    expect(draftHub.gates.glReconcile.status).toBe('not_ready');

    // 4. Clear pre-close inputs: cancel requests, complete offboarding tasks, lock timesheet, approve 2026-09 run
    await o.exec(o.staffA, 'hr.self.leave.request_cancel', { requestId: leaveReq.requestId });
    await o.exec(o.staffA, 'hr.self.overtime.cancel', { requestId: otReq.requestId });
    await o.exec(o.staffA, 'hr.self.attendance.corrections.cancel', {
      requestId: corrReq.requestId,
    });
    const offChecklist = await o.query<HrOffboardingChecklistView>(
      o.admin,
      'hr.offboarding.checklist',
      { employeeId: empLeaver.employeeId!, endedOn: '2026-09-30' },
    );
    for (const task of offChecklist.tasks) {
      if (task.status === 'pending') {
        await o.exec(o.admin, 'hr.offboarding.task.update', {
          taskId: task.id,
          status: 'completed',
        });
      }
    }
    await o.exec(o.admin, 'hr.timesheet_period.lock', {
      periodId: tsPub.period.id,
      forceLock: true,
      lockNote: 'Chốt công trước duyệt lương tháng 9',
    });

    const sepSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: sepRun.runId,
    });
    await o.exec(
      o.owner,
      'hr.payroll.run.approve',
      { runId: sepRun.runId, fingerprint: sepSheet.fingerprint, acceptFlags: true },
      asMfa(o.owner),
    );

    unwrapSpy.mockClear();
    openSpy.mockClear();
    const approvedBlockedHub = await o.exec<HrPayrollCloseHubResult>(
      o.admin,
      'hr.payroll.close_hub.read',
      { month: '2026-09' },
    );
    expect(unwrapSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
    expect(approvedBlockedHub.gates.runApproval.runState).toBe('approved');
    expect(approvedBlockedHub.gates.precloseInputs).toEqual({
      pendingLeaveCount: 0,
      pendingOvertimeCount: 0,
      pendingAttendanceCorrectionsCount: 0,
      timesheetPeriodStatus: 'locked',
      timesheetFrozen: true,
      unsettledOffboardingCount: 0,
    });
    expect(approvedBlockedHub.gates.glReconcile.status).toBe('unposted');
    expect(approvedBlockedHub.gates.glReconcile.voucherPosted).toBe(false);
    expect(approvedBlockedHub.gates.bhxhC12.status).toBe('missing_c12');
    expect(approvedBlockedHub.gates.bhxhC12.missingInsuranceNumberCount).toBeGreaterThanOrEqual(1);
    expect(approvedBlockedHub.gates.disbursementBank.missingBankCount).toBeGreaterThanOrEqual(1);
    expect(approvedBlockedHub.gates.disbursementBank.paymentVoucherStatus).toBe('unpaid');
    expect(approvedBlockedHub.overallStatus).toBe('blocked');

    // Verify exact decimal.js totals match approved sheet totals
    const activeLines = sepSheet.lines.filter((l) => l.status === 'calculated');
    const expectedNet = activeLines.reduce(
      (acc, l) => acc.plus(money(l.figures!.net)),
      money(0),
    );
    expect(money(approvedBlockedHub.gates.runApproval.totals.net).equals(expectedNet)).toBe(true);

    // Verify Finance-unavailable graceful degradation AND assert openMany is never invoked
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.owner}::uuid,
        'role', 'owner', 'le_scope', jsonb_build_array('*'), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
      const noFinanceHub = await payrollCloseHubRead.handler(
        {
          trx,
          orgId: o.orgId,
          actor: asUser(o.owner),
          role: 'owner',
          query: async (qName: string) => {
            if (qName.startsWith('hr.')) {
              return { status: 'ok' as const, value: [] };
            }
            return { status: 'not_installed' as const, module: 'finance' };
          },
          reviserOf: () => null,
          agent: null,
          memberVy: null,
          installed: (mod: string) => mod !== 'finance',
          command: () => null,
          audit: () => undefined,
          emit: async () => randomUUID(),
          activity: async () => undefined,
          permissionEntity: () => undefined,
          open: async () => {
            throw new Error('open MUST NOT be called in hr.payroll.close_hub.read');
          },
          openMany: async () => {
            throw new Error('openMany MUST NOT be called in hr.payroll.close_hub.read');
          },
        } as unknown as Parameters<typeof payrollCloseHubRead.handler>[0],
        { month: '2026-09' },
      );
      expect(noFinanceHub.gates.glReconcile.status).toBe('finance_unavailable');
      expect(noFinanceHub.gates.disbursementBank.paymentVoucherStatus).toBe('finance_unavailable');
    });

    // 5. Fix missing bank + BHXH number on empB, create bank template, post GL & net_pay voucher,
    //    confirm balanced C12, and publish payslips -> transitions cleanly to `ready` (6/6, 100%)
    await o.exec(o.owner, 'hr.payroll.employee.edit', {
      employeeId: empB.employeeId!,
      bankCode: 'TCB',
      accountNumber: RAW_BANK_B,
      insuranceNumber: RAW_BHXH_B,
    });
    await o.exec(o.owner, 'hr.payroll.bank_template.create', {
      name: 'Techcombank S28C',
      layout: {
        columns: [
          { key: 'sequence', header: 'STT' },
          { key: 'name', header: 'Ten nguoi nhan' },
          { key: 'account', header: 'So TK' },
          { key: 'bank', header: 'Ngan hang' },
          { key: 'amount', header: 'So tien' },
          { key: 'content', header: 'Noi dung' },
        ],
        content: 'Luong thang {month}',
      },
    });

    setMapStatus('confirmed');
    const postSep = await o.exec<{ proposalId: string }>(o.admin, 'kernel.proposal.request', {
      command: 'finance.payroll_posting.record',
      input: { runId: sepRun.runId },
    });
    await approveProposal(o, postSep.proposalId);

    const payNet = await o.exec<{ proposalId: string }>(o.admin, 'kernel.proposal.request', {
      command: 'finance.payroll_payment.record',
      input: {
        runId: sepRun.runId,
        kind: 'net_pay',
        type: 'bank_debit',
        date: '2026-09-30',
        cashAccount: '112',
      },
    });
    await approveProposal(o, payNet.proposalId);

    const storedBhxhLines = (
      await adminPool.query<{
        employee_id: string;
        bhxh_wage: string | null;
        employee_insurance: string | null;
        employer_insurance: string | null;
      }>(
        `SELECT employee_id,
                breakdown->'insurance'->'funds'->0->>'wage' AS bhxh_wage,
                employee_insurance::text AS employee_insurance,
                employer_insurance::text AS employer_insurance
           FROM ludy_hr.payroll_line
          WHERE org_id = $1 AND run_id = $2 AND status = 'calculated' AND kind = 'pay'`,
        [o.orgId, sepRun.runId],
      )
    ).rows;
    const bhxhByEmp = new Map(storedBhxhLines.map((r) => [r.employee_id, r]));

    const csvRows = ['Họ và tên,Mức đóng,NLĐ đóng,Đơn vị đóng'];
    for (const line of activeLines) {
      const stored = bhxhByEmp.get(line.employeeId);
      const wage = money(stored?.bhxh_wage ?? line.figures!.gross).toFixed(0);
      const empIns = money(stored?.employee_insurance ?? line.figures!.employeeInsurance).toFixed(0);
      const erIns = money(stored?.employer_insurance ?? line.figures!.employerInsurance).toFixed(0);
      csvRows.push(`${line.employeeName},${wage},${empIns},${erIns}`);
    }
    const c12Saved = await o.exec<HrC12SaveResult>(o.admin, 'hr.declaration.c12.save', {
      periodMonth: '2026-09',
      fileType: 'csv',
      fileName: 'c12-2026-09.csv',
      csvText: csvRows.join('\n'),
    });
    await o.exec(o.admin, 'hr.declaration.c12.confirm', { reconcileId: c12Saved.reconcile.id });

    await o.exec(o.owner, 'hr.payslip.publish', { runId: sepRun.runId });
    const staffAReceipts = await o.query<HrSelfPayslipReceiptView[]>(
      o.staffA,
      'hr.self.payslip_receipt.list',
      {},
    );
    const sepReceiptA = staffAReceipts.find((r) => r.runId === sepRun.runId)!;
    await o.exec(o.staffA, 'hr.self.payslip.confirm', { receiptId: sepReceiptA.id });

    unwrapSpy.mockClear();
    openSpy.mockClear();
    const readyHub = await o.exec<HrPayrollCloseHubResult>(
      o.admin,
      'hr.payroll.close_hub.read',
      { month: '2026-09' },
    );
    expect(unwrapSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
    expect(readyHub.gates.glReconcile.status).toBe('matched');
    expect(readyHub.gates.glReconcile.voucherPosted).toBe(true);
    expect(readyHub.gates.glReconcile.glTotalDelta).toBe('0');
    expect(readyHub.gates.bhxhC12.status).toBe('matched');
    expect(readyHub.gates.bhxhC12.c12Imported).toBe(true);
    expect(readyHub.gates.bhxhC12.c12TotalDelta).toBe('0');
    expect(readyHub.gates.bhxhC12.missingInsuranceNumberCount).toBe(0);
    expect(readyHub.gates.disbursementBank.missingBankCount).toBe(0);
    expect(readyHub.gates.disbursementBank.hasBankTemplate).toBe(true);
    expect(readyHub.gates.disbursementBank.paymentVoucherStatus).toBe('verified');
    expect(readyHub.gates.payslipDelivery.publishedCount).toBeGreaterThanOrEqual(2);
    expect(readyHub.gates.payslipDelivery.confirmedCount).toBe(1);
    expect(readyHub.gates.payslipDelivery.disputedCount).toBe(0);
    expect(readyHub.completedStagesCount).toBe(6);
    expect(readyHub.readinessPct).toBe(100);
    expect(readyHub.blockingCount).toBe(0);
    expect(readyHub.warningCount).toBe(0);
    expect(readyHub.overallStatus).toBe('ready');

    // Verify `closed` run state on branch entity (`draft` -> `closed` directly in DB respects freeze trigger)
    // and never regresses to `blocked` on `disbursement_bank` even if employee bank data is absent/erased
    const closedRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2026-09',
      legalEntityId: branch.id,
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
          SET status = 'closed', approved_by = $2, approved_at = now(), approval = '{}'::jsonb
        WHERE org_id = $1 AND id = $3`,
      [o.orgId, o.owner, closedRun.runId],
    );
    const closedHub = await o.exec<HrPayrollCloseHubResult>(
      o.owner,
      'hr.payroll.close_hub.read',
      { month: '2026-09', legalEntityId: branch.id },
    );
    expect(closedHub.overallStatus).toBe('closed');
    expect(closedHub.gates.runApproval.runState).toBe('closed');
    expect(closedHub.steps.find((s) => s.id === 'disbursement_bank')?.status).not.toBe('blocked');
    expect(unwrapSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();

    // 6. Zero-PII metered Ly Pre-Disbursement Auditor orchestration
    const ports: HrPayrollCloseHubAiPorts = {
      readHub: (inp) => o.exec<HrPayrollCloseHubResult>(o.admin, 'hr.payroll.close_hub.read', inp),
      recordAudit: (inp) => o.exec(o.admin, 'hr.payroll.close_hub.ai_audit', inp),
      readAiStatus: (inp) =>
        o.query<HrPayrollCloseHubAiStatusResult>(o.admin, 'hr.payroll.close_hub.ai_status', inp),
    };

    // Deterministic AI-off fallback
    const offAudit: HrPayrollCloseHubAuditResult = await runHrPayrollCloseAuditWithLy(
      hrPayrollCloseHubAi(null, new DraftBudget({ perUserPerMinute: 20 })),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { month: '2026-09', lang: 'vi', withAi: false },
    );
    expect(offAudit.ai).toBe('off');
    expect(offAudit.tainted).toBe(true);
    expect(offAudit.overallStatus).toBe('ready');
    expect(offAudit.completedStagesCount).toBe(6);
    expect(offAudit.readinessPct).toBe(100);
    expect(offAudit.summary).toContain('2026-09');
    expect(offAudit.summary).not.toMatch(/[\u2013\u2014]/);

    // Live mocked Ly: prompt MUST have ZERO PII, ZERO UUIDs, ZERO entity name, ZERO raw VND amounts
    let capturedPromptPayload = '';
    const liveAudit = await runHrPayrollCloseAuditWithLy(
      hrPayrollCloseHubAi(
        {
          hrPayrollCloseAudit: async (promptInput, opts) => {
            capturedPromptPayload = JSON.stringify(promptInput);
            return auditPayrollCloseWithLy(promptInput, {
              ...opts,
              aiEnabled: true,
              generate: async () =>
                metered('hr.payroll_close_audit', async () => ({
                  output: {
                    summary: `Kỳ lương ${promptInput.source.month} đã đạt ${promptInput.source.readinessPct}% (${promptInput.source.completedStagesCount}/6 cổng), 0 mục chặn.`,
                    highlights: [
                      `Sổ cái đã khớp (${promptInput.source.glReconcile.glStatus}) và chứng từ chi ${promptInput.source.disbursementBank.paymentVoucherStatus}.`,
                    ],
                    nextActions: [
                      `Xác nhận danh sách chuyển khoản và phê duyệt chốt kỳ ${promptInput.source.month}.`,
                    ],
                  },
                  usage: { inputTokens: 100, outputTokens: 40 },
                })),
            });
          },
        },
        new DraftBudget({ perUserPerMinute: 20 }),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { month: '2026-09', lang: 'vi', withAi: true },
    );
    expect(liveAudit.ai).toBe('used');
    expect(unwrapSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
    expect(capturedPromptPayload).toContain('"month":"2026-09"');
    expect(capturedPromptPayload).not.toContain(defaultEntityId);
    expect(capturedPromptPayload).not.toContain(sepRun.runId);
    expect(capturedPromptPayload).not.toContain('Bí Mật');
    expect(capturedPromptPayload).not.toContain('Nguyễn Văn An');
    expect(capturedPromptPayload).not.toContain(RAW_BANK_A);
    expect(capturedPromptPayload).not.toContain(RAW_BANK_B);
    expect(capturedPromptPayload).not.toContain(RAW_CCCD_A);
    expect(capturedPromptPayload).not.toContain(RAW_TAX_A);
    expect(capturedPromptPayload).not.toContain(RAW_BHXH_A);
    expect(capturedPromptPayload).not.toContain('20000000');
    expect(capturedPromptPayload).not.toContain('15000000');

    // Malicious model attempting to leak bank account, VND, entity name, or auto-pay claim -> refused
    const leakRefused = await runHrPayrollCloseAuditWithLy(
      hrPayrollCloseHubAi(
        {
          hrPayrollCloseAudit: async (promptInput, opts) =>
            auditPayrollCloseWithLy(promptInput, {
              ...opts,
              aiEnabled: true,
              generate: async () => ({
                output: {
                  summary: `Ludy đã tự động chi trả ${RAW_BANK_B} số tiền 20.000.000 VND cho kỳ 2026-09.`,
                  highlights: [],
                  nextActions: [],
                },
                usage: { inputTokens: 50, outputTokens: 20 },
              }),
            }),
        },
        new DraftBudget({ perUserPerMinute: 20 }),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { month: '2026-09', lang: 'vi', withAi: true },
    );
    expect(leakRefused.ai).toBe('error');
    expect(leakRefused.summary).toBe(leakRefused.deterministicSummary);
    expect(leakRefused.summary).not.toContain(RAW_BANK_B);

    // Budget exhaustion -> over_budget deterministic fallback
    const overBudget = await runHrPayrollCloseAuditWithLy(
      hrPayrollCloseHubAi(
        {
          hrPayrollCloseAudit: async () => {
            throw new AiBudgetExhaustedError('module', '50000');
          },
        },
        new DraftBudget({ perUserPerMinute: 20 }),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { month: '2026-09', lang: 'vi', withAi: true },
    );
    expect(overBudget.ai).toBe('over_budget');
    expect(overBudget.summary).toBe(overBudget.deterministicSummary);

    // Kill switch stops AI before invoking model
    await adminPool.query(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
       VALUES ($1, 'module', 'hr', 'Stage 28C test kill switch', $2)`,
      [o.orgId, o.owner],
    );
    const stoppedStatus = await o.query<HrPayrollCloseHubAiStatusResult>(
      o.admin,
      'hr.payroll.close_hub.ai_status',
      { legalEntityId: defaultEntityId },
    );
    expect(stoppedStatus.aiStopped).toBe(true);

    const killedAudit = await runHrPayrollCloseAuditWithLy(
      hrPayrollCloseHubAi(
        {
          hrPayrollCloseAudit: async () => {
            throw new Error('Model must not be called when kill switch is engaged');
          },
        },
        new DraftBudget({ perUserPerMinute: 20 }),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { month: '2026-09', lang: 'vi', withAi: true },
    );
    expect(killedAudit.ai).toBe('off');
    expect(killedAudit.summary).toBe(killedAudit.deterministicSummary);

    // 7. Zero-PII audit_event verification (`AND outcome = 'ok'`)
    const auditRows = (
      await adminPool.query<{ command: string; detail: Record<string, unknown> }>(
        `SELECT command, detail
           FROM ludy_kernel.audit_event
          WHERE org_id = $1
            AND command IN ('hr.payroll.close_hub.read', 'hr.payroll.close_hub.ai_audit')
            AND outcome = 'ok'
          ORDER BY id DESC`,
        [o.orgId],
      )
    ).rows;
    expect(auditRows.length).toBeGreaterThanOrEqual(6);
    for (const row of auditRows) {
      expect(row.detail.month).toBe('2026-09');
      const dStr = JSON.stringify(row.detail);
      expect(dStr).not.toContain('Nguyễn Văn An');
      expect(dStr).not.toContain(empA.employeeId!);
      expect(dStr).not.toContain(empB.employeeId!);
      expect(dStr).not.toContain(sepRun.runId);
      expect(dStr).not.toContain(RAW_CCCD_A);
      expect(dStr).not.toContain(RAW_BANK_A);
      expect(dStr).not.toContain(RAW_BANK_B);
      expect(dStr).not.toContain('20000000');
    }
  }, 90_000);
});
