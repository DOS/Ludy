// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for HR Stage 23 (S23-2, #8479):
// - 1-click contract addendum eSign bridge (hr.addendum.esign.link)
// - Auto-sync completed eSign addendums into payroll_employment + payroll_employee.job_title (hr.addendum.esign.sync)
// - contract_addendum_write_guard() trigger immutability (draft, pending_sign, completed, synced, voided, PDPL erasure)
// - Closed payroll run lock (assertDraftOrNoPayrollRun -> HR_RUN_NOT_DRAFT), same-day conflict, idempotency
// - Cross-org 404, narrow le_scope 404/403, self-approval block, and org_purge FK-safe cleanup
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrAddendumEsignSyncResult,
  HrAddendumPdfResult,
  HrAddendumView,
  HrAddendumWriteResult,
  HrEmployee,
  HrEmployeeErased,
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
  fileKey,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { PAYROLL_RULES } from '@ludy/l10n-vn';
import { addendumEsignSync, hrCommands, hrQueries } from '@ludy/mod-hr';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return { ...real, PAYROLL_RULES: real.PAYROLL_RULES.map((row) => ({ ...row })) };
});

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

suite('HR Stage 23 S23-2 contract addendum eSign bridge & payroll sync (#8479)', () => {
  const dbName = `ludy_test_hrs23_2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      upsertIdentity(db, { issuer: 'hrs232', subject: `${role}-${tag}`, email: `${role}-${tag}@hrs232.test`, name });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const staff = await person('staff', 'Nguyễn Văn An');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 23-2 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, admin, staff, viewer],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.query<O>(name, input, { actor, orgId });

    return { orgId, owner, admin, staff, viewer, exec, query };
  }

  async function ingestPdfAndCreateEnvelope(
    o: Awaited<ReturnType<typeof setupOrg>>,
    actorId: string,
    addendumId: string,
    sourceKind: 'hr_contract' | 'standalone' = 'hr_contract',
    sourceId: string | undefined = addendumId,
  ): Promise<{ fileId: string; envelopeId: string }> {
    const pdf = await o.query<HrAddendumPdfResult>(actorId, 'hr.addendum.pdf', {
      addendumId,
      includeSignTags: true,
    });
    const pdfBytes = Buffer.from(pdf.pdfBase64, 'base64');
    const storageKey = fileKey(o.orgId, pdf.sha256);
    const generation = await store.put(storageKey, new Uint8Array(pdfBytes), 'application/pdf');
    const { fileId } = await o.exec<{ fileId: string }>(actorId, 'kernel.file.ingest', {
      filename: pdf.filename,
      contentType: 'application/pdf',
      sizeBytes: pdfBytes.byteLength,
      sha256: pdf.sha256,
      storageKey,
      generation,
      source: 'sign_document',
    });
    const env = await o.exec<{ envelopeId: string }>(actorId, 'sign.envelope.create', {
      title: `Phụ lục HĐLĐ ${addendumId.slice(0, 8)}`,
      sourceKind,
      ...(sourceKind === 'hr_contract' && sourceId !== undefined ? { sourceId } : {}),
      sourceFileId: fileId,
      routingMode: 'sequential',
    });
    return { fileId, envelopeId: env.envelopeId };
  }

  async function ingestSyntheticPdfAndCreateEnvelope(
    o: Awaited<ReturnType<typeof setupOrg>>,
    actorId: string,
    title: string,
    sourceKind: 'hr_contract' | 'standalone',
    sourceId?: string,
  ): Promise<{ fileId: string; envelopeId: string }> {
    const pdfBytes = Buffer.from(`%PDF-1.4\n% ${title} ${randomUUID()}\n%%EOF\n`, 'utf8');
    const hash = sha256Hex(pdfBytes);
    const storageKey = fileKey(o.orgId, hash);
    const generation = await store.put(storageKey, new Uint8Array(pdfBytes), 'application/pdf');
    const { fileId } = await o.exec<{ fileId: string }>(actorId, 'kernel.file.ingest', {
      filename: `test-${hash.slice(0, 8)}.pdf`,
      contentType: 'application/pdf',
      sizeBytes: pdfBytes.byteLength,
      sha256: hash,
      storageKey,
      generation,
      source: 'sign_document',
    });
    const env = await o.exec<{ envelopeId: string }>(actorId, 'sign.envelope.create', {
      title,
      sourceKind,
      ...(sourceKind === 'hr_contract' && sourceId !== undefined ? { sourceId } : {}),
      sourceFileId: fileId,
      routingMode: 'sequential',
    });
    return { fileId, envelopeId: env.envelopeId };
  }

  async function setEnvelopeStatus(
    orgId: string,
    envelopeId: string,
    status: 'completed' | 'declined' | 'voided' | 'expired',
    sealedFileId: string | null = null,
  ): Promise<void> {
    const c = await adminPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `UPDATE ludy_sign.envelope
            SET status = $2,
                sealed_file_id = COALESCE($3, sealed_file_id)
          WHERE org_id = $1 AND id = $4`,
        [orgId, status, sealedFileId, envelopeId],
      );
      await c.query('COMMIT');
    } finally {
      c.release();
    }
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
    };
    rt = new Runtime(createDb(appPool), rtOpts).register({
      commands: [...kernelCommands, ...hrCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...signQueries],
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

  it('links eSign envelopes, syncs completed addendums atomically into payroll_employment, enforces trigger immutability, locks, RBAC, le_scope, PDPL erasure, and org_purge', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    const addedEmp = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Nguyễn Văn An',
        jobTitle: 'Chuyên viên Nhân sự',
        employment: {
          effectiveFrom: '2026-01-15',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
          payFunction: 'admin',
        },
      },
      asMfa(o.owner),
    );
    const empId = addedEmp.employeeId as string;
    const baseEmploymentId = addedEmp.employmentId as string;

    const hourlyEmp = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Lê Thị Hoa',
        jobTitle: 'Cộng tác viên Kho',
        employment: {
          effectiveFrom: '2026-02-01',
          contractType: 'fixed_term',
          termMonths: 12,
          fixedTermSequence: 1,
          region: 'II',
          payBasis: 'hourly',
          hourlyRate: '50000',
          scheduledHoursPerDay: '8',
          baseWage: '0',
          payFunction: 'production',
        },
      },
      asMfa(o.owner),
    );
    const hourlyEmpId = hourlyEmp.employeeId as string;
    const hourlyEmploymentId = hourlyEmp.employmentId as string;

    // 1. Draft addendum cannot be linked via eSign or mutated with eSign columns in SQL.
    const draftAddendum = await o.exec<HrAddendumWriteResult>(o.admin, 'hr.addendum.create', {
      employeeId: empId,
      employmentId: baseEmploymentId,
      addendumNumber: 'PL-2026-01',
      effectiveOn: '2026-06-01',
      changeSummary: 'Điều chỉnh lương cơ bản và chức danh từ tháng 6/2026.',
      previousPayRate: '15000000',
      newPayRate: '20500000.50',
      previousTitle: 'Chuyên viên Nhân sự',
      newTitle: 'Trưởng nhóm Nhân sự',
    });

    const { fileId: file1, envelopeId: envValid1 } = await ingestPdfAndCreateEnvelope(
      o,
      o.owner,
      draftAddendum.addendumId,
      'hr_contract',
      draftAddendum.addendumId,
    );

    await expect(
      o.exec(o.owner, 'hr.addendum.esign.link', {
        addendumId: draftAddendum.addendumId,
        signEnvelopeId: envValid1,
      }),
    ).rejects.toMatchObject({ code: 'HR_ADDENDUM_ESIGN_NOT_ISSUED', status: 409 });

    await expect(
      adminPool.query(
        `UPDATE ludy_hr.contract_addendum SET sign_envelope_id = $2, esign_status = 'pending_sign' WHERE org_id = $1 AND id = $3`,
        [o.orgId, envValid1, draftAddendum.addendumId],
      ),
    ).rejects.toThrow(/HR_ADDENDUM_ISSUED_IMMUTABLE/);

    // Issue addendum -> invalid sourceKind or wrong sourceId envelope is rejected cleanly (422).
    await o.exec(o.owner, 'hr.addendum.issue', { addendumId: draftAddendum.addendumId });
    const { envelopeId: envStandalone } = await ingestSyntheticPdfAndCreateEnvelope(
      o,
      o.owner,
      'Standalone test envelope',
      'standalone',
    );
    await expect(
      o.exec(o.owner, 'hr.addendum.esign.link', {
        addendumId: draftAddendum.addendumId,
        signEnvelopeId: envStandalone,
      }),
    ).rejects.toMatchObject({ code: 'HR_ADDENDUM_ESIGN_SOURCE_MISMATCH', status: 422 });

    const { envelopeId: envWrongSourceId } = await ingestSyntheticPdfAndCreateEnvelope(
      o,
      o.owner,
      'Wrong sourceId HR envelope',
      'hr_contract',
      randomUUID(),
    );
    await expect(
      o.exec(o.owner, 'hr.addendum.esign.link', {
        addendumId: draftAddendum.addendumId,
        signEnvelopeId: envWrongSourceId,
      }),
    ).rejects.toMatchObject({ code: 'HR_ADDENDUM_ESIGN_SOURCE_MISMATCH', status: 422 });

    const { envelopeId: envEmployeeSourceId } = await ingestSyntheticPdfAndCreateEnvelope(
      o,
      o.owner,
      'Employee sourceId HR envelope',
      'hr_contract',
      empId,
    );
    await expect(
      o.exec(o.owner, 'hr.addendum.esign.link', {
        addendumId: draftAddendum.addendumId,
        signEnvelopeId: envEmployeeSourceId,
      }),
    ).rejects.toMatchObject({ code: 'HR_ADDENDUM_ESIGN_SOURCE_MISMATCH', status: 422 });

    const { envelopeId: envNullSourceId } = await ingestSyntheticPdfAndCreateEnvelope(
      o,
      o.owner,
      'Null sourceId HR envelope',
      'hr_contract',
      randomUUID(),
    );
    const nullSourceClient = await adminPool.connect();
    try {
      await nullSourceClient.query('BEGIN');
      await nullSourceClient.query('SET LOCAL session_replication_role = replica');
      await nullSourceClient.query(
        `UPDATE ludy_sign.envelope SET source_id = NULL WHERE org_id = $1 AND id = $2`,
        [o.orgId, envNullSourceId],
      );
      await nullSourceClient.query('COMMIT');
    } finally {
      nullSourceClient.release();
    }
    await expect(
      o.exec(o.owner, 'hr.addendum.esign.link', {
        addendumId: draftAddendum.addendumId,
        signEnvelopeId: envNullSourceId,
      }),
    ).rejects.toMatchObject({ code: 'HR_ADDENDUM_ESIGN_SOURCE_MISMATCH', status: 422 });

    // Cross-org envelope returns 404.
    await expect(
      o2.exec(o2.owner, 'hr.addendum.esign.link', {
        addendumId: draftAddendum.addendumId,
        signEnvelopeId: envValid1,
      }),
    ).rejects.toMatchObject({ code: 'HR_ADDENDUM_NOT_FOUND', status: 404 });

    // 2. Link valid hr_contract envelope -> sets pending_sign, blocks re-linking while active.
    const linked1 = await o.exec<HrAddendumView>(o.owner, 'hr.addendum.esign.link', {
      addendumId: draftAddendum.addendumId,
      signEnvelopeId: envValid1,
      pdfFileId: file1,
    });
    expect(linked1).toMatchObject({
      id: draftAddendum.addendumId,
      signEnvelopeId: envValid1,
      signedPdfFileId: file1,
      esignStatus: 'pending_sign',
      syncedEmploymentId: null,
      syncedAt: null,
    });

    // Idempotent re-link with the SAME pending envelope succeeds cleanly.
    const idempotentRelink = await o.exec<HrAddendumView>(o.owner, 'hr.addendum.esign.link', {
      addendumId: draftAddendum.addendumId,
      signEnvelopeId: envValid1,
    });
    expect(idempotentRelink.signEnvelopeId).toBe(envValid1);
    expect(idempotentRelink.esignStatus).toBe('pending_sign');

    // Linking a DIFFERENT envelope while pending_sign rejects with 409 HR_ADDENDUM_ESIGN_ALREADY_LINKED.
    const { envelopeId: envOtherForSame } = await ingestPdfAndCreateEnvelope(
      o,
      o.owner,
      draftAddendum.addendumId,
      'hr_contract',
      draftAddendum.addendumId,
    );
    await expect(
      o.exec(o.owner, 'hr.addendum.esign.link', {
        addendumId: draftAddendum.addendumId,
        signEnvelopeId: envOtherForSame,
      }),
    ).rejects.toMatchObject({ code: 'HR_ADDENDUM_ESIGN_ALREADY_LINKED', status: 409 });

    // Trigger blocks replacing active pending_sign envelope directly in SQL.
    await expect(
      adminPool.query(
        `UPDATE ludy_hr.contract_addendum SET sign_envelope_id = $2 WHERE org_id = $1 AND id = $3`,
        [o.orgId, envWrongSourceId, draftAddendum.addendumId],
      ),
    ).rejects.toThrow(/HR_ADDENDUM_ISSUED_IMMUTABLE/);

    // 3. Declined envelope syncs esign_status = 'declined' with zero salary change, then allows re-linking a new envelope!
    await setEnvelopeStatus(o.orgId, envValid1, 'declined');
    const declinedSync = await o.exec<HrAddendumEsignSyncResult>(o.owner, 'hr.addendum.esign.sync', {
      addendumId: draftAddendum.addendumId,
    });
    expect(declinedSync).toMatchObject({
      checkedCount: 1,
      completedCount: 0,
      declinedCount: 1,
      syncedCount: 0,
      skippedConflictCount: 0,
    });
    expect(declinedSync.items[0]).toMatchObject({
      addendumId: draftAddendum.addendumId,
      esignStatus: 'declined',
      outcome: 'declined',
      syncedEmploymentId: null,
    });

    const empBeforeSync = await o.query<HrEmployee>(o.owner, 'hr.payroll.employee.get', { employeeId: empId }, asMfa(o.owner));
    expect(empBeforeSync.employments).toHaveLength(1);
    expect(empBeforeSync.jobTitle).toBe('Chuyên viên Nhân sự');

    // Batch sync after a declined addendum must exclude the terminal declined row so it cannot starve active ones.
    const batchAfterDeclined = await o.exec<HrAddendumEsignSyncResult>(o.owner, 'hr.addendum.esign.sync', {
      employeeId: empId,
    });
    expect(batchAfterDeclined.checkedCount).toBe(0);

    // Re-link a fresh envelope after declined -> succeeds cleanly!
    const { fileId: file2, envelopeId: envValid2 } = await ingestPdfAndCreateEnvelope(
      o,
      o.owner,
      draftAddendum.addendumId,
      'hr_contract',
      draftAddendum.addendumId,
    );
    const relinked = await o.exec<HrAddendumView>(o.owner, 'hr.addendum.esign.link', {
      addendumId: draftAddendum.addendumId,
      signEnvelopeId: envValid2,
      pdfFileId: file2,
    });
    expect(relinked.signEnvelopeId).toBe(envValid2);
    expect(relinked.esignStatus).toBe('pending_sign');

    // 4. Self-approval guard: non-sole-owner admin cannot sync an addendum they created or for themselves.
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empId, userId: o.staff }, asMfa(o.owner));
    await setEnvelopeStatus(o.orgId, envValid2, 'completed', file2);

    // Owner (non-sole because admin exists) is fine for staff's addendum created by admin;
    // admin who created draftAddendum IS blocked by self-approval guard!
    await expect(
      o.exec(o.admin, 'hr.addendum.esign.sync', { addendumId: draftAddendum.addendumId }),
    ).rejects.toMatchObject({ code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 });

    // RBAC: member and viewer are denied 403.
    await expect(
      o.exec(o.staff, 'hr.addendum.esign.sync', { addendumId: draftAddendum.addendumId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.viewer, 'hr.addendum.esign.link', { addendumId: draftAddendum.addendumId, signEnvelopeId: envValid2 }),
    ).rejects.toMatchObject({ status: 403 });

    // 5. Completed sync creates exact decimal payroll_employment row + updates job_title + sets synced_employment_id!
    const completedSync = await o.exec<HrAddendumEsignSyncResult>(o.owner, 'hr.addendum.esign.sync', {
      addendumId: draftAddendum.addendumId,
    });
    expect(completedSync).toMatchObject({
      checkedCount: 1,
      completedCount: 1,
      declinedCount: 0,
      syncedCount: 1,
      skippedConflictCount: 0,
    });
    const syncedEmploymentId = completedSync.items[0]!.syncedEmploymentId!;
    expect(syncedEmploymentId).toBeTruthy();

    const empAfterSync = await o.query<HrEmployee>(o.owner, 'hr.payroll.employee.get', { employeeId: empId }, asMfa(o.owner));
    expect(empAfterSync.jobTitle).toBe('Trưởng nhóm Nhân sự');
    expect(empAfterSync.employments).toHaveLength(2);
    const newestTerm = empAfterSync.employments[0]!;
    expect(newestTerm).toMatchObject({
      id: syncedEmploymentId,
      effectiveFrom: '2026-06-01',
      contractType: 'indefinite',
      region: 'I',
      payFunction: 'admin',
      payBasis: 'monthly',
      baseWage: '20500000.50',
    });

    const addendumsAfterSync = await o.query<HrAddendumView[]>(o.owner, 'hr.addendum.list', { employeeId: empId });
    expect(addendumsAfterSync[0]).toMatchObject({
      id: draftAddendum.addendumId,
      esignStatus: 'completed',
      syncedEmploymentId,
      signedPdfFileId: file2,
    });
    expect(addendumsAfterSync[0]!.syncedAt).toBeTruthy();

    // Idempotency: re-running sync NEVER duplicates payroll_employment.
    const repeatSync = await o.exec<HrAddendumEsignSyncResult>(o.owner, 'hr.addendum.esign.sync', {
      addendumId: draftAddendum.addendumId,
    });
    expect(repeatSync).toEqual({
      checkedCount: 0,
      completedCount: 0,
      declinedCount: 0,
      syncedCount: 0,
      skippedConflictCount: 0,
      items: [],
    });
    const empAfterRepeat = await o.query<HrEmployee>(o.owner, 'hr.payroll.employee.get', { employeeId: empId }, asMfa(o.owner));
    expect(empAfterRepeat.employments).toHaveLength(2);

    // 5b. Regression: title-only addendum pointing to original E0 after raise E1 (20500000.50) must preserve 20500000.50!
    const titleOnlyAdd = await o.exec<HrAddendumWriteResult>(o.owner, 'hr.addendum.create', {
      employeeId: empId,
      employmentId: baseEmploymentId,
      addendumNumber: 'PL-TITLE-2026-07',
      effectiveOn: '2026-07-01',
      changeSummary: 'Bổ nhiệm Phó phòng Nhân sự, giữ nguyên mức lương hiện hưởng.',
      previousTitle: 'Trưởng nhóm Nhân sự',
      newTitle: 'Phó phòng Nhân sự',
      issueImmediately: true,
    });
    const { fileId: titleFile, envelopeId: titleEnv } = await ingestPdfAndCreateEnvelope(
      o,
      o.owner,
      titleOnlyAdd.addendumId,
      'hr_contract',
      titleOnlyAdd.addendumId,
    );
    await o.exec(o.owner, 'hr.addendum.esign.link', {
      addendumId: titleOnlyAdd.addendumId,
      signEnvelopeId: titleEnv,
    });
    await setEnvelopeStatus(o.orgId, titleEnv, 'completed', titleFile);
    const titleSync = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
      addendumId: titleOnlyAdd.addendumId,
    });
    expect(titleSync.syncedCount).toBe(1);
    const empAfterTitleOnly = await o.query<HrEmployee>(o.owner, 'hr.payroll.employee.get', { employeeId: empId }, asMfa(o.owner));
    expect(empAfterTitleOnly.jobTitle).toBe('Phó phòng Nhân sự');
    expect(empAfterTitleOnly.employments[0]).toMatchObject({
      effectiveFrom: '2026-07-01',
      baseWage: '20500000.50',
    });

    // 5c. Future-dated addendum (effective_on > todayVn) creates future payroll_employment row without overwriting current job_title early.
    const futureAdd = await o.exec<HrAddendumWriteResult>(o.owner, 'hr.addendum.create', {
      employeeId: empId,
      employmentId: baseEmploymentId,
      addendumNumber: 'PL-FUTURE-2027-06',
      effectiveOn: '2027-06-01',
      changeSummary: 'Thỏa thuận bổ nhiệm tương lai từ 01/06/2027.',
      previousTitle: 'Phó phòng Nhân sự',
      newTitle: 'Giám đốc Nhân sự Tương lai',
      issueImmediately: true,
    });
    const { fileId: futureFile, envelopeId: futureEnv } = await ingestPdfAndCreateEnvelope(
      o,
      o.owner,
      futureAdd.addendumId,
      'hr_contract',
      futureAdd.addendumId,
    );
    await o.exec(o.owner, 'hr.addendum.esign.link', {
      addendumId: futureAdd.addendumId,
      signEnvelopeId: futureEnv,
    });
    await setEnvelopeStatus(o.orgId, futureEnv, 'completed', futureFile);
    const futureSync = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
      addendumId: futureAdd.addendumId,
    });
    expect(futureSync.syncedCount).toBe(1);
    const empAfterFuture = await o.query<HrEmployee>(o.owner, 'hr.payroll.employee.get', { employeeId: empId }, asMfa(o.owner));
    expect(empAfterFuture.jobTitle).toBe('Phó phòng Nhân sự');
    expect(empAfterFuture.employments[0]).toMatchObject({
      effectiveFrom: '2027-06-01',
      baseWage: '20500000.50',
    });

    // 5d. Out-of-order sync: syncing an older title addendum after a newer effective synced title addendum must NOT revert job_title.
    const newerTitleAdd = await o.exec<HrAddendumWriteResult>(o.owner, 'hr.addendum.create', {
      employeeId: empId,
      employmentId: baseEmploymentId,
      addendumNumber: 'PL-TITLE-NEWER-0710',
      effectiveOn: '2026-07-10',
      changeSummary: 'Bổ nhiệm Giám đốc Nhân sự từ 10/07/2026.',
      previousTitle: 'Phó phòng Nhân sự',
      newTitle: 'Giám đốc Nhân sự',
      issueImmediately: true,
    });
    const { fileId: newerTitleFile, envelopeId: newerTitleEnv } = await ingestPdfAndCreateEnvelope(
      o,
      o.owner,
      newerTitleAdd.addendumId,
      'hr_contract',
      newerTitleAdd.addendumId,
    );
    await o.exec(o.owner, 'hr.addendum.esign.link', {
      addendumId: newerTitleAdd.addendumId,
      signEnvelopeId: newerTitleEnv,
    });
    await setEnvelopeStatus(o.orgId, newerTitleEnv, 'completed', newerTitleFile);
    const newerTitleSync = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
      addendumId: newerTitleAdd.addendumId,
    });
    expect(newerTitleSync.syncedCount).toBe(1);

    const olderTitleAdd = await o.exec<HrAddendumWriteResult>(o.owner, 'hr.addendum.create', {
      employeeId: empId,
      employmentId: baseEmploymentId,
      addendumNumber: 'PL-TITLE-OLDER-0615',
      effectiveOn: '2026-06-15',
      changeSummary: 'Bổ sung chức danh cũ hiệu lực 15/06/2026.',
      previousTitle: 'Trưởng nhóm Nhân sự',
      newTitle: 'Chuyên viên Cao cấp',
      issueImmediately: true,
    });
    const { fileId: olderTitleFile, envelopeId: olderTitleEnv } = await ingestPdfAndCreateEnvelope(
      o,
      o.owner,
      olderTitleAdd.addendumId,
      'hr_contract',
      olderTitleAdd.addendumId,
    );
    await o.exec(o.owner, 'hr.addendum.esign.link', {
      addendumId: olderTitleAdd.addendumId,
      signEnvelopeId: olderTitleEnv,
    });
    await setEnvelopeStatus(o.orgId, olderTitleEnv, 'completed', olderTitleFile);
    const olderTitleSync = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
      addendumId: olderTitleAdd.addendumId,
    });
    expect(olderTitleSync.syncedCount).toBe(1);

    const empAfterOutOfOrder = await o.query<HrEmployee>(
      o.owner,
      'hr.payroll.employee.get',
      { employeeId: empId },
      asMfa(o.owner),
    );
    expect(empAfterOutOfOrder.jobTitle).toBe('Giám đốc Nhân sự');

    // Linking an envelope already linked to another addendum is rejected with 409 HR_ADDENDUM_ESIGN_ALREADY_LINKED.
    const unlinkedAdd = await o.exec<HrAddendumWriteResult>(o.owner, 'hr.addendum.create', {
      employeeId: empId,
      employmentId: baseEmploymentId,
      addendumNumber: 'PL-UNLINKED-DUP-ENV',
      effectiveOn: '2026-07-15',
      changeSummary: 'Phụ lục kiểm tra trùng hồ sơ ký số.',
      issueImmediately: true,
    });
    await expect(
      o.exec(o.owner, 'hr.addendum.esign.link', {
        addendumId: unlinkedAdd.addendumId,
        signEnvelopeId: envValid2,
      }),
    ).rejects.toMatchObject({ code: 'HR_ADDENDUM_ESIGN_ALREADY_LINKED', status: 409 });
    await o.exec(o.owner, 'hr.addendum.void', {
      addendumId: unlinkedAdd.addendumId,
      reason: 'Dọn dẹp phụ lục test',
    });

    // Synced addendum cannot be voided, re-linked, or altered in SQL.
    await expect(
      o.exec(o.owner, 'hr.addendum.void', { addendumId: draftAddendum.addendumId, reason: 'Thử hủy sau đồng bộ' }),
    ).rejects.toMatchObject({ code: 'HR_ADDENDUM_SYNCED_IMMUTABLE', status: 409 });

    await expect(
      adminPool.query(
        `UPDATE ludy_hr.contract_addendum SET status = 'voided', voided_at = now(), void_reason = 'sql' WHERE org_id = $1 AND id = $2`,
        [o.orgId, draftAddendum.addendumId],
      ),
    ).rejects.toThrow(/HR_ADDENDUM_SYNCED_IMMUTABLE/);

    await expect(
      adminPool.query(
        `UPDATE ludy_hr.contract_addendum SET synced_employment_id = NULL, synced_at = NULL WHERE org_id = $1 AND id = $2`,
        [o.orgId, draftAddendum.addendumId],
      ),
    ).rejects.toThrow(/HR_ADDENDUM_SYNCED_IMMUTABLE/);

    // 6. Hourly pay basis addendum updates hourly_rate while preserving fixed_term metadata.
    const hourlyAdd = await o.exec<HrAddendumWriteResult>(o.owner, 'hr.addendum.create', {
      employeeId: hourlyEmpId,
      employmentId: hourlyEmploymentId,
      addendumNumber: 'PL-HOURLY-01',
      effectiveOn: '2026-07-01',
      changeSummary: 'Tăng đơn giá giờ làm việc từ tháng 7/2026.',
      previousPayRate: '50000',
      newPayRate: '62500.25',
      issueImmediately: true,
    });
    const { fileId: hourlyFile, envelopeId: hourlyEnv } = await ingestPdfAndCreateEnvelope(
      o,
      o.owner,
      hourlyAdd.addendumId,
      'hr_contract',
      hourlyAdd.addendumId,
    );
    await o.exec(o.owner, 'hr.addendum.esign.link', {
      addendumId: hourlyAdd.addendumId,
      signEnvelopeId: hourlyEnv,
    });
    await setEnvelopeStatus(o.orgId, hourlyEnv, 'completed', hourlyFile);
    const hourlySync = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
      employeeId: hourlyEmpId,
    });
    expect(hourlySync.syncedCount).toBe(1);
    const hourlyEmpAfter = await o.query<HrEmployee>(
      o.owner,
      'hr.payroll.employee.get',
      { employeeId: hourlyEmpId },
      asMfa(o.owner),
    );
    expect(hourlyEmpAfter.employments[0]).toMatchObject({
      effectiveFrom: '2026-07-01',
      contractType: 'fixed_term',
      contractEndOn: '2027-01-31',
      payBasis: 'hourly',
      hourlyRate: '62500.25',
      scheduledHoursPerDay: '8.00',
    });

    // 7. Closed/approved payroll run blocks sync (HR_RUN_NOT_DRAFT 409 when targeted, skippedConflictCount in batch).
    const savedRuleStatuses = PAYROLL_RULES.map((row) => row.status);
    for (const row of PAYROLL_RULES) (row as { status: string }).status = 'confirmed';
    let runOpened!: HrRunWritten;
    try {
      runOpened = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-08' });
      const runSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: runOpened.runId });
      const hourlyLine = runSheet.lines.find((l) => l.employeeId === hourlyEmpId);
      expect(hourlyLine).toBeDefined();
      await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
        lineId: hourlyLine!.id,
        inputs: { workedHours: '160' },
      });
      const updatedRunSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: runOpened.runId });
      await o.exec(
        o.owner,
        'hr.payroll.run.approve',
        { runId: runOpened.runId, fingerprint: updatedRunSheet.fingerprint, acceptFlags: true },
        asMfa(o.owner),
      );
    } finally {
      PAYROLL_RULES.forEach((row, idx) => {
        const prev = savedRuleStatuses[idx];
        if (prev !== undefined) (row as { status: string }).status = prev;
      });
    }

    const lockedAdd = await o.exec<HrAddendumWriteResult>(o.owner, 'hr.addendum.create', {
      employeeId: empId,
      employmentId: baseEmploymentId,
      addendumNumber: 'PL-LOCKED-08',
      effectiveOn: '2026-08-01',
      changeSummary: 'Điều chỉnh lương trong kỳ đã duyệt bảng lương.',
      previousPayRate: '20500000.50',
      newPayRate: '22000000',
      issueImmediately: true,
    });
    const { fileId: lockedFile, envelopeId: lockedEnv } = await ingestPdfAndCreateEnvelope(
      o,
      o.owner,
      lockedAdd.addendumId,
      'hr_contract',
      lockedAdd.addendumId,
    );
    await o.exec(o.owner, 'hr.addendum.esign.link', {
      addendumId: lockedAdd.addendumId,
      signEnvelopeId: lockedEnv,
    });
    await setEnvelopeStatus(o.orgId, lockedEnv, 'completed', lockedFile);

    await expect(
      o.exec(o.admin, 'hr.addendum.esign.sync', { addendumId: lockedAdd.addendumId }),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_DRAFT', status: 409 });

    // Batch sync records conflict cleanly without prematurely locking esign_status = 'completed' (allows retry/void).
    const batchLocked = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
      employeeId: empId,
    });
    expect(batchLocked).toMatchObject({
      checkedCount: 1,
      completedCount: 1,
      syncedCount: 0,
      skippedConflictCount: 1,
    });
    expect(batchLocked.items[0]).toMatchObject({
      addendumId: lockedAdd.addendumId,
      esignStatus: 'pending_sign',
      outcome: 'skipped_conflict',
      errorCode: 'HR_RUN_NOT_DRAFT',
      syncedEmploymentId: null,
    });

    // Because skipped_conflict did not lock esign_status = 'completed', the addendum remains voidable;
    // an addendum for the next unapproved month ('2026-09') syncs cleanly while '2026-08' stays approved.
    await o.exec(o.owner, 'hr.addendum.void', {
      addendumId: lockedAdd.addendumId,
      reason: 'Hủy để lập phụ lục hiệu lực kỳ sau',
    });
    const afterVoidSync = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
      employeeId: empId,
    });
    expect(afterVoidSync).toMatchObject({
      checkedCount: 0,
      skippedConflictCount: 0,
      syncedCount: 0,
    });

    const nextMonthAdd = await o.exec<HrAddendumWriteResult>(o.owner, 'hr.addendum.create', {
      employeeId: empId,
      employmentId: baseEmploymentId,
      addendumNumber: 'PL-NEXT-09',
      effectiveOn: '2026-09-01',
      changeSummary: 'Điều chỉnh lương áp dụng từ tháng 9/2026.',
      previousPayRate: '20500000.50',
      newPayRate: '22000000',
      issueImmediately: true,
    });
    const { fileId: nextMonthFile, envelopeId: nextMonthEnv } = await ingestPdfAndCreateEnvelope(
      o,
      o.owner,
      nextMonthAdd.addendumId,
      'hr_contract',
      nextMonthAdd.addendumId,
    );
    await o.exec(o.owner, 'hr.addendum.esign.link', {
      addendumId: nextMonthAdd.addendumId,
      signEnvelopeId: nextMonthEnv,
    });
    await setEnvelopeStatus(o.orgId, nextMonthEnv, 'completed', nextMonthFile);
    const nextMonthSync = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
      employeeId: empId,
    });
    expect(nextMonthSync).toMatchObject({
      checkedCount: 1,
      completedCount: 1,
      syncedCount: 1,
      skippedConflictCount: 0,
    });
    expect(nextMonthSync.items[0]).toMatchObject({
      addendumId: nextMonthAdd.addendumId,
      esignStatus: 'completed',
      outcome: 'synced',
    });

    // 8. Same-day effective_on conflict rejects cleanly with HR_ADDENDUM_SYNC_CONFLICT (409).
    const sameDayAdd = await o.exec<HrAddendumWriteResult>(o.owner, 'hr.addendum.create', {
      employeeId: empId,
      employmentId: baseEmploymentId,
      addendumNumber: 'PL-DUP-DAY',
      effectiveOn: '2026-06-01',
      changeSummary: 'Phụ lục trùng ngày hiệu lực 2026-06-01.',
      previousPayRate: '20500000.50',
      newPayRate: '23000000',
      issueImmediately: true,
    });
    const { fileId: sameDayFile, envelopeId: sameDayEnv } = await ingestPdfAndCreateEnvelope(
      o,
      o.owner,
      sameDayAdd.addendumId,
      'hr_contract',
      sameDayAdd.addendumId,
    );
    await o.exec(o.owner, 'hr.addendum.esign.link', {
      addendumId: sameDayAdd.addendumId,
      signEnvelopeId: sameDayEnv,
    });
    await setEnvelopeStatus(o.orgId, sameDayEnv, 'completed', sameDayFile);
    await expect(
      o.exec(o.admin, 'hr.addendum.esign.sync', { addendumId: sameDayAdd.addendumId }),
    ).rejects.toMatchObject({ code: 'HR_ADDENDUM_SYNC_CONFLICT', status: 409 });

    // 8b. Zero new_pay_rate on monthly addendum sync rejects cleanly with 422 HR_ADDENDUM_INVALID_PAY_RATE.
    const zeroRateAdd = await o.exec<HrAddendumWriteResult>(o.owner, 'hr.addendum.create', {
      employeeId: empId,
      employmentId: baseEmploymentId,
      addendumNumber: 'PL-ZERO-RATE',
      effectiveOn: '2026-07-20',
      changeSummary: 'Kiểm tra từ chối mức lương 0 khi đồng bộ lương tháng.',
      previousPayRate: '20500000.50',
      newPayRate: '0',
      issueImmediately: true,
    });
    const { fileId: zeroFile, envelopeId: zeroEnv } = await ingestPdfAndCreateEnvelope(
      o,
      o.owner,
      zeroRateAdd.addendumId,
      'hr_contract',
      zeroRateAdd.addendumId,
    );
    await o.exec(o.owner, 'hr.addendum.esign.link', {
      addendumId: zeroRateAdd.addendumId,
      signEnvelopeId: zeroEnv,
    });
    await setEnvelopeStatus(o.orgId, zeroEnv, 'completed', zeroFile);
    await expect(
      o.exec(o.admin, 'hr.addendum.esign.sync', { addendumId: zeroRateAdd.addendumId }),
    ).rejects.toMatchObject({ code: 'HR_ADDENDUM_INVALID_PAY_RATE', status: 422 });
    await o.exec(o.owner, 'hr.addendum.void', {
      addendumId: zeroRateAdd.addendumId,
      reason: 'Dọn dẹp phụ lục mức lương 0',
    });

    // 9. Cross-org 404 & narrow le_scope (404 under RLS, 403 defense-in-depth without RLS).
    await expect(
      o2.exec(o2.owner, 'hr.addendum.esign.sync', { addendumId: draftAddendum.addendumId }),
    ).rejects.toMatchObject({ code: 'HR_ADDENDUM_NOT_FOUND', status: 404 });

    const [branch] = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhanh S23-2', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows;
    const adminDb = createDb(adminPool);
    const makeSyncCtx = (trx: Parameters<typeof addendumEsignSync.handler>[0]['trx']) =>
      ({
        trx,
        orgId: o.orgId,
        actor: asMfa(o.admin),
        role: 'admin' as const,
        query: async () => ({ status: 'not_installed' as const, module: 'sign' }),
        reviserOf: () => null,
        agent: null,
        memberVy: null,
        installed: () => true,
        command: () => null,
        open: async () => ({ erased: true as const }),
        openMany: async () => [],
        commandId: randomUUID(),
        proposalId: null,
        now: new Date(),
        build: 'test',
        emit: async () => randomUUID(),
        activity: async () => {},
        audit: () => {},
        permissionEntity: () => {},
        seal: async () => 'sealed',
        resealSubject: async (_from, _to, items) => items.map((i) => i.sealed),
        subjectHash: async () => '0'.repeat(64),
        keyedHash: () => '0'.repeat(64),
        keyedHashKeyId: () => 'k1',
        run: async () => {
          throw new Error('not used');
        },
        tryRun: async () => {
          throw new Error('not used');
        },
        numbering: {
          allocate: async () => {
            throw new Error('unexpected allocate');
          },
          void: async () => {
            throw new Error('unexpected void');
          },
        },
      }) satisfies Parameters<typeof addendumEsignSync.handler>[0];

    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.admin}::uuid,
        'role', 'admin', 'le_scope', jsonb_build_array(${branch!.id}::text), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
      await expect(addendumEsignSync.handler(makeSyncCtx(trx), { addendumId: draftAddendum.addendumId })).rejects.toMatchObject({
        code: 'HR_ADDENDUM_NOT_FOUND',
        status: 404,
      });
    });

    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.admin}::uuid,
        'role', 'admin', 'le_scope', jsonb_build_array(${branch!.id}::text), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await expect(addendumEsignSync.handler(makeSyncCtx(trx), { addendumId: draftAddendum.addendumId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
    });

    // 10. PDPL erasure works cleanly even on employees with linked/synced eSign addendums, and blocks post-erasure edits.
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empId, endedOn: '2026-09-30' });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`,
      [o.orgId, empId],
    );
    const erased = await o.exec<HrEmployeeErased>(
      o.owner,
      'hr.payroll.employee.erase',
      { employeeId: empId },
      asMfa(o.owner),
    );
    expect(erased.cleared).toContain('contract addendum summaries, titles and void reasons');

    const { rows: [erasedAddRow] } = await adminPool.query<{
      change_summary: string;
      new_title: string | null;
      synced_employment_id: string | null;
      esign_status: string | null;
    }>(
      `SELECT change_summary, new_title, synced_employment_id, esign_status
         FROM ludy_hr.contract_addendum WHERE org_id = $1 AND id = $2`,
      [o.orgId, draftAddendum.addendumId],
    );
    expect(erasedAddRow).toMatchObject({
      change_summary: '[erased]',
      new_title: null,
      synced_employment_id: syncedEmploymentId,
      esign_status: 'completed',
    });

    await expect(
      adminPool.query(
        `UPDATE ludy_hr.contract_addendum SET esign_status = 'voided' WHERE org_id = $1 AND id = $2`,
        [o.orgId, draftAddendum.addendumId],
      ),
    ).rejects.toThrow(/HR_ADDENDUM_ERASE_IMMUTABLE/);

    // 11. org_purge deletes contract_addendum (with synced_employment_id FK) cleanly.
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
    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 23-2 purge check' });
    expect(purged.kind).toBe('purged');
    const cntRes = await adminPool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_hr.contract_addendum WHERE org_id = $1`,
      [o.orgId],
    );
    expect(cntRes.rows[0]?.cnt).toBe(0);
  });
});
