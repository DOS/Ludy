// SPDX-License-Identifier: AGPL-3.0-only
// Paired shared-device HR kiosk HTTP edge (#10095 Stage 38B S38B-2):
// - POST /api/hr/kiosk/status       (device heartbeat + zero-PII org/branch/device metadata)
// - POST /api/hr/kiosk/qr           (live rotating HMAC-SHA256 lqr1.* current + next token)
// - POST /api/hr/kiosk/punch        (online PIN punch via Node scrypt + timingSafeEqual + dummy scrypt on miss)
// - POST /api/hr/kiosk/offline-sync (idempotent batch enqueue into kiosk_offline_punch; never writes attendance_log)
// Authenticated solely via x-ludy-kiosk-token header or POST JSON body kioskToken (never URL query).
// Zero biometric/FaceID, zero employee directory/full-name/salary exposure, opaque 404 on invalid/revoked/off/unentitled.
import { sql } from 'kysely';
import {
  HR_KIOSK_OFFLINE_SYNC_MAX_ITEMS,
  zHrKioskEdgeOfflineSyncInput,
  zHrKioskEdgePunchInput,
  type HrKioskEdgeOfflineSyncItemResult,
  type HrKioskEdgeOfflineSyncResult,
  type HrKioskEdgePunchResult,
  type HrKioskEdgeQrResult,
  type HrKioskEdgeStatusResult,
  type HrRotatingQrInterval,
} from '@ludy/kernel-contract';
import { DomainError, entitledTo, type Runtime } from '@ludy/kernel-runtime';
import {
  hashKioskDeviceToken,
  runDummyKioskPinScrypt,
  verifyKioskPin,
} from '@ludy/mod-hr';
import type { SignBilling } from './sign-link.ts';

export const KIOSK_STATUS_PER_MINUTE = 30;
export const KIOSK_QR_PER_MINUTE = 30;
export const KIOSK_PUNCH_PER_MINUTE = 20;
export const KIOSK_OFFLINE_SYNC_PER_MINUTE = 10;

export const KIOSK_STATUS_MAX_BYTES = 2 * 1024;
export const KIOSK_QR_MAX_BYTES = 2 * 1024;
export const KIOSK_PUNCH_MAX_BYTES = 2 * 1024;
export const KIOSK_OFFLINE_SYNC_MAX_BYTES = 32 * 1024;

const KIOSK_TOKEN_MIN_LEN = 16;
const KIOSK_TOKEN_MAX_LEN = 200;
const KIOSK_TOKEN_PATTERN = /^[A-Za-z0-9_.-]+$/;

export interface ResolvedKioskDevice {
  readonly orgId: string;
  readonly orgName: string;
  readonly deviceId: string;
  readonly legalEntityId: string;
  readonly workLocationId: string | null;
  readonly workLocationCode: string | null;
  readonly workLocationName: string | null;
  readonly deviceName: string;
  readonly pinEnabled: boolean;
  readonly qrEnabled: boolean;
  readonly rotationSeconds: HrRotatingQrInterval;
}

export function extractKioskDeviceToken(
  headerValue: string | undefined,
  rawBody: unknown,
): string | null {
  let candidate: string | null = null;
  if (typeof headerValue === 'string' && headerValue.trim().length > 0) {
    candidate = headerValue.trim();
  } else if (rawBody && typeof rawBody === 'object') {
    const bodyToken = (rawBody as Record<string, unknown>).kioskToken;
    if (typeof bodyToken === 'string' && bodyToken.trim().length > 0) {
      candidate = bodyToken.trim();
    }
  }
  if (!candidate) return null;
  if (candidate.length < KIOSK_TOKEN_MIN_LEN || candidate.length > KIOSK_TOKEN_MAX_LEN) {
    return null;
  }
  if (!KIOSK_TOKEN_PATTERN.test(candidate)) {
    return null;
  }
  return candidate;
}

export function maskKioskCode(kioskCode: string): string {
  const clean = kioskCode.trim().toUpperCase();
  if (clean.length <= 2) return '***';
  if (clean.length <= 4) return `${clean.slice(0, 1)}***${clean.slice(-1)}`;
  return `${clean.slice(0, 2)}***${clean.slice(-2)}`;
}

const VIETNAM_TIME_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function formatVietnamTime(date: Date): string {
  return VIETNAM_TIME_FORMAT.format(date);
}

function isoDateOnly(value: Date | string): string {
  if (typeof value === 'string') return value.slice(0, 10);
  return value.toISOString().slice(0, 10);
}

function isoTimestamp(value: Date | string): string {
  if (typeof value === 'string') return new Date(value).toISOString();
  return value.toISOString();
}

function toPinSaltBuffer(value: Buffer | Uint8Array | string | null): Buffer | null {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') {
    const hex = value.startsWith('\\x') ? value.slice(2) : value;
    return Buffer.from(hex, 'hex');
  }
  return null;
}

function normalizeRotationSeconds(value: number): HrRotatingQrInterval {
  if (value === 45) return 45;
  if (value === 60) return 60;
  return 30;
}

export async function isHrAllowedForOrg(
  runtime: Runtime,
  billing: SignBilling | null,
  orgId: string,
): Promise<boolean> {
  const [hrOn, entitlements] = await Promise.all([
    runtime.appOn(orgId, 'hr', { fresh: true }),
    billing ? billing.entitlements(orgId) : Promise.resolve(null),
  ]);
  return hrOn && (entitlements ? entitledTo(entitlements, 'hr') : true);
}

export async function resolveKioskDevice(
  runtime: Runtime,
  billing: SignBilling | null,
  rawToken: string | null,
): Promise<ResolvedKioskDevice | null> {
  if (!rawToken) return null;
  const tokenSha256 = hashKioskDeviceToken(rawToken);
  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{
      org_id: string;
      org_name: string;
      device_id: string;
      legal_entity_id: string;
      work_location_id: string | null;
      work_location_code: string | null;
      work_location_name: string | null;
      device_name: string;
      pin_enabled: boolean;
      qr_enabled: boolean;
      rotation_seconds: number;
    }>`
      SELECT org_id, org_name, device_id, legal_entity_id,
             work_location_id, work_location_code, work_location_name,
             device_name, pin_enabled, qr_enabled, rotation_seconds
        FROM ludy_hr.public_kiosk_resolve_device(${tokenSha256}::text)
    `.execute(db);
    return rows[0] ?? null;
  });
  if (!row) return null;

  const allowed = await isHrAllowedForOrg(runtime, billing, row.org_id);
  if (!allowed) return null;

  return {
    orgId: row.org_id,
    orgName: row.org_name,
    deviceId: row.device_id,
    legalEntityId: row.legal_entity_id,
    workLocationId: row.work_location_id,
    workLocationCode: row.work_location_code,
    workLocationName: row.work_location_name,
    deviceName: row.device_name,
    pinEnabled: Boolean(row.pin_enabled),
    qrEnabled: Boolean(row.qr_enabled),
    rotationSeconds: normalizeRotationSeconds(Number(row.rotation_seconds)),
  };
}

export async function runKioskStatus(
  runtime: Runtime,
  billing: SignBilling | null,
  rawToken: string | null,
): Promise<{ status: 'not_found' } | { status: 'ok'; result: HrKioskEdgeStatusResult }> {
  const device = await resolveKioskDevice(runtime, billing, rawToken);
  if (!device) return { status: 'not_found' };

  const touched = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ touched: boolean }>`
      SELECT ludy_hr.public_kiosk_touch_device(${device.orgId}::uuid, ${device.deviceId}::uuid) AS touched
    `.execute(db);
    return Boolean(rows[0]?.touched);
  });
  if (!touched) return { status: 'not_found' };

  return {
    status: 'ok',
    result: {
      orgName: device.orgName,
      branchName: device.workLocationName,
      branchCode: device.workLocationCode,
      deviceName: device.deviceName,
      serverNow: new Date().toISOString(),
      pinEnabled: device.pinEnabled,
      qrEnabled: device.qrEnabled,
    },
  };
}

export async function runKioskQr(
  runtime: Runtime,
  billing: SignBilling | null,
  rawToken: string | null,
): Promise<{ status: 'not_found' } | { status: 'ok'; result: HrKioskEdgeQrResult }> {
  const device = await resolveKioskDevice(runtime, billing, rawToken);
  if (!device) return { status: 'not_found' };

  if (!device.qrEnabled) {
    throw new DomainError('HR_KIOSK_QR_DISABLED', 403, 'Chế độ mã QR không được bật trên thiết bị kiosk này');
  }

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{
      secret_id: string;
      work_location_id: string | null;
      rotation_seconds: number;
      token: string;
      expires_at: Date | string;
      next_token: string;
      next_expires_at: Date | string;
      step: string | number;
    }>`
      SELECT secret_id, work_location_id, rotation_seconds, token, expires_at, next_token, next_expires_at, step
        FROM ludy_hr.public_kiosk_issue_qr(${device.orgId}::uuid, ${device.deviceId}::uuid)
    `.execute(db);
    return rows[0] ?? null;
  });
  if (!row) return { status: 'not_found' };

  return {
    status: 'ok',
    result: {
      token: row.token,
      expiresAt: isoTimestamp(row.expires_at),
      nextToken: row.next_token,
      nextExpiresAt: isoTimestamp(row.next_expires_at),
      rotationSeconds: normalizeRotationSeconds(Number(row.rotation_seconds)),
      serverNow: new Date().toISOString(),
    },
  };
}

function mapKioskPunchSqlError(error: unknown): never {
  const msg = error instanceof Error ? error.message : String(error);
  if (msg.includes('HR_KIOSK_PIN_LOCKED')) {
    throw new DomainError(
      'HR_KIOSK_PIN_LOCKED',
      429,
      'Mã PIN kiosk tạm thời bị khóa do nhập sai nhiều lần; vui lòng thử lại sau hoặc nhờ quản lý mở khóa',
    );
  }
  if (msg.includes('HR_KIOSK_PIN_NOT_SET') || msg.includes('HR_KIOSK_PIN_NOT_VERIFIED')) {
    throw new DomainError('HR_KIOSK_PIN_INVALID', 401, 'Mã nhân viên hoặc mã PIN không đúng');
  }
  if (msg.includes('HR_KIOSK_DEVICE_INACTIVE')) {
    throw new DomainError('NOT_FOUND', 404, 'Not found');
  }
  throw error;
}

export async function runKioskPunch(
  runtime: Runtime,
  billing: SignBilling | null,
  rawToken: string | null,
  rawBody: unknown,
): Promise<{ status: 'not_found' } | { status: 'ok'; result: HrKioskEdgePunchResult }> {
  const device = await resolveKioskDevice(runtime, billing, rawToken);
  if (!device) return { status: 'not_found' };

  if (!device.pinEnabled) {
    throw new DomainError('HR_KIOSK_PIN_DISABLED', 403, 'Chế độ chấm công bằng mã PIN không được bật trên thiết bị kiosk này');
  }

  const parsedResult = zHrKioskEdgePunchInput.safeParse(rawBody);
  if (!parsedResult.success) {
    throw new DomainError('BAD_REQUEST', 400, 'Dữ liệu chấm công kiosk không hợp lệ');
  }
  const parsed = parsedResult.data;

  const pinRow = await runtime.orgless(async (db) => {
    const lookupRes = await sql<{
      employee_id: string;
      legal_entity_id: string;
      pin_salt: Buffer | Uint8Array | string | null;
      pin_hash: string | null;
      failed_attempts: number;
      locked_until: Date | string | null;
      is_locked: boolean;
    }>`
      SELECT employee_id, legal_entity_id, pin_salt, pin_hash, failed_attempts, locked_until, is_locked
        FROM ludy_hr.public_kiosk_pin_lookup(
          ${device.orgId}::uuid,
          ${device.deviceId}::uuid,
          ${parsed.kioskCode}::text
        )
    `.execute(db);
    return lookupRes.rows[0] ?? null;
  });
  if (!pinRow) {
    await runDummyKioskPinScrypt(parsed.pin);
    throw new DomainError('HR_KIOSK_PIN_INVALID', 401, 'Mã nhân viên hoặc mã PIN không đúng');
  }

  if (pinRow.is_locked) {
    await runDummyKioskPinScrypt(parsed.pin);
    throw new DomainError(
      'HR_KIOSK_PIN_LOCKED',
      429,
      'Mã PIN kiosk tạm thời bị khóa do nhập sai nhiều lần; vui lòng thử lại sau hoặc nhờ quản lý mở khóa',
    );
  }

  const saltBuf = toPinSaltBuffer(pinRow.pin_salt);
  const pinHash = pinRow.pin_hash;
  const pinOk = saltBuf && pinHash ? await verifyKioskPin(parsed.pin, saltBuf, pinHash) : false;

  if (!pinOk) {
    const isLocked = await runtime.orgless(async (db) => {
      const failRes = await sql<{
        failed_attempts: number;
        locked_until: Date | string | null;
        is_locked: boolean;
      }>`
        SELECT failed_attempts, locked_until, is_locked
          FROM ludy_hr.public_kiosk_pin_record_failure(
            ${device.orgId}::uuid,
            ${device.deviceId}::uuid,
            ${pinRow.employee_id}::uuid
          )
      `.execute(db);
      return Boolean(failRes.rows[0]?.is_locked);
    });

    if (isLocked) {
      throw new DomainError(
        'HR_KIOSK_PIN_LOCKED',
        429,
        'Mã PIN kiosk đã bị khóa tạm thời do nhập sai quá 5 lần; vui lòng liên hệ quản lý để mở khóa',
      );
    }
    throw new DomainError('HR_KIOSK_PIN_INVALID', 401, 'Mã nhân viên hoặc mã PIN không đúng');
  }

  const now = new Date();
  const recordedAtIso = parsed.recordedAt ?? now.toISOString();
  const punchRow = await runtime.orgless(async (db) => {
    try {
      const punchRes = await sql<{
        attendance_log_id: string | null;
        work_date: Date | string;
        punch_kind: 'check_in' | 'check_out';
        status: string;
        already_recorded: boolean;
      }>`
        SELECT attendance_log_id, work_date, punch_kind, status, already_recorded
          FROM ludy_hr.public_kiosk_pin_punch(
            ${device.orgId}::uuid,
            ${device.deviceId}::uuid,
            ${pinRow.employee_id}::uuid,
            ${parsed.action}::text,
            ${parsed.clientPunchId}::text,
            ${recordedAtIso}::timestamptz
          )
      `.execute(db);
      return punchRes.rows[0] ?? null;
    } catch (error) {
      mapKioskPunchSqlError(error);
    }
  });

  if (!punchRow) {
    return { status: 'not_found' };
  }
  if (punchRow.status === 'not_checked_in') {
    throw new DomainError('HR_ATTENDANCE_NOT_CHECKED_IN', 409, 'Chưa có lượt check-in để thực hiện check-out');
  }

  const clampedTime =
    Math.abs(new Date(recordedAtIso).getTime() - now.getTime()) > 300_000 ? now : new Date(recordedAtIso);

  return {
    status: 'ok',
    result: {
      punchKind: punchRow.punch_kind,
      recordedTimeVn: formatVietnamTime(clampedTime),
      workDate: isoDateOnly(punchRow.work_date),
      maskedCode: maskKioskCode(parsed.kioskCode),
      queuedForReview: false,
      alreadyRecorded: Boolean(punchRow.already_recorded),
    },
  };
}

export async function runKioskOfflineSync(
  runtime: Runtime,
  billing: SignBilling | null,
  rawToken: string | null,
  rawBody: unknown,
): Promise<{ status: 'not_found' } | { status: 'ok'; result: HrKioskEdgeOfflineSyncResult }> {
  const device = await resolveKioskDevice(runtime, billing, rawToken);
  if (!device) return { status: 'not_found' };

  if (!device.pinEnabled) {
    throw new DomainError('HR_KIOSK_PIN_DISABLED', 403, 'Chế độ chấm công bằng mã PIN không được bật trên thiết bị kiosk này');
  }

  if (
    rawBody &&
    typeof rawBody === 'object' &&
    Array.isArray((rawBody as Record<string, unknown>).items) &&
    ((rawBody as Record<string, unknown>).items as unknown[]).length > HR_KIOSK_OFFLINE_SYNC_MAX_ITEMS
  ) {
    throw new DomainError(
      'HR_KIOSK_BATCH_TOO_LARGE',
      400,
      `Mỗi lần đồng bộ ngoại tuyến chỉ hỗ trợ tối đa ${HR_KIOSK_OFFLINE_SYNC_MAX_ITEMS} lượt chấm công`,
    );
  }

  const parsedResult = zHrKioskEdgeOfflineSyncInput.safeParse(rawBody);
  if (!parsedResult.success) {
    throw new DomainError('BAD_REQUEST', 400, 'Danh sách lượt chấm công ngoại tuyến không hợp lệ');
  }
  const parsed = parsedResult.data;

  // Bound scrypt CPU work per offline-sync request (max 10 PIN-carrying items per batch).
  const MAX_PIN_ITEMS_PER_SYNC = 10;
  const pinItemCount = parsed.items.filter((i) => i.pin !== undefined).length;
  if (pinItemCount > MAX_PIN_ITEMS_PER_SYNC) {
    throw new DomainError(
      'HR_KIOSK_BATCH_TOO_LARGE',
      400,
      `Mỗi lần đồng bộ ngoại tuyến chỉ hỗ trợ tối đa ${MAX_PIN_ITEMS_PER_SYNC} lượt xác thực mã PIN`,
    );
  }

  // Pre-populate read-only code_only employee resolution per unique PIN-free code in a single
  // statement each (implicit single-statement transaction; zero .transaction() handle and zero
  // pending_attempts mutation).
  const noPinEmployeeCache = new Map<string, string | null>();
  const uniqueNoPinCodes = [...new Set(parsed.items.filter((i) => i.pin === undefined).map((i) => i.kioskCode))];
  if (uniqueNoPinCodes.length > 0) {
    await runtime.orgless(async (db) => {
      for (const code of uniqueNoPinCodes) {
        const lookupRes = await sql<{ employee_id: string }>`
          WITH cfg AS MATERIALIZED (
            SELECT pg_catalog.set_config('ludy_hr.kiosk_lookup_mode', 'code_only', true) AS _
          )
          SELECT p.employee_id
            FROM cfg
            CROSS JOIN LATERAL ludy_hr.public_kiosk_pin_lookup(
              ${device.orgId}::uuid,
              ${device.deviceId}::uuid,
              ${code}::text
            ) AS p
        `.execute(db);
        noPinEmployeeCache.set(code, lookupRes.rows[0]?.employee_id ?? null);
      }
    });
  }
  const results: HrKioskEdgeOfflineSyncItemResult[] = [];
  let acceptedCount = 0;
  let duplicateCount = 0;
  let rejectedCount = 0;

  for (const item of parsed.items) {
    const maskedCode = maskKioskCode(item.kioskCode);
    let employeeId: string | null = null;
    let pinVerified = false;

    if (item.pin !== undefined) {
      const pinRow = await runtime.orgless(async (db) => {
        const lookupRes = await sql<{
          employee_id: string;
          pin_salt: Buffer | Uint8Array | string | null;
          pin_hash: string | null;
          is_locked: boolean;
        }>`
          SELECT employee_id, pin_salt, pin_hash, is_locked
            FROM ludy_hr.public_kiosk_pin_lookup(
              ${device.orgId}::uuid,
              ${device.deviceId}::uuid,
              ${item.kioskCode}::text
            )
        `.execute(db);
        return lookupRes.rows[0] ?? null;
      });
      if (!pinRow) {
        await runDummyKioskPinScrypt(item.pin);
        rejectedCount += 1;
        results.push({
          clientPunchId: item.clientPunchId,
          maskedCode,
          status: 'rejected',
          queuedForReview: false,
          pinVerified: false,
          clockSkewSeconds: null,
          errorCode: 'HR_KIOSK_PIN_INVALID',
        });
        continue;
      }
      if (pinRow.is_locked) {
        await runDummyKioskPinScrypt(item.pin);
        rejectedCount += 1;
        results.push({
          clientPunchId: item.clientPunchId,
          maskedCode,
          status: 'rejected',
          queuedForReview: false,
          pinVerified: false,
          clockSkewSeconds: null,
          errorCode: 'HR_KIOSK_PIN_LOCKED',
        });
        continue;
      }
      const saltBuf = toPinSaltBuffer(pinRow.pin_salt);
      const ok = saltBuf && pinRow.pin_hash ? await verifyKioskPin(item.pin, saltBuf, pinRow.pin_hash) : false;
      if (!ok) {
        const isLocked = await runtime.orgless(async (db) => {
          const failRes = await sql<{ is_locked: boolean }>`
            SELECT is_locked
              FROM ludy_hr.public_kiosk_pin_record_failure(
                ${device.orgId}::uuid,
                ${device.deviceId}::uuid,
                ${pinRow.employee_id}::uuid
              )
          `.execute(db);
          return Boolean(failRes.rows[0]?.is_locked);
        });
        rejectedCount += 1;
        results.push({
          clientPunchId: item.clientPunchId,
          maskedCode,
          status: 'rejected',
          queuedForReview: false,
          pinVerified: false,
          clockSkewSeconds: null,
          errorCode: isLocked ? 'HR_KIOSK_PIN_LOCKED' : 'HR_KIOSK_PIN_INVALID',
        });
        continue;
      }
      employeeId = pinRow.employee_id;
      pinVerified = true;
    } else {
      employeeId = noPinEmployeeCache.get(item.kioskCode) ?? null;
      if (!employeeId) {
        // Return an indistinguishable opaque queued response (clockSkewSeconds: null, no DB row)
        // matching the PIN-free known-code response shape so kiosk codes cannot be enumerated.
        acceptedCount += 1;
        results.push({
          clientPunchId: item.clientPunchId,
          maskedCode,
          status: 'queued',
          queuedForReview: true,
          pinVerified: false,
          clockSkewSeconds: null,
        });
        continue;
      }
    }

    const enqOutcome = await runtime.orgless(async (db) => {
      try {
        const enqRes = await sql<{
          id: string;
          review_status: string;
          clock_skew_seconds: number;
          duplicate: boolean;
        }>`
          SELECT id, review_status, clock_skew_seconds, duplicate
            FROM ludy_hr.public_kiosk_offline_enqueue(
              ${device.orgId}::uuid,
              ${device.deviceId}::uuid,
              ${employeeId}::uuid,
              ${item.clientPunchId}::text,
              ${item.action}::text,
              ${item.deviceRecordedAt}::timestamptz,
              ${pinVerified}::boolean
            )
        `.execute(db);
        return { ok: true as const, row: enqRes.rows[0] ?? null };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const errorCode = msg.includes('HR_KIOSK_PIN_LOCKED')
          ? 'HR_KIOSK_PIN_LOCKED'
          : msg.includes('HR_KIOSK_PIN_NOT_VERIFIED')
            ? 'HR_KIOSK_PIN_INVALID'
            : 'HR_KIOSK_OFFLINE_ENQUEUE_FAILED';
        return { ok: false as const, errorCode };
      }
    });

    if (!enqOutcome.ok) {
      rejectedCount += 1;
      results.push({
        clientPunchId: item.clientPunchId,
        maskedCode,
        status: 'rejected',
        queuedForReview: false,
        pinVerified: false,
        clockSkewSeconds: null,
        errorCode: enqOutcome.errorCode,
      });
      continue;
    }

    const enq = enqOutcome.row;
    if (!enq) {
      rejectedCount += 1;
      results.push({
        clientPunchId: item.clientPunchId,
        maskedCode,
        status: 'rejected',
        queuedForReview: false,
        pinVerified: false,
        clockSkewSeconds: null,
        errorCode: 'HR_KIOSK_OFFLINE_ENQUEUE_FAILED',
      });
      continue;
    }

    if (!pinVerified) {
      // For PIN-free items, keep the response indistinguishable from unknown-code responses
      // (map duplicate -> queued and omit clockSkewSeconds; managers still see exact skew in review UI).
      acceptedCount += 1;
      results.push({
        clientPunchId: item.clientPunchId,
        maskedCode,
        status: 'queued',
        queuedForReview: true,
        pinVerified: false,
        clockSkewSeconds: null,
      });
    } else {
      if (enq.duplicate) {
        duplicateCount += 1;
      } else {
        acceptedCount += 1;
      }
      results.push({
        clientPunchId: item.clientPunchId,
        maskedCode,
        status: enq.duplicate ? 'duplicate' : 'queued',
        queuedForReview: true,
        pinVerified: true,
        clockSkewSeconds: Number(enq.clock_skew_seconds ?? 0),
      });
    }
  }

  return {
    status: 'ok',
    result: {
      acceptedCount,
      duplicateCount,
      rejectedCount,
      serverNow: new Date().toISOString(),
      results,
    },
  };
}
