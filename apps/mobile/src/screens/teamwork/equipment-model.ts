// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain model, exact scaled-BigInt rental math (zero JS floats on money), RBAC and
// lifecycle guards, persistent encrypted offline check-out / return / condition photo queue
// with stable client idempotency keys and idempotent FIFO flush, authenticated condition
// photo upload & preview helpers, optimistic concurrency helpers, staleness fencing,
// single-flight action lock, and strongly-typed LudyClient RPC wrappers for Mobile Project
// Equipment, Machinery & Shared Tool Check-Out / Return Log & Click-Only @Vy Advisor
// (Wave 44A Slice 1, issue #13005).

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isStepUpRequired,
  isUnauthenticated,
  requestHeaders,
  type LudyClient,
} from '@ludy/client';
import type { CryptoPort } from '../../auth/pkce.ts';
import type { SessionState } from '../../auth/session.ts';
import type { KeyValue } from '../../auth/vault.ts';
import { normalizeServerUrl } from '../../config.ts';
import type { MessageKey } from '../../i18n.ts';
import {
  isSafeLocalReceiptUri,
  type CapturedReceiptAsset,
  type ReceiptBlobPort,
} from '../../platform/media.ts';
import {
  createIdempotencyKey,
  formatMoney,
  isValidOrgSlug,
  type Locale,
  type RandomBytesPort,
} from '../approvals/format.ts';
import { isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  MAX_FILENAME_LENGTH,
  normalizeReceiptMimeType,
  sanitizeReceiptFilename,
  sniffReceiptBytes,
} from '../capture/validation.ts';
import { isValidUuid } from '../conversations/model.ts';
import {
  createScopedFieldOpsIdempotencyStore,
  parseDecimalToScaledBigInt,
  type ScopedFieldOpsIdempotencyStore,
} from './field-ops-model.ts';
import type { TeamworkErrorKind } from './model.ts';
import { computeBytesSha256Hex } from './photo-queue.ts';
import type { CachedProjectStatus } from './projects-cache.ts';
import { encodeBytesToBase64Chunked } from './proofs-model.ts';
import { sanitizeHeaderFilename } from './task-photo-uploader.ts';

// ---------------------------------------------------------------------------
// Contract-Aligned Types & Constants (derived directly from LudyClient)
// ---------------------------------------------------------------------------

export type EquipmentAssetListApiResult = Awaited<
  ReturnType<LudyClient['projects']['equipmentAssets']['list']>
>;
export type EquipmentAssetDetailApiResult = Awaited<
  ReturnType<LudyClient['projects']['equipmentAssets']['get']>
>;
export type EquipmentAssetMutateApiResult = Awaited<
  ReturnType<LudyClient['projects']['equipmentAssets']['create']>
>;
export type EquipmentAssetDeleteApiResult = Awaited<
  ReturnType<LudyClient['projects']['equipmentAssets']['delete']>
>;

export type EquipmentCheckoutListApiResult = Awaited<
  ReturnType<LudyClient['projects']['equipmentCheckouts']['list']>
>;
export type EquipmentCheckoutDetailApiResult = Awaited<
  ReturnType<LudyClient['projects']['equipmentCheckouts']['get']>
>;
export type EquipmentCheckoutSummaryApiResult = Awaited<
  ReturnType<LudyClient['projects']['equipmentCheckouts']['summary']>
>;
export type EquipmentCheckoutMutateApiResult = Awaited<
  ReturnType<LudyClient['projects']['equipmentCheckouts']['create']>
>;
export type EquipmentPhotoDeleteApiResult = Awaited<
  ReturnType<LudyClient['projects']['equipmentCheckouts']['deletePhoto']>
>;

export type EquipmentAdvisorApiResult = Awaited<
  ReturnType<LudyClient['projects']['equipmentAdvisor']['analyze']>
>;
export type EquipmentApplyProposalApiResult = Awaited<
  ReturnType<LudyClient['projects']['equipmentAdvisor']['applyProposal']>
>;

export type EquipmentAssetView = EquipmentAssetListApiResult['items'][number];
export type EquipmentAssetCategory = EquipmentAssetView['category'];
export type EquipmentAssetOwnershipKind = EquipmentAssetView['ownershipKind'];
export type EquipmentAssetStatus = EquipmentAssetView['status'];
export type EquipmentAssetUpdatableStatus = 'available' | 'maintenance' | 'retired';
export type EquipmentAssetStatusFilter = 'all' | EquipmentAssetStatus;
export type EquipmentAssetCategoryFilter = 'all' | EquipmentAssetCategory;
export type EquipmentAssetOwnershipFilter = 'all' | EquipmentAssetOwnershipKind;

export type EquipmentCheckoutView = EquipmentCheckoutListApiResult['items'][number];
export type EquipmentCheckoutSummary = EquipmentCheckoutListApiResult['summary'];
export type EquipmentCheckoutStatus = EquipmentCheckoutView['status'];
export type EquipmentCheckoutStatusFilter = 'all' | EquipmentCheckoutStatus;
export type EquipmentCheckoutReturnOutcome = 'returned' | 'lost_damaged';
export type EquipmentCondition = EquipmentCheckoutView['checkoutCondition'];

export type EquipmentPhotoItem = EquipmentCheckoutDetailApiResult['photos'][number];
export type EquipmentPhotoKind = EquipmentPhotoItem['kind'];
export type EquipmentPhotoAllowedMime = EquipmentPhotoItem['mimeType'];

export type EquipmentAdvisorVerdict = EquipmentAdvisorApiResult['verdict'];
export type EquipmentAdvisorAiState = EquipmentAdvisorApiResult['aiState'];
export type EquipmentAdvisorFinding = EquipmentAdvisorApiResult['findings'][number];
export type EquipmentAdvisorProposal = EquipmentAdvisorApiResult['proposals'][number];
export type EquipmentAdvisorSeverity = EquipmentAdvisorFinding['severity'];
export type EquipmentAdvisorPriority = EquipmentAdvisorProposal['priority'];
export type EquipmentAdvisorProposalKind = EquipmentAdvisorProposal['kind'];
export type EquipmentAdvisorIssueCategory = EquipmentAdvisorFinding['category'];

export interface EquipmentMemberPickerOption {
  userId: string;
  displayName: string;
}

export interface EquipmentClient {
  projects: {
    equipmentAssets: Pick<
      LudyClient['projects']['equipmentAssets'],
      'list' | 'get' | 'create' | 'update' | 'delete'
    >;
    equipmentCheckouts: Pick<
      LudyClient['projects']['equipmentCheckouts'],
      'list' | 'get' | 'summary' | 'create' | 'update' | 'returnCheckout' | 'cancel' | 'deletePhoto'
    >;
    equipmentAdvisor: Pick<
      LudyClient['projects']['equipmentAdvisor'],
      'analyze' | 'applyProposal'
    >;
    board?: Pick<LudyClient['projects'], 'board'>['board'] | undefined;
    get?: Pick<LudyClient['projects'], 'get'>['get'] | undefined;
  };
}

export const EQUIPMENT_ASSET_CATEGORIES: readonly EquipmentAssetCategory[] = [
  'machinery',
  'power_tool',
  'measuring',
  'vehicle',
  'scaffolding',
  'av_event',
  'other',
];
export const EQUIPMENT_ASSET_CATEGORY_FILTERS: readonly EquipmentAssetCategoryFilter[] = [
  'all',
  ...EQUIPMENT_ASSET_CATEGORIES,
];

export const EQUIPMENT_ASSET_OWNERSHIP_KINDS: readonly EquipmentAssetOwnershipKind[] = [
  'owned',
  'rented',
];
export const EQUIPMENT_ASSET_OWNERSHIP_FILTERS: readonly EquipmentAssetOwnershipFilter[] = [
  'all',
  ...EQUIPMENT_ASSET_OWNERSHIP_KINDS,
];

export const EQUIPMENT_ASSET_STATUSES: readonly EquipmentAssetStatus[] = [
  'available',
  'checked_out',
  'maintenance',
  'retired',
];
export const EQUIPMENT_ASSET_STATUS_FILTERS: readonly EquipmentAssetStatusFilter[] = [
  'all',
  ...EQUIPMENT_ASSET_STATUSES,
];

export const EQUIPMENT_ASSET_UPDATABLE_STATUSES: readonly EquipmentAssetUpdatableStatus[] = [
  'available',
  'maintenance',
  'retired',
];

export const EQUIPMENT_CHECKOUT_STATUSES: readonly EquipmentCheckoutStatus[] = [
  'checked_out',
  'returned',
  'lost_damaged',
  'cancelled',
];
export const EQUIPMENT_CHECKOUT_STATUS_FILTERS: readonly EquipmentCheckoutStatusFilter[] = [
  'all',
  ...EQUIPMENT_CHECKOUT_STATUSES,
];

export const EQUIPMENT_RETURN_OUTCOMES: readonly EquipmentCheckoutReturnOutcome[] = [
  'returned',
  'lost_damaged',
];

export const EQUIPMENT_CONDITIONS: readonly EquipmentCondition[] = ['good', 'fair', 'damaged'];
export const EQUIPMENT_PHOTO_KINDS: readonly EquipmentPhotoKind[] = [
  'checkout',
  'return',
  'damage',
];
export const EQUIPMENT_PHOTO_ALLOWED_MIMES: readonly EquipmentPhotoAllowedMime[] = [
  'image/jpeg',
  'image/png',
  'image/webp',
];
export const EQUIPMENT_CURRENCIES: readonly string[] = ['VND', 'USD', 'EUR'];

export const EQUIPMENT_ASSET_CODE_MAX = 64;
export const EQUIPMENT_ASSET_NAME_MAX = 200;
export const EQUIPMENT_ASSET_SERIAL_MAX = 120;
export const EQUIPMENT_ASSET_VENDOR_NAME_MAX = 200;
export const EQUIPMENT_ASSET_NOTES_MAX = 4000;
export const EQUIPMENT_ASSET_LIST_STEP = 25;
export const EQUIPMENT_ASSET_LIST_LIMIT_MAX = 100;

export const EQUIPMENT_CHECKOUT_NUMBER_MAX = 64;
export const EQUIPMENT_CHECKOUT_CUSTODIAN_NAME_MAX = 200;
export const EQUIPMENT_CHECKOUT_NOTE_MAX = 4000;
export const EQUIPMENT_CHECKOUT_RETURN_NOTE_MAX = 4000;
export const EQUIPMENT_CHECKOUT_LIST_STEP = 25;
export const EQUIPMENT_CHECKOUT_LIST_LIMIT_MAX = 100;
export const EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX = 36500;
export const EQUIPMENT_SEARCH_MAX = 120;

export const EQUIPMENT_PHOTO_CAPTION_MAX = 500;
export const EQUIPMENT_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
export const EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT = 30;

export const MAX_OFFLINE_EQUIPMENT_CHECKOUTS = 20;
export const MAX_OFFLINE_EQUIPMENT_RETURNS = 20;
export const MAX_OFFLINE_EQUIPMENT_PHOTOS = 30;
export const MAX_OFFLINE_EQUIPMENT_PHOTOS_PER_DRAFT = 6;
export const MAX_EQUIPMENT_QUEUE_CHUNK_BYTES = 1600;
export const MAX_EQUIPMENT_SYNC_ATTEMPTS = 5;
export const BASE_EQUIPMENT_SYNC_BACKOFF_MS = 5_000;
export const MAX_EQUIPMENT_SYNC_BACKOFF_MS = 300_000;
export const MAX_EQUIPMENT_PHOTO_PREVIEW_CACHE = 12;

/**
 * Server purges idempotency keys 7 days after creation. Refuse replaying an `outcomeUnknown`
 * draft once 6 days have elapsed since `firstSentAt` (24-hour safety margin).
 */
export const MAX_EQUIPMENT_IDEMPOTENCY_REPLAY_AGE_MS = 6 * 24 * 60 * 60 * 1000;

const AMOUNT_MAX_SCALED_2 = 9_999_999_999_999_999n; // 99999999999999.99 * 100
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const ALLOWED_MIME_SET: ReadonlySet<string> = new Set(EQUIPMENT_PHOTO_ALLOWED_MIMES);
const ALLOWED_PHOTO_KIND_SET: ReadonlySet<string> = new Set(EQUIPMENT_PHOTO_KINDS);
const ALLOWED_CONDITION_SET: ReadonlySet<string> = new Set(EQUIPMENT_CONDITIONS);
const ALLOWED_OUTCOME_SET: ReadonlySet<string> = new Set(EQUIPMENT_RETURN_OUTCOMES);
const ALLOWED_UPDATABLE_ASSET_STATUS_SET: ReadonlySet<string> = new Set(
  EQUIPMENT_ASSET_UPDATABLE_STATUSES,
);
const BLOCKED_EXT_SET: ReadonlySet<string> = new Set([
  '.svg',
  '.svgz',
  '.html',
  '.htm',
  '.xhtml',
  '.xml',
  '.js',
  '.mjs',
  '.cjs',
  '.css',
  '.pdf',
]);
const BLOCKED_MIME_SET: ReadonlySet<string> = new Set([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'application/xml',
  'text/xml',
  'text/javascript',
  'application/javascript',
  'application/pdf',
]);

const CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const YMD_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const NON_NEGATIVE_MONEY_INPUT_RE = /^\d{1,14}(?:\.\d{1,2})?$/;

export type EquipmentErrorKind =
  | TeamworkErrorKind
  | 'stale'
  | 'locked'
  | 'duplicate-code'
  | 'asset-checked-out'
  | 'asset-unavailable'
  | 'asset-has-checkouts'
  | 'photo-limit'
  | 'expense-currency-mismatch'
  | 'expense-zero-total'
  | 'return-before-checkout'
  | 'validation';

export type EquipmentActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      kind: EquipmentErrorKind;
      code: string | null;
      message: string | null;
    };

export const sharedEquipmentIdempotencyStore: ScopedFieldOpsIdempotencyStore =
  createScopedFieldOpsIdempotencyStore();

export function shouldRetainEquipmentIdempotencyKeyAfterError(
  kind: EquipmentErrorKind,
  code?: string | null,
): boolean {
  if (code === 'IDEMPOTENCY_MISMATCH') return false;
  if (code === 'RETRY') return true;
  return kind === 'offline' || kind === 'generic' || kind === 'mfa';
}

// ---------------------------------------------------------------------------
// Exact Scaled-BigInt Decimal Rental Math (ZERO JS floats on money)
// ---------------------------------------------------------------------------

export function equipmentCurrencyScale(currency: string): number {
  return currency.trim().toUpperCase() === 'VND' ? 0 : 2;
}

function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) return 0n;
  const negative = numerator < 0n;
  const absNum = negative ? -numerator : numerator;
  const rounded = (absNum + denominator / 2n) / denominator;
  return negative ? -rounded : rounded;
}

function formatScaled2To2dp(scaled2: bigint): string {
  if (scaled2 <= 0n) return '0.00';
  const intPart = scaled2 / 100n;
  const fracPart = scaled2 % 100n;
  return `${intPart.toString()}.${fracPart.toString().padStart(2, '0')}`;
}

function formatScaled2ForCurrency(scaled2: bigint, currency: string): string {
  const scale = equipmentCurrencyScale(currency);
  if (scale === 0) {
    const whole = divRoundHalfUp(scaled2, 100n);
    return whole <= 0n ? '0' : whole.toString();
  }
  return formatScaled2To2dp(scaled2);
}

function roundScaled2ForCurrency(scaled2: bigint, currency: string): bigint {
  if (equipmentCurrencyScale(currency) === 0) {
    return divRoundHalfUp(scaled2, 100n) * 100n;
  }
  return scaled2;
}

/**
 * Normalizes a decimal money string into exact scaled-BigInt currency precision
 * (0dp for VND, 2dp for USD/EUR). Returns `null` when redacted (`null`/`undefined`) or invalid.
 */
export function normalizeEquipmentMoney(
  value: string | null | undefined,
  currency: string,
): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const scaled4 = parseDecimalToScaledBigInt(trimmed, 4);
  if (scaled4 === null || scaled4 < 0n) return null;
  const scaled2 = divRoundHalfUp(scaled4, 100n);
  const rounded2 = roundScaled2ForCurrency(scaled2, currency);
  if (rounded2 < 0n || rounded2 > AMOUNT_MAX_SCALED_2) return null;
  return formatScaled2ForCurrency(rounded2, currency);
}

/**
 * Formats a nullable rental amount cleanly for display: returns `null` when redacted (`null`)
 * so UI never renders `$null`, `NaN`, or `undefined`.
 */
export function formatEquipmentMoneyDisplay(
  value: string | null | undefined,
  currency: string,
  locale: Locale,
): string | null {
  const normalized = normalizeEquipmentMoney(value, currency);
  if (normalized === null) return null;
  return formatMoney(normalized, currency, locale);
}

export function isPositiveEquipmentAmount(value: string | null | undefined): boolean {
  if (value === null || value === undefined) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  const scaled4 = parseDecimalToScaledBigInt(trimmed, 4);
  return scaled4 !== null && scaled4 > 0n;
}

export function isValidEquipmentDailyRate(raw: string, currency: string): boolean {
  const trimmed = raw.trim();
  if (!NON_NEGATIVE_MONEY_INPUT_RE.test(trimmed)) return false;
  const scaled2 = parseDecimalToScaledBigInt(trimmed, 2);
  if (scaled2 === null || scaled2 < 0n) return false;
  const rounded2 = roundScaled2ForCurrency(scaled2, currency);
  return rounded2 >= 0n && rounded2 <= AMOUNT_MAX_SCALED_2;
}

export function computeElapsedRentalDaysClient(
  checkedOutAt: string,
  returnedAt: Date = new Date(),
): number {
  const startMs = Date.parse(checkedOutAt);
  if (Number.isNaN(startMs)) return 0;
  const diffMs = returnedAt.getTime() - startMs;
  if (diffMs <= 0) return 0;
  return Math.min(EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX, Math.ceil(diffMs / MS_PER_DAY));
}

export interface EquipmentRentalPreview {
  rentalTotal2dp: string;
  displayValue: string;
  isPositive: boolean;
}

/**
 * Computes exact rental total (`dailyRentalRate * rentalDays`) using scaled BigInt arithmetic
 * with ROUND_HALF_UP to 0dp for VND and 2dp for USD/EUR (zero JS floats).
 */
export function computeRentalTotalPreview(params: {
  dailyRentalRate: string | null | undefined;
  rentalDays: number;
  currency: string;
}): EquipmentRentalPreview | null {
  if (params.dailyRentalRate === null || params.dailyRentalRate === undefined) return null;
  if (!Number.isInteger(params.rentalDays) || params.rentalDays < 0) return null;
  if (params.rentalDays > EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX) return null;
  const trimmed = params.dailyRentalRate.trim();
  if (!trimmed) return null;

  const rateScaled4 = parseDecimalToScaledBigInt(trimmed, 4);
  if (rateScaled4 === null || rateScaled4 < 0n) return null;
  const rateScaled2 = roundScaled2ForCurrency(divRoundHalfUp(rateScaled4, 100n), params.currency);
  const totalScaled2 = roundScaled2ForCurrency(
    rateScaled2 * BigInt(params.rentalDays),
    params.currency,
  );
  if (totalScaled2 < 0n || totalScaled2 > AMOUNT_MAX_SCALED_2) return null;

  return {
    rentalTotal2dp: formatScaled2To2dp(totalScaled2),
    displayValue: formatScaled2ForCurrency(totalScaled2, params.currency),
    isPositive: totalScaled2 > 0n,
  };
}

// ---------------------------------------------------------------------------
// Input & Condition Photo Asset Validation
// ---------------------------------------------------------------------------

export function isValidEquipmentCode(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.length > 0 && CODE_PATTERN.test(trimmed);
}

export function isValidEquipmentCurrency(raw: string): boolean {
  return CURRENCY_PATTERN.test(raw.trim().toUpperCase());
}

export function isValidEquipmentLocalDate(raw: string): boolean {
  const trimmed = raw.trim();
  if (!YMD_DATE_RE.test(trimmed)) return false;
  const parts = trimmed.split('-');
  const year = parseInt(parts[0] ?? '', 10);
  const month = parseInt(parts[1] ?? '', 10);
  const day = parseInt(parts[2] ?? '', 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

export type EquipmentCheckoutFormValidationError =
  | 'assetRequired'
  | 'codeInvalid'
  | 'dateInvalid'
  | 'rateInvalid';

export function validateEquipmentCheckoutFormInput(input: {
  requireAssetId: boolean;
  assetId?: string;
  checkoutNumber?: string;
  expectedReturnDate?: string;
  dailyRentalRate?: string;
  currency: string;
}): { ok: true } | { ok: false; reason: EquipmentCheckoutFormValidationError } {
  if (input.requireAssetId && !isValidUuid(input.assetId ?? '')) {
    return { ok: false, reason: 'assetRequired' };
  }
  const trimmedNum = (input.checkoutNumber ?? '').trim();
  if (trimmedNum.length > 0 && !isValidEquipmentCode(trimmedNum)) {
    return { ok: false, reason: 'codeInvalid' };
  }
  const trimmedDate = (input.expectedReturnDate ?? '').trim();
  if (trimmedDate.length > 0 && !isValidEquipmentLocalDate(trimmedDate)) {
    return { ok: false, reason: 'dateInvalid' };
  }
  const trimmedRate = (input.dailyRentalRate ?? '').trim();
  if (trimmedRate.length > 0 && !isValidEquipmentDailyRate(trimmedRate, input.currency)) {
    return { ok: false, reason: 'rateInvalid' };
  }
  return { ok: true };
}

export type EquipmentAssetFormValidationError =
  | 'nameRequired'
  | 'codeInvalid'
  | 'rateInvalid';

export function validateEquipmentAssetFormInput(input: {
  code?: string;
  name: string;
  dailyRentalRate?: string;
  currency: string;
}): { ok: true } | { ok: false; reason: EquipmentAssetFormValidationError } {
  if (input.name.trim().length === 0) {
    return { ok: false, reason: 'nameRequired' };
  }
  const trimmedCode = (input.code ?? '').trim();
  if (trimmedCode.length > 0 && !isValidEquipmentCode(trimmedCode)) {
    return { ok: false, reason: 'codeInvalid' };
  }
  const trimmedRate = (input.dailyRentalRate ?? '').trim() || '0';
  if (!isValidEquipmentDailyRate(trimmedRate, input.currency)) {
    return { ok: false, reason: 'rateInvalid' };
  }
  return { ok: true };
}

export function parseEquipmentRentalDaysInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX) {
    return null;
  }
  return parsed;
}

export type EquipmentPhotoValidationReason =
  | 'empty'
  | 'too_large'
  | 'unsupported_type'
  | 'invalid_source';

export interface ValidatedEquipmentPhotoAsset {
  uri: string | null;
  bytes: Uint8Array | null;
  filename: string;
  mimeType: EquipmentPhotoAllowedMime;
  sizeBytes: number;
}

export type EquipmentPhotoValidationResult =
  | { ok: true; value: ValidatedEquipmentPhotoAsset }
  | { ok: false; reason: EquipmentPhotoValidationReason };

function extractLowerDotExtension(name: string | null | undefined): string {
  if (!name) return '';
  const trimmed = name.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0 || dot === trimmed.length - 1) return '';
  return trimmed.slice(dot).toLowerCase();
}

export function isAllowedEquipmentPhotoMime(
  mime: string | null | undefined,
): mime is EquipmentPhotoAllowedMime {
  if (typeof mime !== 'string') return false;
  const rawLower = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  if (BLOCKED_MIME_SET.has(rawLower)) return false;
  const normalized = normalizeReceiptMimeType(mime);
  return normalized !== null && ALLOWED_MIME_SET.has(normalized);
}

/**
 * Validates a captured/picked condition photo before queuing or uploading:
 * strictly enforces JPEG/PNG/WebP ONLY (explicitly rejects SVG, HTML, XML, JS, PDF),
 * <= 10 MiB, non-empty size, safe local device URI, and magic-byte match when bytes exist.
 */
export function validateEquipmentPhotoAsset(
  asset: CapturedReceiptAsset,
): EquipmentPhotoValidationResult {
  const bytes = asset.bytes ?? null;
  const uri = asset.uri ? asset.uri.trim() : null;

  if (!bytes && !isSafeLocalReceiptUri(uri)) {
    return { ok: false, reason: 'invalid_source' };
  }
  if (uri !== null && !isSafeLocalReceiptUri(uri)) {
    return { ok: false, reason: 'invalid_source' };
  }

  const effectiveSize = bytes ? bytes.byteLength : asset.sizeBytes;
  if (!Number.isFinite(effectiveSize) || effectiveSize <= 0) {
    return { ok: false, reason: 'empty' };
  }
  if (effectiveSize > EQUIPMENT_PHOTO_MAX_BYTES) {
    return { ok: false, reason: 'too_large' };
  }

  const ext = extractLowerDotExtension(asset.filename);
  const rawMime = asset.mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (BLOCKED_EXT_SET.has(ext) || BLOCKED_MIME_SET.has(rawMime)) {
    return { ok: false, reason: 'unsupported_type' };
  }

  const declared = normalizeReceiptMimeType(asset.mimeType);
  if (!declared || !ALLOWED_MIME_SET.has(declared)) {
    return { ok: false, reason: 'unsupported_type' };
  }

  let resolvedMime = declared as EquipmentPhotoAllowedMime;
  if (bytes) {
    const sniffed = sniffReceiptBytes(bytes);
    if (!sniffed || !ALLOWED_MIME_SET.has(sniffed) || sniffed !== declared) {
      return { ok: false, reason: 'unsupported_type' };
    }
    resolvedMime = sniffed as EquipmentPhotoAllowedMime;
  }

  return {
    ok: true,
    value: {
      uri,
      bytes,
      filename: sanitizeReceiptFilename(asset.filename, resolvedMime),
      mimeType: resolvedMime,
      sizeBytes: Math.trunc(effectiveSize),
    },
  };
}

// ---------------------------------------------------------------------------
// RBAC & Lifecycle Guards (1:1 parity with modules/projects/src/equipment.ts)
// ---------------------------------------------------------------------------

export interface EquipmentProjectGateOpts {
  canManage: boolean;
  projectStatus: CachedProjectStatus | string;
  isTemplate?: boolean | undefined;
}

/**
 * Resolves effective manager permission across active and archived projects.
 * On archived projects, backend checkout queries return `canManage: false` because new
 * check-outs/edits are locked, while managers still retain Return/Cancel release actions
 * and rental spend visibility (parity with web `project-equipment-panel.tsx`).
 */
export function resolveEffectiveEquipmentCanManage(opts: {
  isArchived: boolean;
  propCanManage: boolean;
  serverCanManage: boolean | null;
}): boolean {
  return opts.isArchived
    ? opts.propCanManage || opts.serverCanManage === true
    : (opts.serverCanManage ?? opts.propCanManage);
}

export function canCreateEquipmentCheckout(opts: EquipmentProjectGateOpts): boolean {
  return (
    opts.canManage === true &&
    opts.projectStatus !== 'archived' &&
    opts.isTemplate !== true
  );
}

export function canEditEquipmentCheckout(
  checkout: Pick<EquipmentCheckoutView, 'status'>,
  opts: EquipmentProjectGateOpts,
): boolean {
  return checkout.status === 'checked_out' && canCreateEquipmentCheckout(opts);
}

/**
 * Returning an already checked-out shared asset stays permitted on archived projects
 * (with recordExpense disabled) so shared tools are never stranded.
 */
export function canReturnEquipmentCheckout(
  checkout: Pick<EquipmentCheckoutView, 'status'>,
  opts: EquipmentProjectGateOpts,
): boolean {
  return (
    checkout.status === 'checked_out' &&
    opts.canManage === true &&
    opts.isTemplate !== true
  );
}

export function canCancelEquipmentCheckout(
  checkout: Pick<EquipmentCheckoutView, 'status' | 'expenseId'>,
  opts: EquipmentProjectGateOpts,
): boolean {
  return (
    checkout.status === 'checked_out' &&
    checkout.expenseId === null &&
    opts.canManage === true &&
    opts.isTemplate !== true
  );
}

export type EquipmentRecordExpenseDisabledReason =
  | 'archived'
  | 'template'
  | 'currency_mismatch'
  | 'zero_total';

export interface EquipmentRecordExpenseGate {
  allowed: boolean;
  reason: EquipmentRecordExpenseDisabledReason | null;
}

export function evaluateRecordExpenseGate(opts: {
  rentalTotalPositive: boolean;
  checkoutCurrency: string;
  projectCurrency: string;
  projectStatus: CachedProjectStatus | string;
  isTemplate?: boolean | undefined;
}): EquipmentRecordExpenseGate {
  if (opts.isTemplate === true) return { allowed: false, reason: 'template' };
  if (opts.projectStatus === 'archived') return { allowed: false, reason: 'archived' };
  if (opts.checkoutCurrency.trim().toUpperCase() !== opts.projectCurrency.trim().toUpperCase()) {
    return { allowed: false, reason: 'currency_mismatch' };
  }
  if (!opts.rentalTotalPositive) return { allowed: false, reason: 'zero_total' };
  return { allowed: true, reason: null };
}

export function defaultPostReturnAssetStatus(
  outcome: EquipmentCheckoutReturnOutcome,
  returnCondition: EquipmentCondition,
): EquipmentAssetUpdatableStatus {
  return outcome === 'lost_damaged' || returnCondition === 'damaged'
    ? 'maintenance'
    : 'available';
}

export function isPostReturnAssetStatusAllowed(
  nextStatus: EquipmentAssetUpdatableStatus,
  opts: {
    outcome: EquipmentCheckoutReturnOutcome;
    returnCondition: EquipmentCondition;
    canManageCatalog: boolean;
  },
): boolean {
  if (nextStatus === 'retired') return opts.canManageCatalog;
  const isDamagedOrLost = opts.outcome === 'lost_damaged' || opts.returnCondition === 'damaged';
  if (nextStatus === 'available' && isDamagedOrLost) return opts.canManageCatalog;
  return true;
}

export function canUploadEquipmentPhoto(
  checkout: Pick<EquipmentCheckoutView, 'status'>,
  photoCount: number,
  opts: EquipmentProjectGateOpts,
): boolean {
  return (
    canCreateEquipmentCheckout(opts) &&
    checkout.status !== 'cancelled' &&
    photoCount < EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT
  );
}

export function canDeleteEquipmentPhoto(
  checkout: Pick<EquipmentCheckoutView, 'status'>,
  opts: EquipmentProjectGateOpts & { canManageCatalog: boolean },
): boolean {
  if (!canCreateEquipmentCheckout(opts)) return false;
  if (checkout.status === 'cancelled') return false;
  if (checkout.status !== 'checked_out' && !opts.canManageCatalog) return false;
  return true;
}

export function canEditEquipmentAssetStatus(asset: Pick<EquipmentAssetView, 'status'>): boolean {
  return asset.status !== 'checked_out';
}

export function canDeleteEquipmentAsset(
  asset: Pick<EquipmentAssetView, 'status'>,
  opts: { canManageCatalog: boolean; hasCheckoutHistory?: boolean | undefined },
): boolean {
  return (
    opts.canManageCatalog === true &&
    asset.status !== 'checked_out' &&
    opts.hasCheckoutHistory !== true
  );
}

/**
 * Matches Wave 43B S3 backend RBAC (`access: WRITERS`): viewers cannot call advisor;
 * members with write permission can run advisor (receiving redacted rental burn);
 * only project managers can apply proposals on active non-template projects.
 */
export function canUseEquipmentAdvisor(canWrite: boolean, canManage: boolean): boolean {
  return canManage === true || canWrite === true;
}

export function canApplyEquipmentProposal(opts: EquipmentProjectGateOpts): boolean {
  return canCreateEquipmentCheckout(opts);
}

export function canLoadMoreEquipmentCheckouts(params: {
  itemCount: number;
  currentLimit: number;
  loadingMore: boolean;
  loadingList: boolean;
  refreshing: boolean;
  isOfflineOrReadOnly: boolean;
}): boolean {
  return (
    params.itemCount >= params.currentLimit &&
    params.currentLimit < EQUIPMENT_CHECKOUT_LIST_LIMIT_MAX &&
    !params.loadingMore &&
    !params.loadingList &&
    !params.refreshing &&
    !params.isOfflineOrReadOnly
  );
}

export function canLoadMoreEquipmentAssets(params: {
  itemCount: number;
  currentLimit: number;
  loadingMore: boolean;
  loadingList: boolean;
  refreshing: boolean;
  isOfflineOrReadOnly: boolean;
}): boolean {
  return (
    params.itemCount >= params.currentLimit &&
    params.currentLimit < EQUIPMENT_ASSET_LIST_LIMIT_MAX &&
    !params.loadingMore &&
    !params.loadingList &&
    !params.refreshing &&
    !params.isOfflineOrReadOnly
  );
}

// ---------------------------------------------------------------------------
// Synchronous Local Cache Transitions
// ---------------------------------------------------------------------------

export function applyMutatedCheckoutToList(
  items: readonly EquipmentCheckoutView[],
  updated: EquipmentCheckoutView,
  filters?: {
    statusFilter?: EquipmentCheckoutStatusFilter;
    overdueOnly?: boolean;
  },
): EquipmentCheckoutView[] {
  const matchesStatus =
    !filters?.statusFilter ||
    filters.statusFilter === 'all' ||
    updated.status === filters.statusFilter;
  const matchesOverdue = !filters?.overdueOnly || updated.overdue;

  const idx = items.findIndex((c) => c.id === updated.id);
  if (!matchesStatus || !matchesOverdue) {
    return idx === -1 ? [...items] : items.filter((c) => c.id !== updated.id);
  }
  if (idx === -1) return [updated, ...items];
  const next = [...items];
  next[idx] = updated;
  return next;
}

export function applyMutatedAssetToList(
  items: readonly EquipmentAssetView[],
  updated: EquipmentAssetView,
  filters?: {
    statusFilter?: EquipmentAssetStatusFilter;
    categoryFilter?: EquipmentAssetCategoryFilter;
    ownershipFilter?: EquipmentAssetOwnershipFilter;
  },
): EquipmentAssetView[] {
  const matchesStatus =
    !filters?.statusFilter ||
    filters.statusFilter === 'all' ||
    updated.status === filters.statusFilter;
  const matchesCategory =
    !filters?.categoryFilter ||
    filters.categoryFilter === 'all' ||
    updated.category === filters.categoryFilter;
  const matchesOwnership =
    !filters?.ownershipFilter ||
    filters.ownershipFilter === 'all' ||
    updated.ownershipKind === filters.ownershipFilter;

  const idx = items.findIndex((a) => a.id === updated.id);
  if (!matchesStatus || !matchesCategory || !matchesOwnership) {
    return idx === -1 ? [...items] : items.filter((a) => a.id !== updated.id);
  }
  if (idx === -1) return [updated, ...items];
  const next = [...items];
  next[idx] = updated;
  return next;
}

export function removeDeletedAssetFromList(
  items: readonly EquipmentAssetView[],
  assetId: string,
): EquipmentAssetView[] {
  return items.filter((a) => a.id !== assetId);
}

// ---------------------------------------------------------------------------
// Error Extraction & Classification
// ---------------------------------------------------------------------------

export function extractEquipmentErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const info = readErrorCodeAndStatus(err);
  if (info.code) return info.code;
  const e = err as { code?: unknown; data?: { code?: unknown } };
  if (typeof e.data?.code === 'string' && e.data.code) return e.data.code;
  if (typeof e.code === 'string' && e.code) return e.code;
  return null;
}

export function classifyEquipmentError(
  err: unknown,
  onKernelError?: (error: unknown) => void,
): { kind: EquipmentErrorKind; code: string | null; message: string | null } {
  const code = extractEquipmentErrorCode(err);
  const info = readErrorCodeAndStatus(err);
  const message = err instanceof Error ? err.message : null;

  if (isUnauthenticated(err)) {
    onKernelError?.(err);
    return { kind: 'auth', code, message };
  }
  if (isOrgAccessRevoked(err)) {
    onKernelError?.(err);
    return { kind: 'forbidden', code, message };
  }
  if (isMfaRequired(err) || isStepUpRequired(err)) {
    return { kind: 'mfa', code, message };
  }
  if (code === 'PROJECT_EQUIPMENT_CHECKOUT_STALE' || code === 'PROJECT_EQUIPMENT_ASSET_STALE') {
    return { kind: 'stale', code, message };
  }
  if (code === 'PROJECT_EQUIPMENT_CHECKOUT_LOCKED') {
    return { kind: 'locked', code, message };
  }
  if (
    code === 'PROJECT_EQUIPMENT_ASSET_CODE_EXISTS' ||
    code === 'PROJECT_EQUIPMENT_CHECKOUT_NUMBER_EXISTS'
  ) {
    return { kind: 'duplicate-code', code, message };
  }
  if (code === 'PROJECT_EQUIPMENT_ASSET_CHECKED_OUT') {
    return { kind: 'asset-checked-out', code, message };
  }
  if (code === 'PROJECT_EQUIPMENT_ASSET_NOT_AVAILABLE') {
    return { kind: 'asset-unavailable', code, message };
  }
  if (code === 'PROJECT_EQUIPMENT_ASSET_HAS_CHECKOUTS') {
    return { kind: 'asset-has-checkouts', code, message };
  }
  if (code === 'PROJECT_EQUIPMENT_PHOTO_LIMIT') {
    return { kind: 'photo-limit', code, message };
  }
  if (code === 'PROJECT_EQUIPMENT_EXPENSE_CURRENCY_MISMATCH') {
    return { kind: 'expense-currency-mismatch', code, message };
  }
  if (code === 'PROJECT_EQUIPMENT_EXPENSE_ZERO_TOTAL') {
    return { kind: 'expense-zero-total', code, message };
  }
  if (code === 'PROJECT_EQUIPMENT_CHECKOUT_RETURN_BEFORE_CHECKOUT') {
    return { kind: 'return-before-checkout', code, message };
  }
  if (code === 'MODULE_OFF' || code === 'MODULE_DISABLED' || code === 'MODULE_NOT_ENABLED') {
    return { kind: 'module-disabled', code, message };
  }
  if (info.status === 403 || code === 'FORBIDDEN' || code === 'PROJECT_MANAGER_REQUIRED') {
    return { kind: 'forbidden', code, message };
  }
  if (
    info.status === 404 ||
    code === 'NOT_FOUND' ||
    code === 'PROJECT_NOT_FOUND' ||
    code === 'PROJECT_EQUIPMENT_ASSET_NOT_FOUND' ||
    code === 'PROJECT_EQUIPMENT_CHECKOUT_NOT_FOUND' ||
    code === 'PROJECT_EQUIPMENT_PHOTO_NOT_FOUND'
  ) {
    return { kind: 'not-found', code, message };
  }
  if (code === 'RETRY') {
    return { kind: 'generic', code, message };
  }
  if (info.status === 409 || code === 'IDEMPOTENCY_MISMATCH') {
    return { kind: 'conflict', code, message };
  }
  if (info.status === 400 || info.status === 422) {
    return { kind: 'validation', code, message };
  }
  if (info.status === null && isLikelyNetworkError(err)) {
    return { kind: 'offline', code: code ?? 'NETWORK', message };
  }
  return { kind: 'generic', code, message };
}

// ---------------------------------------------------------------------------
// Staleness Fencing, Single-Flight Action Lock & Proposal Signature
// ---------------------------------------------------------------------------

export interface EquipmentRequestToken {
  scopeKey: string;
  projectId: string;
  seq: number;
}

export interface EquipmentRequestFence {
  next(scopeKey: string, projectId: string): EquipmentRequestToken;
  invalidate(): void;
  isCurrent(token: EquipmentRequestToken): boolean;
}

export function createEquipmentRequestFence(): EquipmentRequestFence {
  let activeScope = '';
  let activeProjectId = '';
  let counter = 0;
  return {
    next(scopeKey: string, projectId: string): EquipmentRequestToken {
      counter += 1;
      activeScope = scopeKey;
      activeProjectId = projectId;
      return { scopeKey, projectId, seq: counter };
    },
    invalidate(): void {
      counter += 1;
      activeScope = '';
      activeProjectId = '';
    },
    isCurrent(token: EquipmentRequestToken): boolean {
      return (
        token.seq === counter &&
        token.scopeKey === activeScope &&
        token.projectId === activeProjectId
      );
    },
  };
}

export interface EquipmentActionLock {
  isBusy(key: string): boolean;
  tryAcquire(key: string): boolean;
  release(key: string): void;
  lockedKeys(): ReadonlySet<string>;
}

export function createEquipmentActionLock(): EquipmentActionLock {
  const active = new Set<string>();
  return {
    isBusy(key: string): boolean {
      return active.has(key);
    },
    tryAcquire(key: string): boolean {
      const k = key.trim();
      if (!k || active.has(k)) return false;
      active.add(k);
      return true;
    },
    release(key: string): void {
      active.delete(key.trim());
    },
    lockedKeys(): ReadonlySet<string> {
      return new Set(active);
    },
  };
}

export function buildEquipmentProposalSignature(
  proposal: Pick<
    EquipmentAdvisorProposal,
    'kind' | 'checkoutId' | 'assetId' | 'title' | 'description'
  >,
): string {
  const normTitle = proposal.title.trim().replace(/\s+/g, ' ').toLowerCase();
  const normDesc = proposal.description.trim().replace(/\s+/g, ' ').toLowerCase();
  return `${proposal.kind}:${proposal.checkoutId ?? ''}:${proposal.assetId ?? ''}:${normTitle}:${normDesc}`;
}

// ---------------------------------------------------------------------------
// Label & Tone Helpers
// ---------------------------------------------------------------------------

export function equipmentCategoryLabelKey(category: EquipmentAssetCategory): MessageKey {
  switch (category) {
    case 'machinery':
      return 'teamwork.equipment.category.machinery';
    case 'power_tool':
      return 'teamwork.equipment.category.power_tool';
    case 'measuring':
      return 'teamwork.equipment.category.measuring';
    case 'vehicle':
      return 'teamwork.equipment.category.vehicle';
    case 'scaffolding':
      return 'teamwork.equipment.category.scaffolding';
    case 'av_event':
      return 'teamwork.equipment.category.av_event';
    default:
      return 'teamwork.equipment.category.other';
  }
}

export function equipmentOwnershipLabelKey(kind: EquipmentAssetOwnershipKind): MessageKey {
  return kind === 'rented'
    ? 'teamwork.equipment.ownership.rented'
    : 'teamwork.equipment.ownership.owned';
}

export function equipmentAssetStatusLabelKey(status: EquipmentAssetStatus): MessageKey {
  switch (status) {
    case 'checked_out':
      return 'teamwork.equipment.assetStatus.checked_out';
    case 'maintenance':
      return 'teamwork.equipment.assetStatus.maintenance';
    case 'retired':
      return 'teamwork.equipment.assetStatus.retired';
    default:
      return 'teamwork.equipment.assetStatus.available';
  }
}

export function equipmentAssetStatusTone(
  status: EquipmentAssetStatus,
): 'success' | 'info' | 'warn' | 'danger' {
  if (status === 'available') return 'success';
  if (status === 'checked_out') return 'info';
  if (status === 'maintenance') return 'warn';
  return 'danger';
}

export function equipmentCheckoutStatusLabelKey(status: EquipmentCheckoutStatus): MessageKey {
  switch (status) {
    case 'returned':
      return 'teamwork.equipment.checkoutStatus.returned';
    case 'lost_damaged':
      return 'teamwork.equipment.checkoutStatus.lost_damaged';
    case 'cancelled':
      return 'teamwork.equipment.checkoutStatus.cancelled';
    default:
      return 'teamwork.equipment.checkoutStatus.checked_out';
  }
}

export function equipmentCheckoutStatusTone(
  status: EquipmentCheckoutStatus,
  overdue: boolean,
): 'danger' | 'info' | 'success' | 'warn' {
  if (status === 'lost_damaged') return 'danger';
  if (status === 'checked_out') return overdue ? 'danger' : 'info';
  if (status === 'returned') return 'success';
  return 'warn';
}

export function equipmentConditionLabelKey(condition: EquipmentCondition): MessageKey {
  switch (condition) {
    case 'fair':
      return 'teamwork.equipment.condition.fair';
    case 'damaged':
      return 'teamwork.equipment.condition.damaged';
    default:
      return 'teamwork.equipment.condition.good';
  }
}

export function equipmentConditionTone(
  condition: EquipmentCondition,
): 'success' | 'warn' | 'danger' {
  if (condition === 'good') return 'success';
  if (condition === 'fair') return 'warn';
  return 'danger';
}

export function equipmentPhotoKindLabelKey(kind: EquipmentPhotoKind): MessageKey {
  switch (kind) {
    case 'return':
      return 'teamwork.equipment.photos.kind.return';
    case 'damage':
      return 'teamwork.equipment.photos.kind.damage';
    default:
      return 'teamwork.equipment.photos.kind.checkout';
  }
}

export function equipmentPhotoKindTone(
  kind: EquipmentPhotoKind,
): 'info' | 'success' | 'danger' {
  if (kind === 'return') return 'success';
  if (kind === 'damage') return 'danger';
  return 'info';
}

export function equipmentAdvisorVerdictLabelKey(verdict: EquipmentAdvisorVerdict): MessageKey {
  switch (verdict) {
    case 'healthy':
      return 'teamwork.equipment.vy.verdict.healthy';
    case 'attention':
      return 'teamwork.equipment.vy.verdict.attention';
    default:
      return 'teamwork.equipment.vy.verdict.critical';
  }
}

export function equipmentAdvisorVerdictTone(
  verdict: EquipmentAdvisorVerdict,
): 'success' | 'warn' | 'danger' {
  if (verdict === 'healthy') return 'success';
  if (verdict === 'attention') return 'warn';
  return 'danger';
}

export function equipmentAdvisorAiStateLabelKey(
  aiState: EquipmentAdvisorAiState,
): MessageKey | null {
  switch (aiState) {
    case 'ai_off':
      return 'teamwork.equipment.vy.aiState.ai_off';
    case 'ai_paused':
      return 'teamwork.equipment.vy.aiState.ai_paused';
    case 'budget_exhausted':
      return 'teamwork.equipment.vy.aiState.budget_exhausted';
    case 'provider_unavailable':
      return 'teamwork.equipment.vy.aiState.provider_unavailable';
    case 'provider_refused':
      return 'teamwork.equipment.vy.aiState.provider_refused';
    case 'busy':
      return 'teamwork.equipment.vy.aiState.busy';
    default:
      return null;
  }
}

export function equipmentAdvisorSeverityLabelKey(
  severity: EquipmentAdvisorSeverity,
): MessageKey {
  switch (severity) {
    case 'critical':
      return 'teamwork.equipment.vy.severity.critical';
    case 'warn':
      return 'teamwork.equipment.vy.severity.warn';
    default:
      return 'teamwork.equipment.vy.severity.info';
  }
}

export function equipmentAdvisorSeverityTone(
  severity: EquipmentAdvisorSeverity,
): 'danger' | 'warn' | 'info' {
  if (severity === 'critical') return 'danger';
  if (severity === 'warn') return 'warn';
  return 'info';
}

export function equipmentAdvisorPriorityLabelKey(
  priority: EquipmentAdvisorPriority,
): MessageKey {
  switch (priority) {
    case 'high':
      return 'teamwork.equipment.vy.priority.high';
    case 'medium':
      return 'teamwork.equipment.vy.priority.medium';
    default:
      return 'teamwork.equipment.vy.priority.low';
  }
}

export function equipmentAdvisorPriorityTone(
  priority: EquipmentAdvisorPriority,
): 'danger' | 'warn' | 'info' {
  if (priority === 'high') return 'danger';
  if (priority === 'medium') return 'warn';
  return 'info';
}

export function equipmentAdvisorProposalKindLabelKey(
  kind: EquipmentAdvisorProposalKind,
): MessageKey {
  return kind === 'create_equipment_audit_note'
    ? 'teamwork.equipment.vy.kind.create_equipment_audit_note'
    : 'teamwork.equipment.vy.kind.create_followup_task';
}

export function equipmentAdvisorCategoryLabelKey(
  category: EquipmentAdvisorIssueCategory,
): MessageKey {
  switch (category) {
    case 'overdue_checkout':
      return 'teamwork.equipment.vy.category.overdue_checkout';
    case 'idle_rental_burn':
      return 'teamwork.equipment.vy.category.idle_rental_burn';
    case 'missing_return_photo':
      return 'teamwork.equipment.vy.category.missing_return_photo';
    case 'damaged_or_lost_followup':
      return 'teamwork.equipment.vy.category.damaged_or_lost_followup';
    case 'maintenance_backlog':
      return 'teamwork.equipment.vy.category.maintenance_backlog';
    default:
      return 'teamwork.equipment.vy.category.unrecorded_rental_expense';
  }
}

export function equipmentAdvisorCategoryTone(
  category: EquipmentAdvisorIssueCategory,
): 'danger' | 'warn' | 'info' {
  if (category === 'overdue_checkout' || category === 'damaged_or_lost_followup') {
    return 'danger';
  }
  if (
    category === 'idle_rental_burn' ||
    category === 'missing_return_photo' ||
    category === 'unrecorded_rental_expense'
  ) {
    return 'warn';
  }
  return 'info';
}

// ---------------------------------------------------------------------------
// Persistent Encrypted Offline Field Queue (Keychain-Safe Chunked)
// Scoped strictly by (serverUrl, orgId, userId)
// ---------------------------------------------------------------------------

const QUEUE_META_KEY = 'ludy.teamwork.equipment.queue.meta.v1';
const QUEUE_STAGE_KEY = 'ludy.teamwork.equipment.queue.stage.v1';
const QUEUE_CHUNK_PREFIX = 'ludy.teamwork.equipment.queue.v1.';
const QUEUE_VERSION = 1;
const QUEUE_MAX_CHUNKS = 48;
const encoder = new TextEncoder();

export type OfflineEquipmentQueueStatus = 'pending' | 'syncing' | 'failed';

export interface EquipmentQueueScope {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
}

export interface QueuedEquipmentDraftPhoto {
  id: string;
  kind: EquipmentPhotoKind;
  caption: string;
  filename: string;
  mimeType: EquipmentPhotoAllowedMime;
  sizeBytes: number;
  uri: string | null;
  sha256: string | null;
}

export const EQUIPMENT_QUEUE_BUSY_RETRY_MS = 2_000;

export interface ComputeEquipmentQueueRetryScheduleParams {
  checkouts: readonly QueuedEquipmentCheckoutDraft[];
  returns: readonly QueuedEquipmentReturnUpdate[];
  photos: readonly QueuedEquipmentPhotoUpload[];
  isEditing?: ((draftId: string) => boolean) | undefined;
  nowMs: number;
  cooldownUntilMs: number;
  pendingForceRetry: boolean;
}

export interface EquipmentQueueRetrySchedule {
  delayMs: number | null;
  keepPendingForceRetry: boolean;
  clearBusyBanner: boolean;
}

export function computeEquipmentQueueRetrySchedule(
  params: ComputeEquipmentQueueRetryScheduleParams,
): EquipmentQueueRetrySchedule {
  const { checkouts, returns, photos, isEditing, nowMs, cooldownUntilMs, pendingForceRetry } =
    params;
  let earliest: number | null = null;
  let hasInFlight = false;

  for (const c of checkouts) {
    if (c.syncStatus === 'syncing') {
      hasInFlight = true;
      continue;
    }
    if (isEditing?.(c.id)) continue;
    const eligible = pendingForceRetry
      ? c.retryable && !isEquipmentQueueIdempotencyExpired(c, nowMs)
      : isQueuedEquipmentMutationAutoRetryEligible(c, nowMs);
    if (!eligible) continue;
    const due = pendingForceRetry ? nowMs : (c.nextRetryAt ?? nowMs);
    earliest = earliest === null ? due : Math.min(earliest, due);
  }
  for (const r of returns) {
    if (r.syncStatus === 'syncing') {
      hasInFlight = true;
      continue;
    }
    const eligible = pendingForceRetry
      ? r.retryable && !isEquipmentQueueIdempotencyExpired(r, nowMs)
      : isQueuedEquipmentMutationAutoRetryEligible(r, nowMs);
    if (!eligible) continue;
    const due = pendingForceRetry ? nowMs : (r.nextRetryAt ?? nowMs);
    earliest = earliest === null ? due : Math.min(earliest, due);
  }
  for (const p of photos) {
    if (p.syncStatus === 'syncing') {
      hasInFlight = true;
      continue;
    }
    const eligible = pendingForceRetry
      ? p.retryable
      : isQueuedEquipmentPhotoAutoRetryEligible(p);
    if (!eligible) continue;
    const due = pendingForceRetry ? nowMs : (p.nextRetryAt ?? nowMs);
    earliest = earliest === null ? due : Math.min(earliest, due);
  }

  if (earliest === null) {
    return {
      delayMs: null,
      keepPendingForceRetry: pendingForceRetry && hasInFlight,
      clearBusyBanner: !hasInFlight,
    };
  }
  return {
    delayMs: Math.max(0, Math.max(earliest, cooldownUntilMs) - nowMs),
    keepPendingForceRetry: pendingForceRetry,
    clearBusyBanner: false,
  };
}

export interface QueuedEquipmentCheckoutDraft {
  id: string;
  idempotencyKey: string;
  projectId: string;
  projectName: string;
  assetId: string;
  assetCode: string;
  assetName: string;
  checkoutNumber: string;
  custodianMemberId: string | null;
  custodianName: string;
  checkedOutAt: string | null;
  expectedReturnDate: string | null;
  checkoutCondition: EquipmentCondition;
  dailyRentalRate: string | null;
  currency: string;
  checkoutNote: string;
  queuedPhotos: QueuedEquipmentDraftPhoto[];
  syncStatus: OfflineEquipmentQueueStatus;
  attempts: number;
  serverAttempts: number;
  nextRetryAt: number | null;
  retryable: boolean;
  outcomeUnknown: boolean;
  firstSentAt: number | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface QueuedEquipmentReturnUpdate {
  id: string;
  idempotencyKey: string;
  projectId: string;
  checkoutId: string;
  checkoutNumber: string;
  assetName: string;
  expectedUpdatedAt: string;
  outcome: EquipmentCheckoutReturnOutcome;
  returnedAt: string | null;
  returnCondition: EquipmentCondition;
  rentalDays: number;
  nextAssetStatus: EquipmentAssetUpdatableStatus;
  returnNote: string;
  recordExpense: boolean;
  expenseBillable: boolean;
  queuedPhotos: QueuedEquipmentDraftPhoto[];
  syncStatus: OfflineEquipmentQueueStatus;
  attempts: number;
  serverAttempts: number;
  nextRetryAt: number | null;
  retryable: boolean;
  outcomeUnknown: boolean;
  firstSentAt: number | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface QueuedEquipmentPhotoUpload {
  id: string;
  projectId: string;
  checkoutId: string;
  kind: EquipmentPhotoKind;
  caption: string;
  filename: string;
  mimeType: EquipmentPhotoAllowedMime;
  sizeBytes: number;
  uri: string | null;
  sha256: string | null;
  ambiguousUpload: boolean;
  syncStatus: OfflineEquipmentQueueStatus;
  attempts: number;
  serverAttempts: number;
  nextRetryAt: number | null;
  retryable: boolean;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface EquipmentQueueState {
  checkouts: QueuedEquipmentCheckoutDraft[];
  returns: QueuedEquipmentReturnUpdate[];
  photos: QueuedEquipmentPhotoUpload[];
}

export interface EnqueueEquipmentCheckoutInput {
  projectId: string;
  projectName: string;
  assetId: string;
  assetCode: string;
  assetName: string;
  checkoutNumber?: string;
  custodianMemberId?: string | null;
  custodianName?: string;
  checkedOutAt?: string | null;
  expectedReturnDate?: string | null;
  checkoutCondition: EquipmentCondition;
  dailyRentalRate?: string | null;
  currency: string;
  checkoutNote?: string;
  queuedPhotos?: readonly {
    kind: EquipmentPhotoKind;
    caption?: string;
    asset: CapturedReceiptAsset;
    sha256?: string | null;
  }[];
  idempotencyKey?: string;
  outcomeUnknown?: boolean;
}

export interface UpdateQueuedEquipmentCheckoutPatch {
  checkoutNumber?: string;
  custodianMemberId?: string | null;
  custodianName?: string;
  expectedReturnDate?: string | null;
  checkoutCondition?: EquipmentCondition;
  dailyRentalRate?: string | null;
  currency?: string;
  checkoutNote?: string;
}

export interface EnqueueEquipmentReturnInput {
  projectId: string;
  checkoutId: string;
  checkoutNumber: string;
  assetName: string;
  expectedUpdatedAt: string;
  outcome: EquipmentCheckoutReturnOutcome;
  returnedAt?: string | null;
  returnCondition: EquipmentCondition;
  rentalDays: number;
  nextAssetStatus: EquipmentAssetUpdatableStatus;
  returnNote?: string;
  recordExpense?: boolean;
  expenseBillable?: boolean;
  queuedPhotos?: readonly {
    kind: EquipmentPhotoKind;
    caption?: string;
    asset: CapturedReceiptAsset;
    sha256?: string | null;
  }[];
  idempotencyKey?: string;
  outcomeUnknown?: boolean;
}

export interface EnqueueEquipmentPhotoInput {
  id?: string | undefined;
  projectId: string;
  checkoutId: string;
  kind: EquipmentPhotoKind;
  caption?: string;
  asset: CapturedReceiptAsset;
  sha256?: string | null;
  ambiguousUpload?: boolean | undefined;
  existingServerPhotoCount?: number;
}

export interface EquipmentQueueWriteGuard {
  expectedEpoch?: number;
  isScopeStillActive?: () => boolean;
}

export type EnqueueEquipmentCheckoutResult =
  | { ok: true; draft: QueuedEquipmentCheckoutDraft; state: EquipmentQueueState }
  | {
      ok: false;
      reason:
        | 'invalid_scope'
        | 'invalid_input'
        | 'queue_full'
        | 'too_large'
        | 'stale_epoch'
        | 'storage_error'
        | EquipmentPhotoValidationReason;
    };

export type EnqueueEquipmentReturnResult =
  | { ok: true; item: QueuedEquipmentReturnUpdate; state: EquipmentQueueState }
  | {
      ok: false;
      reason:
        | 'invalid_scope'
        | 'invalid_input'
        | 'duplicate_checkout'
        | 'queue_full'
        | 'too_large'
        | 'stale_epoch'
        | 'storage_error'
        | EquipmentPhotoValidationReason;
    };

export type EnqueueEquipmentPhotoResult =
  | {
      ok: true;
      photo: QueuedEquipmentPhotoUpload;
      state: EquipmentQueueState;
      deduplicated: boolean;
    }
  | {
      ok: false;
      reason:
        | 'invalid_scope'
        | 'invalid_input'
        | 'photo_limit'
        | 'queue_full'
        | 'too_large'
        | 'stale_epoch'
        | 'storage_error'
        | EquipmentPhotoValidationReason;
    };

export interface TeamworkEquipmentQueue {
  epoch(): number;
  subscribe(listener: () => void): () => void;
  beginEdit(draftId: string): void;
  endEdit(draftId: string): void;
  isEditing(draftId: string): boolean;
  load(scope: EquipmentQueueScope): Promise<EquipmentQueueState>;
  loadProject(scope: EquipmentQueueScope, projectId: string): Promise<EquipmentQueueState>;
  countPendingByOrgSlug(scope: {
    serverUrl: string;
    orgSlug: string;
    userId: string;
  }): Promise<number>;
  enqueueCheckout(
    scope: EquipmentQueueScope,
    input: EnqueueEquipmentCheckoutInput,
    deps: { crypto: RandomBytesPort; now?: () => number },
    guard?: EquipmentQueueWriteGuard,
  ): Promise<EnqueueEquipmentCheckoutResult>;
  updateCheckoutDraft(
    scope: EquipmentQueueScope,
    draftId: string,
    patch: UpdateQueuedEquipmentCheckoutPatch,
    deps: { crypto: RandomBytesPort; now?: () => number },
    guard?: EquipmentQueueWriteGuard,
  ): Promise<{
    ok: boolean;
    reason?:
      | 'invalid_scope'
      | 'not_found'
      | 'in_flight'
      | 'outcome_unknown'
      | 'invalid_input'
      | 'too_large'
      | 'storage_error';
    draft: QueuedEquipmentCheckoutDraft | null;
    state: EquipmentQueueState;
  }>;
  removeCheckout(
    scope: EquipmentQueueScope,
    draftId: string,
    guard?: EquipmentQueueWriteGuard,
    expected?: { idempotencyKey: string; updatedAt: number },
  ): Promise<{ ok: boolean; state: EquipmentQueueState }>;
  enqueueReturn(
    scope: EquipmentQueueScope,
    input: EnqueueEquipmentReturnInput,
    deps: { crypto: RandomBytesPort; now?: () => number },
    guard?: EquipmentQueueWriteGuard,
  ): Promise<EnqueueEquipmentReturnResult>;
  removeReturn(
    scope: EquipmentQueueScope,
    returnId: string,
    guard?: EquipmentQueueWriteGuard,
    expected?: { idempotencyKey: string; updatedAt: number },
  ): Promise<{ ok: boolean; state: EquipmentQueueState }>;
  enqueuePhoto(
    scope: EquipmentQueueScope,
    input: EnqueueEquipmentPhotoInput,
    deps: { crypto: RandomBytesPort; now?: () => number },
    guard?: EquipmentQueueWriteGuard,
  ): Promise<EnqueueEquipmentPhotoResult>;
  removePhoto(
    scope: EquipmentQueueScope,
    photoId: string,
    guard?: EquipmentQueueWriteGuard,
    expected?: { updatedAt: number },
  ): Promise<{ ok: boolean; state: EquipmentQueueState }>;
  update(
    scope: EquipmentQueueScope,
    updater: (current: EquipmentQueueState) => {
      state: EquipmentQueueState;
      write: boolean;
    },
    guard?: EquipmentQueueWriteGuard,
  ): Promise<{ saved: boolean; state: EquipmentQueueState }>;
  putMemoryBytes(
    scope: { serverUrl: string; orgId: string; userId: string },
    photoId: string,
    bytes: Uint8Array,
  ): void;
  getMemoryBytes(
    scope: { serverUrl: string; orgId: string; userId: string },
    photoId: string,
  ): Uint8Array | null;
  deleteMemoryBytes(
    scope: { serverUrl: string; orgId: string; userId: string },
    photoId: string,
  ): void;
  clearScope(scope: { serverUrl: string; orgId: string; userId: string }): Promise<void>;
  clear(): Promise<void>;
}

interface EquipmentQueueMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  chunks: number;
  count: number;
  updatedAt: number;
}

interface EquipmentQueueStage {
  v: number;
  gen: number;
  chunks: number;
}

const EMPTY_QUEUE_STATE: EquipmentQueueState = { checkouts: [], returns: [], photos: [] };

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function clipText(value: string | null | undefined, max: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

function clipNullableText(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function parseOptionalIsoInstant(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return null;
  if (!ISO_INSTANT_RE.test(trimmed)) return null;
  if (!isValidEquipmentLocalDate(trimmed.slice(0, 10))) return null;
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : null;
}

function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  if (!text) return [''];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + maxBytes);
    while (end > start && encoder.encode(text.slice(start, end)).length > maxBytes) {
      const span = end - start;
      const nextSpan = span <= 1 ? 1 : Math.trunc((span * 3) / 4);
      end = start + Math.max(1, nextSpan);
    }
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (end <= start) end = start + 1;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export function computeEquipmentSyncBackoffMs(
  attempt: number,
  retryAfterSeconds?: number | null,
): number {
  if (
    typeof retryAfterSeconds === 'number' &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds > 0
  ) {
    const serverMs = Math.ceil(retryAfterSeconds * 1000);
    return Math.min(MAX_EQUIPMENT_SYNC_BACKOFF_MS, Math.max(1_000, serverMs));
  }
  const safeAttempt = Math.max(1, Math.min(10, Math.trunc(attempt)));
  const factor = 1 << (safeAttempt - 1);
  return Math.min(MAX_EQUIPMENT_SYNC_BACKOFF_MS, BASE_EQUIPMENT_SYNC_BACKOFF_MS * factor);
}

export function isEquipmentQueueIdempotencyExpired(
  item: Pick<QueuedEquipmentCheckoutDraft, 'outcomeUnknown' | 'firstSentAt' | 'createdAt'>,
  nowMs: number = Date.now(),
): boolean {
  if (!item.outcomeUnknown) return false;
  const originMs = item.firstSentAt ?? item.createdAt;
  return nowMs - originMs >= MAX_EQUIPMENT_IDEMPOTENCY_REPLAY_AGE_MS;
}

export function isQueuedEquipmentMutationAutoRetryEligible(
  item: Pick<
    QueuedEquipmentCheckoutDraft,
    'syncStatus' | 'retryable' | 'outcomeUnknown' | 'firstSentAt' | 'createdAt'
  >,
  nowMs: number = Date.now(),
): boolean {
  if (item.syncStatus !== 'pending' || !item.retryable) return false;
  return !isEquipmentQueueIdempotencyExpired(item, nowMs);
}

export function isQueuedEquipmentPhotoAutoRetryEligible(
  item: Pick<QueuedEquipmentPhotoUpload, 'syncStatus' | 'retryable'>,
): boolean {
  return item.syncStatus === 'pending' && item.retryable;
}

export function countEquipmentQueueItems(state: EquipmentQueueState): number {
  return state.checkouts.length + state.returns.length + state.photos.length;
}

function isEquipmentQueueMeta(raw: unknown): raw is EquipmentQueueMeta {
  if (!raw || typeof raw !== 'object') return false;
  const m = raw as Record<string, unknown>;
  return (
    m.v === QUEUE_VERSION &&
    typeof m.gen === 'number' &&
    Number.isInteger(m.gen) &&
    m.gen >= 1 &&
    isNonEmptyString(m.serverUrl) &&
    isNonEmptyString(m.orgId) &&
    isNonEmptyString(m.orgSlug) &&
    isNonEmptyString(m.userId) &&
    typeof m.chunks === 'number' &&
    Number.isInteger(m.chunks) &&
    m.chunks >= 1 &&
    m.chunks <= QUEUE_MAX_CHUNKS &&
    typeof m.updatedAt === 'number' &&
    Number.isFinite(m.updatedAt)
  );
}

function isEquipmentQueueStage(raw: unknown): raw is EquipmentQueueStage {
  if (!raw || typeof raw !== 'object') return false;
  const s = raw as Record<string, unknown>;
  return (
    s.v === QUEUE_VERSION &&
    typeof s.gen === 'number' &&
    Number.isInteger(s.gen) &&
    s.gen >= 1 &&
    typeof s.chunks === 'number' &&
    Number.isInteger(s.chunks) &&
    s.chunks >= 1 &&
    s.chunks <= QUEUE_MAX_CHUNKS
  );
}

function parseDraftPhoto(raw: unknown): QueuedEquipmentDraftPhoto | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(p.id) ||
    typeof p.kind !== 'string' ||
    !ALLOWED_PHOTO_KIND_SET.has(p.kind) ||
    !isNonEmptyString(p.filename) ||
    typeof p.mimeType !== 'string' ||
    !ALLOWED_MIME_SET.has(p.mimeType) ||
    typeof p.sizeBytes !== 'number' ||
    !Number.isFinite(p.sizeBytes) ||
    p.sizeBytes <= 0 ||
    p.sizeBytes > EQUIPMENT_PHOTO_MAX_BYTES
  ) {
    return null;
  }
  const rawUri = p.uri === null || p.uri === undefined ? null : String(p.uri);
  const uri = rawUri !== null && isSafeLocalReceiptUri(rawUri) ? rawUri.trim() : null;
  const sha256 =
    typeof p.sha256 === 'string' && SHA256_RE.test(p.sha256.toLowerCase())
      ? p.sha256.toLowerCase()
      : null;
  return {
    id: p.id.trim().slice(0, 128),
    kind: p.kind as EquipmentPhotoKind,
    caption: clipText(p.caption as string | undefined, EQUIPMENT_PHOTO_CAPTION_MAX),
    filename: p.filename.trim().slice(0, MAX_FILENAME_LENGTH + 10),
    mimeType: p.mimeType as EquipmentPhotoAllowedMime,
    sizeBytes: Math.trunc(p.sizeBytes),
    uri,
    sha256,
  };
}

function parseQueuedCheckout(
  raw: unknown,
  activeInFlightIds?: ReadonlySet<string>,
): QueuedEquipmentCheckoutDraft | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(r.id) ||
    !isNonEmptyString(r.idempotencyKey) ||
    !UUID_RE.test(r.idempotencyKey.trim()) ||
    !isNonEmptyString(r.projectId) ||
    !isNonEmptyString(r.assetId) ||
    typeof r.checkoutCondition !== 'string' ||
    !ALLOWED_CONDITION_SET.has(r.checkoutCondition) ||
    !isNonEmptyString(r.currency) ||
    !isValidEquipmentCurrency(r.currency) ||
    (r.syncStatus !== 'pending' && r.syncStatus !== 'syncing' && r.syncStatus !== 'failed') ||
    typeof r.attempts !== 'number' ||
    !Number.isInteger(r.attempts) ||
    r.attempts < 0 ||
    typeof r.createdAt !== 'number' ||
    !Number.isFinite(r.createdAt) ||
    typeof r.updatedAt !== 'number' ||
    !Number.isFinite(r.updatedAt)
  ) {
    return null;
  }
  const id = r.id.trim();
  const isLiveInFlight = r.syncStatus === 'syncing' && Boolean(activeInFlightIds?.has(id));
  const isColdStartRecovered = r.syncStatus === 'syncing' && !isLiveInFlight;
  const resolvedOutcomeUnknown = isColdStartRecovered ? true : r.outcomeUnknown === true;
  const parsedFirstSentAt =
    typeof r.firstSentAt === 'number' && Number.isFinite(r.firstSentAt)
      ? r.firstSentAt
      : resolvedOutcomeUnknown
        ? r.createdAt
        : null;
  const expectedDateRaw = clipNullableText(r.expectedReturnDate as string | null | undefined, 16);
  const expectedReturnDate =
    expectedDateRaw && isValidEquipmentLocalDate(expectedDateRaw) ? expectedDateRaw : null;
  const rawRate = clipNullableText(r.dailyRentalRate as string | null | undefined, 32);
  const currency = r.currency.trim().toUpperCase();
  const dailyRentalRate = rawRate && isValidEquipmentDailyRate(rawRate, currency) ? rawRate : null;

  const rawPhotos = Array.isArray(r.queuedPhotos) ? r.queuedPhotos : [];
  const queuedPhotos: QueuedEquipmentDraftPhoto[] = [];
  for (const entry of rawPhotos) {
    if (queuedPhotos.length >= MAX_OFFLINE_EQUIPMENT_PHOTOS_PER_DRAFT) break;
    const parsed = parseDraftPhoto(entry);
    if (parsed) queuedPhotos.push(parsed);
  }

  const hasExplicitCheckedOutAt = Object.prototype.hasOwnProperty.call(r, 'checkedOutAt');
  const parsedCheckedOutAt = parseOptionalIsoInstant(r.checkedOutAt);
  const canBackfillLegacyCreatedAt =
    !hasExplicitCheckedOutAt &&
    !resolvedOutcomeUnknown &&
    parsedFirstSentAt === null &&
    r.attempts === 0 &&
    r.createdAt >= 0 &&
    r.createdAt < 8_640_000_000_000_000;
  const checkedOutAt =
    parsedCheckedOutAt ??
    (canBackfillLegacyCreatedAt ? new Date(r.createdAt).toISOString() : null);

  return {
    id,
    idempotencyKey: r.idempotencyKey.trim(),
    projectId: r.projectId.trim(),
    projectName: clipText(r.projectName as string | undefined, 200),
    assetId: r.assetId.trim(),
    assetCode: clipText(r.assetCode as string | undefined, EQUIPMENT_ASSET_CODE_MAX),
    assetName: clipText(r.assetName as string | undefined, EQUIPMENT_ASSET_NAME_MAX),
    checkoutNumber: clipText(r.checkoutNumber as string | undefined, EQUIPMENT_CHECKOUT_NUMBER_MAX),
    custodianMemberId: clipNullableText(r.custodianMemberId as string | null | undefined, 80),
    custodianName: clipText(
      r.custodianName as string | undefined,
      EQUIPMENT_CHECKOUT_CUSTODIAN_NAME_MAX,
    ),
    checkedOutAt,
    expectedReturnDate,
    checkoutCondition: r.checkoutCondition as EquipmentCondition,
    dailyRentalRate,
    currency,
    checkoutNote: clipText(r.checkoutNote as string | undefined, EQUIPMENT_CHECKOUT_NOTE_MAX),
    queuedPhotos,
    syncStatus: isColdStartRecovered ? 'pending' : r.syncStatus,
    attempts: r.attempts,
    serverAttempts:
      typeof r.serverAttempts === 'number' &&
      Number.isInteger(r.serverAttempts) &&
      r.serverAttempts >= 0
        ? r.serverAttempts
        : 0,
    nextRetryAt:
      typeof r.nextRetryAt === 'number' && Number.isFinite(r.nextRetryAt) ? r.nextRetryAt : null,
    retryable: r.retryable !== false,
    outcomeUnknown: resolvedOutcomeUnknown,
    firstSentAt: parsedFirstSentAt,
    lastErrorCode: clipNullableText(r.lastErrorCode as string | null | undefined, 80),
    lastErrorMessage: clipNullableText(r.lastErrorMessage as string | null | undefined, 240),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function parseQueuedReturn(
  raw: unknown,
  activeInFlightIds?: ReadonlySet<string>,
): QueuedEquipmentReturnUpdate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(r.id) ||
    !isNonEmptyString(r.idempotencyKey) ||
    !UUID_RE.test(r.idempotencyKey.trim()) ||
    !isNonEmptyString(r.projectId) ||
    !isNonEmptyString(r.checkoutId) ||
    !isNonEmptyString(r.expectedUpdatedAt) ||
    typeof r.outcome !== 'string' ||
    !ALLOWED_OUTCOME_SET.has(r.outcome) ||
    typeof r.returnCondition !== 'string' ||
    !ALLOWED_CONDITION_SET.has(r.returnCondition) ||
    typeof r.nextAssetStatus !== 'string' ||
    !ALLOWED_UPDATABLE_ASSET_STATUS_SET.has(r.nextAssetStatus) ||
    typeof r.rentalDays !== 'number' ||
    !Number.isInteger(r.rentalDays) ||
    r.rentalDays < 0 ||
    r.rentalDays > EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX ||
    (r.syncStatus !== 'pending' && r.syncStatus !== 'syncing' && r.syncStatus !== 'failed') ||
    typeof r.attempts !== 'number' ||
    !Number.isInteger(r.attempts) ||
    r.attempts < 0 ||
    typeof r.createdAt !== 'number' ||
    !Number.isFinite(r.createdAt) ||
    typeof r.updatedAt !== 'number' ||
    !Number.isFinite(r.updatedAt)
  ) {
    return null;
  }
  const id = r.id.trim();
  const isLiveInFlight = r.syncStatus === 'syncing' && Boolean(activeInFlightIds?.has(id));
  const isColdStartRecovered = r.syncStatus === 'syncing' && !isLiveInFlight;
  const resolvedOutcomeUnknown = isColdStartRecovered ? true : r.outcomeUnknown === true;
  const parsedFirstSentAt =
    typeof r.firstSentAt === 'number' && Number.isFinite(r.firstSentAt)
      ? r.firstSentAt
      : resolvedOutcomeUnknown
        ? r.createdAt
        : null;

  const rawPhotos = Array.isArray(r.queuedPhotos) ? r.queuedPhotos : [];
  const queuedPhotos: QueuedEquipmentDraftPhoto[] = [];
  for (const entry of rawPhotos) {
    if (queuedPhotos.length >= MAX_OFFLINE_EQUIPMENT_PHOTOS_PER_DRAFT) break;
    const parsed = parseDraftPhoto(entry);
    if (parsed) queuedPhotos.push(parsed);
  }

  return {
    id,
    idempotencyKey: r.idempotencyKey.trim(),
    projectId: r.projectId.trim(),
    checkoutId: r.checkoutId.trim(),
    checkoutNumber: clipText(r.checkoutNumber as string | undefined, EQUIPMENT_CHECKOUT_NUMBER_MAX),
    assetName: clipText(r.assetName as string | undefined, EQUIPMENT_ASSET_NAME_MAX),
    expectedUpdatedAt: r.expectedUpdatedAt.trim().slice(0, 64),
    outcome: r.outcome as EquipmentCheckoutReturnOutcome,
    returnedAt: isNonEmptyString(r.returnedAt) ? r.returnedAt.trim().slice(0, 64) : null,
    returnCondition: r.returnCondition as EquipmentCondition,
    rentalDays: r.rentalDays,
    nextAssetStatus: r.nextAssetStatus as EquipmentAssetUpdatableStatus,
    returnNote: clipText(r.returnNote as string | undefined, EQUIPMENT_CHECKOUT_RETURN_NOTE_MAX),
    recordExpense: r.recordExpense === true,
    expenseBillable: r.recordExpense === true && r.expenseBillable === true,
    queuedPhotos,
    syncStatus: isColdStartRecovered ? 'pending' : r.syncStatus,
    attempts: r.attempts,
    serverAttempts:
      typeof r.serverAttempts === 'number' &&
      Number.isInteger(r.serverAttempts) &&
      r.serverAttempts >= 0
        ? r.serverAttempts
        : 0,
    nextRetryAt:
      typeof r.nextRetryAt === 'number' && Number.isFinite(r.nextRetryAt) ? r.nextRetryAt : null,
    retryable: r.retryable !== false,
    outcomeUnknown: resolvedOutcomeUnknown,
    firstSentAt: parsedFirstSentAt,
    lastErrorCode: clipNullableText(r.lastErrorCode as string | null | undefined, 80),
    lastErrorMessage: clipNullableText(r.lastErrorMessage as string | null | undefined, 240),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function parseQueuedPhoto(
  raw: unknown,
  activeInFlightIds?: ReadonlySet<string>,
): QueuedEquipmentPhotoUpload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(r.id) ||
    !isNonEmptyString(r.projectId) ||
    !isNonEmptyString(r.checkoutId) ||
    typeof r.kind !== 'string' ||
    !ALLOWED_PHOTO_KIND_SET.has(r.kind) ||
    !isNonEmptyString(r.filename) ||
    typeof r.mimeType !== 'string' ||
    !ALLOWED_MIME_SET.has(r.mimeType) ||
    typeof r.sizeBytes !== 'number' ||
    !Number.isFinite(r.sizeBytes) ||
    r.sizeBytes <= 0 ||
    r.sizeBytes > EQUIPMENT_PHOTO_MAX_BYTES ||
    (r.syncStatus !== 'pending' && r.syncStatus !== 'syncing' && r.syncStatus !== 'failed') ||
    typeof r.attempts !== 'number' ||
    !Number.isInteger(r.attempts) ||
    r.attempts < 0 ||
    typeof r.createdAt !== 'number' ||
    !Number.isFinite(r.createdAt) ||
    typeof r.updatedAt !== 'number' ||
    !Number.isFinite(r.updatedAt)
  ) {
    return null;
  }
  const id = r.id.trim();
  const isLiveInFlight = r.syncStatus === 'syncing' && Boolean(activeInFlightIds?.has(id));
  const isColdStartRecovered = r.syncStatus === 'syncing' && !isLiveInFlight;
  const rawUri = r.uri === null || r.uri === undefined ? null : String(r.uri);
  const uri = rawUri !== null && isSafeLocalReceiptUri(rawUri) ? rawUri.trim() : null;
  const sha256 =
    typeof r.sha256 === 'string' && SHA256_RE.test(r.sha256.toLowerCase())
      ? r.sha256.toLowerCase()
      : null;

  return {
    id,
    projectId: r.projectId.trim(),
    checkoutId: r.checkoutId.trim(),
    kind: r.kind as EquipmentPhotoKind,
    caption: clipText(r.caption as string | undefined, EQUIPMENT_PHOTO_CAPTION_MAX),
    filename: r.filename.trim().slice(0, MAX_FILENAME_LENGTH + 10),
    mimeType: r.mimeType as EquipmentPhotoAllowedMime,
    sizeBytes: Math.trunc(r.sizeBytes),
    uri,
    sha256,
    ambiguousUpload: isColdStartRecovered ? true : r.ambiguousUpload === true,
    syncStatus: isColdStartRecovered ? 'pending' : r.syncStatus,
    attempts: r.attempts,
    serverAttempts:
      typeof r.serverAttempts === 'number' &&
      Number.isInteger(r.serverAttempts) &&
      r.serverAttempts >= 0
        ? r.serverAttempts
        : 0,
    nextRetryAt:
      typeof r.nextRetryAt === 'number' && Number.isFinite(r.nextRetryAt) ? r.nextRetryAt : null,
    retryable: r.retryable !== false,
    lastErrorCode: clipNullableText(r.lastErrorCode as string | null | undefined, 80),
    lastErrorMessage: clipNullableText(r.lastErrorMessage as string | null | undefined, 240),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function isScopeValid(scope: EquipmentQueueScope): boolean {
  return (
    isNonEmptyString(scope.serverUrl) &&
    isNonEmptyString(scope.orgId) &&
    isNonEmptyString(scope.orgSlug) &&
    isNonEmptyString(scope.userId)
  );
}

function metaMatchesScope(meta: EquipmentQueueMeta, scope: EquipmentQueueScope): boolean {
  return (
    meta.serverUrl === scope.serverUrl.trim() &&
    meta.orgId === scope.orgId.trim() &&
    meta.orgSlug === scope.orgSlug.trim() &&
    meta.userId === scope.userId.trim()
  );
}

function scopeTupleKey(scope: { serverUrl: string; orgId: string; userId: string }): string {
  return `${scope.serverUrl.trim()}|${scope.orgId.trim()}|${scope.userId.trim()}`;
}

function photoMemoryKey(
  scope: { serverUrl: string; orgId: string; userId: string },
  photoId: string,
): string {
  return `${scopeTupleKey(scope)}|${photoId.trim()}`;
}

const equipmentQueueInFlightRegistry = new WeakMap<TeamworkEquipmentQueue, Set<string>>();
const equipmentQueueNotifyRegistry = new WeakMap<TeamworkEquipmentQueue, () => void>();

export function createTeamworkEquipmentQueue(kv: KeyValue): TeamworkEquipmentQueue {
  let queueEpoch = 1;
  let opChain: Promise<unknown> = Promise.resolve();
  const inFlightIds = new Set<string>();
  const editLeasedIds = new Set<string>();
  const memoryBytes = new Map<string, Uint8Array>();
  const listeners = new Set<() => void>();

  const notifyListeners = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors so queue persistence never breaks.
      }
    }
  };

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = opChain.then(fn, fn);
    opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const chunkKey = (gen: number, idx: number) => `${QUEUE_CHUNK_PREFIX}${gen}.${idx}`;

  async function readJsonStrict(key: string): Promise<unknown> {
    const raw = await kv.get(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }

  async function readJsonBestEffort(key: string): Promise<unknown> {
    try {
      return await readJsonStrict(key);
    } catch {
      return null;
    }
  }

  async function deleteChunks(gen: number, count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await kv.remove(chunkKey(gen, i)).catch(() => undefined);
    }
  }

  async function readMetaUnlocked(): Promise<EquipmentQueueMeta | null> {
    const raw = await readJsonStrict(QUEUE_META_KEY);
    return isEquipmentQueueMeta(raw) ? raw : null;
  }

  async function cleanupStaleStageUnlocked(activeMeta: EquipmentQueueMeta | null): Promise<void> {
    const rawStage = await readJsonBestEffort(QUEUE_STAGE_KEY);
    if (!isEquipmentQueueStage(rawStage)) return;
    if (!activeMeta || rawStage.gen !== activeMeta.gen) {
      await deleteChunks(rawStage.gen, rawStage.chunks);
    }
    await kv.remove(QUEUE_STAGE_KEY).catch(() => undefined);
  }

  async function loadUnlocked(scope: EquipmentQueueScope): Promise<EquipmentQueueState> {
    if (!isScopeValid(scope)) return { ...EMPTY_QUEUE_STATE };
    const meta = await readMetaUnlocked();
    await cleanupStaleStageUnlocked(meta);
    if (!meta || !metaMatchesScope(meta, scope)) return { ...EMPTY_QUEUE_STATE };
    let joined = '';
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await kv.get(chunkKey(meta.gen, i));
      if (part === null) return { ...EMPTY_QUEUE_STATE };
      joined += part;
    }
    try {
      const parsed = JSON.parse(joined) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ...EMPTY_QUEUE_STATE };
      }
      const obj = parsed as Record<string, unknown>;
      const rawCheckouts = Array.isArray(obj.checkouts) ? obj.checkouts : [];
      const rawReturns = Array.isArray(obj.returns) ? obj.returns : [];
      const rawPhotos = Array.isArray(obj.photos) ? obj.photos : [];
      const checkouts: QueuedEquipmentCheckoutDraft[] = [];
      for (const entry of rawCheckouts) {
        if (checkouts.length >= MAX_OFFLINE_EQUIPMENT_CHECKOUTS) break;
        const item = parseQueuedCheckout(entry, inFlightIds);
        if (item) checkouts.push(item);
      }
      const returns: QueuedEquipmentReturnUpdate[] = [];
      for (const entry of rawReturns) {
        if (returns.length >= MAX_OFFLINE_EQUIPMENT_RETURNS) break;
        const item = parseQueuedReturn(entry, inFlightIds);
        if (item) returns.push(item);
      }
      const photos: QueuedEquipmentPhotoUpload[] = [];
      for (const entry of rawPhotos) {
        const item = parseQueuedPhoto(entry, inFlightIds);
        if (item) photos.push(item);
      }
      return { checkouts, returns, photos };
    } catch {
      return { ...EMPTY_QUEUE_STATE };
    }
  }

  async function writeUnlocked(
    scope: EquipmentQueueScope,
    state: EquipmentQueueState,
    nowMs: number,
  ): Promise<'ok' | 'too_large' | 'storage_error'> {
    const prevMeta = await readMetaUnlocked();
    await cleanupStaleStageUnlocked(prevMeta);

    const totalCount = countEquipmentQueueItems(state);
    if (totalCount === 0) {
      await kv.remove(QUEUE_META_KEY).catch(() => undefined);
      if (prevMeta) {
        await deleteChunks(prevMeta.gen, prevMeta.chunks);
      }
      return 'ok';
    }

    const serialized = JSON.stringify({
      checkouts: state.checkouts,
      returns: state.returns,
      photos: state.photos,
    });
    const chunks = splitUtf8Chunks(serialized, MAX_EQUIPMENT_QUEUE_CHUNK_BYTES);
    if (chunks.length > QUEUE_MAX_CHUNKS) {
      return 'too_large';
    }
    const nextGen = (prevMeta?.gen ?? 0) + 1;
    const stage: EquipmentQueueStage = {
      v: QUEUE_VERSION,
      gen: nextGen,
      chunks: chunks.length,
    };

    try {
      await kv.set(QUEUE_STAGE_KEY, JSON.stringify(stage));
      for (let i = 0; i < chunks.length; i += 1) {
        await kv.set(chunkKey(nextGen, i), chunks[i] ?? '');
      }
      const nextMeta: EquipmentQueueMeta = {
        v: QUEUE_VERSION,
        gen: nextGen,
        serverUrl: scope.serverUrl.trim(),
        orgId: scope.orgId.trim(),
        orgSlug: scope.orgSlug.trim(),
        userId: scope.userId.trim(),
        chunks: chunks.length,
        count: totalCount,
        updatedAt: nowMs,
      };
      await kv.set(QUEUE_META_KEY, JSON.stringify(nextMeta));
      await kv.remove(QUEUE_STAGE_KEY).catch(() => undefined);
      if (prevMeta && prevMeta.gen !== nextGen) {
        await deleteChunks(prevMeta.gen, prevMeta.chunks);
      }
      return 'ok';
    } catch {
      await deleteChunks(nextGen, chunks.length);
      await kv.remove(QUEUE_STAGE_KEY).catch(() => undefined);
      return 'storage_error';
    }
  }

  function clearMemoryForScope(scope: { serverUrl: string; orgId: string; userId: string }): void {
    const prefix = `${scopeTupleKey(scope)}|`;
    for (const key of Array.from(memoryBytes.keys())) {
      if (key.startsWith(prefix)) memoryBytes.delete(key);
    }
  }

  async function clearUnlocked(): Promise<void> {
    inFlightIds.clear();
    editLeasedIds.clear();
    memoryBytes.clear();
    const rawMeta = await readJsonBestEffort(QUEUE_META_KEY);
    const meta = isEquipmentQueueMeta(rawMeta) ? rawMeta : null;
    const rawStage = await readJsonBestEffort(QUEUE_STAGE_KEY);
    await kv.remove(QUEUE_META_KEY).catch(() => undefined);
    await kv.remove(QUEUE_STAGE_KEY).catch(() => undefined);
    if (meta) {
      await deleteChunks(meta.gen, meta.chunks);
    }
    if (isEquipmentQueueStage(rawStage)) {
      await deleteChunks(rawStage.gen, rawStage.chunks);
    }
  }

  const guardAllows = (guard?: EquipmentQueueWriteGuard): boolean => {
    if (guard?.expectedEpoch !== undefined && guard.expectedEpoch !== queueEpoch) {
      return false;
    }
    if (guard?.isScopeStillActive && !guard.isScopeStillActive()) {
      return false;
    }
    return true;
  };

  function countQueuedPhotoBudget(state: EquipmentQueueState): number {
    return (
      state.photos.length +
      state.checkouts.reduce((sum, c) => sum + c.queuedPhotos.length, 0) +
      state.returns.reduce((sum, r) => sum + r.queuedPhotos.length, 0)
    );
  }

  const api: TeamworkEquipmentQueue = {
    epoch() {
      return queueEpoch;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    beginEdit(draftId) {
      const trimmed = draftId.trim();
      if (trimmed) editLeasedIds.add(trimmed);
    },

    endEdit(draftId) {
      if (editLeasedIds.delete(draftId.trim())) {
        notifyListeners();
      }
    },

    isEditing(draftId) {
      return editLeasedIds.has(draftId.trim());
    },

    load(scope) {
      return serialize(async () => {
        try {
          return await loadUnlocked(scope);
        } catch {
          return { ...EMPTY_QUEUE_STATE };
        }
      });
    },

    loadProject(scope, projectId) {
      return serialize(async () => {
        try {
          const all = await loadUnlocked(scope);
          return {
            checkouts: all.checkouts.filter((c) => c.projectId === projectId),
            returns: all.returns.filter((r) => r.projectId === projectId),
            photos: all.photos.filter((p) => p.projectId === projectId),
          };
        } catch {
          return { ...EMPTY_QUEUE_STATE };
        }
      });
    },

    countPendingByOrgSlug(scope) {
      return serialize(async () => {
        if (
          !isNonEmptyString(scope.serverUrl) ||
          !isNonEmptyString(scope.orgSlug) ||
          !isNonEmptyString(scope.userId)
        ) {
          return 0;
        }
        try {
          const meta = await readMetaUnlocked();
          await cleanupStaleStageUnlocked(meta);
          if (
            !meta ||
            meta.serverUrl !== scope.serverUrl.trim() ||
            meta.orgSlug !== scope.orgSlug.trim() ||
            meta.userId !== scope.userId.trim()
          ) {
            return 0;
          }
          return typeof meta.count === 'number' && Number.isInteger(meta.count) && meta.count >= 0
            ? meta.count
            : 0;
        } catch {
          return 0;
        }
      });
    },

    enqueueCheckout(scope, input, deps, guard) {
      return serialize(async () => {
        if (!isScopeValid(scope)) return { ok: false, reason: 'invalid_scope' };
        if (!guardAllows(guard)) return { ok: false, reason: 'stale_epoch' };
        const currency = input.currency.trim().toUpperCase();
        if (
          !isValidUuid(input.projectId) ||
          !isValidUuid(input.assetId) ||
          !ALLOWED_CONDITION_SET.has(input.checkoutCondition) ||
          !isValidEquipmentCurrency(currency)
        ) {
          return { ok: false, reason: 'invalid_input' };
        }
        const validation = validateEquipmentCheckoutFormInput({
          requireAssetId: true,
          assetId: input.assetId,
          checkoutNumber: input.checkoutNumber,
          expectedReturnDate: input.expectedReturnDate ?? undefined,
          dailyRentalRate: input.dailyRentalRate ?? undefined,
          currency,
        });
        if (!validation.ok) return { ok: false, reason: 'invalid_input' };

        let current: EquipmentQueueState;
        try {
          current = await loadUnlocked(scope);
        } catch {
          return { ok: false, reason: 'storage_error' };
        }
        if (current.checkouts.length >= MAX_OFFLINE_EQUIPMENT_CHECKOUTS) {
          return { ok: false, reason: 'queue_full' };
        }

        const attachedPhotos: QueuedEquipmentDraftPhoto[] = [];
        const stagedMemory: Array<{ id: string; bytes: Uint8Array }> = [];
        const rawPhotos = (input.queuedPhotos ?? []).slice(
          0,
          MAX_OFFLINE_EQUIPMENT_PHOTOS_PER_DRAFT,
        );
        if (countQueuedPhotoBudget(current) + rawPhotos.length > MAX_OFFLINE_EQUIPMENT_PHOTOS) {
          return { ok: false, reason: 'queue_full' };
        }
        for (const p of rawPhotos) {
          if (!ALLOWED_PHOTO_KIND_SET.has(p.kind)) {
            return { ok: false, reason: 'invalid_input' };
          }
          const checked = validateEquipmentPhotoAsset(p.asset);
          if (!checked.ok) return { ok: false, reason: checked.reason };
          const photoId = createIdempotencyKey(deps.crypto);
          const cleanSha =
            typeof p.sha256 === 'string' && SHA256_RE.test(p.sha256.toLowerCase())
              ? p.sha256.toLowerCase()
              : null;
          attachedPhotos.push({
            id: photoId,
            kind: p.kind,
            caption: clipText(p.caption, EQUIPMENT_PHOTO_CAPTION_MAX),
            filename: checked.value.filename,
            mimeType: checked.value.mimeType,
            sizeBytes: checked.value.sizeBytes,
            uri: checked.value.uri,
            sha256: cleanSha,
          });
          if (checked.value.bytes && checked.value.bytes.byteLength > 0) {
            stagedMemory.push({ id: photoId, bytes: checked.value.bytes });
          }
        }

        const nowMs = (deps.now ?? Date.now)();
        let checkedOutAt: string | null;
        if (typeof input.checkedOutAt === 'string' && input.checkedOutAt.trim().length > 0) {
          const parsedCheckedOutAt = parseOptionalIsoInstant(input.checkedOutAt);
          if (!parsedCheckedOutAt) return { ok: false, reason: 'invalid_input' };
          checkedOutAt = parsedCheckedOutAt;
        } else {
          checkedOutAt = input.outcomeUnknown === true ? null : new Date(nowMs).toISOString();
        }
        const rawKey = input.idempotencyKey?.trim();
        const idempotencyKey =
          rawKey && UUID_RE.test(rawKey) ? rawKey : createIdempotencyKey(deps.crypto);
        const draft: QueuedEquipmentCheckoutDraft = {
          id: createIdempotencyKey(deps.crypto),
          idempotencyKey,
          projectId: input.projectId.trim(),
          projectName: clipText(input.projectName, 200),
          assetId: input.assetId.trim(),
          assetCode: clipText(input.assetCode, EQUIPMENT_ASSET_CODE_MAX),
          assetName: clipText(input.assetName, EQUIPMENT_ASSET_NAME_MAX),
          checkoutNumber: clipText(input.checkoutNumber, EQUIPMENT_CHECKOUT_NUMBER_MAX),
          custodianMemberId: clipNullableText(input.custodianMemberId, 80),
          custodianName: clipText(input.custodianName, EQUIPMENT_CHECKOUT_CUSTODIAN_NAME_MAX),
          checkedOutAt,
          expectedReturnDate:
            input.expectedReturnDate && isValidEquipmentLocalDate(input.expectedReturnDate)
              ? input.expectedReturnDate.trim()
              : null,
          checkoutCondition: input.checkoutCondition,
          dailyRentalRate:
            input.dailyRentalRate && input.dailyRentalRate.trim()
              ? input.dailyRentalRate.trim()
              : null,
          currency,
          checkoutNote: clipText(input.checkoutNote, EQUIPMENT_CHECKOUT_NOTE_MAX),
          queuedPhotos: attachedPhotos,
          syncStatus: 'pending',
          attempts: 0,
          serverAttempts: 0,
          nextRetryAt: null,
          retryable: true,
          outcomeUnknown: input.outcomeUnknown === true,
          firstSentAt: input.outcomeUnknown === true ? nowMs : null,
          lastErrorCode: null,
          lastErrorMessage: null,
          createdAt: nowMs,
          updatedAt: nowMs,
        };

        const nextState: EquipmentQueueState = {
          ...current,
          checkouts: [...current.checkouts, draft],
        };
        const writeOutcome = await writeUnlocked(scope, nextState, nowMs);
        if (writeOutcome !== 'ok') return { ok: false, reason: writeOutcome };
        for (const entry of stagedMemory) {
          memoryBytes.set(photoMemoryKey(scope, entry.id), entry.bytes);
        }
        notifyListeners();
        return { ok: true, draft, state: nextState };
      });
    },

    updateCheckoutDraft(scope, draftId, patch, deps, guard) {
      return serialize(async () => {
        if (!isScopeValid(scope) || !guardAllows(guard)) {
          return {
            ok: false,
            reason: 'invalid_scope',
            draft: null,
            state: { ...EMPTY_QUEUE_STATE },
          };
        }
        let current: EquipmentQueueState;
        try {
          current = await loadUnlocked(scope);
        } catch {
          return {
            ok: false,
            reason: 'storage_error',
            draft: null,
            state: { ...EMPTY_QUEUE_STATE },
          };
        }
        const idx = current.checkouts.findIndex((c) => c.id === draftId);
        if (idx === -1) {
          return { ok: false, reason: 'not_found', draft: null, state: current };
        }
        const existing = current.checkouts[idx]!;
        if (existing.syncStatus === 'syncing') {
          return { ok: false, reason: 'in_flight', draft: null, state: current };
        }

        const nextNumber =
          patch.checkoutNumber !== undefined
            ? clipText(patch.checkoutNumber, EQUIPMENT_CHECKOUT_NUMBER_MAX)
            : existing.checkoutNumber;
        const nextMemberId =
          patch.custodianMemberId !== undefined
            ? clipNullableText(patch.custodianMemberId, 80)
            : existing.custodianMemberId;
        const nextCustodianName =
          patch.custodianName !== undefined
            ? clipText(patch.custodianName, EQUIPMENT_CHECKOUT_CUSTODIAN_NAME_MAX)
            : existing.custodianName;
        const nextDateRaw =
          patch.expectedReturnDate !== undefined
            ? patch.expectedReturnDate
            : existing.expectedReturnDate;
        const nextExpectedDate = nextDateRaw ? nextDateRaw.trim() : null;
        const nextCondition = patch.checkoutCondition ?? existing.checkoutCondition;
        const nextCurrency =
          patch.currency !== undefined
            ? patch.currency.trim().toUpperCase()
            : existing.currency;
        const nextRateRaw =
          patch.dailyRentalRate !== undefined ? patch.dailyRentalRate : existing.dailyRentalRate;
        const nextRate = nextRateRaw && nextRateRaw.trim() ? nextRateRaw.trim() : null;
        const nextNote =
          patch.checkoutNote !== undefined
            ? clipText(patch.checkoutNote, EQUIPMENT_CHECKOUT_NOTE_MAX)
            : existing.checkoutNote;

        if (
          !ALLOWED_CONDITION_SET.has(nextCondition) ||
          !isValidEquipmentCurrency(nextCurrency)
        ) {
          return { ok: false, reason: 'invalid_input', draft: null, state: current };
        }
        const validation = validateEquipmentCheckoutFormInput({
          requireAssetId: false,
          checkoutNumber: nextNumber,
          expectedReturnDate: nextExpectedDate ?? undefined,
          dailyRentalRate: nextRate ?? undefined,
          currency: nextCurrency,
        });
        if (!validation.ok) {
          return { ok: false, reason: 'invalid_input', draft: null, state: current };
        }

        const payloadChanged =
          nextNumber !== existing.checkoutNumber ||
          nextMemberId !== existing.custodianMemberId ||
          nextCustodianName !== existing.custodianName ||
          nextExpectedDate !== existing.expectedReturnDate ||
          nextCondition !== existing.checkoutCondition ||
          nextRate !== existing.dailyRentalRate ||
          nextCurrency !== existing.currency ||
          nextNote !== existing.checkoutNote;

        if (payloadChanged && existing.outcomeUnknown) {
          return { ok: false, reason: 'outcome_unknown', draft: null, state: current };
        }

        const nowMs = (deps.now ?? Date.now)();
        const keyRotated = payloadChanged && existing.attempts > 0 && !existing.outcomeUnknown;
        const nextIdempotencyKey = keyRotated
          ? createIdempotencyKey(deps.crypto)
          : existing.idempotencyKey;

        const updatedDraft: QueuedEquipmentCheckoutDraft = {
          ...existing,
          idempotencyKey: nextIdempotencyKey,
          checkoutNumber: nextNumber,
          custodianMemberId: nextMemberId,
          custodianName: nextCustodianName,
          expectedReturnDate: nextExpectedDate,
          checkoutCondition: nextCondition,
          dailyRentalRate: nextRate,
          currency: nextCurrency,
          checkoutNote: nextNote,
          syncStatus: 'pending',
          attempts: payloadChanged ? 0 : existing.attempts,
          serverAttempts: payloadChanged ? 0 : existing.serverAttempts,
          nextRetryAt: null,
          retryable: true,
          outcomeUnknown: payloadChanged ? false : existing.outcomeUnknown,
          firstSentAt: keyRotated ? null : existing.firstSentAt,
          lastErrorCode: null,
          lastErrorMessage: null,
          updatedAt: nowMs,
        };

        const nextCheckouts = [...current.checkouts];
        nextCheckouts[idx] = updatedDraft;
        const nextState: EquipmentQueueState = {
          ...current,
          checkouts: nextCheckouts,
        };
        const writeOutcome = await writeUnlocked(scope, nextState, nowMs);
        if (writeOutcome !== 'ok') {
          return {
            ok: false,
            reason: writeOutcome === 'too_large' ? 'too_large' : 'storage_error',
            draft: null,
            state: current,
          };
        }
        notifyListeners();
        return { ok: true, draft: updatedDraft, state: nextState };
      });
    },

    removeCheckout(scope, draftId, guard, expected) {
      return serialize(async () => {
        if (!isScopeValid(scope) || !guardAllows(guard)) {
          return { ok: false, state: { ...EMPTY_QUEUE_STATE } };
        }
        let current: EquipmentQueueState;
        try {
          current = await loadUnlocked(scope);
        } catch {
          return { ok: false, state: { ...EMPTY_QUEUE_STATE } };
        }
        const target = current.checkouts.find((c) => c.id === draftId);
        if (!target) return { ok: true, state: current };
        if (expected) {
          if (
            target.idempotencyKey !== expected.idempotencyKey ||
            target.updatedAt !== expected.updatedAt
          ) {
            return { ok: false, state: current };
          }
        } else if (target.syncStatus === 'syncing') {
          return { ok: false, state: current };
        }
        const nextState: EquipmentQueueState = {
          ...current,
          checkouts: current.checkouts.filter((c) => c.id !== draftId),
        };
        const writeOutcome = await writeUnlocked(scope, nextState, Date.now());
        if (writeOutcome !== 'ok') return { ok: false, state: current };
        if (!expected) {
          for (const p of target.queuedPhotos) {
            memoryBytes.delete(photoMemoryKey(scope, p.id));
          }
        }
        inFlightIds.delete(draftId);
        editLeasedIds.delete(draftId);
        notifyListeners();
        return { ok: true, state: nextState };
      });
    },

    enqueueReturn(scope, input, deps, guard) {
      return serialize(async () => {
        if (!isScopeValid(scope)) return { ok: false, reason: 'invalid_scope' };
        if (!guardAllows(guard)) return { ok: false, reason: 'stale_epoch' };
        if (
          !isValidUuid(input.projectId) ||
          !isValidUuid(input.checkoutId) ||
          !isNonEmptyString(input.expectedUpdatedAt) ||
          !ALLOWED_OUTCOME_SET.has(input.outcome) ||
          !ALLOWED_CONDITION_SET.has(input.returnCondition) ||
          !ALLOWED_UPDATABLE_ASSET_STATUS_SET.has(input.nextAssetStatus) ||
          !Number.isInteger(input.rentalDays) ||
          input.rentalDays < 0 ||
          input.rentalDays > EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX
        ) {
          return { ok: false, reason: 'invalid_input' };
        }

        let current: EquipmentQueueState;
        try {
          current = await loadUnlocked(scope);
        } catch {
          return { ok: false, reason: 'storage_error' };
        }
        if (
          current.returns.some(
            (r) =>
              r.projectId.toLowerCase() === input.projectId.trim().toLowerCase() &&
              r.checkoutId.toLowerCase() === input.checkoutId.trim().toLowerCase(),
          )
        ) {
          return { ok: false, reason: 'duplicate_checkout' };
        }
        if (current.returns.length >= MAX_OFFLINE_EQUIPMENT_RETURNS) {
          return { ok: false, reason: 'queue_full' };
        }

        const attachedPhotos: QueuedEquipmentDraftPhoto[] = [];
        const stagedMemory: Array<{ id: string; bytes: Uint8Array }> = [];
        const rawPhotos = (input.queuedPhotos ?? []).slice(
          0,
          MAX_OFFLINE_EQUIPMENT_PHOTOS_PER_DRAFT,
        );
        if (countQueuedPhotoBudget(current) + rawPhotos.length > MAX_OFFLINE_EQUIPMENT_PHOTOS) {
          return { ok: false, reason: 'queue_full' };
        }
        for (const p of rawPhotos) {
          if (!ALLOWED_PHOTO_KIND_SET.has(p.kind)) {
            return { ok: false, reason: 'invalid_input' };
          }
          const checked = validateEquipmentPhotoAsset(p.asset);
          if (!checked.ok) return { ok: false, reason: checked.reason };
          const photoId = createIdempotencyKey(deps.crypto);
          const cleanSha =
            typeof p.sha256 === 'string' && SHA256_RE.test(p.sha256.toLowerCase())
              ? p.sha256.toLowerCase()
              : null;
          attachedPhotos.push({
            id: photoId,
            kind: p.kind,
            caption: clipText(p.caption, EQUIPMENT_PHOTO_CAPTION_MAX),
            filename: checked.value.filename,
            mimeType: checked.value.mimeType,
            sizeBytes: checked.value.sizeBytes,
            uri: checked.value.uri,
            sha256: cleanSha,
          });
          if (checked.value.bytes && checked.value.bytes.byteLength > 0) {
            stagedMemory.push({ id: photoId, bytes: checked.value.bytes });
          }
        }

        const nowMs = (deps.now ?? Date.now)();
        const rawKey = input.idempotencyKey?.trim();
        const idempotencyKey =
          rawKey && UUID_RE.test(rawKey) ? rawKey : createIdempotencyKey(deps.crypto);
        const recordExpense = input.recordExpense === true;

        const item: QueuedEquipmentReturnUpdate = {
          id: createIdempotencyKey(deps.crypto),
          idempotencyKey,
          projectId: input.projectId.trim(),
          checkoutId: input.checkoutId.trim(),
          checkoutNumber: clipText(input.checkoutNumber, EQUIPMENT_CHECKOUT_NUMBER_MAX),
          assetName: clipText(input.assetName, EQUIPMENT_ASSET_NAME_MAX),
          expectedUpdatedAt: input.expectedUpdatedAt.trim().slice(0, 64),
          outcome: input.outcome,
          returnedAt:
            typeof input.returnedAt === 'string' && input.returnedAt.trim().length > 0
              ? input.returnedAt.trim().slice(0, 64)
              : input.outcomeUnknown === true
                ? null
                : new Date(nowMs).toISOString(),
          returnCondition: input.returnCondition,
          rentalDays: input.rentalDays,
          nextAssetStatus: input.nextAssetStatus,
          returnNote: clipText(input.returnNote, EQUIPMENT_CHECKOUT_RETURN_NOTE_MAX),
          recordExpense,
          expenseBillable: recordExpense && input.expenseBillable === true,
          queuedPhotos: attachedPhotos,
          syncStatus: 'pending',
          attempts: 0,
          serverAttempts: 0,
          nextRetryAt: null,
          retryable: true,
          outcomeUnknown: input.outcomeUnknown === true,
          firstSentAt: input.outcomeUnknown === true ? nowMs : null,
          lastErrorCode: null,
          lastErrorMessage: null,
          createdAt: nowMs,
          updatedAt: nowMs,
        };

        const nextState: EquipmentQueueState = {
          ...current,
          returns: [...current.returns, item],
        };
        const writeOutcome = await writeUnlocked(scope, nextState, nowMs);
        if (writeOutcome !== 'ok') return { ok: false, reason: writeOutcome };
        for (const entry of stagedMemory) {
          memoryBytes.set(photoMemoryKey(scope, entry.id), entry.bytes);
        }
        notifyListeners();
        return { ok: true, item, state: nextState };
      });
    },

    removeReturn(scope, returnId, guard, expected) {
      return serialize(async () => {
        if (!isScopeValid(scope) || !guardAllows(guard)) {
          return { ok: false, state: { ...EMPTY_QUEUE_STATE } };
        }
        let current: EquipmentQueueState;
        try {
          current = await loadUnlocked(scope);
        } catch {
          return { ok: false, state: { ...EMPTY_QUEUE_STATE } };
        }
        const target = current.returns.find((r) => r.id === returnId);
        if (!target) return { ok: true, state: current };
        if (expected) {
          if (
            target.idempotencyKey !== expected.idempotencyKey ||
            target.updatedAt !== expected.updatedAt
          ) {
            return { ok: false, state: current };
          }
        } else if (target.syncStatus === 'syncing') {
          return { ok: false, state: current };
        }
        const nextState: EquipmentQueueState = {
          ...current,
          returns: current.returns.filter((r) => r.id !== returnId),
        };
        const writeOutcome = await writeUnlocked(scope, nextState, Date.now());
        if (writeOutcome !== 'ok') return { ok: false, state: current };
        if (!expected) {
          for (const p of target.queuedPhotos) {
            memoryBytes.delete(photoMemoryKey(scope, p.id));
          }
        }
        inFlightIds.delete(returnId);
        notifyListeners();
        return { ok: true, state: nextState };
      });
    },

    enqueuePhoto(scope, input, deps, guard) {
      return serialize(async () => {
        if (!isScopeValid(scope)) return { ok: false, reason: 'invalid_scope' };
        if (!guardAllows(guard)) return { ok: false, reason: 'stale_epoch' };
        if (
          !isValidUuid(input.projectId) ||
          !isValidUuid(input.checkoutId) ||
          !ALLOWED_PHOTO_KIND_SET.has(input.kind)
        ) {
          return { ok: false, reason: 'invalid_input' };
        }
        const checked = validateEquipmentPhotoAsset(input.asset);
        if (!checked.ok) return { ok: false, reason: checked.reason };

        let current: EquipmentQueueState;
        try {
          current = await loadUnlocked(scope);
        } catch {
          return { ok: false, reason: 'storage_error' };
        }

        const cleanProjectId = input.projectId.trim().toLowerCase();
        const cleanCheckoutId = input.checkoutId.trim().toLowerCase();
        const cleanSha =
          typeof input.sha256 === 'string' && SHA256_RE.test(input.sha256.toLowerCase())
            ? input.sha256.toLowerCase()
            : null;

        if (cleanSha) {
          const existing = current.photos.find(
            (p) =>
              p.projectId.toLowerCase() === cleanProjectId &&
              p.checkoutId.toLowerCase() === cleanCheckoutId &&
              p.sha256 === cleanSha &&
              p.sizeBytes === checked.value.sizeBytes &&
              !(p.syncStatus === 'failed' && !p.retryable),
          );
          if (existing) {
            return { ok: true, photo: existing, state: current, deduplicated: true };
          }
        }

        const activeQueuedForCheckout = current.photos.filter(
          (p) =>
            p.projectId.toLowerCase() === cleanProjectId &&
            p.checkoutId.toLowerCase() === cleanCheckoutId &&
            !(p.syncStatus === 'failed' && !p.retryable),
        ).length;
        const serverCount = Math.max(0, Math.trunc(input.existingServerPhotoCount ?? 0));
        if (serverCount + activeQueuedForCheckout >= EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT) {
          return { ok: false, reason: 'photo_limit' };
        }
        if (countQueuedPhotoBudget(current) >= MAX_OFFLINE_EQUIPMENT_PHOTOS) {
          return { ok: false, reason: 'queue_full' };
        }

        const nowMs = (deps.now ?? Date.now)();
        const rawPhotoId = input.id?.trim();
        const photoId =
          rawPhotoId && UUID_RE.test(rawPhotoId) ? rawPhotoId : createIdempotencyKey(deps.crypto);
        const photo: QueuedEquipmentPhotoUpload = {
          id: photoId,
          projectId: cleanProjectId,
          checkoutId: cleanCheckoutId,
          kind: input.kind,
          caption: clipText(input.caption, EQUIPMENT_PHOTO_CAPTION_MAX),
          filename: checked.value.filename,
          mimeType: checked.value.mimeType,
          sizeBytes: checked.value.sizeBytes,
          uri: checked.value.uri,
          sha256: cleanSha,
          ambiguousUpload: input.ambiguousUpload === true,
          syncStatus: 'pending',
          attempts: 0,
          serverAttempts: 0,
          nextRetryAt: null,
          retryable: true,
          lastErrorCode: null,
          lastErrorMessage: null,
          createdAt: nowMs,
          updatedAt: nowMs,
        };

        const nextState: EquipmentQueueState = {
          ...current,
          photos: [...current.photos, photo],
        };
        const writeOutcome = await writeUnlocked(scope, nextState, nowMs);
        if (writeOutcome !== 'ok') return { ok: false, reason: writeOutcome };
        if (checked.value.bytes && checked.value.bytes.byteLength > 0) {
          memoryBytes.set(photoMemoryKey(scope, photo.id), checked.value.bytes);
        }
        notifyListeners();
        return { ok: true, photo, state: nextState, deduplicated: false };
      });
    },

    removePhoto(scope, photoId, guard, expected) {
      return serialize(async () => {
        if (!isScopeValid(scope) || !guardAllows(guard)) {
          return { ok: false, state: { ...EMPTY_QUEUE_STATE } };
        }
        let current: EquipmentQueueState;
        try {
          current = await loadUnlocked(scope);
        } catch {
          return { ok: false, state: { ...EMPTY_QUEUE_STATE } };
        }
        const target = current.photos.find((p) => p.id === photoId);
        if (!target) return { ok: true, state: current };
        if (expected) {
          if (target.updatedAt !== expected.updatedAt) {
            return { ok: false, state: current };
          }
        } else if (target.syncStatus === 'syncing') {
          return { ok: false, state: current };
        }
        const nextState: EquipmentQueueState = {
          ...current,
          photos: current.photos.filter((p) => p.id !== photoId),
        };
        const writeOutcome = await writeUnlocked(scope, nextState, Date.now());
        if (writeOutcome !== 'ok') return { ok: false, state: current };
        memoryBytes.delete(photoMemoryKey(scope, photoId));
        inFlightIds.delete(photoId);
        notifyListeners();
        return { ok: true, state: nextState };
      });
    },

    update(scope, updater, guard) {
      return serialize(async () => {
        if (!isScopeValid(scope) || !guardAllows(guard)) {
          return { saved: false, state: { ...EMPTY_QUEUE_STATE } };
        }
        let current: EquipmentQueueState;
        try {
          current = await loadUnlocked(scope);
        } catch {
          return { saved: false, state: { ...EMPTY_QUEUE_STATE } };
        }
        const result = updater(current);
        if (!result.write) {
          return { saved: false, state: result.state };
        }
        const writeOutcome = await writeUnlocked(scope, result.state, Date.now());
        if (writeOutcome === 'ok') {
          const nextInFlight = new Set<string>();
          for (const c of result.state.checkouts) {
            if (c.syncStatus === 'syncing') nextInFlight.add(c.id);
          }
          for (const r of result.state.returns) {
            if (r.syncStatus === 'syncing') nextInFlight.add(r.id);
          }
          for (const p of result.state.photos) {
            if (p.syncStatus === 'syncing') nextInFlight.add(p.id);
          }
          inFlightIds.clear();
          for (const id of nextInFlight) inFlightIds.add(id);
          notifyListeners();
        }
        return {
          saved: writeOutcome === 'ok',
          state: writeOutcome === 'ok' ? result.state : current,
        };
      });
    },

    putMemoryBytes(scope, photoId, bytes) {
      if (!isNonEmptyString(photoId) || bytes.byteLength === 0) return;
      memoryBytes.set(photoMemoryKey(scope, photoId), bytes);
    },

    getMemoryBytes(scope, photoId) {
      if (!isNonEmptyString(photoId)) return null;
      return memoryBytes.get(photoMemoryKey(scope, photoId)) ?? null;
    },

    deleteMemoryBytes(scope, photoId) {
      if (!isNonEmptyString(photoId)) return;
      memoryBytes.delete(photoMemoryKey(scope, photoId));
    },

    clearScope(scope) {
      return serialize(async () => {
        clearMemoryForScope(scope);
        const rawMeta = await readJsonBestEffort(QUEUE_META_KEY);
        const meta = isEquipmentQueueMeta(rawMeta) ? rawMeta : null;
        if (
          meta &&
          meta.serverUrl === scope.serverUrl.trim() &&
          meta.orgId === scope.orgId.trim() &&
          meta.userId === scope.userId.trim()
        ) {
          queueEpoch += 1;
          await clearUnlocked();
          notifyListeners();
        }
      });
    },

    clear() {
      queueEpoch += 1;
      return serialize(async () => {
        await clearUnlocked();
        notifyListeners();
      });
    },
  };
  equipmentQueueInFlightRegistry.set(api, inFlightIds);
  equipmentQueueNotifyRegistry.set(api, notifyListeners);
  return api;
}

// ---------------------------------------------------------------------------
// Authenticated Condition Photo Upload & Preview Download (Zero URL Tokens)
// ---------------------------------------------------------------------------

const CANONICAL_MIME_EXT: Record<EquipmentPhotoAllowedMime, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

export function buildEquipmentPhotoUploadHeaderFilename(
  rawFilename: string,
  mimeType: EquipmentPhotoAllowedMime,
  itemId: string,
): string {
  const canonicalExt = CANONICAL_MIME_EXT[mimeType] ?? 'jpg';
  const ascii = sanitizeHeaderFilename(rawFilename);
  const dot = ascii.lastIndexOf('.');
  const strippedBase = (dot > 0 ? ascii.slice(0, dot) : ascii)
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  const token = itemId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || 'item';
  const suffix = `-${token}`;
  const maxBaseLen = 100 - suffix.length - canonicalExt.length - 1;
  let base = (strippedBase || 'anh-thiet-bi')
    .slice(0, Math.max(1, maxBaseLen))
    .replace(/[-.]+$/g, '');
  if (!base) base = 'anh-thiet-bi';
  if (!base.toLowerCase().endsWith(suffix)) {
    base = `${base}${suffix}`;
  }
  return `${base}.${canonicalExt}`;
}

export interface EquipmentPhotoPreviewData {
  photoId: string;
  mimeType: EquipmentPhotoAllowedMime;
  dataUri: string;
  sizeBytes: number;
}

export interface EquipmentPhotoPreviewCacheEntry {
  status: 'loading' | 'loaded' | 'error';
  dataUri?: string | undefined;
  mimeType?: EquipmentPhotoAllowedMime | undefined;
  errorCode?: string | null | undefined;
  touchedAt: number;
}

export function evictEquipmentPhotoPreviewsOverBudget(
  cache: Readonly<Record<string, EquipmentPhotoPreviewCacheEntry>>,
  keepIds: ReadonlySet<string>,
  maxEntries: number = MAX_EQUIPMENT_PHOTO_PREVIEW_CACHE,
): Record<string, EquipmentPhotoPreviewCacheEntry> {
  const entries = Object.entries(cache);
  if (entries.length <= maxEntries) return { ...cache };
  const sorted = [...entries].sort((a, b) => a[1].touchedAt - b[1].touchedAt);
  const next: Record<string, EquipmentPhotoPreviewCacheEntry> = { ...cache };
  let size = entries.length;
  for (const [id] of sorted) {
    if (size <= maxEntries) break;
    if (keepIds.has(id)) continue;
    delete next[id];
    size -= 1;
  }
  return next;
}

async function parseHttpProblem(
  response: Response,
): Promise<{ code: string | null; message: string | null }> {
  try {
    const raw: unknown = await response.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { code: null, message: null };
    }
    const obj = raw as Record<string, unknown>;
    const code = typeof obj.code === 'string' && obj.code.trim() ? obj.code.trim() : null;
    const message =
      typeof obj.detail === 'string' && obj.detail.trim()
        ? obj.detail.trim()
        : typeof obj.message === 'string' && obj.message.trim()
          ? obj.message.trim()
          : typeof obj.title === 'string' && obj.title.trim()
            ? obj.title.trim()
            : null;
    return { code, message };
  } catch {
    return { code: null, message: null };
  }
}

function parseRetryAfterSeconds(response: Response): number | null {
  const raw = response.headers.get('retry-after');
  if (!raw) return null;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.ceil(parsed);
}

function parseUploadedEquipmentPhotoResponse(raw: unknown): EquipmentPhotoItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const root = raw as Record<string, unknown>;
  const p = root.photo;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const obj = p as Record<string, unknown>;
  if (
    typeof obj.id !== 'string' ||
    typeof obj.projectId !== 'string' ||
    typeof obj.checkoutId !== 'string' ||
    typeof obj.kind !== 'string' ||
    !ALLOWED_PHOTO_KIND_SET.has(obj.kind) ||
    typeof obj.storageKey !== 'string' ||
    typeof obj.mimeType !== 'string' ||
    !ALLOWED_MIME_SET.has(obj.mimeType) ||
    typeof obj.byteSize !== 'number' ||
    typeof obj.sha256 !== 'string' ||
    typeof obj.createdBy !== 'string' ||
    typeof obj.createdAt !== 'string'
  ) {
    return null;
  }
  return {
    id: obj.id,
    projectId: obj.projectId,
    checkoutId: obj.checkoutId,
    kind: obj.kind as EquipmentPhotoKind,
    storageKey: obj.storageKey,
    filename: typeof obj.filename === 'string' ? obj.filename : '',
    mimeType: obj.mimeType as EquipmentPhotoAllowedMime,
    byteSize: obj.byteSize,
    sha256: obj.sha256,
    caption: typeof obj.caption === 'string' ? obj.caption : '',
    createdBy: obj.createdBy,
    createdByName: typeof obj.createdByName === 'string' ? obj.createdByName : null,
    createdAt: obj.createdAt,
  };
}

/**
 * Fetches an equipment condition photo strictly with Bearer + org headers (zero URL tokens)
 * from `GET /api/projects/equipment-checkouts/photos/:id`, validates JPEG/PNG/WebP MIME &
 * magic bytes, and returns an in-memory base64 data URI for safe thumbnail/full-screen preview.
 */
export async function fetchProjectEquipmentPhotoPreviewOnServer(
  input: {
    serverUrl: string;
    orgSlug: string;
    photoId: string;
    signal?: AbortSignal;
  },
  deps: {
    fetchFn?: typeof fetch;
    getAccessToken: () => Promise<string | null>;
    onKernelError?: (error: unknown) => void;
  },
): Promise<EquipmentActionOutcome<EquipmentPhotoPreviewData>> {
  const origin = normalizeServerUrl(input.serverUrl);
  if (!origin || !isValidOrgSlug(input.orgSlug) || !isValidUuid(input.photoId)) {
    return { ok: false, kind: 'validation', code: 'INVALID_TARGET', message: null };
  }

  let accessToken: string | null;
  try {
    accessToken = await deps.getAccessToken();
  } catch {
    return { ok: false, kind: 'offline', code: 'NO_TOKEN', message: null };
  }
  if (!accessToken) {
    return { ok: false, kind: 'offline', code: 'NO_TOKEN', message: null };
  }

  const url = `${origin}/api/projects/equipment-checkouts/photos/${encodeURIComponent(input.photoId)}`;
  const headers = requestHeaders(accessToken, input.orgSlug);
  const fetchFn = deps.fetchFn ?? fetch;

  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (!response.ok) {
      const problem = await parseHttpProblem(response);
      const synthetic = Object.assign(new Error(problem.message ?? `HTTP_${response.status}`), {
        status: response.status,
        code: problem.code ?? `HTTP_${response.status}`,
      });
      return { ok: false, ...classifyEquipmentError(synthetic, deps.onKernelError) };
    }

    const declaredMime = normalizeReceiptMimeType(response.headers.get('content-type'));
    if (!declaredMime || !isAllowedEquipmentPhotoMime(declaredMime)) {
      return { ok: false, kind: 'validation', code: 'UNSUPPORTED_FILE_TYPE', message: null };
    }

    const rawLength = response.headers.get('content-length');
    if (rawLength) {
      const parsedLen = Number(rawLength.trim());
      if (Number.isFinite(parsedLen) && parsedLen > EQUIPMENT_PHOTO_MAX_BYTES) {
        return { ok: false, kind: 'validation', code: 'INVALID_PREVIEW_SIZE', message: null };
      }
    }

    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength === 0 || bytes.byteLength > EQUIPMENT_PHOTO_MAX_BYTES) {
      return { ok: false, kind: 'validation', code: 'INVALID_PREVIEW_SIZE', message: null };
    }

    const sniffed = sniffReceiptBytes(bytes);
    if (!sniffed || !isAllowedEquipmentPhotoMime(sniffed) || sniffed !== declaredMime) {
      return { ok: false, kind: 'validation', code: 'UNSUPPORTED_FILE_TYPE', message: null };
    }

    const base64 = encodeBytesToBase64Chunked(bytes);
    return {
      ok: true,
      value: {
        photoId: input.photoId,
        mimeType: sniffed,
        dataUri: `data:${sniffed};base64,${base64}`,
        sizeBytes: bytes.byteLength,
      },
    };
  } catch (error) {
    return { ok: false, ...classifyEquipmentError(error, deps.onKernelError) };
  }
}

export type SingleEquipmentPhotoUploadOutcome =
  | {
      ok: true;
      photo: EquipmentPhotoItem;
      reconciledDuplicate: boolean;
      sha256: string;
    }
  | {
      ok: false;
      kind: 'auth' | 'mfa' | 'transient' | 'permanent';
      code: string | null;
      message: string | null;
      retryAfterSeconds: number | null;
      ambiguous: boolean;
    };

export interface EquipmentPhotoUploadDeps {
  fetchFn?: typeof fetch;
  getAccessToken: () => Promise<string | null>;
  blobPort: ReceiptBlobPort;
  crypto: CryptoPort;
  client?: Pick<EquipmentClient['projects']['equipmentCheckouts'], 'get'> | undefined;
  onKernelError?: (error: unknown) => void;
}

async function resolveQueuedPhotoBytes(
  item: QueuedEquipmentPhotoUpload,
  memoryBytes: Uint8Array | null,
  blobPort: ReceiptBlobPort,
): Promise<
  | { ok: true; bytes: Uint8Array; mimeType: EquipmentPhotoAllowedMime }
  | { ok: false; code: string }
> {
  let bytes: Uint8Array;
  if (memoryBytes && memoryBytes.byteLength > 0) {
    bytes = memoryBytes;
  } else {
    if (!item.uri || !isSafeLocalReceiptUri(item.uri)) {
      return { ok: false, code: 'LOCAL_FILE_MISSING' };
    }
    try {
      bytes = await blobPort.readBytes(item.uri);
    } catch {
      return { ok: false, code: 'LOCAL_FILE_UNREADABLE' };
    }
  }
  if (bytes.byteLength === 0) return { ok: false, code: 'EMPTY_FILE' };
  if (bytes.byteLength > EQUIPMENT_PHOTO_MAX_BYTES) return { ok: false, code: 'TOO_LARGE' };
  const sniffed = sniffReceiptBytes(bytes);
  if (!sniffed || !ALLOWED_MIME_SET.has(sniffed)) {
    return { ok: false, code: 'UNSUPPORTED_FILE_TYPE' };
  }
  return { ok: true, bytes, mimeType: sniffed as EquipmentPhotoAllowedMime };
}

function findMatchingEquipmentPhoto(
  photos: readonly EquipmentPhotoItem[],
  sha256: string,
  sizeBytes: number,
  ctx: {
    createdBy: string;
    filename: string;
    kind: EquipmentPhotoKind;
    mimeType: EquipmentPhotoAllowedMime;
    caption: string;
    minCreatedAtMs: number;
  },
): EquipmentPhotoItem | null {
  const normSha = sha256.trim().toLowerCase();
  const expectedName = ctx.filename.trim();
  const expectedCaption = ctx.caption.trim();
  const expectedUser = ctx.createdBy.trim().toLowerCase();

  for (const photo of photos) {
    if (photo.createdBy.trim().toLowerCase() !== expectedUser) continue;
    if (photo.filename.trim() !== expectedName) continue;
    if (photo.kind !== ctx.kind) continue;
    if (photo.mimeType !== ctx.mimeType) continue;
    if (photo.caption.trim() !== expectedCaption) continue;
    if (
      normSha &&
      photo.sha256.toLowerCase() === normSha &&
      photo.byteSize === sizeBytes
    ) {
      return photo;
    }
    if (photo.byteSize > sizeBytes + 256) continue;
    const createdMs = Date.parse(photo.createdAt);
    if (Number.isFinite(createdMs) && createdMs < ctx.minCreatedAtMs - 60_000) continue;
    return photo;
  }
  return null;
}

/**
 * Uploads one queued equipment condition photo to
 * `POST /api/projects/:projectId/equipment-checkouts/:checkoutId/photos` using raw binary bytes +
 * `x-file-name`, `x-equipment-photo-kind`, `x-equipment-photo-caption`, and Bearer + org headers.
 * Reconciles `ambiguousUpload` retries against `projects.equipmentCheckouts.get` to avoid duplicates.
 */
export async function uploadSingleEquipmentPhoto(
  deps: EquipmentPhotoUploadDeps,
  input: {
    scope: EquipmentQueueScope;
    item: QueuedEquipmentPhotoUpload;
    memoryBytes: Uint8Array | null;
  },
): Promise<SingleEquipmentPhotoUploadOutcome> {
  const origin = normalizeServerUrl(input.scope.serverUrl);
  if (!origin) {
    return {
      ok: false,
      kind: 'permanent',
      code: 'INVALID_SERVER',
      message: null,
      retryAfterSeconds: null,
      ambiguous: false,
    };
  }

  let token: string | null;
  try {
    token = await deps.getAccessToken();
  } catch {
    return {
      ok: false,
      kind: 'transient',
      code: 'NO_TOKEN',
      message: null,
      retryAfterSeconds: null,
      ambiguous: false,
    };
  }
  if (!token) {
    return {
      ok: false,
      kind: 'transient',
      code: 'NO_TOKEN',
      message: null,
      retryAfterSeconds: null,
      ambiguous: false,
    };
  }

  const loaded = await resolveQueuedPhotoBytes(input.item, input.memoryBytes, deps.blobPort);
  if (!loaded.ok) {
    return {
      ok: false,
      kind: 'permanent',
      code: loaded.code,
      message: null,
      retryAfterSeconds: null,
      ambiguous: false,
    };
  }

  const sha256 = await computeBytesSha256Hex(deps.crypto, loaded.bytes);
  const expectedSha = input.item.sha256?.trim().toLowerCase() ?? '';
  if (expectedSha && sha256.toLowerCase() !== expectedSha) {
    return {
      ok: false,
      kind: 'permanent',
      code: 'LOCAL_FILE_INTEGRITY_MISMATCH',
      message: null,
      retryAfterSeconds: null,
      ambiguous: false,
    };
  }

  const uploadHeaderFilename = buildEquipmentPhotoUploadHeaderFilename(
    input.item.filename,
    loaded.mimeType,
    input.item.id,
  );

  if (input.item.ambiguousUpload && deps.client) {
    try {
      const detail = await deps.client.get({
        projectId: input.item.projectId,
        checkoutId: input.item.checkoutId,
      });
      const existing = findMatchingEquipmentPhoto(detail.photos, sha256, loaded.bytes.byteLength, {
        createdBy: input.scope.userId,
        filename: uploadHeaderFilename,
        kind: input.item.kind,
        mimeType: loaded.mimeType,
        caption: input.item.caption,
        minCreatedAtMs: input.item.createdAt,
      });
      if (existing) {
        return { ok: true, photo: existing, reconciledDuplicate: true, sha256 };
      }
      if (detail.photos.length >= EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT) {
        return {
          ok: false,
          kind: 'permanent',
          code: 'PROJECT_EQUIPMENT_PHOTO_LIMIT',
          message: null,
          retryAfterSeconds: null,
          ambiguous: false,
        };
      }
    } catch (error) {
      const classified = classifyEquipmentError(error, deps.onKernelError);
      if (classified.kind === 'auth') {
        return {
          ok: false,
          kind: 'auth',
          code: classified.code,
          message: classified.message,
          retryAfterSeconds: null,
          ambiguous: true,
        };
      }
      if (classified.kind === 'mfa') {
        return {
          ok: false,
          kind: 'mfa',
          code: classified.code,
          message: classified.message,
          retryAfterSeconds: null,
          ambiguous: true,
        };
      }
      const isPerm =
        classified.kind === 'forbidden' ||
        classified.kind === 'not-found' ||
        classified.kind === 'locked' ||
        classified.kind === 'module-disabled';
      return {
        ok: false,
        kind: isPerm ? 'permanent' : 'transient',
        code: classified.code ?? 'RECONCILE_FAILED',
        message: classified.message,
        retryAfterSeconds: null,
        ambiguous: !isPerm,
      };
    }
  }

  const uploadUrl = `${origin}/api/projects/${encodeURIComponent(input.item.projectId)}/equipment-checkouts/${encodeURIComponent(input.item.checkoutId)}/photos`;
  const headers: Record<string, string> = {
    ...requestHeaders(token, input.scope.orgSlug),
    'content-type': loaded.mimeType,
    'x-file-name': uploadHeaderFilename,
    'x-equipment-photo-kind': input.item.kind,
  };
  const trimmedCaption = input.item.caption.trim();
  if (trimmedCaption) {
    headers['x-equipment-photo-caption'] = encodeURIComponent(trimmedCaption);
  }

  const bodyCopy = new Uint8Array(loaded.bytes.byteLength);
  bodyCopy.set(loaded.bytes);

  const fetchFn = deps.fetchFn ?? fetch;
  try {
    const response = await fetchFn(uploadUrl, {
      method: 'POST',
      headers,
      body: bodyCopy,
      credentials: 'omit',
      redirect: 'error',
    });
    if (!response.ok) {
      const body = await parseHttpProblem(response);
      const retryAfter = parseRetryAfterSeconds(response);
      const synthetic = Object.assign(new Error(body.message ?? `HTTP_${response.status}`), {
        status: response.status,
        code: body.code ?? `HTTP_${response.status}`,
      });
      if (isMfaRequired(synthetic) || isStepUpRequired(synthetic)) {
        deps.onKernelError?.(synthetic);
        return {
          ok: false,
          kind: 'mfa',
          code: body.code ?? 'MFA_REQUIRED',
          message: body.message,
          retryAfterSeconds: null,
          ambiguous: false,
        };
      }
      if (isUnauthenticated(synthetic) || isOrgAccessRevoked(synthetic) || response.status === 401) {
        deps.onKernelError?.(synthetic);
        return {
          ok: false,
          kind: 'auth',
          code: body.code ?? 'UNAUTHORIZED',
          message: body.message,
          retryAfterSeconds: null,
          ambiguous: false,
        };
      }
      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        return {
          ok: false,
          kind: 'transient',
          code: body.code ?? `HTTP_${response.status}`,
          message: body.message,
          retryAfterSeconds: retryAfter,
          ambiguous: response.status >= 500 || response.status === 408,
        };
      }
      return {
        ok: false,
        kind: 'permanent',
        code: body.code ?? `HTTP_${response.status}`,
        message: body.message,
        retryAfterSeconds: null,
        ambiguous: false,
      };
    }

    const json: unknown = await response.json();
    const parsedPhoto = parseUploadedEquipmentPhotoResponse(json);
    if (!parsedPhoto) {
      return {
        ok: false,
        kind: 'transient',
        code: 'INVALID_UPLOAD_RESPONSE',
        message: null,
        retryAfterSeconds: null,
        ambiguous: true,
      };
    }
    return {
      ok: true,
      photo: parsedPhoto,
      reconciledDuplicate: false,
      sha256,
    };
  } catch (error) {
    const classified = classifyEquipmentError(error, deps.onKernelError);
    return {
      ok: false,
      kind: 'transient',
      code: classified.kind === 'offline' ? 'NETWORK_ERROR' : (classified.code ?? 'NETWORK_ERROR'),
      message: classified.message,
      retryAfterSeconds: null,
      ambiguous: true,
    };
  }
}

// ---------------------------------------------------------------------------
// Single-Flight Idempotent FIFO Queue Flush (Check-Outs -> Returns -> Photos)
// ---------------------------------------------------------------------------

export interface FlushEquipmentQueueParams {
  queue: TeamworkEquipmentQueue;
  scope: EquipmentQueueScope;
  projectId?: string | undefined;
  client: EquipmentClient;
  getAccessToken?: () => Promise<string | null>;
  blobPort?: ReceiptBlobPort;
  crypto?: CryptoPort;
  fetchFn?: typeof fetch;
  now?: () => number;
  forceRetry?: boolean;
  isScopeStillActive?: () => boolean;
  onKernelError?: (error: unknown) => void;
}

export interface FlushEquipmentQueueResult {
  syncedCheckoutCount: number;
  syncedReturnCount: number;
  syncedPhotoCount: number;
  syncedCount: number;
  syncedCheckouts: EquipmentCheckoutView[];
  uploadedPhotos: EquipmentPhotoItem[];
  lastSummary: EquipmentCheckoutSummary | null;
  remainingCount: number;
  stoppedReason:
    | 'done'
    | 'empty'
    | 'busy'
    | 'offline'
    | 'auth'
    | 'mfa'
    | 'stale'
    | 'module_off'
    | 'storage_error';
  state: EquipmentQueueState;
}

const activeEquipmentQueueFlushes = new WeakMap<TeamworkEquipmentQueue, Set<string>>();

function remainingForProject(state: EquipmentQueueState, projectId?: string): number {
  if (!projectId) return countEquipmentQueueItems(state);
  return (
    state.checkouts.filter((c) => c.projectId === projectId).length +
    state.returns.filter((r) => r.projectId === projectId).length +
    state.photos.filter((p) => p.projectId === projectId).length
  );
}

function promoteDraftPhotos(
  draftPhotos: readonly QueuedEquipmentDraftPhoto[],
  projectId: string,
  checkoutId: string,
  nowMs: number,
): QueuedEquipmentPhotoUpload[] {
  return draftPhotos.map((p) => ({
    id: p.id,
    projectId,
    checkoutId,
    kind: p.kind,
    caption: p.caption,
    filename: p.filename,
    mimeType: p.mimeType,
    sizeBytes: p.sizeBytes,
    uri: p.uri,
    sha256: p.sha256,
    ambiguousUpload: false,
    syncStatus: 'pending',
    attempts: 0,
    serverAttempts: 0,
    nextRetryAt: null,
    retryable: true,
    lastErrorCode: null,
    lastErrorMessage: null,
    createdAt: nowMs,
    updatedAt: nowMs,
  }));
}

export async function flushEquipmentQueue(
  params: FlushEquipmentQueueParams,
): Promise<FlushEquipmentQueueResult> {
  const {
    queue,
    scope,
    projectId,
    client,
    getAccessToken,
    blobPort,
    crypto,
    fetchFn,
    now = Date.now,
    forceRetry = false,
    isScopeStillActive,
    onKernelError,
  } = params;

  const scopeLockKey = `${scope.serverUrl}|${scope.orgId}|${scope.userId}`;
  let activeSet = activeEquipmentQueueFlushes.get(queue);
  if (!activeSet) {
    activeSet = new Set();
    activeEquipmentQueueFlushes.set(queue, activeSet);
  }
  if (activeSet.has(scopeLockKey)) {
    const current = await queue.load(scope);
    return {
      syncedCheckoutCount: 0,
      syncedReturnCount: 0,
      syncedPhotoCount: 0,
      syncedCount: 0,
      syncedCheckouts: [],
      uploadedPhotos: [],
      lastSummary: null,
      remainingCount: remainingForProject(current, projectId),
      stoppedReason: 'busy',
      state: current,
    };
  }

  activeSet.add(scopeLockKey);
  const startEpoch = queue.epoch();
  const guard: EquipmentQueueWriteGuard = {
    expectedEpoch: startEpoch,
    ...(isScopeStillActive ? { isScopeStillActive } : {}),
  };

  const syncedCheckouts: EquipmentCheckoutView[] = [];
  let syncedCheckoutCount = 0;
  let syncedReturnCount = 0;
  const uploadedPhotos: EquipmentPhotoItem[] = [];
  let lastSummary: EquipmentCheckoutSummary | null = null;
  let stoppedReason: FlushEquipmentQueueResult['stoppedReason'] = 'done';

  try {
    let state = await queue.load(scope);
    if (remainingForProject(state, projectId) === 0) {
      return {
        syncedCheckoutCount: 0,
        syncedReturnCount: 0,
        syncedPhotoCount: 0,
        syncedCount: 0,
        syncedCheckouts: [],
        uploadedPhotos: [],
        lastSummary: null,
        remainingCount: 0,
        stoppedReason: 'empty',
        state,
      };
    }

    const currentNow = now();

    // Phase 1: Flush queued offline check-out creations
    const matchingCheckouts = projectId
      ? state.checkouts.filter((c) => c.projectId === projectId)
      : state.checkouts;
    const candidateCheckoutIds = matchingCheckouts
      .filter((draft) => {
        if (queue.isEditing(draft.id)) return false;
        if (
          draft.syncStatus === 'pending' &&
          draft.retryable &&
          isEquipmentQueueIdempotencyExpired(draft, currentNow)
        ) {
          return true;
        }
        if (!forceRetry && !isQueuedEquipmentMutationAutoRetryEligible(draft, currentNow)) {
          return false;
        }
        if (!forceRetry && draft.nextRetryAt !== null && draft.nextRetryAt > currentNow) {
          return false;
        }
        if (forceRetry && draft.syncStatus === 'failed' && !draft.retryable) return false;
        return true;
      })
      .map((c) => c.id);

    for (const draftId of candidateCheckoutIds) {
      if (queue.epoch() !== startEpoch || (isScopeStillActive && !isScopeStillActive())) {
        stoppedReason = 'stale';
        break;
      }
      if (queue.isEditing(draftId)) continue;

      const claimBox: {
        draft: QueuedEquipmentCheckoutDraft | null;
        syncingUpdatedAt: number;
        attemptedWrite: boolean;
      } = {
        draft: null,
        syncingUpdatedAt: 0,
        attemptedWrite: false,
      };
      const claimRes = await queue.update(
        scope,
        (curr) => {
          const target = curr.checkouts.find((c) => c.id === draftId);
          if (!target || target.syncStatus === 'syncing' || queue.isEditing(draftId)) {
            return { state: curr, write: false };
          }
          const claimNow = now();
          if (isEquipmentQueueIdempotencyExpired(target, claimNow)) {
            claimBox.attemptedWrite = true;
            return {
              state: {
                ...curr,
                checkouts: curr.checkouts.map((c) =>
                  c.id === draftId
                    ? {
                        ...c,
                        syncStatus: 'failed' as OfflineEquipmentQueueStatus,
                        retryable: false,
                        nextRetryAt: null,
                        lastErrorCode: 'IDEMPOTENCY_EXPIRED',
                        updatedAt: claimNow,
                      }
                    : c,
                ),
              },
              write: true,
            };
          }
          claimBox.syncingUpdatedAt = claimNow;
          const claimed: QueuedEquipmentCheckoutDraft = {
            ...target,
            syncStatus: 'syncing',
            firstSentAt: target.firstSentAt ?? claimNow,
            updatedAt: claimNow,
          };
          claimBox.draft = claimed;
          claimBox.attemptedWrite = true;
          return {
            state: {
              ...curr,
              checkouts: curr.checkouts.map((c) => (c.id === draftId ? claimed : c)),
            },
            write: true,
          };
        },
        guard,
      );
      state = claimRes.state;
      const draft = claimBox.draft;
      const syncingUpdatedAt = claimBox.syncingUpdatedAt;
      if (!claimRes.saved) {
        if (claimBox.attemptedWrite) {
          stoppedReason = 'storage_error';
          break;
        }
        continue;
      }
      if (!draft) continue;

      try {
        const res = await client.projects.equipmentCheckouts.create({
          projectId: draft.projectId,
          assetId: draft.assetId,
          ...(draft.checkoutNumber ? { checkoutNumber: draft.checkoutNumber } : {}),
          custodianMemberId: draft.custodianMemberId,
          custodianName: draft.custodianName,
          ...(draft.checkedOutAt ? { checkedOutAt: draft.checkedOutAt } : {}),
          expectedReturnDate: draft.expectedReturnDate,
          checkoutCondition: draft.checkoutCondition,
          ...(draft.dailyRentalRate ? { dailyRentalRate: draft.dailyRentalRate } : {}),
          currency: draft.currency,
          checkoutNote: draft.checkoutNote,
          idempotencyKey: draft.idempotencyKey,
        });

        syncedCheckouts.push(res.checkout);
        syncedCheckoutCount += 1;
        lastSummary = res.summary;

        const promoteNow = now();
        const promoted = promoteDraftPhotos(
          draft.queuedPhotos,
          res.checkout.projectId,
          res.checkout.id,
          promoteNow,
        );
        const removed = await queue.update(
          scope,
          (curr) => {
            const existing = curr.checkouts.find((c) => c.id === draft.id);
            if (
              !existing ||
              existing.idempotencyKey !== draft.idempotencyKey ||
              existing.updatedAt !== syncingUpdatedAt
            ) {
              return { state: curr, write: false };
            }
            return {
              state: {
                ...curr,
                checkouts: curr.checkouts.filter((c) => c.id !== draft.id),
                photos: [...curr.photos, ...promoted],
              },
              write: true,
            };
          },
          guard,
        );
        if (removed.saved) {
          state = removed.state;
        }
      } catch (err) {
        const classified = classifyEquipmentError(err, onKernelError);
        const isAuthOrMfa = classified.kind === 'auth' || classified.kind === 'mfa';
        const isPermanent =
          classified.kind === 'forbidden' ||
          classified.kind === 'not-found' ||
          classified.kind === 'validation' ||
          classified.kind === 'duplicate-code' ||
          classified.kind === 'asset-checked-out' ||
          classified.kind === 'asset-unavailable' ||
          classified.kind === 'locked' ||
          classified.kind === 'conflict' ||
          classified.kind === 'module-disabled';
        const isOffline = classified.kind === 'offline';
        const nextAttempts = isAuthOrMfa ? draft.attempts : draft.attempts + 1;
        const nextServerAttempts =
          isOffline || isAuthOrMfa ? draft.serverAttempts : draft.serverAttempts + 1;
        const canAutoRetry =
          isAuthOrMfa ||
          (!isPermanent && (isOffline || nextServerAttempts < MAX_EQUIPMENT_SYNC_ATTEMPTS));
        const nextRetryAt = isAuthOrMfa
          ? null
          : canAutoRetry
            ? now() + computeEquipmentSyncBackoffMs(nextAttempts)
            : null;
        const outcomeUnknown =
          isOffline ||
          classified.kind === 'generic' ||
          classified.code === 'RETRY' ||
          draft.outcomeUnknown;

        const updated = await queue.update(
          scope,
          (curr) => ({
            state: {
              ...curr,
              checkouts: curr.checkouts.map((c) =>
                c.id === draft.id && c.updatedAt === syncingUpdatedAt
                  ? {
                      ...c,
                      syncStatus: (canAutoRetry
                        ? 'pending'
                        : 'failed') as OfflineEquipmentQueueStatus,
                      attempts: nextAttempts,
                      serverAttempts: nextServerAttempts,
                      nextRetryAt,
                      retryable: !isPermanent,
                      outcomeUnknown: isPermanent ? false : outcomeUnknown,
                      lastErrorCode: classified.code,
                      lastErrorMessage: clipNullableText(classified.message, 240),
                      updatedAt: now(),
                    }
                  : c,
              ),
            },
            write: true,
          }),
          guard,
        );
        state = updated.state;

        if (classified.kind === 'auth') {
          stoppedReason = 'auth';
          break;
        }
        if (classified.kind === 'mfa') {
          stoppedReason = 'mfa';
          break;
        }
        if (classified.kind === 'module-disabled') {
          stoppedReason = 'module_off';
          break;
        }
        if (isOffline) {
          stoppedReason = 'offline';
          break;
        }
      } finally {
        if (equipmentQueueInFlightRegistry.get(queue)?.delete(draft.id)) {
          equipmentQueueNotifyRegistry.get(queue)?.();
        }
      }
    }

    // Phase 2: Flush queued offline return / lost-damaged updates
    if (stoppedReason === 'done') {
      const latestBeforeReturns = await queue.load(scope);
      state = latestBeforeReturns;
      const returnNow = now();
      const matchingReturns = projectId
        ? latestBeforeReturns.returns.filter((r) => r.projectId === projectId)
        : latestBeforeReturns.returns;
      const candidateReturnIds = matchingReturns
        .filter((item) => {
          if (
            item.syncStatus === 'pending' &&
            item.retryable &&
            isEquipmentQueueIdempotencyExpired(item, returnNow)
          ) {
            return true;
          }
          if (!forceRetry && !isQueuedEquipmentMutationAutoRetryEligible(item, returnNow)) {
            return false;
          }
          if (!forceRetry && item.nextRetryAt !== null && item.nextRetryAt > returnNow) {
            return false;
          }
          if (forceRetry && item.syncStatus === 'failed' && !item.retryable) return false;
          return true;
        })
        .map((r) => r.id);

      for (const returnId of candidateReturnIds) {
        if (queue.epoch() !== startEpoch || (isScopeStillActive && !isScopeStillActive())) {
          stoppedReason = 'stale';
          break;
        }

        const claimBox: {
          item: QueuedEquipmentReturnUpdate | null;
          syncingUpdatedAt: number;
          attemptedWrite: boolean;
        } = { item: null, syncingUpdatedAt: 0, attemptedWrite: false };

        const claimRes = await queue.update(
          scope,
          (curr) => {
            const target = curr.returns.find((r) => r.id === returnId);
            if (!target || target.syncStatus === 'syncing') {
              return { state: curr, write: false };
            }
            const claimNow = now();
            if (isEquipmentQueueIdempotencyExpired(target, claimNow)) {
              claimBox.attemptedWrite = true;
              return {
                state: {
                  ...curr,
                  returns: curr.returns.map((r) =>
                    r.id === returnId
                      ? {
                          ...r,
                          syncStatus: 'failed' as OfflineEquipmentQueueStatus,
                          retryable: false,
                          nextRetryAt: null,
                          lastErrorCode: 'IDEMPOTENCY_EXPIRED',
                          updatedAt: claimNow,
                        }
                      : r,
                  ),
                },
                write: true,
              };
            }
            claimBox.syncingUpdatedAt = claimNow;
            const claimed: QueuedEquipmentReturnUpdate = {
              ...target,
              syncStatus: 'syncing',
              firstSentAt: target.firstSentAt ?? claimNow,
              updatedAt: claimNow,
            };
            claimBox.item = claimed;
            claimBox.attemptedWrite = true;
            return {
              state: {
                ...curr,
                returns: curr.returns.map((r) => (r.id === returnId ? claimed : r)),
              },
              write: true,
            };
          },
          guard,
        );
        state = claimRes.state;
        const item = claimBox.item;
        const syncingUpdatedAt = claimBox.syncingUpdatedAt;
        if (!claimRes.saved) {
          if (claimBox.attemptedWrite) {
            stoppedReason = 'storage_error';
            break;
          }
          continue;
        }
        if (!item) continue;

        try {
          const res = await client.projects.equipmentCheckouts.returnCheckout({
            projectId: item.projectId,
            checkoutId: item.checkoutId,
            expectedUpdatedAt: item.expectedUpdatedAt,
            outcome: item.outcome,
            ...(item.returnedAt ? { returnedAt: item.returnedAt } : {}),
            returnCondition: item.returnCondition,
            rentalDays: item.rentalDays,
            nextAssetStatus: item.nextAssetStatus,
            returnNote: item.returnNote,
            recordExpense: item.recordExpense,
            expenseBillable: item.expenseBillable,
            idempotencyKey: item.idempotencyKey,
          });

          syncedCheckouts.push(res.checkout);
          syncedReturnCount += 1;
          lastSummary = res.summary;

          const promoteNow = now();
          const promoted = promoteDraftPhotos(
            item.queuedPhotos,
            res.checkout.projectId,
            res.checkout.id,
            promoteNow,
          );
          const removed = await queue.update(
            scope,
            (curr) => {
              const existing = curr.returns.find((r) => r.id === item.id);
              if (
                !existing ||
                existing.idempotencyKey !== item.idempotencyKey ||
                existing.updatedAt !== syncingUpdatedAt
              ) {
                return { state: curr, write: false };
              }
              return {
                state: {
                  ...curr,
                  returns: curr.returns.filter((r) => r.id !== item.id),
                  photos: [...curr.photos, ...promoted],
                },
                write: true,
              };
            },
            guard,
          );
          if (removed.saved) {
            state = removed.state;
          }
        } catch (err) {
          const classified = classifyEquipmentError(err, onKernelError);
          const isAuthOrMfa = classified.kind === 'auth' || classified.kind === 'mfa';
          const isPermanent =
            classified.kind === 'forbidden' ||
            classified.kind === 'not-found' ||
            classified.kind === 'validation' ||
            classified.kind === 'stale' ||
            classified.kind === 'locked' ||
            classified.kind === 'expense-currency-mismatch' ||
            classified.kind === 'expense-zero-total' ||
            classified.kind === 'return-before-checkout' ||
            classified.kind === 'conflict' ||
            classified.kind === 'module-disabled';
          const isOffline = classified.kind === 'offline';
          const nextAttempts = isAuthOrMfa ? item.attempts : item.attempts + 1;
          const nextServerAttempts =
            isOffline || isAuthOrMfa ? item.serverAttempts : item.serverAttempts + 1;
          const canAutoRetry =
            isAuthOrMfa ||
            (!isPermanent && (isOffline || nextServerAttempts < MAX_EQUIPMENT_SYNC_ATTEMPTS));
          const nextRetryAt = isAuthOrMfa
            ? null
            : canAutoRetry
              ? now() + computeEquipmentSyncBackoffMs(nextAttempts)
              : null;
          const outcomeUnknown =
            isOffline ||
            classified.kind === 'generic' ||
            classified.code === 'RETRY' ||
            item.outcomeUnknown;

          const updated = await queue.update(
            scope,
            (curr) => ({
              state: {
                ...curr,
                returns: curr.returns.map((r) =>
                  r.id === item.id && r.updatedAt === syncingUpdatedAt
                    ? {
                        ...r,
                        syncStatus: (canAutoRetry
                          ? 'pending'
                          : 'failed') as OfflineEquipmentQueueStatus,
                        attempts: nextAttempts,
                        serverAttempts: nextServerAttempts,
                        nextRetryAt,
                        retryable: !isPermanent,
                        outcomeUnknown: isPermanent ? false : outcomeUnknown,
                        lastErrorCode: classified.code,
                        lastErrorMessage: clipNullableText(classified.message, 240),
                        updatedAt: now(),
                      }
                    : r,
                ),
              },
              write: true,
            }),
            guard,
          );
          state = updated.state;

          if (classified.kind === 'auth') {
            stoppedReason = 'auth';
            break;
          }
          if (classified.kind === 'mfa') {
            stoppedReason = 'mfa';
            break;
          }
          if (classified.kind === 'module-disabled') {
            stoppedReason = 'module_off';
            break;
          }
          if (isOffline) {
            stoppedReason = 'offline';
            break;
          }
        } finally {
          if (equipmentQueueInFlightRegistry.get(queue)?.delete(item.id)) {
            equipmentQueueNotifyRegistry.get(queue)?.();
          }
        }
      }
    }

    // Phase 3: Flush queued condition photos (including any promoted from Phase 1/2)
    if (stoppedReason === 'done' && getAccessToken && blobPort && crypto) {
      const latestBeforePhotos = await queue.load(scope);
      state = latestBeforePhotos;
      const photoNow = now();
      const matchingPhotos = projectId
        ? latestBeforePhotos.photos.filter((p) => p.projectId === projectId)
        : latestBeforePhotos.photos;
      const candidatePhotoIds = matchingPhotos
        .filter((photo) => {
          if (!forceRetry && !isQueuedEquipmentPhotoAutoRetryEligible(photo)) return false;
          if (!forceRetry && photo.nextRetryAt !== null && photo.nextRetryAt > photoNow) {
            return false;
          }
          if (forceRetry && photo.syncStatus === 'failed' && !photo.retryable) return false;
          return true;
        })
        .map((p) => p.id);

      for (const photoId of candidatePhotoIds) {
        if (queue.epoch() !== startEpoch || (isScopeStillActive && !isScopeStillActive())) {
          stoppedReason = 'stale';
          break;
        }
        const claimPhotoBox: {
          photo: QueuedEquipmentPhotoUpload | null;
          syncingUpdatedAt: number;
          attemptedWrite: boolean;
        } = { photo: null, syncingUpdatedAt: 0, attemptedWrite: false };

        const claimRes = await queue.update(
          scope,
          (curr) => {
            const target = curr.photos.find((p) => p.id === photoId);
            if (!target || target.syncStatus === 'syncing') {
              return { state: curr, write: false };
            }
            const claimNow = now();
            claimPhotoBox.syncingUpdatedAt = claimNow;
            const claimed: QueuedEquipmentPhotoUpload = {
              ...target,
              syncStatus: 'syncing',
              updatedAt: claimNow,
            };
            claimPhotoBox.photo = claimed;
            claimPhotoBox.attemptedWrite = true;
            return {
              state: {
                ...curr,
                photos: curr.photos.map((p) => (p.id === photoId ? claimed : p)),
              },
              write: true,
            };
          },
          guard,
        );
        state = claimRes.state;
        const photoItem = claimPhotoBox.photo;
        const syncingUpdatedAt = claimPhotoBox.syncingUpdatedAt;
        if (!claimRes.saved) {
          if (claimPhotoBox.attemptedWrite) {
            stoppedReason = 'storage_error';
            break;
          }
          continue;
        }
        if (!photoItem) continue;

        try {
          const uploadOutcome = await uploadSingleEquipmentPhoto(
            {
              fetchFn,
              getAccessToken,
              blobPort,
              crypto,
              client: client.projects.equipmentCheckouts,
              onKernelError,
            },
            {
              scope,
              item: photoItem,
              memoryBytes: queue.getMemoryBytes(scope, photoItem.id),
            },
          );

          if (uploadOutcome.ok) {
            uploadedPhotos.push(uploadOutcome.photo);
            const removed = await queue.removePhoto(scope, photoItem.id, guard, {
              updatedAt: syncingUpdatedAt,
            });
            if (removed.ok) {
              state = removed.state;
            }
            continue;
          }

          const isAuthOrMfa = uploadOutcome.kind === 'auth' || uploadOutcome.kind === 'mfa';
          const nextAttempts = isAuthOrMfa ? photoItem.attempts : photoItem.attempts + 1;
          const isConnectivityLoss =
            uploadOutcome.kind === 'transient' &&
            (uploadOutcome.code === 'NETWORK_ERROR' ||
              uploadOutcome.code === 'NETWORK' ||
              uploadOutcome.code === 'NO_TOKEN');
          const nextServerAttempts =
            isConnectivityLoss || isAuthOrMfa
              ? photoItem.serverAttempts
              : photoItem.serverAttempts + 1;
          const canAutoRetry =
            isAuthOrMfa ||
            (uploadOutcome.kind === 'transient' &&
              (isConnectivityLoss || nextServerAttempts < MAX_EQUIPMENT_SYNC_ATTEMPTS));
          const nextRetryAt = isAuthOrMfa
            ? null
            : canAutoRetry
              ? now() + computeEquipmentSyncBackoffMs(nextAttempts, uploadOutcome.retryAfterSeconds)
              : null;

          const updated = await queue.update(
            scope,
            (curr) => ({
              state: {
                ...curr,
                photos: curr.photos.map((p) =>
                  p.id === photoItem.id && p.updatedAt === syncingUpdatedAt
                    ? {
                        ...p,
                        syncStatus: (canAutoRetry
                          ? 'pending'
                          : 'failed') as OfflineEquipmentQueueStatus,
                        attempts: nextAttempts,
                        serverAttempts: nextServerAttempts,
                        nextRetryAt,
                        retryable: uploadOutcome.kind !== 'permanent',
                        ambiguousUpload: uploadOutcome.ambiguous
                          ? true
                          : uploadOutcome.kind === 'permanent'
                            ? false
                            : p.ambiguousUpload,
                        lastErrorCode: uploadOutcome.code,
                        lastErrorMessage: clipNullableText(uploadOutcome.message, 240),
                        updatedAt: now(),
                      }
                    : p,
                ),
              },
              write: true,
            }),
            guard,
          );
          state = updated.state;

          if (uploadOutcome.kind === 'auth') {
            stoppedReason = 'auth';
            break;
          }
          if (uploadOutcome.kind === 'mfa') {
            stoppedReason = 'mfa';
            break;
          }
          if (isConnectivityLoss) {
            stoppedReason = 'offline';
            break;
          }
        } finally {
          if (equipmentQueueInFlightRegistry.get(queue)?.delete(photoItem.id)) {
            equipmentQueueNotifyRegistry.get(queue)?.();
          }
        }
      }
    }

    const finalState =
      queue.epoch() === startEpoch && (!isScopeStillActive || isScopeStillActive())
        ? await queue.load(scope)
        : state;

    return {
      syncedCheckoutCount,
      syncedReturnCount,
      syncedPhotoCount: uploadedPhotos.length,
      syncedCount: syncedCheckoutCount + syncedReturnCount + uploadedPhotos.length,
      syncedCheckouts,
      uploadedPhotos,
      lastSummary,
      remainingCount: remainingForProject(finalState, projectId),
      stoppedReason,
      state: finalState,
    };
  } finally {
    activeSet.delete(scopeLockKey);
  }
}

export function watchEquipmentQueuePendingCount(
  queue: Pick<TeamworkEquipmentQueue, 'countPendingByOrgSlug' | 'subscribe'>,
  scope: { serverUrl: string; orgSlug: string; userId: string },
  onChange: (count: number) => void,
): () => void {
  let cancelled = false;
  let seq = 0;

  const refresh = () => {
    seq += 1;
    const token = seq;
    void queue.countPendingByOrgSlug(scope).then((count) => {
      if (!cancelled && token === seq) {
        onChange(count);
      }
    });
  };

  refresh();
  const unsub = queue.subscribe(refresh);
  return () => {
    cancelled = true;
    unsub();
  };
}

export interface EquipmentSessionSource {
  state(): SessionState;
  boundUserId(): string | null;
  subscribe(listener: () => void): () => void;
}

export function bindEquipmentQueueSessionWipe(
  sessionSource: EquipmentSessionSource,
  queue: Pick<TeamworkEquipmentQueue, 'clear'>,
  onClear?: () => void,
): () => void {
  const initial = sessionSource.state();
  let prevServerUrl: string | null = initial.status === 'active' ? initial.serverUrl : null;
  let prevOrgSlug: string | null = initial.status === 'active' ? initial.orgSlug : null;
  let prevUserId: string | null = initial.status === 'active' ? sessionSource.boundUserId() : null;
  let lastStatus = initial.status;

  const triggerClear = () => {
    onClear?.();
    void queue.clear().catch(() => undefined);
  };

  return sessionSource.subscribe(() => {
    const nextState = sessionSource.state();
    if (nextState.status === 'signed-out') {
      prevServerUrl = null;
      prevOrgSlug = null;
      prevUserId = null;
      if (lastStatus !== 'signed-out') {
        triggerClear();
      }
      lastStatus = nextState.status;
      return;
    }

    if (nextState.status === 'active') {
      const nextServerUrl = nextState.serverUrl;
      const nextOrgSlug = nextState.orgSlug;
      const nextUserId = sessionSource.boundUserId();

      const serverChanged = prevServerUrl !== null && nextServerUrl !== prevServerUrl;
      const orgChanged =
        prevOrgSlug !== null && nextOrgSlug !== null && nextOrgSlug !== prevOrgSlug;
      const userChanged =
        prevUserId !== null && nextUserId !== null && nextUserId !== prevUserId;

      if (serverChanged || orgChanged || userChanged) {
        triggerClear();
        prevServerUrl = nextServerUrl;
        prevOrgSlug = nextOrgSlug;
        prevUserId = nextUserId;
      } else {
        if (nextServerUrl) prevServerUrl = nextServerUrl;
        if (nextOrgSlug !== null) prevOrgSlug = nextOrgSlug;
        if (nextUserId !== null) prevUserId = nextUserId;
      }
    }
    lastStatus = nextState.status;
  });
}

// ---------------------------------------------------------------------------
// Strongly-Typed RPC Wrappers for projects.equipmentAssets.*,
// projects.equipmentCheckouts.*, and projects.equipmentAdvisor.*
// ---------------------------------------------------------------------------

export async function listEquipmentAssetsOnServer(params: {
  client: EquipmentClient;
  status?: EquipmentAssetStatus | undefined;
  category?: EquipmentAssetCategory | undefined;
  ownershipKind?: EquipmentAssetOwnershipKind | undefined;
  search?: string | undefined;
  limit?: number | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<EquipmentActionOutcome<EquipmentAssetListApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const trimmedSearch = params.search?.trim();
    const res = await params.client.projects.equipmentAssets.list({
      ...(params.status ? { status: params.status } : {}),
      ...(params.category ? { category: params.category } : {}),
      ...(params.ownershipKind ? { ownershipKind: params.ownershipKind } : {}),
      ...(trimmedSearch ? { search: trimmedSearch.slice(0, EQUIPMENT_SEARCH_MAX) } : {}),
      limit: Math.min(
        EQUIPMENT_ASSET_LIST_LIMIT_MAX,
        Math.max(1, params.limit ?? EQUIPMENT_ASSET_LIST_STEP),
      ),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyEquipmentError(err, params.onKernelError) };
  }
}

export async function getEquipmentAssetOnServer(params: {
  client: EquipmentClient;
  assetId: string;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<EquipmentActionOutcome<EquipmentAssetDetailApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.equipmentAssets.get({
      assetId: params.assetId,
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyEquipmentError(err, params.onKernelError) };
  }
}

export async function createEquipmentAssetOnServer(params: {
  client: EquipmentClient;
  crypto: RandomBytesPort;
  code?: string | undefined;
  name: string;
  category: EquipmentAssetCategory;
  ownershipKind: EquipmentAssetOwnershipKind;
  serialNumber?: string | undefined;
  vendorName?: string | undefined;
  dailyRentalRate?: string | undefined;
  currency: string;
  status: EquipmentAssetUpdatableStatus;
  notes?: string | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<EquipmentActionOutcome<EquipmentAssetMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const trimmedCode = params.code?.trim();
    const res = await params.client.projects.equipmentAssets.create({
      ...(trimmedCode ? { code: trimmedCode } : {}),
      name: params.name.trim(),
      category: params.category,
      ownershipKind: params.ownershipKind,
      serialNumber: (params.serialNumber ?? '').trim(),
      vendorName: (params.vendorName ?? '').trim(),
      dailyRentalRate: (params.dailyRentalRate ?? '').trim() || '0.00',
      currency: params.currency.trim().toUpperCase(),
      status: params.status,
      notes: (params.notes ?? '').trim(),
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyEquipmentError(err, params.onKernelError) };
  }
}

export async function updateEquipmentAssetOnServer(params: {
  client: EquipmentClient;
  crypto: RandomBytesPort;
  assetId: string;
  expectedUpdatedAt: string;
  code?: string | undefined;
  name?: string | undefined;
  category?: EquipmentAssetCategory | undefined;
  ownershipKind?: EquipmentAssetOwnershipKind | undefined;
  serialNumber?: string | undefined;
  vendorName?: string | undefined;
  dailyRentalRate?: string | undefined;
  currency?: string | undefined;
  status?: EquipmentAssetUpdatableStatus | undefined;
  notes?: string | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<EquipmentActionOutcome<EquipmentAssetMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const trimmedCode = params.code?.trim();
    const res = await params.client.projects.equipmentAssets.update({
      assetId: params.assetId,
      expectedUpdatedAt: params.expectedUpdatedAt,
      ...(trimmedCode ? { code: trimmedCode } : {}),
      ...(params.name !== undefined ? { name: params.name.trim() } : {}),
      ...(params.category !== undefined ? { category: params.category } : {}),
      ...(params.ownershipKind !== undefined ? { ownershipKind: params.ownershipKind } : {}),
      ...(params.serialNumber !== undefined ? { serialNumber: params.serialNumber.trim() } : {}),
      ...(params.vendorName !== undefined ? { vendorName: params.vendorName.trim() } : {}),
      ...(params.dailyRentalRate !== undefined
        ? { dailyRentalRate: params.dailyRentalRate.trim() || '0.00' }
        : {}),
      ...(params.currency !== undefined
        ? { currency: params.currency.trim().toUpperCase() }
        : {}),
      ...(params.status !== undefined ? { status: params.status } : {}),
      ...(params.notes !== undefined ? { notes: params.notes.trim() } : {}),
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyEquipmentError(err, params.onKernelError) };
  }
}

export async function deleteEquipmentAssetOnServer(params: {
  client: EquipmentClient;
  crypto: RandomBytesPort;
  assetId: string;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<EquipmentActionOutcome<EquipmentAssetDeleteApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.equipmentAssets.delete({
      assetId: params.assetId,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyEquipmentError(err, params.onKernelError) };
  }
}

export async function listEquipmentCheckoutsOnServer(params: {
  client: EquipmentClient;
  projectId: string;
  assetId?: string | undefined;
  status?: EquipmentCheckoutStatus | undefined;
  overdueOnly?: boolean | undefined;
  search?: string | undefined;
  limit?: number | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<EquipmentActionOutcome<EquipmentCheckoutListApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const trimmedSearch = params.search?.trim();
    const res = await params.client.projects.equipmentCheckouts.list({
      projectId: params.projectId,
      ...(params.assetId ? { assetId: params.assetId } : {}),
      ...(params.status ? { status: params.status } : {}),
      overdueOnly: params.overdueOnly === true,
      ...(trimmedSearch ? { search: trimmedSearch.slice(0, EQUIPMENT_SEARCH_MAX) } : {}),
      limit: Math.min(
        EQUIPMENT_CHECKOUT_LIST_LIMIT_MAX,
        Math.max(1, params.limit ?? EQUIPMENT_CHECKOUT_LIST_STEP),
      ),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyEquipmentError(err, params.onKernelError) };
  }
}

export async function getEquipmentCheckoutOnServer(params: {
  client: EquipmentClient;
  projectId: string;
  checkoutId: string;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<EquipmentActionOutcome<EquipmentCheckoutDetailApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.equipmentCheckouts.get({
      projectId: params.projectId,
      checkoutId: params.checkoutId,
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyEquipmentError(err, params.onKernelError) };
  }
}

export async function getEquipmentCheckoutSummaryOnServer(params: {
  client: EquipmentClient;
  projectId: string;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<EquipmentActionOutcome<EquipmentCheckoutSummaryApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.equipmentCheckouts.summary({
      projectId: params.projectId,
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyEquipmentError(err, params.onKernelError) };
  }
}

export async function createEquipmentCheckoutOnServer(params: {
  client: EquipmentClient;
  crypto: RandomBytesPort;
  projectId: string;
  assetId: string;
  checkoutNumber?: string | undefined;
  custodianMemberId?: string | null | undefined;
  custodianName?: string | undefined;
  expectedReturnDate?: string | null | undefined;
  checkoutCondition: EquipmentCondition;
  dailyRentalRate?: string | undefined;
  currency?: string | undefined;
  checkoutNote?: string | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<EquipmentActionOutcome<EquipmentCheckoutMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const trimmedNumber = params.checkoutNumber?.trim();
    const trimmedRate = params.dailyRentalRate?.trim();
    const res = await params.client.projects.equipmentCheckouts.create({
      projectId: params.projectId,
      assetId: params.assetId,
      ...(trimmedNumber ? { checkoutNumber: trimmedNumber } : {}),
      custodianMemberId: params.custodianMemberId ?? null,
      custodianName: (params.custodianName ?? '').trim(),
      expectedReturnDate: params.expectedReturnDate ? params.expectedReturnDate.trim() : null,
      checkoutCondition: params.checkoutCondition,
      ...(trimmedRate ? { dailyRentalRate: trimmedRate } : {}),
      ...(params.currency ? { currency: params.currency.trim().toUpperCase() } : {}),
      checkoutNote: (params.checkoutNote ?? '').trim(),
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyEquipmentError(err, params.onKernelError) };
  }
}

export async function updateEquipmentCheckoutOnServer(params: {
  client: EquipmentClient;
  crypto: RandomBytesPort;
  projectId: string;
  checkoutId: string;
  expectedUpdatedAt: string;
  custodianMemberId?: string | null | undefined;
  custodianName?: string | undefined;
  expectedReturnDate?: string | null | undefined;
  checkoutCondition?: EquipmentCondition | undefined;
  dailyRentalRate?: string | undefined;
  currency?: string | undefined;
  checkoutNote?: string | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<EquipmentActionOutcome<EquipmentCheckoutMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const trimmedRate = params.dailyRentalRate?.trim();
    const res = await params.client.projects.equipmentCheckouts.update({
      projectId: params.projectId,
      checkoutId: params.checkoutId,
      expectedUpdatedAt: params.expectedUpdatedAt,
      ...(params.custodianMemberId !== undefined
        ? { custodianMemberId: params.custodianMemberId }
        : {}),
      ...(params.custodianName !== undefined ? { custodianName: params.custodianName.trim() } : {}),
      ...(params.expectedReturnDate !== undefined
        ? { expectedReturnDate: params.expectedReturnDate ? params.expectedReturnDate.trim() : null }
        : {}),
      ...(params.checkoutCondition !== undefined
        ? { checkoutCondition: params.checkoutCondition }
        : {}),
      ...(trimmedRate ? { dailyRentalRate: trimmedRate } : {}),
      ...(params.currency ? { currency: params.currency.trim().toUpperCase() } : {}),
      ...(params.checkoutNote !== undefined ? { checkoutNote: params.checkoutNote.trim() } : {}),
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyEquipmentError(err, params.onKernelError) };
  }
}

export async function returnEquipmentCheckoutOnServer(params: {
  client: EquipmentClient;
  crypto: RandomBytesPort;
  projectId: string;
  checkoutId: string;
  expectedUpdatedAt: string;
  outcome: EquipmentCheckoutReturnOutcome;
  returnedAt?: string | undefined;
  returnCondition: EquipmentCondition;
  rentalDays?: number | undefined;
  nextAssetStatus?: EquipmentAssetUpdatableStatus | undefined;
  returnNote?: string | undefined;
  recordExpense: boolean;
  expenseBillable?: boolean | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<EquipmentActionOutcome<EquipmentCheckoutMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const recordExpense = params.recordExpense === true;
    const res = await params.client.projects.equipmentCheckouts.returnCheckout({
      projectId: params.projectId,
      checkoutId: params.checkoutId,
      expectedUpdatedAt: params.expectedUpdatedAt,
      outcome: params.outcome,
      ...(params.returnedAt ? { returnedAt: params.returnedAt } : {}),
      returnCondition: params.returnCondition,
      ...(params.rentalDays !== undefined ? { rentalDays: params.rentalDays } : {}),
      ...(params.nextAssetStatus !== undefined ? { nextAssetStatus: params.nextAssetStatus } : {}),
      returnNote: (params.returnNote ?? '').trim(),
      recordExpense,
      expenseBillable: recordExpense && params.expenseBillable === true,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyEquipmentError(err, params.onKernelError) };
  }
}

export async function cancelEquipmentCheckoutOnServer(params: {
  client: EquipmentClient;
  crypto: RandomBytesPort;
  projectId: string;
  checkoutId: string;
  expectedUpdatedAt: string;
  reason?: string | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<EquipmentActionOutcome<EquipmentCheckoutMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.equipmentCheckouts.cancel({
      projectId: params.projectId,
      checkoutId: params.checkoutId,
      expectedUpdatedAt: params.expectedUpdatedAt,
      reason: (params.reason ?? '').trim(),
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyEquipmentError(err, params.onKernelError) };
  }
}

export async function deleteEquipmentPhotoOnServer(params: {
  client: EquipmentClient;
  crypto: RandomBytesPort;
  projectId: string;
  checkoutId: string;
  photoId: string;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<EquipmentActionOutcome<EquipmentPhotoDeleteApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.equipmentCheckouts.deletePhoto({
      projectId: params.projectId,
      checkoutId: params.checkoutId,
      photoId: params.photoId,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyEquipmentError(err, params.onKernelError) };
  }
}

export async function runEquipmentAdvisorOnServer(params: {
  client: EquipmentClient;
  projectId: string;
  checkoutId?: string | undefined;
  assetId?: string | undefined;
  locale: Locale;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<EquipmentActionOutcome<EquipmentAdvisorApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.equipmentAdvisor.analyze({
      projectId: params.projectId,
      ...(params.checkoutId ? { checkoutId: params.checkoutId } : {}),
      ...(params.assetId ? { assetId: params.assetId } : {}),
      locale: params.locale,
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyEquipmentError(err, params.onKernelError) };
  }
}

export async function applyEquipmentProposalOnServer(params: {
  client: EquipmentClient;
  crypto: RandomBytesPort;
  projectId: string;
  proposal: EquipmentAdvisorProposal;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<EquipmentActionOutcome<EquipmentApplyProposalApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.equipmentAdvisor.applyProposal({
      projectId: params.projectId,
      checkoutId: params.proposal.checkoutId,
      assetId: params.proposal.assetId,
      kind: params.proposal.kind,
      title: params.proposal.title,
      description: params.proposal.description,
      priority: params.proposal.priority,
      categories: params.proposal.categories,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyEquipmentError(err, params.onKernelError) };
  }
}

export async function loadEquipmentProjectContextOnServer(params: {
  client: EquipmentClient;
  projectId: string;
}): Promise<{
  members: EquipmentMemberPickerOption[];
  projectCurrency: string | null;
}> {
  let members: EquipmentMemberPickerOption[] = [];
  let projectCurrency: string | null = null;

  if (params.client.projects.board) {
    try {
      const board = await params.client.projects.board({ projectId: params.projectId });
      members = board.members.map((m) => ({
        userId: m.userId,
        displayName: m.displayName || m.email || m.userId,
      }));
    } catch {
      // Optional picker data: fail gracefully so core equipment log still loads.
    }
  }

  if (params.client.projects.get) {
    try {
      const detail = await params.client.projects.get({ id: params.projectId });
      if (typeof detail.budgetCurrency === 'string' && isValidEquipmentCurrency(detail.budgetCurrency)) {
        projectCurrency = detail.budgetCurrency.trim().toUpperCase();
      }
    } catch {
      // Optional metadata: fall back cleanly to VND.
    }
  }

  return { members, projectCurrency };
}
