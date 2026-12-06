// SPDX-License-Identifier: AGPL-3.0-only
// Stage 12D PostgreSQL 17 DB integration tests (#6673 S12-4):
// 1. Ronald Jack / ZKTeco / MISA / Generic CSV & XLSX punch parsing, strict employee matching, and formula neutralization.
// 2. Law 91/2025 biometric-free rejection (face_vector, fingerprint_template, biometric_hash).
// 3. >24h span flagging (#6311 parity), missing punch-out flagging, locked payroll period refusal, SHA-256 batch idempotency, and existing-log duplicate skipping.
// 4. RBAC (staff/viewer denied), cross-org isolation, real Postgres ctx_write le_scope / mcp_ / member_vy RLS, SQL delete guard (42501), and org_purge.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrAttendanceImportBatchView,
  HrAttendanceImportBatchesResult,
  HrAttendanceImportCommitResult,
  HrAttendanceImportPreviewResult,
  HrAttendanceListResult,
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
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { generateAttendanceImportAnomaliesBrief } from '../src/attendance-coworker-ai.ts';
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

suite('HR Stage 12D attendance machine Excel/CSV punch import & reconcile (#6673 S12-4)', () => {
  const dbName = `ludy_test_hr12d_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
        issuer: 'hr12d',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr12d.test`,
        name,
      });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const staffA = await person('staffa', 'Nguyễn Văn An');
    const staffB = await person('staffb', 'Trần Thị Bình');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 12D ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, admin, staffA, staffB, viewer],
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
      staffAEmail: `staffa-${tag}@hr12d.test`,
      staffBEmail: `staffb-${tag}@hr12d.test`,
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

  it('imports Ronald Jack, ZKTeco, MISA, and XLSX punches; blocks biometrics & locked periods; enforces SHA-256 idempotency, le_scope, delete guard, and org_purge', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    const addEmp = async (
      orgCtx: Awaited<ReturnType<typeof setupOrg>>,
      displayName: string,
      userId: string,
      wage: string,
    ) => {
      const { employeeId } = await orgCtx.exec<HrWritten>(orgCtx.owner, 'hr.payroll.employee.add', {
        displayName,
        legalEntityId: orgCtx.defaultLeId,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          payBasis: 'monthly',
          baseWage: wage,
        },
      });
      await orgCtx.exec(orgCtx.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(orgCtx.owner));
      return employeeId;
    };

    const empA = await addEmp(o, 'Nguyễn Văn An', o.staffA, '18000000');
    const empB = await addEmp(o, 'Trần Thị Bình', o.staffB, '15000000');

    // 1. Law 91/2025 biometric-free gate: reject face_vector / fingerprint_template / biometric_hash
    for (const bioHeader of ['face_vector', 'fingerprint_template', 'biometric_hash']) {
      await expect(
        o.query(o.admin, 'hr.attendance.import.preview', {
          fileType: 'csv',
          vendorFormat: 'auto',
          fileName: 'bio.csv',
          csvText: `Email,Ngày,Giờ vào,Giờ ra,${bioHeader}\n${o.staffAEmail},2026-11-10,08:00,17:30,abc123`,
        }),
      ).rejects.toMatchObject({ code: 'HR_ATTENDANCE_BIOMETRIC_FORBIDDEN', status: 422 });
    }

    // 2. Ronald Jack CSV preview with formula-like filename & code, missing punch-out, >24h span, and unmatched code
    const ronaldJackCsv = [
      'Mã CC,Tên nhân viên,Ngày,Vào 1,Ra 1,Ghi chú',
      `${o.staffAEmail},Nguyễn Văn An,10/11/2026,08:00,17:30,Ca hành chính`,
      `${o.staffBEmail},Trần Thị Bình,10/11/2026,08:15,,Quên chấm ra`,
      `${o.staffAEmail},Nguyễn Văn An,11/11/2026,2026-11-11 08:00,2026-11-12 10:30,Vượt 24h`,
      `=CMD("calc"),Người Lạ,10/11/2026,08:00,17:00,Không khớp`,
    ].join('\n');

    const rjPreview = await o.query<HrAttendanceImportPreviewResult>(o.admin, 'hr.attendance.import.preview', {
      fileType: 'csv',
      vendorFormat: 'auto',
      fileName: '=ronald-jack-2026-11.csv',
      csvText: ronaldJackCsv,
    });

    expect(rjPreview.detectedVendorFormat).toBe('ronald_jack');
    expect(rjPreview.sourceFilename).toBe("'=ronald-jack-2026-11.csv");
    expect(rjPreview.totalRows).toBe(4);
    expect(rjPreview.readyCount).toBe(2); // row 1 (present) + row 2 (missing_checkout)
    expect(rjPreview.errorCount).toBe(2); // row 3 (exceeds_24h) + row 4 (unmatched_code)
    expect(rjPreview.previewRows[1]?.attendanceStatus).toBe('missing_checkout');
    expect(rjPreview.previewRows[1]?.anomalies).toContain('missing_checkout');
    expect(rjPreview.previewRows[2]?.issues).toContain('exceeds_24h');
    expect(rjPreview.previewRows[3]?.rawCode).toBe("'=CMD(\"calc\")");
    expect(rjPreview.previewRows[3]?.issues).toContain('unmatched_code');
    expect(rjPreview.importAnomalies.map((a) => a.kind)).toEqual(
      expect.arrayContaining(['missing_checkout', 'exceeds_24h', 'unmatched_code']),
    );

    // Zero DB writes happened during preview
    const logsBeforeCommit = await o.query<HrAttendanceListResult>(o.owner, 'hr.attendance.list', { month: '2026-11' });
    expect(logsBeforeCommit.logs).toHaveLength(0);

    // 2b. Ly AI extension (deterministic fallback when AI is off) summarizes import anomaly clusters
    const lyBrief = await generateAttendanceImportAnomaliesBrief(
      { reader: null, budget: new DraftBudget() },
      async () => undefined,
      o.orgId,
      o.admin,
      {
        month: '2026-11',
        legalEntityId: rjPreview.legalEntityId,
        lang: 'vi',
        importAnomalies: rjPreview.importAnomalies,
      },
    );
    expect(lyBrief.ai).toEqual({ ok: false, reason: 'off' });
    expect(lyBrief.summary).toContain('thiếu check-out');
    expect(lyBrief.summary).toContain('vượt quá 24 giờ');
    expect(lyBrief.summary).toContain('chưa khớp');

    // 3. RBAC: staff and viewer cannot preview, commit, or list batches
    await expect(
      o.query(o.staffA, 'hr.attendance.import.preview', {
        fileType: 'csv',
        vendorFormat: 'ronald_jack',
        fileName: 'rj.csv',
        csvText: ronaldJackCsv,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.query(o.viewer, 'hr.attendance.import.batches', {}),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.exec(o.staffA, 'hr.attendance.import.commit', {
        legalEntityId: rjPreview.legalEntityId,
        vendorFormat: rjPreview.detectedVendorFormat,
        sourceFilename: rjPreview.sourceFilename,
        fileSha256: rjPreview.fileSha256,
        periodMonth: rjPreview.periodMonth,
        totalRows: rjPreview.totalRows,
        skippedDuplicates: rjPreview.skippedDuplicates,
        anomalyCount: rjPreview.anomalyCount,
        errorCount: rjPreview.errorCount,
        rows: rjPreview.commitRows,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 4. Commit Ronald Jack clean rows atomically
    const rjCommitted = await o.exec<HrAttendanceImportCommitResult>(o.admin, 'hr.attendance.import.commit', {
      legalEntityId: rjPreview.legalEntityId,
      vendorFormat: rjPreview.detectedVendorFormat,
      sourceFilename: rjPreview.sourceFilename,
      fileSha256: rjPreview.fileSha256,
      periodMonth: rjPreview.periodMonth,
      totalRows: rjPreview.totalRows,
      skippedDuplicates: rjPreview.skippedDuplicates,
      anomalyCount: rjPreview.anomalyCount,
      errorCount: rjPreview.errorCount,
      rows: rjPreview.commitRows,
    });
    expect(rjCommitted.importedLogs).toBe(2);
    expect(rjCommitted.batch.status).toBe('committed');
    expect(rjCommitted.batch.vendorFormat).toBe('ronald_jack');

    // Audit row must redact source_filename via auditValue and never carry biometric data
    const auditRow = (
      await adminPool.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'hr.attendance.import.commit' AND outcome = 'ok'`,
        [o.orgId],
      )
    ).rows[0];
    expect(auditRow?.detail).toMatchObject({
      batchId: rjCommitted.batch.id,
      vendorFormat: 'ronald_jack',
      sourceFilename: { redacted: 'pii' },
      importedLogs: 2,
    });

    // 5. SHA-256 duplicate batch idempotency: preview flags duplicateBatch & second commit is refused with 409
    const rjPreviewAgain = await o.query<HrAttendanceImportPreviewResult>(o.admin, 'hr.attendance.import.preview', {
      fileType: 'csv',
      vendorFormat: 'auto',
      fileName: '=ronald-jack-2026-11.csv',
      csvText: ronaldJackCsv,
    });
    expect(rjPreviewAgain.duplicateBatch).toBe(true);
    expect(rjPreviewAgain.existingBatchId).toBe(rjCommitted.batch.id);
    expect(rjPreviewAgain.skippedDuplicates).toBe(2);

    await expect(
      o.exec(o.admin, 'hr.attendance.import.commit', {
        legalEntityId: rjPreview.legalEntityId,
        vendorFormat: rjPreview.detectedVendorFormat,
        sourceFilename: rjPreview.sourceFilename,
        fileSha256: rjPreview.fileSha256,
        periodMonth: rjPreview.periodMonth,
        totalRows: rjPreview.totalRows,
        skippedDuplicates: rjPreview.skippedDuplicates,
        anomalyCount: rjPreview.anomalyCount,
        errorCount: rjPreview.errorCount,
        rows: rjPreview.commitRows,
      }),
    ).rejects.toMatchObject({ code: 'HR_ATTENDANCE_IMPORT_DUPLICATE_BATCH', status: 409 });

    // 6. ZKTeco punch-event CSV (multiple tap rows grouped per employee/date), out-only missing_checkin blocking, and existing-log duplicate skipping
    const zkCsv = [
      'AC-No.,Name,Time,State',
      `${o.staffAEmail},Nguyễn Văn An,2026-11-10 08:05:00,C/In`, // duplicate of already imported 2026-11-10
      `${o.staffAEmail},Nguyễn Văn An,2026-11-10 17:35:00,C/Out`,
      `${o.staffAEmail},Nguyễn Văn An,2026-11-12 08:00:00,C/In`,
      `${o.staffAEmail},Nguyễn Văn An,2026-11-12 17:15:00,C/Out`,
      `${o.staffAEmail},Nguyễn Văn An,2026-11-13 17:30:00,C/Out`, // out-only punch -> missing_checkin (error, never ready)
    ].join('\n');
    const zkPreview = await o.query<HrAttendanceImportPreviewResult>(o.admin, 'hr.attendance.import.preview', {
      fileType: 'csv',
      vendorFormat: 'auto',
      fileName: 'zkteco-punches.csv',
      csvText: zkCsv,
    });
    expect(zkPreview.detectedVendorFormat).toBe('zkteco');
    expect(zkPreview.totalRows).toBe(3); // grouped by (emp, workDate)
    expect(zkPreview.skippedDuplicates).toBe(1); // 2026-11-10 skipped
    expect(zkPreview.readyCount).toBe(1); // 2026-11-12 ready
    expect(zkPreview.errorCount).toBe(1); // 2026-11-13 missing_checkin
    expect(zkPreview.previewRows[2]?.issues).toContain('missing_checkin');
    expect(zkPreview.previewRows[2]?.disposition).toBe('error');
    expect(zkPreview.previewRows[2]?.checkedInAt).toBeNull();

    const zkCommit = await o.exec<HrAttendanceImportCommitResult>(o.admin, 'hr.attendance.import.commit', {
      legalEntityId: zkPreview.legalEntityId,
      vendorFormat: zkPreview.detectedVendorFormat,
      sourceFilename: zkPreview.sourceFilename,
      fileSha256: zkPreview.fileSha256,
      periodMonth: zkPreview.periodMonth,
      totalRows: zkPreview.totalRows,
      skippedDuplicates: zkPreview.skippedDuplicates,
      anomalyCount: zkPreview.anomalyCount,
      errorCount: zkPreview.errorCount,
      rows: zkPreview.commitRows,
    });
    expect(zkCommit.importedLogs).toBe(1);
    expect(zkCommit.skippedDuplicates).toBe(0);
    expect(zkCommit.batch.totalRows).toBe(1);
    expect(zkCommit.batch.errorCount).toBe(0);

    // 7. MISA XLSX (parsed sheet rows + client SHA-256)
    const misaSha = createHash('sha256').update('misa-xlsx-bytes-v1').digest('hex');
    const misaPreview = await o.query<HrAttendanceImportPreviewResult>(o.admin, 'hr.attendance.import.preview', {
      fileType: 'xlsx',
      vendorFormat: 'auto',
      fileName: 'misa-cham-cong-t11.xlsx',
      fileSha256: misaSha,
      headers: ['Mã nhân viên', 'Họ và tên', 'Email công ty', 'Ngày chấm công', 'Giờ vào', 'Giờ ra'],
      rows: [
        { rowNumber: 2, cells: ['NV02', 'Trần Thị Bình', o.staffBEmail, '12/11/2026', '08:00', '17:30'] },
      ],
    });
    expect(misaPreview.detectedVendorFormat).toBe('misa');
    expect(misaPreview.readyCount).toBe(1);
    const misaCommit = await o.exec<HrAttendanceImportCommitResult>(o.admin, 'hr.attendance.import.commit', {
      legalEntityId: misaPreview.legalEntityId,
      vendorFormat: misaPreview.detectedVendorFormat,
      sourceFilename: misaPreview.sourceFilename,
      fileSha256: misaPreview.fileSha256,
      periodMonth: misaPreview.periodMonth,
      totalRows: misaPreview.totalRows,
      skippedDuplicates: misaPreview.skippedDuplicates,
      anomalyCount: misaPreview.anomalyCount,
      errorCount: misaPreview.errorCount,
      rows: misaPreview.commitRows,
    });
    expect(misaCommit.importedLogs).toBe(1);

    // 8. Locked payroll period refusal (approve 2026-10 run -> preview flags locked_period & commit throws 409)
    const octRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      legalEntityId: o.defaultLeId,
      month: '2026-10',
      workingDays: '27',
    });
    const octSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: octRun.runId });
    await o.exec(
      o.owner,
      'hr.payroll.run.approve',
      { runId: octRun.runId, fingerprint: octSheet.fingerprint, acceptFlags: true },
      asMfa(o.owner),
    );

    const lockedCsv = `Email,Ngày,Giờ vào,Giờ ra\n${o.staffAEmail},2026-10-15,08:00,17:30`;
    const lockedPreview = await o.query<HrAttendanceImportPreviewResult>(o.admin, 'hr.attendance.import.preview', {
      fileType: 'csv',
      vendorFormat: 'generic',
      fileName: 'locked-oct.csv',
      csvText: lockedCsv,
    });
    expect(lockedPreview.lockedMonths).toEqual(['2026-10']);
    expect(lockedPreview.previewRows[0]?.issues).toContain('locked_period');
    expect(lockedPreview.commitRows).toHaveLength(0);

    await expect(
      o.exec(o.admin, 'hr.attendance.import.commit', {
        legalEntityId: o.defaultLeId,
        vendorFormat: 'generic',
        sourceFilename: 'locked-oct.csv',
        fileSha256: lockedPreview.fileSha256,
        periodMonth: '2026-10',
        totalRows: 1,
        skippedDuplicates: 0,
        anomalyCount: 0,
        errorCount: 0,
        rows: [
          {
            rowNumber: 2,
            employeeId: empA,
            workDate: '2026-10-15',
            checkedInAt: '2026-10-15T01:00:00.000Z',
            checkedOutAt: '2026-10-15T10:30:00.000Z',
            workedMinutes: 570,
            status: 'present',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_PAYROLL_PERIOD_LOCKED', status: 409 });

    // 8b. Numeric machine badge fallback to unique display name in preview
    const badgePreview = await o.query<HrAttendanceImportPreviewResult>(o.admin, 'hr.attendance.import.preview', {
      fileType: 'csv',
      vendorFormat: 'ronald_jack',
      fileName: 'badge-fallback.csv',
      csvText: 'Mã CC,Tên nhân viên,Ngày,Giờ vào,Giờ ra\n00042,Nguyễn Văn An,2026-11-18,08:00,17:30',
    });
    expect(badgePreview.readyCount).toBe(1);
    expect(badgePreview.previewRows[0]?.employeeId).toBe(empA);

    // 8c. Direct commit hardening: workDate vs VN checkedInAt mismatch rejected 422; forged workedMinutes/status recalculated server-side; note formula-neutralized
    await expect(
      o.exec(o.admin, 'hr.attendance.import.commit', {
        legalEntityId: o.defaultLeId,
        vendorFormat: 'generic',
        sourceFilename: 'forged-date.csv',
        fileSha256: createHash('sha256').update('forged-date-1').digest('hex'),
        periodMonth: '2026-11',
        totalRows: 1,
        skippedDuplicates: 0,
        anomalyCount: 0,
        errorCount: 0,
        rows: [
          {
            rowNumber: 2,
            employeeId: empA,
            workDate: '2026-11-18',
            checkedInAt: '2026-11-17T01:00:00.000Z',
            checkedOutAt: '2026-11-17T10:30:00.000Z',
            workedMinutes: 570,
            status: 'present',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_ATTENDANCE_DATE_MISMATCH', status: 422 });

    const directSha = createHash('sha256').update('direct-forged-note-1').digest('hex');
    const directCommitted = await o.exec<HrAttendanceImportCommitResult>(o.admin, 'hr.attendance.import.commit', {
      legalEntityId: o.defaultLeId,
      vendorFormat: 'generic',
      sourceFilename: 'direct-hardening.csv',
      fileSha256: directSha,
      periodMonth: '2099-01',
      totalRows: 99,
      skippedDuplicates: 5,
      anomalyCount: 7,
      errorCount: 3,
      rows: [
        {
          rowNumber: 2,
          employeeId: empA,
          workDate: '2026-11-18',
          checkedInAt: '2026-11-18T01:00:00.000Z',
          checkedOutAt: '2026-11-18T03:00:00.000Z', // 120 minutes -> half_day
          workedMinutes: 999,
          status: 'present',
          note: '=CMD("calc")',
        },
      ],
    });
    expect(directCommitted.batch.periodMonth).toBe('2026-11');
    expect(directCommitted.batch.totalRows).toBe(1);
    expect(directCommitted.batch.skippedDuplicates).toBe(0);
    expect(directCommitted.batch.anomalyCount).toBe(0);
    expect(directCommitted.batch.errorCount).toBe(0);
    const hardenedLog = (
      await adminPool.query<{ worked_minutes: number | null; status: string; note: string | null }>(
        `SELECT worked_minutes, status, note
           FROM ludy_hr.attendance_log
          WHERE org_id = $1 AND employee_id = $2 AND work_date = '2026-11-18'`,
        [o.orgId, empA],
      )
    ).rows[0];
    expect(hardenedLog).toEqual({
      worked_minutes: 120,
      status: 'half_day',
      note: '\'=CMD("calc")',
    });

    // 8d. Overnight checkedOutAt crossing into locked payroll month (2026-10) is blocked (409), and >next-day checkedOutAt is rejected (422)
    await expect(
      o.exec(o.admin, 'hr.attendance.import.commit', {
        legalEntityId: o.defaultLeId,
        vendorFormat: 'generic',
        sourceFilename: 'overnight-locked-out.csv',
        fileSha256: createHash('sha256').update('overnight-locked-out').digest('hex'),
        periodMonth: '2026-09',
        totalRows: 1,
        skippedDuplicates: 0,
        anomalyCount: 0,
        errorCount: 0,
        rows: [
          {
            rowNumber: 2,
            employeeId: empA,
            workDate: '2026-09-30',
            checkedInAt: '2026-09-30T15:00:00.000Z', // 22:00 VN 2026-09-30
            checkedOutAt: '2026-10-01T00:00:00.000Z', // 07:00 VN 2026-10-01 (locked month)
            workedMinutes: 540,
            status: 'present',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_PAYROLL_PERIOD_LOCKED', status: 409 });

    const overnightCommitted = await o.exec<HrAttendanceImportCommitResult>(o.admin, 'hr.attendance.import.commit', {
      legalEntityId: o.defaultLeId,
      vendorFormat: 'generic',
      sourceFilename: 'overnight-valid.csv',
      fileSha256: createHash('sha256').update('overnight-valid-1').digest('hex'),
      periodMonth: '2026-11',
      totalRows: 1,
      skippedDuplicates: 0,
      anomalyCount: 0,
      errorCount: 0,
      rows: [
        {
          rowNumber: 2,
          employeeId: empA,
          workDate: '2026-11-19',
          checkedInAt: '2026-11-19T15:00:00.000Z', // 22:00 VN 2026-11-19
          checkedOutAt: '2026-11-20T00:00:00.000Z', // 07:00 VN 2026-11-20 (540m <= 24h)
          workedMinutes: 540,
          status: 'present',
        },
      ],
    });
    expect(overnightCommitted.importedLogs).toBe(1);

    // 8e. Committing rows that are ALL already in attendance_log throws 409 HR_ATTENDANCE_IMPORT_ALL_DUPLICATES without burning fileSha256
    const allDupSha = createHash('sha256').update('all-dup-sha-1').digest('hex');
    await expect(
      o.exec(o.admin, 'hr.attendance.import.commit', {
        legalEntityId: o.defaultLeId,
        vendorFormat: 'generic',
        sourceFilename: 'all-duplicates.csv',
        fileSha256: allDupSha,
        periodMonth: '2026-11',
        totalRows: 1,
        skippedDuplicates: 0,
        anomalyCount: 0,
        errorCount: 0,
        rows: [
          {
            rowNumber: 2,
            employeeId: empA,
            workDate: '2026-11-10',
            checkedInAt: '2026-11-10T01:00:00.000Z',
            checkedOutAt: '2026-11-10T10:30:00.000Z',
            workedMinutes: 570,
            status: 'present',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_ATTENDANCE_IMPORT_ALL_DUPLICATES', status: 409 });

    const burnedBatchCount = (
      await adminPool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_hr.attendance_import_batch WHERE org_id = $1 AND file_sha256 = $2`,
        [o.orgId, allDupSha],
      )
    ).rows[0]?.c;
    expect(burnedBatchCount).toBe('0');

    // 9. Batch history & cross-org isolation
    const batches = await o.query<HrAttendanceImportBatchesResult>(o.admin, 'hr.attendance.import.batches', {});
    expect(batches.batches).toHaveLength(5);
    const o2Batches = await o2.query<HrAttendanceImportBatchesResult>(o2.owner, 'hr.attendance.import.batches', {});
    expect(o2Batches.batches).toEqual([]);

    // 10. Real Postgres ctx_write le_scope, mcp_sealed_closed, and member_vy_sealed_closed RLS
    const branchLeId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh Hải Phòng', 'branch', $2) RETURNING id`,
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
      const scoped = await rlsClient.query<HrAttendanceImportBatchView>(
        `SELECT id FROM ludy_hr.attendance_import_batch WHERE org_id = $1`,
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
          `SELECT id FROM ludy_hr.attendance_import_batch WHERE org_id = $1`,
          [o.orgId],
        );
        expect(sealedRes.rowCount, kind).toBe(0);
        await rlsClient.query('ROLLBACK');
      }
    } finally {
      rlsClient.release();
    }

    // 11. SQL delete guard (42501) outside org_purge
    await expect(
      adminPool.query(`DELETE FROM ludy_hr.attendance_import_batch WHERE org_id = $1 AND id = $2`, [
        o.orgId,
        rjCommitted.batch.id,
      ]),
    ).rejects.toMatchObject({
      code: '42501',
      message: expect.stringContaining('HR_ATTENDANCE_IMPORT_BATCH_DELETE_FORBIDDEN'),
    });

    // 12. org_purge deletes ludy_hr.attendance_import_batch cleanly ahead of payroll_employee
    expect(empB).toBeTruthy();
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
    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 12D cleanup' });
    expect(purged.kind).toBe('purged');

    const leftBatches = (
      await adminPool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_hr.attendance_import_batch WHERE org_id = $1`,
        [o.orgId],
      )
    ).rows[0]?.c;
    expect(leftBatches).toBe('0');
  });
});
