// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for 5-catalog MISA master sync, per-slot isolation, and export auto-mapping (#13401).
import { describe, expect, it } from 'vitest';
import {
  EMPTY_MISA_CATALOG_STORE,
  MisaCatalogSlotMismatchError,
  applyMisaCatalogSync,
  type MisaCatalogEntry,
  buildMisaCatalogCodeIndex,
  resolveCatalogItemCode,
  resolveCatalogPartnerCode,
  resolveCatalogUnitCode,
} from '../src/domain/misa-catalog.ts';
import {
  MISA_SME_PURCHASE_GOODS,
  MISA_SME_PURCHASE_SERVICE,
  applyMisaCatalogToTemplate,
  goodsPurchaseRows,
  purchaseRows,
  type PurchaseVoucher,
} from '../src/misa.ts';
import { parseStoredEntries } from '../src/misa-master-catalog.ts';

function blankEntry(code: string, overrides: Partial<MisaCatalogEntry> = {}): MisaCatalogEntry {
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
      entries: [blankEntry('NCC01', { name: 'Cong ty A', taxCode: '0311111112' })],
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
      entries: [blankEntry('NCC02', { name: 'Cong ty B', taxCode: '0322222223' })],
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
        blankEntry('NCC_DUP1', { name: 'Trùng Tên', taxCode: '0311111112' }),
        blankEntry('NCC_DUP2', { name: 'Trùng Tên', taxCode: '0322222223' }),
      ],
      items: [blankEntry('DV_CLOUD', { name: 'Dịch vụ máy chủ' })],
      units: [blankEntry('THANG', { name: 'Tháng' })],
    };
    const index = buildMisaCatalogCodeIndex(store);
    expect(resolveCatalogPartnerCode(index, { taxCode: '0312345678', name: 'Any' })).toBe('NCC01');
    expect(resolveCatalogPartnerCode(index, { taxCode: null, name: 'cong ty a chau' })).toBe('NCC01');
    // Conflicting tax code must NOT fall back to name match.
    expect(resolveCatalogPartnerCode(index, { taxCode: '0399999990', name: 'Công ty Á Châu' })).toBeNull();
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

  it('overrides fallback NVL/CCDC/HH codes with matching catalog items while keeping configured codes', () => {
    const index = buildMisaCatalogCodeIndex({
      ...EMPTY_MISA_CATALOG_STORE,
      items: [
        blankEntry('HH', { name: 'Hàng hóa chung' }),
        blankEntry('AO-COTTON-01', { name: 'Áo thun cotton' }),
        blankEntry('THEP-H-01', { name: 'Thép hình H' }),
      ],
    });
    const voucher: PurchaseVoucher = {
      sourceId: '00000000-0000-7000-8000-000000000010',
      entryId: '00000000-0000-7000-8000-0000000000bb',
      entryDate: '2026-11-20',
      description: 'Mua hàng nhập kho',
      invoice: { series: '1C26TAA', number: '00000022', date: '2026-11-20' },
      vendor: { name: 'NCC A', taxCode: '0312345678', address: 'TP.HCM' },
      vatAmount: '0',
      lines: [
        {
          lineNo: 1,
          description: 'Áo thun cotton',
          unit: 'Cái',
          quantity: '10',
          unitPrice: '100000',
          amount: '1000000',
          vatRate: '0%',
          debitAccount: '1561',
        },
        {
          lineNo: 2,
          description: 'Thép hình H',
          unit: 'Cây',
          quantity: '5',
          unitPrice: '200000',
          amount: '1000000',
          vatRate: '0%',
          debitAccount: '1521',
        },
      ],
    };
    const parents = new Map<string, string | null>([
      ['156', null],
      ['1561', '156'],
      ['152', null],
      ['1521', '152'],
    ]);
    // 156 has explicit user-configured code; 152 falls back to default NVL (from: null).
    const rows = goodsPurchaseRows(
      voucher,
      [{ accountCode: '156', itemCode: 'USER-HH', warehouseCode: 'KHO-USER' }],
      parents,
    );
    const mappedTemplate = applyMisaCatalogToTemplate(MISA_SME_PURCHASE_GOODS, index, {
      party: (r) => r.voucher.vendor,
      itemDescription: (r) => r.line.description,
      itemCodeHint: (r) => r.goods.itemCode,
      unit: (r) => r.line.unit,
    });
    const itemCol = mappedTemplate.columns.find((c) => c.header === 'Mã hàng (*)')!;
    // Configured code is preserved even though catalog matches description.
    expect(itemCol.cell(rows[0]!)).toEqual({ kind: 'text', value: 'USER-HH' });
    // Fallback default NVL is overridden by the catalog item matching description.
    expect(itemCol.cell(rows[1]!)).toEqual({ kind: 'text', value: 'THEP-H-01' });

    // Even when catalog contains a generic 'HH' item, unconfigured fallback 'HH' still resolves by description.
    const defaultOnlyRows = goodsPurchaseRows(voucher, [], parents);
    expect(itemCol.cell(defaultOnlyRows[0]!)).toEqual({ kind: 'text', value: 'AO-COTTON-01' });
  });

  it('uses content-only stable GL keys when voucherNo is absent or descriptions differ', () => {
    const noVoucherRowAt4 = {
      ...blankEntry('NKC-4', {
        entryDate: '2026-11-15',
        voucherNo: null,
        name: 'Thu tiền khách hàng',
        debitAccount: '1121',
        creditAccount: '131',
        amount: '5000000',
      }),
      entryKey: undefined,
    };
    const noVoucherRowAt12 = {
      ...noVoucherRowAt4,
      code: 'NKC-12',
    };
    const s1 = applyMisaCatalogSync(EMPTY_MISA_CATALOG_STORE, {
      expectedSlot: 'general_ledger',
      detectedSlot: 'general_ledger',
      mode: 'merge',
      entries: [noVoucherRowAt4],
    });
    const s2 = applyMisaCatalogSync(s1.store, {
      expectedSlot: 'general_ledger',
      detectedSlot: 'general_ledger',
      mode: 'merge',
      entries: [noVoucherRowAt12],
    });
    expect(s2.addedCount).toBe(0);
    expect(s2.totalCount).toBe(1);

    // Same tuple, distinct descriptions: partial re-import of B must not overwrite A.
    const rowA = {
      ...blankEntry('PKT01', {
        entryDate: '2026-11-15',
        voucherNo: 'PKT01',
        name: 'Diễn giải A',
        debitAccount: '6422',
        creditAccount: '331',
        amount: '1000000',
      }),
      entryKey: undefined,
    };
    const rowB = {
      ...rowA,
      name: 'Diễn giải B',
    };
    const d1 = applyMisaCatalogSync(EMPTY_MISA_CATALOG_STORE, {
      expectedSlot: 'general_ledger',
      detectedSlot: 'general_ledger',
      mode: 'merge',
      entries: [rowA, rowB],
    });
    const d2 = applyMisaCatalogSync(d1.store, {
      expectedSlot: 'general_ledger',
      detectedSlot: 'general_ledger',
      mode: 'merge',
      entries: [rowB],
    });
    expect(d2.addedCount).toBe(0);
    expect(d2.unchangedCount).toBe(1);
    expect(d2.totalCount).toBe(2);
    expect(d2.store.general_ledger.map((r) => r.name).sort()).toEqual(['Diễn giải A', 'Diễn giải B']);
  });

  it('degrades malformed JSON strings to an empty array in parseStoredEntries', () => {
    expect(parseStoredEntries('{not valid json')).toEqual([]);
    expect(parseStoredEntries('{"not":"an array"}')).toEqual([]);
    expect(parseStoredEntries(null)).toEqual([]);
  });
});
