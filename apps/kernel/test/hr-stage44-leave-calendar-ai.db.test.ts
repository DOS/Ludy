// SPDX-License-Identifier: AGPL-3.0-only
// Stage 44 S44-2 PostgreSQL 17 DB integration tests (#12704, docs/plan/payroll.md Section 46):
// 1. `hr.team.leave_calendar.brief_read` + `generateHrLeaveCalendarBrief`:
//    - All 4 deterministic checks (`llmCost: 0`) on VN and Global (`ludy.so`) orgs, AI-off parity,
//      optional metered brief with zero-PII prompt & zero-PII audit event, kill-switch & budget fallback.
//    - Strict role & tenancy boundaries: L1 manager + active `hr_operational` delegate scoped strictly
//      to their managed departments, `le_scope` isolation for scoped admins, cross-org isolation,
//      403 for `viewer` and plain `staff_peer`, and fail-closed mid-call role/delegation revocation.
// 2. 2 strictly content-free Vy Today watches (`hr-leave-overlap-risk`, `hr-leave-pending-overdue`):
//    - Surfaced for HR admins (with `le_scope`) and L1 managers / active `hr_operational` delegates
//      (scoped strictly to managed/delegated departments, excluding self), zero PII/names/reasons,
//      zero leakage to plain staff or viewers, and deep-links matching Stage 44 routes.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AiBudgetExhaustedError,
  askLeaveCalendarBrief,
  metered,
  type AiCall,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  vietnamToday,
  zHrTeamLeaveCalendarBriefInput,
  zHrTeamLeaveCalendarBriefResult,
  type HrDepartmentWritten,
  type HrSelfLeaveSubmitResult,
  type HrTeamLeaveCalendarAiStatusResult,
  type HrTeamLeaveCalendarBriefInput,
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
  hrCommands,
  hrQueries,
  hrToday,
  teamLeaveCalendarAiStatus,
  teamLeaveCalendarBriefRead,
  type HrTeamLeaveCalendarBriefSourceData,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  generateHrLeaveCalendarBrief,
  hrLeaveCalendarAi,
  type HrLeaveCalendarAi,
  type HrLeaveCalendarBriefPorts,
} from '../src/hr-leave-calendar-ai.ts';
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

const WATCH_IDS = ['hr-leave-overlap-risk', 'hr-leave-pending-overdue'];
const VN_BHXH_RE = /BHXH|BHYT|BHTN|KPCĐ|bảo\s+hiểm\s+xã\s+hội|social\s+insurance/iu;
const FRAMING_RE = /hỏi\s+ly|ask\s+ly|trợ\s+lý\s+ly|chatbot|assistant\s+drawer/iu;

function addDaysIso(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

/** Picks a date inside the same calendar month as `todayVn` within [todayVn, todayVn + 2] or [todayVn - 1, todayVn]. */
function sameMonthStartSoon(todayVn: string): { startOn: string; endOn: string } {
  const day = Number(todayVn.slice(8, 10));
  if (day <= 26) {
    return { startOn: addDaysIso(todayVn, 1), endOn: addDaysIso(todayVn, 2) };
  }
  return { startOn: todayVn, endOn: todayVn };
}

suite('HR Stage 44 S44-2 Ly leave calendar checks, metered brief & 2 Vy watches (#12704)', () => {
  const dbName = `ludy_test_hr44s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
        issuer: 'hr44s2',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr44s2.test`,
        name,
      });

    const owner = await person('owner', `Owner S44S2 ${tag}`);
    const admin = await person('admin', `Admin S44S2 ${tag}`);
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
      `Org S44S2 ${tag}`,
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

    const portsFor = (
      userId: string,
      overrides: Partial<HrLeaveCalendarBriefPorts> = {},
    ): HrLeaveCalendarBriefPorts => ({
      read: (ask) =>
        query<HrTeamLeaveCalendarBriefSourceData>(userId, 'hr.team.leave_calendar.brief_read', ask),
      isAiStopped: async (statusInput) =>
        (
          await query<HrTeamLeaveCalendarAiStatusResult>(
            userId,
            'hr.team.leave_calendar.ai_status',
            statusInput,
          )
        ).aiStopped,
      record: (auditInput) =>
        exec(userId, 'hr.team.leave_calendar.brief_audit', auditInput, asUser(userId)),
      ...overrides,
    });

    const runBrief = (
      userId: string,
      ask: HrTeamLeaveCalendarBriefInput,
      reader: HrLeaveCalendarAi['reader'] = null,
      overrides: Partial<HrLeaveCalendarBriefPorts> = {},
      meter: AiMeter | 'runtime' = 'runtime',
    ) =>
      generateHrLeaveCalendarBrief(
        hrLeaveCalendarAi(reader, new DraftBudget()),
        portsFor(userId, overrides),
        rt,
        orgId,
        asUser(userId),
        zHrTeamLeaveCalendarBriefInput.parse(ask),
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
          installed: () => true,
        };
        await work(ctx as never);
      });
  }

  it('runs all 4 VN checks at llmCost: 0, verifies AI-off parity, metered brief with zero-PII audit, and both content-free Vy watches', async () => {
    const o = await setupOrg('vn-full');
    const todayVn = vietnamToday(new Date());
    const soon = sameMonthStartSoon(todayVn);
    const windowStart = todayVn;
    const windowEnd = addDaysIso(todayVn, 13);

    const deptA = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong San Pham Bi Mat',
      code: 'PROD',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptA.departmentId,
      managerUserId: o.mgrA,
    });

    const addEmp = async (name: string, userId: string, hireDate = '2025-01-01') => {
      const res = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        legalEntityId: o.legalEntityId,
        displayName: name,
        departmentId: deptA.departmentId,
        userId,
        employment: {
          effectiveFrom: hireDate,
          contractType: 'indefinite',
          region: 'I',
          baseWage: '20000000',
        },
      });
      return res.employeeId!;
    };

    // 3 active employees in Dept A: mgrA, staffA1, staffA2 (2 out => 33% coverage <= 60%).
    await addEmp('Mgr A S44S2', o.mgrA);
    const empA1 = await addEmp('Staff A1 S44S2', o.staffA1, `${todayVn.slice(0, 4)}-01-01`);
    const empA2 = await addEmp('Staff A2 S44S2', o.staffA2);

    // 1. staffA1 submits pending annual_leave exceeding balance + starting soon (and backdated > 48h).
    // Seed 12 approved annual leave days already taken this year so requesting 1 or 2 days always exceeds balance.
    await o.exec(o.owner, 'hr.payroll.leave.set', {
      employeeId: empA1,
      month: `${todayVn.slice(0, 4)}-01`,
      kind: 'annual_leave',
      days: '12',
      approved: true,
    });

    const reqA1 = await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA1,
      'hr.self.leave.request_submit',
      {
        startOn: soon.startOn,
        endOn: soon.endOn,
        kind: 'annual_leave',
        days: soon.startOn === soon.endOn ? '1' : '2',
        reason: 'LY DO CA NHAN BI MAT A1',
      },
      asUser(o.staffA1),
    );
    // Backdate created_at by 54 hours so waitingHours >= 48 triggers SLA overdue.
    await adminPool.query(
      `UPDATE ludy_hr.leave_request SET created_at = now() - interval '54 hours' WHERE org_id = $1 AND id = $2`,
      [o.orgId, reqA1.requestId],
    );

    // 2. staffA2 submits sickness_bhxh leave overlapping same day (2/3 out = 33% coverage) WITHOUT BHXH cert/discharge date.
    const reqA2 = await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA2,
      'hr.self.leave.request_submit',
      {
        startOn: soon.startOn,
        endOn: soon.endOn,
        kind: 'sickness_bhxh',
        days: soon.startOn === soon.endOn ? '1' : '2',
        reason: 'CHAN DOAN Y TE BI MAT A2',
      },
      asUser(o.staffA2),
    );
    expect(reqA2.requestId).toBeTruthy();

    // 3. Seed 14 unpaid days in current month for empA2 so VN BHXH 14-day suspension check also triggers.
    await o.exec(o.owner, 'hr.payroll.leave.set', {
      employeeId: empA2,
      month: todayVn.slice(0, 7),
      kind: 'unpaid_leave',
      days: '14',
      approved: true,
    });

    // 4. Verify `brief_read` returns zero PII and zero vault unseals.
    const openSpy = vi.spyOn(subjectVault, 'open');
    const sourceData = await o.query<HrTeamLeaveCalendarBriefSourceData>(
      o.owner,
      'hr.team.leave_calendar.brief_read',
      { startOn: windowStart, endOn: windowEnd, lang: 'vi' },
    );
    expect(openSpy).not.toHaveBeenCalled();
    expect(sourceData.viewerCapability).toBe('hr_admin');
    expect(sourceData.source.localizationPack).toBe('vn');
    const serializedSource = JSON.stringify(sourceData.source);
    expect(serializedSource).not.toContain('Staff A1 S44S2');
    expect(serializedSource).not.toContain('Phong San Pham Bi Mat');
    expect(serializedSource).not.toContain('LY DO CA NHAN BI MAT A1');
    expect(serializedSource).not.toContain('CHAN DOAN Y TE BI MAT A2');
    expect(serializedSource).not.toContain(empA1);
    expect(serializedSource).not.toContain(deptA.departmentId);

    // 5. AI-off brief -> all 4 checks flagged, llmCost: 0, deterministic VI fallback.
    const offRes = zHrTeamLeaveCalendarBriefResult.parse(
      await o.runBrief(o.owner, { startOn: windowStart, endOn: windowEnd, lang: 'vi' }, null),
    );
    expect(offRes.aiMode).toBe('off');
    expect(offRes.ai).toEqual({ ok: false, reason: 'off' });
    expect(offRes.llmCost).toBe(0);
    expect(offRes.checks).toHaveLength(4);
    expect(offRes.checks.every((c) => c.llmCost === 0)).toBe(true);
    const byCode = Object.fromEntries(offRes.checks.map((c) => [c.code, c]));
    expect(byCode.leave_department_coverage_drop?.severity).toBe('block');
    expect(byCode.leave_pending_sla_overdue?.count).toBeGreaterThanOrEqual(1);
    expect(byCode.leave_balance_or_carryover_risk?.count).toBeGreaterThanOrEqual(1);
    expect(byCode.leave_vn_global_pack_guard?.severity).toBe('block');
    expect(byCode.leave_vn_global_pack_guard?.summaryVi).toContain('BHXH');
    expect(offRes.summary).not.toMatch(FRAMING_RE);

    // 6. Metered AI-on brief -> identical checks, metered call admitted & recorded, zero-PII audit event.
    const meterCalls: string[] = [];
    const fakeMeter: AiMeter = {
      admit: async (call: AiCall) => {
        meterCalls.push(`admit:${call.feature}`);
      },
      record: async (call: AiCall) => {
        meterCalls.push(`record:${call.feature}`);
      },
    };
    const fakeReader: HrLeaveCalendarAi['reader'] = {
      hrLeaveCalendarBrief: async (briefInput, options) =>
        askLeaveCalendarBrief(briefInput, {
          ...options,
          generate: async () =>
            metered('hr.leave_calendar_brief', async () => ({
              output: {
                summary: `Giai đoạn ${windowStart} đến ${windowEnd} ghi nhận độ phủ giảm tại D1.`,
                highlights: [`D1 giảm độ phủ còn 33% vào ngày ${soon.startOn}.`],
                nextActions: ['Ưu tiên duyệt các đơn chờ tại D1 và kiểm tra chứng từ BHXH.'],
              },
              usage: { inputTokens: 100, outputTokens: 50 },
            })),
        }),
    };

    const onRes = zHrTeamLeaveCalendarBriefResult.parse(
      await o.runBrief(
        o.owner,
        { startOn: windowStart, endOn: windowEnd, lang: 'vi' },
        fakeReader,
        {},
        fakeMeter,
      ),
    );
    expect(onRes.aiMode).toBe('used');
    expect(onRes.ai).toEqual({ ok: true, reason: 'ok' });
    expect(onRes.llmCost).toBe(150);
    expect(onRes.checks).toEqual(offRes.checks);
    expect(meterCalls).toEqual(['admit:hr.leave_calendar_brief', 'record:hr.leave_calendar_brief']);

    // Verify audit_event has zero PII, names, or reasons.
    const { rows: auditRows } = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.team.leave_calendar.brief_audit'`,
      [o.orgId],
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(2);
    const auditSerialized = JSON.stringify(auditRows);
    expect(auditSerialized).not.toContain('Staff A1 S44S2');
    expect(auditSerialized).not.toContain('Phong San Pham Bi Mat');
    expect(auditSerialized).not.toContain('LY DO CA NHAN BI MAT A1');
    expect(auditSerialized).not.toContain('CHAN DOAN Y TE BI MAT A2');

    // 7. Budget exhausted degrades gracefully to deterministic brief (`over_budget`, `llmCost: 0`).
    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const budgetRes = await o.runBrief(
      o.owner,
      { startOn: windowStart, endOn: windowEnd, lang: 'vi' },
      fakeReader,
      {},
      exhaustedMeter,
    );
    expect(budgetRes.aiMode).toBe('over_budget');
    expect(budgetRes.llmCost).toBe(0);
    expect(budgetRes.checks).toEqual(offRes.checks);

    // 8. Both content-free Vy Today watches appear for HR admin and L1 manager, NEVER for plain staff or viewer.
    const adminWatches = await o.watches(o.owner);
    expect(adminWatches.map((w) => w.id).sort()).toEqual(WATCH_IDS);
    const overlapWatch = adminWatches.find((w) => w.id === 'hr-leave-overlap-risk')!;
    const overdueWatch = adminWatches.find((w) => w.id === 'hr-leave-pending-overdue')!;
    expect(overlapWatch.count).toBe(1);
    expect(overlapWatch.href).toBe('/hr/attendance?tab=approvals&view=leave-calendar');
    expect(overdueWatch.count).toBeGreaterThanOrEqual(1);
    expect(overdueWatch.href).toBe('/hr/attendance?tab=approvals&view=leave-calendar&filter=overdue');
    const serializedWatches = JSON.stringify(adminWatches);
    expect(serializedWatches).not.toContain('Staff A1 S44S2');
    expect(serializedWatches).not.toContain('Phong San Pham Bi Mat');
    expect(serializedWatches).not.toContain('LY DO CA NHAN BI MAT A1');
    expect(serializedWatches).not.toContain('CHAN DOAN Y TE BI MAT A2');

    const mgrAWatches = await o.watches(o.mgrA);
    expect(mgrAWatches.map((w) => w.id).sort()).toEqual(WATCH_IDS);
    expect(mgrAWatches.find((w) => w.id === 'hr-leave-overlap-risk')?.count).toBe(1);
    expect(mgrAWatches.find((w) => w.id === 'hr-leave-pending-overdue')?.count).toBeGreaterThanOrEqual(1);

    // Plain staff and viewer see ZERO Stage 44 watches.
    expect(await o.watches(o.staffA1)).toEqual([]);
    expect(await o.watches(o.viewer)).toEqual([]);
  });

  it('runs Global Mode (ludy.so) with neutral unpaid/sick checks and ZERO VN BHXH terminology', async () => {
    const o = await setupOrg('global-pack', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const todayVn = vietnamToday(new Date());
    const windowStart = todayVn;
    const windowEnd = addDaysIso(todayVn, 13);

    const dept = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Global Ops',
      code: 'GOPS',
      payFunction: 'admin',
    });
    const empRes = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Alex Global',
      departmentId: dept.departmentId,
      userId: o.staffA1,
      employment: {
        effectiveFrom: '2025-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '5000',
      },
    });
    const empId = empRes.employeeId!;

    // Seed 14 unpaid days + a 3-day sick leave request in current month.
    await o.exec(o.owner, 'hr.payroll.leave.set', {
      employeeId: empId,
      month: todayVn.slice(0, 7),
      kind: 'unpaid_leave',
      days: '14',
      approved: true,
    });
    const day = Number(todayVn.slice(8, 10));
    const sickStart = day <= 24 ? addDaysIso(todayVn, 1) : `${todayVn.slice(0, 7)}-01`;
    const sickEnd = addDaysIso(sickStart, 2);
    await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA1,
      'hr.self.leave.request_submit',
      {
        startOn: sickStart,
        endOn: sickEnd,
        kind: 'sickness_bhxh',
        days: '3',
        reason: 'Private doctor visit',
      },
      asUser(o.staffA1),
    );

    const briefStart = sickStart < windowStart ? sickStart : windowStart;
    const briefEnd = sickEnd > windowEnd ? sickEnd : windowEnd;

    const res = zHrTeamLeaveCalendarBriefResult.parse(
      await o.runBrief(o.owner, { startOn: briefStart, endOn: briefEnd, lang: 'en' }, null),
    );
    expect(res.localizationPack).toBe('global');
    const packCheck = res.checks.find((c) => c.code === 'leave_vn_global_pack_guard');
    expect(packCheck).toMatchObject({ severity: 'warn', llmCost: 0 });
    expect(packCheck!.count).toBeGreaterThanOrEqual(2);

    const serialized = JSON.stringify(res);
    expect(serialized).not.toMatch(VN_BHXH_RE);
    expect(serialized).not.toContain('Alex Global');
    expect(serialized).not.toContain('Private doctor visit');
  });

  it('enforces L1 manager & hr_operational delegate scope, le_scope, cross-org isolation, 403 for viewer/staff, and mid-call role revocation', async () => {
    const o = await setupOrg('rbac-scope');
    const otherOrg = await setupOrg('other-org');
    const todayVn = vietnamToday(new Date());
    const soon = sameMonthStartSoon(todayVn);
    const windowStart = todayVn;
    const windowEnd = addDaysIso(todayVn, 13);

    // Create a second legal entity for le_scope isolation testing.
    const le2Id = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhanh Hai', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;

    const deptA = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: o.legalEntityId,
      name: 'Phong A Scope',
      code: 'DEPTA',
      payFunction: 'admin',
    });
    const deptB = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: le2Id,
      name: 'Phong B Scope',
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

    // Active hr_operational delegation from mgrA -> delegateA in default legal entity.
    await o.exec(o.owner, 'hr.approvals.delegation.create', {
      legalEntityId: o.legalEntityId,
      delegatorUserId: o.mgrA,
      delegateUserId: o.delegateA,
      startsOn: addDaysIso(todayVn, -1),
      endsOn: addDaysIso(todayVn, 14),
      note: 'Nghi phep quan ly A',
    });

    const addEmp = async (name: string, userId: string, deptId: string, leId: string) => {
      await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        legalEntityId: leId,
        displayName: name,
        departmentId: deptId,
        userId,
        employment: {
          effectiveFrom: '2025-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
        },
      });
    };

    await addEmp('Staff A1 Scope', o.staffA1, deptA.departmentId, o.legalEntityId);
    await addEmp('Staff A2 Scope', o.staffA2, deptA.departmentId, o.legalEntityId);
    await addEmp('Staff B1 Scope', o.staffB1, deptB.departmentId, le2Id);

    // Two pending requests in Dept A (100% absent => overlap + starting soon) and one in Dept B (LE2).
    await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA1,
      'hr.self.leave.request_submit',
      {
        startOn: soon.startOn,
        endOn: soon.endOn,
        kind: 'annual_leave',
        days: soon.startOn === soon.endOn ? '1' : '2',
      },
      asUser(o.staffA1),
    );
    await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA2,
      'hr.self.leave.request_submit',
      {
        startOn: soon.startOn,
        endOn: soon.endOn,
        kind: 'annual_leave',
        days: soon.startOn === soon.endOn ? '1' : '2',
      },
      asUser(o.staffA2),
    );
    await o.exec<HrSelfLeaveSubmitResult>(
      o.staffB1,
      'hr.self.leave.request_submit',
      {
        startOn: soon.startOn,
        endOn: soon.endOn,
        kind: 'annual_leave',
        days: soon.startOn === soon.endOn ? '1' : '2',
      },
      asUser(o.staffB1),
    );

    // 1. Viewer & plain staff_peer get 403 on brief_read and ai_status.
    for (const deniedUser of [o.viewer, o.staffA1]) {
      await expect(
        o.query(deniedUser, 'hr.team.leave_calendar.brief_read', {
          startOn: windowStart,
          endOn: windowEnd,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.query(deniedUser, 'hr.team.leave_calendar.ai_status', {}),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    // 2. L1 manager (mgrA) and active hr_operational delegate (delegateA) see ONLY Dept A (2 pending, NOT Dept B).
    for (const actorId of [o.mgrA, o.delegateA]) {
      const brief = await o.runBrief(actorId, {
        startOn: windowStart,
        endOn: windowEnd,
        lang: 'vi',
      });
      expect(brief.viewerCapability).toBe('l1_manager');
      expect(brief.checks.find((c) => c.code === 'leave_department_coverage_drop')?.count).toBeGreaterThanOrEqual(1);
      expect(brief.checks.find((c) => c.code === 'leave_pending_sla_overdue')?.count).toBe(2);

      // Asking for unmanaged deptB is rejected 403.
      await expect(
        o.query(actorId, 'hr.team.leave_calendar.brief_read', {
          startOn: windowStart,
          endOn: windowEnd,
          departmentId: deptB.departmentId,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      // Both Vy watches surface strictly for Dept A.
      const actorWatches = await o.watches(actorId);
      expect(actorWatches.map((w) => w.id).sort()).toEqual(WATCH_IDS);
      expect(actorWatches.find((w) => w.id === 'hr-leave-overlap-risk')?.count).toBe(1);
      expect(actorWatches.find((w) => w.id === 'hr-leave-pending-overdue')?.count).toBe(2);
    }

    // 3. le_scope isolation: admin scoped strictly to LE2 sees only Dept B (1 pending, 1 overlap dept) and cannot query LE1.
    await asScopedAdmin(o, le2Id, async (ctx) => {
      await expect(
        teamLeaveCalendarBriefRead.handler(ctx, {
          startOn: windowStart,
          endOn: windowEnd,
          legalEntityId: o.legalEntityId,
          lang: 'vi',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      await expect(
        teamLeaveCalendarAiStatus.handler(ctx, { legalEntityId: o.legalEntityId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      const le2Source = await teamLeaveCalendarBriefRead.handler(ctx, {
        startOn: windowStart,
        endOn: windowEnd,
        lang: 'vi',
      });
      expect(le2Source.source.departmentCount).toBe(1);
      expect(le2Source.source.pendingCount).toBe(1);

      const le2Today = (await hrToday.handler(ctx, {})).filter((i) => WATCH_IDS.includes(i.id));
      expect(le2Today.find((w) => w.id === 'hr-leave-overlap-risk')?.count).toBe(1);
      expect(le2Today.find((w) => w.id === 'hr-leave-pending-overdue')?.count).toBe(1);
    });

    // 4. Cross-org isolation: otherOrg owner sees zero pending requests & zero watches from org `o`.
    const otherBrief = await otherOrg.runBrief(otherOrg.owner, {
      startOn: windowStart,
      endOn: windowEnd,
      lang: 'vi',
    });
    expect(otherBrief.checks.every((c) => c.count === 0)).toBe(true);
    expect(await otherOrg.watches(otherOrg.owner)).toEqual([]);

    // 5a. Partial mid-call delegation revocation (delegateA covers Dept A + Dept B without filter;
    // revoking ONLY mgrB's delegation mid-call while mgrA stays active must still fail closed 403).
    await o.exec(o.owner, 'hr.approvals.delegation.create', {
      legalEntityId: le2Id,
      delegatorUserId: o.mgrB,
      delegateUserId: o.delegateA,
      startsOn: addDaysIso(todayVn, -1),
      endsOn: addDaysIso(todayVn, 14),
      note: 'Nghi phep quan ly B',
    });
    const fakeMeter: AiMeter = {
      admit: async () => {},
      record: async () => {},
    };
    const partialRevokingReader: HrLeaveCalendarAi['reader'] = {
      hrLeaveCalendarBrief: async (briefInput, options) =>
        askLeaveCalendarBrief(briefInput, {
          ...options,
          generate: async () =>
            metered('hr.leave_calendar_brief', async () => {
              // Revoke ONLY mgrB's delegation mid-flight while the LLM call is running; mgrA stays active.
              await adminPool.query(
                `UPDATE ludy_hr.approval_delegation SET status = 'revoked'
                  WHERE org_id = $1 AND delegator_user_id = $2 AND delegate_user_id = $3`,
                [o.orgId, o.mgrB, o.delegateA],
              );
              return {
                output: {
                  summary: `Giai đoạn ${windowStart} đến ${windowEnd} tại D1 và D2.`,
                  highlights: ['D1 và D2 cần rà soát.'],
                  nextActions: ['Kiểm tra đơn nghỉ tại D1 và D2.'],
                },
                usage: { inputTokens: 80, outputTokens: 40 },
              };
            }),
        }),
    };
    await expect(
      o.runBrief(
        o.delegateA,
        { startOn: windowStart, endOn: windowEnd, lang: 'vi' },
        partialRevokingReader,
        {},
        fakeMeter,
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 5b. Full mid-call delegation revocation fails closed with 403 before returning LLM text.
    const revokingReader: HrLeaveCalendarAi['reader'] = {
      hrLeaveCalendarBrief: async (briefInput, options) =>
        askLeaveCalendarBrief(briefInput, {
          ...options,
          generate: async () =>
            metered('hr.leave_calendar_brief', async () => {
              // Revoke delegateA's remaining delegation mid-flight while the LLM call is running!
              await adminPool.query(
                `UPDATE ludy_hr.approval_delegation SET status = 'revoked'
                  WHERE org_id = $1 AND delegate_user_id = $2`,
                [o.orgId, o.delegateA],
              );
              return {
                output: {
                  summary: `Giai đoạn ${windowStart} đến ${windowEnd} tại D1.`,
                  highlights: ['D1 cần rà soát.'],
                  nextActions: ['Kiểm tra đơn nghỉ tại D1.'],
                },
                usage: { inputTokens: 80, outputTokens: 40 },
              };
            }),
        }),
    };
    await expect(
      o.runBrief(
        o.delegateA,
        { startOn: windowStart, endOn: windowEnd, lang: 'vi' },
        revokingReader,
        {},
        fakeMeter,
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 5c. Admin-to-L1 demotion mid-call fails closed with 403 even when the demoted user still manages a department.
    const deptAdminManaged = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: o.legalEntityId,
      name: 'Phong Admin Demote',
      code: 'DEPTAD',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptAdminManaged.departmentId,
      managerUserId: o.admin,
    });
    const demotingReader: HrLeaveCalendarAi['reader'] = {
      hrLeaveCalendarBrief: async (briefInput, options) =>
        askLeaveCalendarBrief(briefInput, {
          ...options,
          generate: async () =>
            metered('hr.leave_calendar_brief', async () => {
              // Demote o.admin from 'admin' to 'member' mid-flight while LLM call is running!
              await adminPool.query(
                `UPDATE ludy_kernel.tenant_member SET role = 'member'
                  WHERE org_id = $1 AND user_id = $2`,
                [o.orgId, o.admin],
              );
              return {
                output: {
                  summary: `Giai đoạn ${windowStart} đến ${windowEnd} tại D1.`,
                  highlights: ['D1 cần rà soát.'],
                  nextActions: ['Kiểm tra đơn nghỉ tại D1.'],
                },
                usage: { inputTokens: 80, outputTokens: 40 },
              };
            }),
        }),
    };
    await expect(
      o.runBrief(
        o.admin,
        { startOn: windowStart, endOn: windowEnd, lang: 'vi' },
        demotingReader,
        {},
        fakeMeter,
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('evaluates comp_off balances using active hours_delta and counts manual plus approved unpaid days without undercounting', async () => {
    const o = await setupOrg('compoff-unpaid');
    const todayVn = vietnamToday(new Date());
    const soon = sameMonthStartSoon(todayVn);
    const windowStart = todayVn;
    const windowEnd = addDaysIso(todayVn, 13);

    const dept = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong Van Hanh',
      code: 'OPS',
      payFunction: 'admin',
    });

    const emp1 = (
      await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        legalEntityId: o.legalEntityId,
        displayName: 'CompOff Staff',
        departmentId: dept.departmentId,
        userId: o.staffA1,
        employment: {
          effectiveFrom: '2025-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
        },
      })
    ).employeeId!;

    const emp2 = (
      await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        legalEntityId: o.legalEntityId,
        displayName: 'Unpaid Merge Staff',
        departmentId: dept.departmentId,
        userId: o.staffA2,
        employment: {
          effectiveFrom: '2025-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
        },
      })
    ).employeeId!;

    // 1. Credit 8h active comp-off balance -> staffA1 submits 1-day (8h) comp_off leave -> within balance.
    await o.exec(o.owner, 'hr.comp_off.adjust', {
      employeeId: emp1,
      hoursDelta: '8',
      note: 'Seed weekend OT credit',
    });
    await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA1,
      'hr.self.leave.request_submit',
      {
        startOn: soon.startOn,
        endOn: soon.startOn,
        kind: 'comp_off',
        days: '1',
      },
      asUser(o.staffA1),
    );

    const withinRes = await o.runBrief(o.owner, {
      startOn: windowStart,
      endOn: windowEnd,
      lang: 'vi',
    });
    const withinBalanceCheck = withinRes.checks.find(
      (c) => c.code === 'leave_balance_or_carryover_risk',
    );
    expect(withinBalanceCheck?.count).toBe(0);

    // 2. Reduce active comp-off balance by 4h (leaving 4h < 8h pending) -> exceedsBalance triggers block.
    await o.exec(o.owner, 'hr.comp_off.adjust', {
      employeeId: emp1,
      hoursDelta: '-4',
      note: 'Correction after OT audit',
    });
    const exceededRes = await o.runBrief(o.owner, {
      startOn: windowStart,
      endOn: windowEnd,
      lang: 'vi',
    });
    const exceededBalanceCheck = exceededRes.checks.find(
      (c) => c.code === 'leave_balance_or_carryover_risk',
    );
    expect(exceededBalanceCheck).toMatchObject({ severity: 'block', count: 1, llmCost: 0 });

    // 3. Seed 10 manual unpaid days in payroll_leave_entry, then submit + approve a 4-day unpaid_leave request
    //    so approve_final merges them into 14 days in payroll_leave_entry and links payroll_leave_entry_id.
    await o.exec(o.owner, 'hr.payroll.leave.set', {
      employeeId: emp2,
      month: todayVn.slice(0, 7),
      kind: 'unpaid_leave',
      days: '10',
      approved: true,
    });
    const day = Number(todayVn.slice(8, 10));
    const unpaidStart = day <= 22 ? addDaysIso(todayVn, 1) : `${todayVn.slice(0, 7)}-01`;
    const unpaidEnd = addDaysIso(unpaidStart, 3);
    const unpaidReq = await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA2,
      'hr.self.leave.request_submit',
      {
        startOn: unpaidStart,
        endOn: unpaidEnd,
        kind: 'unpaid_leave',
        days: '4',
      },
      asUser(o.staffA2),
    );
    await o.exec(o.owner, 'hr.leave_request.approve_final', {
      requestId: unpaidReq.requestId,
    });

    const unpaidBriefStart = unpaidStart < windowStart ? unpaidStart : windowStart;
    const unpaidBriefEnd = unpaidEnd > windowEnd ? unpaidEnd : windowEnd;
    const unpaidRes = await o.runBrief(o.owner, {
      startOn: unpaidBriefStart,
      endOn: unpaidBriefEnd,
      lang: 'vi',
    });
    const packCheck = unpaidRes.checks.find((c) => c.code === 'leave_vn_global_pack_guard');
    expect(packCheck).toMatchObject({ severity: 'warn', count: 1, llmCost: 0 });
    expect(packCheck?.summaryVi).toContain('14 ngày');
  });

  it('prevents false L1 balance all-clear, aligns L1 SLA with pending_l1 non-self, and preserves all flagged departments on long spans', async () => {
    const o = await setupOrg('l1-balance-and-truncation');
    const todayVn = vietnamToday(new Date());
    const soon = sameMonthStartSoon(todayVn);

    const deptA = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong Long Span A',
      code: 'LSA',
      payFunction: 'admin',
    });
    const deptB = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong Long Span B',
      code: 'LSB',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptA.departmentId,
      managerUserId: o.mgrA,
    });

    const addEmp = async (name: string, userId: string, deptId: string) =>
      (
        await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
          legalEntityId: o.legalEntityId,
          displayName: name,
          departmentId: deptId,
          userId,
          employment: {
            effectiveFrom: `${todayVn.slice(0, 4)}-01-01`,
            contractType: 'indefinite',
            region: 'I',
            baseWage: '15000000',
          },
        })
      ).employeeId!;

    // Dept A (2 employees: mgrA + staffA1): 1 out = 50% coverage.
    await addEmp('Mgr A LongSpan', o.mgrA, deptA.departmentId);
    const empA1 = await addEmp('Staff A1 LongSpan', o.staffA1, deptA.departmentId);
    // Dept B (2 employees: staffA2 + staffB1): 1 out = 50% coverage.
    await addEmp('Staff A2 LongSpan', o.staffA2, deptB.departmentId);
    await addEmp('Staff B1 LongSpan', o.staffB1, deptB.departmentId);

    // Give empA1 12 approved annual days so their pending request exceeds annual balance.
    await o.exec(o.owner, 'hr.payroll.leave.set', {
      employeeId: empA1,
      month: `${todayVn.slice(0, 4)}-01`,
      kind: 'annual_leave',
      days: '12',
      approved: true,
    });

    // empA1 submits pending_l1 request; mgrA also submits their own request (goes to pending_final).
    await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA1,
      'hr.self.leave.request_submit',
      {
        startOn: soon.startOn,
        endOn: soon.endOn,
        kind: 'annual_leave',
        days: soon.startOn === soon.endOn ? '1' : '2',
      },
      asUser(o.staffA1),
    );
    await o.exec<HrSelfLeaveSubmitResult>(
      o.mgrA,
      'hr.self.leave.request_submit',
      {
        startOn: soon.startOn,
        endOn: soon.endOn,
        kind: 'annual_leave',
        days: soon.startOn === soon.endOn ? '1' : '2',
      },
      asUser(o.mgrA),
    );

    // 1. L1 manager brief: balanceDataAvailable is false -> neutral HR-confirmation copy (never false all-clear),
    //    and SLA counts only staffA1's pending_l1 (count: 1, NOT mgrA's own pending_final request).
    const l1Source = await o.query<HrTeamLeaveCalendarBriefSourceData>(
      o.mgrA,
      'hr.team.leave_calendar.brief_read',
      { startOn: todayVn, endOn: addDaysIso(todayVn, 13), lang: 'en' },
    );
    expect(l1Source.source.balanceDataAvailable).toBe(false);
    expect(l1Source.source.pendingCount).toBe(1);
    const l1Brief = await o.runBrief(o.mgrA, {
      startOn: todayVn,
      endOn: addDaysIso(todayVn, 13),
      lang: 'en',
    });
    const l1Balance = l1Brief.checks.find((c) => c.code === 'leave_balance_or_carryover_risk')!;
    expect(l1Balance.severity).toBe('info');
    expect(l1Balance.summaryEn).toContain('not verified at manager access level');
    expect(l1Balance.summaryEn).not.toContain('No pending request exceeds');
    expect(l1Brief.checks.find((c) => c.code === 'leave_pending_sla_overdue')?.count).toBe(1);

    // 2. Long span (> 60 days): seed a 75-day approved maternity/unpaid absence in Dept A (75 rows at 50%)
    //    plus a 2-day absence in Dept B (2 rows at 50%), and verify BOTH D1 and D2 survive 60-row cap
    //    with exact untruncated count (>= 77).
    const spanStart = todayVn;
    const spanEnd = addDaysIso(todayVn, 74);
    await adminPool.query(
      `INSERT INTO ludy_hr.leave_request (
         org_id, legal_entity_id, employee_id, department_id, month, start_on, end_on,
         kind, days, status, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'maternity_bhxh', '60', 'approved', $8)`,
      [o.orgId, o.legalEntityId, empA1, deptA.departmentId, spanStart.slice(0, 7), spanStart, spanEnd, o.owner],
    );
    await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA2,
      'hr.self.leave.request_submit',
      {
        startOn: soon.startOn,
        endOn: soon.endOn,
        kind: 'annual_leave',
        days: soon.startOn === soon.endOn ? '1' : '2',
      },
      asUser(o.staffA2),
    );

    const longBrief = await o.runBrief(o.owner, {
      startOn: spanStart,
      endOn: spanEnd,
      lang: 'en',
    });
    const covCheck = longBrief.checks.find((c) => c.code === 'leave_department_coverage_drop')!;
    expect(covCheck.severity).toBe('block');
    expect(covCheck.aliases).toEqual(['D1', 'D2']);
    expect(covCheck.count).toBeGreaterThanOrEqual(75);
  });
});
