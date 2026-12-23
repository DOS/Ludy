// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 41 S41-2 (#11945): Approval Flow Polish, Dependents Creation, Max Active Invites,
// Staging Key Shredding, Global-Aware Ly Checks & Content-Free Vy Watches.
// Verifies:
// 1. MAX_ACTIVE_INVITES_PER_EMPLOYEE = 5 enforced on hr.preboarding.invite.create for partial-fill active employees.
// 2. hr.preboarding.invite.approve creates VN ludy_hr.payroll_dependent rows idempotently from dependents_json
//    with zero plaintext names in audit_event, and strictly skips VN dependent creation on Global orgs.
// 3. Staging key shredding & PII/bank_name/bank_routing_code/emergency_contact clearing across revoke, reject
//    (both staged employee invite and legacy candidate invite), and employeeErase (also transitions submitted -> revoked).
// 4. Global-aware Ly autonomous HR coworker checks (3 llmCost: 0 checks: onboarding_payroll_blockers,
//    self_onboarding_ready_for_approval, self_onboarding_link_expiring for <48h and >3d unsubmitted;
//    ZERO VN BHXH/CCCD/MST/PDPL/Mau 08 on Global; E1..En + C1..Cn pseudonymization; 100% AI-off parity; RBAC 403).
// 5. Content-free VyTasksRail watches (hr-onboarding-missing-payroll-fields -> /hr/employees?missing=payroll_blocking,
//    hr-self-onboarding-pending-review -> /hr/employees?onboarding=submitted; owner/admin only; zero PII;
//    deduplicated against Stage 40 global-payroll-missing-payout-details on Global orgs).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { metered, runPreboardingReadiness } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zHrActionFeedResult,
  zHrPreboardingAiReadinessResult,
  type HrActionFeedResult,
  type HrEmployee,
  type HrPreboardingAiReadinessResult,
  type HrPreboardingInviteApproveResult,
  type HrPreboardingInviteCreated,
  type HrPreboardingInviteSummary,
  type HrRunSheet,
  type HrRunWritten,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries, type HrPreboardingAiSource } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import type { AuthUser } from '../src/auth.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { loadConfig } from '../src/config.ts';
import {
  checkHrPreboardingWithLy,
  hrPreboardingAi,
  type HrPreboardingAiPorts,
} from '../src/hr-preboarding-ai.ts';
import { createHttpApp } from '../src/http.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const NOOP_STORE: BlobStore = {
  put: async () => 'gen-0',
  get: async () => new Uint8Array(),
  delete: async () => {},
};

suite('HR Stage 41 S41-2 approval polish, shredding, Global-aware Ly checks & Vy watches (#11945)', () => {
  const dbName = `ludy_test_hr41s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let rt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const broker = new CredentialVault([root]);
  const subjectVault = new SubjectVault(broker.deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function setupOrg(opts?: { global?: boolean }) {
    const tag = randomUUID().slice(0, 8);
    const person = (roleName: 'owner' | 'admin' | 'member' | 'viewer', displayName: string) =>
      upsertIdentity(createDb(pool), {
        issuer: 'hr41s2',
        subject: `${roleName}-${tag}`,
        email: `${roleName}-${tag}@hr.test`,
        name: displayName,
      });
    const owner = await person('owner', 'Org Owner');
    const admin = await person('admin', 'Org Admin');
    const member = await person('member', 'Org Member');
    const viewer = await person('viewer', 'Org Viewer');
    const { orgId } = await createOrg(rt, asUser(owner), `Org Stage41 S2 ${tag}`);
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'),
                ($1, $3, 'member'),
                ($1, $4, 'viewer')`,
        [orgId, admin, member, viewer],
      );
      if (opts?.global) {
        await c.query(
          `UPDATE ludy_kernel.tenant SET localization_pack = 'global', base_currency = 'USD' WHERE org_id = $1`,
          [orgId],
        );
      }
    });
    const exec = <O>(userId: string, name: string, input: unknown = {}, actor: UserActor = asUser(userId)) =>
      rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}, actor: UserActor = asUser(userId)) =>
      rt.query<O>(name, input, { actor, orgId });
    return { orgId, owner, admin, member, viewer, exec, query };
  }

  function makeHttp(o: Awaited<ReturnType<typeof setupOrg>>) {
    const nowS = Math.floor(Date.now() / 1000);
    const users = new Map<string, AuthUser>(
      [o.owner, o.admin, o.member, o.viewer].map((id) => [
        id,
        { userId: id, email: '', name: null, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: nowS },
      ]),
    );
    return createHttpApp({
      exports: new ConcurrencyLimiter({ total: 2, perKey: 2 }),
      config: loadConfig({
        DATABASE_URL: appUrl,
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-hr-stage41-11945',
        AUTH_ISSUER: 'test-auth',
        WEB_DIST: '/nonexistent',
        EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      }),
      runtime: rt,
      store: NOOP_STORE,
      broker,
      billing: {
        entitlements: async () => ['full'],
      },
      authenticate: async (header) => {
        const token = String(header ?? '').replace('Bearer ', '');
        const user = users.get(token);
        if (!user) throw new Error('unauthenticated');
        return user;
      },
      pool,
      aiEnabled: false,
    });
  }

  beforeAll(async () => {
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw' });

    const u = new URL(adminUrl);
    u.username = 'ludy_app';
    u.password = 'app_pw';
    appUrl = u.toString();

    pool = createPool({ connectionString: appUrl, max: 6 });
    rt = new Runtime(createDb(pool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('enforces MAX_ACTIVE_INVITES_PER_EMPLOYEE = 5 on partial-fill active employees', async () => {
    const vn = await setupOrg({ global: false });
    const emp = await vn.exec<HrWritten>(vn.owner, 'hr.payroll.employee.add', {
      displayName: 'Le Van Gioi Han',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      },
    });

    const createdIds: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const inv = await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
        employeeId: emp.employeeId,
        inviteKind: 'employee_self_onboarding',
        requestedFields: ['bankPayout', 'taxCode'],
      });
      createdIds.push(inv.inviteId);
    }

    let caught: unknown = null;
    try {
      await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
        employeeId: emp.employeeId,
        inviteKind: 'employee_self_onboarding',
        requestedFields: ['bankPayout'],
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe('HR_PREBOARDING_LIMIT');
    expect((caught as DomainError).status).toBe(409);

    // Revoking one frees a slot so a new invite succeeds
    await vn.exec(vn.owner, 'hr.preboarding.invite.revoke', { inviteId: createdIds[0]! });
    const sixth = await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
      employeeId: emp.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['bankPayout'],
    });
    expect(sixth.inviteId).toBeTruthy();
  });

  it('creates VN payroll_dependent rows idempotently on approve and skips VN dependents on Global orgs', async () => {
    const vn = await setupOrg({ global: false });
    const vnHttp = makeHttp(vn);

    const vnEmp = await vn.exec<HrWritten>(vn.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyen Thi Phu Thuoc',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '18000000',
      },
    });

    const inv1 = await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
      employeeId: vnEmp.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['bankPayout', 'taxCode', 'dependents'],
    });

    const sub1 = await vnHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: inv1.token,
        displayName: 'Nguyen Thi Phu Thuoc',
        pdplConsentAccepted: true,
        taxCode: '8234567891',
        bankCode: 'VCB',
        bankAccount: '007100555666',
        dependents: [
          { fullName: 'Nguyen Be Mot', relationship: 'child', birthDate: '2020-04-10' },
          { fullName: 'Nguyen Me Hai', relationship: 'parent', birthDate: '1962-09-01' },
        ],
      }),
    });
    expect(sub1.status).toBe(200);

    const app1 = await vn.exec<HrPreboardingInviteApproveResult>(vn.admin, 'hr.preboarding.invite.approve', {
      inviteId: inv1.inviteId,
    });
    expect(app1.employeeId).toBe(vnEmp.employeeId);

    const deps1 = await withAdmin((c) =>
      c.query<{ display_name: string; relation: string; birth_date: Date | null; registered_on: Date | string }>(
        `SELECT display_name, relation, birth_date, registered_on
           FROM ludy_hr.payroll_dependent
          WHERE org_id = $1 AND employee_id = $2
          ORDER BY display_name`,
        [vn.orgId, vnEmp.employeeId],
      ),
    );
    expect(deps1.rows).toHaveLength(2);
    expect(deps1.rows.map((r) => ({ name: r.display_name, relation: r.relation }))).toEqual([
      { name: 'Nguyen Be Mot', relation: 'child' },
      { name: 'Nguyen Me Hai', relation: 'parent' },
    ]);
    // Self-onboarding invite has null expected_start_date -> registered_on falls back to employee's employment effective_from ('2026-01-01')
    for (const row of deps1.rows) {
      const iso = typeof row.registered_on === 'string' ? row.registered_on.slice(0, 10) : row.registered_on.toISOString().slice(0, 10);
      expect(iso).toBe('2026-01-01');
    }

    // Audit event records dependentsCreated count only (zero plaintext dependent names)
    const auditRes = await withAdmin((c) =>
      c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail
           FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'hr.preboarding.invite.approve' AND outcome = 'ok'
          ORDER BY id DESC LIMIT 1`,
        [vn.orgId],
      ),
    );
    expect(auditRes.rows[0]?.detail.dependentsCreated).toBe(2);
    const auditText = JSON.stringify(auditRes.rows[0]?.detail ?? {});
    expect(auditText).not.toContain('Nguyen Be Mot');
    expect(auditText).not.toContain('Nguyen Me Hai');

    // Second invite with 1 duplicate dependent + 1 new dependent inserts only the new one (idempotent)
    const inv2 = await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
      employeeId: vnEmp.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['dependents'],
    });
    const sub2 = await vnHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: inv2.token,
        displayName: 'Nguyen Thi Phu Thuoc',
        pdplConsentAccepted: true,
        dependents: [
          { fullName: 'Nguyen Be Mot', relationship: 'child', birthDate: '2020-04-10' },
          { fullName: 'Nguyen Be Ba', relationship: 'child', birthDate: '2023-02-14' },
        ],
      }),
    });
    expect(sub2.status).toBe(200);
    await vn.exec<HrPreboardingInviteApproveResult>(vn.admin, 'hr.preboarding.invite.approve', {
      inviteId: inv2.inviteId,
    });
    const deps2 = await withAdmin((c) =>
      c.query<{ display_name: string }>(
        `SELECT display_name FROM ludy_hr.payroll_dependent WHERE org_id = $1 AND employee_id = $2 ORDER BY display_name`,
        [vn.orgId, vnEmp.employeeId],
      ),
    );
    expect(deps2.rows.map((r) => r.display_name)).toEqual([
      'Nguyen Be Ba',
      'Nguyen Be Mot',
      'Nguyen Me Hai',
    ]);

    // Null birth date dedupe: HR records a dependent with no birthDate, employee submits same person with birthDate
    // (plus duplicate with null birthDate in same submission) -> approval must NOT insert a second active row
    await vn.exec(vn.owner, 'hr.payroll.dependent.add', {
      employeeId: vnEmp.employeeId,
      displayName: 'Nguyen Be Khong Ngay Sinh',
      relation: 'child',
      registeredOn: '2026-01-01',
    });
    const invNullDob = await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
      employeeId: vnEmp.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['dependents'],
    });
    const subNullDob = await vnHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: invNullDob.token,
        displayName: 'Nguyen Thi Phu Thuoc',
        pdplConsentAccepted: true,
        dependents: [
          { fullName: 'Nguyen Be Khong Ngay Sinh', relationship: 'child', birthDate: '2022-05-05' },
          { fullName: 'Nguyen Be Khong Ngay Sinh', relationship: 'child' },
        ],
      }),
    });
    expect(subNullDob.status).toBe(200);
    await vn.exec<HrPreboardingInviteApproveResult>(vn.admin, 'hr.preboarding.invite.approve', {
      inviteId: invNullDob.inviteId,
    });
    const nullDobDeps = await withAdmin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_dependent
          WHERE org_id = $1 AND employee_id = $2 AND display_name = 'Nguyen Be Khong Ngay Sinh' AND ended_on IS NULL`,
        [vn.orgId, vnEmp.employeeId],
      ),
    );
    expect(nullDobDeps.rows).toHaveLength(1);

    // Future ended_on overlap dedupe: a dependent scheduled to end in the future (2026-12-31) overlaps registeredOn (2026-01-01)
    // and must NOT be duplicated when re-submitted on a self-onboarding invite
    const futureDepAdded = await vn.exec<{ dependentId: string }>(vn.owner, 'hr.payroll.dependent.add', {
      employeeId: vnEmp.employeeId,
      displayName: 'Nguyen Be Ket Thuc Tuong Lai',
      relation: 'child',
      birthDate: '2018-06-15',
      registeredOn: '2026-01-01',
    });
    await vn.exec(vn.owner, 'hr.payroll.dependent.end', {
      dependentId: futureDepAdded.dependentId,
      endedOn: '2026-12-31',
    });
    const invFutureEnd = await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
      employeeId: vnEmp.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['dependents'],
    });
    const subFutureEnd = await vnHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: invFutureEnd.token,
        displayName: 'Nguyen Thi Phu Thuoc',
        pdplConsentAccepted: true,
        dependents: [{ fullName: 'Nguyen Be Ket Thuc Tuong Lai', relationship: 'child', birthDate: '2018-06-15' }],
      }),
    });
    expect(subFutureEnd.status).toBe(200);
    await vn.exec<HrPreboardingInviteApproveResult>(vn.admin, 'hr.preboarding.invite.approve', {
      inviteId: invFutureEnd.inviteId,
    });
    const futureOverlapDeps = await withAdmin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_dependent
          WHERE org_id = $1 AND employee_id = $2 AND display_name = 'Nguyen Be Ket Thuc Tuong Lai'`,
        [vn.orgId, vnEmp.employeeId],
      ),
    );
    expect(futureOverlapDeps.rows).toHaveLength(1);

    // Approve -> end dependent -> candidate.hire must NOT resurrect the ended dependent
    const cand = await vn.exec<{ candidateId: string }>(vn.owner, 'hr.recruiting.candidate.add', {
      displayName: 'Le Thi Tuyen Dung',
      agreedWage: '16000000',
      plannedStartOn: '2026-02-01',
    });
    const candInv = await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
      candidateId: cand.candidateId,
      displayName: 'Le Thi Tuyen Dung',
      inviteKind: 'candidate',
      expectedStartDate: '2026-02-01',
    });
    const candSub = await vnHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: candInv.token,
        displayName: 'Le Thi Tuyen Dung',
        pdplConsentAccepted: true,
        dependents: [{ fullName: 'Le Be Da Ket Thuc', relationship: 'child', birthDate: '2019-08-08' }],
      }),
    });
    expect(candSub.status).toBe(200);
    const candApproved = await vn.exec<HrPreboardingInviteApproveResult>(vn.admin, 'hr.preboarding.invite.approve', {
      inviteId: candInv.inviteId,
    });
    const candDepsBeforeEnd = await withAdmin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_dependent
          WHERE org_id = $1 AND employee_id = $2 AND ended_on IS NULL`,
        [vn.orgId, candApproved.employeeId],
      ),
    );
    expect(candDepsBeforeEnd.rows).toHaveLength(1);
    await vn.exec(vn.owner, 'hr.payroll.dependent.end', {
      dependentId: candDepsBeforeEnd.rows[0]!.id,
      endedOn: '2026-02-15',
    });
    await vn.exec(vn.owner, 'hr.recruiting.candidate.hire', {
      candidateId: cand.candidateId,
      allowDirectHire: true,
    });
    const candDepsAfterHire = await withAdmin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_dependent
          WHERE org_id = $1 AND employee_id = $2 AND ended_on IS NULL`,
        [vn.orgId, candApproved.employeeId],
      ),
    );
    expect(candDepsAfterHire.rows).toHaveLength(0);

    // Backdated direct hire with null expected_start_date uses hire effectiveFrom for dependent registered_on
    const backCand = await vn.exec<{ candidateId: string }>(vn.owner, 'hr.recruiting.candidate.add', {
      displayName: 'Tran Van Nhan Viec Som',
      agreedWage: '17000000',
      plannedStartOn: '2026-01-15',
    });
    const backInv = await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
      candidateId: backCand.candidateId,
      displayName: 'Tran Van Nhan Viec Som',
      inviteKind: 'candidate',
    });
    const backSub = await vnHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: backInv.token,
        displayName: 'Tran Van Nhan Viec Som',
        pdplConsentAccepted: true,
        dependents: [{ fullName: 'Tran Be Thang Mot', relationship: 'child', birthDate: '2021-03-03' }],
      }),
    });
    expect(backSub.status).toBe(200);
    const backHired = await vn.exec<{ employeeId: string }>(vn.owner, 'hr.recruiting.candidate.hire', {
      candidateId: backCand.candidateId,
      effectiveFrom: '2026-01-15',
      allowDirectHire: true,
    });
    const backDep = await withAdmin((c) =>
      c.query<{ registered_on: Date | string }>(
        `SELECT registered_on FROM ludy_hr.payroll_dependent
          WHERE org_id = $1 AND employee_id = $2 AND display_name = 'Tran Be Thang Mot'`,
        [vn.orgId, backHired.employeeId],
      ),
    );
    expect(backDep.rows).toHaveLength(1);
    const regOn = backDep.rows[0]!.registered_on;
    const regIso = typeof regOn === 'string' ? regOn.slice(0, 10) : regOn.toISOString().slice(0, 10);
    expect(regIso).toBe('2026-01-15');

    // Global org must NEVER auto-create VN payroll_dependent rows even if dependents_json were populated
    const gl = await setupOrg({ global: true });
    const glHttp = makeHttp(gl);
    const glEmp = await gl.exec<HrWritten>(gl.owner, 'hr.payroll.employee.add', {
      displayName: 'Alex Global Dependents',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '5000',
      },
    });
    const glInv = await gl.exec<HrPreboardingInviteCreated>(gl.owner, 'hr.preboarding.invite.create', {
      employeeId: glEmp.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['bankPayout', 'taxCode', 'dependents'],
    });
    const glSub = await glHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: glInv.token,
        displayName: 'Alex Global Dependents',
        pdplConsentAccepted: true,
        taxCode: 'US-TIN-9988',
        bankName: 'Chase Bank',
        bankRoutingCode: 'CHASUS33',
        bankAccount: 'US991122334455',
      }),
    });
    expect(glSub.status).toBe(200);
    // Simulate dependents_json populated directly on DB row and confirm Global approve still skips VN payroll_dependent
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_hr.preboarding_invite
            SET dependents_json = $3::jsonb
          WHERE org_id = $1 AND id = $2`,
        [
          gl.orgId,
          glInv.inviteId,
          JSON.stringify([{ fullName: 'Should Not Create', relationship: 'child', birthDate: '2021-01-01' }]),
        ],
      ),
    );
    await gl.exec<HrPreboardingInviteApproveResult>(gl.admin, 'hr.preboarding.invite.approve', {
      inviteId: glInv.inviteId,
    });
    const glDeps = await withAdmin((c) =>
      c.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM ludy_hr.payroll_dependent WHERE org_id = $1 AND employee_id = $2`,
        [gl.orgId, glEmp.employeeId],
      ),
    );
    expect(Number(glDeps.rows[0]?.cnt ?? 0)).toBe(0);
  });

  it('clamps preboarding dependent registered_on to max(start_date, birth_date) so retroactive payroll never over-applies PIT deduction (#12236)', async () => {
    const vn = await setupOrg({ global: false });
    const vnHttp = makeHttp(vn);

    const emp = await vn.exec<HrWritten>(vn.owner, 'hr.payroll.employee.add', {
      displayName: 'Vo Van Sinh Con Giua Nam',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '30000000',
      },
    });

    const inv = await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
      employeeId: emp.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['dependents'],
    });

    const sub = await vnHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: inv.token,
        displayName: 'Vo Van Sinh Con Giua Nam',
        pdplConsentAccepted: true,
        dependents: [
          { fullName: 'Vo Be Sinh Truoc', relationship: 'child', birthDate: '2020-04-10' },
          { fullName: 'Vo Be Sinh Thang Ba', relationship: 'child', birthDate: '2026-03-15' },
          { fullName: 'Vo Me Khong Ngay Sinh', relationship: 'parent' },
        ],
      }),
    });
    expect(sub.status).toBe(200);

    await vn.exec<HrPreboardingInviteApproveResult>(vn.admin, 'hr.preboarding.invite.approve', {
      inviteId: inv.inviteId,
    });

    const depRows = await withAdmin((c) =>
      c.query<{ display_name: string; birth_date: string | null; registered_on: string }>(
        `SELECT display_name, birth_date::text AS birth_date, registered_on::text AS registered_on
           FROM ludy_hr.payroll_dependent
          WHERE org_id = $1 AND employee_id = $2
          ORDER BY display_name`,
        [vn.orgId, emp.employeeId],
      ),
    );
    expect(
      depRows.rows.map((r) => ({
        name: r.display_name,
        birthDate: r.birth_date,
        registeredOn: r.registered_on,
      })),
    ).toEqual([
      { name: 'Vo Be Sinh Thang Ba', birthDate: '2026-03-15', registeredOn: '2026-03-15' },
      { name: 'Vo Be Sinh Truoc', birthDate: '2020-04-10', registeredOn: '2026-01-01' },
      { name: 'Vo Me Khong Ngay Sinh', birthDate: null, registeredOn: '2026-01-01' },
    ]);

    // Retroactive payroll for February 2026 counts only the 2 dependents already eligible before March 2026.
    const febRun = await vn.exec<HrRunWritten>(vn.owner, 'hr.payroll.run.open', { month: '2026-02' });
    const febSheet = await vn.query<HrRunSheet>(vn.owner, 'hr.payroll.run.sheet', { runId: febRun.runId });
    const febLine = febSheet.lines.find((l) => l.employeeId === emp.employeeId);
    expect((febLine?.breakdown?.tax as { dependentsCounted?: number } | undefined)?.dependentsCounted).toBe(2);

    // Payroll for March 2026 (the newborn's birth month) counts all 3 dependents.
    const marRun = await vn.exec<HrRunWritten>(vn.owner, 'hr.payroll.run.open', { month: '2026-03' });
    const marSheet = await vn.query<HrRunSheet>(vn.owner, 'hr.payroll.run.sheet', { runId: marRun.runId });
    const marLine = marSheet.lines.find((l) => l.employeeId === emp.employeeId);
    expect((marLine?.breakdown?.tax as { dependentsCounted?: number } | undefined)?.dependentsCounted).toBe(3);

    // Same-month overlap dedupe: an existing dependent ended on 2026-03-10 still counts for 2026-03
    // in payroll-run.ts, so submitting a matching dependent clamped to 2026-03-15 must NOT insert a duplicate.
    const monthOverlapDep = await vn.exec<{ dependentId: string }>(vn.owner, 'hr.payroll.dependent.add', {
      employeeId: emp.employeeId,
      displayName: 'Vo Be Trung Thang',
      relation: 'child',
      registeredOn: '2026-01-01',
    });
    await vn.exec(vn.owner, 'hr.payroll.dependent.end', {
      dependentId: monthOverlapDep.dependentId,
      endedOn: '2026-03-10',
    });
    const invSameMonth = await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
      employeeId: emp.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['dependents'],
    });
    const subSameMonth = await vnHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: invSameMonth.token,
        displayName: 'Vo Van Sinh Con Giua Nam',
        pdplConsentAccepted: true,
        dependents: [{ fullName: 'Vo Be Trung Thang', relationship: 'child', birthDate: '2026-03-15' }],
      }),
    });
    expect(subSameMonth.status).toBe(200);
    await vn.exec<HrPreboardingInviteApproveResult>(vn.admin, 'hr.preboarding.invite.approve', {
      inviteId: invSameMonth.inviteId,
    });
    const sameMonthRows = await withAdmin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_dependent
          WHERE org_id = $1 AND employee_id = $2 AND display_name = 'Vo Be Trung Thang'`,
        [vn.orgId, emp.employeeId],
      ),
    );
    expect(sameMonthRows.rows).toHaveLength(1);
  });

  it('shreds staging subject keys and clears PII/bank/emergency fields across revoke, reject, and employeeErase', async () => {
    const gl = await setupOrg({ global: true });
    const http = makeHttp(gl);

    const emp = await gl.exec<HrWritten>(gl.owner, 'hr.payroll.employee.add', {
      displayName: 'Sam Shredding Target',
      emergencyContact: 'Initial Emergency 555-0100',
      bankCode: 'INITUS33',
      accountNumber: 'INIT-ACCT-1234',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '4800',
      },
    });

    // 1) Reject staged employee self-onboarding invite: shreds staging key, clears PII, keeps employee key intact
    const invReject = await gl.exec<HrPreboardingInviteCreated>(gl.owner, 'hr.preboarding.invite.create', {
      employeeId: emp.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    const subReject = await http.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: invReject.token,
        displayName: 'Sam Shredding Target',
        pdplConsentAccepted: true,
        emergencyContact: 'Reject Emergency 555-0199',
        bankName: 'Reject Bank',
        bankRoutingCode: 'REJTUS33',
        bankAccount: 'REJ-99887766',
        taxCode: 'REJ-TAX-11',
      }),
    });
    expect(subReject.status).toBe(200);

    await gl.exec(gl.admin, 'hr.preboarding.invite.reject', {
      inviteId: invReject.inviteId,
    });

    const rejectedRow = await withAdmin((c) =>
      c.query<{
        status: string;
        emergency_contact: string | null;
        bank_name: string | null;
        bank_routing_code: string | null;
        bank_account_sealed: string | null;
        staging_subject_ref: string | null;
      }>(
        `SELECT status, emergency_contact, bank_name, bank_routing_code, bank_account_sealed, staging_subject_ref
           FROM ludy_hr.preboarding_invite WHERE org_id = $1 AND id = $2`,
        [gl.orgId, invReject.inviteId],
      ),
    );
    expect(rejectedRow.rows[0]).toEqual({
      status: 'rejected',
      emergency_contact: null,
      bank_name: null,
      bank_routing_code: null,
      bank_account_sealed: null,
      staging_subject_ref: null,
    });
    const stagingKeyRejected = await withAdmin((c) =>
      c.query<{ ref: string }>(
        `SELECT ref FROM ludy_kernel.subject_key WHERE org_id = $1 AND ref = $2`,
        [gl.orgId, `preboarding_invite:${invReject.inviteId}`],
      ),
    );
    expect(stagingKeyRejected.rows).toEqual([]);

    // Employee's own sealed bank account is STILL intact after invite rejection
    const empAfterReject = await gl.query<HrEmployee>(
      gl.admin,
      'hr.payroll.employee.get',
      { employeeId: emp.employeeId },
      asMfa(gl.admin),
    );
    expect(empAfterReject.accountNumber).toBe('INIT-ACCT-1234');

    // 2a) Owner rejecting legacy candidate invite (employee_id IS NULL): shreds candidate subject_key too
    const legacyInvOwner = await gl.exec<HrPreboardingInviteCreated>(gl.owner, 'hr.preboarding.invite.create', {
      displayName: 'Legacy Candidate Owner Reject',
      inviteKind: 'candidate',
    });
    const legacySubOwner = await http.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: legacyInvOwner.token,
        displayName: 'Legacy Candidate Owner Reject',
        pdplConsentAccepted: true,
        emergencyContact: 'Legacy Contact',
        bankName: 'Legacy Bank',
        bankRoutingCode: 'LEGAUS33',
        bankAccount: 'LEG-44556677',
      }),
    });
    expect(legacySubOwner.status).toBe(200);
    // Verify the Stage 17b legacy candidate submission actually created subject_key 'employee:<inviteId>' before reject
    const legacyKeyBefore = await withAdmin((c) =>
      c.query<{ ref: string }>(
        `SELECT ref FROM ludy_kernel.subject_key WHERE org_id = $1 AND ref = $2`,
        [gl.orgId, `employee:${legacyInvOwner.inviteId}`],
      ),
    );
    expect(legacyKeyBefore.rows).toEqual([{ ref: `employee:${legacyInvOwner.inviteId}` }]);
    await gl.exec(gl.owner, 'hr.preboarding.invite.reject', {
      inviteId: legacyInvOwner.inviteId,
    });
    const legacyKey = await withAdmin((c) =>
      c.query<{ ref: string }>(
        `SELECT ref FROM ludy_kernel.subject_key WHERE org_id = $1 AND ref = $2`,
        [gl.orgId, `employee:${legacyInvOwner.inviteId}`],
      ),
    );
    expect(legacyKey.rows).toEqual([]);

    // 2b) Admin rejecting legacy candidate invite succeeds without SUBJECT_KEY_FORBIDDEN and clears PII columns
    const legacyInvAdmin = await gl.exec<HrPreboardingInviteCreated>(gl.owner, 'hr.preboarding.invite.create', {
      displayName: 'Legacy Candidate Admin Reject',
      inviteKind: 'candidate',
    });
    const legacySubAdmin = await http.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: legacyInvAdmin.token,
        displayName: 'Legacy Candidate Admin Reject',
        pdplConsentAccepted: true,
        emergencyContact: 'Legacy Admin Contact',
        bankName: 'Legacy Admin Bank',
        bankRoutingCode: 'LEGBUS33',
        bankAccount: 'LEG-88990011',
      }),
    });
    expect(legacySubAdmin.status).toBe(200);
    await gl.exec(gl.admin, 'hr.preboarding.invite.reject', {
      inviteId: legacyInvAdmin.inviteId,
    });
    const legacyAdminRow = await withAdmin((c) =>
      c.query<{ status: string; emergency_contact: string | null; bank_name: string | null; bank_account_sealed: string | null }>(
        `SELECT status, emergency_contact, bank_name, bank_account_sealed
           FROM ludy_hr.preboarding_invite WHERE org_id = $1 AND id = $2`,
        [gl.orgId, legacyInvAdmin.inviteId],
      ),
    );
    expect(legacyAdminRow.rows[0]).toEqual({
      status: 'rejected',
      emergency_contact: null,
      bank_name: null,
      bank_account_sealed: null,
    });

    // 3) Revoke pending invite clears emergency_contact / bank_name / bank_routing_code
    const invRevoke = await gl.exec<HrPreboardingInviteCreated>(gl.owner, 'hr.preboarding.invite.create', {
      employeeId: emp.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    await gl.exec(gl.admin, 'hr.preboarding.invite.revoke', { inviteId: invRevoke.inviteId });
    const revokedRow = await withAdmin((c) =>
      c.query<{ status: string; emergency_contact: string | null; bank_name: string | null; bank_routing_code: string | null }>(
        `SELECT status, emergency_contact, bank_name, bank_routing_code
           FROM ludy_hr.preboarding_invite WHERE org_id = $1 AND id = $2`,
        [gl.orgId, invRevoke.inviteId],
      ),
    );
    expect(revokedRow.rows[0]).toEqual({
      status: 'revoked',
      emergency_contact: null,
      bank_name: null,
      bank_routing_code: null,
    });

    // 4) employeeErase shreds staged submitted invite, transitions submitted -> revoked, and clears all PII columns
    const invBeforeErase = await gl.exec<HrPreboardingInviteCreated>(gl.owner, 'hr.preboarding.invite.create', {
      employeeId: emp.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    const subBeforeErase = await http.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: invBeforeErase.token,
        displayName: 'Sam Shredding Target',
        pdplConsentAccepted: true,
        emergencyContact: 'Erase Emergency 555-0200',
        bankName: 'Erase Bank',
        bankRoutingCode: 'ERASGB2L',
        bankAccount: 'GB29NWBK60161331926819',
      }),
    });
    expect(subBeforeErase.status).toBe(200);

    await gl.exec(gl.owner, 'hr.payroll.employee.end', {
      employeeId: emp.employeeId,
      endedOn: '2026-06-30',
    });
    await withAdmin((c) =>
      c.query(`UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`, [
        gl.orgId,
        emp.employeeId,
      ]),
    );
    await gl.exec(
      gl.owner,
      'hr.payroll.employee.erase',
      { employeeId: emp.employeeId },
      asMfa(gl.owner),
    );

    const erasedEmpRow = await withAdmin((c) =>
      c.query<{ emergency_contact: string | null; bank_code: string | null }>(
        `SELECT emergency_contact, bank_code
           FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
        [gl.orgId, emp.employeeId],
      ),
    );
    expect(erasedEmpRow.rows[0]).toEqual({
      emergency_contact: null,
      bank_code: null,
    });

    const erasedInvRow = await withAdmin((c) =>
      c.query<{
        status: string;
        emergency_contact: string | null;
        bank_name: string | null;
        bank_routing_code: string | null;
        bank_account_sealed: string | null;
        staging_subject_ref: string | null;
      }>(
        `SELECT status, emergency_contact, bank_name, bank_routing_code, bank_account_sealed, staging_subject_ref
           FROM ludy_hr.preboarding_invite WHERE org_id = $1 AND id = $2`,
        [gl.orgId, invBeforeErase.inviteId],
      ),
    );
    expect(erasedInvRow.rows[0]).toEqual({
      status: 'revoked',
      emergency_contact: null,
      bank_name: null,
      bank_routing_code: null,
      bank_account_sealed: null,
      staging_subject_ref: null,
    });
    const stagingKeyErased = await withAdmin((c) =>
      c.query<{ ref: string }>(
        `SELECT ref FROM ludy_kernel.subject_key WHERE org_id = $1 AND ref = $2`,
        [gl.orgId, `preboarding_invite:${invBeforeErase.inviteId}`],
      ),
    );
    expect(stagingKeyErased.rows).toEqual([]);
  });

  it('runs Global-aware Ly autonomous checks (llmCost: 0) on both VN and Global orgs with AI-off parity and zero VN leakage on Global', async () => {
    // --- VN Org ---
    const vn = await setupOrg({ global: false });
    const vnHttp = makeHttp(vn);

    const vnEmpBlocked = await vn.exec<HrWritten>(vn.owner, 'hr.payroll.employee.add', {
      displayName: 'Tran Van Thieu Ho So',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '16000000',
      },
    });
    const vnSubmittedInv = await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
      employeeId: vnEmpBlocked.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['bankPayout', 'taxCode'],
    });
    const vnSubRes = await vnHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: vnSubmittedInv.token,
        displayName: 'Tran Van Thieu Ho So',
        pdplConsentAccepted: true,
        taxCode: '8234567999',
        bankCode: 'VCB',
        bankAccount: '007100112233',
      }),
    });
    expect(vnSubRes.status).toBe(200);

    // Pending invite unsubmitted > 3 days (backdated created_at)
    const vnStaleInv = await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
      employeeId: vnEmpBlocked.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['nationalId'],
      expiresInHours: 24 * 10,
    });
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_hr.preboarding_invite SET created_at = NOW() - interval '4 days' WHERE org_id = $1 AND id = $2`,
        [vn.orgId, vnStaleInv.inviteId],
      ),
    );

    // RBAC: member and viewer cannot query source
    await expect(
      vn.query(vn.member, 'hr.preboarding.ai_readiness_source', { language: 'vi' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      vn.query(vn.viewer, 'hr.preboarding.ai_readiness_source', { language: 'vi' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const vnPorts: HrPreboardingAiPorts = {
      readSource: (ask) => vn.query<HrPreboardingAiSource>(vn.admin, 'hr.preboarding.ai_readiness_source', ask),
      recordAudit: (auditInput) => vn.exec(vn.admin, 'hr.preboarding.ai_readiness', auditInput),
      isAiStopped: async () => false,
    };

    const vnOff: HrPreboardingAiReadinessResult = await checkHrPreboardingWithLy(
      hrPreboardingAi(null, new DraftBudget()),
      vnPorts,
      rt,
      vn.orgId,
      asUser(vn.admin),
      { language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(zHrPreboardingAiReadinessResult.parse(vnOff)).toEqual(vnOff);
    expect(vnOff.status).toBe('off');
    expect(vnOff.localizationPack).toBe('vn');
    expect(vnOff.humanApprovalRequired).toBe(true);
    expect(vnOff.checks).toHaveLength(3);
    expect(vnOff.checks?.find((c) => c.code === 'onboarding_payroll_blockers')).toMatchObject({
      severity: 'warn',
      count: 1,
      llmCost: 0,
      aliases: ['E1'],
    });
    expect(vnOff.checks?.find((c) => c.code === 'self_onboarding_ready_for_approval')).toMatchObject({
      severity: 'warn',
      count: 1,
      llmCost: 0,
    });
    expect(vnOff.checks?.find((c) => c.code === 'self_onboarding_link_expiring')).toMatchObject({
      severity: 'warn',
      count: 1,
      llmCost: 0,
    });
    expect(vnOff.employees?.[0]?.payrollBlockingMissing).toContain('insuranceNumber');
    // Partial-fill self-onboarding invites only count fields they actually requested as missing:
    // vnSubmittedInv requested ['bankPayout', 'taxCode'] (both submitted); vnStaleInv requested ['nationalId'] only.
    expect(vnOff.counts.missingCccdCount).toBe(1);
    expect(vnOff.counts.missingInsuranceCount).toBe(0);

    // --- Global Org ---
    const gl = await setupOrg({ global: true });
    const glHttp = makeHttp(gl);
    const glEmpBlocked = await gl.exec<HrWritten>(gl.owner, 'hr.payroll.employee.add', {
      displayName: 'Emma Global Incomplete',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '6000',
      },
    });
    const glSubmittedInv = await gl.exec<HrPreboardingInviteCreated>(gl.owner, 'hr.preboarding.invite.create', {
      employeeId: glEmpBlocked.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['bankPayout', 'taxCode'],
    });
    const glSubRes = await glHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: glSubmittedInv.token,
        displayName: 'Emma Global Incomplete',
        pdplConsentAccepted: true,
        taxCode: 'GB-NI-AB123456C',
        bankName: 'Barclays',
        bankRoutingCode: 'BARCGB22',
        bankAccount: 'GB82WEST12345698765432',
      }),
    });
    expect(glSubRes.status).toBe(200);
    await gl.exec<HrPreboardingInviteCreated>(gl.owner, 'hr.preboarding.invite.create', {
      employeeId: glEmpBlocked.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['nationalId'],
      expiresInHours: 12,
    });

    const glPorts: HrPreboardingAiPorts = {
      readSource: (ask) => gl.query<HrPreboardingAiSource>(gl.admin, 'hr.preboarding.ai_readiness_source', ask),
      recordAudit: (auditInput) => gl.exec(gl.admin, 'hr.preboarding.ai_readiness', auditInput),
      isAiStopped: async () => false,
    };

    const glOff = await checkHrPreboardingWithLy(
      hrPreboardingAi(null, new DraftBudget()),
      glPorts,
      rt,
      gl.orgId,
      asUser(gl.admin),
      { language: 'en' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(zHrPreboardingAiReadinessResult.parse(glOff)).toEqual(glOff);
    expect(glOff.localizationPack).toBe('global');
    expect(glOff.humanApprovalRequired).toBe(true);
    expect(glOff.employees?.[0]?.payrollBlockingMissing).not.toContain('insuranceNumber');
    expect(glOff.summary).not.toMatch(/BHXH|CCCD|MST|PDPL|Mẫu 08|Mau 08/i);
    for (const check of glOff.checks ?? []) {
      expect(check.llmCost).toBe(0);
      expect(check.count).toBe(1);
      expect(check.summaryEn).not.toMatch(/BHXH|CCCD|MST|PDPL|Mẫu 08|Mau 08/i);
      expect(check.summaryVi).not.toMatch(/BHXH|CCCD|MST|PDPL|Mẫu 08|Mau 08/i);
    }

    // Metered AI-on Global prompt: zero PII, zero VN terms, preserves checks
    let capturedGlobalPrompt = '';
    const glOn = await checkHrPreboardingWithLy(
      hrPreboardingAi(
        {
          hrPreboardingReadiness: async (promptInput, opts) =>
            runPreboardingReadiness(promptInput, {
              ...opts,
              generate: async ({ prompt }) =>
                metered('hr.preboarding_readiness', async () => {
                  capturedGlobalPrompt = prompt;
                  return {
                    output: {
                      summary: 'E1 is missing government ID, tax ID, and payout details; C1 is ready for HR approval and C2 expires within 48 hours.',
                      highlights: ['E1 needs onboarding fields completed.', 'C1 awaits HR approval.'],
                      nextActions: ['HR reviews C1 and reminds C2.'],
                    },
                    usage: { inputTokens: 65, outputTokens: 28 },
                  };
                }),
            }),
        },
        new DraftBudget(),
      ),
      glPorts,
      rt,
      gl.orgId,
      asUser(gl.admin),
      { language: 'en' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(glOn.status).toBe('used');
    expect(glOn.checks).toEqual(glOff.checks);
    expect(capturedGlobalPrompt).toContain('E1 | completeness=');
    expect(capturedGlobalPrompt).not.toContain('Emma Global Incomplete');
    expect(capturedGlobalPrompt).not.toContain('GB82WEST12345698765432');
    expect(capturedGlobalPrompt).not.toContain('GB-NI-AB123456C');
    expect(capturedGlobalPrompt).not.toMatch(/BHXH|CCCD|MST|PDPL|Mẫu 08/i);
  });

  it('emits content-free Vy onboarding watches and deduplicates with Stage 40 global-payroll-missing-payout-details', async () => {
    // --- VN Org watches ---
    const vn = await setupOrg({ global: false });
    const vnHttp = makeHttp(vn);
    const vnEmp = await vn.exec<HrWritten>(vn.owner, 'hr.payroll.employee.add', {
      displayName: 'Pham Thi Can Bo Sung',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      },
    });
    const vnInv = await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
      employeeId: vnEmp.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['bankPayout'],
    });
    const vnSub = await vnHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: vnInv.token,
        displayName: 'Pham Thi Can Bo Sung',
        pdplConsentAccepted: true,
        bankCode: 'VCB',
        bankAccount: '007100223344',
      }),
    });
    expect(vnSub.status).toBe(200);

    const vnFeedOwner = await vn.query<HrActionFeedResult>(vn.owner, 'hr.action_feed', {});
    expect(zHrActionFeedResult.parse(vnFeedOwner)).toEqual(vnFeedOwner);
    expect(vnFeedOwner.llmCost).toBe(0);
    expect(vnFeedOwner.items.find((i) => i.id === 'hr-onboarding-missing-payroll-fields')).toMatchObject({
      category: 'onboarding_missing_payroll_fields',
      bucket: 'attention',
      count: 1,
      href: '/hr/employees?missing=payroll_blocking',
      severity: 'warn',
    });
    // Parity check: Ly onboarding_payroll_blockers count matches Vy watch count
    const vnLySource = await vn.query<HrPreboardingAiSource>(vn.admin, 'hr.preboarding.ai_readiness_source', {
      language: 'vi',
    });
    expect(vnLySource.counts.onboardingPayrollBlockersCount).toBe(1);
    expect(vnFeedOwner.items.find((i) => i.id === 'hr-self-onboarding-pending-review')).toMatchObject({
      category: 'self_onboarding_pending_review',
      bucket: 'attention',
      count: 1,
      href: '/hr/employees?onboarding=submitted',
      severity: 'warn',
    });
    expect(JSON.stringify(vnFeedOwner)).not.toContain('Pham Thi Can Bo Sung');

    // Member & viewer must NOT see owner/admin onboarding watches
    const vnFeedMember = await vn.query<HrActionFeedResult>(vn.member, 'hr.action_feed', {});
    const vnFeedViewer = await vn.query<HrActionFeedResult>(vn.viewer, 'hr.action_feed', {});
    expect(vnFeedMember.items.some((i) => i.id === 'hr-onboarding-missing-payroll-fields')).toBe(false);
    expect(vnFeedMember.items.some((i) => i.id === 'hr-self-onboarding-pending-review')).toBe(false);
    expect(vnFeedViewer.items).toEqual([]);

    // --- Global Org deduplication with Stage 40 global-payroll-missing-payout-details ---
    const gl = await setupOrg({ global: true });
    const glHttp = makeHttp(gl);

    // Employee A: has Gov ID + Tax ID, missing ONLY bank payout -> covered by Stage 40 global-payroll-missing-payout-details
    await gl.exec<HrWritten>(gl.owner, 'hr.payroll.employee.add', {
      displayName: 'Global Only Missing Bank',
      identityNumber: 'PASSPORT-US-1001',
      taxCode: 'US-TIN-1001',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '5000',
      },
    });
    await gl.exec<HrRunWritten>(gl.owner, 'hr.payroll.run.open', { month: '2026-10' });

    const glFeedDedup = await gl.query<HrActionFeedResult>(gl.owner, 'hr.action_feed', {});
    expect(zHrActionFeedResult.parse(glFeedDedup)).toEqual(glFeedDedup);
    expect(glFeedDedup.items.find((i) => i.id === 'global-payroll-missing-payout-details')).toMatchObject({
      count: 1,
    });
    // Must NOT emit duplicate hr-onboarding-missing-payroll-fields when the ONLY missing blocker is bankPayout already covered by Stage 40!
    expect(glFeedDedup.items.some((i) => i.id === 'hr-onboarding-missing-payroll-fields')).toBe(false);
    expect(JSON.stringify(glFeedDedup)).not.toContain('Global Only Missing Bank');

    // Employee B: missing Tax ID + Gov ID + bank payout, plus has a submitted self-onboarding invite
    const glEmpB = await gl.exec<HrWritten>(gl.owner, 'hr.payroll.employee.add', {
      displayName: 'Global Missing Tax And Id',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '4500',
      },
    });
    const glInvB = await gl.exec<HrPreboardingInviteCreated>(gl.owner, 'hr.preboarding.invite.create', {
      employeeId: glEmpB.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    const glSubB = await glHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: glInvB.token,
        displayName: 'Global Missing Tax And Id',
        pdplConsentAccepted: true,
        taxCode: 'US-TIN-2002',
      }),
    });
    expect(glSubB.status).toBe(200);

    const glFeedBoth = await gl.query<HrActionFeedResult>(gl.owner, 'hr.action_feed', {});
    expect(zHrActionFeedResult.parse(glFeedBoth)).toEqual(glFeedBoth);
    // Stage 40 watch stays intact; Stage 41 watch counts ONLY Employee B (not duplicate Employee A)
    expect(glFeedBoth.items.find((i) => i.id === 'global-payroll-missing-payout-details')).toMatchObject({
      count: 1,
    });
    expect(glFeedBoth.items.find((i) => i.id === 'hr-onboarding-missing-payroll-fields')).toMatchObject({
      count: 1,
      href: '/hr/employees?missing=payroll_blocking',
    });
    expect(glFeedBoth.items.find((i) => i.id === 'hr-self-onboarding-pending-review')).toMatchObject({
      count: 1,
      href: '/hr/employees?onboarding=submitted',
    });
    expect(JSON.stringify(glFeedBoth)).not.toContain('Global Only Missing Bank');
    expect(JSON.stringify(glFeedBoth)).not.toContain('Global Missing Tax And Id');
  });

  it('filters hr.preboarding.invite.list by inviteKind in SQL before LIMIT 200 (#12146)', async () => {
    const vn = await setupOrg({ global: false });
    const vnHttp = makeHttp(vn);

    const emp = await vn.exec<HrWritten>(vn.owner, 'hr.payroll.employee.add', {
      displayName: 'Tran Van Loc SQL',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      },
    });

    // 1) Older submitted employee_self_onboarding invite
    const empSubmittedInv = await vn.exec<HrPreboardingInviteCreated>(
      vn.owner,
      'hr.preboarding.invite.create',
      {
        employeeId: emp.employeeId,
        inviteKind: 'employee_self_onboarding',
        requestedFields: ['taxCode'],
      },
    );
    const empSubRes = await vnHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: empSubmittedInv.token,
        displayName: 'Tran Van Loc SQL',
        pdplConsentAccepted: true,
        taxCode: '8234567001',
      }),
    });
    expect(empSubRes.status).toBe(200);

    // 2) Pending employee_self_onboarding invite for the same employee
    const empPendingInv = await vn.exec<HrPreboardingInviteCreated>(
      vn.owner,
      'hr.preboarding.invite.create',
      {
        employeeId: emp.employeeId,
        inviteKind: 'employee_self_onboarding',
        requestedFields: ['bankPayout'],
      },
    );

    // 3) Backdate the employee self-onboarding invite and insert 205 newer submitted candidate invites
    //    so an unfiltered LIMIT 200 query would crowd out the employee_self_onboarding invite.
    await withAdmin(async (c) => {
      const entityRes = await c.query<{ legal_entity_id: string }>(
        `SELECT legal_entity_id FROM ludy_hr.preboarding_invite WHERE org_id = $1 AND id = $2`,
        [vn.orgId, empSubmittedInv.inviteId],
      );
      const legalEntityId = entityRes.rows[0]!.legal_entity_id;

      await c.query(
        `UPDATE ludy_hr.preboarding_invite
            SET created_at = NOW() - interval '2 days'
          WHERE org_id = $1 AND id = $2`,
        [vn.orgId, empSubmittedInv.inviteId],
      );

      await c.query(
        `INSERT INTO ludy_hr.preboarding_invite (
           org_id, legal_entity_id, invite_kind, token_hash, status,
           expires_at, display_name, submitted_at, created_at, updated_at
         )
         SELECT
           $1::uuid,
           $2::uuid,
           'candidate',
           md5(($1::uuid)::text || ':cand:' || g::text) || md5(':hash:' || g::text || ':' || ($2::uuid)::text),
           'submitted',
           NOW() + interval '7 days',
           'Candidate ' || g::text,
           NOW() - ((206 - g) * interval '1 second'),
           NOW() - ((206 - g) * interval '1 second'),
           NOW()
         FROM generate_series(1, 205) AS g`,
        [vn.orgId, legalEntityId],
      );
    });

    // Unfiltered submitted list hits LIMIT 200 and crowds out the older employee_self_onboarding invite
    const unfiltered = await vn.query<HrPreboardingInviteSummary[]>(
      vn.admin,
      'hr.preboarding.invite.list',
      { status: 'submitted' },
    );
    expect(unfiltered).toHaveLength(200);
    expect(unfiltered.some((row) => row.id === empSubmittedInv.inviteId)).toBe(false);

    // Filtering by inviteKind: 'employee_self_onboarding' applies in SQL before LIMIT 200
    const selfOnlySubmitted = await vn.query<HrPreboardingInviteSummary[]>(
      vn.admin,
      'hr.preboarding.invite.list',
      { status: 'submitted', inviteKind: 'employee_self_onboarding' },
    );
    expect(selfOnlySubmitted.map((row) => row.id)).toEqual([empSubmittedInv.inviteId]);
    expect(selfOnlySubmitted.every((row) => row.inviteKind === 'employee_self_onboarding')).toBe(true);

    // Filtering by inviteKind: 'candidate' excludes employee_self_onboarding invites
    const candidateOnlySubmitted = await vn.query<HrPreboardingInviteSummary[]>(
      vn.admin,
      'hr.preboarding.invite.list',
      { status: 'submitted', inviteKind: 'candidate' },
    );
    expect(candidateOnlySubmitted).toHaveLength(200);
    expect(candidateOnlySubmitted.every((row) => row.inviteKind === 'candidate')).toBe(true);
    expect(candidateOnlySubmitted.some((row) => row.id === empSubmittedInv.inviteId)).toBe(false);

    // Filtering by employeeId + status: 'pending' + inviteKind: 'employee_self_onboarding' returns only pending links for that employee
    const pendingForEmp = await vn.query<HrPreboardingInviteSummary[]>(
      vn.admin,
      'hr.preboarding.invite.list',
      {
        employeeId: emp.employeeId,
        status: 'pending',
        inviteKind: 'employee_self_onboarding',
      },
    );
    expect(pendingForEmp.map((row) => row.id)).toEqual([empPendingInv.inviteId]);
    expect(pendingForEmp[0]?.status).toBe('pending');
    expect(pendingForEmp[0]?.inviteKind).toBe('employee_self_onboarding');
  });
});
