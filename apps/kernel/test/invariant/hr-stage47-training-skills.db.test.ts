// SPDX-License-Identifier: AGPL-3.0-only
// Stage 47 S47-1 (#13210): Self-contained PostgreSQL 17 security invariant suite for employee_certificate extensions:
// - Cross-org file_id isolation (app-level 404 HR_CERTIFICATE_FILE_NOT_FOUND and DB composite FK 23503)
// - Worker-only SECURITY DEFINER execute denials for ludy_app on certificate_renewal_snapshot and certificate_renewal_due_orgs
// - Non-system actor 403 refusal on hr.certificates.renewal_reminders_sweep
// - PDPL employee erasure clears skill_area & file_id and blocks post-erasure rewrites (HR_CERTIFICATE_ERASE_IMMUTABLE)
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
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

suite('HR Stage 47 S47-1 security invariants (#13210)', () => {
  const dbName = `ludy_inv_hr47_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;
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

  async function insertFile(orgId: string, filename: string): Promise<string> {
    const id = randomUUID();
    const sha = createHash('sha256').update(id).digest('hex');
    await adminPool.query(
      `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source)
       VALUES ($1, $2, $3, $4, $5, $6, 'application/pdf', 1024, 'upload')`,
      [orgId, id, sha, `org/${orgId}/${sha}`, `content:${sha}`, filename],
    );
    return id;
  }

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr47-inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr47inv.test`,
        name,
      });
    const owner = await person('owner', 'Org Owner');
    const admin = await person('admin', 'HR Manager');

    const { orgId } = await createOrg(rt, asUser(owner), `Org Inv 47 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin')`,
      [orgId, admin],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });

    return { orgId, owner, admin, exec };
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

    adminPool = createRawPool({ connectionString: adminUrl, max: 2 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 });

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
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createRawPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('enforces cross-org file_id isolation, worker-only definers, system-only renewal sweep, and PDPL post-erasure immutability', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();
    const fileA = await insertFile(o.orgId, 'inv-evidence.pdf');
    const foreignFile = await insertFile(o2.orgId, 'inv-foreign.pdf');

    const emp = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Invariant Employee',
        jobTitle: 'Safety Lead',
        employment: {
          effectiveFrom: '2025-01-10',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
        },
      },
      asMfa(o.owner),
    );
    const empId = emp.employeeId as string;
    const today = localDateInTimeZone(new Date(), 'UTC');

    // Cross-org file_id rejected at app layer (404) and DB composite FK layer (23503).
    await expect(
      o.exec(o.admin, 'hr.certificates.create', {
        employeeId: empId,
        category: 'ehs_safety',
        title: 'Foreign evidence check',
        issuedOn: today,
        fileId: foreignFile,
      }),
    ).rejects.toMatchObject({ code: 'HR_CERTIFICATE_FILE_NOT_FOUND', status: 404 });

    const { rows: [leRow] } = await adminPool.query<{ legal_entity_id: string }>(
      `SELECT legal_entity_id FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
      [o.orgId, empId],
    );
    await expect(
      adminPool.query(
        `INSERT INTO ludy_hr.employee_certificate (org_id, legal_entity_id, employee_id, category, title, issued_on, file_id)
         VALUES ($1, $2, $3, 'ehs_safety', 'Cross-org FK check', $4, $5)`,
        [o.orgId, leRow!.legal_entity_id, empId, today, foreignFile],
      ),
    ).rejects.toMatchObject({ code: '23503' });

    // Non-system actor refused (403) on system-only renewal sweep command.
    await expect(
      o.exec(o.admin, 'hr.certificates.renewal_reminders_sweep', { asOfDate: today }),
    ).rejects.toMatchObject({ status: 403 });

    // Worker-only SECURITY DEFINER helpers deny ludy_app.
    await expect(
      appPool.query(`SELECT ludy_hr.certificate_renewal_snapshot($1::date)`, [today]),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      appPool.query(`SELECT org_id FROM ludy_hr.certificate_renewal_due_orgs(50, NULL)`),
    ).rejects.toThrow(/permission denied/i);

    // Valid certificate with skill_area + file_id is erased on PDPL erase and locked against rewrites.
    await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.create', {
      employeeId: empId,
      category: 'professional_license',
      recordKind: 'skill',
      skillArea: 'Audit Lead',
      proficiencyLevel: 'expert',
      isMandatory: true,
      fileId: fileA,
      title: 'Audit Lead License',
      issuedOn: today,
    });
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empId, endedOn: today });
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
    expect(erased.cleared).toContain('employee certificate details and notes');

    const { rows: [afterErase] } = await adminPool.query<{
      title: string;
      skill_area: string | null;
      file_id: string | null;
    }>(
      `SELECT title, skill_area, file_id
         FROM ludy_hr.employee_certificate
        WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, empId],
    );
    expect(afterErase).toEqual({ title: '[erased]', skill_area: null, file_id: null });

    await expect(
      adminPool.query(
        `UPDATE ludy_hr.employee_certificate SET skill_area = 'Restored' WHERE org_id = $1 AND employee_id = $2`,
        [o.orgId, empId],
      ),
    ).rejects.toThrow(/HR_CERTIFICATE_ERASE_IMMUTABLE/);
    await expect(
      adminPool.query(
        `UPDATE ludy_hr.employee_certificate SET file_id = $3 WHERE org_id = $1 AND employee_id = $2`,
        [o.orgId, empId, fileA],
      ),
    ).rejects.toThrow(/HR_CERTIFICATE_ERASE_IMMUTABLE/);
  });
});
