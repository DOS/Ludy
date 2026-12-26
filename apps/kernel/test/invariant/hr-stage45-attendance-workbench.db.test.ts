// SPDX-License-Identifier: AGPL-3.0-only
// Stage 45 S45-5 Wave 2 (#12893, docs/plan/payroll.md Section 47):
// Self-contained PostgreSQL 17 security invariant suite for the Exception-First Time, OT & Pre-Payroll
// Freeze Workbench, safe batch approval, Ly's 4 deterministic checks & metered brief, and Vy's 2 watches.
// 1. RBAC & delegation: HR admin vs L1 manager (direct reports only) vs active hr_operational delegate
//    vs branch manager (denied batch_approve_clean) vs viewer, plain staff & unlinked member (403 on all
//    workbench/AI endpoints, [] on Vy watches); self-approval deterministically skipped/blocked; revoked
//    delegation takes effect immediately; every Stage 45 endpoint covered in the pinned catalog.
// 2. Multi-tenant (org_id) & le_scope isolation across all 5 exception buckets (missing_checkout,
//    geofence_kiosk_anomaly, attendance_correction, pending_overtime, timesheet_dispute),
//    batch_approve_clean, ai_status, brief_read, brief_audit, brief, and both Vy watches.
// 3. Zero salary/bank/CCCD/PII SubjectVault unsealing and zero payroll_employment/payroll_line reads on
//    workbench endpoints; zero PII in responses, prompts, watches, and audit_event rows.
// 4. VN vs Global (global) isolation: VN Labor Code Art. 107 (12h/day, 40h/month, 200h/300h/year)
//    enforced on VN and strictly suppressed on Global across workbench read, batch_approve_clean, Ly
//    checks, and Ly brief (GLOBAL_VN_OT_CAP_RE / PayrollPromptLeakError); orgTimezone resolved cleanly
//    without hardcoded +07:00.
// 5. AI Ly 4 deterministic llmCost: 0 checks, strict E1..En / D1..Dn zero-PII prompt + PayrollPromptLeakError
//    guard, tainted: true + humanApprovalRequired: true, LLM strictly outside DB transactions, mid-call
//    role/delegation/manager/branch revocation failing closed with 403, content-free Vy watches, and
//    #1210 Vy-only compliance (FORBIDDEN_CHATBOT_FRAMING_RE).
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql, type Transaction } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AiBudgetExhaustedError,
  FORBIDDEN_CHATBOT_FRAMING_RE,
  GLOBAL_VN_OT_CAP_RE,
  PayrollPromptLeakError,
  askAttendanceWorkbenchBrief,
  buildAttendanceWorkbenchBriefPrompt,
  metered,
  type AiCall,
  type AiMeter,
  type HrAttendanceWorkbenchBriefInput,
} from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  resolveOrgTimezone,
  vietnamToday,
  zHrAttendanceExceptionWorkbenchBriefInput,
  zHrAttendanceExceptionWorkbenchBriefResult,
  type HrAttendanceCorrectionActionResult,
  type HrAttendanceExceptionWorkbenchAiStatusResult,
  type HrAttendanceExceptionWorkbenchBatchApproveCleanResult,
  type HrAttendanceExceptionWorkbenchBriefInput,
  type HrAttendanceExceptionWorkbenchReadResult,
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
  type UserActor,
} from '@ludy/kernel-runtime';
import {
  hrCommands,
  hrQueries,
  type HrAttendanceWorkbenchBriefSourceData,
} from '@ludy/mod-hr';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import {
  generateHrAttendanceWorkbenchBrief,
  hrAttendanceWorkbenchAi,
  type HrAttendanceWorkbenchAi,
  type HrAttendanceWorkbenchBriefPorts,
} from '../../src/hr-attendance-workbench-ai.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbPool,
  createRawPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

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
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const NAME = {
  admin: 'Quan Tri Cong Kin',
  mgrA: 'Truong Phong Alpha Kin',
  mgrB: 'Truong Phong Beta Kin',
  delegate: 'Nguoi Uy Quyen Kin',
  branchMgr: 'Quan Ly Chi Nhanh Kin',
  a1: 'Nguyen Van Kin Mot',
  a2: 'Tran Thi Kin Hai',
  b1: 'Le Van Kin Ba',
} as const;
const DEPT_A = 'Phong Van Hanh Kin';
const DEPT_B = 'Phong Kinh Doanh Kin';
const BRANCH_LOC = 'Chi Nhanh Mien Nam Kin';
const REASON = {
  corrA1: 'Quen bam ra ca bi mat A1 S455',
  corrB1: 'Quen bam ra ca bi mat B1 S455',
  corrMgrA: 'Tu giai trinh truong phong S455',
  corrDelegate: 'Tu giai trinh uy quyen S455',
  corrAdmin: 'Tu giai trinh quan tri S455',
  otA2: 'Tang ca du an bi mat A2 S455',
  otB1: 'Tang ca vuot tran bi mat B1 S455',
  otMgrA: 'Tu tang ca truong phong S455',
  otDelegate: 'Tu tang ca uy quyen S455',
  otAdmin: 'Tu tang ca quan tri S455',
  disputeA1: 'Khieu nai bang cong bi mat A1 S455',
  disputeB1: 'Khieu nai bang cong bi mat B1 S455',
} as const;

// Synthetic-prefix test fixtures (no real PII).
const RAW_CCCD = '999000004505';
const RAW_TAX = '8012344505';
const RAW_BHXH = '7920124505';
const RAW_BANK = '19038888450501';
const WAGE = '24681357';
const NEVER_SHOWN = [RAW_CCCD, RAW_TAX, RAW_BHXH, RAW_BANK, WAGE, '@hr45w2-inv.test'] as const;
const ALL_CONTENT = [
  ...Object.values(NAME),
  DEPT_A,
  DEPT_B,
  BRANCH_LOC,
  ...Object.values(REASON),
  ...NEVER_SHOWN,
] as const;

const WATCH_IDS = ['hr-attendance-exceptions-pending', 'hr-attendance-pre-payroll-unfrozen'] as const;

interface Endpoint {
  readonly name: string;
  readonly sensitive?: boolean;
  readonly risk?: string;
  readonly sideEffect?: string;
  readonly writes?: readonly unknown[];
  readonly handler: (ctx: never, input: never) => Promise<unknown>;
}
const COMMANDS = hrCommands as unknown as readonly Endpoint[];
const QUERIES = hrQueries as unknown as readonly Endpoint[];
const isQuery = (name: string): boolean => QUERIES.some((q) => q.name === name);

function addDays(iso: string, delta: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

function previousMonthYm(ym: string): string {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  if (m <= 1) return `${String(y - 1).padStart(4, '0')}-12`;
  return `${String(y).padStart(4, '0')}-${String(m - 1).padStart(2, '0')}`;
}

function nextMonthYm(ym: string): string {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  if (m >= 12) return `${String(y + 1).padStart(4, '0')}-01`;
  return `${String(y).padStart(4, '0')}-${String(m + 1).padStart(2, '0')}`;
}

/** Every Stage 45 endpoint with one valid input; the RBAC test fails if a new endpoint is missing here. */
function stage45Inputs(
  month: string,
  legalEntityId: string,
  sampleCorrectionId: string,
): Record<string, Record<string, unknown>> {
  return {
    'hr.attendance.exception_workbench.read': { month, legalEntityId },
    'hr.attendance.exception_workbench.batch_approve_clean': {
      month,
      legalEntityId,
      correctionIds: [sampleCorrectionId],
    },
    'hr.attendance.exception_workbench.ai_status': { month, legalEntityId },
    'hr.attendance.exception_workbench.brief_read': { month, legalEntityId, lang: 'vi' },
    'hr.attendance.exception_workbench.brief_audit': {
      legalEntityId,
      month,
      lang: 'vi',
      aiOk: false,
      aiMode: 'off',
      checkCount: 4,
      flaggedCheckCount: 0,
      blockingCheckCount: 0,
    },
  };
}

function expectWithout(value: unknown, secrets: readonly string[]) {
  const blob = JSON.stringify(value);
  for (const secret of secrets) {
    expect(blob, `unexpected secret leaked: ${secret}`).not.toContain(secret);
  }
}

async function expectRefused(work: Promise<unknown>, allowedStatuses: readonly number[] = [403, 404]) {
  const error = await work.then(
    () => null,
    (e: unknown) => e as { status?: number },
  );
  expect(error).not.toBeNull();
  expect(allowedStatuses).toContain(error?.status);
}

suite('Stage 45 S45-5 Time, OT & Pre-Payroll Freeze Workbench Security Invariants (#12893)', () => {
  const dbName = `ludy_inv_hr45w2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let dbIds: DbIdentifiers;
  let appRoleName = 'ludy_app';
  let rt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const session = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  beforeAll(async () => {
    const rootClient = new pg.Client({ connectionString: ADMIN as string });
    await rootClient.connect();
    await rootClient.query(`CREATE DATABASE ${dbName}`);
    await rootClient.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    appRoleName = dbIds.role('app');
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw' }, dbIds);
    const appUrl = new URL(adminUrl);
    appUrl.username = appRoleName;
    appUrl.password = 'test-app-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 2 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    appPool.on('error', () => {});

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
  }, 420_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await Promise.allSettled([adminPool?.end(), appPool?.end()]);
    if (ADMIN) await dropTestDatabase(ADMIN, dbName);
  });

  async function setupOrg(
    prefix: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
  ) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string) =>
      upsertIdentity(db, {
        issuer: 'hr45w2-inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr45w2-inv.test`,
        name: `${role} account`,
      });
    const owner = await person('owner');
    const admin = await person('admin');
    const mgrA = await person('mgra');
    const mgrB = await person('mgrb');
    const delegate = await person('delegate');
    const branchMgr = await person('branchmgr');
    const a1 = await person('a1');
    const a2 = await person('a2');
    const b1 = await person('b1');
    const unlinked = await person('unlinked');
    const viewer = await person('viewer');

    const { orgId } = await createOrg(rt, session(owner), `Org S455 ${tag}`, undefined, undefined, locale);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       SELECT $1::uuid, u, 'member'::text FROM unnest($2::uuid[]) AS u
       UNION ALL VALUES ($1::uuid, $3::uuid, 'admin'::text), ($1::uuid, $4::uuid, 'viewer'::text)`,
      [orgId, [mgrA, mgrB, delegate, branchMgr, a1, a2, b1, unlinked], admin, viewer],
    );
    const mainEntity = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.execute<O>(name, input, { actor: session(userId), orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: session(userId), orgId });
    const call = (userId: string, name: string, input: unknown) =>
      isQuery(name) ? query<unknown>(userId, name, input) : exec<unknown>(userId, name, input);

    const addEmployee = async (
      displayName: string,
      userId: string,
      opts: {
        departmentId?: string;
        legalEntityId?: string;
        baseWage?: string;
        from?: string;
        sealed?: boolean;
      } = {},
    ) => {
      const added = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
        legalEntityId: opts.legalEntityId ?? mainEntity,
        displayName,
        userId,
        ...(opts.departmentId === undefined ? {} : { departmentId: opts.departmentId }),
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
          effectiveFrom: opts.from ?? '2024-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: opts.baseWage ?? WAGE,
        },
      });
      return added.employeeId as string;
    };

    const workbench = (userId: string, input: Record<string, unknown> = {}) =>
      query<HrAttendanceExceptionWorkbenchReadResult>(
        userId,
        'hr.attendance.exception_workbench.read',
        input,
      );

    const watches = async (userId: string, nowIso?: string) =>
      (await query<TodayItem[]>(userId, 'hr.today', nowIso === undefined ? {} : { now: nowIso })).filter((i) =>
        (WATCH_IDS as readonly string[]).includes(i.id),
      );

    const brief = (
      userId: string,
      ask: HrAttendanceExceptionWorkbenchBriefInput,
      reader: HrAttendanceWorkbenchAi['reader'] = null,
      overrides: (real: HrAttendanceWorkbenchBriefPorts) => Partial<HrAttendanceWorkbenchBriefPorts> = () => ({}),
      meter: AiMeter = { admit: async () => {}, record: async () => {} },
    ) => {
      const real: HrAttendanceWorkbenchBriefPorts = {
        read: (input) =>
          query<HrAttendanceWorkbenchBriefSourceData>(
            userId,
            'hr.attendance.exception_workbench.brief_read',
            input,
          ),
        isAiStopped: async (input) =>
          (
            await query<HrAttendanceExceptionWorkbenchAiStatusResult>(
              userId,
              'hr.attendance.exception_workbench.ai_status',
              input,
            )
          ).aiStopped,
        record: (input) => exec(userId, 'hr.attendance.exception_workbench.brief_audit', input),
      };
      return generateHrAttendanceWorkbenchBrief(
        hrAttendanceWorkbenchAi(reader, new DraftBudget()),
        { ...real, ...overrides(real) },
        rt,
        orgId,
        session(userId),
        zHrAttendanceExceptionWorkbenchBriefInput.parse(ask),
        meter,
      );
    };

    return {
      orgId,
      mainEntity,
      owner,
      admin,
      mgrA,
      mgrB,
      delegate,
      branchMgr,
      a1,
      a2,
      b1,
      unlinked,
      viewer,
      exec,
      query,
      call,
      addEmployee,
      workbench,
      watches,
      brief,
    };
  }

  type Org = Awaited<ReturnType<typeof setupOrg>>;

  /**
   * Seeds a two-entity organization (LE1: Dept A + Branch Location; LE2: Dept B) in `priorMonth`
   * (strictly in the past across every timezone on earth, and active in Vy's rollover window while
   * published) with all 5 Stage 45 exception buckets populated on both entities, plus self-requests
   * for mgrA, delegate, and admin.
   */
  async function setupWorkbenchOrg(prefix: string) {
    const o = await setupOrg(prefix);
    const todayVn = vietnamToday(new Date());
    const curMonth = todayVn.slice(0, 7);
    const month = previousMonthYm(curMonth);
    const day04 = `${month}-04`;
    const day05 = `${month}-05`;
    const day08 = `${month}-08`;
    const day09 = `${month}-09`;
    const day10 = `${month}-10`;
    const day11 = `${month}-11`;
    const day12 = `${month}-12`;

    const branchEntity = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi Nhanh LE2 S455', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;

    const addDept = async (legalEntityId: string, name: string, code: string, managerUserId: string) => {
      const { departmentId } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
        legalEntityId,
        name,
        code,
        payFunction: 'admin',
      });
      await o.exec(o.owner, 'hr.department.set_manager', { departmentId, managerUserId });
      return departmentId;
    };
    const deptA = await addDept(o.mainEntity, DEPT_A, 'S455A', o.mgrA);
    const deptB = await addDept(branchEntity, DEPT_B, 'S455B', o.mgrB);

    // Managed branch work location in LE1 (branchMgr owns this location and 0 departments).
    const branchLocId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.work_location (org_id, legal_entity_id, code, name, manager_user_id)
         VALUES ($1, $2, 'S455-BR', $3, $4) RETURNING id`,
        [o.orgId, o.mainEntity, BRANCH_LOC, o.branchMgr],
      )
    ).rows[0]!.id;

    const inA = { departmentId: deptA, legalEntityId: o.mainEntity };
    const inB = { departmentId: deptB, legalEntityId: branchEntity };
    const employee = {
      admin: await o.addEmployee(NAME.admin, o.admin, { legalEntityId: o.mainEntity }),
      mgrA: await o.addEmployee(NAME.mgrA, o.mgrA, inA),
      delegate: await o.addEmployee(NAME.delegate, o.delegate, inA),
      a1: await o.addEmployee(NAME.a1, o.a1, { ...inA, sealed: true }),
      a2: await o.addEmployee(NAME.a2, o.a2, inA),
      mgrB: await o.addEmployee(NAME.mgrB, o.mgrB, inB),
      b1: await o.addEmployee(NAME.b1, o.b1, { ...inB, sealed: true }),
    };

    // Require L1 approval on OT so dept-scoped L1 pending_l1 workflow is enforced.
    await o.exec(o.owner, 'hr.overtime.settings.set', { requireL1: true });

    // Active hr_operational delegation from mgrA -> delegate spanning both `month` and `todayVn`.
    const delegationId = (
      await o.exec<{ id: string }>(o.owner, 'hr.approvals.delegation.create', {
        legalEntityId: o.mainEntity,
        delegatorUserId: o.mgrA,
        delegateUserId: o.delegate,
        startsOn: `${month}-01`,
        endsOn: addDays(todayVn, 14),
        note: 'Uy quyen duyet S455',
      })
    ).id;

    // 1. missing_checkout logs on both LE1 (branchLocId, emp a1) and LE2 (emp b1) in `month` (< todayInOrgTz).
    const missingLogA1 = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.attendance_log (
           org_id, legal_entity_id, employee_id, work_location_id, work_date,
           checked_in_at, checked_out_at, status, check_in_method
         ) VALUES ($1, $2, $3, $4, $5, $6, NULL, 'missing_checkout', 'web') RETURNING id`,
        [o.orgId, o.mainEntity, employee.a1, branchLocId, day08, `${day08}T01:30:00Z`],
      )
    ).rows[0]!.id;
    const missingLogB1 = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.attendance_log (
           org_id, legal_entity_id, employee_id, work_date,
           checked_in_at, checked_out_at, status, check_in_method
         ) VALUES ($1, $2, $3, $4, $5, NULL, 'missing_checkout', 'web') RETURNING id`,
        [o.orgId, branchEntity, employee.b1, day08, `${day08}T01:30:00Z`],
      )
    ).rows[0]!.id;

    // 2a. geofence out_of_zone anomaly on LE1 (emp a2) and LE2 (emp b1).
    const geoLogA2 = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.attendance_log (
           org_id, legal_entity_id, employee_id, work_date, checked_in_at, checked_out_at,
           worked_minutes, status, check_in_method, geofence_status, exception_status
         ) VALUES ($1, $2, $3, $4, $5, $6, 540, 'present', 'web', 'out_of_zone', 'pending') RETURNING id`,
        [o.orgId, o.mainEntity, employee.a2, day09, `${day09}T01:30:00Z`, `${day09}T10:30:00Z`],
      )
    ).rows[0]!.id;
    const geoLogB1 = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.attendance_log (
           org_id, legal_entity_id, employee_id, work_date, checked_in_at, checked_out_at,
           worked_minutes, status, check_in_method, geofence_status, exception_status
         ) VALUES ($1, $2, $3, $4, $5, $6, 540, 'present', 'web', 'out_of_zone', 'pending') RETURNING id`,
        [o.orgId, branchEntity, employee.b1, day09, `${day09}T01:30:00Z`, `${day09}T10:30:00Z`],
      )
    ).rows[0]!.id;

    // 2b. pending kiosk offline punch on LE1 branch location (emp a1).
    const kioskDeviceId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.kiosk_device (
           org_id, legal_entity_id, work_location_id, device_name, token_sha256, status
         ) VALUES ($1, $2, $3, 'Kiosk S455', $4, 'active') RETURNING id`,
        [o.orgId, o.mainEntity, branchLocId, randomBytes(32).toString('hex')],
      )
    ).rows[0]!.id;
    const kioskPunchA1 = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.kiosk_offline_punch (
           org_id, legal_entity_id, kiosk_device_id, employee_id, client_punch_id,
           punch_kind, device_recorded_at, server_received_at, clock_skew_seconds, pin_verified, review_status
         ) VALUES ($1, $2, $3, $4, $5, 'check_in', $6, $7, 0, true, 'pending') RETURNING id`,
        [o.orgId, o.mainEntity, kioskDeviceId, employee.a1, randomUUID(), `${day10}T01:15:00Z`, `${day10}T02:00:00Z`],
      )
    ).rows[0]!.id;

    // 3. Pending attendance corrections: a1 (Dept A), b1 (Dept B), plus self corrections (mgrA, delegate, admin).
    const submitCorr = async (userId: string, date: string, reason: string) =>
      (
        await o.exec<HrAttendanceCorrectionActionResult>(userId, 'hr.self.attendance.corrections.submit', {
          attendanceDate: date,
          kind: 'missed_checkout',
          requestedCheckIn: `${date}T08:00:00+07:00`,
          requestedCheckOut: `${date}T17:30:00+07:00`,
          reason,
        })
      ).requestId;
    const corr = {
      a1: await submitCorr(o.a1, day08, REASON.corrA1),
      b1: await submitCorr(o.b1, day08, REASON.corrB1),
      mgrA: await submitCorr(o.mgrA, day09, REASON.corrMgrA),
      delegate: await submitCorr(o.delegate, day09, REASON.corrDelegate),
      admin: await submitCorr(o.admin, day09, REASON.corrAdmin),
    };

    // 4. Pending overtime requests: clean OT for a2 (Dept A), cap-breaching OT (>40h/month) for b1 (Dept B),
    //    plus self OTs for mgrA, delegate, admin.
    const submitOt = async (userId: string, workDate: string, hours: string, reason: string) =>
      (
        await o.exec<HrSelfOvertimeSubmitResult>(userId, 'hr.self.overtime.submit', {
          workDate,
          hours,
          dayType: 'weekend',
          isNight: false,
          reason,
        })
      ).requestId;

    await adminPool.query(
      `INSERT INTO ludy_hr.overtime_request (
         org_id, legal_entity_id, employee_id, department_id, month, work_date, hours,
         day_type, is_night, status, reason
       ) VALUES ($1, $2, $3, $4, $5, $6, '20.00', 'weekend', false, 'approved', 'Approved prior 1'),
                ($1, $2, $3, $4, $5, $7, '16.00', 'weekend', false, 'approved', 'Approved prior 2')`,
      [o.orgId, branchEntity, employee.b1, deptB, month, day04, day05],
    );

    const ot = {
      a2: await submitOt(o.a2, day11, '4', REASON.otA2),
      b1Breach: await submitOt(o.b1, day12, '6', REASON.otB1),
      mgrA: await submitOt(o.mgrA, day11, '2', REASON.otMgrA),
      delegate: await submitOt(o.delegate, day11, '2', REASON.otDelegate),
      admin: await submitOt(o.admin, day11, '2', REASON.otAdmin),
    };

    // 5. Published timesheet periods on both LE1 and LE2 with disputes on a1 (Dept A) and b1 (Dept B).
    const pubLe1 = await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      legalEntityId: o.mainEntity,
      month,
      notifyEmployees: false,
    });
    const pubLe2 = await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      legalEntityId: branchEntity,
      month,
      notifyEmployees: false,
    });
    const getLe1 = await o.query<HrTimesheetPeriodGetResult>(o.owner, 'hr.timesheet_period.get', {
      legalEntityId: o.mainEntity,
      month,
    });
    const getLe2 = await o.query<HrTimesheetPeriodGetResult>(o.owner, 'hr.timesheet_period.get', {
      legalEntityId: branchEntity,
      month,
    });
    const confA1 = getLe1.rows.find((r) => r.employeeId === employee.a1)!;
    const confB1 = getLe2.rows.find((r) => r.employeeId === employee.b1)!;
    await o.exec(o.a1, 'hr.self.timesheet.dispute', { confirmationId: confA1.id, reason: REASON.disputeA1 });
    await o.exec(o.b1, 'hr.self.timesheet.dispute', { confirmationId: confB1.id, reason: REASON.disputeB1 });

    return {
      ...o,
      todayVn,
      curMonth,
      month,
      branchEntity,
      deptA,
      deptB,
      branchLocId,
      delegationId,
      employee,
      missingLogA1,
      missingLogB1,
      geoLogA2,
      geoLogB1,
      kioskPunchA1,
      corr,
      ot,
      pubLe1,
      pubLe2,
      confA1,
      confB1,
    };
  }

  /** Runs `work` as `ludy_tenant` inside a sealed context restricted to `who.scope`. */
  async function inContext(
    o: Org,
    who: { userId: string; role: 'admin' | 'member'; scope: string },
    work: (call: <O>(name: string, input: unknown) => Promise<O>, trx: Transaction<unknown>) => Promise<void>,
  ): Promise<void> {
    await createDb(adminPool)
      .transaction()
      .execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${who.userId}::uuid,
          'role', ${who.role}::text, 'le_scope', jsonb_build_array(${who.scope}::text), 'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
        const ctx = {
          trx,
          orgId: o.orgId,
          actor: session(who.userId),
          role: who.role,
          query: async () => ({ status: 'not_installed' as const, module: 'finance' }),
          run: async () => {
            throw new Error('unexpected ctx.run inside restricted le_scope test');
          },
          reviserOf: () => null,
          agent: null,
          memberVy: null,
          installed: () => true,
          command: () => null,
          audit: () => undefined,
          emit: async () => randomUUID(),
          activity: async () => undefined,
          permissionEntity: () => undefined,
          now: new Date(),
        };
        const call = async <O>(name: string, input: unknown): Promise<O> => {
          const def = [...COMMANDS, ...QUERIES].find((d) => d.name === name);
          if (!def) throw new Error(`no endpoint ${name}`);
          return (await def.handler(ctx as never, input as never)) as O;
        };
        await work(call, trx as unknown as Transaction<unknown>);
      });
  }

  function modelAnswering(
    output: { summary: string; highlights?: string[]; nextActions?: string[] },
    seen: string[] = [],
    during: () => Promise<unknown> = async () => undefined,
  ): NonNullable<HrAttendanceWorkbenchAi['reader']> {
    return {
      hrAttendanceWorkbenchBrief: async (input, options) =>
        askAttendanceWorkbenchBrief(input, {
          ...options,
          generate: async ({ system, prompt }) =>
            metered('hr.attendance_workbench_brief', async () => {
              seen.push(system, prompt);
              await during();
              return {
                output: { highlights: [], nextActions: [], ...output },
                usage: { inputTokens: 80, outputTokens: 40 },
              };
            }),
        }),
    };
  }

  it('enforces RBAC, L1 manager & active delegate scoping, branch manager batch denial, self-approval blocking, and immediate revocation across every Stage 45 endpoint', async () => {
    const t = await setupWorkbenchOrg('rbac');
    const map = stage45Inputs(t.month, t.mainEntity, t.corr.a1);

    // Exhaustive Stage 45 endpoint pin: any newly added workbench endpoint must be listed here.
    const stage45 = [...COMMANDS, ...QUERIES].filter((d) =>
      d.name.startsWith('hr.attendance.exception_workbench.'),
    );
    expect(stage45.map((d) => d.name).sort()).toEqual(Object.keys(map).sort());
    for (const name of ['hr.attendance.exception_workbench.read', 'hr.attendance.exception_workbench.brief_read']) {
      expect(stage45.find((d) => d.name === name)?.sensitive, name).toBe(true);
    }
    expect(COMMANDS.find((d) => d.name === 'hr.attendance.exception_workbench.batch_approve_clean')).toMatchObject({
      risk: 'R2',
      sideEffect: 'internal',
    });
    expect(
      COMMANDS.find((d) => d.name === 'hr.attendance.exception_workbench.batch_approve_clean')?.writes,
    ).toBeUndefined();
    expect(COMMANDS.find((d) => d.name === 'hr.attendance.exception_workbench.brief_audit')).toMatchObject({
      risk: 'R0',
      writes: [],
    });

    // 1. Viewer, plain staff (a1), and unlinked member are refused 403 on every Stage 45 endpoint and get [] on watches.
    for (const denied of [t.viewer, t.a1, t.unlinked]) {
      for (const [name, input] of Object.entries(map)) {
        await expect(t.call(denied, name, input), `${name}`).rejects.toMatchObject({ status: 403 });
      }
      expect(await t.watches(denied)).toEqual([]);
      expect(await t.watches(denied, `${t.month}-20T09:00:00Z`)).toEqual([]);
    }

    // 2. Branch manager sees branch-location missing_checkout + kiosk_offline_pending, zero Dept B data,
    //    cannot lock timesheet, and is denied 403 on batch_approve_clean.
    const branchRead = await t.workbench(t.branchMgr, { month: t.month, legalEntityId: t.mainEntity });
    expect(branchRead.viewerCapability).toBe('branch_manager');
    expect(branchRead.counts).toMatchObject({
      missing_checkout: 1,
      geofence_kiosk_anomaly: 1,
      attendance_correction: 0,
      pending_overtime: 0,
      timesheet_dispute: 0,
    });
    expect(branchRead.items.map((i) => i.sourceId).sort()).toEqual([t.missingLogA1, t.kioskPunchA1].sort());
    expect(branchRead.prePayrollReadiness.canLockTimesheet).toBe(false);
    expectWithout(branchRead, [NAME.b1, DEPT_B, REASON.corrB1, REASON.otB1, ...NEVER_SHOWN]);
    await expect(
      t.exec(t.branchMgr, 'hr.attendance.exception_workbench.batch_approve_clean', {
        month: t.month,
        legalEntityId: t.mainEntity,
        correctionIds: [t.corr.a1],
      }),
    ).rejects.toMatchObject({ status: 403 });

    // 3. L1 manager (mgrA) & active delegate (delegate): Dept A only, 403 on Dept B, empty on LE2,
    //    self items marked isSelf: true / canAct: false / batchEligible: false, and skipped with self_approval.
    for (const [userId, expectedCap, selfCorrId, selfOtId] of [
      [t.mgrA, 'l1_manager', t.corr.mgrA, t.ot.mgrA],
      [t.delegate, 'operational_delegate', t.corr.delegate, t.ot.delegate],
    ] as const) {
      const read = await t.workbench(userId, { month: t.month, legalEntityId: t.mainEntity });
      expect(read.viewerCapability).toBe(expectedCap);
      expect(read.prePayrollReadiness.canLockTimesheet).toBe(false);
      expect(read.items.some((i) => i.sourceId === t.corr.a1)).toBe(true);
      expect(read.items.some((i) => i.sourceId === t.ot.a2)).toBe(true);
      expect(read.items.some((i) => i.sourceId === t.confA1.id)).toBe(true);
      expect(read.items.some((i) => i.sourceId === t.corr.b1 || i.sourceId === t.ot.b1Breach)).toBe(false);
      expectWithout(read, [NAME.b1, DEPT_B, REASON.corrB1, REASON.otB1, ...NEVER_SHOWN]);

      expect(read.items.find((i) => i.sourceId === selfCorrId)).toMatchObject({
        isSelf: true,
        canAct: false,
        batchEligible: false,
      });
      expect(read.items.find((i) => i.sourceId === selfOtId)).toMatchObject({
        isSelf: true,
        canAct: false,
        batchEligible: false,
      });

      await expect(
        t.workbench(userId, { month: t.month, legalEntityId: t.branchEntity, departmentId: t.deptB }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      const le2Read = await t.workbench(userId, { month: t.month, legalEntityId: t.branchEntity });
      expect(le2Read.items).toEqual([]);
      expectWithout(le2Read, [NAME.b1, DEPT_B, ...NEVER_SHOWN]);

      // Self-approval & cross-department attempts are deterministically skipped.
      const selfAndCross = await t.exec<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>(
        userId,
        'hr.attendance.exception_workbench.batch_approve_clean',
        {
          month: t.month,
          legalEntityId: t.mainEntity,
          correctionIds: [selfCorrId, t.corr.b1],
          overtimeIds: [selfOtId, t.ot.b1Breach],
        },
      );
      expect(selfAndCross.approvedCorrectionIds).toEqual([]);
      expect(selfAndCross.approvedOvertimeIds).toEqual([]);
      expect(selfAndCross.skipped).toEqual([
        { kind: 'attendance_correction', id: selfCorrId, reason: 'self_approval' },
        { kind: 'attendance_correction', id: t.corr.b1, reason: 'not_found' },
        { kind: 'pending_overtime', id: selfOtId, reason: 'self_approval' },
        { kind: 'pending_overtime', id: t.ot.b1Breach, reason: 'not_found' },
      ]);
    }

    // 4. HR admin self-approval is deterministically skipped too.
    const adminRead = await t.workbench(t.admin, { month: t.month, legalEntityId: t.mainEntity });
    expect(adminRead.viewerCapability).toBe('admin');
    expect(adminRead.items.find((i) => i.sourceId === t.corr.admin)).toMatchObject({
      isSelf: true,
      canAct: false,
      batchEligible: false,
    });
    expect(adminRead.items.find((i) => i.sourceId === t.ot.admin)).toMatchObject({
      isSelf: true,
      canAct: false,
      batchEligible: false,
    });
    const adminSelfBatch = await t.exec<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>(
      t.admin,
      'hr.attendance.exception_workbench.batch_approve_clean',
      {
        month: t.month,
        legalEntityId: t.mainEntity,
        correctionIds: [t.corr.admin],
        overtimeIds: [t.ot.admin],
      },
    );
    expect(adminSelfBatch.approvedCorrectionIds).toEqual([]);
    expect(adminSelfBatch.approvedOvertimeIds).toEqual([]);
    expect(adminSelfBatch.skipped).toEqual([
      { kind: 'attendance_correction', id: t.corr.admin, reason: 'self_approval' },
      { kind: 'pending_overtime', id: t.ot.admin, reason: 'self_approval' },
    ]);

    // 5. Active delegate approves a direct report's clean correction (proving the skips above are scope/self gates),
    //    leaving canonical Runtime.execute() audit events; L1 manager approves clean OT to pending_final.
    const delegateApprove = await t.exec<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>(
      t.delegate,
      'hr.attendance.exception_workbench.batch_approve_clean',
      { month: t.month, legalEntityId: t.mainEntity, correctionIds: [t.corr.a1] },
    );
    expect(delegateApprove.approvedCorrectionIds).toEqual([t.corr.a1]);
    expect(delegateApprove.skipped).toEqual([]);

    const mgrApprove = await t.exec<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>(
      t.mgrA,
      'hr.attendance.exception_workbench.batch_approve_clean',
      { month: t.month, legalEntityId: t.mainEntity, overtimeIds: [t.ot.a2] },
    );
    expect(mgrApprove.approvedOvertimeIds).toEqual([t.ot.a2]);
    expect(mgrApprove.skipped).toEqual([]);

    const { rows: dbStates } = await adminPool.query<{ id: string; status: string }>(
      `SELECT id, status FROM ludy_hr.overtime_request WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [t.orgId, [t.ot.a2, t.ot.mgrA, t.ot.delegate, t.ot.admin, t.ot.b1Breach]],
    );
    const stateMap = new Map(dbStates.map((r) => [r.id, r.status]));
    expect(stateMap.get(t.ot.a2)).toBe('pending_final');
    expect(stateMap.get(t.ot.mgrA)).toBe('pending_final');
    expect(stateMap.get(t.ot.delegate)).toBe('pending_l1');
    expect(stateMap.get(t.ot.admin)).toBe('pending_final');
    expect(stateMap.get(t.ot.b1Breach)).toBe('pending_l1');

    const { rows: auditCmds } = await adminPool.query<{ command: string; detail: unknown }>(
      `SELECT command, detail FROM ludy_kernel.audit_event
        WHERE org_id = $1
          AND command IN (
            'hr.attendance.corrections.approve_l1',
            'hr.overtime.approve_l1',
            'hr.attendance.exception_workbench.batch_approve_clean'
          )`,
      [t.orgId],
    );
    const seenCmds = new Set(auditCmds.map((r) => r.command));
    expect(seenCmds.has('hr.attendance.corrections.approve_l1')).toBe(true);
    expect(seenCmds.has('hr.overtime.approve_l1')).toBe(true);
    expect(seenCmds.has('hr.attendance.exception_workbench.batch_approve_clean')).toBe(true);
    expectWithout(auditCmds, ALL_CONTENT);

    // 6. Revoking delegation removes delegate access across ALL 5 Stage 45 endpoints and Vy watches immediately.
    await t.exec(t.owner, 'hr.approvals.delegation.revoke', { delegationId: t.delegationId });
    for (const [name, input] of Object.entries(map)) {
      await expect(t.call(t.delegate, name, input), `post-revoke ${name}`).rejects.toMatchObject({
        status: 403,
      });
    }
    expect(await t.watches(t.delegate)).toEqual([]);
    expect(await t.watches(t.delegate, `${t.month}-20T09:00:00Z`)).toEqual([]);
  }, 180_000);

  it('isolates organizations (org_id) and narrow legal entity scopes (le_scope) across all 5 buckets, batch_approve_clean, AI endpoints, and Vy watches', async () => {
    const t = await setupWorkbenchOrg('tenancy');
    const other = await setupOrg('tenancy-other');
    const otherIds = [
      t.orgId,
      t.mainEntity,
      t.branchEntity,
      t.deptA,
      t.deptB,
      t.branchLocId,
      ...Object.values(t.employee),
      t.missingLogA1,
      t.missingLogB1,
      t.geoLogA2,
      t.geoLogB1,
      t.kioskPunchA1,
      ...Object.values(t.corr),
      ...Object.values(t.ot),
    ];

    // 1. Cross-org isolation: `other` sees zero items, cannot target `t`'s IDs, and cannot approve `t`'s rows.
    const otherRead = await other.workbench(other.owner, { month: t.month });
    expect(otherRead.items).toEqual([]);
    expect(otherRead.counts.total).toBe(0);
    expectWithout(otherRead, [...ALL_CONTENT, ...otherIds]);

    await expectRefused(other.workbench(other.owner, { month: t.month, legalEntityId: t.mainEntity }), [422]);
    await expectRefused(other.workbench(other.owner, { month: t.month, departmentId: t.deptA }), [404]);
    await expectRefused(
      other.query(other.owner, 'hr.attendance.exception_workbench.ai_status', {
        month: t.month,
        legalEntityId: t.mainEntity,
      }),
      [422],
    );
    await expectRefused(
      other.query(other.owner, 'hr.attendance.exception_workbench.ai_status', {
        month: t.month,
        requiredDepartmentIds: [t.deptA],
      }),
      [403],
    );
    await expectRefused(
      other.query(other.owner, 'hr.attendance.exception_workbench.brief_read', {
        month: t.month,
        legalEntityId: t.mainEntity,
        lang: 'vi',
      }),
      [422],
    );
    await expectRefused(
      other.brief(other.owner, { month: t.month, legalEntityId: t.mainEntity, lang: 'vi' }),
      [422],
    );
    await expectRefused(other.workbench(t.owner, { month: t.month }), [403]);

    const otherBatch = await other.exec<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>(
      other.owner,
      'hr.attendance.exception_workbench.batch_approve_clean',
      {
        month: t.month,
        legalEntityId: other.mainEntity,
        correctionIds: [t.corr.a1, t.corr.b1],
        overtimeIds: [t.ot.a2, t.ot.b1Breach],
      },
    );
    expect(otherBatch.approvedCorrectionIds).toEqual([]);
    expect(otherBatch.approvedOvertimeIds).toEqual([]);
    expect(otherBatch.skipped).toEqual([
      { kind: 'attendance_correction', id: t.corr.a1, reason: 'not_found' },
      { kind: 'attendance_correction', id: t.corr.b1, reason: 'not_found' },
      { kind: 'pending_overtime', id: t.ot.a2, reason: 'not_found' },
      { kind: 'pending_overtime', id: t.ot.b1Breach, reason: 'not_found' },
    ]);
    expect(await other.watches(other.owner)).toEqual([]);
    expect(await other.watches(other.owner, `${t.month}-20T09:00:00Z`)).toEqual([]);

    // 2. Narrow `le_scope`: admin restricted to `branchEntity` (LE2) reaches zero LE1 rows in every endpoint & watch.
    const le1Secrets = [
      NAME.admin,
      NAME.mgrA,
      NAME.delegate,
      NAME.a1,
      NAME.a2,
      DEPT_A,
      BRANCH_LOC,
      REASON.corrA1,
      REASON.otA2,
      REASON.disputeA1,
      t.mainEntity,
      t.deptA,
      t.branchLocId,
      t.missingLogA1,
      t.geoLogA2,
      t.kioskPunchA1,
      t.corr.a1,
      t.ot.a2,
    ];
    const fullWatches = await t.watches(t.admin, `${t.month}-20T09:00:00Z`);
    const fullExcCount = fullWatches.find((w) => w.id === 'hr-attendance-exceptions-pending')?.count;
    const fullFreezeCount = fullWatches.find((w) => w.id === 'hr-attendance-pre-payroll-unfrozen')?.count;
    expect(typeof fullExcCount).toBe('number');
    expect(typeof fullFreezeCount).toBe('number');
    const expectedFullExc = fullExcCount as number;
    const expectedFullFreeze = fullFreezeCount as number;
    expect(expectedFullExc).toBeGreaterThan(5);
    expect(expectedFullFreeze).toBeGreaterThan(6);

    await inContext(t, { userId: t.admin, role: 'admin', scope: t.branchEntity }, async (call) => {
      // Explicit LE1 requests rejected 403 across all 5 Stage 45 endpoints.
      const le1Map = stage45Inputs(t.month, t.mainEntity, t.corr.a1);
      for (const [name, input] of Object.entries(le1Map)) {
        await expect(call(name, input), `le_scope LE1 ${name}`).rejects.toMatchObject({
          code: 'FORBIDDEN',
          status: 403,
        });
      }

      // Omitting legalEntityId auto-resolves to LE2 and returns all 5 LE2 buckets with zero LE1 leakage.
      const le2Read = await call<HrAttendanceExceptionWorkbenchReadResult>(
        'hr.attendance.exception_workbench.read',
        { month: t.month },
      );
      expect(le2Read.legalEntityId).toBe(t.branchEntity);
      expect(le2Read.counts).toMatchObject({
        missing_checkout: 1,
        geofence_kiosk_anomaly: 1,
        attendance_correction: 1,
        pending_overtime: 1,
        timesheet_dispute: 1,
        total: 5,
      });
      expect(le2Read.items.map((i) => i.sourceId).sort()).toEqual(
        [t.missingLogB1, t.geoLogB1, t.corr.b1, t.ot.b1Breach, t.confB1.id].sort(),
      );
      expectWithout(le2Read, [...le1Secrets, ...NEVER_SHOWN]);

      // batch_approve_clean scoped to LE2 passing LE1 IDs skips them cleanly without invoking ctx.run.
      const le2Batch = await call<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>(
        'hr.attendance.exception_workbench.batch_approve_clean',
        {
          month: t.month,
          legalEntityId: t.branchEntity,
          correctionIds: [t.corr.a1],
          overtimeIds: [t.ot.a2],
        },
      );
      expect(le2Batch.approvedCorrectionIds).toEqual([]);
      expect(le2Batch.approvedOvertimeIds).toEqual([]);
      expect(le2Batch.skipped).toEqual([
        { kind: 'attendance_correction', id: t.corr.a1, reason: 'not_found' },
        { kind: 'pending_overtime', id: t.ot.a2, reason: 'not_found' },
      ]);

      // brief_read and ai_status under LE2 see only LE2 counts and reject requiredLegalEntityIds: [LE1].
      const le2BriefRead = await call<HrAttendanceWorkbenchBriefSourceData>(
        'hr.attendance.exception_workbench.brief_read',
        { month: t.month, lang: 'vi' },
      );
      expect(le2BriefRead.legalEntityId).toBe(t.branchEntity);
      expect(le2BriefRead.scopeLegalEntityIds).toEqual([t.branchEntity]);
      expect(le2BriefRead.source.totalCounts).toMatchObject({
        missingCheckout: 1,
        geofenceKioskAnomaly: 1,
        attendanceCorrection: 1,
        pendingOvertime: 1,
        timesheetDispute: 1,
      });
      expectWithout(le2BriefRead.source, [...ALL_CONTENT, ...otherIds]);

      await expect(
        call('hr.attendance.exception_workbench.ai_status', {
          month: t.month,
          legalEntityId: t.branchEntity,
          requiredLegalEntityIds: [t.mainEntity],
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      // Both Vy watches under LE2 reflect strictly LE2 counts (< full org counts).
      const le2Watches = (
        await call<TodayItem[]>('hr.today', { now: `${t.month}-20T09:00:00Z` })
      ).filter((i) => (WATCH_IDS as readonly string[]).includes(i.id));
      expect(le2Watches.map((w) => w.id).sort()).toEqual([...WATCH_IDS].sort());
      const le2Exc = le2Watches.find((w) => w.id === 'hr-attendance-exceptions-pending')!;
      const le2Freeze = le2Watches.find((w) => w.id === 'hr-attendance-pre-payroll-unfrozen')!;
      expect(le2Exc.count).toBe(5);
      expect(le2Exc.count).toBeLessThan(expectedFullExc);
      expect(le2Freeze.count).toBeLessThan(expectedFullFreeze);
      expectWithout(le2Watches, [...ALL_CONTENT, ...otherIds]);
    });
  }, 180_000);

  it('never queries salary/bank/vault tables on workbench reads or brief, and never unseals SubjectVault on workbench reads, brief, or Vy watches', async () => {
    const t = await setupWorkbenchOrg('vault');
    const openSpy = vi.spyOn(subjectVault, 'open');
    const unwrapSpy = vi.spyOn(subjectVault, 'unwrap');

    // Intercept pool checkouts to record every SQL query issued by Stage 45 workbench endpoints,
    // restoring each pooled client cleanly on release.
    const statements: string[] = [];
    const origConnect = appPool.connect.bind(appPool) as () => Promise<pg.PoolClient>;
    vi.spyOn(appPool, 'connect').mockImplementation((async () => {
      const client = await origConnect();
      const target = client as unknown as {
        query: (...args: unknown[]) => unknown;
        release: (...args: unknown[]) => void;
      };
      const origQuery = target.query;
      const origRelease = target.release;
      target.query = (...args) => {
        const [q] = args;
        statements.push(typeof q === 'string' ? q : ((q as { text?: string } | undefined)?.text ?? ''));
        return origQuery.apply(client, args);
      };
      target.release = (...args) => {
        target.query = origQuery;
        target.release = origRelease;
        return origRelease.apply(client, args);
      };
      return client;
    }) as never);

    const full = await t.workbench(t.admin, { month: t.month, legalEntityId: t.mainEntity });
    expect(full.counts.total).toBeGreaterThanOrEqual(7);
    const mgrRead = await t.workbench(t.mgrA, { month: t.month, legalEntityId: t.mainEntity });
    const delegateRead = await t.workbench(t.delegate, { month: t.month, legalEntityId: t.mainEntity });
    const branchRead = await t.workbench(t.branchMgr, { month: t.month, legalEntityId: t.mainEntity });
    expect(mgrRead.counts.total).toBeGreaterThan(0);
    expect(delegateRead.counts.total).toBeGreaterThan(0);
    expect(branchRead.counts.total).toBeGreaterThan(0);
    const status = await t.query<HrAttendanceExceptionWorkbenchAiStatusResult>(
      t.admin,
      'hr.attendance.exception_workbench.ai_status',
      { month: t.month, legalEntityId: t.mainEntity },
    );
    expect(status).toEqual({ aiStopped: false, aiBudgetSpent: false });
    const briefRead = await t.query<HrAttendanceWorkbenchBriefSourceData>(
      t.admin,
      'hr.attendance.exception_workbench.brief_read',
      { month: t.month, legalEntityId: t.mainEntity, lang: 'vi' },
    );
    const mgrBriefRead = await t.query<HrAttendanceWorkbenchBriefSourceData>(
      t.mgrA,
      'hr.attendance.exception_workbench.brief_read',
      { month: t.month, legalEntityId: t.mainEntity, lang: 'vi' },
    );
    const delegateBriefRead = await t.query<HrAttendanceWorkbenchBriefSourceData>(
      t.delegate,
      'hr.attendance.exception_workbench.brief_read',
      { month: t.month, legalEntityId: t.mainEntity, lang: 'vi' },
    );
    const branchBriefRead = await t.query<HrAttendanceWorkbenchBriefSourceData>(
      t.branchMgr,
      'hr.attendance.exception_workbench.brief_read',
      { month: t.month, legalEntityId: t.mainEntity, lang: 'vi' },
    );
    const briefRes = await t.brief(t.admin, {
      month: t.month,
      legalEntityId: t.mainEntity,
      lang: 'vi',
      withAi: false,
    });

    // Workbench SQL across admin, L1 manager, delegate, and branch manager must capture real queries
    // and never touch salary/wage/bank/vault tables.
    const workbenchSql = statements.join('\n');
    expect(workbenchSql).toContain('attendance_log');
    expect(workbenchSql).not.toContain('payroll_employment');
    expect(workbenchSql).not.toContain('payroll_line');
    expect(workbenchSql).not.toContain('subject_key');

    // Also run Vy watches across admin + L1 manager + delegate while SubjectVault spy is active.
    const adminWatches = await t.watches(t.admin, `${t.month}-20T09:00:00Z`);
    const mgrWatches = await t.watches(t.mgrA, `${t.month}-20T09:00:00Z`);
    const delWatches = await t.watches(t.delegate, `${t.month}-20T09:00:00Z`);

    expect(openSpy).not.toHaveBeenCalled();
    expect(unwrapSpy).not.toHaveBeenCalled();

    expectWithout([full, mgrRead, delegateRead, branchRead], NEVER_SHOWN);
    expectWithout(
      [
        briefRead.source,
        mgrBriefRead.source,
        delegateBriefRead.source,
        branchBriefRead.source,
        briefRes,
        adminWatches,
        mgrWatches,
        delWatches,
      ],
      ALL_CONTENT,
    );
  }, 180_000);

  it('enforces VN Labor Code Art. 107 (12h/40h/200h/300h) on VN orgs and strictly suppresses Art. 107 & +07:00 on Global orgs', async () => {
    const curYear = Number(vietnamToday(new Date()).slice(0, 4));
    // Historical mid-year month (always in the past in every timezone, with Jan..May in the same year for annual cap tests).
    const testYear = String(curYear - 1);
    const testMonth = `${testYear}-06`;

    const vn = await setupOrg('art107-vn');
    const us = await setupOrg('art107-us', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const xx = await setupOrg('art107-xx', {
      countryCode: 'XX',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    // Deterministic timezone resolution invariant: Global pack NEVER resolves to Asia/Ho_Chi_Minh or +07:00.
    expect(resolveOrgTimezone({ localizationPack: 'vn', countryCode: 'VN' })).toBe('Asia/Ho_Chi_Minh');
    expect(resolveOrgTimezone({ localizationPack: 'global', countryCode: 'US' })).toBe('America/New_York');
    expect(resolveOrgTimezone({ localizationPack: 'global', countryCode: 'VN' })).toBe('UTC');
    expect(resolveOrgTimezone({ localizationPack: 'global', countryCode: 'XX' })).toBe('UTC');

    const seedCapScenarios = async (o: Org) => {
      const empDaily = await o.addEmployee(`Daily ${o.orgId.slice(0, 4)}`, o.a1, { baseWage: '10000' });
      const empMonthly = await o.addEmployee(`Monthly ${o.orgId.slice(0, 4)}`, o.a2, { baseWage: '10000' });
      const empAnnual = await o.addEmployee(`Annual ${o.orgId.slice(0, 4)}`, o.b1, { baseWage: '10000' });

      // A. Daily 12h combined cap: 8h shift (08:00-17:00 with 60m break) + 5h OT = 13h > 12h/day.
      const shiftTplId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO ludy_hr.shift_template (
             org_id, legal_entity_id, code, name, start_minute, end_minute, break_minutes, crosses_midnight
           ) VALUES ($1, $2, 'DAY8', 'Day Shift 8h', 480, 1020, 60, false) RETURNING id`,
          [o.orgId, o.mainEntity],
        )
      ).rows[0]!.id;
      await adminPool.query(
        `INSERT INTO ludy_hr.shift_assignment (
           org_id, legal_entity_id, employee_id, shift_template_id, work_date
         ) VALUES ($1, $2, $3, $4, $5)`,
        [o.orgId, o.mainEntity, empDaily, shiftTplId, `${testMonth}-03`],
      );
      const dailyOt = (
        await o.exec<HrSelfOvertimeSubmitResult>(o.a1, 'hr.self.overtime.submit', {
          workDate: `${testMonth}-03`,
          hours: '5',
          dayType: 'weekday',
          isNight: false,
          reason: 'Daily 13h combined test',
        })
      ).requestId;

      // B. Monthly 40h cumulative cap: 32h approved + 6h clean (38h <= 40h) + 5h breach (43h > 40h).
      await adminPool.query(
        `INSERT INTO ludy_hr.overtime_request (
           org_id, legal_entity_id, employee_id, month, work_date, hours,
           day_type, is_night, status, reason
         ) VALUES ($1, $2, $3, $4, $5, '16.00', 'weekend', false, 'approved', 'M1'),
                  ($1, $2, $3, $4, $6, '16.00', 'weekend', false, 'approved', 'M2')`,
        [o.orgId, o.mainEntity, empMonthly, testMonth, `${testMonth}-01`, `${testMonth}-02`],
      );
      const monthlyCleanOt = (
        await o.exec<HrSelfOvertimeSubmitResult>(o.a2, 'hr.self.overtime.submit', {
          workDate: `${testMonth}-07`,
          hours: '6',
          dayType: 'weekend',
          isNight: false,
          reason: 'Monthly clean 38h',
        })
      ).requestId;
      const monthlyBreachOt = (
        await o.exec<HrSelfOvertimeSubmitResult>(o.a2, 'hr.self.overtime.submit', {
          workDate: `${testMonth}-08`,
          hours: '5',
          dayType: 'weekend',
          isNight: false,
          reason: 'Monthly breach 43h',
        })
      ).requestId;

      // C. Annual 200h cap independent of monthly 40h: 196h approved across Jan..May (<=40h/mo) + 6h in June = 202h.
      const priorYearSeed = [
        [`${testYear}-01`, `${testYear}-01-10`, '20.00'],
        [`${testYear}-01`, `${testYear}-01-11`, '20.00'],
        [`${testYear}-02`, `${testYear}-02-10`, '20.00'],
        [`${testYear}-02`, `${testYear}-02-11`, '20.00'],
        [`${testYear}-03`, `${testYear}-03-10`, '20.00'],
        [`${testYear}-03`, `${testYear}-03-11`, '20.00'],
        [`${testYear}-04`, `${testYear}-04-10`, '20.00'],
        [`${testYear}-04`, `${testYear}-04-11`, '20.00'],
        [`${testYear}-05`, `${testYear}-05-10`, '20.00'],
        [`${testYear}-05`, `${testYear}-05-11`, '16.00'],
      ] as const;
      for (const [m, wd, h] of priorYearSeed) {
        await adminPool.query(
          `INSERT INTO ludy_hr.overtime_request (
             org_id, legal_entity_id, employee_id, month, work_date, hours,
             day_type, is_night, status, reason
           ) VALUES ($1, $2, $3, $4, $5, $6, 'weekend', false, 'approved', 'Prior YTD')`,
          [o.orgId, o.mainEntity, empAnnual, m, wd, h],
        );
      }
      const annualOt = (
        await o.exec<HrSelfOvertimeSubmitResult>(o.b1, 'hr.self.overtime.submit', {
          workDate: `${testMonth}-14`,
          hours: '6',
          dayType: 'weekend',
          isNight: false,
          reason: 'Annual 202h test',
        })
      ).requestId;

      return { empDaily, empMonthly, empAnnual, dailyOt, monthlyCleanOt, monthlyBreachOt, annualOt };
    };

    // 1. VN org: 12h daily, 40h monthly cumulative, 200h annual, and 300h annual caps all enforced.
    const vnSeed = await seedCapScenarios(vn);
    const vnRead200 = await vn.workbench(vn.admin, { month: testMonth, legalEntityId: vn.mainEntity });
    expect(vnRead200.localizationPack).toBe('vn');
    expect(vnRead200.isGlobalPack).toBe(false);
    expect(vnRead200.orgTimezone).toBe('Asia/Ho_Chi_Minh');

    const vnDaily = vnRead200.items.find((i) => i.sourceId === vnSeed.dailyOt)!;
    expect(vnDaily).toMatchObject({ capRisk: true, batchEligible: false });
    expect(vnDaily.capRiskDetail).toMatchObject({ exceedsDailyCombined12h: true });

    const vnAnnual200 = vnRead200.items.find((i) => i.sourceId === vnSeed.annualOt)!;
    expect(vnAnnual200).toMatchObject({ capRisk: true, batchEligible: false });
    expect(vnAnnual200.capRiskDetail).toMatchObject({
      exceedsAnnualCap: true,
      exceedsMonthly40h: false,
      annualCapHours: 200,
    });

    const vnBrief = await vn.brief(vn.admin, {
      month: testMonth,
      legalEntityId: vn.mainEntity,
      lang: 'vi',
      withAi: false,
    });
    const vnOtCheck = vnBrief.checks.find((c) => c.code === 'attendance_ot_pending_or_cap_risk')!;
    expect(vnOtCheck).toMatchObject({ severity: 'block', llmCost: 0 });
    expect(vnOtCheck.summaryVi).toMatch(GLOBAL_VN_OT_CAP_RE);

    // Batch approve on VN: approves monthlyCleanOt (38h <= 40h), skips dailyOt (13h > 12h),
    // monthlyBreachOt (43h > 40h cumulative), and annualOt (202h > 200h) with ot_cap_breach.
    const vnBatch200 = await vn.exec<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>(
      vn.owner,
      'hr.attendance.exception_workbench.batch_approve_clean',
      {
        month: testMonth,
        legalEntityId: vn.mainEntity,
        overtimeIds: [vnSeed.dailyOt, vnSeed.monthlyCleanOt, vnSeed.monthlyBreachOt, vnSeed.annualOt],
      },
    );
    expect(vnBatch200.approvedOvertimeIds).toEqual([vnSeed.monthlyCleanOt]);
    expect(vnBatch200.skipped).toEqual([
      { kind: 'pending_overtime', id: vnSeed.dailyOt, reason: 'ot_cap_breach' },
      { kind: 'pending_overtime', id: vnSeed.monthlyBreachOt, reason: 'ot_cap_breach' },
      { kind: 'pending_overtime', id: vnSeed.annualOt, reason: 'ot_cap_breach' },
    ]);

    // Raise VN annual cap to 300h: 202h becomes clean; adding 100h YTD (296h + 6h = 302h) breaches 300h cap.
    await vn.exec(vn.owner, 'hr.overtime.settings.set', { annualCapHours: 300 });
    const vnRead300Ok = await vn.workbench(vn.admin, { month: testMonth, legalEntityId: vn.mainEntity });
    expect(vnRead300Ok.items.find((i) => i.sourceId === vnSeed.annualOt)).toMatchObject({
      capRisk: false,
      batchEligible: true,
      capRiskDetail: expect.objectContaining({ annualCapHours: 300, exceedsAnnualCap: false }),
    });

    // Seed +100h across Jan..May (296h YTD) -> 296 + 6 = 302h > 300h.
    for (const [m, wd] of [
      [`${testYear}-01`, `${testYear}-01-18`],
      [`${testYear}-02`, `${testYear}-02-18`],
      [`${testYear}-03`, `${testYear}-03-18`],
      [`${testYear}-04`, `${testYear}-04-18`],
      [`${testYear}-05`, `${testYear}-05-18`],
    ] as const) {
      await adminPool.query(
        `INSERT INTO ludy_hr.overtime_request (
           org_id, legal_entity_id, employee_id, month, work_date, hours,
           day_type, is_night, status, reason
         ) VALUES ($1, $2, $3, $4, $5, '20.00', 'weekend', false, 'approved', 'Extra YTD 300h test')`,
        [vn.orgId, vn.mainEntity, vnSeed.empAnnual, m, wd],
      );
    }
    const vnRead300Breach = await vn.workbench(vn.admin, { month: testMonth, legalEntityId: vn.mainEntity });
    expect(vnRead300Breach.items.find((i) => i.sourceId === vnSeed.annualOt)).toMatchObject({
      capRisk: true,
      batchEligible: false,
      capRiskDetail: expect.objectContaining({ annualCapHours: 300, exceedsAnnualCap: true }),
    });
    const vnBatch300 = await vn.exec<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>(
      vn.owner,
      'hr.attendance.exception_workbench.batch_approve_clean',
      { month: testMonth, legalEntityId: vn.mainEntity, overtimeIds: [vnSeed.annualOt] },
    );
    expect(vnBatch300.approvedOvertimeIds).toEqual([]);
    expect(vnBatch300.skipped).toEqual([{ kind: 'pending_overtime', id: vnSeed.annualOt, reason: 'ot_cap_breach' }]);

    // 2. Global US & XX orgs: clean orgTimezone (never +07:00 or Asia/Ho_Chi_Minh), Art. 107 completely suppressed.
    const usSeed = await seedCapScenarios(us);
    const usRead = await us.workbench(us.admin, { month: testMonth, legalEntityId: us.mainEntity });
    expect(usRead.localizationPack).toBe('global');
    expect(usRead.isGlobalPack).toBe(true);
    expect(usRead.orgTimezone).toBe('America/New_York');
    expect(usRead.orgTimezone).not.toBe('Asia/Ho_Chi_Minh');
    expect(usRead.orgTimezone).not.toContain('+07:00');
    for (const id of [usSeed.dailyOt, usSeed.monthlyCleanOt, usSeed.monthlyBreachOt, usSeed.annualOt]) {
      expect(usRead.items.find((i) => i.sourceId === id)).toMatchObject({
        capRisk: false,
        capNearRisk: false,
        capRiskDetail: null,
        batchEligible: true,
      });
    }

    const xxRead = await xx.workbench(xx.admin, { month: testMonth, legalEntityId: xx.mainEntity });
    expect(xxRead.isGlobalPack).toBe(true);
    expect(xxRead.orgTimezone).toBe('UTC');

    // Global Ly briefs (VI & EN, AI off) suppress Art. 107 completely; AI output mentioning Art. 107 is refused.
    for (const lang of ['vi', 'en'] as const) {
      const gBrief = await us.brief(us.admin, {
        month: testMonth,
        legalEntityId: us.mainEntity,
        lang,
        withAi: false,
      });
      expect(gBrief.isGlobalPack).toBe(true);
      expect(gBrief.orgTimezone).toBe('America/New_York');
      expect(gBrief.checks.find((c) => c.code === 'attendance_ot_pending_or_cap_risk')).toMatchObject({
        severity: 'warn',
        count: 4,
        llmCost: 0,
      });
      expect(JSON.stringify(gBrief)).not.toMatch(GLOBAL_VN_OT_CAP_RE);
    }

    for (const vnLeakLine of [
      `E1 exceeds VN Labor Code Art. 107 40h/month cap in ${testMonth}.`,
      `E1 vượt trần Điều 107 BLLĐ 200h/300h trong kỳ ${testMonth}.`,
      `Check BHXH impact for E1 in ${testMonth}.`,
    ]) {
      const refused = await us.brief(
        us.admin,
        { month: testMonth, legalEntityId: us.mainEntity, lang: 'en', withAi: true },
        modelAnswering({ summary: vnLeakLine }),
      );
      expect(refused, vnLeakLine).toMatchObject({ aiMode: 'refused', llmCost: 0 });
      expect(JSON.stringify(refused)).not.toMatch(GLOBAL_VN_OT_CAP_RE);
    }

    // Global batch_approve_clean approves ALL >12h / >40h / >200h OT requests cleanly with zero Art. 107 skip.
    const usBatch = await us.exec<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>(
      us.owner,
      'hr.attendance.exception_workbench.batch_approve_clean',
      {
        month: testMonth,
        legalEntityId: us.mainEntity,
        overtimeIds: [usSeed.dailyOt, usSeed.monthlyCleanOt, usSeed.monthlyBreachOt, usSeed.annualOt],
      },
    );
    expect(usBatch.approvedOvertimeIds).toEqual([
      usSeed.dailyOt,
      usSeed.monthlyCleanOt,
      usSeed.monthlyBreachOt,
      usSeed.annualOt,
    ]);
    expect(usBatch.skipped).toEqual([]);
  }, 180_000);

  it('runs Ly 4 deterministic checks at llmCost 0, blocks PII/chatbot/all-clear leaks, keeps LLM outside DB tx, enforces mid-call revocation, and keeps Vy watches content-free', async () => {
    const t = await setupWorkbenchOrg('ai');
    const ids = [
      t.orgId,
      t.mainEntity,
      t.branchEntity,
      t.deptA,
      t.deptB,
      t.branchLocId,
      ...Object.values(t.employee),
      t.missingLogA1,
      t.geoLogA2,
      t.kioskPunchA1,
      ...Object.values(t.corr),
      ...Object.values(t.ot),
    ];

    const read = await t.query<HrAttendanceWorkbenchBriefSourceData>(
      t.admin,
      'hr.attendance.exception_workbench.brief_read',
      { month: t.month, legalEntityId: t.mainEntity, lang: 'vi' },
    );
    expect(read.source.missingCheckouts.length).toBeGreaterThan(0);
    expect(read.source.anomalies.length).toBeGreaterThan(0);
    expect(read.source.pendingOvertimes.length).toBeGreaterThan(0);
    expect(read.source.disputes.length).toBeGreaterThan(0);
    expectWithout(read.source, [...ALL_CONTENT, ...ids]);

    // 1. All 4 deterministic checks run identically at llmCost 0 across AI off, withAi:false, checksOnly, kill-switch, and over_budget.
    const seen: string[] = [];
    const safeSummary = `Kỳ ${t.month} tại D1 còn các điểm chặn chấm công và làm thêm giờ cần người quản lý xử lý trước khi khóa bảng công.`;
    const off = zHrAttendanceExceptionWorkbenchBriefResult.parse(
      await t.brief(t.admin, { month: t.month, legalEntityId: t.mainEntity, lang: 'vi' }),
    );
    const offEn = zHrAttendanceExceptionWorkbenchBriefResult.parse(
      await t.brief(t.admin, { month: t.month, legalEntityId: t.mainEntity, lang: 'en' }),
    );
    const checksOnly = zHrAttendanceExceptionWorkbenchBriefResult.parse(
      await t.brief(
        t.admin,
        { month: t.month, legalEntityId: t.mainEntity, lang: 'vi', checksOnly: true },
        modelAnswering({ summary: safeSummary }, seen),
      ),
    );
    const declined = zHrAttendanceExceptionWorkbenchBriefResult.parse(
      await t.brief(
        t.admin,
        { month: t.month, legalEntityId: t.mainEntity, lang: 'vi', withAi: false },
        modelAnswering({ summary: safeSummary }, seen),
      ),
    );
    const stopped = zHrAttendanceExceptionWorkbenchBriefResult.parse(
      await t.brief(
        t.admin,
        { month: t.month, legalEntityId: t.mainEntity, lang: 'vi', withAi: true },
        modelAnswering({ summary: safeSummary }, seen),
        () => ({ isAiStopped: async () => true }),
      ),
    );
    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const overBudget = zHrAttendanceExceptionWorkbenchBriefResult.parse(
      await t.brief(
        t.admin,
        { month: t.month, legalEntityId: t.mainEntity, lang: 'vi', withAi: true },
        modelAnswering({ summary: safeSummary }, seen),
        () => ({}),
        budgetMeter,
      ),
    );

    expect(seen).toEqual([]);
    expect(checksOnly.aiMode).toBe('not_requested');
    expect(overBudget.aiMode).toBe('over_budget');
    const nonEntityIds = ids.filter((id) => id !== t.mainEntity);
    for (const b of [off, offEn, checksOnly, declined, stopped, overBudget]) {
      expect(b).toMatchObject({ llmCost: 0, tainted: true, humanApprovalRequired: true });
      expect(b.checks.map((c) => [c.code, c.llmCost]).sort()).toEqual([
        ['attendance_kiosk_geofence_anomaly_pending', 0],
        ['attendance_missing_checkout_unclosed', 0],
        ['attendance_ot_pending_or_cap_risk', 0],
        ['attendance_timesheet_dispute_blocking_payroll', 0],
      ]);
      expect(b.checks).toEqual(off.checks);
      expectWithout(b, [...ALL_CONTENT, ...nonEntityIds]);
      expect(JSON.stringify(b)).not.toMatch(FORBIDDEN_CHATBOT_FRAMING_RE);
    }
    expect(off.checks.every((c) => c.severity !== 'info')).toBe(true);

    // 2. Metered AI ON runs strictly outside DB transactions with zero PII in prompt.
    const meterEvents: string[] = [];
    const liveMeter: AiMeter = {
      admit: async (call: AiCall) => {
        meterEvents.push(`admit:${call.feature}`);
      },
      record: async (call: AiCall) => {
        meterEvents.push(`record:${call.feature}`);
      },
    };
    let idleTxDuringLlm = -1;
    const on = zHrAttendanceExceptionWorkbenchBriefResult.parse(
      await t.brief(
        t.admin,
        { month: t.month, legalEntityId: t.mainEntity, lang: 'vi', withAi: true },
        modelAnswering({ summary: safeSummary }, seen, async () => {
          const { rows } = await adminPool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity
              WHERE datname = current_database()
                AND usename = $1
                AND state = 'idle in transaction'`,
            [appRoleName],
          );
          idleTxDuringLlm = Number(rows[0]?.n ?? -1);
        }),
        () => ({}),
        liveMeter,
      ),
    );
    expect(idleTxDuringLlm).toBe(0);
    expect(meterEvents).toEqual(['admit:hr.attendance_workbench_brief', 'record:hr.attendance_workbench_brief']);
    expect(on).toMatchObject({
      aiMode: 'used',
      summary: safeSummary,
      llmCost: 120,
      tainted: true,
      humanApprovalRequired: true,
    });
    expect(on.checks).toEqual(off.checks);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain('UNTRUSTED_ATTENDANCE_WORKBENCH_DATA');
    expectWithout(seen, [...ALL_CONTENT, ...ids]);

    // 3. Model output leaking PII/forbidden names, #1210 chatbot framing, auto-mutation, all-clear, or hallucinated alias is refused.
    for (const bad of [
      `${NAME.a1} thiếu giờ ra tại D1 kỳ ${t.month}.`,
      `${DEPT_A} có bất thường chấm công kỳ ${t.month}.`,
      `${BRANCH_LOC} có bất thường chấm công kỳ ${t.month}.`,
      `Hỏi Ly để biết thêm về D1 kỳ ${t.month}.`,
      `Ask Ly about D1 in ${t.month}.`,
      `Trợ lý Ly đã kiểm tra D1 kỳ ${t.month}.`,
      `Chatbot Ly tóm tắt D1 kỳ ${t.month}.`,
      `Đã tự động duyệt các đơn tại D1 kỳ ${t.month}.`,
      `I have approved E1 overtime for ${t.month}.`,
      `Everything is clear and safe to lock for ${t.month}.`,
      `Không có vấn đề gì, sẵn sàng khóa bảng công kỳ ${t.month}.`,
      `E99 thiếu giờ ra tại D1 kỳ ${t.month}.`,
    ]) {
      for (const out of [{ summary: bad }, { summary: safeSummary, highlights: [bad] }, { summary: safeSummary, nextActions: [bad] }]) {
        const refused = await t.brief(
          t.admin,
          { month: t.month, legalEntityId: t.mainEntity, lang: 'vi', withAi: true },
          modelAnswering(out),
        );
        expect(refused, bad).toMatchObject({ aiMode: 'refused', llmCost: 0, summary: off.summary });
        expect(JSON.stringify(refused)).not.toContain(bad);
      }
    }

    // 4. Prompt builder refuses any unknown key, raw PII, UUID, email, IBAN, or Global Art. 107 leak (AI on or off).
    const basePromptInput: HrAttendanceWorkbenchBriefInput = { language: 'vi', source: read.source };
    expect(buildAttendanceWorkbenchBriefPrompt(basePromptInput, read.forbiddenTerms).prompt).toContain(
      'UNTRUSTED_ATTENDANCE_WORKBENCH_DATA',
    );
    const firstOt = read.source.pendingOvertimes[0]!;
    const globalBaseSource = {
      ...read.source,
      localizationPack: 'global' as const,
      isGlobalPack: true,
      pendingOvertimes: read.source.pendingOvertimes.map((r) => ({
        ...r,
        capRisk: false,
        capNearRisk: false,
        exceedsDailyCombined12h: false,
        exceedsMonthly40h: false,
        exceedsAnnualCap: false,
        annualCapHours: null,
      })),
      totalCounts: { ...read.source.totalCounts, overtimeCapBreach: 0, overtimeCapNear: 0 },
    };
    const tamperCases: Array<Record<string, unknown>> = [
      { reason: REASON.corrA1 },
      { baseWage: WAGE },
      { asOfDate: `${read.source.asOfDate} ${NAME.a1}` },
      { localizationPack: 'global', isGlobalPack: false },
      { missingCheckouts: [{ ...read.source.missingCheckouts[0]!, employeeName: NAME.a1 }] },
      { missingCheckouts: [{ ...read.source.missingCheckouts[0]!, employeeAlias: NAME.a1 }] },
      { anomalies: [{ ...read.source.anomalies[0]!, departmentAlias: DEPT_A }] },
      { pendingOvertimes: [{ ...firstOt, reason: REASON.otA2 }] },
      { pendingOvertimes: [{ ...firstOt, hours: `${t.a1}@hr45w2-inv.test` }] },
      { disputes: [{ ...read.source.disputes[0]!, employeeAlias: t.employee.a1 }] },
      { ...globalBaseSource, totalCounts: { ...globalBaseSource.totalCounts, overtimeCapBreach: 1 } },
      { ...globalBaseSource, totalCounts: { ...globalBaseSource.totalCounts, overtimeCapNear: 1 } },
      { ...globalBaseSource, pendingOvertimes: [{ ...globalBaseSource.pendingOvertimes[0]!, capRisk: true }] },
      { ...globalBaseSource, pendingOvertimes: [{ ...globalBaseSource.pendingOvertimes[0]!, exceedsMonthly40h: true }] },
      { ...globalBaseSource, pendingOvertimes: [{ ...globalBaseSource.pendingOvertimes[0]!, annualCapHours: 200 }] },
    ];
    for (const patch of tamperCases) {
      const tampered = {
        language: 'vi',
        source: { ...read.source, ...patch },
      } as unknown as HrAttendanceWorkbenchBriefInput;
      const label = JSON.stringify(patch);
      expect(() => buildAttendanceWorkbenchBriefPrompt(tampered, read.forbiddenTerms), label).toThrow(
        PayrollPromptLeakError,
      );
      await expect(askAttendanceWorkbenchBrief(tampered, { skip: 'off' }), label).rejects.toBeInstanceOf(
        PayrollPromptLeakError,
      );
    }

    // 5. Content-free Vy watches: exact IDs, hrefs (in-month + rollover), keys, params, role scoping, and lock clearing.
    const adminInMonth = await t.watches(t.admin, `${t.month}-20T09:00:00Z`);
    expect(adminInMonth.map((w) => [w.id, w.href]).sort()).toEqual([
      ['hr-attendance-exceptions-pending', '/hr/attendance?view=exceptions'],
      ['hr-attendance-pre-payroll-unfrozen', '/hr/attendance?view=exceptions&focus=freeze'],
    ]);
    for (const w of adminInMonth) {
      expect(Object.keys(w).sort()).toEqual(['app', 'count', 'href', 'id', 'kind', 'severity', 'title']);
      if (w.id === 'hr-attendance-exceptions-pending') {
        expect(w.title).toEqual({ key: 'hr.attendanceExceptionsPending', params: { count: w.count } });
      } else {
        expect(w.title).toEqual({
          key: 'hr.attendancePrePayrollUnfrozen',
          params: { count: w.count, month: t.month },
        });
      }
    }
    expectWithout(adminInMonth, [...ALL_CONTENT, ...ids]);
    expect(JSON.stringify(adminInMonth)).not.toMatch(FORBIDDEN_CHATBOT_FRAMING_RE);

    // Rollover watch on the 2nd of the following month keeps &month=<priorMonth> until locked.
    const nextMonth = nextMonthYm(t.month);
    const adminRollover = await t.watches(t.admin, `${nextMonth}-02T09:00:00Z`);
    expect(adminRollover.map((w) => [w.id, w.href]).sort()).toEqual([
      ['hr-attendance-exceptions-pending', `/hr/attendance?view=exceptions&month=${t.month}`],
      ['hr-attendance-pre-payroll-unfrozen', `/hr/attendance?view=exceptions&focus=freeze&month=${t.month}`],
    ]);

    // L1 manager & active delegate get ONLY hr-attendance-exceptions-pending (never pre-payroll-unfrozen), excluding self.
    for (const [userId, expectedCount] of [
      [t.mgrA, 5], // a1 corr + a2 OT + a1 dispute + delegate corr + delegate OT (mgrA self excluded)
      [t.delegate, 3], // a1 corr + a2 OT + a1 dispute (delegate self excluded; mgrA self is pending_final)
    ] as const) {
      const w = await t.watches(userId, `${t.month}-20T09:00:00Z`);
      expect(w.map((i) => [i.id, i.count, i.href])).toEqual([
        ['hr-attendance-exceptions-pending', expectedCount, '/hr/attendance?view=exceptions'],
      ]);
      expectWithout(w, [...ALL_CONTENT, ...ids]);
    }

    // Zero-PII audit_event verification.
    const { rows: auditRows } = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.attendance.exception_workbench.brief_audit'`,
      [t.orgId],
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(5);
    expectWithout(auditRows, ALL_CONTENT);

    // 6. Mid-call revocation (delegate, L1 manager, branch manager, admin -> viewer) fails closed with 403 and writes 0 audit.
    const setAdminRole = (role: string) =>
      adminPool.query(`UPDATE ludy_kernel.tenant_member SET role = $3 WHERE org_id = $1 AND user_id = $2`, [
        t.orgId,
        t.admin,
        role,
      ]);

    const branchBriefSummary = `Kỳ ${t.month} có lượt thiếu giờ ra và kiosk ngoại tuyến cần xử lý.`;
    for (const [userId, summaryText, loseAccess] of [
      [
        t.delegate,
        safeSummary,
        () => t.exec(t.owner, 'hr.approvals.delegation.revoke', { delegationId: t.delegationId }),
      ],
      [
        t.mgrA,
        safeSummary,
        () => t.exec(t.owner, 'hr.department.set_manager', { departmentId: t.deptA, managerUserId: t.mgrB }),
      ],
      [
        t.branchMgr,
        branchBriefSummary,
        () =>
          adminPool.query(
            `UPDATE ludy_hr.work_location SET manager_user_id = NULL WHERE org_id = $1 AND id = $2`,
            [t.orgId, t.branchLocId],
          ),
      ],
      [t.admin, safeSummary, () => setAdminRole('viewer')],
    ] as const) {
      await expect(
        t.brief(
          userId,
          { month: t.month, legalEntityId: t.mainEntity, lang: 'vi', withAi: true },
          modelAnswering({ summary: summaryText }),
        ),
      ).resolves.toMatchObject({ aiMode: 'used' });

      const midSeen: string[] = [];
      const recordSpy = vi.fn(async () => undefined);
      await expect(
        t.brief(
          userId,
          { month: t.month, legalEntityId: t.mainEntity, lang: 'vi', withAi: true },
          modelAnswering({ summary: summaryText }, midSeen, loseAccess),
          () => ({ record: recordSpy }),
        ),
      ).rejects.toMatchObject({ status: 403 });
      expect(midSeen).toHaveLength(2);
      expect(recordSpy).not.toHaveBeenCalled();
    }

    // Demoting admin right before brief_audit write also fails closed with 403.
    await setAdminRole('admin');
    await expect(
      t.brief(
        t.admin,
        { month: t.month, legalEntityId: t.mainEntity, lang: 'vi', withAi: true },
        modelAnswering({ summary: safeSummary }),
        (real) => ({
          record: async (input) => {
            await setAdminRole('member');
            return real.record(input);
          },
        }),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Locking both periods clears hr-attendance-pre-payroll-unfrozen in-month and both rollover watches.
    await setAdminRole('admin');
    await adminPool.query(
      `UPDATE ludy_hr.timesheet_period SET status = 'locked', locked_at = now()
        WHERE org_id = $1 AND month = $2`,
      [t.orgId, t.month],
    );
    const afterLockInMonth = await t.watches(t.admin, `${t.month}-20T09:00:00Z`);
    expect(afterLockInMonth.some((w) => w.id === 'hr-attendance-pre-payroll-unfrozen')).toBe(false);
    expect(await t.watches(t.admin, `${nextMonth}-02T09:00:00Z`)).toEqual([]);
  }, 180_000);

  it('hardens ludy_hr.hr_stage6b_payroll_run_locked and enforces unlinked hr_operational delegate, cross-org, legal-entity, ctx_le_scope, and revocation boundaries (#12939)', async () => {
    const hrSchema = dbIds.schema('hr');
    const kernelSchema = dbIds.schema('kernel');
    const tenantRole = dbIds.role('tenant');
    const fnSig = `${hrSchema}.hr_stage6b_payroll_run_locked(uuid,uuid,text)`;

    // 1. pg_proc hardening & least-privilege EXECUTE ACL (tenant role only).
    const fnProc = (
      await adminPool.query<{
        prosecdef: boolean;
        proconfig: string[] | null;
        result_type: string;
        pub_exec: boolean;
        auth_reader_exec: boolean;
        prober_exec: boolean;
        reporter_exec: boolean;
        tenant_exec: boolean;
      }>(
        `SELECT p.prosecdef,
                p.proconfig,
                pg_catalog.pg_get_function_result(p.oid) AS result_type,
                pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
                pg_catalog.has_function_privilege($2, p.oid, 'EXECUTE') AS auth_reader_exec,
                pg_catalog.has_function_privilege($3, p.oid, 'EXECUTE') AS prober_exec,
                pg_catalog.has_function_privilege($4, p.oid, 'EXECUTE') AS reporter_exec,
                pg_catalog.has_function_privilege($5, p.oid, 'EXECUTE') AS tenant_exec
           FROM pg_catalog.pg_proc p
          WHERE p.oid = $1::pg_catalog.regprocedure`,
        [
          fnSig,
          dbIds.role('auth_reader'),
          dbIds.role('prober'),
          dbIds.role('reporter'),
          tenantRole,
        ],
      )
    ).rows[0];
    expect(fnProc).toEqual({
      prosecdef: true,
      proconfig: ['search_path=pg_catalog, pg_temp'],
      result_type: 'boolean',
      pub_exec: false,
      auth_reader_exec: false,
      prober_exec: false,
      reporter_exec: false,
      tenant_exec: true,
    });

    const directAcl = await adminPool.query<{ grantee: string; grantable: boolean }>(
      `SELECT COALESCE(r.rolname, 'PUBLIC') AS grantee, a.is_grantable AS grantable
         FROM pg_catalog.pg_proc p
         CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
         LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE p.oid = pg_catalog.to_regprocedure($1::text)::oid
          AND a.privilege_type = 'EXECUTE'
          AND a.grantee <> p.proowner
        ORDER BY 1`,
      [fnSig],
    );
    expect(directAcl.rows.map((r) => [r.grantee, r.grantable])).toEqual([[tenantRole, false]]);

    // 2. Direct SQL authorization matrix for a pure unlinked hr_operational delegate.
    const o = await setupOrg('lock-helper-main');
    const org2 = await setupOrg('lock-helper-other');
    const branchEntity = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${kernelSchema}.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Branch Without Delegation', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;

    const { departmentId: deptA } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: o.mainEntity,
      name: 'Phong Uy Quyen Lock',
      code: 'LOCKA',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptA,
      managerUserId: o.mgrA,
    });

    // o.unlinked has ZERO payroll_employee rows, ZERO managed departments, and ZERO managed work locations.
    const todayVn = vietnamToday(new Date());
    const month = previousMonthYm(todayVn.slice(0, 7));
    const delegation = await o.exec<{ id: string }>(o.owner, 'hr.approvals.delegation.create', {
      legalEntityId: o.mainEntity,
      delegatorUserId: o.mgrA,
      delegateUserId: o.unlinked,
      startsOn: addDays(todayVn, -1),
      endsOn: addDays(todayVn, 2),
      note: 'Pure unlinked delegate lock helper invariant',
    });

    const queryLockHelperAs = async (opts: {
      callerOrgId: string;
      callerUserId: string | null;
      callerRole: string;
      actorType?: 'user' | 'system';
      leScope?: string[];
      targetOrgId: string;
      targetLeId: string;
      targetMonth: string;
    }): Promise<boolean> => {
      const client = await adminPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `SELECT ${kernelSchema}.ctx_write(jsonb_build_object(
            'v', 1,
            'org', $1::uuid,
            'actor', $2::text,
            'user', $3::uuid,
            'role', $4::text,
            'le_scope', $5::jsonb,
            'flags', '[]'::jsonb
          ))`,
          [
            opts.callerOrgId,
            opts.actorType ?? 'user',
            opts.callerUserId,
            opts.callerRole,
            JSON.stringify(opts.leScope ?? ['*']),
          ],
        );
        await client.query(`SET LOCAL ROLE ${tenantRole}`);
        const { rows } = await client.query<{ locked: boolean }>(
          `SELECT ${hrSchema}.hr_stage6b_payroll_run_locked($1::uuid, $2::uuid, $3::text) AS locked`,
          [opts.targetOrgId, opts.targetLeId, opts.targetMonth],
        );
        return rows[0]!.locked;
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    };

    // Unlinked active delegate sees unlocked = false before finalized payroll run.
    expect(
      await queryLockHelperAs({
        callerOrgId: o.orgId,
        callerUserId: o.unlinked,
        callerRole: 'member',
        targetOrgId: o.orgId,
        targetLeId: o.mainEntity,
        targetMonth: month,
      }),
    ).toBe(false);

    // Cross-org, sibling legal entity without delegation, restricted ctx_le_scope, non-delegate member,
    // viewer role, and non-user system actor all fail closed with PostgreSQL 42501.
    await expect(
      queryLockHelperAs({
        callerOrgId: o.orgId,
        callerUserId: o.unlinked,
        callerRole: 'member',
        targetOrgId: org2.orgId,
        targetLeId: org2.mainEntity,
        targetMonth: month,
      }),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      queryLockHelperAs({
        callerOrgId: o.orgId,
        callerUserId: o.unlinked,
        callerRole: 'member',
        targetOrgId: o.orgId,
        targetLeId: branchEntity,
        targetMonth: month,
      }),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      queryLockHelperAs({
        callerOrgId: o.orgId,
        callerUserId: o.unlinked,
        callerRole: 'member',
        leScope: [branchEntity],
        targetOrgId: o.orgId,
        targetLeId: o.mainEntity,
        targetMonth: month,
      }),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      queryLockHelperAs({
        callerOrgId: o.orgId,
        callerUserId: o.b1,
        callerRole: 'member',
        targetOrgId: o.orgId,
        targetLeId: o.mainEntity,
        targetMonth: month,
      }),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      queryLockHelperAs({
        callerOrgId: o.orgId,
        callerUserId: o.viewer,
        callerRole: 'viewer',
        targetOrgId: o.orgId,
        targetLeId: o.mainEntity,
        targetMonth: month,
      }),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      queryLockHelperAs({
        callerOrgId: o.orgId,
        callerUserId: null,
        callerRole: 'admin',
        actorType: 'system',
        targetOrgId: o.orgId,
        targetLeId: o.mainEntity,
        targetMonth: month,
      }),
    ).rejects.toMatchObject({ code: '42501' });

    // Finalize payroll run (`status = 'approved'`) -> unlinked active delegate sees locked = true.
    const finalizedRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ${hrSchema}.payroll_run (org_id, id, legal_entity_id, month, status, working_days)
       VALUES ($1, $2, $3, $4, 'draft', 22)`,
      [o.orgId, finalizedRunId, o.mainEntity, month],
    );
    await adminPool.query(
      `UPDATE ${hrSchema}.payroll_run
          SET status = 'approved', approved_by = $3, approved_at = now()
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, finalizedRunId, o.owner],
    );
    expect(
      await queryLockHelperAs({
        callerOrgId: o.orgId,
        callerUserId: o.unlinked,
        callerRole: 'member',
        targetOrgId: o.orgId,
        targetLeId: o.mainEntity,
        targetMonth: month,
      }),
    ).toBe(true);

    // Revoking delegation immediately makes hr_stage6b_payroll_run_locked fail closed with 42501.
    await o.exec(o.owner, 'hr.approvals.delegation.revoke', { delegationId: delegation.id });
    await expect(
      queryLockHelperAs({
        callerOrgId: o.orgId,
        callerUserId: o.unlinked,
        callerRole: 'member',
        targetOrgId: o.orgId,
        targetLeId: o.mainEntity,
        targetMonth: month,
      }),
    ).rejects.toMatchObject({ code: '42501' });
  }, 90_000);
});
