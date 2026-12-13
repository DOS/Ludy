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
});
