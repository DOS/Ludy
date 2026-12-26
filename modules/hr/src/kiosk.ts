// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 38B S38B-1 (#10094): Rotating anti-buddy-punch branch QR, paired shared-device kiosk
// management, and salted-scrypt employee kiosk PIN commands and queries.
// Zero biometric, FaceID, photo, or plaintext PIN storage (Vietnam PDPL 91/2025/QH15).
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { sql } from 'kysely';
import {
  HR_KIOSK_LIST_LIMIT_MAX,
  tableWrite,
  vietnamToday,
  zHrKioskDeviceList,
  zHrKioskDevicePair,
  zHrKioskDeviceRevoke,
  zHrKioskDeviceRotateToken,
  zHrKioskOfflinePunchDecide,
  zHrKioskOfflinePunchList,
  zHrKioskPinClear,
  zHrKioskPinList,
  zHrKioskPinSet,
  zHrKioskPinUnlock,
  zHrRotatingQrGet,
  zHrRotatingQrRotate,
  zHrSelfKioskPinSet,
  zHrSelfKioskPinStatus,
  type HrAttendanceStatus,
  type HrKioskDeviceList,
  type HrKioskDeviceListResult,
  type HrKioskDevicePair,
  type HrKioskDevicePairResult,
  type HrKioskDeviceRevoke,
  type HrKioskDeviceRotateToken,
  type HrKioskDeviceStatus,
  type HrKioskDeviceView,
  type HrKioskOfflinePunchBranchSummary,
  type HrKioskOfflinePunchDecide,
  type HrKioskOfflinePunchDecideItemResult,
  type HrKioskOfflinePunchDecideResult,
  type HrKioskOfflinePunchList,
  type HrKioskOfflinePunchListResult,
  type HrKioskOfflinePunchView,
  type HrKioskOfflineReviewStatus,
  type HrKioskPinClear,
  type HrKioskPinClearResult,
  type HrKioskPinList,
  type HrKioskPinListResult,
  type HrKioskPinMetaView,
  type HrKioskPinSet,
  type HrKioskPinSetResult,
  type HrKioskPinUnlock,
  type HrKioskPinUnlockResult,
  type HrKioskPunchKind,
  type HrRotatingQrGet,
  type HrRotatingQrInterval,
  type HrRotatingQrRotate,
  type HrRotatingQrTokenView,
  type HrSelfKioskPinSet,
  type HrSelfKioskPinStatus,
  type HrSelfKioskPinStatusResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { resolveEntity, resolveWorkLocation, userOf } from './employees.ts';
import { assertNotSelfApprover } from './self-helpers.ts';
import { STAFF_ROLES, resolveSelfEmployee } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { isActiveLocationManager, loadManagedLocationSet, loadWorkLocationLabels } from './work-locations.ts';

type Trx = QueryContext['trx'];

export const HR_KIOSK_PIN_SCRYPT_PARAMS = {
  N: 16_384,
  r: 8,
  p: 1,
  keyLen: 32,
  saltBytes: 16,
  maxmem: 32 * 1024 * 1024,
} as const;

const KIOSK_TOKEN_PREFIX = 'lksk_';
const DUMMY_SCRYPT_SALT = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const HEX64_RE = /^[0-9a-f]{64}$/;
const DAY_MS = 86_400_000;
const HALF_DAY_THRESHOLD_MINUTES = 360;
const HIGH_CLOCK_SKEW_SECONDS = 300;

function scryptAsync(pin: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(
      pin,
      salt,
      HR_KIOSK_PIN_SCRYPT_PARAMS.keyLen,
      {
        N: HR_KIOSK_PIN_SCRYPT_PARAMS.N,
        r: HR_KIOSK_PIN_SCRYPT_PARAMS.r,
        p: HR_KIOSK_PIN_SCRYPT_PARAMS.p,
        maxmem: HR_KIOSK_PIN_SCRYPT_PARAMS.maxmem,
      },
      (err, derivedKey) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(derivedKey);
      },
    );
  });
}

/** Hashes a 4-6 digit employee kiosk PIN using Node scrypt (N=16384, r=8, p=1) and a 16-byte salt. */
export async function hashKioskPin(pin: string, salt?: Buffer): Promise<{ salt: Buffer; hash: string }> {
  const saltBuf = salt ?? randomBytes(HR_KIOSK_PIN_SCRYPT_PARAMS.saltBytes);
  if (saltBuf.length !== HR_KIOSK_PIN_SCRYPT_PARAMS.saltBytes) {
    throw new Error('kiosk PIN salt must be exactly 16 bytes');
  }
  const derived = await scryptAsync(pin, saltBuf);
  return { salt: saltBuf, hash: derived.toString('hex') };
}

/** Constant-time verification of an employee kiosk PIN against its 16-byte salt and 64-char hex scrypt digest. */
export async function verifyKioskPin(
  pin: string,
  salt: Buffer | Uint8Array,
  expectedHashHex: string,
): Promise<boolean> {
  const saltBuf = Buffer.isBuffer(salt) ? salt : Buffer.from(salt);
  if (saltBuf.length !== HR_KIOSK_PIN_SCRYPT_PARAMS.saltBytes || !HEX64_RE.test(expectedHashHex)) {
    await runDummyKioskPinScrypt(pin);
    return false;
  }
  const derived = await scryptAsync(pin, saltBuf);
  const expected = Buffer.from(expectedHashHex, 'hex');
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

/** Runs an equivalent scrypt derivation on lookup miss to eliminate timing-based employee code enumeration. */
export async function runDummyKioskPinScrypt(pin: string): Promise<void> {
  await scryptAsync(pin, DUMMY_SCRYPT_SALT);
}

/** Mints an opaque kiosk device token (returned once to the pairing admin) and its SHA-256 hex digest. */
export function mintKioskDeviceToken(): { rawToken: string; tokenSha256: string } {
  const rawToken = `${KIOSK_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  return { rawToken, tokenSha256: hashKioskDeviceToken(rawToken) };
}

/** Computes the SHA-256 hex digest persisted in ludy_hr.kiosk_device.token_sha256. */
export function hashKioskDeviceToken(rawToken: string): string {
  return createHash('sha256').update(rawToken.trim(), 'utf8').digest('hex');
}

/** Returns true when a scanned QR payload uses the Stage 38B rotating HMAC-SHA256 token format. */
export function isRotatingAttendanceQrToken(token: string | null | undefined): boolean {
  return typeof token === 'string' && token.trim().startsWith('lqr1.');
}

function isoTs(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isoTsNullable(value: Date | string | null | undefined): string | null {
  return value ? isoTs(value) : null;
}

function mapKioskDefinerError(error: unknown): never {
  const pg = error as { code?: string; message?: string; constraint?: string };
  if (pg?.code === '23505' && pg?.constraint === 'employee_kiosk_pin_code_uq') {
    throw new DomainError('HR_KIOSK_CODE_TAKEN', 409, 'Mã chấm công kiosk này đã được gán cho nhân viên khác trong pháp nhân');
  }
  if (pg?.code === '42501') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên nhân sự hoặc quản lý chi nhánh mới được thao tác mục này');
  }
  if (pg?.code === 'P0002') {
    if (pg.message?.includes('HR_EMPLOYEE_NOT_ACTIVE')) {
      throw new DomainError('HR_EMPLOYEE_NOT_ACTIVE', 404, 'Không tìm thấy hồ sơ nhân viên đang hoạt động này');
    }
    if (pg.message?.includes('HR_WORK_LOCATION_NOT_FOUND')) {
      throw new DomainError('HR_WORK_LOCATION_NOT_FOUND', 404, 'Không tìm thấy chi nhánh đang hoạt động này');
    }
    if (pg.message?.includes('LEGAL_ENTITY_NOT_FOUND')) {
      throw new DomainError('LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân này');
    }
  }
  if (pg?.code === '22023') {
    if (pg.message?.includes('HR_KIOSK_CODE_INVALID')) {
      throw new DomainError('HR_KIOSK_CODE_INVALID', 422, 'Mã chấm công kiosk phải dài 2-24 ký tự gồm chữ không dấu, số, gạch ngang hoặc gạch dưới');
    }
    if (pg.message?.includes('HR_ROTATING_QR_INVALID_ROTATION')) {
      throw new DomainError('HR_ROTATING_QR_INVALID_ROTATION', 422, 'Chu kỳ xoay mã QR chỉ chấp nhận 30, 45 hoặc 60 giây');
    }
    if (pg.message?.includes('HR_ROTATING_QR_INTERVAL_MISMATCH')) {
      throw new DomainError(
        'HR_ROTATING_QR_INTERVAL_MISMATCH',
        409,
        'Chu kỳ xoay mã QR đang khác giá trị yêu cầu; hãy dùng lệnh xoay lại mã QR để đổi chu kỳ',
      );
    }
  }
  throw error;
}

async function resolveKioskLegalEntity(
  ctx: QueryContext,
  explicitEntityId: string | undefined,
  callerUserId: string,
  employeeId?: string,
): Promise<{ legalEntityId: string; isAdmin: boolean; managedLocations: Array<{ id: string; legal_entity_id: string }> }> {
  const isAdmin = ctx.role === 'owner' || ctx.role === 'admin';
  const managedLocations = isAdmin ? [] : await loadManagedLocationSet(ctx.trx, ctx.orgId, callerUserId);

  if (explicitEntityId) {
    const legalEntityId = await resolveEntity(ctx, explicitEntityId);
    return { legalEntityId, isAdmin, managedLocations };
  }

  if (isAdmin && employeeId) {
    const empRow = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', employeeId)
      .executeTakeFirst();
    if (empRow) {
      const legalEntityId = await resolveEntity(ctx, empRow.legal_entity_id);
      return { legalEntityId, isAdmin, managedLocations };
    }
  }

  if (!isAdmin && managedLocations.length > 0) {
    const legalEntityId = await resolveEntity(ctx, managedLocations[0]!.legal_entity_id);
    return { legalEntityId, isAdmin, managedLocations };
  }

  const legalEntityId = await resolveEntity(ctx, undefined);
  return { legalEntityId, isAdmin, managedLocations };
}

async function assertAdminOrLocationManager(
  trx: Trx,
  orgId: string,
  isAdmin: boolean,
  workLocationId: string | null,
): Promise<void> {
  if (isAdmin) return;
  if (!workLocationId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới được thao tác ở cấp toàn pháp nhân');
  }
  const allowed = await isActiveLocationManager(trx, orgId, workLocationId);
  if (!allowed) {
    throw new DomainError('FORBIDDEN', 403, 'Bạn chỉ được quản lý mã QR và thiết bị kiosk của chi nhánh do mình phụ trách');
  }
}

async function toKioskDeviceViews(
  trx: Trx,
  orgId: string,
  rows: readonly {
    id: string;
    legal_entity_id: string;
    work_location_id: string | null;
    device_name: string;
    status: HrKioskDeviceStatus;
    pin_enabled: boolean;
    qr_enabled: boolean;
    last_seen_at: Date | string | null;
    revoked_at: Date | string | null;
    created_at: Date | string;
    updated_at: Date | string;
  }[],
): Promise<HrKioskDeviceView[]> {
  if (rows.length === 0) return [];
  const locMap = await loadWorkLocationLabels(
    trx,
    orgId,
    rows.map((r) => r.work_location_id),
  );
  return rows.map((r) => {
    const loc = r.work_location_id ? locMap.get(r.work_location_id) : undefined;
    return {
      id: r.id,
      legalEntityId: r.legal_entity_id,
      workLocationId: r.work_location_id,
      workLocationCode: loc?.code ?? null,
      workLocationName: loc?.name ?? null,
      deviceName: r.device_name,
      status: r.status,
      pinEnabled: r.pin_enabled,
      qrEnabled: r.qr_enabled,
      lastSeenAt: isoTsNullable(r.last_seen_at),
      revokedAt: isoTsNullable(r.revoked_at),
      createdAt: isoTs(r.created_at),
      updatedAt: isoTs(r.updated_at),
    };
  });
}

// ---------------------------------------------------------------------------
// Rotating Branch QR Commands
// ---------------------------------------------------------------------------

export const rotatingQrGet = defineCommand({
  name: 'hr.attendance.qr.rotating.get',
  input: zHrRotatingQrGet,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'branch_qr_secret', [
      'org_id',
      'legal_entity_id',
      'work_location_id',
      'hmac_key',
      'rotation_seconds',
      'active',
      'created_by',
    ]),
  ],
  handler: async (ctx, input: HrRotatingQrGet): Promise<HrRotatingQrTokenView> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrRotatingQrGet.parse(input);
    const { legalEntityId, isAdmin } = await resolveKioskLegalEntity(ctx, parsed.legalEntityId, callerUserId);
    await assertAdminOrLocationManager(ctx.trx, ctx.orgId, isAdmin, parsed.workLocationId ?? null);
    const workLocationId = parsed.workLocationId
      ? (await resolveWorkLocation(ctx.trx, ctx.orgId, parsed.workLocationId, legalEntityId)).id
      : null;

    const rotationSeconds = parsed.rotationSeconds ?? null;
    let row:
      | {
          secret_id: string;
          work_location_id: string | null;
          rotation_seconds: number;
          token: string;
          expires_at: Date | string;
          step: string | number;
        }
      | undefined;
    try {
      const { rows } = await sql<{
        secret_id: string;
        work_location_id: string | null;
        rotation_seconds: number;
        token: string;
        expires_at: Date | string;
        step: string | number;
      }>`
        SELECT secret_id, work_location_id, rotation_seconds, token, expires_at, step
          FROM ludy_hr.rotating_qr_get_or_create(
            ${ctx.orgId}::uuid,
            ${legalEntityId}::uuid,
            ${workLocationId}::uuid,
            ${rotationSeconds}::integer
          )
      `.execute(ctx.trx);
      row = rows[0];
    } catch (error) {
      mapKioskDefinerError(error);
    }
    if (!row) {
      throw new DomainError('HR_ROTATING_QR_UNAVAILABLE', 500, 'Không thể khởi tạo mã QR động cho chi nhánh');
    }

    const locMap = await loadWorkLocationLabels(ctx.trx, ctx.orgId, [row.work_location_id]);
    const loc = row.work_location_id ? locMap.get(row.work_location_id) : undefined;

    ctx.audit({
      secretId: row.secret_id,
      legalEntityId,
      workLocationId: row.work_location_id,
      rotationSeconds: row.rotation_seconds,
    });

    return {
      secretId: row.secret_id,
      legalEntityId,
      workLocationId: row.work_location_id,
      workLocationCode: loc?.code ?? null,
      workLocationName: loc?.name ?? null,
      rotationSeconds: row.rotation_seconds as HrRotatingQrInterval,
      token: row.token,
      expiresAt: isoTs(row.expires_at),
      step: Number(row.step),
    };
  },
});

export const rotatingQrRotate = defineCommand({
  name: 'hr.attendance.qr.rotating.rotate',
  input: zHrRotatingQrRotate,
  risk: 'R2',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'branch_qr_secret', [
      'org_id',
      'legal_entity_id',
      'work_location_id',
      'hmac_key',
      'rotation_seconds',
      'active',
      'created_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrRotatingQrRotate): Promise<HrRotatingQrTokenView> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrRotatingQrRotate.parse(input);
    const { legalEntityId, isAdmin } = await resolveKioskLegalEntity(ctx, parsed.legalEntityId, callerUserId);
    await assertAdminOrLocationManager(ctx.trx, ctx.orgId, isAdmin, parsed.workLocationId ?? null);
    const workLocationId = parsed.workLocationId
      ? (await resolveWorkLocation(ctx.trx, ctx.orgId, parsed.workLocationId, legalEntityId)).id
      : null;

    const rotationSeconds = parsed.rotationSeconds ?? null;
    let row:
      | {
          secret_id: string;
          work_location_id: string | null;
          rotation_seconds: number;
          token: string;
          expires_at: Date | string;
          step: string | number;
          rotated_at: Date | string;
        }
      | undefined;
    try {
      const { rows } = await sql<{
        secret_id: string;
        work_location_id: string | null;
        rotation_seconds: number;
        token: string;
        expires_at: Date | string;
        step: string | number;
        rotated_at: Date | string;
      }>`
        SELECT secret_id, work_location_id, rotation_seconds, token, expires_at, step, rotated_at
          FROM ludy_hr.rotating_qr_rotate(
            ${ctx.orgId}::uuid,
            ${legalEntityId}::uuid,
            ${workLocationId}::uuid,
            ${rotationSeconds}::integer
          )
      `.execute(ctx.trx);
      row = rows[0];
    } catch (error) {
      mapKioskDefinerError(error);
    }
    if (!row) {
      throw new DomainError('HR_ROTATING_QR_UNAVAILABLE', 500, 'Không thể xoay mới khóa bí mật QR động');
    }

    const locMap = await loadWorkLocationLabels(ctx.trx, ctx.orgId, [row.work_location_id]);
    const loc = row.work_location_id ? locMap.get(row.work_location_id) : undefined;
    const rotatedAt = isoTs(row.rotated_at);

    ctx.audit({
      secretId: row.secret_id,
      legalEntityId,
      workLocationId: row.work_location_id,
      rotationSeconds: row.rotation_seconds,
      rotatedAt,
    });

    return {
      secretId: row.secret_id,
      legalEntityId,
      workLocationId: row.work_location_id,
      workLocationCode: loc?.code ?? null,
      workLocationName: loc?.name ?? null,
      rotationSeconds: row.rotation_seconds as HrRotatingQrInterval,
      token: row.token,
      expiresAt: isoTs(row.expires_at),
      step: Number(row.step),
      rotatedAt,
    };
  },
});

// ---------------------------------------------------------------------------
// Paired Kiosk Device Commands & Queries
// ---------------------------------------------------------------------------

export const kioskDeviceList = defineQuery({
  name: 'hr.kiosk.device.list',
  input: zHrKioskDeviceList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrKioskDeviceList): Promise<HrKioskDeviceListResult> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrKioskDeviceList.parse(input);
    const { legalEntityId, isAdmin, managedLocations } = await resolveKioskLegalEntity(
      ctx,
      parsed.legalEntityId,
      callerUserId,
    );

    if (!isAdmin) {
      const hasManagedInEntity = managedLocations.some((m) => m.legal_entity_id === legalEntityId);
      if (!hasManagedInEntity) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên nhân sự hoặc quản lý chi nhánh mới được xem danh sách máy chấm công');
      }
      if (parsed.workLocationId) {
        await assertAdminOrLocationManager(ctx.trx, ctx.orgId, false, parsed.workLocationId);
      }
    }

    let q = ctx.trx
      .selectFrom('ludy_hr.kiosk_device')
      .select([
        'id',
        'legal_entity_id',
        'work_location_id',
        'device_name',
        'status',
        'pin_enabled',
        'qr_enabled',
        'last_seen_at',
        'revoked_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId);

    if (parsed.workLocationId) {
      q = q.where('work_location_id', '=', parsed.workLocationId);
    }
    if (!parsed.includeRevoked) {
      q = q.where('status', '=', 'active');
    }

    const rows = await q
      .orderBy(sql`status = 'revoked'`, 'asc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'asc')
      .limit(parsed.limit ?? HR_KIOSK_LIST_LIMIT_MAX)
      .execute();

    const devices = await toKioskDeviceViews(ctx.trx, ctx.orgId, rows);
    return { legalEntityId, devices };
  },
});

export const kioskDevicePair = defineCommand({
  name: 'hr.kiosk.device.pair',
  input: zHrKioskDevicePair,
  risk: 'R2',
  sideEffect: 'internal',
  noIdempotency: true,
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'kiosk_device', [
      'org_id',
      'legal_entity_id',
      'work_location_id',
      'device_name',
      'token_sha256',
      'pin_enabled',
      'qr_enabled',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrKioskDevicePair): Promise<HrKioskDevicePairResult> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrKioskDevicePair.parse(input);
    const { legalEntityId, isAdmin } = await resolveKioskLegalEntity(ctx, parsed.legalEntityId, callerUserId);
    await assertAdminOrLocationManager(ctx.trx, ctx.orgId, isAdmin, parsed.workLocationId ?? null);
    const workLocationId = parsed.workLocationId
      ? (await resolveWorkLocation(ctx.trx, ctx.orgId, parsed.workLocationId, legalEntityId)).id
      : null;

    const { rawToken, tokenSha256 } = mintKioskDeviceToken();

    const inserted = await ctx.trx
      .insertInto('ludy_hr.kiosk_device')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        work_location_id: workLocationId,
        device_name: parsed.deviceName,
        token_sha256: tokenSha256,
        pin_enabled: parsed.pinEnabled,
        qr_enabled: parsed.qrEnabled,
        status: 'active',
        created_by: callerUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'legal_entity_id',
        'work_location_id',
        'device_name',
        'status',
        'pin_enabled',
        'qr_enabled',
        'last_seen_at',
        'revoked_at',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    const [device] = await toKioskDeviceViews(ctx.trx, ctx.orgId, [inserted]);

    ctx.audit({
      deviceId: inserted.id,
      legalEntityId,
      workLocationId,
      deviceName: inserted.device_name,
      pinEnabled: inserted.pin_enabled,
      qrEnabled: inserted.qr_enabled,
    });

    return { device: device!, token: rawToken };
  },
});

export const kioskDeviceRotateToken = defineCommand({
  name: 'hr.kiosk.device.rotateToken',
  input: zHrKioskDeviceRotateToken,
  risk: 'R2',
  sideEffect: 'internal',
  noIdempotency: true,
  access: STAFF_ROLES,
  target: (input) => ({ type: 'hr.kiosk_device', id: input.deviceId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'kiosk_device', ['token_sha256', 'updated_at'])],
  handler: async (ctx, input: HrKioskDeviceRotateToken): Promise<HrKioskDevicePairResult> => {
    userOf(ctx.actor);
    const parsed = zHrKioskDeviceRotateToken.parse(input);
    const isAdmin = ctx.role === 'owner' || ctx.role === 'admin';

    const existing = await ctx.trx
      .selectFrom('ludy_hr.kiosk_device')
      .select(['id', 'legal_entity_id', 'work_location_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.deviceId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('HR_KIOSK_DEVICE_NOT_FOUND', 404, 'Không tìm thấy thiết bị kiosk này');
    }
    await assertAdminOrLocationManager(ctx.trx, ctx.orgId, isAdmin, existing.work_location_id);
    if (existing.status === 'revoked') {
      throw new DomainError('HR_KIOSK_DEVICE_REVOKED', 409, 'Thiết bị kiosk này đã bị thu hồi nên không thể cấp lại mã kết nối');
    }

    const { rawToken, tokenSha256 } = mintKioskDeviceToken();
    const updated = await ctx.trx
      .updateTable('ludy_hr.kiosk_device')
      .set({
        token_sha256: tokenSha256,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'legal_entity_id',
        'work_location_id',
        'device_name',
        'status',
        'pin_enabled',
        'qr_enabled',
        'last_seen_at',
        'revoked_at',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    const [device] = await toKioskDeviceViews(ctx.trx, ctx.orgId, [updated]);

    ctx.audit({
      deviceId: existing.id,
      legalEntityId: existing.legal_entity_id,
      workLocationId: existing.work_location_id,
    });

    return { device: device!, token: rawToken };
  },
});

export const kioskDeviceRevoke = defineCommand({
  name: 'hr.kiosk.device.revoke',
  input: zHrKioskDeviceRevoke,
  risk: 'R2',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input) => ({ type: 'hr.kiosk_device', id: input.deviceId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'kiosk_device', ['status', 'revoked_at', 'revoked_by', 'updated_at'])],
  handler: async (ctx, input: HrKioskDeviceRevoke): Promise<HrKioskDeviceView> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrKioskDeviceRevoke.parse(input);
    const isAdmin = ctx.role === 'owner' || ctx.role === 'admin';

    const existing = await ctx.trx
      .selectFrom('ludy_hr.kiosk_device')
      .select(['id', 'legal_entity_id', 'work_location_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.deviceId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('HR_KIOSK_DEVICE_NOT_FOUND', 404, 'Không tìm thấy thiết bị kiosk này');
    }
    await assertAdminOrLocationManager(ctx.trx, ctx.orgId, isAdmin, existing.work_location_id);

    const updated = await ctx.trx
      .updateTable('ludy_hr.kiosk_device')
      .set({
        status: 'revoked',
        revoked_at: sql`COALESCE(revoked_at, ${ctx.now})`,
        revoked_by: sql`COALESCE(revoked_by, ${callerUserId}::uuid)`,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'legal_entity_id',
        'work_location_id',
        'device_name',
        'status',
        'pin_enabled',
        'qr_enabled',
        'last_seen_at',
        'revoked_at',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    const [device] = await toKioskDeviceViews(ctx.trx, ctx.orgId, [updated]);

    ctx.audit({
      deviceId: existing.id,
      legalEntityId: existing.legal_entity_id,
      workLocationId: existing.work_location_id,
    });

    return device!;
  },
});

// ---------------------------------------------------------------------------
// Employee Kiosk PIN Admin Commands & Queries
// ---------------------------------------------------------------------------

interface KioskPinMetaRow {
  employee_id: string;
  display_name: string;
  home_location_id: string | null;
  has_pin: boolean;
  kiosk_code: string | null;
  failed_attempts: number;
  locked_until: Date | string | null;
  updated_at: Date | string | null;
  kiosk_enabled: boolean;
}

export const kioskPinList = defineQuery({
  name: 'hr.kiosk.pin.list',
  input: zHrKioskPinList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrKioskPinList): Promise<HrKioskPinListResult> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrKioskPinList.parse(input);
    const { legalEntityId, isAdmin, managedLocations } = await resolveKioskLegalEntity(
      ctx,
      parsed.legalEntityId,
      callerUserId,
    );

    if (!isAdmin) {
      const hasManagedInEntity = managedLocations.some((m) => m.legal_entity_id === legalEntityId);
      if (!hasManagedInEntity) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên nhân sự hoặc quản lý chi nhánh mới được xem danh sách mã PIN kiosk');
      }
      if (parsed.workLocationId) {
        await assertAdminOrLocationManager(ctx.trx, ctx.orgId, false, parsed.workLocationId);
      }
    }

    let rows: KioskPinMetaRow[] = [];
    try {
      const res = await sql<KioskPinMetaRow>`
        SELECT employee_id, display_name, home_location_id, has_pin, kiosk_code,
               failed_attempts, locked_until, updated_at, kiosk_enabled
          FROM ludy_hr.kiosk_pin_list_meta(${ctx.orgId}::uuid, ${legalEntityId}::uuid)
      `.execute(ctx.trx);
      rows = res.rows;
    } catch (error) {
      mapKioskDefinerError(error);
    }

    const filtered = (
      parsed.workLocationId ? rows.filter((r) => r.home_location_id === parsed.workLocationId) : rows
    ).slice(0, parsed.limit ?? HR_KIOSK_LIST_LIMIT_MAX);

    const locMap = await loadWorkLocationLabels(
      ctx.trx,
      ctx.orgId,
      filtered.map((r) => r.home_location_id),
    );
    const nowMs = Date.now();
    const items: HrKioskPinMetaView[] = filtered.map((r) => {
      const loc = r.home_location_id ? locMap.get(r.home_location_id) : undefined;
      const lockedUntil = isoTsNullable(r.locked_until);
      const isLocked = lockedUntil !== null && new Date(lockedUntil).getTime() > nowMs;
      return {
        employeeId: r.employee_id,
        displayName: r.display_name,
        homeLocationId: r.home_location_id,
        homeLocationCode: loc?.code ?? null,
        homeLocationName: loc?.name ?? null,
        hasPin: Boolean(r.has_pin),
        kioskCode: r.kiosk_code,
        failedAttempts: Number(r.failed_attempts ?? 0),
        lockedUntil,
        isLocked,
        updatedAt: isoTsNullable(r.updated_at),
      };
    });

    return { legalEntityId, items };
  },
});

export const kioskPinSet = defineCommand({
  name: 'hr.kiosk.pin.set',
  input: zHrKioskPinSet,
  risk: 'R2',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input) => ({ type: 'hr.payroll_employee', id: input.employeeId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_kiosk_pin', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'kiosk_code',
      'pin_salt',
      'pin_hash',
      'failed_attempts',
      'locked_until',
      'updated_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrKioskPinSet): Promise<HrKioskPinSetResult> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrKioskPinSet.parse(input);
    const { legalEntityId, isAdmin, managedLocations } = await resolveKioskLegalEntity(
      ctx,
      parsed.legalEntityId,
      callerUserId,
      parsed.employeeId,
    );
    if (!isAdmin && !managedLocations.some((m) => m.legal_entity_id === legalEntityId)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên nhân sự hoặc quản lý chi nhánh mới được đặt mã PIN kiosk cho nhân viên');
    }

    const { salt, hash } = await hashKioskPin(parsed.pin);
    let saved: { employee_id: string; kiosk_code: string; updated_at: Date | string } | undefined;
    try {
      const { rows } = await sql<{ employee_id: string; kiosk_code: string; updated_at: Date | string }>`
        SELECT employee_id, kiosk_code, updated_at
          FROM ludy_hr.kiosk_pin_upsert(
            ${ctx.orgId}::uuid,
            ${legalEntityId}::uuid,
            ${parsed.employeeId}::uuid,
            ${parsed.kioskCode}::text,
            ${salt}::bytea,
            ${hash}::text
          )
      `.execute(ctx.trx);
      saved = rows[0];
    } catch (error) {
      mapKioskDefinerError(error);
    }

    if (!saved) {
      throw new DomainError('HR_KIOSK_PIN_SAVE_FAILED', 500, 'Không thể lưu mã PIN kiosk cho nhân viên');
    }

    ctx.audit({
      employeeId: saved.employee_id,
      legalEntityId,
      kioskCode: saved.kiosk_code,
    });

    return {
      employeeId: saved.employee_id,
      legalEntityId,
      kioskCode: saved.kiosk_code,
      updatedAt: isoTs(saved.updated_at),
    };
  },
});

export const kioskPinClear = defineCommand({
  name: 'hr.kiosk.pin.clear',
  input: zHrKioskPinClear,
  risk: 'R2',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input) => ({ type: 'hr.payroll_employee', id: input.employeeId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'employee_kiosk_pin', ['employee_id'])],
  handler: async (ctx, input: HrKioskPinClear): Promise<HrKioskPinClearResult> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrKioskPinClear.parse(input);
    const { legalEntityId, isAdmin, managedLocations } = await resolveKioskLegalEntity(
      ctx,
      parsed.legalEntityId,
      callerUserId,
      parsed.employeeId,
    );
    if (!isAdmin && !managedLocations.some((m) => m.legal_entity_id === legalEntityId)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên nhân sự hoặc quản lý chi nhánh mới được xóa mã PIN kiosk của nhân viên');
    }

    let cleared = false;
    try {
      const { rows } = await sql<{ cleared: boolean }>`
        SELECT ludy_hr.kiosk_pin_clear(
          ${ctx.orgId}::uuid,
          ${legalEntityId}::uuid,
          ${parsed.employeeId}::uuid
        ) AS cleared
      `.execute(ctx.trx);
      cleared = Boolean(rows[0]?.cleared);
    } catch (error) {
      mapKioskDefinerError(error);
    }

    ctx.audit({
      employeeId: parsed.employeeId,
      legalEntityId,
      cleared,
    });

    return {
      employeeId: parsed.employeeId,
      legalEntityId,
      cleared,
    };
  },
});

export const kioskPinUnlock = defineCommand({
  name: 'hr.kiosk.pin.unlock',
  input: zHrKioskPinUnlock,
  risk: 'R2',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input) => ({ type: 'hr.payroll_employee', id: input.employeeId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_kiosk_pin', [
      'failed_attempts',
      'locked_until',
      'updated_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrKioskPinUnlock): Promise<HrKioskPinUnlockResult> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrKioskPinUnlock.parse(input);
    const { legalEntityId, isAdmin, managedLocations } = await resolveKioskLegalEntity(
      ctx,
      parsed.legalEntityId,
      callerUserId,
      parsed.employeeId,
    );
    if (!isAdmin && !managedLocations.some((m) => m.legal_entity_id === legalEntityId)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên nhân sự hoặc quản lý chi nhánh mới được mở khóa mã PIN kiosk của nhân viên');
    }

    let unlocked = false;
    try {
      const { rows } = await sql<{ unlocked: boolean }>`
        SELECT ludy_hr.kiosk_pin_unlock(
          ${ctx.orgId}::uuid,
          ${legalEntityId}::uuid,
          ${parsed.employeeId}::uuid
        ) AS unlocked
      `.execute(ctx.trx);
      unlocked = Boolean(rows[0]?.unlocked);
    } catch (error) {
      mapKioskDefinerError(error);
    }

    ctx.audit({
      employeeId: parsed.employeeId,
      legalEntityId,
      unlocked,
    });

    return {
      employeeId: parsed.employeeId,
      legalEntityId,
      unlocked,
    };
  },
});

// ---------------------------------------------------------------------------
// Employee Self-Service Kiosk PIN Commands & Queries
// ---------------------------------------------------------------------------

export const selfKioskPinStatus = defineQuery({
  name: 'hr.self.kiosk.pin.status',
  input: zHrSelfKioskPinStatus,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrSelfKioskPinStatus): Promise<HrSelfKioskPinStatusResult> => {
    zHrSelfKioskPinStatus.parse(input);
    const uid = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, uid);
    if (!emp) {
      throw new DomainError('HR_SELF_NOT_LINKED', 403, 'Tài khoản của bạn chưa được liên kết với hồ sơ nhân viên nào');
    }

    let rows: KioskPinMetaRow[] = [];
    try {
      const res = await sql<KioskPinMetaRow>`
        SELECT employee_id, display_name, home_location_id, has_pin, kiosk_code,
               failed_attempts, locked_until, updated_at, kiosk_enabled
          FROM ludy_hr.kiosk_pin_list_meta(${ctx.orgId}::uuid, ${emp.legal_entity_id}::uuid)
      `.execute(ctx.trx);
      rows = res.rows;
    } catch (error) {
      mapKioskDefinerError(error);
    }

    const own = rows.find((r) => r.employee_id === emp.id);
    const lockedUntil = isoTsNullable(own?.locked_until);
    const isLocked = lockedUntil !== null && new Date(lockedUntil).getTime() > Date.now();

    return {
      employeeId: emp.id,
      legalEntityId: emp.legal_entity_id,
      kioskEnabled: Boolean(own?.kiosk_enabled),
      hasPin: Boolean(own?.has_pin),
      kioskCode: own?.kiosk_code ?? null,
      isLocked,
      lockedUntil,
      updatedAt: isoTsNullable(own?.updated_at),
    };
  },
});

export const selfKioskPinSet = defineCommand({
  name: 'hr.self.kiosk.pin.set',
  input: zHrSelfKioskPinSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_kiosk_pin', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'kiosk_code',
      'pin_salt',
      'pin_hash',
      'failed_attempts',
      'locked_until',
      'updated_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrSelfKioskPinSet): Promise<HrKioskPinSetResult> => {
    const parsed = zHrSelfKioskPinSet.parse(input);
    const uid = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, uid);
    if (!emp) {
      throw new DomainError('HR_SELF_NOT_LINKED', 403, 'Tài khoản của bạn chưa được liên kết với hồ sơ nhân viên nào');
    }
    if (emp.status !== 'active') {
      throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Hồ sơ nhân viên này đã kết thúc làm việc');
    }

    const isAdmin = ctx.role === 'owner' || ctx.role === 'admin';
    let resolvedCode = isAdmin ? parsed.kioskCode : undefined;
    if (!resolvedCode) {
      const { rows: metaRows } = await sql<KioskPinMetaRow>`
        SELECT employee_id, display_name, home_location_id, has_pin, kiosk_code,
               failed_attempts, locked_until, updated_at, kiosk_enabled
          FROM ludy_hr.kiosk_pin_list_meta(${ctx.orgId}::uuid, ${emp.legal_entity_id}::uuid)
      `.execute(ctx.trx);
      const existingCode = metaRows.find((r) => r.employee_id === emp.id)?.kiosk_code;
      // Use the random tail of UUIDv7 (not the leading timestamp bits) to avoid deterministic collisions.
      resolvedCode = existingCode ?? `NV${emp.id.replace(/-/g, '').slice(-8).toUpperCase()}`;
    }

    const { salt, hash } = await hashKioskPin(parsed.pin);
    let saved: { employee_id: string; kiosk_code: string; updated_at: Date | string } | undefined;
    try {
      const { rows } = await sql<{ employee_id: string; kiosk_code: string; updated_at: Date | string }>`
        SELECT employee_id, kiosk_code, updated_at
          FROM ludy_hr.kiosk_pin_upsert(
            ${ctx.orgId}::uuid,
            ${emp.legal_entity_id}::uuid,
            ${emp.id}::uuid,
            ${resolvedCode}::text,
            ${salt}::bytea,
            ${hash}::text
          )
      `.execute(ctx.trx);
      saved = rows[0];
    } catch (error) {
      mapKioskDefinerError(error);
    }

    if (!saved) {
      throw new DomainError('HR_KIOSK_PIN_SAVE_FAILED', 500, 'Không thể lưu mã PIN kiosk cá nhân');
    }

    ctx.audit({
      employeeId: emp.id,
      legalEntityId: emp.legal_entity_id,
      kioskCode: saved.kiosk_code,
      selfService: true,
    });

    return {
      employeeId: saved.employee_id,
      legalEntityId: emp.legal_entity_id,
      kioskCode: saved.kiosk_code,
      updatedAt: isoTs(saved.updated_at),
    };
  },
});

// ---------------------------------------------------------------------------
// Stage 38B S38B-2 (#10095): Manager Offline Punch Review Queue & Approval
// ---------------------------------------------------------------------------

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

export const kioskOfflinePunchList = defineQuery({
  name: 'hr.kiosk.offlinePunch.list',
  input: zHrKioskOfflinePunchList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrKioskOfflinePunchList): Promise<HrKioskOfflinePunchListResult> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrKioskOfflinePunchList.parse(input);
    const { legalEntityId, isAdmin, managedLocations } = await resolveKioskLegalEntity(
      ctx,
      parsed.legalEntityId,
      callerUserId,
    );

    const managedLocationIds = managedLocations
      .filter((m) => m.legal_entity_id === legalEntityId)
      .map((m) => m.id);

    if (!isAdmin) {
      if (managedLocationIds.length === 0) {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Chỉ quản trị viên nhân sự hoặc quản lý chi nhánh mới được xem hàng chờ chấm công ngoại tuyến',
        );
      }
      if (parsed.workLocationId) {
        await assertAdminOrLocationManager(ctx.trx, ctx.orgId, false, parsed.workLocationId);
      }
    }

    let listQ = ctx.trx
      .selectFrom('ludy_hr.kiosk_offline_punch as op')
      .innerJoin('ludy_hr.kiosk_device as d', (join) =>
        join
          .onRef('d.org_id', '=', 'op.org_id')
          .onRef('d.legal_entity_id', '=', 'op.legal_entity_id')
          .onRef('d.id', '=', 'op.kiosk_device_id'),
      )
      .select([
        'op.id',
        'op.legal_entity_id',
        'op.kiosk_device_id',
        'd.device_name',
        'd.work_location_id',
        'op.employee_id',
        'op.client_punch_id',
        'op.punch_kind',
        'op.device_recorded_at',
        'op.server_received_at',
        'op.clock_skew_seconds',
        'op.pin_verified',
        'op.review_status',
        'op.reviewed_by',
        'op.reviewed_at',
        'op.review_note',
        'op.attendance_log_id',
      ])
      .where('op.org_id', '=', ctx.orgId)
      .where('op.legal_entity_id', '=', legalEntityId);

    let pendingByBranchQ = ctx.trx
      .selectFrom('ludy_hr.kiosk_offline_punch as op')
      .innerJoin('ludy_hr.kiosk_device as d', (join) =>
        join
          .onRef('d.org_id', '=', 'op.org_id')
          .onRef('d.legal_entity_id', '=', 'op.legal_entity_id')
          .onRef('d.id', '=', 'op.kiosk_device_id'),
      )
      .select([
        'd.work_location_id',
        sql<number>`pg_catalog.count(*)::int`.as('total'),
      ])
      .where('op.org_id', '=', ctx.orgId)
      .where('op.legal_entity_id', '=', legalEntityId)
      .where('op.review_status', '=', 'pending');

    if (!isAdmin) {
      listQ = listQ.where('d.work_location_id', 'in', managedLocationIds);
      pendingByBranchQ = pendingByBranchQ.where('d.work_location_id', 'in', managedLocationIds);
    }
    if (parsed.workLocationId) {
      listQ = listQ.where('d.work_location_id', '=', parsed.workLocationId);
    }
    if (parsed.kioskDeviceId) {
      listQ = listQ.where('op.kiosk_device_id', '=', parsed.kioskDeviceId);
      pendingByBranchQ = pendingByBranchQ.where('op.kiosk_device_id', '=', parsed.kioskDeviceId);
    }
    if (parsed.reviewStatus) {
      listQ = listQ.where('op.review_status', '=', parsed.reviewStatus);
    }

    const [rawRows, pendingByBranchRows] = await Promise.all([
      listQ
        .orderBy(sql`op.review_status = 'pending'`, 'desc')
        .orderBy('op.device_recorded_at', 'desc')
        .orderBy('op.id', 'asc')
        .limit(parsed.limit + 1)
        .offset(parsed.offset)
        .execute(),
      pendingByBranchQ.groupBy('d.work_location_id').execute(),
    ]);

    const hasMore = rawRows.length > parsed.limit;
    const rows = rawRows.slice(0, parsed.limit);
    const totalPendingCount = pendingByBranchRows.reduce((sum, r) => sum + Number(r.total ?? 0), 0);
    const pendingCount = parsed.workLocationId
      ? Number(
          pendingByBranchRows.find((r) => r.work_location_id === parsed.workLocationId)?.total ?? 0,
        )
      : totalPendingCount;

    const nonNullBranchPendingRows = pendingByBranchRows.filter(
      (r): r is { work_location_id: string; total: number } =>
        r.work_location_id !== null && Number(r.total ?? 0) > 0,
    );

    const locIdsToLoad = [
      ...rows.map((r) => r.work_location_id),
      ...nonNullBranchPendingRows.map((r) => r.work_location_id),
    ];
    const locMap =
      locIdsToLoad.length > 0
        ? await loadWorkLocationLabels(ctx.trx, ctx.orgId, locIdsToLoad)
        : new Map<string, { code: string; name: string }>();

    const pendingBranches: HrKioskOfflinePunchBranchSummary[] = nonNullBranchPendingRows
      .map((r) => {
        const loc = locMap.get(r.work_location_id);
        return {
          workLocationId: r.work_location_id,
          workLocationCode: loc?.code ?? null,
          workLocationName: loc?.name ?? null,
          pendingCount: Number(r.total ?? 0),
        };
      })
      .sort((a, b) => {
        const nameA = a.workLocationName ?? a.workLocationCode ?? a.workLocationId;
        const nameB = b.workLocationName ?? b.workLocationCode ?? b.workLocationId;
        const cmp = nameA.localeCompare(nameB);
        return cmp !== 0 ? cmp : a.workLocationId.localeCompare(b.workLocationId);
      });

    if (rows.length === 0) {
      return {
        legalEntityId,
        items: [],
        pendingCount,
        totalPendingCount,
        pendingBranches,
        hasMore: false,
      };
    }

    let metaRows: KioskPinMetaRow[] = [];
    try {
      const res = await sql<KioskPinMetaRow>`
        SELECT employee_id, display_name, home_location_id, has_pin, kiosk_code,
               failed_attempts, locked_until, updated_at, kiosk_enabled
          FROM ludy_hr.kiosk_pin_list_meta(${ctx.orgId}::uuid, ${legalEntityId}::uuid)
      `.execute(ctx.trx);
      metaRows = res.rows;
    } catch (error) {
      mapKioskDefinerError(error);
    }
    const metaByEmp = new Map(metaRows.map((m) => [m.employee_id, m]));

    const items: HrKioskOfflinePunchView[] = rows.map((r) => {
      const meta = metaByEmp.get(r.employee_id);
      const loc = r.work_location_id ? locMap.get(r.work_location_id) : undefined;
      const recordedAt = toDate(r.device_recorded_at);
      const skew = Number(r.clock_skew_seconds ?? 0);
      return {
        id: r.id,
        legalEntityId: r.legal_entity_id,
        kioskDeviceId: r.kiosk_device_id,
        deviceName: r.device_name,
        workLocationId: r.work_location_id,
        workLocationCode: loc?.code ?? null,
        workLocationName: loc?.name ?? null,
        employeeId: r.employee_id,
        employeeName: meta?.display_name ?? '(Nhân sự đã ngừng hoạt động)',
        kioskCode: meta?.kiosk_code ?? null,
        clientPunchId: r.client_punch_id,
        punchKind: r.punch_kind as HrKioskPunchKind,
        workDate: vietnamToday(recordedAt),
        deviceRecordedAt: recordedAt.toISOString(),
        serverReceivedAt: isoTs(r.server_received_at),
        clockSkewSeconds: skew,
        highClockSkew: Math.abs(skew) > HIGH_CLOCK_SKEW_SECONDS,
        pinVerified: Boolean(r.pin_verified),
        reviewStatus: r.review_status as HrKioskOfflineReviewStatus,
        reviewedBy: r.reviewed_by,
        reviewedAt: isoTsNullable(r.reviewed_at),
        reviewNote: r.review_note,
        attendanceLogId: r.attendance_log_id,
      };
    });

    return { legalEntityId, items, pendingCount, totalPendingCount, pendingBranches, hasMore };
  },
});

export const kioskOfflinePunchDecide = defineCommand({
  name: 'hr.kiosk.offlinePunch.decide',
  input: zHrKioskOfflinePunchDecide,
  risk: 'R2',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'kiosk_offline_punch', [
      'review_status',
      'reviewed_by',
      'reviewed_at',
      'review_note',
      'attendance_log_id',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_log', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'work_date',
      'checked_in_at',
      'checked_out_at',
      'check_in_method',
      'kiosk_device_id',
      'work_location_id',
      'offline_queued',
      'worked_minutes',
      'status',
      'created_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrKioskOfflinePunchDecide): Promise<HrKioskOfflinePunchDecideResult> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrKioskOfflinePunchDecide.parse(input);
    const isAdmin = ctx.role === 'owner' || ctx.role === 'admin';
    const uniqueIds = [...new Set(parsed.ids)];

    const lockedRows = await ctx.trx
      .selectFrom('ludy_hr.kiosk_offline_punch')
      .select([
        'id',
        'legal_entity_id',
        'kiosk_device_id',
        'employee_id',
        'punch_kind',
        'device_recorded_at',
        'pin_verified',
        'review_status',
        'attendance_log_id',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', uniqueIds)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    if (lockedRows.length !== uniqueIds.length) {
      throw new DomainError(
        'HR_KIOSK_OFFLINE_PUNCH_NOT_FOUND',
        404,
        'Không tìm thấy một hoặc nhiều bản ghi chấm công ngoại tuyến trong phạm vi quản lý của bạn',
      );
    }

    const deviceIds = [...new Set(lockedRows.map((r) => r.kiosk_device_id))];
    const deviceRows = await ctx.trx
      .selectFrom('ludy_hr.kiosk_device')
      .select(['id', 'legal_entity_id', 'work_location_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', deviceIds)
      .execute();
    const deviceById = new Map(deviceRows.map((d) => [d.id, d]));

    if (!isAdmin) {
      const checkedLocs = new Map<string, boolean>();
      const pinUnverifiedEmployeeIds = new Set<string>();
      for (const row of lockedRows) {
        const device = deviceById.get(row.kiosk_device_id);
        if (!device?.work_location_id) {
          throw new DomainError(
            'FORBIDDEN',
            403,
            'Bạn chỉ được duyệt bản ghi chấm công ngoại tuyến thuộc chi nhánh do mình phụ trách',
          );
        }
        let allowed = checkedLocs.get(device.work_location_id);
        if (allowed === undefined) {
          allowed = await isActiveLocationManager(ctx.trx, ctx.orgId, device.work_location_id);
          checkedLocs.set(device.work_location_id, allowed);
        }
        if (!allowed) {
          throw new DomainError(
            'FORBIDDEN',
            403,
            'Bạn chỉ được duyệt bản ghi chấm công ngoại tuyến thuộc chi nhánh do mình phụ trách',
          );
        }
        if (parsed.decision === 'approve' && row.review_status === 'pending' && !row.pin_verified) {
          pinUnverifiedEmployeeIds.add(row.employee_id);
        }
      }

      if (pinUnverifiedEmployeeIds.size > 0) {
        const entityIds = [...new Set(lockedRows.map((r) => r.legal_entity_id))];
        const homeLocByEmp = new Map<string, string | null>();
        for (const leId of entityIds) {
          const { rows: metaRows } = await sql<{ employee_id: string; home_location_id: string | null }>`
            SELECT employee_id, home_location_id
              FROM ludy_hr.kiosk_pin_list_meta(${ctx.orgId}::uuid, ${leId}::uuid)
          `.execute(ctx.trx);
          for (const mr of metaRows) {
            homeLocByEmp.set(mr.employee_id, mr.home_location_id);
          }
        }
        for (const row of lockedRows) {
          if (row.review_status !== 'pending' || row.pin_verified) continue;
          const device = deviceById.get(row.kiosk_device_id);
          if (!device?.work_location_id || homeLocByEmp.get(row.employee_id) !== device.work_location_id) {
            throw new DomainError(
              'FORBIDDEN',
              403,
              'Bản ghi ngoại tuyến chưa xác thực mã PIN của nhân sự ngoài chi nhánh cần quản trị viên nhân sự duyệt',
            );
          }
        }
      }
    }

    const resultById = new Map<string, HrKioskOfflinePunchDecideItemResult>();
    const pendingRows: typeof lockedRows = [];

    for (const row of lockedRows) {
      if (row.review_status !== 'pending') {
        resultById.set(row.id, {
          id: row.id,
          reviewStatus: row.review_status as HrKioskOfflineReviewStatus,
          attendanceLogId: row.attendance_log_id,
          alreadyDecided: true,
        });
      } else {
        pendingRows.push(row);
      }
    }

    const pendingEmployeeIds = [...new Set(pendingRows.map((r) => r.employee_id))];
    for (const empId of pendingEmployeeIds) {
      await assertNotSelfApprover(ctx.trx, ctx.orgId, callerUserId, ctx.role ?? 'member', empId, isAdmin);
    }

    const reviewNote = parsed.note && parsed.note.length > 0 ? parsed.note : null;

    if (pendingRows.length > 0 && parsed.decision === 'reject') {
      const pendingIds = pendingRows.map((r) => r.id);
      await ctx.trx
        .updateTable('ludy_hr.kiosk_offline_punch')
        .set({
          review_status: 'rejected',
          reviewed_by: callerUserId,
          reviewed_at: ctx.now,
          review_note: reviewNote,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', pendingIds)
        .execute();

      for (const row of pendingRows) {
        resultById.set(row.id, {
          id: row.id,
          reviewStatus: 'rejected',
          attendanceLogId: null,
          alreadyDecided: false,
        });
      }
    } else if (pendingRows.length > 0 && parsed.decision === 'approve') {
      // Refuse approval when the target month's timesheet is frozen or payroll run is approved/locked.
      const checkedPeriods = new Set<string>();
      const assertMonthOpen = async (legalEntityId: string, month: string) => {
        const key = `${legalEntityId}:${month}`;
        if (checkedPeriods.has(key)) return;
        checkedPeriods.add(key);

        const frozenPeriod = await ctx.trx
          .selectFrom('ludy_hr.timesheet_period')
          .select(['id'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('month', '=', month)
          .where('status', '=', 'locked')
          .executeTakeFirst();
        if (frozenPeriod) {
          throw new DomainError(
            'HR_KIOSK_TIMESHEET_LOCKED',
            409,
            `Bảng công tháng ${month} đã khóa nên không thể duyệt chấm công ngoại tuyến`,
          );
        }

        const { rows: payrollLockRows } = await sql<{ locked: boolean }>`
          SELECT ludy_hr.hr_stage6b_payroll_run_locked(
            ${ctx.orgId}::uuid,
            ${legalEntityId}::uuid,
            ${month}::text
          ) AS locked
        `.execute(ctx.trx);
        if (payrollLockRows[0]?.locked !== false) {
          throw new DomainError(
            'HR_KIOSK_PAYROLL_LOCKED',
            409,
            `Kỳ lương tháng ${month} đã duyệt hoặc đã khóa nên không thể duyệt chấm công ngoại tuyến`,
          );
        }
      };

      for (const row of pendingRows) {
        const month = vietnamToday(toDate(row.device_recorded_at)).slice(0, 7);
        await assertMonthOpen(row.legal_entity_id, month);
      }

      // Process chronologically (check_in before check_out at equal timestamps) so paired shifts approve cleanly.
      const orderedPending = [...pendingRows].sort((a, b) => {
        const diff = toDate(a.device_recorded_at).getTime() - toDate(b.device_recorded_at).getTime();
        if (diff !== 0) return diff;
        if (a.punch_kind !== b.punch_kind) return a.punch_kind === 'check_in' ? -1 : 1;
        return a.id.localeCompare(b.id);
      });

      for (const row of orderedPending) {
        const device = deviceById.get(row.kiosk_device_id);
        const recordedAt = toDate(row.device_recorded_at);
        const workDate = vietnamToday(recordedAt);
        let savedLogId: string;

        try {
          if (row.punch_kind === 'check_in') {
            const existing = await ctx.trx
              .selectFrom('ludy_hr.attendance_log')
              .select(['id', 'work_location_id', 'kiosk_device_id'])
              .where('org_id', '=', ctx.orgId)
              .where('employee_id', '=', row.employee_id)
              .where('work_date', '=', workDate)
              .forUpdate()
              .executeTakeFirst();

            if (existing) {
              if (
                !isAdmin &&
                !(
                  (device?.work_location_id && existing.work_location_id === device.work_location_id) ||
                  existing.kiosk_device_id === row.kiosk_device_id
                )
              ) {
                throw new DomainError(
                  'FORBIDDEN',
                  403,
                  'Bản ghi chấm công trong ngày thuộc chi nhánh khác nên quản lý chi nhánh không thể liên kết lượt check-in ngoại tuyến này',
                );
              }
              savedLogId = existing.id;
            } else {
              const inserted = await ctx.trx
                .insertInto('ludy_hr.attendance_log')
                .values({
                  org_id: ctx.orgId,
                  legal_entity_id: row.legal_entity_id,
                  employee_id: row.employee_id,
                  work_date: workDate,
                  checked_in_at: recordedAt,
                  check_in_method: 'kiosk_pin',
                  kiosk_device_id: row.kiosk_device_id,
                  work_location_id: device?.work_location_id ?? null,
                  offline_queued: true,
                  status: 'missing_checkout',
                  created_by: callerUserId,
                  updated_at: ctx.now,
                })
                .returning(['id'])
                .executeTakeFirstOrThrow();
              savedLogId = inserted.id;
            }
          } else {
            let existing = await ctx.trx
              .selectFrom('ludy_hr.attendance_log')
              .select(['id', 'work_date', 'checked_in_at', 'checked_out_at', 'status', 'work_location_id', 'kiosk_device_id'])
              .where('org_id', '=', ctx.orgId)
              .where('employee_id', '=', row.employee_id)
              .where('work_date', '=', workDate)
              .forUpdate()
              .executeTakeFirst();

            if (!existing) {
              const prevDate = vietnamToday(new Date(recordedAt.getTime() - DAY_MS));
              existing = await ctx.trx
                .selectFrom('ludy_hr.attendance_log')
                .select(['id', 'work_date', 'checked_in_at', 'checked_out_at', 'status', 'work_location_id', 'kiosk_device_id'])
                .where('org_id', '=', ctx.orgId)
                .where('employee_id', '=', row.employee_id)
                .where('work_date', '=', prevDate)
                .where('status', '=', 'missing_checkout')
                .where('checked_out_at', 'is', null)
                .forUpdate()
                .executeTakeFirst();
            }

            if (!existing || !existing.checked_in_at) {
              throw new DomainError(
                'HR_ATTENDANCE_NOT_CHECKED_IN',
                409,
                'Chưa có lượt check-in tương ứng để duyệt lượt check-out ngoại tuyến này',
              );
            }

            // Re-check frozen timesheet and locked payroll against the matched attendance_log's
            // actual work_date month (protects overnight shifts crossing a month boundary).
            const rawWorkDate = existing.work_date as string | Date;
            const matchedWorkDate =
              typeof rawWorkDate === 'string'
                ? rawWorkDate.slice(0, 10)
                : rawWorkDate.toISOString().slice(0, 10);
            await assertMonthOpen(row.legal_entity_id, matchedWorkDate.slice(0, 7));

            if (
              !isAdmin &&
              !(
                (device?.work_location_id && existing.work_location_id === device.work_location_id) ||
                existing.kiosk_device_id === row.kiosk_device_id
              )
            ) {
              throw new DomainError(
                'FORBIDDEN',
                403,
                'Lượt check-in gốc thuộc chi nhánh khác nên quản lý chi nhánh không thể duyệt check-out ngoại tuyến này',
              );
            }

            if (existing.checked_out_at === null && existing.status === 'missing_checkout') {
              const checkedInMs = toDate(existing.checked_in_at).getTime();
              if (recordedAt.getTime() < checkedInMs) {
                throw new DomainError(
                  'HR_ATTENDANCE_TIME_INVALID',
                  409,
                  'Thời điểm check-out ngoại tuyến sớm hơn thời điểm check-in',
                );
              }
              const workedMinutes = Math.min(1440, Math.max(0, Math.floor((recordedAt.getTime() - checkedInMs) / 60_000)));
              const nextStatus: HrAttendanceStatus =
                workedMinutes >= HALF_DAY_THRESHOLD_MINUTES ? 'present' : 'half_day';

              await ctx.trx
                .updateTable('ludy_hr.attendance_log')
                .set({
                  checked_out_at: recordedAt,
                  worked_minutes: workedMinutes,
                  status: nextStatus,
                  updated_at: ctx.now,
                })
                .where('org_id', '=', ctx.orgId)
                .where('id', '=', existing.id)
                .execute();
            }
            savedLogId = existing.id;
          }
        } catch (error) {
          if (error instanceof DomainError) throw error;
          const pg = error as { code?: string; message?: string };
          if (pg?.message?.includes('erased employee')) {
            throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Không thể duyệt chấm công của nhân viên đã xóa dữ liệu');
          }
          if (pg?.message?.includes('work location must be active')) {
            throw new DomainError(
              'HR_WORK_LOCATION_NOT_FOUND',
              409,
              'Chi nhánh của máy chấm công đã bị lưu trữ nên không thể duyệt bản ghi này',
            );
          }
          mapKioskDefinerError(error);
        }

        // Update offline punch AFTER attendance_log materialization so branch-manager RLS/triggers
        // verify the pending kiosk_offline_punch record before it transitions to approved.
        await ctx.trx
          .updateTable('ludy_hr.kiosk_offline_punch')
          .set({
            review_status: 'approved',
            reviewed_by: callerUserId,
            reviewed_at: ctx.now,
            review_note: reviewNote,
            attendance_log_id: savedLogId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', row.id)
          .execute();

        resultById.set(row.id, {
          id: row.id,
          reviewStatus: 'approved',
          attendanceLogId: savedLogId,
          alreadyDecided: false,
        });
      }
    }

    const items = uniqueIds.map((id) => resultById.get(id)!);
    const processedCount = pendingRows.length;
    const skippedAlreadyDecidedCount = uniqueIds.length - processedCount;

    ctx.audit({
      decision: parsed.decision,
      processedCount,
      skippedAlreadyDecidedCount,
      punchIds: uniqueIds.slice(0, 50),
    });

    return {
      decision: parsed.decision,
      processedCount,
      skippedAlreadyDecidedCount,
      items,
    };
  },
});

export const hrKioskCommands = [
  rotatingQrGet,
  rotatingQrRotate,
  kioskDevicePair,
  kioskDeviceRotateToken,
  kioskDeviceRevoke,
  kioskPinSet,
  kioskPinClear,
  kioskPinUnlock,
  selfKioskPinSet,
  kioskOfflinePunchDecide,
];

export const hrKioskQueries = [kioskDeviceList, kioskPinList, selfKioskPinStatus, kioskOfflinePunchList];
