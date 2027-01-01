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
