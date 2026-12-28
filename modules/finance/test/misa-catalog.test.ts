// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for 5-catalog MISA master sync, per-slot isolation, and export auto-mapping (#13401).
import { describe, expect, it } from 'vitest';
import {
  EMPTY_MISA_CATALOG_STORE,
  MisaCatalogSlotMismatchError,
  applyMisaCatalogSync,
  buildMisaCatalogCodeIndex,
  resolveCatalogItemCode,
  resolveCatalogPartnerCode,
  resolveCatalogUnitCode,
} from '../src/domain/misa-catalog.ts';
import { MISA_SME_PURCHASE_SERVICE, applyMisaCatalogToTemplate, purchaseRows, type PurchaseVoucher } from '../src/misa.ts';

function blankEntry(code: string, overrides: Partial<Parameters<typeof applyMisaCatalogSync>[1]['entries'][number]> = {}) {
  return {
    entryKey: code.toLowerCase(),
    code,
    name: null,
    taxCode: null,
    address: null,
    unit: null,
    warehouseCode: null,
    stockAccount: null,
    parentCode: null,
    entryDate: null,
    voucherNo: null,
    debitAccount: null,
    creditAccount: null,
    amount: null,
    ...overrides,
  };
}

describe('MISA 5-catalog sync and per-slot isolation', () => {
  it('merges and replaces one slot without wiping sibling catalogs', () => {
    let store = EMPTY_MISA_CATALOG_STORE;
    store = applyMisaCatalogSync(store, {
      expectedSlot: 'partners',
      detectedSlot: 'partners',
      mode: 'merge',
      entries: [blankEntry('NCC01', { name: 'Cong ty A', taxCode: '0311111111' })],
    }).store;
    store = applyMisaCatalogSync(store, {
      expectedSlot: 'items',
      detectedSlot: 'items',
      mode: 'merge',
      entries: [blankEntry('VT01', { name: 'Dich vu may chu' })],
    }).store;
    store = applyMisaCatalogSync(store, {
      expectedSlot: 'units',
      detectedSlot: 'units',
      mode: 'merge',
      entries: [blankEntry('THANG', { name: 'Tháng' })],
    }).store;
    store = applyMisaCatalogSync(store, {
      expectedSlot: 'accounts',
      detectedSlot: 'accounts',
      mode: 'merge',
      entries: [blankEntry('6422', { name: 'Chi phi QLDN', parentCode: '642' })],
    }).store;
    store = applyMisaCatalogSync(store, {
      expectedSlot: 'general_ledger',
      detectedSlot: 'general_ledger',
      mode: 'merge',
      entries: [blankEntry('PKT01', { entryDate: '2026-11-15', debitAccount: '6422', creditAccount: '331', amount: '1000000' })],
    }).store;

    const replaced = applyMisaCatalogSync(store, {
      expectedSlot: 'partners',
      detectedSlot: 'partners',
      mode: 'replace',
      entries: [blankEntry('NCC02', { name: 'Cong ty B', taxCode: '0322222222' })],
    });
    expect(replaced.replacedCount).toBe(1);
    expect(replaced.store.partners.map((p) => p.code)).toEqual(['NCC02']);
    // Sibling slots untouched
    expect(replaced.store.items).toHaveLength(1);
    expect(replaced.store.units).toHaveLength(1);
    expect(replaced.store.accounts).toHaveLength(1);
    expect(replaced.store.general_ledger).toHaveLength(1);
  });

  it('rejects mismatched slot uploads cleanly', () => {
    expect(() =>
      applyMisaCatalogSync(EMPTY_MISA_CATALOG_STORE, {
        expectedSlot: 'items',
        detectedSlot: 'partners',
        mode: 'merge',
        entries: [blankEntry('NCC01')],
      }),
    ).toThrow(MisaCatalogSlotMismatchError);
  });

  it('auto-maps stored codes onto MISA exports and excludes ambiguous duplicate names', () => {
    const store = {
      ...EMPTY_MISA_CATALOG_STORE,
      partners: [
        blankEntry('NCC01', { name: 'Công ty Á Châu', taxCode: '0312345678' }),
        blankEntry('NCC_DUP1', { name: 'Trùng Tên', taxCode: '0311111111' }),
        blankEntry('NCC_DUP2', { name: 'Trùng Tên', taxCode: '0322222222' }),
      ],
      items: [blankEntry('DV_CLOUD', { name: 'Dịch vụ máy chủ' })],
      units: [blankEntry('THANG', { name: 'Tháng' })],
    };
    const index = buildMisaCatalogCodeIndex(store);
    expect(resolveCatalogPartnerCode(index, { taxCode: '0312345678', name: 'Any' })).toBe('NCC01');
    expect(resolveCatalogPartnerCode(index, { taxCode: null, name: 'cong ty a chau' })).toBe('NCC01');
    // Conflicting tax code must NOT fall back to name match.
    expect(resolveCatalogPartnerCode(index, { taxCode: '0399999999', name: 'Công ty Á Châu' })).toBeNull();
    expect(resolveCatalogPartnerCode(index, { taxCode: null, name: 'Trùng Tên' })).toBeNull();
    expect(resolveCatalogItemCode(index, 'Dich vu may chu')).toBe('DV_CLOUD');
    expect(resolveCatalogUnitCode(index, 'Thang')).toBe('THANG');

    // Re-importing a reordered/partial GL file in merge mode must not duplicate entries.
    const glRow1 = { ...blankEntry('PKT01', { entryDate: '2026-11-15', voucherNo: 'PKT01', debitAccount: '6422', creditAccount: '331', amount: '1000000' }), entryKey: undefined };
    const glRow2 = { ...blankEntry('PKT02', { entryDate: '2026-11-16', voucherNo: 'PKT02', debitAccount: '6422', creditAccount: '1121', amount: '500000' }), entryKey: undefined };
    const s1 = applyMisaCatalogSync(EMPTY_MISA_CATALOG_STORE, {
      expectedSlot: 'general_ledger',
      detectedSlot: 'general_ledger',
      mode: 'merge',
      entries: [glRow1, glRow2],
    });
    const s2 = applyMisaCatalogSync(s1.store, {
      expectedSlot: 'general_ledger',
      detectedSlot: 'general_ledger',
      mode: 'merge',
      entries: [glRow2],
    });
    expect(s2.addedCount).toBe(0);
    expect(s2.unchangedCount).toBe(1);
    expect(s2.totalCount).toBe(2);

    const voucher: PurchaseVoucher = {
      sourceId: '00000000-0000-7000-8000-000000000001',
      entryId: '00000000-0000-7000-8000-0000000000aa',
      entryDate: '2026-11-15',
      description: 'Thuê máy chủ',
      invoice: { series: '1C26TAA', number: '00000011', date: '2026-11-15' },
      vendor: { name: 'Công ty Á Châu', taxCode: '0312345678', address: 'TP.HCM' },
      vatAmount: '100000',
      lines: [
        {
          lineNo: 1,
          description: 'Dịch vụ máy chủ',
          unit: 'Tháng',
          quantity: '1',
          unitPrice: '1000000',
          amount: '1000000',
          vatRate: '10%',
          debitAccount: '6422',
        },
      ],
    };
    const mappedTemplate = applyMisaCatalogToTemplate(MISA_SME_PURCHASE_SERVICE, index, {
      party: (r) => r.voucher.vendor,
      itemDescription: (r) => r.line.description,
      unit: (r) => r.line.unit,
    });
    const row = purchaseRows(voucher)[0]!;
    const byHeader = new Map(mappedTemplate.columns.map((c) => [c.header, c.cell(row)]));
    expect(byHeader.get('Mã nhà cung cấp')).toEqual({ kind: 'text', value: 'NCC01' });
    expect(byHeader.get('Mã dịch vụ (*)')).toEqual({ kind: 'text', value: 'DV_CLOUD' });
    expect(byHeader.get('ĐVT')).toEqual({ kind: 'text', value: 'THANG' });
  });
});
