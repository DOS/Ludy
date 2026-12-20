// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic 20% random spot-check helper for high-confidence accounting batch approvals
// (Wave 7B-1A, issue #10902, parent epic #10813).
// Uses decimal.js exclusively for sample-rate and sample-size arithmetic (zero JS float math),
// works 100% with AI off, and is browser + Node isomorphic so frontend and backend share one rule.
import { Decimal } from './money.ts';

export const BATCH_SPOT_CHECK_MIN_BATCH_SIZE = 2;
export const BATCH_SPOT_CHECK_MAX_BATCH_SIZE = 100;
export const BATCH_SPOT_CHECK_DEFAULT_RATE = '0.20';
export const BATCH_SPOT_CHECK_MIN_RATE = '0.20';
export const BATCH_SPOT_CHECK_MAX_RATE = '1.00';
export const BATCH_SPOT_CHECK_MIN_SAMPLE = 1;
export const BATCH_SPOT_CHECK_MAX_SAMPLE = 10;

// Accepts decimal rate strings in (0, 1] with up to 4 fractional digits (e.g. "0.20", "0.25", "1", "1.00").
export const BATCH_SPOT_CHECK_RATE_PATTERN = /^(?:0\.\d{1,4}|1(?:\.0{1,4})?)$/;

const MIN_RATE = new Decimal(BATCH_SPOT_CHECK_MIN_RATE);
const MAX_RATE = new Decimal(BATCH_SPOT_CHECK_MAX_RATE);

export const BATCH_SPOT_CHECK_ERROR_CODES = [
  'invalid_sample_rate',
  'invalid_total_count',
  'total_count_mismatch',
  'empty_sample',
  'duplicate_sample_id',
  'duplicate_verified_id',
  'insufficient_sample_size',
  'sample_not_in_batch',
  'verified_not_in_sample',
  'incomplete_verification',
] as const;
export type BatchSpotCheckErrorCode = (typeof BATCH_SPOT_CHECK_ERROR_CODES)[number];

export interface BatchSpotCheckPayload {
  sampleItemIds: readonly string[];
  verifiedItemIds: readonly string[];
  sampleRate: string;
  totalBatchCount: number;
}

export interface BatchSpotCheckAuditRecord {
  spotCheckedIds: string[];
  spotCheckSampleSize: number;
  spotCheckTotalCount: number;
  spotCheckSampleRate: string;
}

export type BatchSpotCheckValidationResult =
  | { ok: true; audit: BatchSpotCheckAuditRecord }
  | { ok: false; code: BatchSpotCheckErrorCode; messageVi: string };

export interface SelectBatchSpotCheckSampleOptions {
  sampleRate?: string | undefined;
  randomUint32?: (() => number) | undefined;
}

function parseSpotCheckRate(sampleRate: string): InstanceType<typeof Decimal> | null {
  if (typeof sampleRate !== 'string') return null;
  const trimmed = sampleRate.trim();
  if (!BATCH_SPOT_CHECK_RATE_PATTERN.test(trimmed)) return null;
  const parsed = new Decimal(trimmed);
  if (parsed.lessThan(MIN_RATE) || parsed.greaterThan(MAX_RATE)) return null;
  return parsed;
}

function formatSpotCheckRate(rate: InstanceType<typeof Decimal>): string {
  const places = Math.max(2, rate.decimalPlaces());
  return rate.toFixed(places);
}

/**
 * Checks whether a sample-rate decimal string is a valid spot-check rate in [0.20, 1.00].
 */
export function isValidBatchSpotCheckRate(sampleRate: string): boolean {
  return parseSpotCheckRate(sampleRate) !== null;
}

/**
 * Returns true when a batch approval meets the threshold requiring a 20% random spot-check (>= 2 items).
 */
export function requiresBatchSpotCheck(totalBatchCount: number): boolean {
  return Number.isInteger(totalBatchCount) && totalBatchCount >= BATCH_SPOT_CHECK_MIN_BATCH_SIZE;
}

/**
 * Computes the required random spot-check sample size:
 * - 0 when totalBatchCount < 2 (single item or empty batch needs no batch spot-check).
 * - ceil(totalBatchCount * sampleRate), clamped to [1, min(10, totalBatchCount)] when totalBatchCount >= 2.
 * Uses decimal.js so values like 15 * 0.20 = 3 and 35 * 0.20 = 7 never suffer IEEE-754 float overshoot.
 */
export function computeBatchSpotCheckSampleSize(
  totalBatchCount: number,
  sampleRate: string = BATCH_SPOT_CHECK_DEFAULT_RATE,
): number {
  const parsedRate = parseSpotCheckRate(sampleRate);
  if (!parsedRate) {
    throw new RangeError(`invalid batch spot-check sampleRate: ${sampleRate}`);
  }
  if (!Number.isInteger(totalBatchCount) || totalBatchCount < BATCH_SPOT_CHECK_MIN_BATCH_SIZE) {
    return 0;
  }
  const raw = new Decimal(totalBatchCount).times(parsedRate).ceil().toNumber();
  const upperBound = Math.min(BATCH_SPOT_CHECK_MAX_SAMPLE, totalBatchCount);
  return Math.max(BATCH_SPOT_CHECK_MIN_SAMPLE, Math.min(upperBound, raw));
}

function defaultRandomUint32(): number {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    return buf[0] ?? 0;
  }
  return Math.floor(Math.random() * 0x1_0000_0000) >>> 0;
}

function uniformRandomInt(bound: number, nextUint32: () => number): number {
  if (bound <= 1) return 0;
  const maxUnbiased = Math.floor(0x1_0000_0000 / bound) * bound;
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const raw = nextUint32() >>> 0;
    if (raw < maxUnbiased) return raw % bound;
  }
  return (nextUint32() >>> 0) % bound;
}

/**
 * Selects an unbiased random sample of items using partial Fisher-Yates shuffle with rejection sampling.
 * Does not mutate the input array. Accepts an optional randomUint32 source for deterministic tests.
 */
export function selectBatchSpotCheckSample<T>(
  items: readonly T[],
  options: SelectBatchSpotCheckSampleOptions = {},
): T[] {
  const sampleRate = options.sampleRate ?? BATCH_SPOT_CHECK_DEFAULT_RATE;
  const sampleSize = computeBatchSpotCheckSampleSize(items.length, sampleRate);
  if (sampleSize <= 0) return [];

  const nextUint32 = options.randomUint32 ?? defaultRandomUint32;
  const copy = [...items];
  for (let i = 0; i < sampleSize; i += 1) {
    const j = i + uniformRandomInt(copy.length - i, nextUint32);
    if (j !== i && i < copy.length && j < copy.length) {
      const tmp = copy[i] as T;
      copy[i] = copy[j] as T;
      copy[j] = tmp;
    }
  }
  return copy.slice(0, sampleSize);
}

/**
 * Deterministically validates a batch spot-check verification payload against the actual approved batch item IDs.
 * Enforces:
 * 1. sampleRate in [0.20, 1.00]
 * 2. totalBatchCount matches approvedItemIds.length (prevents spoofing and concurrent batch-growth TOCTOU)
 * 3. sampleItemIds non-empty, unique, every ID in approvedItemIds, and count >= required sample size
 * 4. verifiedItemIds unique, every ID in sampleItemIds (hence in approvedItemIds), and 100% complete
 */
export function validateBatchSpotCheck(
  spotCheck: BatchSpotCheckPayload,
  approvedItemIds: readonly string[],
): BatchSpotCheckValidationResult {
  const parsedRate = parseSpotCheckRate(spotCheck.sampleRate);
  if (!parsedRate) {
    return {
      ok: false,
      code: 'invalid_sample_rate',
      messageVi: 'Tỷ lệ chọn mẫu kiểm tra ngẫu nhiên không hợp lệ (cần từ 0.20 đến 1.00)',
    };
  }

  if (
    !Number.isInteger(spotCheck.totalBatchCount) ||
    spotCheck.totalBatchCount < 1 ||
    spotCheck.totalBatchCount > BATCH_SPOT_CHECK_MAX_BATCH_SIZE
  ) {
    return {
      ok: false,
      code: 'invalid_total_count',
      messageVi: 'Tổng số chứng từ trong đợt kiểm tra mẫu không hợp lệ',
    };
  }

  const approvedMap = new Map<string, string>();
  for (const id of approvedItemIds) {
    const normalized = id.toLowerCase();
    if (!approvedMap.has(normalized)) {
      approvedMap.set(normalized, id);
    }
  }

  if (spotCheck.totalBatchCount !== approvedMap.size) {
    return {
      ok: false,
      code: 'total_count_mismatch',
      messageVi: 'Số lượng chứng từ trong đợt đã thay đổi so với lúc chọn mẫu kiểm tra; vui lòng kiểm tra lại mẫu mới',
    };
  }

  if (spotCheck.sampleItemIds.length === 0) {
    return {
      ok: false,
      code: 'empty_sample',
      messageVi: 'Danh sách mẫu kiểm tra ngẫu nhiên không được để trống',
    };
  }

  const sampleSet = new Set<string>();
  for (const id of spotCheck.sampleItemIds) {
    const normalized = id.toLowerCase();
    if (sampleSet.has(normalized)) {
      return {
        ok: false,
        code: 'duplicate_sample_id',
        messageVi: 'Danh sách mẫu kiểm tra có chứng từ bị trùng lặp',
      };
    }
    if (!approvedMap.has(normalized)) {
      return {
        ok: false,
        code: 'sample_not_in_batch',
        messageVi: 'Mẫu kiểm tra chứa chứng từ không thuộc danh sách duyệt hiện tại',
      };
    }
    sampleSet.add(normalized);
  }

  const canonicalRate = formatSpotCheckRate(parsedRate);
  const requiredSampleSize = computeBatchSpotCheckSampleSize(approvedMap.size, canonicalRate);
  if (sampleSet.size < requiredSampleSize) {
    return {
      ok: false,
      code: 'insufficient_sample_size',
      messageVi: 'Số lượng mẫu kiểm tra chưa đạt mức tối thiểu theo tỷ lệ quy định',
    };
  }

  const verifiedSet = new Set<string>();
  const canonicalVerifiedIds: string[] = [];
  for (const id of spotCheck.verifiedItemIds) {
    const normalized = id.toLowerCase();
    if (verifiedSet.has(normalized)) {
      return {
        ok: false,
        code: 'duplicate_verified_id',
        messageVi: 'Danh sách chứng từ đã xác nhận kiểm tra bị trùng lặp',
      };
    }
    if (!sampleSet.has(normalized)) {
      return {
        ok: false,
        code: 'verified_not_in_sample',
        messageVi: 'Chứng từ xác nhận kiểm tra không nằm trong danh sách mẫu đã chọn',
      };
    }
    const canonicalId = approvedMap.get(normalized);
    if (!canonicalId) {
      return {
        ok: false,
        code: 'verified_not_in_sample',
        messageVi: 'Chứng từ xác nhận kiểm tra không nằm trong danh sách duyệt hiện tại',
      };
    }
    verifiedSet.add(normalized);
    canonicalVerifiedIds.push(canonicalId);
  }

  if (verifiedSet.size !== sampleSet.size) {
    return {
      ok: false,
      code: 'incomplete_verification',
      messageVi: 'Cần xác nhận đủ 100% các chứng từ trong mẫu kiểm tra ngẫu nhiên trước khi duyệt hàng loạt',
    };
  }

  return {
    ok: true,
    audit: {
      spotCheckedIds: canonicalVerifiedIds,
      spotCheckSampleSize: canonicalVerifiedIds.length,
      spotCheckTotalCount: approvedMap.size,
      spotCheckSampleRate: canonicalRate,
    },
  };
}
