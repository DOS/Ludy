// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 43B Slice 1 (#12912): Project Equipment, Machinery & Shared
// Tool Check-Out / Return Log contracts.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (s: string) => !s.includes('\u0000');
const zInstant = z.iso.datetime({ offset: true });

export const PROJECT_EQUIPMENT_ASSET_CODE_MAX = 64;
export const PROJECT_EQUIPMENT_ASSET_NAME_MAX = 200;
export const PROJECT_EQUIPMENT_ASSET_SERIAL_MAX = 120;
export const PROJECT_EQUIPMENT_ASSET_VENDOR_NAME_MAX = 200;
export const PROJECT_EQUIPMENT_ASSET_NOTES_MAX = 4000;
export const PROJECT_EQUIPMENT_ASSET_LIST_LIMIT_MAX = 100;
export const PROJECT_EQUIPMENT_ASSET_AMOUNT_MAX = '99999999999999.99';

export const PROJECT_EQUIPMENT_CHECKOUT_NUMBER_MAX = 64;
export const PROJECT_EQUIPMENT_CHECKOUT_CUSTODIAN_NAME_MAX = 200;
export const PROJECT_EQUIPMENT_CHECKOUT_NOTE_MAX = 4000;
export const PROJECT_EQUIPMENT_CHECKOUT_RETURN_NOTE_MAX = 4000;
export const PROJECT_EQUIPMENT_CHECKOUT_LIST_LIMIT_MAX = 100;
export const PROJECT_EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX = 36500;

export const PROJECT_EQUIPMENT_PHOTO_CAPTION_MAX = 500;
export const PROJECT_EQUIPMENT_PHOTO_FILENAME_MAX = 255;
export const PROJECT_EQUIPMENT_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
export const PROJECT_EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT = 30;

export const PROJECT_EQUIPMENT_ASSET_CATEGORIES_CONTRACT = [
  'machinery',
  'power_tool',
  'measuring',
  'vehicle',
  'scaffolding',
  'av_event',
  'other',
] as const;
export type ProjectEquipmentAssetCategoryContract =
  (typeof PROJECT_EQUIPMENT_ASSET_CATEGORIES_CONTRACT)[number];
export const zProjectEquipmentAssetCategory = z.enum(
  PROJECT_EQUIPMENT_ASSET_CATEGORIES_CONTRACT,
);

export const PROJECT_EQUIPMENT_ASSET_OWNERSHIP_KINDS_CONTRACT = ['owned', 'rented'] as const;
export type ProjectEquipmentAssetOwnershipKindContract =
  (typeof PROJECT_EQUIPMENT_ASSET_OWNERSHIP_KINDS_CONTRACT)[number];
export const zProjectEquipmentAssetOwnershipKind = z.enum(
  PROJECT_EQUIPMENT_ASSET_OWNERSHIP_KINDS_CONTRACT,
);

export const PROJECT_EQUIPMENT_ASSET_STATUSES_CONTRACT = [
  'available',
  'checked_out',
  'maintenance',
  'retired',
] as const;
export type ProjectEquipmentAssetStatusContract =
  (typeof PROJECT_EQUIPMENT_ASSET_STATUSES_CONTRACT)[number];
export const zProjectEquipmentAssetStatus = z.enum(PROJECT_EQUIPMENT_ASSET_STATUSES_CONTRACT);

export const PROJECT_EQUIPMENT_ASSET_UPDATABLE_STATUSES_CONTRACT = [
  'available',
  'maintenance',
  'retired',
] as const;
export type ProjectEquipmentAssetUpdatableStatusContract =
  (typeof PROJECT_EQUIPMENT_ASSET_UPDATABLE_STATUSES_CONTRACT)[number];
export const zProjectEquipmentAssetUpdatableStatus = z.enum(
  PROJECT_EQUIPMENT_ASSET_UPDATABLE_STATUSES_CONTRACT,
);

export const PROJECT_EQUIPMENT_CHECKOUT_STATUSES_CONTRACT = [
  'checked_out',
  'returned',
  'lost_damaged',
  'cancelled',
] as const;
export type ProjectEquipmentCheckoutStatusContract =
  (typeof PROJECT_EQUIPMENT_CHECKOUT_STATUSES_CONTRACT)[number];
export const zProjectEquipmentCheckoutStatus = z.enum(
  PROJECT_EQUIPMENT_CHECKOUT_STATUSES_CONTRACT,
);

export const PROJECT_EQUIPMENT_CHECKOUT_RETURN_OUTCOMES_CONTRACT = [
  'returned',
  'lost_damaged',
] as const;
export type ProjectEquipmentCheckoutReturnOutcomeContract =
  (typeof PROJECT_EQUIPMENT_CHECKOUT_RETURN_OUTCOMES_CONTRACT)[number];
export const zProjectEquipmentCheckoutReturnOutcome = z.enum(
  PROJECT_EQUIPMENT_CHECKOUT_RETURN_OUTCOMES_CONTRACT,
);

export const PROJECT_EQUIPMENT_CONDITIONS_CONTRACT = ['good', 'fair', 'damaged'] as const;
export type ProjectEquipmentConditionContract =
  (typeof PROJECT_EQUIPMENT_CONDITIONS_CONTRACT)[number];
export const zProjectEquipmentCondition = z.enum(PROJECT_EQUIPMENT_CONDITIONS_CONTRACT);

export const PROJECT_EQUIPMENT_PHOTO_KINDS_CONTRACT = [
  'checkout',
  'return',
  'damage',
] as const;
export type ProjectEquipmentPhotoKindContract =
  (typeof PROJECT_EQUIPMENT_PHOTO_KINDS_CONTRACT)[number];
export const zProjectEquipmentPhotoKind = z.enum(PROJECT_EQUIPMENT_PHOTO_KINDS_CONTRACT);

export const PROJECT_EQUIPMENT_PHOTO_ALLOWED_MIMES = [
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;
export type ProjectEquipmentPhotoAllowedMime =
  (typeof PROJECT_EQUIPMENT_PHOTO_ALLOWED_MIMES)[number];
export const zProjectEquipmentPhotoAllowedMime = z.enum(
  PROJECT_EQUIPMENT_PHOTO_ALLOWED_MIMES,
);

const CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const STORAGE_KEY_PATTERN = /^projects\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const NON_NEGATIVE_MONEY_INPUT_PATTERN = /^\d{1,14}(?:\.\d{1,2})?$/;
const MONEY_OUTPUT_2DP_PATTERN = /^\d+\.\d{2}$/;

const zCodeInput = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_EQUIPMENT_ASSET_CODE_MAX)
  .regex(
    CODE_PATTERN,
    'Code must start with a letter or digit and use letters, digits, ., _, or -',
  );

const zCurrencyInput = z
  .string()
  .trim()
  .toUpperCase()
  .regex(CURRENCY_PATTERN, 'Currency must be a 3-letter uppercase ISO code');

const zDailyRateInput = z
  .string()
  .trim()
  .regex(
    NON_NEGATIVE_MONEY_INPUT_PATTERN,
    'Daily rental rate must be a non-negative decimal string with up to 2 decimal places',
  );

const zMoneyOutput = z.string().regex(MONEY_OUTPUT_2DP_PATTERN, '2dp decimal string');

const zExpectedUpdatedAt = z
  .string()
  .min(1)
  .max(64)
  .refine(noNul, 'NUL is not allowed');

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

export interface ProjectEquipmentActiveCheckoutBrief {
  checkoutId: string;
  projectId: string;
  projectName: string | null;
  checkoutNumber: string;
  custodianMemberId: string | null;
  custodianName: string;
  checkedOutAt: string;
  expectedReturnDate: string | null;
  overdue: boolean;
}

export const zProjectEquipmentActiveCheckoutBrief: z.ZodType<
  ProjectEquipmentActiveCheckoutBrief,
  ProjectEquipmentActiveCheckoutBrief
> = z.strictObject({
  checkoutId: zId,
  projectId: zId,
  projectName: z.string().nullable(),
  checkoutNumber: z.string().min(1).max(PROJECT_EQUIPMENT_CHECKOUT_NUMBER_MAX),
  custodianMemberId: zId.nullable(),
  custodianName: z.string().max(PROJECT_EQUIPMENT_CHECKOUT_CUSTODIAN_NAME_MAX),
  checkedOutAt: z.string(),
  expectedReturnDate: zLocalDate.nullable(),
  overdue: z.boolean(),
});

export interface ProjectEquipmentAssetView {
  id: string;
  code: string;
  name: string;
  category: ProjectEquipmentAssetCategoryContract;
  ownershipKind: ProjectEquipmentAssetOwnershipKindContract;
  serialNumber: string;
  vendorName: string;
  dailyRentalRate: string | null;
  currency: string;
  status: ProjectEquipmentAssetStatusContract;
  notes: string;
  activeCheckout: ProjectEquipmentActiveCheckoutBrief | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectEquipmentAssetView: z.ZodType<
  ProjectEquipmentAssetView,
  ProjectEquipmentAssetView
> = z.strictObject({
  id: zId,
  code: z.string().min(1).max(PROJECT_EQUIPMENT_ASSET_CODE_MAX),
  name: z.string().min(1).max(PROJECT_EQUIPMENT_ASSET_NAME_MAX),
  category: zProjectEquipmentAssetCategory,
  ownershipKind: zProjectEquipmentAssetOwnershipKind,
  serialNumber: z.string().max(PROJECT_EQUIPMENT_ASSET_SERIAL_MAX),
  vendorName: z.string().max(PROJECT_EQUIPMENT_ASSET_VENDOR_NAME_MAX),
  dailyRentalRate: zMoneyOutput.nullable(),
  currency: z.string().regex(CURRENCY_PATTERN),
  status: zProjectEquipmentAssetStatus,
  notes: z.string().max(PROJECT_EQUIPMENT_ASSET_NOTES_MAX),
  activeCheckout: zProjectEquipmentActiveCheckoutBrief.nullable(),
  createdBy: zId,
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ProjectEquipmentPhotoItem {
  id: string;
  projectId: string;
  checkoutId: string;
  kind: ProjectEquipmentPhotoKindContract;
  storageKey: string;
  filename: string;
  mimeType: ProjectEquipmentPhotoAllowedMime;
  byteSize: number;
  sha256: string;
  caption: string;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
}

export const zProjectEquipmentPhotoItem: z.ZodType<
  ProjectEquipmentPhotoItem,
  ProjectEquipmentPhotoItem
> = z.strictObject({
  id: zId,
  projectId: zId,
  checkoutId: zId,
  kind: zProjectEquipmentPhotoKind,
  storageKey: z.string().min(1).max(300),
  filename: z.string().max(PROJECT_EQUIPMENT_PHOTO_FILENAME_MAX),
  mimeType: zProjectEquipmentPhotoAllowedMime,
  byteSize: z.number().int().min(1).max(PROJECT_EQUIPMENT_PHOTO_MAX_BYTES),
  sha256: z.string().regex(SHA256_PATTERN),
  caption: z.string().max(PROJECT_EQUIPMENT_PHOTO_CAPTION_MAX),
  createdBy: zId,
  createdByName: z.string().nullable(),
  createdAt: z.string(),
});

export interface ProjectEquipmentCheckoutView {
  id: string;
  projectId: string;
  projectName: string | null;
  assetId: string;
  assetCode: string;
  assetName: string;
  assetCategory: ProjectEquipmentAssetCategoryContract;
  assetOwnershipKind: ProjectEquipmentAssetOwnershipKindContract;
  assetStatus: ProjectEquipmentAssetStatusContract;
  checkoutNumber: string;
  status: ProjectEquipmentCheckoutStatusContract;
  custodianMemberId: string | null;
  custodianMemberName: string | null;
  custodianName: string;
  checkedOutAt: string;
  expectedReturnDate: string | null;
  returnedAt: string | null;
  overdue: boolean;
  checkoutCondition: ProjectEquipmentConditionContract;
  returnCondition: ProjectEquipmentConditionContract | null;
  dailyRentalRate: string | null;
  currency: string;
  rentalDays: number;
  rentalTotal: string | null;
  expenseId: string | null;
  checkoutNote: string;
  returnNote: string;
  tainted: boolean;
  photoCount: number;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectEquipmentCheckoutView: z.ZodType<
  ProjectEquipmentCheckoutView,
  ProjectEquipmentCheckoutView
> = z.strictObject({
  id: zId,
  projectId: zId,
  projectName: z.string().nullable(),
  assetId: zId,
  assetCode: z.string().min(1).max(PROJECT_EQUIPMENT_ASSET_CODE_MAX),
  assetName: z.string().min(1).max(PROJECT_EQUIPMENT_ASSET_NAME_MAX),
  assetCategory: zProjectEquipmentAssetCategory,
  assetOwnershipKind: zProjectEquipmentAssetOwnershipKind,
  assetStatus: zProjectEquipmentAssetStatus,
  checkoutNumber: z.string().min(1).max(PROJECT_EQUIPMENT_CHECKOUT_NUMBER_MAX),
  status: zProjectEquipmentCheckoutStatus,
  custodianMemberId: zId.nullable(),
  custodianMemberName: z.string().nullable(),
  custodianName: z.string().max(PROJECT_EQUIPMENT_CHECKOUT_CUSTODIAN_NAME_MAX),
  checkedOutAt: z.string(),
  expectedReturnDate: zLocalDate.nullable(),
  returnedAt: z.string().nullable(),
  overdue: z.boolean(),
  checkoutCondition: zProjectEquipmentCondition,
  returnCondition: zProjectEquipmentCondition.nullable(),
  dailyRentalRate: zMoneyOutput.nullable(),
  currency: z.string().regex(CURRENCY_PATTERN),
  rentalDays: z.number().int().nonnegative(),
  rentalTotal: zMoneyOutput.nullable(),
  expenseId: zId.nullable(),
  checkoutNote: z.string().max(PROJECT_EQUIPMENT_CHECKOUT_NOTE_MAX),
  returnNote: z.string().max(PROJECT_EQUIPMENT_CHECKOUT_RETURN_NOTE_MAX),
  tainted: z.boolean(),
  photoCount: z.number().int().nonnegative(),
  createdBy: zId,
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ProjectEquipmentCurrencyTotal {
  currency: string;
  totalRental: string;
  checkoutCount: number;
}

export const zProjectEquipmentCurrencyTotal: z.ZodType<
  ProjectEquipmentCurrencyTotal,
  ProjectEquipmentCurrencyTotal
> = z.strictObject({
  currency: z.string().regex(CURRENCY_PATTERN),
  totalRental: zMoneyOutput,
  checkoutCount: z.number().int().nonnegative(),
});

export interface ProjectEquipmentCheckoutSummary {
  projectId: string | null;
  totalAssets: number;
  availableAssets: number;
  checkedOutAssets: number;
  maintenanceAssets: number;
  retiredAssets: number;
  activeCheckouts: number;
  overdueCheckouts: number;
  returnedCount: number;
  lostDamagedCount: number;
  cancelledCount: number;
  rentalTotalsByCurrency: ProjectEquipmentCurrencyTotal[];
}

export const zProjectEquipmentCheckoutSummary: z.ZodType<
  ProjectEquipmentCheckoutSummary,
  ProjectEquipmentCheckoutSummary
> = z.strictObject({
  projectId: zId.nullable(),
  totalAssets: z.number().int().nonnegative(),
  availableAssets: z.number().int().nonnegative(),
  checkedOutAssets: z.number().int().nonnegative(),
  maintenanceAssets: z.number().int().nonnegative(),
  retiredAssets: z.number().int().nonnegative(),
  activeCheckouts: z.number().int().nonnegative(),
  overdueCheckouts: z.number().int().nonnegative(),
  returnedCount: z.number().int().nonnegative(),
  lostDamagedCount: z.number().int().nonnegative(),
  cancelledCount: z.number().int().nonnegative(),
  rentalTotalsByCurrency: z.array(zProjectEquipmentCurrencyTotal),
});

// ---------------------------------------------------------------------------
// Equipment Asset Query & Command Inputs / Outputs
// ---------------------------------------------------------------------------

export const zProjectEquipmentAssetListInput = z.strictObject({
  status: zProjectEquipmentAssetStatus.optional(),
  category: zProjectEquipmentAssetCategory.optional(),
  ownershipKind: zProjectEquipmentAssetOwnershipKind.optional(),
  search: z.string().trim().max(120).refine(noNul, 'NUL is not allowed').optional(),
  limit: z.number().int().min(1).max(PROJECT_EQUIPMENT_ASSET_LIST_LIMIT_MAX).default(50),
});
export type ProjectEquipmentAssetListInput = z.input<typeof zProjectEquipmentAssetListInput>;

export interface ProjectEquipmentAssetListResult {
  items: ProjectEquipmentAssetView[];
  canManageCatalog: boolean;
}

export const zProjectEquipmentAssetListResult: z.ZodType<
  ProjectEquipmentAssetListResult,
  ProjectEquipmentAssetListResult
> = z.strictObject({
  items: z.array(zProjectEquipmentAssetView).max(PROJECT_EQUIPMENT_ASSET_LIST_LIMIT_MAX),
  canManageCatalog: z.boolean(),
});

export const zProjectEquipmentAssetGetInput = z.strictObject({
  assetId: zId,
});
export type ProjectEquipmentAssetGetInput = z.input<typeof zProjectEquipmentAssetGetInput>;

export interface ProjectEquipmentAssetDetail {
  asset: ProjectEquipmentAssetView;
  recentCheckouts: ProjectEquipmentCheckoutView[];
  canManageCatalog: boolean;
}

export const zProjectEquipmentAssetDetail: z.ZodType<
  ProjectEquipmentAssetDetail,
  ProjectEquipmentAssetDetail
> = z.strictObject({
  asset: zProjectEquipmentAssetView,
  recentCheckouts: z.array(zProjectEquipmentCheckoutView).max(20),
  canManageCatalog: z.boolean(),
});

export const zProjectEquipmentAssetCreateInput = z.strictObject({
  code: zCodeInput.optional(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_EQUIPMENT_ASSET_NAME_MAX)
    .refine(noNul, 'NUL is not allowed'),
  category: zProjectEquipmentAssetCategory.default('other'),
  ownershipKind: zProjectEquipmentAssetOwnershipKind.default('owned'),
  serialNumber: z
    .string()
    .trim()
    .max(PROJECT_EQUIPMENT_ASSET_SERIAL_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  vendorName: z
    .string()
    .trim()
    .max(PROJECT_EQUIPMENT_ASSET_VENDOR_NAME_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  dailyRentalRate: zDailyRateInput.default('0.00'),
  currency: zCurrencyInput.default('VND'),
  status: zProjectEquipmentAssetUpdatableStatus.default('available'),
  notes: z
    .string()
    .trim()
    .max(PROJECT_EQUIPMENT_ASSET_NOTES_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
});
export type ProjectEquipmentAssetCreateInput = z.input<
  typeof zProjectEquipmentAssetCreateInput
>;

export const zProjectEquipmentAssetUpdateInput = z.strictObject({
  assetId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
  code: zCodeInput.optional(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_EQUIPMENT_ASSET_NAME_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  category: zProjectEquipmentAssetCategory.optional(),
  ownershipKind: zProjectEquipmentAssetOwnershipKind.optional(),
  serialNumber: z
    .string()
    .trim()
    .max(PROJECT_EQUIPMENT_ASSET_SERIAL_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  vendorName: z
    .string()
    .trim()
    .max(PROJECT_EQUIPMENT_ASSET_VENDOR_NAME_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  dailyRentalRate: zDailyRateInput.optional(),
  currency: zCurrencyInput.optional(),
  status: zProjectEquipmentAssetUpdatableStatus.optional(),
  notes: z
    .string()
    .trim()
    .max(PROJECT_EQUIPMENT_ASSET_NOTES_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
});
export type ProjectEquipmentAssetUpdateInput = z.input<
  typeof zProjectEquipmentAssetUpdateInput
>;

export const zProjectEquipmentAssetDeleteInput = z.strictObject({
  assetId: zId,
});
export type ProjectEquipmentAssetDeleteInput = z.input<
  typeof zProjectEquipmentAssetDeleteInput
>;

export interface ProjectEquipmentAssetMutateResult {
  asset: ProjectEquipmentAssetView;
}

export const zProjectEquipmentAssetMutateResult: z.ZodType<
  ProjectEquipmentAssetMutateResult,
  ProjectEquipmentAssetMutateResult
> = z.strictObject({
  asset: zProjectEquipmentAssetView,
});

export interface ProjectEquipmentAssetDeleteResult {
  assetId: string;
  deleted: boolean;
}

export const zProjectEquipmentAssetDeleteResult: z.ZodType<
  ProjectEquipmentAssetDeleteResult,
  ProjectEquipmentAssetDeleteResult
> = z.strictObject({
  assetId: zId,
  deleted: z.boolean(),
});

// ---------------------------------------------------------------------------
// Equipment Checkout Query & Command Inputs / Outputs
// ---------------------------------------------------------------------------

export const zProjectEquipmentCheckoutListInput = z.strictObject({
  projectId: zId.optional(),
  assetId: zId.optional(),
  status: zProjectEquipmentCheckoutStatus.optional(),
  overdueOnly: z.boolean().default(false),
  search: z.string().trim().max(120).refine(noNul, 'NUL is not allowed').optional(),
  limit: z.number().int().min(1).max(PROJECT_EQUIPMENT_CHECKOUT_LIST_LIMIT_MAX).default(50),
});
export type ProjectEquipmentCheckoutListInput = z.input<
  typeof zProjectEquipmentCheckoutListInput
>;

export interface ProjectEquipmentCheckoutListResult {
  projectId: string | null;
  items: ProjectEquipmentCheckoutView[];
  summary: ProjectEquipmentCheckoutSummary;
  canManage: boolean;
}

export const zProjectEquipmentCheckoutListResult: z.ZodType<
  ProjectEquipmentCheckoutListResult,
  ProjectEquipmentCheckoutListResult
> = z.strictObject({
  projectId: zId.nullable(),
  items: z.array(zProjectEquipmentCheckoutView).max(PROJECT_EQUIPMENT_CHECKOUT_LIST_LIMIT_MAX),
  summary: zProjectEquipmentCheckoutSummary,
  canManage: z.boolean(),
});

export const zProjectEquipmentCheckoutGetInput = z.strictObject({
  projectId: zId,
  checkoutId: zId,
});
export type ProjectEquipmentCheckoutGetInput = z.input<
  typeof zProjectEquipmentCheckoutGetInput
>;

export interface ProjectEquipmentCheckoutDetail {
  checkout: ProjectEquipmentCheckoutView;
  photos: ProjectEquipmentPhotoItem[];
  canManage: boolean;
}

export const zProjectEquipmentCheckoutDetail: z.ZodType<
  ProjectEquipmentCheckoutDetail,
  ProjectEquipmentCheckoutDetail
> = z.strictObject({
  checkout: zProjectEquipmentCheckoutView,
  photos: z.array(zProjectEquipmentPhotoItem).max(PROJECT_EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT),
  canManage: z.boolean(),
});

export const zProjectEquipmentCheckoutSummaryInput = z.strictObject({
  projectId: zId.optional(),
});
export type ProjectEquipmentCheckoutSummaryInput = z.input<
  typeof zProjectEquipmentCheckoutSummaryInput
>;

export interface ProjectEquipmentCheckoutSummaryResult {
  summary: ProjectEquipmentCheckoutSummary;
  canManage: boolean;
}

export const zProjectEquipmentCheckoutSummaryResult: z.ZodType<
  ProjectEquipmentCheckoutSummaryResult,
  ProjectEquipmentCheckoutSummaryResult
> = z.strictObject({
  summary: zProjectEquipmentCheckoutSummary,
  canManage: z.boolean(),
});

export const zProjectEquipmentCheckoutCreateInput = z.strictObject({
  projectId: zId,
  assetId: zId,
  checkoutNumber: zCodeInput.optional(),
  custodianMemberId: zId.nullable().optional(),
  custodianName: z
    .string()
    .trim()
    .max(PROJECT_EQUIPMENT_CHECKOUT_CUSTODIAN_NAME_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  checkedOutAt: zInstant.optional(),
  expectedReturnDate: zLocalDate.nullable().optional(),
  checkoutCondition: zProjectEquipmentCondition.default('good'),
  dailyRentalRate: zDailyRateInput.optional(),
  currency: zCurrencyInput.optional(),
  checkoutNote: z
    .string()
    .trim()
    .max(PROJECT_EQUIPMENT_CHECKOUT_NOTE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
});
export type ProjectEquipmentCheckoutCreateInput = z.input<
  typeof zProjectEquipmentCheckoutCreateInput
>;

export const zProjectEquipmentCheckoutUpdateInput = z.strictObject({
  projectId: zId,
  checkoutId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
  custodianMemberId: zId.nullable().optional(),
  custodianName: z
    .string()
    .trim()
    .max(PROJECT_EQUIPMENT_CHECKOUT_CUSTODIAN_NAME_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  expectedReturnDate: zLocalDate.nullable().optional(),
  checkoutCondition: zProjectEquipmentCondition.optional(),
  dailyRentalRate: zDailyRateInput.optional(),
  currency: zCurrencyInput.optional(),
  checkoutNote: z
    .string()
    .trim()
    .max(PROJECT_EQUIPMENT_CHECKOUT_NOTE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
});
export type ProjectEquipmentCheckoutUpdateInput = z.input<
  typeof zProjectEquipmentCheckoutUpdateInput
>;

export const zProjectEquipmentCheckoutReturnInput = z.strictObject({
  projectId: zId,
  checkoutId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
  outcome: zProjectEquipmentCheckoutReturnOutcome.default('returned'),
  returnedAt: zInstant.optional(),
  returnCondition: zProjectEquipmentCondition,
  rentalDays: z
    .number()
    .int()
    .min(0)
    .max(PROJECT_EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX)
    .optional(),
  nextAssetStatus: zProjectEquipmentAssetUpdatableStatus.optional(),
  returnNote: z
    .string()
    .trim()
    .max(PROJECT_EQUIPMENT_CHECKOUT_RETURN_NOTE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  recordExpense: z.boolean().default(false),
  expenseBillable: z.boolean().default(false),
});
export type ProjectEquipmentCheckoutReturnInput = z.input<
  typeof zProjectEquipmentCheckoutReturnInput
>;

export const zProjectEquipmentCheckoutCancelInput = z.strictObject({
  projectId: zId,
  checkoutId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
  reason: z
    .string()
    .trim()
    .max(PROJECT_EQUIPMENT_CHECKOUT_RETURN_NOTE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
});
export type ProjectEquipmentCheckoutCancelInput = z.input<
  typeof zProjectEquipmentCheckoutCancelInput
>;

export interface ProjectEquipmentCheckoutMutateResult {
  checkout: ProjectEquipmentCheckoutView;
  asset: ProjectEquipmentAssetView;
  summary: ProjectEquipmentCheckoutSummary;
  expenseId: string | null;
}

export const zProjectEquipmentCheckoutMutateResult: z.ZodType<
  ProjectEquipmentCheckoutMutateResult,
  ProjectEquipmentCheckoutMutateResult
> = z.strictObject({
  checkout: zProjectEquipmentCheckoutView,
  asset: zProjectEquipmentAssetView,
  summary: zProjectEquipmentCheckoutSummary,
  expenseId: zId.nullable(),
});

// ---------------------------------------------------------------------------
// Internal Photo Attach / Download Meta & Public Delete Contracts
// ---------------------------------------------------------------------------

export const zProjectEquipmentPhotoAttachInput = z.strictObject({
  projectId: zId,
  checkoutId: zId,
  photoId: zId,
  kind: zProjectEquipmentPhotoKind.default('checkout'),
  storageKey: z.string().regex(STORAGE_KEY_PATTERN, 'Invalid equipment photo storage key'),
  filename: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_EQUIPMENT_PHOTO_FILENAME_MAX)
    .refine(noNul, 'NUL is not allowed'),
  mimeType: zProjectEquipmentPhotoAllowedMime,
  byteSize: z.number().int().min(1).max(PROJECT_EQUIPMENT_PHOTO_MAX_BYTES),
  sha256: z.string().regex(SHA256_PATTERN, 'Invalid sha256'),
  caption: z
    .string()
    .trim()
    .max(PROJECT_EQUIPMENT_PHOTO_CAPTION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  storageReservationId: zId.optional(),
});
export type ProjectEquipmentPhotoAttachInput = z.input<
  typeof zProjectEquipmentPhotoAttachInput
>;

export const zProjectEquipmentPhotoDeleteInput = z.strictObject({
  projectId: zId,
  checkoutId: zId,
  photoId: zId,
});
export type ProjectEquipmentPhotoDeleteInput = z.input<
  typeof zProjectEquipmentPhotoDeleteInput
>;

export interface ProjectEquipmentPhotoDeleteResult {
  projectId: string;
  checkoutId: string;
  photoId: string;
  deleted: boolean;
}

export const zProjectEquipmentPhotoDeleteResult: z.ZodType<
  ProjectEquipmentPhotoDeleteResult,
  ProjectEquipmentPhotoDeleteResult
> = z.strictObject({
  projectId: zId,
  checkoutId: zId,
  photoId: zId,
  deleted: z.boolean(),
});

export const zProjectEquipmentPhotoDownloadMetaInput = z.strictObject({
  photoId: zId,
});
export type ProjectEquipmentPhotoDownloadMetaInput = z.input<
  typeof zProjectEquipmentPhotoDownloadMetaInput
>;
