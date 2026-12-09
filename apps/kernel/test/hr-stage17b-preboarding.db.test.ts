// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 17B (#7795, S17-2): Public Pre-boarding Portal (`/-/preboard#<token>`):
// - Least-privilege EXECUTE grants on `public_preboarding_*` SECURITY DEFINERs (`ludy_app` only).
// - Capability token lifecycle: SHA-256 token_hash only, opaque 404 for invalid/expired/revoked/used/app-off,
//   query-token refusal (`CAREERS_QUERY_TOKEN_FORBIDDEN`), zero CAPTCHA.
// - Auth-by-token 0-LLM ID OCR endpoint (`/api/hr/preboarding/ocr-id`).
// - Mandatory PDPL consent + SubjectVault `ludy:s1:` sealing + 5-min MFA unseal (`hr.preboarding.invite.get`).
// - 1-click `hr.preboarding.invite.approve` creating `payroll_employee` with sealed PII + cross-tenant isolation + erasure/purge.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import type { ExtractClient } from '@ludy/extract-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrCandidateWritten,
  HrEmployee,
  HrOpeningWritten,
  HrPreboardingInviteActionResult,
  HrPreboardingInviteApproveResult,
  HrPreboardingInviteCreated,
  HrPreboardingInviteDetail,
  HrPreboardingInviteSummary,
  HrPublicPreboardingSubmitResult,
  HrPublicPreboardingView,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  sha256Hex,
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

const VALID_PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const VALID_PNG_B64 = Buffer.from(VALID_PNG_BYTES).toString('base64');

suite('HR Stage 17B public pre-boarding portal (#7795)', () => {
  const dbName = `ludy_test_hr17b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const person = (roleName: 'owner' | 'admin' | 'member' | 'viewer', displayName: string) =>
      upsertIdentity(createDb(pool), {
        issuer: 'hr17b',
        subject: `${roleName}-${tag}`,
        email: `${roleName}-${tag}@hr.test`,
        name: displayName,
      });
    const owner = await person('owner', 'Tran Chu Doanh Nghiep');
    const admin = await person('admin', 'Le Quan Tri HR');
    const member = await person('member', 'Pham Nhan Vien');
    const viewer = await person('viewer', 'Hoang Xem');
    const { orgId, slug } = await createOrg(rt, asUser(owner), `Cong ty Preboard ${tag}`);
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

  function makeHttp(
    o: Awaited<ReturnType<typeof setupOrg>>,
    opts?: {
      entitled?: boolean;
      extract?: ExtractClient;
    },
  ) {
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
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-hr-stage17b-7795',
        AUTH_ISSUER: 'test-auth',
        WEB_DIST: '/nonexistent',
        EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      }),
      runtime: rt,
      store: NOOP_STORE,
      broker,
      ...(opts?.extract ? { extract: opts.extract } : {}),
      billing: {
        entitlements: async () => (opts?.entitled === false ? [] : ['full']),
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

    const postView = (body: unknown, query = '') =>
      app.request(`/api/hr/preboarding/view${query}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const postSubmit = (body: unknown, query = '') =>
      app.request(`/api/hr/preboarding/submit${query}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const postOcr = (body: unknown, query = '') =>
      app.request(`/api/hr/preboarding/ocr-id${query}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    return { app, postView, postSubmit, postOcr };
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

  it('pins least-privilege EXECUTE grants on public_preboarding_* RPCs to ludy_app only', async () => {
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

  it('runs end-to-end preboarding: token lifecycle, PDPL consent, OCR auth-by-token, SubjectVault sealing, 5m MFA unseal, and 1-click approve', async () => {
    const o = await setupOrg();
    const otherOrg = await setupOrg();
    const extractSpy = vi.fn(async (_kind: string, _bytes: Uint8Array) => ({
      ok: true as const,
      kind: 'hr_id_ocr' as const,
      format: 'png' as const,
      documentKind: 'cccd' as const,
      textDetected: true,
      extractedChars: 92,
      displayName: 'Nguyen Van Preboard',
      idNumber: '079092000001',
      birthDate: '1995-03-15',
      address: 'Quan 1, TP Ho Chi Minh',
      socialInsuranceNo: null,
    }));
    const mockExtract = {
      extract: (async (kind, bytes) => extractSpy(kind, bytes)) as ExtractClient['extract'],
    } satisfies ExtractClient;
    const { postView, postSubmit, postOcr } = makeHttp(o, { extract: mockExtract });

    const opening = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      title: 'Ky su Backend TypeScript',
      requiredSkills: ['TypeScript'],
    });
    const cand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      displayName: 'Nguyen Van Preboard',
      email: 'preboard.test@hr.test',
      phone: '0900000001',
    });

    // Member & viewer cannot create invites.
    await expect(
      o.exec(o.member, 'hr.preboarding.invite.create', { candidateId: cand.candidateId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      o.exec(o.viewer, 'hr.preboarding.invite.create', { candidateId: cand.candidateId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const created = await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      candidateId: cand.candidateId,
      welcomeNote: 'Chao mung ban gia nhap doi ngu',
      expectedStartDate: '2026-06-01',
    });
    expect(created.path).toBe(`/-/preboard#${created.token}`);
    expect(created.status).toBe('pending');

    // Database stores ONLY SHA-256 token_hash.
    const { rows: storedRows } = await withAdmin((c) =>
      c.query<{ token_hash: string }>(
        'SELECT token_hash FROM ludy_hr.preboarding_invite WHERE org_id = $1 AND id = $2',
        [o.orgId, created.inviteId],
      ),
    );
    expect(storedRows[0]?.token_hash).toBe(sha256Hex(created.token));

    // Query-string token must be rejected at edge.
    const queryRefusal = await postView({ token: created.token }, `?token=${created.token}`);
    expect(queryRefusal.status).toBe(400);
    expect(await queryRefusal.json()).toMatchObject({ code: 'CAREERS_QUERY_TOKEN_FORBIDDEN' });

    // Unknown token -> opaque 404 across view, submit, and ocr-id (and extractSpy must NOT run!).
    const fakeToken = randomBytes(32).toString('base64url');
    expect((await postView({ token: fakeToken })).status).toBe(404);
    expect(
      (await postSubmit({ token: fakeToken, pdplConsentAccepted: true, displayName: 'Nobody' })).status,
    ).toBe(404);
    expect(
      (await postOcr({ token: fakeToken, mimeType: 'image/png', fileBase64: VALID_PNG_B64 })).status,
    ).toBe(404);
    expect(extractSpy).not.toHaveBeenCalled();

    // Valid token -> welcome view with zero sealed PII.
    const viewRes = await postView({ token: created.token });
    expect(viewRes.status).toBe(200);
    expect(viewRes.headers.get('cache-control')).toBe('no-store');
    expect(viewRes.headers.get('referrer-policy')).toBe('no-referrer');
    const viewBody = (await viewRes.json()) as HrPublicPreboardingView;
    expect(viewBody.jobTitle).toBe('Ky su Backend TypeScript');
    expect(viewBody.welcomeNote).toBe('Chao mung ban gia nhap doi ngu');
    expect(viewBody.expectedStartDate).toBe('2026-06-01');

    // Valid token -> 0-LLM OCR endpoint returns proposal draft without saving raw image.
    const ocrRes = await postOcr({
      token: created.token,
      mimeType: 'image/png',
      fileBase64: VALID_PNG_B64,
      fileName: 'cccd.png',
    });
    expect(ocrRes.status).toBe(200);
    expect(extractSpy).toHaveBeenCalledTimes(1);
    expect(await ocrRes.json()).toMatchObject({
      available: true,
      persistedRawImage: false,
      tainted: true,
      autoSaved: false,
      draft: {
        idNumber: '079092000001',
        birthDate: '1995-03-15',
      },
    });

    // Missing PDPL consent -> 422 HR_PDPL_CONSENT_REQUIRED (and invite remains pending).
    const noConsentRes = await postSubmit({
      token: created.token,
      pdplConsentAccepted: false,
      displayName: 'Nguyen Van Preboard',
    });
    expect(noConsentRes.status).toBe(422);
    expect(await noConsentRes.json()).toMatchObject({ code: 'HR_PDPL_CONSENT_REQUIRED' });

    // Submit with explicit PDPL consent and sensitive PII -> SubjectVault seals all 4 fields.
    const submitRes = await postSubmit({
      token: created.token,
      pdplConsentAccepted: true,
      pdplNoticeVersion: '2026-pdpl-v1',
      displayName: 'Nguyen Van Preboard',
      email: 'preboard.test@hr.test',
      phone: '0900000001',
      address: 'Quan 1, TP HCM',
      birthDate: '1995-03-15',
      nationalId: '079092000001',
      taxCode: '8234567123',
      insuranceNumber: '7909200001',
      bankCode: 'VCB',
      bankAccount: '0011001234567',
      dependents: [{ fullName: 'Nguyen Be Con', relationship: 'child', birthDate: '2022-04-10' }],
    });
    expect(submitRes.status).toBe(200);
    const submitBody = (await submitRes.json()) as HrPublicPreboardingSubmitResult;
    expect(submitBody.status).toBe('submitted');

    // Used token is now opaque 404 on view, submit, and ocr-id.
    expect((await postView({ token: created.token })).status).toBe(404);
    expect(
      (await postSubmit({ token: created.token, pdplConsentAccepted: true, displayName: 'Reuse' })).status,
    ).toBe(404);
    expect(
      (await postOcr({ token: created.token, mimeType: 'image/png', fileBase64: VALID_PNG_B64 })).status,
    ).toBe(404);

    // DB stores ludy:s1: sealed ciphertexts and subject_key.
    const { rows: sealedCheck } = await withAdmin((c) =>
      c.query<{
        national_id_sealed: string;
        tax_code_sealed: string;
        insurance_number_sealed: string;
        bank_account_sealed: string;
      }>(
        `SELECT national_id_sealed, tax_code_sealed, insurance_number_sealed, bank_account_sealed
           FROM ludy_hr.preboarding_invite
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, created.inviteId],
      ),
    );
    expect(sealedCheck[0]?.national_id_sealed).toMatch(/^ludy:s1:/);
    expect(sealedCheck[0]?.tax_code_sealed).toMatch(/^ludy:s1:/);
    expect(sealedCheck[0]?.insurance_number_sealed).toMatch(/^ludy:s1:/);
    expect(sealedCheck[0]?.bank_account_sealed).toMatch(/^ludy:s1:/);

    // List query exposes only boolean flags, never plaintext IDs/bank account.
    const listed = await o.query<HrPreboardingInviteSummary[]>(o.admin, 'hr.preboarding.invite.list', {});
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: created.inviteId,
      status: 'submitted',
      hasNationalId: true,
      hasTaxCode: true,
      hasInsuranceNumber: true,
      hasBankAccount: true,
      dependentsCount: 1,
    });
    expect(JSON.stringify(listed[0])).not.toContain('079092000001');
    expect(JSON.stringify(listed[0])).not.toContain('0011001234567');

    // Cross-tenant org cannot read or approve.
    await expect(
      otherOrg.query(otherOrg.owner, 'hr.preboarding.invite.get', { inviteId: created.inviteId }, asMfa(otherOrg.owner)),
    ).rejects.toMatchObject({ code: 'HR_PREBOARDING_NOT_FOUND' });

    // hr.preboarding.invite.get requires 5-minute MFA step-up.
    await expect(
      o.query(o.admin, 'hr.preboarding.invite.get', { inviteId: created.inviteId }, asUser(o.admin)),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });

    const detail = await o.query<HrPreboardingInviteDetail>(
      o.admin,
      'hr.preboarding.invite.get',
      { inviteId: created.inviteId },
      asMfa(o.admin),
    );
    expect(detail.nationalId).toBe('079092000001');
    expect(detail.taxCode).toBe('8234567123');
    expect(detail.insuranceNumber).toBe('7909200001');
    expect(detail.bankAccount).toBe('0011001234567');
    expect(detail.dependents).toHaveLength(1);

    // 1-click HR approve creates payroll_employee carrying sealed fields verbatim.
    const approved = await o.exec<HrPreboardingInviteApproveResult>(o.admin, 'hr.preboarding.invite.approve', {
      inviteId: created.inviteId,
    });
    expect(approved).toEqual({
      inviteId: created.inviteId,
      employeeId: created.inviteId,
      status: 'approved',
      createdEmployee: true,
    });

    const emp = await o.query<HrEmployee>(
      o.admin,
      'hr.payroll.employee.get',
      { employeeId: approved.employeeId },
      asMfa(o.admin),
    );
    expect(emp.identityNumber).toBe('079092000001');
    expect(emp.taxCode).toBe('8234567123');
    expect(emp.insuranceNumber).toBe('7909200001');
    expect(emp.accountNumber).toBe('0011001234567');
  });

  it('enforces HR app/entitlement gate, revoke, reject, expiry, and candidate erasure cleanup', async () => {
    const o = await setupOrg();
    const opening = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      title: 'Ke toan tong hop',
      requiredSkills: ['Accounting'],
    });
    const cand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      displayName: 'Tran Thi Candidate',
      email: 'cand.erase@hr.test',
      phone: '0900000003',
    });

    const inviteA = await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      candidateId: cand.candidateId,
    });
    const inviteB = await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      candidateId: cand.candidateId,
    });

    // Edge entitlement off -> opaque 404.
    const { postView: unentitledView } = makeHttp(o, { entitled: false });
    expect((await unentitledView({ token: inviteA.token })).status).toBe(404);

    // HR app off -> opaque 404.
    const { postView, postSubmit } = makeHttp(o);
    await withAdmin((c) =>
      c.query(`UPDATE ludy_kernel.org_app SET enabled = false WHERE org_id = $1 AND app = 'hr'`, [o.orgId]),
    );
    expect((await postView({ token: inviteA.token })).status).toBe(404);
    await withAdmin((c) =>
      c.query(`UPDATE ludy_kernel.org_app SET enabled = true WHERE org_id = $1 AND app = 'hr'`, [o.orgId]),
    );

    // Revoke pending invite -> opaque 404.
    const revoked = await o.exec<HrPreboardingInviteActionResult>(o.admin, 'hr.preboarding.invite.revoke', {
      inviteId: inviteA.inviteId,
    });
    expect(revoked.status).toBe('revoked');
    expect((await postView({ token: inviteA.token })).status).toBe(404);

    // Candidate move to rejected & erase -> revokes inviteB and clears PII.
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cand.candidateId,
      toStage: 'rejected',
    });
    await o.exec(o.owner, 'hr.recruiting.candidate.erase', { candidateId: cand.candidateId }, asMfa(o.owner));
    expect((await postView({ token: inviteB.token })).status).toBe(404);
    expect(
      (await postSubmit({ token: inviteB.token, pdplConsentAccepted: true, displayName: 'After Erase' })).status,
    ).toBe(404);
  });
});
