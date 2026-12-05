// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for HR Stage 12A (#6670, S12-1):
// - Employee document vault CRUD (upsert, verify, revoke) + date & file validation
// - Vietnamese onboarding mandatory file checklist (cccd_id, degree_certificate, health_check, tax_commitment_08)
// - Self-upload flow (hr.self.employee_document.submit / list), pending_review self-edit, self-approval block
// - hr.today zero-cost alerts (missing mandatory docs + 30d/60d expiring + expired)
// - Ly AI checklist summary (hr.document_checklist_summary): AI-off fallback, metered call, AiBudgetExhaustedError
// - RBAC & RLS isolation (unlinked member, viewer, cross-employee, cross-org, real Postgres le_scope via ctx_write + SET LOCAL ROLE ludy_tenant)
// - SQL delete guard (42501), PDPL employee erasure scrubbing, and ludy_kernel.org_purge cleanup
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, metered, type AiMeter } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_EMPLOYEE_DOCUMENT_ERASED_TITLE,
  vietnamToday,
  type HrEmployeeDocumentChecklistResult,
  type HrEmployeeDocumentChecklistSummaryResult,
  type HrEmployeeDocumentListResult,
  type HrEmployeeDocumentWriteResult,
  type HrEmployeeErased,
  type HrSelfEmployeeDocumentListResult,
  type HrWritten,
  type TodayItem,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  contentGeneration,
  fileKey,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import {
  hrCommands,
  hrQueries,
  type HrEmployeeDocumentChecklistAiSource,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  hrEmployeeDocumentsAi,
  summarizeEmployeeDocumentsChecklist,
  type HrEmployeeDocumentsPorts,
} from '../src/hr-employee-documents-ai.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function makeMemoryBlobStore(): BlobStore {
  const map = new Map<string, Uint8Array>();
  return {
    put: async (key, bytes) => {
      map.set(key, bytes);
      return contentGeneration(sha256Hex(bytes));
    },
    get: async (key) => {
      const got = map.get(key);
      if (!got) throw new Error(`missing blob ${key}`);
      return got;
    },
    delete: async (key) => {
      map.delete(key);
    },
  };
}

function addDaysIso(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return dt.toISOString().slice(0, 10);
}

suite('HR Stage 12A employee document vault & checklist on PostgreSQL 17 (#6670)', () => {
  const dbName = `ludy_test_hr12a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = makeMemoryBlobStore();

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
      upsertIdentity(db, { issuer: 'hr12a', subject: `${role}-${tag}`, email: `${role}-${tag}@hr12a.test`, name });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const staffA = await person('staffa', 'Nguyễn Thị Lan');
    const staffB = await person('staffb', 'Lê Văn Bình');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 12A ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, admin, staffA, staffB, viewer],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, owner, admin, staffA, staffB, viewer, exec, query };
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
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
      store,
    };
    rt = new Runtime(createDb(appPool), rtOpts).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register({
      commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  });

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

  it('supports document CRUD, checklist gaps, self-upload, RBAC/le_scope, hr.today, Ly summary, delete guard, PDPL erase, and org_purge', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    const addedEmpA = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Nguyễn Thị Lan',
        jobTitle: 'Kế toán viên',
        employment: {
          effectiveFrom: '2026-01-10',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
        },
      },
      asMfa(o.owner),
    );
    const empAId = addedEmpA.employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empAId, userId: o.staffA }, asMfa(o.owner));

    const addedAdminEmp = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Quản Trị Nhân Sự',
        jobTitle: 'Trưởng phòng NS',
        employment: {
          effectiveFrom: '2026-01-10',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '22000000',
        },
      },
      asMfa(o.owner),
    );
    const adminEmpId = addedAdminEmp.employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: adminEmpId, userId: o.admin }, asMfa(o.owner));

    const todayVn = vietnamToday();
    const yesterday = addDaysIso(todayVn, -1);
    const in15Days = addDaysIso(todayVn, 15);
    const in45Days = addDaysIso(todayVn, 45);
    const sixMonthsAgo = addDaysIso(todayVn, -180);

    // Date validation: expiresOn < issuedOn -> 422
    await expect(
      o.exec(o.admin, 'hr.employee_document.upsert', {
        employeeId: empAId,
        documentKind: 'health_check',
        title: 'Giấy khám sức khỏe sai ngày',
        issuedOn: todayVn,
        expiresOn: yesterday,
      }),
    ).rejects.toMatchObject({ code: 'HR_DOCUMENT_INVALID_DATES', status: 422 });

    // Missing fileId -> 404
    await expect(
      o.exec(o.admin, 'hr.employee_document.upsert', {
        employeeId: empAId,
        documentKind: 'cccd_id',
        title: 'CCCD giả định',
        fileId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'HR_DOCUMENT_FILE_NOT_FOUND', status: 404 });

    // Upload a real file via kernel.file.ingest
    const pdfBytes = Buffer.from('%PDF-1.4\n%test\n', 'utf8');
    const pdfSha256 = sha256Hex(pdfBytes);
    const storageKey = fileKey(o.orgId, pdfSha256);
    const generation = await store.put(storageKey, pdfBytes, 'application/pdf');
    const ingested = await o.exec<{ fileId: string }>(o.staffA, 'kernel.file.ingest', {
      filename: 'cccd-lan.pdf',
      contentType: 'application/pdf',
      sizeBytes: pdfBytes.length,
      sha256: pdfSha256,
      storageKey,
      generation,
      source: 'upload',
    });

    // Admin adds health_check expiring in 15d, degree_certificate expiring in 45d, and prior_decision already expired
    const healthDoc = await o.exec<HrEmployeeDocumentWriteResult>(o.admin, 'hr.employee_document.upsert', {
      employeeId: empAId,
      documentKind: 'health_check',
      title: 'Giấy khám sức khỏe 2026',
      issuer: 'Bệnh viện Hoàn Mỹ',
      issuedOn: sixMonthsAgo,
      expiresOn: in15Days,
    });
    const degreeDoc = await o.exec<HrEmployeeDocumentWriteResult>(o.admin, 'hr.employee_document.upsert', {
      employeeId: empAId,
      documentKind: 'degree_certificate',
      title: 'Bằng cử nhân Kế toán',
      issuedOn: sixMonthsAgo,
      expiresOn: in45Days,
    });
    const expiredPriorDoc = await o.exec<HrEmployeeDocumentWriteResult>(o.admin, 'hr.employee_document.upsert', {
      employeeId: empAId,
      documentKind: 'prior_decision',
      title: 'Quyết định thôi việc công ty cũ',
      issuedOn: sixMonthsAgo,
      expiresOn: yesterday,
    });
    expect(healthDoc.status).toBe('valid');

    // Admin updates healthDoc notes
    await o.exec<HrEmployeeDocumentWriteResult>(o.admin, 'hr.employee_document.upsert', {
      documentId: healthDoc.documentId,
      employeeId: empAId,
      documentKind: 'health_check',
      title: 'Giấy khám sức khỏe 2026 (đã kiểm tra)',
      issuer: 'Bệnh viện Hoàn Mỹ',
      issuedOn: sixMonthsAgo,
      expiresOn: in15Days,
      notes: 'Hồ sơ gốc lưu tủ A1',
    });

    // StaffA self-submits cccd_id (creates pending_review) and updates it while pending_review
    const selfCccd = await o.exec<HrEmployeeDocumentWriteResult>(o.staffA, 'hr.self.employee_document.submit', {
      documentKind: 'cccd_id',
      title: 'CCCD mặt trước/sau bản scan',
      fileId: ingested.fileId,
      issuedOn: sixMonthsAgo,
      notes: 'Bản scan PDF',
    });
    expect(selfCccd.status).toBe('pending_review');

    await o.exec<HrEmployeeDocumentWriteResult>(o.staffA, 'hr.self.employee_document.submit', {
      documentId: selfCccd.documentId,
      documentKind: 'cccd_id',
      title: 'CCCD 12 số cập nhật',
      issuer: 'Cục C06',
      issuedOn: sixMonthsAgo,
    });
    const afterSelfEdit = await o.query<HrSelfEmployeeDocumentListResult>(
      o.staffA,
      'hr.self.employee_document.list',
      {},
    );
    expect(afterSelfEdit.items.find((i) => i.id === selfCccd.documentId)?.fileId).toBe(ingested.fileId);

    // Checklist before verify: empA has valid health_check & degree_certificate, pending_review cccd_id, missing tax_commitment_08
    const checklistBefore = await o.query<HrEmployeeDocumentChecklistResult>(
      o.admin,
      'hr.employee_document.checklist',
      { employeeId: empAId },
    );
    expect(checklistBefore.employees[0]).toMatchObject({
      employeeId: empAId,
      completedCount: 2,
      totalMandatory: 4,
      missingKinds: ['tax_commitment_08'],
      pendingReviewKinds: ['cccd_id'],
      expiredKinds: [],
    });

    // Verify selfCccd as admin
    const verifiedCccd = await o.exec<HrEmployeeDocumentWriteResult>(o.admin, 'hr.employee_document.verify', {
      documentId: selfCccd.documentId,
      decision: 'approve',
      notes: 'Đã đối chiếu bản gốc',
    });
    expect(verifiedCccd.status).toBe('valid');

    // Once verified, staffA cannot edit via self submit
    await expect(
      o.exec(o.staffA, 'hr.self.employee_document.submit', {
        documentId: selfCccd.documentId,
        documentKind: 'cccd_id',
        title: 'Thử sửa sau khi duyệt',
      }),
    ).rejects.toMatchObject({ code: 'HR_DOCUMENT_SELF_UPDATE_FORBIDDEN', status: 409 });

    // Self-approval guard: admin cannot verify their own self-submitted document in a multi-admin org
    const adminSelfDoc = await o.exec<HrEmployeeDocumentWriteResult>(o.admin, 'hr.self.employee_document.submit', {
      documentKind: 'tax_commitment_08',
      title: 'Cam kết 08 của Admin',
    });
    await expect(
      o.exec(o.admin, 'hr.employee_document.verify', {
        documentId: adminSelfDoc.documentId,
        decision: 'approve',
      }),
    ).rejects.toMatchObject({ code: 'HR_LEAVE_REQUEST_SELF_APPROVAL', status: 403 });

    // Owner verifies admin's doc, then revokes expiredPriorDoc
    await o.exec(o.owner, 'hr.employee_document.verify', {
      documentId: adminSelfDoc.documentId,
      decision: 'approve',
    });
    const revokedRes = await o.exec<HrEmployeeDocumentWriteResult>(o.admin, 'hr.employee_document.revoke', {
      documentId: expiredPriorDoc.documentId,
      notes: 'Đã thay bằng bản xác nhận mới',
    });
    expect(revokedRes.status).toBe('revoked');

    // Filtering checks: 30d vs 60d
    const win30 = await o.query<HrEmployeeDocumentListResult>(o.admin, 'hr.employee_document.list', {
      expiringWindow: '30d',
    });
    expect(win30.items.map((i) => i.id)).toEqual([healthDoc.documentId]);
    const win60 = await o.query<HrEmployeeDocumentListResult>(o.admin, 'hr.employee_document.list', {
      expiringWindow: '60d',
    });
    expect(win60.items.map((i) => i.id)).toEqual([healthDoc.documentId, degreeDoc.documentId]);

    // hr.today alerts (missing mandatory docs + expiring docs)
    const managerToday = await o.query<TodayItem[]>(o.admin, 'hr.today', {});
    expect(managerToday.find((t) => t.id === 'documents-missing-mandatory')).toMatchObject({
      count: 2,
      severity: 'warn',
      href: '/hr/employees',
    });
    expect(managerToday.find((t) => t.id === 'documents-expiring')).toMatchObject({
      count: 2,
      severity: 'warn',
      href: '/hr/employees',
    });

    const staffToday = await o.query<TodayItem[]>(o.staffA, 'hr.today', {});
    expect(staffToday.find((t) => t.id === 'self-documents-missing-mandatory')).toMatchObject({
      count: 1,
      severity: 'warn',
      href: '/hr/my',
    });
    expect(staffToday.find((t) => t.id === 'self-documents-expiring')).toMatchObject({
      count: 2,
      severity: 'warn',
      href: '/hr/my',
    });

    // Ly AI checklist summary (AI off fallback, metered used, AiBudgetExhaustedError)
    const ports: HrEmployeeDocumentsPorts = {
      readSource: (inp) =>
        rt.query<HrEmployeeDocumentChecklistAiSource>('hr.employee_document.checklist_ai_source', inp, {
          actor: asUser(o.admin),
          orgId: o.orgId,
        }),
      recordAudit: (inp) =>
        rt.execute('hr.employee_document.checklist_audit', inp, { actor: asUser(o.admin), orgId: o.orgId }),
      isAiStopped: async () => false,
    };

    const offRes = await summarizeEmployeeDocumentsChecklist(
      hrEmployeeDocumentsAi(null, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { language: 'vi' },
    );
    expect(offRes.status).toBe('off');
    expect(offRes.deterministicChecklist.length).toBeGreaterThan(0);

    const okRes = await summarizeEmployeeDocumentsChecklist(
      hrEmployeeDocumentsAi(
        {
          hrEmployeeDocumentChecklistSummary: async () =>
            metered('hr.document_checklist_summary', async () => ({
              summary: `Hiện có ${offRes.counts.completeEmployees}/${offRes.counts.totalEmployees} nhân sự đủ hồ sơ bắt buộc và ${offRes.counts.expiring60dCount} tài liệu sắp hết hạn trong 60 ngày.`,
              checklist: ['Nhắc E1 bổ sung cam kết thuế 08/CK-TNCN còn thiếu.'],
              ai: { ok: true, reason: 'ok' as const },
              usage: { inputTokens: 90, outputTokens: 35 },
            })),
        },
        new DraftBudget(),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(okRes.status).toBe('used');
    expect(okRes.tainted).toBe(true);

    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', 'monthly');
      },
      record: async () => {},
    };
    const budgetRes: HrEmployeeDocumentChecklistSummaryResult = await summarizeEmployeeDocumentsChecklist(
      hrEmployeeDocumentsAi(
        {
          hrEmployeeDocumentChecklistSummary: async () =>
            metered('hr.document_checklist_summary', async () => ({
              summary: 'unused',
              checklist: ['unused'],
              ai: { ok: true, reason: 'ok' as const },
              usage: { inputTokens: 10, outputTokens: 10 },
            })),
        },
        new DraftBudget(),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { language: 'vi' },
      budgetMeter,
    );
    expect(budgetRes.status).toBe('budget');

    // RBAC, cross-employee, cross-org, unlinked member, viewer, and real Postgres le_scope isolation
    const selfList = await o.query<HrSelfEmployeeDocumentListResult>(o.staffA, 'hr.self.employee_document.list', {});
    expect(selfList.items.length).toBeGreaterThanOrEqual(4);
    await expect(o.query(o.staffB, 'hr.self.employee_document.list', {})).rejects.toMatchObject({ status: 403 });
    await expect(o.query(o.viewer, 'hr.employee_document.list', {})).rejects.toMatchObject({ status: 403 });
    await expect(o.exec(o.staffA, 'hr.employee_document.verify', { documentId: selfCccd.documentId, decision: 'approve' })).rejects.toMatchObject({ status: 403 });
    const o2Docs = await o2.query<HrEmployeeDocumentListResult>(o2.owner, 'hr.employee_document.list', {});
    expect(o2Docs.items).toHaveLength(0);

    // Direct SQL RLS check for unlinked staffB
    const staffClient = await appPool.connect();
    try {
      await staffClient.query('BEGIN');
      await enterUser(staffClient, o.staffB, o.orgId);
      const rlsOther = await staffClient.query(`SELECT id FROM ludy_hr.employee_document WHERE org_id = $1`, [o.orgId]);
      expect(rlsOther.rows).toHaveLength(0);
      await staffClient.query('ROLLBACK');
    } finally {
      staffClient.release();
    }

    // Real Postgres le_scope isolation via ctx_write + SET LOCAL ROLE ludy_tenant
    const branchLeId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh Đà Nẵng', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;
    const leClient = await adminPool.connect();
    try {
      await leClient.query('BEGIN');
      await leClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'admin', 'le_scope', jsonb_build_array($3::text), 'flags', '[]'::jsonb
        ))`,
        [o.orgId, o.admin, branchLeId],
      );
      await leClient.query('SET LOCAL ROLE ludy_tenant');
      const scoped = await leClient.query(`SELECT id FROM ludy_hr.employee_document WHERE org_id = $1`, [o.orgId]);
      expect(scoped.rowCount).toBe(0);
      await leClient.query('ROLLBACK');
    } finally {
      leClient.release();
    }

    // Direct SQL delete guard prevents deletes outside org_purge even as adminPool
    await expect(
      adminPool.query(`DELETE FROM ludy_hr.employee_document WHERE org_id = $1 AND id = $2`, [
        o.orgId,
        healthDoc.documentId,
      ]),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('HR_DOCUMENT_DELETE_FORBIDDEN') });

    // PDPL employee erasure scrubs title, file_id, issuer, notes, status='revoked', erased_at != null
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empAId, endedOn: todayVn });
    await adminPool.query(`UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`, [
      o.orgId,
      empAId,
    ]);
    const erased = await o.exec<HrEmployeeErased>(
      o.owner,
      'hr.payroll.employee.erase',
      { employeeId: empAId },
      asMfa(o.owner),
    );
    expect(erased.cleared).toContain('employee documents and file references');

    const { rows: erasedDocRows } = await adminPool.query<{
      title: string;
      status: string;
      file_id: string | null;
      issuer: string | null;
      notes: string | null;
      erased_at: Date | null;
    }>(
      `SELECT title, status, file_id, issuer, notes, erased_at FROM ludy_hr.employee_document WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, empAId],
    );
    expect(erasedDocRows.length).toBeGreaterThanOrEqual(4);
    expect(
      erasedDocRows.every(
        (r) =>
          r.title === HR_EMPLOYEE_DOCUMENT_ERASED_TITLE &&
          r.status === 'revoked' &&
          r.file_id === null &&
          r.issuer === null &&
          r.notes === null &&
          r.erased_at !== null,
      ),
    ).toBe(true);

    // Post-erasure update guard blocks further mutations
    await expect(
      adminPool.query(`UPDATE ludy_hr.employee_document SET notes = 'post-erase' WHERE org_id = $1 AND employee_id = $2`, [
        o.orgId,
        empAId,
      ]),
    ).rejects.toThrow(/HR_DOCUMENT_ERASE_IMMUTABLE/);

    // Org purge cleans ludy_hr.employee_document without FK errors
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

    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 12A purge check' });
    expect(purged.kind).toBe('purged');
    const {
      rows: [leftRow],
    } = await adminPool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_hr.employee_document WHERE org_id = $1`,
      [o.orgId],
    );
    expect(leftRow?.cnt).toBe(0);
  });
});
