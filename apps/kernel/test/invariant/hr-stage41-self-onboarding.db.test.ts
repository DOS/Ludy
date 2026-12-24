// SPDX-License-Identifier: AGPL-3.0-only
// Stage 41 S41-5 Wave 2 (#11948, docs/plan/hr-stage41-self-onboarding.md):
// Self-contained PostgreSQL 17 security invariant suite for Employee Self-Onboarding,
// Progressive Profiling & Global Quick-Add:
// 1. Token security, replay protection, max-active cap & HTTP rate/body limits:
//    SHA-256 token_hash storage only (raw token never persisted in preboarding_invite or audit_event),
//    TTL expiry rejection, single-use replay rejection (HR_PREBOARDING_ALREADY_SUBMITTED 409 in SQL
//    and opaque 404 HR_PREBOARDING_INVALID on HTTP), revocation invalidation,
//    MAX_ACTIVE_INVITES_PER_EMPLOYEE = 5 cap (409 HR_PREBOARDING_LIMIT), query-string token rejection,
//    security headers (no-referrer, no-store, nosniff), HTTP rate limits (429 RATE_LIMITED + retry-after),
//    and strict JSON body size caps (413).
// 2. Opaque 404 isolation across /api/hr/preboarding/{view,submit,ocr-id}:
//    unknown/malformed token, cross-org isolation (list/get/approve/reject/revoke), apps_off = ['hr'],
//    missing hr entitlement, expired invite, revoked invite, erased candidate, erased employee, and
//    ended employee all return identical opaque 404 (HR_PREBOARDING_INVALID) with zero tenant/existence
//    oracle leakage and zero extractClient calls; plus pg_proc search_path = pg_catalog, pg_temp and
//    ludy_app-only EXECUTE grants.
// 3. Staging SubjectVault key isolation, re-seal, zero orphan keys & S41-1 subject_key_shred negatives:
//    partial-fill self-onboarding seals under preboarding_invite:<inviteId> without colliding with
//    employee:<employeeId>; approve re-seals into employee:<employeeId>, shreds staging key (0 orphans),
//    clears staging columns, and emits zero plaintext PII/dependents in audit_event; revoke, reject,
//    hr.payroll.employee.erase, and org_purge shred/delete all staging keys leaving 0 orphans;
//    S41-1 negative #1: HR admin mixed-array smuggling ARRAY['preboarding_invite:<uuid>','employee:<uuid>']
//    fails atomically with 42501 SUBJECT_KEY_FORBIDDEN keeping employee key intact;
//    S41-1 negative #2: member and viewer denied 42501 SUBJECT_KEY_FORBIDDEN on preboarding_invite:<uuid>.
// 4. #12236 fail-closed requestedFields boundary invariant:
//    runPublicPreboardingSubmit rejects unrequested sensitive fields (CCCD, bank, insurance, dependents)
//    with 422 VALIDATION before sealing, creating ZERO subject_key rows and persisting zero unsolicited PII.
// 5. VN vs Global validation & zero VN leakage on Global orgs:
//    VN enforces bankByCode (422 HR_BANK_UNKNOWN), 10/12-digit MST, 2026-pdpl-v1 only, VN dependents,
//    and 12-item VN completeness; Global accepts SWIFT/BIC/routing + alphanumeric TIN/IBAN,
//    accepts 2026-global-privacy-v1, skips VN dependents, and emits zero VN BHXH or Mau 08 alerts.
// 6. MFA step-up, RBAC & human approval gate:
//    hr.preboarding.invite.get refuses aal1 and stale aal2 right across the 5-min (300s) boundary
//    with STEP_UP_REQUIRED (403); hr.preboarding.invite.list never leaks sealed values or emergencyContact;
//    public_preboarding_submit NEVER mutates ludy_hr.payroll_employee before human approve;
//    member and viewer receive FORBIDDEN (403) on all preboarding admin commands/queries.
// 7. Ly deterministic checks, PayrollPromptLeakError pseudonymization & content-free Vy watches:
//    all 3 Ly checks run at llmCost: 0 with 100% AI-off parity (reader null, aiStopped, aiBudgetSpent),
//    strict E1..En / C1..Cn pseudonymization in LLM prompts, and PayrollPromptLeakError enforcement;
//    Vy watches (hr-onboarding-missing-payroll-fields, hr-self-onboarding-pending-review) are
//    content-free, hidden from member/viewer, and deduplicated against Stage 40
//    global-payroll-missing-payout-details on Global orgs.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  metered,
  runPreboardingReadiness,
  type HrPreboardingReadinessItemFact,
} from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import type { ExtractClient, ExtractResult } from '@ludy/extract-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_PREBOARDING_GLOBAL_PRIVACY_NOTICE_VERSION,
  HR_PREBOARDING_PDPL_NOTICE_VERSION,
  zHrActionFeedResult,
  zHrPreboardingAiReadinessResult,
  type HrActionFeedResult,
  type HrCandidateWritten,
  type HrEmployee,
  type HrEmployeeSummary,
  type HrOpeningWritten,
  type HrPreboardingInviteApproveResult,
  type HrPreboardingInviteCreated,
  type HrPreboardingInviteDetail,
  type HrPreboardingInviteSummary,
  type HrRunWritten,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries, type HrPreboardingAiSource } from '@ludy/mod-hr';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import type { AuthUser } from '../../src/auth.ts';
import { ConcurrencyLimiter } from '../../src/concurrency.ts';
import { loadConfig } from '../../src/config.ts';
import {
  checkHrPreboardingWithLy,
  hrPreboardingAi,
  type HrPreboardingAiPorts,
} from '../../src/hr-preboarding-ai.ts';
import {
  PREBOARDING_OCR_JSON_MAX_BYTES,
  PREBOARDING_OCR_PER_MINUTE,
  PREBOARDING_SUBMIT_JSON_MAX_BYTES,
  PREBOARDING_SUBMITS_PER_MINUTE,
  PREBOARDING_VIEW_JSON_MAX_BYTES,
  PREBOARDING_VIEWS_PER_MINUTE,
} from '../../src/hr-preboarding-http.ts';
import { createHttpApp } from '../../src/http.ts';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { RateLimiter } from '../../src/rate-limit.ts';
import { contextToken } from './fixtures/context-token.ts';
import {
  createDbClient,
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
const DAY_MS = 24 * 60 * 60 * 1000;

// Minimal valid 1x1 PNG header bytes so OCR endpoint passes mime magic checks after token resolution.
const TINY_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xff, 0xff, 0x3f,
  0x00, 0x05, 0xfe, 0x02, 0xfe, 0xdc, 0xcc, 0x59, 0xe7, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]).toString('base64');

function makeBlankOcrResult(): ExtractResult<'hr_id_ocr'> {
  return {
    ok: true,
    kind: 'hr_id_ocr',
    format: 'png',
    documentKind: 'unknown',
    textDetected: false,
    extractedChars: 0,
    displayName: null,
    idNumber: null,
    birthDate: null,
    address: null,
    socialInsuranceNo: null,
  };
}

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('HR Stage 41 S41-5 Self-Onboarding PG17 Security Invariants (#11948)', () => {
  const dbName = `ludy_test_hr41_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const broker = new CredentialVault([root]);
  const subjectVault = new SubjectVault(broker.deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string, mfaAt = Math.floor(Date.now() / 1000)): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt,
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function inAppUserContext<T>(
    userId: string,
    orgId: string,
    fn: (c: pg.Client) => Promise<T>,
    commit = false,
  ): Promise<T> {
    const c = createDbClient({ connectionString: appUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(userId, orgId),
      ]);
      const result = await fn(c);
      await c.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await c.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      await c.end();
    }
  }

  async function setupOrg(opts?: { global?: boolean; currency?: string; name?: string }) {
    const tag = randomUUID().slice(0, 8);
    const person = (roleName: 'owner' | 'admin' | 'member' | 'viewer', displayName: string) =>
      upsertIdentity(createDb(appPool), {
        issuer: 'hr41-inv',
        subject: `${roleName}-${tag}`,
        email: `${roleName}-${tag}@hr41-inv.test`,
        name: displayName,
      });
    const owner = await person('owner', 'Org Owner');
    const admin = await person('admin', 'Org Admin');
    const member = await person('member', 'Org Member');
    const viewer = await person('viewer', 'Org Viewer');
    const { orgId } = await createOrg(rt, asUser(owner), opts?.name ?? `Org Stage41 Inv ${tag}`);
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
          `UPDATE ludy_kernel.tenant
              SET localization_pack = 'global', base_currency = $2
            WHERE org_id = $1`,
          [orgId, opts.currency ?? 'USD'],
        );
      }
    });
    const exec = <O>(userId: string, name: string, input: unknown = {}, actor: UserActor = asUser(userId)) =>
      rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}, actor: UserActor = asUser(userId)) =>
      rt.query<O>(name, input, { actor, orgId });
    return { orgId, owner, admin, member, viewer, exec, query };
  }

  function makeHttp(
    o: Awaited<ReturnType<typeof setupOrg>>,
    opts?: {
      extract?: ExtractClient;
      careersLimits?: {
        preboardingViews?: RateLimiter;
        preboardingSubmits?: RateLimiter;
        preboardingOcr?: RateLimiter;
      };
      entitlements?: string[];
    },
  ) {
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
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-hr-stage41-invariant-11948',
        AUTH_ISSUER: 'test-auth',
        WEB_DIST: '/nonexistent',
        EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      }),
      runtime: rt,
      store,
      broker,
      billing: {
        entitlements: async () => opts?.entitlements ?? ['full'],
      },
      ...(opts?.extract ? { extract: opts.extract } : {}),
      ...(opts?.careersLimits ? { careersLimits: opts.careersLimits } : {}),
      authenticate: async (header) => {
        const token = String(header ?? '').replace('Bearer ', '');
        const user = users.get(token);
        if (!user) throw new Error('unauthenticated');
        return user;
      },
      pool: appPool,
      aiEnabled: false,
    });
  }

  async function subjectRefsForOrg(orgId: string): Promise<string[]> {
    const res = await withAdmin((c) =>
      c.query<{ ref: string }>(
        `SELECT ref FROM ludy_kernel.subject_key WHERE org_id = $1 ORDER BY ref`,
        [orgId],
      ),
    );
    return res.rows.map((r) => r.ref);
  }

  async function endAndEraseEmployee(
    o: Awaited<ReturnType<typeof setupOrg>>,
    employeeId: string,
  ): Promise<void> {
    await o.exec(o.owner, 'hr.payroll.employee.end', {
      employeeId,
      endedOn: '2026-06-30',
    });
    await withAdmin((c) =>
      c.query(`UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`, [
        o.orgId,
        employeeId,
      ]),
    );
    await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId }, asMfa(o.owner));
  }

  beforeAll(async () => {
    const rootPool = createRawPool({ connectionString: ADMIN as string });
    try {
      await rootPool.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await rootPool.end();
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'app_pw', ludy_worker: 'worker_pw' }, dbIds);

    const appU = new URL(adminUrl);
    appU.username = dbIds.role('app');
    appU.password = 'app_pw';
    appUrl = appU.toString();

    const workerU = new URL(adminUrl);
    workerU.username = dbIds.role('worker');
    workerU.password = 'worker_pw';
    workerUrl = workerU.toString();

    appPool = createDbPool({ connectionString: appUrl, max: 6 }, dbIds);
    workerPool = createDbPool({ connectionString: workerUrl, max: 3 }, dbIds);

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });

    workerRt = new Runtime(createDb(workerPool), {
      manifests: TEST_MANIFESTS,
      readAuditKey: randomBytes(32),
    })
      .register({
        commands: kernelCommands,
        queries: kernelQueries({ inboundDomain: null }),
      })
      .register({
        commands: [orgPurgeCommand({ store })],
        queries: [],
      });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const rootPool = createRawPool({ connectionString: ADMIN });
    try {
      await rootPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await rootPool.end();
    }
  });

  // ---------------------------------------------------------------------------
  // 1. Token security, replay protection, MAX_ACTIVE_INVITES cap, rate/body limits
  // ---------------------------------------------------------------------------
  it('enforces SHA-256 token_hash storage, TTL expiry, single-use replay, revoke, 5-invite cap, query-token guard, rate limits and body limits', async () => {
    const vn = await setupOrg();

    // Production rate & body constants remain pinned to strict limits.
    expect(PREBOARDING_VIEWS_PER_MINUTE).toBe(30);
    expect(PREBOARDING_SUBMITS_PER_MINUTE).toBe(10);
    expect(PREBOARDING_OCR_PER_MINUTE).toBe(10);
    expect(PREBOARDING_VIEW_JSON_MAX_BYTES).toBe(4 * 1024);
    expect(PREBOARDING_SUBMIT_JSON_MAX_BYTES).toBe(64 * 1024);
    expect(PREBOARDING_OCR_JSON_MAX_BYTES).toBe(8 * 1024 * 1024);

    const emp = await vn.exec<HrWritten>(vn.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyen Token Security',
      employment: {
        effectiveFrom: '2026-02-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '20000000',
      },
    });

    // Create 5 active invites -> 6th fails with 409 HR_PREBOARDING_LIMIT; revoking one frees a slot.
    const created: HrPreboardingInviteCreated[] = [];
    for (let i = 0; i < 5; i++) {
      created.push(
        await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
          employeeId: emp.employeeId,
          inviteKind: 'employee_self_onboarding',
        }),
      );
    }
    await expect(
      vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
        employeeId: emp.employeeId,
        inviteKind: 'employee_self_onboarding',
      }),
    ).rejects.toMatchObject({ code: 'HR_PREBOARDING_LIMIT', status: 409 });

    // SHA-256 token_hash stored only: raw token NEVER persisted in DB table or audit_event.
    const primary = created[0]!;
    const primaryHash = sha256Hex(primary.token);
    const storedTokenCheck = await withAdmin(async (c) => {
      const inv = await c.query<{ token_hash: string; row_text: string }>(
        `SELECT token_hash, row_to_json(t)::text AS row_text
           FROM ludy_hr.preboarding_invite t
          WHERE org_id = $1 AND id = $2`,
        [vn.orgId, primary.inviteId],
      );
      const audits = await c.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
           FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND row_to_json(audit_event)::text LIKE $2`,
        [vn.orgId, `%${primary.token}%`],
      );
      return { row: inv.rows[0], auditLeaks: Number(audits.rows[0]?.count ?? 0) };
    });
    expect(storedTokenCheck.row?.token_hash).toBe(primaryHash);
    expect(storedTokenCheck.row?.row_text).not.toContain(primary.token);
    expect(storedTokenCheck.auditLeaks).toBe(0);

    // Revoke one invite -> frees slot and invalidates revoked token.
    await vn.exec(vn.owner, 'hr.preboarding.invite.revoke', { inviteId: created[4]!.inviteId });
    const replacement = await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
      employeeId: emp.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    expect(replacement.inviteId).toBeTruthy();

    const http = makeHttp(vn);

    // Query-string token guard rejects ?token= and ?access_token= with 400 CAREERS_QUERY_TOKEN_FORBIDDEN.
    for (const q of [`?token=${primary.token}`, `?access_token=${primary.token}`]) {
      const qRes = await http.request(`/api/hr/preboarding/view${q}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: primary.token }),
      });
      expect(qRes.status).toBe(400);
      expect(await qRes.json()).toMatchObject({ code: 'CAREERS_QUERY_TOKEN_FORBIDDEN' });
    }

    // Security headers on view response.
    const viewOk = await http.request('/api/hr/preboarding/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: primary.token }),
    });
    expect(viewOk.status).toBe(200);
    expect(viewOk.headers.get('referrer-policy')).toBe('no-referrer');
    expect(viewOk.headers.get('cache-control')).toBe('no-store');
    expect(viewOk.headers.get('x-content-type-options')).toBe('nosniff');

    // Submit once -> 200; replay in SQL returns HR_PREBOARDING_ALREADY_SUBMITTED (409),
    // and replay on HTTP returns opaque 404 (HR_PREBOARDING_INVALID).
    const submitOk = await http.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: primary.token,
        displayName: 'Nguyen Token Security',
        pdplConsentAccepted: true,
        pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
        taxCode: '0123456789',
      }),
    });
    expect(submitOk.status).toBe(200);

    // Direct SQL single-use replay guard: HR_PREBOARDING_ALREADY_SUBMITTED (409).
    const sqlReplay = await rt.orgless(async (db) => {
      const { rows } = await sql<{ res: { status: string; code?: string; httpStatus?: number } }>`
        SELECT ludy_hr.public_preboarding_submit(${primaryHash}, ${JSON.stringify({})}::jsonb) AS res
      `.execute(db);
      return rows[0]?.res;
    });
    expect(sqlReplay).toMatchObject({
      status: 'error',
      code: 'HR_PREBOARDING_ALREADY_SUBMITTED',
      httpStatus: 409,
    });

    // HTTP replay on /submit returns opaque 404.
    const httpReplay = await http.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: primary.token,
        displayName: 'Nguyen Token Security',
        pdplConsentAccepted: true,
        pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
        taxCode: '0123456789',
      }),
    });
    expect(httpReplay.status).toBe(404);
    expect(await httpReplay.json()).toMatchObject({ code: 'HR_PREBOARDING_INVALID' });

    // Oversized JSON bodies fail with 413 on /view (>4 KB) and /submit (>64 KB).
    const oversizedView = await http.request('/api/hr/preboarding/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: created[1]!.token, pad: 'x'.repeat(PREBOARDING_VIEW_JSON_MAX_BYTES + 256) }),
    });
    expect(oversizedView.status).toBe(413);

    const oversizedSubmit = await http.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: created[1]!.token,
        pdplConsentAccepted: true,
        pad: 'y'.repeat(PREBOARDING_SUBMIT_JSON_MAX_BYTES + 256),
      }),
    });
    expect(oversizedSubmit.status).toBe(413);

    // Rate-limit invariants on all 3 endpoints: 3rd call hits 429 RATE_LIMITED with Retry-After.
    const extractSpy = vi.fn(async (): Promise<ExtractResult<'hr_id_ocr'>> => makeBlankOcrResult());
    const limitedHttp = makeHttp(vn, {
      extract: { extract: extractSpy } as unknown as ExtractClient,
      careersLimits: {
        preboardingViews: new RateLimiter({ perMinute: 2 }),
        preboardingSubmits: new RateLimiter({ perMinute: 2 }),
        preboardingOcr: new RateLimiter({ perMinute: 2 }),
      },
    });
    const fakeToken = 'a'.repeat(43);
    for (const ep of [
      { path: '/api/hr/preboarding/view', body: { token: fakeToken } },
      { path: '/api/hr/preboarding/submit', body: { token: fakeToken, pdplConsentAccepted: true } },
      {
        path: '/api/hr/preboarding/ocr-id',
        body: { token: fakeToken, mimeType: 'image/png', fileBase64: TINY_PNG_BASE64 },
      },
    ]) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await limitedHttp.request(ep.path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(ep.body),
        });
        expect(res.status).toBe(404);
      }
      const blocked = await limitedHttp.request(ep.path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(ep.body),
      });
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get('retry-after')).toBeTruthy();
      expect(await blocked.json()).toMatchObject({ code: 'RATE_LIMITED' });
    }
    expect(extractSpy).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // 2. Opaque 404 isolation across all 3 endpoints + pg_proc hardening
  // ---------------------------------------------------------------------------
  it('returns identical opaque 404 across view/submit/ocr-id for invalid, cross-org, apps_off, expired, revoked, erased, and ended states, and enforces pg_proc hardening', async () => {
    const orgA = await setupOrg({ name: 'Org A Isolation' });
    const orgB = await setupOrg({ name: 'Org B Isolation' });

    const extractSpy = vi.fn(async (): Promise<ExtractResult<'hr_id_ocr'>> => makeBlankOcrResult());
    const httpA = makeHttp(orgA, { extract: { extract: extractSpy } as unknown as ExtractClient });

    let baseline404Body: unknown = null;

    const assertOpaque404All = async (token: string, label: string, app = httpA) => {
      const viewRes = await app.request('/api/hr/preboarding/view', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      const submitRes = await app.request('/api/hr/preboarding/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token,
          displayName: 'Probe Actor',
          pdplConsentAccepted: true,
          pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
          taxCode: '0123456789',
        }),
      });
      const ocrRes = await app.request('/api/hr/preboarding/ocr-id', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token, mimeType: 'image/png', fileBase64: TINY_PNG_BASE64 }),
      });
      expect(viewRes.status, `${label}:view`).toBe(404);
      expect(submitRes.status, `${label}:submit`).toBe(404);
      expect(ocrRes.status, `${label}:ocr`).toBe(404);
      const viewBody = await viewRes.json();
      const submitBody = await submitRes.json();
      const ocrBody = await ocrRes.json();
      expect(viewBody, `${label}:view-code`).toMatchObject({ code: 'HR_PREBOARDING_INVALID' });
      expect(submitBody, `${label}:submit-body`).toEqual(viewBody);
      expect(ocrBody, `${label}:ocr-body`).toEqual(viewBody);
      if (baseline404Body === null) {
        baseline404Body = viewBody;
      } else {
        expect(viewBody, `${label}:matches-baseline-opaque-404`).toEqual(baseline404Body);
      }
    };

    // Unknown and malformed tokens.
    await assertOpaque404All('not-a-valid-token', 'malformed');
    await assertOpaque404All('b'.repeat(43), 'unknown');

    // Create active employee in Org A + invites for expired, revoked, ended, erased, and apps_off checks.
    const empMain = await orgA.exec<HrWritten>(orgA.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyen Opaque Isolation',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '18000000',
      },
    });
    const invExpired = await orgA.exec<HrPreboardingInviteCreated>(orgA.owner, 'hr.preboarding.invite.create', {
      employeeId: empMain.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    const invRevoked = await orgA.exec<HrPreboardingInviteCreated>(orgA.owner, 'hr.preboarding.invite.create', {
      employeeId: empMain.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    const invActive = await orgA.exec<HrPreboardingInviteCreated>(orgA.owner, 'hr.preboarding.invite.create', {
      employeeId: empMain.employeeId,
      inviteKind: 'employee_self_onboarding',
    });

    // Cross-org isolation: Org B cannot list, get, approve, reject, or revoke Org A's invite.
    const orgBList = await orgB.query<HrPreboardingInviteSummary[]>(orgB.owner, 'hr.preboarding.invite.list', {});
    expect(orgBList).toEqual([]);
    await expect(
      orgB.query(orgB.owner, 'hr.preboarding.invite.get', { inviteId: invActive.inviteId }, asMfa(orgB.owner)),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      orgB.exec(orgB.owner, 'hr.preboarding.invite.approve', { inviteId: invActive.inviteId }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      orgB.exec(orgB.owner, 'hr.preboarding.invite.reject', { inviteId: invActive.inviteId }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      orgB.exec(orgB.owner, 'hr.preboarding.invite.revoke', { inviteId: invActive.inviteId }),
    ).rejects.toMatchObject({ status: 404 });

    // Expired invite -> opaque 404 on all 3 endpoints.
    await withAdmin((c) =>
      c.query(`UPDATE ludy_hr.preboarding_invite SET expires_at = NOW() - interval '2 hours' WHERE org_id = $1 AND id = $2`, [
        orgA.orgId,
        invExpired.inviteId,
      ]),
    );
    await assertOpaque404All(invExpired.token, 'expired');

    // Revoked invite -> opaque 404 on all 3 endpoints.
    await orgA.exec(orgA.owner, 'hr.preboarding.invite.revoke', { inviteId: invRevoked.inviteId });
    await assertOpaque404All(invRevoked.token, 'revoked');

    // Erased candidate invite -> opaque 404 on all 3 endpoints.
    const opening = await orgA.exec<HrOpeningWritten>(orgA.owner, 'hr.recruiting.opening.add', {
      title: 'Backend Engineer',
      contractType: 'indefinite',
      region: 'I',
    });
    const cand = await orgA.exec<HrCandidateWritten>(orgA.owner, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      displayName: 'Tran Erased Candidate',
      email: 'erased.candidate@hr41-inv.test',
      phone: '0900000001',
    });
    const invErasedCand = await orgA.exec<HrPreboardingInviteCreated>(orgA.owner, 'hr.preboarding.invite.create', {
      candidateId: cand.candidateId,
      displayName: 'Tran Erased Candidate',
      inviteKind: 'candidate',
    });
    await withAdmin((c) =>
      c.query(`UPDATE ludy_hr.candidate SET erased_at = NOW() WHERE org_id = $1 AND id = $2`, [
        orgA.orgId,
        cand.candidateId,
      ]),
    );
    await assertOpaque404All(invErasedCand.token, 'erased-candidate');

    // Ended employee invite -> opaque 404 on all 3 endpoints.
    const empEnded = await orgA.exec<HrWritten>(orgA.owner, 'hr.payroll.employee.add', {
      displayName: 'Le Ended Employee',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '16000000',
      },
    });
    const invEnded = await orgA.exec<HrPreboardingInviteCreated>(orgA.owner, 'hr.preboarding.invite.create', {
      employeeId: empEnded.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    await orgA.exec(orgA.owner, 'hr.payroll.employee.end', {
      employeeId: empEnded.employeeId,
      endedOn: '2026-02-01',
    });
    await assertOpaque404All(invEnded.token, 'ended-employee');

    // Erased employee invite -> opaque 404 on all 3 endpoints.
    const empErased = await orgA.exec<HrWritten>(orgA.owner, 'hr.payroll.employee.add', {
      displayName: 'Pham Erased Employee',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '16000000',
      },
    });
    const invErasedEmp = await orgA.exec<HrPreboardingInviteCreated>(orgA.owner, 'hr.preboarding.invite.create', {
      employeeId: empErased.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    await endAndEraseEmployee(orgA, empErased.employeeId!);
    await assertOpaque404All(invErasedEmp.token, 'erased-employee');

    // Missing 'hr' billing entitlement and apps_off = ['hr'] -> identical opaque 404 on all 3 endpoints.
    const httpNoEntitlement = makeHttp(orgA, {
      extract: { extract: extractSpy } as unknown as ExtractClient,
      entitlements: ['crm'],
    });
    await assertOpaque404All(invActive.token, 'missing-hr-entitlement', httpNoEntitlement);

    await withAdmin((c) =>
      c.query(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['hr']::text[] WHERE org_id = $1`, [orgA.orgId]),
    );
    await assertOpaque404All(invActive.token, 'apps-off-hr');

    // extractClient MUST NEVER be invoked when any preboarding token check fails.
    expect(extractSpy).not.toHaveBeenCalled();

    // pg_proc hardening: search_path = pg_catalog, pg_temp and ludy_app-only EXECUTE grants.
    const fnChecks = await withAdmin((c) =>
      c.query<{
        sig: string;
        prosecdef: boolean;
        proconfig: string[] | null;
        public_exec: boolean;
        app_exec: boolean;
        worker_exec: boolean;
        tenant_exec: boolean;
        prober_exec: boolean;
      }>(
        `SELECT p.oid::regprocedure::text AS sig,
                p.prosecdef,
                p.proconfig,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                has_function_privilege($1, p.oid, 'EXECUTE') AS app_exec,
                has_function_privilege($2, p.oid, 'EXECUTE') AS worker_exec,
                has_function_privilege($3, p.oid, 'EXECUTE') AS tenant_exec,
                has_function_privilege($4, p.oid, 'EXECUTE') AS prober_exec
           FROM pg_proc p
          WHERE p.oid IN (
            'ludy_hr.public_preboarding_resolve_org(text)'::regprocedure,
            'ludy_hr.public_preboarding_view(text)'::regprocedure,
            'ludy_hr.public_preboarding_submit(text,jsonb)'::regprocedure,
            'ludy_kernel.subject_key_shred(text[])'::regprocedure
          )
          ORDER BY 1`,
        [dbIds.role('app'), dbIds.role('worker'), dbIds.role('tenant'), dbIds.role('prober')],
      ),
    );
    expect(fnChecks.rows).toHaveLength(4);
    for (const row of fnChecks.rows) {
      expect(row.prosecdef, row.sig).toBe(true);
      expect(row.proconfig, row.sig).toContain('search_path=pg_catalog, pg_temp');
      expect(row.public_exec, `${row.sig}:public`).toBe(false);
      expect(row.app_exec, `${row.sig}:app`).toBe(true);
      expect(row.worker_exec, `${row.sig}:worker`).toBe(false);
      expect(row.tenant_exec, `${row.sig}:tenant`).toBe(false);
      expect(row.prober_exec, `${row.sig}:prober`).toBe(false);
    }
  });

  // ---------------------------------------------------------------------------
  // 3. Staging SubjectVault isolation, re-seal, zero orphans & S41-1 negatives
  // ---------------------------------------------------------------------------
  it('isolates staging subject_key, re-seals cleanly on approve, shreds orphans across revoke/reject/erase/org_purge, and blocks subject_key_shred abuse (S41-1 negatives #1 & #2)', async () => {
    const vn = await setupOrg({ name: 'Org Vault Isolation' });
    const http = makeHttp(vn);

    // Partial-fill employee already owns an employee:<id> subject_key (bank account sealed on add).
    const emp = await vn.exec<HrWritten>(vn.owner, 'hr.payroll.employee.add', {
      displayName: 'Tran Staging Vault',
      bankCode: 'VCB',
      accountNumber: '0071000111222',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '22000000',
      },
    });
    const empRef = `employee:${emp.employeeId}`;
    expect(await subjectRefsForOrg(vn.orgId)).toContain(empRef);

    // 1) Self-onboarding seals under preboarding_invite:<inviteId> without colliding with employee:<id>.
    const invApprove = await vn.exec<HrPreboardingInviteCreated>(vn.admin, 'hr.preboarding.invite.create', {
      employeeId: emp.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    const stagingRefApprove = `preboarding_invite:${invApprove.inviteId}`;
    const secretCccd = '079095009988';
    const secretTax = '8844221100';
    const secretDepName = 'Tran Be Staging Bi Mat';
    const subApprove = await http.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: invApprove.token,
        displayName: 'Tran Staging Vault',
        pdplConsentAccepted: true,
        pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
        nationalId: secretCccd,
        taxCode: secretTax,
        emergencyContact: 'Tran Khan Cap 0900000004',
        dependents: [{ fullName: secretDepName, relationship: 'child', birthDate: '2021-05-10' }],
      }),
    });
    expect(subApprove.status).toBe(200);

    // Both keys coexist in isolation while awaiting approval; payroll_employee NOT mutated yet.
    const refsWhileSubmitted = await subjectRefsForOrg(vn.orgId);
    expect(refsWhileSubmitted).toContain(empRef);
    expect(refsWhileSubmitted).toContain(stagingRefApprove);

    // S41-1 Negative Invariant #1: HR admin mixed-array smuggling MUST fail atomically (42501 SUBJECT_KEY_FORBIDDEN)
    // and leave BOTH the permanent employee:<uuid> key AND preboarding_invite:<uuid> key intact!
    await expect(
      inAppUserContext(
        vn.admin,
        vn.orgId,
        (c) =>
          c.query('SELECT ludy_kernel.subject_key_shred($1::text[]) AS n', [
            [stagingRefApprove, empRef],
          ]),
        true,
      ),
    ).rejects.toMatchObject({ code: '42501', message: 'SUBJECT_KEY_FORBIDDEN' });
    const refsAfterSmuggle = await subjectRefsForOrg(vn.orgId);
    expect(refsAfterSmuggle).toContain(empRef);
    expect(refsAfterSmuggle).toContain(stagingRefApprove);

    // S41-1 Negative Invariant #2: member and viewer roles MUST be denied on preboarding_invite:<uuid>.
    for (const actorId of [vn.member, vn.viewer]) {
      await expect(
        inAppUserContext(
          actorId,
          vn.orgId,
          (c) =>
            c.query('SELECT ludy_kernel.subject_key_shred($1::text[]) AS n', [[stagingRefApprove]]),
          true,
        ),
      ).rejects.toMatchObject({ code: '42501', message: 'SUBJECT_KEY_FORBIDDEN' });
    }
    expect(await subjectRefsForOrg(vn.orgId)).toContain(stagingRefApprove);

    // 2) Approve re-seals into employee:<employeeId>, shreds staging key (0 orphans),
    //    clears staging columns, and writes ZERO plaintext PII/dependents to audit_event.
    const approved = await vn.exec<HrPreboardingInviteApproveResult>(vn.admin, 'hr.preboarding.invite.approve', {
      inviteId: invApprove.inviteId,
    });
    expect(approved.employeeId).toBe(emp.employeeId);
    expect(await subjectRefsForOrg(vn.orgId)).toEqual([empRef]);
    const approvedRow = await withAdmin((c) =>
      c.query<{
        staging_subject_ref: string | null;
        national_id_sealed: string | null;
        tax_code_sealed: string | null;
        insurance_number_sealed: string | null;
        bank_account_sealed: string | null;
      }>(
        `SELECT staging_subject_ref, national_id_sealed, tax_code_sealed, insurance_number_sealed, bank_account_sealed
           FROM ludy_hr.preboarding_invite
          WHERE org_id = $1 AND id = $2`,
        [vn.orgId, invApprove.inviteId],
      ),
    );
    expect(approvedRow.rows[0]).toEqual({
      staging_subject_ref: null,
      national_id_sealed: null,
      tax_code_sealed: null,
      insurance_number_sealed: null,
      bank_account_sealed: null,
    });

    const empAfterApprove = await vn.query<HrEmployee>(
      vn.admin,
      'hr.payroll.employee.get',
      { employeeId: emp.employeeId },
      asMfa(vn.admin),
    );
    expect(empAfterApprove.identityNumber).toBe(secretCccd);
    expect(empAfterApprove.taxCode).toBe(secretTax);
    expect(empAfterApprove.accountNumber).toBe('0071000111222');

    const auditLeaks = await withAdmin((c) =>
      c.query<{ payload: string }>(
        `SELECT row_to_json(audit_event)::text AS payload
           FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command LIKE 'hr.preboarding.%'`,
        [vn.orgId],
      ),
    );
    const joinedAudits = auditLeaks.rows.map((r) => r.payload).join('\n');
    expect(joinedAudits).not.toContain(secretCccd);
    expect(joinedAudits).not.toContain(secretTax);
    expect(joinedAudits).not.toContain(secretDepName);
    expect(joinedAudits).not.toContain('0071000111222');

    // 3) Reject shreds staging key while keeping employee:<employeeId> intact.
    const invReject = await vn.exec<HrPreboardingInviteCreated>(vn.admin, 'hr.preboarding.invite.create', {
      employeeId: emp.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    expect(
      (
        await http.request('/api/hr/preboarding/submit', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            token: invReject.token,
            displayName: 'Tran Staging Vault',
            pdplConsentAccepted: true,
            pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
            taxCode: '9988776655',
            emergencyContact: 'Reject Contact',
          }),
        })
      ).status,
    ).toBe(200);
    expect(await subjectRefsForOrg(vn.orgId)).toContain(`preboarding_invite:${invReject.inviteId}`);
    await vn.exec(vn.admin, 'hr.preboarding.invite.reject', { inviteId: invReject.inviteId });
    expect(await subjectRefsForOrg(vn.orgId)).toEqual([empRef]);
    const rejectedRow = await withAdmin((c) =>
      c.query<{
        staging_subject_ref: string | null;
        national_id_sealed: string | null;
        tax_code_sealed: string | null;
        insurance_number_sealed: string | null;
        bank_account_sealed: string | null;
        dependents_json: unknown;
        address: string | null;
        birth_date: unknown;
        emergency_contact: string | null;
      }>(
        `SELECT staging_subject_ref, national_id_sealed, tax_code_sealed, insurance_number_sealed,
                bank_account_sealed, dependents_json, address, birth_date, emergency_contact
           FROM ludy_hr.preboarding_invite
          WHERE org_id = $1 AND id = $2`,
        [vn.orgId, invReject.inviteId],
      ),
    );
    expect(rejectedRow.rows[0]).toEqual({
      staging_subject_ref: null,
      national_id_sealed: null,
      tax_code_sealed: null,
      insurance_number_sealed: null,
      bank_account_sealed: null,
      dependents_json: null,
      address: null,
      birth_date: null,
      emergency_contact: null,
    });

    // 4) Revoke shreds any staging subject_key attached to a pending invite and clears staging fields,
    //    while preserving employee:<employeeId>.
    const invRevoke = await vn.exec<HrPreboardingInviteCreated>(vn.admin, 'hr.preboarding.invite.create', {
      employeeId: emp.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    expect(
      (
        await http.request('/api/hr/preboarding/submit', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            token: invRevoke.token,
            displayName: 'Tran Staging Vault',
            pdplConsentAccepted: true,
            pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
            taxCode: '5544332211',
            emergencyContact: 'Revoke Contact',
          }),
        })
      ).status,
    ).toBe(200);
    const revokeStagingRef = `preboarding_invite:${invRevoke.inviteId}`;
    expect(await subjectRefsForOrg(vn.orgId)).toContain(revokeStagingRef);
    // Simulate a pending invite carrying a pre-existing staging key to exercise revoke's shred path directly.
    await withAdmin((c) =>
      c.query(`UPDATE ludy_hr.preboarding_invite SET status = 'pending' WHERE org_id = $1 AND id = $2`, [
        vn.orgId,
        invRevoke.inviteId,
      ]),
    );
    await vn.exec(vn.admin, 'hr.preboarding.invite.revoke', { inviteId: invRevoke.inviteId });
    expect(await subjectRefsForOrg(vn.orgId)).toEqual([empRef]);
    const revokedRow = await withAdmin((c) =>
      c.query<{
        staging_subject_ref: string | null;
        national_id_sealed: string | null;
        tax_code_sealed: string | null;
        insurance_number_sealed: string | null;
        bank_account_sealed: string | null;
        emergency_contact: string | null;
      }>(
        `SELECT staging_subject_ref, national_id_sealed, tax_code_sealed, insurance_number_sealed,
                bank_account_sealed, emergency_contact
           FROM ludy_hr.preboarding_invite
          WHERE org_id = $1 AND id = $2`,
        [vn.orgId, invRevoke.inviteId],
      ),
    );
    expect(revokedRow.rows[0]).toEqual({
      staging_subject_ref: null,
      national_id_sealed: null,
      tax_code_sealed: null,
      insurance_number_sealed: null,
      bank_account_sealed: null,
      emergency_contact: null,
    });

    // 5) hr.payroll.employee.erase shreds both employee:<id> and any submitted staging preboarding_invite:<id> keys.
    const invBeforeErase = await vn.exec<HrPreboardingInviteCreated>(vn.admin, 'hr.preboarding.invite.create', {
      employeeId: emp.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    expect(
      (
        await http.request('/api/hr/preboarding/submit', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            token: invBeforeErase.token,
            displayName: 'Tran Staging Vault',
            pdplConsentAccepted: true,
            pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
            taxCode: '7766554433',
          }),
        })
      ).status,
    ).toBe(200);
    expect(await subjectRefsForOrg(vn.orgId)).toContain(`preboarding_invite:${invBeforeErase.inviteId}`);
    await endAndEraseEmployee(vn, emp.employeeId!);
    expect(await subjectRefsForOrg(vn.orgId)).toEqual([]);

    // 6) org_purge deletes all preboarding_invite rows and staging subject_key rows with 0 orphans.
    const purgeTarget = await setupOrg({ name: 'Org Purge Target' });
    const purgeHttp = makeHttp(purgeTarget);
    const pEmp = await purgeTarget.exec<HrWritten>(purgeTarget.owner, 'hr.payroll.employee.add', {
      displayName: 'Vo Purge Target',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      },
    });
    const pInv = await purgeTarget.exec<HrPreboardingInviteCreated>(purgeTarget.owner, 'hr.preboarding.invite.create', {
      employeeId: pEmp.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    expect(
      (
        await purgeHttp.request('/api/hr/preboarding/submit', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            token: pInv.token,
            displayName: 'Vo Purge Target',
            pdplConsentAccepted: true,
            pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
            nationalId: '079099001122',
          }),
        })
      ).status,
    ).toBe(200);
    expect(await subjectRefsForOrg(purgeTarget.orgId)).toContain(`preboarding_invite:${pInv.inviteId}`);

    // Place org into offboarding with an aged export (matching invariant/org-purge.db.test.ts).
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [purgeTarget.orgId]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', purgeTarget.owner, 36, {}],
        ['kernel.org.export.record', 'system', null, 31, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [
            purgeTarget.orgId,
            new Date(Date.now() - daysAgo * DAY_MS),
            actorType,
            actorId,
            command,
            randomUUID(),
            '0'.repeat(64),
            JSON.stringify(detail),
          ],
        );
      }
    });

    const purgeOutcome = await purgeOrg(workerRt, 30, {
      ref: purgeTarget.orgId,
      reason: 'Stage 41 S41-5 zero-orphan purge invariant',
    });
    expect(purgeOutcome.kind).toBe('purged');

    const postPurge = await withAdmin(async (c) => {
      const keys = await c.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM ludy_kernel.subject_key WHERE org_id = $1`,
        [purgeTarget.orgId],
      );
      const invites = await c.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM ludy_hr.preboarding_invite WHERE org_id = $1`,
        [purgeTarget.orgId],
      );
      return { keys: Number(keys.rows[0]?.count ?? 0), invites: Number(invites.rows[0]?.count ?? 0) };
    });
    expect(postPurge).toEqual({ keys: 0, invites: 0 });
  });

  // ---------------------------------------------------------------------------
  // 4. #12236 fail-closed requestedFields boundary invariant
  // ---------------------------------------------------------------------------
  it('enforces #12236 fail-closed requestedFields boundary on public submit with ZERO subject_key rows created', async () => {
    const vn = await setupOrg({ name: 'Org RequestedFields Boundary' });
    const http = makeHttp(vn);

    const emp = await vn.exec<HrWritten>(vn.owner, 'hr.payroll.employee.add', {
      displayName: 'Bui RequestedFields Only',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '19000000',
      },
    });
    expect(await subjectRefsForOrg(vn.orgId)).toEqual([]);

    const taxOnlyInvite = await vn.exec<HrPreboardingInviteCreated>(vn.admin, 'hr.preboarding.invite.create', {
      employeeId: emp.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['taxCode'],
    });

    // Submitting unrequested nationalId, bankPayout, insuranceNumber, or dependents MUST fail closed (422 VALIDATION).
    for (const unsolicitedPayload of [
      {
        nationalId: '079092004455',
        taxCode: '0123456789',
      },
      {
        bankCode: 'VCB',
        bankAccount: '0071008889990',
        taxCode: '0123456789',
      },
      {
        insuranceNumber: '7900000001',
        taxCode: '0123456789',
      },
      {
        dependents: [{ fullName: 'Unsolicited Child', relationship: 'child', birthDate: '2022-01-01' }],
        taxCode: '0123456789',
      },
    ]) {
      const res = await http.request('/api/hr/preboarding/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: taxOnlyInvite.token,
          displayName: 'Bui RequestedFields Only',
          pdplConsentAccepted: true,
          pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
          ...unsolicitedPayload,
        }),
      });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ code: 'VALIDATION' });
    }

    // ZERO subject_key rows created, invite remains 'pending', zero sealed or dependents columns persisted.
    expect(await subjectRefsForOrg(vn.orgId)).toEqual([]);
    const rowAfterReject = await withAdmin((c) =>
      c.query<{
        status: string;
        national_id_sealed: string | null;
        tax_code_sealed: string | null;
        bank_account_sealed: string | null;
        insurance_number_sealed: string | null;
        dependents_json: unknown;
      }>(
        `SELECT status, national_id_sealed, tax_code_sealed, bank_account_sealed, insurance_number_sealed, dependents_json
           FROM ludy_hr.preboarding_invite
          WHERE org_id = $1 AND id = $2`,
        [vn.orgId, taxOnlyInvite.inviteId],
      ),
    );
    expect(rowAfterReject.rows[0]).toEqual({
      status: 'pending',
      national_id_sealed: null,
      tax_code_sealed: null,
      bank_account_sealed: null,
      insurance_number_sealed: null,
      dependents_json: null,
    });

    // Submitting ONLY the requested taxCode succeeds cleanly.
    const validRes = await http.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: taxOnlyInvite.token,
        displayName: 'Bui RequestedFields Only',
        pdplConsentAccepted: true,
        pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
        taxCode: '0123456789',
      }),
    });
    expect(validRes.status).toBe(200);
    expect(await subjectRefsForOrg(vn.orgId)).toEqual([`preboarding_invite:${taxOnlyInvite.inviteId}`]);
  });

  // ---------------------------------------------------------------------------
  // 5. VN vs Global validation & zero VN leakage on Global orgs
  // ---------------------------------------------------------------------------
  it('enforces VN bankByCode/MST/PDPL/completeness vs Global SWIFT/TIN/IBAN/privacy notice with zero VN BHXH or Mau 08 leakage on Global orgs', async () => {
    // --- VN org checks ---
    const vn = await setupOrg({ name: 'Org VN Validation' });
    const vnHttp = makeHttp(vn);
    const vnEmp = await vn.exec<HrWritten>(vn.owner, 'hr.payroll.employee.add', {
      displayName: 'Do Van Vietnam',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '20000000',
      },
    });
    const vnInv = await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
      employeeId: vnEmp.employeeId,
      inviteKind: 'employee_self_onboarding',
    });

    // VN rejects global privacy notice, unknown bank code (format-valid ZZ99 -> HR_BANK_UNKNOWN), and alpha TIN.
    const vnBadNotice = await vnHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: vnInv.token,
        displayName: 'Do Van Vietnam',
        pdplConsentAccepted: true,
        pdplNoticeVersion: HR_PREBOARDING_GLOBAL_PRIVACY_NOTICE_VERSION,
        taxCode: '0123456789',
      }),
    });
    expect(vnBadNotice.status).toBe(422);

    const vnBadBank = await vnHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: vnInv.token,
        displayName: 'Do Van Vietnam',
        pdplConsentAccepted: true,
        pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
        bankCode: 'ZZ99',
        bankAccount: '0071001122334',
      }),
    });
    expect(vnBadBank.status).toBe(422);
    expect(await vnBadBank.json()).toMatchObject({ code: 'HR_BANK_UNKNOWN' });

    const vnBadMst = await vnHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: vnInv.token,
        displayName: 'Do Van Vietnam',
        pdplConsentAccepted: true,
        pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
        taxCode: 'US-TIN-ABC',
      }),
    });
    expect(vnBadMst.status).toBe(422);
    expect(await vnBadMst.json()).toMatchObject({ code: 'VALIDATION' });

    // VN completeness includes insuranceNumber (BHXH) and tax_commitment_08 (Mau 08).
    const vnList = await vn.query<HrEmployeeSummary[]>(vn.owner, 'hr.payroll.employee.list', {});
    const vnSummary = vnList.find((e) => e.id === vnEmp.employeeId)!;
    expect(vnSummary.completenessTotal).toBe(12);
    expect(vnSummary.payrollBlockingMissing).toContain('insuranceNumber');
    expect(vnSummary.profileDocsMissing).toContain('tax_commitment_08');

    // --- Global org checks ---
    const gl = await setupOrg({ global: true, currency: 'USD', name: 'Org Global Validation' });
    const glHttp = makeHttp(gl);
    const glEmp = await gl.exec<HrWritten>(gl.owner, 'hr.payroll.employee.add', {
      displayName: 'Hannah Global',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '5500',
      },
    });
    const glInv = await gl.exec<HrPreboardingInviteCreated>(gl.owner, 'hr.preboarding.invite.create', {
      employeeId: glEmp.employeeId,
      inviteKind: 'employee_self_onboarding',
    });

    // Global list emits ZERO VN BHXH (insuranceNumber) or Mau 08 (tax_commitment_08), total = 8, zero bankCode leaked.
    const glListBefore = await gl.query<HrEmployeeSummary[]>(gl.owner, 'hr.payroll.employee.list', {});
    const glSummaryBefore = glListBefore.find((e) => e.id === glEmp.employeeId)!;
    expect(glSummaryBefore.completenessTotal).toBe(8);
    expect(glSummaryBefore.payrollBlockingMissing).not.toContain('insuranceNumber');
    expect(glSummaryBefore.profileDocsMissing).not.toContain('tax_commitment_08');
    expect('bankCode' in glSummaryBefore).toBe(false);

    // Global portal accepts SWIFT/BIC routing + alphanumeric TIN/IBAN + 2026-global-privacy-v1.
    const glSub = await glHttp.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: glInv.token,
        displayName: 'Hannah Global',
        pdplConsentAccepted: true,
        pdplNoticeVersion: HR_PREBOARDING_GLOBAL_PRIVACY_NOTICE_VERSION,
        nationalId: 'UK-PASS-998877',
        taxCode: 'UK-UTR-445566A',
        bankName: 'Barclays UK',
        bankRoutingCode: 'BARCGB22',
        bankAccount: 'GB29NWBK60161331926819',
        emergencyContact: 'Mark Global +44-20-7946-0001',
      }),
    });
    expect(glSub.status).toBe(200);

    // Seed dependents_json on the Global invite before approve to verify the Global localization guard
    // refuses to create any VN payroll_dependent rows even if dependents data is present.
    await withAdmin((c) =>
      c.query(`UPDATE ludy_hr.preboarding_invite SET dependents_json = $3::jsonb WHERE org_id = $1 AND id = $2`, [
        gl.orgId,
        glInv.inviteId,
        JSON.stringify([{ fullName: 'Global Guard Child', relationship: 'child', birthDate: '2020-05-01' }]),
      ]),
    );

    // Approve merges Global payout/TIN/ID cleanly and creates 0 VN payroll_dependent rows.
    await gl.exec<HrPreboardingInviteApproveResult>(gl.admin, 'hr.preboarding.invite.approve', {
      inviteId: glInv.inviteId,
    });
    const glEmpAfter = await gl.query<HrEmployee>(
      gl.admin,
      'hr.payroll.employee.get',
      { employeeId: glEmp.employeeId },
      asMfa(gl.admin),
    );
    expect(glEmpAfter.identityNumber).toBe('UK-PASS-998877');
    expect(glEmpAfter.taxCode).toBe('UK-UTR-445566A');
    expect(glEmpAfter.bankCode).toBe('BARCGB22');
    expect(glEmpAfter.accountNumber).toBe('GB29NWBK60161331926819');

    const glDepCount = await withAdmin((c) =>
      c.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM ludy_hr.payroll_dependent WHERE org_id = $1 AND employee_id = $2`,
        [gl.orgId, glEmp.employeeId],
      ),
    );
    expect(Number(glDepCount.rows[0]?.count ?? 0)).toBe(0);

    const glListAfter = await gl.query<HrEmployeeSummary[]>(gl.owner, 'hr.payroll.employee.list', {});
    const glSummaryAfter = glListAfter.find((e) => e.id === glEmp.employeeId)!;
    expect(glSummaryAfter.payrollBlockingMissing).toEqual([]);
    expect(glSummaryAfter.latestSelfOnboardingStatus).toBe('approved');
  });

  // ---------------------------------------------------------------------------
  // 6. MFA step-up (exact 5-min boundary), RBAC & human approval gate
  // ---------------------------------------------------------------------------
  it('enforces exact 5-min MFA step-up boundary on invite.get, owner/admin RBAC, masked list summaries, and zero employee mutation before human approve', async () => {
    const vn = await setupOrg({ name: 'Org MFA & Human Gate' });
    const http = makeHttp(vn);

    const emp = await vn.exec<HrWritten>(vn.owner, 'hr.payroll.employee.add', {
      displayName: 'Hoang Human Gate',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '21000000',
      },
    });
    const inv = await vn.exec<HrPreboardingInviteCreated>(vn.owner, 'hr.preboarding.invite.create', {
      employeeId: emp.employeeId,
      inviteKind: 'employee_self_onboarding',
    });

    // Submit sensitive values via public portal.
    expect(
      (
        await http.request('/api/hr/preboarding/submit', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            token: inv.token,
            displayName: 'Hoang Human Gate',
            pdplConsentAccepted: true,
            pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
            nationalId: '079088007766',
            taxCode: '0987654321',
            bankCode: 'VCB',
            bankAccount: '0071005556667',
            emergencyContact: 'Hoang Emergency 0900000003',
          }),
        })
      ).status,
    ).toBe(200);

    // Human approval gate: payroll_employee MUST remain completely untouched before human approve!
    const empBeforeApprove = await vn.query<HrEmployee>(
      vn.owner,
      'hr.payroll.employee.get',
      { employeeId: emp.employeeId },
      asMfa(vn.owner),
    );
    expect(empBeforeApprove.identityNumber).toBeNull();
    expect(empBeforeApprove.taxCode).toBeNull();
    expect(empBeforeApprove.bankCode).toBeNull();
    expect(empBeforeApprove.accountNumber).toBeNull();

    // invite.list MUST NOT leak raw sealed values or emergencyContact.
    const listed = await vn.query<HrPreboardingInviteSummary[]>(vn.admin, 'hr.preboarding.invite.list', {
      employeeId: emp.employeeId,
    });
    expect(listed).toHaveLength(1);
    const listedJson = JSON.stringify(listed[0]);
    expect(listedJson).not.toContain('079088007766');
    expect(listedJson).not.toContain('0987654321');
    expect(listedJson).not.toContain('0071005556667');
    expect(listedJson).not.toContain('Hoang Emergency');

    // invite.get refuses aal1 and stale aal2 right past 300s (305s ago) with STEP_UP_REQUIRED (403);
    // succeeds right inside 300s (295s ago).
    await expect(
      vn.query(vn.admin, 'hr.preboarding.invite.get', { inviteId: inv.inviteId }, asUser(vn.admin)),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });

    const nowS = Math.floor(Date.now() / 1000);
    await expect(
      vn.query(vn.admin, 'hr.preboarding.invite.get', { inviteId: inv.inviteId }, asMfa(vn.admin, nowS - 305)),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });

    const detail = await vn.query<HrPreboardingInviteDetail>(
      vn.admin,
      'hr.preboarding.invite.get',
      { inviteId: inv.inviteId },
      asMfa(vn.admin, nowS - 295),
    );
    expect(detail.nationalId).toBe('079088007766');
    expect(detail.taxCode).toBe('0987654321');
    expect(detail.bankAccount).toBe('0071005556667');

    // Member & viewer receive FORBIDDEN (403) on all preboarding commands and queries.
    for (const denied of [vn.member, vn.viewer]) {
      await expect(
        vn.exec(denied, 'hr.preboarding.invite.create', {
          employeeId: emp.employeeId,
          inviteKind: 'employee_self_onboarding',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(vn.query(denied, 'hr.preboarding.invite.list', {})).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
      await expect(
        vn.query(denied, 'hr.preboarding.invite.get', { inviteId: inv.inviteId }, asMfa(denied)),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        vn.exec(denied, 'hr.preboarding.invite.approve', { inviteId: inv.inviteId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        vn.exec(denied, 'hr.preboarding.invite.reject', { inviteId: inv.inviteId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        vn.exec(denied, 'hr.preboarding.invite.revoke', { inviteId: inv.inviteId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    // Only after human approve does payroll_employee receive the staged fields.
    await vn.exec<HrPreboardingInviteApproveResult>(vn.admin, 'hr.preboarding.invite.approve', {
      inviteId: inv.inviteId,
    });
    const empAfterApprove = await vn.query<HrEmployee>(
      vn.owner,
      'hr.payroll.employee.get',
      { employeeId: emp.employeeId },
      asMfa(vn.owner),
    );
    expect(empAfterApprove.identityNumber).toBe('079088007766');
    expect(empAfterApprove.taxCode).toBe('0987654321');
    expect(empAfterApprove.accountNumber).toBe('0071005556667');
  });

  // ---------------------------------------------------------------------------
  // 7. Ly deterministic checks, PayrollPromptLeakError & content-free Vy watches
  // ---------------------------------------------------------------------------
  it('enforces Ly llmCost: 0 deterministic AI-off parity, E1..En/C1..Cn PayrollPromptLeakError guard, and content-free deduplicated Vy watches', async () => {
    const gl = await setupOrg({ global: true, currency: 'USD', name: 'Org Ly & Vy Global' });
    const http = makeHttp(gl);

    // Employee 1: has Gov ID + Tax ID, missing ONLY bank payout -> covered by Stage 40
    // global-payroll-missing-payout-details once a payroll run is open, so Stage 41 MUST NOT duplicate it!
    const empBankOnly = await gl.exec<HrWritten>(gl.owner, 'hr.payroll.employee.add', {
      displayName: 'Alice BankOnly SecretName',
      identityNumber: 'US-DL-112233',
      taxCode: 'US-TIN-112233',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '6000',
      },
    });
    expect(empBankOnly.employeeId).toBeTruthy();
    await gl.exec<HrRunWritten>(gl.owner, 'hr.payroll.run.open', { month: '2026-10' });

    const feedBankOnly = zHrActionFeedResult.parse(
      await gl.query<HrActionFeedResult>(gl.owner, 'hr.action_feed', { windowDays: 30 }),
    );
    expect(feedBankOnly.llmCost).toBe(0);
    expect(feedBankOnly.items.find((i) => i.id === 'global-payroll-missing-payout-details')).toMatchObject({
      count: 1,
    });
    expect(feedBankOnly.items.some((i) => i.id === 'hr-onboarding-missing-payroll-fields')).toBe(false);

    // Employee 2: missing identityNumber & taxCode (non-bank blocker) + stale pending invite + submitted invite.
    const empBlocker = await gl.exec<HrWritten>(gl.owner, 'hr.payroll.employee.add', {
      displayName: 'Bob Blocker SecretName',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '5200',
      },
    });
    const invPending = await gl.exec<HrPreboardingInviteCreated>(gl.owner, 'hr.preboarding.invite.create', {
      employeeId: empBlocker.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['nationalId'],
      expiresInHours: 24 * 10,
    });
    await withAdmin((c) =>
      c.query(`UPDATE ludy_hr.preboarding_invite SET created_at = NOW() - interval '4 days' WHERE org_id = $1 AND id = $2`, [
        gl.orgId,
        invPending.inviteId,
      ]),
    );
    const invSubmitted = await gl.exec<HrPreboardingInviteCreated>(gl.owner, 'hr.preboarding.invite.create', {
      employeeId: empBlocker.employeeId,
      inviteKind: 'employee_self_onboarding',
    });
    expect(
      (
        await http.request('/api/hr/preboarding/submit', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            token: invSubmitted.token,
            displayName: 'Bob Blocker SecretName',
            pdplConsentAccepted: true,
            pdplNoticeVersion: HR_PREBOARDING_GLOBAL_PRIVACY_NOTICE_VERSION,
            nationalId: 'US-PASS-4455',
            taxCode: 'US-TIN-4455',
            bankName: 'Mercury Bank',
            bankRoutingCode: '021000021',
            bankAccount: '9988776655',
          }),
        })
      ).status,
    ).toBe(200);

    // Vy watches: content-free, llmCost: 0, exact hrefs, hidden from member & viewer (action_feed access: ALL).
    const feed = zHrActionFeedResult.parse(
      await gl.query<HrActionFeedResult>(gl.owner, 'hr.action_feed', { windowDays: 30 }),
    );
    expect(feed.llmCost).toBe(0);
    expect(feed.items.find((i) => i.id === 'hr-onboarding-missing-payroll-fields')).toMatchObject({
      id: 'hr-onboarding-missing-payroll-fields',
      href: '/hr/employees?missing=payroll_blocking',
      count: 1,
    });
    expect(feed.items.find((i) => i.id === 'hr-self-onboarding-pending-review')).toMatchObject({
      id: 'hr-self-onboarding-pending-review',
      href: '/hr/employees?onboarding=submitted',
      count: 1,
    });
    const feedJson = JSON.stringify(feed);
    expect(feedJson).not.toContain('Alice BankOnly SecretName');
    expect(feedJson).not.toContain('Bob Blocker SecretName');
    expect(feedJson).not.toContain('US-PASS-4455');
    expect(feedJson).not.toContain('9988776655');
    expect(feedJson).not.toContain('6000');
    expect(feedJson).not.toContain('5200');

    for (const nonAdmin of [gl.member, gl.viewer]) {
      const nonAdminFeed = zHrActionFeedResult.parse(
        await gl.query<HrActionFeedResult>(nonAdmin, 'hr.action_feed', { windowDays: 30 }),
      );
      expect(nonAdminFeed.items.some((i) => i.id === 'hr-onboarding-missing-payroll-fields')).toBe(false);
      expect(nonAdminFeed.items.some((i) => i.id === 'hr-self-onboarding-pending-review')).toBe(false);
    }

    // Ly deterministic checks: llmCost: 0, 100% AI-off parity across reader:null, aiStopped, and aiBudgetSpent.
    const makePorts = (actorId: string, isStopped = false): HrPreboardingAiPorts => ({
      readSource: (ask) => gl.query<HrPreboardingAiSource>(actorId, 'hr.preboarding.ai_readiness_source', ask),
      recordAudit: (auditInput) => gl.exec(actorId, 'hr.preboarding.ai_readiness', auditInput),
      isAiStopped: async () => isStopped,
    });

    const noopMeter = { admit: async () => {}, record: async () => {} };
    let capturedPrompt = '';
    const activeReader = {
      hrPreboardingReadiness: async (
        promptInput: Parameters<typeof runPreboardingReadiness>[0],
        opts: Parameters<typeof runPreboardingReadiness>[1],
      ) =>
        runPreboardingReadiness(promptInput, {
          ...opts,
          generate: async ({ prompt }) =>
            metered('hr.preboarding_readiness', async () => {
              capturedPrompt = prompt;
              return {
                output: {
                  summary: 'E1 needs onboarding fields; C1 awaits HR approval and C2 needs follow-up.',
                  highlights: ['E1 has missing fields.'],
                  nextActions: ['HR reviews C1.'],
                },
                usage: { inputTokens: 40, outputTokens: 20 },
              };
            }),
        }),
    };

    const deterministicNoReader = zHrPreboardingAiReadinessResult.parse(
      await checkHrPreboardingWithLy(
        hrPreboardingAi(null, new DraftBudget()),
        makePorts(gl.admin, false),
        rt,
        gl.orgId,
        asUser(gl.admin),
        { language: 'en' },
        noopMeter,
      ),
    );
    const deterministicStopped = zHrPreboardingAiReadinessResult.parse(
      await checkHrPreboardingWithLy(
        hrPreboardingAi(activeReader, new DraftBudget()),
        makePorts(gl.admin, true),
        rt,
        gl.orgId,
        asUser(gl.admin),
        { language: 'en' },
        noopMeter,
      ),
    );
    const deterministicBudgetSpent = zHrPreboardingAiReadinessResult.parse(
      await checkHrPreboardingWithLy(
        hrPreboardingAi(activeReader, new DraftBudget()),
        makePorts(gl.admin, false),
        rt,
        gl.orgId,
        asUser(gl.admin),
        { language: 'en' },
        {
          admit: async () => {
            throw new AiBudgetExhaustedError('org', null);
          },
          record: async () => {},
        },
      ),
    );

    expect(deterministicNoReader.status).toBe('off');
    expect(deterministicNoReader.humanApprovalRequired).toBe(true);
    expect(deterministicNoReader.localizationPack).toBe('global');
    expect(deterministicNoReader.checks?.map((c) => ({ code: c.code, count: c.count, llmCost: c.llmCost }))).toEqual([
      { code: 'onboarding_payroll_blockers', count: 2, llmCost: 0 },
      { code: 'self_onboarding_ready_for_approval', count: 1, llmCost: 0 },
      { code: 'self_onboarding_link_expiring', count: 1, llmCost: 0 },
    ]);
    expect(deterministicStopped.status).toBe('off');
    expect(deterministicStopped.usedAi).toBe(false);
    expect(deterministicStopped.checks).toEqual(deterministicNoReader.checks);
    expect(deterministicBudgetSpent.status).toBe('budget');
    expect(deterministicBudgetSpent.checks).toEqual(deterministicNoReader.checks);
    expect(deterministicNoReader.summary).not.toMatch(/BHXH|CCCD|PDPL|Mau 08|Mẫu 08|VND/);

    // Metered AI-on prompt strictly uses E1..En / C1..Cn aliases with zero raw names, PII, or VN statutory terms.
    const aiOn = zHrPreboardingAiReadinessResult.parse(
      await checkHrPreboardingWithLy(
        hrPreboardingAi(activeReader, new DraftBudget()),
        makePorts(gl.admin, false),
        rt,
        gl.orgId,
        asUser(gl.admin),
        { language: 'en' },
        noopMeter,
      ),
    );
    expect(aiOn.status).toBe('used');
    expect(aiOn.checks).toEqual(deterministicNoReader.checks);
    expect(capturedPrompt).toContain('E1 | completeness=');
    expect(capturedPrompt).not.toContain('Bob Blocker SecretName');
    expect(capturedPrompt).not.toContain('Alice BankOnly SecretName');
    expect(capturedPrompt).not.toContain('US-PASS-4455');
    expect(capturedPrompt).not.toContain('9988776655');
    expect(capturedPrompt).not.toMatch(/BHXH|CCCD|MST|PDPL|Mau 08|Mẫu 08/);

    // Verify hr.preboarding.ai_readiness_source emits strict C1..Cn & E1..En aliases and populates forbiddenNames.
    const sourceData = await gl.query<HrPreboardingAiSource>(gl.owner, 'hr.preboarding.ai_readiness_source', {
      language: 'en',
    });
    expect(sourceData.invites.every((item) => /^C[1-9]\d*$/.test(item.alias))).toBe(true);
    expect((sourceData.employees ?? []).every((emp) => /^E[1-9]\d*$/.test(emp.alias))).toBe(true);
    expect(sourceData.forbiddenNames).toContain('Bob Blocker SecretName');

    // Direct runPreboardingReadiness PayrollPromptLeakError guard: blocks raw names / extra PII BEFORE calling model!
    const generateSpy = vi.fn();
    await expect(
      runPreboardingReadiness(
        {
          language: 'en',
          todayVn: '2026-12-24',
          localizationPack: 'global',
          counts: {
            totalInvites: 1,
            totalMatchingInvites: 1,
            readyToApproveCount: 1,
            submittedIncompleteCount: 0,
            pendingCount: 0,
            approvedCount: 0,
            expiredCount: 0,
            rejectedOrRevokedCount: 0,
            missingCccdCount: 0,
            missingTaxIdCount: 0,
            missingBankCount: 0,
            missingInsuranceCount: 0,
            missingConsentCount: 0,
            expiresSoonCount: 0,
          },
          invites: [
            {
              alias: 'Bob Blocker SecretName',
              status: 'submitted',
              expectedStartDate: null,
              daysUntilStart: null,
              missingCccd: false,
              missingTaxId: false,
              missingBank: false,
              missingInsurance: false,
              missingConsent: false,
              ocrPending: false,
              expiresSoon: false,
              readyToApprove: true,
              dependentsCount: 0,
            },
          ],
          employees: [],
        },
        { forbidden: ['Bob Blocker SecretName'], generate: generateSpy },
      ),
    ).rejects.toThrow(PayrollPromptLeakError);

    await expect(
      runPreboardingReadiness(
        {
          language: 'en',
          todayVn: '2026-12-24',
          localizationPack: 'global',
          counts: {
            totalInvites: 1,
            totalMatchingInvites: 1,
            readyToApproveCount: 1,
            submittedIncompleteCount: 0,
            pendingCount: 0,
            approvedCount: 0,
            expiredCount: 0,
            rejectedOrRevokedCount: 0,
            missingCccdCount: 0,
            missingTaxIdCount: 0,
            missingBankCount: 0,
            missingInsuranceCount: 0,
            missingConsentCount: 0,
            expiresSoonCount: 0,
          },
          invites: [
            {
              alias: 'C1',
              status: 'submitted',
              expectedStartDate: null,
              daysUntilStart: null,
              missingCccd: false,
              missingTaxId: false,
              missingBank: false,
              missingInsurance: false,
              missingConsent: false,
              ocrPending: false,
              expiresSoon: false,
              readyToApprove: true,
              dependentsCount: 0,
              displayName: 'Leaked Name',
            } as unknown as HrPreboardingReadinessItemFact,
          ],
          employees: [],
        },
        { forbidden: ['Leaked Name'], generate: generateSpy },
      ),
    ).rejects.toThrow(PayrollPromptLeakError);
    expect(generateSpy).not.toHaveBeenCalled();

    // Member & viewer denied FORBIDDEN (403) on Ly readiness source and orchestrator.
    for (const denied of [gl.member, gl.viewer]) {
      await expect(
        checkHrPreboardingWithLy(
          hrPreboardingAi(null, new DraftBudget()),
          makePorts(denied, false),
          rt,
          gl.orgId,
          asUser(denied),
          { language: 'en' },
          noopMeter,
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }
  });
});
