// SPDX-License-Identifier: AGPL-3.0-only
// Unit and static-contract tests for Mobile Project Equipment, Machinery & Shared Tool
// Check-Out / Return Log, Condition Photos, Offline Queue, and Click-Only @Vy Advisor
// (Wave 44A Slice 1, issue #13005).

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { CryptoPort } from '../src/auth/pkce.ts';
import type { SessionState } from '../src/auth/session.ts';
import type { KeyValue } from '../src/auth/vault.ts';
import { MESSAGES } from '../src/i18n.ts';
import type { CapturedReceiptAsset, ReceiptBlobPort } from '../src/platform/media.ts';
import { wipeLocalMobileData } from '../src/screens/account/model.ts';
import {
  EQUIPMENT_MESSAGES_EN,
  EQUIPMENT_MESSAGES_VI,
} from '../src/screens/teamwork/i18n-equipment.ts';
import { computeBytesSha256Hex } from '../src/screens/teamwork/photo-queue.ts';
import {
  EQUIPMENT_ASSET_CATEGORIES,
  EQUIPMENT_ASSET_OWNERSHIP_KINDS,
  EQUIPMENT_ASSET_STATUSES,
  EQUIPMENT_CHECKOUT_STATUSES,
  EQUIPMENT_CONDITIONS,
  EQUIPMENT_PHOTO_KINDS,
  EQUIPMENT_PHOTO_MAX_BYTES,
  EQUIPMENT_QUEUE_BUSY_RETRY_MS,
  MAX_EQUIPMENT_IDEMPOTENCY_REPLAY_AGE_MS,
  MAX_EQUIPMENT_PHOTO_PREVIEW_CACHE,
  MAX_EQUIPMENT_QUEUE_CHUNK_BYTES,
  MAX_OFFLINE_EQUIPMENT_CHECKOUTS,
  MAX_OFFLINE_EQUIPMENT_PHOTOS,
  MAX_OFFLINE_EQUIPMENT_PHOTOS_PER_DRAFT,
  MAX_OFFLINE_EQUIPMENT_RETURNS,
  applyEquipmentProposalOnServer,
  applyMutatedAssetToList,
  applyMutatedCheckoutToList,
  bindEquipmentQueueSessionWipe,
  buildEquipmentPhotoUploadHeaderFilename,
  buildEquipmentProposalSignature,
  canApplyEquipmentProposal,
  canCancelEquipmentCheckout,
  canCreateEquipmentCheckout,
  canDeleteEquipmentAsset,
  canDeleteEquipmentPhoto,
  canEditEquipmentAssetStatus,
  canEditEquipmentCheckout,
  canLoadMoreEquipmentAssets,
  canLoadMoreEquipmentCheckouts,
  canReturnEquipmentCheckout,
  canUploadEquipmentPhoto,
  canUseEquipmentAdvisor,
  cancelEquipmentCheckoutOnServer,
  classifyEquipmentError,
  computeElapsedRentalDaysClient,
  computeEquipmentQueueRetrySchedule,
  computeEquipmentSyncBackoffMs,
  computeRentalTotalPreview,
  countEquipmentQueueItems,
  createEquipmentActionLock,
  createEquipmentAssetOnServer,
  createEquipmentCheckoutOnServer,
  createEquipmentRequestFence,
  createTeamworkEquipmentQueue,
  defaultPostReturnAssetStatus,
  deleteEquipmentAssetOnServer,
  deleteEquipmentPhotoOnServer,
  equipmentAdvisorAiStateLabelKey,
  equipmentAdvisorCategoryLabelKey,
  equipmentAdvisorCategoryTone,
  equipmentAdvisorPriorityLabelKey,
  equipmentAdvisorPriorityTone,
  equipmentAdvisorProposalKindLabelKey,
  equipmentAdvisorSeverityLabelKey,
  equipmentAdvisorSeverityTone,
  equipmentAdvisorVerdictLabelKey,
  equipmentAdvisorVerdictTone,
  equipmentAssetStatusLabelKey,
  equipmentAssetStatusTone,
  equipmentCategoryLabelKey,
  equipmentCheckoutStatusLabelKey,
  equipmentCheckoutStatusTone,
  equipmentConditionLabelKey,
  equipmentConditionTone,
  equipmentCurrencyScale,
  equipmentOwnershipLabelKey,
  equipmentPhotoKindLabelKey,
  equipmentPhotoKindTone,
  evaluateRecordExpenseGate,
  evictEquipmentPhotoPreviewsOverBudget,
  extractEquipmentErrorCode,
  fetchProjectEquipmentPhotoPreviewOnServer,
  flushEquipmentQueue,
  formatEquipmentMoneyDisplay,
  getEquipmentAssetOnServer,
  getEquipmentCheckoutOnServer,
  getEquipmentCheckoutSummaryOnServer,
  isAllowedEquipmentPhotoMime,
  isEquipmentQueueIdempotencyExpired,
  isPositiveEquipmentAmount,
  isPostReturnAssetStatusAllowed,
  isQueuedEquipmentMutationAutoRetryEligible,
  isQueuedEquipmentPhotoAutoRetryEligible,
  isValidEquipmentCode,
  isValidEquipmentCurrency,
  isValidEquipmentDailyRate,
  isValidEquipmentLocalDate,
  listEquipmentAssetsOnServer,
  listEquipmentCheckoutsOnServer,
  loadEquipmentProjectContextOnServer,
  normalizeEquipmentMoney,
  parseEquipmentRentalDaysInput,
  removeDeletedAssetFromList,
  resolveEffectiveEquipmentCanManage,
  returnEquipmentCheckoutOnServer,
  runEquipmentAdvisorOnServer,
  sharedEquipmentIdempotencyStore,
  shouldRetainEquipmentIdempotencyKeyAfterError,
  updateEquipmentAssetOnServer,
  updateEquipmentCheckoutOnServer,
  uploadSingleEquipmentPhoto,
  validateEquipmentAssetFormInput,
  validateEquipmentCheckoutFormInput,
  validateEquipmentPhotoAsset,
  watchEquipmentQueuePendingCount,
  type EquipmentAdvisorApiResult,
  type EquipmentAdvisorIssueCategory,
  type EquipmentAdvisorProposal,
  type EquipmentAssetView,
  type EquipmentCheckoutSummary,
  type EquipmentCheckoutView,
  type EquipmentClient,
  type EquipmentPhotoItem,
  type EquipmentPhotoPreviewCacheEntry,
  type EquipmentQueueScope,
  type EquipmentSessionSource,
  type QueuedEquipmentPhotoUpload,
} from '../src/screens/teamwork/equipment-model.ts';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../src');

const TEST_ORG_ID = '11111111-1111-4111-8111-111111111111';
const TEST_ORG_ID_2 = '22222222-2222-4222-8222-222222222222';
const TEST_USER_ID = '33333333-3333-4333-8333-333333333333';
const TEST_USER_ID_2 = '44444444-4444-4444-8444-444444444444';
const TEST_PROJECT_ID = '55555555-5555-4555-8555-555555555555';
const TEST_ASSET_ID = '66666666-6666-4666-8666-666666666666';
const TEST_CHECKOUT_ID = '77777777-7777-4777-8777-777777777777';
const TEST_PHOTO_ID = '88888888-8888-4888-8888-888888888888';
const TEST_EXPENSE_ID = '99999999-9999-4999-8999-999999999999';
const TEST_TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
]);
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

function fakeCrypto(seed = 1): CryptoPort {
  let n = seed;
  return {
    randomBytes(len: number): Uint8Array {
      n += 1;
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) {
        out[i] = (n * 37 + i * 19) & 0xff;
      }
      return out;
    },
    async sha256(bytes: Uint8Array): Promise<Uint8Array> {
      const digest = createHash('sha256').update(bytes).digest();
      return new Uint8Array(digest.buffer, digest.byteOffset, digest.byteLength);
    },
  };
}

function makeMemoryKv(): KeyValue & { dump: () => Map<string, string> } {
  const store = new Map<string, string>();
  return {
    async get(key: string): Promise<string | null> {
      return store.get(key) ?? null;
    },
    async set(key: string, value: string): Promise<void> {
      store.set(key, value);
    },
    async remove(key: string): Promise<void> {
      store.delete(key);
    },
    dump: () => store,
  };
}

function makeBlobPort(map: Record<string, Uint8Array> = {}): ReceiptBlobPort {
  return {
    async readBytes(uri: string): Promise<Uint8Array> {
      const found = map[uri];
      if (!found) throw new Error(`Missing local file: ${uri}`);
      return found;
    },
  };
}

function makeKernelError(code: string, status = 409, message = code): Error & {
  code: string;
  status: number;
} {
  return Object.assign(new Error(message), { code, status });
}

const SCOPE_A: EquipmentQueueScope = {
  serverUrl: 'https://app.ludy.vn',
  orgId: TEST_ORG_ID,
  orgSlug: 'cong-ty-a',
  userId: TEST_USER_ID,
};

const SCOPE_B_ORG: EquipmentQueueScope = {
  serverUrl: 'https://app.ludy.vn',
  orgId: TEST_ORG_ID_2,
  orgSlug: 'cong-ty-b',
  userId: TEST_USER_ID,
};

const SCOPE_C_USER: EquipmentQueueScope = {
  serverUrl: 'https://app.ludy.vn',
  orgId: TEST_ORG_ID,
  orgSlug: 'cong-ty-a',
  userId: TEST_USER_ID_2,
};

function makeAsset(overrides: Partial<EquipmentAssetView> = {}): EquipmentAssetView {
  return {
    id: TEST_ASSET_ID,
    code: 'EXC-01',
    name: 'May xuc mini Kubota',
    category: 'machinery',
    ownershipKind: 'rented',
    serialNumber: 'KB-9921',
    vendorName: 'Cong ty Cho Thue A',
    dailyRentalRate: '1500000.00',
    currency: 'VND',
    status: 'available',
    notes: 'Bao duong dinh ky',
    activeCheckout: null,
    createdBy: TEST_USER_ID,
    createdByName: 'Nguyen Van A',
    createdAt: '2026-12-20T08:00:00Z',
    updatedAt: '2026-12-20T08:00:00Z',
    ...overrides,
  };
}

function makeCheckout(overrides: Partial<EquipmentCheckoutView> = {}): EquipmentCheckoutView {
  return {
    id: TEST_CHECKOUT_ID,
    projectId: TEST_PROJECT_ID,
    projectName: 'Du an A',
    assetId: TEST_ASSET_ID,
    assetCode: 'EXC-01',
    assetName: 'May xuc mini Kubota',
    assetCategory: 'machinery',
    assetOwnershipKind: 'rented',
    assetStatus: 'checked_out',
    checkoutNumber: 'EQ-001',
    status: 'checked_out',
    custodianMemberId: null,
    custodianMemberName: null,
    custodianName: 'Nguyen Van A',
    checkedOutAt: '2026-12-20T08:00:00Z',
    expectedReturnDate: '2026-12-24',
    returnedAt: null,
    overdue: false,
    checkoutCondition: 'good',
    returnCondition: null,
    dailyRentalRate: '1500000.00',
    currency: 'VND',
    rentalDays: 0,
    rentalTotal: null,
    expenseId: null,
    checkoutNote: 'Giao tai cong truong',
    returnNote: '',
    tainted: false,
    photoCount: 1,
    createdBy: TEST_USER_ID,
    createdByName: 'Nguyen Van A',
    createdAt: '2026-12-20T08:00:00Z',
    updatedAt: '2026-12-20T08:00:00Z',
    ...overrides,
  };
}

function makeSummary(overrides: Partial<EquipmentCheckoutSummary> = {}): EquipmentCheckoutSummary {
  return {
    projectId: TEST_PROJECT_ID,
    totalAssets: 5,
    availableAssets: 3,
    checkedOutAssets: 1,
    maintenanceAssets: 1,
    retiredAssets: 0,
    activeCheckouts: 2,
    overdueCheckouts: 1,
    returnedCount: 1,
    lostDamagedCount: 0,
    cancelledCount: 0,
    rentalTotalsByCurrency: [{ currency: 'VND', totalRental: '4500000.00', checkoutCount: 1 }],
    ...overrides,
  };
}

function makePhoto(overrides: Partial<EquipmentPhotoItem> = {}): EquipmentPhotoItem {
  return {
    id: TEST_PHOTO_ID,
    projectId: TEST_PROJECT_ID,
    checkoutId: TEST_CHECKOUT_ID,
    kind: 'checkout',
    storageKey: `orgs/${TEST_ORG_ID}/projects/${TEST_PROJECT_ID}/equipment-photos/${TEST_PHOTO_ID}.jpg`,
    filename: 'front.jpg',
    mimeType: 'image/jpeg',
    byteSize: JPEG_BYTES.byteLength,
    sha256: createHash('sha256').update(JPEG_BYTES).digest('hex'),
    caption: 'Mat truoc may',
    createdBy: TEST_USER_ID,
    createdByName: 'Nguyen Van A',
    createdAt: '2026-12-20T08:05:00Z',
    ...overrides,
  };
}

function makeProposal(
  overrides: Partial<EquipmentAdvisorProposal> = {},
): EquipmentAdvisorProposal {
  return {
    id: 'prop-1',
    kind: 'create_followup_task',
    priority: 'high',
    checkoutId: TEST_CHECKOUT_ID,
    checkoutNumber: 'EQ-001',
    assetId: TEST_ASSET_ID,
    assetCode: 'EXC-01',
    title: 'Thu hoi may xuc EXC-01 qua han',
    description: 'Lien he Nguyen Van A de thu hoi thiet bi EXC-01 qua han 3 ngay.',
    rationale: 'Phieu EQ-001 qua han 3 ngay va dang tinh phi thue ngay.',
    categories: ['overdue_checkout'],
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

function makeAdvisorResult(
  overrides: Partial<EquipmentAdvisorApiResult> = {},
): EquipmentAdvisorApiResult {
  return {
    projectId: TEST_PROJECT_ID,
    projectName: 'Du an A',
    checkoutId: TEST_CHECKOUT_ID,
    assetId: null,
    asOfDate: '2026-12-26',
    locale: 'vi',
    mode: 'ai',
    aiState: 'used',
    agent: 'gm',
    operation: 'projects.equipment_advisor',
    verdict: 'attention',
    summary: 'Co 1 phieu muon thiet bi qua han can thu hoi.',
    stats: {
      totalAssets: 5,
      activeCheckouts: 2,
      overdueCheckouts: 1,
      rentedActiveCheckouts: 1,
      accruedRentalBurnByCurrency: [
        { currency: 'VND', accruedAmount: '4500000.00', activeRentedCount: 1 },
      ],
      rentalBurnRedacted: false,
      missingPhotoCount: 1,
      damagedOrLostCount: 0,
      unrecordedRentalExpenseCount: 1,
      longMaintenanceAssetCount: 1,
      criticalCount: 1,
      warnCount: 0,
      infoCount: 0,
    },
    highlights: ['1 phieu qua han tra can xu ly som'],
    findings: [
      {
        id: 'find-1',
        severity: 'critical',
        category: 'overdue_checkout',
        checkoutId: TEST_CHECKOUT_ID,
        checkoutNumber: 'EQ-001',
        assetId: TEST_ASSET_ID,
        assetCode: 'EXC-01',
        title: 'Phieu EQ-001 qua han 3 ngay',
        detail: 'EXC-01 du kien tra 2026-12-24 nhung chua tra.',
      },
    ],
    auditChecklistDraft: '1. Kiem tra tinh trang may EXC-01\n2. Chup anh ban giao sau khi tra',
    proposals: [makeProposal()],
    verifiedCategories: ['overdue_checkout'],
    notice: null,
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

function makeCapturedJpeg(overrides: Partial<CapturedReceiptAsset> = {}): CapturedReceiptAsset {
  return {
    uri: 'file:///tmp/photo-1.jpg',
    bytes: JPEG_BYTES,
    filename: 'photo-1.jpg',
    mimeType: 'image/jpeg',
    sizeBytes: JPEG_BYTES.byteLength,
    ...overrides,
  };
}

function makeMockClient(overrides: Partial<EquipmentClient['projects']> = {}): EquipmentClient {
  const asset = makeAsset();
  const checkout = makeCheckout();
  const summary = makeSummary();
  const photo = makePhoto();
  const advisor = makeAdvisorResult();

  return {
    projects: {
      board: vi.fn(async () => ({
        members: [
          {
            userId: TEST_USER_ID,
            role: 'admin',
            displayName: 'Nguyen Van A',
            email: 'a@example.com',
            onProject: true,
          },
        ],
      })) as unknown as NonNullable<EquipmentClient['projects']['board']>,
      get: vi.fn(async () => ({
        id: TEST_PROJECT_ID,
        name: 'Du an A',
        budgetCurrency: 'VND',
        status: 'active',
      })) as unknown as NonNullable<EquipmentClient['projects']['get']>,
      equipmentAssets: {
        list: vi.fn(async () => ({ items: [asset], canManageCatalog: true })),
        get: vi.fn(async () => ({ asset, recentCheckouts: [checkout], canManageCatalog: true })),
        create: vi.fn(async () => ({ asset })),
        update: vi.fn(async () => ({ asset })),
        delete: vi.fn(async () => ({ assetId: asset.id, deleted: true })),
      },
      equipmentCheckouts: {
        list: vi.fn(async () => ({
          projectId: TEST_PROJECT_ID,
          items: [checkout],
          summary,
          canManage: true,
        })),
        get: vi.fn(async () => ({ checkout, photos: [photo], canManage: true })),
        summary: vi.fn(async () => ({ summary, canManage: true })),
        create: vi.fn(async () => ({ checkout, asset, summary, expenseId: null })),
        update: vi.fn(async () => ({ checkout, asset, summary, expenseId: null })),
        returnCheckout: vi.fn(async () => ({
          checkout: makeCheckout({
            status: 'returned',
            returnedAt: '2026-12-23T10:00:00Z',
            returnCondition: 'good',
            rentalDays: 4,
            rentalTotal: '6000000.00',
            expenseId: TEST_EXPENSE_ID,
          }),
          asset: makeAsset({ status: 'available' }),
          summary,
          expenseId: TEST_EXPENSE_ID,
        })),
        cancel: vi.fn(async () => ({
          checkout: makeCheckout({ status: 'cancelled' }),
          asset: makeAsset({ status: 'available' }),
          summary,
          expenseId: null,
        })),
        deletePhoto: vi.fn(async () => ({
          projectId: TEST_PROJECT_ID,
          checkoutId: TEST_CHECKOUT_ID,
          photoId: photo.id,
          deleted: true,
        })),
      },
      equipmentAdvisor: {
        analyze: vi.fn(async () => advisor),
        applyProposal: vi.fn(async () => ({
          taskId: TEST_TASK_ID,
          noteId: null,
          checkoutId: TEST_CHECKOUT_ID,
          assetId: TEST_ASSET_ID,
          kind: 'create_followup_task' as const,
          tainted: true as const,
        })),
      },
      ...overrides,
    },
  };
}

describe('equipment exact scaled-BigInt money math and rental previews', () => {
  it('computes currency scales and normalizes money with ROUND_HALF_UP and zero float drift', () => {
    expect(equipmentCurrencyScale('VND')).toBe(0);
    expect(equipmentCurrencyScale('vnd')).toBe(0);
    expect(equipmentCurrencyScale('USD')).toBe(2);
    expect(equipmentCurrencyScale('EUR')).toBe(2);

    expect(normalizeEquipmentMoney('1500000', 'VND')).toBe('1500000');
    expect(normalizeEquipmentMoney('1500000.5', 'VND')).toBe('1500001');
    expect(normalizeEquipmentMoney('1500000.4', 'VND')).toBe('1500000');
    expect(normalizeEquipmentMoney('19.995', 'USD')).toBe('20.00');
    expect(normalizeEquipmentMoney('19.994', 'USD')).toBe('19.99');
    expect(normalizeEquipmentMoney('0.10', 'USD')).toBe('0.10');
    expect(normalizeEquipmentMoney('0', 'VND')).toBe('0');
    expect(normalizeEquipmentMoney('0', 'USD')).toBe('0.00');
    expect(normalizeEquipmentMoney('-5', 'USD')).toBeNull();
    expect(normalizeEquipmentMoney('abc', 'VND')).toBeNull();
    expect(normalizeEquipmentMoney('', 'USD')).toBeNull();

    expect(isPositiveEquipmentAmount('1')).toBe(true);
    expect(isPositiveEquipmentAmount('0.01')).toBe(true);
    expect(isPositiveEquipmentAmount('0')).toBe(false);
    expect(isPositiveEquipmentAmount('0.00')).toBe(false);
    expect(isPositiveEquipmentAmount(null)).toBe(false);
    expect(isPositiveEquipmentAmount('-10')).toBe(false);

    expect(isValidEquipmentDailyRate('', 'VND')).toBe(false);
    expect(isValidEquipmentDailyRate('250000', 'VND')).toBe(true);
    expect(isValidEquipmentDailyRate('12.34', 'USD')).toBe(true);
    expect(isValidEquipmentDailyRate('12.345', 'USD')).toBe(false);
    expect(isValidEquipmentDailyRate('-1', 'USD')).toBe(false);
  });

  it('computes exact rental totals (0dp VND, 2dp USD/EUR) and avoids $null or NaN on redaction', () => {
    // 0.10 * 3 = 0.30 (no JS 0.30000000000000004 float drift)
    const usdPreview = computeRentalTotalPreview({
      dailyRentalRate: '0.10',
      rentalDays: 3,
      currency: 'USD',
    });
    expect(usdPreview).toEqual({
      rentalTotal2dp: '0.30',
      displayValue: '0.30',
      isPositive: true,
    });

    // 19.99 * 7 = 139.93
    const eurPreview = computeRentalTotalPreview({
      dailyRentalRate: '19.99',
      rentalDays: 7,
      currency: 'EUR',
    });
    expect(eurPreview).toEqual({
      rentalTotal2dp: '139.93',
      displayValue: '139.93',
      isPositive: true,
    });

    // VND 0dp: 1500000 * 4 = 6000000
    const vndPreview = computeRentalTotalPreview({
      dailyRentalRate: '1500000',
      rentalDays: 4,
      currency: 'VND',
    });
    expect(vndPreview).toEqual({
      rentalTotal2dp: '6000000.00',
      displayValue: '6000000',
      isPositive: true,
    });

    // Redacted / null daily rate returns null (never NaN or $null)
    expect(
      computeRentalTotalPreview({
        dailyRentalRate: null,
        rentalDays: 4,
        currency: 'VND',
      }),
    ).toBeNull();

    // Zero rate yields non-positive preview
    const zeroPreview = computeRentalTotalPreview({
      dailyRentalRate: '0',
      rentalDays: 2,
      currency: 'VND',
    });
    expect(zeroPreview?.isPositive).toBe(false);
    expect(zeroPreview?.displayValue).toBe('0');

    // Elapsed days calculation
    expect(
      computeElapsedRentalDaysClient('2026-12-25T10:00:00Z', new Date('2026-12-20T10:00:00Z')),
    ).toBe(0);
    expect(
      computeElapsedRentalDaysClient('2026-12-20T10:00:00Z', new Date('2026-12-20T11:00:00Z')),
    ).toBe(1);
    expect(
      computeElapsedRentalDaysClient('2026-12-20T08:00:00Z', new Date('2026-12-23T12:00:00Z')),
    ).toBe(4);

    // Display formatting never outputs $null or NaN
    expect(formatEquipmentMoneyDisplay(null, 'VND', 'vi')).toBeNull();
    expect(formatEquipmentMoneyDisplay(undefined, 'USD', 'en')).toBeNull();
    expect(formatEquipmentMoneyDisplay('NaN', 'USD', 'en')).toBeNull();
    const formattedVnd = formatEquipmentMoneyDisplay('1500000', 'VND', 'vi');
    expect(formattedVnd).toBeTruthy();
    expect(formattedVnd).not.toContain('null');
    expect(formattedVnd).not.toContain('NaN');
  });
});

describe('equipment RBAC, lifecycle, recordExpense opt-in gate, and post-return rules', () => {
  it('enforces project lifecycle & role gates across viewers, members, managers, and admins', () => {
    const activeManager = { canManage: true, projectStatus: 'active', isTemplate: false };
    const activeMember = { canManage: false, projectStatus: 'active', isTemplate: false };
    const archivedManager = { canManage: true, projectStatus: 'archived', isTemplate: false };
    const templateManager = { canManage: true, projectStatus: 'active', isTemplate: true };

    const activeCheckout = makeCheckout({ status: 'checked_out' });
    const returnedCheckout = makeCheckout({ status: 'returned', expenseId: null });
    const expensedCheckout = makeCheckout({ status: 'returned', expenseId: TEST_EXPENSE_ID });
    const cancelledCheckout = makeCheckout({ status: 'cancelled' });

    expect(canCreateEquipmentCheckout(activeManager)).toBe(true);
    expect(canCreateEquipmentCheckout(activeMember)).toBe(false);
    expect(canCreateEquipmentCheckout(archivedManager)).toBe(false);
    expect(canCreateEquipmentCheckout(templateManager)).toBe(false);

    expect(canEditEquipmentCheckout(activeCheckout, activeManager)).toBe(true);
    expect(canEditEquipmentCheckout(returnedCheckout, activeManager)).toBe(false);
    expect(canEditEquipmentCheckout(activeCheckout, archivedManager)).toBe(false);

    // Return allowed on archived projects too (except templates)
    expect(canReturnEquipmentCheckout(activeCheckout, activeManager)).toBe(true);
    expect(canReturnEquipmentCheckout(activeCheckout, archivedManager)).toBe(true);
    expect(canReturnEquipmentCheckout(activeCheckout, templateManager)).toBe(false);
    expect(canReturnEquipmentCheckout(activeCheckout, activeMember)).toBe(false);
    expect(canReturnEquipmentCheckout(returnedCheckout, activeManager)).toBe(false);

    // Archived-project manager parity: backend returns canManage=false on archived projects,
    // so effectiveCanManage preserves manager capability for Return/Cancel and rental totals
    // while new check-outs remain blocked.
    const archivedEffectiveManage = resolveEffectiveEquipmentCanManage({
      isArchived: true,
      propCanManage: true,
      serverCanManage: false,
    });
    expect(archivedEffectiveManage).toBe(true);
    const archivedManagerFromServer = {
      canManage: archivedEffectiveManage,
      projectStatus: 'archived',
      isTemplate: false,
    };
    expect(canReturnEquipmentCheckout(activeCheckout, archivedManagerFromServer)).toBe(true);
    expect(canCancelEquipmentCheckout(activeCheckout, archivedManagerFromServer)).toBe(true);
    expect(canCreateEquipmentCheckout(archivedManagerFromServer)).toBe(false);
    expect(
      resolveEffectiveEquipmentCanManage({
        isArchived: true,
        propCanManage: false,
        serverCanManage: false,
      }),
    ).toBe(false);
    expect(
      resolveEffectiveEquipmentCanManage({
        isArchived: false,
        propCanManage: true,
        serverCanManage: false,
      }),
    ).toBe(false);
    expect(
      resolveEffectiveEquipmentCanManage({
        isArchived: false,
        propCanManage: true,
        serverCanManage: null,
      }),
    ).toBe(true);

    // Cancel allowed on checked_out (including archived), forbidden if expenseId already linked
    expect(canCancelEquipmentCheckout(activeCheckout, activeManager)).toBe(true);
    expect(canCancelEquipmentCheckout(activeCheckout, archivedManager)).toBe(true);
    expect(canCancelEquipmentCheckout(expensedCheckout, activeManager)).toBe(false);
    expect(canCancelEquipmentCheckout(cancelledCheckout, activeManager)).toBe(false);
    expect(
      canCancelEquipmentCheckout(makeCheckout({ expenseId: TEST_EXPENSE_ID }), activeManager),
    ).toBe(false);

    // Photos
    expect(canUploadEquipmentPhoto(activeCheckout, 2, activeManager)).toBe(true);
    expect(canUploadEquipmentPhoto(returnedCheckout, 2, activeManager)).toBe(true);
    expect(canUploadEquipmentPhoto(activeCheckout, 30, activeManager)).toBe(false);
    expect(canUploadEquipmentPhoto(cancelledCheckout, 0, activeManager)).toBe(false);
    expect(canUploadEquipmentPhoto(activeCheckout, 0, archivedManager)).toBe(false);

    expect(
      canDeleteEquipmentPhoto(activeCheckout, { ...activeManager, canManageCatalog: false }),
    ).toBe(true);
    expect(
      canDeleteEquipmentPhoto(returnedCheckout, { ...activeManager, canManageCatalog: false }),
    ).toBe(false);
    expect(
      canDeleteEquipmentPhoto(returnedCheckout, { ...activeManager, canManageCatalog: true }),
    ).toBe(true);
    expect(
      canDeleteEquipmentPhoto(activeCheckout, { ...archivedManager, canManageCatalog: true }),
    ).toBe(false);

    // Catalog asset mutations
    expect(canEditEquipmentAssetStatus(makeAsset({ status: 'available' }))).toBe(true);
    expect(canEditEquipmentAssetStatus(makeAsset({ status: 'checked_out' }))).toBe(false);
    expect(
      canDeleteEquipmentAsset(makeAsset({ status: 'available' }), {
        canManageCatalog: true,
        hasCheckoutHistory: false,
      }),
    ).toBe(true);
    expect(
      canDeleteEquipmentAsset(makeAsset({ status: 'available' }), {
        canManageCatalog: false,
        hasCheckoutHistory: false,
      }),
    ).toBe(false);
    expect(
      canDeleteEquipmentAsset(makeAsset({ status: 'checked_out' }), {
        canManageCatalog: true,
        hasCheckoutHistory: false,
      }),
    ).toBe(false);
    expect(
      canDeleteEquipmentAsset(makeAsset({ status: 'available' }), {
        canManageCatalog: true,
        hasCheckoutHistory: true,
      }),
    ).toBe(false);

    // Advisor RBAC: viewers hidden, members & managers can run, only active managers apply
    expect(canUseEquipmentAdvisor(false, false)).toBe(false);
    expect(canUseEquipmentAdvisor(true, false)).toBe(true);
    expect(canUseEquipmentAdvisor(false, true)).toBe(true);
    expect(canApplyEquipmentProposal(activeManager)).toBe(true);
    expect(canApplyEquipmentProposal(activeMember)).toBe(false);
    expect(canApplyEquipmentProposal(archivedManager)).toBe(false);
    expect(canApplyEquipmentProposal(templateManager)).toBe(false);
  });

  it('enforces recordExpense opt-in gating and post-return asset status rules', () => {
    expect(
      evaluateRecordExpenseGate({
        rentalTotalPositive: true,
        checkoutCurrency: 'VND',
        projectCurrency: 'VND',
        projectStatus: 'active',
        isTemplate: false,
      }),
    ).toEqual({ allowed: true, reason: null });

    expect(
      evaluateRecordExpenseGate({
        rentalTotalPositive: true,
        checkoutCurrency: 'VND',
        projectCurrency: 'VND',
        projectStatus: 'active',
        isTemplate: true,
      }),
    ).toEqual({ allowed: false, reason: 'template' });

    expect(
      evaluateRecordExpenseGate({
        rentalTotalPositive: true,
        checkoutCurrency: 'VND',
        projectCurrency: 'VND',
        projectStatus: 'archived',
        isTemplate: false,
      }),
    ).toEqual({ allowed: false, reason: 'archived' });

    expect(
      evaluateRecordExpenseGate({
        rentalTotalPositive: false,
        checkoutCurrency: 'VND',
        projectCurrency: 'VND',
        projectStatus: 'active',
        isTemplate: false,
      }),
    ).toEqual({ allowed: false, reason: 'zero_total' });

    expect(
      evaluateRecordExpenseGate({
        rentalTotalPositive: true,
        checkoutCurrency: 'USD',
        projectCurrency: 'VND',
        projectStatus: 'active',
        isTemplate: false,
      }),
    ).toEqual({ allowed: false, reason: 'currency_mismatch' });

    expect(defaultPostReturnAssetStatus('returned', 'good')).toBe('available');
    expect(defaultPostReturnAssetStatus('returned', 'damaged')).toBe('maintenance');
    expect(defaultPostReturnAssetStatus('lost_damaged', 'good')).toBe('maintenance');

    expect(
      isPostReturnAssetStatusAllowed('retired', {
        outcome: 'returned',
        returnCondition: 'good',
        canManageCatalog: false,
      }),
    ).toBe(false);
    expect(
      isPostReturnAssetStatusAllowed('retired', {
        outcome: 'returned',
        returnCondition: 'good',
        canManageCatalog: true,
      }),
    ).toBe(true);
    expect(
      isPostReturnAssetStatusAllowed('available', {
        outcome: 'returned',
        returnCondition: 'damaged',
        canManageCatalog: false,
      }),
    ).toBe(false);
    expect(
      isPostReturnAssetStatusAllowed('available', {
        outcome: 'returned',
        returnCondition: 'damaged',
        canManageCatalog: true,
      }),
    ).toBe(true);
    expect(
      isPostReturnAssetStatusAllowed('maintenance', {
        outcome: 'returned',
        returnCondition: 'damaged',
        canManageCatalog: false,
      }),
    ).toBe(true);
    expect(
      isPostReturnAssetStatusAllowed('available', {
        outcome: 'lost_damaged',
        returnCondition: 'good',
        canManageCatalog: false,
      }),
    ).toBe(false);
  });
});

describe('form and photo validation, authenticated preview/upload, and security', () => {
  it('validates checkout and catalog asset forms and rejects unsafe dates/rates/codes', () => {
    expect(isValidEquipmentCode('EXC-01_A')).toBe(true);
    expect(isValidEquipmentCode('bad code!')).toBe(false);
    expect(isValidEquipmentCurrency('VND')).toBe(true);
    expect(isValidEquipmentCurrency('vn')).toBe(false);
    expect(isValidEquipmentLocalDate('2026-12-31')).toBe(true);
    expect(isValidEquipmentLocalDate('2026-02-30')).toBe(false);
    expect(isValidEquipmentLocalDate('2026/12/31')).toBe(false);
    expect(parseEquipmentRentalDaysInput('')).toBeNull();
    expect(parseEquipmentRentalDaysInput('0')).toBe(0);
    expect(parseEquipmentRentalDaysInput('5')).toBe(5);
    expect(parseEquipmentRentalDaysInput('1.5')).toBeNull();

    expect(
      validateEquipmentCheckoutFormInput({
        requireAssetId: true,
        assetId: '',
        expectedReturnDate: '2026-12-30',
        dailyRentalRate: '500000',
        currency: 'VND',
      }),
    ).toEqual({ ok: false, reason: 'assetRequired' });

    expect(
      validateEquipmentCheckoutFormInput({
        requireAssetId: true,
        assetId: TEST_ASSET_ID,
        checkoutNumber: 'bad num!',
        expectedReturnDate: '2026-12-30',
        dailyRentalRate: '500000',
        currency: 'VND',
      }),
    ).toEqual({ ok: false, reason: 'codeInvalid' });

    expect(
      validateEquipmentCheckoutFormInput({
        requireAssetId: true,
        assetId: TEST_ASSET_ID,
        expectedReturnDate: '2026-02-31',
        dailyRentalRate: '500000',
        currency: 'VND',
      }),
    ).toEqual({ ok: false, reason: 'dateInvalid' });

    expect(
      validateEquipmentCheckoutFormInput({
        requireAssetId: true,
        assetId: TEST_ASSET_ID,
        expectedReturnDate: '2026-12-30',
        dailyRentalRate: '10.123',
        currency: 'USD',
      }),
    ).toEqual({ ok: false, reason: 'rateInvalid' });

    expect(
      validateEquipmentCheckoutFormInput({
        requireAssetId: true,
        assetId: TEST_ASSET_ID,
        checkoutNumber: 'EQ-001',
        expectedReturnDate: '2026-12-30',
        dailyRentalRate: '100000',
        currency: 'VND',
      }),
    ).toEqual({ ok: true });

    expect(
      validateEquipmentAssetFormInput({
        code: 'DRILL-01',
        name: '   ',
        dailyRentalRate: '0',
        currency: 'VND',
      }),
    ).toEqual({ ok: false, reason: 'nameRequired' });

    expect(
      validateEquipmentAssetFormInput({
        code: 'bad code',
        name: 'May khoan',
        dailyRentalRate: '',
        currency: 'VND',
      }),
    ).toEqual({ ok: false, reason: 'codeInvalid' });

    expect(
      validateEquipmentAssetFormInput({
        code: 'DRILL-01',
        name: 'May khoan Bosch',
        dailyRentalRate: '120000',
        currency: 'VND',
      }),
    ).toEqual({ ok: true });
  });

  it('rejects SVG, HTML, XML, JS, PDF, oversize (>10 MiB), and spoofed magic bytes in photos', () => {
    expect(isAllowedEquipmentPhotoMime('image/jpeg')).toBe(true);
    expect(isAllowedEquipmentPhotoMime('image/png')).toBe(true);
    expect(isAllowedEquipmentPhotoMime('image/webp')).toBe(true);
    expect(isAllowedEquipmentPhotoMime('image/svg+xml')).toBe(false);
    expect(isAllowedEquipmentPhotoMime('text/html')).toBe(false);
    expect(isAllowedEquipmentPhotoMime('application/javascript')).toBe(false);

    expect(validateEquipmentPhotoAsset(makeCapturedJpeg()).ok).toBe(true);
    expect(
      validateEquipmentPhotoAsset(
        makeCapturedJpeg({ mimeType: 'image/png', filename: 'a.png', bytes: PNG_BYTES, sizeBytes: PNG_BYTES.byteLength }),
      ).ok,
    ).toBe(true);
    expect(
      validateEquipmentPhotoAsset(
        makeCapturedJpeg({ mimeType: 'image/webp', filename: 'a.webp', bytes: WEBP_BYTES, sizeBytes: WEBP_BYTES.byteLength }),
      ).ok,
    ).toBe(true);

    for (const badMime of [
      'image/svg+xml',
      'text/html',
      'application/xml',
      'text/javascript',
      'application/pdf',
    ]) {
      const res = validateEquipmentPhotoAsset(makeCapturedJpeg({ mimeType: badMime, bytes: null }));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe('unsupported_type');
    }

    // Reject spoofed JPEG MIME carrying SVG or PDF bytes
    for (const badBytes of [SVG_BYTES, PDF_BYTES]) {
      const spoofed = validateEquipmentPhotoAsset(
        makeCapturedJpeg({ bytes: badBytes, sizeBytes: badBytes.byteLength }),
      );
      expect(spoofed.ok).toBe(false);
      if (!spoofed.ok) expect(spoofed.reason).toBe('unsupported_type');
    }

    // Reject > 10 MiB
    const oversize = validateEquipmentPhotoAsset(
      makeCapturedJpeg({ bytes: null, sizeBytes: EQUIPMENT_PHOTO_MAX_BYTES + 1 }),
    );
    expect(oversize.ok).toBe(false);
    if (!oversize.ok) expect(oversize.reason).toBe('too_large');

    // Reject empty
    const empty = validateEquipmentPhotoAsset(makeCapturedJpeg({ bytes: null, sizeBytes: 0 }));
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.reason).toBe('empty');

    // Reject unsafe URI schemes
    const badUri = validateEquipmentPhotoAsset(
      makeCapturedJpeg({ uri: 'https://evil.example/a.jpg', bytes: null }),
    );
    expect(badUri.ok).toBe(false);
    if (!badUri.ok) expect(badUri.reason).toBe('invalid_source');

    // Header filename sanitizes control chars and non-ASCII
    expect(
      buildEquipmentPhotoUploadHeaderFilename('ảnh công trường\r\n.png', 'image/png', 'item-1234'),
    ).toMatch(/^[A-Za-z0-9._-]+\.png$/);
  });

  it('fetches authenticated photo previews without URL tokens, rejects SVG responses, and evicts LRU cache', async () => {
    let seenUrl = '';
    let seenHeaders: HeadersInit | undefined;

    const okFetch: typeof fetch = vi.fn(async (input, init) => {
      seenUrl = String(input);
      seenHeaders = init?.headers;
      return new Response(PNG_BYTES, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    }) as unknown as typeof fetch;

    const previewRes = await fetchProjectEquipmentPhotoPreviewOnServer(
      {
        serverUrl: 'https://app.ludy.vn/',
        orgSlug: 'cong-ty-a',
        photoId: TEST_PHOTO_ID,
      },
      {
        fetchFn: okFetch,
        getAccessToken: async () => 'secret-bearer-token',
      },
    );
    expect(previewRes.ok).toBe(true);
    expect(seenUrl).toBe(
      `https://app.ludy.vn/api/projects/equipment-checkouts/photos/${TEST_PHOTO_ID}`,
    );
    expect(seenUrl).not.toContain('secret-bearer-token');
    const hdrs = seenHeaders as Record<string, string>;
    expect(hdrs.authorization).toBe('Bearer secret-bearer-token');
    expect(hdrs['x-ludy-org']).toBe('cong-ty-a');
    if (previewRes.ok) {
      expect(previewRes.value.dataUri.startsWith('data:image/png;base64,')).toBe(true);
    }

    // Reject SVG response even on HTTP 200
    const svgFetch: typeof fetch = vi.fn(async () => {
      return new Response('<svg></svg>', {
        status: 200,
        headers: { 'content-type': 'image/svg+xml' },
      });
    }) as unknown as typeof fetch;

    const rejected = await fetchProjectEquipmentPhotoPreviewOnServer(
      {
        serverUrl: 'https://app.ludy.vn',
        orgSlug: 'cong-ty-a',
        photoId: TEST_PHOTO_ID,
      },
      {
        fetchFn: svgFetch,
        getAccessToken: async () => 'secret-bearer-token',
      },
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.kind).toBe('validation');

    // LRU eviction respects MAX_EQUIPMENT_PHOTO_PREVIEW_CACHE
    const cache: Record<string, EquipmentPhotoPreviewCacheEntry> = {};
    for (let i = 0; i < MAX_EQUIPMENT_PHOTO_PREVIEW_CACHE + 4; i += 1) {
      cache[`p-${i}`] = {
        status: 'loaded',
        dataUri: 'data:image/png;base64,AA==',
        mimeType: 'image/png',
        touchedAt: i,
      };
    }
    const evicted = evictEquipmentPhotoPreviewsOverBudget(cache, new Set());
    expect(Object.keys(evicted).length).toBe(MAX_EQUIPMENT_PHOTO_PREVIEW_CACHE);
    expect(evicted['p-0']).toBeUndefined();
    expect(evicted[`p-${MAX_EQUIPMENT_PHOTO_PREVIEW_CACHE + 3}`]).toBeDefined();
  });

  it('uploads raw binary condition photos with required headers and reconciles ambiguous duplicates', async () => {
    const crypto = fakeCrypto();
    const sha256 = await computeBytesSha256Hex(crypto, JPEG_BYTES);
    const blobPort = makeBlobPort({ 'file:///tmp/return.jpg': JPEG_BYTES });
    const client = makeMockClient();

    const queuedPhoto: QueuedEquipmentPhotoUpload = {
      id: 'photo-item-1234',
      projectId: TEST_PROJECT_ID,
      checkoutId: TEST_CHECKOUT_ID,
      kind: 'return',
      caption: 'Sau khi tra',
      filename: 'return.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: JPEG_BYTES.byteLength,
      uri: 'file:///tmp/return.jpg',
      sha256,
      ambiguousUpload: false,
      syncStatus: 'pending',
      attempts: 0,
      serverAttempts: 0,
      nextRetryAt: null,
      retryable: true,
      lastErrorCode: null,
      lastErrorMessage: null,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };

    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    const okFetch: typeof fetch = vi.fn(async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(
        JSON.stringify({
          photo: makePhoto({
            id: TEST_PHOTO_ID,
            kind: 'return',
            caption: 'Sau khi tra',
          }),
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const uploaded = await uploadSingleEquipmentPhoto(
      {
        fetchFn: okFetch,
        getAccessToken: async () => 'tok-123',
        blobPort,
        crypto,
        client: client.projects.equipmentCheckouts,
      },
      { scope: SCOPE_A, item: queuedPhoto, memoryBytes: null },
    );
    expect(uploaded.ok).toBe(true);
    expect(capturedUrl).toBe(
      `https://app.ludy.vn/api/projects/${TEST_PROJECT_ID}/equipment-checkouts/${TEST_CHECKOUT_ID}/photos`,
    );
    expect(capturedHeaders.authorization).toBe('Bearer tok-123');
    expect(capturedHeaders['x-ludy-org']).toBe('cong-ty-a');
    expect(capturedHeaders['content-type']).toBe('image/jpeg');
    expect(capturedHeaders['x-equipment-photo-kind']).toBe('return');
    expect(capturedHeaders['x-equipment-photo-caption']).toBe(encodeURIComponent('Sau khi tra'));

    // Ambiguous retry reconciles existing photo on server without re-uploading
    const expectedHeaderFilename = buildEquipmentPhotoUploadHeaderFilename(
      queuedPhoto.filename,
      queuedPhoto.mimeType,
      queuedPhoto.id,
    );
    const existingPhoto = makePhoto({
      kind: 'return',
      filename: expectedHeaderFilename,
      mimeType: 'image/jpeg',
      byteSize: JPEG_BYTES.byteLength,
      sha256,
      caption: 'Sau khi tra',
      createdBy: SCOPE_A.userId,
      createdAt: new Date(1_700_000_005_000).toISOString(),
    });
    const clientWithExisting = makeMockClient({
      equipmentCheckouts: {
        ...client.projects.equipmentCheckouts,
        get: vi.fn(async () => ({
          checkout: makeCheckout(),
          photos: [existingPhoto],
          canManage: true,
        })),
      },
    });
    const neverFetch: typeof fetch = vi.fn(async () => {
      throw new Error('should not upload when reconciled');
    }) as unknown as typeof fetch;

    const reconciled = await uploadSingleEquipmentPhoto(
      {
        fetchFn: neverFetch,
        getAccessToken: async () => 'tok-123',
        blobPort,
        crypto,
        client: clientWithExisting.projects.equipmentCheckouts,
      },
      {
        scope: SCOPE_A,
        item: { ...queuedPhoto, ambiguousUpload: true },
        memoryBytes: null,
      },
    );
    expect(reconciled.ok).toBe(true);
    if (reconciled.ok) {
      expect(reconciled.reconciledDuplicate).toBe(true);
    }
    expect(neverFetch).not.toHaveBeenCalled();
  });
});

describe('persistent offline equipment queue, single-flight FIFO flush, and privacy wipe', () => {
  it('isolates queue items by (serverUrl, orgId, userId), enforces chunk budget, and supports edit leases', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkEquipmentQueue(kv);
    const crypto = fakeCrypto();

    const enq1 = await queue.enqueueCheckout(
      SCOPE_A,
      {
        projectId: TEST_PROJECT_ID,
        projectName: 'Du an A',
        assetId: TEST_ASSET_ID,
        assetCode: 'EXC-01',
        assetName: 'May xuc mini',
        custodianName: 'Nguyen Van A',
        expectedReturnDate: '2026-12-28',
        checkoutCondition: 'good',
        checkoutNote: 'Giao sang',
        dailyRentalRate: '1500000',
        currency: 'VND',
        queuedPhotos: [
          {
            kind: 'checkout',
            caption: 'Mat truoc',
            asset: makeCapturedJpeg(),
          },
        ],
      },
      { crypto, now: () => 1_700_000_000_000 },
    );
    expect(enq1.ok).toBe(true);
    if (!enq1.ok) return;

    // Cross-org and cross-user scopes cannot see SCOPE_A items
    expect(countEquipmentQueueItems(await queue.load(SCOPE_A))).toBe(1);
    expect(countEquipmentQueueItems(await queue.load(SCOPE_B_ORG))).toBe(0);
    expect(countEquipmentQueueItems(await queue.load(SCOPE_C_USER))).toBe(0);

    // Edit lease updates draft cleanly while outcomeUnknown is false
    queue.beginEdit(enq1.draft.id);
    expect(queue.isEditing(enq1.draft.id)).toBe(true);
    const updated = await queue.updateCheckoutDraft(
      SCOPE_A,
      enq1.draft.id,
      { custodianName: 'Tran Van B', checkoutNote: 'Cap nhat' },
      { crypto, now: () => 1_700_000_001_000 },
    );
    expect(updated.ok).toBe(true);
    expect(updated.draft?.custodianName).toBe('Tran Van B');
    queue.endEdit(enq1.draft.id);
    expect(queue.isEditing(enq1.draft.id)).toBe(false);

    // Enqueue return & standalone photo
    const enqRet = await queue.enqueueReturn(
      SCOPE_A,
      {
        projectId: TEST_PROJECT_ID,
        checkoutId: TEST_CHECKOUT_ID,
        checkoutNumber: 'EQ-001',
        assetName: 'May xuc mini',
        expectedUpdatedAt: '2026-12-20T08:00:00Z',
        outcome: 'returned',
        returnCondition: 'good',
        rentalDays: 4,
        nextAssetStatus: 'available',
        returnNote: 'Tra du',
        recordExpense: false,
      },
      { crypto, now: () => 1_700_000_002_000 },
    );
    expect(enqRet.ok).toBe(true);

    const enqPhoto = await queue.enqueuePhoto(
      SCOPE_A,
      {
        projectId: TEST_PROJECT_ID,
        checkoutId: TEST_CHECKOUT_ID,
        kind: 'return',
        caption: 'Sau khi tra',
        asset: makeCapturedJpeg({ uri: 'file:///tmp/p2.jpg', filename: 'p2.jpg' }),
      },
      { crypto, now: () => 1_700_000_003_000 },
    );
    expect(enqPhoto.ok).toBe(true);

    const state = await queue.load(SCOPE_A);
    expect(countEquipmentQueueItems(state)).toBe(3);

    // Verify every persisted KeyValue chunk stays within MAX_EQUIPMENT_QUEUE_CHUNK_BYTES
    const rawMeta = await kv.get('ludy.teamwork.equipment.queue.meta.v1');
    expect(rawMeta).toBeTruthy();
    if (rawMeta) {
      const meta = JSON.parse(rawMeta) as { gen: number; chunks: number };
      expect(meta.chunks).toBeGreaterThan(0);
      for (let i = 0; i < meta.chunks; i += 1) {
        const chunk = await kv.get(`ludy.teamwork.equipment.queue.v1.${meta.gen}.${i}`);
        expect(chunk).toBeTruthy();
        expect(new TextEncoder().encode(chunk ?? '').byteLength).toBeLessThanOrEqual(
          MAX_EQUIPMENT_QUEUE_CHUNK_BYTES,
        );
      }
    }

    // Constants and backoff/retry helpers
    expect(MAX_OFFLINE_EQUIPMENT_CHECKOUTS).toBe(20);
    expect(MAX_OFFLINE_EQUIPMENT_RETURNS).toBe(20);
    expect(MAX_OFFLINE_EQUIPMENT_PHOTOS).toBe(30);
    expect(MAX_OFFLINE_EQUIPMENT_PHOTOS_PER_DRAFT).toBe(6);
    expect(computeEquipmentSyncBackoffMs(1)).toBe(5_000);
    expect(computeEquipmentSyncBackoffMs(3)).toBe(20_000);
    expect(
      isEquipmentQueueIdempotencyExpired(
        { outcomeUnknown: true, firstSentAt: 1_000, createdAt: 1_000 },
        1_000 + MAX_EQUIPMENT_IDEMPOTENCY_REPLAY_AGE_MS + 1,
      ),
    ).toBe(true);
    expect(
      isQueuedEquipmentMutationAutoRetryEligible(
        {
          syncStatus: 'pending',
          retryable: true,
          outcomeUnknown: false,
          firstSentAt: null,
          createdAt: 1_000,
        },
        10_000,
      ),
    ).toBe(true);
    expect(
      isQueuedEquipmentMutationAutoRetryEligible(
        {
          syncStatus: 'failed',
          retryable: false,
          outcomeUnknown: false,
          firstSentAt: 1_000,
          createdAt: 1_000,
        },
        10_000,
      ),
    ).toBe(false);
    expect(
      isQueuedEquipmentPhotoAutoRetryEligible({ syncStatus: 'pending', retryable: true }),
    ).toBe(true);
  });

  it('flushes checkouts -> promotes draft photos -> flushes returns -> flushes photos with single-flight lock', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkEquipmentQueue(kv);
    const crypto = fakeCrypto();
    const callOrder: string[] = [];

    const enqDraft = await queue.enqueueCheckout(
      SCOPE_A,
      {
        projectId: TEST_PROJECT_ID,
        projectName: 'Du an A',
        assetId: TEST_ASSET_ID,
        assetCode: 'EXC-01',
        assetName: 'May xuc mini',
        custodianName: 'Nguyen Van A',
        expectedReturnDate: '2026-12-28',
        checkoutCondition: 'good',
        checkoutNote: 'Giao sang',
        dailyRentalRate: '1500000',
        currency: 'VND',
        queuedPhotos: [
          {
            kind: 'checkout',
            caption: 'Truoc khi giao',
            asset: makeCapturedJpeg({ uri: 'file:///tmp/draft-photo.jpg', filename: 'draft-photo.jpg' }),
          },
        ],
      },
      { crypto, now: () => 1_700_000_000_000 },
    );
    expect(enqDraft.ok).toBe(true);

    const enqRet = await queue.enqueueReturn(
      SCOPE_A,
      {
        projectId: TEST_PROJECT_ID,
        checkoutId: TEST_CHECKOUT_ID,
        checkoutNumber: 'EQ-001',
        assetName: 'May xuc mini',
        expectedUpdatedAt: '2026-12-20T08:00:00Z',
        outcome: 'returned',
        returnCondition: 'good',
        rentalDays: 3,
        nextAssetStatus: 'available',
        returnNote: 'Tra du',
        recordExpense: false,
      },
      { crypto, now: () => 1_700_000_001_000 },
    );
    expect(enqRet.ok).toBe(true);

    const createdCheckout = makeCheckout({
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      checkoutNumber: 'EQ-009',
    });

    const baseClient = makeMockClient();
    const client = makeMockClient({
      equipmentCheckouts: {
        ...baseClient.projects.equipmentCheckouts,
        create: vi.fn(async () => {
          callOrder.push('checkout:create');
          return {
            checkout: createdCheckout,
            asset: makeAsset({ status: 'checked_out' }),
            summary: makeSummary(),
            expenseId: null,
          };
        }),
        returnCheckout: vi.fn(async () => {
          callOrder.push('checkout:return');
          return {
            checkout: makeCheckout({ status: 'returned' }),
            asset: makeAsset({ status: 'available' }),
            summary: makeSummary(),
            expenseId: null,
          };
        }),
      },
    });

    const uploadFetch: typeof fetch = vi.fn(async () => {
      callOrder.push('photo:upload');
      return new Response(
        JSON.stringify({ photo: makePhoto({ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }) }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const blobPort = makeBlobPort({ 'file:///tmp/draft-photo.jpg': JPEG_BYTES });

    const [res1, res2] = await Promise.all([
      flushEquipmentQueue({
        queue,
        scope: SCOPE_A,
        client,
        getAccessToken: async () => 'tok-123',
        blobPort,
        crypto,
        fetchFn: uploadFetch,
        now: () => 1_700_000_010_000,
      }),
      flushEquipmentQueue({
        queue,
        scope: SCOPE_A,
        client,
        getAccessToken: async () => 'tok-123',
        blobPort,
        crypto,
        fetchFn: uploadFetch,
        now: () => 1_700_000_010_000,
      }),
    ]);

    const mainResult = res1.stoppedReason === 'busy' ? res2 : res1;
    const busyResult = res1.stoppedReason === 'busy' ? res1 : res2;
    expect(busyResult.stoppedReason).toBe('busy');
    expect(mainResult.syncedCheckoutCount).toBe(1);
    expect(mainResult.syncedReturnCount).toBe(1);
    expect(mainResult.syncedPhotoCount).toBe(1);
    expect(mainResult.remainingCount).toBe(0);
    expect(callOrder).toEqual(['checkout:create', 'checkout:return', 'photo:upload']);
    expect(countEquipmentQueueItems(await queue.load(SCOPE_A))).toBe(0);
  });

  it('skips non-retryable failed checkouts on forceRetry, pauses on MFA/network, and wipes on session/privacy wipe', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkEquipmentQueue(kv);
    const crypto = fakeCrypto();

    const enq = await queue.enqueueCheckout(
      SCOPE_A,
      {
        projectId: TEST_PROJECT_ID,
        projectName: 'Du an A',
        assetId: TEST_ASSET_ID,
        assetCode: 'EXC-01',
        assetName: 'May xuc mini',
        custodianName: 'Nguyen Van A',
        expectedReturnDate: null,
        checkoutCondition: 'good',
        checkoutNote: '',
        dailyRentalRate: null,
        currency: 'VND',
      },
      { crypto, now: () => 1_700_000_000_000 },
    );
    expect(enq.ok).toBe(true);

    // Network drop stops flush without burning serverAttempts and marks outcomeUnknown
    const netClient = makeMockClient({
      equipmentCheckouts: {
        ...makeMockClient().projects.equipmentCheckouts,
        create: vi.fn(async () => {
          throw new TypeError('Network request failed');
        }),
      },
    });
    const netRes = await flushEquipmentQueue({
      queue,
      scope: SCOPE_A,
      client: netClient,
      now: () => 1_700_000_001_000,
    });
    expect(netRes.stoppedReason).toBe('offline');
    const afterNet = await queue.load(SCOPE_A);
    expect(afterNet.checkouts[0]?.serverAttempts).toBe(0);
    expect(afterNet.checkouts[0]?.outcomeUnknown).toBe(true);

    // MFA error pauses flush immediately
    const mfaClient = makeMockClient({
      equipmentCheckouts: {
        ...makeMockClient().projects.equipmentCheckouts,
        create: vi.fn(async () => {
          throw makeKernelError('MFA_REQUIRED', 403, 'Step-up required');
        }),
      },
    });
    const mfaRes = await flushEquipmentQueue({
      queue,
      scope: SCOPE_A,
      client: mfaClient,
      forceRetry: true,
      now: () => 1_700_000_100_000,
    });
    expect(mfaRes.stoppedReason).toBe('mfa');

    // Permanent failure (e.g. asset already checked out) is NOT re-submitted under forceRetry
    const permCreate = vi.fn(async () => {
      throw makeKernelError('PROJECT_EQUIPMENT_ASSET_CHECKED_OUT', 409, 'Already checked out');
    });
    const permClient = makeMockClient({
      equipmentCheckouts: {
        ...makeMockClient().projects.equipmentCheckouts,
        create: permCreate,
      },
    });
    await flushEquipmentQueue({
      queue,
      scope: SCOPE_A,
      client: permClient,
      forceRetry: true,
      now: () => 1_700_000_200_000,
    });
    expect(permCreate).toHaveBeenCalledTimes(1);
    await flushEquipmentQueue({
      queue,
      scope: SCOPE_A,
      client: permClient,
      forceRetry: true,
      now: () => 1_700_000_300_000,
    });
    expect(permCreate).toHaveBeenCalledTimes(1);

    // watchEquipmentQueuePendingCount tracks changes
    const counts: number[] = [];
    const unwatch = watchEquipmentQueuePendingCount(
      queue,
      { serverUrl: SCOPE_A.serverUrl, orgSlug: SCOPE_A.orgSlug, userId: SCOPE_A.userId },
      (n) => counts.push(n),
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(counts[counts.length - 1]).toBe(1);

    // bindEquipmentQueueSessionWipe clears queue & idempotency store on sign-out
    const listeners: Array<() => void> = [];
    let currentState: SessionState = {
      status: 'active',
      serverUrl: SCOPE_A.serverUrl,
      orgSlug: SCOPE_A.orgSlug,
    };
    const sessionSource: EquipmentSessionSource = {
      state: () => currentState,
      boundUserId: () => (currentState.status === 'active' ? SCOPE_A.userId : null),
      subscribe(fn) {
        listeners.push(fn);
        return () => {
          const idx = listeners.indexOf(fn);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
    };
    const onWipe = vi.fn();
    const unbind = bindEquipmentQueueSessionWipe(sessionSource, queue, onWipe);
    currentState = { status: 'signed-out', notice: null };
    for (const fn of listeners.slice()) fn();
    await new Promise((r) => setTimeout(r, 15));
    expect(onWipe).toHaveBeenCalledTimes(1);
    expect(countEquipmentQueueItems(await queue.load(SCOPE_A))).toBe(0);
    unwatch();
    unbind();

    // wipeLocalMobileData invokes clearTeamworkEquipmentQueue
    const clearTeamworkEquipmentQueue = vi.fn(async () => undefined);
    await wipeLocalMobileData({
      clearQueryCache: vi.fn(),
      clearApprovalsCache: vi.fn(async () => undefined),
      clearContactsCache: vi.fn(async () => undefined),
      clearConversationsCache: vi.fn(async () => undefined),
      clearMeetingsCache: vi.fn(async () => undefined),
      clearCaptureQueue: vi.fn(async () => undefined),
      clearDeploymentAi: vi.fn(),
      clearTeamworkEquipmentQueue,
    });
    expect(clearTeamworkEquipmentQueue).toHaveBeenCalledTimes(1);
  });

  it('preserves photo id/ambiguousUpload, omits returnedAt on online return fallback, and surfaces storage_error on failed claim', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkEquipmentQueue(kv);
    const crypto = fakeCrypto(99);

    // Online photo upload fallback preserves original tempItem.id and ambiguousUpload=true
    const preservedPhotoId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const photoEnq = await queue.enqueuePhoto(
      SCOPE_A,
      {
        id: preservedPhotoId,
        projectId: TEST_PROJECT_ID,
        checkoutId: TEST_CHECKOUT_ID,
        kind: 'checkout',
        caption: 'Ambiguous upload',
        asset: {
          uri: 'file:///tmp/ambiguous.jpg',
          filename: 'site.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
          bytes: JPEG_BYTES,
        },
        sha256: await computeBytesSha256Hex(crypto, JPEG_BYTES),
        ambiguousUpload: true,
      },
      { crypto, now: () => 1_700_000_000_000 },
    );
    expect(photoEnq.ok).toBe(true);
    if (photoEnq.ok) {
      expect(photoEnq.photo.id).toBe(preservedPhotoId);
      expect(photoEnq.photo.ambiguousUpload).toBe(true);
    }

    // Online return fallback (outcomeUnknown=true, no explicit returnedAt) keeps returnedAt=null
    // and omits returnedAt from the replayed RPC payload so idempotency hash matches.
    const preservedReturnKey = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const retEnq = await queue.enqueueReturn(
      SCOPE_A,
      {
        projectId: TEST_PROJECT_ID,
        checkoutId: TEST_CHECKOUT_ID,
        checkoutNumber: 'EQ-001',
        assetName: 'May xuc mini',
        expectedUpdatedAt: '2026-12-20T08:00:00Z',
        outcome: 'returned',
        returnCondition: 'good',
        rentalDays: 2,
        nextAssetStatus: 'available',
        returnNote: 'Tra dung han',
        recordExpense: false,
        idempotencyKey: preservedReturnKey,
        outcomeUnknown: true,
      },
      { crypto, now: () => 1_700_000_001_000 },
    );
    expect(retEnq.ok).toBe(true);
    if (retEnq.ok) {
      expect(retEnq.item.returnedAt).toBeNull();
    }

    const returnCheckoutSpy = vi.fn(async () => ({
      checkout: makeCheckout({ status: 'returned' }),
      asset: makeAsset({ status: 'available' }),
      summary: makeSummary(),
      expenseId: null,
    }));
    const client = makeMockClient({
      equipmentCheckouts: {
        ...makeMockClient().projects.equipmentCheckouts,
        returnCheckout: returnCheckoutSpy,
      },
    });

    const flushRes = await flushEquipmentQueue({
      queue,
      scope: SCOPE_A,
      client,
      now: () => 1_700_000_010_000,
    });
    expect(flushRes.syncedReturnCount).toBe(1);
    expect(returnCheckoutSpy).toHaveBeenCalledTimes(1);
    const sentPayload = (returnCheckoutSpy.mock.calls[0] as unknown[])[0] as Record<
      string,
      unknown
    >;
    expect('returnedAt' in sentPayload).toBe(false);

    // Storage write failure during claim stops flush with stoppedReason='storage_error'
    let failWrites = false;
    const baseKv = makeMemoryKv();
    const flakyKv: KeyValue = {
      get: (k) => baseKv.get(k),
      set: async (k, v) => {
        if (failWrites) throw new Error('Disk full');
        return baseKv.set(k, v);
      },
      remove: (k) => baseKv.remove(k),
    };
    const flakyQueue = createTeamworkEquipmentQueue(flakyKv);
    const ckEnq = await flakyQueue.enqueueCheckout(
      SCOPE_A,
      {
        projectId: TEST_PROJECT_ID,
        projectName: 'Du an A',
        assetId: TEST_ASSET_ID,
        assetCode: 'EXC-01',
        assetName: 'May xuc mini',
        custodianName: 'Nguyen Van A',
        expectedReturnDate: null,
        checkoutCondition: 'good',
        checkoutNote: '',
        dailyRentalRate: null,
        currency: 'VND',
      },
      { crypto, now: () => 1_700_000_000_000 },
    );
    expect(ckEnq.ok).toBe(true);
    failWrites = true;
    const errRes = await flushEquipmentQueue({
      queue: flakyQueue,
      scope: SCOPE_A,
      client: makeMockClient(),
      now: () => 1_700_000_020_000,
    });
    expect(errRes.stoppedReason).toBe('storage_error');
  });

  it('preserves checkedOutAt on genuine offline drafts, omits it on ambiguous online fallbacks, and validates stored values', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkEquipmentQueue(kv);
    const crypto = fakeCrypto(101);
    const captureMs = Date.parse('2026-12-20T08:15:30.000Z');
    const expectedCaptureIso = '2026-12-20T08:15:30.000Z';
    const syncLaterMs = Date.parse('2026-12-23T10:00:00.000Z');

    // Genuine offline draft captures checkedOutAt from enqueue timestamp.
    const offlineEnq = await queue.enqueueCheckout(
      SCOPE_A,
      {
        projectId: TEST_PROJECT_ID,
        projectName: 'Du an A',
        assetId: TEST_ASSET_ID,
        assetCode: 'EXC-01',
        assetName: 'May xuc mini',
        custodianName: 'Nguyen Van A',
        expectedReturnDate: '2026-12-21',
        checkoutCondition: 'good',
        checkoutNote: 'Offline capture',
        dailyRentalRate: '500000',
        currency: 'VND',
      },
      { crypto, now: () => captureMs },
    );
    expect(offlineEnq.ok).toBe(true);
    if (!offlineEnq.ok) return;
    expect(offlineEnq.draft.checkedOutAt).toBe(expectedCaptureIso);

    // Editing a genuine offline draft preserves its original checkedOutAt.
    const edited = await queue.updateCheckoutDraft(
      SCOPE_A,
      offlineEnq.draft.id,
      { checkoutNote: 'Updated note offline' },
      { crypto, now: () => captureMs + 60_000 },
    );
    expect(edited.ok).toBe(true);
    if (edited.ok) {
      expect(edited.draft?.checkedOutAt).toBe(expectedCaptureIso);
    }

    // Ambiguous online fallback omits checkedOutAt so server idempotency hash stays identical.
    const fallbackKey = '11111111-1111-4111-8111-111111111111';
    const fallbackEnq = await queue.enqueueCheckout(
      SCOPE_A,
      {
        projectId: TEST_PROJECT_ID,
        projectName: 'Du an A',
        assetId: TEST_ASSET_ID,
        assetCode: 'EXC-02',
        assetName: 'May cat',
        custodianName: 'Tran Van B',
        expectedReturnDate: '2026-12-25',
        checkoutCondition: 'good',
        checkoutNote: 'Online fallback',
        dailyRentalRate: '300000',
        currency: 'VND',
        idempotencyKey: fallbackKey,
        outcomeUnknown: true,
      },
      { crypto, now: () => captureMs + 1_000 },
    );
    expect(fallbackEnq.ok).toBe(true);
    if (!fallbackEnq.ok) return;
    expect(fallbackEnq.draft.checkedOutAt).toBeNull();

    // Explicit valid ISO offset timestamp is preserved; invalid timestamp is rejected.
    const explicitOffsetIso = '2026-12-20T15:15:30+07:00';
    const explicitEnq = await queue.enqueueCheckout(
      SCOPE_A,
      {
        projectId: TEST_PROJECT_ID,
        projectName: 'Du an A',
        assetId: TEST_ASSET_ID,
        assetCode: 'EXC-03',
        assetName: 'May khoan',
        custodianName: 'Le Van C',
        checkedOutAt: explicitOffsetIso,
        expectedReturnDate: '2026-12-22',
        checkoutCondition: 'fair',
        checkoutNote: 'Explicit offset',
        dailyRentalRate: null,
        currency: 'VND',
      },
      { crypto, now: () => captureMs + 2_000 },
    );
    expect(explicitEnq.ok).toBe(true);
    if (explicitEnq.ok) {
      expect(explicitEnq.draft.checkedOutAt).toBe(explicitOffsetIso);
    }

    const badEnq = await queue.enqueueCheckout(
      SCOPE_A,
      {
        projectId: TEST_PROJECT_ID,
        projectName: 'Du an A',
        assetId: TEST_ASSET_ID,
        assetCode: 'EXC-04',
        assetName: 'May han',
        custodianName: 'Pham Van D',
        checkedOutAt: 'not-an-iso-timestamp',
        expectedReturnDate: null,
        checkoutCondition: 'good',
        checkoutNote: '',
        dailyRentalRate: null,
        currency: 'VND',
      },
      { crypto, now: () => captureMs },
    );
    expect(badEnq.ok).toBe(false);
    if (!badEnq.ok) {
      expect(badEnq.reason).toBe('invalid_input');
    }

    // Flush days later: genuine offline & explicit drafts send checkedOutAt; online fallback omits it.
    const createCheckoutSpy = vi.fn(async (input: { idempotencyKey?: string }) => ({
      checkout: makeCheckout({ id: input.idempotencyKey ?? TEST_CHECKOUT_ID }),
      asset: makeAsset({ status: 'checked_out' }),
      summary: makeSummary(),
      expenseId: null,
    }));
    const client = makeMockClient({
      equipmentCheckouts: {
        ...makeMockClient().projects.equipmentCheckouts,
        create: createCheckoutSpy,
      },
    });

    const flushRes = await flushEquipmentQueue({
      queue,
      scope: SCOPE_A,
      client,
      now: () => syncLaterMs,
    });
    expect(flushRes.syncedCheckoutCount).toBe(3);
    expect(createCheckoutSpy).toHaveBeenCalledTimes(3);

    const payloads = createCheckoutSpy.mock.calls.map(
      (call) => (call as unknown[])[0] as Record<string, unknown>,
    );
    const offlinePayload = payloads.find((p) => p.idempotencyKey === offlineEnq.draft.idempotencyKey);
    const fallbackPayload = payloads.find((p) => p.idempotencyKey === fallbackKey);
    const explicitPayload = payloads.find(
      (p) => explicitEnq.ok && p.idempotencyKey === explicitEnq.draft.idempotencyKey,
    );

    expect(offlinePayload?.checkedOutAt).toBe(expectedCaptureIso);
    expect(fallbackPayload).toBeDefined();
    expect('checkedOutAt' in (fallbackPayload ?? {})).toBe(false);
    expect(explicitPayload?.checkedOutAt).toBe(explicitOffsetIso);

    // Cold-start recovery after a genuine draft entered 'syncing' keeps checkedOutAt intact
    // so replay matches the first send, while malformed persisted checkedOutAt sanitizes to null.
    const coldKv = makeMemoryKv();
    const coldQueueWriter = createTeamworkEquipmentQueue(coldKv);
    const coldEnq = await coldQueueWriter.enqueueCheckout(
      SCOPE_A,
      {
        projectId: TEST_PROJECT_ID,
        projectName: 'Du an A',
        assetId: TEST_ASSET_ID,
        assetCode: 'EXC-05',
        assetName: 'May nen khi',
        custodianName: 'Nguyen Van E',
        expectedReturnDate: '2026-12-21',
        checkoutCondition: 'good',
        checkoutNote: 'Crash during flush',
        dailyRentalRate: null,
        currency: 'VND',
      },
      { crypto, now: () => captureMs },
    );
    expect(coldEnq.ok).toBe(true);
    await coldQueueWriter.update(SCOPE_A, (curr) => ({
      state: {
        ...curr,
        checkouts: curr.checkouts.map((c) => ({
          ...c,
          syncStatus: 'syncing' as const,
          firstSentAt: captureMs + 5_000,
        })),
      },
      write: true,
    }));
    const coldQueueReader = createTeamworkEquipmentQueue(coldKv);
    const recovered = await coldQueueReader.load(SCOPE_A);
    expect(recovered.checkouts).toHaveLength(1);
    expect(recovered.checkouts[0]?.outcomeUnknown).toBe(true);
    expect(recovered.checkouts[0]?.checkedOutAt).toBe(expectedCaptureIso);

    const metaRaw = await coldKv.get('ludy.teamwork.equipment.queue.meta.v1');
    const meta = JSON.parse(metaRaw ?? '{}') as { gen: number; chunks: number };
    let joined = '';
    for (let i = 0; i < meta.chunks; i += 1) {
      joined += (await coldKv.get(`ludy.teamwork.equipment.queue.v1.${meta.gen}.${i}`)) ?? '';
    }
    const corrupted = JSON.parse(joined) as { checkouts: Array<Record<string, unknown>> };
    corrupted.checkouts[0]!.checkedOutAt = '2026-02-31T08:00:00Z';
    await coldKv.set(
      `ludy.teamwork.equipment.queue.v1.${meta.gen}.0`,
      JSON.stringify(corrupted),
    );
    const sanitized = await createTeamworkEquipmentQueue(coldKv).load(SCOPE_A);
    expect(sanitized.checkouts[0]?.checkedOutAt).toBeNull();

    // Legacy drafts (missing checkedOutAt key) backfill from createdAt ONLY when never sent.
    const legacyCreatedMs = Date.parse('2026-12-19T06:00:00.000Z');
    const legacyUnsent = JSON.parse(joined) as { checkouts: Array<Record<string, unknown>> };
    delete legacyUnsent.checkouts[0]!.checkedOutAt;
    legacyUnsent.checkouts[0]!.syncStatus = 'pending';
    legacyUnsent.checkouts[0]!.outcomeUnknown = false;
    legacyUnsent.checkouts[0]!.firstSentAt = null;
    legacyUnsent.checkouts[0]!.attempts = 0;
    legacyUnsent.checkouts[0]!.createdAt = legacyCreatedMs;
    await coldKv.set(
      `ludy.teamwork.equipment.queue.v1.${meta.gen}.0`,
      JSON.stringify(legacyUnsent),
    );
    const backfilled = await createTeamworkEquipmentQueue(coldKv).load(SCOPE_A);
    expect(backfilled.checkouts[0]?.checkedOutAt).toBe('2026-12-19T06:00:00.000Z');

    // Legacy drafts already sent or explicit null stay null so idempotency hashes stay identical.
    const legacySent = JSON.parse(joined) as { checkouts: Array<Record<string, unknown>> };
    delete legacySent.checkouts[0]!.checkedOutAt;
    legacySent.checkouts[0]!.syncStatus = 'pending';
    legacySent.checkouts[0]!.outcomeUnknown = false;
    legacySent.checkouts[0]!.firstSentAt = legacyCreatedMs + 1_000;
    legacySent.checkouts[0]!.attempts = 1;
    legacySent.checkouts[0]!.createdAt = legacyCreatedMs;
    await coldKv.set(
      `ludy.teamwork.equipment.queue.v1.${meta.gen}.0`,
      JSON.stringify(legacySent),
    );
    const keptNull = await createTeamworkEquipmentQueue(coldKv).load(SCOPE_A);
    expect(keptNull.checkouts[0]?.checkedOutAt).toBeNull();
  });

  it('preserves pendingForceRetry and busy banner while items are syncing, then retries or clears on drain', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkEquipmentQueue(kv);
    const crypto = fakeCrypto(102);
    const baseMs = Date.parse('2026-12-20T08:00:00.000Z');

    const enq = await queue.enqueueCheckout(
      SCOPE_A,
      {
        projectId: TEST_PROJECT_ID,
        projectName: 'Du an A',
        assetId: TEST_ASSET_ID,
        assetCode: 'EXC-06',
        assetName: 'May dam',
        custodianName: 'Nguyen Van F',
        expectedReturnDate: '2026-12-22',
        checkoutCondition: 'good',
        checkoutNote: '',
        dailyRentalRate: null,
        currency: 'VND',
      },
      { crypto, now: () => baseMs },
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;

    // 1. Only queued item is actively syncing in another flush while forceRetry is pending.
    const syncingDraft = { ...enq.draft, syncStatus: 'syncing' as const };
    const whileSyncing = computeEquipmentQueueRetrySchedule({
      checkouts: [syncingDraft],
      returns: [],
      photos: [],
      nowMs: baseMs + 100,
      cooldownUntilMs: baseMs + EQUIPMENT_QUEUE_BUSY_RETRY_MS,
      pendingForceRetry: true,
    });
    expect(whileSyncing).toEqual({
      delayMs: null,
      keepPendingForceRetry: true,
      clearBusyBanner: false,
    });

    // 2. Other flush fails with backoff; preserved forceRetry runs after cooldown instead of waiting for nextRetryAt.
    const backoffDraft = {
      ...enq.draft,
      syncStatus: 'pending' as const,
      attempts: 1,
      nextRetryAt: baseMs + 30_000,
    };
    const afterFailureForced = computeEquipmentQueueRetrySchedule({
      checkouts: [backoffDraft],
      returns: [],
      photos: [],
      nowMs: baseMs + 100,
      cooldownUntilMs: baseMs + EQUIPMENT_QUEUE_BUSY_RETRY_MS,
      pendingForceRetry: true,
    });
    expect(afterFailureForced).toEqual({
      delayMs: EQUIPMENT_QUEUE_BUSY_RETRY_MS - 100,
      keepPendingForceRetry: true,
      clearBusyBanner: false,
    });

    // Without forceRetry, normal auto-retry respects nextRetryAt.
    const afterFailureAuto = computeEquipmentQueueRetrySchedule({
      checkouts: [backoffDraft],
      returns: [],
      photos: [],
      nowMs: baseMs + 100,
      cooldownUntilMs: baseMs + EQUIPMENT_QUEUE_BUSY_RETRY_MS,
      pendingForceRetry: false,
    });
    expect(afterFailureAuto).toEqual({
      delayMs: 30_000 - 100,
      keepPendingForceRetry: false,
      clearBusyBanner: false,
    });

    // 3. Failed retryable item is still picked up by preserved forceRetry, skipped by auto-retry.
    const failedRetryable = {
      ...enq.draft,
      syncStatus: 'failed' as const,
      retryable: true,
      nextRetryAt: null,
    };
    expect(
      computeEquipmentQueueRetrySchedule({
        checkouts: [failedRetryable],
        returns: [],
        photos: [],
        nowMs: baseMs + 100,
        cooldownUntilMs: 0,
        pendingForceRetry: true,
      }),
    ).toEqual({
      delayMs: 0,
      keepPendingForceRetry: true,
      clearBusyBanner: false,
    });
    expect(
      computeEquipmentQueueRetrySchedule({
        checkouts: [failedRetryable],
        returns: [],
        photos: [],
        nowMs: baseMs + 100,
        cooldownUntilMs: 0,
        pendingForceRetry: false,
      }),
    ).toEqual({
      delayMs: null,
      keepPendingForceRetry: false,
      clearBusyBanner: true,
    });

    // 4. Queue drained: clear pendingForceRetry and busy banner.
    expect(
      computeEquipmentQueueRetrySchedule({
        checkouts: [],
        returns: [],
        photos: [],
        nowMs: baseMs + 100,
        cooldownUntilMs: baseMs + EQUIPMENT_QUEUE_BUSY_RETRY_MS,
        pendingForceRetry: true,
      }),
    ).toEqual({
      delayMs: null,
      keepPendingForceRetry: false,
      clearBusyBanner: true,
    });
  });
});

describe('equipment RPC wrappers, list/fence/lock helpers, and label coverage', () => {
  it('invokes every equipmentAssets, equipmentCheckouts, and equipmentAdvisor RPC wrapper cleanly', async () => {
    const client = makeMockClient();
    const crypto = fakeCrypto();
    const asset = makeAsset();
    const checkout = makeCheckout();
    const proposal = makeProposal();

    expect((await listEquipmentAssetsOnServer({ client })).ok).toBe(true);
    expect((await getEquipmentAssetOnServer({ client, assetId: asset.id })).ok).toBe(true);
    expect(
      (
        await createEquipmentAssetOnServer({
          client,
          crypto,
          code: asset.code,
          name: asset.name,
          category: asset.category,
          ownershipKind: asset.ownershipKind,
          currency: asset.currency,
          status: 'available',
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await updateEquipmentAssetOnServer({
          client,
          crypto,
          assetId: asset.id,
          expectedUpdatedAt: asset.updatedAt,
          name: 'Updated',
        })
      ).ok,
    ).toBe(true);
    expect(
      (await deleteEquipmentAssetOnServer({ client, crypto, assetId: asset.id })).ok,
    ).toBe(true);

    expect((await listEquipmentCheckoutsOnServer({ client, projectId: TEST_PROJECT_ID })).ok).toBe(
      true,
    );
    expect(
      (
        await getEquipmentCheckoutOnServer({
          client,
          projectId: TEST_PROJECT_ID,
          checkoutId: checkout.id,
        })
      ).ok,
    ).toBe(true);
    expect(
      (await getEquipmentCheckoutSummaryOnServer({ client, projectId: TEST_PROJECT_ID })).ok,
    ).toBe(true);
    expect(
      (
        await createEquipmentCheckoutOnServer({
          client,
          crypto,
          projectId: TEST_PROJECT_ID,
          assetId: asset.id,
          custodianName: 'Nguyen Van A',
          checkoutCondition: 'good',
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await updateEquipmentCheckoutOnServer({
          client,
          crypto,
          projectId: TEST_PROJECT_ID,
          checkoutId: checkout.id,
          expectedUpdatedAt: checkout.updatedAt,
          custodianName: 'Tran Van B',
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await returnEquipmentCheckoutOnServer({
          client,
          crypto,
          projectId: TEST_PROJECT_ID,
          checkoutId: checkout.id,
          expectedUpdatedAt: checkout.updatedAt,
          outcome: 'returned',
          returnCondition: 'good',
          recordExpense: false,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await cancelEquipmentCheckoutOnServer({
          client,
          crypto,
          projectId: TEST_PROJECT_ID,
          checkoutId: checkout.id,
          expectedUpdatedAt: checkout.updatedAt,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await deleteEquipmentPhotoOnServer({
          client,
          crypto,
          projectId: TEST_PROJECT_ID,
          checkoutId: checkout.id,
          photoId: TEST_PHOTO_ID,
        })
      ).ok,
    ).toBe(true);

    const advRes = await runEquipmentAdvisorOnServer({
      client,
      projectId: TEST_PROJECT_ID,
      checkoutId: checkout.id,
      locale: 'vi',
    });
    expect(advRes.ok).toBe(true);
    if (advRes.ok) {
      expect(advRes.value.tainted).toBe(true);
      expect(advRes.value.humanApprovalRequired).toBe(true);
    }

    const applyRes = await applyEquipmentProposalOnServer({
      client,
      crypto,
      projectId: TEST_PROJECT_ID,
      proposal,
      idempotencyKey: 'idem-eq-prop-1',
    });
    expect(applyRes.ok).toBe(true);
    expect(client.projects.equipmentAdvisor.applyProposal).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: TEST_PROJECT_ID,
        kind: proposal.kind,
        title: proposal.title,
        description: proposal.description,
        priority: proposal.priority,
        categories: proposal.categories,
        checkoutId: proposal.checkoutId,
        assetId: proposal.assetId,
        idempotencyKey: 'idem-eq-prop-1',
      }),
    );

    const ctx = await loadEquipmentProjectContextOnServer({
      client,
      projectId: TEST_PROJECT_ID,
    });
    expect(ctx.projectCurrency).toBe('VND');
    expect(ctx.members).toHaveLength(1);

    // List, pagination, signature, idempotency, fence, lock, error classifier
    expect(
      canLoadMoreEquipmentCheckouts({
        itemCount: 25,
        currentLimit: 25,
        loadingMore: false,
        loadingList: false,
        refreshing: false,
        isOfflineOrReadOnly: false,
      }),
    ).toBe(true);
    expect(
      canLoadMoreEquipmentAssets({
        itemCount: 100,
        currentLimit: 100,
        loadingMore: false,
        loadingList: false,
        refreshing: false,
        isOfflineOrReadOnly: false,
      }),
    ).toBe(false);
    expect(
      applyMutatedCheckoutToList([checkout], makeCheckout({ custodianName: 'Updated' }))[0]
        ?.custodianName,
    ).toBe('Updated');
    expect(applyMutatedAssetToList([asset], makeAsset({ name: 'New' }))[0]?.name).toBe('New');
    expect(removeDeletedAssetFromList([asset], asset.id)).toHaveLength(0);

    const sig1 = buildEquipmentProposalSignature(proposal);
    const sig2 = buildEquipmentProposalSignature({ ...proposal });
    expect(sig1).toBe(sig2);
    const k1 = sharedEquipmentIdempotencyStore.getOrCreate('s1', 'p1', sig1, crypto);
    const k2 = sharedEquipmentIdempotencyStore.getOrCreate('s1', 'p1', sig2, crypto);
    expect(k1).toBe(k2);
    sharedEquipmentIdempotencyStore.clearAll();

    expect(extractEquipmentErrorCode(makeKernelError('CONFLICT', 409))).toBe('CONFLICT');
    expect(classifyEquipmentError(makeKernelError('MFA_REQUIRED', 403)).kind).toBe('mfa');
    expect(classifyEquipmentError(makeKernelError('UNAUTHORIZED', 401)).kind).toBe('auth');
    expect(classifyEquipmentError(makeKernelError('FORBIDDEN', 403)).kind).toBe('forbidden');
    expect(classifyEquipmentError(makeKernelError('NOT_FOUND', 404)).kind).toBe('not-found');
    expect(classifyEquipmentError(makeKernelError('CONFLICT', 409)).kind).toBe('conflict');
    expect(classifyEquipmentError(new TypeError('Failed to fetch')).kind).toBe('offline');
    expect(shouldRetainEquipmentIdempotencyKeyAfterError('offline')).toBe(true);
    expect(shouldRetainEquipmentIdempotencyKeyAfterError('conflict')).toBe(false);

    const fence = createEquipmentRequestFence();
    const t1 = fence.next('scope-1', TEST_PROJECT_ID);
    const t2 = fence.next('scope-1', TEST_PROJECT_ID);
    expect(fence.isCurrent(t1)).toBe(false);
    expect(fence.isCurrent(t2)).toBe(true);
    fence.invalidate();
    expect(fence.isCurrent(t2)).toBe(false);

    const lock = createEquipmentActionLock();
    expect(lock.tryAcquire('k')).toBe(true);
    expect(lock.tryAcquire('k')).toBe(false);
    lock.release('k');
    expect(lock.tryAcquire('k')).toBe(true);
  });

  it('maps every category, ownership, status, condition, photo kind, verdict, aiState, and advisor category to valid VI/EN keys', () => {
    for (const c of EQUIPMENT_ASSET_CATEGORIES) {
      const k = equipmentCategoryLabelKey(c);
      expect(MESSAGES.vi[k]).toBeTruthy();
      expect(MESSAGES.en[k]).toBeTruthy();
    }
    for (const o of EQUIPMENT_ASSET_OWNERSHIP_KINDS) {
      const k = equipmentOwnershipLabelKey(o);
      expect(MESSAGES.vi[k]).toBeTruthy();
      expect(MESSAGES.en[k]).toBeTruthy();
    }
    for (const s of EQUIPMENT_ASSET_STATUSES) {
      const k = equipmentAssetStatusLabelKey(s);
      expect(MESSAGES.vi[k]).toBeTruthy();
      expect(MESSAGES.en[k]).toBeTruthy();
      expect(equipmentAssetStatusTone(s)).toBeTruthy();
    }
    for (const s of EQUIPMENT_CHECKOUT_STATUSES) {
      const k = equipmentCheckoutStatusLabelKey(s);
      expect(MESSAGES.vi[k]).toBeTruthy();
      expect(MESSAGES.en[k]).toBeTruthy();
      expect(equipmentCheckoutStatusTone(s, false)).toBeTruthy();
      expect(equipmentCheckoutStatusTone(s, true)).toBeTruthy();
    }
    for (const c of EQUIPMENT_CONDITIONS) {
      const k = equipmentConditionLabelKey(c);
      expect(MESSAGES.vi[k]).toBeTruthy();
      expect(MESSAGES.en[k]).toBeTruthy();
      expect(equipmentConditionTone(c)).toBeTruthy();
    }
    for (const pk of EQUIPMENT_PHOTO_KINDS) {
      const k = equipmentPhotoKindLabelKey(pk);
      expect(MESSAGES.vi[k]).toBeTruthy();
      expect(MESSAGES.en[k]).toBeTruthy();
      expect(equipmentPhotoKindTone(pk)).toBeTruthy();
    }
    for (const v of ['healthy', 'attention', 'critical'] as const) {
      const k = equipmentAdvisorVerdictLabelKey(v);
      expect(MESSAGES.vi[k]).toBeTruthy();
      expect(MESSAGES.en[k]).toBeTruthy();
      expect(equipmentAdvisorVerdictTone(v)).toBeTruthy();
    }
    expect(equipmentAdvisorAiStateLabelKey('used')).toBeNull();
    for (const st of [
      'ai_off',
      'ai_paused',
      'budget_exhausted',
      'provider_unavailable',
      'provider_refused',
      'busy',
    ] as const) {
      const k = equipmentAdvisorAiStateLabelKey(st);
      expect(k).not.toBeNull();
      if (k) {
        expect(MESSAGES.vi[k]).toBeTruthy();
        expect(MESSAGES.en[k]).toBeTruthy();
      }
    }
    for (const sev of ['critical', 'warn', 'info'] as const) {
      expect(MESSAGES.vi[equipmentAdvisorSeverityLabelKey(sev)]).toBeTruthy();
      expect(equipmentAdvisorSeverityTone(sev)).toBeTruthy();
    }
    for (const p of ['high', 'medium', 'low'] as const) {
      expect(MESSAGES.vi[equipmentAdvisorPriorityLabelKey(p)]).toBeTruthy();
      expect(equipmentAdvisorPriorityTone(p)).toBeTruthy();
    }
    for (const pk of ['create_followup_task', 'create_equipment_audit_note'] as const) {
      expect(MESSAGES.vi[equipmentAdvisorProposalKindLabelKey(pk)]).toBeTruthy();
    }
    const categories: readonly EquipmentAdvisorIssueCategory[] = [
      'overdue_checkout',
      'idle_rental_burn',
      'missing_return_photo',
      'damaged_or_lost_followup',
      'maintenance_backlog',
      'unrecorded_rental_expense',
    ];
    for (const cat of categories) {
      const k = equipmentAdvisorCategoryLabelKey(cat);
      expect(MESSAGES.vi[k]).toBeTruthy();
      expect(MESSAGES.en[k]).toBeTruthy();
      expect(equipmentAdvisorCategoryTone(cat)).toBeTruthy();
    }
  });
});

describe('click-only @Vy compliance, hooks/media safety, privacy wipe, and mobile hygiene', () => {
  it('verifies EquipmentAdvisorCard is strictly click-only, hook-safe, previews full proposals, and has zero coworker chat UI', () => {
    const advisorSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/EquipmentAdvisorCard.tsx'),
      'utf8',
    );
    const sheetSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/ProjectEquipmentSheet.tsx'),
      'utf8',
    );

    const useEffectBlocks: string[] = [];
    for (const match of advisorSrc.matchAll(/\buseEffect\s*\(/g)) {
      const start = match.index ?? 0;
      let depth = 0;
      let end = start;
      for (let i = start; i < advisorSrc.length; i += 1) {
        const ch = advisorSrc[i];
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          depth -= 1;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
      useEffectBlocks.push(advisorSrc.slice(start, end));
    }
    expect(useEffectBlocks.length).toBeGreaterThan(0);
    for (const block of useEffectBlocks) {
      expect(block).not.toContain('runEquipmentAdvisorOnServer');
      expect(block).not.toContain('handleRunAdvisor');
    }
    expect(advisorSrc.match(/runEquipmentAdvisorOnServer\s*\(/g)).toHaveLength(1);
    expect(sheetSrc).not.toContain('runEquipmentAdvisorOnServer');
    expect(advisorSrc).toContain('sharePort.copyText(');

    // Rules of Hooks: formattedRentalBurn useMemo MUST come before early `if (!canUse)` return
    const memoIdx = advisorSrc.indexOf('const formattedRentalBurn = useMemo');
    const guardIdx = advisorSrc.indexOf('if (!canUse)');
    expect(memoIdx).toBeGreaterThan(-1);
    expect(guardIdx).toBeGreaterThan(memoIdx);

    // Full persisted proposal fields previewed inline and in confirmation dialog
    expect(advisorSrc).toContain('proposalFieldTitle');
    expect(advisorSrc).toContain('proposalFieldPriority');
    expect(advisorSrc).toContain('proposalFieldDescription');
    expect(advisorSrc).toContain('applyConfirmBody');
    expect(advisorSrc).toContain('Alert.alert(');

    // Zero "Hoi <coworker>" buttons or coworker chat drawers/switchers
    for (const src of [advisorSrc, sheetSrc]) {
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty|Vy)/i);
      expect(src).not.toMatch(/Ask\s+(Ly|Uy|Dy|My|Ty)/i);
      expect(src).not.toMatch(/coworkerChat|chatDrawer|chatSwitcher/i);
    }

    // recordExpense MUST default to false on return modal open; uses mediaPort.pickImage and edit-lease unmount cleanup
    expect(sheetSrc).toContain('setReturnRecordExpense(false)');
    expect(sheetSrc).toContain('mediaPort.pickImage()');
    expect(sheetSrc).not.toContain('mediaPort.pickPhoto(');
    expect(sheetSrc).toContain('equipmentQueue.endEdit(activeEditId)');
    expect(sheetSrc).toContain('if (queued.ok) {\n          idempotencyStore.clear(idemScopeKey, slotKey);');
  });

  it('wipes teamworkEquipmentQueue and sharedEquipmentIdempotencyStore across runtime, App, and AccountPrivacyScreen', () => {
    const runtimeSrc = readFileSync(join(SRC_ROOT, 'runtime.ts'), 'utf8');
    const appSrc = readFileSync(join(SRC_ROOT, 'App.tsx'), 'utf8');
    const accountSrc = readFileSync(
      join(SRC_ROOT, 'screens/account/AccountPrivacyScreen.tsx'),
      'utf8',
    );
    const accountModelSrc = readFileSync(join(SRC_ROOT, 'screens/account/model.ts'), 'utf8');

    expect(runtimeSrc).toContain('teamworkEquipmentQueue');
    expect(runtimeSrc).toContain('bindEquipmentQueueSessionWipe');
    expect(runtimeSrc).toContain('sharedEquipmentIdempotencyStore.clearAll()');

    expect(accountModelSrc).toContain('clearTeamworkEquipmentQueue');
    expect(appSrc).toContain('teamworkEquipmentQueue.clear()');
    expect(appSrc).toContain('clearTeamworkEquipmentQueue');
    expect(accountSrc).toContain('clearTeamworkEquipmentQueue');
    expect(accountSrc).toContain('teamworkEquipmentQueue.clear()');
    expect(accountSrc).toContain('watchEquipmentQueuePendingCount');
    expect(accountSrc).toContain('teamwork.equipment.queue.disconnectWarning');
  });

  it('wires workspace background flush, ProjectsPulseView entry points, and ProjectEquipmentSheet', () => {
    const pulseSrc = readFileSync(join(SRC_ROOT, 'screens/teamwork/ProjectsPulseView.tsx'), 'utf8');
    const screenSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/TeamworkWorkspaceScreen.tsx'),
      'utf8',
    );
    const sheetSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/ProjectEquipmentSheet.tsx'),
      'utf8',
    );

    expect(pulseSrc).toContain('onOpenEquipment');
    expect(pulseSrc).toContain('teamwork.equipment.trigger');
    expect(screenSrc).toContain('teamworkEquipmentQueue.load(');
    expect(screenSrc).toContain('teamworkEquipmentQueue.subscribe(');
    expect(screenSrc).toContain('flushEquipmentQueue({');
    expect(screenSrc).toContain('runEquipmentQueueFlush');
    expect(screenSrc).toContain('equipmentAuthPausedRef');
    expect(screenSrc).toContain('<ProjectEquipmentSheet');
    expect(sheetSrc).toContain('equipmentQueue.subscribe(');
    expect(sheetSrc).toContain('<EquipmentAdvisorCard');
    expect(EQUIPMENT_QUEUE_BUSY_RETRY_MS).toBe(2_000);
    expect(sheetSrc).toContain("if (res.stoppedReason === 'busy')");
    expect(sheetSrc).toContain('EQUIPMENT_QUEUE_BUSY_RETRY_MS');
    expect(sheetSrc).toContain('pendingForceRetryRef.current = true');
    expect(sheetSrc).toContain('computeEquipmentQueueRetrySchedule({');
    expect(screenSrc).toContain("res.stoppedReason === 'busy'");
  });

  it('enforces mobile hygiene (SPDX, zero @ludy/kernel-contract, zero console.*, zero hardcoded UUIDs, zero em/en dashes)', () => {
    const files = [
      'screens/teamwork/i18n-equipment.ts',
      'screens/teamwork/equipment-model.ts',
      'screens/teamwork/EquipmentAdvisorCard.tsx',
      'screens/teamwork/ProjectEquipmentSheet.tsx',
    ];
    const uuidRegex = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

    for (const rel of files) {
      const src = readFileSync(join(SRC_ROOT, rel), 'utf8');
      const firstFive = src.split('\n').slice(0, 5).join('\n');
      expect(firstFive).toContain('SPDX-License-Identifier: AGPL-3.0-only');
      expect(src).not.toContain('@ludy/kernel-contract');
      expect(src).not.toMatch(/\bconsole\.(log|warn|error|info|debug)\s*\(/);
      expect(src).not.toMatch(uuidRegex);
      expect(src).not.toMatch(/[\u2014\u2013]/);
    }
  });

  it('maintains 1:1 VI/EN key, placeholder parity, <=140 chars, and zero em/en dashes', () => {
    const viKeys = Object.keys(EQUIPMENT_MESSAGES_VI).sort();
    const enKeys = Object.keys(EQUIPMENT_MESSAGES_EN).sort();
    expect(viKeys).toEqual(enKeys);

    const placeholderRegex = /\{([a-zA-Z0-9_]+)\}/g;
    for (const key of viKeys) {
      const k = key as keyof typeof EQUIPMENT_MESSAGES_VI;
      const viText = EQUIPMENT_MESSAGES_VI[k];
      const enText = EQUIPMENT_MESSAGES_EN[k];
      expect(viText.trim().length).toBeGreaterThan(0);
      expect(enText.trim().length).toBeGreaterThan(0);
      expect(viText.length).toBeLessThanOrEqual(140);
      expect(enText.length).toBeLessThanOrEqual(140);
      expect(viText).not.toMatch(/[\u2014\u2013]/);
      expect(enText).not.toMatch(/[\u2014\u2013]/);

      const viVars = Array.from(viText.matchAll(placeholderRegex), (m) => m[1]).sort();
      const enVars = Array.from(enText.matchAll(placeholderRegex), (m) => m[1]).sort();
      expect(viVars).toEqual(enVars);
      expect(MESSAGES.vi[k]).toBe(viText);
      expect(MESSAGES.en[k]).toBe(enText);
    }
  });
});
