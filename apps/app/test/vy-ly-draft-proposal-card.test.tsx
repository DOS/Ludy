// SPDX-License-Identifier: AGPL-3.0-only
// SSR rendering tests for VyLyDraftProposalCard (#14202, #14214):
// - books-health empty state distinguishes "no unreviewed findings remaining" from "no unusual entries"
//   when unusualReviewedCount > 0, and limits font-mono strictly to GL account codes.
// - bad_debt_and_cash_forecast_pack surfaces non-zero excluded AR balances in VI and EN.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { InboxVyLyDraftPreview } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string; [k: string]: unknown }) => (
    <a href={typeof to === 'string' ? to : '#'} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  client: {},
  queryClient: {},
  errorMessage: (e: unknown) => String(e),
}));
vi.mock('../src/lib/coworker-names.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/lib/coworker-names.ts')>();
  return { ...original, useCoworkerNames: () => original.DEFAULT_COWORKER_NAMES };
});

const { VyLyDraftProposalCard } = await import('../src/components/vy-ly-draft-proposal-card.tsx');

type BooksHealthDraft = Extract<InboxVyLyDraftPreview, { draftType: 'books_health_and_unusual_entries_pack' }>;

function makeBooksHealthDraft(overrides: Partial<BooksHealthDraft> = {}): BooksHealthDraft {
  return {
    draftType: 'books_health_and_unusual_entries_pack',
    legalEntityId: '22222222-2222-4222-8222-222222222222',
    dispatchKey: 'books-health-key-01',
    month: '2026-10',
    asOfDate: '2026-10-31',
    currency: 'VND',
    localizationPack: 'vn',
    hasData: true,
    score: 92,
    band: 'healthy',
    priorityHintCode: 'healthy',
    priorityHintText: 'Books look healthy.',
    receivedPendingReview: 0,
    overdueCount: 0,
    checks: [
      {
        key: 'unmatched_bank_lines',
        count: 0,
        severity: 'ok',
        weightDeducted: 0,
        maxWeight: 20,
        recoverablePoints: 0,
      },
    ],
    unusualMoreHits: 0,
    unusualReviewedCount: 0,
    totalAmount: '0',
    itemCount: 0,
    taintedAiInput: false,
    items: [],
    ...overrides,
  };
}

function renderCard(locale: 'vi' | 'en', draft: InboxVyLyDraftPreview): string {
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <I18nProvider>
        <VyLyDraftProposalCard draft={draft} slug="acme" pending />
      </I18nProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

type BadDebtCashDraft = Extract<InboxVyLyDraftPreview, { draftType: 'bad_debt_and_cash_forecast_pack' }>;

function makeBadDebtCashDraft(overrides: Partial<BadDebtCashDraft> = {}): BadDebtCashDraft {
  return {
    draftType: 'bad_debt_and_cash_forecast_pack',
    legalEntityId: '22222222-2222-4222-8222-222222222222',
    dispatchKey: 'bdc-pack-01',
    asOfDate: '2026-10-31',
    currency: 'VND',
    regime: 'tt133',
    badDebt: {
      expenseAccount: '642',
      provisionAccount: '2293',
      ruleSource: 'Circular 48/2019/TT-BTC Art. 6',
      ruleExpired: false,
      overdueTotal: '0',
      undatedReceivables: '0',
      requiredProvision: '0',
      bookedProvision: '0',
      provisionDifference: '0',
      provisionKind: 'none',
      truncated: false,
      buckets: [],
    },
    cashForecast: {
      openingCash: '50000000',
      day30Balance: '50000000',
      day60Balance: '50000000',
      day90Balance: '50000000',
      lowDate: '2026-11-15',
      lowBalance: '50000000',
      shortfallAmount: '0',
      overdueReceiptsNotCounted: '0',
      unlinkedReceivablesNotCounted: '0',
      includeTaxEstimates: true,
      hasDipAlert: false,
      truncated: false,
      shortfallWeeks: [],
    },
    reviewBrief: null,
    totalAmount: '0',
    itemCount: 0,
    taintedAiInput: false,
    ...overrides,
  };
}

describe('VyLyDraftProposalCard books-health empty state (#14202)', () => {
  it('shows the no-unusual message when there are no items and zero reviewed entries', () => {
    const enHtml = renderCard('en', makeBooksHealthDraft({ items: [], unusualReviewedCount: 0 }));
    expect(enHtml).toContain('No unusual posted entries in this month.');
    expect(enHtml).not.toContain('No unreviewed unusual entries remaining in this month.');
    expect(enHtml).not.toContain('\u2014');
    expect(enHtml).not.toMatch(/Hỏi Ly|Ask Ly/i);

    const viHtml = renderCard('vi', makeBooksHealthDraft({ items: [], unusualReviewedCount: 0 }));
    expect(viHtml).toContain('Không có bút toán bất thường nào trong tháng này.');
    expect(viHtml).not.toContain('Không còn bút toán bất thường nào chưa xem lại trong tháng này.');
    expect(viHtml).not.toContain('\u2014');
    expect(viHtml).not.toMatch(/Hỏi Ly|Ask Ly/i);
  });

  it('distinguishes all-reviewed empty state when unusualReviewedCount > 0', () => {
    const enHtml = renderCard('en', makeBooksHealthDraft({ items: [], unusualReviewedCount: 3 }));
    expect(enHtml).toContain('No unreviewed unusual entries remaining in this month.');
    expect(enHtml).toContain('3 unusual entries already marked reviewed.');
    expect(enHtml).not.toContain('No unusual posted entries in this month.');

    const viHtml = renderCard('vi', makeBooksHealthDraft({ items: [], unusualReviewedCount: 3 }));
    expect(viHtml).toContain('Không còn bút toán bất thường nào chưa xem lại trong tháng này.');
    expect(viHtml).toContain('Đã đánh dấu xem lại 3 bút toán bất thường.');
    expect(viHtml).not.toContain('Không có bút toán bất thường nào trong tháng này.');
  });

  it('applies font-mono only to the GL account code and keeps account name in standard UI font', () => {
    const html = renderCard(
      'vi',
      makeBooksHealthDraft({
        itemCount: 1,
        totalAmount: '6500000',
        items: [
          {
            rule: 'control_manual',
            entryId: '33333333-3333-4333-8333-333333333333',
            entryDate: '2026-10-15',
            sourceKind: 'manual',
            amount: '6500000',
            accountCode: '1111',
            accountName: 'Tiền mặt',
            groupAmount: null,
            usual: null,
            historyCount: null,
            ratio: null,
            direction: null,
            basis: null,
            day: null,
            control: 'receivable',
            otherEntryId: null,
            otherEntryDate: null,
          },
        ],
      }),
    );
    expect(html).toContain('<span class="font-mono">1111</span> - Tiền mặt');
    expect(html).not.toContain('font-mono">1111 - Tiền mặt');
  });
});

describe('VyLyDraftProposalCard bad-debt & cash excluded balances (#14214)', () => {
  it('hides excluded-balance warnings when all three amounts are zero (including decimal zero spellings)', () => {
    const base = makeBadDebtCashDraft();
    const draft = makeBadDebtCashDraft({
      badDebt: { ...base.badDebt, undatedReceivables: '0.00' },
      cashForecast: {
        ...base.cashForecast,
        overdueReceiptsNotCounted: '0.0000',
        unlinkedReceivablesNotCounted: '0',
      },
    });
    for (const locale of ['vi', 'en'] as const) {
      const html = renderCard(locale, draft);
      expect(html).not.toContain('data-testid="vy-ly-bad-debt-undated"');
      expect(html).not.toContain('data-testid="vy-ly-cash-overdue-excluded"');
      expect(html).not.toContain('data-testid="vy-ly-cash-unlinked-excluded"');
      expect(html).not.toContain('\u2014');
      expect(html).not.toMatch(/Hỏi Ly|Ask Ly/i);
    }
  });

  it('surfaces non-zero undatedReceivables, overdueReceiptsNotCounted, and unlinkedReceivablesNotCounted in VI and EN', () => {
    const base = makeBadDebtCashDraft();
    const draft = makeBadDebtCashDraft({
      badDebt: { ...base.badDebt, undatedReceivables: '12500000' },
      cashForecast: {
        ...base.cashForecast,
        overdueReceiptsNotCounted: '4500000',
        unlinkedReceivablesNotCounted: '3200000',
      },
    });

    const viHtml = renderCard('vi', draft);
    expect(viHtml).toContain('data-testid="vy-ly-bad-debt-undated"');
    expect(viHtml).toContain('phải thu chưa gắn hóa đơn (không có hạn), chưa tính vào bảng tuổi nợ và dự phòng.');
    expect(viHtml).toContain('data-testid="vy-ly-cash-overdue-excluded"');
    expect(viHtml).toContain('hóa đơn bán đã quá hạn chưa được tính vào dự báo dòng tiền 13 tuần');
    expect(viHtml).toContain('data-testid="vy-ly-cash-unlinked-excluded"');
    expect(viHtml).toContain('dư nợ phải thu chưa gắn với hóa đơn bán nào chưa được tính vào dự báo dòng tiền 13 tuần');
    expect(viHtml).toContain('12.500.000');
    expect(viHtml).toContain('4.500.000');
    expect(viHtml).toContain('3.200.000');
    expect(viHtml).not.toContain('\u2014');
    expect(viHtml).not.toMatch(/Hỏi Ly|Ask Ly/i);

    const enHtml = renderCard('en', draft);
    expect(enHtml).toContain('data-testid="vy-ly-bad-debt-undated"');
    expect(enHtml).toContain('in receivables has no invoice or due date and is excluded from aging and provision.');
    expect(enHtml).toContain('data-testid="vy-ly-cash-overdue-excluded"');
    expect(enHtml).toContain('in overdue sales invoices is excluded from the 13-week cash forecast');
    expect(enHtml).toContain('data-testid="vy-ly-cash-unlinked-excluded"');
    expect(enHtml).toContain('in receivables not linked to any sales invoice is excluded from the 13-week cash forecast');
    expect(enHtml).toContain('12,500,000');
    expect(enHtml).toContain('4,500,000');
    expect(enHtml).toContain('3,200,000');
    expect(enHtml).not.toContain('\u2014');
    expect(enHtml).not.toMatch(/Hỏi Ly|Ask Ly/i);
  });
});

type CitExpenseDraft = Extract<InboxVyLyDraftPreview, { draftType: 'cit_evidence_and_expense_variance_pack' }>;

function makeCitExpenseDraft(overrides: Partial<CitExpenseDraft> = {}): CitExpenseDraft {
  return {
    draftType: 'cit_evidence_and_expense_variance_pack',
    legalEntityId: '22222222-2222-4222-8222-222222222222',
    dispatchKey: 'cit-exp-pack-01',
    period: '2026-Q3',
    asOfDate: '2026-11-30',
    currency: 'VND',
    regime: 'tt133',
    citEvidence: {
      monthsCovered: ['2026-07', '2026-08', '2026-09'],
      scannedDocumentCount: 10,
      flaggedInvoiceCount: 2,
      completeInvoiceCount: 1,
      pendingReviewInvoiceCount: 0,
      waitingClientInvoiceCount: 0,
      incompleteInvoiceCount: 1,
      totalRequiredItems: 3,
      uploadedItemCount: 2,
      receivedPendingReviewItemCount: 0,
      waitingClientItemCount: 0,
      missingItemCount: 1,
      totalCitExposure: '5000000',
      citRate: '0.2',
      sourceTruncated: false,
      categories: [{ category: 'non_cash_over_threshold', invoiceCount: 1 }],
    },
    expenseVariance: {
      month: '2026-09',
      previousMonth: '2026-08',
      thresholdAmount: '5000000',
      thresholdPercent: '30',
      missingPrevious: false,
      missingAverage: true,
      moreFlagged: 0,
      lines: [
        {
          accountCode: '6422',
          accountName: 'Chi phí quản lý doanh nghiệp',
          amount: '30000000',
          basisAmount: '10000000',
          changeAmount: '20000000',
          percent: '200.0',
          direction: 'up',
          against: 'previous',
          isNew: false,
          vouchers: 2,
        },
      ],
    },
    reviewBrief: null,
    totalAmount: '25000000',
    itemCount: 3,
    taintedAiInput: false,
    ...overrides,
  };
}

describe('VyLyDraftProposalCard CIT evidence & expense variance (#14245)', () => {
  it('renders aggregate CIT categories and expense variance lines with mono GL codes only in VI and EN', () => {
    const viHtml = renderCard('vi', makeCitExpenseDraft());
    expect(viHtml).toContain('Hồ sơ chứng từ chi phí được trừ TNDN (2026-Q3)');
    expect(viHtml).toContain('Không dùng tiền mặt ≥ ngưỡng: 1');
    expect(viHtml).toContain('<span class="font-mono">6422</span> - Chi phí quản lý doanh nghiệp');
    expect(viHtml).toContain('+200.0%');
    expect(viHtml).not.toContain('\u2014');
    expect(viHtml).not.toMatch(/Hỏi Ly|Ask Ly/i);

    const enHtml = renderCard('en', makeCitExpenseDraft());
    expect(enHtml).toContain('CIT deductible expense evidence (2026-Q3)');
    expect(enHtml).toContain('Non-cash &gt;= threshold: 1');
    expect(enHtml).toContain('<span class="font-mono">6422</span> - Chi phí quản lý doanh nghiệp');
    expect(enHtml).toContain('+200.0%');
    expect(enHtml).not.toContain('\u2014');
    expect(enHtml).not.toMatch(/Hỏi Ly|Ask Ly/i);
  });

  it('shows non-VND skip notice and truncated warning instead of clean message', () => {
    const base = makeCitExpenseDraft();
    const nonVndHtml = renderCard(
      'en',
      makeCitExpenseDraft({
        currency: 'USD',
        citEvidence: { ...base.citEvidence, categories: [], scannedDocumentCount: 0, flaggedInvoiceCount: 0, totalCitExposure: '0' },
      }),
    );
    expect(nonVndHtml).toContain('data-testid="vy-ly-cit-skipped-non-vnd"');
    expect(nonVndHtml).toContain('skipped for USD');
    expect(nonVndHtml).not.toContain('No purchase invoices require additional CIT evidence');

    const truncHtml = renderCard(
      'en',
      makeCitExpenseDraft({
        citEvidence: { ...base.citEvidence, categories: [], sourceTruncated: true },
      }),
    );
    expect(truncHtml).toContain('No flagged invoices in the scanned slice');
    expect(truncHtml).not.toContain('No purchase invoices require additional CIT evidence');

    // When both variance comparison bases are missing, never display a false all-clear message.
    const noBasisHtml = renderCard(
      'en',
      makeCitExpenseDraft({
        expenseVariance: {
          ...base.expenseVariance,
          missingPrevious: true,
          missingAverage: true,
          lines: [],
        },
      }),
    );
    expect(noBasisHtml).toContain('data-testid="vy-ly-expense-variance-no-basis"');
    expect(noBasisHtml).not.toContain('No expense accounts exceeded the variance thresholds');

    const partialBasisHtml = renderCard(
      'en',
      makeCitExpenseDraft({
        expenseVariance: {
          ...base.expenseVariance,
          missingPrevious: false,
          missingAverage: true,
          lines: [],
        },
      }),
    );
    expect(partialBasisHtml).toContain('data-testid="vy-ly-expense-variance-partial-basis"');
  });
});

type WcInventoryDraft = Extract<InboxVyLyDraftPreview, { draftType: 'working_capital_and_inventory_health_pack' }>;

function makeWcInventoryDraft(overrides: Partial<WcInventoryDraft> = {}): WcInventoryDraft {
  return {
    draftType: 'working_capital_and_inventory_health_pack',
    legalEntityId: '22222222-2222-4222-8222-222222222222',
    dispatchKey: 'wc-inv-pack-01',
    period: '2026-Q3',
    asOfDate: '2026-09-30',
    currency: 'VND',
    regime: 'tt133',
    workingCapital: {
      periodDays: 92,
      dsoDays: '46',
      dpoDays: '30',
      dioDays: '25',
      netWorkingCapitalGapDays: '16',
      cashConversionCycleDays: '41',
      cccIncludesInventory: true,
      dpoDenominatorSource: 'cogs',
      closingAr: '100000000',
      closingAp: '50000000',
      arOverdueTotal: '40000000',
      arOverdueSharePct: '40',
      apOverdueTotal: '10000000',
      apOverdueSharePct: '20',
      concentration: {
        customerArTop1SharePct: '60',
        customerArTop3SharePct: '90',
        customerArFlagReason: 'both',
        customerArPartyCount: 3,
        customerRevenueTop1SharePct: '55',
        customerRevenueTop3SharePct: '88',
        customerRevenueFlagReason: 'both',
        customerRevenuePartyCount: 3,
        supplierApTop1SharePct: '40',
        supplierApTop3SharePct: '70',
        supplierApFlagReason: 'none',
        supplierApPartyCount: 4,
        anyHighConcentration: true,
      },
      watchlist: {
        totalCount: 2,
        criticalCount: 1,
        marginPressureCount: 1,
        totalOverdue: '40000000',
        truncated: false,
      },
      truncated: false,
    },
    inventoryHealth: {
      costingMethod: 'monthly_weighted_average',
      glInventoryGross: '80000000',
      glInventoryNet: '75000000',
      existingProvision: '5000000',
      negative2294Anomaly: false,
      glSubledgerMismatch: true,
      reconciliationGap156: '1000000',
      waitingShortage1381: '0',
      dioDays: '25',
      positiveSkuCount: 4,
      positiveStockValue: '79000000',
      slowDeadTotalCount: 2,
      slowDeadTotalValue: '15000000',
      stagnantAndDeadValue: '12000000',
      dead180PlusValue: '8000000',
      neverSoldCount: 1,
      neverSoldValue: '8000000',
      slow6089Count: 0,
      slow6089Value: '0',
      stagnant90179Count: 1,
      stagnant90179Value: '4000000',
      dead180PlusCount: 1,
      cogsHealthStatus: 'warning',
      negativeStockCount: 0,
      unpricedCount: 0,
      estimatedUnderstatedCogs: '0',
      unpostedProvisionalCogs: '0',
      unclosedMonthCount: 0,
      provision: {
        legalCitationId: 'vn/tt/48-2019-btc/art-4',
        proposalTag: '[DPHTK:2026-09-30]',
        hasPendingProposal: true,
        expenseAccount: '632',
        provisionAccount: '2294',
        existingBalance: '5000000',
        stagnantAndDeadValue: '12000000',
        dead180PlusValue: '8000000',
        readyForProposal: false,
        periodLockedForAsOf: false,
        hasNegativeStock: false,
        hasUnpricedMoves: false,
        hasUnclosedPriorPeriods: false,
        hasWaitingShortage1381: false,
        negative2294Anomaly: false,
      },
      itemsScanned: 4,
      itemsTruncated: false,
    },
    reviewBrief: null,
    totalAmount: '55000000',
    itemCount: 4,
    taintedAiInput: false,
    ...overrides,
  };
}

describe('VyLyDraftProposalCard working capital & inventory health (#14273)', () => {
  it('renders DSO/DPO/DIO/CCC, top-3 concentration, watchlist, and [DPHTK:] provision totals in VI and EN', () => {
    const viHtml = renderCard('vi', makeWcInventoryDraft());
    expect(viHtml).toContain('Vốn lưu động &amp; mức độ tập trung (2026-Q3)');
    expect(viHtml).toContain('46d');
    expect(viHtml).toContain('30d');
    expect(viHtml).toContain('90%');
    expect(viHtml).toContain('[DPHTK:2026-09-30]');
    expect(viHtml).toContain('2294');
    expect(viHtml).toContain('Lệch sổ cái');
    expect(viHtml).toContain('Có nháp dự phòng chờ duyệt');
    expect(viHtml).toContain('/$slug/accounting');
    expect(viHtml).toContain('/$slug/stock');
    expect(viHtml).not.toContain('\u2014');
    expect(viHtml).not.toMatch(/Hỏi Ly|Ask Ly/i);

    const enHtml = renderCard('en', makeWcInventoryDraft());
    expect(enHtml).toContain('Working capital &amp; concentration (2026-Q3)');
    expect(enHtml).toContain('High concentration');
    expect(enHtml).toContain('GL mismatch');
    expect(enHtml).toContain('Pending provision draft');
    expect(enHtml).not.toContain('\u2014');
    expect(enHtml).not.toMatch(/Hỏi Ly|Ask Ly/i);

    // DIO tile uses workingCapital.dioDays so it stays consistent with CCC (151-157 vs 152/153/155/156).
    const base = makeWcInventoryDraft();
    const mismatchDioHtml = renderCard(
      'en',
      makeWcInventoryDraft({
        workingCapital: { ...base.workingCapital, dioDays: '25', cashConversionCycleDays: '41' },
        inventoryHealth: { ...base.inventoryHealth, dioDays: '19' },
      }),
    );
    expect(mismatchDioHtml).toContain('25d');
    expect(mismatchDioHtml).not.toContain('19d');
  });
});

type TaxFilingDraft = Extract<InboxVyLyDraftPreview, { draftType: 'tax_filing_and_purchase_reconcile_pack' }>;

function makeTaxFilingDraft(overrides: Partial<TaxFilingDraft> = {}): TaxFilingDraft {
  return {
    draftType: 'tax_filing_and_purchase_reconcile_pack',
    legalEntityId: '22222222-2222-4222-8222-222222222222',
    dispatchKey: 'tax-filing-pack-01',
    period: '2026-Q4',
    citQuarter: '2026-Q4',
    asOfDate: '2026-12-31',
    currency: 'VND',
    localizationPack: 'vn',
    regime: 'tt133',
    vnTaxScanSkipped: false,
    missingInvoices: {
      skippedReason: null,
      periodsScanned: 4,
      periodsSkippedTooLarge: 0,
      listDoneCount: 2,
      missingCount: 3,
      missingTotal: '11000000',
      missingTotalUnknownCount: 1,
    },
    citEstimate: {
      skippedReason: null,
      quarterEnded: true,
      profitYtd: '50000000',
      profitQuarter: '20000000',
      ratePercent: '20',
      estimateYtd: '10000000',
      estimateQuarter: '4000000',
      booked3334YearCredit: '2000000',
      booked3334Balance: '2000000',
      priorYearTrueUps: '0',
      toBook: '8000000',
    },
    fct: {
      skippedReason: null,
      draftCount: 1,
      postedCount: 1,
      voidedCount: 0,
      assessedTaxTotal: '1500000',
      assessedCitTotal: '750000',
      assessedVatTotal: '750000',
      unassessedCandidateCount: 2,
      unassessedCandidateTotal: '25000000',
      filingStatus: 'not_filed',
    },
    receipts: {
      storedKindCount: 2,
      totalKindCount: 7,
      statuses: [
        { returnKind: 'vat_01_gtgt', basisPeriod: '2026-Q4', status: 'receipt_stored', receiptCount: 1, latestSubmittedOn: '2027-01-20' },
        { returnKind: 'vat_01_cnkd', basisPeriod: '2026-Q4', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
        { returnKind: 'pit_05_kk', basisPeriod: '2026-Q4', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
        { returnKind: 'pit_05_qtt', basisPeriod: '2026', status: 'receipt_stored', receiptCount: 1, latestSubmittedOn: '2027-03-15' },
        { returnKind: 'cit_03_tndn', basisPeriod: '2026', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
        { returnKind: 'fs_annual', basisPeriod: '2026', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
        { returnKind: 'fct_01_ntnn', basisPeriod: '2026-Q4', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
      ],
    },
    reviewBrief: null,
    totalAmount: '45500000',
    itemCount: 7,
    taintedAiInput: false,
    ...overrides,
  };
}

describe('VyLyDraftProposalCard tax filing & purchase reconcile (#14299)', () => {
  it('renders missing portal invoices, CIT estimate vs TK 3334, FCT exposure, and all 7 return_kind receipt statuses in VI and EN', () => {
    const viHtml = renderCard('vi', makeTaxFilingDraft());
    expect(viHtml).toContain('vy-ly-tax-filing-section');
    expect(viHtml).toContain('2026-Q4');
    expect(viHtml).toContain('GTGT 01/GTGT');
    expect(viHtml).toContain('Hộ kinh doanh 01/CNKD');
    expect(viHtml).toContain('Thuế nhà thầu 01/NTNN');
    expect(viHtml).toContain('Đã lưu biên nhận');
    expect(viHtml).toContain('/$slug/portal-invoices');
    expect(viHtml).toContain('/$slug/accounting/fct');
    expect(viHtml).toContain('/$slug/accounting/tax-calendar');
    expect(viHtml).not.toContain('\u2014');
    expect(viHtml).not.toMatch(/Hỏi Ly|Ask Ly/i);

    const enHtml = renderCard('en', makeTaxFilingDraft());
    expect(enHtml).toContain('Missing portal purchase invoices (2026-Q4)');
    expect(enHtml).toContain('Receipt stored');
    expect(enHtml).toContain('FCT 01/NTNN');
    expect(enHtml).not.toContain('\u2014');
    expect(enHtml).not.toMatch(/Hỏi Ly|Ask Ly/i);

    const householdHtml = renderCard(
      'vi',
      makeTaxFilingDraft({
        citEstimate: {
          skippedReason: 'household',
          quarterEnded: null,
          profitYtd: null,
          profitQuarter: null,
          ratePercent: null,
          estimateYtd: null,
          estimateQuarter: null,
          booked3334YearCredit: null,
          booked3334Balance: null,
          priorYearTrueUps: null,
          toBook: null,
        },
      }),
    );
    expect(householdHtml).toContain('Bỏ qua (hộ kinh doanh)');
  });
});

type CloseIntelDraft = Extract<InboxVyLyDraftPreview, { draftType: 'close_intelligence_and_cap_guard_pack' }>;

function makeCloseIntelDraft(overrides: Partial<CloseIntelDraft> = {}): CloseIntelDraft {
  return {
    draftType: 'close_intelligence_and_cap_guard_pack',
    legalEntityId: '22222222-2222-4222-8222-222222222222',
    dispatchKey: 'ci-pack-0001',
    month: '2026-11',
    asOfDate: '2026-11-30',
    currency: 'VND',
    localizationPack: 'vn',
    regime: 'tt99',
    varianceMemo: {
      status: 'ok',
      hasData: true,
      skippedReason: null,
      materialCount: 1,
      moderateCount: 1,
      alignedCount: 2,
      zeroBaselineCount: 0,
      missingSourceCount: 0,
      totalCount: 4,
      maxAbsDeltaAmount: '12000000',
      flaggedItems: [
        {
          lineKey: 'vat_output',
          category: 'vat_output',
          materiality: 'material',
          sourceStatus: 'compared',
          taxOrBaselineAmount: '10000000',
          glOrCurrentAmount: '22000000',
          deltaAmount: '12000000',
          deltaPct: '120',
        },
        {
          lineKey: 'mom_revenue',
          category: 'flux_mom',
          materiality: 'material',
          sourceStatus: 'compared',
          taxOrBaselineAmount: '80000000',
          glOrCurrentAmount: '100000000',
          deltaAmount: '20000000',
          deltaPct: '25',
        },
        {
          lineKey: 'mom_expense',
          category: 'flux_mom',
          materiality: 'moderate',
          sourceStatus: 'compared',
          taxOrBaselineAmount: '55000000',
          glOrCurrentAmount: '60000000',
          deltaAmount: '5000000',
          deltaPct: '9.09',
        },
      ],
    },
    cashflowTaxTrends: {
      status: 'ok',
      hasData: true,
      lookbackMonths: 6,
      windowStartPeriod: '2026-06',
      windowEndPeriod: '2026-11',
      periodsInWindow: 6,
      periodsWithData: 3,
      highCount: 1,
      mediumCount: 0,
      lowCount: 1,
      totalAlertCount: 2,
      maxNegativeNetStreak: 2,
      currentNegativeNetStreak: 1,
      latestEndingCash: '50000000',
      totalNetCashflow: '-15000000',
      totalVatPayable: '10000000',
      latestDsoDays: '45.2',
      latestDpoDays: '30.5',
      alertCodes: ['NEGATIVE_ENDING_CASH'],
    },
    closeSummary: {
      dataCompleteness: 'partial',
      skippedReason: null,
      revenueTotal: '100000000',
      otherIncomeTotal: '0',
      cogsOrExpenseTotal: '60000000',
      interimProfitLoss: '40000000',
      vatPayable: '5000000',
      vatCreditCarriedForward: '0',
      pitPayable: '0',
      citPayable: '8000000',
      fctPayable: '0',
      totalTaxPayable: '13000000',
      periodLocked: false,
      riskBand: 'needs_review',
      hardBlockers: 0,
      highCount: 0,
      mediumCount: 1,
      filingStatus: 'not_filed',
      missingSourceCount: 1,
      internalWarningCount: 1,
      draftSha256: 'b'.repeat(64),
    },
    capitalizationGuard: {
      totalCandidates: 1,
      tscdCount: 1,
      prepaidCount: 0,
      totalAtRisk: '45000000',
      tscdExposure: '45000000',
      prepaidExposure: '0',
      tscdThreshold: '30000000',
      prepaidMinThreshold: '10000000',
      truncated: false,
    },
    tbRollForward: {
      trackedAccountCount: 7,
      completeCount: 0,
      carriedForwardCount: 0,
      needsEvidenceCount: 1,
      needsNewEvidenceCount: 0,
      partialSettlementCheckCount: 0,
      settledCount: 0,
      noBalanceCount: 6,
      attentionRequiredCount: 1,
      totalEvidenceCount: 0,
      anyTruncated: false,
      attentionAccounts: [
        {
          accountCode: '131',
          displayAccountCode: '131',
          folderStatus: 'needs_evidence',
          balanceChange: 'new_balance',
          currentClosingNet: '100000000',
          deltaNet: '100000000',
        },
      ],
    },
    stockClose1381: {
      balance1381: '2500000',
      applies: true,
    },
    reviewBrief: null,
    totalAmount: '59500000',
    itemCount: 5,
    taintedAiInput: false,
    ...overrides,
  };
}

describe('VyLyDraftProposalCard close intelligence & cap guard (#14335)', () => {
  it('renders variance memo, trends, close summary, cap guard, TB roll-forward, and 1381 warning in VI and EN', () => {
    const viHtml = renderCard('vi', makeCloseIntelDraft());
    expect(viHtml).toContain('vy-ly-close-intel-section');
    expect(viHtml).toContain('vy-ly-close-intel-1381-warning');
    expect(viHtml).toContain('vy-ly-close-intel-flagged-items');
    expect(viHtml).toContain('vy-ly-close-intel-alert-codes');
    expect(viHtml).toContain('GTGT đầu ra');
    expect(viHtml).toContain('Doanh thu thuần (MoM)');
    expect(viHtml).toContain('Giá vốn &amp; chi phí (MoM)');
    expect(viHtml).toContain('Số dư tiền cuối kỳ âm');
    expect(viHtml).toContain('2026-11');
    expect(viHtml).toContain('/$slug/accounting/month-end');
    expect(viHtml).toContain('/$slug/fixed-assets');
    expect(viHtml).toContain('/$slug/stock');
    expect(viHtml).not.toContain('\u2014');
    expect(viHtml).not.toMatch(/Hỏi Ly|Ask Ly/i);

    const enHtml = renderCard('en', makeCloseIntelDraft());
    expect(enHtml).toContain('Circular 99 account 1381 shortage warning');
    expect(enHtml).toContain('Output VAT');
    expect(enHtml).toContain('Net revenue (MoM)');
    expect(enHtml).toContain('COGS &amp; expenses (MoM)');
    expect(enHtml).toContain('Negative ending cash');
    expect(enHtml).toContain('Cashflow &amp; tax trends (6m)');
    expect(enHtml).toContain('Executive close summary draft');
    expect(enHtml).not.toContain('\u2014');
    expect(enHtml).not.toMatch(/Hỏi Ly|Ask Ly/i);

    const no1381Html = renderCard(
      'en',
      makeCloseIntelDraft({ stockClose1381: { balance1381: '0', applies: false } }),
    );
    expect(no1381Html).not.toContain('vy-ly-close-intel-1381-warning');
  });
});

type ReconcileSyncDraft = Extract<InboxVyLyDraftPreview, { draftType: 'reconciliation_requests_and_sync_health_pack' }>;

function makeReconcileSyncDraft(overrides: Partial<ReconcileSyncDraft> = {}): ReconcileSyncDraft {
  return {
    draftType: 'reconciliation_requests_and_sync_health_pack',
    legalEntityId: '11111111-1111-4111-8111-111111111111',
    dispatchKey: 'rs-pack-ui-001',
    asOfDate: '2026-12-31',
    currency: 'VND',
    localizationPack: 'vn',
    regime: 'tt99',
    balanceConfirmations: {
      totalCount: 4,
      draftCount: 1,
      sentCount: 1,
      viewedCount: 1,
      confirmedCount: 0,
      disputedCount: 1,
      cancelledCount: 0,
      triageNoneCount: 3,
      triagePendingCount: 1,
      triageCompletedCount: 0,
      triageFailedCount: 0,
      agedOver7dCount: 2,
    },
    documentRequests: {
      totalCount: 2,
      openCount: 1,
      overdueCount: 1,
      reminderDueCount: 1,
      completedCount: 1,
      cancelledCount: 0,
      totalItemCount: 3,
      pendingItemCount: 1,
      receivedPendingReviewCount: 1,
      matchedItemCount: 1,
      waivedItemCount: 0,
    },
    einvoiceNotices: {
      applies: true,
      totalCount: 2,
      pendingAnyCount: 1,
      buyerNoticeTodoCount: 1,
      formTodoCount: 1,
      completedCount: 1,
    },
    misaAmisSync: {
      totalCount: 5,
      queuedCount: 1,
      sendingCount: 0,
      sentCount: 1,
      acceptedCount: 1,
      refusedCount: 1,
      ambiguousCount: 1,
      failedCount: 0,
      agedAmbiguousOver3dCount: 1,
    },
    reviewBrief: null,
    totalAmount: '0',
    itemCount: 7,
    taintedAiInput: false,
    ...overrides,
  };
}

describe('VyLyDraftProposalCard reconciliation requests & sync health (#14413)', () => {
  it('renders all 4 sections in VI/EN for VN org and hides VN-only 04/SS-HDDT on global pack', () => {
    const viHtml = renderCard('vi', makeReconcileSyncDraft());
    expect(viHtml).toContain('vy-ly-reconcile-sync-section');
    expect(viHtml).toContain('vy-ly-reconcile-sync-einvoice-section');
    expect(viHtml).toContain('/$slug/customers');
    expect(viHtml).toContain('/$slug/vendors');
    expect(viHtml).toContain('Mở Nhà cung cấp');
    expect(viHtml).toContain('/$slug/bank');
    expect(viHtml).toContain('/$slug/sales-invoices');
    expect(viHtml).toContain('/$slug/settings/connections');
    expect(viHtml).not.toContain('\u2014');
    expect(viHtml).not.toMatch(/Hỏi Ly|Ask Ly/i);

    const enHtml = renderCard('en', makeReconcileSyncDraft());
    expect(enHtml).toContain('Balance confirmations');
    expect(enHtml).toContain('Bank-line document requests');
    expect(enHtml).toContain('Form 04/SS-HDDT notices (VN)');
    expect(enHtml).toContain('MISA AMIS sync health');
    expect(enHtml).toContain('/$slug/vendors');
    expect(enHtml).toContain('Open Vendors');
    expect(enHtml).not.toContain('\u2014');
    expect(enHtml).not.toMatch(/Hỏi Ly|Ask Ly/i);

    const globalHtml = renderCard(
      'en',
      makeReconcileSyncDraft({
        currency: 'USD',
        localizationPack: 'global',
        regime: 'us_gaap',
        einvoiceNotices: {
          applies: false,
          totalCount: 0,
          pendingAnyCount: 0,
          buyerNoticeTodoCount: 0,
          formTodoCount: 0,
          completedCount: 0,
        },
      }),
    );
    expect(globalHtml).toContain('vy-ly-reconcile-sync-section');
    expect(globalHtml).toContain('/$slug/vendors');
    expect(globalHtml).not.toContain('vy-ly-reconcile-sync-einvoice-section');
    expect(globalHtml).not.toContain('/$slug/sales-invoices');
    expect(globalHtml).not.toContain('\u2014');
    expect(globalHtml).not.toMatch(/Hỏi Ly|Ask Ly/i);
  });
});
