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
