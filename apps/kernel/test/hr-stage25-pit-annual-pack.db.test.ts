// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 25 (S25-2, #8576): PostgreSQL 17 integration tests for 1-Click Annual PIT Finalization Pack & Batch 03/TNCN.
// Verifies 409 HR_PIT_ANNUAL_NOT_READY, 4-sheet ExcelJS parsing & formulaCells === 0, PDPL HR_ERASED_NAME redaction,
// sealed CCCD/MST absence, zero-PII audit_event, batch_issue_03 atomicity & collision-free sequencing,
// RBAC 403, cross-org 404, le_scope 403 + SET LOCAL ROLE ludy_tenant RLS, and HR_DECLARATION_MAX_PEOPLE guard.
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
  type HrContractorPayoutWriteResult,
  type HrContractorPostingResult,
  type HrContractorWriteResult,
  type HrPitAnnualPackExportResult,
  type HrPitAnnualPackSummary,
  type HrPitFinalizationBatchIssue03Result,
  type HrPitFinalizationListResult,
  type HrPitFinalizationSyncResult,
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
  hrCommands,
  hrQueries,
  inspectFilingPackWorkbook,
  pitAnnualExportCommand,
  pitAnnualSummaryQuery,
  pitFinalizationBatchIssue03Command,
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

suite('HR Stage 25 (S25-2) 1-Click Annual PIT Finalization Pack & Batch 03/TNCN (#8576)', () => {
  const dbName = `ludy_test_s25_pit_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  let empAuthId = '';
  let empFormulaSelfId = '';
  let empPreIssuedId = '';
  let empErasedId = '';

  const SECRET_EMP_CCCD = '079090999888';
  const SECRET_EMP_MST = '8899001122';
  const SECRET_CTV_CCCD = '079091777666';
  const SECRET_CTV_MST = '8877665544';
  const MANUAL_CERT_REF = 'CT-SECRET-2026-0001';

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
        issuer: 's25-pit-annual-test',
        subject: `${tag}-${randomUUID()}`,
        email: `${tag}-${randomUUID()}@s25.test`,
        name,
      });

    ownerId = await mkUser('owner', 'Chu doanh nghiep S25');
    adminId = await mkUser('admin', 'Ke toan truong S25');
    memberId = await mkUser('member', 'Nhan vien S25');
    viewerId = await mkUser('viewer', 'Nguoi xem S25');
    otherOwnerId = await mkUser('other-owner', 'Chu to chuc khac S25');

    const created = await createOrg(rt, asUser(ownerId), `Cong ty S25 ${randomUUID().slice(0, 6)}`);
    orgId = created.orgId;

    const other = await createOrg(rt, asUser(otherOwnerId), `To chuc khac S25 ${randomUUID().slice(0, 6)}`);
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
       VALUES ($1, 'Chi nhanh Mien Nam S25', 'branch', $2) RETURNING id`,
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

  it('refuses export with 409 HR_PIT_ANNUAL_NOT_READY on empty taxYear while summary reports ready === false', async () => {
    const emptySummary = await query<HrPitAnnualPackSummary>('hr.payroll.pit_annual.summary', { taxYear: 2025 });
    expect(emptySummary.ready).toBe(false);
    expect(emptySummary.approvedMonths).toEqual([]);
    expect(emptySummary.contractorPayoutCount).toBe(0);

    await expect(exec('hr.payroll.pit_annual.export', { taxYear: 2025 })).rejects.toMatchObject({
      code: 'HR_PIT_ANNUAL_NOT_READY',
      status: 409,
    });
  });

  it('verifies 4-sheet .xlsx, GL 3335 annual parity, PDPL erasure, sealed CCCD/MST absence, zero-PII audit, and atomic batch_issue_03', async () => {
    const addEmp = async (payload: Record<string, unknown>) =>
      (await exec<HrWritten>('hr.payroll.employee.add', payload)).employeeId!;

    empAuthId = await addEmp({
      displayName: 'Nguyễn Ủy Quyền S25',
      identityNumber: SECRET_EMP_CCCD,
      taxCode: SECRET_EMP_MST,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '26000000',
        payFunction: 'admin',
      },
    });

    empFormulaSelfId = await addEmp({
      displayName: '=SUM(A1:A2)',
      employment: {
        effectiveFrom: '2026-03-01',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        baseWage: '22000000',
        payFunction: 'sales',
      },
    });

    empPreIssuedId = await addEmp({
      displayName: 'Trần Đã Cấp Sẵn S25',
      employment: {
        effectiveFrom: '2026-04-01',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        baseWage: '20000000',
        payFunction: 'admin',
      },
    });

    empErasedId = await addEmp({
      displayName: 'Lê Bị Xóa Canary S25',
      employment: {
        effectiveFrom: '2026-02-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '18000000',
        payFunction: 'admin',
      },
    });

    // Open, approve, and post a 2026-08 payroll run
    const augRun = await exec<HrRunWritten>('hr.payroll.run.open', { month: '2026-08' });
    await approveRun(augRun.runId!);
    await postPayrollRunToGl(augRun.runId!);

    // Seed contractor with sealed CCCD/MST and an approved payout posted to GL
    const ctv = await exec<HrContractorWriteResult>('hr.contractor.create', {
      displayName: '=CMD|calc CTV S25',
      residencyStatus: 'resident',
      nationalId: SECRET_CTV_CCCD,
      taxCode: SECRET_CTV_MST,
      bankCode: 'VCB',
      bankAccount: '007100888999',
    });
    const payout = await exec<HrContractorPayoutWriteResult>(
      'hr.contractor.payout.create',
      {
        contractorId: ctv.contractorId,
        payoutDate: '2026-08-18',
        description: 'Tu van thiet ke S25',
        costFunction: 'admin',
        grossAmount: '5000000',
      },
      asUser(adminId),
    );
    await exec('hr.contractor.payout.approve', { payoutId: payout.payoutId }, asMfa(adminId));
    const ctvProp = await exec<HrContractorPostingResult>(
      'hr.contractor.posting.submit',
      { payoutMonth: '2026-08', payableAccount: '3388', postingDate: '2026-08-31' },
      asUser(adminId),
    );
    const ctvPropDetail = await query<{ revision: number }>(
      'kernel.inbox.get',
      { id: ctvProp.proposalId },
      asUser(ownerId),
    );
    await exec(
      'kernel.proposal.approve',
      { id: ctvProp.proposalId, revision: ctvPropDetail.revision },
      asMfa(ownerId),
    );

    // Sync PIT finalization checklist, authorize empAuthId, pre-issue empPreIssuedId, and erase empErasedId
    await exec<HrPitFinalizationSyncResult>('hr.declarations.pit_finalization.sync', { taxYear: 2026 });
    const listRes = await query<HrPitFinalizationListResult>('hr.declarations.pit_finalization.list', { taxYear: 2026 });
    const itemAuth = listRes.items.find((i) => i.employeeId === empAuthId)!;
    const itemPreIssued = listRes.items.find((i) => i.employeeId === empPreIssuedId)!;

    await exec('hr.declarations.pit_finalization.update', {
      itemId: itemAuth.id,
      eligibilityStatus: 'eligible',
      authorizationStatus: 'authorized',
    });
    await exec('hr.declarations.pit_finalization.update', {
      itemId: itemPreIssued.id,
      certificate03Issued: true,
      certificate03Ref: MANUAL_CERT_REF,
    });

    // End and erase empErasedId
    await exec('hr.payroll.employee.end', { employeeId: empErasedId, endedOn: '2026-08-25' });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET ended_on = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
        WHERE id = $1`,
      [empErasedId],
    );
    await exec('hr.payroll.employee.erase', { employeeId: empErasedId }, asMfa(ownerId));

    // Check annual summary before batch issue 03
    const preSummary = await query<HrPitAnnualPackSummary>('hr.payroll.pit_annual.summary', { taxYear: 2026 });
    expect(preSummary.ready).toBe(true);
    expect(preSummary.approvedMonths).toEqual(['2026-08']);
    expect(preSummary.contractorPayoutCount).toBe(1);
    expect(preSummary.row051Count).toBe(1);
    expect(preSummary.row052Count).toBe(1);
    expect(preSummary.contractorPitTotal).toBe('500000');
    expect(money(preSummary.expectedTotalPit).equals(money(preSummary.employeePitTotal).plus(money('500000')))).toBe(
      true,
    );
    expect(preSummary.glAvailable).toBe(true);
    expect(preSummary.annualDelta).toBe('0');
    expect(preSummary.pitMatchesGl).toBe(true);
    expect(preSummary.eligibleCount).toBe(1);
    expect(preSummary.authorizedCount).toBe(1);
    expect(preSummary.issued03TncnCount).toBe(1);
    expect(preSummary.missing03TncnCount).toBe(1);

    // Export 4-sheet .xlsx
    const exported = await exec<HrPitAnnualPackExportResult>(
      'hr.payroll.pit_annual.export',
      { taxYear: 2026 },
      asUser(adminId),
    );
    expect(exported.filename).toBe('ludy-quyet-toan-thue-tncn-2026.xlsx');
    expect(exported.taxYear).toBe(2026);
    expect(exported.legalEntityId).toBe(defaultEntityId);
    expect(exported.row051Count).toBe(1);
    expect(exported.row052Count).toBe(1);
    expect(exported.checklistCount).toBe(4);

    const bytes = Buffer.from(exported.xlsxBase64, 'base64');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(exported.sha256);

    const parsed = await inspectFilingPackWorkbook(bytes);
    expect(parsed.sheetNames).toEqual([
      'Doi chieu 3335 nam',
      '05-1-BK-QTT-TNCN',
      '05-2-BK-QTT-TNCN',
      '08-UQ & 03-TNCN',
    ]);
    expect(parsed.formulaCells).toBe(0);

    // Formula neutralization across sheets
    expect(parsed.stringValues).toContain("'=SUM(A1:A2)");
    expect(parsed.stringValues).toContain("'=CMD|calc CTV S25");

    // PDPL erased redaction + sealed CCCD/MST absence + no raw certificate_03_ref
    const joined = parsed.stringValues.join('\n');
    expect(parsed.stringValues).toContain(HR_ERASED_NAME);
    expect(joined).not.toContain('Lê Bị Xóa Canary S25');
    expect(joined).not.toContain(SECRET_EMP_CCCD);
    expect(joined).not.toContain(SECRET_EMP_MST);
    expect(joined).not.toContain(SECRET_CTV_CCCD);
    expect(joined).not.toContain(SECRET_CTV_MST);
    expect(joined).not.toContain(MANUAL_CERT_REF);

    // Verify zero-PII audit_event for export
    const exportAuditRows = (
      await adminPool.query<{ detail: Record<string, unknown>; raw: string }>(
        `SELECT detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'hr.payroll.pit_annual.export'
          ORDER BY id DESC LIMIT 1`,
        [orgId],
      )
    ).rows;
    expect(exportAuditRows).toHaveLength(1);
    expect(exportAuditRows[0]!.detail).toMatchObject({
      taxYear: 2026,
      legalEntityId: defaultEntityId,
      row051Count: 1,
      row052Count: 1,
      checklistCount: 4,
      sha256: exported.sha256,
    });
    for (const forbidden of [
      '=SUM(A1:A2)',
      'Nguyễn Ủy Quyền S25',
      'Lê Bị Xóa Canary S25',
      SECRET_EMP_CCCD,
      SECRET_CTV_CCCD,
      MANUAL_CERT_REF,
    ]) {
      expect(exportAuditRows[0]!.raw).not.toContain(forbidden);
    }

    // Batch issue 03/TNCN atomically: issues empFormulaSelfId, skips empAuthId (authorized), empPreIssuedId (already issued), empErasedId (erased)
    const batchRes = await exec<HrPitFinalizationBatchIssue03Result>(
      'hr.payroll.pit_finalization.batch_issue_03',
      { taxYear: 2026 },
      asUser(adminId),
    );
    expect(batchRes).toEqual({
      taxYear: 2026,
      legalEntityId: defaultEntityId,
      issuedCount: 1,
      skippedCount: 2,
      alreadyIssuedCount: 1,
    });

    const postList = await query<HrPitFinalizationListResult>('hr.declarations.pit_finalization.list', {
      taxYear: 2026,
    });
    const issuedFormulaItem = postList.items.find((i) => i.employeeId === empFormulaSelfId)!;
    const authAfter = postList.items.find((i) => i.employeeId === empAuthId)!;
    const preIssuedAfter = postList.items.find((i) => i.employeeId === empPreIssuedId)!;
    const erasedAfter = postList.items.find((i) => i.employeeId === empErasedId)!;

    expect(issuedFormulaItem.certificate03Issued).toBe(true);
    expect(issuedFormulaItem.certificate03Ref).toBe('03TNCN-2026-0002');
    expect(authAfter.certificate03Issued).toBe(false);
    expect(preIssuedAfter.certificate03Ref).toBe(MANUAL_CERT_REF);
    expect(erasedAfter.certificate03Issued).toBe(false);

    // Summary refreshes counts cleanly after batch_issue_03
    const postSummary = await query<HrPitAnnualPackSummary>('hr.payroll.pit_annual.summary', { taxYear: 2026 });
    expect(postSummary.missing03TncnCount).toBe(0);
    expect(postSummary.issued03TncnCount).toBe(2);

    // Verify zero-PII audit_event for batch_issue_03
    const batchAuditRows = (
      await adminPool.query<{ detail: Record<string, unknown>; raw: string }>(
        `SELECT detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'hr.payroll.pit_finalization.batch_issue_03'
          ORDER BY id DESC LIMIT 1`,
        [orgId],
      )
    ).rows;
    expect(batchAuditRows).toHaveLength(1);
    expect(batchAuditRows[0]!.detail).toMatchObject({
      taxYear: 2026,
      legalEntityId: defaultEntityId,
      issuedCount: 1,
      skippedCount: 2,
    });
    expect(batchAuditRows[0]!.raw).not.toContain('03TNCN-2026-0002');

    // Second batch_issue_03 run is idempotent: 0 newly issued, 2 already issued, 2 skipped
    const secondBatchRes = await exec<HrPitFinalizationBatchIssue03Result>(
      'hr.payroll.pit_finalization.batch_issue_03',
      { taxYear: 2026 },
      asUser(adminId),
    );
    expect(secondBatchRes).toEqual({
      taxYear: 2026,
      legalEntityId: defaultEntityId,
      issuedCount: 0,
      skippedCount: 2,
      alreadyIssuedCount: 2,
    });
  });

  it('supports contractor-only year (zero approved payroll runs, contractorPayoutCount > 0)', async () => {
    const branchCtv = await exec<HrContractorWriteResult>('hr.contractor.create', {
      legalEntityId: branchEntityId,
      displayName: 'CTV Chi Nhanh S25',
      residencyStatus: 'resident',
    });
    const branchPayout = await exec<HrContractorPayoutWriteResult>(
      'hr.contractor.payout.create',
      {
        contractorId: branchCtv.contractorId,
        payoutDate: '2026-09-12',
        description: 'Dich vu chi nhanh S25',
        costFunction: 'admin',
        grossAmount: '3000000',
      },
      asUser(adminId),
    );
    await exec('hr.contractor.payout.approve', { payoutId: branchPayout.payoutId }, asMfa(adminId));

    const branchSummary = await query<HrPitAnnualPackSummary>('hr.payroll.pit_annual.summary', {
      taxYear: 2026,
      legalEntityId: branchEntityId,
    });
    expect(branchSummary.ready).toBe(true);
    expect(branchSummary.approvedMonths).toEqual([]);
    expect(branchSummary.contractorPayoutCount).toBe(1);
    expect(branchSummary.row051Count).toBe(0);
    expect(branchSummary.row052Count).toBe(1);
    expect(branchSummary.contractorPitTotal).toBe('300000');

    const branchExport = await exec<HrPitAnnualPackExportResult>('hr.payroll.pit_annual.export', {
      taxYear: 2026,
      legalEntityId: branchEntityId,
    });
    expect(branchExport.row051Count).toBe(0);
    expect(branchExport.row052Count).toBe(1);
  });

  it('enforces RBAC (member/viewer 403), cross-org 404, le_scope 403 / RLS, and never calls openMany', async () => {
    for (const deniedActor of [asUser(memberId), asUser(viewerId)]) {
      await expect(query('hr.payroll.pit_annual.summary', { taxYear: 2026 }, deniedActor)).rejects.toMatchObject({
        status: 403,
      });
      await expect(exec('hr.payroll.pit_annual.export', { taxYear: 2026 }, deniedActor)).rejects.toMatchObject({
        status: 403,
      });
      await expect(
        exec('hr.payroll.pit_finalization.batch_issue_03', { taxYear: 2026 }, deniedActor),
      ).rejects.toMatchObject({ status: 403 });
    }

    // Cross-org 404
    await expect(
      query(
        'hr.payroll.pit_annual.summary',
        { taxYear: 2026, legalEntityId: defaultEntityId },
        asUser(otherOwnerId),
        otherOrgId,
      ),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });
    await expect(
      exec(
        'hr.payroll.pit_annual.export',
        { taxYear: 2026, legalEntityId: defaultEntityId },
        asUser(otherOwnerId),
        otherOrgId,
      ),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });
    await expect(
      exec(
        'hr.payroll.pit_finalization.batch_issue_03',
        { taxYear: 2026, legalEntityId: defaultEntityId },
        asUser(otherOwnerId),
        otherOrgId,
      ),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });

    // Narrow le_scope [branchEntityId] + never calls openMany
    const adminDb = createDb(adminPool);
    const makeCtx = (trx: Parameters<typeof pitAnnualSummaryQuery.handler>[0]['trx']) =>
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
        pitAnnualSummaryQuery.handler(makeCtx(trx), { taxYear: 2026, legalEntityId: defaultEntityId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        pitAnnualExportCommand.handler(makeCtx(trx), { taxYear: 2026, legalEntityId: defaultEntityId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        pitFinalizationBatchIssue03Command.handler(makeCtx(trx), { taxYear: 2026, legalEntityId: defaultEntityId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });

    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${orgId}::uuid, 'actor', 'user', 'user', ${adminId}::uuid,
        'role', 'admin', 'le_scope', jsonb_build_array(${branchEntityId}::text), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
      await expect(
        pitAnnualSummaryQuery.handler(makeCtx(trx), { taxYear: 2026, legalEntityId: defaultEntityId }),
      ).rejects.toMatchObject({ status: 403 });
      const scopedSummary = await pitAnnualSummaryQuery.handler(makeCtx(trx), { taxYear: 2026 });
      expect(scopedSummary.legalEntityId).toBe(branchEntityId);
      expect(scopedSummary.ready).toBe(true);
      expect(scopedSummary.contractorPayoutCount).toBe(1);
      expect(scopedSummary.row051Count).toBe(0);

      // Exporting under makeCtx (where open/openMany throw) proves sealed tokens are never opened
      const scopedExport = await pitAnnualExportCommand.handler(makeCtx(trx), { taxYear: 2026 });
      expect(scopedExport.legalEntityId).toBe(branchEntityId);
      expect(scopedExport.row052Count).toBe(1);
    });
  });

  it('refuses summary and export when distinct employee count exceeds HR_DECLARATION_MAX_PEOPLE (5000)', async () => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      await c.query('ALTER TABLE ludy_hr.payroll_line DISABLE TRIGGER frozen_row');
      try {
        await c.query(
          `CREATE TEMP TABLE s25_copies AS SELECT gen_random_uuid() AS new_id FROM generate_series(1, ${HR_DECLARATION_MAX_PEOPLE})`,
        );
        const empInsert = await c.query(
          `INSERT INTO ludy_hr.payroll_employee
           SELECT (jsonb_populate_record(NULL::ludy_hr.payroll_employee, to_jsonb(e) || jsonb_build_object('id', m.new_id))).*
             FROM (SELECT * FROM ludy_hr.payroll_employee WHERE org_id = $1 AND legal_entity_id = $2 LIMIT 1) e, s25_copies m`,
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
             ) l, s25_copies m`,
          [orgId, defaultEntityId],
        );
        expect(lineInsert.rowCount).toBe(HR_DECLARATION_MAX_PEOPLE);
      } finally {
        await c.query('ALTER TABLE ludy_hr.payroll_line ENABLE TRIGGER frozen_row');
      }
    } finally {
      await c.end();
    }

    await expect(query('hr.payroll.pit_annual.summary', { taxYear: 2026 })).rejects.toMatchObject({
      code: 'EXPORT_TOO_LARGE',
      status: 422,
    });
    await expect(exec('hr.payroll.pit_annual.export', { taxYear: 2026 })).rejects.toMatchObject({
      code: 'EXPORT_TOO_LARGE',
      status: 422,
    });
  });
});
