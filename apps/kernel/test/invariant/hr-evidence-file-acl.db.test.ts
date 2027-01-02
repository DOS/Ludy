// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariant suite for dedicated 'hr_evidence' file source and ACL (#13235):
// - owner/admin-only upload.begin and file.ingest (member/viewer refused 403)
// - zero kernel.file.ingested events and quiet duplicate idempotency
// - strict isolation against agreement/upload/expense_receipt/social/import (inbound email stays duplicate)
// - hr.certificates.create refuses 'agreement' source (409 FILE_SOURCE_CONFLICT)
// - whole-org owner/admin preview & attach deduplicated unattached hr_evidence; member/viewer/foreign org 404
// - attached hr_evidence enforces employee_certificate RLS (owner, admin, linked self = 200; other member, viewer,
//   foreign org, agent, narrowed le_scope including uploading admin = 404)
// - PDPL erasure sets a one-way erased_at tombstone on orphaned hr_evidence rows so owner, admin, linked member,
//   and system all receive 404 while shared files stay readable until the last linked employee is erased
// - entity-scoped HR admin may preview/attach their own unattached upload pinned inside their allowed le_scope;
//   another entity-scoped admin or same-entity non-uploader gets 404; cross-entity attachment is refused
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, EXPORT_TABLES, kernelCommands, kernelQueries, readAccessibleOrgFile, upsertIdentity } from '@ludy/kernel';
import {
  localDateInTimeZone,
  type HrCertificateWriteResult,
  type HrEmployeeErased,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbPool,
  createRawPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR evidence file source isolation and HR/self ACL invariants (#13235)', () => {
  const dbName = `ludy_inv_hr_ev_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  let ids: DbIdentifiers;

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
  const SYSTEM = { type: 'system' as const, component: 'hr-evidence-inv-test' };

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr-ev-inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hrevinv.test`,
        name,
      });
    const owner = await person('owner', 'Org Owner');
    const admin = await person('admin', 'HR Manager');
    const staffA = await person('staffa', 'Alice Evidence');
    const staffB = await person('staffb', 'Bob Other');
    const viewer = await person('viewer', 'Read Only Viewer');

    const { orgId } = await createOrg(rt, asUser(owner), `Org Inv HR Ev ${tag}`);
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
    const rootPool = createRawPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, ids);

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'test-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'test-worker-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 2 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 2 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });

    workerRt = new Runtime(createDb(workerPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createRawPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('enforces dedicated hr_evidence source isolation, RBAC, and HR/self-scoped read ACL (#13235)', async () => {
    const o = await setupOrg();
    const otherOrg = await setupOrg();

    const empA = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Alice Evidence',
        jobTitle: 'Safety Specialist',
        employment: {
          effectiveFrom: '2025-01-10',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
        },
      },
      asMfa(o.owner),
    );
    const empAId = empA.employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empAId, userId: o.staffA }, asMfa(o.owner));

    const { rows: [branchB] } = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
       VALUES ($1, 'Branch B HR', 'branch', $2)
       RETURNING id`,
      [o.orgId, o.owner],
    );

    const shaOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
    const ingest = (
      orgId: string,
      userId: string,
      bytes: Uint8Array,
      source: 'hr_evidence' | 'agreement' | 'upload' | 'social' | 'import' | 'expense_receipt' | 'email',
      runtimeRef: Runtime = rt,
    ) => {
      const sha256 = shaOf(bytes);
      return runtimeRef.execute<{ fileId: string; duplicate: boolean }>(
        'kernel.file.ingest',
        {
          filename: `evidence-${sha256.slice(0, 6)}.pdf`,
          contentType: 'application/pdf',
          sizeBytes: bytes.byteLength,
          sha256,
          storageKey: `org/${orgId}/${sha256}`,
          generation: `content:${sha256}`,
          source,
        },
        { actor: source === 'email' ? SYSTEM : asUser(userId), orgId },
      );
    };

    // 1. Upload begin & ingest RBAC: owner/admin allowed; member/viewer refused 403.
    await expect(o.exec(o.admin, 'kernel.file.upload.begin', { purpose: 'hr_evidence' })).resolves.toMatchObject({
      maxBytes: expect.any(Number),
    });
    await expect(o.exec(o.owner, 'kernel.file.upload.begin', { purpose: 'hr_evidence' })).resolves.toMatchObject({
      maxBytes: expect.any(Number),
    });
    await expect(o.exec(o.staffA, 'kernel.file.upload.begin', { purpose: 'hr_evidence' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(o.exec(o.viewer, 'kernel.file.upload.begin', { purpose: 'hr_evidence' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    const memberBytes = new TextEncoder().encode(`%PDF-1.4 member-hr-${randomUUID()}`);
    await expect(ingest(o.orgId, o.staffA, memberBytes, 'hr_evidence')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(ingest(o.orgId, o.viewer, memberBytes, 'hr_evidence')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    // 2. Dedicated hr_evidence ingest stores without emitting kernel.file.ingested and deduplicates quietly.
    const hrBytes = new TextEncoder().encode(`%PDF-1.4 hr-evidence-${randomUUID()}`);
    const hrStored = await ingest(o.orgId, o.admin, hrBytes, 'hr_evidence');
    expect(hrStored.duplicate).toBe(false);
    const { rows: [ingestedEvents] } = await adminPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_kernel.outbox_event
        WHERE org_id = $1 AND type = 'kernel.file.ingested' AND payload->>'fileId' = $2`,
      [o.orgId, hrStored.fileId],
    );
    expect(Number(ingestedEvents?.n ?? 0)).toBe(0);
    const hrDup = await ingest(o.orgId, o.admin, hrBytes, 'hr_evidence');
    expect(hrDup).toEqual({ fileId: hrStored.fileId, duplicate: true });

    // 3. Source isolation: agreement/upload/expense_receipt fail FILE_SOURCE_CONFLICT; social fails FILE_IS_DOCUMENT; import fails FILE_IS_NOT_IMPORT; inbound email stays duplicate.
    const expectedConflicts: ReadonlyArray<readonly ['agreement' | 'upload' | 'social' | 'import' | 'expense_receipt', string]> = [
      ['agreement', 'FILE_SOURCE_CONFLICT'],
      ['upload', 'FILE_SOURCE_CONFLICT'],
      ['social', 'FILE_IS_DOCUMENT'],
      ['import', 'FILE_IS_NOT_IMPORT'],
      ['expense_receipt', 'FILE_SOURCE_CONFLICT'],
    ];
    for (const [other, code] of expectedConflicts) {
      await expect(ingest(o.orgId, o.owner, hrBytes, other)).rejects.toMatchObject({
        code,
        status: 409,
      });
    }
    const emailDup = await ingest(o.orgId, o.owner, hrBytes, 'email', workerRt);
    expect(emailDup).toEqual({ fileId: hrStored.fileId, duplicate: true });

    const agreementBytes = new TextEncoder().encode(`%PDF-1.4 agreement-${randomUUID()}`);
    const agreementStored = await ingest(o.orgId, o.owner, agreementBytes, 'agreement');
    await expect(ingest(o.orgId, o.owner, agreementBytes, 'hr_evidence')).rejects.toMatchObject({
      code: 'FILE_SOURCE_CONFLICT',
      status: 409,
    });
    const today = localDateInTimeZone(new Date(), 'UTC');
    await expect(
      o.exec(o.admin, 'hr.certificates.create', {
        employeeId: empAId,
        category: 'ehs_safety',
        title: 'Wrong agreement source',
        issuedOn: today,
        fileId: agreementStored.fileId,
      }),
    ).rejects.toMatchObject({ code: 'FILE_SOURCE_CONFLICT', status: 409 });

    // 4. Unattached hr_evidence ACL: whole-org owner/admin may preview and attach deduplicated files;
    //    members, viewer, and foreign org get 404.
    const unattachedBytes = new TextEncoder().encode(`%PDF-1.4 hr-unattached-${randomUUID()}`);
    const unattachedStored = await ingest(o.orgId, o.admin, unattachedBytes, 'hr_evidence');
    const ownerReupload = await ingest(o.orgId, o.owner, unattachedBytes, 'hr_evidence');
    expect(ownerReupload).toEqual({ fileId: unattachedStored.fileId, duplicate: true });
    for (const allowedHr of [o.admin, o.owner]) {
      await expect(o.query(allowedHr, 'kernel.file.get', { id: unattachedStored.fileId })).resolves.toMatchObject({
        id: unattachedStored.fileId,
        source: 'hr_evidence',
      });
    }
    for (const deniedUser of [o.staffA, o.staffB, o.viewer]) {
      await expect(o.query(deniedUser, 'kernel.file.get', { id: unattachedStored.fileId })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
      });
    }
    await expect(otherOrg.query(otherOrg.owner, 'kernel.file.get', { id: unattachedStored.fileId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    await expect(
      o.exec<HrCertificateWriteResult>(o.owner, 'hr.certificates.create', {
        employeeId: empAId,
        category: 'data_privacy',
        recordKind: 'training',
        isMandatory: false,
        fileId: ownerReupload.fileId,
        title: 'Owner Attached Deduplicated Evidence',
        issuedOn: today,
      }),
    ).resolves.toMatchObject({ certificateId: expect.any(String) });

    // 5. Attach to Alice's certificate: owner, admin, and linked staffA can read; staffB, viewer, foreign org, and narrowed le_scope get 404.
    await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.create', {
      employeeId: empAId,
      category: 'ehs_safety',
      recordKind: 'certificate',
      isMandatory: true,
      fileId: hrStored.fileId,
      title: 'HR Evidence ACL Check',
      issuedOn: today,
    });
    for (const allowedUser of [o.admin, o.owner, o.staffA]) {
      await expect(o.query(allowedUser, 'kernel.file.get', { id: hrStored.fileId })).resolves.toMatchObject({
        id: hrStored.fileId,
        source: 'hr_evidence',
      });
    }
    for (const deniedUser of [o.staffB, o.viewer]) {
      await expect(o.query(deniedUser, 'kernel.file.get', { id: hrStored.fileId })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
      });
    }
    await expect(otherOrg.query(otherOrg.owner, 'kernel.file.get', { id: hrStored.fileId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });

    // Narrowed le_scope excluding Alice's legal entity denies readAccessibleOrgFile with 404
    // for BOTH owner and the uploading admin (no unattached-preview fallthrough bypass).
    const adminDb = createDb(adminPool);
    const tenantRole = ids.roleName('ludy_tenant');
    for (const scopedUser of [o.owner, o.admin]) {
      await expect(
        adminDb.transaction().execute(async (trx) => {
          await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
            'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${scopedUser}::uuid,
            'role', 'admin', 'le_scope', jsonb_build_array(${branchB!.id}::text), 'flags', '[]'::jsonb
          ))`.execute(trx);
          await sql`SET LOCAL ROLE ${sql.id(tenantRole)}`.execute(trx);
          return readAccessibleOrgFile({ trx, orgId: o.orgId }, hrStored.fileId);
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    }

    // 6. After PDPL erasure clears employee_certificate.file_id, orphaned hr_evidence rows receive a permanent
    //    erased_at tombstone so owner, admin, linked staffA, and system all receive 404.
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empAId, endedOn: today });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`,
      [o.orgId, empAId],
    );
    await o.exec<HrEmployeeErased>(
      o.owner,
      'hr.payroll.employee.erase',
      { employeeId: empAId },
      asMfa(o.owner),
    );
    const { rows: [tombstoned] } = await adminPool.query<{ erased_at: Date | null }>(
      `SELECT erased_at FROM ludy_kernel.file WHERE org_id = $1 AND id = $2`,
      [o.orgId, hrStored.fileId],
    );
    expect(tombstoned?.erased_at).toBeInstanceOf(Date);
    for (const deniedAfterErase of [o.owner, o.admin, o.staffA, o.staffB, o.viewer]) {
      await expect(o.query(deniedAfterErase, 'kernel.file.get', { id: hrStored.fileId })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
      });
    }
    await expect(
      workerRt.query('kernel.file.get', { id: hrStored.fileId }, { actor: SYSTEM, orgId: o.orgId }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    // Re-attaching the tombstoned file via command fails closed with 404 HR_CERTIFICATE_FILE_NOT_FOUND.
    const empB = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Bob Active',
        jobTitle: 'Analyst',
        employment: {
          effectiveFrom: '2025-01-10',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '14000000',
        },
      },
      asMfa(o.owner),
    );
    const empBId = empB.employeeId as string;
    await expect(
      o.exec(o.owner, 'hr.certificates.create', {
        employeeId: empBId,
        category: 'ehs_safety',
        title: 'Cannot reattach erased evidence',
        issuedOn: today,
        fileId: hrStored.fileId,
      }),
    ).rejects.toMatchObject({ code: 'HR_CERTIFICATE_FILE_NOT_FOUND', status: 404 });
    // Direct SQL re-attach of erased hr_evidence file is refused by hr_certificate_file_entity_guard.
    const { rows: [defaultLe] } = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true`,
      [o.orgId],
    );
    await expect(
      adminPool.query(
        `INSERT INTO ludy_hr.employee_certificate (org_id, legal_entity_id, employee_id, category, title, issued_on, file_id)
         VALUES ($1, $2, $3, 'ehs_safety', 'SQL erased reattach', $4, $5)`,
        [o.orgId, defaultLe!.id, empBId, today, hrStored.fileId],
      ),
    ).rejects.toThrow(/HR_CERTIFICATE_FILE_ERASED/);
    // Clearing erased_at back to NULL is refused even for DB owner.
    await expect(
      adminPool.query(
        `UPDATE ludy_kernel.file SET erased_at = NULL WHERE org_id = $1 AND id = $2`,
        [o.orgId, hrStored.fileId],
      ),
    ).rejects.toThrow(/FILE_ERASED_IMMUTABLE/);
    // Re-uploading erased hr_evidence bytes refuses with 409 instead of returning a dead duplicate fileId.
    await expect(ingest(o.orgId, o.owner, hrBytes, 'hr_evidence')).rejects.toMatchObject({
      code: 'FILE_SOURCE_CONFLICT',
      status: 409,
    });
    // Org export leaves out PDPL-erased hr_evidence rows permanently (no filename/sha256/key leak).
    const { rows: exportedFileRows } = await adminPool.query<{ id: string }>(
      `SELECT id FROM ${EXPORT_TABLES['kernel.file'].from} f WHERE f.org_id = $1 AND f.id = $2`,
      [o.orgId, hrStored.fileId],
    );
    expect(exportedFileRows).toEqual([]);
    // Linked member calling hr.self.employee_document.submit with an erased hr_evidence fileId gets uniform 404 (no oracle).
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empBId, userId: o.staffB }, asMfa(o.owner));
    await expect(
      o.exec(o.staffB, 'hr.self.employee_document.submit', {
        documentKind: 'other',
        title: 'Probe erased hr_evidence',
        fileId: hrStored.fileId,
      }),
    ).rejects.toMatchObject({ code: 'HR_DOCUMENT_FILE_NOT_FOUND', status: 404 });
  });

  it('supports entity-scoped HR admin unattached preview/attach, blocks cross-entity leakage and agent reads, and guards tombstones (#13285)', async () => {
    const o = await setupOrg();
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const extraPerson = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr-ev-inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hrevinv.test`,
        name,
      });
    const adminB = await extraPerson('adminb', 'Branch B Admin');
    const adminB2 = await extraPerson('adminb2', 'Branch B Peer Admin');
    const adminC = await extraPerson('adminc', 'Branch C Admin');
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'admin'), ($1, $4, 'admin')`,
      [o.orgId, adminB, adminB2, adminC],
    );

    const { rows: [defaultLe] } = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true`,
      [o.orgId],
    );
    const { rows: [branchB] } = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
       VALUES ($1, 'Branch B Scoped', 'branch', $2)
       RETURNING id`,
      [o.orgId, o.owner],
    );
    const { rows: [branchC] } = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
       VALUES ($1, 'Branch C Scoped', 'branch', $2)
       RETURNING id`,
      [o.orgId, o.owner],
    );

    const adminDb = createDb(adminPool);
    const tenantRole = ids.roleName('ludy_tenant');
    const today = localDateInTimeZone(new Date(), 'UTC');
    const shaOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

    // Note: enter_context currently assigns le_scope = ['*'] to owner/admin roles, so narrowed-scope admin
    // behavior is exercised directly through ctx_write + SET LOCAL ROLE ludy_tenant as defense-in-depth.
    const asScopedRead = (userId: string, role: string, leScope: string[], fileId: string) =>
      adminDb.transaction().execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${userId}::uuid,
          'role', ${role}::text, 'le_scope', ${JSON.stringify(leScope)}::jsonb, 'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ${sql.id(tenantRole)}`.execute(trx);
        return readAccessibleOrgFile({ trx, orgId: o.orgId }, fileId);
      });

    const asAgentRead = (fileId: string, leScope: string[] = ['*']) =>
      adminDb.transaction().execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'agent', 'agent', ${randomUUID()}::uuid,
          'le_scope', ${JSON.stringify(leScope)}::jsonb, 'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ${sql.id(tenantRole)}`.execute(trx);
        return readAccessibleOrgFile({ trx, orgId: o.orgId }, fileId);
      });

    // 1. adminB uploads an hr_evidence file pinned to branchB.
    const branchBBytes = new TextEncoder().encode(`%PDF-1.4 branch-b-${randomUUID()}`);
    const branchBSha = shaOf(branchBBytes);
    const branchBFile = await rt.execute<{ fileId: string; duplicate: boolean }>(
      'kernel.file.ingest',
      {
        filename: 'branch-b-cert.pdf',
        contentType: 'application/pdf',
        sizeBytes: branchBBytes.byteLength,
        sha256: branchBSha,
        storageKey: `org/${o.orgId}/${branchBSha}`,
        generation: `content:${branchBSha}`,
        source: 'hr_evidence',
        legalEntityId: branchB!.id,
      },
      { actor: asUser(adminB), orgId: o.orgId },
    );

    // Unattached: uploader adminB with le_scope=[branchB] can preview; adminC, same-entity non-uploader adminB2, and agent get 404.
    await expect(asScopedRead(adminB, 'admin', [branchB!.id], branchBFile.fileId)).resolves.toMatchObject({
      id: branchBFile.fileId,
      source: 'hr_evidence',
      upload_entity_id: branchB!.id,
    });
    await expect(asScopedRead(adminC, 'admin', [branchC!.id], branchBFile.fileId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    await expect(asScopedRead(adminB2, 'admin', [branchB!.id], branchBFile.fileId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    await expect(asAgentRead(branchBFile.fileId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });

    // 2. Cross-entity attachment of branchB-pinned hr_evidence file to defaultLe employee is refused.
    const empDefault = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Default Entity Staff',
        jobTitle: 'Operator',
        employment: {
          effectiveFrom: '2025-01-10',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '12000000',
        },
      },
      asMfa(o.owner),
    );
    const empDefaultId = empDefault.employeeId as string;
    await expect(
      o.exec(o.owner, 'hr.certificates.create', {
        employeeId: empDefaultId,
        category: 'ehs_safety',
        title: 'Cross-entity blocked',
        issuedOn: today,
        fileId: branchBFile.fileId,
      }),
    ).rejects.toMatchObject({ code: 'HR_CERTIFICATE_FILE_ENTITY_MISMATCH', status: 409 });
    await expect(
      adminPool.query(
        `INSERT INTO ludy_hr.employee_certificate (org_id, legal_entity_id, employee_id, category, title, issued_on, file_id)
         VALUES ($1, $2, $3, 'ehs_safety', 'SQL cross-entity blocked', $4, $5)`,
        [o.orgId, defaultLe!.id, empDefaultId, today, branchBFile.fileId],
      ),
    ).rejects.toThrow(/HR_CERTIFICATE_FILE_ENTITY_MISMATCH/);

    // Same guard protects ludy_hr.employee_document against cross-entity hr_evidence attachment.
    await expect(
      adminPool.query(
        `INSERT INTO ludy_hr.employee_document (org_id, legal_entity_id, employee_id, document_kind, title, status, file_id)
         VALUES ($1, $2, $3, 'other', 'SQL doc cross-entity blocked', 'valid', $4)`,
        [o.orgId, defaultLe!.id, empDefaultId, branchBFile.fileId],
      ),
    ).rejects.toThrow(/HR_CERTIFICATE_FILE_ENTITY_MISMATCH/);
    // Self-submit on employee_document with a cross-entity hr_evidence fileId returns uniform 404 (no oracle).
    const probeMember = await extraPerson('probe', 'Probe Member');
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [o.orgId, probeMember],
    );
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empDefaultId, userId: probeMember }, asMfa(o.owner));
    await expect(
      o.exec(probeMember, 'hr.self.employee_document.submit', {
        documentKind: 'other',
        title: 'Cross-entity probe',
        fileId: branchBFile.fileId,
      }),
    ).rejects.toMatchObject({ code: 'HR_DOCUMENT_FILE_NOT_FOUND', status: 404 });

    // 3. Attaching to an employee in branchB inside a genuinely narrowed le_scope=[branchB] context succeeds
    //    for uploader adminB and is refused with 404 for same-entity non-uploader adminB2 before attachment.
    const empBranchB = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        legalEntityId: branchB!.id,
        displayName: 'Branch B Staff',
        jobTitle: 'Technician',
        employment: {
          effectiveFrom: '2025-01-10',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '13000000',
        },
      },
      asMfa(o.owner),
    );
    const empBranchBId = empBranchB.employeeId as string;
    await expect(
      adminDb.transaction().execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${adminB2}::uuid,
          'role', 'admin', 'le_scope', ${JSON.stringify([branchB!.id])}::jsonb, 'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ${sql.id(tenantRole)}`.execute(trx);
        return readAccessibleOrgFile({ trx, orgId: o.orgId }, branchBFile.fileId);
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    await expect(
      adminDb.transaction().execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${adminB}::uuid,
          'role', 'admin', 'le_scope', ${JSON.stringify([branchB!.id])}::jsonb, 'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ${sql.id(tenantRole)}`.execute(trx);
        const accessible = await readAccessibleOrgFile({ trx, orgId: o.orgId }, branchBFile.fileId);
        await sql`
          INSERT INTO ludy_hr.employee_certificate (org_id, legal_entity_id, employee_id, category, title, issued_on, file_id, created_by)
          VALUES (${o.orgId}::uuid, ${branchB!.id}::uuid, ${empBranchBId}::uuid, 'ehs_safety', 'Branch B Valid Evidence', ${today}::date, ${accessible.id}::uuid, ${adminB}::uuid)
        `.execute(trx);
        return accessible.id;
      }),
    ).resolves.toBe(branchBFile.fileId);

    await expect(asScopedRead(adminB, 'admin', [branchB!.id], branchBFile.fileId)).resolves.toMatchObject({
      id: branchBFile.fileId,
    });
    await expect(asScopedRead(adminB2, 'admin', [branchB!.id], branchBFile.fileId)).resolves.toMatchObject({
      id: branchBFile.fileId,
    });
    await expect(asScopedRead(adminC, 'admin', [branchC!.id], branchBFile.fileId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    await expect(asScopedRead(adminB, 'admin', [branchC!.id], branchBFile.fileId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    await expect(asAgentRead(branchBFile.fileId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });

    // 4. Shared deduplicated hr_evidence file: erasing one of two employees keeps it readable until both are erased.
    const sharedBytes = new TextEncoder().encode(`%PDF-1.4 shared-hr-${randomUUID()}`);
    const sharedSha = shaOf(sharedBytes);
    const sharedFile = await rt.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'shared-safety.pdf',
        contentType: 'application/pdf',
        sizeBytes: sharedBytes.byteLength,
        sha256: sharedSha,
        storageKey: `org/${o.orgId}/${sharedSha}`,
        generation: `content:${sharedSha}`,
        source: 'hr_evidence',
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const emp1 = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Shared One',
        jobTitle: 'Worker',
        employment: { effectiveFrom: '2025-01-10', contractType: 'indefinite', region: 'I', baseWage: '11000000' },
      },
      asMfa(o.owner),
    );
    const emp2 = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Shared Two',
        jobTitle: 'Worker',
        employment: { effectiveFrom: '2025-01-10', contractType: 'indefinite', region: 'I', baseWage: '11000000' },
      },
      asMfa(o.owner),
    );
    const emp1Id = emp1.employeeId as string;
    const emp2Id = emp2.employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: emp1Id, userId: o.staffA }, asMfa(o.owner));
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: emp2Id, userId: o.staffB }, asMfa(o.owner));
    for (const eid of [emp1Id, emp2Id]) {
      await o.exec(o.owner, 'hr.certificates.create', {
        employeeId: eid,
        category: 'ehs_safety',
        title: 'Shared Safety Course',
        issuedOn: today,
        fileId: sharedFile.fileId,
      });
    }
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: emp1Id, endedOn: today });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`,
      [o.orgId, emp1Id],
    );
    await o.exec<HrEmployeeErased>(o.owner, 'hr.payroll.employee.erase', { employeeId: emp1Id }, asMfa(o.owner));
    await expect(o.query(o.staffA, 'kernel.file.get', { id: sharedFile.fileId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    await expect(o.query(o.staffB, 'kernel.file.get', { id: sharedFile.fileId })).resolves.toMatchObject({
      id: sharedFile.fileId,
    });
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: emp2Id, endedOn: today });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`,
      [o.orgId, emp2Id],
    );
    await o.exec<HrEmployeeErased>(o.owner, 'hr.payroll.employee.erase', { employeeId: emp2Id }, asMfa(o.owner));
    for (const u of [o.owner, o.admin, o.staffB]) {
      await expect(o.query(u, 'kernel.file.get', { id: sharedFile.fileId })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
      });
    }

    // 5. Direct file_erased_guard trigger checks.
    const uploadBytes = new TextEncoder().encode(`%PDF-1.4 regular-upload-${randomUUID()}`);
    const uploadSha = shaOf(uploadBytes);
    const uploadFile = await rt.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'regular.pdf',
        contentType: 'application/pdf',
        sizeBytes: uploadBytes.byteLength,
        sha256: uploadSha,
        storageKey: `org/${o.orgId}/${uploadSha}`,
        generation: `content:${uploadSha}`,
        source: 'upload',
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const preErasedSha = shaOf(new TextEncoder().encode(`%PDF-1.4 pre-erased-${randomUUID()}`));
    await expect(
      adminPool.query(
        `INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, erased_at)
         VALUES ($1, $2, $3, $4, 'bad.pdf', 'application/pdf', 10, 'hr_evidence', pg_catalog.now())`,
        [o.orgId, preErasedSha, `org/${o.orgId}/${preErasedSha}`, `content:${preErasedSha}`],
      ),
    ).rejects.toThrow(/FILE_ERASED_IMMUTABLE/);
    // Owner without GUC refused.
    await expect(
      adminDb.transaction().execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.owner}::uuid,
          'role', 'owner', 'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ${sql.id(tenantRole)}`.execute(trx);
        await sql`UPDATE ludy_kernel.file SET erased_at = pg_catalog.now() WHERE org_id = ${o.orgId}::uuid AND id = ${branchBFile.fileId}::uuid`.execute(trx);
      }),
    ).rejects.toThrow(/FILE_ERASED_IMMUTABLE/);
    // Admin even WITH GUC refused.
    await expect(
      adminDb.transaction().execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.admin}::uuid,
          'role', 'admin', 'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ${sql.id(tenantRole)}`.execute(trx);
        await sql`SELECT pg_catalog.set_config('ludy.hr_evidence_erase', '1', true)`.execute(trx);
        await sql`UPDATE ludy_kernel.file SET erased_at = pg_catalog.now() WHERE org_id = ${o.orgId}::uuid AND id = ${branchBFile.fileId}::uuid`.execute(trx);
      }),
    ).rejects.toThrow(/FILE_ERASED_IMMUTABLE/);
    // Owner WITH GUC on non-hr_evidence file refused.
    await expect(
      adminDb.transaction().execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.owner}::uuid,
          'role', 'owner', 'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ${sql.id(tenantRole)}`.execute(trx);
        await sql`SELECT pg_catalog.set_config('ludy.hr_evidence_erase', '1', true)`.execute(trx);
        await sql`UPDATE ludy_kernel.file SET erased_at = pg_catalog.now() WHERE org_id = ${o.orgId}::uuid AND id = ${uploadFile.fileId}::uuid`.execute(trx);
      }),
    ).rejects.toThrow(/FILE_ERASED_IMMUTABLE/);
  });

  it('erases replaced employee certificate hr_evidence attachments during PDPL erasure while preserving shared references (#13423)', async () => {
    const o = await setupOrg();
    const today = localDateInTimeZone(new Date(), 'UTC');
    const shaOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
    const ingestEvidence = (userId: string, label: string) => {
      const bytes = new TextEncoder().encode(`%PDF-1.4 ${label}-${randomUUID()}`);
      const sha256 = shaOf(bytes);
      return rt.execute<{ fileId: string }>(
        'kernel.file.ingest',
        {
          filename: `${label}.pdf`,
          contentType: 'application/pdf',
          sizeBytes: bytes.byteLength,
          sha256,
          storageKey: `org/${o.orgId}/${sha256}`,
          generation: `content:${sha256}`,
          source: 'hr_evidence',
        },
        { actor: asUser(userId), orgId: o.orgId },
      );
    };

    const fileA = await ingestEvidence(o.admin, 'cert-a');
    const fileB = await ingestEvidence(o.admin, 'cert-b');
    const fileB2 = await ingestEvidence(o.admin, 'cert-b2');
    const fileDetached = await ingestEvidence(o.admin, 'cert-detached');
    const fileSharedA = await ingestEvidence(o.admin, 'cert-shared-a');
    const fileSharedC = await ingestEvidence(o.admin, 'cert-shared-c');

    const emp1 = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Replaced Cert One',
        jobTitle: 'Operator',
        employment: { effectiveFrom: '2025-01-10', contractType: 'indefinite', region: 'I', baseWage: '12000000' },
      },
      asMfa(o.owner),
    );
    const emp2 = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Shared Cert Two',
        jobTitle: 'Operator',
        employment: { effectiveFrom: '2025-01-10', contractType: 'indefinite', region: 'I', baseWage: '12000000' },
      },
      asMfa(o.owner),
    );
    const emp1Id = emp1.employeeId as string;
    const emp2Id = emp2.employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: emp1Id, userId: o.staffA }, asMfa(o.owner));
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: emp2Id, userId: o.staffB }, asMfa(o.owner));

    // Attach fileA, then replace fileA -> fileB -> fileB2 as admin (not owner) to ensure admin replacement stays valid
    // without relaxing the owner-only file_erased_guard rule.
    const cert1 = await o.exec<{ certificateId: string }>(o.admin, 'hr.certificates.create', {
      employeeId: emp1Id,
      category: 'ehs_safety',
      title: 'Safety Cert Replaced',
      issuedOn: today,
      fileId: fileA.fileId,
    });
    await o.exec(o.admin, 'hr.certificates.update', {
      certificateId: cert1.certificateId,
      fileId: fileB.fileId,
    });
    await o.exec(o.admin, 'hr.certificates.update', {
      certificateId: cert1.certificateId,
      fileId: fileB2.fileId,
    });

    // Attach an unshared fileDetached and detach it (fileId: null) so erasure must still tombstone it.
    const certDetached = await o.exec<{ certificateId: string }>(o.admin, 'hr.certificates.create', {
      employeeId: emp1Id,
      category: 'data_privacy',
      title: 'Detached Privacy Cert',
      issuedOn: today,
      fileId: fileDetached.fileId,
    });
    await o.exec(o.admin, 'hr.certificates.update', {
      certificateId: certDetached.certificateId,
      fileId: null,
    });

    // Attach fileSharedA to both emp1 and emp2, then replace emp1's copy with null (detached).
    const certShared1 = await o.exec<{ certificateId: string }>(o.admin, 'hr.certificates.create', {
      employeeId: emp1Id,
      category: 'fire_pccc',
      title: 'Shared Fire Cert One',
      issuedOn: today,
      fileId: fileSharedA.fileId,
    });
    await o.exec(o.admin, 'hr.certificates.update', {
      certificateId: certShared1.certificateId,
      fileId: null,
    });
    await o.exec(o.admin, 'hr.certificates.create', {
      employeeId: emp2Id,
      category: 'fire_pccc',
      title: 'Shared Fire Cert Two',
      issuedOn: today,
      fileId: fileSharedA.fileId,
    });

    // Unrelated shared file C attached only to emp2 must remain untouched.
    await o.exec(o.admin, 'hr.certificates.create', {
      employeeId: emp2Id,
      category: 'safety_atld',
      title: 'Unrelated Shared Cert C',
      issuedOn: today,
      fileId: fileSharedC.fileId,
    });

    // Direct tampering with previous_file_ids is refused for DB owner and normalized to '{}' on INSERT.
    const { rows: [defaultLe] } = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true`,
      [o.orgId],
    );
    const { rows: [insertedCert] } = await adminPool.query<{ id: string; previous_file_ids: string[] }>(
      `INSERT INTO ludy_hr.employee_certificate (org_id, legal_entity_id, employee_id, category, title, issued_on, previous_file_ids)
       VALUES ($1, $2, $3, 'other', 'Tampered insert', $4, ARRAY[$5::uuid])
       RETURNING id, previous_file_ids`,
      [o.orgId, defaultLe!.id, emp2Id, today, fileSharedC.fileId],
    );
    expect(insertedCert?.previous_file_ids).toEqual([]);
    await expect(
      adminPool.query(
        `UPDATE ludy_hr.employee_certificate SET previous_file_ids = ARRAY[$3::uuid] WHERE org_id = $1 AND id = $2`,
        [o.orgId, insertedCert!.id, fileSharedC.fileId],
      ),
    ).rejects.toThrow(/HR_CERTIFICATE_IMMUTABLE_COLUMN/);
    const adminDb = createDb(adminPool);
    const tenantRole = ids.roleName('ludy_tenant');
    await expect(
      adminDb.transaction().execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.owner}::uuid,
          'role', 'owner', 'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ${sql.id(tenantRole)}`.execute(trx);
        await sql`
          UPDATE ludy_hr.employee_certificate
             SET previous_file_ids = ARRAY[${fileSharedC.fileId}::uuid]
           WHERE org_id = ${o.orgId}::uuid AND id = ${insertedCert!.id}::uuid
        `.execute(trx);
      }),
    ).rejects.toThrow(/permission denied/i);

    // PDPL erase emp1: both replaced fileA and active fileB must be tombstoned and unreadable via kernel.file.get
    // and readAccessibleOrgFile (owner, admin, linked member, viewer, and system), while fileSharedA and fileSharedC stay readable.
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: emp1Id, endedOn: today });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`,
      [o.orgId, emp1Id],
    );
    await o.exec<HrEmployeeErased>(o.owner, 'hr.payroll.employee.erase', { employeeId: emp1Id }, asMfa(o.owner));

    const { rows: emp1CertsAfterErase } = await adminPool.query<{
      file_id: string | null;
      previous_file_ids: string[];
    }>(
      `SELECT file_id, previous_file_ids
         FROM ludy_hr.employee_certificate
        WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, emp1Id],
    );
    expect(emp1CertsAfterErase).toHaveLength(3);
    expect(emp1CertsAfterErase.every((r) => r.file_id === null && r.previous_file_ids.length === 0)).toBe(true);

    for (const erasedFileId of [fileA.fileId, fileB.fileId, fileB2.fileId, fileDetached.fileId]) {
      const { rows: [tombstone] } = await adminPool.query<{ erased_at: Date | null }>(
        `SELECT erased_at FROM ludy_kernel.file WHERE org_id = $1 AND id = $2`,
        [o.orgId, erasedFileId],
      );
      expect(tombstone?.erased_at).toBeInstanceOf(Date);
      for (const u of [o.owner, o.admin, o.staffA, o.staffB, o.viewer]) {
        await expect(o.query(u, 'kernel.file.get', { id: erasedFileId })).rejects.toMatchObject({
          code: 'NOT_FOUND',
          status: 404,
        });
      }
      await expect(
        workerRt.query('kernel.file.get', { id: erasedFileId }, { actor: SYSTEM, orgId: o.orgId }),
      ).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
      });
    }

    // Shared fileSharedA (still attached to emp2) and unrelated fileSharedC stay untouched and readable.
    for (const keptFileId of [fileSharedA.fileId, fileSharedC.fileId]) {
      const { rows: [row] } = await adminPool.query<{ erased_at: Date | null }>(
        `SELECT erased_at FROM ludy_kernel.file WHERE org_id = $1 AND id = $2`,
        [o.orgId, keptFileId],
      );
      expect(row?.erased_at).toBeNull();
      await expect(o.query(o.staffB, 'kernel.file.get', { id: keptFileId })).resolves.toMatchObject({
        id: keptFileId,
      });
      await expect(o.query(o.owner, 'kernel.file.get', { id: keptFileId })).resolves.toMatchObject({
        id: keptFileId,
      });
    }
    // Verify readAccessibleOrgFile rejects erased replaced fileA even inside a tenant-scoped admin transaction.
    await expect(
      adminDb.transaction().execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.owner}::uuid,
          'role', 'owner', 'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ${sql.id(tenantRole)}`.execute(trx);
        return readAccessibleOrgFile({ trx, orgId: o.orgId }, fileA.fileId);
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // Once emp2 is also erased, fileSharedA and fileSharedC are tombstoned too.
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: emp2Id, endedOn: today });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`,
      [o.orgId, emp2Id],
    );
    await o.exec<HrEmployeeErased>(o.owner, 'hr.payroll.employee.erase', { employeeId: emp2Id }, asMfa(o.owner));
    for (const erasedLater of [fileSharedA.fileId, fileSharedC.fileId]) {
      const { rows: [tombstone] } = await adminPool.query<{ erased_at: Date | null }>(
        `SELECT erased_at FROM ludy_kernel.file WHERE org_id = $1 AND id = $2`,
        [o.orgId, erasedLater],
      );
      expect(tombstone?.erased_at).toBeInstanceOf(Date);
      await expect(o.query(o.owner, 'kernel.file.get', { id: erasedLater })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
      });
    }
  });

  it('erases replaced employee document hr_evidence attachments during PDPL erasure while preserving shared references (#13448)', async () => {
    const o = await setupOrg();
    const today = localDateInTimeZone(new Date(), 'UTC');
    const shaOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
    const ingestFile = (
      userId: string,
      label: string,
      source: 'hr_evidence' | 'upload' = 'hr_evidence',
    ) => {
      const bytes = new TextEncoder().encode(`%PDF-1.4 ${label}-${randomUUID()}`);
      const sha256 = shaOf(bytes);
      return rt.execute<{ fileId: string }>(
        'kernel.file.ingest',
        {
          filename: `${label}.pdf`,
          contentType: 'application/pdf',
          sizeBytes: bytes.byteLength,
          sha256,
          storageKey: `org/${o.orgId}/${sha256}`,
          generation: `content:${sha256}`,
          source,
        },
        { actor: asUser(userId), orgId: o.orgId },
      );
    };

    const fileA = await ingestFile(o.admin, 'doc-a');
    const fileB = await ingestFile(o.admin, 'doc-b');
    const fileB2 = await ingestFile(o.admin, 'doc-b2');
    const fileDetached = await ingestFile(o.admin, 'doc-detached');
    const fileSharedA = await ingestFile(o.admin, 'doc-shared-a');
    const fileSharedDoc = await ingestFile(o.admin, 'doc-shared-doc');
    const fileSharedC = await ingestFile(o.admin, 'doc-shared-c');
    const selfUpload1 = await ingestFile(o.staffA, 'self-doc-1', 'upload');
    const selfUpload2 = await ingestFile(o.staffA, 'self-doc-2', 'upload');

    const emp1 = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Replaced Doc One',
        jobTitle: 'Operator',
        employment: { effectiveFrom: '2025-01-10', contractType: 'indefinite', region: 'I', baseWage: '12000000' },
      },
      asMfa(o.owner),
    );
    const emp2 = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Shared Doc Two',
        jobTitle: 'Operator',
        employment: { effectiveFrom: '2025-01-10', contractType: 'indefinite', region: 'I', baseWage: '12000000' },
      },
      asMfa(o.owner),
    );
    const emp1Id = emp1.employeeId as string;
    const emp2Id = emp2.employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: emp1Id, userId: o.staffA }, asMfa(o.owner));
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: emp2Id, userId: o.staffB }, asMfa(o.owner));

    // Attach fileA, then replace fileA -> fileB -> fileB2 as admin (not owner) to ensure admin replacement stays valid
    // without relaxing the owner-only file_erased_guard rule.
    const doc1 = await o.exec<{ documentId: string }>(o.admin, 'hr.employee_document.upsert', {
      employeeId: emp1Id,
      documentKind: 'health_check',
      title: 'Health Check Replaced',
      issuedOn: today,
      fileId: fileA.fileId,
    });
    await o.exec(o.admin, 'hr.employee_document.upsert', {
      documentId: doc1.documentId,
      employeeId: emp1Id,
      documentKind: 'health_check',
      title: 'Health Check Replaced',
      issuedOn: today,
      fileId: fileB.fileId,
    });
    await o.exec(o.admin, 'hr.employee_document.upsert', {
      documentId: doc1.documentId,
      employeeId: emp1Id,
      documentKind: 'health_check',
      title: 'Health Check Replaced',
      issuedOn: today,
      fileId: fileB2.fileId,
    });

    // Attach an unshared fileDetached and detach it (fileId: null) so erasure must still tombstone it.
    const docDetached = await o.exec<{ documentId: string }>(o.admin, 'hr.employee_document.upsert', {
      employeeId: emp1Id,
      documentKind: 'degree_certificate',
      title: 'Detached Degree Doc',
      issuedOn: today,
      fileId: fileDetached.fileId,
    });
    await o.exec(o.admin, 'hr.employee_document.upsert', {
      documentId: docDetached.documentId,
      employeeId: emp1Id,
      documentKind: 'degree_certificate',
      title: 'Detached Degree Doc',
      issuedOn: today,
      fileId: null,
    });

    // Member self-submit replacement (selfUpload1 -> selfUpload2) must record previous_file_ids
    // and clear it on erasure. Under #14515 Option B (owner approved 2027-01-02), PR 2 moves
    // self-submit uploads to hr_self_document (stored as source = 'hr_evidence') and re-adds the
    // erased_at IS NOT NULL check; PR 3 enforces hr_evidence-only in assertFileExistsInOrg.
    const selfDoc = await o.exec<{ documentId: string }>(o.staffA, 'hr.self.employee_document.submit', {
      documentKind: 'cccd_id',
      title: 'Self Submitted ID',
      issuedOn: today,
      fileId: selfUpload1.fileId,
    });
    await o.exec(o.staffA, 'hr.self.employee_document.submit', {
      documentId: selfDoc.documentId,
      documentKind: 'cccd_id',
      title: 'Self Submitted ID',
      issuedOn: today,
      fileId: selfUpload2.fileId,
    });
    const { rows: [selfDocBeforeErase] } = await adminPool.query<{
      file_id: string | null;
      previous_file_ids: string[];
    }>(
      `SELECT file_id, previous_file_ids FROM ludy_hr.employee_document WHERE org_id = $1 AND id = $2`,
      [o.orgId, selfDoc.documentId],
    );
    expect(selfDocBeforeErase).toEqual({
      file_id: selfUpload2.fileId,
      previous_file_ids: [selfUpload1.fileId],
    });

    // Attach fileSharedA to emp1's document and detach it, while emp2 actively references fileSharedA on a certificate
    // (cross-table shared reference preservation).
    const docShared1 = await o.exec<{ documentId: string }>(o.admin, 'hr.employee_document.upsert', {
      employeeId: emp1Id,
      documentKind: 'tax_commitment_08',
      title: 'Shared Tax Doc One',
      issuedOn: today,
      fileId: fileSharedA.fileId,
    });
    await o.exec(o.admin, 'hr.employee_document.upsert', {
      documentId: docShared1.documentId,
      employeeId: emp1Id,
      documentKind: 'tax_commitment_08',
      title: 'Shared Tax Doc One',
      issuedOn: today,
      fileId: null,
    });
    await o.exec(o.admin, 'hr.certificates.create', {
      employeeId: emp2Id,
      category: 'fire_pccc',
      title: 'Shared File Held By Cert',
      issuedOn: today,
      fileId: fileSharedA.fileId,
    });

    // Attach fileSharedDoc to emp1's document and detach it, while emp2 actively references fileSharedDoc
    // on an employee_document (same-table shared reference preservation).
    const docSharedSame1 = await o.exec<{ documentId: string }>(o.admin, 'hr.employee_document.upsert', {
      employeeId: emp1Id,
      documentKind: 'prior_decision',
      title: 'Shared Prior Decision One',
      issuedOn: today,
      fileId: fileSharedDoc.fileId,
    });
    await o.exec(o.admin, 'hr.employee_document.upsert', {
      documentId: docSharedSame1.documentId,
      employeeId: emp1Id,
      documentKind: 'prior_decision',
      title: 'Shared Prior Decision One',
      issuedOn: today,
      fileId: null,
    });
    await o.exec(o.admin, 'hr.employee_document.upsert', {
      employeeId: emp2Id,
      documentKind: 'prior_decision',
      title: 'Shared Prior Decision Two',
      issuedOn: today,
      fileId: fileSharedDoc.fileId,
    });

    // Unrelated shared file C attached only to emp2's document must remain untouched.
    await o.exec(o.admin, 'hr.employee_document.upsert', {
      employeeId: emp2Id,
      documentKind: 'other',
      title: 'Unrelated Shared Doc C',
      issuedOn: today,
      fileId: fileSharedC.fileId,
    });

    // Cross-employee denial while staffA is STILL actively linked to emp1 (before emp1 erasure):
    // neither an active peer employee (staffA) nor a viewer may read emp2's document-only hr_evidence files.
    for (const docOnlyFileId of [fileSharedDoc.fileId, fileSharedC.fileId]) {
      for (const deniedUser of [o.staffA, o.viewer]) {
        await expect(o.query(deniedUser, 'kernel.file.get', { id: docOnlyFileId })).rejects.toMatchObject({
          code: 'NOT_FOUND',
          status: 404,
        });
      }
    }

    // Direct tampering with previous_file_ids is refused for DB owner and normalized to '{}' on INSERT.
    const { rows: [defaultLe] } = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true`,
      [o.orgId],
    );
    const { rows: [insertedDoc] } = await adminPool.query<{ id: string; previous_file_ids: string[] }>(
      `INSERT INTO ludy_hr.employee_document (org_id, legal_entity_id, employee_id, document_kind, title, issued_on, previous_file_ids)
       VALUES ($1, $2, $3, 'other', 'Tampered insert', $4, ARRAY[$5::uuid])
       RETURNING id, previous_file_ids`,
      [o.orgId, defaultLe!.id, emp2Id, today, fileSharedC.fileId],
    );
    expect(insertedDoc?.previous_file_ids).toEqual([]);
    await expect(
      adminPool.query(
        `UPDATE ludy_hr.employee_document SET previous_file_ids = ARRAY[$3::uuid] WHERE org_id = $1 AND id = $2`,
        [o.orgId, insertedDoc!.id, fileSharedC.fileId],
      ),
    ).rejects.toThrow(/HR_DOCUMENT_IMMUTABLE_COLUMN/);
    const adminDb = createDb(adminPool);
    const tenantRole = ids.roleName('ludy_tenant');
    await expect(
      adminDb.transaction().execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.owner}::uuid,
          'role', 'owner', 'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ${sql.id(tenantRole)}`.execute(trx);
        await sql`
          UPDATE ludy_hr.employee_document
             SET previous_file_ids = ARRAY[${fileSharedC.fileId}::uuid]
           WHERE org_id = ${o.orgId}::uuid AND id = ${insertedDoc!.id}::uuid
        `.execute(trx);
      }),
    ).rejects.toThrow(/permission denied/i);

    // PDPL erase emp1: replaced fileA, fileB, active fileB2, and detached fileDetached must be tombstoned and return 404
    // across all roles and readAccessibleOrgFile, while fileSharedA and fileSharedC stay readable.
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: emp1Id, endedOn: today });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`,
      [o.orgId, emp1Id],
    );
    await o.exec<HrEmployeeErased>(o.owner, 'hr.payroll.employee.erase', { employeeId: emp1Id }, asMfa(o.owner));

    const { rows: emp1DocsAfterErase } = await adminPool.query<{
      file_id: string | null;
      previous_file_ids: string[];
    }>(
      `SELECT file_id, previous_file_ids
         FROM ludy_hr.employee_document
        WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, emp1Id],
    );
    expect(emp1DocsAfterErase).toHaveLength(5);
    expect(emp1DocsAfterErase.every((r) => r.file_id === null && r.previous_file_ids.length === 0)).toBe(true);

    for (const erasedFileId of [fileA.fileId, fileB.fileId, fileB2.fileId, fileDetached.fileId]) {
      const { rows: [tombstone] } = await adminPool.query<{ erased_at: Date | null }>(
        `SELECT erased_at FROM ludy_kernel.file WHERE org_id = $1 AND id = $2`,
        [o.orgId, erasedFileId],
      );
      expect(tombstone?.erased_at).toBeInstanceOf(Date);
      for (const u of [o.owner, o.admin, o.staffA, o.staffB, o.viewer]) {
        await expect(o.query(u, 'kernel.file.get', { id: erasedFileId })).rejects.toMatchObject({
          code: 'NOT_FOUND',
          status: 404,
        });
      }
      await expect(
        workerRt.query('kernel.file.get', { id: erasedFileId }, { actor: SYSTEM, orgId: o.orgId }),
      ).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
      });
    }

    // #14515 Option B PR 1 transition (owner approved 2027-01-02): source-aware erasure check so
    // non-hr_evidence uploads stay untombstoned while hr_evidence self-uploads must be tombstoned.
    // PR 2 moves selfUpload1/selfUpload2 to hr_self_document (stored as source = 'hr_evidence') and
    // tightens this to unconditional erased_at IS NOT NULL.
    for (const uploadId of [selfUpload1.fileId, selfUpload2.fileId]) {
      const { rows: [row] } = await adminPool.query<{ source: string; erased_at: Date | null }>(
        `SELECT source, erased_at FROM ludy_kernel.file WHERE org_id = $1 AND id = $2`,
        [o.orgId, uploadId],
      );
      if (row?.source === 'hr_evidence') {
        expect(row.erased_at).toBeInstanceOf(Date);
      } else {
        expect(row?.source).toBe('upload');
        expect(row?.erased_at).toBeNull();
      }
    }

    // Shared fileSharedA (held by emp2's certificate), fileSharedDoc (held by emp2's document),
    // and unrelated fileSharedC (held by emp2's document) stay untouched and readable by owner.
    // Former-employee denial after emp1 erasure (staffA is now unlinked with no HR role); active
    // cross-employee peer denial is verified above before emp1 erasure. PR 2 widens
    // canReadHrEvidenceFile() and asserts the owning employee (staffB) reads employee_document files.
    for (const keptFileId of [fileSharedA.fileId, fileSharedDoc.fileId, fileSharedC.fileId]) {
      const { rows: [row] } = await adminPool.query<{ erased_at: Date | null }>(
        `SELECT erased_at FROM ludy_kernel.file WHERE org_id = $1 AND id = $2`,
        [o.orgId, keptFileId],
      );
      expect(row?.erased_at).toBeNull();
      await expect(o.query(o.owner, 'kernel.file.get', { id: keptFileId })).resolves.toMatchObject({
        id: keptFileId,
      });
    }
    await expect(o.query(o.staffB, 'kernel.file.get', { id: fileSharedA.fileId })).resolves.toMatchObject({
      id: fileSharedA.fileId,
    });
    for (const docOnlyFileId of [fileSharedDoc.fileId, fileSharedC.fileId]) {
      await expect(o.query(o.staffA, 'kernel.file.get', { id: docOnlyFileId })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
      });
    }

    // Verify readAccessibleOrgFile rejects erased replaced fileA even inside a tenant-scoped owner transaction.
    await expect(
      adminDb.transaction().execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.owner}::uuid,
          'role', 'owner', 'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ${sql.id(tenantRole)}`.execute(trx);
        return readAccessibleOrgFile({ trx, orgId: o.orgId }, fileA.fileId);
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // Once emp2 is also erased, fileSharedA, fileSharedDoc, and fileSharedC are tombstoned too.
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: emp2Id, endedOn: today });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`,
      [o.orgId, emp2Id],
    );
    await o.exec<HrEmployeeErased>(o.owner, 'hr.payroll.employee.erase', { employeeId: emp2Id }, asMfa(o.owner));
    for (const erasedLater of [fileSharedA.fileId, fileSharedDoc.fileId, fileSharedC.fileId]) {
      const { rows: [tombstone] } = await adminPool.query<{ erased_at: Date | null }>(
        `SELECT erased_at FROM ludy_kernel.file WHERE org_id = $1 AND id = $2`,
        [o.orgId, erasedLater],
      );
      expect(tombstone?.erased_at).toBeInstanceOf(Date);
      await expect(o.query(o.owner, 'kernel.file.get', { id: erasedLater })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
      });
    }
  });
});
