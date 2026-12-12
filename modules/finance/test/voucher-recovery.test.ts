// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Reversed & Voided Voucher Recovery pure domain helpers (Wave 70c, Issue #8127).
import { describe, expect, it } from 'vitest';
import {
  buildRecoveryMemo,
  buildVoucherRecoveryResult,
  countVoucherRecoveryByKind,
  formatDocumentReference,
  normalizeVoucherRecoveryItem,
  sortVoucherRecoveryItems,
  type RawVoucherRecoveryRow,
} from '../src/domain/voucher-recovery.ts';

const ENTITY_ID = '00000000-0000-4000-8000-000000000001';

function makeRaw(overrides: Partial<RawVoucherRecoveryRow> = {}): RawVoucherRecoveryRow {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    kind: 'cash_voucher',
    reference: 'PC00001',
    voucherDate: '2026-12-01',
    reversedDate: '2026-12-05',
    reversedAt: '2026-12-05T10:00:00.000Z',
    reversalEntryId: '00000000-0000-4000-8000-000000000201',
    originalEntryId: '00000000-0000-4000-8000-000000000301',
    amount: '1500000',
    currency: 'VND',
    partyId: '00000000-0000-4000-8000-000000000401',
    partyName: 'Công ty TNHH Minh An',
    originalMemo: 'Chi tiền văn phòng phẩm tháng 12',
    reason: 'Ghi nhầm tài khoản đối ứng',
    direction: null,
    voucherType: 'cash_payment',
    cashAccount: '1111',
    ...overrides,
  };
}

describe('voucher recovery domain helpers', () => {
  it('formats document reference with and without series', () => {
    expect(formatDocumentReference('1C26TAA', '0000123')).toBe('1C26TAA-0000123');
    expect(formatDocumentReference('  ', '0000123')).toBe('0000123');
    expect(formatDocumentReference(null, '0000123')).toBe('0000123');
    expect(formatDocumentReference('1C26TAA', ' ')).toBe('1C26TAA');
  });

  it('builds recovery memo cleanly and idempotently', () => {
    expect(buildRecoveryMemo('PC00001', 'Chi tiền điện tháng 12')).toBe(
      'Khôi phục từ PC00001: Chi tiền điện tháng 12',
    );
    expect(buildRecoveryMemo('PC00001', null)).toBe('Khôi phục từ PC00001');
    expect(buildRecoveryMemo('PC00001', '   ')).toBe('Khôi phục từ PC00001');
    expect(buildRecoveryMemo('', 'Chi tiền điện')).toBe('Khôi phục chứng từ: Chi tiền điện');
    expect(buildRecoveryMemo('', null)).toBe('Khôi phục chứng từ');
    // Idempotent when original memo already carries the recovery prefix.
    expect(buildRecoveryMemo('PC00001', 'Khôi phục từ PC00001: Chi tiền điện')).toBe(
      'Khôi phục từ PC00001: Chi tiền điện',
    );
  });

  it('normalizes whitespace, currency fallback, and kind-specific nullable fields', () => {
    const doc = normalizeVoucherRecoveryItem(
      makeRaw({
        kind: 'document',
        reference: ' 1C26TAA-0000012 ',
        currency: ' ',
        originalMemo: '  Mua hàng nhập kho  ',
        reason: '  Sai thuế suất  ',
        direction: 'purchase',
        voucherType: 'cash_payment',
        cashAccount: '1111',
      }),
    );

    expect(doc.reference).toBe('1C26TAA-0000012');
    expect(doc.currency).toBe('VND');
    expect(doc.direction).toBe('purchase');
    expect(doc.voucherType).toBeNull();
    expect(doc.cashAccount).toBeNull();
    expect(doc.recoveryMemo).toBe('Khôi phục từ 1C26TAA-0000012: Mua hàng nhập kho');
  });

  it('sorts deterministically newest reversedDate and reversedAt first without mutating input', () => {
    const older = normalizeVoucherRecoveryItem(
      makeRaw({
        id: '00000000-0000-4000-8000-000000000101',
        reversedDate: '2026-12-02',
        reversedAt: '2026-12-02T09:00:00.000Z',
      }),
    );
    const newerA = normalizeVoucherRecoveryItem(
      makeRaw({
        id: '00000000-0000-4000-8000-000000000102',
        reversedDate: '2026-12-08',
        reversedAt: '2026-12-08T08:00:00.000Z',
      }),
    );
    const newerB = normalizeVoucherRecoveryItem(
      makeRaw({
        id: '00000000-0000-4000-8000-000000000103',
        reversedDate: '2026-12-08',
        reversedAt: '2026-12-08T15:30:00.000Z',
      }),
    );

    const input = [older, newerA, newerB];
    const sorted = sortVoucherRecoveryItems(input);
    expect(sorted.map((x) => x.id)).toEqual([newerB.id, newerA.id, older.id]);
    expect(input.map((x) => x.id)).toEqual([older.id, newerA.id, newerB.id]);
  });

  it('counts by kind in one pass and applies kind filter + limit in buildVoucherRecoveryResult', () => {
    const rows: RawVoucherRecoveryRow[] = [
      makeRaw({
        id: '00000000-0000-4000-8000-000000000101',
        kind: 'document',
        reference: '1C26TAA-0000001',
        direction: 'purchase',
        voucherType: null,
        cashAccount: null,
        reversedDate: '2026-12-09',
      }),
      makeRaw({
        id: '00000000-0000-4000-8000-000000000102',
        kind: 'cash_voucher',
        reference: 'PC00002',
        reversedDate: '2026-12-10',
      }),
      makeRaw({
        id: '00000000-0000-4000-8000-000000000103',
        kind: 'journal_voucher',
        reference: 'NVK00003',
        voucherType: null,
        cashAccount: null,
        reversedDate: '2026-12-08',
      }),
    ];

    expect(countVoucherRecoveryByKind(rows)).toEqual({
      total: 3,
      document: 1,
      cashVoucher: 1,
      journalVoucher: 1,
    });

    const allResult = buildVoucherRecoveryResult(rows, {
      legalEntityId: ENTITY_ID,
      days: 90,
      kind: 'all',
      limit: 2,
    });
    expect(allResult.counts).toEqual({ total: 3, document: 1, cashVoucher: 1, journalVoucher: 1 });
    expect(allResult.items.map((x) => x.reference)).toEqual(['PC00002', '1C26TAA-0000001']);

    const docOnly = buildVoucherRecoveryResult(rows, {
      legalEntityId: ENTITY_ID,
      days: 90,
      kind: 'document',
      limit: 100,
    });
    expect(docOnly.counts).toEqual({ total: 1, document: 1, cashVoucher: 0, journalVoucher: 0 });
    expect(docOnly.items).toHaveLength(1);
    expect(docOnly.items[0]?.kind).toBe('document');
  });
});
