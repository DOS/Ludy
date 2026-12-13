// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 26 (S26-2, #8609): PostgreSQL 17 integration tests for 1-Click BHXH Dossier Pack (.xlsx).
// Verifies 409 HR_BHXH_PACK_NOT_READY, 4-sheet ExcelJS parsing & formulaCells === 0, formula neutralization,
// PDPL HR_ERASED_NAME redaction, absence of sealed BHXH/CCCD/MST, TK1-TS 'Co so BHXH'/'Chua co so BHXH',
// TT133 (3385) & TT99 (3386) GL 338x parity, C12 variance sheet, zero-PII audit_event,
// RBAC 403, cross-org 404, le_scope 403 / ludy_tenant RLS, never calls open/openMany, and HR_DECLARATION_MAX_PEOPLE cap.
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
  type HrBhxhPackExportResult,
  type HrBhxhPackSummary,
  type HrC12SaveResult,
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
import { PAYROLL_POSTING_MAPS, PAYROLL_RULES, money } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  bhxhPackExportCommand,
  bhxhPackSummaryQuery,
  hrCommands,
  hrQueries,
  inspectFilingPackWorkbook,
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

suite('HR Stage 26 (S26-2) 1-Click BHXH Dossier Pack (.xlsx) (#8609)', () => {
  const dbName = `ludy_test_s26_bhxh_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  let empFormulaWithBhxhId = '';
  let empMissingBhxhId = '';
  let empErasedId = '';

  const SECRET_BHXH_NO = '7920901122';
  const SECRET_CCCD = '079090555666';
  const SECRET_MST = '8811223344';
  const SECRET_C12_FILENAME = 'c12-secret-filename-2026-08.csv';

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

  async function postPayrollRunToGl(runId: string): Promise<void> {
    setPayrollRulesAndMaps('confirmed');
    try {
      const prop = await exec<{ proposalId: string }>(
        'kernel.proposal.request',
        { command: 'finance.payroll_posting.record', input: { runId } },
        asUser(adminId),
      );
      const detail = await query<{ revision: number }>('kernel.inbox.get', { id: prop.proposalId }, asUser(ownerId));
      await exec(
        'kernel.proposal.approve',
        { id: prop.proposalId, revision: detail.revision },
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
        issuer: 's26-bhxh-pack-test',
        subject: `${tag}-${randomUUID()}`,
        email: `${tag}-${randomUUID()}@s26.test`,
        name,
      });

    ownerId = await mkUser('owner', 'Chu doanh nghiep S26');
    adminId = await mkUser('admin', 'Ke toan truong S26');
    memberId = await mkUser('member', 'Nhan vien S26');
    viewerId = await mkUser('viewer', 'Nguoi xem S26');
    otherOwnerId = await mkUser('other-owner', 'Chu to chuc khac S26');

    const created = await createOrg(rt, asUser(ownerId), `Cong ty S26 ${randomUUID().slice(0, 6)}`);
    orgId = created.orgId;

    const other = await createOrg(rt, asUser(otherOwnerId), `To chuc khac S26 ${randomUUID().slice(0, 6)}`);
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
       VALUES ($1, 'Chi nhanh TT99 S26', 'branch', $2) RETURNING id`,
      [orgId, ownerId],
    );
    branchEntityId = branchRow.rows[0]!.id;

    await adminPool.query(
      `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
       VALUES ($1, $2, 'tt99', '2026.1', '2026-01-01')`,
      [orgId, branchEntityId],
    );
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

  it('refuses export with 409 HR_BHXH_PACK_NOT_READY on unapproved empty month while summary returns ready === false', async () => {
    const emptySummary = await query<HrBhxhPackSummary>('hr.payroll.bhxh_pack.summary', { month: '2026-06' });
    expect(emptySummary.ready).toBe(false);
    expect(emptySummary.approvedRunCount).toBe(0);
    expect(emptySummary.d02MovementCount).toBe(0);
    expect(emptySummary.tk1tsTotalCount).toBe(0);

    await expect(exec('hr.payroll.bhxh_pack.export', { month: '2026-06' })).rejects.toMatchObject({
      code: 'HR_BHXH_PACK_NOT_READY',
      status: 409,
    });
  });

  it('verifies 4-sheet .xlsx, TT133 338x GL parity, TK1-TS readiness, C12 diff sheet, PDPL redaction, formula neutralization, and zero-PII audit', async () => {
    const addEmp = async (payload: Record<string, unknown>) =>
      (await exec<HrWritten>('hr.payroll.employee.add', payload)).employeeId!;

    empFormulaWithBhxhId = await addEmp({
      displayName: '=SUM(A1:A2)',
      jobTitle: '=CMD|calc',
      identityNumber: SECRET_CCCD,
      insuranceNumber: SECRET_BHXH_NO,
      taxCode: SECRET_MST,
      employment: {
        effectiveFrom: '2026-07-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '16000000',
        payFunction: 'admin',
      },
    });
    // Raise baseWage in 2026-08 so D02-LT lists an adjust movement
    await exec('hr.payroll.employment.add', {
      employeeId: empFormulaWithBhxhId,
      effectiveFrom: '2026-08-01',
      contractType: 'indefinite',
      region: 'I',
      baseWage: '22000000',
      payFunction: 'admin',
    });

    empMissingBhxhId = await addEmp({
      displayName: 'Nguyễn Thiếu Sổ S26',
      employment: {
        effectiveFrom: '2026-08-05',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        baseWage: '18000000',
        payFunction: 'sales',
      },
    });

    empErasedId = await addEmp({
      displayName: 'Trần Bị Xóa Canary S26',
      jobTitle: 'Chức Danh Bí Mật S26',
      employment: {
        effectiveFrom: '2026-07-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '14000000',
        payFunction: 'admin',
      },
    });

    const julRun = await exec<HrRunWritten>('hr.payroll.run.open', { month: '2026-07' });
    await approveRun(julRun.runId!);
    await postPayrollRunToGl(julRun.runId!);

    const augRun = await exec<HrRunWritten>('hr.payroll.run.open', { month: '2026-08' });
    await approveRun(augRun.runId!);
    await postPayrollRunToGl(augRun.runId!);

    // Save & confirm a C12 reconciliation CSV with a wage mismatch for empMissingBhxhId and a row for empErasedId
    // (avoid formula-prefixed text in CSV input since hr.declaration.c12.save rejects formulas; employee display_name
    // on DB still holds '=SUM(A1:A2)' so Sheet 2/3/4 verify formula neutralization on export).
    const c12Csv = [
      'Mã NV,Họ và tên,Mức đóng BHXH,NLĐ đóng,Đơn vị đóng',
      `${empFormulaWithBhxhId},Nhân viên Công thức S26,22000000,2310000,4730000`,
      `${empMissingBhxhId},Nguyễn Thiếu Sổ S26,15000000,1575000,3225000`,
      `${empErasedId},Trần Bị Xóa Canary S26,14000000,1470000,3010000`,
    ].join('\n');

    const c12Saved = await exec<HrC12SaveResult>(
      'hr.declaration.c12.save',
      {
        periodMonth: '2026-08',
        fileType: 'csv',
        fileName: SECRET_C12_FILENAME,
        csvText: c12Csv,
      },
      asUser(adminId),
    );
    await exec('hr.declaration.c12.confirm', { reconcileId: c12Saved.reconcile.id }, asUser(adminId));

    // End and PDPL-erase empErasedId
    await exec('hr.payroll.employee.end', { employeeId: empErasedId, endedOn: '2026-08-20' });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET ended_on = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
        WHERE id = $1`,
      [empErasedId],
    );
    await exec('hr.payroll.employee.erase', { employeeId: empErasedId }, asMfa(ownerId));

    const summary = await query<HrBhxhPackSummary>('hr.payroll.bhxh_pack.summary', { month: '2026-08' });
    expect(summary.ready).toBe(true);
    expect(summary.regime).toBe('tt133');
    expect(summary.approvedRunCount).toBe(1);
    expect(summary.glAvailable).toBe(true);
    expect(summary.glAllMatched).toBe(true);
    expect(summary.fundRows.map((r) => r.accountCode)).toEqual(['3383', '3384', '3385', '3382']);
    for (const row of summary.fundRows) {
      expect(row.matched, row.accountCode).toBe(true);
      expect(money(row.variance).isZero(), row.accountCode).toBe(true);
    }
    expect(summary.d02EmployeeCount).toBe(3);
    expect(summary.d02MovementCount).toBeGreaterThanOrEqual(2);
    expect(summary.tk1tsTotalCount).toBe(3);
    expect(summary.tk1tsReadyCount).toBe(1);
    expect(summary.tk1tsMissingCount).toBe(1); // empMissingBhxhId only; erased excluded from missing
    expect(summary.c12Imported).toBe(true);
    expect(summary.c12Status).toBe('confirmed');
    expect(summary.c12DiffCount).toBeGreaterThanOrEqual(1);

    const exported = await exec<HrBhxhPackExportResult>(
      'hr.payroll.bhxh_pack.export',
      { month: '2026-08' },
      asUser(adminId),
    );
    expect(exported.filename).toBe('ludy-ho-so-bhxh-2026-08.xlsx');
    expect(exported.month).toBe('2026-08');
    expect(exported.legalEntityId).toBe(defaultEntityId);
    expect(exported.regime).toBe('tt133');
    expect(exported.d02Count).toBe(summary.d02MovementCount);
    expect(exported.tk1tsCount).toBe(3);
    expect(exported.c12DiffCount).toBe(summary.c12DiffCount);

    const bytes = Buffer.from(exported.xlsxBase64, 'base64');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(exported.sha256);

    const parsed = await inspectFilingPackWorkbook(bytes);
    expect(parsed.sheetNames).toEqual([
      'Doi chieu 338x-C12',
      'D02-LT',
      'TK1-TS San sang',
      'Chenh lech C12',
    ]);
    expect(parsed.formulaCells).toBe(0);

    // Formula neutralization
    expect(parsed.stringValues).toContain("'=SUM(A1:A2)");
    expect(parsed.stringValues).toContain("'=CMD|calc");

    // TK1-TS readiness strings without unsealing
    const tk1tsTexts = parsed.sheetTexts['TK1-TS San sang'] ?? [];
    expect(tk1tsTexts).toContain('Co so BHXH');
    expect(tk1tsTexts).toContain('Chua co so BHXH');

    // PDPL redaction + sealed identifier absence + no C12 filename leak
    const joined = parsed.stringValues.join('\n');
    expect(parsed.stringValues).toContain(HR_ERASED_NAME);
    expect(joined).not.toContain('Trần Bị Xóa Canary S26');
    expect(joined).not.toContain('Chức Danh Bí Mật S26');
    expect(joined).not.toContain(SECRET_BHXH_NO);
    expect(joined).not.toContain(SECRET_CCCD);
    expect(joined).not.toContain(SECRET_MST);
    expect(joined).not.toContain(SECRET_C12_FILENAME);

    // C12 diff sheet contains variance info
    const c12Texts = (parsed.sheetTexts['Chenh lech C12'] ?? []).join(' | ');
    expect(c12Texts).toContain(c12Saved.reconcile.id);
    expect(c12Texts).toContain('Nguyễn Thiếu Sổ S26');

    // Zero-PII audit_event verification
    const auditRows = (
      await adminPool.query<{ detail: Record<string, unknown>; raw: string }>(
        `SELECT detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'hr.payroll.bhxh_pack.export'
          ORDER BY id DESC LIMIT 1`,
        [orgId],
      )
    ).rows;
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]!.detail).toMatchObject({
      month: '2026-08',
      legalEntityId: defaultEntityId,
      regime: 'tt133',
      d02Count: exported.d02Count,
      tk1tsCount: 3,
      c12DiffCount: summary.c12DiffCount,
      sha256: exported.sha256,
    });
    for (const forbidden of [
      '=SUM(A1:A2)',
      'Nguyễn Thiếu Sổ S26',
      'Trần Bị Xóa Canary S26',
      SECRET_BHXH_NO,
      SECRET_CCCD,
      SECRET_MST,
      SECRET_C12_FILENAME,
      '22000000',
      '18000000',
    ]) {
      expect(auditRows[0]!.raw).not.toContain(forbidden);
    }
  });

  it('supports TT99 regime (3386 instead of 3385) on branch legal entity with exact GL parity', async () => {
    await exec('hr.payroll.employee.add', {
      legalEntityId: branchEntityId,
      displayName: 'Nhân viên Chi nhánh TT99 S26',
      insuranceNumber: '7920990011',
      employment: {
        effectiveFrom: '2026-08-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '24000000',
        payFunction: 'production',
      },
    });
    const branchRun = await exec<HrRunWritten>('hr.payroll.run.open', {
      month: '2026-08',
      legalEntityId: branchEntityId,
    });
    await approveRun(branchRun.runId!);
    await postPayrollRunToGl(branchRun.runId!);

    const branchSummary = await query<HrBhxhPackSummary>('hr.payroll.bhxh_pack.summary', {
      month: '2026-08',
      legalEntityId: branchEntityId,
    });
    expect(branchSummary.regime).toBe('tt99');
    expect(branchSummary.fundRows.map((r) => r.accountCode)).toEqual(['3383', '3384', '3386', '3382']);
    expect(branchSummary.glAllMatched).toBe(true);

    const branchExport = await exec<HrBhxhPackExportResult>('hr.payroll.bhxh_pack.export', {
      month: '2026-08',
      legalEntityId: branchEntityId,
    });
    expect(branchExport.regime).toBe('tt99');
    const parsed = await inspectFilingPackWorkbook(Buffer.from(branchExport.xlsxBase64, 'base64'));
    expect(parsed.formulaCells).toBe(0);
    const coverText = (parsed.sheetTexts['Doi chieu 338x-C12'] ?? []).join(' | ');
    expect(coverText).toContain('3386');
    expect(coverText).not.toContain('7920990011');
  });

  it('enforces RBAC (member/viewer 403), cross-org 404, le_scope 403 / ludy_tenant RLS, and never calls open/openMany', async () => {
    for (const deniedActor of [asUser(memberId), asUser(viewerId)]) {
      await expect(query('hr.payroll.bhxh_pack.summary', { month: '2026-08' }, deniedActor)).rejects.toMatchObject({
        status: 403,
      });
      await expect(exec('hr.payroll.bhxh_pack.export', { month: '2026-08' }, deniedActor)).rejects.toMatchObject({
        status: 403,
      });
    }

    // Cross-org 404
    await expect(
      query(
        'hr.payroll.bhxh_pack.summary',
        { month: '2026-08', legalEntityId: defaultEntityId },
        asUser(otherOwnerId),
        otherOrgId,
      ),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });
    await expect(
      exec(
        'hr.payroll.bhxh_pack.export',
        { month: '2026-08', legalEntityId: defaultEntityId },
        asUser(otherOwnerId),
        otherOrgId,
      ),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });

    // Narrow le_scope [branchEntityId] + never calls open / openMany
    const adminDb = createDb(adminPool);
    const makeCtx = (trx: Parameters<typeof bhxhPackSummaryQuery.handler>[0]['trx']) =>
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
      await expect(
        bhxhPackSummaryQuery.handler(makeCtx(trx), { month: '2026-08', legalEntityId: defaultEntityId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        bhxhPackExportCommand.handler(makeCtx(trx), { month: '2026-08', legalEntityId: defaultEntityId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });

    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${orgId}::uuid, 'actor', 'user', 'user', ${adminId}::uuid,
        'role', 'admin', 'le_scope', jsonb_build_array(${branchEntityId}::text), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
      await expect(
        bhxhPackSummaryQuery.handler(makeCtx(trx), { month: '2026-08', legalEntityId: defaultEntityId }),
      ).rejects.toMatchObject({ status: 403 });
      const scopedSummary = await bhxhPackSummaryQuery.handler(makeCtx(trx), { month: '2026-08' });
      expect(scopedSummary.legalEntityId).toBe(branchEntityId);
      expect(scopedSummary.ready).toBe(true);

      // Exporting under makeCtx (where open/openMany throw) proves sealed tokens are never opened
      const scopedExport = await bhxhPackExportCommand.handler(makeCtx(trx), { month: '2026-08' });
      expect(scopedExport.legalEntityId).toBe(branchEntityId);
      expect(scopedExport.tk1tsCount).toBe(1);
    });
  });

  it('refuses summary and export with 422 EXPORT_TOO_LARGE when distinct employee count exceeds HR_DECLARATION_MAX_PEOPLE (5000)', async () => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      await c.query('ALTER TABLE ludy_hr.payroll_line DISABLE TRIGGER frozen_row');
      try {
        await c.query(
          `CREATE TEMP TABLE s26_copies AS SELECT gen_random_uuid() AS new_id FROM generate_series(1, ${HR_DECLARATION_MAX_PEOPLE})`,
        );
        const empInsert = await c.query(
          `INSERT INTO ludy_hr.payroll_employee
           SELECT (jsonb_populate_record(NULL::ludy_hr.payroll_employee, to_jsonb(e) || jsonb_build_object('id', m.new_id))).*
             FROM (SELECT * FROM ludy_hr.payroll_employee WHERE org_id = $1 AND legal_entity_id = $2 LIMIT 1) e, s26_copies m`,
          [orgId, defaultEntityId],
        );
        expect(empInsert.rowCount).toBe(HR_DECLARATION_MAX_PEOPLE);
        const lineInsert = await c.query(
          `INSERT INTO ludy_hr.payroll_line
           SELECT (jsonb_populate_record(NULL::ludy_hr.payroll_line, to_jsonb(l) || jsonb_build_object('id', gen_random_uuid(), 'employee_id', m.new_id, 'employment_id', NULL))).*
             FROM (
               SELECT l.* FROM ludy_hr.payroll_line l
               JOIN ludy_hr.payroll_run r ON r.org_id = l.org_id AND r.id = l.run_id
               WHERE l.org_id = $1 AND r.legal_entity_id = $2 AND r.month = '2026-08'
               LIMIT 1
             ) l, s26_copies m`,
          [orgId, defaultEntityId],
        );
        expect(lineInsert.rowCount).toBe(HR_DECLARATION_MAX_PEOPLE);
      } finally {
        await c.query('ALTER TABLE ludy_hr.payroll_line ENABLE TRIGGER frozen_row');
      }
    } finally {
      await c.end();
    }

    await expect(query('hr.payroll.bhxh_pack.summary', { month: '2026-08' })).rejects.toMatchObject({
      code: 'EXPORT_TOO_LARGE',
      status: 422,
    });
    await expect(exec('hr.payroll.bhxh_pack.export', { month: '2026-08' })).rejects.toMatchObject({
      code: 'EXPORT_TOO_LARGE',
      status: 422,
    });
  });
});
