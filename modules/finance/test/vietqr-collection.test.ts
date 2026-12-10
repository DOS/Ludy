// SPDX-License-Identifier: AGPL-3.0-only
// Dynamic VietQR collection payload, deterministic LDY invoice tag, 25-char wire tag normalization,
// and named-receipts / bank-match parity with legacy LN reminder memos (#7910).
import { describe, expect, it } from 'vitest';
import { VIETQR_MEMO_PATTERN, buildVietQrPayload, crc16Ccitt } from '@ludy/l10n-vn';
import {
  INVOICE_TRANSFER_TAG_PREFIX,
  VIETQR_WIRE_TAG_MAX,
  buildInvoiceTransferTag,
  buildInvoiceVietQr,
  buildInvoiceWireTag,
  extractLdyInvoiceTags,
  extractReceiptTransferTags,
  hasLdyInvoiceTag,
  isValidVietQrCrc,
  matchDescriptionToOpenInvoice,
  matchLine,
  matchesInvoiceTransferTag,
  normalizeWireTag,
  reminderMemo,
  type MatchInvoice,
  type MatchParty,
} from '../src/index.ts';

const TEST_BIN = '970001';
const P1 = '00000000-0000-7000-8000-000000000001';
const P2 = '00000000-0000-7000-8000-000000000002';

const parties: MatchParty[] = [
  { id: P1, name: 'Công ty TNHH Thương mại Hòa Bình', taxCode: '0101234564' },
  { id: P2, name: 'CÔNG TY CỔ PHẦN AN PHÚ', taxCode: '0309876546' },
];

describe('LDY transfer tag and 25-char wire tag normalization', () => {
  it('builds deterministic human-readable LDY <series>-<number> transfer tags', () => {
    expect(INVOICE_TRANSFER_TAG_PREFIX).toBe('LDY');
    expect(buildInvoiceTransferTag('C26TAA', '0000123')).toBe('LDY C26TAA-0000123');
    expect(buildInvoiceTransferTag(' c26-taa ', ' 0000123 ')).toBe('LDY C26TAA-0000123');
    // Opening-balance invoices have no e-invoice series.
    expect(buildInvoiceTransferTag('', '0000123')).toBe('LDY 0000123');
    expect(buildInvoiceTransferTag('C26TAA', '   ')).toBeNull();
  });

  it('builds bank-safe wire tags within 25 chars that pass VIETQR_MEMO_PATTERN', () => {
    const standard = buildInvoiceWireTag('1C26TAA', '00000123');
    expect(standard).toBe('LDY1C26TAA00000123');
    expect(standard).toMatch(VIETQR_MEMO_PATTERN);

    // Stripping leading zeros fits within 25 chars before trimming series.
    const leadingZeroCompacted = buildInvoiceWireTag('LONGSeries2026AA', '0000000045');
    expect(leadingZeroCompacted).toBe('LDYLONGSERIES2026AA45');
    expect(leadingZeroCompacted?.length).toBeLessThanOrEqual(VIETQR_WIRE_TAG_MAX);
    expect(leadingZeroCompacted).toMatch(VIETQR_MEMO_PATTERN);

    // When series + compact number still exceeds 22 chars, trims series tail while keeping full number.
    const seriesTrimmed = buildInvoiceWireTag('VERYLONGSERIES2026ABCDEF', '123456');
    expect(seriesTrimmed).toBe('LDYVERYLONGSERIES20123456');
    expect(seriesTrimmed).toHaveLength(VIETQR_WIRE_TAG_MAX);
    expect(seriesTrimmed).toMatch(VIETQR_MEMO_PATTERN);

    // When number alone exceeds 22 chars, keeps the trailing 22 chars of the number.
    const numberTrimmed = buildInvoiceWireTag('C26TAA', '12345678901234567890123456');
    expect(numberTrimmed).toBe('LDY5678901234567890123456');
    expect(numberTrimmed).toHaveLength(VIETQR_WIRE_TAG_MAX);
    expect(numberTrimmed).toMatch(VIETQR_MEMO_PATTERN);

    expect(normalizeWireTag('LDY C26TAA-0000123')).toBe('LDYC26TAA0000123');
    expect(normalizeWireTag('   ---   ')).toBeNull();
  });
});

describe('buildInvoiceVietQr', () => {
  it('builds a dynamic NAPAS 247 VietQR payload with exact whole-VND amountDue and valid CRC-16/CCITT-FALSE', () => {
    const built = buildInvoiceVietQr({
      bin: TEST_BIN,
      accountNumber: '0123 4567 89',
      amountDue: '3500000.00',
      series: 'C26TAA',
      number: '0000123',
    });

    expect(built.transferTag).toBe('LDY C26TAA-0000123');
    expect(built.wireTag).toBe('LDYC26TAA0000123');
    expect(built.amountVnd).toBe('3500000');
    expect(built.qrPayload).not.toBeNull();

    const payload = built.qrPayload as string;
    expect(payload).toBe(
      buildVietQrPayload({
        bin: TEST_BIN,
        accountNumber: '0123456789',
        amount: '3500000',
        memo: 'LDYC26TAA0000123',
      }),
    );
    expect(payload.startsWith('000201010212')).toBe(true);
    expect(payload).toContain('A000000727');
    expect(payload).toContain('QRIBFTTA');
    expect(payload).toContain('5303704');
    expect(payload).toContain('54073500000');
    expect(payload).toContain('LDYC26TAA0000123');
    expect(isValidVietQrCrc(payload)).toBe(true);
    expect(payload.slice(-4)).toBe(crc16Ccitt(payload.slice(0, -4)));
  });

  it('uses verified VN_BANK_BINS via bankCode and refuses unverified banks, non-VND, or invalid amounts', () => {
    const vcb = buildInvoiceVietQr({
      bankCode: 'vcb',
      accountNumber: '7766554433',
      amountDue: '1900000',
      series: 'C26TAA',
      number: '35',
    });
    expect(vcb.qrPayload).not.toBeNull();
    expect(vcb.qrPayload).toContain('0006970436');
    expect(isValidVietQrCrc(vcb.qrPayload as string)).toBe(true);

    // Unverified bank code yields null payload while preserving transfer tags and amount.
    const unverified = buildInvoiceVietQr({
      bankCode: 'DAB',
      accountNumber: '7766554433',
      amountDue: '1900000',
      series: 'C26TAA',
      number: '35',
    });
    expect(unverified.qrPayload).toBeNull();
    expect(unverified.transferTag).toBe('LDY C26TAA-35');
    expect(unverified.wireTag).toBe('LDYC26TAA35');

    // Foreign currency, fractional dong, zero, or negative amounts produce no QR payload.
    for (const bad of [
      { currency: 'USD', amountDue: '100' },
      { currency: 'VND', amountDue: '1500.5' },
      { currency: 'VND', amountDue: '0' },
      { currency: 'VND', amountDue: '-50000' },
      { currency: 'VND', amountDue: 'not-a-number' },
    ]) {
      const res = buildInvoiceVietQr({
        bin: TEST_BIN,
        accountNumber: '0123456789',
        series: 'C26TAA',
        number: '35',
        ...bad,
      });
      expect(res.qrPayload).toBeNull();
    }

    // Tampered checksum is rejected.
    const good = vcb.qrPayload as string;
    const tampered = `${good.slice(0, -1)}${good.endsWith('0') ? '1' : '0'}`;
    expect(isValidVietQrCrc(tampered)).toBe(false);
  });
});

describe('LDY and legacy LN tag matching in named-receipts and bank-match', () => {
  it('matches LDY tags across spaced, dashed, lowercase, wire-tag, and truncated formats without prefix collisions', () => {
    const invoice = { series: 'C26TAA', number: '0000123' };
    expect(hasLdyInvoiceTag('CT DEN: LDY C26TAA-0000123 FT123')).toBe(true);
    expect(matchesInvoiceTransferTag('CT DEN: LDY C26TAA-0000123 FT123', invoice)).toBe(true);
    expect(matchesInvoiceTransferTag('mbvcb.9988.ldyc26taa0000123.ct', invoice)).toBe(true);
    expect(matchesInvoiceTransferTag('CK ldy c26taa 123', invoice)).toBe(true);

    // Must not match a different invoice number that only shares a prefix.
    expect(matchesInvoiceTransferTag('CT DEN: LDY C26TAA-00001234 FT123', invoice)).toBe(false);
    expect(matchesInvoiceTransferTag('CT DEN: LDYC26TAA00001230 FT123', invoice)).toBe(false);
    expect(matchesInvoiceTransferTag('CT DEN: LDY C26TBB-0000123 FT123', invoice)).toBe(false);

    // Opening invoice (empty series) matches cleanly without colliding with a series-bearing invoice.
    expect(matchesInvoiceTransferTag('CK LDY 0000123', { series: '', number: '0000123' })).toBe(true);
    expect(matchesInvoiceTransferTag('CK LDY123 FT99', { series: '', number: '0000123' })).toBe(true);
    expect(matchesInvoiceTransferTag('CK LDY 1234', { series: '', number: '0000123' })).toBe(false);

    // Truncated 25-char wire tag matches its source invoice.
    const longInvoice = { series: 'VERYLONGSERIES2026ABCDEF', number: '123456' };
    const longWire = buildInvoiceWireTag(longInvoice.series, longInvoice.number) as string;
    expect(matchesInvoiceTransferTag(`CT DEN:${longWire} FT77`, longInvoice)).toBe(true);
  });

  it('extracts both LDY invoice tags and legacy LN reminder memos in named-receipts parser', () => {
    const legacyLn = reminderMemo({
      orgId: '00000000-0000-7000-8000-000000000010',
      legalEntityId: '00000000-0000-7000-8000-000000000020',
      partyId: P1,
      level: 1,
      day: '2026-12-10',
    });
    const combined = `CT DEN ${legacyLn} LDY C26TAA-0000123 FT999`;
    const tags = extractReceiptTransferTags(combined);
    expect(tags.reminderMemos).toEqual([legacyLn]);
    expect(tags.ldyTags).toEqual(['LDYC26TAA0000123']);
    expect(extractLdyInvoiceTags('CK LDYC26TAA0000123 va LDY C26TAA-0000123')).toEqual(['LDYC26TAA0000123']);

    const openInvoices = [
      { id: '1', series: 'C26TAA', number: '0000123' },
      { id: '2', series: 'C26TBB', number: '0000123' },
    ];
    expect(matchDescriptionToOpenInvoice(combined, openInvoices)).toEqual(openInvoices[0]);
    expect(matchDescriptionToOpenInvoice('CK KHONG CO MA', openInvoices)).toBeNull();
  });

  it('disambiguates duplicate invoice numbers across series and supports partial amountDue payments in matchLine', () => {
    const invoices: MatchInvoice[] = [
      { partyId: P1, series: 'C26TAA', number: '0000123', total: '10000000' },
      { partyId: P2, series: 'C26TBB', number: '0000123', total: '10000000' },
    ];

    // Without LDY tag, invoice number 123 ties between P1 and P2.
    expect(matchLine({ description: 'CK TT HD 123', amount: '10000000' }, parties, invoices, []).suggested).toBeNull();

    // With LDY tag, C26TAA-0000123 uniquely selects P1.
    expect(matchLine({ description: 'CT DEN:LDYC26TAA0000123 FT1', amount: '10000000' }, parties, invoices, []).suggested).toEqual({
      partyId: P1,
      reason: 'invoice',
      invoice: { series: 'C26TAA', number: '0000123' },
    });

    // Partial remaining amountDue paid via dynamic VietQR also matches P1's exact invoice.
    expect(matchLine({ description: 'CT DEN:LDY C26TAA-0000123 FT2', amount: '6000000' }, parties, invoices, []).suggested).toEqual({
      partyId: P1,
      reason: 'invoice',
      invoice: { series: 'C26TAA', number: '0000123' },
    });

    // Overpayment above invoice total is not matched as that invoice.
    expect(matchLine({ description: 'CT DEN:LDY C26TAA-0000123 FT3', amount: '12000000' }, parties, invoices, []).suggested).toBeNull();

    // Legacy LN reminder memo retains highest priority when present.
    expect(matchLine({ description: 'LNABCD2345 LDY C26TAA-0000123', amount: '10000000' }, parties, invoices, [], [], [], undefined, [P2]).suggested).toEqual({
      partyId: P2,
      reason: 'reminder',
    });

    // Ambiguous duplicate series+number across two parties: skip LDY invoice match completely.
    const duplicateSeriesInvoices: MatchInvoice[] = [
      { partyId: P1, series: 'C26TAA', number: '0000123', total: '10000000' },
      { partyId: P2, series: 'C26TAA', number: '0000123', total: '8000000' },
    ];
    const ambiguousLdy = matchLine({ description: 'CT DEN:LDY C26TAA-0000123 FT4', amount: '8000000' }, parties, duplicateSeriesInvoices, []);
    expect(ambiguousLdy.suggested).toBeNull();
    expect(ambiguousLdy.candidates.filter((c) => c.reason === 'invoice')).toEqual([]);

    // Conflicting known counterpartyAccount party (P2) vs LDY invoice party (P1): do not emit LDY invoice match for P1.
    const conflictingAccount = matchLine(
      { description: 'CT DEN:LDY C26TAA-0000123 FT5', amount: '10000000' },
      parties,
      invoices,
      [],
      [],
      [P2],
    );
    expect(conflictingAccount.candidates.filter((c) => c.reason === 'invoice')).toEqual([]);
    expect(conflictingAccount.suggested).toEqual({ partyId: P2, reason: 'account' });

    // Matching known counterpartyAccount party (P1) with LDY invoice party (P1): emits LDY invoice match cleanly.
    const alignedAccount = matchLine(
      { description: 'CT DEN:LDY C26TAA-0000123 FT6', amount: '10000000' },
      parties,
      invoices,
      [],
      [],
      [P1],
    );
    expect(alignedAccount.suggested).toEqual({
      partyId: P1,
      reason: 'invoice',
      invoice: { series: 'C26TAA', number: '0000123' },
    });
  });
});
