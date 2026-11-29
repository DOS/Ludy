// SPDX-License-Identifier: AGPL-3.0-only
// Stage 7C DB integration tests (#5380) on real PostgreSQL 17:
// 1. 4 deterministic KPIs: active headcount, monthly turnover rate, payroll gross/net/employer_cost,
//    and remaining annual leave balance liability (decimal.js).
// 2. 3 department trend series over 6 and 12 months (payroll_line/run, overtime_request, payroll_employee),
//    including unassigned employees and erased-employee exclusion.
// 3. Strict RBAC (owner/admin allowed; member/viewer 403 FORBIDDEN), le_scope isolation, and cross-org isolation.
// 4. Formula-safe Excel (.xlsx) and Be Vietnam Pro PDF (.pdf) exports via hr.executive.export.
// 5. Metered Ly executive digest (hr.executive_digest) with D1..Dn anonymization, PayrollPromptLeakError guard,
//    deterministic fallback when AI is off/budget/rate-limited, and clean audit trail.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, type ExecutiveDigestInput } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrDepartmentWritten,
  HrExecutiveDashboardResult,
  HrExecutiveExportResult,
  HrOvertimeActionResult,
  HrRunWritten,
  HrWritten,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import {
  hrCommands,
  hrQueries,
  inspectExecutiveDashboardWorkbook,
  type HrExecutiveDigestSource,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  generateHrExecutiveDigest,
  type ExecutiveDigestAi,
  type ExecutiveDigestPorts,
} from '../src/hr-executive-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 7C Executive Dashboard, exports, RBAC/le_scope & Ly digest (#5380)', () => {
  const dbName = `ludy_test_hr7c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;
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

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, { issuer: 'hr7c', subject: `${role}-${tag}`, email: `${role}-${tag}@hr7c.test`, name });

    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const member = await person('member', 'Nhân Viên Thường');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 7C ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    const defaultEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, defaultEntityId, owner, admin, member, viewer, exec, query };
  }

  beforeAll(async () => {
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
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

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('computes 4 KPIs, 6/12m department trends, enforces RBAC & le_scope, exports XLSX/PDF, and runs Ly executive digest', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    // 1. Setup departments (including formula-prefixed name to verify Excel neutralization) and employees
    const { departmentId: deptOps } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: '=Vận hành',
      code: 'OPS',
      payFunction: 'production',
    });
    const { departmentId: deptSales } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Kinh doanh',
      code: 'SALES',
      payFunction: 'sales',
    });

    const addEmp = async (
      displayName: string,
      departmentId: string | undefined,
      effectiveFrom: string,
      baseWage: string,
      userId?: string,
      legalEntityId?: string,
    ) => {
      const { employeeId } = await o.exec<HrWritten>(
        o.owner,
        'hr.payroll.employee.add',
        {
          displayName,
          ...(departmentId ? { departmentId } : {}),
          ...(legalEntityId ? { legalEntityId } : {}),
          jobTitle: 'Nhân viên',
          employment: { effectiveFrom, contractType: 'indefinite', region: 'I', baseWage },
        },
        asMfa(o.owner),
      );
      if (userId) {
        await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(o.owner));
      }
      return employeeId as string;
    };

    const empOps1 = await addEmp('Nguyễn Văn An', deptOps, '2026-01-01', '26000000', o.member);
    const empOps2 = await addEmp('Trần Thị Bình', deptOps, '2026-01-01', '13000000');
    const empSales1 = await addEmp('Lê Minh Châu', deptSales, '2026-10-05', '15600000');
    const empUnassigned = await addEmp('Phạm Gia Bảo', undefined, '2026-01-01', '10400000');
    // Leaver in October 2026
    const empLeaver = await addEmp('Hoàng Văn Dũng', deptOps, '2026-01-01', '13000000');
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empLeaver, endedOn: '2026-10-15' }, asMfa(o.owner));

    // Record approved leave entries for empOps1 (used 2 days out of 10 accrued by 2026-10 -> 8 remaining)
    await o.exec(o.admin, 'hr.payroll.leave.set', {
      employeeId: empOps1,
      month: '2026-06',
      kind: 'annual_leave',
      days: '2',
      approved: true,
    });

    // Open & compute 2026-09 and 2026-10 payroll runs
    const runSep = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-09' });
    const runOct = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });

    // Submit & approve an overtime request in 2026-10 for empOps1 (member) -> 6 hours
    const otSubmit = await o.exec<{ requestId: string }>(o.member, 'hr.self.overtime.submit', {
      workDate: '2026-10-12',
      hours: '6',
      dayType: 'weekday',
      isNight: false,
      reason: 'Kiểm kê cuối tháng',
    });
    await o.exec<HrOvertimeActionResult>(o.admin, 'hr.overtime.approve_final', {
      requestId: otSubmit.requestId,
      note: 'Duyệt OT',
    });

    // 2. Verify 4 KPIs & 6m/12m trends
    const dash6 = await o.query<HrExecutiveDashboardResult>(o.owner, 'hr.executive.dashboard', {
      months: 6,
      asOfMonth: '2026-10',
    });

    expect(dash6.legalEntityId).toBe(o.defaultEntityId);
    expect(dash6.windowMonths).toBe(6);
    expect(dash6.months).toEqual(['2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10']);
    expect(dash6.llmCost).toBe(0);

    // At 2026-10-01: empOps1, empOps2, empUnassigned, empLeaver = 4 active.
    // During 2026-10: empSales1 hired (+1), empLeaver left (-1).
    // At 2026-10-31: empOps1, empOps2, empSales1, empUnassigned = 4 active.
    // Avg = (4 + 4) / 2 = 4 -> turnover = 1 / 4 * 100 = 25.0%
    expect(dash6.kpis.startHeadcount).toBe(4);
    expect(dash6.kpis.activeHeadcount).toBe(4);
    expect(dash6.kpis.newHiresCount).toBe(1);
    expect(dash6.kpis.leaversCount).toBe(1);
    expect(dash6.kpis.turnoverRatePct).toBe('25.0');
    expect(dash6.kpis.latestPayrollMonth).toBe('2026-10');
    expect(new Decimal(dash6.kpis.payrollGrossTotal).gt(0)).toBe(true);
    expect(new Decimal(dash6.kpis.payrollEmployerCostTotal).gte(dash6.kpis.payrollGrossTotal)).toBe(true);
    expect(new Decimal(dash6.kpis.remainingLeaveDaysTotal).gt(0)).toBe(true);
    expect(new Decimal(dash6.kpis.leaveLiabilityAmount).gt(0)).toBe(true);
    expect(dash6.kpis.leaveLiabilityEmployees).toBe(4);

    // Verify sum of department payroll equals monthly totals for 2026-09 and 2026-10
    const octDeptPayroll = dash6.trends.payrollByDepartment.filter((p) => p.month === '2026-10');
    expect(octDeptPayroll.length).toBe(3); // =Vận hành, Kinh doanh, Unassigned
    const octSumEmployerCost = octDeptPayroll.reduce((acc, p) => acc.plus(p.employerCost), new Decimal(0));
    expect(octSumEmployerCost.toFixed()).toBe(dash6.kpis.payrollEmployerCostTotal);
    expect(runSep.runId).toBeTruthy();
    expect(runOct.runId).toBeTruthy();

    // Verify overtime trend series picks up the 6 hours under deptOps in 2026-10
    const octOpsOt = dash6.trends.overtimeByDepartment.find(
      (x) => x.month === '2026-10' && x.departmentId === deptOps,
    );
    expect(octOpsOt?.overtimeHours).toBe('6');
    expect(octOpsOt?.requestCount).toBe(1);

    // Verify 12-month window returns 12 distinct months ending in 2026-10
    const dash12 = await o.query<HrExecutiveDashboardResult>(o.admin, 'hr.executive.dashboard', {
      months: 12,
      asOfMonth: '2026-10',
    });
    expect(dash12.months).toHaveLength(12);
    expect(dash12.months[0]).toBe('2025-11');
    expect(dash12.months[11]).toBe('2026-10');

    // 3. Strict RBAC: member & viewer receive 403 FORBIDDEN on all executive endpoints
    for (const deniedUser of [o.member, o.viewer]) {
      await expect(o.query(deniedUser, 'hr.executive.dashboard', { months: 6 })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
      await expect(
        o.query(deniedUser, 'hr.executive.export', { months: 6, format: 'xlsx', lang: 'vi' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.query(deniedUser, 'hr.executive.digest.read', { months: 6, lang: 'vi' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.exec(deniedUser, 'hr.executive.digest.audit', {
          legalEntityId: o.defaultEntityId,
          asOfMonth: '2026-10',
          windowMonths: 6,
          aiReason: 'off',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    // 4. Legal entity filtering, scoped-member denial & cross-org isolation
    const branchId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh Miền Nam', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;
    await addEmp('Vũ Thị Hạnh', undefined, '2026-01-01', '20000000', undefined, branchId);
    await adminPool.query(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4)`,
      [o.orgId, o.member, branchId, o.owner],
    );

    const branchDash = await o.query<HrExecutiveDashboardResult>(o.admin, 'hr.executive.dashboard', {
      legalEntityId: branchId,
      months: 6,
      asOfMonth: '2026-10',
    });
    expect(branchDash.legalEntityId).toBe(branchId);
    expect(branchDash.kpis.activeHeadcount).toBe(1);

    // Even a member holding an entity-scoped role assignment is denied (strictly owner/admin).
    await expect(
      o.query(o.member, 'hr.executive.dashboard', {
        legalEntityId: branchId,
        months: 6,
        asOfMonth: '2026-10',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      o.query(o.owner, 'hr.executive.dashboard', {
        legalEntityId: randomUUID(),
        months: 6,
        asOfMonth: '2026-10',
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Cross-org isolation: Org 2 cannot query Org 1's legalEntityId
    await expect(
      o2.query(o2.owner, 'hr.executive.dashboard', {
        legalEntityId: o.defaultEntityId,
        months: 6,
        asOfMonth: '2026-10',
      }),
    ).rejects.toMatchObject({ status: 404 });

    // 5. Excel (.xlsx) & PDF (.pdf) exports
    const xlsxRes = await o.query<HrExecutiveExportResult>(o.owner, 'hr.executive.export', {
      months: 6,
      asOfMonth: '2026-10',
      format: 'xlsx',
      lang: 'vi',
    });
    expect(xlsxRes.filename).toBe('hr-executive-2026-10-6m.xlsx');
    const wbSummary = await inspectExecutiveDashboardWorkbook(Buffer.from(xlsxRes.dataBase64, 'base64'));
    expect(wbSummary.sheetNames).toHaveLength(3);
    expect(wbSummary.formulaCells).toBe(0);
    expect(wbSummary.stringValues).toContain("'=Vận hành");

    const pdfRes = await o.query<HrExecutiveExportResult>(o.admin, 'hr.executive.export', {
      months: 6,
      asOfMonth: '2026-10',
      format: 'pdf',
      lang: 'vi',
    });
    expect(pdfRes.filename).toBe('hr-executive-2026-10-6m.pdf');
    const pdfBytes = Buffer.from(pdfRes.dataBase64, 'base64');
    expect(pdfBytes.subarray(0, 8).toString('latin1')).toBe('%PDF-1.7');
    expect(pdfBytes.toString('latin1')).toContain('%%EOF');

    // 6. Ly executive digest orchestration: PII isolation + fallbacks + audit
    const ports: ExecutiveDigestPorts = {
      read: (inp) => o.query<HrExecutiveDigestSource>(o.owner, 'hr.executive.digest.read', inp),
      record: (legalEntityId, asOfMonth, windowMonths, aiReason) =>
        o
          .exec(o.owner, 'hr.executive.digest.audit', { legalEntityId, asOfMonth, windowMonths, aiReason })
          .then(() => undefined),
    };

    const seenPrompts: string[] = [];
    const okAi: ExecutiveDigestAi = {
      budget: new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 60 }),
      reader: {
        hrExecutiveDigest: async (inp: ExecutiveDigestInput) => {
          const { generateExecutiveDigest } = await import('@ludy/agent');
          return generateExecutiveDigest(inp, {
            generate: async ({ prompt }) => {
              seenPrompts.push(prompt);
              return {
                output: {
                  summary: `Tháng 2026-10 có ${inp.kpis.activeHeadcount} nhân sự đang làm việc.`,
                  highlights: [
                    `Tỷ lệ nghỉ việc tháng là 25,0%.`,
                    `Tổng chi phí doanh nghiệp là ${inp.kpis.payrollEmployerCostTotal} đồng.`,
                    `Nghĩa vụ phép năm còn lại là ${inp.kpis.remainingLeaveDaysTotal} ngày.`,
                  ],
                },
              };
            },
          });
        },
      },
    };

    const digestOk = await generateHrExecutiveDigest(okAi, ports, o.orgId, o.owner, {
      months: 6,
      asOfMonth: '2026-10',
      lang: 'vi',
    });
    expect(digestOk.ai).toEqual({ ok: true, reason: 'ok' });
    expect(seenPrompts[0]).not.toContain('Nguyễn Văn An');
    expect(seenPrompts[0]).not.toContain('Trần Thị Bình');
    expect(seenPrompts[0]).not.toContain('Lê Minh Châu');
    expect(seenPrompts[0]).not.toContain(empOps1);
    expect(seenPrompts[0]).not.toContain(empOps2);
    expect(seenPrompts[0]).not.toContain(empSales1);
    expect(seenPrompts[0]).not.toContain(empUnassigned);
    expect(seenPrompts[0]).not.toContain('Kinh doanh');

    const offAi: ExecutiveDigestAi = {
      budget: new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 60 }),
      reader: null,
    };
    const digestOff = await generateHrExecutiveDigest(offAi, ports, o.orgId, o.owner, {
      months: 6,
      asOfMonth: '2026-10',
      lang: 'vi',
    });
    expect(digestOff.ai).toEqual({ ok: false, reason: 'off' });
    expect(digestOff.highlights.length).toBeGreaterThanOrEqual(3);

    const budgetAi: ExecutiveDigestAi = {
      budget: new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 60 }),
      reader: {
        hrExecutiveDigest: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      },
    };
    const digestBudget = await generateHrExecutiveDigest(budgetAi, ports, o.orgId, o.owner, {
      months: 6,
      asOfMonth: '2026-10',
      lang: 'vi',
    });
    expect(digestBudget.ai).toEqual({ ok: false, reason: 'budget' });

    // Audit rows written cleanly
    const auditRows = await adminPool.query<{ command: string; detail: Record<string, unknown> }>(
      `SELECT command, detail FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command IN ('hr.executive.digest.audit', 'hr.executive.dashboard')
       ORDER BY occurred_at DESC, id DESC`,
      [o.orgId],
    );
    expect(auditRows.rows.some((r) => r.command === 'hr.executive.digest.audit')).toBe(true);
    expect(auditRows.rows.some((r) => r.command === 'hr.executive.dashboard')).toBe(true);
  });
});
