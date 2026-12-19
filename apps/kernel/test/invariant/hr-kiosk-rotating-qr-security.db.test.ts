// SPDX-License-Identifier: AGPL-3.0-only
// Stage 38B Slice 5 (S38B-5, #10098, docs/plan/payroll.md section 37):
// Self-contained PostgreSQL 17 + Hono HTTP security invariant suite for Wave 2 Kiosk PIN,
// Rotating Branch QR, Paired Kiosk HTTP Edge, Offline Approval & Ly/Vy determinism:
// 1. Rotating HMAC-SHA256 QR: accepts step in {now-1, now, now+1}, rejects expired (now-2, now+2),
//    tampered MAC, wrong org, wrong legal entity, and rotated-away secrets; auto-stamps
//    work_location_id and qr_mode = 'rotating'; enforces same-branch check-out.
// 2. MACHINERY zero grants & tenant RLS hardening: ludy_tenant / ludy_app / mcp_* / member_vy
//    have zero table privileges on ludy_hr.branch_qr_secret and ludy_hr.employee_kiosk_pin;
//    kiosk_device and kiosk_offline_punch enforce cross-org/cross-entity RLS, mcp_sealed_closed,
//    member_vy_sealed_closed, DELETE false, offline-punch tenant INSERT false, and pg_proc hardening.
// 3. Paired Kiosk HTTP edge (/api/hr/kiosk/*): opaque 404 for invalid/missing/revoked/archived-branch/
//    hr-disabled/unentitled tokens; no-store/no-referrer/nosniff/noindex headers; query token rejection
//    (400); rate limits (429); zero PII/names/salaries/directory in every response; scrypt 5-fail/15m
//    lockout; ended & erased employee refusal; org_purge cleans all 4 Stage 38B tables.
// 4. Offline queue & approval: offline-sync idempotency on duplicate clientPunchId, zero direct
//    attendance_log writes, branch-manager RBAC fail-closed across branches, self-approval refusal,
//    frozen timesheet (409) & approved/locked payroll run (409) refusal.
// 5. Ly & Vy invariants: all 4 deterministic kiosk anomaly rules work with AI off (llmCost: 0),
//    pseudonymized E1..En / K1..Kn prompt-leak guard passes & refuses on PayrollPromptLeakError,
//    and zero autonomous database mutations occur.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PayrollPromptLeakError, reviewAttendanceAnomalies } from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrActionFeedResult,
  HrAttendanceAnomaliesSnapshot,
  HrAttendanceLogView,
  HrKioskDevicePairResult,
  HrKioskEdgeOfflineSyncResult,
  HrKioskEdgePunchResult,
  HrKioskEdgeQrResult,
  HrKioskEdgeStatusResult,
  HrKioskOfflinePunchDecideResult,
  HrKioskOfflinePunchListResult,
  HrRotatingQrTokenView,
  HrRunWritten,
  HrShiftTemplateView,
  HrTimesheetPeriodLockResult,
  HrTimesheetPeriodPublishResult,
  HrWorkLocationView,
  HrWritten,
  LegalEntity,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { hashKioskDeviceToken, hrCommands, hrQueries } from '@ludy/mod-hr';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { generateAttendanceAnomaliesBrief } from '../../src/attendance-coworker-ai.ts';
import type { AuthUser } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { RateLimiter } from '../../src/rate-limit.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbPool,
  createRawPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
  };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CANARY_EMP_Q1 = 'Nguyen Van CanaryKioskQ1';
const CANARY_EMP_Q7 = 'Tran Thi CanaryKioskQ7';
const CANARY_EMP_C = 'Le Minh CanaryKioskC';
const CANARY_EMP_MGR = 'Pham Quoc CanaryMgrQ1';
const CANARY_EMP_ENDED = 'Vo Thi CanaryEnded';
const CANARY_EMP_ERASED = 'Do Van CanaryErased';
const CANARY_WAGE_Q1 = '18750000';
const CANARY_WAGE_Q7 = '14250000';
const CANARY_DEVICE_Q1 = 'Kiosk Canary Quay Q1 Secret';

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

function vietnamDateNow(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function vietnamHourNow(): number {
  return Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Ho_Chi_Minh',
      hour: '2-digit',
      hour12: false,
    }).format(new Date()),
  );
}

function expectKioskSecurityHeaders(res: Response): void {
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
}

function assertKioskResponseZeroPii(label: string, payload: unknown): void {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
  expect(serialized, `${label} leaked canary employee name`).not.toMatch(
    /CanaryKioskQ1|CanaryKioskQ7|CanaryKioskC|CanaryMgrQ1|CanaryEnded|CanaryErased/i,
  );
  expect(serialized, `${label} leaked canary salary or wage`).not.toMatch(
    /18750000|14250000|18[.,]750[.,]000|14[.,]250[.,]000|\bbaseWage\b|\bbase_wage\b|\bsalary\b|\bemployees\b/i,
  );
  expect(serialized, `${label} leaked employee directory or secret hash`).not.toMatch(
    /\bemployeeName\b|\bdisplayName\b|\bdisplay_name\b|\bpin_hash\b|\bpin_salt\b|\bhmac_key\b|\btoken_sha256\b/i,
  );
}

function forgeRotatingQrToken(args: {
  hmacKey: Buffer;
  orgId: string;
  legalEntityId: string;
  workLocationId: string | null;
  secretId: string;
  step: number;
}): string {
  const payload = `lqr1:${args.orgId}:${args.legalEntityId}:${args.workLocationId ?? ''}:${args.secretId}:${args.step}`;
  const mac = createHmac('sha256', args.hmacKey).update(payload).digest('hex').slice(0, 32);
  return `lqr1.${args.secretId}.${args.step}.${mac}`;
}

suite('HR Stage 38B S38B-5 Kiosk PIN, Rotating QR, Offline Approval & Cross-Channel Security Invariants (#10098)', () => {
  const dbName = `ludy_inv_hr38b5_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  let http: ReturnType<typeof createHttpApp>;
  let httpUnentitled: ReturnType<typeof createHttpApp>;
  let httpTightLimits: ReturnType<typeof createHttpApp>;

  const store = new MemoryStore();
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

  async function withTenantCtx<T>(
    ctxObj: Record<string, unknown>,
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await adminPool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      await client.query(`SELECT ludy_kernel.ctx_write($1::jsonb)`, [JSON.stringify(ctxObj)]);
      await client.query(`SET LOCAL ROLE ${dbIds.role('tenant')}`);
      const out = await fn(client);
      await client.query('ROLLBACK');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {
        broken = true;
      });
      throw err;
    } finally {
      client.release(broken);
    }
  }

  async function expectSqlRejects(
    client: pg.PoolClient,
    sqlText: string,
    params: readonly unknown[],
    expectedCode: string,
    label?: string,
  ): Promise<void> {
    await client.query('SAVEPOINT inv_sp');
    try {
      await expect(client.query(sqlText, [...params]), label).rejects.toMatchObject({ code: expectedCode });
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT inv_sp');
      await client.query('RELEASE SAVEPOINT inv_sp');
    }
  }

  function kioskPost(
    app: ReturnType<typeof createHttpApp>,
    path: string,
    opts: { token?: string; body?: unknown; ip?: string } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (opts.token) headers['x-ludy-kiosk-token'] = opts.token;
    if (opts.ip) headers['x-forwarded-for'] = opts.ip;
    return Promise.resolve(
      app.request(path, {
        method: 'POST',
        headers,
        body: opts.body === undefined ? '{}' : JSON.stringify(opts.body),
      }),
    );
  }

  async function setupOrg(label: string) {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr38b5-inv',
        subject: `${label}-${role}-${tag}`,
        email: `${label}-${role}-${tag}@hr38b5.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep');
    const admin = await person('admin', 'Quan Tri Nhan Su');
    const mgrQ1 = await person('mgrq1', CANARY_EMP_MGR);
    const mgrQ7 = await person('mgrq7', 'Quan Ly Quan 7');
    const staffA = await person('staffa', CANARY_EMP_Q1);
    const staffB = await person('staffb', CANARY_EMP_Q7);
    const staffC = await person('staffc', CANARY_EMP_C);
    const staffEnded = await person('ended', CANARY_EMP_ENDED);
    const staffErased = await person('erased', CANARY_EMP_ERASED);
    const viewer = await person('viewer', 'Nguoi Xem');

    const { orgId, slug } = await createOrg(rt, asUser(owner), `Cty Inv38B5 ${label} ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'member'),
              ($1, $7, 'member'),
              ($1, $8, 'member'),
              ($1, $9, 'member'),
              ($1, $10, 'viewer')`,
      [orgId, admin, mgrQ1, mgrQ7, staffA, staffB, staffC, staffEnded, staffErased, viewer],
    );

    const leDefault = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });

    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    const addEmp = async (
      displayName: string,
      userId: string,
      opts: { homeLocationId?: string; baseWage?: string; legalEntityId?: string } = {},
    ) => {
      const { employeeId } = await exec<HrWritten>(
        owner,
        'hr.payroll.employee.add',
        {
          displayName,
          jobTitle: 'Nhan vien cua hang',
          ...(opts.legalEntityId ? { legalEntityId: opts.legalEntityId } : {}),
          ...(opts.homeLocationId ? { homeLocationId: opts.homeLocationId } : {}),
          employment: {
            effectiveFrom: '2026-01-01',
            contractType: 'indefinite',
            region: 'I',
            baseWage: opts.baseWage ?? CANARY_WAGE_Q1,
          },
        },
        asMfa(owner),
      );
      await exec(owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(owner));
      return employeeId as string;
    };

    return {
      orgId,
      slug,
      leDefault,
      owner,
      admin,
      mgrQ1,
      mgrQ7,
      staffA,
      staffB,
      staffC,
      staffEnded,
      staffErased,
      viewer,
      exec,
      query,
      addEmp,
    };
  }

  beforeAll(async () => {
    const rootClient = new pg.Client({ connectionString: ADMIN as string });
    await rootClient.connect();
    await rootClient.query(`CREATE DATABASE ${dbName}`);
    await rootClient.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' },
      dbIds,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.role('app');
    appUrl.password = 'test-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds.role('worker');
    workerUrl.password = 'test-worker-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 4 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 8 }, dbIds);
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, dbIds);

    const baseConfig = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: 'test-only-jwt-secret-for-hr-kiosk-invariants-0123456789',
      AUTH_ISSUER: 'ludy-auth',
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      PUBLIC_URL: 'http://localhost:8080/',
    });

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
      readAuditKey: randomBytes(32),
    }).register({
      commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });

    const dummyAuth = async (): Promise<AuthUser> => {
      throw new Error('unexpected session auth call on public kiosk edge');
    };
    http = createHttpApp({
      config: baseConfig,
      runtime: rt,
      store,
      authenticate: dummyAuth,
      pool: appPool,
      aiEnabled: false,
      billing: { entitlements: async () => ['hr'] },
    });
    httpUnentitled = createHttpApp({
      config: baseConfig,
      runtime: rt,
      store,
      authenticate: dummyAuth,
      pool: appPool,
      aiEnabled: false,
      billing: { entitlements: async () => [] },
    });
    httpTightLimits = createHttpApp({
      config: baseConfig,
      runtime: rt,
      store,
      authenticate: dummyAuth,
      pool: appPool,
      aiEnabled: false,
      billing: { entitlements: async () => ['hr'] },
      kioskLimits: {
        punchIp: new RateLimiter({ perMinute: 1 }),
        punchDevice: new RateLimiter({ perMinute: 1 }),
        offlineSyncIp: new RateLimiter({ perMinute: 1 }),
        offlineSyncDevice: new RateLimiter({ perMinute: 1 }),
      },
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    const rootClient = new pg.Client({ connectionString: ADMIN });
    await rootClient.connect();
    await rootClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootClient.end();
  });

  it('enforces rotating QR +/-1 step skew, rejects expired/tampered/wrong-org/wrong-entity/rotated-away secrets, and auto-stamps branch', async () => {
    const orgA = await setupOrg('qr-a');
    const orgB = await setupOrg('qr-b');

    const { id: leAOther } = await orgA.exec<LegalEntity>(
      orgA.owner,
      'kernel.legal_entity.create',
      { name: 'Cong Ty Thanh Vien Khac', kind: 'branch', taxCode: null, parentId: orgA.leDefault },
      asMfa(orgA.owner),
    );

    const locQ1 = await orgA.exec<HrWorkLocationView>(orgA.owner, 'hr.workLocation.create', {
      legalEntityId: orgA.leDefault,
      code: 'CN_Q1',
      name: 'Chi nhanh Quan 1',
      managerUserId: orgA.mgrQ1,
    });
    const locQ7 = await orgA.exec<HrWorkLocationView>(orgA.owner, 'hr.workLocation.create', {
      legalEntityId: orgA.leDefault,
      code: 'CN_Q7',
      name: 'Chi nhanh Quan 7',
      managerUserId: orgA.mgrQ7,
    });

    await orgA.addEmp(CANARY_EMP_Q1, orgA.staffA, { homeLocationId: locQ1.id, legalEntityId: orgA.leDefault });
    await orgA.addEmp(CANARY_EMP_C, orgA.staffC, { homeLocationId: locQ1.id, legalEntityId: orgA.leDefault });
    await orgA.addEmp('Nhan vien LE Khac', orgA.staffB, { legalEntityId: leAOther });
    await orgB.addEmp('Nhan vien Org B', orgB.staffA);

    const qrQ1 = await orgA.exec<HrRotatingQrTokenView>(orgA.mgrQ1, 'hr.attendance.qr.rotating.get', {
      workLocationId: locQ1.id,
    });
    const qrQ7 = await orgA.exec<HrRotatingQrTokenView>(orgA.mgrQ7, 'hr.attendance.qr.rotating.get', {
      workLocationId: locQ7.id,
    });

    // Secret key material must never appear in the RPC response
    expect('hmacKey' in qrQ1).toBe(false);
    expect('hmac_key' in qrQ1).toBe(false);
    expect(qrQ1.token.startsWith(`lqr1.${qrQ1.secretId}.${qrQ1.step}.`)).toBe(true);

    const secretRow = (
      await adminPool.query<{ hmac_key: Buffer }>(
        `SELECT hmac_key FROM ludy_hr.branch_qr_secret WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, qrQ1.secretId],
      )
    ).rows[0]!;

    const makeStepToken = (step: number, override?: { orgId?: string; legalEntityId?: string }) =>
      forgeRotatingQrToken({
        hmacKey: secretRow.hmac_key,
        orgId: override?.orgId ?? orgA.orgId,
        legalEntityId: override?.legalEntityId ?? orgA.leDefault,
        workLocationId: locQ1.id,
        secretId: qrQ1.secretId,
        step,
      });

    const verifyResults = await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.staffA, role: 'member', le_scope: ['*'], flags: [] },
      async (client) => {
        // Compute current step from Postgres transaction clock (now() is constant within this tx)
        // so +/-1 step skew assertions never flake across a 30-second boundary.
        const curStep = Number(
          (
            await client.query<{ cur_step: string }>(
              `SELECT floor(extract(epoch from now()) / $1::integer)::bigint::text AS cur_step`,
              [qrQ1.rotationSeconds],
            )
          ).rows[0]!.cur_step,
        );
        const currToken = makeStepToken(curStep);
        const tamperedToken = `${currToken.slice(0, -1)}${currToken.endsWith('0') ? '1' : '0'}`;

        const verify = async (orgId: string, leId: string, token: string) =>
          (
            await client.query<{ valid: boolean; work_location_id: string | null }>(
              `SELECT valid, work_location_id FROM ludy_hr.verify_rotating_attendance_qr($1::uuid, $2::uuid, $3::text)`,
              [orgId, leId, token],
            )
          ).rows[0]!;

        return {
          prev: await verify(orgA.orgId, orgA.leDefault, makeStepToken(curStep - 1)),
          curr: await verify(orgA.orgId, orgA.leDefault, currToken),
          next: await verify(orgA.orgId, orgA.leDefault, makeStepToken(curStep + 1)),
          expiredOld: await verify(orgA.orgId, orgA.leDefault, makeStepToken(curStep - 2)),
          expiredFuture: await verify(orgA.orgId, orgA.leDefault, makeStepToken(curStep + 2)),
          tampered: await verify(orgA.orgId, orgA.leDefault, tamperedToken),
          wrongEntity: await verify(orgA.orgId, leAOther, currToken),
          wrongEntityForged: await verify(orgA.orgId, orgA.leDefault, makeStepToken(curStep, { legalEntityId: leAOther })),
          wrongOrgForged: await verify(orgA.orgId, orgA.leDefault, makeStepToken(curStep, { orgId: orgB.orgId })),
        };
      },
    );

    expect(verifyResults.prev).toEqual({ valid: true, work_location_id: locQ1.id });
    expect(verifyResults.curr).toEqual({ valid: true, work_location_id: locQ1.id });
    expect(verifyResults.next).toEqual({ valid: true, work_location_id: locQ1.id });
    expect(verifyResults.expiredOld.valid).toBe(false);
    expect(verifyResults.expiredFuture.valid).toBe(false);
    expect(verifyResults.tampered.valid).toBe(false);
    expect(verifyResults.wrongEntity.valid).toBe(false);
    expect(verifyResults.wrongEntityForged.valid).toBe(false);
    expect(verifyResults.wrongOrgForged.valid).toBe(false);

    // Wrong-org and wrong-entity employees cannot check in with orgA/leDefault rotating QR
    await expect(
      orgB.exec(orgB.staffA, 'hr.self.attendance.check_in', { method: 'qr', qrToken: qrQ1.token }),
    ).rejects.toMatchObject({ status: 400, code: 'HR_ATTENDANCE_QR_INVALID' });
    await expect(
      orgA.exec(orgA.staffB, 'hr.self.attendance.check_in', { method: 'qr', qrToken: qrQ1.token }),
    ).rejects.toMatchObject({ status: 400, code: 'HR_ATTENDANCE_QR_INVALID' });

    // Valid rotating QR check-in auto-stamps workLocationId and qrMode = 'rotating'
    const checkIn = await orgA.exec<HrAttendanceLogView>(orgA.staffA, 'hr.self.attendance.check_in', {
      method: 'qr',
      qrToken: qrQ1.token,
    });
    expect(checkIn.checkInMethod).toBe('qr');
    expect(checkIn.workLocationId).toBe(locQ1.id);
    expect(checkIn.qrMode).toBe('rotating');
    expect(checkIn.offlineQueued).toBe(false);

    // Cross-branch check-out with Q7 QR is rejected; same-branch Q1 QR succeeds
    await expect(
      orgA.exec(orgA.staffA, 'hr.self.attendance.check_out', { qrToken: qrQ7.token }),
    ).rejects.toMatchObject({ status: 400, code: 'HR_ATTENDANCE_QR_INVALID' });
    const checkOut = await orgA.exec<HrAttendanceLogView>(orgA.staffA, 'hr.self.attendance.check_out', {
      qrToken: qrQ1.token,
    });
    expect(checkOut.checkedOutAt).not.toBeNull();
    expect(checkOut.qrMode).toBe('rotating');

    // Rotating the secret immediately invalidates the old secret's token
    const rotated = await orgA.exec<HrRotatingQrTokenView>(orgA.mgrQ1, 'hr.attendance.qr.rotating.rotate', {
      workLocationId: locQ1.id,
      rotationSeconds: 60,
    });
    expect(rotated.secretId).not.toBe(qrQ1.secretId);
    await expect(
      orgA.exec(orgA.staffC, 'hr.self.attendance.check_in', { method: 'qr', qrToken: qrQ1.token }),
    ).rejects.toMatchObject({ status: 400, code: 'HR_ATTENDANCE_QR_INVALID' });
  }, 180_000);

  it('enforces MACHINERY zero grants, cross-org/cross-entity/sealed RLS, DELETE false, and pg_proc hardening', async () => {
    const orgA = await setupOrg('rls-a');
    const orgB = await setupOrg('rls-b');

    const { id: leAOther } = await orgA.exec<LegalEntity>(
      orgA.owner,
      'kernel.legal_entity.create',
      { name: 'Phap Nhan B', kind: 'branch', taxCode: null, parentId: orgA.leDefault },
      asMfa(orgA.owner),
    );

    const locA = await orgA.exec<HrWorkLocationView>(orgA.owner, 'hr.workLocation.create', {
      legalEntityId: orgA.leDefault,
      code: 'CN_A',
      name: 'Chi nhanh A',
      managerUserId: orgA.mgrQ1,
    });
    const empA = await orgA.addEmp(CANARY_EMP_Q1, orgA.staffA, { homeLocationId: locA.id });
    await orgA.exec<HrRotatingQrTokenView>(orgA.owner, 'hr.attendance.qr.rotating.get', {
      workLocationId: locA.id,
    });
    const devA = await orgA.exec<HrKioskDevicePairResult>(orgA.owner, 'hr.kiosk.device.pair', {
      workLocationId: locA.id,
      deviceName: 'Kiosk RLS A',
    });
    await orgA.exec(orgA.owner, 'hr.kiosk.pin.set', { employeeId: empA, kioskCode: 'RLS01', pin: '135790' });

    // Enqueue 1 offline punch via HTTP edge so kiosk_offline_punch has live data
    const syncRes = await kioskPost(http, '/api/hr/kiosk/offline-sync', {
      token: devA.token,
      body: {
        items: [
          {
            clientPunchId: 'rls-offline-1',
            kioskCode: 'RLS01',
            pin: '135790',
            action: 'check_in',
            deviceRecordedAt: '2026-08-15T08:00:00+07:00',
          },
        ],
      },
    });
    expect(syncRes.status).toBe(200);

    // 1. Catalog check: RLS enabled on all 4 Stage 38B tables and no login role owns them
    const rlsTables = ['branch_qr_secret', 'employee_kiosk_pin', 'kiosk_device', 'kiosk_offline_punch'];
    const rlsCatalog = await adminPool.query<{
      relname: string;
      relrowsecurity: boolean;
      owner_name: string;
    }>(
      `SELECT c.relname, c.relrowsecurity, pg_catalog.pg_get_userbyid(c.relowner) AS owner_name
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'ludy_hr' AND c.relname = ANY($1::text[])`,
      [rlsTables],
    );
    expect(rlsCatalog.rows).toHaveLength(4);
    const loginRoles = new Set(
      (['tenant', 'app', 'worker', 'prober', 'reporter', 'auth_reader'] as const).map((r) => dbIds.role(r)),
    );
    for (const row of rlsCatalog.rows) {
      expect(row.relrowsecurity, `${row.relname} RLS enabled`).toBe(true);
      expect(loginRoles.has(row.owner_name), `${row.relname} must not be owned by a login role`).toBe(false);
    }

    // 2. Catalog check: ZERO table privileges on MACHINERY tables for every non-owner role + PUBLIC
    const candidateRoles = (
      ['tenant', 'app', 'worker', 'prober', 'reporter', 'auth_reader', 'definer_tenant'] as const
    )
      .map((r) => dbIds.role(r))
      .filter((r) => dbIds.presentRoles.has(r));
    const machineryTables = ['ludy_hr.branch_qr_secret', 'ludy_hr.employee_kiosk_pin'];
    for (const tbl of machineryTables) {
      for (const roleName of [...candidateRoles, 'PUBLIC']) {
        for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const) {
          const hasPriv = (
            await adminPool.query<{ ok: boolean }>(
              roleName === 'PUBLIC'
                ? `SELECT pg_catalog.has_table_privilege('public', $1::regclass, $2::text) AS ok`
                : `SELECT pg_catalog.has_table_privilege($3::text, $1::regclass, $2::text) AS ok`,
              roleName === 'PUBLIC' ? [tbl, priv] : [tbl, priv, roleName],
            )
          ).rows[0]!.ok;
          expect(hasPriv, `${roleName} must NOT have ${priv} on ${tbl}`).toBe(false);
        }
      }
    }

    // 3. Catalog check: mcp_sealed_closed, member_vy_sealed_closed, DELETE false, offline_punch INSERT false
    const policies = await adminPool.query<{
      tablename: string;
      policyname: string;
      cmd: string;
      permissive: string;
      qual: string | null;
      with_check: string | null;
    }>(
      `SELECT tablename, policyname, cmd, permissive, qual, with_check
         FROM pg_catalog.pg_policies
        WHERE schemaname = 'ludy_hr'
          AND tablename IN ('kiosk_device', 'kiosk_offline_punch')`,
    );
    for (const tbl of ['kiosk_device', 'kiosk_offline_punch']) {
      const tblPols = policies.rows.filter((p) => p.tablename === tbl);
      expect(
        tblPols.some((p) => p.policyname === 'mcp_sealed_closed' && p.permissive === 'RESTRICTIVE'),
        `${tbl} mcp_sealed_closed restrictive policy`,
      ).toBe(true);
      expect(
        tblPols.some((p) => p.policyname === 'member_vy_sealed_closed' && p.permissive === 'RESTRICTIVE'),
        `${tbl} member_vy_sealed_closed restrictive policy`,
      ).toBe(true);
      const delPol = tblPols.find((p) => p.cmd === 'DELETE');
      expect(delPol?.qual, `${tbl} DELETE policy must be false`).toBe('false');
    }
    const insOfflinePol = policies.rows.find((p) => p.tablename === 'kiosk_offline_punch' && p.cmd === 'INSERT');
    expect(insOfflinePol?.with_check, 'kiosk_offline_punch INSERT policy must be false').toBe('false');

    // 4. Runtime direct SQL checks under ludy_app AND ludy_tenant (owner, cross-org, cross-entity, sealed actors)
    await expect(appPool.query(`SELECT * FROM ludy_hr.branch_qr_secret`)).rejects.toMatchObject({ code: '42501' });
    await expect(appPool.query(`SELECT * FROM ludy_hr.employee_kiosk_pin`)).rejects.toMatchObject({ code: '42501' });

    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        await expectSqlRejects(client, `SELECT * FROM ludy_hr.branch_qr_secret`, [], '42501', 'tenant select branch_qr_secret');
        await expectSqlRejects(client, `SELECT * FROM ludy_hr.employee_kiosk_pin`, [], '42501', 'tenant select employee_kiosk_pin');
        await expectSqlRejects(
          client,
          `DELETE FROM ludy_hr.kiosk_device WHERE id = $1`,
          [devA.device.id],
          '42501',
          'tenant delete kiosk_device',
        );
        await expectSqlRejects(
          client,
          `DELETE FROM ludy_hr.kiosk_offline_punch WHERE org_id = $1`,
          [orgA.orgId],
          '42501',
          'tenant delete kiosk_offline_punch',
        );
        await expectSqlRejects(
          client,
          `INSERT INTO ludy_hr.kiosk_offline_punch (org_id, legal_entity_id, kiosk_device_id, employee_id, client_punch_id, punch_kind, device_recorded_at)
           VALUES ($1, $2, $3, $4, 'forged-insert', 'check_in', now())`,
          [orgA.orgId, orgA.leDefault, devA.device.id, empA],
          '42501',
          'tenant direct insert kiosk_offline_punch',
        );
      },
    );

    // Cross-org isolation: orgB sees 0 rows in kiosk_device and kiosk_offline_punch
    await withTenantCtx(
      { v: 1, org: orgB.orgId, actor: 'user', user: orgB.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        const d = await client.query(`SELECT id FROM ludy_hr.kiosk_device`);
        const p = await client.query(`SELECT id FROM ludy_hr.kiosk_offline_punch`);
        expect(d.rowCount).toBe(0);
        expect(p.rowCount).toBe(0);
      },
    );

    // Cross-entity isolation: orgA scoped to leAOther sees 0 rows from leDefault
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.owner, role: 'owner', le_scope: [leAOther], flags: [] },
      async (client) => {
        const d = await client.query(`SELECT id FROM ludy_hr.kiosk_device`);
        const p = await client.query(`SELECT id FROM ludy_hr.kiosk_offline_punch`);
        expect(d.rowCount).toBe(0);
        expect(p.rowCount).toBe(0);
      },
    );

    // Sealed actor isolation: exercise both canonical MCP contexts AND actor='user'+role='owner' with
    // kind in {mcp_company, mcp_tool, mcp_engage_write, member_vy} so the RESTRICTIVE mcp_sealed_closed
    // and member_vy_sealed_closed policies are proven to be what blocks access (not merely actor_type='user').
    const sealedContexts: ReadonlyArray<{ label: string; ctx: Record<string, unknown> }> = [
      ...(['mcp_company', 'mcp_tool', 'mcp_engage_write'] as const).flatMap((kind) => [
        {
          label: `canonical-mcp:${kind}`,
          ctx: {
            v: 1,
            org: orgA.orgId,
            actor: 'mcp',
            user: null,
            grantor: orgA.owner,
            role: 'admin',
            max_risk: 'R0',
            tainted: true,
            kind,
            le_scope: ['*'],
            flags: [],
          },
        },
        {
          label: `user-owner-with-kind:${kind}`,
          ctx: {
            v: 1,
            org: orgA.orgId,
            actor: 'user',
            user: orgA.owner,
            role: 'owner',
            kind,
            le_scope: ['*'],
            flags: [],
          },
        },
      ]),
      {
        label: 'user-owner-with-kind:member_vy',
        ctx: {
          v: 1,
          org: orgA.orgId,
          actor: 'user',
          user: orgA.owner,
          role: 'owner',
          kind: 'member_vy',
          le_scope: ['*'],
          flags: [],
        },
      },
    ];
    for (const { label, ctx } of sealedContexts) {
      await withTenantCtx(ctx, async (client) => {
        await expectSqlRejects(client, `SELECT * FROM ludy_hr.branch_qr_secret`, [], '42501', `${label} branch_qr_secret`);
        await expectSqlRejects(client, `SELECT * FROM ludy_hr.employee_kiosk_pin`, [], '42501', `${label} employee_kiosk_pin`);
        const d = await client.query(`SELECT id FROM ludy_hr.kiosk_device`);
        const p = await client.query(`SELECT id FROM ludy_hr.kiosk_offline_punch`);
        expect(d.rowCount, `${label} sees 0 kiosk_device`).toBe(0);
        expect(p.rowCount, `${label} sees 0 kiosk_offline_punch`).toBe(0);
        const upd = await client.query(`UPDATE ludy_hr.kiosk_device SET device_name = 'hijacked' WHERE id = $1`, [
          devA.device.id,
        ]);
        expect(upd.rowCount, `${label} updates 0 kiosk_device`).toBe(0);
      });
    }

    // 5. SECURITY DEFINER pg_proc hardening check on all 15 Stage 38B ludy_hr functions
    const definerNames = [
      'rotating_qr_get_or_create',
      'rotating_qr_rotate',
      'verify_rotating_attendance_qr',
      'kiosk_pin_list_meta',
      'kiosk_pin_upsert',
      'kiosk_pin_clear',
      'kiosk_pin_unlock',
      'kiosk_pin_anomaly_stats',
      'public_kiosk_resolve_device',
      'public_kiosk_touch_device',
      'public_kiosk_issue_qr',
      'public_kiosk_pin_lookup',
      'public_kiosk_pin_record_failure',
      'public_kiosk_pin_punch',
      'public_kiosk_offline_enqueue',
    ];
    const procRows = await adminPool.query<{
      proname: string;
      prosecdef: boolean;
      proconfig: string[] | null;
      public_exec: boolean;
      tenant_exec: boolean;
      app_exec: boolean;
      worker_exec: boolean;
    }>(
      `SELECT p.proname,
              p.prosecdef,
              p.proconfig,
              pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
              pg_catalog.has_function_privilege($2::text, p.oid, 'EXECUTE') AS tenant_exec,
              pg_catalog.has_function_privilege($3::text, p.oid, 'EXECUTE') AS app_exec,
              pg_catalog.has_function_privilege($4::text, p.oid, 'EXECUTE') AS worker_exec
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'ludy_hr' AND p.proname = ANY($1::text[])`,
      [definerNames, dbIds.role('tenant'), dbIds.role('app'), dbIds.role('worker')],
    );
    expect(new Set(procRows.rows.map((r) => r.proname))).toEqual(new Set(definerNames));
    expect(procRows.rows).toHaveLength(definerNames.length);
    for (const row of procRows.rows) {
      expect(row.prosecdef, `${row.proname} SECURITY DEFINER`).toBe(true);
      expect(row.proconfig ?? [], `${row.proname} search_path`).toContain('search_path=pg_catalog, pg_temp');
      expect(row.public_exec, `${row.proname} PUBLIC execute revoked`).toBe(false);
      if (row.proname.startsWith('public_kiosk_')) {
        expect(row.tenant_exec, `${row.proname} tenant execute revoked`).toBe(false);
        expect(row.worker_exec, `${row.proname} worker execute revoked`).toBe(false);
        expect(row.app_exec, `${row.proname} app execute granted`).toBe(true);
      } else {
        expect(row.tenant_exec, `${row.proname} tenant execute granted`).toBe(true);
      }
    }
  }, 180_000);

  it('enforces /api/hr/kiosk/* opaque 404s, headers, query-token rejection, rate limits, zero PII, scrypt 5-fail/15m lockout, ended/erased refusal, and org_purge', async () => {
    const o = await setupOrg('edge');

    const locQ1 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN_Q1',
      name: 'Chi nhanh Quan 1',
      managerUserId: o.mgrQ1,
    });
    const locTemp = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN_TMP',
      name: 'Chi nhanh Tam',
    });

    const empA = await o.addEmp(CANARY_EMP_Q1, o.staffA, { homeLocationId: locQ1.id, baseWage: CANARY_WAGE_Q1 });
    const empEnded = await o.addEmp(CANARY_EMP_ENDED, o.staffEnded, { homeLocationId: locQ1.id, baseWage: CANARY_WAGE_Q7 });
    const empErased = await o.addEmp(CANARY_EMP_ERASED, o.staffErased, { homeLocationId: locQ1.id, baseWage: CANARY_WAGE_Q7 });

    const devQ1 = await o.exec<HrKioskDevicePairResult>(o.mgrQ1, 'hr.kiosk.device.pair', {
      workLocationId: locQ1.id,
      deviceName: CANARY_DEVICE_Q1,
      pinEnabled: true,
      qrEnabled: true,
    });
    const storedDevHash = (
      await adminPool.query<{ token_sha256: string }>(
        `SELECT token_sha256 FROM ludy_hr.kiosk_device WHERE org_id = $1 AND id = $2`,
        [o.orgId, devQ1.device.id],
      )
    ).rows[0]!.token_sha256;
    expect(storedDevHash).toBe(hashKioskDeviceToken(devQ1.token));
    expect(storedDevHash).not.toBe(devQ1.token);
    const devRevoke = await o.exec<HrKioskDevicePairResult>(o.owner, 'hr.kiosk.device.pair', {
      workLocationId: locQ1.id,
      deviceName: 'Kiosk To Revoke',
    });
    const devTemp = await o.exec<HrKioskDevicePairResult>(o.owner, 'hr.kiosk.device.pair', {
      workLocationId: locTemp.id,
      deviceName: 'Kiosk Temp Branch',
    });

    await o.exec(o.mgrQ1, 'hr.kiosk.pin.set', { employeeId: empA, kioskCode: 'NV0001', pin: '123456' });
    await o.exec(o.mgrQ1, 'hr.kiosk.pin.set', { employeeId: empEnded, kioskCode: 'NV0088', pin: '445566' });
    await o.exec(o.mgrQ1, 'hr.kiosk.pin.set', { employeeId: empErased, kioskCode: 'NV0099', pin: '778899' });

    // 1. Query token rejection (400) + strict security headers
    for (const qKey of ['token', 'kioskToken', 'kiosk_token', 'access_token']) {
      const qRes = await kioskPost(http, `/api/hr/kiosk/status?${qKey}=${encodeURIComponent(devQ1.token)}`, {});
      expect(qRes.status).toBe(400);
      expectKioskSecurityHeaders(qRes);
      const qBody = await qRes.json();
      expect(qBody).toMatchObject({ code: 'HR_KIOSK_QUERY_TOKEN_FORBIDDEN' });
      assertKioskResponseZeroPii(`query-${qKey}`, qBody);
    }

    // 2. Opaque 404 for missing, invalid, revoked, archived-branch, hr-disabled, and unentitled tokens
    const missingRes = await kioskPost(http, '/api/hr/kiosk/status', {});
    expect(missingRes.status).toBe(404);
    expectKioskSecurityHeaders(missingRes);

    const invalidRes = await kioskPost(http, '/api/hr/kiosk/status', { token: 'lksk_invalid_opaque_token_0123456789' });
    expect(invalidRes.status).toBe(404);
    expectKioskSecurityHeaders(invalidRes);

    const unentitledRes = await kioskPost(httpUnentitled, '/api/hr/kiosk/status', { token: devQ1.token });
    expect(unentitledRes.status).toBe(404);
    expectKioskSecurityHeaders(unentitledRes);

    await o.exec(o.owner, 'kernel.org.set_app', { module: 'hr', enabled: false }, asMfa(o.owner));
    const hrOffRes = await kioskPost(http, '/api/hr/kiosk/status', { token: devQ1.token });
    expect(hrOffRes.status).toBe(404);
    expectKioskSecurityHeaders(hrOffRes);
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'hr', enabled: true }, asMfa(o.owner));

    await o.exec(o.owner, 'hr.kiosk.device.revoke', { deviceId: devRevoke.device.id });
    const revokedRes = await kioskPost(http, '/api/hr/kiosk/status', { token: devRevoke.token });
    expect(revokedRes.status).toBe(404);
    expectKioskSecurityHeaders(revokedRes);

    await o.exec(o.owner, 'hr.workLocation.archive', { locationId: locTemp.id });
    const archivedBranchRes = await kioskPost(http, '/api/hr/kiosk/status', { token: devTemp.token });
    expect(archivedBranchRes.status).toBe(404);
    expectKioskSecurityHeaders(archivedBranchRes);

    // 3. Valid /status and /qr responses carry strict headers and ZERO PII/salary/directory
    const statusRes = await kioskPost(http, '/api/hr/kiosk/status', { token: devQ1.token });
    expect(statusRes.status).toBe(200);
    expectKioskSecurityHeaders(statusRes);
    const statusBody = (await statusRes.json()) as HrKioskEdgeStatusResult;
    expect(statusBody.branchName).toBe('Chi nhanh Quan 1');
    assertKioskResponseZeroPii('/status', statusBody);

    const qrRes = await kioskPost(http, '/api/hr/kiosk/qr', { token: devQ1.token });
    expect(qrRes.status).toBe(200);
    expectKioskSecurityHeaders(qrRes);
    const qrBody = (await qrRes.json()) as HrKioskEdgeQrResult;
    expect(qrBody.token.startsWith('lqr1.')).toBe(true);
    assertKioskResponseZeroPii('/qr', qrBody);

    // 4. Rate limits (429 RATE_LIMITED) on /punch and /offline-sync
    const rl1 = await kioskPost(httpTightLimits, '/api/hr/kiosk/punch', {
      token: devQ1.token,
      ip: '198.51.100.42',
      body: { kioskCode: 'NV9999', pin: '0000', action: 'check_in', clientPunchId: 'rl-p-1' },
    });
    expect(rl1.status).toBe(401);
    const rl2 = await kioskPost(httpTightLimits, '/api/hr/kiosk/punch', {
      token: devQ1.token,
      ip: '198.51.100.42',
      body: { kioskCode: 'NV9999', pin: '0000', action: 'check_in', clientPunchId: 'rl-p-2' },
    });
    expect(rl2.status).toBe(429);
    expectKioskSecurityHeaders(rl2);
    expect(await rl2.json()).toMatchObject({ code: 'RATE_LIMITED' });

    const rlOff1 = await kioskPost(httpTightLimits, '/api/hr/kiosk/offline-sync', {
      token: devQ1.token,
      ip: '198.51.100.43',
      body: {
        items: [
          {
            clientPunchId: 'rl-off-1',
            kioskCode: 'NV9999',
            action: 'check_in',
            deviceRecordedAt: '2026-08-15T08:00:00+07:00',
          },
        ],
      },
    });
    expect(rlOff1.status).toBe(200);
    const rlOff2 = await kioskPost(httpTightLimits, '/api/hr/kiosk/offline-sync', {
      token: devQ1.token,
      ip: '198.51.100.43',
      body: {
        items: [
          {
            clientPunchId: 'rl-off-2',
            kioskCode: 'NV9999',
            action: 'check_in',
            deviceRecordedAt: '2026-08-15T08:01:00+07:00',
          },
        ],
      },
    });
    expect(rlOff2.status).toBe(429);
    expectKioskSecurityHeaders(rlOff2);
    expect(await rlOff2.json()).toMatchObject({ code: 'RATE_LIMITED' });

    // 5. Scrypt 5-fail/15m lockout: 4 wrong attempts -> 401, 5th -> 429 HR_KIOSK_PIN_LOCKED,
    //    subsequent CORRECT PIN while locked -> 429 HR_KIOSK_PIN_LOCKED; unlock restores access.
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const badRes = await kioskPost(http, '/api/hr/kiosk/punch', {
        token: devQ1.token,
        body: { kioskCode: 'NV0001', pin: '999999', action: 'check_in', clientPunchId: `bad-${attempt}` },
      });
      expect(badRes.status, `wrong attempt ${attempt}`).toBe(401);
      expectKioskSecurityHeaders(badRes);
      const badBody = await badRes.json();
      expect(badBody).toMatchObject({ code: 'HR_KIOSK_PIN_INVALID' });
      assertKioskResponseZeroPii(`/punch-bad-${attempt}`, badBody);
    }

    const fifthBadRes = await kioskPost(http, '/api/hr/kiosk/punch', {
      token: devQ1.token,
      body: { kioskCode: 'NV0001', pin: '999999', action: 'check_in', clientPunchId: 'bad-5' },
    });
    expect(fifthBadRes.status).toBe(429);
    expectKioskSecurityHeaders(fifthBadRes);
    const fifthBadBody = await fifthBadRes.json();
    expect(fifthBadBody).toMatchObject({ code: 'HR_KIOSK_PIN_LOCKED' });
    assertKioskResponseZeroPii('/punch-bad-5', fifthBadBody);

    const lockedCorrectRes = await kioskPost(http, '/api/hr/kiosk/punch', {
      token: devQ1.token,
      body: { kioskCode: 'NV0001', pin: '123456', action: 'check_in', clientPunchId: 'locked-good' },
    });
    expect(lockedCorrectRes.status).toBe(429);
    expectKioskSecurityHeaders(lockedCorrectRes);
    expect(await lockedCorrectRes.json()).toMatchObject({ code: 'HR_KIOSK_PIN_LOCKED' });

    // Verify locked_until is ~15 minutes ahead
    const lockRow = (
      await adminPool.query<{ failed_attempts: number; locked_until: Date | null }>(
        `SELECT failed_attempts, locked_until FROM ludy_hr.employee_kiosk_pin WHERE org_id = $1 AND employee_id = $2`,
        [o.orgId, empA],
      )
    ).rows[0]!;
    expect(lockRow.failed_attempts).toBe(5);
    expect(lockRow.locked_until).not.toBeNull();
    const lockDeltaMs = lockRow.locked_until!.getTime() - Date.now();
    expect(lockDeltaMs).toBeGreaterThan(10 * 60_000);
    expect(lockDeltaMs).toBeLessThanOrEqual(16 * 60_000);

    await o.exec(o.mgrQ1, 'hr.kiosk.pin.unlock', { employeeId: empA });
    const goodPunchRes = await kioskPost(http, '/api/hr/kiosk/punch', {
      token: devQ1.token,
      body: { kioskCode: 'NV0001', pin: '123456', action: 'check_in', clientPunchId: 'good-after-unlock' },
    });
    expect(goodPunchRes.status).toBe(200);
    expectKioskSecurityHeaders(goodPunchRes);
    const goodPunchBody = (await goodPunchRes.json()) as HrKioskEdgePunchResult;
    expect(goodPunchBody.maskedCode).toBe('NV***01');
    expect(goodPunchBody.punchKind).toBe('check_in');
    expect(goodPunchBody.queuedForReview).toBe(false);
    expect(goodPunchBody.alreadyRecorded).toBe(false);
    assertKioskResponseZeroPii('/punch-ok', goodPunchBody);

    // 6. Inactive (ended) and erased employees are refused at /api/hr/kiosk/punch
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empEnded, endedOn: '2026-08-01' }, asMfa(o.owner));
    const endedRes = await kioskPost(http, '/api/hr/kiosk/punch', {
      token: devQ1.token,
      body: { kioskCode: 'NV0088', pin: '445566', action: 'check_in', clientPunchId: 'ended-punch' },
    });
    expect(endedRes.status).toBe(401);
    expectKioskSecurityHeaders(endedRes);
    expect(await endedRes.json()).toMatchObject({ code: 'HR_KIOSK_PIN_INVALID' });

    // Queue an offline punch with a review_note for empErased, then erase employee and verify wipe + refusal
    await kioskPost(http, '/api/hr/kiosk/offline-sync', {
      token: devQ1.token,
      body: {
        items: [
          {
            clientPunchId: 'erased-offline-1',
            kioskCode: 'NV0099',
            pin: '778899',
            action: 'check_in',
            deviceRecordedAt: '2026-08-12T08:00:00+07:00',
          },
        ],
      },
    });
    await adminPool.query(
      `UPDATE ludy_hr.kiosk_offline_punch SET review_note = 'Private note to scrub' WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, empErased],
    );
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empErased, endedOn: '2026-08-01' }, asMfa(o.owner));
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET ended_on = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, empErased],
    );
    await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: empErased }, asMfa(o.owner));

    const erasedPinRows = (
      await adminPool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_hr.employee_kiosk_pin WHERE org_id = $1 AND employee_id = $2`,
        [o.orgId, empErased],
      )
    ).rows[0]!.c;
    expect(erasedPinRows).toBe('0');
    const erasedNote = (
      await adminPool.query<{ review_note: string | null }>(
        `SELECT review_note FROM ludy_hr.kiosk_offline_punch WHERE org_id = $1 AND employee_id = $2`,
        [o.orgId, empErased],
      )
    ).rows[0]!.review_note;
    expect(erasedNote).toBeNull();

    const erasedPunchRes = await kioskPost(http, '/api/hr/kiosk/punch', {
      token: devQ1.token,
      body: { kioskCode: 'NV0099', pin: '778899', action: 'check_in', clientPunchId: 'erased-punch' },
    });
    expect(erasedPunchRes.status).toBe(401);
    expectKioskSecurityHeaders(erasedPunchRes);
    expect(await erasedPunchRes.json()).toMatchObject({ code: 'HR_KIOSK_PIN_INVALID' });

    // 7. org_purge deletes all 4 Stage 38B tables cleanly in FK-safe order
    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    let pInTx = false;
    let pBroken = false;
    try {
      await pClient.query('BEGIN');
      pInTx = true;
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await pClient.query('COMMIT');
      pInTx = false;
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          o.orgId,
          new Date(Date.now() - 40 * dayMs),
          o.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } catch (err) {
      if (pInTx) {
        await pClient.query('ROLLBACK').catch(() => {
          pBroken = true;
        });
      }
      throw err;
    } finally {
      pClient.release(pBroken);
    }

    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'S38B-5 invariant org_purge verification' });
    expect(purged.kind).toBe('purged');

    for (const tbl of [
      'ludy_hr.kiosk_offline_punch',
      'ludy_hr.kiosk_device',
      'ludy_hr.employee_kiosk_pin',
      'ludy_hr.branch_qr_secret',
    ]) {
      const left = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [o.orgId])
      ).rows[0]!.c;
      expect(left, `${tbl} must be empty after org_purge`).toBe('0');
    }
  }, 180_000);

  it('enforces offline-sync idempotency, manager RBAC, self-approval/freeze/payroll refusals, and Ly/Vy deterministic zero-mutation invariants', async () => {
    const o = await setupOrg('offline-ly');
    const todayVn = vietnamDateNow();
    const currentMonth = todayVn.slice(0, 7);
    const vnHour = vietnamHourNow();

    const locQ1 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN_Q1',
      name: 'Chi nhanh Quan 1',
      managerUserId: o.mgrQ1,
    });
    const locQ7 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN_Q7',
      name: 'Chi nhanh Quan 7',
      managerUserId: o.mgrQ7,
    });

    const empA = await o.addEmp(CANARY_EMP_Q1, o.staffA, { homeLocationId: locQ1.id, baseWage: CANARY_WAGE_Q1 });
    const empB = await o.addEmp(CANARY_EMP_Q7, o.staffB, { homeLocationId: locQ7.id, baseWage: CANARY_WAGE_Q7 });
    const empC = await o.addEmp(CANARY_EMP_C, o.staffC, { homeLocationId: locQ1.id, baseWage: CANARY_WAGE_Q1 });
    const empMgrQ1 = await o.addEmp(CANARY_EMP_MGR, o.mgrQ1, { homeLocationId: locQ1.id, baseWage: CANARY_WAGE_Q1 });

    const devQ1 = await o.exec<HrKioskDevicePairResult>(o.mgrQ1, 'hr.kiosk.device.pair', {
      workLocationId: locQ1.id,
      deviceName: CANARY_DEVICE_Q1,
      pinEnabled: true,
      qrEnabled: true,
    });
    const storedDevHash = (
      await adminPool.query<{ token_sha256: string }>(
        `SELECT token_sha256 FROM ludy_hr.kiosk_device WHERE org_id = $1 AND id = $2`,
        [o.orgId, devQ1.device.id],
      )
    ).rows[0]!.token_sha256;
    expect(storedDevHash).toBe(hashKioskDeviceToken(devQ1.token));
    expect(storedDevHash).not.toBe(devQ1.token);
    const devQ7 = await o.exec<HrKioskDevicePairResult>(o.mgrQ7, 'hr.kiosk.device.pair', {
      workLocationId: locQ7.id,
      deviceName: 'Kiosk Quay Q7',
      pinEnabled: true,
      qrEnabled: true,
    });

    await o.exec(o.mgrQ1, 'hr.kiosk.pin.set', { employeeId: empA, kioskCode: 'NV0001', pin: '123456' });
    await o.exec(o.mgrQ7, 'hr.kiosk.pin.set', { employeeId: empB, kioskCode: 'NV0002', pin: '246810' });
    await o.exec(o.mgrQ1, 'hr.kiosk.pin.set', { employeeId: empC, kioskCode: 'NV0003', pin: '654321' });
    await o.exec(o.owner, 'hr.kiosk.pin.set', { employeeId: empMgrQ1, kioskCode: 'MGR01', pin: '112233' });

    // Trigger online punch on todayVn for empA (for kiosk_off_shift) + 5 failed PIN attempts on empC (for kiosk_pin_failed_burst)
    const onlineIn = await kioskPost(http, '/api/hr/kiosk/punch', {
      token: devQ1.token,
      body: { kioskCode: 'NV0001', pin: '123456', action: 'check_in', clientPunchId: 'online-today-a' },
    });
    expect(onlineIn.status).toBe(200);
    for (let i = 1; i <= 5; i += 1) {
      await kioskPost(http, '/api/hr/kiosk/punch', {
        token: devQ1.token,
        body: { kioskCode: 'NV0003', pin: '000000', action: 'check_in', clientPunchId: `fail-burst-${i}` },
      });
    }

    const skewedTs = new Date(
      vnHour === 0 ? Date.now() + 20 * 60_000 : Date.now() - 20 * 60_000,
    ).toISOString();
    const burstBaseMs = new Date(`${todayVn}T03:00:00+07:00`).getTime();

    // 1. Offline-sync batch on Q1 + duplicate replay idempotency + zero direct attendance_log writes
    const syncQ1Res = await kioskPost(http, '/api/hr/kiosk/offline-sync', {
      token: devQ1.token,
      body: {
        items: [
          {
            clientPunchId: 'inv-aug10-in',
            kioskCode: 'NV0001',
            pin: '123456',
            action: 'check_in',
            deviceRecordedAt: '2026-08-10T08:00:00+07:00',
          },
          {
            clientPunchId: 'inv-aug10-out',
            kioskCode: 'NV0001',
            pin: '123456',
            action: 'check_out',
            deviceRecordedAt: '2026-08-10T17:30:00+07:00',
          },
          {
            clientPunchId: 'inv-mgr-self',
            kioskCode: 'MGR01',
            pin: '112233',
            action: 'check_in',
            deviceRecordedAt: '2026-08-12T08:00:00+07:00',
          },
          {
            // Unverified PIN-free cross-branch employee (empB from Q7) punched at Q1 device
            clientPunchId: 'inv-cross-branch-unverified',
            kioskCode: 'NV0002',
            action: 'check_in',
            deviceRecordedAt: '2026-08-13T08:00:00+07:00',
          },
          {
            clientPunchId: 'inv-today-skew',
            kioskCode: 'NV0003',
            action: 'check_in',
            deviceRecordedAt: skewedTs,
          },
          {
            clientPunchId: 'inv-burst-1',
            kioskCode: 'NV0001',
            action: 'check_in',
            deviceRecordedAt: new Date(burstBaseMs).toISOString(),
          },
          {
            clientPunchId: 'inv-burst-2',
            kioskCode: 'NV0001',
            action: 'check_out',
            deviceRecordedAt: new Date(burstBaseMs + 10_000).toISOString(),
          },
          {
            clientPunchId: 'inv-burst-3',
            kioskCode: 'NV0003',
            action: 'check_in',
            deviceRecordedAt: new Date(burstBaseMs + 20_000).toISOString(),
          },
          {
            clientPunchId: 'inv-jul10-frozen',
            kioskCode: 'NV0001',
            action: 'check_in',
            deviceRecordedAt: '2026-07-10T08:05:00+07:00',
          },
          {
            clientPunchId: 'inv-jun10-payroll',
            kioskCode: 'NV0001',
            action: 'check_in',
            deviceRecordedAt: '2026-06-10T08:05:00+07:00',
          },
        ],
      },
    });
    expect(syncQ1Res.status).toBe(200);
    expectKioskSecurityHeaders(syncQ1Res);
    const syncQ1Body = (await syncQ1Res.json()) as HrKioskEdgeOfflineSyncResult;
    expect(syncQ1Body.acceptedCount).toBe(10);
    expect(syncQ1Body.duplicateCount).toBe(0);
    assertKioskResponseZeroPii('/offline-sync', syncQ1Body);

    // Duplicate clientPunchId replay is idempotent (duplicateCount: 1, no extra row inserted)
    const replayRes = await kioskPost(http, '/api/hr/kiosk/offline-sync', {
      token: devQ1.token,
      body: {
        items: [
          {
            clientPunchId: 'inv-aug10-in',
            kioskCode: 'NV0001',
            pin: '123456',
            action: 'check_in',
            deviceRecordedAt: '2026-08-10T08:00:00+07:00',
          },
        ],
      },
    });
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as HrKioskEdgeOfflineSyncResult;
    expect(replayBody.duplicateCount).toBe(1);
    expect(replayBody.results[0]?.status).toBe('duplicate');

    const syncQ7Res = await kioskPost(http, '/api/hr/kiosk/offline-sync', {
      token: devQ7.token,
      body: {
        items: [
          {
            clientPunchId: 'inv-q7-1',
            kioskCode: 'NV0002',
            pin: '246810',
            action: 'check_in',
            deviceRecordedAt: '2026-08-11T08:00:00+07:00',
          },
        ],
      },
    });
    expect(syncQ7Res.status).toBe(200);

    // Offline-sync NEVER writes ludy_hr.attendance_log directly
    const directLogs = await adminPool.query(
      `SELECT id FROM ludy_hr.attendance_log WHERE org_id = $1 AND work_date IN ('2026-08-10', '2026-08-11', '2026-08-12', '2026-08-13')`,
      [o.orgId],
    );
    expect(directLogs.rowCount).toBe(0);

    // 2. Branch-manager RBAC fail-closed across branches, unverified cross-branch employee, staff/viewer, and self-approval
    const mgrQ1List = await o.query<HrKioskOfflinePunchListResult>(o.mgrQ1, 'hr.kiosk.offlinePunch.list', {
      reviewStatus: 'pending',
    });
    const mgrQ7List = await o.query<HrKioskOfflinePunchListResult>(o.mgrQ7, 'hr.kiosk.offlinePunch.list', {
      reviewStatus: 'pending',
    });
    expect(mgrQ1List.items.every((i) => i.workLocationId === locQ1.id)).toBe(true);
    expect(mgrQ7List.items.every((i) => i.workLocationId === locQ7.id)).toBe(true);

    const q7Punch = mgrQ7List.items.find((i) => i.clientPunchId === 'inv-q7-1')!;
    const mgrSelfPunch = mgrQ1List.items.find((i) => i.clientPunchId === 'inv-mgr-self')!;
    const crossBranchUnverified = mgrQ1List.items.find((i) => i.clientPunchId === 'inv-cross-branch-unverified')!;

    // Staff & viewer are forbidden from listing; non-manager staff gets RLS 404 on decide and viewer gets 403
    await expect(o.query(o.staffA, 'hr.kiosk.offlinePunch.list', {})).rejects.toMatchObject({ status: 403 });
    await expect(o.query(o.viewer, 'hr.kiosk.offlinePunch.list', {})).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.staffA, 'hr.kiosk.offlinePunch.decide', { ids: [q7Punch.id], decision: 'approve' }),
    ).rejects.toMatchObject({ status: 404, code: 'HR_KIOSK_OFFLINE_PUNCH_NOT_FOUND' });
    await expect(
      o.exec(o.viewer, 'hr.kiosk.offlinePunch.decide', { ids: [q7Punch.id], decision: 'approve' }),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-branch refusal: mgrQ1 cannot decide Q7 punch (404 via branch scope)
    await expect(
      o.exec(o.mgrQ1, 'hr.kiosk.offlinePunch.decide', { ids: [q7Punch.id], decision: 'approve' }),
    ).rejects.toMatchObject({ status: 404 });

    // Unverified cross-branch employee refusal: mgrQ1 cannot decide PIN-free Q7 employee punch at Q1 kiosk (403)
    await expect(
      o.exec(o.mgrQ1, 'hr.kiosk.offlinePunch.decide', { ids: [crossBranchUnverified.id], decision: 'approve' }),
    ).rejects.toMatchObject({ status: 403 });

    // Self-approval refusal: mgrQ1 cannot approve or reject their own offline punch
    await expect(
      o.exec(o.mgrQ1, 'hr.kiosk.offlinePunch.decide', { ids: [mgrSelfPunch.id], decision: 'approve' }),
    ).rejects.toMatchObject({ status: 403, code: 'HR_LEAVE_REQUEST_SELF_APPROVAL' });
    await expect(
      o.exec(o.mgrQ1, 'hr.kiosk.offlinePunch.decide', { ids: [mgrSelfPunch.id], decision: 'reject' }),
    ).rejects.toMatchObject({ status: 403, code: 'HR_LEAVE_REQUEST_SELF_APPROVAL' });

    // Owner CAN approve mgrQ1's punch, and mgrQ1 CAN approve empA's paired punches
    const ownerApprovedMgr = await o.exec<HrKioskOfflinePunchDecideResult>(o.owner, 'hr.kiosk.offlinePunch.decide', {
      ids: [mgrSelfPunch.id],
      decision: 'approve',
    });
    expect(ownerApprovedMgr.processedCount).toBe(1);
    expect(ownerApprovedMgr.items[0]?.reviewStatus).toBe('approved');

    const aug10In = mgrQ1List.items.find((i) => i.clientPunchId === 'inv-aug10-in')!;
    const aug10Out = mgrQ1List.items.find((i) => i.clientPunchId === 'inv-aug10-out')!;
    const approvedPair = await o.exec<HrKioskOfflinePunchDecideResult>(o.mgrQ1, 'hr.kiosk.offlinePunch.decide', {
      ids: [aug10In.id, aug10Out.id],
      decision: 'approve',
      note: 'Verified Q1 offline log',
    });
    expect(approvedPair.processedCount).toBe(2);
    expect(approvedPair.items[0]!.attendanceLogId).toBe(approvedPair.items[1]!.attendanceLogId);

    // Reject Q7 punch writes zero attendance_log rows
    const rejectedQ7 = await o.exec<HrKioskOfflinePunchDecideResult>(o.mgrQ7, 'hr.kiosk.offlinePunch.decide', {
      ids: [q7Punch.id],
      decision: 'reject',
    });
    expect(rejectedQ7.processedCount).toBe(1);
    expect(rejectedQ7.items[0]?.attendanceLogId).toBeNull();

    // 3. Frozen timesheet (2026-07) and approved/locked payroll run (2026-06) refusal (409)
    const jul10Item = mgrQ1List.items.find((i) => i.clientPunchId === 'inv-jul10-frozen')!;
    const pubJul = await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      month: '2026-07',
      notifyEmployees: false,
    });
    await o.exec<HrTimesheetPeriodLockResult>(o.owner, 'hr.timesheet_period.lock', {
      periodId: pubJul.period.id,
      forceLock: true,
      lockNote: 'Freeze July 2026 timesheet',
    });
    await expect(
      o.exec(o.owner, 'hr.kiosk.offlinePunch.decide', { ids: [jul10Item.id], decision: 'approve' }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_KIOSK_TIMESHEET_LOCKED' });
    await expect(
      o.exec(o.mgrQ1, 'hr.kiosk.offlinePunch.decide', { ids: [jul10Item.id], decision: 'approve' }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_KIOSK_TIMESHEET_LOCKED' });

    const jun10Item = mgrQ1List.items.find((i) => i.clientPunchId === 'inv-jun10-payroll')!;
    const junRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-06' });
    await o.exec(o.owner, 'hr.payroll.run.recalculate', { runId: junRun.runId });
    const junSheet = await o.query<{ fingerprint: string }>(o.owner, 'hr.payroll.run.sheet', { runId: junRun.runId });
    await o.exec(
      o.owner,
      'hr.payroll.run.approve',
      { runId: junRun.runId, fingerprint: junSheet.fingerprint, acceptFlags: true },
      asMfa(o.owner),
    );
    await expect(
      o.exec(o.owner, 'hr.kiosk.offlinePunch.decide', { ids: [jun10Item.id], decision: 'approve' }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_KIOSK_PAYROLL_LOCKED' });
    await expect(
      o.exec(o.mgrQ1, 'hr.kiosk.offlinePunch.decide', { ids: [jun10Item.id], decision: 'approve' }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_KIOSK_PAYROLL_LOCKED' });

    // 4. Ly & Vy invariants: all 4 deterministic kiosk anomaly rules with AI off (llmCost: 0),
    //    E1..En / K1..Kn pseudonymization, PayrollPromptLeakError refusal, and zero autonomous DB mutations.
    const shiftStart = vnHour < 12 ? 18 * 60 : 6 * 60;
    const offShiftTpl = await o.exec<HrShiftTemplateView>(o.owner, 'hr.shift.template.create', {
      code: 'CA_OFF_INV',
      name: 'Ca kiem thu lech ca',
      startMinute: shiftStart,
      endMinute: shiftStart + 60,
      breakMinutes: 0,
    });
    await o.exec(o.owner, 'hr.shift.assignment.upsert', {
      employeeId: empA,
      shiftTemplateId: offShiftTpl.id,
      workDate: todayVn,
    });

    const beforeCounts = (
      await adminPool.query<{ logs: string; punches: string; pending: string }>(
        `SELECT (SELECT count(*)::text FROM ludy_hr.attendance_log WHERE org_id = $1) AS logs,
                (SELECT count(*)::text FROM ludy_hr.kiosk_offline_punch WHERE org_id = $1) AS punches,
                (SELECT count(*)::text FROM ludy_hr.kiosk_offline_punch WHERE org_id = $1 AND review_status = 'pending') AS pending`,
        [o.orgId],
      )
    ).rows[0]!;

    const snapshot = await o.query<HrAttendanceAnomaliesSnapshot>(o.owner, 'hr.attendance.anomalies.read', {
      month: currentMonth,
      lang: 'vi',
    });
    const detectedKinds = new Set((snapshot.kioskAnomalies ?? []).map((k) => k.kind));
    expect(detectedKinds.has('kiosk_burst_punch')).toBe(true);
    expect(detectedKinds.has('kiosk_off_shift')).toBe(true);
    expect(detectedKinds.has('kiosk_pin_failed_burst')).toBe(true);
    expect(detectedKinds.has('kiosk_offline_skew')).toBe(true);

    // AI-off deterministic brief succeeds cleanly
    const briefOff = await generateAttendanceAnomaliesBrief(
      { reader: null, budget: new DraftBudget() },
      {
        read: (inp) => o.query<HrAttendanceAnomaliesSnapshot>(o.owner, 'hr.attendance.anomalies.read', inp),
        record: async () => {},
      },
      o.orgId,
      o.owner,
      { month: currentMonth, lang: 'vi' },
    );
    expect(briefOff.ai).toEqual({ ok: false, reason: 'off' });
    expect((briefOff.kioskAnomalies ?? []).length).toBeGreaterThanOrEqual(4);
    expect((briefOff.summary ?? '').length).toBeGreaterThan(0);

    // Pseudonymized E1..En / K1..Kn prompt-leak check on live snapshot data
    let capturedPrompt = '';
    const narrated = await reviewAttendanceAnomalies(
      {
        month: currentMonth,
        language: 'vi',
        anomalies: snapshot.anomalies,
        kioskAnomalies: snapshot.kioskAnomalies ?? [],
      },
      {
        generate: async ({ prompt }) => {
          capturedPrompt = prompt;
          return {
            output: {
              summary: `Tháng ${currentMonth} ghi nhận cảnh báo kiosk tại K1 cần quản lý rà soát.`,
              highlights: ['E1 có dấu hiệu bất thường chấm công kiosk tại K1.'],
            },
          };
        },
      },
    );
    expect(capturedPrompt).toContain('E1');
    expect(capturedPrompt).toContain('K1');
    expect(capturedPrompt).not.toContain(CANARY_EMP_Q1);
    expect(capturedPrompt).not.toContain(CANARY_EMP_C);
    expect(capturedPrompt).not.toContain(CANARY_DEVICE_Q1);
    expect(narrated.ai).toEqual({ ok: true, reason: 'ok' });

    // Real PayrollPromptLeakError trigger: if a raw employee name appears in prompt fields, throw PayrollPromptLeakError
    await expect(
      reviewAttendanceAnomalies(
        {
          month: CANARY_EMP_Q1,
          language: 'vi',
          anomalies: [],
          kioskAnomalies: snapshot.kioskAnomalies ?? [],
        },
        {
          generate: async () => ({ output: { summary: 'unreachable', highlights: [] } }),
        },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);

    // generateAttendanceAnomaliesBrief catches PayrollPromptLeakError and degrades to refused
    const refusedBrief = await generateAttendanceAnomaliesBrief(
      {
        reader: {
          attendanceAnomalies: async () => {
            throw new PayrollPromptLeakError();
          },
        },
        budget: new DraftBudget(),
      },
      {
        read: (inp) => o.query<HrAttendanceAnomaliesSnapshot>(o.owner, 'hr.attendance.anomalies.read', inp),
        record: async () => {},
      },
      o.orgId,
      o.owner,
      { month: currentMonth, lang: 'vi' },
    );
    expect(refusedBrief.ai).toEqual({ ok: false, reason: 'refused' });
    expect((refusedBrief.summary ?? '').length).toBeGreaterThan(0);

    // VyTasksRail operational watches via hr.action_feed (llmCost: 0, role/branch scoped)
    const ownerFeed = await o.query<HrActionFeedResult>(o.owner, 'hr.action_feed', {});
    expect(ownerFeed.llmCost).toBe(0);
    expect(ownerFeed.items.some((i) => i.id === 'kiosk-offline-pending')).toBe(true);
    expect(ownerFeed.items.some((i) => i.id === 'kiosk-anomaly-review')).toBe(true);

    const mgrQ1Feed = await o.query<HrActionFeedResult>(o.mgrQ1, 'hr.action_feed', {});
    expect(mgrQ1Feed.llmCost).toBe(0);
    expect(mgrQ1Feed.items.some((i) => i.id === 'kiosk-offline-pending')).toBe(true);
    expect(mgrQ1Feed.items.some((i) => i.id === 'kiosk-anomaly-review')).toBe(true);

    const mgrQ7Feed = await o.query<HrActionFeedResult>(o.mgrQ7, 'hr.action_feed', {});
    expect(mgrQ7Feed.llmCost).toBe(0);
    expect(mgrQ7Feed.items.some((i) => i.id === 'kiosk-offline-pending' || i.id === 'kiosk-anomaly-review')).toBe(
      false,
    );

    const viewerFeed = await o.query<HrActionFeedResult>(o.viewer, 'hr.action_feed', {});
    expect(viewerFeed.items.some((i) => i.id === 'kiosk-offline-pending' || i.id === 'kiosk-anomaly-review')).toBe(
      false,
    );

    // Confirm ZERO autonomous mutations occurred across Ly anomaly reads, narration, and Vy action feed
    const afterCounts = (
      await adminPool.query<{ logs: string; punches: string; pending: string }>(
        `SELECT (SELECT count(*)::text FROM ludy_hr.attendance_log WHERE org_id = $1) AS logs,
                (SELECT count(*)::text FROM ludy_hr.kiosk_offline_punch WHERE org_id = $1) AS punches,
                (SELECT count(*)::text FROM ludy_hr.kiosk_offline_punch WHERE org_id = $1 AND review_status = 'pending') AS pending`,
        [o.orgId],
      )
    ).rows[0]!;
    expect(afterCounts).toEqual(beforeCounts);
  }, 180_000);
});
