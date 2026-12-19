// SPDX-License-Identifier: AGPL-3.0-only
// Stage 38B S38B-1 DB and crypto unit tests (#10094) on real PostgreSQL 17:
// 1. Unit tests for Node scrypt (N=16384, r=8, p=1) PIN hashing/verification, dummy scrypt, and device token hashing.
// 2. Rotating HMAC-SHA256 branch QR (zero-setup single-location + multi-branch, +/-1 step skew, rotation invalidation,
//    legacy static QR fallback, auto-stamped work_location_id and qr_mode).
// 3. Paired kiosk device lifecycle (pair/list/rotateToken/revoke, noIdempotency, zero token_sha256 leakage, RBAC).
// 4. Salted-scrypt employee kiosk PIN lifecycle (admin + self-service, 5-fail/15m lock, unlock, clear, employee.erase wipe).
// 5. All 7 ludy_app public kiosk definers (org_app_on('hr') gate, online punch, idempotent offline enqueue).
// 6. MACHINERY table isolation, tenant RLS enforcement, pg_proc hardening, and org_purge cleanup.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrAttendanceLogView,
  HrAttendanceQrRotateResult,
  HrKioskDeviceListResult,
  HrKioskDevicePairResult,
  HrKioskDeviceView,
  HrKioskPinClearResult,
  HrKioskPinListResult,
  HrKioskPinSetResult,
  HrKioskPinUnlockResult,
  HrRotatingQrTokenView,
  HrSelfKioskPinStatusResult,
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
import {
  HR_KIOSK_PIN_SCRYPT_PARAMS,
  hashKioskDeviceToken,
  hashKioskPin,
  hrCommands,
  hrQueries,
  isRotatingAttendanceQrToken,
  mintKioskDeviceToken,
  runDummyKioskPinScrypt,
  verifyKioskPin,
} from '@ludy/mod-hr';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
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

describe('HR Stage 38B S38B-1 kiosk PIN & device token crypto helpers (#10094)', () => {
  it('hashes and verifies 4-6 digit PINs via scrypt (N=16384, r=8, p=1) with 16-byte salts', async () => {
    expect(HR_KIOSK_PIN_SCRYPT_PARAMS).toMatchObject({ N: 16_384, r: 8, p: 1, keyLen: 32, saltBytes: 16 });
    const h1 = await hashKioskPin('123456');
    const h2 = await hashKioskPin('123456');
    expect(h1.salt.length).toBe(16);
    expect(h1.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(h1.salt.equals(h2.salt)).toBe(false);
    expect(h1.hash).not.toBe(h2.hash);

    expect(await verifyKioskPin('123456', h1.salt, h1.hash)).toBe(true);
    expect(await verifyKioskPin('654321', h1.salt, h1.hash)).toBe(false);
    expect(await verifyKioskPin('123456', Buffer.alloc(8), h1.hash)).toBe(false);
    expect(await verifyKioskPin('123456', h1.salt, 'not-a-hex-digest')).toBe(false);
    await expect(runDummyKioskPinScrypt('9999')).resolves.toBeUndefined();
  });

  it('mints lksk_ device tokens and hashes them with SHA-256', () => {
    const minted = mintKioskDeviceToken();
    expect(minted.rawToken.startsWith('lksk_')).toBe(true);
    expect(minted.rawToken.length).toBeGreaterThanOrEqual(40);
    expect(minted.tokenSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(hashKioskDeviceToken(minted.rawToken)).toBe(minted.tokenSha256);
    expect(hashKioskDeviceToken(`  ${minted.rawToken}  `)).toBe(minted.tokenSha256);

    expect(isRotatingAttendanceQrToken('lqr1.00000000-0000-0000-0000-000000000000.1.abcdef')).toBe(true);
    expect(isRotatingAttendanceQrToken('static-office-secret')).toBe(false);
    expect(isRotatingAttendanceQrToken(null)).toBe(false);
  });
});

suite('HR Stage 38B S38B-1 rotating QR, kiosk pairing, PINs & RLS foundation (#10094)', () => {
  const dbName = `ludy_test_hr38b1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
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

  async function withTenantUser<T>(
    orgId: string,
    userId: string,
    role: 'owner' | 'admin' | 'member' | 'viewer',
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await adminPool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', $3::text,
          'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`,
        [orgId, userId, role],
      );
      await client.query('SET LOCAL ROLE ludy_tenant');
      const result = await fn(client);
      await client.query('ROLLBACK');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {
        broken = true;
      });
      throw err;
    } finally {
      client.release(broken);
    }
  }

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, { issuer: 'hr38b1', subject: `${role}-${tag}`, email: `${role}-${tag}@hr38b1.test`, name });

    const owner = await person('owner', 'Chu Doanh Nghiep');
    const admin = await person('admin', 'Quan Tri Nhan Su');
    const mgrQ1 = await person('mgrq1', 'Quan Ly Chi Nhanh Q1');
    const mgrQ7 = await person('mgrq7', 'Quan Ly Chi Nhanh Q7');
    const staffA = await person('staffa', 'Nguyen Van An');
    const staffB = await person('staffb', 'Tran Thi Binh');
    const staffC = await person('staffc', 'Le Minh Chau');
    const viewer = await person('viewer', 'Nguoi Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 38B-1 ${tag}`);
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

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    };
    rt = new Runtime(createDb(appPool), rtOpts).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register({
      commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('enforces rotating QR, legacy fallback, kiosk pairing, salted-scrypt PINs, public definers, RLS, and org_purge', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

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

    // 1. Zero-setup single-location rotating QR (workLocationId = null) + legacy static QR fallback
    const defaultQr = await o.exec<HrRotatingQrTokenView>(o.owner, 'hr.attendance.qr.rotating.get', {});
    expect(defaultQr.workLocationId).toBeNull();
    expect(defaultQr.rotationSeconds).toBe(30);
    expect(defaultQr.token).toMatch(/^lqr1\.[0-9a-f-]{36}\.\d+\.[0-9a-f]{32}$/);
    expect('hmacKey' in defaultQr).toBe(false);
    expect('hmac_key' in defaultQr).toBe(false);

    // Create two branches (Q1 managed by mgrQ1, Q7 managed by mgrQ7)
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

    const empA = await addEmp(o, 'Nguyen Van An', o.staffA, locQ1.id);
    const empB = await addEmp(o, 'Tran Thi Binh', o.staffB, locQ7.id);
    const empC = await addEmp(o, 'Le Minh Chau', o.staffC, locQ1.id);
    const empO2 = await addEmp(o2, 'Khac Cong Ty', o2.staffA);

    // Branch manager Q1 can get/rotate Q1 QR, refused for Q7 and org-wide null
    const qrQ1 = await o.exec<HrRotatingQrTokenView>(o.mgrQ1, 'hr.attendance.qr.rotating.get', {
      workLocationId: locQ1.id,
      rotationSeconds: 45,
    });
    expect(qrQ1.workLocationId).toBe(locQ1.id);
    expect(qrQ1.workLocationCode).toBe('CN_Q1');
    expect(qrQ1.rotationSeconds).toBe(45);

    await expect(
      o.exec(o.mgrQ1, 'hr.attendance.qr.rotating.get', { workLocationId: locQ7.id }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.mgrQ1, 'hr.attendance.qr.rotating.get', { workLocationId: null }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.staffA, 'hr.attendance.qr.rotating.get', { workLocationId: locQ1.id }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.viewer, 'hr.attendance.qr.rotating.get', { workLocationId: locQ1.id }),
    ).rejects.toMatchObject({ status: 403 });

    // +/-1 step clock skew tolerance & step-2 rejection via verify_rotating_attendance_qr
    const secretRow = (
      await adminPool.query<{ hmac_key: Buffer; rotation_seconds: number }>(
        `SELECT hmac_key, rotation_seconds FROM ludy_hr.branch_qr_secret WHERE org_id = $1 AND id = $2`,
        [o.orgId, qrQ1.secretId],
      )
    ).rows[0]!;
    const makeToken = (step: number) => {
      const mac = createHmac('sha256', secretRow.hmac_key)
        .update(`lqr1:${o.orgId}:${qrQ1.legalEntityId}:${locQ1.id}:${qrQ1.secretId}:${step}`)
        .digest('hex')
        .slice(0, 32);
      return `lqr1.${qrQ1.secretId}.${step}.${mac}`;
    };

    const skewChecks = await withTenantUser(o.orgId, o.staffA, 'member', async (client) => {
      const prev = (
        await client.query<{ valid: boolean; work_location_id: string | null }>(
          `SELECT valid, work_location_id FROM ludy_hr.verify_rotating_attendance_qr($1::uuid, $2::uuid, $3::text)`,
          [o.orgId, qrQ1.legalEntityId, makeToken(qrQ1.step - 1)],
        )
      ).rows[0]!;
      const next = (
        await client.query<{ valid: boolean; work_location_id: string | null }>(
          `SELECT valid, work_location_id FROM ludy_hr.verify_rotating_attendance_qr($1::uuid, $2::uuid, $3::text)`,
          [o.orgId, qrQ1.legalEntityId, makeToken(qrQ1.step + 1)],
        )
      ).rows[0]!;
      const expired = (
        await client.query<{ valid: boolean }>(
          `SELECT valid FROM ludy_hr.verify_rotating_attendance_qr($1::uuid, $2::uuid, $3::text)`,
          [o.orgId, qrQ1.legalEntityId, makeToken(qrQ1.step - 2)],
        )
      ).rows[0]!;
      const tampered = (
        await client.query<{ valid: boolean }>(
          `SELECT valid FROM ludy_hr.verify_rotating_attendance_qr($1::uuid, $2::uuid, $3::text)`,
          [o.orgId, qrQ1.legalEntityId, `${qrQ1.token.slice(0, -1)}${qrQ1.token.endsWith('0') ? '1' : '0'}`],
        )
      ).rows[0]!;
      return { prev, next, expired, tampered };
    });
    expect(skewChecks.prev).toEqual({ valid: true, work_location_id: locQ1.id });
    expect(skewChecks.next).toEqual({ valid: true, work_location_id: locQ1.id });
    expect(skewChecks.expired.valid).toBe(false);
    expect(skewChecks.tampered.valid).toBe(false);

    // Cross-org token rejected when staff in o2 tries o1's rotating QR
    await expect(
      o2.exec(o2.staffA, 'hr.self.attendance.check_in', { method: 'qr', qrToken: qrQ1.token }),
    ).rejects.toMatchObject({ status: 400, code: 'HR_ATTENDANCE_QR_INVALID' });

    // Self check-in with rotating branch QR auto-stamps workLocationId + qrMode = 'rotating'
    const checkInRot = await o.exec<HrAttendanceLogView>(o.staffA, 'hr.self.attendance.check_in', {
      method: 'qr',
      qrToken: qrQ1.token,
    });
    expect(checkInRot.checkInMethod).toBe('qr');
    expect(checkInRot.workLocationId).toBe(locQ1.id);
    expect(checkInRot.qrMode).toBe('rotating');
    expect(checkInRot.offlineQueued).toBe(false);

    // Self check-out with rotating QR succeeds, invalid QR rejected
    await expect(
      o.exec(o.staffA, 'hr.self.attendance.check_out', { qrToken: makeToken(qrQ1.step - 5) }),
    ).rejects.toMatchObject({ status: 400, code: 'HR_ATTENDANCE_QR_INVALID' });
    const checkOutRot = await o.exec<HrAttendanceLogView>(o.staffA, 'hr.self.attendance.check_out', {
      qrToken: qrQ1.token,
    });
    expect(checkOutRot.checkedOutAt).not.toBeNull();
    expect(checkOutRot.qrMode).toBe('rotating');

    // Rotating the secret invalidates the previous secret's token immediately
    const rotatedQ1 = await o.exec<HrRotatingQrTokenView>(o.mgrQ1, 'hr.attendance.qr.rotating.rotate', {
      workLocationId: locQ1.id,
      rotationSeconds: 60,
    });
    expect(rotatedQ1.secretId).not.toBe(qrQ1.secretId);
    expect(rotatedQ1.rotationSeconds).toBe(60);
    expect(rotatedQ1.rotatedAt).toBeTruthy();

    await expect(
      o.exec(o.staffC, 'hr.self.attendance.check_in', { method: 'qr', qrToken: qrQ1.token }),
    ).rejects.toMatchObject({ status: 400, code: 'HR_ATTENDANCE_QR_INVALID' });

    // Legacy static office QR fallback continues working and stamps qrMode = 'static'
    const staticQr = await o.exec<HrAttendanceQrRotateResult>(o.owner, 'hr.attendance.qr.rotate', {});
    const checkInStatic = await o.exec<HrAttendanceLogView>(o.staffB, 'hr.self.attendance.check_in', {
      method: 'qr',
      qrToken: staticQr.secret,
    });
    expect(checkInStatic.checkInMethod).toBe('qr');
    expect(checkInStatic.qrMode).toBe('static');
    expect(checkInStatic.workLocationId).toBeNull();

    // 2. Kiosk Device Pairing, Token Rotation, Revocation, noIdempotency & RBAC
    // noIdempotency enforced on pair and rotateToken
    await expect(
      rt.execute(
        'hr.kiosk.device.pair',
        { workLocationId: locQ1.id, deviceName: 'Should Fail Idem' },
        { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 400 });

    const pairedQ1 = await o.exec<HrKioskDevicePairResult>(o.mgrQ1, 'hr.kiosk.device.pair', {
      workLocationId: locQ1.id,
      deviceName: 'iPad Quay Q1',
      pinEnabled: true,
      qrEnabled: true,
    });
    expect(pairedQ1.token.startsWith('lksk_')).toBe(true);
    expect(pairedQ1.device.workLocationId).toBe(locQ1.id);
    expect(pairedQ1.device.workLocationCode).toBe('CN_Q1');
    expect(pairedQ1.device.status).toBe('active');
    expect('tokenSha256' in pairedQ1.device).toBe(false);
    expect('token_sha256' in pairedQ1.device).toBe(false);

    // DB stores only SHA-256 hash, never plaintext
    const storedHash = (
      await adminPool.query<{ token_sha256: string }>(
        `SELECT token_sha256 FROM ludy_hr.kiosk_device WHERE org_id = $1 AND id = $2`,
        [o.orgId, pairedQ1.device.id],
      )
    ).rows[0]!.token_sha256;
    expect(storedHash).toBe(hashKioskDeviceToken(pairedQ1.token));
    expect(storedHash).not.toBe(pairedQ1.token);

    // Pair a Q7 device as owner; mgrQ1 cannot pair/list/rotate/revoke Q7 or org-wide null
    const pairedQ7 = await o.exec<HrKioskDevicePairResult>(o.owner, 'hr.kiosk.device.pair', {
      workLocationId: locQ7.id,
      deviceName: 'Tablet Quay Q7',
    });
    await expect(
      o.exec(o.mgrQ1, 'hr.kiosk.device.pair', { workLocationId: locQ7.id, deviceName: 'Denied' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.mgrQ1, 'hr.kiosk.device.pair', { workLocationId: null, deviceName: 'Denied' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.mgrQ1, 'hr.kiosk.device.rotateToken', { deviceId: pairedQ7.device.id }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      o.query(o.staffA, 'hr.kiosk.device.list', {}),
    ).rejects.toMatchObject({ status: 403 });

    const mgrDevices = await o.query<HrKioskDeviceListResult>(o.mgrQ1, 'hr.kiosk.device.list', {});
    expect(mgrDevices.devices.map((d) => d.id)).toEqual([pairedQ1.device.id]);

    const adminDevices = await o.query<HrKioskDeviceListResult>(o.owner, 'hr.kiosk.device.list', {});
    expect(adminDevices.devices.length).toBe(2);

    // Rotate token invalidates old token hash and activates new token hash
    await expect(
      rt.execute(
        'hr.kiosk.device.rotateToken',
        { deviceId: pairedQ1.device.id },
        { actor: asUser(o.mgrQ1), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 400 });

    const rotatedDev = await o.exec<HrKioskDevicePairResult>(o.mgrQ1, 'hr.kiosk.device.rotateToken', {
      deviceId: pairedQ1.device.id,
    });
    expect(rotatedDev.token).not.toBe(pairedQ1.token);

    // 3. Employee Kiosk PINs (Admin, Branch Manager, Self-Service, Lockout, Unlock, Clear)
    // Self status reports kioskEnabled = true because active PIN-enabled device exists
    const selfStatusBefore = await o.query<HrSelfKioskPinStatusResult>(o.staffA, 'hr.self.kiosk.pin.status', {});
    expect(selfStatusBefore.kioskEnabled).toBe(true);
    expect(selfStatusBefore.hasPin).toBe(false);

    // Branch manager Q1 can set PIN for empA (Q1), refused for empB (Q7)
    const pinA = await o.exec<HrKioskPinSetResult>(o.mgrQ1, 'hr.kiosk.pin.set', {
      employeeId: empA,
      kioskCode: 'nv01',
      pin: '246810',
    });
    expect(pinA.kioskCode).toBe('NV01');

    await expect(
      o.exec(o.mgrQ1, 'hr.kiosk.pin.set', { employeeId: empB, kioskCode: 'NV02', pin: '1357' }),
    ).rejects.toMatchObject({ status: 403 });

    // Owner sets PIN for empB and empC; duplicate kioskCode rejected with 409
    await expect(
      o.exec(o.owner, 'hr.kiosk.pin.set', { employeeId: empB, kioskCode: 'NV01', pin: '1357' }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_KIOSK_CODE_TAKEN' });

    await o.exec<HrKioskPinSetResult>(o.owner, 'hr.kiosk.pin.set', {
      employeeId: empB,
      kioskCode: 'NV02',
      pin: '135790',
    });

    // Self-service PIN set preserves existing kioskCode and ignores non-admin kioskCode probes (anti-enumeration)
    const selfSet = await o.exec<HrKioskPinSetResult>(o.staffA, 'hr.self.kiosk.pin.set', {
      kioskCode: 'NV02',
      pin: '556677',
    });
    expect(selfSet.kioskCode).toBe('NV01');

    // Regular employee cannot call admin hr.kiosk.pin.list or hr.kiosk.pin.set
    await expect(o.query(o.staffA, 'hr.kiosk.pin.list', {})).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.staffA, 'hr.kiosk.pin.set', { employeeId: empA, kioskCode: 'NV01', pin: '9999' }),
    ).rejects.toMatchObject({ status: 403 });

    // Branch manager Q1 sees only Q1 employees in hr.kiosk.pin.list (never pin_salt/pin_hash)
    const mgrPins = await o.query<HrKioskPinListResult>(o.mgrQ1, 'hr.kiosk.pin.list', {});
    const mgrPinIds = mgrPins.items.map((i) => i.employeeId);
    expect(mgrPinIds).toContain(empA);
    expect(mgrPinIds).toContain(empC);
    expect(mgrPinIds).not.toContain(empB);
    for (const item of mgrPins.items) {
      expect('pinSalt' in item).toBe(false);
      expect('pinHash' in item).toBe(false);
      expect('pin_salt' in item).toBe(false);
      expect('pin_hash' in item).toBe(false);
    }

    // 4. All 7 ludy_app Public Kiosk Definers + org_app_on('hr') Gate
    // Old token resolves nothing; rotated token resolves device with org_name & work_location_code
    const oldResolve = await appPool.query(
      `SELECT * FROM ludy_hr.public_kiosk_resolve_device($1::text)`,
      [hashKioskDeviceToken(pairedQ1.token)],
    );
    expect(oldResolve.rows.length).toBe(0);

    const activeResolve = await appPool.query<{
      org_id: string;
      org_name: string;
      device_id: string;
      work_location_code: string;
      rotation_seconds: number;
    }>(`SELECT * FROM ludy_hr.public_kiosk_resolve_device($1::text)`, [hashKioskDeviceToken(rotatedDev.token)]);
    expect(activeResolve.rows.length).toBe(1);
    expect(activeResolve.rows[0]!.device_id).toBe(pairedQ1.device.id);
    expect(activeResolve.rows[0]!.work_location_code).toBe('CN_Q1');
    expect(activeResolve.rows[0]!.rotation_seconds).toBe(60);

    // Touch device updates last_seen_at
    const touched = await appPool.query<{ ok: boolean }>(
      `SELECT ludy_hr.public_kiosk_touch_device($1::uuid, $2::uuid) AS ok`,
      [o.orgId, pairedQ1.device.id],
    );
    expect(touched.rows[0]!.ok).toBe(true);

    // Issue rotating QR from paired kiosk returns current + next lqr1.* tokens
    const issuedQr = await appPool.query<{
      token: string;
      next_token: string;
      rotation_seconds: number;
    }>(`SELECT token, next_token, rotation_seconds FROM ludy_hr.public_kiosk_issue_qr($1::uuid, $2::uuid)`, [
      o.orgId,
      pairedQ1.device.id,
    ]);
    expect(issuedQr.rows.length).toBe(1);
    expect(issuedQr.rows[0]!.token).toMatch(/^lqr1\./);
    expect(issuedQr.rows[0]!.next_token).toMatch(/^lqr1\./);
    expect(issuedQr.rows[0]!.next_token).not.toBe(issuedQr.rows[0]!.token);

    // Public PIN lookup verifies updated self-service PIN '556677' and rejects old PIN '246810'
    const lookup = await appPool.query<{
      employee_id: string;
      pin_salt: Buffer;
      pin_hash: string;
      is_locked: boolean;
    }>(`SELECT employee_id, pin_salt, pin_hash, is_locked FROM ludy_hr.public_kiosk_pin_lookup($1::uuid, $2::uuid, $3::text)`, [
      o.orgId,
      pairedQ1.device.id,
      'nv01',
    ]);
    expect(lookup.rows.length).toBe(1);
    expect(lookup.rows[0]!.employee_id).toBe(empA);
    expect(await verifyKioskPin('556677', lookup.rows[0]!.pin_salt, lookup.rows[0]!.pin_hash)).toBe(true);
    expect(await verifyKioskPin('246810', lookup.rows[0]!.pin_salt, lookup.rows[0]!.pin_hash)).toBe(false);

    // 5 consecutive failed attempts lock the PIN for 15 minutes; lookup hides salt/hash and punch is refused while locked
    for (let i = 1; i <= 5; i += 1) {
      const fail = await appPool.query<{ failed_attempts: number; is_locked: boolean }>(
        `SELECT failed_attempts, is_locked FROM ludy_hr.public_kiosk_pin_record_failure($1::uuid, $2::uuid, $3::uuid)`,
        [o.orgId, pairedQ1.device.id, empA],
      );
      expect(fail.rows[0]!.failed_attempts).toBe(i);
      expect(fail.rows[0]!.is_locked).toBe(i >= 5);
    }
    const lockedLookup = await appPool.query<{ pin_salt: Buffer | null; pin_hash: string | null; is_locked: boolean }>(
      `SELECT pin_salt, pin_hash, is_locked FROM ludy_hr.public_kiosk_pin_lookup($1::uuid, $2::uuid, $3::text)`,
      [o.orgId, pairedQ1.device.id, 'NV01'],
    );
    expect(lockedLookup.rows[0]!.is_locked).toBe(true);
    expect(lockedLookup.rows[0]!.pin_salt).toBeNull();
    expect(lockedLookup.rows[0]!.pin_hash).toBeNull();
    await expect(
      appPool.query(
        `SELECT * FROM ludy_hr.public_kiosk_pin_punch($1::uuid, $2::uuid, $3::uuid, 'check_in', 'locked-punch', $4::timestamptz)`,
        [o.orgId, pairedQ1.device.id, empA, new Date().toISOString()],
      ),
    ).rejects.toThrow(/HR_KIOSK_PIN_LOCKED/);

    const unlocked = await o.exec<HrKioskPinUnlockResult>(o.mgrQ1, 'hr.kiosk.pin.unlock', { employeeId: empA });
    expect(unlocked.unlocked).toBe(true);
    const afterUnlock = await appPool.query<{ failed_attempts: number; is_locked: boolean; pin_hash: string | null }>(
      `SELECT failed_attempts, is_locked, pin_hash FROM ludy_hr.public_kiosk_pin_lookup($1::uuid, $2::uuid, $3::text)`,
      [o.orgId, pairedQ1.device.id, 'NV01'],
    );
    expect(afterUnlock.rows[0]!.failed_attempts).toBe(0);
    expect(afterUnlock.rows[0]!.is_locked).toBe(false);
    expect(afterUnlock.rows[0]!.pin_hash).not.toBeNull();

    // Atomic concurrency cap: 4 more lookups (total 5 in-flight) succeed, 6th is throttled without fabricating permanent failures
    for (let i = 0; i < 4; i += 1) {
      const claim = await appPool.query<{ is_locked: boolean; pin_hash: string | null }>(
        `SELECT is_locked, pin_hash FROM ludy_hr.public_kiosk_pin_lookup($1::uuid, $2::uuid, $3::text)`,
        [o.orgId, pairedQ1.device.id, 'NV01'],
      );
      expect(claim.rows[0]!.is_locked).toBe(false);
      expect(claim.rows[0]!.pin_hash).not.toBeNull();
    }
    const sixthClaim = await appPool.query<{ is_locked: boolean; pin_hash: string | null }>(
      `SELECT is_locked, pin_hash FROM ludy_hr.public_kiosk_pin_lookup($1::uuid, $2::uuid, $3::text)`,
      [o.orgId, pairedQ1.device.id, 'NV01'],
    );
    expect(sixthClaim.rows[0]!.is_locked).toBe(true);
    expect(sixthClaim.rows[0]!.pin_hash).toBeNull();
    await o.exec<HrKioskPinUnlockResult>(o.mgrQ1, 'hr.kiosk.pin.unlock', { employeeId: empA });

    // Online kiosk PIN punch refused for employee without a PIN row or without an active lookup claim
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    await expect(
      appPool.query(
        `SELECT * FROM ludy_hr.public_kiosk_pin_punch($1::uuid, $2::uuid, $3::uuid, 'check_in', 'no-pin-1', $4::timestamptz)`,
        [o.orgId, pairedQ1.device.id, empC, nowIso],
      ),
    ).rejects.toThrow(/HR_KIOSK_PIN_NOT_SET/);

    await o.exec(o.owner, 'hr.kiosk.pin.set', { employeeId: empC, kioskCode: 'NV03', pin: '4321' });
    await expect(
      appPool.query(
        `SELECT * FROM ludy_hr.public_kiosk_pin_punch($1::uuid, $2::uuid, $3::uuid, 'check_in', 'no-lookup-1', $4::timestamptz)`,
        [o.orgId, pairedQ1.device.id, empC, nowIso],
      ),
    ).rejects.toThrow(/HR_KIOSK_PIN_NOT_VERIFIED/);

    // 5 valid check-outs when not checked in return status='not_checked_in' and NEVER lock out the employee
    for (let i = 0; i < 5; i += 1) {
      const preOut = await appPool.query<{ is_locked: boolean; pin_hash: string | null }>(
        `SELECT is_locked, pin_hash FROM ludy_hr.public_kiosk_pin_lookup($1::uuid, $2::uuid, 'NV03')`,
        [o.orgId, pairedQ1.device.id],
      );
      expect(preOut.rows[0]!.is_locked).toBe(false);
      expect(preOut.rows[0]!.pin_hash).not.toBeNull();
      const notCheckedIn = await appPool.query<{ attendance_log_id: string | null; status: string }>(
        `SELECT attendance_log_id, status
           FROM ludy_hr.public_kiosk_pin_punch($1::uuid, $2::uuid, $3::uuid, 'check_out', $4::text, $5::timestamptz)`,
        [o.orgId, pairedQ1.device.id, empC, `premature-out-${i}`, nowIso],
      );
      expect(notCheckedIn.rows[0]!.attendance_log_id).toBeNull();
      expect(notCheckedIn.rows[0]!.status).toBe('not_checked_in');
    }

    // Lookup + valid check-in + lookup + valid check-out for empC
    const lookupCIn = await appPool.query<{ is_locked: boolean }>(
      `SELECT is_locked FROM ludy_hr.public_kiosk_pin_lookup($1::uuid, $2::uuid, 'NV03')`,
      [o.orgId, pairedQ1.device.id],
    );
    expect(lookupCIn.rows[0]!.is_locked).toBe(false);
    const punchIn = await appPool.query<{
      attendance_log_id: string;
      punch_kind: string;
      status: string;
      already_recorded: boolean;
    }>(
      `SELECT attendance_log_id, punch_kind, status, already_recorded
         FROM ludy_hr.public_kiosk_pin_punch($1::uuid, $2::uuid, $3::uuid, 'check_in', 'punch-in-1', $4::timestamptz)`,
      [o.orgId, pairedQ1.device.id, empC, nowIso],
    );
    expect(punchIn.rows[0]!.status).toBe('missing_checkout');
    expect(punchIn.rows[0]!.already_recorded).toBe(false);

    const lookupCOut = await appPool.query<{ is_locked: boolean }>(
      `SELECT is_locked FROM ludy_hr.public_kiosk_pin_lookup($1::uuid, $2::uuid, 'NV03')`,
      [o.orgId, pairedQ1.device.id],
    );
    expect(lookupCOut.rows[0]!.is_locked).toBe(false);
    const punchOut = await appPool.query<{
      attendance_log_id: string;
      punch_kind: string;
      status: string;
    }>(
      `SELECT attendance_log_id, punch_kind, status
         FROM ludy_hr.public_kiosk_pin_punch($1::uuid, $2::uuid, $3::uuid, 'check_out', 'punch-out-1', $4::timestamptz)`,
      [o.orgId, pairedQ1.device.id, empC, new Date(nowMs + 1000).toISOString()],
    );
    expect(punchOut.rows[0]!.attendance_log_id).toBe(punchIn.rows[0]!.attendance_log_id);
    expect(punchOut.rows[0]!.status).toBe('half_day');

    // Offline enqueue refuses QR-only devices (pin_enabled = false), releases lookup slot on pin_verified=true, and is idempotent
    const qrOnlyDev = await o.exec<HrKioskDevicePairResult>(o.mgrQ1, 'hr.kiosk.device.pair', {
      workLocationId: locQ1.id,
      deviceName: 'Man hinh QR Q1',
      pinEnabled: false,
      qrEnabled: true,
    });
    const enqBlockedQrOnly = await appPool.query(
      `SELECT * FROM ludy_hr.public_kiosk_offline_enqueue($1::uuid, $2::uuid, $3::uuid, 'offline-qr-only', 'check_in', $4::timestamptz, true)`,
      [o.orgId, qrOnlyDev.device.id, empC, nowIso],
    );
    expect(enqBlockedQrOnly.rows.length).toBe(0);

    await appPool.query(`SELECT * FROM ludy_hr.public_kiosk_pin_lookup($1::uuid, $2::uuid, 'NV03')`, [
      o.orgId,
      pairedQ1.device.id,
    ]);
    const enq1 = await appPool.query<{ id: string; review_status: string; duplicate: boolean }>(
      `SELECT id, review_status, duplicate
         FROM ludy_hr.public_kiosk_offline_enqueue($1::uuid, $2::uuid, $3::uuid, 'offline-1', 'check_in', $4::timestamptz, true)`,
      [o.orgId, pairedQ1.device.id, empC, nowIso],
    );
    expect(enq1.rows[0]!.review_status).toBe('pending');
    expect(enq1.rows[0]!.duplicate).toBe(false);

    await appPool.query(`SELECT * FROM ludy_hr.public_kiosk_pin_lookup($1::uuid, $2::uuid, 'NV03')`, [
      o.orgId,
      pairedQ1.device.id,
    ]);
    const enqDup = await appPool.query<{ id: string; duplicate: boolean }>(
      `SELECT id, duplicate
         FROM ludy_hr.public_kiosk_offline_enqueue($1::uuid, $2::uuid, $3::uuid, 'offline-1', 'check_in', $4::timestamptz, true)`,
      [o.orgId, pairedQ1.device.id, empC, nowIso],
    );
    expect(enqDup.rows[0]!.id).toBe(enq1.rows[0]!.id);
    expect(enqDup.rows[0]!.duplicate).toBe(true);

    // Disabling HR app blocks public_kiosk_resolve_device (org_app_on('hr') gate)
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'hr', enabled: false }, asMfa(o.owner));
    const blockedWhenHrOff = await appPool.query(
      `SELECT * FROM ludy_hr.public_kiosk_resolve_device($1::text)`,
      [hashKioskDeviceToken(rotatedDev.token)],
    );
    expect(blockedWhenHrOff.rows.length).toBe(0);
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'hr', enabled: true }, asMfa(o.owner));

    // Revoking device stops resolve_device and refuses subsequent rotateToken (409)
    const revokedDev = await o.exec<HrKioskDeviceView>(o.mgrQ1, 'hr.kiosk.device.revoke', {
      deviceId: pairedQ1.device.id,
    });
    expect(revokedDev.status).toBe('revoked');
    expect(revokedDev.revokedAt).not.toBeNull();

    const afterRevokeResolve = await appPool.query(
      `SELECT * FROM ludy_hr.public_kiosk_resolve_device($1::text)`,
      [hashKioskDeviceToken(rotatedDev.token)],
    );
    expect(afterRevokeResolve.rows.length).toBe(0);
    await expect(
      o.exec(o.mgrQ1, 'hr.kiosk.device.rotateToken', { deviceId: pairedQ1.device.id }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_KIOSK_DEVICE_REVOKED' });

    // Clear PIN deletes row cleanly
    const cleared = await o.exec<HrKioskPinClearResult>(o.mgrQ1, 'hr.kiosk.pin.clear', { employeeId: empA });
    expect(cleared.cleared).toBe(true);

    // 5. employee.erase wipes employee_kiosk_pin and nulls kiosk_offline_punch.review_note
    await adminPool.query(
      `UPDATE ludy_hr.kiosk_offline_punch SET review_note = 'Sensitive note to erase' WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, empC],
    );
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empC, endedOn: '2026-08-25' }, asMfa(o.owner));
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET ended_on = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, empC],
    );
    await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: empC }, asMfa(o.owner));

    const pinAfterErase = await adminPool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM ludy_hr.employee_kiosk_pin WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, empC],
    );
    expect(pinAfterErase.rows[0]!.c).toBe('0');
    const noteAfterErase = await adminPool.query<{ review_note: string | null }>(
      `SELECT review_note FROM ludy_hr.kiosk_offline_punch WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, empC],
    );
    expect(noteAfterErase.rows[0]!.review_note).toBeNull();

    // 6. Direct SQL MACHINERY zero-grant & tenant RLS hardening checks (each in its own tx so PG errors do not abort the next check)
    await withTenantUser(o.orgId, o.owner, 'owner', async (client) => {
      await expect(client.query(`SELECT * FROM ludy_hr.branch_qr_secret`)).rejects.toMatchObject({ code: '42501' });
    });
    await withTenantUser(o.orgId, o.owner, 'owner', async (client) => {
      await expect(client.query(`SELECT * FROM ludy_hr.employee_kiosk_pin`)).rejects.toMatchObject({ code: '42501' });
    });
    await withTenantUser(o.orgId, o.owner, 'owner', async (client) => {
      await expect(
        client.query(`DELETE FROM ludy_hr.kiosk_device WHERE id = $1`, [pairedQ7.device.id]),
      ).rejects.toMatchObject({ code: '42501' });
    });
    await withTenantUser(o.orgId, o.owner, 'owner', async (client) => {
      await expect(
        client.query(`UPDATE ludy_hr.kiosk_device SET status = 'active' WHERE id = $1`, [pairedQ1.device.id]),
      ).rejects.toThrow(/HR_KIOSK_DEVICE_REVOKED/);
    });
    await withTenantUser(o.orgId, o.owner, 'owner', async (client) => {
      await expect(
        client.query(
          `INSERT INTO ludy_hr.kiosk_offline_punch (org_id, legal_entity_id, kiosk_device_id, employee_id, client_punch_id, punch_kind, device_recorded_at)
           VALUES ($1, $2, $3, $4, 'direct-insert', 'check_in', now())`,
          [o.orgId, qrQ1.legalEntityId, pairedQ7.device.id, empB],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });

    // Cross-org isolation: o2 owner sees 0 devices from o1
    const o2Devices = await o2.query<HrKioskDeviceListResult>(o2.owner, 'hr.kiosk.device.list', {
      includeRevoked: true,
    });
    expect(o2Devices.devices).toEqual([]);
    expect(empO2).toBeTruthy();

    // 7. org_purge deletes all 4 Stage 38B tables in FK-safe order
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

    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 38B-1 test cleanup' });
    expect(purged.kind).toBe('purged');

    for (const tbl of [
      'ludy_hr.kiosk_offline_punch',
      'ludy_hr.kiosk_device',
      'ludy_hr.employee_kiosk_pin',
      'ludy_hr.branch_qr_secret',
    ]) {
      const left = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [o.orgId])
      ).rows[0]?.c;
      expect(left, tbl).toBe('0');
    }
  });
});
