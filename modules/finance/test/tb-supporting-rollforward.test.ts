// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for Wave 8B-1 (issue #11096):
// 7-account Balance-Sheet Supporting-Docs Roll-Forward (TK 131/141/242/244/331/335/341).
// Verifies all balance-change & folder-status transitions, virtual roll-forward metadata,
// and exact decimal.js arithmetic with zero JS float math.
import { describe, expect, it } from 'vitest';
import {
  TB_SUPPORTING_ACCOUNT_CODES,
  zTbSupportingRollForwardOut,
} from '@ludy/kernel-contract';
import {
  TB_TRACKED_ACCOUNTS,
  classifyBalanceChange,
  classifyTwoSidedBalanceChange,
  computeNormalSideClosingNet,
  evaluateTbSupportingRollForward,
  isSubstantiveSupportingEvidence,
  previousMonthYm,
  resolveFolderStatusAndGuidance,
} from '../src/domain/tb-supporting-rollforward.ts';

const ENTITY_ID = '00000000-0000-4000-8000-0000000000a1';

describe('tb-supporting-rollforward domain (#11096)', () => {
  it('tracks the exact 7 Vietnamese balance-sheet accounts with correct normal sides', () => {
    expect(TB_TRACKED_ACCOUNTS.map((a) => [a.accountCode, a.normalSide])).toEqual([
      ['131', 'debit'],
      ['141', 'debit'],
      ['242', 'debit'],
      ['244', 'debit'],
      ['331', 'credit'],
      ['335', 'credit'],
      ['341', 'credit'],
    ]);
    expect(TB_TRACKED_ACCOUNTS.map((a) => a.accountCode)).toEqual([...TB_SUPPORTING_ACCOUNT_CODES]);
  });

  it('computes previousMonthYm accurately including year boundary', () => {
    expect(previousMonthYm('2026-07')).toBe('2026-06');
    expect(previousMonthYm('2026-01')).toBe('2025-12');
    expect(previousMonthYm('2026-12')).toBe('2026-11');
  });

  it('uses exact decimal.js normal-side arithmetic without float precision drift', () => {
    // 0.1 + 0.2 style fractional precision & large 15-digit VND balances
    expect(computeNormalSideClosingNet('debit', '999999999999999.30', '0.10')).toBe(
      '999999999999999.2',
    );
    expect(computeNormalSideClosingNet('credit', '12500000.25', '50000000.75')).toBe('37500000.5');
    expect(computeNormalSideClosingNet('debit', '5000000', '5000000')).toBe('0');
    expect(computeNormalSideClosingNet('credit', '5000000', '5000000')).toBe('0');
  });

  it('classifies all 5 balance-change states deterministically', () => {
    expect(classifyBalanceChange('0', '0')).toBe('unchanged');
    expect(classifyBalanceChange('0', '15000000')).toBe('new_balance');
    expect(classifyBalanceChange('15000000', '0')).toBe('settled_zero');
    expect(classifyBalanceChange('15000000', '15000000')).toBe('unchanged');
    expect(classifyBalanceChange('15000000', '22000000')).toBe('increased');
    expect(classifyBalanceChange('15000000', '9000000')).toBe('decreased');
    // Negative-side magnitude changes & sign flip
    expect(classifyBalanceChange('-5000000', '-8000000')).toBe('increased');
    expect(classifyBalanceChange('-5000000', '-2000000')).toBe('decreased');
    expect(classifyBalanceChange('5000000', '-2000000')).toBe('new_balance');
  });

  it('resolves all 7 folder statuses with Vietnamese & English guidance', () => {
    const cases: ReadonlyArray<{
      name: string;
      input: Parameters<typeof resolveFolderStatusAndGuidance>[0];
      expected: string;
    }> = [
      {
        name: 'no_balance (0 -> 0)',
        input: {
          accountCode: '244',
          month: '2026-07',
          currentClosingNet: '0',
          balanceChange: 'unchanged',
          currentPeriodEvidenceCount: 0,
          carriedEvidenceCount: 0,
          originPeriodYm: null,
          carriedFromPeriodYm: null,
        },
        expected: 'no_balance',
      },
      {
        name: 'settled (non-zero -> 0)',
        input: {
          accountCode: '141',
          month: '2026-07',
          currentClosingNet: '0',
          balanceChange: 'settled_zero',
          currentPeriodEvidenceCount: 1,
          carriedEvidenceCount: 1,
          originPeriodYm: '2026-05',
          carriedFromPeriodYm: '2026-05',
        },
        expected: 'settled',
      },
      {
        name: 'carried_forward (unchanged + prior evidence only)',
        input: {
          accountCode: '244',
          month: '2026-07',
          currentClosingNet: '50000000',
          balanceChange: 'unchanged',
          currentPeriodEvidenceCount: 0,
          carriedEvidenceCount: 2,
          originPeriodYm: '2026-01',
          carriedFromPeriodYm: '2026-03',
        },
        expected: 'carried_forward',
      },
      {
        name: 'complete (new_balance + current evidence)',
        input: {
          accountCode: '131',
          month: '2026-07',
          currentClosingNet: '120000000',
          balanceChange: 'new_balance',
          currentPeriodEvidenceCount: 1,
          carriedEvidenceCount: 0,
          originPeriodYm: '2026-07',
          carriedFromPeriodYm: null,
        },
        expected: 'complete',
      },
      {
        name: 'needs_evidence (new_balance + zero evidence)',
        input: {
          accountCode: '335',
          month: '2026-07',
          currentClosingNet: '18000000',
          balanceChange: 'new_balance',
          currentPeriodEvidenceCount: 0,
          carriedEvidenceCount: 0,
          originPeriodYm: null,
          carriedFromPeriodYm: null,
        },
        expected: 'needs_evidence',
      },
      {
        name: 'needs_new_evidence (increased + carried evidence only)',
        input: {
          accountCode: '341',
          month: '2026-07',
          currentClosingNet: '500000000',
          balanceChange: 'increased',
          currentPeriodEvidenceCount: 0,
          carriedEvidenceCount: 1,
          originPeriodYm: '2026-02',
          carriedFromPeriodYm: '2026-02',
        },
        expected: 'needs_new_evidence',
      },
      {
        name: 'partial_settlement_check (decreased + carried evidence only)',
        input: {
          accountCode: '331',
          month: '2026-07',
          currentClosingNet: '30000000',
          balanceChange: 'decreased',
          currentPeriodEvidenceCount: 0,
          carriedEvidenceCount: 1,
          originPeriodYm: '2026-04',
          carriedFromPeriodYm: '2026-04',
        },
        expected: 'partial_settlement_check',
      },
    ];

    for (const tc of cases) {
      const res = resolveFolderStatusAndGuidance(tc.input);
      expect(res.folderStatus, tc.name).toBe(tc.expected);
      expect(res.guidanceVi.length, tc.name).toBeGreaterThan(10);
      expect(res.guidanceEn.length, tc.name).toBeGreaterThan(10);
      // No em dashes
      expect(res.guidanceVi).not.toContain('\u2014');
      expect(res.guidanceEn).not.toContain('\u2014');
    }

    // Regression: when balance is unchanged in month 3 (2026-07), but ledger movement occurred
    // in month 2 (2026-06) after the latest carried evidence (2026-05), status must remain
    // needs_new_evidence rather than silently becoming carried_forward.
    const carriedGap = resolveFolderStatusAndGuidance({
      accountCode: '341',
      month: '2026-07',
      currentClosingNet: '150000000',
      balanceChange: 'unchanged',
      currentPeriodEvidenceCount: 0,
      carriedEvidenceCount: 1,
      originPeriodYm: '2026-05',
      carriedFromPeriodYm: '2026-05',
      lastMovementPeriodYm: '2026-06',
    });
    expect(carriedGap.folderStatus).toBe('needs_new_evidence');
  });

  it('evaluates full 7-account roll-forward with virtual carry-forward, dedupe, and future-period filtering', () => {
    const out = evaluateTbSupportingRollForward({
      month: '2026-07',
      legalEntityId: ENTITY_ID,
      asOfDate: '2026-07-31',
      accounts: [
        {
          // 131: unchanged balance, carried-forward from 2026-04 & 2026-06 (plus a future 2026-08 row filtered out)
          accountCode: '131',
          priorCumulativeDebit: '80000000',
          priorCumulativeCredit: '20000000',
          currentCumulativeDebit: '80000000',
          currentCumulativeCredit: '20000000',
          evidence: [
            {
              id: 'bcr-1',
              source: 'balance_confirmation_request',
              date: '2026-04-30',
              periodYm: '2026-04',
              reference: 'BCR-131-2026-04-30',
              summary: 'Đối chiếu KH A',
              amount: '60000000',
              status: 'confirmed',
              fileId: null,
              filename: null,
            },
            {
              id: 'bcr-1', // duplicate (source, id) must be deduped
              source: 'balance_confirmation_request',
              date: '2026-04-30',
              periodYm: '2026-04',
              reference: 'BCR-131-2026-04-30',
              summary: 'Đối chiếu KH A',
              amount: '60000000',
              status: 'confirmed',
              fileId: null,
              filename: null,
            },
            {
              id: 'bcr-2',
              source: 'balance_confirmation_request',
              date: '2026-06-30',
              periodYm: '2026-06',
              reference: 'BCR-131-2026-06-30',
              summary: 'Đối chiếu KH A T06',
              amount: '60000000',
              status: 'confirmed',
              fileId: null,
              filename: null,
            },
            {
              id: 'bcr-future',
              source: 'balance_confirmation_request',
              date: '2026-08-15',
              periodYm: '2026-08',
              reference: 'BCR-FUTURE',
              summary: 'Future period must not leak into 2026-07',
              amount: '60000000',
              status: 'confirmed',
              fileId: null,
              filename: null,
            },
          ],
        },
        {
          // 141: settled_zero
          accountCode: '141',
          priorCumulativeDebit: '10000000',
          priorCumulativeCredit: '0',
          currentCumulativeDebit: '10000000',
          currentCumulativeCredit: '10000000',
          evidence: [],
        },
        {
          // 242: decreased + current allocation evidence => complete
          accountCode: '242',
          priorCumulativeDebit: '24000000',
          priorCumulativeCredit: '4000000',
          currentCumulativeDebit: '24000000',
          currentCumulativeCredit: '6000000',
          evidence: [
            {
              id: 'dep-07',
              source: 'depreciation_line',
              date: '2026-07-31',
              periodYm: '2026-07',
              reference: 'ALLOC-2026-07',
              summary: 'Phân bổ T07',
              amount: '2000000',
              status: 'posted',
              fileId: null,
              filename: null,
            },
          ],
        },
        {
          // 244: no_balance
          accountCode: '244',
          priorCumulativeDebit: '0',
          priorCumulativeCredit: '0',
          currentCumulativeDebit: '0',
          currentCumulativeCredit: '0',
          evidence: [],
        },
        {
          // 331: decreased + carried evidence only => partial_settlement_check
          accountCode: '331',
          priorCumulativeDebit: '0',
          priorCumulativeCredit: '100000000',
          currentCumulativeDebit: '40000000',
          currentCumulativeCredit: '100000000',
          evidence: [
            {
              id: 'bcr-331',
              source: 'balance_confirmation_request',
              date: '2026-05-31',
              periodYm: '2026-05',
              reference: 'BCR-331',
              summary: 'Đối chiếu NCC B',
              amount: '100000000',
              status: 'confirmed',
              fileId: null,
              filename: null,
            },
          ],
        },
        {
          // 335: new_balance without evidence => needs_evidence
          accountCode: '335',
          priorCumulativeDebit: '0',
          priorCumulativeCredit: '0',
          currentCumulativeDebit: '0',
          currentCumulativeCredit: '12500000',
          evidence: [],
        },
        {
          // 341: increased with carried loan voucher only => needs_new_evidence
          accountCode: '341',
          priorCumulativeDebit: '0',
          priorCumulativeCredit: '200000000',
          currentCumulativeDebit: '0',
          currentCumulativeCredit: '350000000',
          evidence: [
            {
              id: 'cv-loan-1',
              source: 'cash_voucher',
              date: '2026-02-15',
              periodYm: '2026-02',
              reference: 'BC-2026-0001',
              summary: 'Giải ngân vay đợt 1',
              amount: '200000000',
              status: 'bank_verified',
              fileId: null,
              filename: null,
            },
          ],
        },
      ],
    });

    // Contract Zod validation passes
    expect(zTbSupportingRollForwardOut.safeParse(out).success).toBe(true);
    expect(out.priorMonth).toBe('2026-06');

    const byCode = new Map(out.accounts.map((a) => [a.accountCode, a]));
    expect(byCode.get('131')?.folderStatus).toBe('carried_forward');
    expect(byCode.get('131')?.originPeriodYm).toBe('2026-04');
    expect(byCode.get('131')?.carriedFromPeriodYm).toBe('2026-06');
    expect(byCode.get('131')?.totalEvidenceCount).toBe(2);
    expect(byCode.get('131')?.evidence.every((e) => e.carriedForward)).toBe(true);

    expect(byCode.get('141')?.folderStatus).toBe('settled');
    expect(byCode.get('242')?.folderStatus).toBe('complete');
    expect(byCode.get('242')?.deltaNet).toBe('-2000000');
    expect(byCode.get('244')?.folderStatus).toBe('no_balance');
    expect(byCode.get('331')?.folderStatus).toBe('partial_settlement_check');
    expect(byCode.get('335')?.folderStatus).toBe('needs_evidence');
    expect(byCode.get('341')?.folderStatus).toBe('needs_new_evidence');
    expect(byCode.get('341')?.deltaNet).toBe('150000000');

    expect(out.summary).toEqual({
      trackedAccountCount: 7,
      completeCount: 1,
      carriedForwardCount: 1,
      needsEvidenceCount: 1,
      needsNewEvidenceCount: 1,
      partialSettlementCheckCount: 1,
      settledCount: 1,
      noBalanceCount: 1,
      attentionRequiredCount: 3,
      totalEvidenceCount: 5,
    });
  });

  it('clamps oversized evidence summary, reference, filename, status, and id fields to contract bounds', () => {
    const out = evaluateTbSupportingRollForward({
      month: '2026-07',
      legalEntityId: ENTITY_ID,
      asOfDate: '2026-07-31',
      accounts: [
        {
          accountCode: '141',
          priorCumulativeDebit: '0',
          priorCumulativeCredit: '0',
          currentCumulativeDebit: '15000000',
          currentCumulativeCredit: '0',
          evidence: [
            {
              id: 'i'.repeat(200),
              source: 'employee_advance',
              date: '2026-07-10',
              periodYm: '2026-07',
              reference: 'R'.repeat(320),
              summary: `Nguyễn Văn A: ${'X'.repeat(600)}`,
              amount: '15000000',
              status: 'S'.repeat(100),
              fileId: null,
              filename: `${'f'.repeat(600)}.pdf`,
            },
          ],
        },
      ],
    });

    const parsed = zTbSupportingRollForwardOut.safeParse(out);
    expect(parsed.success).toBe(true);
    const ev = out.accounts.find((a) => a.accountCode === '141')?.evidence[0];
    expect(ev?.id).toHaveLength(128);
    expect(ev?.reference).toHaveLength(256);
    expect(ev?.summary).toHaveLength(512);
    expect(ev?.status).toHaveLength(64);
    expect(ev?.filename).toHaveLength(512);
  });

  it('refuses to self-certify bare journal_entry, journal_voucher, unverified cash_voucher, or fileless purchase_document (#11232)', () => {
    expect(
      isSubstantiveSupportingEvidence({ source: 'journal_entry', fileId: null, status: 'posted' }),
    ).toBe(false);
    expect(
      isSubstantiveSupportingEvidence({ source: 'journal_voucher', fileId: null, status: 'posted' }),
    ).toBe(false);
    expect(
      isSubstantiveSupportingEvidence({ source: 'cash_voucher', fileId: null, status: 'posted' }),
    ).toBe(false);
    expect(
      isSubstantiveSupportingEvidence({
        source: 'purchase_document',
        fileId: null,
        status: 'posted',
      }),
    ).toBe(false);

    expect(
      isSubstantiveSupportingEvidence({
        source: 'cash_voucher',
        fileId: null,
        status: 'bank_verified',
      }),
    ).toBe(true);
    expect(
      isSubstantiveSupportingEvidence({
        source: 'purchase_document',
        fileId: '00000000-0000-4000-8000-0000000000f1',
        status: 'posted',
      }),
    ).toBe(true);
    expect(
      isSubstantiveSupportingEvidence({
        source: 'tax_risk_explanation',
        fileId: null,
        status: 'explained',
      }),
    ).toBe(true);
    expect(
      isSubstantiveSupportingEvidence({
        source: 'document_request_item',
        fileId: null,
        status: 'matched',
      }),
    ).toBe(true);

    const out = evaluateTbSupportingRollForward({
      month: '2026-07',
      legalEntityId: ENTITY_ID,
      asOfDate: '2026-07-31',
      accounts: [
        {
          accountCode: '335',
          priorCumulativeDebit: '0',
          priorCumulativeCredit: '0',
          currentCumulativeDebit: '0',
          currentCumulativeCredit: '25000000',
          evidence: [
            {
              id: 'je-1',
              source: 'journal_entry',
              date: '2026-07-31',
              periodYm: '2026-07',
              reference: 'JE-2026-07-31',
              summary: 'Trich truoc chi phi',
              amount: '25000000',
              status: 'posted',
              fileId: null,
              filename: null,
            },
            {
              id: 'jv-1',
              source: 'journal_voucher',
              date: '2026-07-31',
              periodYm: '2026-07',
              reference: 'PKT-001',
              summary: 'Phieu ke toan trich truoc',
              amount: '25000000',
              status: 'posted',
              fileId: null,
              filename: null,
            },
          ],
        },
        {
          accountCode: '341',
          priorCumulativeDebit: '0',
          priorCumulativeCredit: '0',
          currentCumulativeDebit: '0',
          currentCumulativeCredit: '100000000',
          evidence: [
            {
              id: 'cv-unverified',
              source: 'cash_voucher',
              date: '2026-07-10',
              periodYm: '2026-07',
              reference: 'PT-001',
              summary: 'Phieu thu tien mat khong co sao ke ngan hang',
              amount: '100000000',
              status: 'posted',
              fileId: null,
              filename: null,
            },
          ],
        },
        {
          accountCode: '244',
          priorCumulativeDebit: '0',
          priorCumulativeCredit: '0',
          currentCumulativeDebit: '30000000',
          currentCumulativeCredit: '0',
          evidence: [
            {
              id: 'pd-attached',
              source: 'purchase_document',
              date: '2026-07-05',
              periodYm: '2026-07',
              reference: '1C26T-001',
              summary: 'Dat coc van phong',
              amount: '30000000',
              status: 'posted',
              fileId: '00000000-0000-4000-8000-0000000000f2',
              filename: 'hop-dong-dat-coc.pdf',
            },
          ],
        },
      ],
    });

    const byCode = new Map(out.accounts.map((a) => [a.accountCode, a]));
    expect(byCode.get('335')?.folderStatus).toBe('needs_evidence');
    expect(byCode.get('335')?.totalEvidenceCount).toBe(0);
    expect(byCode.get('341')?.folderStatus).toBe('needs_evidence');
    expect(byCode.get('341')?.totalEvidenceCount).toBe(0);
    expect(byCode.get('244')?.folderStatus).toBe('complete');
    expect(byCode.get('244')?.totalEvidenceCount).toBe(1);
  });

  it('prevents two-sided (luong tinh) offsetting TK 131 & TK 331 balances from netting to no_balance or settled (#11232)', () => {
    // 0 -> (+100M Dr Customer A, -100M Cr Customer B) => new_balance & needs_evidence
    expect(
      classifyTwoSidedBalanceChange({
        priorGrossDebit: '0',
        priorGrossCredit: '0',
        currentGrossDebit: '100000000',
        currentGrossCredit: '100000000',
      }),
    ).toBe('new_balance');

    // (+100M Dr A) -> (+100M Dr A, -100M Cr B) => increased (never settled_zero!)
    expect(
      classifyTwoSidedBalanceChange({
        priorGrossDebit: '100000000',
        priorGrossCredit: '0',
        currentGrossDebit: '100000000',
        currentGrossCredit: '100000000',
      }),
    ).toBe('increased');

    // (+100M Dr A, -100M Cr B) -> (0, 0) => settled_zero
    expect(
      classifyTwoSidedBalanceChange({
        priorGrossDebit: '100000000',
        priorGrossCredit: '100000000',
        currentGrossDebit: '0',
        currentGrossCredit: '0',
      }),
    ).toBe('settled_zero');

    // Equal aggregate gross (100M -> 100M) with counterparty turnover (partyBalanceChanged = true) => new_balance
    expect(
      classifyTwoSidedBalanceChange({
        priorGrossDebit: '100000000',
        priorGrossCredit: '0',
        currentGrossDebit: '100000000',
        currentGrossCredit: '0',
        partyBalanceChanged: true,
      }),
    ).toBe('new_balance');

    const out = evaluateTbSupportingRollForward({
      month: '2026-07',
      legalEntityId: ENTITY_ID,
      asOfDate: '2026-07-31',
      accounts: [
        {
          // Net is 0, but two offsetting customers owe/prepaid 100M each!
          accountCode: '131',
          priorCumulativeDebit: '0',
          priorCumulativeCredit: '0',
          currentCumulativeDebit: '100000000',
          currentCumulativeCredit: '100000000',
          twoSided: {
            priorGrossDebit: '0',
            priorGrossCredit: '0',
            currentGrossDebit: '100000000',
            currentGrossCredit: '100000000',
            partyBalanceChanged: true,
          },
          evidence: [],
        },
        {
          // Prior: Supplier A Cr 100M; Current: Supplier A Cr 100M + Supplier B Dr 100M advance (net 0)
          accountCode: '331',
          priorCumulativeDebit: '0',
          priorCumulativeCredit: '100000000',
          currentCumulativeDebit: '100000000',
          currentCumulativeCredit: '100000000',
          twoSided: {
            priorGrossDebit: '0',
            priorGrossCredit: '100000000',
            currentGrossDebit: '100000000',
            currentGrossCredit: '100000000',
            partyBalanceChanged: true,
          },
          evidence: [
            {
              id: 'bcr-prior',
              source: 'balance_confirmation_request',
              date: '2026-06-30',
              periodYm: '2026-06',
              reference: 'BCR-331',
              summary: 'Doi chieu NCC A',
              amount: '100000000',
              status: 'confirmed',
              fileId: null,
              filename: null,
            },
          ],
        },
      ],
    });

    const byCode = new Map(out.accounts.map((a) => [a.accountCode, a]));
    expect(byCode.get('131')?.currentClosingNet).toBe('0');
    expect(byCode.get('131')?.balanceChange).toBe('new_balance');
    expect(byCode.get('131')?.folderStatus).toBe('needs_evidence');
    expect(byCode.get('331')?.currentClosingNet).toBe('0');
    expect(byCode.get('331')?.balanceChange).toBe('increased');
    expect(byCode.get('331')?.folderStatus).toBe('needs_new_evidence');
  });
});
