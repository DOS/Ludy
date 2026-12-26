// SPDX-License-Identifier: AGPL-3.0-only
// Integration tests on real PostgreSQL for atomic optional org-member linking on hr.payroll.employee.add (#11743).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { HrEmployee, HrEmployeeLinkSummary, HrWritten } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR hr.payroll.employee.add atomic optional org-member link (#11743)', () => {
  const dbName = `ludy_test_hr_add_link_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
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

  const baseTerms = {
    effectiveFrom: '2026-06-01',
    contractType: 'indefinite' as const,
    region: 'I' as const,
    baseWage: '15000000',
  };

  async function setupOrg(prefix: string) {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: `hr-add-link-${prefix}`,
        subject: `${role}-${tag}`,
        email: `${prefix}-${role}-${tag}@ludy.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep');
    const admin = await person('admin', 'Quan Tri Nhan Su');
    const member = await person('member', 'Nhan Vien Chinh Thuc');
    const viewer = await person('viewer', 'Nguoi Xem Chi Doc');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty HR Add Link ${prefix} ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    const exec = <O>(userId: string, name: string, input: unknown) =>
      rt.execute<O>(name, input, { actor: asUser(userId), orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });
    const countEmployees = async () => {
      const res = await adminPool.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_hr.payroll_employee WHERE org_id = $1',
        [orgId],
      );
      return Number(res.rows[0]?.n ?? 0);
    };
    const countEmployments = async () => {
      const res = await adminPool.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_hr.payroll_employment WHERE org_id = $1',
        [orgId],
      );
      return Number(res.rows[0]?.n ?? 0);
    };
    const audits = async (command: string) => {
      const res = await adminPool.query<{ outcome: string; detail: Record<string, unknown> }>(
        'SELECT outcome, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 ORDER BY id',
        [orgId, command],
      );
      return res.rows;
    };

    return { orgId, owner, admin, member, viewer, exec, query, countEmployees, countEmployments, audits };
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

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'off',
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('creates unlinked employees when userId is omitted and atomically links member/admin/owner with audit trail', async () => {
    const org = await setupOrg('ok');

    const unlinked = await org.exec<HrWritten>(org.owner, 'hr.payroll.employee.add', {
      displayName: 'Nhan Vien Khong Tai Khoan',
      employment: baseTerms,
    });
    const unlinkedDetail = await org.query<HrEmployee>(org.owner, 'hr.payroll.employee.get', {
      employeeId: unlinked.employeeId,
    });
    expect(unlinkedDetail.linkedUserId).toBeNull();

    const memberEmp = await org.exec<HrWritten>(org.owner, 'hr.payroll.employee.add', {
      displayName: 'Nhan Vien Chinh Thuc',
      userId: org.member,
      employment: baseTerms,
    });
    const memberDetail = await org.query<HrEmployee>(org.owner, 'hr.payroll.employee.get', {
      employeeId: memberEmp.employeeId,
    });
    expect(memberDetail.linkedUserId).toBe(org.member);

    const adminEmp = await org.exec<HrWritten>(org.owner, 'hr.payroll.employee.add', {
      displayName: 'Quan Tri Nhan Su',
      userId: org.admin,
      employment: baseTerms,
    });
    const adminDetail = await org.query<HrEmployee>(org.owner, 'hr.payroll.employee.get', {
      employeeId: adminEmp.employeeId,
    });
    expect(adminDetail.linkedUserId).toBe(org.admin);

    const ownerEmp = await org.exec<HrWritten>(org.admin, 'hr.payroll.employee.add', {
      displayName: 'Chu Doanh Nghiep',
      userId: org.owner,
      employment: baseTerms,
    });
    const ownerDetail = await org.query<HrEmployee>(org.owner, 'hr.payroll.employee.get', {
      employeeId: ownerEmp.employeeId,
    });
    expect(ownerDetail.linkedUserId).toBe(org.owner);

    const auditRows = await org.audits('hr.payroll.employee.add');
    const okRows = auditRows.filter((row) => row.outcome === 'ok');
    expect(okRows).toHaveLength(4);
    expect(okRows[0]?.detail.linkedUserId).toBeNull();
    expect(okRows[1]?.detail.linkedUserId).toBe(org.member);
    expect(okRows[2]?.detail.linkedUserId).toBe(org.admin);
    expect(okRows[3]?.detail.linkedUserId).toBe(org.owner);
    // Verify no raw PII leaked into audit detail.
    for (const row of okRows) {
      expect(row.detail.name).toEqual({ redacted: 'pii' });
    }

    // Verify hr.payroll.employee.link_summary covers active + ended employees across all statuses.
    const summaryBeforeEnd = await org.query<HrEmployeeLinkSummary>(org.owner, 'hr.payroll.employee.link_summary', {});
    expect(summaryBeforeEnd.totalCount).toBe(4);
    expect(new Set(summaryBeforeEnd.linkedUserIds)).toEqual(new Set([org.member, org.admin, org.owner]));

    await org.exec<HrWritten>(org.owner, 'hr.payroll.employee.end', {
      employeeId: memberEmp.employeeId,
      endedOn: '2026-07-01',
    });
    const summaryAfterEnd = await org.query<HrEmployeeLinkSummary>(org.owner, 'hr.payroll.employee.link_summary', {});
    expect(summaryAfterEnd.totalCount).toBe(4);
    expect(summaryAfterEnd.linkedUserIds).toContain(org.member);
  });

  it('fails closed and rolls back completely on cross-org, nonexistent, viewer, and already-linked userId', async () => {
    const orgA = await setupOrg('faila');
    const orgB = await setupOrg('failb');

    // Seed one linked employee in orgA.
    const first = await orgA.exec<HrWritten>(orgA.owner, 'hr.payroll.employee.add', {
      displayName: 'Nhan Vien Mot',
      userId: orgA.member,
      employment: baseTerms,
    });
    expect(first.employeeId).toBeTruthy();
    expect(await orgA.countEmployees()).toBe(1);
    expect(await orgA.countEmployments()).toBe(1);

    // Cross-org member -> 404 HR_MEMBER_NOT_FOUND, zero orphan rows.
    await expect(
      orgA.exec(orgA.owner, 'hr.payroll.employee.add', {
        displayName: 'Cross Org User',
        userId: orgB.member,
        employment: baseTerms,
      }),
    ).rejects.toMatchObject({ code: 'HR_MEMBER_NOT_FOUND', status: 404 });
    expect(await orgA.countEmployees()).toBe(1);
    expect(await orgA.countEmployments()).toBe(1);

    // Nonexistent random UUID -> 404 HR_MEMBER_NOT_FOUND, zero orphan rows.
    await expect(
      orgA.exec(orgA.owner, 'hr.payroll.employee.add', {
        displayName: 'Ghost Member',
        userId: randomUUID(),
        employment: baseTerms,
      }),
    ).rejects.toMatchObject({ code: 'HR_MEMBER_NOT_FOUND', status: 404 });
    expect(await orgA.countEmployees()).toBe(1);
    expect(await orgA.countEmployments()).toBe(1);

    // Viewer role -> 422 HR_MEMBER_ROLE_VIEWER, zero orphan rows.
    await expect(
      orgA.exec(orgA.owner, 'hr.payroll.employee.add', {
        displayName: 'Viewer Member',
        userId: orgA.viewer,
        employment: baseTerms,
      }),
    ).rejects.toMatchObject({ code: 'HR_MEMBER_ROLE_VIEWER', status: 422 });
    expect(await orgA.countEmployees()).toBe(1);
    expect(await orgA.countEmployments()).toBe(1);

    // Already-linked org member -> 409 HR_MEMBER_ALREADY_LINKED, zero orphan rows.
    await expect(
      orgA.exec(orgA.owner, 'hr.payroll.employee.add', {
        displayName: 'Duplicate Link Attempt',
        userId: orgA.member,
        employment: baseTerms,
      }),
    ).rejects.toMatchObject({ code: 'HR_MEMBER_ALREADY_LINKED', status: 409 });
    expect(await orgA.countEmployees()).toBe(1);
    expect(await orgA.countEmployments()).toBe(1);

    // Non-manager role -> 403 FORBIDDEN, zero orphan rows.
    await expect(
      orgA.exec(orgA.member, 'hr.payroll.employee.add', {
        displayName: 'Unauthorized Attempt',
        userId: orgA.admin,
        employment: baseTerms,
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(await orgA.countEmployees()).toBe(1);
    expect(await orgA.countEmployments()).toBe(1);

    await expect(
      orgA.query<HrEmployeeLinkSummary>(orgA.member, 'hr.payroll.employee.link_summary', {}),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      orgA.query<HrEmployeeLinkSummary>(orgA.viewer, 'hr.payroll.employee.link_summary', {}),
    ).rejects.toMatchObject({ status: 403 });
  });
});
