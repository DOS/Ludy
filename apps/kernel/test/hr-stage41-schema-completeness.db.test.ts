// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 41 S41-1 (#11944): Schema, Completeness Engine & Protected Global/VN Self-Onboarding Edge.
// Verifies:
// - Additive preboarding_invite columns + least-privilege ludy_app-only EXECUTE grants (zero new definers).
// - public_preboarding_view returns localizationPack, baseCurrency, inviteKind, requestedFields, non-PII existingFieldFlags, jobTitle fallback.
// - public_preboarding_submit with employee_id IS NOT NULL seals under staging subject_key ('preboarding_invite:' || id)
//   even when employee already has a subject_key, without mutating payroll_employee; approve re-seals into employee:<id> via ctx.resealSubject.
// - Protected hr-preboarding-http.ts enforces VN strict bank/MST/PDPL vs Global SWIFT/routing/alphanumeric TIN/global-privacy.
// - hr.payroll.employee.list computes VN vs Global completeness (zero BHXH/Mau 08 on Global), latestSelfOnboardingStatus,
//   missing/onboarding filters, zero bankCode leakage, and hr.preboarding.invite.list employeeId filtering.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrCandidateHireResult,
  HrCandidateWritten,
  HrEmployee,
  HrEmployeeSummary,
  HrOpeningWritten,
  HrPreboardingInviteApproveResult,
  HrPreboardingInviteCreated,
  HrPreboardingInviteDetail,
  HrPreboardingInviteSummary,
  HrPublicPreboardingSubmitResult,
  HrPublicPreboardingView,
  HrWritten,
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
import { hrCommands, hrQueries } from '@ludy/mod-hr';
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

suite('HR Stage 41 S41-1 schema, completeness engine, and Global/VN preboarding edge (#11944)', () => {
  const dbName = `ludy_test_hr41s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const person = (roleName: 'owner' | 'admin', displayName: string) =>
      upsertIdentity(createDb(pool), {
        issuer: 'hr41s1',
        subject: `${roleName}-${tag}`,
        email: `${roleName}-${tag}@hr.test`,
        name: displayName,
      });
    const owner = await person('owner', 'Org Owner');
    const admin = await person('admin', 'Org Admin');
    const { orgId } = await createOrg(rt, asUser(owner), `Org Stage41 ${tag}`);
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`,
        [orgId, admin],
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
    return { orgId, owner, admin, exec, query };
  }

  function makeHttp(o: Awaited<ReturnType<typeof setupOrg>>) {
    const nowS = Math.floor(Date.now() / 1000);
    const users = new Map<string, AuthUser>(
      [o.owner, o.admin].map((id) => [
        id,
        { userId: id, email: '', name: null, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: nowS },
      ]),
    );
    const app = createHttpApp({
      exports: new ConcurrencyLimiter({ total: 2, perKey: 2 }),
      config: loadConfig({
        DATABASE_URL: appUrl,
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-hr-stage41-11944',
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

    const postView = (body: unknown) =>
      app.request('/api/hr/preboarding/view', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const postSubmit = (body: unknown) =>
      app.request('/api/hr/preboarding/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    return { postView, postSubmit };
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
    if (ADMIN) {
      const rootDb = new pg.Client({ connectionString: ADMIN });
      await rootDb.connect();
      await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootDb.end();
    }
  });

  it('preserves ludy_app-only EXECUTE grants on the 3 existing public_preboarding_* RPCs', async () => {
    const { rows } = await withAdmin((c) =>
      c.query<{ fn: string; app: boolean; tenant: boolean; worker: boolean; pub: boolean }>(
        `SELECT f AS fn,
                pg_catalog.has_function_privilege('ludy_app', f, 'EXECUTE') AS app,
                pg_catalog.has_function_privilege('ludy_tenant', f, 'EXECUTE') AS tenant,
                pg_catalog.has_function_privilege('ludy_worker', f, 'EXECUTE') AS worker,
                pg_catalog.has_function_privilege('public', f, 'EXECUTE') AS pub
           FROM pg_catalog.unnest(ARRAY[
             'ludy_hr.public_preboarding_resolve_org(text)',
             'ludy_hr.public_preboarding_view(text)',
             'ludy_hr.public_preboarding_submit(text, jsonb)'
           ]) AS f`,
      ),
    );
    expect(rows).toEqual([
      { fn: 'ludy_hr.public_preboarding_resolve_org(text)', app: true, tenant: false, worker: false, pub: false },
      { fn: 'ludy_hr.public_preboarding_view(text)', app: true, tenant: false, worker: false, pub: false },
      { fn: 'ludy_hr.public_preboarding_submit(text, jsonb)', app: true, tenant: false, worker: false, pub: false },
    ]);
  });

  it('stages partial-fill employee self-onboarding under preboarding_invite:<id>, enforces VN edge rules, and re-seals on approve', async () => {
    const o = await setupOrg();
    const { postView, postSubmit } = makeHttp(o);

    // Quick-add VN employee with basic profile only (no sealed fields yet).
    const added = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Le Thi SelfOnboard',
      jobTitle: 'Product Designer',
      phone: '0900000222',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '22000000',
      },
    });

    // VN org still rejects non-10/12-digit taxCode on employee.edit.
    await expect(
      o.exec(o.owner, 'hr.payroll.employee.edit', {
        employeeId: added.employeeId,
        taxCode: 'US-TIN-1234',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    // HR seals nationalId onto the employee BEFORE creating the self-onboarding magic link,
    // ensuring `employee:<id>` ALREADY has a subject_key row and proving invite.create no longer
    // throws HR_PREBOARDING_SUBJECT_KEY_CONFLICT for partial-fill employees.
    await o.exec(o.admin, 'hr.payroll.employee.edit', {
      employeeId: added.employeeId,
      identityNumber: '079095000777',
    });

    // employee_self_onboarding without employeeId is rejected with 422 VALIDATION.
    await expect(
      o.exec(o.admin, 'hr.preboarding.invite.create', {
        inviteKind: 'employee_self_onboarding',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    const invite = await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      employeeId: added.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['taxCode', 'insuranceNumber', 'bankPayout', 'emergencyContact'],
    });

    // Public view returns localizationPack, baseCurrency, inviteKind, requestedFields, jobTitle fallback,
    // and strictly boolean existingFieldFlags (zero plaintext PII).
    const viewRes = await postView({ token: invite.token });
    expect(viewRes.status).toBe(200);
    const viewBody = (await viewRes.json()) as HrPublicPreboardingView;
    expect(viewBody.localizationPack).toBe('vn');
    expect(viewBody.baseCurrency).toBe('VND');
    expect(viewBody.inviteKind).toBe('employee_self_onboarding');
    expect(viewBody.requestedFields).toEqual(['taxCode', 'insuranceNumber', 'bankPayout', 'emergencyContact']);
    expect(viewBody.jobTitle).toBe('Product Designer');
    expect(viewBody.existingFieldFlags).toEqual({
      hasBirthDate: false,
      hasPhone: true,
      hasAddress: false,
      hasEmergencyContact: false,
      hasNationalId: true,
      hasTaxCode: false,
      hasInsuranceNumber: false,
      hasBankPayout: false,
    });
    expect(JSON.stringify(viewBody)).not.toContain('079095000777');
    expect(JSON.stringify(viewBody)).not.toContain('0900000222');

    // VN edge rejects mismatched global privacy notice, unknown bank code, and alphanumeric tax code.
    expect(
      (
        await postSubmit({
          token: invite.token,
          pdplConsentAccepted: true,
          pdplNoticeVersion: '2026-global-privacy-v1',
          displayName: 'Le Thi SelfOnboard',
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await postSubmit({
          token: invite.token,
          pdplConsentAccepted: true,
          pdplNoticeVersion: '2026-pdpl-v1',
          displayName: 'Le Thi SelfOnboard',
          bankCode: 'CHASUS33',
          bankAccount: '001122334455',
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await postSubmit({
          token: invite.token,
          pdplConsentAccepted: true,
          pdplNoticeVersion: '2026-pdpl-v1',
          displayName: 'Le Thi SelfOnboard',
          taxCode: 'US-TIN-9999',
        })
      ).status,
    ).toBe(422);

    // Public submit rejects unrequested optional/sensitive fields fail-closed BEFORE sealing or saving (#12236),
    // leaving the invite pending and creating zero staging subject_key rows.
    const unrequestedSubmit = await postSubmit({
      token: invite.token,
      pdplConsentAccepted: true,
      pdplNoticeVersion: '2026-pdpl-v1',
      displayName: 'Le Thi SelfOnboard',
      birthDate: '1996-05-20',
      address: 'District 3, Ho Chi Minh City',
      emergencyContact: 'Le Van Anh - 0900000111',
      nationalId: '079095999999',
      taxCode: '8123456789',
      insuranceNumber: '7909600123',
      bankCode: 'VCB',
      bankAccount: '0071001234567',
    });
    expect(unrequestedSubmit.status).toBe(422);
    expect(await unrequestedSubmit.json()).toMatchObject({ code: 'VALIDATION' });
    const afterRejectedSubmit = await withAdmin(async (c) => {
      const inv = await c.query<{
        status: string;
        birth_date: Date | null;
        address: string | null;
        national_id_sealed: string | null;
        tax_code_sealed: string | null;
        staging_subject_ref: string | null;
      }>(
        `SELECT status, birth_date, address, national_id_sealed, tax_code_sealed, staging_subject_ref
           FROM ludy_hr.preboarding_invite
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, invite.inviteId],
      );
      const sk = await c.query<{ ref: string }>(
        `SELECT ref FROM ludy_kernel.subject_key WHERE org_id = $1 AND ref = $2`,
        [o.orgId, `preboarding_invite:${invite.inviteId}`],
      );
      return { inv: inv.rows[0], stagingKeys: sk.rows };
    });
    expect(afterRejectedSubmit.inv).toEqual({
      status: 'pending',
      birth_date: null,
      address: null,
      national_id_sealed: null,
      tax_code_sealed: null,
      staging_subject_ref: null,
    });
    expect(afterRejectedSubmit.stagingKeys).toEqual([]);

    // Valid VN submission with only requestedFields succeeds with ZERO HR_PREBOARDING_SUBJECT_KEY_CONFLICT
    // despite existing employee subject_key (empty dependents array is treated cleanly as omitted).
    const submitRes = await postSubmit({
      token: invite.token,
      pdplConsentAccepted: true,
      pdplNoticeVersion: '2026-pdpl-v1',
      displayName: 'Le Thi SelfOnboard',
      emergencyContact: 'Le Van Anh - 0900000111',
      taxCode: '8123456789',
      insuranceNumber: '7909600123',
      bankCode: 'VCB',
      bankAccount: '0071001234567',
      dependents: [],
    });
    expect(submitRes.status).toBe(200);
    const submitBody = (await submitRes.json()) as HrPublicPreboardingSubmitResult;
    expect(submitBody.status).toBe('submitted');

    // Verify DB staged under preboarding_invite:<invite.id> and did NOT mutate payroll_employee yet.
    const dbCheck = await withAdmin(async (c) => {
      const inv = await c.query<{
        staging_subject_ref: string | null;
        tax_code_sealed: string | null;
        emergency_contact: string | null;
      }>(
        `SELECT staging_subject_ref, tax_code_sealed, emergency_contact
           FROM ludy_hr.preboarding_invite
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, invite.inviteId],
      );
      const emp = await c.query<{
        tax_code_sealed: string | null;
        bank_account_sealed: string | null;
        emergency_contact: string | null;
      }>(
        `SELECT tax_code_sealed, bank_account_sealed, emergency_contact
           FROM ludy_hr.payroll_employee
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, added.employeeId],
      );
      return { inv: inv.rows[0], emp: emp.rows[0] };
    });
    expect(dbCheck.inv?.staging_subject_ref).toBe(`preboarding_invite:${invite.inviteId}`);
    expect(dbCheck.inv?.tax_code_sealed).toMatch(/^ludy:s1:/);
    expect(dbCheck.inv?.emergency_contact).toBe('Le Van Anh - 0900000111');
    expect(dbCheck.emp?.tax_code_sealed).toBeNull();
    expect(dbCheck.emp?.bank_account_sealed).toBeNull();
    expect(dbCheck.emp?.emergency_contact).toBeNull();

    // hr.preboarding.invite.list supports employeeId filter and never leaks raw emergencyContact or sealed values.
    const listedInvites = await o.query<HrPreboardingInviteSummary[]>(o.admin, 'hr.preboarding.invite.list', {
      employeeId: added.employeeId,
    });
    expect(listedInvites).toHaveLength(1);
    expect(listedInvites[0]).toMatchObject({
      id: invite.inviteId,
      employeeId: added.employeeId,
      inviteKind: 'employee_self_onboarding',
      jobTitle: 'Product Designer',
      hasEmergencyContact: true,
      hasTaxCode: true,
      hasInsuranceNumber: true,
      hasBankAccount: true,
    });
    expect(JSON.stringify(listedInvites[0])).not.toContain('Le Van Anh');
    expect(JSON.stringify(listedInvites[0])).not.toContain('0071001234567');

    // hr.preboarding.invite.get (with MFA) opens staged values from staging_subject_ref.
    const detail = await o.query<HrPreboardingInviteDetail>(
      o.admin,
      'hr.preboarding.invite.get',
      { inviteId: invite.inviteId },
      asMfa(o.admin),
    );
    expect(detail.emergencyContact).toBe('Le Van Anh - 0900000111');
    expect(detail.taxCode).toBe('8123456789');
    expect(detail.insuranceNumber).toBe('7909600123');
    expect(detail.bankAccount).toBe('0071001234567');

    // Admin approves -> ctx.resealSubject re-seals staging PII under employee:<id> and shreds the staging key.
    const approved = await o.exec<HrPreboardingInviteApproveResult>(o.admin, 'hr.preboarding.invite.approve', {
      inviteId: invite.inviteId,
    });
    expect(approved).toEqual({
      inviteId: invite.inviteId,
      employeeId: added.employeeId,
      status: 'approved',
      createdEmployee: false,
    });

    // Zero orphan staging subject_key and cleared staging fields on preboarding_invite after approve!
    const afterApproveDb = await withAdmin(async (c) => {
      const sk = await c.query<{ ref: string }>(
        `SELECT ref FROM ludy_kernel.subject_key WHERE org_id = $1 AND ref = $2`,
        [o.orgId, `preboarding_invite:${invite.inviteId}`],
      );
      const inv = await c.query<{ staging_subject_ref: string | null; tax_code_sealed: string | null }>(
        `SELECT staging_subject_ref, tax_code_sealed FROM ludy_hr.preboarding_invite WHERE org_id = $1 AND id = $2`,
        [o.orgId, invite.inviteId],
      );
      return { stagingKeys: sk.rows, inv: inv.rows[0] };
    });
    expect(afterApproveDb.stagingKeys).toEqual([]);
    expect(afterApproveDb.inv?.staging_subject_ref).toBeNull();
    expect(afterApproveDb.inv?.tax_code_sealed).toBeNull();

    // Employee record keeps original identityNumber (outside requestedFields) and opens newly re-sealed fields!
    const empAfter = await o.query<HrEmployee>(
      o.admin,
      'hr.payroll.employee.get',
      { employeeId: added.employeeId },
      asMfa(o.admin),
    );
    expect(empAfter.identityNumber).toBe('079095000777');
    expect(empAfter.address).toBeNull();
    expect(empAfter.taxCode).toBe('8123456789');
    expect(empAfter.insuranceNumber).toBe('7909600123');
    expect(empAfter.accountNumber).toBe('0071001234567');
    expect(empAfter.emergencyContact).toBe('Le Van Anh - 0900000111');

    // Second invite rejected by admin -> shreds staging key cleanly and leaves zero orphan keys.
    const rejectInvite = await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      employeeId: added.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    expect(
      (
        await postSubmit({
          token: rejectInvite.token,
          pdplConsentAccepted: true,
          pdplNoticeVersion: '2026-pdpl-v1',
          displayName: 'Le Thi SelfOnboard',
          taxCode: '8999888777',
        })
      ).status,
    ).toBe(200);
    await o.exec(o.admin, 'hr.preboarding.invite.reject', { inviteId: rejectInvite.inviteId });
    const afterRejectKeys = await withAdmin((c) =>
      c.query<{ ref: string }>(
        `SELECT ref FROM ludy_kernel.subject_key WHERE org_id = $1 AND ref = $2`,
        [o.orgId, `preboarding_invite:${rejectInvite.inviteId}`],
      ),
    );
    expect(afterRejectKeys.rows).toEqual([]);
  });

  it('supports Global Mode preboarding edge validation and VN vs Global completeness & filters in employee.list without leaking bankCode', async () => {
    const g = await setupOrg({ global: true });
    const { postView, postSubmit } = makeHttp(g);

    // Employee 1: Global employee with full payroll + profile fields (alphanumeric Tax ID + SWIFT bank code) + Gov ID doc.
    const empComplete = await g.exec<HrWritten>(g.owner, 'hr.payroll.employee.add', {
      displayName: 'Alice Global Complete',
      jobTitle: 'Staff Engineer',
      birthDate: '1992-08-10',
      phone: '+14155550199',
      address: '100 Market St, San Francisco, CA',
      emergencyContact: 'Bob Global +14155550188',
      identityNumber: 'P99887766',
      taxCode: 'US-TIN-99-1234567',
      bankCode: 'CHASUS33',
      accountNumber: 'US123456789012',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '8500',
      },
    });
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_hr.employee_document
           (org_id, legal_entity_id, employee_id, document_kind, title, status, uploaded_by)
         SELECT org_id, legal_entity_id, id, 'cccd_id', 'Passport scan', 'valid', created_by
           FROM ludy_hr.payroll_employee
          WHERE org_id = $1 AND id = $2`,
        [g.orgId, empComplete.employeeId],
      ),
    );

    // Employee 2: Global quick-add employee missing payroll + docs, receives Global self-onboarding link and submits.
    const empPending = await g.exec<HrWritten>(g.owner, 'hr.payroll.employee.add', {
      displayName: 'Ben Global Onboarding',
      jobTitle: 'Operations Lead',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '6000',
      },
    });
    const globalInvite = await g.exec<HrPreboardingInviteCreated>(g.owner, 'hr.preboarding.invite.create', {
      employeeId: empPending.employeeId,
      inviteKind: 'employee_self_onboarding',
    });

    const viewRes = await postView({ token: globalInvite.token });
    expect(viewRes.status).toBe(200);
    const viewBody = (await viewRes.json()) as HrPublicPreboardingView;
    expect(viewBody.localizationPack).toBe('global');
    expect(viewBody.baseCurrency).toBe('USD');

    // Global org rejects unknown privacy notice version.
    expect(
      (
        await postSubmit({
          token: globalInvite.token,
          pdplConsentAccepted: true,
          pdplNoticeVersion: '2026-unknown-v99',
          displayName: 'Ben Global Onboarding',
        })
      ).status,
    ).toBe(422);

    // Global org accepts SWIFT/BIC routing + bankName + IBAN/account + alphanumeric Tax ID + global privacy notice.
    const submitRes = await postSubmit({
      token: globalInvite.token,
      pdplConsentAccepted: true,
      pdplNoticeVersion: '2026-global-privacy-v1',
      displayName: 'Ben Global Onboarding',
      emergencyContact: 'Sarah Global +447700900077',
      taxCode: 'GB-UTR-88442211',
      bankName: 'Bank of America',
      bankRoutingCode: 'BOFAUS3N',
      bankAccount: 'GB29NWBK60161331926819',
    });
    expect(submitRes.status).toBe(200);

    // Employee 3: Global quick-add employee with an EXPIRED pending invite (must NOT match onboarding='pending').
    const empExpired = await g.exec<HrWritten>(g.owner, 'hr.payroll.employee.add', {
      displayName: 'Cara Expired Link',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '5500',
      },
    });
    const expiredInvite = await g.exec<HrPreboardingInviteCreated>(g.owner, 'hr.preboarding.invite.create', {
      employeeId: empExpired.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_hr.preboarding_invite SET expires_at = NOW() - interval '1 hour' WHERE org_id = $1 AND id = $2`,
        [g.orgId, expiredInvite.inviteId],
      ),
    );

    const allGlobal = await g.query<HrEmployeeSummary[]>(g.owner, 'hr.payroll.employee.list', {});
    expect(allGlobal).toHaveLength(3);
    // Must NEVER leak bankCode in hr.payroll.employee.list!
    for (const row of allGlobal) {
      expect(row).not.toHaveProperty('bankCode');
      expect(JSON.stringify(row)).not.toContain('CHASUS33');
    }

    const alice = allGlobal.find((r) => r.id === empComplete.employeeId)!;
    expect(alice.completenessDone).toBe(8);
    expect(alice.completenessTotal).toBe(8);
    expect(alice.payrollBlockingMissing).toEqual([]);
    expect(alice.profileDocsMissing).toEqual([]);

    const ben = allGlobal.find((r) => r.id === empPending.employeeId)!;
    expect(ben.completenessTotal).toBe(8);
    expect(ben.payrollBlockingMissing).toEqual(['bankPayout', 'taxCode', 'nationalId']);
    expect(ben.payrollBlockingMissing).not.toContain('insuranceNumber');
    expect(ben.profileDocsMissing).not.toContain('tax_commitment_08');
    expect(ben.latestSelfOnboardingStatus).toBe('submitted');
    expect(ben.latestSelfOnboardingInviteId).toBe(globalInvite.inviteId);

    const cara = allGlobal.find((r) => r.id === empExpired.employeeId)!;
    expect(cara.latestSelfOnboardingStatus).toBeNull();
    expect(cara.latestSelfOnboardingInviteId).toBeNull();

    // Verify completeness & onboarding filters on hr.payroll.employee.list.
    const onlyComplete = await g.query<HrEmployeeSummary[]>(g.owner, 'hr.payroll.employee.list', {
      missing: 'complete',
    });
    expect(onlyComplete.map((r) => r.id)).toEqual([empComplete.employeeId]);

    const onlySubmitted = await g.query<HrEmployeeSummary[]>(g.owner, 'hr.payroll.employee.list', {
      onboarding: 'submitted',
    });
    expect(onlySubmitted.map((r) => r.id)).toEqual([empPending.employeeId]);

    const onlyPending = await g.query<HrEmployeeSummary[]>(g.owner, 'hr.payroll.employee.list', {
      onboarding: 'pending',
    });
    expect(onlyPending).toEqual([]);

    const missingBlocking = await g.query<HrEmployeeSummary[]>(g.owner, 'hr.payroll.employee.list', {
      missing: 'payroll_blocking',
    });
    expect(missingBlocking.map((r) => r.id).sort()).toEqual(
      [empPending.employeeId, empExpired.employeeId].sort(),
    );

    // Approving Global submission with bankRoutingCode + bankAccount (no bankCode) persists normalized bank_code
    // and clears bankPayout & taxCode blockers while shredding the staging key.
    await g.exec<HrPreboardingInviteApproveResult>(g.admin, 'hr.preboarding.invite.approve', {
      inviteId: globalInvite.inviteId,
    });
    const benEmp = await g.query<HrEmployee>(
      g.admin,
      'hr.payroll.employee.get',
      { employeeId: empPending.employeeId },
      asMfa(g.admin),
    );
    expect(benEmp.bankCode).toBe('BOFAUS3N');
    expect(benEmp.accountNumber).toBe('GB29NWBK60161331926819');
    expect(benEmp.taxCode).toBe('GB-UTR-88442211');
    expect(benEmp.emergencyContact).toBe('Sarah Global +447700900077');

    const benListAfter = await g.query<HrEmployeeSummary[]>(g.owner, 'hr.payroll.employee.list', {});
    const benAfter = benListAfter.find((r) => r.id === empPending.employeeId)!;
    expect(benAfter.payrollBlockingMissing).toEqual(['nationalId']);
    expect(benAfter.latestSelfOnboardingStatus).toBe('approved');
  });

  it('enforces requestedFields at public submit (fail-closed before sealing) and as defense-in-depth in approve and candidate.hire', async () => {
    const o = await setupOrg();
    const { postSubmit } = makeHttp(o);

    // 0) Non-sensitive-only requestedFields rejects unsolicited sensitive PII and creates zero subject_key rows.
    const contactOnlyInvite = await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      inviteKind: 'candidate',
      requestedFields: ['emergencyContact'],
    });
    const unsolicitedBankRes = await postSubmit({
      token: contactOnlyInvite.token,
      pdplConsentAccepted: true,
      pdplNoticeVersion: '2026-pdpl-v1',
      displayName: 'Nguyen Van Contact Only',
      emergencyContact: 'Nguyen Emergency - 0900000999',
      bankCode: 'VCB',
      bankAccount: '0071009998887',
    });
    expect(unsolicitedBankRes.status).toBe(422);
    expect(await unsolicitedBankRes.json()).toMatchObject({ code: 'VALIDATION' });

    const unsolicitedDepsRes = await postSubmit({
      token: contactOnlyInvite.token,
      pdplConsentAccepted: true,
      pdplNoticeVersion: '2026-pdpl-v1',
      displayName: 'Nguyen Van Contact Only',
      emergencyContact: 'Nguyen Emergency - 0900000999',
      dependents: [{ fullName: 'Unsolicited Child', relationship: 'child', birthDate: '2022-01-01' }],
    });
    expect(unsolicitedDepsRes.status).toBe(422);
    expect(await unsolicitedDepsRes.json()).toMatchObject({ code: 'VALIDATION' });

    expect(
      (
        await postSubmit({
          token: contactOnlyInvite.token,
          pdplConsentAccepted: true,
          pdplNoticeVersion: '2026-pdpl-v1',
          displayName: 'Nguyen Van Contact Only',
          emergencyContact: 'Nguyen Emergency - 0900000999',
        })
      ).status,
    ).toBe(200);

    const contactOnlyCheck = await withAdmin(async (c) => {
      const sk = await c.query<{ ref: string }>(
        `SELECT ref FROM ludy_kernel.subject_key WHERE org_id = $1 AND ref = ANY($2::text[])`,
        [o.orgId, [`employee:${contactOnlyInvite.inviteId}`, `preboarding_invite:${contactOnlyInvite.inviteId}`]],
      );
      const inv = await c.query<{
        national_id_sealed: string | null;
        tax_code_sealed: string | null;
        bank_account_sealed: string | null;
        dependents_json: unknown;
      }>(
        `SELECT national_id_sealed, tax_code_sealed, bank_account_sealed, dependents_json
           FROM ludy_hr.preboarding_invite
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, contactOnlyInvite.inviteId],
      );
      return { keys: sk.rows, inv: inv.rows[0] };
    });
    expect(contactOnlyCheck.keys).toEqual([]);
    expect(contactOnlyCheck.inv).toEqual({
      national_id_sealed: null,
      tax_code_sealed: null,
      bank_account_sealed: null,
      dependents_json: null,
    });

    // 1) Legacy/candidate invite (employeeId omitted, staging_subject_ref null) via hr.preboarding.invite.approve.
    const candRestrictedInvite = await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      inviteKind: 'candidate',
      requestedFields: ['taxCode', 'emergencyContact'],
    });
    // Public submit rejects unrequested CCCD/bank/insurance/profile fields before sealing or persisting.
    expect(
      (
        await postSubmit({
          token: candRestrictedInvite.token,
          pdplConsentAccepted: true,
          pdplNoticeVersion: '2026-pdpl-v1',
          displayName: 'Tran Van Candidate Filter',
          birthDate: '1995-03-14',
          phone: '0900000333',
          address: 'District 1, Ho Chi Minh City',
          emergencyContact: 'Tran Emergency - 0900000777',
          nationalId: '079095000888',
          taxCode: '8111222333',
          insuranceNumber: '7909500888',
          bankCode: 'VCB',
          bankAccount: '0071009998887',
        })
      ).status,
    ).toBe(422);

    // Defense-in-depth check: submit an unrestricted invite so all sealed PII columns (national_id_sealed,
    // insurance_number_sealed, bank_account_sealed) are genuinely populated in SubjectVault, then narrow
    // requested_fields to simulate a legacy pre-fix submitted row before hr.preboarding.invite.approve.
    const candInvite = await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      inviteKind: 'candidate',
    });
    expect(
      (
        await postSubmit({
          token: candInvite.token,
          pdplConsentAccepted: true,
          pdplNoticeVersion: '2026-pdpl-v1',
          displayName: 'Tran Van Candidate Filter',
          birthDate: '1995-03-14',
          phone: '0900000333',
          address: 'District 1, Ho Chi Minh City',
          emergencyContact: 'Tran Emergency - 0900000777',
          nationalId: '079095000888',
          taxCode: '8111222333',
          insuranceNumber: '7909500888',
          bankCode: 'VCB',
          bankAccount: '0071009998887',
        })
      ).status,
    ).toBe(200);

    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_hr.preboarding_invite
            SET requested_fields = '["taxCode","emergencyContact"]'::jsonb
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, candInvite.inviteId],
      ),
    );

    const approved = await o.exec<HrPreboardingInviteApproveResult>(o.admin, 'hr.preboarding.invite.approve', {
      inviteId: candInvite.inviteId,
    });
    expect(approved).toEqual({
      inviteId: candInvite.inviteId,
      employeeId: candInvite.inviteId,
      status: 'approved',
      createdEmployee: true,
    });

    const createdFromApprove = await o.query<HrEmployee>(
      o.admin,
      'hr.payroll.employee.get',
      { employeeId: approved.employeeId },
      asMfa(o.admin),
    );
    expect(createdFromApprove.taxCode).toBe('8111222333');
    expect(createdFromApprove.emergencyContact).toBe('Tran Emergency - 0900000777');
    expect(createdFromApprove.identityNumber).toBeNull();
    expect(createdFromApprove.insuranceNumber).toBeNull();
    expect(createdFromApprove.bankCode).toBeNull();
    expect(createdFromApprove.accountNumber).toBeNull();
    expect(createdFromApprove.address).toBeNull();
    expect(createdFromApprove.phone).toBeNull();
    expect(createdFromApprove.birthDate).toBeNull();

    // 2) Candidate invite synced during hr.recruiting.candidate.hire creating a new employee.
    const opening = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      title: 'Backend Engineer',
      contractType: 'indefinite',
      region: 'I',
    });
    const cand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      displayName: 'Pham Thi Handover Filter',
      email: 'handover.filter@hr.test',
      phone: '0900000444',
    });
    const hireRestrictedInvite = await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      candidateId: cand.candidateId,
      inviteKind: 'candidate',
      requestedFields: ['taxCode', 'emergencyContact'],
    });
    expect(
      (
        await postSubmit({
          token: hireRestrictedInvite.token,
          pdplConsentAccepted: true,
          pdplNoticeVersion: '2026-pdpl-v1',
          displayName: 'Pham Thi Handover Filter',
          birthDate: '1994-11-02',
          phone: '0900000555',
          address: 'District 7, Ho Chi Minh City',
          emergencyContact: 'Pham Emergency - 0900000666',
          nationalId: '079094000999',
          taxCode: '8444555666',
          insuranceNumber: '7909400999',
          bankCode: 'VCB',
          bankAccount: '0071007776665',
        })
      ).status,
    ).toBe(422);
    await o.exec(o.admin, 'hr.preboarding.invite.revoke', { inviteId: hireRestrictedInvite.inviteId });

    // Submit an unrestricted invite with all sealed + plaintext fields populated, then narrow
    // requested_fields to verify candidate.hire also filters sealed and plaintext columns as defense-in-depth.
    const hireInvite = await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      candidateId: cand.candidateId,
      inviteKind: 'candidate',
    });
    expect(
      (
        await postSubmit({
          token: hireInvite.token,
          pdplConsentAccepted: true,
          pdplNoticeVersion: '2026-pdpl-v1',
          displayName: 'Pham Thi Handover Filter',
          birthDate: '1994-11-02',
          phone: '0900000555',
          address: 'District 7, Ho Chi Minh City',
          emergencyContact: 'Pham Emergency - 0900000666',
          nationalId: '079094000999',
          taxCode: '8444555666',
          insuranceNumber: '7909400999',
          bankCode: 'VCB',
          bankAccount: '0071007776665',
        })
      ).status,
    ).toBe(200);

    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_hr.preboarding_invite
            SET requested_fields = '["taxCode","emergencyContact"]'::jsonb
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, hireInvite.inviteId],
      ),
    );

    const hired = await o.exec<HrCandidateHireResult>(o.admin, 'hr.recruiting.candidate.hire', {
      candidateId: cand.candidateId,
      allowDirectHire: true,
      effectiveFrom: '2026-07-01',
      contractType: 'indefinite',
      baseWage: '20000000',
    });
    expect(hired.employeeId).toBe(hireInvite.inviteId);
    expect(hired.reusedExistingEmployee).toBe(false);

    const createdFromHire = await o.query<HrEmployee>(
      o.admin,
      'hr.payroll.employee.get',
      { employeeId: hired.employeeId },
      asMfa(o.admin),
    );
    expect(createdFromHire.taxCode).toBe('8444555666');
    expect(createdFromHire.emergencyContact).toBe('Pham Emergency - 0900000666');
    expect(createdFromHire.identityNumber).toBeNull();
    expect(createdFromHire.insuranceNumber).toBeNull();
    expect(createdFromHire.bankCode).toBeNull();
    expect(createdFromHire.accountNumber).toBeNull();
    expect(createdFromHire.address).toBeNull();
    expect(createdFromHire.birthDate).toBeNull();
    // Unrequested invite phone is ignored; candidate's own phone remains fallback.
    expect(createdFromHire.phone).toBe('0900000444');
  });
});
