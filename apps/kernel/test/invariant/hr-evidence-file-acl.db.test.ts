// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariant suite for dedicated 'hr_evidence' file source and ACL (#13235):
// - owner/admin-only upload.begin and file.ingest (member/viewer refused 403)
// - zero kernel.file.ingested events and quiet duplicate idempotency
// - strict isolation against agreement/upload/expense_receipt/social/import (inbound email stays duplicate)
// - hr.certificates.create refuses 'agreement' source (409 FILE_SOURCE_CONFLICT)
// - whole-org owner/admin preview & attach deduplicated unattached hr_evidence; member/viewer/foreign org 404
// - attached hr_evidence enforces employee_certificate RLS (owner, admin, linked self = 200; other member, viewer,
//   foreign org, narrowed le_scope including uploading admin = 404)
// - PDPL erasure revokes linked self employee read access immediately (404)
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, readAccessibleOrgFile, upsertIdentity } from '@ludy/kernel';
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

    // 6. After PDPL erasure clears employee_certificate.file_id, linked staffA loses read access immediately (404).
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
    await expect(o.query(o.staffA, 'kernel.file.get', { id: hrStored.fileId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
  });
});
