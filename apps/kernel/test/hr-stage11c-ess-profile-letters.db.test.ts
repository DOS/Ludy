// SPDX-License-Identifier: AGPL-3.0-only
// Stage 11C PostgreSQL 17 DB integration tests (#6515 S11-3):
// 1. ESS profile/bank change requests: self submit/cancel, zero raw bank account leaks, STEP_UP_REQUIRED on bank approval,
//    atomic update of payroll_employee (phone, address, emergency_contact, bank_code, bank_account_sealed), and self-approval block.
// 2. Employment & income verification letter workflow: self submit/cancel, HR approve/issue, bilingual PDF generation (%PDF-1.7),
//    and Ludy Sign eSign envelope handoff (sourceKind: 'hr_contract' + hr.employment_letter.attach_envelope).
// 3. Multi-tenant, le_scope, RBAC (unlinked member, viewer, cross-employee), SQL write/delete guards, PDPL erasure scrubbing, and org_purge.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrEmployee,
  HrEmploymentLetterActionResult,
  HrEmploymentLetterPdfResult,
  HrEmploymentLetterSubmitResult,
  HrEmploymentLetterView,
  HrProfileChangeActionResult,
  HrProfileChangeSubmitResult,
  HrProfileChangeView,
  HrSelfProfileChangesState,
  HrWritten,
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
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { signCommands, signQueries } from '@ludy/mod-sign';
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

suite('HR Stage 11C ESS profile changes and verification letters (#6515 S11-3)', () => {
  const dbName = `ludy_test_hr11c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
        issuer: 'hr11c',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr11c.test`,
        name,
      });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const staffA = await person('staffa', 'Nguyễn Thị Minh Ánh');
    const staffB = await person('staffb', 'Trần Văn Bình');
    const unlinkedMember = await person('unlinked', 'Thành Viên Chưa Liên Kết');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 11C ${tag}`);
    const tenant = (
      await adminPool.query<{ slug: string }>(`SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1`, [orgId])
    ).rows[0]!;
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer')`,
      [orgId, admin, staffA, staffB, unlinkedMember, viewer],
    );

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
      slug: tenant.slug,
      tag,
      owner,
      admin,
      staffA,
      staffB,
      unlinkedMember,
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
      commands: [...kernelCommands, ...hrCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...signQueries],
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

  it('enforces ESS profile/bank change MFA, zero sealed leakage, verification PDF -> eSign handoff, RBAC, PDPL erase, and org_purge', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    const addEmp = async (orgCtx: Awaited<ReturnType<typeof setupOrg>>, displayName: string, userId: string | null, wage: string) => {
      const { employeeId } = await orgCtx.exec<HrWritten>(
        orgCtx.owner,
        'hr.payroll.employee.add',
        {
          displayName,
          jobTitle: 'Kỹ sư phần mềm',
          phone: '0900000001',
          emergencyContact: 'Nguyễn Văn Cha - 0900000003',
          employment: { effectiveFrom: '2025-01-15', contractType: 'indefinite', region: 'I', baseWage: wage },
        },
        asMfa(orgCtx.owner),
      );
      if (userId) {
        await orgCtx.exec(orgCtx.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(orgCtx.owner));
      }
      return employeeId as string;
    };

    const empA = await addEmp(o, 'Nguyễn Thị Minh Ánh', o.staffA, '28500000');
    const empB = await addEmp(o, 'Trần Văn Bình', o.staffB, '16000000');
    await addEmp(o2, 'Nhân Viên Org Khác', o2.staffA, '15000000');

    // Also link admin to an employee record so we can verify self-approval is forbidden!
    const empAdmin = await addEmp(o, 'Quản Trị Nhân Sự', o.admin, '35000000');

    // 1. Unlinked member & viewer cannot read or submit self requests.
    await expect(o.query(o.unlinkedMember, 'hr.self.profile_changes.get', {})).rejects.toMatchObject({
      code: 'HR_SELF_NOT_LINKED',
      status: 403,
    });
    await expect(
      o.exec(o.viewer, 'hr.self.profile_change.submit', { requestKind: 'contact', phone: '0912345678' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 2. Staff A submits bank account change request; verify raw account digits never leak in queries or audit logs.
    const RAW_BANK_ACCOUNT = '19039988776655';
    const bankReq = await o.exec<HrProfileChangeSubmitResult>(o.staffA, 'hr.self.profile_change.submit', {
      requestKind: 'bank_account',
      bankCode: 'TCB',
      bankAccountNumber: RAW_BANK_ACCOUNT,
      reason: 'Chuyển tài khoản nhận lương Techcombank',
    });
    expect(bankReq.status).toBe('pending');

    const selfState = await o.query<HrSelfProfileChangesState>(o.staffA, 'hr.self.profile_changes.get', {});
    expect(selfState.employeeId).toBe(empA);
    expect(selfState.phone).toBe('0900000001');
    expect(selfState.requests[0]).toMatchObject({
      id: bankReq.requestId,
      requestKind: 'bank_account',
      proposedBankCode: 'TCB',
      proposedBankAccountMasked: '**********6655',
      hasProposedBankAccount: true,
      status: 'pending',
    });
    expect(JSON.stringify(selfState)).not.toContain(RAW_BANK_ACCOUNT);

    const adminList = await o.query<HrProfileChangeView[]>(o.owner, 'hr.profile_change.list', { status: 'pending' });
    expect(adminList).toHaveLength(1);
    expect(JSON.stringify(adminList)).not.toContain(RAW_BANK_ACCOUNT);

    const auditSnap = await adminPool.query<{ detail: string; input_redacted: string | null }>(
      `SELECT detail::text AS detail, NULL::text AS input_redacted FROM ludy_kernel.audit_event WHERE org_id = $1`,
      [o.orgId],
    );
    expect(JSON.stringify(auditSnap.rows)).not.toContain(RAW_BANK_ACCOUNT);

    // 3. Approving bank account change without fresh MFA fails with STEP_UP_REQUIRED; with MFA updates payroll_employee atomically!
    await expect(
      o.exec(o.owner, 'hr.profile_change.decide', { requestId: bankReq.requestId, decision: 'approve' }),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });

    // Staff B cannot approve Staff A's request.
    await expect(
      o.exec(o.staffB, 'hr.profile_change.decide', { requestId: bankReq.requestId, decision: 'approve' }, asMfa(o.staffB)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Admin cannot self-approve their own submitted request!
    const adminSelfReq = await o.exec<HrProfileChangeSubmitResult>(o.admin, 'hr.self.profile_change.submit', {
      requestKind: 'address',
      address: '99 Lê Lợi, Q1',
    });
    expect(adminSelfReq.status).toBe('pending');
    await expect(
      o.exec(o.admin, 'hr.profile_change.decide', { requestId: adminSelfReq.requestId, decision: 'approve' }),
    ).rejects.toMatchObject({ code: 'HR_LEAVE_REQUEST_SELF_APPROVAL', status: 403 });

    // Owner approves Staff A bank change WITH MFA -> updates bank_code + bank_account_sealed.
    const approvedBank = await o.exec<HrProfileChangeActionResult>(
      o.owner,
      'hr.profile_change.decide',
      { requestId: bankReq.requestId, decision: 'approve', decisionNote: 'Đã đối chiếu STK mới' },
      asMfa(o.owner),
    );
    expect(approvedBank).toMatchObject({
      requestId: bankReq.requestId,
      employeeId: empA,
      requestKind: 'bank_account',
      status: 'approved',
    });

    const empDetail = await o.query<HrEmployee>(o.owner, 'hr.payroll.employee.get', { employeeId: empA });
    expect(empDetail.bankCode).toBe('TCB');
    expect(empDetail.accountNumber).toBe(RAW_BANK_ACCOUNT);

    // Staff A submits phone + address change; cancels one, admin approves the other without needing bank-level failure.
    const addrReq = await o.exec<HrProfileChangeSubmitResult>(o.staffA, 'hr.self.profile_change.submit', {
      requestKind: 'address',
      address: '120 Hai Bà Trưng, Quận 3, TP.HCM',
    });
    const phoneReq = await o.exec<HrProfileChangeSubmitResult>(o.staffA, 'hr.self.profile_change.submit', {
      requestKind: 'contact',
      phone: '0900000001',
    });
    const cancelledPhone = await o.exec<HrProfileChangeActionResult>(o.staffA, 'hr.self.profile_change.cancel', {
      requestId: phoneReq.requestId,
    });
    expect(cancelledPhone.status).toBe('cancelled');
    await o.exec(o.admin, 'hr.profile_change.decide', { requestId: addrReq.requestId, decision: 'approve' });
    const empAfterAddr = await o.query<HrEmployee>(o.owner, 'hr.payroll.employee.get', { employeeId: empA });
    expect(empAfterAddr.address).toBe('120 Hai Bà Trưng, Quận 3, TP.HCM');

    // 4. Employment & income verification letters: submit, PDF blocked while pending, approve/issue -> PDF & eSign envelope!
    const incomeLetter = await o.exec<HrEmploymentLetterSubmitResult>(o.staffA, 'hr.self.employment_letter.submit', {
      letterKind: 'income_verification',
      includeSalary: true,
      purpose: 'Bổ sung hồ sơ vay mua nhà',
    });
    expect(incomeLetter.status).toBe('pending');

    // Employee cannot export PDF before approval/issuance; Staff B cannot access Staff A's letter.
    await expect(
      o.query(o.staffA, 'hr.employment_letter.pdf', { requestId: incomeLetter.requestId }),
    ).rejects.toMatchObject({ code: 'HR_EMPLOYMENT_LETTER_INVALID_STATE', status: 409 });

    const empLetterCancelable = await o.exec<HrEmploymentLetterSubmitResult>(o.staffA, 'hr.self.employment_letter.submit', {
      letterKind: 'employment_verification',
      includeSalary: false,
      purpose: 'Nộp hồ sơ xin visa',
    });
    await o.exec(o.staffA, 'hr.self.employment_letter.cancel', { requestId: empLetterCancelable.requestId });

    // Approve income letter cleanly.
    const issuedLetter = await o.exec<HrEmploymentLetterActionResult>(o.owner, 'hr.employment_letter.decide', {
      requestId: incomeLetter.requestId,
      decision: 'approve',
      decisionNote: 'Đã xác minh mức lương hợp đồng',
    });
    expect(issuedLetter.status).toBe('approved');

    // Staff B cannot download Staff A's approved letter PDF (RLS hides the row -> 404 without an ID existence oracle).
    await expect(
      o.query(o.staffB, 'hr.employment_letter.pdf', { requestId: incomeLetter.requestId }),
    ).rejects.toMatchObject({ code: 'HR_EMPLOYMENT_LETTER_NOT_FOUND', status: 404 });

    // Owner and Staff A (linked member via advance_terms_snapshot RLS parity) fetch identical %PDF-1.7 letter PDF; with includeSignTags for Ludy Sign handoff.
    const staffPdf = await o.query<HrEmploymentLetterPdfResult>(o.staffA, 'hr.employment_letter.pdf', {
      requestId: incomeLetter.requestId,
      includeSignTags: false,
    });
    const ownerPdfWithoutTags = await o.query<HrEmploymentLetterPdfResult>(o.owner, 'hr.employment_letter.pdf', {
      requestId: incomeLetter.requestId,
      includeSignTags: false,
    });
    const staffPdfBytes = Buffer.from(staffPdf.pdfBase64, 'base64');
    expect(staffPdf.contentType).toBe('application/pdf');
    expect(staffPdf.sha256).toBe(sha256Hex(staffPdfBytes));
    expect(staffPdf.sha256).toBe(ownerPdfWithoutTags.sha256);
    expect(staffPdfBytes.subarray(0, 8).toString('latin1')).toBe('%PDF-1.7');

    const signPdf = await o.query<HrEmploymentLetterPdfResult>(o.owner, 'hr.employment_letter.pdf', {
      requestId: incomeLetter.requestId,
      includeSignTags: true,
    });
    const signPdfBytes = Buffer.from(signPdf.pdfBase64, 'base64');
    expect(Buffer.from(signPdfBytes).equals(staffPdfBytes)).toBe(false);

    const storageKey = fileKey(o.orgId, signPdf.sha256);
    const generation = await store.put(storageKey, new Uint8Array(signPdfBytes));
    const { fileId } = await o.exec<{ fileId: string }>(o.owner, 'kernel.file.ingest', {
      filename: signPdf.filename,
      contentType: 'application/pdf',
      sizeBytes: signPdfBytes.byteLength,
      sha256: signPdf.sha256,
      storageKey,
      generation,
      source: 'sign_document',
    });
    const env = await o.exec<{ envelopeId: string }>(o.owner, 'sign.envelope.create', {
      title: signPdf.title,
      sourceKind: 'hr_contract',
      sourceId: incomeLetter.requestId,
      sourceFileId: fileId,
      routingMode: 'sequential',
    });
    const attached = await o.exec<HrEmploymentLetterActionResult>(o.owner, 'hr.employment_letter.attach_envelope', {
      requestId: incomeLetter.requestId,
      signEnvelopeId: env.envelopeId,
      pdfFileId: fileId,
    });
    expect(attached).toMatchObject({
      requestId: incomeLetter.requestId,
      status: 'issued',
      signEnvelopeId: env.envelopeId,
      pdfFileId: fileId,
    });

    // 5. Cross-org isolation + le_scope isolation checks.
    const crossOrgLetters = await o2.query<HrEmploymentLetterView[]>(o2.owner, 'hr.employment_letter.list', {});
    expect(crossOrgLetters).toEqual([]);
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
      for (const tbl of ['ludy_hr.employee_profile_change_request', 'ludy_hr.employment_letter_request']) {
        const scoped = await leClient.query(`SELECT id FROM ${tbl} WHERE org_id = $1`, [o.orgId]);
        expect(scoped.rowCount, `le_scope ${tbl}`).toBe(0);
      }
      await leClient.query('ROLLBACK');
    } finally {
      leClient.release();
    }

    // 6. Direct SQL delete guard prevents deletes outside org_purge even as adminPool!
    await expect(
      adminPool.query(`DELETE FROM ludy_hr.employee_profile_change_request WHERE org_id = $1 AND id = $2`, [
        o.orgId,
        bankReq.requestId,
      ]),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('HR_PROFILE_CHANGE_REQUEST_DELETE_FORBIDDEN') });

    await expect(
      adminPool.query(`DELETE FROM ludy_hr.employment_letter_request WHERE org_id = $1 AND id = $2`, [
        o.orgId,
        incomeLetter.requestId,
      ]),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('HR_EMPLOYMENT_LETTER_REQUEST_DELETE_FORBIDDEN') });

    // 7. PDPL erasure on empA cancels any pending request and scrubs all PII & sealed columns across both Stage 11C tables.
    const pendingEmpALetter = await o.exec<HrEmploymentLetterSubmitResult>(o.staffA, 'hr.self.employment_letter.submit', {
      letterKind: 'employment_verification',
      includeSalary: false,
      purpose: 'Mục đích nhạy cảm cần xóa PDPL',
    });
    const pendingEmpAProfile = await o.exec<HrProfileChangeSubmitResult>(o.staffA, 'hr.self.profile_change.submit', {
      requestKind: 'emergency_contact',
      emergencyContact: 'Trần Thị Mẹ - 0919998888',
      reason: 'Cập nhật liên hệ khẩn cấp nhạy cảm',
    });

    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empA, endedOn: '2026-12-01' });
    const erasePrep = await adminPool.connect();
    try {
      await erasePrep.query('BEGIN');
      await erasePrep.query('SET LOCAL session_replication_role = replica');
      await erasePrep.query(
        `UPDATE ludy_hr.payroll_employee
            SET ended_on = ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
          WHERE id = $1`,
        [empA],
      );
      await erasePrep.query('COMMIT');
    } finally {
      erasePrep.release();
    }
    await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: empA }, asMfa(o.owner));

    const erasedProfiles = (
      await adminPool.query<{
        id: string;
        status: string;
        proposed_bank_code: string | null;
        proposed_bank_name: string | null;
        proposed_bank_account_masked: string | null;
        proposed_bank_account_sealed: string | null;
        proposed_phone: string | null;
        proposed_address: string | null;
        proposed_emergency_contact: string | null;
        reason: string | null;
        decision_note: string | null;
      }>(
        `SELECT id, status, proposed_bank_code, proposed_bank_name, proposed_bank_account_masked,
                proposed_bank_account_sealed, proposed_phone, proposed_address, proposed_emergency_contact,
                reason, decision_note
           FROM ludy_hr.employee_profile_change_request
          WHERE org_id = $1 AND employee_id = $2`,
        [o.orgId, empA],
      )
    ).rows;
    expect(erasedProfiles.length).toBeGreaterThanOrEqual(2);
    for (const row of erasedProfiles) {
      expect(row.proposed_bank_code).toBeNull();
      expect(row.proposed_bank_name).toBeNull();
      expect(row.proposed_bank_account_masked).toBeNull();
      expect(row.proposed_bank_account_sealed).toBeNull();
      expect(row.proposed_phone).toBeNull();
      expect(row.proposed_address).toBeNull();
      expect(row.proposed_emergency_contact).toBeNull();
      expect(row.reason).toBeNull();
      expect(row.decision_note).toBeNull();
      if (row.id === pendingEmpAProfile.requestId) {
        expect(row.status).toBe('cancelled');
      }
    }

    const erasedLetters = (
      await adminPool.query<{ id: string; status: string; purpose: string | null; decision_note: string | null }>(
        `SELECT id, status, purpose, decision_note
           FROM ludy_hr.employment_letter_request
          WHERE org_id = $1 AND employee_id = $2`,
        [o.orgId, empA],
      )
    ).rows;
    expect(erasedLetters.length).toBeGreaterThanOrEqual(2);
    for (const row of erasedLetters) {
      expect(row.purpose).toBeNull();
      expect(row.decision_note).toBeNull();
      if (row.id === pendingEmpALetter.requestId) {
        expect(row.status).toBe('cancelled');
      }
    }

    // Also keep empAdmin and empB clean so type imports stay meaningful.
    expect(empAdmin).toBeTruthy();
    expect(empB).toBeTruthy();

    // 8. org_purge deletes both Stage 11C tables cleanly ahead of payroll_employee.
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
    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 11C cleanup' });
    expect(purged.kind).toBe('purged');

    const leftProfile = (
      await adminPool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_hr.employee_profile_change_request WHERE org_id = $1`,
        [o.orgId],
      )
    ).rows[0]?.c;
    const leftLetters = (
      await adminPool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_hr.employment_letter_request WHERE org_id = $1`,
        [o.orgId],
      )
    ).rows[0]?.c;
    expect(leftProfile).toBe('0');
    expect(leftLetters).toBe('0');
  });
});
