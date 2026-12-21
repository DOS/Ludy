// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Circular 45/2013/TT-BTC Capitalization Guard pure domain detector (issue #10815).
import { describe, expect, it } from 'vitest';
import {
  JOURNAL_VOUCHER_COMMAND,
  JOURNAL_VOUCHER_KIND,
  LEGAL_REF_TT45_ART3,
  LEGAL_REF_TT96_ART4,
  zCapitalizationGuardReport,
  zJournalVoucherRequest,
} from '@ludy/kernel-contract';
import { money, sum } from '@ludy/l10n-vn';
import { resolveCapitalizationDateSpan } from '../src/capitalization-guard-query.ts';
import {
  CAPITALIZATION_PREPAID_MIN_VND,
  CAPITALIZATION_TSCD_THRESHOLD_VND,
  buildReclassificationProposal,
  buildReclassificationTag,
  classifyCapitalizationAmountBand,
  detectCapitalizationCandidates,
  isExcludedByPriorReclassification,
  matchPrepaidHeuristics,
  resolveCrossRegimeCreditAccount,
  suggestCapitalizationAssetAccount,
  type RawExpenseDebitLine,
} from '../src/domain/capitalization-guard.ts';

const LE_ID = '11111111-1111-4111-8111-111111111111';
const ENTRY_A = '22222222-2222-4222-8222-222222222221';
const ENTRY_B = '22222222-2222-4222-8222-222222222222';
const ENTRY_C = '22222222-2222-4222-8222-222222222223';
const ENTRY_D = '22222222-2222-4222-8222-222222222224';
const ENTRY_RECLASS = '33333333-3333-4333-8333-333333333331';
const DOC_A = '44444444-4444-4444-8444-444444444441';
const PARTY_A = '55555555-5555-4555-8555-555555555551';

function makeLine(overrides: Partial<RawExpenseDebitLine> = {}): RawExpenseDebitLine {
  return {
    entryId: ENTRY_A,
    lineNo: 1,
    entryDate: '2026-03-15',
    sourceType: 'finance.purchase_document',
    sourceId: DOC_A,
    invoiceNumber: '0000456',
    invoiceSeries: '1C26TAA',
    partyId: PARTY_A,
    partyName: 'Công ty TNHH Thiết Bị Alpha',
    partyTaxCode: '0100000000',
    accountCode: '6422',
    debitAmount: '35000000',
    creditAmount: '0',
    description: 'Mua máy tính xách tay MacBook Pro 16 inch',
    ...overrides,
  };
}

describe('TT45 Capitalization Guard domain detector (#10815)', () => {
  it('enforces the exact 30,000,000 VND boundary (29,999,999 vs 30,000,000) using decimal.js', () => {
    const report = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'tt133',
      chartVersion: '2026.1',
      fromDate: '2026-03-01',
      toDate: '2026-03-31',
      lockedThrough: null,
      openFallbackDate: '2026-03-31',
      lines: [
        makeLine({
          entryId: ENTRY_A,
          debitAmount: '30000000',
          description: 'Chi phí dịch vụ tổng hợp không có từ khóa tài sản',
        }),
        makeLine({
          entryId: ENTRY_B,
          debitAmount: '29999999',
          description: 'Mua máy tính xách tay Dell XPS 15',
        }),
        makeLine({
          entryId: ENTRY_C,
          debitAmount: '29999999',
          description: 'Chi phí tiếp khách ăn trưa nhóm kinh doanh',
        }),
        makeLine({
          entryId: ENTRY_D,
          debitAmount: '9999999',
          description: 'Mua laptop văn phòng',
        }),
      ],
      priorReclassifications: [],
    });

    expect(report.thresholds).toEqual({
      tscdMinVnd: CAPITALIZATION_TSCD_THRESHOLD_VND,
      prepaidMinVnd: CAPITALIZATION_PREPAID_MIN_VND,
      prepaidMaxVnd: '29999999',
    });
    expect(report.candidates).toHaveLength(2);

    // >= 30M line is ALWAYS flagged as tscd_candidate (zero false negatives even without asset keywords).
    const tscd = report.candidates[0];
    expect(tscd?.entryId).toBe(ENTRY_A);
    expect(tscd?.kind).toBe('tscd_candidate');
    expect(tscd?.severity).toBe('high');
    expect(tscd?.legalRefId).toBe(LEGAL_REF_TT45_ART3);
    expect(tscd?.amountBand).toBe('30m_to_100m');
    expect(tscd?.classification.verdict).toBe('tscd_211_213');
    expect(tscd?.classification.source).toBe('deterministic');

    // 29,999,999 VND matching laptop/may tinh heuristic is flagged as prepaid_candidate.
    const prepaid = report.candidates[1];
    expect(prepaid?.entryId).toBe(ENTRY_B);
    expect(prepaid?.kind).toBe('prepaid_candidate');
    expect(prepaid?.severity).toBe('medium');
    expect(prepaid?.legalRefId).toBe(LEGAL_REF_TT96_ART4);
    expect(prepaid?.amountBand).toBe('15m_to_30m');
    expect(prepaid?.matchedKeywords).toContain('it_hardware');
    expect(prepaid?.classification.verdict).toBe('prepaid_242');

    // Exact decimal.js exposure totals.
    expect(report.summary.totalCandidates).toBe(2);
    expect(report.summary.tscdCount).toBe(1);
    expect(report.summary.prepaidCount).toBe(1);
    expect(report.summary.tscdExposureVnd).toBe('30000000');
    expect(report.summary.prepaidExposureVnd).toBe('29999999');
    expect(report.summary.totalAtRiskVnd).toBe('59999999');
    expect(report.ai).toBe('off');
    expect(report.fallback).toBe(true);
  });

  it('matches 10M-30M CCDC and multi-period prepaid heuristics diacritic-insensitively in VI and EN', () => {
    expect(matchPrepaidHeuristics('Bảo hiểm cháy nổ bắt buộc 12 tháng')).toEqual(
      expect.arrayContaining(['insurance_rent_prepaid', 'multi_period_term']),
    );
    expect(matchPrepaidHeuristics('Bao hiem tai san nam 2026')).toContain('insurance_rent_prepaid');
    expect(matchPrepaidHeuristics('Thuê văn phòng trả trước 6 tháng')).toEqual(
      expect.arrayContaining(['insurance_rent_prepaid', 'multi_period_term']),
    );
    expect(matchPrepaidHeuristics('Annual SaaS subscription license renewal')).toContain('software_subscription');
    expect(matchPrepaidHeuristics('Mua điều hòa inverter phòng họp')).toContain('office_furniture_appliance');
    expect(matchPrepaidHeuristics('Mua công cụ dụng cụ văn phòng')).toContain('ccdc_tool');
    expect(matchPrepaidHeuristics('Tiền điện tháng 03 và nước uống văn phòng')).toEqual([]);
    // Does not falsely match Jan-Mar / Q1-Q3 date phrases or monthly payroll BHXH/BHYT/BHTN.
    expect(matchPrepaidHeuristics('Chi phí điện nước tháng 1 năm 2026')).toEqual([]);
    expect(matchPrepaidHeuristics('Phí giao hàng quý 2 năm 2026')).toEqual([]);
    expect(matchPrepaidHeuristics('Đóng bảo hiểm xã hội và bảo hiểm y tế tháng 03')).toEqual([]);
    expect(matchPrepaidHeuristics('Prepaid amortization expense')).toContain('insurance_rent_prepaid');
  });

  it('maps suggested asset accounts accurately for both TT133 and TT99 regimes', () => {
    // TT133 has 2111 (tangible) and 2113 (intangible); account 213 does not exist in TT133.
    expect(suggestCapitalizationAssetAccount('tscd_candidate', 'tt133', 'Máy CNC công nghiệp')).toBe('2111');
    expect(suggestCapitalizationAssetAccount('tscd_candidate', 'tt133', 'Bản quyền phần mềm ERP')).toBe('2113');
    expect(suggestCapitalizationAssetAccount('prepaid_candidate', 'tt133', 'Bảo hiểm 12 tháng')).toBe('242');

    // TT99 uses 211 (tangible) and 213 (intangible).
    expect(suggestCapitalizationAssetAccount('tscd_candidate', 'tt99', 'Industrial CNC machine')).toBe('211');
    expect(suggestCapitalizationAssetAccount('tscd_candidate', 'tt99', 'ERP software license')).toBe('213');
    expect(suggestCapitalizationAssetAccount('prepaid_candidate', 'tt99', 'Office rent 12 months')).toBe('242');
  });

  it('scans 641, 642, 627, 154 expense prefixes and ignores non-expense accounts', () => {
    const report = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'tt99',
      chartVersion: '2026.1',
      fromDate: '2026-03-01',
      toDate: '2026-03-31',
      lockedThrough: null,
      openFallbackDate: '2026-03-31',
      lines: [
        makeLine({ entryId: ENTRY_A, accountCode: '6418', debitAmount: '40000000' }),
        makeLine({ entryId: ENTRY_B, accountCode: '6277', debitAmount: '32000000' }),
        makeLine({ entryId: ENTRY_C, accountCode: '154', debitAmount: '31000000' }),
        makeLine({ entryId: ENTRY_D, accountCode: '1561', debitAmount: '80000000' }),
        makeLine({ entryId: '22222222-2222-4222-8222-222222222225', accountCode: '211', debitAmount: '90000000' }),
      ],
      priorReclassifications: [],
    });

    expect(report.candidates.map((c) => c.accountCode)).toEqual(['6418', '6277', '154']);
    expect(report.candidates.map((c) => c.accountPrefix)).toEqual(['641', '627', '154']);
  });

  it('excludes reversed, voided, depreciation/closing, fixed-asset-linked, and already-reclassified lines', () => {
    const tagB = buildReclassificationTag(ENTRY_B, 1);
    const report = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'tt133',
      chartVersion: '2026.1',
      fromDate: '2026-03-01',
      toDate: '2026-03-31',
      lockedThrough: null,
      openFallbackDate: '2026-03-31',
      lines: [
        makeLine({ entryId: ENTRY_A, isReversed: true }),
        makeLine({ entryId: ENTRY_B, invoiceNumber: '0000777', debitAmount: '45000000' }),
        makeLine({ entryId: ENTRY_C, invoiceNumber: '0000888', debitAmount: '50000000' }),
        makeLine({ entryId: ENTRY_D, hasActiveFixedAsset: true }),
        makeLine({
          entryId: '22222222-2222-4222-8222-222222222225',
          isDepreciationOrClosing: true,
        }),
        makeLine({
          entryId: '22222222-2222-4222-8222-222222222226',
          invoiceNumber: '0000999',
          debitAmount: '38000000',
        }),
      ],
      priorReclassifications: [
        // Tagged reclassification excludes ENTRY_B directly.
        {
          entryId: ENTRY_RECLASS,
          entryDate: '2026-03-20',
          creditAccountCode: '6422',
          creditAmount: '45000000',
          hasAssetDebit: true,
          description: `Kết chuyển TSCĐ ${tagB}`,
          memo: null,
        },
        // Untagged reclassification with matching source invoice ref, account, amount, and date excludes ENTRY_C.
        {
          entryId: '33333333-3333-4333-8333-333333333332',
          entryDate: '2026-03-22',
          creditAccountCode: '6422',
          creditAmount: '50000000',
          hasAssetDebit: true,
          description: 'Kết chuyển TSCĐ cho HĐ 0000888',
          memo: null,
        },
      ],
    });

    expect(report.candidates).toHaveLength(1);
    expect(report.candidates[0]?.entryId).toBe('22222222-2222-4222-8222-222222222226');

    // Reclassification dated BEFORE original or with mismatched amount must NOT exclude.
    expect(
      isExcludedByPriorReclassification(
        {
          entryId: '22222222-2222-4222-8222-222222222226',
          lineNo: 1,
          entryDate: '2026-03-15',
          accountCode: '6422',
          sourceId: DOC_A,
          invoiceNumber: '0000999',
          netAmount: money('38000000'),
        },
        [
          {
            entryId: '33333333-3333-4333-8333-333333333333',
            entryDate: '2026-03-10',
            creditAccountCode: '6422',
            creditAmount: '38000000',
            hasAssetDebit: true,
            description: 'HĐ 0000999',
            memo: null,
          },
          {
            entryId: '33333333-3333-4333-8333-333333333334',
            entryDate: '2026-03-25',
            creditAccountCode: '6422',
            creditAmount: '37000000',
            hasAssetDebit: true,
            description: 'HĐ 0000999',
            memo: null,
          },
        ],
      ),
    ).toBe(false);

    // Tagged reclassification for line 1 must NOT exclude a sibling line 2 on the same entryId with identical account & amount.
    const siblingReport = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'tt133',
      chartVersion: '2026.1',
      fromDate: '2026-03-01',
      toDate: '2026-03-31',
      lockedThrough: null,
      openFallbackDate: '2026-03-31',
      lines: [
        makeLine({ entryId: ENTRY_A, lineNo: 1, debitAmount: '40000000', invoiceNumber: '0000211' }),
        makeLine({ entryId: ENTRY_A, lineNo: 2, debitAmount: '40000000', invoiceNumber: '0000211' }),
      ],
      priorReclassifications: [
        {
          entryId: ENTRY_RECLASS,
          entryDate: '2026-03-20',
          creditAccountCode: '6422',
          creditAmount: '40000000',
          hasAssetDebit: true,
          description: `Kết chuyển TSCĐ ${buildReclassificationTag(ENTRY_A, 1)}`,
          memo: null,
        },
        // Unrelated entry mentioning TK 211 (no invoice context) must NOT exclude invoice 0000211.
        {
          entryId: '33333333-3333-4333-8333-333333333339',
          entryDate: '2026-03-21',
          creditAccountCode: '6422',
          creditAmount: '40000000',
          hasAssetDebit: true,
          description: 'Kết chuyển TK 211 cho tài sản khác',
          memo: null,
        },
      ],
    });
    expect(siblingReport.candidates).toHaveLength(1);
    expect(siblingReport.candidates[0]?.lineNo).toBe(2);

    // Fractional net amount (42500000.40) whose approved whole-VND reclassification posted 42500000 must be excluded.
    expect(
      isExcludedByPriorReclassification(
        {
          entryId: ENTRY_A,
          lineNo: 2,
          entryDate: '2026-03-15',
          accountCode: '6422',
          sourceId: DOC_A,
          invoiceNumber: '0000456',
          netAmount: money('42500000.40'),
        },
        [
          {
            entryId: ENTRY_RECLASS,
            entryDate: '2026-03-20',
            creditAccountCode: '6422',
            creditAmount: '42500000',
            hasAssetDebit: true,
            description: `Kết chuyển TSCĐ ${buildReclassificationTag(ENTRY_A, 2)}`,
            memo: null,
          },
        ],
      ),
    ).toBe(true);
  });

  it('resolves proposal accounts per proposal date across TT133 -> TT99 regime switch and strips reserved voucher tags', () => {
    const report = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'tt99',
      chartVersion: '2026.1',
      fromDate: '2025-12-01',
      toDate: '2026-01-31',
      lockedThrough: null,
      openFallbackDate: '2026-01-31',
      booksRows: [
        { regime: 'tt99', version: '2026.1', effectiveFrom: '2026-01-01' },
        { regime: 'tt133', version: '2026.1', effectiveFrom: '2025-01-01' },
      ],
      lines: [
        makeLine({
          entryId: ENTRY_A,
          entryDate: '2025-12-20',
          invoiceNumber: null,
          debitAmount: '50000000',
          description: '[vat-offset:2025-12] Bản quyền phần mềm ERP',
          aiDescription: 'Bản quyền phần mềm ERP',
        }),
        makeLine({
          entryId: ENTRY_B,
          entryDate: '2026-01-15',
          debitAmount: '50000000',
          description: 'Bản quyền phần mềm ERP',
        }),
      ],
      priorReclassifications: [],
    });

    const tt133Candidate = report.candidates.find((c) => c.entryId === ENTRY_A);
    const tt99Candidate = report.candidates.find((c) => c.entryId === ENTRY_B);
    // 2025 unlocked entry uses TT133 intangible account 2113, while 2026 entry uses TT99 intangible account 213.
    expect(tt133Candidate?.reclassificationProposal.suggestedAssetAccount).toBe('2113');
    expect(tt133Candidate?.reclassificationProposal.input.description).not.toContain('[vat-offset:');
    expect(tt99Candidate?.reclassificationProposal.suggestedAssetAccount).toBe('213');
  });

  it('maps TT133 6421/6422 credit accounts to TT99 641/642 when posting across a locked regime boundary and surfaces pendingProposalId', () => {
    expect(resolveCrossRegimeCreditAccount('6421', 'tt133', 'tt99')).toBe('641');
    expect(resolveCrossRegimeCreditAccount('6422', 'tt133', 'tt99')).toBe('642');
    expect(resolveCrossRegimeCreditAccount('6421', 'tt133', 'tt133')).toBe('6421');
    expect(resolveCrossRegimeCreditAccount('6417', 'tt99', 'tt133')).toBe('6421');

    const pendingId = '66666666-6666-4666-8666-666666666661';
    const report = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'tt99',
      chartVersion: '2026.1',
      fromDate: '2025-12-01',
      toDate: '2026-01-31',
      lockedThrough: '2025-12-31',
      openFallbackDate: '2026-01-15',
      booksRows: [
        { regime: 'tt99', version: '2026.1', effectiveFrom: '2026-01-01' },
        { regime: 'tt133', version: '2026.1', effectiveFrom: '2025-01-01' },
      ],
      lines: [
        makeLine({
          entryId: ENTRY_A,
          lineNo: 1,
          entryDate: '2025-12-20',
          accountCode: '6421',
          debitAmount: '45000000',
          description: 'Mua máy chủ bán hàng',
        }),
        makeLine({
          entryId: ENTRY_B,
          lineNo: 1,
          entryDate: '2025-12-22',
          accountCode: '6422',
          debitAmount: '38000000',
          description: 'Mua máy in công nghiệp quản lý',
        }),
        // Already reclassified in 2026 TT99 using mapped sub-account 6417 -> must be excluded.
        makeLine({
          entryId: ENTRY_C,
          lineNo: 1,
          entryDate: '2025-12-23',
          accountCode: '6421',
          debitAmount: '52000000',
          description: 'Mua thiết bị trưng bày',
        }),
      ],
      priorReclassifications: [
        {
          entryId: ENTRY_RECLASS,
          entryDate: '2026-01-10',
          creditAccountCode: '6417',
          creditAmount: '52000000',
          hasAssetDebit: true,
          description: `Kết chuyển TSCĐ ${buildReclassificationTag(ENTRY_C, 1)}`,
          memo: null,
        },
      ],
      pendingProposals: [
        {
          id: pendingId,
          description: `Kết chuyển TSCĐ sang TK 211 ${buildReclassificationTag(ENTRY_A, 1)}`,
        },
      ],
    });

    expect(() => zCapitalizationGuardReport.parse(report)).not.toThrow();
    expect(report.candidates).toHaveLength(2);

    const candA = report.candidates.find((c) => c.entryId === ENTRY_A);
    const candB = report.candidates.find((c) => c.entryId === ENTRY_B);
    expect(candA?.accountCode).toBe('6421');
    expect(candA?.reclassificationProposal.suggestedAssetAccount).toBe('211');
    expect(candA?.reclassificationProposal.originalExpenseAccount).toBe('641');
    expect(candA?.reclassificationProposal.input.lines[1]?.account).toBe('641');
    expect(candA?.pendingProposalId).toBe(pendingId);

    expect(candB?.accountCode).toBe('6422');
    expect(candB?.reclassificationProposal.suggestedAssetAccount).toBe('211');
    expect(candB?.reclassificationProposal.originalExpenseAccount).toBe('642');
    expect(candB?.reclassificationProposal.input.lines[1]?.account).toBe('642');
    expect(candB?.pendingProposalId).toBeNull();

    // Cross-regime bare invoice number collision: TT133 6421 and TT99 641 with the same invoice number & amount
    // must treat the bare invoice number as ambiguous so an untagged Cr 641 voucher does not exclude both.
    const crossCollision = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'tt99',
      chartVersion: '2026.1',
      fromDate: '2025-12-01',
      toDate: '2026-01-31',
      lockedThrough: '2025-12-31',
      openFallbackDate: '2026-01-15',
      booksRows: [
        { regime: 'tt99', version: '2026.1', effectiveFrom: '2026-01-01' },
        { regime: 'tt133', version: '2026.1', effectiveFrom: '2025-01-01' },
      ],
      lines: [
        makeLine({
          entryId: ENTRY_A,
          entryDate: '2025-12-20',
          accountCode: '6421',
          invoiceSeries: '1C25TAA',
          invoiceNumber: '0000555',
          debitAmount: '40000000',
        }),
        makeLine({
          entryId: ENTRY_B,
          entryDate: '2026-01-10',
          accountCode: '641',
          invoiceSeries: '1C26TBB',
          invoiceNumber: '0000555',
          debitAmount: '40000000',
        }),
      ],
      priorReclassifications: [
        {
          entryId: ENTRY_RECLASS,
          entryDate: '2026-01-20',
          creditAccountCode: '641',
          creditAmount: '40000000',
          hasAssetDebit: true,
          description: 'Kết chuyển TSCĐ cho HĐ 0000555',
          memo: null,
        },
      ],
    });
    expect(crossCollision.candidates).toHaveLength(2);
  });

  it('uses dominantItemDescription on mixed purchase invoices and requires series/tag when invoice numbers collide across suppliers', () => {
    const mixedReport = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'tt133',
      chartVersion: '2026.1',
      fromDate: '2026-03-01',
      toDate: '2026-03-31',
      lockedThrough: null,
      openFallbackDate: '2026-03-31',
      lines: [
        makeLine({
          entryId: ENTRY_A,
          debitAmount: '37000000',
          description: 'Laptop workstation 35M; Bản quyền phần mềm văn phòng 2M',
          aiDescription: 'Laptop workstation; Bản quyền phần mềm văn phòng',
          dominantItemDescription: 'Laptop workstation',
        }),
      ],
      priorReclassifications: [],
    });
    // Dominant 35M item is tangible laptop -> suggests 2111 (not 2113).
    expect(mixedReport.candidates[0]?.reclassificationProposal.suggestedAssetAccount).toBe('2111');

    // Two suppliers with identical bare invoice number 0000888, account 6422, and amount 50M:
    // untagged manual voucher naming only "HĐ 0000888" (no series) must NOT exclude either ambiguous bill;
    // when series 1C26TBB is stated, ONLY supplier B is excluded.
    const collisionReport = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'tt133',
      chartVersion: '2026.1',
      fromDate: '2026-03-01',
      toDate: '2026-03-31',
      lockedThrough: null,
      openFallbackDate: '2026-03-31',
      lines: [
        makeLine({
          entryId: ENTRY_A,
          partyId: PARTY_A,
          invoiceSeries: '1C26TAA',
          invoiceNumber: '0000888',
          debitAmount: '50000000',
        }),
        makeLine({
          entryId: ENTRY_B,
          partyId: '55555555-5555-4555-8555-555555555552',
          invoiceSeries: '1C26TBB',
          invoiceNumber: '0000888',
          debitAmount: '50000000',
        }),
      ],
      priorReclassifications: [
        {
          entryId: ENTRY_RECLASS,
          entryDate: '2026-03-25',
          creditAccountCode: '6422',
          creditAmount: '50000000',
          hasAssetDebit: true,
          description: 'Kết chuyển TSCĐ cho HĐ 1C26TBB 0000888',
          memo: null,
        },
      ],
    });
    expect(collisionReport.candidates).toHaveLength(1);
    expect(collisionReport.candidates[0]?.entryId).toBe(ENTRY_A);
  });

  it('generates balanced human-approved journal_voucher proposal drafts and respects period locks', () => {
    const proposal = buildReclassificationProposal({
      entryId: ENTRY_A,
      lineNo: 2,
      entryDate: '2026-02-10',
      legalEntityId: LE_ID,
      regime: 'tt133',
      kind: 'tscd_candidate',
      originalExpenseAccount: '6422',
      netAmount: '42500000.40',
      description: 'X'.repeat(400),
      invoiceNumber: null,
      lockedThrough: '2026-02-28',
      openFallbackDate: '2026-03-15',
    });

    expect(proposal.command).toBe(JOURNAL_VOUCHER_COMMAND);
    expect(proposal.kind).toBe(JOURNAL_VOUCHER_KIND);
    expect(proposal.requiresHumanApproval).toBe(true);
    expect(proposal.suggestedAssetAccount).toBe('2111');
    expect(proposal.originalExpenseAccount).toBe('6422');
    expect(proposal.amount).toBe('42500000');
    expect(proposal.roundedToWholeVnd).toBe(true);
    expect(proposal.input.date).toBe('2026-03-15');
    expect(proposal.input.description.length).toBeLessThanOrEqual(300);
    expect(proposal.input.description).toContain(buildReclassificationTag(ENTRY_A, 2));

    // Must pass zJournalVoucherRequest schema and exact decimal.js debit === credit balance check.
    expect(zJournalVoucherRequest.safeParse(proposal.input).success).toBe(true);
    const totalDebit = sum(proposal.input.lines.map((l) => l.debit));
    const totalCredit = sum(proposal.input.lines.map((l) => l.credit));
    expect(totalDebit.equals(totalCredit)).toBe(true);
    expect(totalDebit.toFixed(0)).toBe('42500000');
  });

  it('strips vendor name, MST, phone, email, and bank PII from sanitizedDescription', () => {
    const report = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'tt133',
      chartVersion: '2026.1',
      fromDate: '2026-03-01',
      toDate: '2026-03-31',
      lockedThrough: null,
      openFallbackDate: '2026-03-31',
      lines: [
        makeLine({
          partyName: 'Công ty TNHH Thiết Bị Alpha',
          partyTaxCode: '0100000000',
          description:
            'HĐ 0000456 Công ty TNHH Thiết Bị Alpha MST 0100000000 STK 19000000001122 LH 0900000000 test@example.com - Máy chủ Dell PowerEdge',
        }),
      ],
      priorReclassifications: [],
    });

    const sanitized = report.candidates[0]?.sanitizedDescription ?? '';
    expect(sanitized).toContain('Máy chủ Dell PowerEdge');
    expect(sanitized).not.toContain('Alpha');
    expect(sanitized).not.toContain('0100000000');
    expect(sanitized).not.toContain('19000000001122');
    expect(sanitized).not.toContain('0900000000');
    expect(sanitized).not.toContain('test@example.com');
  });

  it('classifies amount bands and validates scan date spans cleanly', () => {
    expect(classifyCapitalizationAmountBand('10000000')).toBe('10m_to_15m');
    expect(classifyCapitalizationAmountBand('29999999')).toBe('15m_to_30m');
    expect(classifyCapitalizationAmountBand('30000000')).toBe('30m_to_100m');
    expect(classifyCapitalizationAmountBand('250000000')).toBe('100m_to_500m');
    expect(classifyCapitalizationAmountBand('500000000')).toBe('over_500m');

    expect(resolveCapitalizationDateSpan({ period: '2026-02' }, '2026-03-15')).toEqual({
      fromDate: '2026-02-01',
      toDate: '2026-02-28',
    });
    expect(resolveCapitalizationDateSpan({}, '2026-03-15')).toEqual({
      fromDate: '2026-01-01',
      toDate: '2026-03-15',
    });
    expect(() =>
      resolveCapitalizationDateSpan({ fromDate: '2026-04-01', toDate: '2026-03-01' }, '2026-04-10'),
    ).toThrow(/Ngày bắt đầu/);
    expect(() =>
      resolveCapitalizationDateSpan({ fromDate: '2025-01-01', toDate: '2026-06-01' }, '2026-06-10'),
    ).toThrow(/tối đa/);
  });
});
