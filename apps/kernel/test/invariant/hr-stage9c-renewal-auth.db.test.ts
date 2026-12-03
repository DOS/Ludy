// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, Stage 9C #6011):
// RBAC, self-conversion blocking, le_scope multi-entity isolation, cross-org isolation,
// and PDPL employee erasure guards for probation conversion & Art. 20 contract renewal.
// Keep this directory self-contained: import only fixtures in test/invariant/ and workspace packages under test.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql, type Transaction } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Database } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { HrEmployeeSummary, HrWritten } from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type Lookup,
  type QueryContext,
} from '@ludy/kernel-runtime';
import {
  assertLegalEntityAllowed,
  contractRenewalPreview,
  employeeList,
  hrCommands,
  hrQueries,
} from '@ludy/mod-hr';
import { createSessionStatusSource } from '../../src/sessions.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('invariant: HR Stage 9C renewal RBAC, self-conversion, le_scope, cross-org & erasure (#6011)', () => {
  const dbName = `ludy_inv_hr9c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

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
      upsertIdentity(db, { issuer: 'hr9c-inv', subject: `${role}-${tag}`, email: `${role}-${tag}@hr9c.test`, name });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const member = await person('member', 'Nhân Viên Thử Việc');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Inv Stage 9C ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, owner, admin, member, viewer, exec, query };
  }

  beforeAll(async () => {
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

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
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('enforces RBAC, self-conversion blocking, le_scope isolation, cross-org isolation, and erasure guards', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    const defaultEntityEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Trần Văn Trụ Sở',
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '15000000' },
    });

    // Self-conversion block: non-sole admin linked to employee cannot convert their own probation even with identical wages.
    const adminSelfEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyễn Tự Chuyển Chính Thức',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'fixed_term',
        termMonths: 12,
        contractEndOn: '2026-12-31',
        fixedTermSequence: 1,
        probationRoleTier: 'college_or_above',
        probationEndOn: '2026-02-28',
        probationWage: '18000000',
        region: 'I',
        baseWage: '18000000',
      },
    });
    await o.exec(o.owner, 'hr.payroll.employee.link_member', {
      employeeId: adminSelfEmp.employeeId,
      userId: o.admin,
    });
    await expect(
      o.exec(o.admin, 'hr.contract.renew', {
        employeeId: adminSelfEmp.employeeId,
        mode: 'probation_conversion',
        effectiveFrom: '2026-03-01',
        contractType: 'fixed_term',
        termMonths: 12,
        contractEndOn: '2026-12-31',
        fixedTermSequence: 1,
        region: 'I',
        payFunction: 'admin',
        payBasis: 'monthly',
        baseWage: '18000000',
        taxResident: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 });

    // Create a second legal entity and branch employee for le_scope isolation.
    const branchId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh Đà Nẵng', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;

    const branchEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Lê Thị Chi Nhánh',
      legalEntityId: branchId,
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'II', baseWage: '14000000' },
    });

    // Member & viewer cannot preview, AI-check, or renew.
    await expect(o.query(o.member, 'hr.contract.renewal_preview', { employeeId: defaultEntityEmp.employeeId })).rejects.toMatchObject({ status: 403 });
    await expect(o.query(o.viewer, 'hr.contract.renewal_preview', { employeeId: defaultEntityEmp.employeeId })).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.member, 'hr.contract.renewal_check.read', {
        employeeId: defaultEntityEmp.employeeId,
        mode: 'contract_renewal',
        effectiveFrom: '2027-01-01',
        contractType: 'indefinite',
        baseWage: '16000000',
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.member, 'hr.contract.renew', {
        employeeId: defaultEntityEmp.employeeId,
        mode: 'contract_renewal',
        effectiveFrom: '2027-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '16000000',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-org isolation.
    await expect(o2.query(o2.owner, 'hr.contract.renewal_preview', { employeeId: defaultEntityEmp.employeeId })).rejects.toMatchObject({ status: 404 });

    // Sealed context le_scope enforcement:
    // - NULL and [] fail closed (403 on assertLegalEntityAllowed)
    // - [branchId] under ludy_tenant hides defaultEntityEmp via RLS (404 HR_EMPLOYEE_NOT_FOUND without leaking existence),
    //   allows branchEmp preview, and restricts employeeList to [branchEmp].
    const adminDb = createDb(adminPool);
    const SCOPE_ROLLBACK = Symbol('scope-rollback');
    const runWithSealedScope = async <T>(
      scopeJson: string | null,
      fn: (trx: Transaction<Database>) => Promise<T>,
    ): Promise<T> => {
      let result!: T;
      try {
        await adminDb.transaction().execute(async (trx) => {
          if (scopeJson === null) {
            await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
              'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.admin}::uuid, 'role', 'admin', 'le_scope', NULL, 'flags', '[]'::jsonb
            ))`.execute(trx);
          } else {
            await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
              'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.admin}::uuid, 'role', 'admin', 'le_scope', ${scopeJson}::jsonb, 'flags', '[]'::jsonb
            ))`.execute(trx);
          }
          await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
          result = await fn(trx);
          throw SCOPE_ROLLBACK;
        });
      } catch (err) {
        if (err !== SCOPE_ROLLBACK) throw err;
      }
      return result;
    };

    const makePreviewCtx = (trx: Transaction<Database>): QueryContext => ({
      trx,
      orgId: o.orgId,
      actor: { type: 'user', userId: o.admin, aal: 'aal1' },
      role: 'admin',
      query: async <O>() => ({ status: 'not_installed', module: 'projects' }) as Lookup<O>,
      reviserOf: () => null,
      agent: null,
      memberVy: null,
      installed: () => true,
      command: () => null,
      open: async () => ({ erased: true }),
      openMany: async () => [],
    });

    await expect(
      runWithSealedScope(null, (trx) => assertLegalEntityAllowed({ trx }, branchId)),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runWithSealedScope('[]', (trx) => assertLegalEntityAllowed({ trx }, branchId)),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runWithSealedScope(JSON.stringify([branchId]), (trx) =>
        contractRenewalPreview.handler(makePreviewCtx(trx), { employeeId: defaultEntityEmp.employeeId! }),
      ),
    ).rejects.toMatchObject({ code: 'HR_EMPLOYEE_NOT_FOUND', status: 404 });

    const branchPreview = await runWithSealedScope(JSON.stringify([branchId]), (trx) =>
      contractRenewalPreview.handler(makePreviewCtx(trx), { employeeId: branchEmp.employeeId! }),
    );
    expect(branchPreview.legalEntityId).toBe(branchId);

    const branchList = await runWithSealedScope(JSON.stringify([branchId]), (trx) =>
      employeeList.handler(makePreviewCtx(trx), { status: 'active', limit: 50 }),
    );
    expect(branchList.map((e: HrEmployeeSummary) => e.id)).toEqual([branchEmp.employeeId!]);

    // Erased employee cannot preview or renew.
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET status = 'ended', ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`,
      [o.orgId, defaultEntityEmp.employeeId],
    );
    await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: defaultEntityEmp.employeeId }, asMfa(o.owner));
    await expect(o.query(o.owner, 'hr.contract.renewal_preview', { employeeId: defaultEntityEmp.employeeId })).rejects.toMatchObject({
      code: 'HR_EMPLOYEE_ERASED',
      status: 409,
    });
  });
});
