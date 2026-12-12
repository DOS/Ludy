// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 22 (S22-2, #8390): 1-click Offer & Pre-boarding handover into Employee & Contract on real PostgreSQL 17.
// Covers:
// 1. `hr.recruiting.candidate.hire_preview`: accepted/active offer + Art. 25 probation cap suggestion + masked preboarding readiness.
// 2. `hr.recruiting.candidate.hire`: defaults from offer/preboarding, `employee.id === preboarding_invite.id` SubjectVault invariant,
//    marking `preboarding_invite` approved, zero-PII audit facts, and explicit caller overrides.
// 3. Reusing already-approved `preboarding_invite.employee_id` with zero duplicate `payroll_employee` rows + `409 HR_EMPLOYEE_ENDED`.
// 4. RBAC (member/viewer 403), cross-tenant 404, erased candidate 409, and narrow `le_scope` (404 under RLS, 403 defense-in-depth).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrCandidateHirePreviewResult,
  HrCandidateHireResult,
  HrCandidateWritten,
  HrDepartmentWritten,
  HrEmployee,
  HrJobOfferWritten,
  HrOpeningWritten,
  HrPreboardingInviteApproveResult,
  HrPreboardingInviteCreated,
  HrPublicPreboardingSubmitResult,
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
import { candidateHirePreview, hrCommands, hrQueries } from '@ludy/mod-hr';
import type { AuthUser } from '../src/auth.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { loadConfig } from '../src/config.ts';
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

suite('HR Stage 22 S22-2 1-click Offer & Pre-boarding handover (#8390)', () => {
  const dbName = `ludy_test_hrs22_2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let adminPool: pg.Pool;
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

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const person = (roleName: 'owner' | 'admin' | 'member' | 'viewer', displayName: string) =>
      upsertIdentity(createDb(pool), {
        issuer: 'hrs22_2',
        subject: `${roleName}-${tag}`,
        email: `${roleName}-${tag}@hr.test`,
        name: displayName,
      });
    const owner = await person('owner', 'Tran Chu Doanh Nghiep');
    const admin = await person('admin', 'Le Quan Tri HR');
    const member = await person('member', 'Pham Nhan Vien');
    const viewer = await person('viewer', 'Hoang Xem');
    const { orgId, slug } = await createOrg(rt, asUser(owner), `Cong ty S22 Handover ${tag}`);
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgId, admin, member, viewer],
      ),
    );
    const exec = <O>(userId: string, name: string, input: unknown = {}, actor: UserActor = asUser(userId)) =>
      rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}, actor: UserActor = asUser(userId)) =>
      rt.query<O>(name, input, { actor, orgId });
    return { orgId, slug, owner, admin, member, viewer, exec, query };
  }

  function makeHttp(o: Awaited<ReturnType<typeof setupOrg>>) {
    const nowS = Math.floor(Date.now() / 1000);
    const users = new Map<string, AuthUser>(
      [o.owner, o.admin, o.member, o.viewer].map((id) => [
        id,
        { userId: id, email: '', name: null, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: nowS },
      ]),
    );
    const app = createHttpApp({
      exports: new ConcurrencyLimiter({ total: 2, perKey: 2 }),
      config: loadConfig({
        DATABASE_URL: appUrl,
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-hr-stage22-8390',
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
        if (!user) throw new DomainError('UNAUTHENTICATED', 401, 'unauthenticated');
        return user;
      },
      pool,
      aiEnabled: false,
    });

    const postPreboardSubmit = (body: unknown) =>
      app.request('/api/hr/preboarding/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    return { app, postPreboardSubmit };
  }

  beforeAll(async () => {
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`CREATE DATABASE ${dbName}`);
    await rootDb.end();
    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const appConn = new URL(adminUrl);
    appConn.username = 'ludy_app';
    appConn.password = 'test-app-pw';
    appUrl = appConn.toString();
    pool = createPool({ connectionString: appUrl, max: 6 });
    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    rt = new Runtime(createDb(pool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  });

  afterAll(async () => {
    await pool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootDb = new pg.Client({ connectionString: ADMIN });
      await rootDb.connect();
      await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootDb.end();
    }
  });

  it('previews offer + preboarding readiness and performs 1-click handover preserving SubjectVault employee.id === invite.id', async () => {
    const o = await setupOrg();
    const { postPreboardSubmit } = makeHttp(o);

    const dept = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong Ky Thuat',
      payFunction: 'production',
    });
    const opening = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      departmentId: dept.departmentId,
      title: 'Ky su Phan mem',
      contractType: 'fixed_term',
      region: 'I',
    });
    const cand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      displayName: 'Nguyen Van Handover',
      email: 'handover.a@example.com',
      phone: '0900000011',
    });

    const offer = await o.exec<HrJobOfferWritten>(o.admin, 'hr.recruiting.offer.create', {
      candidateId: cand.candidateId,
      jobTitle: 'Ky su Phan mem Senior',
      departmentName: 'Phong Ky Thuat',
      contractType: 'fixed_term',
      offeredBaseWage: '20000000',
      probationWage: '17000000',
      allowancesWage: '1500000',
      probationMonths: 3,
      startOn: '2026-07-01',
    });
    await o.exec(o.owner, 'hr.recruiting.offer.approve', { offerId: offer.offerId });
    await o.exec(o.admin, 'hr.recruiting.offer.mark_status', { offerId: offer.offerId, status: 'sent' });
    await o.exec(o.admin, 'hr.recruiting.offer.mark_status', { offerId: offer.offerId, status: 'accepted' });

    const invite = await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      candidateId: cand.candidateId,
      jobOfferId: offer.offerId,
      expectedStartDate: '2026-07-05',
    });

    const submitRes = await postPreboardSubmit({
      token: invite.token,
      pdplConsentAccepted: true,
      pdplNoticeVersion: '2026-pdpl-v1',
      displayName: 'Nguyen Van Handover',
      email: 'handover.a@example.com',
      phone: '0900000011',
      address: '123 Le Loi, Quan 1, TP HCM',
      birthDate: '1994-05-20',
      nationalId: '079092000001',
      taxCode: '8234567123',
      insuranceNumber: '7909200001',
      bankCode: 'VCB',
      bankAccount: '0011001234567',
      dependents: [{ fullName: 'Nguyen Be Con', relationship: 'child', birthDate: '2021-08-10' }],
    });
    expect(submitRes.status).toBe(200);
    expect(((await submitRes.json()) as HrPublicPreboardingSubmitResult).status).toBe('submitted');

    // Preview exposes offer terms (with <= 60d inclusive probation cap) and masked preboarding flags only.
    const preview = await o.query<HrCandidateHirePreviewResult>(o.admin, 'hr.recruiting.candidate.hire_preview', {
      candidateId: cand.candidateId,
    });
    expect(preview).toEqual({
      candidateId: cand.candidateId,
      legalEntityId: preview.legalEntityId,
      acceptedOffer: {
        offerId: offer.offerId,
        status: 'accepted',
        jobTitle: 'Ky su Phan mem Senior',
        departmentName: 'Phong Ky Thuat',
        contractType: 'fixed_term',
        offeredBaseWage: '20000000',
        probationWage: '17000000',
        allowancesWage: '1500000',
        probationMonths: 3,
        startOn: '2026-07-01',
        suggestedProbationEndOn: '2026-08-29',
      },
      preboarding: {
        inviteId: invite.inviteId,
        status: 'submitted',
        linkedEmployeeId: null,
        expectedStartDate: '2026-07-05',
        pdplConsented: true,
        bankCode: 'VCB',
        hasNationalId: true,
        hasTaxCode: true,
        hasBankAccount: true,
        hasInsuranceNumber: true,
        dependentsCount: 1,
      },
    });
    const previewJson = JSON.stringify(preview);
    expect(previewJson).not.toContain('079092000001');
    expect(previewJson).not.toContain('8234567123');
    expect(previewJson).not.toContain('7909200001');
    expect(previewJson).not.toContain('0011001234567');
    expect(previewJson).not.toContain('ludy:s1:');

    // Preview with enterprise_manager tier allows up to 180d (3 * 30 = 90d -> 2026-09-28).
    const mgrPreview = await o.query<HrCandidateHirePreviewResult>(o.admin, 'hr.recruiting.candidate.hire_preview', {
      candidateId: cand.candidateId,
      probationRoleTier: 'enterprise_manager',
    });
    expect(mgrPreview.acceptedOffer?.suggestedProbationEndOn).toBe('2026-09-28');

    // 1-click hire defaults from accepted offer + syncs preboarding with employee.id === invite.id.
    const hired = await o.exec<HrCandidateHireResult>(o.admin, 'hr.recruiting.candidate.hire', {
      candidateId: cand.candidateId,
      termMonths: 12,
    });
    expect(hired).toMatchObject({
      candidateId: cand.candidateId,
      employeeId: invite.inviteId,
      stage: 'hired',
      syncedFromOfferId: offer.offerId,
      syncedPreboardingInviteId: invite.inviteId,
      reusedExistingEmployee: false,
    });

    // Sealed PII unseals seamlessly without re-encryption under employee.id === invite.id.
    const emp = await o.query<HrEmployee>(
      o.admin,
      'hr.payroll.employee.get',
      { employeeId: hired.employeeId },
      asMfa(o.admin),
    );
    expect(emp).toMatchObject({
      id: invite.inviteId,
      departmentId: dept.departmentId,
      jobTitle: 'Ky su Phan mem Senior',
      displayName: 'Nguyen Van Handover',
      address: '123 Le Loi, Quan 1, TP HCM',
      phone: '0900000011',
      birthDate: '1994-05-20',
      bankCode: 'VCB',
      identityNumber: '079092000001',
      taxCode: '8234567123',
      insuranceNumber: '7909200001',
      accountNumber: '0011001234567',
      employments: [
        expect.objectContaining({
          effectiveFrom: '2026-07-01',
          contractType: 'fixed_term',
          termMonths: 12,
          contractEndOn: '2027-06-30',
          baseWage: '20000000.00',
          probationWage: '17000000.00',
          probationRoleTier: 'college_or_above',
          probationEndOn: '2026-08-29',
        }),
      ],
    });

    // Preboarding invite is marked approved and linked to employeeId; repeat approve is refused with 409.
    const inviteRow = await withAdmin(async (c) =>
      (
        await c.query<{ status: string; employee_id: string | null; reviewed_by: string | null }>(
          'SELECT status, employee_id, reviewed_by FROM ludy_hr.preboarding_invite WHERE org_id = $1 AND id = $2',
          [o.orgId, invite.inviteId],
        )
      ).rows[0],
    );
    expect(inviteRow).toEqual({
      status: 'approved',
      employee_id: invite.inviteId,
      reviewed_by: o.admin,
    });
    await expect(
      o.exec(o.admin, 'hr.preboarding.invite.approve', { inviteId: invite.inviteId }),
    ).rejects.toMatchObject({ code: 'HR_PREBOARDING_STATE_CONFLICT', status: 409 });

    // Audit event records zero-PII handover facts.
    const auditDetail = await withAdmin(async (c) =>
      (
        await c.query<{ detail: Record<string, unknown> }>(
          `SELECT detail FROM ludy_kernel.audit_event
            WHERE org_id = $1 AND command = 'hr.recruiting.candidate.hire' AND target_id = $2
            ORDER BY id DESC LIMIT 1`,
          [o.orgId, cand.candidateId],
        )
      ).rows[0]?.detail,
    );
    expect(auditDetail).toMatchObject({
      syncedOfferId: offer.offerId,
      syncedPreboardingInviteId: invite.inviteId,
      hasSyncedSealedPii: true,
      reusedExistingEmployee: false,
    });
    const auditJson = JSON.stringify(auditDetail);
    expect(auditJson).not.toContain('079092000001');
    expect(auditJson).not.toContain('0011001234567');
  });

  it('reuses already-approved preboarding employee with zero duplicates and rejects ended employee with 409 HR_EMPLOYEE_ENDED', async () => {
    const o = await setupOrg();
    const { postPreboardSubmit } = makeHttp(o);

    const dept = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong Kinh Doanh',
      payFunction: 'sales',
    });
    const cand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      displayName: 'Tran Thi Reuse',
      email: 'reuse.b@example.com',
      phone: '0900000022',
    });
    const offer = await o.exec<HrJobOfferWritten>(o.admin, 'hr.recruiting.offer.create', {
      candidateId: cand.candidateId,
      jobTitle: 'Chuyen vien Kinh doanh',
      departmentName: 'Phong Kinh Doanh',
      contractType: 'indefinite',
      offeredBaseWage: '18000000',
      probationWage: '15500000',
      probationMonths: 2,
      startOn: '2026-07-01',
    });
    await o.exec(o.owner, 'hr.recruiting.offer.approve', { offerId: offer.offerId });

    const invite = await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      candidateId: cand.candidateId,
      jobOfferId: offer.offerId,
    });
    const submitRes = await postPreboardSubmit({
      token: invite.token,
      pdplConsentAccepted: true,
      displayName: 'Tran Thi Reuse',
      nationalId: '079092000002',
      bankCode: 'TCB',
      bankAccount: '1903344556677',
    });
    expect(submitRes.status).toBe(200);

    // HR approves preboarding invite BEFORE clicking Hire.
    const preApproved = await o.exec<HrPreboardingInviteApproveResult>(o.admin, 'hr.preboarding.invite.approve', {
      inviteId: invite.inviteId,
    });
    expect(preApproved.employeeId).toBe(invite.inviteId);

    const preview = await o.query<HrCandidateHirePreviewResult>(o.admin, 'hr.recruiting.candidate.hire_preview', {
      candidateId: cand.candidateId,
    });
    expect(preview.acceptedOffer?.status).toBe('approved');
    expect(preview.acceptedOffer?.suggestedProbationEndOn).toBe('2026-08-29');
    expect(preview.preboarding).toMatchObject({
      inviteId: invite.inviteId,
      status: 'approved',
      linkedEmployeeId: invite.inviteId,
    });

    // Hiring reuses preApproved.employeeId and sets department from matched offer departmentName without creating a second employee.
    const hired = await o.exec<HrCandidateHireResult>(o.admin, 'hr.recruiting.candidate.hire', {
      candidateId: cand.candidateId,
    });
    expect(hired).toMatchObject({
      employeeId: invite.inviteId,
      syncedFromOfferId: offer.offerId,
      syncedPreboardingInviteId: invite.inviteId,
      reusedExistingEmployee: true,
    });

    const empCount = await withAdmin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            'SELECT count(*) AS n FROM ludy_hr.payroll_employee WHERE org_id = $1',
            [o.orgId],
          )
        ).rows[0]?.n ?? 0,
      ),
    );
    expect(empCount).toBe(1);

    const emp = await o.query<HrEmployee>(
      o.admin,
      'hr.payroll.employee.get',
      { employeeId: hired.employeeId },
      asMfa(o.admin),
    );
    expect(emp).toMatchObject({
      id: invite.inviteId,
      departmentId: dept.departmentId,
      jobTitle: 'Chuyen vien Kinh doanh',
      identityNumber: '079092000002',
      accountNumber: '1903344556677',
      employments: [
        expect.objectContaining({
          effectiveFrom: '2026-07-01',
          contractType: 'indefinite',
          baseWage: '18000000.00',
          probationWage: '15500000.00',
          probationEndOn: '2026-08-29',
        }),
      ],
    });

    // Ended linked employee blocks hire with 409 HR_EMPLOYEE_ENDED.
    const candEnded = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      displayName: 'Le Van Ended',
      email: 'ended.c@example.com',
      phone: '0900000033',
      agreedWage: '14000000',
      plannedStartOn: '2026-08-01',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: candEnded.candidateId,
      toStage: 'offer',
      agreedWage: '14000000',
      plannedStartOn: '2026-08-01',
    });
    const invEnded = await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      candidateId: candEnded.candidateId,
    });
    const subEnded = await postPreboardSubmit({
      token: invEnded.token,
      pdplConsentAccepted: true,
      displayName: 'Le Van Ended',
    });
    expect(subEnded.status).toBe(200);
    await o.exec(o.admin, 'hr.preboarding.invite.approve', { inviteId: invEnded.inviteId });
    await o.exec(
      o.owner,
      'hr.payroll.employee.end',
      { employeeId: invEnded.inviteId, endedOn: '2026-07-15' },
      asMfa(o.owner),
    );

    await expect(
      o.exec(o.admin, 'hr.recruiting.candidate.hire', { candidateId: candEnded.candidateId }),
    ).rejects.toMatchObject({ code: 'HR_EMPLOYEE_ENDED', status: 409 });

    // Caller opting out via syncPreboarding: false creates a fresh employee cleanly.
    const optedOut = await o.exec<HrCandidateHireResult>(o.admin, 'hr.recruiting.candidate.hire', {
      candidateId: candEnded.candidateId,
      syncPreboarding: false,
      baseWage: '15000000',
      effectiveFrom: '2026-08-02',
    });
    expect(optedOut.employeeId).not.toBe(invEnded.inviteId);
    expect(optedOut.syncedPreboardingInviteId).toBeNull();
    expect(optedOut.reusedExistingEmployee).toBe(false);
  });

  it('enforces RBAC, cross-tenant 404, erased candidate 409, and cross-LE 404/403 checks on hire_preview and hire', async () => {
    const o = await setupOrg();
    const other = await setupOrg();

    const cand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      displayName: 'Pham Scope Test',
      email: 'scope.d@example.com',
      phone: '0900000044',
    });

    // Member & viewer -> 403 FORBIDDEN.
    for (const denied of [o.member, o.viewer]) {
      await expect(
        o.query(denied, 'hr.recruiting.candidate.hire_preview', { candidateId: cand.candidateId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.exec(denied, 'hr.recruiting.candidate.hire', { candidateId: cand.candidateId, allowDirectHire: true }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    // Cross-tenant -> 404 HR_CANDIDATE_NOT_FOUND.
    await expect(
      other.query(other.owner, 'hr.recruiting.candidate.hire_preview', { candidateId: cand.candidateId }),
    ).rejects.toMatchObject({ code: 'HR_CANDIDATE_NOT_FOUND', status: 404 });

    // Narrow le_scope under ludy_tenant RLS -> 404 (no existence leak), defense-in-depth without RLS -> 403 FORBIDDEN.
    const [branch] = await (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhanh S22', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows;
    const adminDb = createDb(adminPool);
    const makeCtx = (trx: Parameters<typeof candidateHirePreview.handler>[0]['trx']) => ({
      trx,
      orgId: o.orgId,
      actor: asMfa(o.admin),
      role: 'admin' as const,
      query: async () => ({ status: 'not_installed' as const, module: 'hr' }),
      reviserOf: () => null,
      agent: null,
      memberVy: null,
      installed: () => true,
      command: () => null,
      open: async () => ({ erased: true as const }),
      openMany: async () => [],
    });

    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1,
        'org', ${o.orgId}::uuid,
        'actor', 'user',
        'user', ${o.admin}::uuid,
        'role', 'admin',
        'le_scope', jsonb_build_array(${branch!.id}::text),
        'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
      await expect(candidateHirePreview.handler(makeCtx(trx), { candidateId: cand.candidateId })).rejects.toMatchObject({
        code: 'HR_CANDIDATE_NOT_FOUND',
        status: 404,
      });
    });

    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1,
        'org', ${o.orgId}::uuid,
        'actor', 'user',
        'user', ${o.admin}::uuid,
        'role', 'admin',
        'le_scope', jsonb_build_array(${branch!.id}::text),
        'flags', '[]'::jsonb
      ))`.execute(trx);
      await expect(candidateHirePreview.handler(makeCtx(trx), { candidateId: cand.candidateId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
    });

    // Erased candidate -> 409 HR_CANDIDATE_ERASED.
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cand.candidateId,
      toStage: 'rejected',
    });
    await o.exec(o.owner, 'hr.recruiting.candidate.erase', { candidateId: cand.candidateId }, asMfa(o.owner));
    await expect(
      o.query(o.admin, 'hr.recruiting.candidate.hire_preview', { candidateId: cand.candidateId }),
    ).rejects.toMatchObject({ code: 'HR_CANDIDATE_ERASED', status: 409 });
  });
});
