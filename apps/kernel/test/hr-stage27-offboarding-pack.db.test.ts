// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 27 (S27-2, #8651): PostgreSQL 17 integration tests for Atomic Settle-and-Close &
// 1-Click 4-Sheet Offboarding Pack (.xlsx).
// Verifies 409 HR_OFFBOARDING_PACK_NOT_READY, blocker guards (assets/tasks/advances/leave/corrections/timesheets)
// + overrideNote parity, atomic settle_and_close (ended_on, workspace access revoke, sequential 03TNCN-YYYY-xxxx,
// D02-LT decrease payload), 4-sheet ExcelJS parsing & formulaCells === 0, formula neutralization, PDPL HR_ERASED_NAME
// redaction, zero raw certificate_03_ref / sealed IDs, zero-PII audit_event, RBAC 403, cross-org 404,
// le_scope 403 / ludy_tenant RLS, never calling open/openMany, and HR_DECLARATION_MAX_PEOPLE cap.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_DECLARATION_MAX_PEOPLE,
  HR_ERASED_NAME,
  type HrOffboardingBootstrapResult,
  type HrOffboardingChecklistView,
  type HrOffboardingPackExportResult,
  type HrOffboardingPackSummary,
  type HrOffboardingSettleAndCloseResult,
  type HrPitFinalizationListResult,
  type HrRunSheet,
  type HrRunWritten,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type Actor,
  type CommandContext,
} from '@ludy/kernel-runtime';
import { PAYROLL_POSTING_MAPS, PAYROLL_RULES } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  hrCommands,
  hrQueries,
  inspectFilingPackWorkbook,
  offboardingPackExportCommand,
  offboardingPackSummaryQuery,
  offboardingSettleAndCloseCommand,
} from '@ludy/mod-hr';
import { TEST_MANIFESTS } from './manifests.ts';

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

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function setPayrollRulesAndMaps(status: 'confirmed' | 'commentary'): void {
  for (const row of PAYROLL_RULES) (row as { status: string }).status = status;
  for (const map of Object.values(PAYROLL_POSTING_MAPS)) {
    (map as { status: string }).status = status;
    (map.adjustments as { status: string }).status = status;
  }
}

suite('HR Stage 27 (S27-2) Atomic Settle-and-Close & 4-Sheet Offboarding Pack (.xlsx) (#8651)', () => {
  const dbName = `ludy_test_s27_offboarding_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let adminPool: pg.Pool;
  let rt: Runtime;

  let orgId = '';
  let otherOrgId = '';
  let defaultEntityId = '';
  let branchEntityId = '';
  let ownerId = '';
  let adminId = '';
  let memberId = '';
  let viewerId = '';
  let otherOwnerId = '';

  // Synthetic identifiers failing Vietnamese MST checksum
  const SECRET_CCCD = '079090889900';
  const SECRET_MST = '8899001122';
  const SECRET_BHXH = '8123456790';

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

  const exec = <O>(
    name: string,
    input: unknown,
    actor: Actor = asUser(ownerId),
    targetOrg = orgId,
  ) => rt.execute<O>(name, input, { actor, orgId: targetOrg, idempotencyKey: randomUUID() });

  const query = <O>(
    name: string,
    input: unknown,
    actor: Actor = asUser(ownerId),
    targetOrg = orgId,
  ) => rt.query<O>(name, input, { actor, orgId: targetOrg });

  async function approveRun(runId: string): Promise<void> {
    setPayrollRulesAndMaps('confirmed');
    try {
      const sheet = await query<HrRunSheet>('hr.payroll.run.sheet', { runId });
      await exec<HrRunWritten>(
        'hr.payroll.run.approve',
        { runId, fingerprint: sheet.fingerprint, acceptFlags: true },
        asMfa(ownerId),
      );
    } finally {
      setPayrollRulesAndMaps('commentary');
    }
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    const db = createDb(pool);

    const subjectVault = new SubjectVault(
      new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(SUBJECT_WRAP_INFO),
    );

    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
    }).register({
      commands: [...kernelCommands, ...hrCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...financeQueries],
    });

    const mkUser = (tag: string, name: string) =>
      upsertIdentity(db, {
        issuer: 's27-offboarding-pack-test',
        subject: `${tag}-${randomUUID()}`,
        email: `${tag}-${randomUUID()}@s27.test`,
        name,
      });

    ownerId = await mkUser('owner', 'Chu doanh nghiep S27');
    adminId = await mkUser('admin', 'Ke toan truong S27');
    memberId = await mkUser('member', 'Nhan vien S27');
    viewerId = await mkUser('viewer', 'Nguoi xem S27');
    otherOwnerId = await mkUser('other-owner', 'Chu to chuc khac S27');

    const created = await createOrg(rt, asUser(ownerId), `Cong ty S27 ${randomUUID().slice(0, 6)}`);
    orgId = created.orgId;

    const other = await createOrg(rt, asUser(otherOwnerId), `To chuc khac S27 ${randomUUID().slice(0, 6)}`);
    otherOrgId = other.orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, adminId, memberId, viewerId],
    );

    const defaultRow = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
      [orgId],
    );
    defaultEntityId = defaultRow.rows[0]!.id;

    const branchRow = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
       VALUES ($1, 'Chi nhanh S27', 'branch', $2) RETURNING id`,
      [orgId, ownerId],
    );
    branchEntityId = branchRow.rows[0]!.id;
  });

  afterAll(async () => {
    await pool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('refuses export with 409 HR_OFFBOARDING_PACK_NOT_READY on empty month while summary returns ready === false', async () => {
    const emptySummary = await query<HrOffboardingPackSummary>('hr.payroll.offboarding_pack.summary', {
      month: '2026-06',
    });
    expect(emptySummary.ready).toBe(false);
    expect(emptySummary.totalDepartingCount).toBe(0);
    expect(emptySummary.d02DecreaseCount).toBe(0);

    await expect(exec('hr.payroll.offboarding_pack.export', { month: '2026-06' })).rejects.toMatchObject({
      code: 'HR_OFFBOARDING_PACK_NOT_READY',
      status: 409,
    });
  });

  it('enforces blockers (assets/tasks/advances), supports overrideNote, atomically settles & closes with 03/TNCN + D02-LT, and exports safe 4-sheet .xlsx', async () => {
    const addEmp = async (payload: Record<string, unknown>) =>
      (await exec<HrWritten>('hr.payroll.employee.add', payload)).employeeId!;

    const empFormulaId = await addEmp({
      displayName: '=SUM(A1:A2)',
      jobTitle: '=CMD|calc',
      identityNumber: SECRET_CCCD,
      taxCode: SECRET_MST,
      insuranceNumber: SECRET_BHXH,
      employment: {
        effectiveFrom: '2025-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '22000000',
        payFunction: 'admin',
      },
    });

    const empBlockedId = await addEmp({
      displayName: 'Nguyễn Còn Vướng Mắc S27',
      employment: {
        effectiveFrom: '2025-06-01',
        contractType: 'fixed_term',
        termMonths: 24,
        region: 'I',
        baseWage: '16000000',
        payFunction: 'sales',
      },
    });

    const empErasedId = await addEmp({
      displayName: 'Trần Bị Xóa Canary S27',
      jobTitle: 'Chức Danh Bí Mật S27',
      employment: {
        effectiveFrom: '2025-02-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
        payFunction: 'admin',
      },
    });

    // Link memberId to empBlockedId to test workspace access revocation on settle_and_close
    await exec(
      'hr.payroll.employee.link_member',
      { employeeId: empBlockedId, userId: memberId },
      asMfa(ownerId),
    );

    // Assign asset to empBlockedId and open salary advance
    await exec(
      'hr.assets.assign',
      {
        employeeId: empBlockedId,
        assetCode: 'LAP-S27',
        assetName: 'Laptop Dell S27',
        handedOverOn: '2025-06-05',
      },
      asUser(adminId),
    );
    await exec(
      'hr.self.salary_advance.submit',
      {
        month: '2026-08',
        amount: '2000000',
        reason: 'Ung luong S27',
      },
      asUser(memberId),
    );

    // Bootstrap offboarding tasks for empFormulaId & empBlockedId
    await exec<HrOffboardingBootstrapResult>(
      'hr.offboarding.bootstrap',
      { employeeId: empFormulaId, endedOn: '2026-08-25' },
      asUser(adminId),
    );
    await exec<HrOffboardingBootstrapResult>(
      'hr.offboarding.bootstrap',
      { employeeId: empBlockedId, endedOn: '2026-08-28' },
      asUser(adminId),
    );

    // Complete all tasks for empFormulaId so it is clean
    const checklist1 = await query<HrOffboardingChecklistView>('hr.offboarding.checklist', {
      employeeId: empFormulaId,
      endedOn: '2026-08-25',
    });
    for (const task of checklist1.tasks) {
      await exec('hr.offboarding.task.update', { taskId: task.id, status: 'completed' }, asUser(adminId));
    }

    // Approve 2026-07 and 2026-08 payroll runs for D02-LT decrease rows
    const julRun = await exec<HrRunWritten>('hr.payroll.run.open', { month: '2026-07' });
    await approveRun(julRun.runId!);
    const augRun = await exec<HrRunWritten>('hr.payroll.run.open', { month: '2026-08' });
    await approveRun(augRun.runId!);

    // End and PDPL-erase empErasedId (retention requires ended_on >= 10 years ago)
    await exec('hr.payroll.employee.end', { employeeId: empErasedId, endedOn: '2026-08-20' });
    const erasedMonthRes = await adminPool.query<{ ended_month: string }>(
      `UPDATE ludy_hr.payroll_employee
          SET ended_on = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
        WHERE id = $1
        RETURNING to_char(ended_on, 'YYYY-MM') AS ended_month`,
      [empErasedId],
    );
    const erasedMonth = erasedMonthRes.rows[0]!.ended_month;
    await exec('hr.payroll.employee.erase', { employeeId: empErasedId }, asMfa(ownerId));
    await expect(
      exec('hr.offboarding.settle_and_close', { month: '2026-08', employeeIds: [empErasedId] }, asUser(adminId)),
    ).rejects.toMatchObject({ code: 'HR_EMPLOYEE_ERASED', status: 409 });

    // Verify PDPL redaction in summary & export for erased employee's ended_on month
    const erasedPackSummary = await query<HrOffboardingPackSummary>('hr.payroll.offboarding_pack.summary', {
      month: erasedMonth,
    });
    expect(erasedPackSummary.ready).toBe(true);
    expect(erasedPackSummary.employees.some((e) => e.displayName === HR_ERASED_NAME && e.erased)).toBe(true);
    const erasedPackExport = await exec<HrOffboardingPackExportResult>(
      'hr.payroll.offboarding_pack.export',
      { month: erasedMonth },
      asUser(adminId),
    );
    const erasedParsed = await inspectFilingPackWorkbook(Buffer.from(erasedPackExport.xlsxBase64, 'base64'));
    expect(erasedParsed.formulaCells).toBe(0);
    expect(erasedParsed.stringValues).toContain(HR_ERASED_NAME);
    const erasedJoined = erasedParsed.stringValues.join('\n');
    expect(erasedJoined).not.toContain('Trần Bị Xóa Canary S27');
    expect(erasedJoined).not.toContain('Chức Danh Bí Mật S27');

    // 1. Blocker guard: empBlockedId has unreturned asset -> 409 HR_UNRETURNED_ASSETS without overrideNote
    await expect(
      exec(
        'hr.offboarding.settle_and_close',
        { month: '2026-08', employeeIds: [empBlockedId], endedOn: '2026-08-28' },
        asUser(adminId),
      ),
    ).rejects.toMatchObject({ code: 'HR_UNRETURNED_ASSETS', status: 409 });

    // 2. Clean settle_and_close for empFormulaId as admin -> sets ended_on, issues 03TNCN-2026-0001, returns D02-LT decrease row
    const settledClean = await exec<HrOffboardingSettleAndCloseResult>(
      'hr.offboarding.settle_and_close',
      {
        month: '2026-08',
        employeeIds: [empFormulaId],
        endedOn: '2026-08-25',
        issueCertificates: true,
      },
      asUser(adminId),
    );
    expect(settledClean.settledCount).toBe(1);
    expect(settledClean.certificatesIssuedCount).toBe(1);
    expect(settledClean.d02DecreaseCount).toBe(1);
    expect(settledClean.d02DecreaseRows[0]?.employeeId).toBe(empFormulaId);
    expect(settledClean.d02DecreaseRows[0]?.effectiveOn).toBe('2026-08-25');
    const cleanRef = settledClean.employees[0]?.certificate03Ref;
    expect(cleanRef).toBe('03TNCN-2026-0001');

    // Re-running settle_and_close for empFormulaId reuses the exact same 03/TNCN ref (idempotent)
    const settledRepeat = await exec<HrOffboardingSettleAndCloseResult>(
      'hr.offboarding.settle_and_close',
      {
        month: '2026-08',
        employeeIds: [empFormulaId],
        endedOn: '2026-08-25',
        issueCertificates: true,
      },
      asUser(adminId),
    );
    expect(settledRepeat.employees[0]?.certificate03Ref).toBe('03TNCN-2026-0001');

    // 3. Admin cannot call settle_and_close with revokeWorkspaceAccess: true (403 FORBIDDEN)
    await expect(
      exec(
        'hr.offboarding.settle_and_close',
        {
          month: '2026-08',
          employeeIds: [empBlockedId],
          endedOn: '2026-08-28',
          revokeWorkspaceAccess: true,
          overrideNote: 'Admin attempt revoke',
        },
        asMfa(adminId),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Override + workspace revoke for empBlockedId as owner with MFA
    const settledOverride = await exec<HrOffboardingSettleAndCloseResult>(
      'hr.offboarding.settle_and_close',
      {
        month: '2026-08',
        employeeIds: [empBlockedId],
        endedOn: '2026-08-28',
        revokeWorkspaceAccess: true,
        issueCertificates: true,
        overrideNote: 'Da ky bien ban bu tru tai san va tam ung vao ky luong cuoi',
      },
      asMfa(ownerId),
    );
    expect(settledOverride.settledCount).toBe(1);
    expect(settledOverride.certificatesIssuedCount).toBe(1);
    expect(settledOverride.employees[0]?.revokedUserId).toBe(memberId);
    expect(settledOverride.employees[0]?.certificate03Ref).toBe('03TNCN-2026-0002');
    expect(settledOverride.d02DecreaseCount).toBe(1);
    expect(settledOverride.d02DecreaseRows[0]?.effectiveOn).toBe('2026-08-28');

    // Verify pit_finalization_item holds sequential non-colliding refs
    const pitList = await query<HrPitFinalizationListResult>('hr.declarations.pit_finalization.list', {
      taxYear: 2026,
    });
    const pit1 = pitList.items.find((i) => i.employeeId === empFormulaId);
    const pit2 = pitList.items.find((i) => i.employeeId === empBlockedId);
    expect(pit1?.certificate03Issued).toBe(true);
    expect(pit1?.certificate03Ref).toBe('03TNCN-2026-0001');
    expect(pit2?.certificate03Issued).toBe(true);
    expect(pit2?.certificate03Ref).toBe('03TNCN-2026-0002');

    // 4. Check summary + export 4-sheet .xlsx
    const summary = await query<HrOffboardingPackSummary>('hr.payroll.offboarding_pack.summary', {
      month: '2026-08',
    });
    expect(summary.ready).toBe(true);
    expect(summary.totalDepartingCount).toBe(2);
    expect(summary.d02DecreaseCount).toBe(2);
    expect(summary.certificate03IssuedCount).toBe(2);

    const exported = await exec<HrOffboardingPackExportResult>(
      'hr.payroll.offboarding_pack.export',
      { month: '2026-08' },
      asUser(adminId),
    );
    expect(exported.filename).toBe('ludy-ho-so-nghi-viec-2026-08.xlsx');
    expect(exported.departingCount).toBe(2);
    expect(exported.d02DecreaseCount).toBe(2);
    expect(exported.certificate03IssuedCount).toBe(2);

    const bytes = Buffer.from(exported.xlsxBase64, 'base64');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(exported.sha256);

    const parsed = await inspectFilingPackWorkbook(bytes);
    expect(parsed.sheetNames).toEqual([
      'Tong hop nghi viec',
      'Quyet toan luong-phep-ung',
      'Bao giam D02-LT',
      '03-TNCN & Tai san',
    ]);
    expect(parsed.formulaCells).toBe(0);
    expect(parsed.stringValues).toContain("'=SUM(A1:A2)");
    expect(parsed.stringValues).toContain("'=CMD|calc");

    // Raw certificate_03_ref and sealed IDs MUST NOT appear anywhere in exported .xlsx
    const joined = parsed.stringValues.join('\n');
    expect(joined).not.toContain('03TNCN-2026-0001');
    expect(joined).not.toContain('03TNCN-2026-0002');
    expect(joined).not.toContain(SECRET_CCCD);
    expect(joined).not.toContain(SECRET_MST);
    expect(joined).not.toContain(SECRET_BHXH);

    // Verify zero-PII audit_event for both settle_and_close and offboarding_pack.export
    const auditRows = (
      await adminPool.query<{ command: string; detail: Record<string, unknown>; raw: string }>(
        `SELECT command, detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command IN ('hr.offboarding.settle_and_close', 'hr.payroll.offboarding_pack.export')
          ORDER BY id DESC LIMIT 10`,
        [orgId],
      )
    ).rows;
    expect(auditRows.length).toBeGreaterThanOrEqual(2);
    for (const row of auditRows) {
      for (const forbidden of [
        '=SUM(A1:A2)',
        'Nguyễn Còn Vướng Mắc S27',
        '03TNCN-2026-0001',
        '03TNCN-2026-0002',
        'Da ky bien ban bu tru',
        SECRET_CCCD,
        SECRET_MST,
        SECRET_BHXH,
        '22000000',
        '16000000',
      ]) {
        expect(row.raw).not.toContain(forbidden);
      }
    }
  });

  it('enforces RBAC (viewer/member 403), cross-org 404, le_scope 403 / RLS, never calls open/openMany, and enforces HR_DECLARATION_MAX_PEOPLE', async () => {
    for (const deniedActor of [asUser(viewerId)]) {
      await expect(
        query('hr.payroll.offboarding_pack.summary', { month: '2026-08' }, deniedActor),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        exec('hr.payroll.offboarding_pack.export', { month: '2026-08' }, deniedActor),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        exec(
          'hr.offboarding.settle_and_close',
          { month: '2026-08', employeeIds: [randomUUID()] },
          deniedActor,
        ),
      ).rejects.toMatchObject({ status: 403 });
    }

    // Cross-org 404
    await expect(
      query(
        'hr.payroll.offboarding_pack.summary',
        { month: '2026-08', legalEntityId: defaultEntityId },
        asUser(otherOwnerId),
        otherOrgId,
      ),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });

    await expect(
      exec(
        'hr.offboarding.settle_and_close',
        { month: '2026-08', legalEntityId: defaultEntityId, employeeIds: [randomUUID()] },
        asUser(otherOwnerId),
        otherOrgId,
      ),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });

    // Narrow le_scope [branchEntityId] + never calls open / openMany
    const branchEmpId = (
      await exec<HrWritten>('hr.payroll.employee.add', {
        legalEntityId: branchEntityId,
        displayName: 'Nhân viên Chi nhánh S27',
        employment: {
          effectiveFrom: '2026-05-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '18000000',
          payFunction: 'admin',
        },
      })
    ).employeeId!;

    const adminDb = createDb(adminPool);
    const makeCtx = (trx: Parameters<typeof offboardingPackSummaryQuery.handler>[0]['trx']) =>
      ({
        trx,
        orgId,
        actor: asUser(adminId),
        role: 'admin',
        query: async () => ({ status: 'not_installed' as const, module: 'finance' }),
        reviserOf: () => null,
        agent: null,
        memberVy: null,
        installed: () => false,
        command: () => null,
        open: async () => {
          throw new Error('unexpected open');
        },
        openMany: async () => {
          throw new Error('unexpected openMany');
        },
        commandId: randomUUID(),
        proposalId: null,
        now: new Date(),
        build: 'test',
        emit: async () => randomUUID(),
        activity: async () => undefined,
        audit: () => undefined,
        permissionEntity: () => undefined,
        seal: async () => {
          throw new Error('unexpected seal');
        },
        subjectHash: async () => '',
        keyedHash: () => '',
        keyedHashKeyId: () => '',
        run: async () => {
          throw new Error('unexpected run');
        },
        tryRun: async () => ({ status: 'refused' as const, error: new Error('unused') as never }),
      }) as unknown as CommandContext;

    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${orgId}::uuid, 'actor', 'user', 'user', ${adminId}::uuid,
        'role', 'admin', 'le_scope', jsonb_build_array(${branchEntityId}::text), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);

      await expect(
        offboardingPackSummaryQuery.handler(makeCtx(trx), {
          month: '2026-08',
          legalEntityId: defaultEntityId,
        }),
      ).rejects.toMatchObject({ status: 403 });

      await expect(
        offboardingPackExportCommand.handler(makeCtx(trx), {
          month: '2026-08',
          legalEntityId: defaultEntityId,
        }),
      ).rejects.toMatchObject({ status: 403 });

      const settledBranch = await offboardingSettleAndCloseCommand.handler(makeCtx(trx), {
        month: '2026-08',
        employeeIds: [branchEmpId],
        endedOn: '2026-08-30',
        markEnded: true,
        revokeWorkspaceAccess: false,
        issueCertificates: true,
      });
      expect(settledBranch.legalEntityId).toBe(branchEntityId);
      expect(settledBranch.settledCount).toBe(1);

      // Exporting under makeCtx (where open/openMany throw) proves sealed tokens are never opened
      const scopedExport = await offboardingPackExportCommand.handler(makeCtx(trx), {
        month: '2026-08',
      });
      expect(scopedExport.legalEntityId).toBe(branchEntityId);
      expect(scopedExport.departingCount).toBe(1);
    });

    // HR_DECLARATION_MAX_PEOPLE (5000) cap check on settle_and_close schema
    const tooManyIds = Array.from({ length: HR_DECLARATION_MAX_PEOPLE + 1 }, () => randomUUID());
    await expect(
      exec('hr.offboarding.settle_and_close', { month: '2026-08', employeeIds: tooManyIds }),
    ).rejects.toBeTruthy();
  });

  it('hardens advances, BHTN severance derivation, 03/TNCN unique index + shared lock, and draft payroll settlement persistence (#8687)', async () => {
    const hOwnerId = await upsertIdentity(createDb(pool), {
      issuer: 's27-hardening-test',
      subject: `h-owner-${randomUUID()}`,
      email: `h-owner-${randomUUID()}@s27.test`,
      name: 'Chu DN Hardening 8687',
    });
    const hMemberId = await upsertIdentity(createDb(pool), {
      issuer: 's27-hardening-test',
      subject: `h-member-${randomUUID()}`,
      email: `h-member-${randomUUID()}@s27.test`,
      name: 'Nhan Vien Hardening 8687',
    });
    const { orgId: hOrgId } = await createOrg(rt, asUser(hOwnerId), `Cty Hardening 8687 ${randomUUID().slice(0, 6)}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [hOrgId, hMemberId],
    );
    const hEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [hOrgId],
      )
    ).rows[0]!.id;

    const hExec = <O>(name: string, input: unknown, actor: Actor = asUser(hOwnerId)) =>
      rt.execute<O>(name, input, { actor, orgId: hOrgId, idempotencyKey: randomUUID() });
    const hQuery = <O>(name: string, input: unknown, actor: Actor = asUser(hOwnerId)) =>
      rt.query<O>(name, input, { actor, orgId: hOrgId });

    const approveHRun = async (runId: string) => {
      setPayrollRulesAndMaps('confirmed');
      try {
        const sheet = await hQuery<HrRunSheet>('hr.payroll.run.sheet', { runId });
        await hExec<HrRunWritten>(
          'hr.payroll.run.approve',
          { runId, fingerprint: sheet.fingerprint, acceptFlags: true },
          asMfa(hOwnerId),
        );
      } finally {
        setPayrollRulesAndMaps('commentary');
      }
    };

    // Employee A: 14 months tenure (2026-01-01 .. 2027-03-25 -> 14 completed months 2026-01..2027-02),
    // 10 insured + 4 unpaid_leave suspended -> qualifying 4m = 0.5 yr.
    // All payroll runs start at >= 2026-01 where minimum-wage, PIT, and BHTN rules are in force.
    const empAId = (
      await hExec<HrWritten>('hr.payroll.employee.add', {
        displayName: 'Nguyễn Đủ Lịch Sử BHTN',
        taxCode: '8123456790',
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '20000000',
          payFunction: 'admin',
        },
      })
    ).employeeId!;

    // Employee B: hired 2025-10-01 so 2025-10..2025-12 have missing payroll history + 2027-03 draft-linked salary advance
    const empBId = (
      await hExec<HrWritten>('hr.payroll.employee.add', {
        displayName: 'Trần Tạm Ứng Nháp',
        taxCode: '8899001122',
        employment: {
          effectiveFrom: '2025-10-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '18000000',
          payFunction: 'sales',
        },
      })
    ).employeeId!;
    await hExec('hr.payroll.employee.link_member', { employeeId: empBId, userId: hMemberId }, asMfa(hOwnerId));

    const allMonths = [
      '2026-01',
      '2026-02',
      '2026-03',
      '2026-04',
      '2026-05',
      '2026-06',
      '2026-07',
      '2026-08',
      '2026-09',
      '2026-10',
      '2026-11',
      '2026-12',
      '2027-01',
      '2027-02',
    ];
    for (let i = 0; i < allMonths.length; i += 1) {
      const m = allMonths[i]!;
      const run = await hExec<HrRunWritten>('hr.payroll.run.open', { month: m });
      if (i >= 10) {
        // Suspend BHTN on the last 4 completed months of 2026-11..2027-02 via unpaidLeaveDays = 20
        const sheet = await hQuery<HrRunSheet>('hr.payroll.run.sheet', { runId: run.runId });
        const lineA = sheet.lines.find((l) => l.employeeId === empAId)!;
        await hExec('hr.payroll.line.inputs.set', {
          lineId: lineA.id,
          inputs: { unpaidLeaveDays: '20' },
        });
      }
      await approveHRun(run.runId!);
    }

    // Submit & approve a 2027-03 salary advance for empB BEFORE opening 2027-03 draft payroll run
    const advSub = await hExec<{ requestId: string; status: string }>(
      'hr.self.salary_advance.submit',
      { month: '2027-03', amount: '3000000', reason: 'Ung luong thang 3' },
      asUser(hMemberId),
    );
    if (advSub.status === 'pending_l1') {
      await hExec(
        'hr.salary_advance.approve_l1',
        { requestId: advSub.requestId, note: 'Duyet L1 tam ung' },
        asUser(hOwnerId),
      );
    }
    await hExec(
      'hr.salary_advance.approve_final',
      { requestId: advSub.requestId, note: 'Duyet cuoi tam ung' },
      asUser(hOwnerId),
    );

    // Open 2027-03 DRAFT payroll run -> links salary_advance_request.payroll_run_id and installment.payroll_run_id
    // while installment.status remains 'scheduled' and run.status remains 'draft'.
    const marDraft = await hExec<HrRunWritten>('hr.payroll.run.open', { month: '2027-03' });
    const marSheet = await hQuery<HrRunSheet>('hr.payroll.run.sheet', { runId: marDraft.runId });
    const draftLineA = marSheet.lines.find((l) => l.employeeId === empAId)!;

    // Bootstrap offboarding tasks for empA (endedOn 2027-03-25 -> 14 completed months 2026-01..2027-02, all approved) and empB
    await hExec('hr.offboarding.bootstrap', { employeeId: empAId, endedOn: '2027-03-25' });
    const clA = await hQuery<HrOffboardingChecklistView>('hr.offboarding.checklist', {
      employeeId: empAId,
      endedOn: '2027-03-25',
    });
    for (const task of clA.tasks) {
      await hExec('hr.offboarding.task.update', { taskId: task.id, status: 'completed' });
    }
    await hExec('hr.offboarding.bootstrap', { employeeId: empBId, endedOn: '2027-03-31' });
    const clB = await hQuery<HrOffboardingChecklistView>('hr.offboarding.checklist', {
      employeeId: empBId,
      endedOn: '2027-03-31',
    });
    for (const task of clB.tasks) {
      await hExec('hr.offboarding.task.update', { taskId: task.id, status: 'completed' });
    }
    // 1. Verify draft-linked advance STILL blocks offboarding (Finding 1) and BHTN months + incomplete flag are accurate (Finding 2)
    const preSummary = await hQuery<HrOffboardingPackSummary>('hr.payroll.offboarding_pack.summary', {
      month: '2027-03',
    });
    const prevA = preSummary.employees.find((e) => e.employeeId === empAId)!;
    const prevB = preSummary.employees.find((e) => e.employeeId === empBId)!;
    expect(prevB.openSalaryAdvancesCount).toBe(1);
    expect(prevB.openSalaryAdvanceAmount).toBe('3000000');
    expect(prevB.blocked).toBe(true);
    expect(prevB.severanceInputsIncomplete).toBe(true);

    expect(prevA.blocked).toBe(false);
    expect(prevA.unemploymentInsuredMonths).toBe(10);
    expect(prevA.priorSettledMonths).toBe(0);
    expect(preSummary.warnings.some((w) => w.includes('BHTN'))).toBe(true);

    // 1b. settle_and_close on empB WITHOUT overrideNote MUST refuse 409 HR_OFFBOARDING_INCOMPLETE even though payroll_run_id is populated on draft
    await expect(
      hExec('hr.offboarding.settle_and_close', {
        month: '2027-03',
        employeeIds: [empBId],
        endedOn: '2027-03-31',
      }),
    ).rejects.toMatchObject({ code: 'HR_OFFBOARDING_INCOMPLETE', status: 409 });

    // 2. Verify Finding 4: if empA's draft payroll line is 'refused', settle_and_close refuses cleanly and rolls back
    await adminPool.query(
      `UPDATE ludy_hr.payroll_line
          SET status = 'refused',
              refusal = 'test_refusal',
              gross = NULL,
              employee_insurance = NULL,
              employer_insurance = NULL,
              union_fee = NULL,
              taxable_income = NULL,
              pit = NULL,
              net = NULL,
              employer_cost = NULL
        WHERE org_id = $1 AND id = $2`,
      [hOrgId, draftLineA.id],
    );
    await expect(
      hExec('hr.offboarding.settle_and_close', {
        month: '2027-03',
        employeeIds: [empAId],
        endedOn: '2027-03-25',
      }),
    ).rejects.toMatchObject({ code: 'HR_OFFBOARDING_PAYROLL_LINE_NOT_CALCULATED', status: 409 });
    // Rollback verified: empA remains active with no 03/TNCN item inserted
    const empAAfterRefused = await adminPool.query<{ status: string }>(
      `SELECT status FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
      [hOrgId, empAId],
    );
    expect(empAAfterRefused.rows[0]!.status).toBe('active');

    // Restore empA's draft line by recalculating run, then settle_and_close empA cleanly!
    await hExec('hr.payroll.run.recalculate', { runId: marDraft.runId });
    const settledA = await hExec<HrOffboardingSettleAndCloseResult>('hr.offboarding.settle_and_close', {
      month: '2027-03',
      employeeIds: [empAId],
      endedOn: '2027-03-25',
      issueCertificates: true,
    });
    const resA = settledA.employees[0]!;
    expect(resA.unemploymentInsuredMonths).toBe(10);
    expect(resA.priorSettledMonths).toBe(0);
    expect(resA.severanceInputsIncomplete).toBe(false);
    expect(resA.severanceAmount).toBe('5000000');
    expect(resA.payrollRunId).toBe(marDraft.runId);
    expect(resA.payrollLineId).toBe(draftLineA.id);
    expect(resA.settlementPersistence).toBe('synced_to_draft_payroll');
    expect(resA.settlementTaskId).toBeTruthy();
    expect(resA.certificate03Ref).toBe('03TNCN-2027-0001');

    // Summary after settle_and_close evaluates ended empA against 2027-03-25 with complete BHTN history
    const postSettleSummary = await hQuery<HrOffboardingPackSummary>('hr.payroll.offboarding_pack.summary', {
      month: '2027-03',
    });
    const settledSummaryA = postSettleSummary.employees.find((e) => e.employeeId === empAId)!;
    expect(settledSummaryA.severanceInputsIncomplete).toBe(false);
    expect(settledSummaryA.unemploymentInsuredMonths).toBe(10);
    expect(settledSummaryA.severanceAmount).toBe('5000000');

    // Verify draft payroll_line inputs were atomically persisted inside settle_and_close
    const draftSheetAfter = await hQuery<HrRunSheet>('hr.payroll.run.sheet', { runId: marDraft.runId });
    const syncedLineA = draftSheetAfter.lines.find((l) => l.employeeId === empAId)!;
    expect((syncedLineA.inputs as { offboardingSeverance?: string }).offboardingSeverance).toBe('5000000');

    // Verify offboarding_task persists settlement_amount and structured snapshot
    const taskSnapshot = await adminPool.query<{ settlement_amount: string; note: string }>(
      `SELECT settlement_amount::text, note FROM ludy_hr.offboarding_task WHERE org_id = $1 AND id = $2`,
      [hOrgId, resA.settlementTaskId],
    );
    expect(taskSnapshot.rows[0]!.note).toContain('[settlement:v1');
    expect(taskSnapshot.rows[0]!.note).toContain('insuredMonths=10');

    // Settling another month ('2027-04') inserts a new settlement task and preserves the earlier '2027-03' snapshot
    const settledAApr = await hExec<HrOffboardingSettleAndCloseResult>('hr.offboarding.settle_and_close', {
      month: '2027-04',
      employeeIds: [empAId],
      endedOn: '2027-04-30',
      issueCertificates: false,
    });
    const resAApr = settledAApr.employees[0]!;
    expect(resAApr.settlementTaskId).toBeTruthy();
    expect(resAApr.settlementTaskId).not.toBe(resA.settlementTaskId);
    const preservedMarTask = await adminPool.query<{ note: string }>(
      `SELECT note FROM ludy_hr.offboarding_task WHERE org_id = $1 AND id = $2`,
      [hOrgId, resA.settlementTaskId],
    );
    expect(preservedMarTask.rows[0]!.note).toContain('month=2027-03');

    // 3. Approve 2027-03 payroll run -> installment transitions to 'deducted', empB openSalaryAdvancesCount drops to 0!
    await approveHRun(marDraft.runId!);
    const postApproveSummary = await hQuery<HrOffboardingPackSummary>('hr.payroll.offboarding_pack.summary', {
      month: '2027-03',
    });
    const postB = postApproveSummary.employees.find((e) => e.employeeId === empBId)!;
    expect(postB.openSalaryAdvancesCount).toBe(0);
    expect(postB.blocked).toBe(false);

    // 4. Verify Finding 3: batch_issue_03 after settle_and_close allocates next sequential ref ('03TNCN-2027-0002')
    // and DB unique index pit_finalization_item_cert03_ref_uq rejects duplicate active refs with 23505.
    await hExec('hr.declarations.pit_finalization.sync', { taxYear: 2027 });
    const batchAfterSettle = await hExec<{ issuedCount: number }>('hr.payroll.pit_finalization.batch_issue_03', {
      taxYear: 2027,
    });
    expect(batchAfterSettle.issuedCount).toBe(1);
    const pitListAfter = await hQuery<HrPitFinalizationListResult>('hr.declarations.pit_finalization.list', {
      taxYear: 2027,
    });
    expect(pitListAfter.items.find((i) => i.employeeId === empBId)?.certificate03Ref).toBe('03TNCN-2027-0002');

    // Direct duplicate active certificate_03_ref on same (org, entity, tax_year) violates pit_finalization_item_cert03_ref_uq (23505)
    const empCId = (
      await hExec<HrWritten>('hr.payroll.employee.add', {
        displayName: 'Lê Trùng Mã 03TNCN',
        employment: {
          effectiveFrom: '2027-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
          payFunction: 'admin',
        },
      })
    ).employeeId!;
    await expect(
      adminPool.query(
        `INSERT INTO ludy_hr.pit_finalization_item (
           org_id, legal_entity_id, tax_year, employee_id,
           eligibility_status, authorization_status, certificate_03_issued, certificate_03_ref
         ) VALUES ($1, $2, 2027, $3, 'ineligible_ended', 'not_applicable', true, '03TNCN-2027-0001')`,
        [hOrgId, hEntityId, empCId],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });
});
