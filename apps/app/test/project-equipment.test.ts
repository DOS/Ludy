// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 43B Slice 2: Unit tests for decimal.js rental math, photo file
// pre-validation, RBAC & lifecycle guards, error code extractors, and VI/EN i18n parity.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  canCancelEquipmentCheckout,
  canCreateEquipmentCheckout,
  canDeleteEquipmentAsset,
  canDeleteEquipmentPhoto,
  canEditEquipmentAssetStatus,
  canEditEquipmentCheckout,
  canReturnEquipmentCheckout,
  canUploadEquipmentPhoto,
  computeElapsedRentalDaysClient,
  computeRentalTotalPreview,
  defaultPostReturnAssetStatus,
  equipmentAssetStatusBadgeVariant,
  equipmentCheckoutStatusBadgeVariant,
  equipmentConditionBadgeVariant,
  equipmentCurrencyScale,
  equipmentPhotoKindBadgeVariant,
  evaluateRecordExpenseGate,
  isEquipmentAssetCheckedOutError,
  isEquipmentAssetCodeExistsError,
  isEquipmentAssetHasCheckoutsError,
  isEquipmentAssetNotAvailableError,
  isEquipmentAssetStaleError,
  isEquipmentCheckoutLockedError,
  isEquipmentCheckoutNumberExistsError,
  isEquipmentCheckoutStaleError,
  isEquipmentExpenseCurrencyMismatchError,
  isEquipmentExpenseZeroTotalError,
  isEquipmentPhotoLimitError,
  isEquipmentReturnBeforeCheckoutError,
  isPostReturnAssetStatusAllowed,
  isPositiveEquipmentAmount,
  isValidEquipmentDailyRate,
  normalizeEquipmentMoney,
  projectEquipmentPhotoDownloadPath,
  projectEquipmentPhotoUploadPath,
  validateProjectEquipmentPhotoFile,
} from '../src/lib/project-equipment.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      keys.push(path);
    } else if (v && typeof v === 'object') {
      keys.push(...collectLeafKeys(v as Record<string, unknown>, path));
    }
  }
  return keys.sort();
}

describe('project-equipment decimal.js rental math', () => {
  it('applies 0dp for VND and 2dp for USD/EUR without float drift', () => {
    expect(equipmentCurrencyScale('VND')).toBe(0);
    expect(equipmentCurrencyScale('USD')).toBe(2);
    expect(equipmentCurrencyScale('EUR')).toBe(2);

    expect(normalizeEquipmentMoney('250000.00', 'VND')).toBe('250000');
    expect(normalizeEquipmentMoney('250000.60', 'VND')).toBe('250001');
    expect(normalizeEquipmentMoney('19.9', 'USD')).toBe('19.90');
    expect(normalizeEquipmentMoney('0.00', 'USD')).toBe('0.00');
    expect(normalizeEquipmentMoney(null, 'VND')).toBeNull();
    expect(normalizeEquipmentMoney('', 'VND')).toBeNull();

    // Classic IEEE-754 trap: 0.1 + 0.2 or 19.99 * 3
    const usdPreview = computeRentalTotalPreview({
      dailyRentalRate: '19.99',
      rentalDays: 3,
      currency: 'USD',
    });
    expect(usdPreview).toEqual({
      rentalTotal2dp: '59.97',
      displayValue: '59.97',
      isPositive: true,
    });

    const vndPreview = computeRentalTotalPreview({
      dailyRentalRate: '350000.00',
      rentalDays: 5,
      currency: 'VND',
    });
    expect(vndPreview).toEqual({
      rentalTotal2dp: '1750000.00',
      displayValue: '1750000',
      isPositive: true,
    });

    const zeroPreview = computeRentalTotalPreview({
      dailyRentalRate: '350000.00',
      rentalDays: 0,
      currency: 'VND',
    });
    expect(zeroPreview).toEqual({
      rentalTotal2dp: '0.00',
      displayValue: '0',
      isPositive: false,
    });

    // Redacted null rate returns null cleanly
    expect(
      computeRentalTotalPreview({ dailyRentalRate: null, rentalDays: 4, currency: 'VND' }),
    ).toBeNull();
  });

  it('validates daily rental rate strings and elapsed rental days', () => {
    expect(isPositiveEquipmentAmount('0.01')).toBe(true);
    expect(isPositiveEquipmentAmount('0.00')).toBe(false);
    expect(isPositiveEquipmentAmount(null)).toBe(false);

    expect(isValidEquipmentDailyRate('0', 'VND')).toBe(true);
    expect(isValidEquipmentDailyRate('150000', 'VND')).toBe(true);
    expect(isValidEquipmentDailyRate('45.50', 'USD')).toBe(true);
    expect(isValidEquipmentDailyRate('-10', 'VND')).toBe(false);
    expect(isValidEquipmentDailyRate('abc', 'VND')).toBe(false);
    expect(isValidEquipmentDailyRate('12.345', 'USD')).toBe(false);

    const start = '2026-12-20T01:00:00.000Z';
    expect(computeElapsedRentalDaysClient(start, new Date('2026-12-20T01:00:00.000Z'))).toBe(0);
    expect(computeElapsedRentalDaysClient(start, new Date('2026-12-20T03:00:00.000Z'))).toBe(1);
    expect(computeElapsedRentalDaysClient(start, new Date('2026-12-22T01:00:00.000Z'))).toBe(2);
    expect(computeElapsedRentalDaysClient(start, new Date('2026-12-22T02:00:00.000Z'))).toBe(3);
  });
});

describe('project-equipment photo validation & routes', () => {
  it('allows valid JPEG/PNG/WebP <= 10 MiB and rejects SVG/HTML/oversize/empty files', () => {
    expect(
      validateProjectEquipmentPhotoFile({ name: 'drill.jpg', type: 'image/jpeg', size: 1024 }),
    ).toEqual({ ok: true });
    expect(
      validateProjectEquipmentPhotoFile({ name: 'pump.png', type: 'image/png', size: 2048 }),
    ).toEqual({ ok: true });
    expect(
      validateProjectEquipmentPhotoFile({ name: 'saw.webp', type: 'image/webp', size: 4096 }),
    ).toEqual({ ok: true });

    expect(
      validateProjectEquipmentPhotoFile({ name: 'empty.png', type: 'image/png', size: 0 }),
    ).toEqual({ ok: false, reason: 'empty' });
    expect(
      validateProjectEquipmentPhotoFile({
        name: 'huge.jpg',
        type: 'image/jpeg',
        size: 10 * 1024 * 1024 + 1,
      }),
    ).toEqual({ ok: false, reason: 'tooLarge' });
    expect(
      validateProjectEquipmentPhotoFile({
        name: 'xss.svg',
        type: 'image/svg+xml',
        size: 256,
      }),
    ).toEqual({ ok: false, reason: 'blockedExtension' });
    expect(
      validateProjectEquipmentPhotoFile({
        name: 'doc.pdf',
        type: 'application/pdf',
        size: 512,
      }),
    ).toEqual({ ok: false, reason: 'unsupportedType' });
  });

  it('builds encoded HTTP photo upload and download paths', () => {
    expect(projectEquipmentPhotoUploadPath('proj-1', 'chk-2')).toBe(
      '/api/projects/proj-1/equipment-checkouts/chk-2/photos',
    );
    expect(projectEquipmentPhotoDownloadPath('photo-3')).toBe(
      '/api/projects/equipment-checkouts/photos/photo-3',
    );
  });
});

describe('project-equipment RBAC & lifecycle guards', () => {
  it('enforces project manager, archived, and template rules', () => {
    const activeMgr = { canManage: true, projectStatus: 'active' as const, isTemplate: false };
    const archivedMgr = { canManage: true, projectStatus: 'archived' as const, isTemplate: false };
    const templateMgr = { canManage: true, projectStatus: 'active' as const, isTemplate: true };
    const member = { canManage: false, projectStatus: 'active' as const, isTemplate: false };

    expect(canCreateEquipmentCheckout(activeMgr)).toBe(true);
    expect(canCreateEquipmentCheckout(archivedMgr)).toBe(false);
    expect(canCreateEquipmentCheckout(templateMgr)).toBe(false);
    expect(canCreateEquipmentCheckout(member)).toBe(false);

    const activeCheckout = { status: 'checked_out' as const, expenseId: null };
    const returnedCheckout = { status: 'returned' as const, expenseId: null };

    expect(canEditEquipmentCheckout(activeCheckout, activeMgr)).toBe(true);
    expect(canEditEquipmentCheckout(activeCheckout, archivedMgr)).toBe(false);
    expect(canEditEquipmentCheckout(returnedCheckout, activeMgr)).toBe(false);

    // Returning / cancelling stranded active checkouts stays allowed on archived projects
    expect(canReturnEquipmentCheckout(activeCheckout, activeMgr)).toBe(true);
    expect(canReturnEquipmentCheckout(activeCheckout, archivedMgr)).toBe(true);
    expect(canReturnEquipmentCheckout(activeCheckout, templateMgr)).toBe(false);
    expect(canReturnEquipmentCheckout(activeCheckout, member)).toBe(false);

    expect(canCancelEquipmentCheckout(activeCheckout, activeMgr)).toBe(true);
    expect(canCancelEquipmentCheckout(activeCheckout, archivedMgr)).toBe(true);
    expect(
      canCancelEquipmentCheckout({ status: 'checked_out', expenseId: 'exp-1' }, activeMgr),
    ).toBe(false);
  });

  it('gates recordExpense strictly on positive total, matching currency, and active non-template project', () => {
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
        rentalTotalPositive: true,
        checkoutCurrency: 'VND',
        projectCurrency: 'VND',
        projectStatus: 'active',
        isTemplate: true,
      }),
    ).toEqual({ allowed: false, reason: 'template' });
  });

  it('enforces post-return asset status quarantine and photo/asset catalog RBAC', () => {
    expect(defaultPostReturnAssetStatus('returned', 'good')).toBe('available');
    expect(defaultPostReturnAssetStatus('returned', 'damaged')).toBe('maintenance');
    expect(defaultPostReturnAssetStatus('lost_damaged', 'fair')).toBe('maintenance');

    // Non-admin project manager cannot retire or reopen damaged asset as available
    expect(
      isPostReturnAssetStatusAllowed('retired', {
        outcome: 'returned',
        returnCondition: 'good',
        canManageCatalog: false,
      }),
    ).toBe(false);
    expect(
      isPostReturnAssetStatusAllowed('available', {
        outcome: 'lost_damaged',
        returnCondition: 'damaged',
        canManageCatalog: false,
      }),
    ).toBe(false);
    expect(
      isPostReturnAssetStatusAllowed('available', {
        outcome: 'lost_damaged',
        returnCondition: 'damaged',
        canManageCatalog: true,
      }),
    ).toBe(true);
    expect(
      isPostReturnAssetStatusAllowed('retired', {
        outcome: 'returned',
        returnCondition: 'good',
        canManageCatalog: true,
      }),
    ).toBe(true);

    // Photo upload & delete RBAC
    const mgrOpts = { canManage: true, projectStatus: 'active' as const, isTemplate: false };
    expect(canUploadEquipmentPhoto({ status: 'checked_out' }, 0, mgrOpts)).toBe(true);
    expect(canUploadEquipmentPhoto({ status: 'checked_out' }, 30, mgrOpts)).toBe(false);
    expect(canUploadEquipmentPhoto({ status: 'cancelled' }, 0, mgrOpts)).toBe(false);

    // Deleting photos after return requires org admin (canManageCatalog)
    expect(
      canDeleteEquipmentPhoto({ status: 'checked_out' }, { ...mgrOpts, canManageCatalog: false }),
    ).toBe(true);
    expect(
      canDeleteEquipmentPhoto({ status: 'returned' }, { ...mgrOpts, canManageCatalog: false }),
    ).toBe(false);
    expect(
      canDeleteEquipmentPhoto({ status: 'returned' }, { ...mgrOpts, canManageCatalog: true }),
    ).toBe(true);

    // Asset status edit & delete
    expect(canEditEquipmentAssetStatus({ status: 'available' })).toBe(true);
    expect(canEditEquipmentAssetStatus({ status: 'checked_out' })).toBe(false);
    expect(
      canDeleteEquipmentAsset({ status: 'available' }, { canManageCatalog: true, hasCheckoutHistory: false }),
    ).toBe(true);
    expect(
      canDeleteEquipmentAsset({ status: 'available' }, { canManageCatalog: true, hasCheckoutHistory: true }),
    ).toBe(false);
    expect(
      canDeleteEquipmentAsset({ status: 'checked_out' }, { canManageCatalog: true, hasCheckoutHistory: false }),
    ).toBe(false);
    expect(
      canDeleteEquipmentAsset({ status: 'available' }, { canManageCatalog: false, hasCheckoutHistory: false }),
    ).toBe(false);
  });

  it('extracts backend error codes and maps semantic badge variants', () => {
    expect(isEquipmentAssetStaleError({ data: { code: 'PROJECT_EQUIPMENT_ASSET_STALE' } })).toBe(true);
    expect(isEquipmentCheckoutStaleError({ code: 'PROJECT_EQUIPMENT_CHECKOUT_STALE' })).toBe(true);
    expect(isEquipmentAssetCodeExistsError({ code: 'PROJECT_EQUIPMENT_ASSET_CODE_EXISTS' })).toBe(true);
    expect(isEquipmentAssetCheckedOutError({ code: 'PROJECT_EQUIPMENT_ASSET_CHECKED_OUT' })).toBe(true);
    expect(isEquipmentAssetNotAvailableError({ code: 'PROJECT_EQUIPMENT_ASSET_NOT_AVAILABLE' })).toBe(true);
    expect(isEquipmentAssetHasCheckoutsError({ code: 'PROJECT_EQUIPMENT_ASSET_HAS_CHECKOUTS' })).toBe(true);
    expect(isEquipmentCheckoutNumberExistsError({ code: 'PROJECT_EQUIPMENT_CHECKOUT_NUMBER_EXISTS' })).toBe(true);
    expect(isEquipmentCheckoutLockedError({ code: 'PROJECT_EQUIPMENT_CHECKOUT_LOCKED' })).toBe(true);
    expect(isEquipmentPhotoLimitError({ code: 'PROJECT_EQUIPMENT_PHOTO_LIMIT' })).toBe(true);
    expect(
      isEquipmentExpenseCurrencyMismatchError({ code: 'PROJECT_EQUIPMENT_EXPENSE_CURRENCY_MISMATCH' }),
    ).toBe(true);
    expect(isEquipmentExpenseZeroTotalError({ code: 'PROJECT_EQUIPMENT_EXPENSE_ZERO_TOTAL' })).toBe(true);
    expect(
      isEquipmentReturnBeforeCheckoutError({ code: 'PROJECT_EQUIPMENT_CHECKOUT_RETURN_BEFORE_CHECKOUT' }),
    ).toBe(true);

    expect(equipmentAssetStatusBadgeVariant('available')).toBe('success');
    expect(equipmentAssetStatusBadgeVariant('checked_out')).toBe('brand');
    expect(equipmentAssetStatusBadgeVariant('maintenance')).toBe('warning');
    expect(equipmentAssetStatusBadgeVariant('retired')).toBe('outline');

    expect(equipmentCheckoutStatusBadgeVariant('checked_out', true)).toBe('destructive');
    expect(equipmentCheckoutStatusBadgeVariant('checked_out', false)).toBe('brand');
    expect(equipmentCheckoutStatusBadgeVariant('returned', false)).toBe('success');
    expect(equipmentCheckoutStatusBadgeVariant('lost_damaged', false)).toBe('destructive');
    expect(equipmentCheckoutStatusBadgeVariant('cancelled', false)).toBe('outline');

    expect(equipmentConditionBadgeVariant('good')).toBe('success');
    expect(equipmentConditionBadgeVariant('fair')).toBe('warning');
    expect(equipmentConditionBadgeVariant('damaged')).toBe('destructive');

    expect(equipmentPhotoKindBadgeVariant('checkout')).toBe('secondary');
    expect(equipmentPhotoKindBadgeVariant('return')).toBe('success');
    expect(equipmentPhotoKindBadgeVariant('damage')).toBe('destructive');
  });
});

describe('project-equipment i18n parity & source hygiene', () => {
  it('maintains 1:1 VI/EN key parity for projects.equipment and stays within inline copy budget', () => {
    const viKeys = collectLeafKeys(viMessages.projects.equipment as Record<string, unknown>);
    const enKeys = collectLeafKeys(en.projects.equipment as Record<string, unknown>);
    expect(viKeys.length).toBeGreaterThan(50);
    expect(viKeys).toEqual(enKeys);
    expect(viMessages.projects.detail.viewEquipment).toBeTruthy();
    expect(en.projects.detail.viewEquipment).toBeTruthy();
  });

  it('carries SPDX headers, zero em dashes, and zero coworker chat buttons', () => {
    const files = [
      resolve(HERE, '../src/lib/project-equipment.ts'),
      resolve(HERE, '../src/components/projects/project-equipment-panel.tsx'),
    ];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(content).not.toContain('\u2014');
      expect(content).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    }
  });
});
