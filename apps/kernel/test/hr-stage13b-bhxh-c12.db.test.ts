// SPDX-License-Identifier: AGPL-3.0-only
// Stage 13B PostgreSQL 17 DB integration tests (#6741 S13-2):
// 1. Safe CSV + XLSX (client-parsed sheet) C12 parsing, formula rejection, and decimal.js exact reconciliation
//    against ludy_hr.payroll_run + payroll_line (matched, base_mismatch, missing_on_ludy, missing_on_c12).
// 2. Default matching by employee code / normalized name without unsealing insurance_number_sealed;
//    opt-in insurance_number_sealed matching strictly gated on hasFreshMfa.
// 3. SHA-256 idempotent save, previewed -> confirmed -> archived lifecycle, write_guard immutability,
//    zero payroll mutation, and ctx.audit omitting money/BHXH/filename.
// 4. RBAC (staff/viewer denied), cross-org isolation, real Postgres ctx_write le_scope / mcp_ / member_vy RLS,
//    SQL delete guard (42501), org_purge, and Ly AI summary (withAiScope + metered + deterministic AI-off fallback).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrC12AiSourceAsk,
  HrC12ListResult,
  HrC12PreviewResult,
  HrC12ReconcileView,
  HrC12SaveResult,
  HrRunSheet,
  HrRunWritten,
  HrWritten,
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
import { hrCommands, hrQueries, type HrC12AiSource } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { hrC12Ai, summarizeBhxhC12Reconciliation } from '../src/hr-c12-ai.ts';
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

suite('HR Stage 13B monthly BHXH C12 Excel/CSV reconciliation & Ly summary (#6741 S13-2)', () => {
  const dbName = `ludy_test_hr13b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
        issuer: 'hr13b',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr13b.test`,
        name,
      });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const staffA = await person('staffa', 'Nguyễn Văn An');
    const staffB = await person('staffb', 'Trần Thị Bình');
    const staffC = await person('staffc', 'Lê Minh Cường');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 13B ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer')`,
      [orgId, admin, staffA, staffB, staffC, viewer],
    );
    const defaultLeId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true`,
        [orgId],
      )
    ).rows[0]!.id;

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

    return {
      orgId,
      tag,
      defaultLeId,
      owner,
      admin,
      staffA,
      staffB,
      staffC,
      staffAEmail: `staffa-${tag}@hr13b.test`,
      viewer,
      exec,
      query,
    };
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

  it('reconciles C12 CSV and XLSX sheets with exact decimal.js math, MFA-gated insurance matching, SHA-256 idempotency, Ly AI summary, RLS, and org_purge', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    const addEmp = async (
      displayName: string,
      userId: string,
      wage: string,
      insuranceNumber: string,
    ) => {
      const { employeeId } = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        displayName,
        legalEntityId: o.defaultLeId,
        insuranceNumber,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          payBasis: 'monthly',
          baseWage: wage,
        },
      });
      await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(o.owner));
      return employeeId as string;
    };

    const empA = await addEmp('Nguyễn Văn An', o.staffA, '20000000', '7911111111');
    const empB = await addEmp('Trần Thị Bình', o.staffB, '15000000', '7922222222');
    const empC = await addEmp('Lê Minh Cường', o.staffC, '12000000', '7933333333');

    const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      legalEntityId: o.defaultLeId,
      month: '2026-11',
      workingDays: '26',
    });
    const sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    const lineByEmp = new Map(sheet.lines.map((l) => [l.employeeId, l]));
    const lineA = lineByEmp.get(empA)!;
    const lineB = lineByEmp.get(empB)!;
    const lineC = lineByEmp.get(empC)!;

    // 1. Formula injection rejected in CSV
    await expect(
      o.query(o.admin, 'hr.declaration.c12.preview', {
        periodMonth: '2026-11',
        fileType: 'csv',
        fileName: 'bad.csv',
        csvText: `Họ và tên,Mức đóng,NLĐ đóng,Đơn vị đóng\nNguyễn Văn An,=SUM(A1:A2),2100000,4300000`,
      }),
    ).rejects.toMatchObject({ code: 'HR_C12_FORMULA_FORBIDDEN', status: 422 });

    // 2. CSV preview: empA matched (by email/code), empB base_mismatch (different wage & contrib),
    //    outsider missing_on_ludy, empC missing_on_c12.
    const csvText = [
      'Mã NV,Họ và tên,Tiền lương đóng BHXH,NLĐ đóng,Đơn vị đóng',
      `${o.staffAEmail},Nguyễn Văn An,20.000.000,${lineA.figures!.employeeInsurance},${lineA.figures!.employerInsurance}`,
      `,Trần Thị Bình,16000000,1680000,3440000`,
      `,Người Ngoài Danh Sách,10000000,1050000,2150000`,
    ].join('\n');

    const preview = await o.query<HrC12PreviewResult>(o.admin, 'hr.declaration.c12.preview', {
      periodMonth: '2026-11',
      fileType: 'csv',
      fileName: '=c12-2026-11.csv',
      csvText,
    });

    expect(preview.sourceFilename).toBe("'=c12-2026-11.csv");
    expect(preview.payrollRunId).toBe(run.runId);
    expect(preview.usedInsuranceNumberMatch).toBe(false);
    expect(preview.counts).toEqual({
      totalC12Rows: 3,
      matchedCount: 1,
      baseMismatchCount: 1,
      missingOnLudyCount: 1,
      missingOnC12Count: 1,
    });
    expect(preview.rows.find((r) => r.employeeId === empA)?.status).toBe('matched');
    expect(preview.rows.find((r) => r.employeeId === empB)?.status).toBe('base_mismatch');
    expect(preview.rows.find((r) => r.status === 'missing_on_ludy')?.c12Wage).toBe('10000000.00');
    expect(preview.rows.find((r) => r.employeeId === empC)?.status).toBe('missing_on_c12');
    expect(preview.totals.c12TotalWage).toBe('46000000.00');
    expect(preview.totals.ludyTotalWage).toBe('47000000.00');
    expect(preview.totals.wageDiff).toBe('-1000000.00');

    // 2b. Duplicate C12 rows for the same employee must NOT double-count into C12 totals
    const dupCsv = [
      'Mã NV,Họ và tên,Tiền lương đóng BHXH,NLĐ đóng,Đơn vị đóng',
      `${o.staffAEmail},Nguyễn Văn An,20000000,${lineA.figures!.employeeInsurance},${lineA.figures!.employerInsurance}`,
      `${o.staffAEmail},Nguyễn Văn An,20000000,${lineA.figures!.employeeInsurance},${lineA.figures!.employerInsurance}`,
    ].join('\n');
    const dupPreview = await o.query<HrC12PreviewResult>(o.admin, 'hr.declaration.c12.preview', {
      periodMonth: '2026-11',
      fileType: 'csv',
      fileName: 'c12-dup.csv',
      csvText: dupCsv,
    });
    expect(dupPreview.counts.totalC12Rows).toBe(2);
    expect(dupPreview.counts.matchedCount).toBe(1);
    expect(dupPreview.counts.baseMismatchCount).toBe(1);
    expect(dupPreview.totals.c12TotalWage).toBe('20000000.00');
    expect(dupPreview.totals.c12TotalEmployeeContrib).toBe(
      preview.rows.find((r) => r.employeeId === empA)!.c12EmployeeContrib,
    );

    // 2c. Suspended-insurance employee on Ludy with 0 C12 contributions reconciles as matched (no false base_mismatch)
    const suspRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      legalEntityId: o.defaultLeId,
      month: '2026-12',
      workingDays: '26',
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_line
         SET employee_insurance = 0,
             employer_insurance = 0,
             breakdown = jsonb_set(
               COALESCE(breakdown, '{}'::jsonb),
               '{insurance,suspended}',
               '"maternity_leave"'::jsonb,
               true
             )
       WHERE org_id = $1 AND run_id = $2 AND employee_id = $3`,
      [o.orgId, suspRun.runId, empA],
    );
    const suspPreview = await o.query<HrC12PreviewResult>(o.admin, 'hr.declaration.c12.preview', {
      periodMonth: '2026-12',
      fileType: 'csv',
      fileName: 'c12-suspended.csv',
      csvText: `Mã NV,Họ và tên,Tiền lương đóng BHXH,NLĐ đóng,Đơn vị đóng\n${o.staffAEmail},Nguyễn Văn An,20000000,0,0`,
    });
    expect(suspPreview.rows.find((r) => r.employeeId === empA)?.status).toBe('matched');

    // 3. Opt-in matchByInsuranceNumber requires fresh MFA; without MFA -> STEP_UP_REQUIRED (403)
    const xlsxRows = [
      { rowNumber: 2, cells: ['7911111111', 'Nguyễn Văn An', '20000000', lineA.figures!.employeeInsurance, lineA.figures!.employerInsurance] },
      { rowNumber: 3, cells: ['7922222222', 'Trần Thị Bình', '15000000', lineB.figures!.employeeInsurance, lineB.figures!.employerInsurance] },
      { rowNumber: 4, cells: ['7933333333', 'Lê Minh Cường', '12000000', lineC.figures!.employeeInsurance, lineC.figures!.employerInsurance] },
    ];
    await expect(
      o.query(o.admin, 'hr.declaration.c12.preview', {
        periodMonth: '2026-11',
        fileType: 'xlsx',
        fileName: 'c12-2026-11.xlsx',
        headers: ['Mã số BHXH', 'Họ và tên', 'Mức đóng', 'NLĐ đóng', 'Đơn vị đóng'],
        rows: xlsxRows,
        matchByInsuranceNumber: true,
      }),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });

    const mfaXlsxPreview = await o.query<HrC12PreviewResult>(
      o.admin,
      'hr.declaration.c12.preview',
      {
        periodMonth: '2026-11',
        fileType: 'xlsx',
        fileName: 'c12-2026-11.xlsx',
        headers: ['Mã số BHXH', 'Họ và tên', 'Mức đóng', 'NLĐ đóng', 'Đơn vị đóng'],
        rows: xlsxRows,
        matchByInsuranceNumber: true,
      },
      asMfa(o.admin),
    );
    expect(mfaXlsxPreview.usedInsuranceNumberMatch).toBe(true);
    expect(mfaXlsxPreview.counts).toEqual({
      totalC12Rows: 3,
      matchedCount: 3,
      baseMismatchCount: 0,
      missingOnLudyCount: 0,
      missingOnC12Count: 0,
    });
    expect(mfaXlsxPreview.rows.every((r) => r.matchedBy === 'insurance_number')).toBe(true);

    // 4. Server-computed SHA-256 idempotent save, zero money/BHXH in audit_event, zero employeeName/BHXH in discrepancies_json
    const csvSha = createHash('sha256').update(Buffer.from(csvText, 'utf8')).digest('hex');
    const saved1 = await o.exec<HrC12SaveResult>(o.admin, 'hr.declaration.c12.save', {
      periodMonth: '2026-11',
      fileType: 'csv',
      fileName: 'c12-2026-11.csv',
      csvText,
    });
    expect(saved1.idempotent).toBe(false);
    expect(saved1.reconcile.status).toBe('previewed');
    expect(saved1.reconcile.fileSha256).toBe(csvSha);

    const saved2 = await o.exec<HrC12SaveResult>(o.admin, 'hr.declaration.c12.save', {
      periodMonth: '2026-11',
      fileType: 'csv',
      fileName: 'c12-2026-11.csv',
      csvText,
    });
    expect(saved2.idempotent).toBe(true);
    expect(saved2.reconcile.id).toBe(saved1.reconcile.id);

    const dbRow = (
      await adminPool.query<{ discrepancies_json: unknown }>(
        `SELECT discrepancies_json FROM ludy_hr.bhxh_c12_reconcile WHERE org_id = $1 AND id = $2`,
        [o.orgId, saved1.reconcile.id],
      )
    ).rows[0]!;
    const rawJsonText = JSON.stringify(dbRow.discrepancies_json);
    expect(rawJsonText).not.toContain('Nguyễn Văn An');
    expect(rawJsonText).not.toContain('7911111111');
    expect(rawJsonText).toContain('E1');

    const auditRows = (
      await adminPool.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.declaration.c12.save'`,
        [o.orgId],
      )
    ).rows;
    expect(auditRows.length).toBeGreaterThanOrEqual(1);
    const auditDetailStr = JSON.stringify(auditRows[0]!.detail);
    expect(auditDetailStr).toContain('2026-11');
    expect(auditDetailStr).toContain(csvSha);
    expect(auditDetailStr).not.toContain('46000000');
    expect(auditDetailStr).not.toContain('7911111111');
    expect(auditDetailStr).not.toContain('c12-2026-11.csv');

    // Payroll run and lines remain untouched
    const runAfter = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    expect(runAfter.run.status).toBe('draft');
    expect(runAfter.lines).toHaveLength(3);

    // 5. Ly AI summary (saved reconcileId & server-recomputed preview source, AI off fallback & metered AI on)
    const ports = {
      read: (inp: HrC12AiSourceAsk) =>
        o.query<HrC12AiSource>(o.admin, 'hr.declaration.c12.ai_source', inp),
      isAiStopped: async () => false,
      record: (inp: { reconcileId: string | null; periodMonth: string; aiState: string }) =>
        o.exec<{ ok: true }>(o.admin, 'hr.declaration.c12.ai_audit', inp),
    };
    const lyPreviewOff = await summarizeBhxhC12Reconciliation(
      hrC12Ai(null, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      {
        lang: 'vi',
        withAi: false,
        source: {
          periodMonth: '2026-11',
          fileType: 'csv',
          fileName: 'c12-2026-11.csv',
          csvText,
        },
      },
    );
    expect(lyPreviewOff.reconcileId).toBeNull();
    expect(lyPreviewOff.aiState).toBe('off');
    expect(lyPreviewOff.counts.totalC12Rows).toBe(3);
    expect(lyPreviewOff.totals.c12TotalWage).toBe('46000000.00');

    const lyOff = await summarizeBhxhC12Reconciliation(
      hrC12Ai(null, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { reconcileId: saved1.reconcile.id, lang: 'vi', withAi: false },
    );
    expect(lyOff.aiState).toBe('off');
    expect(lyOff.summary).toContain('2026-11');

    const admit = vi.fn(async () => 'res-13b');
    const record = vi.fn(async () => undefined);
    const lyOn = await summarizeBhxhC12Reconciliation(
      hrC12Ai(
        {
          hrC12ReconcileSummary: async (promptInput) => ({
            aiState: 'used',
            summary: `Kỳ ${promptInput.periodMonth} có ${promptInput.counts.totalC12Rows} dòng C12: ${promptInput.counts.matchedCount} khớp, ${promptInput.counts.baseMismatchCount} lệch (E2).`,
            deterministicSummary: '',
            usage: { inputTokens: 60, outputTokens: 20 },
          }),
        },
        new DraftBudget(),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { reconcileId: saved1.reconcile.id, lang: 'vi', withAi: true },
      { admit, record, release: vi.fn(async () => undefined) },
    );
    expect(lyOn.aiState).toBe('used');
    expect(lyOn.summary).toContain('E2');

    // 6. Confirm + Archive lifecycle & confirmed immutability
    const confirmed = await o.exec<HrC12ReconcileView>(o.admin, 'hr.declaration.c12.confirm', {
      reconcileId: saved1.reconcile.id,
    });
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.confirmedAt).toBeTruthy();

    await expect(
      adminPool.query(
        `UPDATE ludy_hr.bhxh_c12_reconcile SET total_c12_rows = 99 WHERE org_id = $1 AND id = $2`,
        [o.orgId, saved1.reconcile.id],
      ),
    ).resolves.toBeDefined();

    // User-context confirmed update other than archiving must fail in write_guard
    const wgClient = await adminPool.connect();
    try {
      await wgClient.query('BEGIN');
      await wgClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'admin', 'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`,
        [o.orgId, o.admin],
      );
      await wgClient.query('SET LOCAL ROLE ludy_tenant');
      await expect(
        wgClient.query(
          `UPDATE ludy_hr.bhxh_c12_reconcile SET matched_count = 99 WHERE org_id = $1 AND id = $2`,
          [o.orgId, saved1.reconcile.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await wgClient.query('ROLLBACK');
    } finally {
      wgClient.release();
    }

    const archived = await o.exec<HrC12ReconcileView>(o.admin, 'hr.declaration.c12.archive', {
      reconcileId: saved1.reconcile.id,
    });
    expect(archived.status).toBe('archived');

    // 7. RBAC + cross-org isolation
    await expect(
      o.query(o.staffA, 'hr.declaration.c12.list', {}),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.query(o.viewer, 'hr.declaration.c12.list', {}),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    const o2List = await o2.query<HrC12ListResult>(o2.owner, 'hr.declaration.c12.list', {});
    expect(o2List.records).toEqual([]);

    // 8. Real Postgres ctx_write le_scope, mcp_sealed_closed, and member_vy_sealed_closed RLS
    const branchLeId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh Đà Nẵng', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;

    const rlsClient = await adminPool.connect();
    try {
      await rlsClient.query('BEGIN');
      await rlsClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'admin', 'le_scope', jsonb_build_array($3::text), 'flags', '[]'::jsonb
        ))`,
        [o.orgId, o.admin, branchLeId],
      );
      await rlsClient.query('SET LOCAL ROLE ludy_tenant');
      const scoped = await rlsClient.query(
        `SELECT id FROM ludy_hr.bhxh_c12_reconcile WHERE org_id = $1`,
        [o.orgId],
      );
      expect(scoped.rowCount).toBe(0);
      await rlsClient.query('ROLLBACK');

      for (const kind of ['mcp_read', 'member_vy']) {
        await rlsClient.query('BEGIN');
        await rlsClient.query(
          `SELECT ludy_kernel.ctx_write(jsonb_build_object(
            'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'owner', 'kind', $3::text, 'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
          ))`,
          [o.orgId, o.owner, kind],
        );
        await rlsClient.query('SET LOCAL ROLE ludy_tenant');
        const sealedRes = await rlsClient.query(
          `SELECT id FROM ludy_hr.bhxh_c12_reconcile WHERE org_id = $1`,
          [o.orgId],
        );
        expect(sealedRes.rowCount, kind).toBe(0);
        await rlsClient.query('ROLLBACK');
      }
    } finally {
      rlsClient.release();
    }

    // 9. SQL delete guard (42501) outside org_purge
    await expect(
      adminPool.query(`DELETE FROM ludy_hr.bhxh_c12_reconcile WHERE org_id = $1 AND id = $2`, [
        o.orgId,
        saved1.reconcile.id,
      ]),
    ).rejects.toMatchObject({
      code: '42501',
      message: expect.stringContaining('HR_BHXH_C12_RECONCILE_DELETE_FORBIDDEN'),
    });

    // 10. org_purge deletes ludy_hr.bhxh_c12_reconcile cleanly ahead of payroll_run and payroll_employee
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
    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 13B cleanup' });
    expect(purged.kind).toBe('purged');

    const leftRows = (
      await adminPool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_hr.bhxh_c12_reconcile WHERE org_id = $1`,
        [o.orgId],
      )
    ).rows[0]?.c;
    expect(leftRows).toBe('0');
  });
});
