// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the deterministic Tier 1 & Tier 1.5 intake classifier (Wave 66a, issue #7989).
import { describe, expect, it } from 'vitest';
import {
  PERIOD_MISMATCH_AMBIGUOUS_WARNING,
  PERIOD_MISMATCH_LOCKED_WARNING,
  PERIOD_MISMATCH_PROTECTED_WARNING,
  PERIOD_MISMATCH_WARNING,
  applyPeriodMoveToPreview,
  canManageIntakeRules,
  classifyIntakeTier1,
  classifyIntakeTier1_5,
  clearPeriodMismatchWarnings,
  detectIntakePeriodMismatch,
  extractPeriodFromDate,
  extractValidPeriodsFromText,
  getIntakeItemMoveBlockReason,
  hasPeriodMismatchWarning,
  isAllowedIntakeFileSource,
  isCleanHighConfidenceItem,
  isPeriodLockedByThrough,
  isValidIntakeAiReason,
  isValidIntakeSha256,
  isValidIntakeTargetDirection,
  normalizeIntakeMatchText,
  normalizePeriodYm,
  routedCommandForTargetKind,
  type IntakeRuleRow,
} from '../src/domain/intake-classifier.ts';

describe('Wave 66a Tier 1 deterministic intake classifier', () => {
  it('classifies ND123 XML as sale_invoice when seller tax code matches org ownTaxCodes', () => {
    const res = classifyIntakeTier1({
      filename: '1C26TAA_0000123.xml',
      contentType: 'application/xml',
      extractedPreview: {
        kind: 'einvoice_xml',
        sellerTaxCode: '0101234564',
        buyerTaxCode: '0101234561',
        signatureVerified: true,
      },
      ownTaxCodes: ['0101234564'],
    });
    expect(res).not.toBeNull();
    expect(res?.targetKind).toBe('sale_invoice');
    expect(res?.direction).toBe('sale');
    expect(res?.confidenceTier).toBe('high');
    expect(res?.classifierTier).toBe('tier1_deterministic');
    expect(res?.warnings).toEqual([]);
  });

  it('classifies ND123 XML as purchase_invoice with warning when XML signature is invalid', () => {
    const res = classifyIntakeTier1({
      filename: 'supplier-inv.xml',
      contentType: 'text/xml',
      extractedPreview: {
        kind: 'einvoice_xml',
        sellerTaxCode: '0101234562',
        signatureVerified: false,
      },
      ownTaxCodes: ['0101234564'],
    });
    expect(res?.targetKind).toBe('purchase_invoice');
    expect(res?.confidenceTier).toBe('high');
    expect(res?.warnings).toContain('invalid_xml_signature');
    expect(
      isCleanHighConfidenceItem({
        status: 'classified',
        targetKind: res!.targetKind,
        confidenceTier: res!.confidenceTier,
        warnings: res!.warnings,
      }),
    ).toBe(false);
  });

  it('classifies GDT portal Excel and bank statement CSV deterministically', () => {
    const portal = classifyIntakeTier1({
      filename: 'danh-sach-hoa-don-ban-ra-T11.xlsx',
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      extractedHeaders: ['Ký hiệu mẫu số', 'Mã cơ quan thuế'],
    });
    expect(portal?.targetKind).toBe('portal_list');
    expect(portal?.direction).toBe('sale');
    expect(portal?.confidenceTier).toBe('high');

    const bank = classifyIntakeTier1({
      filename: 'vcb-sao-ke.csv',
      contentType: 'text/csv',
      extractedHeaders: ['Ngày giao dịch', 'Ghi nợ', 'Ghi có', 'Số dư'],
    });
    expect(bank?.targetKind).toBe('bank_statement');
    expect(bank?.confidenceTier).toBe('high');
  });

  it('classifies ambiguous GDT portal Excel without direction as medium confidence with null direction', () => {
    const ambiguousPortal = classifyIntakeTier1({
      filename: 'danh-sach-hoa-don-T11.xlsx',
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      extractedHeaders: ['Ký hiệu mẫu số', 'Mã cơ quan thuế'],
    });
    expect(ambiguousPortal?.targetKind).toBe('portal_list');
    expect(ambiguousPortal?.direction).toBeNull();
    expect(ambiguousPortal?.confidenceTier).toBe('medium');
  });

  it('returns null for ambiguous scanned PDFs so Tier 1.5 / Tier 2 can run', () => {
    const res = classifyIntakeTier1({
      filename: 'scan-0042.pdf',
      contentType: 'application/pdf',
      extractedSnippet: 'Biên nhận giao hàng nội bộ',
    });
    expect(res).toBeNull();
  });
});

describe('Wave 66a Tier 1.5 org-learned memory classifier', () => {
  const rules: IntakeRuleRow[] = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      matchKind: 'filename_keyword',
      matchText: 'grab',
      targetKind: 'cash_voucher',
      direction: null,
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      matchKind: 'tax_code',
      matchText: '0101234563',
      targetKind: 'purchase_invoice',
      direction: 'purchase',
    },
  ];

  it('prefers tax_code (high confidence) over filename_keyword (medium confidence)', () => {
    const res = classifyIntakeTier1_5(
      {
        filename: 'grab-receipt.pdf',
        contentType: 'application/pdf',
        extractedTaxCodes: ['0101234563'],
      },
      rules,
    );
    expect(res?.classifierTier).toBe('tier1_5_memory');
    expect(res?.targetKind).toBe('purchase_invoice');
    expect(res?.confidenceTier).toBe('high');
    expect(res?.matchedRuleId).toBe('22222222-2222-4222-8222-222222222222');
  });

  it('matches filename_keyword using normalized plain substring (never regex)', () => {
    const res = classifyIntakeTier1_5(
      {
        filename: 'Hóa-đơn-Grab-T12.pdf',
        contentType: 'application/pdf',
      },
      rules,
    );
    expect(res?.targetKind).toBe('cash_voucher');
    expect(res?.confidenceTier).toBe('medium');
    expect(normalizeIntakeMatchText('Hóa đơn (Test) .*')).toBe('hoa don test');
    expect(routedCommandForTargetKind('bank_statement')).toBe('finance.bank_statement.import');
  });
});

describe('Intake security domain helpers (#8276)', () => {
  it('allows only direct upload file source and refuses eSign, HR, email, social, media, and import sources', () => {
    expect(isAllowedIntakeFileSource('upload')).toBe(true);
    for (const blocked of [
      'sign_document',
      'sign_sealed',
      'sign_certificate',
      'sign_attachment',
      'sign_deposit_qr',
      'sign_template_docx',
      'email',
      'social',
      'agreement',
      'expense_receipt',
      'import',
      'meeting_audio',
      'meeting_video',
      '',
    ]) {
      expect(isAllowedIntakeFileSource(blocked)).toBe(false);
    }
  });

  it('validates 64-char hex sha256 strings', () => {
    expect(isValidIntakeSha256('a'.repeat(64))).toBe(true);
    expect(isValidIntakeSha256('ABCDEF0123456789'.repeat(4))).toBe(true);
    expect(isValidIntakeSha256('a'.repeat(63))).toBe(false);
    expect(isValidIntakeSha256('g'.repeat(64))).toBe(false);
  });

  it('enforces deterministic (targetKind, direction) parity', () => {
    expect(isValidIntakeTargetDirection('purchase_invoice', 'purchase')).toBe(true);
    expect(isValidIntakeTargetDirection('purchase_invoice', 'sale')).toBe(false);
    expect(isValidIntakeTargetDirection('purchase_invoice', null)).toBe(false);

    expect(isValidIntakeTargetDirection('sale_invoice', 'sale')).toBe(true);
    expect(isValidIntakeTargetDirection('sale_invoice', 'purchase')).toBe(false);
    expect(isValidIntakeTargetDirection('sale_invoice', null)).toBe(false);

    expect(isValidIntakeTargetDirection('portal_list', 'purchase')).toBe(true);
    expect(isValidIntakeTargetDirection('portal_list', 'sale')).toBe(true);
    expect(isValidIntakeTargetDirection('portal_list', null)).toBe(true);

    for (const neutralKind of ['bank_statement', 'cash_voucher', 'supporting_doc'] as const) {
      expect(isValidIntakeTargetDirection(neutralKind, null)).toBe(true);
      expect(isValidIntakeTargetDirection(neutralKind, 'purchase')).toBe(false);
      expect(isValidIntakeTargetDirection(neutralKind, 'sale')).toBe(false);
    }
  });

  it('validates AI reason length and rejects control or invisible format characters', () => {
    expect(isValidIntakeAiReason('Chứng từ có tiêu đề phiếu thu tiền mặt')).toBe(true);
    expect(isValidIntakeAiReason('   ')).toBe(false);
    expect(isValidIntakeAiReason('a'.repeat(301))).toBe(false);
    expect(isValidIntakeAiReason('Line one\nLine two')).toBe(false);
    expect(isValidIntakeAiReason('Trailing newline\n')).toBe(false);
    expect(isValidIntakeAiReason('Null\u0000byte')).toBe(false);
    expect(isValidIntakeAiReason('Zero\u200bwidth')).toBe(false);
  });

  it('restricts org-wide intake rule management to owner and admin roles only', () => {
    expect(canManageIntakeRules('owner')).toBe(true);
    expect(canManageIntakeRules('admin')).toBe(true);
    expect(canManageIntakeRules('member')).toBe(false);
    expect(canManageIntakeRules('viewer')).toBe(false);
    expect(canManageIntakeRules(null)).toBe(false);
    expect(canManageIntakeRules(undefined)).toBe(false);
  });
});

describe('Wave 39-2b period mismatch detection & move helpers (#13902)', () => {
  it('normalizes period strings and extracts periods from ISO and Vietnamese dates', () => {
    expect(normalizePeriodYm('2026-11')).toBe('2026-11');
    expect(normalizePeriodYm('2026-13')).toBeNull();
    expect(normalizePeriodYm('2026-00')).toBeNull();
    expect(extractPeriodFromDate('2026-10-15')).toBe('2026-10');
    expect(extractPeriodFromDate('2026-10-15T12:00:00Z')).toBe('2026-10');
    expect(extractPeriodFromDate('15/10/2026')).toBe('2026-10');
    expect(extractPeriodFromDate('31/02/2026')).toBeNull();
    expect(extractValidPeriodsFromText('sao-ke-2026-09_2026-10.xlsx')).toEqual(['2026-09', '2026-10']);
    expect(extractValidPeriodsFromText('inv-2026-02-31.xml')).toEqual([]);
    expect(extractValidPeriodsFromText('inv-2026-02-28.xml')).toEqual(['2026-02']);
    expect(extractValidPeriodsFromText('chung tu ngay 05/08/2026 va 12/09/2026')).toEqual(['2026-08', '2026-09']);
  });

  it('checks period locks against lockedThrough inclusively by month', () => {
    expect(isPeriodLockedByThrough('2026-09', '2026-10-31')).toBe(true);
    expect(isPeriodLockedByThrough('2026-10', '2026-10-31')).toBe(true);
    expect(isPeriodLockedByThrough('2026-11', '2026-10-31')).toBe(false);
    expect(isPeriodLockedByThrough('2026-10', null)).toBe(false);
  });

  it('flags single-period mismatch, locked mismatch, and ambiguous multi-period mismatch accurately', () => {
    const clean = detectIntakePeriodMismatch({
      accountingPeriod: '2026-11',
      extractedPreview: { kind: 'einvoice_xml', issueDate: '2026-11-12' },
    });
    expect(clean.mismatchedPeriods).toEqual([]);
    expect(clean.warnings).toEqual([]);

    // Filename naming the upload month must not make a clear single-date invoice ambiguous.
    const single = detectIntakePeriodMismatch({
      accountingPeriod: '2026-11',
      filename: 'hoa-don-upload-2026-11.xml',
      extractedPreview: { kind: 'einvoice_xml', issueDate: '2026-10-18' },
      lockedThrough: '2026-09-30',
    });
    expect(single.detectedPeriods).toEqual(['2026-10']);
    expect(single.mismatchedPeriods).toEqual(['2026-10']);
    expect(single.ambiguous).toBe(false);
    expect(single.warnings).toEqual([PERIOD_MISMATCH_WARNING]);

    const lockedTarget = detectIntakePeriodMismatch({
      accountingPeriod: '2026-11',
      extractedPreview: { kind: 'einvoice_xml', issueDate: '2026-10-18' },
      lockedThrough: '2026-10-31',
    });
    expect(lockedTarget.lockedPeriods).toEqual(['2026-10']);
    expect(lockedTarget.warnings).toEqual([PERIOD_MISMATCH_LOCKED_WARNING]);

    const ambiguous = detectIntakePeriodMismatch({
      accountingPeriod: '2026-11',
      extractedPreview: { kind: 'bank_statement', detectedPeriods: ['2026-09', '2026-10'] },
      lockedThrough: null,
    });
    expect(ambiguous.ambiguous).toBe(true);
    expect(ambiguous.warnings).toEqual([PERIOD_MISMATCH_AMBIGUOUS_WARNING]);

    const ambiguousLocked = detectIntakePeriodMismatch({
      accountingPeriod: '2026-11',
      extractedPreview: { kind: 'bank_statement', detectedPeriods: ['2026-09', '2026-10'] },
      lockedThrough: '2026-09-30',
    });
    expect(ambiguousLocked.warnings).toEqual([PERIOD_MISMATCH_LOCKED_WARNING, PERIOD_MISMATCH_AMBIGUOUS_WARNING]);
  });

  it('falls back to filename/snippet periods when structured issueDate is absent and tags Tier 1 outcome', () => {
    const res = classifyIntakeTier1({
      filename: 'sao-ke-2026-08.csv',
      contentType: 'text/csv',
      extractedHeaders: ['Ngày giao dịch', 'Ghi nợ', 'Ghi có', 'Số dư'],
      accountingPeriod: '2026-11',
      lockedThrough: null,
    });
    expect(res?.targetKind).toBe('bank_statement');
    expect(res?.warnings).toEqual([PERIOD_MISMATCH_WARNING]);
    expect(
      isCleanHighConfidenceItem({
        status: 'classified',
        targetKind: res!.targetKind,
        confidenceTier: res!.confidenceTier,
        warnings: res!.warnings,
      }),
    ).toBe(false);
  });

  it('clears mismatch warnings and blocks posted, protected, and ambiguous moves', () => {
    expect(hasPeriodMismatchWarning([PERIOD_MISMATCH_WARNING])).toBe(true);
    expect(
      clearPeriodMismatchWarnings([
        'invalid_xml_signature',
        PERIOD_MISMATCH_WARNING,
        PERIOD_MISMATCH_LOCKED_WARNING,
        PERIOD_MISMATCH_AMBIGUOUS_WARNING,
      ]),
    ).toEqual(['invalid_xml_signature']);

    const moved = applyPeriodMoveToPreview(
      {
        kind: 'einvoice_xml',
        issueDate: '2026-10-18',
        accountingPeriod: '2026-11',
        detectedPeriods: ['2026-10'],
        mismatchedPeriods: ['2026-10'],
      },
      '2026-12',
    );
    expect(moved.issueDate).toBe('2026-10-18');
    expect(moved.accountingPeriod).toBe('2026-12');
    expect(moved.detectedPeriods).toEqual(['2026-10']);
    expect(moved.mismatchedPeriods).toEqual([]);

    expect(getIntakeItemMoveBlockReason({ status: 'approved', warnings: [PERIOD_MISMATCH_WARNING] })).toBe('posted');
    expect(getIntakeItemMoveBlockReason({ status: 'classified', routedEntityId: 'id-1', warnings: [] })).toBe('posted');
    expect(getIntakeItemMoveBlockReason({ status: 'failed', warnings: [] })).toBe('protected');
    expect(getIntakeItemMoveBlockReason({ status: 'classified', warnings: [PERIOD_MISMATCH_PROTECTED_WARNING] })).toBe(
      'protected',
    );
    expect(
      getIntakeItemMoveBlockReason({ status: 'classified', warnings: [PERIOD_MISMATCH_AMBIGUOUS_WARNING] }),
    ).toBe('ambiguous');
    expect(
      getIntakeItemMoveBlockReason({
        status: 'classified',
        warnings: [PERIOD_MISMATCH_WARNING],
        extractedPreview: { detectedPeriods: ['2026-09', '2026-10'] },
      }),
    ).toBe('ambiguous');
    expect(getIntakeItemMoveBlockReason({ status: 'classified', warnings: [PERIOD_MISMATCH_WARNING] })).toBeNull();
  });
});
