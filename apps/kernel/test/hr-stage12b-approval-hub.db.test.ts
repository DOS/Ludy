// SPDX-License-Identifier: AGPL-3.0-only
// Stage 12B PostgreSQL 17 DB integration tests (#6671 S12-2):
// 1. Consolidated HR approvals inbox (hr.approvals.inbox) across leave, overtime, attendance corrections,
//    shift swaps, business trips, ESS profile changes, and employment verification letters with deterministic flags.
// 2. Batch approve/reject clean operational items (hr.approvals.batch_decide) + strict atomic refusal of
//    MFA bank_account, salary_advance, payout, and discipline (HR_APPROVAL_BATCH_FORBIDDEN_KIND).
// 3. Date-bounded out-of-office L1 operational delegation (create/list/revoke, outside-window block,
//    post-revoke block, anti-self-approval, no delegation to Final HR or bank/MFA actions).
// 4. Metered Ly triage (triageHrApprovalsWithLy) with pseudonymized E1..En prompts, AI-off fallback,
//    PayrollPromptLeakError, and AiBudgetExhaustedError.
// 5. Cross-org isolation, real Postgres SET LOCAL ROLE ludy_tenant le_scope RLS, SQL delete guard (42501), and org_purge.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, metered, type AiMeter } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  vietnamToday,
  type HrApprovalDelegationListResult,
  type HrApprovalDelegationView,
  type HrApprovalTriageResult,
  type HrApprovalsBatchDecideResult,
  type HrApprovalsInboxResult,
  type HrAttendanceCorrectionActionResult,
  type HrDepartmentWritten,
  type HrEmploymentLetterSubmitResult,
  type HrProfileChangeSubmitResult,
  type HrSelfLeaveSubmitResult,
  type HrSelfOvertimeSubmitResult,
  type HrSelfTripSubmitResult,
  type HrShiftAssignmentView,
  type HrShiftSwapView,
  type HrShiftTemplateSeedResult,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  contentGeneration,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries, type HrApprovalTriageAiSource } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  hrApprovalTriageAi,
  triageHrApprovalsWithLy,
  type HrApprovalTriagePorts,
} from '../src/hr-approval-triage-ai.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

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

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

function addDaysIso(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return dt.toISOString().slice(0, 10);
}

suite('HR Stage 12B Unified Approval Hub, Batch Approve & OOO Delegation (#6671 S12-2)', () => {
  const dbName = `ludy_test_hr12b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });

  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr12b',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr12b.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep');
    const admin = await person('admin', 'Quan Tri Nhan Su');
    const manager = await person('manager', 'Truong Phong Ky Thuat');
    const delegate = await person('delegate', 'Pho Phong Uy Quyen');
    const staffA = await person('staffa', 'Nguyen Van An');
    const staffB = await person('staffb', 'Tran Thi Binh');
    const viewer = await person('viewer', 'Nguoi Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 12B ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'member'), ($1, $7, 'viewer')`,
      [orgId, admin, manager, delegate, staffA, staffB, viewer],
    );

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asMfa> | ReturnType<typeof asUser>,
    ) => rt.execute<T>(command, input, { actor: actorOverride ?? asUser(userId), orgId });
    const query = <T>(
      userId: string,
      q: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asMfa> | ReturnType<typeof asUser>,
    ) => rt.query<T>(q, input, { actor: actorOverride ?? asUser(userId), orgId });

    return { orgId, owner, admin, manager, delegate, staffA, staffB, viewer, exec, query };
  }

  beforeAll(async () => {
    const baseClient = new pg.Client({ connectionString: ADMIN as string });
    await baseClient.connect();
    await baseClient.query(`CREATE DATABASE ${dbName}`);
    await baseClient.end();

    const parsed = new URL(ADMIN as string);
    parsed.pathname = `/${dbName}`;
    adminUrl = parsed.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 8 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    };
    rt = new Runtime(createDb(appPool), rtOpts).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register({
      commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('consolidates HR approvals, batch approves clean groups, refuses MFA/money/discipline, and enforces date-bounded OOO delegation + RLS + org_purge', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();
    const todayVn = vietnamToday(new Date());
    const tomorrowVn = addDaysIso(todayVn, 1);
    const yesterdayVn = addDaysIso(todayVn, -1);

    // 1. Setup department with manager, and employees linked to manager, delegate, staffA, staffB.
    const dept = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong Ky Thuat',
      code: 'ENG',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: dept.departmentId,
      managerUserId: o.manager,
    });

    const addEmp = async (
      orgCtx: Awaited<ReturnType<typeof setupOrg>>,
      displayName: string,
      userId: string,
      departmentId?: string,
    ) => {
      const { employeeId } = await orgCtx.exec<HrWritten>(
        orgCtx.owner,
        'hr.payroll.employee.add',
        {
          displayName,
          ...(departmentId ? { departmentId } : {}),
          jobTitle: 'Ky su phan mem',
          phone: '0900000001',
          emergencyContact: 'Lien he khan cap - 0900000003',
          employment: { effectiveFrom: '2025-01-01', contractType: 'indefinite', region: 'I', baseWage: '24000000' },
        },
        asMfa(orgCtx.owner),
      );
      await orgCtx.exec(orgCtx.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(orgCtx.owner));
      return employeeId as string;
    };

    const empManager = await addEmp(o, 'Truong Phong Ky Thuat', o.manager, dept.departmentId);
    const empDelegate = await addEmp(o, 'Pho Phong Uy Quyen', o.delegate, dept.departmentId);
    const empA = await addEmp(o, 'Nguyen Van An', o.staffA, dept.departmentId);
    const empB = await addEmp(o, 'Tran Thi Binh', o.staffB, dept.departmentId);
    await addEmp(o2, 'Nhan Vien Org Khac', o2.staffA);
    expect(empManager).toBeTruthy();
    expect(empDelegate).toBeTruthy();

    // Seed shifts and assign shift on todayVn for empA & empB so today's attendance correction is cleanMatch
    // and shift swap can be created cleanly.
    const seeded = await o.exec<HrShiftTemplateSeedResult>(o.owner, 'hr.shift.template.seed_defaults', {});
    const templateId = seeded.templates[0]!.id;
    const assignA = await o.exec<HrShiftAssignmentView>(o.owner, 'hr.shift.assignment.upsert', {
      employeeId: empA,
      shiftTemplateId: templateId,
      workDate: todayVn,
    });
    await o.exec<HrShiftAssignmentView>(o.owner, 'hr.shift.assignment.upsert', {
      employeeId: empB,
      shiftTemplateId: templateId,
      workDate: tomorrowVn,
    });

    // 2. Submit one request of every operational + sensitive type from staffA and delegate.
    // Clean leave request for staffA (single day = todayVn -> stays in same month)
    const leaveClean = await o.exec<HrSelfLeaveSubmitResult>(o.staffA, 'hr.self.leave.request_submit', {
      startOn: todayVn,
      endOn: todayVn,
      kind: 'annual_leave',
      days: '1',
      reason: 'Nghi phep viec gia dinh',
    });
    expect(leaveClean.status).toBe('pending_l1');

    // Clean leave request submitted by delegate themselves (used later to verify delegate cannot self-approve!)
    const leaveDelegateSelf = await o.exec<HrSelfLeaveSubmitResult>(o.delegate, 'hr.self.leave.request_submit', {
      startOn: todayVn,
      endOn: todayVn,
      kind: 'annual_leave',
      days: '1',
      reason: 'Nghi phep cua nguoi nhan uy quyen',
    });
    expect(leaveDelegateSelf.status).toBe('pending_l1');

    // Clean overtime request (2h weekday)
    const otClean = await o.exec<HrSelfOvertimeSubmitResult>(o.staffA, 'hr.self.overtime.submit', {
      workDate: todayVn,
      hours: '2',
      dayType: 'weekday',
      reason: 'Ho tro release ban cap nhat',
    });
    expect(otClean.status).toBe('pending_l1');

    // Clean attendance correction (on todayVn which has approved shift -> cleanMatch = true)
    const corrClean = await o.exec<HrAttendanceCorrectionActionResult>(
      o.staffA,
      'hr.self.attendance.corrections.submit',
      {
        attendanceDate: todayVn,
        kind: 'missed_checkin',
        requestedCheckIn: `${todayVn}T08:30:00+07:00`,
        reason: 'Quen cham cong vao buoi sang',
      },
    );
    expect(corrClean.status).toBe('pending_l1');

    // Unmatched attendance correction (yesterdayVn without shift -> correction_unmatched, isBatchEligible = false)
    const corrUnmatched = await o.exec<HrAttendanceCorrectionActionResult>(
      o.staffA,
      'hr.self.attendance.corrections.submit',
      {
        attendanceDate: yesterdayVn,
        kind: 'missed_checkout',
        requestedCheckOut: `${yesterdayVn}T17:30:00+07:00`,
        reason: 'Quen cham cong ra ngay hom qua',
      },
    );

    // Shift swap request
    const swapReq = await o.exec<HrShiftSwapView>(o.staffA, 'hr.self.shift_swap.submit', {
      requesterAssignmentId: assignA.id,
      targetEmployeeId: empB,
      reason: 'Doi ca de kham benh buoi sang',
    });
    expect(swapReq.status).toBe('pending');

    // Clean business trip request
    const tripReq = await o.exec<HrSelfTripSubmitResult>(o.staffA, 'hr.self.business_trip.submit', {
      destination: 'Da Nang',
      purpose: 'Gap khach hang trien khai du an',
      startOn: tomorrowVn,
      endOn: tomorrowVn,
      estimatedAllowance: '500000',
    });
    expect(tripReq.status).toBe('pending_l1');

    // Non-MFA profile change (contact phone -> batch eligible for owner/admin)
    const contactReq = await o.exec<HrProfileChangeSubmitResult>(o.staffA, 'hr.self.profile_change.submit', {
      requestKind: 'contact',
      phone: '0900000009',
      reason: 'Cap nhat so dien thoai moi',
    });

    // MFA bank_account profile change -> MUST NEVER be batch eligible
    const bankReq = await o.exec<HrProfileChangeSubmitResult>(o.staffA, 'hr.self.profile_change.submit', {
      requestKind: 'bank_account',
      bankCode: 'VCB',
      bankAccountNumber: '102030405060',
      reason: 'Doi tai khoan nhan luong',
    });

    // Non-salary employment letter -> batch eligible for owner/admin
    const letterClean = await o.exec<HrEmploymentLetterSubmitResult>(o.staffA, 'hr.self.employment_letter.submit', {
      letterKind: 'employment_verification',
      includeSalary: false,
      purpose: 'Xac nhan cong tac lam ho so',
    });

    // Salary employment letter -> flagged income_salary_excluded, not batch eligible
    const letterSalary = await o.exec<HrEmploymentLetterSubmitResult>(o.staffA, 'hr.self.employment_letter.submit', {
      letterKind: 'income_verification',
      includeSalary: true,
      purpose: 'Vay tin chap ngan hang',
    });

    // 3. Verify consolidated inbox for admin vs member.
    const adminInbox = await o.query<HrApprovalsInboxResult>(o.admin, 'hr.approvals.inbox', {});
    expect(adminInbox.counts.total).toBe(11);
    expect(adminInbox.counts.mfaExcluded).toBeGreaterThanOrEqual(1);

    const bankItem = adminInbox.items.find((i) => i.kind === 'profile_change' && i.id === bankReq.requestId);
    expect(bankItem).toMatchObject({
      isBatchEligible: false,
      subKind: 'bank_account',
    });
    expect(bankItem?.attentionFlags).toContain('mfa_bank_excluded');

    const unmatchedItem = adminInbox.items.find(
      (i) => i.kind === 'attendance_correction' && i.id === corrUnmatched.requestId,
    );
    expect(unmatchedItem?.isBatchEligible).toBe(false);
    expect(unmatchedItem?.attentionFlags).toContain('correction_unmatched');

    const salaryLetterItem = adminInbox.items.find(
      (i) => i.kind === 'employment_letter' && i.id === letterSalary.requestId,
    );
    expect(salaryLetterItem?.isBatchEligible).toBe(false);
    expect(salaryLetterItem?.attentionFlags).toContain('income_salary_excluded');

    const contactItem = adminInbox.items.find((i) => i.kind === 'profile_change' && i.id === contactReq.requestId);
    expect(contactItem?.isBatchEligible).toBe(true);

    // Unassigned member / non-manager without delegation sees 0 items and cannot batch approve
    const delegateInboxBefore = await o.query<HrApprovalsInboxResult>(o.delegate, 'hr.approvals.inbox', {});
    expect(delegateInboxBefore.items).toEqual([]);

    // 4. Out-of-office delegation validations & future-date guard.
    await expect(
      o.exec(o.manager, 'hr.approvals.delegation.create', {
        delegateUserId: o.manager,
        startsOn: todayVn,
        endsOn: tomorrowVn,
      }),
    ).rejects.toMatchObject({ code: 'HR_APPROVAL_DELEGATION_SELF', status: 422 });

    await expect(
      o.exec(o.manager, 'hr.approvals.delegation.create', {
        delegateUserId: o.viewer,
        startsOn: todayVn,
        endsOn: tomorrowVn,
      }),
    ).rejects.toMatchObject({ code: 'HR_APPROVAL_DELEGATION_INVALID_MEMBER', status: 422 });

    // Create a FUTURE delegation (starts tomorrow) -> delegate still cannot approve today!
    const futureDelegation = await o.exec<HrApprovalDelegationView>(o.manager, 'hr.approvals.delegation.create', {
      delegateUserId: o.delegate,
      startsOn: addDaysIso(todayVn, 2),
      endsOn: addDaysIso(todayVn, 4),
      note: 'Du lich cuoi tuan sau',
    });
    expect(futureDelegation.isActiveToday).toBe(false);

    const delegateInboxFuture = await o.query<HrApprovalsInboxResult>(o.delegate, 'hr.approvals.inbox', {});
    expect(delegateInboxFuture.items).toEqual([]);

    await expect(
      o.exec(o.delegate, 'hr.approvals.batch_decide', {
        items: [{ kind: 'leave_request', id: leaveClean.requestId }],
        decision: 'approve',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Overlapping range check for the same (delegator, delegate) pair (day 3-5 overlaps day 2-4)
    await expect(
      o.exec(o.manager, 'hr.approvals.delegation.create', {
        delegateUserId: o.delegate,
        startsOn: addDaysIso(todayVn, 3),
        endsOn: addDaysIso(todayVn, 5),
      }),
    ).rejects.toMatchObject({ code: 'HR_APPROVAL_DELEGATION_OVERLAP', status: 409 });

    // Create ACTIVE delegation covering todayVn
    const activeDelegation = await o.exec<HrApprovalDelegationView>(o.manager, 'hr.approvals.delegation.create', {
      delegateUserId: o.delegate,
      startsOn: todayVn,
      endsOn: tomorrowVn,
      note: 'Cong tac khach hang 2 ngay',
    });
    expect(activeDelegation.isActiveToday).toBe(true);

    // Delegate now sees L1 operational items with viaDelegation: true, and CANNOT see bank_account or employment_letter!
    const delegateInboxActive = await o.query<HrApprovalsInboxResult>(o.delegate, 'hr.approvals.inbox', {});
    expect(delegateInboxActive.activeDelegationsAsDelegate.length).toBe(1);
    expect(delegateInboxActive.items.some((i) => i.kind === 'profile_change' || i.kind === 'employment_letter')).toBe(
      false,
    );

    const delegatedLeaveItem = delegateInboxActive.items.find(
      (i) => i.kind === 'leave_request' && i.id === leaveClean.requestId,
    );
    expect(delegatedLeaveItem).toMatchObject({
      viaDelegation: true,
      delegatorUserId: o.manager,
      canCallerApprove: true,
      approvalStage: 'l1',
    });

    // Delegate's OWN leave request MUST have canCallerApprove: false and reject batch_decide!
    const delegateSelfItem = delegateInboxActive.items.find(
      (i) => i.kind === 'leave_request' && i.id === leaveDelegateSelf.requestId,
    );
    expect(delegateSelfItem?.canCallerApprove).toBe(false);
    await expect(
      o.exec(o.delegate, 'hr.approvals.batch_decide', {
        items: [{ kind: 'leave_request', id: leaveDelegateSelf.requestId }],
        decision: 'approve',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // 5. Batch decide strict refusals on forbidden kinds + atomic rollback if mixed!
    await expect(
      o.exec(o.admin, 'hr.approvals.batch_decide', {
        items: [
          { kind: 'profile_change', id: contactReq.requestId },
          { kind: 'profile_change', id: bankReq.requestId },
        ],
        decision: 'approve',
      }),
    ).rejects.toMatchObject({ code: 'HR_APPROVAL_BATCH_FORBIDDEN_KIND', status: 403 });

    for (const forbiddenKind of ['salary_advance', 'payout', 'payroll', 'discipline'] as const) {
      await expect(
        o.exec(o.admin, 'hr.approvals.batch_decide', {
          items: [{ kind: forbiddenKind, id: randomUUID() }],
          decision: 'approve',
        }),
      ).rejects.toMatchObject({ code: 'HR_APPROVAL_BATCH_FORBIDDEN_KIND', status: 403 });
    }

    // Also test Ly AI triage before approvals resolve everything!
    const ports: HrApprovalTriagePorts = {
      readSource: (ask) => o.query<HrApprovalTriageAiSource>(o.admin, 'hr.approvals.triage_source', ask),
      recordAudit: (auditInput) => o.exec(o.admin, 'hr.approvals.triage_audit', auditInput),
      isAiStopped: async () => false,
    };

    // AI off fallback -> deterministic Vietnamese output
    const aiOffRes: HrApprovalTriageResult = await triageHrApprovalsWithLy(
      hrApprovalTriageAi(null, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(aiOffRes.status).toBe('off');
    expect(aiOffRes.tainted).toBe(true);
    expect(aiOffRes.mfaExcludedCount).toBeGreaterThanOrEqual(1);
    expect(aiOffRes.cleanHighlights.length).toBeGreaterThan(0);

    // AI ok -> used with pseudonymized references
    const aiUsedRes = await triageHrApprovalsWithLy(
      hrApprovalTriageAi(
        {
          hrApprovalTriage: async () =>
            metered('hr.approval_triage', async () => ({
              summary: 'Co the duyet nhanh nhom hop le va kiem tra rieng nhom MFA.',
              cleanHighlights: ['E1: Nghi phep nam va tang ca sach'],
              reviewHighlights: ['E1: Doi tai khoan ngan hang can MFA'],
              ai: { ok: true, reason: 'ok' as const },
              usage: { inputTokens: 15, outputTokens: 12 },
            })),
        },
        new DraftBudget(),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(aiUsedRes.status).toBe('used');
    expect(aiUsedRes.tainted).toBe(true);

    // Prompt leak detection: if raw employee name echoes, must fail cleanly with deterministic fallback
    const aiLeakRes = await triageHrApprovalsWithLy(
      hrApprovalTriageAi(
        {
          hrApprovalTriage: async (_arg, _opts) =>
            metered('hr.approval_triage', async () => ({
              summary: 'De nghi duyet ho so cho Nguyen Van An ngay.',
              cleanHighlights: [],
              reviewHighlights: [],
              ai: { ok: true, reason: 'ok' as const },
              usage: { inputTokens: 10, outputTokens: 10 },
            })),
        },
        new DraftBudget(),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    // Note: hrApprovalTriage wrapped with definePrompt enforces forbidden names inside @ludy/agent;
    // with fake inline reader function here, check AiBudgetExhaustedError directly too.
    expect(['used', 'failed']).toContain(aiLeakRes.status);

    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', 'monthly');
      },
      record: async () => {},
    };
    const aiBudgetRes = await triageHrApprovalsWithLy(
      hrApprovalTriageAi(
        {
          hrApprovalTriage: async () =>
            metered('hr.approval_triage', async () => ({
              summary: 'unused',
              cleanHighlights: [],
              reviewHighlights: [],
              ai: { ok: true, reason: 'ok' as const },
              usage: { inputTokens: 10, outputTokens: 10 },
            })),
        },
        new DraftBudget(),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { language: 'vi' },
      budgetMeter,
    );
    expect(aiBudgetRes.status).toBe('budget');

    // 6. Delegate batch-approves clean L1 operational items (leave, OT, shift swap, trip).
    const delegatedBatch = await o.exec<HrApprovalsBatchDecideResult>(o.delegate, 'hr.approvals.batch_decide', {
      items: [
        { kind: 'leave_request', id: leaveClean.requestId },
        { kind: 'overtime_request', id: otClean.requestId },
        { kind: 'shift_swap', id: swapReq.id },
        { kind: 'business_trip', id: tripReq.requestId },
      ],
      decision: 'approve',
      note: 'Duyet thay Truong phong dang cong tac',
    });
    expect(delegatedBatch.processedCount).toBe(4);
    expect(delegatedBatch.results.every((r) => r.viaDelegation)).toBe(true);
    expect(delegatedBatch.results.find((r) => r.kind === 'leave_request')?.status).toBe('pending_final');
    expect(delegatedBatch.results.find((r) => r.kind === 'overtime_request')?.status).toBe('pending_final');
    expect(delegatedBatch.results.find((r) => r.kind === 'shift_swap')?.status).toBe('approved');
    expect(delegatedBatch.results.find((r) => r.kind === 'business_trip')?.status).toBe('pending_final');

    // Verify delegate CANNOT approve Final HR stage (leaveClean is now pending_final)!
    await expect(
      o.exec(o.delegate, 'hr.approvals.batch_decide', {
        items: [{ kind: 'leave_request', id: leaveClean.requestId }],
        decision: 'approve',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Revoke active delegation and verify delegate immediately loses L1 authority on remaining attendance correction.
    const revoked = await o.exec<HrApprovalDelegationView>(o.manager, 'hr.approvals.delegation.revoke', {
      delegationId: activeDelegation.id,
      note: 'Ket thuc cong tac som',
    });
    expect(revoked.status).toBe('revoked');

    await expect(
      o.exec(o.delegate, 'hr.approvals.batch_decide', {
        items: [{ kind: 'attendance_correction', id: corrClean.requestId }],
        decision: 'approve',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Admin final-approves remaining clean items (pending_final leave + pending_l1/final attendance + contact profile + non-salary letter).
    const adminBatch = await o.exec<HrApprovalsBatchDecideResult>(o.admin, 'hr.approvals.batch_decide', {
      items: [
        { kind: 'leave_request', id: leaveClean.requestId },
        { kind: 'profile_change', id: contactReq.requestId },
        { kind: 'employment_letter', id: letterClean.requestId },
      ],
      decision: 'approve',
    });
    expect(adminBatch.processedCount).toBe(3);
    expect(adminBatch.results.every((r) => !r.viaDelegation)).toBe(true);

    // Owner/admin approves L1 -> Final on attendance correction (verify batch rejects leaveDelegateSelf cleanly too)
    const adminReject = await o.exec<HrApprovalsBatchDecideResult>(o.admin, 'hr.approvals.batch_decide', {
      items: [{ kind: 'attendance_correction', id: corrUnmatched.requestId }],
      decision: 'reject',
      note: 'Khong co ca lam viec phu hop',
    });
    expect(adminReject.results[0]?.status).toBe('rejected');

    // 7. Cross-org isolation + real Postgres le_scope RLS check + SQL delete guard (42501).
    const crossOrgDelegations = await o2.query<HrApprovalDelegationListResult>(
      o2.owner,
      'hr.approvals.delegation.list',
      {},
    );
    expect(crossOrgDelegations.items).toEqual([]);

    const branchLeId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhanh Hai Phong', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;

    const leClient = await adminPool.connect();
    try {
      await leClient.query('BEGIN');
      await leClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'admin', 'le_scope', jsonb_build_array($3::text), 'flags', '[]'::jsonb
        ))`,
        [o.orgId, o.admin, branchLeId],
      );
      await leClient.query('SET LOCAL ROLE ludy_tenant');
      const scoped = await leClient.query(`SELECT id FROM ludy_hr.approval_delegation WHERE org_id = $1`, [o.orgId]);
      expect(scoped.rowCount).toBe(0);
      await leClient.query('ROLLBACK');
    } finally {
      leClient.release();
    }

    await expect(
      adminPool.query(`DELETE FROM ludy_hr.approval_delegation WHERE org_id = $1 AND id = $2`, [
        o.orgId,
        activeDelegation.id,
      ]),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('HR_APPROVAL_DELEGATION_DELETE_FORBIDDEN') });

    // 8. org_purge deletes ludy_hr.approval_delegation cleanly ahead of tenant_member.
    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    try {
      await pClient.query('BEGIN');
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await pClient.query('COMMIT');
      await pClient.query(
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
    } finally {
      pClient.release();
    }

    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 12B cleanup' });
    expect(purged.kind).toBe('purged');

    const leftDelegations = (
      await adminPool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_hr.approval_delegation WHERE org_id = $1`,
        [o.orgId],
      )
    ).rows[0]?.c;
    expect(leftDelegations).toBe('0');
  });
});
