// SPDX-License-Identifier: AGPL-3.0-only
// Stage 38B S38B-2 (#10095) tests:
// 1. Unit tests for kiosk token extraction, masked employee code, and Ly deterministic + pseudonymized
//    kiosk anomaly narration (E1..En / K1..Kn aliases, AI off llmCost: 0, PayrollPromptLeakError refusal).
// 2. Real PostgreSQL 17 + Hono HTTP edge tests for all 4 POST-only /api/hr/kiosk/* routes:
//    - /status, /qr, /punch, /offline-sync
//    - x-ludy-kiosk-token header & POST JSON kioskToken auth, query token rejection (400)
//    - strict security headers (no-store, no-referrer, nosniff, noindex), opaque 404 on invalid/revoked/
//      archived-branch/app-off/unentitled, per-IP + per-device rate limits (429), body limits (413)
//    - salted scrypt + timingSafeEqual + 5-fail/15m lockout + zero-PII masked confirmation
//    - idempotent offline batch sync without direct attendance_log writes
// 3. Manager offline batch approval (hr.kiosk.offlinePunch.{list,decide}), branch-manager RBAC,
//    idempotent double-decide, frozen timesheet & locked payroll refusal (409), S38B-1 P2 limits &
//    rotating QR checkout branch match, Ly 4 deterministic kiosk anomaly rules, and VyTasksRail watches.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PayrollPromptLeakError, reviewAttendanceAnomalies } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrActionFeedResult,
  HrAttendanceAnomaliesSnapshot,
  HrAttendanceLogView,
  HrKioskDeviceListResult,
  HrKioskDevicePairResult,
  HrKioskEdgeOfflineSyncResult,
  HrKioskEdgePunchResult,
  HrKioskEdgeQrResult,
  HrKioskEdgeStatusResult,
  HrKioskOfflinePunchDecideResult,
  HrKioskOfflinePunchListResult,
  HrKioskPinListResult,
  HrRotatingQrTokenView,
  HrRunWritten,
  HrShiftTemplateView,
  HrTimesheetPeriodLockResult,
  HrTimesheetPeriodPublishResult,
  HrWorkLocationView,
  HrWritten,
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
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { generateAttendanceAnomaliesBrief } from '../src/attendance-coworker-ai.ts';
import type { AuthUser } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { extractKioskDeviceToken, maskKioskCode } from '../src/hr-kiosk-http.ts';
import { createHttpApp } from '../src/http.ts';
import { RateLimiter } from '../src/rate-limit.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
  };
});
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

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

function expectKioskSecurityHeaders(res: Response) {
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
}

describe('HR Stage 38B S38B-2 unit helpers & Ly kiosk anomaly narrator (#10095)', () => {
  it('extracts kiosk device tokens from header or JSON body and masks employee codes without PII', () => {
    const valid = 'lksk_abcdefghijklmnopqrstuvwxyz0123456789';
    expect(extractKioskDeviceToken(valid, { kioskToken: 'lksk_other_token_value_123456' })).toBe(valid);
    expect(extractKioskDeviceToken(undefined, { kioskToken: valid })).toBe(valid);
    expect(extractKioskDeviceToken('short', null)).toBeNull();
    expect(extractKioskDeviceToken('lksk_has spaces inside token', null)).toBeNull();
    expect(extractKioskDeviceToken(undefined, {})).toBeNull();

    expect(maskKioskCode('AB')).toBe('***');
    expect(maskKioskCode('NV01')).toBe('N***1');
    expect(maskKioskCode('nv0001')).toBe('NV***01');
  });

  it('narrates all 4 kiosk anomaly rules deterministically with AI off and pseudonymizes E1/K1 with AI on', async () => {
    const sampleKioskAnomalies = [
      {
        kind: 'kiosk_pin_failed_burst' as const,
        severity: 'high' as const,
        employeeId: null,
        employeeName: null,
        deviceId: null,
        deviceName: null,
        workDate: null,
        count: 2,
        clockSkewSeconds: null,
        detail: '2 locked kiosk PINs',
      },
      {
        kind: 'kiosk_offline_skew' as const,
        severity: 'high' as const,
        employeeId: '00000000-0000-0000-0000-000000000001',
        employeeName: 'Nguyen Van Bi Mat',
        deviceId: '00000000-0000-0000-0000-000000000011',
        deviceName: 'Quay Thu Ngan Bi Mat',
        workDate: '2026-08-12',
        count: 1,
        clockSkewSeconds: 900,
        detail: 'Clock skew +900s',
      },
      {
        kind: 'kiosk_burst_punch' as const,
        severity: 'high' as const,
        employeeId: null,
        employeeName: null,
        deviceId: '00000000-0000-0000-0000-000000000011',
        deviceName: 'Quay Thu Ngan Bi Mat',
        workDate: '2026-08-12',
        count: 3,
        clockSkewSeconds: null,
        detail: '3 punches within 60s',
      },
      {
        kind: 'kiosk_off_shift' as const,
        severity: 'medium' as const,
        employeeId: '00000000-0000-0000-0000-000000000001',
        employeeName: 'Nguyen Van Bi Mat',
        deviceId: '00000000-0000-0000-0000-000000000011',
        deviceName: 'Quay Thu Ngan Bi Mat',
        workDate: '2026-08-12',
        count: 1,
        clockSkewSeconds: null,
        detail: 'Off-shift kiosk punch',
      },
    ];

    const viDet = await reviewAttendanceAnomalies(
      { month: '2026-08', language: 'vi', anomalies: [], kioskAnomalies: sampleKioskAnomalies },
      { generate: null, aiDisabledReason: 'off' },
    );
    expect(viDet.ai).toEqual({ ok: false, reason: 'off' });
    expect(viDet.summary).toContain('kiosk');
    expect(viDet.highlights.length).toBeGreaterThanOrEqual(4);

    const enDet = await reviewAttendanceAnomalies(
      { month: '2026-08', language: 'en', anomalies: [], kioskAnomalies: sampleKioskAnomalies },
      { generate: null, aiDisabledReason: 'off' },
    );
    expect(enDet.ai).toEqual({ ok: false, reason: 'off' });
    expect(enDet.summary).toContain('kiosk');
    expect(enDet.highlights.length).toBeGreaterThanOrEqual(4);

    let capturedPrompt = '';
    const aiOn = await reviewAttendanceAnomalies(
      { month: '2026-08', language: 'vi', anomalies: [], kioskAnomalies: sampleKioskAnomalies },
      {
        generate: async ({ prompt }) => {
          capturedPrompt = prompt;
          return {
            output: {
              summary: 'Tháng 2026-08 ghi nhận 4 tín hiệu bất thường kiosk tại K1 cần quản lý rà soát.',
              highlights: ['E1 chấm công ngoại tuyến lệch đồng hồ trên K1 ngày 2026-08-12.'],
            },
          };
        },
      },
    );
    expect(capturedPrompt).toContain('E1');
    expect(capturedPrompt).toContain('K1');
    expect(capturedPrompt).not.toContain('Nguyen Van Bi Mat');
    expect(capturedPrompt).not.toContain('Quay Thu Ngan Bi Mat');
    expect(aiOn.ai).toEqual({ ok: true, reason: 'ok' });
    expect(aiOn.summary).toContain('Quay Thu Ngan Bi Mat');
    expect(aiOn.highlights[0]).toContain('Nguyen Van Bi Mat');
    expect(aiOn.highlights[0]).toContain('Quay Thu Ngan Bi Mat');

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
        read: async () => ({
          month: '2026-08',
          today: '2026-08-12',
          legalEntityId: '00000000-0000-0000-0000-000000000099',
          lang: 'vi',
          anomalies: [],
          pendingCorrections: [],
          ytdOvertimeAlerts: [],
          compensatoryWorkdayOverlaps: [],
          kioskAnomalies: sampleKioskAnomalies,
        }),
        record: async () => {},
      },
      '00000000-0000-0000-0000-000000000088',
      '00000000-0000-0000-0000-000000000077',
      { month: '2026-08', lang: 'vi' },
    );
    expect(refusedBrief.ai).toEqual({ ok: false, reason: 'refused' });
    expect(refusedBrief.kioskAnomalies).toHaveLength(4);
  });
});

suite('HR Stage 38B S38B-2 Paired Kiosk HTTP Edge, Offline Approval, Ly Anomalies & Vy Watches (#10095)', () => {
  const dbName = `ludy_test_hr38b2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;
  let http: ReturnType<typeof createHttpApp>;
  let httpUnentitled: ReturnType<typeof createHttpApp>;
  let httpTightLimits: ReturnType<typeof createHttpApp>;
  let baseConfig: ReturnType<typeof loadConfig>;
  const store = new MemoryStore();
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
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
      upsertIdentity(db, { issuer: 'hr38b2', subject: `${role}-${tag}`, email: `${role}-${tag}@hr38b2.test`, name });

    const owner = await person('owner', 'Chu Doanh Nghiep');
    const admin = await person('admin', 'Quan Tri Nhan Su');
    const mgrQ1 = await person('mgrq1', 'Quan Ly Chi Nhanh Q1');
    const mgrQ7 = await person('mgrq7', 'Quan Ly Chi Nhanh Q7');
    const staffA = await person('staffa', 'Nguyen Van An');
    const staffB = await person('staffb', 'Tran Thi Binh');
    const staffC = await person('staffc', 'Le Minh Chau');
    const viewer = await person('viewer', 'Nguoi Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 38B-2 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'member'), ($1, $7, 'member'), ($1, $8, 'viewer')`,
      [orgId, admin, mgrQ1, mgrQ7, staffA, staffB, staffC, viewer],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, owner, admin, mgrQ1, mgrQ7, staffA, staffB, staffC, viewer, exec, query };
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
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });

    baseConfig = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: 'test-only-jwt-secret-for-hr-kiosk-edge-0123456789',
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

    const dummyAuth = async (): Promise<AuthUser> => {
      throw new Error('unexpected auth call on public kiosk edge');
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
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('enforces all 4 /api/hr/kiosk/* routes, offline batch approval, RBAC, freeze guards, Ly anomalies, and Vy watches', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();
    const todayVn = vietnamDateNow();
    const currentMonth = todayVn.slice(0, 7);

    const addEmp = async (
      org: typeof o,
      displayName: string,
      userId: string,
      homeLocationId?: string,
    ) => {
      const { employeeId } = await org.exec<HrWritten>(
        org.owner,
        'hr.payroll.employee.add',
        {
          displayName,
          jobTitle: 'Nhan vien cua hang',
          ...(homeLocationId ? { homeLocationId } : {}),
          employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '10000000' },
        },
        asMfa(org.owner),
      );
      await org.exec(org.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(org.owner));
      return employeeId as string;
    };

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
    const locTemp = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN_TMP',
      name: 'Chi nhanh Tam',
    });

    const empA = await addEmp(o, 'Nguyen Van An', o.staffA, locQ1.id);
    const empB = await addEmp(o, 'Tran Thi Binh', o.staffB, locQ7.id);
    const empC = await addEmp(o, 'Le Minh Chau', o.staffC, locQ1.id);
    await addEmp(o2, 'Khac Cong Ty', o2.staffA);

    // Pair kiosk devices across branches & modes
    const pairedQ1 = await o.exec<HrKioskDevicePairResult>(o.mgrQ1, 'hr.kiosk.device.pair', {
      workLocationId: locQ1.id,
      deviceName: 'Kiosk Quay Q1',
      pinEnabled: true,
      qrEnabled: true,
    });
    const pairedQ7 = await o.exec<HrKioskDevicePairResult>(o.mgrQ7, 'hr.kiosk.device.pair', {
      workLocationId: locQ7.id,
      deviceName: 'Kiosk Quay Q7',
      pinEnabled: true,
      qrEnabled: true,
    });
    const pairedPinOnly = await o.exec<HrKioskDevicePairResult>(o.owner, 'hr.kiosk.device.pair', {
      workLocationId: locQ1.id,
      deviceName: 'Kiosk Chi PIN Q1',
      pinEnabled: true,
      qrEnabled: false,
    });
    const pairedQrOnly = await o.exec<HrKioskDevicePairResult>(o.owner, 'hr.kiosk.device.pair', {
      workLocationId: locQ1.id,
      deviceName: 'Kiosk Chi QR Q1',
      pinEnabled: false,
      qrEnabled: true,
    });
    const pairedTempBranch = await o.exec<HrKioskDevicePairResult>(o.owner, 'hr.kiosk.device.pair', {
      workLocationId: locTemp.id,
      deviceName: 'Kiosk Chi Nhanh Tam',
      pinEnabled: true,
      qrEnabled: true,
    });

    // S38B-1 P2 check: bounded limit on device.list and pin.list
    const limitedDevices = await o.query<HrKioskDeviceListResult>(o.owner, 'hr.kiosk.device.list', { limit: 2 });
    expect(limitedDevices.devices).toHaveLength(2);

    // Set employee kiosk PINs
    await o.exec(o.mgrQ1, 'hr.kiosk.pin.set', { employeeId: empA, kioskCode: 'NV0001', pin: '123456' });
    await o.exec(o.mgrQ7, 'hr.kiosk.pin.set', { employeeId: empB, kioskCode: 'NV0002', pin: '246810' });
    await o.exec(o.mgrQ1, 'hr.kiosk.pin.set', { employeeId: empC, kioskCode: 'NV0003', pin: '654321' });

    const limitedPins = await o.query<HrKioskPinListResult>(o.owner, 'hr.kiosk.pin.list', { limit: 1 });
    expect(limitedPins.items).toHaveLength(1);

    const kioskPost = (
      app: ReturnType<typeof createHttpApp>,
      path: string,
      opts: { token?: string; body?: unknown; ip?: string } = {},
    ) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (opts.token) headers['x-ludy-kiosk-token'] = opts.token;
      if (opts.ip) headers['x-forwarded-for'] = opts.ip;
      return app.request(path, {
        method: 'POST',
        headers,
        body: opts.body === undefined ? '{}' : JSON.stringify(opts.body),
      });
    };

    // 1. Query token forbidden (400) + strict security headers
    const qRes = await kioskPost(http, `/api/hr/kiosk/status?kioskToken=${encodeURIComponent(pairedQ1.token)}`, {});
    expect(qRes.status).toBe(400);
    expectKioskSecurityHeaders(qRes);
    expect(await qRes.json()).toMatchObject({ code: 'HR_KIOSK_QUERY_TOKEN_FORBIDDEN' });

    // 2. Opaque 404 on invalid/missing token
    const missingRes = await kioskPost(http, '/api/hr/kiosk/status', {});
    expect(missingRes.status).toBe(404);
    expectKioskSecurityHeaders(missingRes);

    const badTokRes = await kioskPost(http, '/api/hr/kiosk/status', { token: 'lksk_unknown_token_value_1234567890' });
    expect(badTokRes.status).toBe(404);
    expectKioskSecurityHeaders(badTokRes);

    // 3. POST /api/hr/kiosk/status via header and via JSON body kioskToken (zero PII)
    const statusHeaderRes = await kioskPost(http, '/api/hr/kiosk/status', { token: pairedQ1.token });
    expect(statusHeaderRes.status).toBe(200);
    expectKioskSecurityHeaders(statusHeaderRes);
    const statusBody = (await statusHeaderRes.json()) as HrKioskEdgeStatusResult;
    expect(statusBody).toMatchObject({
      branchName: 'Chi nhanh Quan 1',
      branchCode: 'CN_Q1',
      deviceName: 'Kiosk Quay Q1',
      pinEnabled: true,
      qrEnabled: true,
    });
    const statusRaw = JSON.stringify(statusBody);
    expect(statusRaw).not.toContain('Nguyen Van An');
    expect(statusRaw).not.toContain('10000000');
    expect(statusRaw).not.toContain('pinHash');

    const statusJsonTokRes = await kioskPost(http, '/api/hr/kiosk/status', {
      body: { kioskToken: pairedQ1.token },
    });
    expect(statusJsonTokRes.status).toBe(200);

    // 4. POST /api/hr/kiosk/qr (rotating token + nextToken; 403 when qrEnabled=false)
    const qrRes = await kioskPost(http, '/api/hr/kiosk/qr', { token: pairedQ1.token });
    expect(qrRes.status).toBe(200);
    expectKioskSecurityHeaders(qrRes);
    const qrBody = (await qrRes.json()) as HrKioskEdgeQrResult;
    expect(qrBody.token).toMatch(/^lqr1\.[0-9a-f-]{36}\.\d+\.[0-9a-f]{32}$/);
    expect(qrBody.nextToken).toMatch(/^lqr1\.[0-9a-f-]{36}\.\d+\.[0-9a-f]{32}$/);
    expect(qrBody.nextToken).not.toBe(qrBody.token);
    expect([30, 45, 60]).toContain(qrBody.rotationSeconds);

    const qrDisabledRes = await kioskPost(http, '/api/hr/kiosk/qr', { token: pairedPinOnly.token });
    expect(qrDisabledRes.status).toBe(403);
    expect(await qrDisabledRes.json()).toMatchObject({ code: 'HR_KIOSK_QR_DISABLED' });

    // S38B-1 P2 check: hr.self.attendance.check_out validates rotating QR branch match
    const qrQ7 = await o.exec<HrRotatingQrTokenView>(o.mgrQ7, 'hr.attendance.qr.rotating.get', {
      workLocationId: locQ7.id,
    });
    const selfIn = await o.exec<HrAttendanceLogView>(o.staffB, 'hr.self.attendance.check_in', {
      method: 'qr',
      qrToken: qrBody.token,
    });
    expect(selfIn.workLocationId).toBe(locQ1.id);
    await expect(
      o.exec(o.staffB, 'hr.self.attendance.check_out', { qrToken: qrQ7.token }),
    ).rejects.toMatchObject({
      code: 'HR_ATTENDANCE_QR_INVALID',
      status: 400,
      details: { subcode: 'HR_ATTENDANCE_QR_WRONG_BRANCH' },
    });
    const selfOut = await o.exec<HrAttendanceLogView>(o.staffB, 'hr.self.attendance.check_out', {
      qrToken: qrBody.token,
    });
    expect(selfOut.checkedOutAt).not.toBeNull();

    // 5. POST /api/hr/kiosk/punch (online PIN check-in/out, replay, masked zero-PII, lockout, dummy scrypt)
    const punchDisabledRes = await kioskPost(http, '/api/hr/kiosk/punch', {
      token: pairedQrOnly.token,
      body: { kioskCode: 'NV0001', pin: '123456', action: 'check_in', clientPunchId: 'p-disabled-1' },
    });
    expect(punchDisabledRes.status).toBe(403);
    expect(await punchDisabledRes.json()).toMatchObject({ code: 'HR_KIOSK_PIN_DISABLED' });

    const punchInRes = await kioskPost(http, '/api/hr/kiosk/punch', {
      token: pairedQ1.token,
      body: { kioskCode: 'NV0001', pin: '123456', action: 'check_in', clientPunchId: 'p-online-in-1' },
    });
    expect(punchInRes.status).toBe(200);
    expectKioskSecurityHeaders(punchInRes);
    const punchInBody = (await punchInRes.json()) as HrKioskEdgePunchResult;
    expect(punchInBody).toMatchObject({
      punchKind: 'check_in',
      maskedCode: 'NV***01',
      queuedForReview: false,
      alreadyRecorded: false,
      workDate: todayVn,
    });
    const punchInRaw = JSON.stringify(punchInBody);
    expect(punchInRaw).not.toContain('Nguyen Van An');
    expect(punchInRaw).not.toContain('123456');
    expect(punchInRaw).not.toContain('NV0001');

    // Replay returns alreadyRecorded = true
    const punchReplayRes = await kioskPost(http, '/api/hr/kiosk/punch', {
      token: pairedQ1.token,
      body: { kioskCode: 'NV0001', pin: '123456', action: 'check_in', clientPunchId: 'p-online-in-1' },
    });
    expect(punchReplayRes.status).toBe(200);
    expect((await punchReplayRes.json()) as HrKioskEdgePunchResult).toMatchObject({
      alreadyRecorded: true,
      maskedCode: 'NV***01',
    });

    const punchOutRes = await kioskPost(http, '/api/hr/kiosk/punch', {
      token: pairedQ1.token,
      body: { kioskCode: 'NV0001', pin: '123456', action: 'check_out', clientPunchId: 'p-online-out-1' },
    });
    expect(punchOutRes.status).toBe(200);
    expect((await punchOutRes.json()) as HrKioskEdgePunchResult).toMatchObject({
      punchKind: 'check_out',
      maskedCode: 'NV***01',
      queuedForReview: false,
    });

    // Check-out without open check-in (empC) -> 409
    const noCheckInOutRes = await kioskPost(http, '/api/hr/kiosk/punch', {
      token: pairedQ1.token,
      body: { kioskCode: 'NV0003', pin: '654321', action: 'check_out', clientPunchId: 'p-nocheckin-1' },
    });
    expect(noCheckInOutRes.status).toBe(409);
    expect(await noCheckInOutRes.json()).toMatchObject({ code: 'HR_ATTENDANCE_NOT_CHECKED_IN' });

    // Unknown code -> 401 (dummy scrypt)
    const unknownCodeRes = await kioskPost(http, '/api/hr/kiosk/punch', {
      token: pairedQ1.token,
      body: { kioskCode: 'NV9999', pin: '111111', action: 'check_in', clientPunchId: 'p-unknown-1' },
    });
    expect(unknownCodeRes.status).toBe(401);
    expect(await unknownCodeRes.json()).toMatchObject({ code: 'HR_KIOSK_PIN_INVALID' });

    // 5 consecutive wrong PINs on empC -> locks PIN (429) and feeds Ly kiosk_pin_failed_burst
    for (let i = 1; i <= 5; i++) {
      const failRes = await kioskPost(http, '/api/hr/kiosk/punch', {
        token: pairedQ1.token,
        body: { kioskCode: 'NV0003', pin: '000000', action: 'check_in', clientPunchId: `p-wrong-${i}` },
      });
      if (i < 5) {
        expect(failRes.status).toBe(401);
        expect(await failRes.json()).toMatchObject({ code: 'HR_KIOSK_PIN_INVALID' });
      } else {
        expect(failRes.status).toBe(429);
        expect(await failRes.json()).toMatchObject({ code: 'HR_KIOSK_PIN_LOCKED' });
      }
    }
    const lockedRes = await kioskPost(http, '/api/hr/kiosk/punch', {
      token: pairedQ1.token,
      body: { kioskCode: 'NV0003', pin: '654321', action: 'check_in', clientPunchId: 'p-locked-retry' },
    });
    expect(lockedRes.status).toBe(429);
    expect(await lockedRes.json()).toMatchObject({ code: 'HR_KIOSK_PIN_LOCKED' });

    // Oversized body (> 2 KiB on /punch) -> 413
    const hugePunchRes = await kioskPost(http, '/api/hr/kiosk/punch', {
      token: pairedQ1.token,
      body: { kioskCode: 'NV0001', pin: '123456', action: 'check_in', clientPunchId: 'x'.repeat(2500) },
    });
    expect(hugePunchRes.status).toBe(413);
    expect(await hugePunchRes.json()).toMatchObject({ code: 'HR_KIOSK_PAYLOAD_TOO_LARGE' });

    // 6. POST /api/hr/kiosk/offline-sync (batch > 50, > 32 KiB, idempotency, zero direct attendance_log writes)
    const tooManyItems = Array.from({ length: 51 }, (_, idx) => ({
      clientPunchId: `too-many-${idx}`,
      kioskCode: 'NV0001',
      action: 'check_in' as const,
      deviceRecordedAt: `${todayVn}T08:00:00+07:00`,
    }));
    const batchTooLargeRes = await kioskPost(http, '/api/hr/kiosk/offline-sync', {
      token: pairedQ1.token,
      body: { items: tooManyItems },
    });
    expect(batchTooLargeRes.status).toBe(400);
    expect(await batchTooLargeRes.json()).toMatchObject({ code: 'HR_KIOSK_BATCH_TOO_LARGE' });

    const hugeSyncRes = await kioskPost(http, '/api/hr/kiosk/offline-sync', {
      token: pairedQ1.token,
      body: {
        items: [
          {
            clientPunchId: 'y'.repeat(34_000),
            kioskCode: 'NV0001',
            action: 'check_in',
            deviceRecordedAt: `${todayVn}T08:00:00+07:00`,
          },
        ],
      },
    });
    expect(hugeSyncRes.status).toBe(413);
    expect(await hugeSyncRes.json()).toMatchObject({ code: 'HR_KIOSK_PAYLOAD_TOO_LARGE' });

    // Enqueue offline punches across:
    // - 2026-08-10: paired check-in + check-out for empA on Q1 (PIN verified)
    // - todayVn - 00:05:00 / burst + skew in currentMonth for Ly rules & Vy watches
    // - 2026-07-10: for frozen timesheet refusal test
    // - 2026-06-10: for locked payroll refusal test
    const vnHourNow = Number(
      new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', hour12: false }).format(
        new Date(),
      ),
    );
    const skewedTs = new Date(
      vnHourNow === 0 ? Date.now() + 20 * 60_000 : Date.now() - 20 * 60_000,
    ).toISOString();
    const burstBaseMs = new Date(`${todayVn}T03:00:00+07:00`).getTime();
    const burst1 = new Date(burstBaseMs).toISOString();
    const burst2 = new Date(burstBaseMs + 10_000).toISOString();
    const burst3 = new Date(burstBaseMs + 20_000).toISOString();

    const syncQ1Res = await kioskPost(http, '/api/hr/kiosk/offline-sync', {
      token: pairedQ1.token,
      body: {
        items: [
          {
            clientPunchId: 'off-aug10-in',
            kioskCode: 'NV0001',
            pin: '123456',
            action: 'check_in',
            deviceRecordedAt: '2026-08-10T08:00:00+07:00',
          },
          {
            clientPunchId: 'off-aug10-out',
            kioskCode: 'NV0001',
            pin: '123456',
            action: 'check_out',
            deviceRecordedAt: '2026-08-10T17:30:00+07:00',
          },
          {
            clientPunchId: 'off-today-skew',
            kioskCode: 'NV0003',
            action: 'check_in',
            deviceRecordedAt: skewedTs,
          },
          {
            clientPunchId: 'off-burst-1',
            kioskCode: 'NV0001',
            action: 'check_in',
            deviceRecordedAt: burst1,
          },
          {
            clientPunchId: 'off-burst-2',
            kioskCode: 'NV0001',
            action: 'check_out',
            deviceRecordedAt: burst2,
          },
          {
            clientPunchId: 'off-burst-3',
            kioskCode: 'NV0003',
            action: 'check_in',
            deviceRecordedAt: burst3,
          },
          {
            clientPunchId: 'off-jul10-frozen',
            kioskCode: 'NV0001',
            action: 'check_in',
            deviceRecordedAt: '2026-07-10T08:05:00+07:00',
          },
          {
            clientPunchId: 'off-jun10-payroll',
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
    expect(syncQ1Body.acceptedCount).toBe(8);
    expect(syncQ1Body.duplicateCount).toBe(0);
    expect(syncQ1Body.rejectedCount).toBe(0);
    expect(syncQ1Body.results[0]).toMatchObject({
      clientPunchId: 'off-aug10-in',
      maskedCode: 'NV***01',
      status: 'queued',
      queuedForReview: true,
      pinVerified: true,
    });
    expect(syncQ1Body.results[2]).toMatchObject({
      clientPunchId: 'off-today-skew',
      maskedCode: 'NV***03',
      status: 'queued',
      queuedForReview: true,
      pinVerified: false,
      clockSkewSeconds: null,
    });

    // PIN-free unknown code returns indistinguishable opaque queued response with zero DB write
    const syncUnknownNoPinRes = await kioskPost(http, '/api/hr/kiosk/offline-sync', {
      token: pairedQ1.token,
      body: {
        items: [
          {
            clientPunchId: 'off-unknown-nopin',
            kioskCode: 'NV9999',
            action: 'check_in',
            deviceRecordedAt: skewedTs,
          },
        ],
      },
    });
    expect(syncUnknownNoPinRes.status).toBe(200);
    const syncUnknownNoPinBody = (await syncUnknownNoPinRes.json()) as HrKioskEdgeOfflineSyncResult;
    expect(syncUnknownNoPinBody.results[0]).toMatchObject({
      clientPunchId: 'off-unknown-nopin',
      status: 'queued',
      queuedForReview: true,
      pinVerified: false,
      clockSkewSeconds: null,
    });

    // PIN-verified replay returns duplicate without creating another row
    const syncReplayRes = await kioskPost(http, '/api/hr/kiosk/offline-sync', {
      token: pairedQ1.token,
      body: {
        items: [
          {
            clientPunchId: 'off-aug10-in',
            kioskCode: 'NV0001',
            pin: '123456',
            action: 'check_in',
            deviceRecordedAt: '2026-08-10T08:00:00+07:00',
          },
        ],
      },
    });
    expect(syncReplayRes.status).toBe(200);
    const syncReplayBody = (await syncReplayRes.json()) as HrKioskEdgeOfflineSyncResult;
    expect(syncReplayBody.duplicateCount).toBe(1);
    expect(syncReplayBody.results[0]?.status).toBe('duplicate');

    // Also enqueue one offline punch on Q7 device for branch-isolation tests
    const syncQ7Res = await kioskPost(http, '/api/hr/kiosk/offline-sync', {
      token: pairedQ7.token,
      body: {
        items: [
          {
            clientPunchId: 'off-q7-1',
            kioskCode: 'NV0002',
            pin: '246810',
            action: 'check_in',
            deviceRecordedAt: '2026-08-11T08:00:00+07:00',
          },
        ],
      },
    });
    expect(syncQ7Res.status).toBe(200);
    expect(((await syncQ7Res.json()) as HrKioskEdgeOfflineSyncResult).acceptedCount).toBe(1);

    // Confirm ZERO direct attendance_log rows were written by offline-sync for 2026-08-10 or 2026-08-11
    const directLogs = await adminPool.query(
      `SELECT id FROM ludy_hr.attendance_log WHERE org_id = $1 AND work_date IN ('2026-08-10', '2026-08-11')`,
      [o.orgId],
    );
    expect(directLogs.rowCount).toBe(0);

    // 7. Rate limit (429) on punch & offline-sync + opaque 404 for unentitled, app-off, archived branch, revoked device
    const rl1 = await kioskPost(httpTightLimits, '/api/hr/kiosk/punch', {
      token: pairedQ1.token,
      ip: '198.51.100.10',
      body: { kioskCode: 'NV9999', pin: '1111', action: 'check_in', clientPunchId: 'rl-1' },
    });
    expect(rl1.status).toBe(401);
    const rl2 = await kioskPost(httpTightLimits, '/api/hr/kiosk/punch', {
      token: pairedQ1.token,
      ip: '198.51.100.10',
      body: { kioskCode: 'NV9999', pin: '1111', action: 'check_in', clientPunchId: 'rl-2' },
    });
    expect(rl2.status).toBe(429);
    expectKioskSecurityHeaders(rl2);
    expect(await rl2.json()).toMatchObject({ code: 'RATE_LIMITED' });

    const unentitledRes = await kioskPost(httpUnentitled, '/api/hr/kiosk/status', { token: pairedQ1.token });
    expect(unentitledRes.status).toBe(404);
    expectKioskSecurityHeaders(unentitledRes);

    await o.exec(o.owner, 'kernel.org.set_app', { module: 'hr', enabled: false }, asMfa(o.owner));
    const appOffRes = await kioskPost(http, '/api/hr/kiosk/status', { token: pairedQ1.token });
    expect(appOffRes.status).toBe(404);
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'hr', enabled: true }, asMfa(o.owner));

    await o.exec(o.owner, 'hr.workLocation.archive', { locationId: locTemp.id });
    const archivedBranchRes = await kioskPost(http, '/api/hr/kiosk/status', { token: pairedTempBranch.token });
    expect(archivedBranchRes.status).toBe(404);

    await o.exec(o.owner, 'hr.kiosk.device.revoke', { deviceId: pairedPinOnly.device.id });
    const revokedRes = await kioskPost(http, '/api/hr/kiosk/status', { token: pairedPinOnly.token });
    expect(revokedRes.status).toBe(404);

    // 8. Offline Batch Approval oRPC (list + decide, server branch filter & pagination, branch RBAC, idempotency, freeze/payroll lock refusal)
    const ownerList = await o.query<HrKioskOfflinePunchListResult>(o.owner, 'hr.kiosk.offlinePunch.list', {
      reviewStatus: 'pending',
    });
    expect(ownerList.pendingCount).toBe(9);
    expect(ownerList.totalPendingCount).toBe(9);
    expect(ownerList.pendingBranches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ workLocationId: locQ1.id, pendingCount: 8 }),
        expect.objectContaining({ workLocationId: locQ7.id, pendingCount: 1 }),
      ]),
    );

    // Server-side branch filtering applies BEFORE limit/offset pagination, and pendingBranches preserves all authorized branches
    const ownerQ1Page1 = await o.query<HrKioskOfflinePunchListResult>(o.owner, 'hr.kiosk.offlinePunch.list', {
      reviewStatus: 'pending',
      workLocationId: locQ1.id,
      limit: 3,
      offset: 0,
    });
    expect(ownerQ1Page1.items).toHaveLength(3);
    expect(ownerQ1Page1.items.every((item) => item.workLocationId === locQ1.id)).toBe(true);
    expect(ownerQ1Page1.hasMore).toBe(true);
    expect(ownerQ1Page1.pendingCount).toBe(8);
    expect(ownerQ1Page1.totalPendingCount).toBe(9);
    expect(ownerQ1Page1.pendingBranches?.map((b) => b.workLocationId).sort()).toEqual(
      [locQ1.id, locQ7.id].sort(),
    );

    const ownerQ1Page2 = await o.query<HrKioskOfflinePunchListResult>(o.owner, 'hr.kiosk.offlinePunch.list', {
      reviewStatus: 'pending',
      workLocationId: locQ1.id,
      limit: 3,
      offset: 3,
    });
    expect(ownerQ1Page2.items).toHaveLength(3);
    expect(ownerQ1Page2.hasMore).toBe(true);

    const ownerQ1Page3 = await o.query<HrKioskOfflinePunchListResult>(o.owner, 'hr.kiosk.offlinePunch.list', {
      reviewStatus: 'pending',
      workLocationId: locQ1.id,
      limit: 3,
      offset: 6,
    });
    expect(ownerQ1Page3.items).toHaveLength(2);
    expect(ownerQ1Page3.hasMore).toBe(false);
    const paginatedQ1Ids = new Set([
      ...ownerQ1Page1.items.map((i) => i.id),
      ...ownerQ1Page2.items.map((i) => i.id),
      ...ownerQ1Page3.items.map((i) => i.id),
    ]);
    expect(paginatedQ1Ids.size).toBe(8);

    const ownerQ7Filtered = await o.query<HrKioskOfflinePunchListResult>(o.owner, 'hr.kiosk.offlinePunch.list', {
      reviewStatus: 'pending',
      workLocationId: locQ7.id,
      limit: 2,
      offset: 0,
    });
    expect(ownerQ7Filtered.items).toHaveLength(1);
    expect(ownerQ7Filtered.items[0]!.workLocationId).toBe(locQ7.id);
    expect(ownerQ7Filtered.hasMore).toBe(false);
    expect(ownerQ7Filtered.pendingCount).toBe(1);
    expect(ownerQ7Filtered.totalPendingCount).toBe(9);

    const mgrQ1List = await o.query<HrKioskOfflinePunchListResult>(o.mgrQ1, 'hr.kiosk.offlinePunch.list', {
      reviewStatus: 'pending',
    });
    expect(mgrQ1List.items.every((item) => item.workLocationId === locQ1.id)).toBe(true);
    expect(mgrQ1List.pendingCount).toBe(8);
    expect(mgrQ1List.totalPendingCount).toBe(8);
    expect(mgrQ1List.pendingBranches).toEqual([
      expect.objectContaining({ workLocationId: locQ1.id, pendingCount: 8 }),
    ]);

    const mgrQ7List = await o.query<HrKioskOfflinePunchListResult>(o.mgrQ7, 'hr.kiosk.offlinePunch.list', {
      reviewStatus: 'pending',
    });
    expect(mgrQ7List.pendingCount).toBe(1);
    const q7PunchId = mgrQ7List.items[0]!.id;

    // Staff/viewer forbidden; cross-branch filter forbidden for mgrQ1; cross-org sees 0; mgrQ1 cannot decide Q7 punch
    await expect(o.query(o.staffA, 'hr.kiosk.offlinePunch.list', {})).rejects.toMatchObject({ status: 403 });
    await expect(o.query(o.viewer, 'hr.kiosk.offlinePunch.list', {})).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.mgrQ1, 'hr.kiosk.offlinePunch.list', { workLocationId: locQ7.id }),
    ).rejects.toMatchObject({ status: 403 });
    const o2List = await o2.query<HrKioskOfflinePunchListResult>(o2.owner, 'hr.kiosk.offlinePunch.list', {});
    expect(o2List.items).toHaveLength(0);
    await expect(
      o.exec(o.mgrQ1, 'hr.kiosk.offlinePunch.decide', { ids: [q7PunchId], decision: 'approve' }),
    ).rejects.toMatchObject({ status: 404 });

    // Branch manager Q1 approves paired check-in + check-out (2026-08-10) in one batch
    const aug10In = mgrQ1List.items.find((i) => i.clientPunchId === 'off-aug10-in')!;
    const aug10Out = mgrQ1List.items.find((i) => i.clientPunchId === 'off-aug10-out')!;
    const approvedPair = await o.exec<HrKioskOfflinePunchDecideResult>(o.mgrQ1, 'hr.kiosk.offlinePunch.decide', {
      ids: [aug10Out.id, aug10In.id],
      decision: 'approve',
      note: 'Da xac nhan mat mang tai chi nhanh Q1',
    });
    expect(approvedPair.processedCount).toBe(2);
    expect(approvedPair.skippedAlreadyDecidedCount).toBe(0);
    expect(approvedPair.items.every((i) => i.reviewStatus === 'approved' && i.attendanceLogId !== null)).toBe(true);
    expect(approvedPair.items[0]!.attendanceLogId).toBe(approvedPair.items[1]!.attendanceLogId);

    const materialized = await adminPool.query<{
      check_in_method: string;
      offline_queued: boolean;
      work_location_id: string | null;
      status: string;
      worked_minutes: number | null;
    }>(
      `SELECT check_in_method, offline_queued, work_location_id, status, worked_minutes
         FROM ludy_hr.attendance_log
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, approvedPair.items[0]!.attendanceLogId],
    );
    expect(materialized.rows[0]).toMatchObject({
      check_in_method: 'kiosk_pin',
      offline_queued: true,
      work_location_id: locQ1.id,
      status: 'present',
    });

    // Idempotent double-decide
    const doubleDecide = await o.exec<HrKioskOfflinePunchDecideResult>(o.mgrQ1, 'hr.kiosk.offlinePunch.decide', {
      ids: [aug10In.id, aug10Out.id],
      decision: 'approve',
    });
    expect(doubleDecide.processedCount).toBe(0);
    expect(doubleDecide.skippedAlreadyDecidedCount).toBe(2);
    expect(doubleDecide.items.every((i) => i.alreadyDecided)).toBe(true);

    // Reject Q7 offline punch writes zero attendance_log rows
    const rejectedQ7 = await o.exec<HrKioskOfflinePunchDecideResult>(o.mgrQ7, 'hr.kiosk.offlinePunch.decide', {
      ids: [q7PunchId],
      decision: 'reject',
      note: 'Nghi ngo cham cong nham',
    });
    expect(rejectedQ7.processedCount).toBe(1);
    expect(rejectedQ7.items[0]).toMatchObject({ reviewStatus: 'rejected', attendanceLogId: null });
    const q7Logs = await adminPool.query(
      `SELECT id FROM ludy_hr.attendance_log WHERE org_id = $1 AND work_date = '2026-08-11'`,
      [o.orgId],
    );
    expect(q7Logs.rowCount).toBe(0);

    // Frozen timesheet period (2026-07) refuses approval for BOTH owner and branch manager mgrQ1
    const jul10Item = mgrQ1List.items.find((i) => i.clientPunchId === 'off-jul10-frozen')!;
    const pubJul = await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      month: '2026-07',
      notifyEmployees: false,
    });
    await o.exec<HrTimesheetPeriodLockResult>(o.owner, 'hr.timesheet_period.lock', {
      periodId: pubJul.period.id,
      forceLock: true,
      lockNote: 'Chot bang cong thang 7',
    });
    await expect(
      o.exec(o.owner, 'hr.kiosk.offlinePunch.decide', { ids: [jul10Item.id], decision: 'approve' }),
    ).rejects.toMatchObject({ code: 'HR_KIOSK_TIMESHEET_LOCKED', status: 409 });
    await expect(
      o.exec(o.mgrQ1, 'hr.kiosk.offlinePunch.decide', { ids: [jul10Item.id], decision: 'approve' }),
    ).rejects.toMatchObject({ code: 'HR_KIOSK_TIMESHEET_LOCKED', status: 409 });

    // Approved/locked payroll run (2026-06) refuses approval for BOTH owner and branch manager mgrQ1
    const jun10Item = mgrQ1List.items.find((i) => i.clientPunchId === 'off-jun10-payroll')!;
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
    ).rejects.toMatchObject({ code: 'HR_KIOSK_PAYROLL_LOCKED', status: 409 });
    await expect(
      o.exec(o.mgrQ1, 'hr.kiosk.offlinePunch.decide', { ids: [jun10Item.id], decision: 'approve' }),
    ).rejects.toMatchObject({ code: 'HR_KIOSK_PAYROLL_LOCKED', status: 409 });

    // 9. Ly 4 deterministic kiosk anomaly rules (llmCost: 0)
    // Add a narrow shift assignment on todayVn so empA's online punch outside the shift triggers kiosk_off_shift
    // (Use 18:00-19:00 before noon VN and 06:00-07:00 from noon onward, always >= 5h away from the punch.)
    const shiftStart = vnHourNow < 12 ? 18 * 60 : 6 * 60;
    const shiftEnd = shiftStart + 60;
    const offShiftTpl = await o.exec<HrShiftTemplateView>(o.owner, 'hr.shift.template.create', {
      code: 'CA_TEST_OFF',
      name: 'Ca kiem thu lech ca',
      startMinute: shiftStart,
      endMinute: shiftEnd,
      breakMinutes: 0,
    });
    await o.exec(o.owner, 'hr.shift.assignment.upsert', {
      employeeId: empA,
      shiftTemplateId: offShiftTpl.id,
      workDate: todayVn,
    });

    const snapshot = await o.query<HrAttendanceAnomaliesSnapshot>(o.owner, 'hr.attendance.anomalies.read', {
      month: currentMonth,
      lang: 'vi',
    });
    const kioskKinds = new Set((snapshot.kioskAnomalies ?? []).map((k) => k.kind));
    expect(kioskKinds.has('kiosk_pin_failed_burst')).toBe(true);
    expect(kioskKinds.has('kiosk_offline_skew')).toBe(true);
    expect(kioskKinds.has('kiosk_burst_punch')).toBe(true);
    expect(kioskKinds.has('kiosk_off_shift')).toBe(true);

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
    expect(briefOff.summary).toBeTruthy();
    expect((briefOff.summary ?? '').length).toBeGreaterThan(0);

    // 10. VyTasksRail operational watches (hr.action_feed, llmCost: 0, role & branch scoped)
    const ownerFeed = await o.query<HrActionFeedResult>(o.owner, 'hr.action_feed', {});
    expect(ownerFeed.llmCost).toBe(0);
    expect(ownerFeed.items.some((i) => i.id === 'kiosk-offline-pending' && i.category === 'kiosk_offline_pending')).toBe(
      true,
    );
    expect(ownerFeed.items.some((i) => i.id === 'kiosk-anomaly-review' && i.category === 'kiosk_anomaly_review')).toBe(
      true,
    );

    const mgrQ1Feed = await o.query<HrActionFeedResult>(o.mgrQ1, 'hr.action_feed', {});
    expect(mgrQ1Feed.llmCost).toBe(0);
    expect(mgrQ1Feed.items.some((i) => i.id === 'kiosk-offline-pending')).toBe(true);
    expect(mgrQ1Feed.items.some((i) => i.id === 'kiosk-anomaly-review')).toBe(true);

    // mgrQ7 rejected its only offline punch and has zero Q7 high-skew punches -> no kiosk watches for Q7
    const mgrQ7Feed = await o.query<HrActionFeedResult>(o.mgrQ7, 'hr.action_feed', {});
    expect(mgrQ7Feed.llmCost).toBe(0);
    expect(mgrQ7Feed.items.some((i) => i.id === 'kiosk-offline-pending')).toBe(false);
    expect(mgrQ7Feed.items.some((i) => i.id === 'kiosk-anomaly-review')).toBe(false);

    // Regular staff and viewer never see manager kiosk watches
    const staffFeed = await o.query<HrActionFeedResult>(o.staffA, 'hr.action_feed', {});
    expect(staffFeed.items.some((i) => i.id === 'kiosk-offline-pending' || i.id === 'kiosk-anomaly-review')).toBe(
      false,
    );
    const viewerFeed = await o.query<HrActionFeedResult>(o.viewer, 'hr.action_feed', {});
    expect(viewerFeed.items.some((i) => i.id === 'kiosk-offline-pending' || i.id === 'kiosk-anomaly-review')).toBe(
      false,
    );
  }, 180_000);
});
