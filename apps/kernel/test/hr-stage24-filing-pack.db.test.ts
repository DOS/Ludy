// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 24 (S24-2, #8528): PostgreSQL 17 integration tests for 1-Click Monthly Filing Pack Export.
// Verifies 3-sheet .xlsx parsing (Doi chieu So cai, D02-LT, 05-KK-TNCN), formula-injection neutralization,
// GL 334/338x/3335/141 parity under TT133 & TT99, 05/KK-TNCN <-> 3335 PIT tie-out, HR_DECLARATION_MAX_PEOPLE guard,
// PDPL erased redaction, zero-PII audit_event, unapproved-month refusal, RBAC 403, cross-org 404, and le_scope 403/RLS.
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
  type HrFilingPackExportResult,
  type HrFilingPackSummary,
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
  filingPackExportCommand,
  filingPackSummaryQuery,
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

suite('HR Stage 24 (S24-2) 1-Click Monthly Filing Pack Export (#8528)', () => {
  const dbName = `ludy_test_s24_pack_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  let empFormulaId = '';
  let empErasedId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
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

  async function approveAndPostRun(runId: string): Promise<void> {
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
        issuer: 's24-filing-pack-test',
        subject: `${tag}-${randomUUID()}`,
        email: `${tag}-${randomUUID()}@s24.test`,
        name,
      });

    ownerId = await mkUser('owner', 'Chu doanh nghiep');
    adminId = await mkUser('admin', 'Ke toan truong');
    memberId = await mkUser('member', 'Nhan vien');
    viewerId = await mkUser('viewer', 'Nguoi xem');
    otherOwnerId = await mkUser('other-owner', 'Chu to chuc khac');

    const created = await createOrg(rt, asUser(ownerId), `Cong ty S24 ${randomUUID().slice(0, 6)}`);
    orgId = created.orgId;

    const other = await createOrg(rt, asUser(otherOwnerId), `To chuc khac ${randomUUID().slice(0, 6)}`);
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
       VALUES ($1, 'Chi nhanh TT99 S24', 'branch', $2) RETURNING id`,
      [orgId, ownerId],
    );
    branchEntityId = branchRow.rows[0]!.id;

    await adminPool.query(
      `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
       VALUES ($1, $2, 'tt99', '2026.1', '2026-01-01')`,
      [orgId, branchEntityId],
    );

    // Seed 3 employees on default entity (including formula-like names and an employee to erase later)
    const addEmp = async (payload: Record<string, unknown>) =>
      (await exec<HrWritten>('hr.payroll.employee.add', payload)).employeeId!;

    empFormulaId = await addEmp({
      displayName: '=SUM(A1:A2)',
      jobTitle: '=CMD|calc',
      employment: {
        effectiveFrom: '2026-07-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
        payFunction: 'admin',
      },
    });
    // Wage increase in 2026-08 so D02-LT lists an adjust row for empFormulaId
    await exec('hr.payroll.employment.add', {
      employeeId: empFormulaId,
      effectiveFrom: '2026-08-01',
      contractType: 'indefinite',
      region: 'I',
      baseWage: '22000000',
      payFunction: 'admin',
    });

    await addEmp({
      displayName: '+84901234567',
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
      displayName: 'Phạm Bị Xóa Canary',
      jobTitle: 'Chức Danh Bí Mật S24',
      employment: {
        effectiveFrom: '2026-07-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '12000000',
        payFunction: 'admin',
      },
    });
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

  it('refuses unapproved/draft month on export (409) while summary reports not ready', async () => {
    const draftRun = await exec<HrRunWritten>('hr.payroll.run.open', { month: '2026-07' });

    const preSummary = await query<HrFilingPackSummary>('hr.payroll.filing_pack.summary', { month: '2026-07' });
    expect(preSummary.approvedMonth).toBe(false);
    expect(preSummary.ready).toBe(false);
    expect(preSummary.runCount).toBe(0);

    await expect(exec('hr.payroll.filing_pack.export', { month: '2026-07' })).rejects.toMatchObject({
      code: 'HR_FILING_PACK_NOT_APPROVED',
      status: 409,
    });
    await expect(exec('hr.payroll.filing_pack.export', { month: '2026-06' })).rejects.toMatchObject({
      code: 'HR_FILING_PACK_NOT_APPROVED',
      status: 409,
    });

    await approveAndPostRun(draftRun.runId!);
    await postPayrollRunToGl(draftRun.runId!);
  });

  it('verifies 3-sheet .xlsx, formula neutralization, GL 334/338x/3335/141 parity, erased redaction, and zero-PII audit_event', async () => {
    const augRun = await exec<HrRunWritten>('hr.payroll.run.open', { month: '2026-08' });
    await approveAndPostRun(augRun.runId!);

    // End and erase empErasedId after backdating retention (> 10 years ago)
    await exec('hr.payroll.employee.end', { employeeId: empErasedId, endedOn: '2026-08-25' });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET ended_on = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
        WHERE id = $1`,
      [empErasedId],
    );
    await exec('hr.payroll.employee.erase', { employeeId: empErasedId }, asMfa(ownerId));

    // Before posting 2026-08 to GL: summary detects GL variance (pitMatchesGl === false)
    const unpostedSummary = await query<HrFilingPackSummary>('hr.payroll.filing_pack.summary', { month: '2026-08' });
    expect(unpostedSummary.approvedMonth).toBe(true);
    expect(unpostedSummary.ready).toBe(true);
    expect(unpostedSummary.regime).toBe('tt133');
    expect(unpostedSummary.d02EmployeeCount).toBe(3);
    expect(unpostedSummary.d02ChangeCount).toBeGreaterThanOrEqual(2);
    expect(unpostedSummary.glAvailable).toBe(true);
    expect(unpostedSummary.pitMatchesGl).toBe(false);
    expect(unpostedSummary.glAllMatched).toBe(false);
    expect(unpostedSummary.gl3335Credit).toBe('0');

    // Post 2026-08 to GL: all 7 accounts + 05/KK-TNCN <-> 3335 tie out to 0 variance
    await postPayrollRunToGl(augRun.runId!);
    const postedSummary = await query<HrFilingPackSummary>('hr.payroll.filing_pack.summary', { month: '2026-08' });
    expect(postedSummary.pitMatchesGl).toBe(true);
    expect(postedSummary.glAllMatched).toBe(true);
    expect(postedSummary.glTieOut.map((r) => r.accountCode)).toEqual([
      '334',
      '3383',
      '3384',
      '3385',
      '3382',
      '3335',
      '141',
    ]);
    for (const row of postedSummary.glTieOut) {
      expect(row.matched, row.accountCode).toBe(true);
      expect(money(row.variance).isZero(), row.accountCode).toBe(true);
    }

    // Export 1-click filing pack
    const exported = await exec<HrFilingPackExportResult>(
      'hr.payroll.filing_pack.export',
      { month: '2026-08' },
      asUser(adminId),
    );
    expect(exported.filename).toBe('ludy-ho-so-khai-thang-2026-08.xlsx');
    expect(exported.month).toBe('2026-08');
    expect(exported.quarter).toBe('2026-Q3');
    expect(exported.d02Rows).toBeGreaterThanOrEqual(2);
    expect(exported.kkRows).toBeGreaterThanOrEqual(11);

    const bytes = Buffer.from(exported.xlsxBase64, 'base64');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(exported.sha256);

    // Parse real .xlsx workbook via ExcelJS
    const parsed = await inspectFilingPackWorkbook(bytes);
    expect(parsed.sheetNames).toEqual(['Doi chieu So cai', 'D02-LT', '05-KK-TNCN']);
    expect(parsed.formulaCells).toBe(0);
    // Formula-injection neutralization on employee names & titles
    expect(parsed.stringValues).toContain("'=SUM(A1:A2)");
    expect(parsed.stringValues).toContain("'+84901234567");
    expect(parsed.stringValues).toContain("'=CMD|calc");
    // PDPL erased redaction
    expect(parsed.stringValues).toContain(HR_ERASED_NAME);
    const joined = parsed.stringValues.join('\n');
    expect(joined).not.toContain('Phạm Bị Xóa Canary');
    expect(joined).not.toContain('Chức Danh Bí Mật S24');
    // GL Tie-Out sheet has expected accounts & PIT tie-out
    const coverText = (parsed.sheetTexts['Doi chieu So cai'] ?? []).join(' | ');
    for (const acct of ['334', '3383', '3384', '3385', '3382', '3335', '141', '05/KK-TNCN']) {
      expect(coverText).toContain(acct);
    }

    // Zero-PII audit_event verification
    const auditRows = (
      await adminPool.query<{ detail: Record<string, unknown>; raw: string }>(
        `SELECT detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'hr.payroll.filing_pack.export'
          ORDER BY id DESC LIMIT 1`,
        [orgId],
      )
    ).rows;
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]!.detail).toMatchObject({
      month: '2026-08',
      quarter: '2026-Q3',
      legalEntityId: defaultEntityId,
      d02Rows: exported.d02Rows,
      kkRows: exported.kkRows,
      employeeCount: 3,
      sha256: exported.sha256,
    });
    for (const forbidden of ['=SUM(A1:A2)', '+84901234567', 'Phạm Bị Xóa Canary', '22000000', '18000000']) {
      expect(auditRows[0]!.raw).not.toContain(forbidden);
    }
  });

  it('supports TT99 regime (3386) on branch legal entity with exact GL parity', async () => {
    await exec('hr.payroll.employee.add', {
      legalEntityId: branchEntityId,
      displayName: 'Nhân viên Chi nhánh TT99',
      employment: {
        effectiveFrom: '2026-08-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '25000000',
        payFunction: 'production',
      },
    });
    const branchRun = await exec<HrRunWritten>('hr.payroll.run.open', {
      month: '2026-08',
      legalEntityId: branchEntityId,
    });
    await approveAndPostRun(branchRun.runId!);
    await postPayrollRunToGl(branchRun.runId!);

    const branchSummary = await query<HrFilingPackSummary>('hr.payroll.filing_pack.summary', {
      month: '2026-08',
      legalEntityId: branchEntityId,
    });
    expect(branchSummary.regime).toBe('tt99');
    expect(branchSummary.glTieOut.map((r) => r.accountCode)).toContain('3386');
    expect(branchSummary.glTieOut.map((r) => r.accountCode)).not.toContain('3385');
    expect(branchSummary.pitMatchesGl).toBe(true);
    expect(branchSummary.glAllMatched).toBe(true);
  });

  it('enforces RBAC (member/viewer 403), cross-org 404, and le_scope 403 / RLS 404', async () => {
    for (const deniedActor of [asUser(memberId), asUser(viewerId)]) {
      await expect(query('hr.payroll.filing_pack.summary', { month: '2026-08' }, deniedActor)).rejects.toMatchObject({
        status: 403,
      });
      await expect(exec('hr.payroll.filing_pack.export', { month: '2026-08' }, deniedActor)).rejects.toMatchObject({
        status: 403,
      });
    }

    // Cross-org 404
    await expect(
      query('hr.payroll.filing_pack.summary', { month: '2026-08', legalEntityId: defaultEntityId }, asUser(otherOwnerId), otherOrgId),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });
    await expect(
      exec('hr.payroll.filing_pack.export', { month: '2026-08', legalEntityId: defaultEntityId }, asUser(otherOwnerId), otherOrgId),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });

    // Narrow le_scope [branchEntityId] blocks defaultEntityId (403) and RLS hides defaultEntityId runs (404/409)
    const adminDb = createDb(adminPool);
    const makeCtx = (trx: Parameters<typeof filingPackSummaryQuery.handler>[0]['trx']) =>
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

    // Without SET LOCAL ROLE, application guard raises FORBIDDEN 403
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${orgId}::uuid, 'actor', 'user', 'user', ${adminId}::uuid,
        'role', 'admin', 'le_scope', jsonb_build_array(${branchEntityId}::text), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await expect(
        filingPackSummaryQuery.handler(makeCtx(trx), { month: '2026-08', legalEntityId: defaultEntityId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        filingPackExportCommand.handler(makeCtx(trx), { month: '2026-08', legalEntityId: defaultEntityId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });

    // Under SET LOCAL ROLE ludy_tenant with le_scope = [branchEntityId], RLS hides defaultEntityId
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${orgId}::uuid, 'actor', 'user', 'user', ${adminId}::uuid,
        'role', 'admin', 'le_scope', jsonb_build_array(${branchEntityId}::text), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
      await expect(
        filingPackSummaryQuery.handler(makeCtx(trx), { month: '2026-08', legalEntityId: defaultEntityId }),
      ).rejects.toMatchObject({ status: 403 });
      // When omitting legalEntityId, RLS + scope resolves to branchEntityId, never defaultEntityId
      const scopedSummary = await filingPackSummaryQuery.handler(makeCtx(trx), { month: '2026-08' });
      expect(scopedSummary.legalEntityId).toBe(branchEntityId);
    });
  });

  it('refuses export and summary when distinct employee count exceeds HR_DECLARATION_MAX_PEOPLE (5000)', async () => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      await c.query('ALTER TABLE ludy_hr.payroll_line DISABLE TRIGGER frozen_row');
      try {
        await c.query(`CREATE TEMP TABLE s24_copies AS SELECT gen_random_uuid() AS new_id FROM generate_series(1, ${HR_DECLARATION_MAX_PEOPLE})`);
        await c.query(
          `INSERT INTO ludy_hr.payroll_employee
           SELECT (jsonb_populate_record(NULL::ludy_hr.payroll_employee, to_jsonb(e) || jsonb_build_object('id', m.new_id))).*
             FROM (SELECT * FROM ludy_hr.payroll_employee WHERE org_id = $1 AND legal_entity_id = $2 LIMIT 1) e, s24_copies m`,
          [orgId, defaultEntityId],
        );
        await c.query(
          `INSERT INTO ludy_hr.payroll_line
           SELECT (jsonb_populate_record(NULL::ludy_hr.payroll_line, to_jsonb(l) || jsonb_build_object('id', gen_random_uuid(), 'employee_id', m.new_id, 'employment_id', NULL))).*
             FROM (
               SELECT l.* FROM ludy_hr.payroll_line l
               JOIN ludy_hr.payroll_run r ON r.org_id = l.org_id AND r.id = l.run_id
               WHERE l.org_id = $1 AND r.legal_entity_id = $2 AND r.month = '2026-08'
               LIMIT 1
             ) l, s24_copies m`,
          [orgId, defaultEntityId],
        );
      } finally {
        await c.query('ALTER TABLE ludy_hr.payroll_line ENABLE TRIGGER frozen_row');
      }
    } finally {
      await c.end();
    }

    await expect(query('hr.payroll.filing_pack.summary', { month: '2026-08' })).rejects.toMatchObject({
      code: 'EXPORT_TOO_LARGE',
      status: 422,
    });
    await expect(exec('hr.payroll.filing_pack.export', { month: '2026-08' })).rejects.toMatchObject({
      code: 'EXPORT_TOO_LARGE',
      status: 422,
    });
  });
});
