// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 43B Slice 2: Typed client helpers, decimal.js rental math,
// authenticated multipart condition photo upload/download, file pre-validation,
// RBAC/lifecycle guards, and optimistic-concurrency error helpers for Project
// Equipment, Machinery & Shared Tool Check-Out / Return Studio.
import { Decimal, money } from '@ludy/l10n-vn';
import {
  PROJECT_EQUIPMENT_ASSET_AMOUNT_MAX,
  PROJECT_EQUIPMENT_ASSET_LIST_LIMIT_MAX,
  PROJECT_EQUIPMENT_CHECKOUT_LIST_LIMIT_MAX,
  PROJECT_EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX,
  PROJECT_EQUIPMENT_PHOTO_ALLOWED_MIMES,
  PROJECT_EQUIPMENT_PHOTO_CAPTION_MAX,
  PROJECT_EQUIPMENT_PHOTO_MAX_BYTES,
  PROJECT_EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT,
  zProjectEquipmentPhotoItem,
  type ProjectEquipmentAssetStatusContract,
  type ProjectEquipmentAssetUpdatableStatusContract,
  type ProjectEquipmentAssetView,
  type ProjectEquipmentCheckoutReturnOutcomeContract,
  type ProjectEquipmentCheckoutStatusContract,
  type ProjectEquipmentCheckoutView,
  type ProjectEquipmentConditionContract,
  type ProjectEquipmentPhotoAllowedMime,
  type ProjectEquipmentPhotoItem,
  type ProjectEquipmentPhotoKindContract,
  type ProjectStatus,
} from '@ludy/kernel-contract';
import { z } from 'zod';
import { apiErrorFromResponse, retryWhileBusy } from './errors.ts';

export const PROJECT_EQUIPMENT_CHECKOUT_INITIAL_LIMIT = 25;
export const PROJECT_EQUIPMENT_CHECKOUT_PAGE_STEP = 25;
export const PROJECT_EQUIPMENT_CHECKOUT_MAX_LIMIT = PROJECT_EQUIPMENT_CHECKOUT_LIST_LIMIT_MAX;

export const PROJECT_EQUIPMENT_ASSET_INITIAL_LIMIT = 25;
export const PROJECT_EQUIPMENT_ASSET_PAGE_STEP = 25;
export const PROJECT_EQUIPMENT_ASSET_MAX_LIMIT = PROJECT_EQUIPMENT_ASSET_LIST_LIMIT_MAX;

export const PROJECT_EQUIPMENT_CURRENCIES = ['VND', 'USD', 'EUR'] as const;

export const PROJECT_EQUIPMENT_PHOTO_ALLOWED_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
] as const;

export const PROJECT_EQUIPMENT_PHOTO_ACCEPT_ATTR =
  PROJECT_EQUIPMENT_PHOTO_ALLOWED_EXTENSIONS.join(',');

const ALLOWED_EXT_SET = new Set<string>(PROJECT_EQUIPMENT_PHOTO_ALLOWED_EXTENSIONS);
const ALLOWED_MIME_SET = new Set<string>(PROJECT_EQUIPMENT_PHOTO_ALLOWED_MIMES);
const BLOCKED_EXT_SET = new Set<string>([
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
]);
const BLOCKED_MIME_SET = new Set<string>([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'application/xml',
  'text/xml',
  'text/javascript',
  'application/javascript',
]);

const ZERO = new Decimal(0);
const AMOUNT_MAX_DEC = new Decimal(PROJECT_EQUIPMENT_ASSET_AMOUNT_MAX);
const NON_NEGATIVE_MONEY_INPUT_RE = /^\d{1,14}(?:\.\d{1,2})?$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const zEquipmentPhotoUploadResponse = z.strictObject({
  photo: zProjectEquipmentPhotoItem,
});

export interface ProjectEquipmentPhotoUploadResult {
  photo: ProjectEquipmentPhotoItem;
}

export type ProjectEquipmentPhotoValidationReason =
  | 'empty'
  | 'tooLarge'
  | 'blockedExtension'
  | 'unsupportedType';

export type ProjectEquipmentPhotoValidationResult =
  | { ok: true }
  | { ok: false; reason: ProjectEquipmentPhotoValidationReason };

// ---------------------------------------------------------------------------
// Money & Rental Math (strictly via @ludy/l10n-vn Decimal; zero JS float math)
// ---------------------------------------------------------------------------

export function equipmentCurrencyScale(currency: string): number {
  return currency.toUpperCase() === 'VND' ? 0 : 2;
}

export function normalizeEquipmentMoney(
  value: string | null | undefined,
  currency: string,
): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const dec = money(trimmed);
    if (!dec.isFinite()) return null;
    const scale = equipmentCurrencyScale(currency);
    const rounded = dec.toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
    return rounded.isZero() ? ZERO.toFixed(scale) : rounded.toFixed(scale);
  } catch {
    return null;
  }
}

export function isPositiveEquipmentAmount(value: string | null | undefined): boolean {
  if (value === null || value === undefined) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const dec = money(trimmed);
    return dec.isFinite() && dec.greaterThan(ZERO);
  } catch {
    return false;
  }
}

export function isValidEquipmentDailyRate(raw: string, currency: string): boolean {
  const trimmed = raw.trim();
  if (!NON_NEGATIVE_MONEY_INPUT_RE.test(trimmed)) return false;
  try {
    const parsed = money(trimmed);
    if (!parsed.isFinite()) return false;
    const rounded = parsed.toDecimalPlaces(
      equipmentCurrencyScale(currency),
      Decimal.ROUND_HALF_UP,
    );
    return !rounded.isNegative() && !rounded.greaterThan(AMOUNT_MAX_DEC);
  } catch {
    return false;
  }
}

export function computeElapsedRentalDaysClient(
  checkedOutAt: string,
  returnedAt: Date = new Date(),
): number {
  const startMs = Date.parse(checkedOutAt);
  if (Number.isNaN(startMs)) return 0;
  const diffMs = returnedAt.getTime() - startMs;
  if (diffMs <= 0) return 0;
  return Math.min(PROJECT_EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX, Math.ceil(diffMs / MS_PER_DAY));
}

export interface EquipmentRentalPreview {
  rentalTotal2dp: string;
  displayValue: string;
  isPositive: boolean;
}

export function computeRentalTotalPreview(params: {
  dailyRentalRate: string | null | undefined;
  rentalDays: number;
  currency: string;
}): EquipmentRentalPreview | null {
  if (params.dailyRentalRate === null || params.dailyRentalRate === undefined) return null;
  if (!Number.isInteger(params.rentalDays) || params.rentalDays < 0) return null;
  if (params.rentalDays > PROJECT_EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX) return null;
  try {
    const scale = equipmentCurrencyScale(params.currency);
    const rateDec = money(params.dailyRentalRate).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
    const totalDec = rateDec
      .mul(params.rentalDays)
      .toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
    if (!totalDec.isFinite() || totalDec.isNegative() || totalDec.greaterThan(AMOUNT_MAX_DEC)) {
      return null;
    }
    const total2dp = totalDec.isZero() ? '0.00' : totalDec.toFixed(2);
    const displayValue = totalDec.isZero() ? ZERO.toFixed(scale) : totalDec.toFixed(scale);
    return {
      rentalTotal2dp: total2dp,
      displayValue,
      isPositive: totalDec.greaterThan(ZERO),
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Photo File Pre-Validation
// ---------------------------------------------------------------------------

function extractLowerDotExtension(name: string | null | undefined): string {
  if (!name) return '';
  const trimmed = name.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0 || dot === trimmed.length - 1) return '';
  return trimmed.slice(dot).toLowerCase();
}

function normalizeMime(type: string | null | undefined): string {
  if (!type) return '';
  return type.split(';')[0]?.trim().toLowerCase() ?? '';
}

function isBrowserAliasMimeForExt(mime: string, ext: string): boolean {
  if (ext === '.jpg' || ext === '.jpeg') {
    return mime === 'image/jpg' || mime === 'image/pjpeg';
  }
  if (ext === '.png') {
    return mime === 'image/x-png';
  }
  return false;
}

export function isSafeEquipmentPhotoMime(
  mime: string | null | undefined,
): mime is ProjectEquipmentPhotoAllowedMime {
  return ALLOWED_MIME_SET.has(normalizeMime(mime));
}

/**
 * Client-side pre-validation matching Wave 43B S1 server enforcement:
 * <= 10 MiB, JPEG/PNG/WebP only, explicitly rejecting SVG/HTML/XML/JS.
 */
export function validateProjectEquipmentPhotoFile(file: {
  name?: string | null;
  type?: string | null;
  size?: number | null;
}): ProjectEquipmentPhotoValidationResult {
  if (typeof file.size === 'number' && file.size <= 0) {
    return { ok: false, reason: 'empty' };
  }
  if (typeof file.size === 'number' && file.size > PROJECT_EQUIPMENT_PHOTO_MAX_BYTES) {
    return { ok: false, reason: 'tooLarge' };
  }

  const ext = extractLowerDotExtension(file.name);
  const mime = normalizeMime(file.type);

  if (BLOCKED_EXT_SET.has(ext) || BLOCKED_MIME_SET.has(mime)) {
    return { ok: false, reason: 'blockedExtension' };
  }

  if (ext) {
    if (!ALLOWED_EXT_SET.has(ext)) {
      return { ok: false, reason: 'unsupportedType' };
    }
    if (
      mime &&
      mime !== 'application/octet-stream' &&
      !ALLOWED_MIME_SET.has(mime) &&
      !isBrowserAliasMimeForExt(mime, ext)
    ) {
      return { ok: false, reason: 'unsupportedType' };
    }
    return { ok: true };
  }

  if (mime && ALLOWED_MIME_SET.has(mime)) {
    return { ok: true };
  }

  return { ok: false, reason: 'unsupportedType' };
}

// ---------------------------------------------------------------------------
// Badge Variants (strictly @ludy/ui semantic theme variants)
// ---------------------------------------------------------------------------

export function equipmentAssetStatusBadgeVariant(
  status: ProjectEquipmentAssetStatusContract,
): 'success' | 'brand' | 'warning' | 'outline' {
  if (status === 'available') return 'success';
  if (status === 'checked_out') return 'brand';
  if (status === 'maintenance') return 'warning';
  return 'outline';
}

export function equipmentCheckoutStatusBadgeVariant(
  status: ProjectEquipmentCheckoutStatusContract,
  overdue: boolean,
): 'destructive' | 'brand' | 'success' | 'outline' {
  if (status === 'lost_damaged') return 'destructive';
  if (status === 'checked_out') return overdue ? 'destructive' : 'brand';
  if (status === 'returned') return 'success';
  return 'outline';
}

export function equipmentConditionBadgeVariant(
  condition: ProjectEquipmentConditionContract,
): 'success' | 'warning' | 'destructive' {
  if (condition === 'good') return 'success';
  if (condition === 'fair') return 'warning';
  return 'destructive';
}

export function equipmentPhotoKindBadgeVariant(
  kind: ProjectEquipmentPhotoKindContract,
): 'secondary' | 'success' | 'destructive' {
  if (kind === 'checkout') return 'secondary';
  if (kind === 'return') return 'success';
  return 'destructive';
}

// ---------------------------------------------------------------------------
// RBAC & Lifecycle Guards (1:1 parity with modules/projects/src/equipment.ts)
// ---------------------------------------------------------------------------

export interface EquipmentProjectGateOpts {
  canManage: boolean;
  projectStatus: ProjectStatus;
  isTemplate?: boolean | undefined;
}

export function canCreateEquipmentCheckout(opts: EquipmentProjectGateOpts): boolean {
  return opts.canManage === true && opts.projectStatus !== 'archived' && opts.isTemplate !== true;
}

export function canEditEquipmentCheckout(
  checkout: Pick<ProjectEquipmentCheckoutView, 'status'>,
  opts: EquipmentProjectGateOpts,
): boolean {
  return checkout.status === 'checked_out' && canCreateEquipmentCheckout(opts);
}

/**
 * Returning an already checked-out shared asset stays permitted on archived projects
 * (with recordExpense disabled) so shared tools are never stranded.
 */
export function canReturnEquipmentCheckout(
  checkout: Pick<ProjectEquipmentCheckoutView, 'status'>,
  opts: EquipmentProjectGateOpts,
): boolean {
  return checkout.status === 'checked_out' && opts.canManage === true && opts.isTemplate !== true;
}

export function canCancelEquipmentCheckout(
  checkout: Pick<ProjectEquipmentCheckoutView, 'status' | 'expenseId'>,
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
  projectStatus: ProjectStatus;
  isTemplate?: boolean | undefined;
}): EquipmentRecordExpenseGate {
  if (opts.isTemplate === true) return { allowed: false, reason: 'template' };
  if (opts.projectStatus === 'archived') return { allowed: false, reason: 'archived' };
  if (opts.checkoutCurrency.toUpperCase() !== opts.projectCurrency.toUpperCase()) {
    return { allowed: false, reason: 'currency_mismatch' };
  }
  if (!opts.rentalTotalPositive) return { allowed: false, reason: 'zero_total' };
  return { allowed: true, reason: null };
}

export function defaultPostReturnAssetStatus(
  outcome: ProjectEquipmentCheckoutReturnOutcomeContract,
  returnCondition: ProjectEquipmentConditionContract,
): ProjectEquipmentAssetUpdatableStatusContract {
  return outcome === 'lost_damaged' || returnCondition === 'damaged' ? 'maintenance' : 'available';
}

export function isPostReturnAssetStatusAllowed(
  nextStatus: ProjectEquipmentAssetUpdatableStatusContract,
  opts: {
    outcome: ProjectEquipmentCheckoutReturnOutcomeContract;
    returnCondition: ProjectEquipmentConditionContract;
    canManageCatalog: boolean;
  },
): boolean {
  if (nextStatus === 'retired') return opts.canManageCatalog;
  const isDamagedOrLost = opts.outcome === 'lost_damaged' || opts.returnCondition === 'damaged';
  if (nextStatus === 'available' && isDamagedOrLost) return opts.canManageCatalog;
  return true;
}

export function canUploadEquipmentPhoto(
  checkout: Pick<ProjectEquipmentCheckoutView, 'status'>,
  photoCount: number,
  opts: EquipmentProjectGateOpts,
): boolean {
  return (
    canCreateEquipmentCheckout(opts) &&
    checkout.status !== 'cancelled' &&
    photoCount < PROJECT_EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT
  );
}

export function canDeleteEquipmentPhoto(
  checkout: Pick<ProjectEquipmentCheckoutView, 'status'>,
  opts: EquipmentProjectGateOpts & { canManageCatalog: boolean },
): boolean {
  if (!canCreateEquipmentCheckout(opts)) return false;
  if (checkout.status === 'cancelled') return false;
  if (checkout.status !== 'checked_out' && !opts.canManageCatalog) return false;
  return true;
}

export function canEditEquipmentAssetStatus(
  asset: Pick<ProjectEquipmentAssetView, 'status'>,
): boolean {
  return asset.status !== 'checked_out';
}

export function canDeleteEquipmentAsset(
  asset: Pick<ProjectEquipmentAssetView, 'status'>,
  opts: { canManageCatalog: boolean; hasCheckoutHistory?: boolean | undefined },
): boolean {
  return (
    opts.canManageCatalog === true &&
    asset.status !== 'checked_out' &&
    opts.hasCheckoutHistory !== true
  );
}

// ---------------------------------------------------------------------------
// Error Code Extractors
// ---------------------------------------------------------------------------

export function extractEquipmentErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { code?: unknown; data?: { code?: unknown } };
  if (typeof e.data?.code === 'string' && e.data.code) return e.data.code;
  if (typeof e.code === 'string' && e.code) return e.code;
  return null;
}

export function isEquipmentAssetStaleError(err: unknown): boolean {
  return extractEquipmentErrorCode(err) === 'PROJECT_EQUIPMENT_ASSET_STALE';
}

export function isEquipmentCheckoutStaleError(err: unknown): boolean {
  return extractEquipmentErrorCode(err) === 'PROJECT_EQUIPMENT_CHECKOUT_STALE';
}

export function isEquipmentAssetCodeExistsError(err: unknown): boolean {
  return extractEquipmentErrorCode(err) === 'PROJECT_EQUIPMENT_ASSET_CODE_EXISTS';
}

export function isEquipmentAssetCheckedOutError(err: unknown): boolean {
  return extractEquipmentErrorCode(err) === 'PROJECT_EQUIPMENT_ASSET_CHECKED_OUT';
}

export function isEquipmentAssetNotAvailableError(err: unknown): boolean {
  return extractEquipmentErrorCode(err) === 'PROJECT_EQUIPMENT_ASSET_NOT_AVAILABLE';
}

export function isEquipmentAssetHasCheckoutsError(err: unknown): boolean {
  return extractEquipmentErrorCode(err) === 'PROJECT_EQUIPMENT_ASSET_HAS_CHECKOUTS';
}

export function isEquipmentCheckoutNumberExistsError(err: unknown): boolean {
  return extractEquipmentErrorCode(err) === 'PROJECT_EQUIPMENT_CHECKOUT_NUMBER_EXISTS';
}

export function isEquipmentCheckoutLockedError(err: unknown): boolean {
  return extractEquipmentErrorCode(err) === 'PROJECT_EQUIPMENT_CHECKOUT_LOCKED';
}

export function isEquipmentPhotoLimitError(err: unknown): boolean {
  return extractEquipmentErrorCode(err) === 'PROJECT_EQUIPMENT_PHOTO_LIMIT';
}

export function isEquipmentExpenseCurrencyMismatchError(err: unknown): boolean {
  return extractEquipmentErrorCode(err) === 'PROJECT_EQUIPMENT_EXPENSE_CURRENCY_MISMATCH';
}

export function isEquipmentExpenseZeroTotalError(err: unknown): boolean {
  return extractEquipmentErrorCode(err) === 'PROJECT_EQUIPMENT_EXPENSE_ZERO_TOTAL';
}

export function isEquipmentReturnBeforeCheckoutError(err: unknown): boolean {
  return extractEquipmentErrorCode(err) === 'PROJECT_EQUIPMENT_CHECKOUT_RETURN_BEFORE_CHECKOUT';
}

// ---------------------------------------------------------------------------
// Condition Photo HTTP Upload & Download Helpers
// ---------------------------------------------------------------------------

export function projectEquipmentPhotoUploadPath(projectId: string, checkoutId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/equipment-checkouts/${encodeURIComponent(checkoutId)}/photos`;
}

export function projectEquipmentPhotoDownloadPath(photoId: string): string {
  return `/api/projects/equipment-checkouts/photos/${encodeURIComponent(photoId)}`;
}

export type AuthenticatedEquipmentPhotoApiFetch = (
  path: string,
  init?: RequestInit & { orgSlug?: string | null },
) => Promise<Response>;

async function resolveApiFetch(
  doApiFetch?: AuthenticatedEquipmentPhotoApiFetch,
): Promise<AuthenticatedEquipmentPhotoApiFetch> {
  if (doApiFetch) return doApiFetch;
  const mod = await import('./http-fetch.ts');
  return mod.apiFetch;
}

/**
 * Uploads a JPEG/PNG/WebP equipment condition photo via multipart POST
 * `/api/projects/:projectId/equipment-checkouts/:checkoutId/photos`.
 */
export async function uploadProjectEquipmentPhoto(input: {
  projectId: string;
  checkoutId: string;
  file: File;
  kind: ProjectEquipmentPhotoKindContract;
  caption?: string | null | undefined;
  orgSlug?: string | null | undefined;
  doApiFetch?: AuthenticatedEquipmentPhotoApiFetch | undefined;
}): Promise<ProjectEquipmentPhotoUploadResult> {
  const checked = validateProjectEquipmentPhotoFile(input.file);
  if (!checked.ok) {
    throw new Error(`PROJECT_EQUIPMENT_PHOTO_INVALID:${checked.reason}`);
  }
  const trimmedCaption = (input.caption ?? '').trim();
  if (trimmedCaption.length > PROJECT_EQUIPMENT_PHOTO_CAPTION_MAX) {
    throw new Error('PROJECT_EQUIPMENT_PHOTO_CAPTION_TOO_LONG');
  }

  const form = new FormData();
  form.append('file', input.file, input.file.name || 'equipment-photo.jpg');
  form.append('kind', input.kind);
  if (trimmedCaption) {
    form.append('caption', trimmedCaption);
  }

  const fetchImpl = await resolveApiFetch(input.doApiFetch);
  const response = await retryWhileBusy(async () => {
    const res = await fetchImpl(
      projectEquipmentPhotoUploadPath(input.projectId, input.checkoutId),
      {
        method: 'POST',
        body: form,
        ...(input.orgSlug === undefined ? {} : { orgSlug: input.orgSlug }),
      },
    );
    if (!res.ok) {
      throw await apiErrorFromResponse(res);
    }
    return res;
  });
  const json: unknown = await response.json();
  return zEquipmentPhotoUploadResponse.parse(json);
}

/**
 * Fetches an authenticated equipment condition photo blob via GET
 * `/api/projects/equipment-checkouts/photos/:id` and verifies its MIME is a safe image type.
 */
export async function fetchProjectEquipmentPhotoBlob(input: {
  photoId: string;
  orgSlug?: string | null | undefined;
  signal?: AbortSignal | undefined;
  doApiFetch?: AuthenticatedEquipmentPhotoApiFetch | undefined;
}): Promise<Blob> {
  const fetchImpl = await resolveApiFetch(input.doApiFetch);
  const response = await fetchImpl(projectEquipmentPhotoDownloadPath(input.photoId), {
    method: 'GET',
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.orgSlug === undefined ? {} : { orgSlug: input.orgSlug }),
  });
  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }
  const headerMime = normalizeMime(response.headers.get('content-type'));
  if (!headerMime || BLOCKED_MIME_SET.has(headerMime) || !isSafeEquipmentPhotoMime(headerMime)) {
    throw new Error('UNSUPPORTED_FILE_TYPE');
  }
  const blob = await response.blob();
  const blobMime = normalizeMime(blob.type);
  if (blobMime && (BLOCKED_MIME_SET.has(blobMime) || !isSafeEquipmentPhotoMime(blobMime))) {
    throw new Error('UNSUPPORTED_FILE_TYPE');
  }
  return blob;
}
