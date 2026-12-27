// SPDX-License-Identifier: AGPL-3.0-only
// Stage 45 S45-2 PostgreSQL 17 DB integration tests (#12890, docs/plan/payroll.md Section 47):
// 1. `hr.attendance.exception_workbench.ai_status`, `brief_read`, `brief_audit` & `generateHrAttendanceWorkbenchBrief`:
//    - All 4 deterministic checks (`llmCost: 0`) on VN and Global (`global` pack) orgs, AI-off parity,
//      optional metered brief with zero-PII prompt & zero-PII audit event, kill-switch & budget fallback,
//      LLM execution strictly outside DB transactions, zero SubjectVault unseals, and non-auth error
//      logging containing `{ orgId, month }` only.
//    - Strict role & tenancy boundaries: HR admin (`le_scope`), L1 manager, active `hr_operational`
//      delegate, cross-org isolation, 403 for `viewer` and plain `staff`, and fail-closed mid-call
//      role/delegation revocation.
// 2. 2 strictly content-free Vy Today watches (`hr-attendance-exceptions-pending` -> `/hr/attendance?view=exceptions`
//    and `hr-attendance-pre-payroll-unfrozen` -> `/hr/attendance?view=exceptions&focus=freeze`):
//    - HR admin receives both (respecting `le_scope`; `hr-attendance-pre-payroll-unfrozen` clears once
//      the timesheet period is locked); L1 manager & active `hr_operational` delegate receive ONLY
//      `hr-attendance-exceptions-pending` scoped to their managed/delegated departments (excluding self);
//      denied `viewer`, plain `staff`, and cross-org callers receive `[]`; zero PII/names/reasons.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AiBudgetExhaustedError,
  askAttendanceWorkbenchBrief,
  metered,
  type AiCall,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  vietnamToday,
  zHrAttendanceExceptionWorkbenchBriefInput,
  zHrAttendanceExceptionWorkbenchBriefResult,
  type HrAttendanceCorrectionActionResult,
  type HrAttendanceExceptionWorkbenchAiStatusResult,
  type HrAttendanceExceptionWorkbenchBriefInput,
  type HrDepartmentWritten,
  type HrSelfOvertimeSubmitResult,
  type HrTimesheetPeriodGetResult,
  type HrTimesheetPeriodPublishResult,
  type HrWritten,
  type TodayItem,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type Actor,
  type UserActor,
} from '@ludy/kernel-runtime';
import {
  attendanceExceptionWorkbenchAiStatus,
  attendanceExceptionWorkbenchBriefRead,
  hrCommands,
  hrQueries,
  hrToday,
  type HrAttendanceWorkbenchBriefSourceData,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  generateHrAttendanceWorkbenchBrief,
  hrAttendanceWorkbenchAi,
  type HrAttendanceWorkbenchAi,
  type HrAttendanceWorkbenchBriefPorts,
} from '../src/hr-attendance-workbench-ai.ts';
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
  };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const WATCH_IDS = ['hr-attendance-exceptions-pending', 'hr-attendance-pre-payroll-unfrozen'];
const VN_ART107_RE = /art\.?\s*107|điều\s*107|BLLĐ|200h\/300h|200\/300|BHXH|BHYT|BHTN|KPCĐ/iu;
const FRAMING_RE = /hỏi\s+ly|ask\s+ly|trợ\s+lý\s+ly|chatbot|assistant\s+drawer/iu;

const RAW_CCCD = '999000004521';
const RAW_TAX = '8012344501';
const RAW_BHXH = '7920124521';
const RAW_BANK = '19038888452101';

function addDaysIso(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

suite('HR Stage 45 S45-2 Ly attendance workbench checks, metered brief & 2 Vy watches (#12890)', () => {
  const dbName = `ludy_test_hr45s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    vi.restoreAllMocks();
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
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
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
        issuer: 'hr45s2',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr45s2.test`,
        name,
      });

    const owner = await person('owner', `Owner S45S2 ${tag}`);
    const admin = await person('admin', `Admin S45S2 ${tag}`);
    const mgrA = await person('mgra', `Truong Phong A ${tag}`);
    const mgrB = await person('mgrb', `Truong Phong B ${tag}`);
    const delegateA = await person('dela', `Uy Quyen A ${tag}`);
    const staffA1 = await person('a1', `Nguyen Van An ${tag}`);
    const staffA2 = await person('a2', `Tran Thi Binh ${tag}`);
    const staffB1 = await person('b1', `Le Van Cuong ${tag}`);
    const viewer = await person('viewer', `Nguoi Xem ${tag}`);

    const { orgId } = await createOrg(
      rt,
      asMfa(owner),
      `Org S45S2 ${tag}`,
      undefined,
      undefined,
      locale,
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'member'),
              ($1, $7, 'member'),
              ($1, $8, 'member'),
              ($1, $9, 'viewer')`,
      [orgId, admin, mgrA, mgrB, delegateA, staffA1, staffA2, staffB1, viewer],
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
      actor: Actor = asMfa(userId),
    ) => rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });

    const query = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: Actor = asUser(userId),
    ) => rt.query<O>(name, input, { actor, orgId });

    const addEmp = async (opts: {
      name: string;
      userId: string;
      departmentId?: string | null;
      legalEntityId?: string;
      sealed?: boolean;
      baseWage?: string;
    }): Promise<string> => {
      const res = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
        legalEntityId: opts.legalEntityId ?? legalEntityId,
        displayName: opts.name,
        ...(opts.departmentId !== undefined ? { departmentId: opts.departmentId } : {}),
        userId: opts.userId,
        ...(opts.sealed
          ? {
              identityNumber: RAW_CCCD,
              taxCode: RAW_TAX,
              insuranceNumber: RAW_BHXH,
              bankCode: 'VCB',
              accountNumber: RAW_BANK,
            }
          : {}),
        employment: {
          effectiveFrom: '2025-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: opts.baseWage ?? '24000000',
        },
      });
      return res.employeeId!;
    };

    const portsFor = (
      userId: string,
      overrides: Partial<HrAttendanceWorkbenchBriefPorts> = {},
    ): HrAttendanceWorkbenchBriefPorts => ({
      read: (ask) =>
        query<HrAttendanceWorkbenchBriefSourceData>(
          userId,
          'hr.attendance.exception_workbench.brief_read',
          ask,
        ),
      isAiStopped: async (statusInput) =>
        (
          await query<HrAttendanceExceptionWorkbenchAiStatusResult>(
            userId,
            'hr.attendance.exception_workbench.ai_status',
            statusInput,
          )
        ).aiStopped,
      record: (auditInput) =>
        exec(userId, 'hr.attendance.exception_workbench.brief_audit', auditInput, asUser(userId)),
      ...overrides,
    });

    const runBrief = (
      userId: string,
      ask: HrAttendanceExceptionWorkbenchBriefInput,
      reader: HrAttendanceWorkbenchAi['reader'] = null,
      overrides: Partial<HrAttendanceWorkbenchBriefPorts> = {},
      meter: AiMeter | 'runtime' = 'runtime',
    ) =>
      generateHrAttendanceWorkbenchBrief(
        hrAttendanceWorkbenchAi(reader, new DraftBudget()),
        portsFor(userId, overrides),
        rt,
        orgId,
        asUser(userId),
        zHrAttendanceExceptionWorkbenchBriefInput.parse(ask),
        meter,
      );

    const watches = async (userId: string, now?: string) =>
      (await query<TodayItem[]>(userId, 'hr.today', now === undefined ? {} : { now })).filter((i) =>
        WATCH_IDS.includes(i.id),
      );

    return {
      tag,
      orgId,
      legalEntityId,
      owner,
      admin,
      mgrA,
      mgrB,
      delegateA,
      staffA1,
      staffA2,
      staffB1,
      viewer,
      exec,
      query,
      addEmp,
      portsFor,
      runBrief,
      watches,
    };
  }

  async function asScopedAdmin(
    o: Awaited<ReturnType<typeof setupOrg>>,
    leScopeValue: string,
    work: (ctx: never) => Promise<void>,
  ): Promise<void> {
    await createDb(adminPool)
      .transaction()
      .execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1,
          'org', ${o.orgId}::uuid,
          'actor', 'user',
          'user', ${o.admin}::uuid,
          'role', 'admin',
          'le_scope', jsonb_build_array(${leScopeValue}::text),
          'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
        const ctx = {
          trx,
          orgId: o.orgId,
          actor: asUser(o.admin),
          role: 'admin' as const,
          now: new Date(),
          installed: () => true,
        };
        await work(ctx as never);
      });
  }

  it('runs all 4 VN checks at llmCost: 0, verifies AI-off parity, metered brief with zero-PII audit, kill-switch/budget/error handling, and both Vy watches', async () => {
    const o = await setupOrg('vn-full');
    const deptA = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong Van Hanh Bi Mat',
      code: 'OPS',
      payFunction: 'admin',
    });
    const deptB = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong Kinh Doanh Bi Mat',
      code: 'SALES',
      payFunction: 'sales',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptA.departmentId,
      managerUserId: o.mgrA,
    });

    const empA1 = await o.addEmp({
      name: 'Nguyen Van An Bi Mat',
      userId: o.staffA1,
      departmentId: deptA.departmentId,
      sealed: true,
    });
    const empA2 = await o.addEmp({
      name: 'Tran Thi Binh Bi Mat',
      userId: o.staffA2,
      departmentId: deptA.departmentId,
    });
    const empB1 = await o.addEmp({
      name: 'Le Van Cuong Bi Mat',
      userId: o.staffB1,
      departmentId: deptB.departmentId,
    });

    // 1. Missing checkout log on 2026-04-08
    await adminPool.query(
      `INSERT INTO ludy_hr.attendance_log (
         org_id, legal_entity_id, employee_id, work_date, checked_in_at, checked_out_at, status, check_in_method
       ) VALUES ($1, $2, $3, '2026-04-08', '2026-04-08T01:30:00Z', NULL, 'missing_checkout', 'web')`,
      [o.orgId, o.legalEntityId, empA1],
    );

    // 2a. Geofence anomaly on 2026-04-09
    await adminPool.query(
      `INSERT INTO ludy_hr.attendance_log (
         org_id, legal_entity_id, employee_id, work_date, checked_in_at, checked_out_at,
         worked_minutes, status, check_in_method, geofence_status, exception_status
       ) VALUES ($1, $2, $3, '2026-04-09', '2026-04-09T01:30:00Z', '2026-04-09T10:30:00Z',
                 540, 'present', 'web', 'out_of_zone', 'pending')`,
      [o.orgId, o.legalEntityId, empA2],
    );

    // 2b. Pending kiosk offline punch on 2026-04-10
    const kioskDeviceId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.kiosk_device (
           org_id, legal_entity_id, device_name, token_sha256, status
         ) VALUES ($1, $2, 'Kiosk Sanh Chinh', $3, 'active')
         RETURNING id`,
        [o.orgId, o.legalEntityId, randomBytes(32).toString('hex')],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ludy_hr.kiosk_offline_punch (
         org_id, legal_entity_id, kiosk_device_id, employee_id, client_punch_id,
         punch_kind, device_recorded_at, server_received_at, clock_skew_seconds, pin_verified, review_status
       ) VALUES ($1, $2, $3, $4, $5, 'check_in', '2026-04-10T01:15:00Z', '2026-04-10T02:00:00Z', 0, true, 'pending')`,
      [o.orgId, o.legalEntityId, kioskDeviceId, empB1, randomUUID()],
    );

    // 3. Pending attendance correction
    await o.exec<HrAttendanceCorrectionActionResult>(
      o.staffA1,
      'hr.self.attendance.corrections.submit',
      {
        attendanceDate: '2026-04-08',
        kind: 'missed_checkout',
        requestedCheckOut: '2026-04-08T17:30:00+07:00',
        reason: 'Quen cham cong bi mat',
      },
      asUser(o.staffA1),
    );

    // 4. Art. 107 monthly cap breach OT (> 40h/month) for empB1
    await adminPool.query(
      `INSERT INTO ludy_hr.overtime_request (
         org_id, legal_entity_id, employee_id, department_id, month, work_date, hours,
         day_type, is_night, status, reason
       ) VALUES ($1, $2, $3, $4, '2026-04', '2026-04-04', '20.00', 'weekend', false, 'approved', 'Approved part 1'),
                ($1, $2, $3, $4, '2026-04', '2026-04-05', '16.00', 'weekend', false, 'approved', 'Approved part 2')`,
      [o.orgId, o.legalEntityId, empB1, deptB.departmentId],
    );
    await o.exec<HrSelfOvertimeSubmitResult>(
      o.staffB1,
      'hr.self.overtime.submit',
      {
        workDate: '2026-04-12',
        hours: '6',
        dayType: 'weekend',
        isNight: false,
        reason: 'Tang ca vuot tran bi mat',
      },
      asUser(o.staffB1),
    );

    // 5. Published timesheet period + dispute
    await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      legalEntityId: o.legalEntityId,
      month: '2026-04',
      notifyEmployees: false,
    });
    const periodGet = await o.query<HrTimesheetPeriodGetResult>(o.owner, 'hr.timesheet_period.get', {
      legalEntityId: o.legalEntityId,
      month: '2026-04',
    });
    const empA1Conf = periodGet.rows.find((r) => r.employeeId === empA1)!;
    await o.exec(
      o.staffA1,
      'hr.self.timesheet.dispute',
      { confirmationId: empA1Conf.id, reason: 'Khieu nai cong bi mat' },
      asUser(o.staffA1),
    );

    // Spy on SubjectVault to prove 0 PII unseals across ai_status, brief_read, brief, and Vy watches.
    const openSpy = vi.spyOn(subjectVault, 'open');
    const unwrapSpy = vi.spyOn(subjectVault, 'unwrap');

    // A. ai_status endpoint
    const status = await o.query<HrAttendanceExceptionWorkbenchAiStatusResult>(
      o.admin,
      'hr.attendance.exception_workbench.ai_status',
      { month: '2026-04', legalEntityId: o.legalEntityId },
    );
    expect(status).toEqual({ aiStopped: false, aiBudgetSpent: false });

    // B. checksOnly=true -> all 4 deterministic checks at llmCost: 0, zero audit event
    const checksOnly = zHrAttendanceExceptionWorkbenchBriefResult.parse(
      await o.runBrief(o.admin, {
        month: '2026-04',
        legalEntityId: o.legalEntityId,
        lang: 'vi',
        checksOnly: true,
      }),
    );
    expect(checksOnly.llmCost).toBe(0);
    expect(checksOnly.aiMode).toBe('not_requested');
    expect(checksOnly.tainted).toBe(true);
    expect(checksOnly.humanApprovalRequired).toBe(true);
    expect(checksOnly.checks).toHaveLength(4);
    expect(checksOnly.checks.every((c) => c.llmCost === 0)).toBe(true);
    const byCode = Object.fromEntries(checksOnly.checks.map((c) => [c.code, c]));
    expect(byCode.attendance_missing_checkout_unclosed?.severity).toBe('block');
    expect(byCode.attendance_kiosk_geofence_anomaly_pending?.severity).toBe('block');
    expect(byCode.attendance_ot_pending_or_cap_risk?.severity).toBe('block');
    expect(byCode.attendance_ot_pending_or_cap_risk?.summaryVi).toContain('Điều 107');
    expect(byCode.attendance_timesheet_dispute_blocking_payroll?.severity).toBe('block');

    // C. Metered LLM call strictly outside DB transaction, zero PII in prompt, zero PII in audit
    const meterCalls: string[] = [];
    let capturedPrompt = '';
    const fakeMeter: AiMeter = {
      admit: async (call: AiCall) => {
        meterCalls.push(`admit:${call.feature}`);
      },
      record: async (call: AiCall) => {
        meterCalls.push(`record:${call.feature}`);
      },
    };
    const fakeReader: HrAttendanceWorkbenchAi['reader'] = {
      hrAttendanceWorkbenchBrief: async (briefInput, options) =>
        askAttendanceWorkbenchBrief(briefInput, {
          ...options,
          generate: async ({ prompt }) => {
            capturedPrompt = prompt;
            // Prove zero open idle-in-transaction app connections while LLM runs.
            const activeTx = await adminPool.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity
                WHERE datname = current_database()
                  AND usename = 'ludy_app'
                  AND state = 'idle in transaction'`,
            );
            expect(Number(activeTx.rows[0]?.n ?? 0)).toBe(0);
            return metered('hr.attendance_workbench_brief', async () => ({
              output: {
                summary:
                  'Kỳ 2026-04 còn các điểm chặn chấm công và vượt trần Điều 107 cần xử lý trước khi khóa bảng công.',
                highlights: [
                  'E1 có lượt thiếu giờ ra ngày 2026-04-08 và khiếu nại bảng công đang mở.',
                ],
                nextActions: ['Đóng lượt thiếu giờ ra cho E1 và xử lý đơn làm thêm giờ trước khóa công.'],
              },
              usage: { inputTokens: 110, outputTokens: 60 },
            }));
          },
        }),
    };

    const withAi = zHrAttendanceExceptionWorkbenchBriefResult.parse(
      await o.runBrief(
        o.admin,
        { month: '2026-04', legalEntityId: o.legalEntityId, lang: 'vi', withAi: true },
        fakeReader,
        {},
        fakeMeter,
      ),
    );
    expect(withAi.aiMode).toBe('used');
    expect(withAi.ai).toEqual({ ok: true, reason: 'ok' });
    expect(withAi.llmCost).toBe(170);
    expect(withAi.tainted).toBe(true);
    expect(withAi.humanApprovalRequired).toBe(true);
    expect(meterCalls).toEqual([
      'admit:hr.attendance_workbench_brief',
      'record:hr.attendance_workbench_brief',
    ]);
    // Zero PII in prompt
    for (const secret of [
      'Nguyen Van An Bi Mat',
      'Tran Thi Binh Bi Mat',
      'Le Van Cuong Bi Mat',
      'Phong Van Hanh Bi Mat',
      'Quen cham cong bi mat',
      'Khieu nai cong bi mat',
      RAW_CCCD,
      RAW_TAX,
      RAW_BHXH,
      RAW_BANK,
      empA1,
      deptA.departmentId,
    ]) {
      expect(capturedPrompt).not.toContain(secret);
    }

    // Zero PII in audit_event for hr.attendance.exception_workbench.brief_audit
    const auditRows = await adminPool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.attendance.exception_workbench.brief_audit'
        ORDER BY occurred_at DESC, id DESC LIMIT 1`,
      [o.orgId],
    );
    expect(auditRows.rows).toHaveLength(1);
    const auditJson = JSON.stringify(auditRows.rows[0]!.detail);
    expect(auditRows.rows[0]!.detail).toMatchObject({
      legalEntityId: o.legalEntityId,
      month: '2026-04',
      lang: 'vi',
      aiOk: true,
      aiMode: 'used',
      checkCount: 4,
    });
    expect(auditJson).not.toContain('Nguyen Van An');
    expect(auditJson).not.toContain(RAW_CCCD);

    // D. AI-off / budget exhausted / non-auth error logging `{ orgId, month }` only
    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const overBudget = await o.runBrief(
      o.admin,
      { month: '2026-04', legalEntityId: o.legalEntityId, lang: 'en', withAi: true },
      fakeReader,
      {},
      budgetMeter,
    );
    expect(overBudget.aiMode).toBe('over_budget');
    expect(overBudget.llmCost).toBe(0);
    expect(overBudget.checks).toEqual(checksOnly.checks);

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const crashingReader: HrAttendanceWorkbenchAi['reader'] = {
      hrAttendanceWorkbenchBrief: async () => {
        throw new Error('Upstream provider failed for Nguyen Van An Bi Mat');
      },
    };
    const unavailable = await o.runBrief(
      o.admin,
      { month: '2026-04', legalEntityId: o.legalEntityId, lang: 'en', withAi: true },
      crashingReader,
      {},
      fakeMeter,
    );
    expect(unavailable.aiMode).toBe('unavailable');
    expect(unavailable.llmCost).toBe(0);
    expect(errSpy).toHaveBeenCalledWith('[hr-attendance-workbench-ai] brief failed', {
      orgId: o.orgId,
      month: '2026-04',
    });
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain('Nguyen Van An');
    errSpy.mockRestore();

    // Kill switch returns aiMode: 'off' at llmCost: 0
    const killSwitched = await o.runBrief(
      o.admin,
      { month: '2026-04', legalEntityId: o.legalEntityId, lang: 'vi', withAi: true },
      fakeReader,
      { isAiStopped: async () => true },
      fakeMeter,
    );
    expect(killSwitched.aiMode).toBe('off');
    expect(killSwitched.llmCost).toBe(0);

    // E. Both content-free Vy Today watches surface for HR admin in 2026-04
    const adminWatches = await o.watches(o.admin, '2026-04-20T09:00:00Z');
    expect(adminWatches.map((w) => w.id).sort()).toEqual(WATCH_IDS);
    const excWatch = adminWatches.find((w) => w.id === 'hr-attendance-exceptions-pending')!;
    const freezeWatch = adminWatches.find((w) => w.id === 'hr-attendance-pre-payroll-unfrozen')!;
    expect(excWatch.href).toBe('/hr/attendance?view=exceptions');
    expect(excWatch.count).toBeGreaterThanOrEqual(6);
    expect(freezeWatch.href).toBe('/hr/attendance?view=exceptions&focus=freeze');
    expect(freezeWatch.severity).toBe('block');
    expect(freezeWatch.title).toEqual({
      key: 'hr.attendancePrePayrollUnfrozen',
      params: { count: freezeWatch.count, month: '2026-04' },
    });
    const watchesJson = JSON.stringify(adminWatches);
    expect(watchesJson).not.toContain('Nguyen Van An');
    expect(watchesJson).not.toContain('Quen cham cong');
    expect(watchesJson).not.toMatch(FRAMING_RE);

    // Prior-month rollover: on 2026-05-02 while 2026-04 is still published (unlocked), both watches
    // still fire for 2026-04 and include &month=2026-04 in their deep-link href.
    const rolloverWatches = await o.watches(o.admin, '2026-05-02T09:00:00Z');
    expect(rolloverWatches.map((w) => w.id).sort()).toEqual(WATCH_IDS);
    const rolloverExc = rolloverWatches.find((w) => w.id === 'hr-attendance-exceptions-pending')!;
    const rolloverFreeze = rolloverWatches.find(
      (w) => w.id === 'hr-attendance-pre-payroll-unfrozen',
    )!;
    expect(rolloverExc.href).toBe('/hr/attendance?view=exceptions&month=2026-04');
    expect(rolloverExc.count).toBeGreaterThanOrEqual(6);
    expect(rolloverFreeze.href).toBe('/hr/attendance?view=exceptions&focus=freeze&month=2026-04');
    expect(rolloverFreeze.title).toEqual({
      key: 'hr.attendancePrePayrollUnfrozen',
      params: { count: rolloverFreeze.count, month: '2026-04' },
    });

    // Locking the timesheet clears `hr-attendance-pre-payroll-unfrozen` in 2026-04
    // and clears both rollover watches on 2026-05-02.
    await adminPool.query(
      `UPDATE ludy_hr.timesheet_period SET status = 'locked', locked_at = now()
        WHERE org_id = $1 AND legal_entity_id = $2 AND month = '2026-04'`,
      [o.orgId, o.legalEntityId],
    );
    const afterLockWatches = await o.watches(o.admin, '2026-04-20T09:00:00Z');
    expect(afterLockWatches.some((w) => w.id === 'hr-attendance-pre-payroll-unfrozen')).toBe(false);
    expect(await o.watches(o.admin, '2026-05-02T09:00:00Z')).toEqual([]);

    // Zero vault unseals across all reads/briefs/watches
    expect(openSpy).not.toHaveBeenCalled();
    expect(unwrapSpy).not.toHaveBeenCalled();
  });

  it('suppresses VN Art. 107 caps and respects orgTimezone cleanly on a Global org', async () => {
    const o = await setupOrg('global-us', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const dept = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'US Engineering',
      code: 'ENG',
      payFunction: 'admin',
    });
    const emp1 = await o.addEmp({
      name: 'Alice Johnson',
      userId: o.staffA1,
      departmentId: dept.departmentId,
      baseWage: '6000',
    });

    // Seed 36h approved OT + submit 8h pending OT (= 44h > VN 40h cap, valid on Global org)
    await adminPool.query(
      `INSERT INTO ludy_hr.overtime_request (
         org_id, legal_entity_id, employee_id, department_id, month, work_date, hours,
         day_type, is_night, status, reason
       ) VALUES ($1, $2, $3, $4, '2026-04', '2026-04-04', '20.00', 'weekend', false, 'approved', 'Release 1'),
                ($1, $2, $3, $4, '2026-04', '2026-04-05', '16.00', 'weekend', false, 'approved', 'Release 2')`,
      [o.orgId, o.legalEntityId, emp1, dept.departmentId],
    );
    await o.exec<HrSelfOvertimeSubmitResult>(
      o.staffA1,
      'hr.self.overtime.submit',
      {
        workDate: '2026-04-12',
        hours: '8',
        dayType: 'weekend',
        isNight: false,
        reason: 'Global launch support',
      },
      asUser(o.staffA1),
    );

    const res = zHrAttendanceExceptionWorkbenchBriefResult.parse(
      await o.runBrief(o.admin, {
        month: '2026-04',
        legalEntityId: o.legalEntityId,
        lang: 'en',
        withAi: false,
      }),
    );
    expect(res.localizationPack).toBe('global');
    expect(res.isGlobalPack).toBe(true);
    expect(res.orgTimezone).toBe('America/New_York');
    expect(res.llmCost).toBe(0);
    const otCheck = res.checks.find((c) => c.code === 'attendance_ot_pending_or_cap_risk');
    expect(otCheck).toMatchObject({ severity: 'warn', count: 1, llmCost: 0 });
    expect(JSON.stringify(res)).not.toMatch(VN_ART107_RE);
  });

  it('enforces RBAC, L1 manager & active delegate scoping, le_scope, cross-org isolation, and fail-closed mid-call revocation', async () => {
    const o = await setupOrg('rbac-scope');
    const otherOrg = await setupOrg('other-org');
    const todayVn = vietnamToday(new Date());
    const curMonth = todayVn.slice(0, 7);
    const workDate = `${curMonth}-01`;

    const le2Id = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, is_default, created_by)
         VALUES ($1, 'Phap Nhan 2', 'branch', false, $2)
         RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;

    const deptA = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: o.legalEntityId,
      name: 'Phong A',
      code: 'DEPTA',
      payFunction: 'admin',
    });
    const deptB = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: le2Id,
      name: 'Phong B',
      code: 'DEPTB',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptA.departmentId,
      managerUserId: o.mgrA,
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptB.departmentId,
      managerUserId: o.mgrB,
    });

    await o.addEmp({
      name: 'Manager A Self',
      userId: o.mgrA,
      departmentId: deptA.departmentId,
      legalEntityId: o.legalEntityId,
    });
    await o.addEmp({
      name: 'Staff A1',
      userId: o.staffA1,
      departmentId: deptA.departmentId,
      legalEntityId: o.legalEntityId,
    });
    await o.addEmp({
      name: 'Staff B1',
      userId: o.staffB1,
      departmentId: deptB.departmentId,
      legalEntityId: le2Id,
    });

    // Delegate Dept A from mgrA to delegateA (active today)
    const delA = await o.exec<{ id: string }>(o.owner, 'hr.approvals.delegation.create', {
      legalEntityId: o.legalEntityId,
      delegatorUserId: o.mgrA,
      delegateUserId: o.delegateA,
      startsOn: addDaysIso(todayVn, -1),
      endsOn: addDaysIso(todayVn, 14),
      note: 'Uy quyen duyet cong',
    });

    // Enable L1 requirement on OT so pending_l1 is created cleanly
    await o.exec(o.owner, 'hr.overtime.settings.set', { requireL1: true });

    // Seed: 1 self OT by mgrA (must be excluded from mgrA's watch count), 1 pending_l1 OT by staffA1 (Dept A), 1 pending_l1 OT by staffB1 (Dept B / LE2)
    await o.exec<HrSelfOvertimeSubmitResult>(
      o.mgrA,
      'hr.self.overtime.submit',
      { workDate, hours: '2', dayType: 'weekday', isNight: false, reason: 'Self OT' },
      asUser(o.mgrA),
    );
    await o.exec<HrSelfOvertimeSubmitResult>(
      o.staffA1,
      'hr.self.overtime.submit',
      { workDate, hours: '3', dayType: 'weekday', isNight: false, reason: 'Dept A OT' },
      asUser(o.staffA1),
    );
    await o.exec<HrSelfOvertimeSubmitResult>(
      o.staffB1,
      'hr.self.overtime.submit',
      { workDate, hours: '4', dayType: 'weekday', isNight: false, reason: 'Dept B OT' },
      asUser(o.staffB1),
    );

    // Publish timesheet on LE1 so pre-payroll-unfrozen fires for HR admin, NOT for L1 manager/delegate
    await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      legalEntityId: o.legalEntityId,
      month: curMonth,
      notifyEmployees: false,
    });

    // 1. Viewer & plain staff: 403 on ai_status & brief, 0 Stage 45 Vy watches
    for (const deniedId of [o.viewer, o.staffA1]) {
      await expect(
        o.query(deniedId, 'hr.attendance.exception_workbench.ai_status', { month: curMonth }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.runBrief(deniedId, { month: curMonth, lang: 'vi' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(await o.watches(deniedId)).toEqual([]);
    }

    // 2. L1 manager (mgrA) & active delegate (delegateA): scoped strictly to Dept A,
    //    receive ONLY `hr-attendance-exceptions-pending` (never `hr-attendance-pre-payroll-unfrozen`).
    for (const actorId of [o.mgrA, o.delegateA]) {
      const brief = await o.runBrief(actorId, {
        month: curMonth,
        legalEntityId: o.legalEntityId,
        lang: 'vi',
        checksOnly: true,
      });
      expect(['l1_manager', 'operational_delegate']).toContain(brief.viewerCapability);
      // Cannot query Dept B
      await expect(
        o.runBrief(actorId, {
          month: curMonth,
          legalEntityId: le2Id,
          departmentId: deptB.departmentId,
          lang: 'vi',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      const actorWatches = await o.watches(actorId);
      expect(actorWatches.map((w) => w.id)).toEqual(['hr-attendance-exceptions-pending']);
      expect(actorWatches[0]!.href).toBe('/hr/attendance?view=exceptions');
      // Both mgrA and delegateA see only staffA1's pending_l1 OT (1); mgrA's own self OT routes directly to pending_final.
      expect(actorWatches[0]!.count).toBe(1);
    }

    // 3. le_scope isolation: admin scoped strictly to LE2 cannot read LE1 and sees only LE2 watch count
    await asScopedAdmin(o, le2Id, async (ctx) => {
      await expect(
        attendanceExceptionWorkbenchAiStatus.handler(ctx, {
          month: curMonth,
          legalEntityId: o.legalEntityId,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      await expect(
        attendanceExceptionWorkbenchBriefRead.handler(ctx, {
          month: curMonth,
          legalEntityId: o.legalEntityId,
          lang: 'vi',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      const le2Source = await attendanceExceptionWorkbenchBriefRead.handler(ctx, {
        month: curMonth,
        legalEntityId: le2Id,
        lang: 'vi',
      });
      expect(le2Source.legalEntityId).toBe(le2Id);
      expect(le2Source.source.totalCounts.pendingOvertime).toBe(1);

      const le2Watches = (await hrToday.handler(ctx, {})).filter((i) => WATCH_IDS.includes(i.id));
      expect(le2Watches.map((w) => w.id)).toEqual(['hr-attendance-exceptions-pending']);
      expect(le2Watches[0]!.count).toBe(1);
    });

    // 4. Cross-org isolation: otherOrg sees 0 checks flagged & 0 watches
    const otherBrief = await otherOrg.runBrief(otherOrg.owner, {
      month: curMonth,
      lang: 'vi',
      checksOnly: true,
    });
    expect(otherBrief.checks.every((c) => c.count === 0)).toBe(true);
    expect(await otherOrg.watches(otherOrg.owner)).toEqual([]);

    // 5. Mid-call delegation revocation fails closed with 403 before returning LLM text
    const fakeMeter: AiMeter = { admit: async () => {}, record: async () => {} };
    const revokingReader: HrAttendanceWorkbenchAi['reader'] = {
      hrAttendanceWorkbenchBrief: async (briefInput, options) =>
        askAttendanceWorkbenchBrief(briefInput, {
          ...options,
          generate: async () =>
            metered('hr.attendance_workbench_brief', async () => {
              await o.exec(o.owner, 'hr.approvals.delegation.revoke', { delegationId: delA.id });
              return {
                output: {
                  summary: `Kỳ ${curMonth} tại D1 có đơn làm thêm giờ chờ duyệt.`,
                  highlights: ['E1 tại D1 chờ duyệt.'],
                  nextActions: ['Kiểm tra đơn làm thêm giờ tại D1.'],
                },
                usage: { inputTokens: 60, outputTokens: 30 },
              };
            }),
        }),
    };
    await expect(
      o.runBrief(
        o.delegateA,
        { month: curMonth, legalEntityId: o.legalEntityId, lang: 'vi', withAi: true },
        revokingReader,
        {},
        fakeMeter,
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Once revoked, delegateA also loses Stage 45 Vy watches immediately
    expect(await o.watches(o.delegateA)).toEqual([]);
  });
});
