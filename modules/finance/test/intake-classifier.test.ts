// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the deterministic Tier 1 & Tier 1.5 intake classifier (Wave 66a, issue #7989).
import { describe, expect, it } from 'vitest';
import {
  canManageIntakeRules,
  classifyIntakeTier1,
  classifyIntakeTier1_5,
  isAllowedIntakeFileSource,
  isCleanHighConfidenceItem,
  isValidIntakeAiReason,
  isValidIntakeSha256,
  isValidIntakeTargetDirection,
  normalizeIntakeMatchText,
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
