// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 64 (#8193):
// - Pure deterministic renewal & addendum commercial terms comparator (Decimal arithmetic, continuity, deposit bank alert, installments, milestones)
// - VN/EN change brief formatting (zero em/en dashes)
// - RenewalComparisonTable & RenewalTermsCompareCard SSR rendering (root hidden vs follow-up hydrated, 44px touch targets)
// - VI/EN i18n parity for sign.renewalCompare
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  compareRenewalCommercialTerms,
  formatCompareMoneyDisplay,
  formatRenewalChangeBrief,
  type RenewalChangeBriefLabels,
  type RenewalCompareSnapshot,
  type RenewalComparisonReport,
} from '../src/lib/sign-renewal-compare.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (path: string) => path,
  normalizeApiBase: (raw: string | undefined) => (raw ?? '').trim(),
  serverOrigin: () => 'http://localhost',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC(),
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog-root' }, children) : null,
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

const { RenewalComparisonTable, RenewalTermsCompareCard } = await import(
  '../src/components/sign/renewal-terms-compare-card.tsx'
);
import type { RenewalTermsCompareCardProps } from '../src/components/sign/renewal-terms-compare-card.tsx';

function renderLocale(
  node: ReactNode,
  locale: 'vi' | 'en' = 'vi',
  queryClient = new QueryClient(),
): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function collectLeafEntries(
  obj: Record<string, unknown>,
  prefix = '',
): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out.push([next, v]);
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectLeafEntries(v as Record<string, unknown>, next));
    }
  }
  return out.sort(([a], [b]) => a.localeCompare(b));
}

function makeSnapshot(overrides: Partial<RenewalCompareSnapshot> = {}): RenewalCompareSnapshot {
  return {
    envelope: {
      id: '01900000-0000-7000-8000-000000000001',
      title: 'Hợp đồng dịch vụ 2026',
      relationshipKind: null,
      status: 'completed',
    },
    obligation: null,
    deposit: null,
    installments: [],
    ...overrides,
  };
}

describe('eSign Slice 64: compareRenewalCommercialTerms pure engine (#8193)', () => {
  it('computes exact Decimal contract value delta and percent change without float drift', () => {
    const parent = makeSnapshot({
      obligation: {
        contractValue: '10000000.50',
        currency: 'VND',
      },
    });
    const current = makeSnapshot({
      envelope: {
        id: '01900000-0000-7000-8000-000000000002',
        title: 'Gia hạn hợp đồng 2027',
        relationshipKind: 'renewal',
      },
      obligation: {
        contractValue: '12500000.75',
        currency: 'VND',
      },
    });

    const report = compareRenewalCommercialTerms(parent, current);
    expect(report.contractValue.delta).toBe('+2500000.25');
    expect(report.contractValue.percentChange).toBe('+25.0%');
    expect(report.contractValue.currencyChanged).toBe(false);
    expect(report.contractValue.direction).toBe('increase');
    expect(report.contractValue.changed).toBe(true);
    expect(report.summary.alerts).toContain('value_increased');
    expect(report.summary.changedCount).toBe(1);

    // Classic IEEE 754 drift trap: 0.3 - 0.1 must be exact +0.2, not 0.19999999999999998.
    const driftReport = compareRenewalCommercialTerms(
      makeSnapshot({ obligation: { contractValue: '0.1', currency: 'USD' } }),
      makeSnapshot({ obligation: { contractValue: '0.3', currency: 'USD' } }),
    );
    expect(driftReport.contractValue.delta).toBe('+0.2');
    expect(driftReport.contractValue.percentChange).toBe('+200.0%');

    // Decrease check
    const decreaseReport = compareRenewalCommercialTerms(
      makeSnapshot({ obligation: { contractValue: '10000000', currency: 'VND' } }),
      makeSnapshot({ obligation: { contractValue: '9500000', currency: 'VND' } }),
    );
    expect(decreaseReport.contractValue.delta).toBe('-500000');
    expect(decreaseReport.contractValue.percentChange).toBe('-5.0%');
    expect(decreaseReport.contractValue.direction).toBe('decrease');
    expect(decreaseReport.summary.alerts).toContain('value_decreased');
  });

  it('flags currency change and omits cross-currency delta', () => {
    const report = compareRenewalCommercialTerms(
      makeSnapshot({ obligation: { contractValue: '25000000', currency: 'VND' } }),
      makeSnapshot({ obligation: { contractValue: '1000', currency: 'USD' } }),
    );
    expect(report.contractValue.currencyChanged).toBe(true);
    expect(report.contractValue.delta).toBeNull();
    expect(report.contractValue.percentChange).toBeNull();
    expect(report.contractValue.direction).toBe('currency_changed');
    expect(report.summary.alerts).toContain('currency_changed');
    expect(report.summary.alertCount).toBe(1);
  });

  it('classifies term coverage continuity: contiguous (+0d/+1d), gap (>1d), overlap (<0d), and unknown', () => {
    // Contiguous (+1 day)
    const contiguousNextDay = compareRenewalCommercialTerms(
      makeSnapshot({
        obligation: { effectiveDate: '2026-01-01', expiryDate: '2026-12-31' },
      }),
      makeSnapshot({
        obligation: { effectiveDate: '2027-01-01', expiryDate: '2027-12-31' },
      }),
    );
    expect(contiguousNextDay.term.continuity).toBe('contiguous');
    expect(contiguousNextDay.term.gapDays).toBe(0);
    expect(contiguousNextDay.term.overlapDays).toBe(0);
    expect(contiguousNextDay.term.parentDurationDays).toBe(364);
    expect(contiguousNextDay.term.currentDurationDays).toBe(364);
    expect(contiguousNextDay.term.durationDeltaDays).toBe(0);
    expect(contiguousNextDay.summary.alerts).not.toContain('coverage_gap');
    expect(contiguousNextDay.summary.alerts).not.toContain('coverage_overlap');

    // Contiguous (same day)
    const contiguousSameDay = compareRenewalCommercialTerms(
      makeSnapshot({
        obligation: { effectiveDate: '2026-01-01', expiryDate: '2026-12-31' },
      }),
      makeSnapshot({
        obligation: { effectiveDate: '2026-12-31', expiryDate: '2027-12-31' },
      }),
    );
    expect(contiguousSameDay.term.continuity).toBe('contiguous');

    // Gap (>1 day: Dec 31 -> Jan 6 has 5 uncovered days Jan 1..5)
    const gapReport = compareRenewalCommercialTerms(
      makeSnapshot({
        obligation: { effectiveDate: '2026-01-01', expiryDate: '2026-12-31' },
      }),
      makeSnapshot({
        obligation: { effectiveDate: '2027-01-06', expiryDate: '2028-01-05' },
      }),
    );
    expect(gapReport.term.continuity).toBe('gap');
    expect(gapReport.term.gapDays).toBe(5);
    expect(gapReport.summary.alerts).toContain('coverage_gap');

    // Overlap (<0 days: Dec 31 -> Dec 21 overlaps 10 days)
    const overlapReport = compareRenewalCommercialTerms(
      makeSnapshot({
        obligation: { effectiveDate: '2026-01-01', expiryDate: '2026-12-31' },
      }),
      makeSnapshot({
        obligation: { effectiveDate: '2026-12-21', expiryDate: '2027-12-20' },
      }),
    );
    expect(overlapReport.term.continuity).toBe('overlap');
    expect(overlapReport.term.overlapDays).toBe(10);
    expect(overlapReport.summary.alerts).toContain('coverage_overlap');

    // Unknown when dates missing
    const unknownReport = compareRenewalCommercialTerms(makeSnapshot(), makeSnapshot());
    expect(unknownReport.term.continuity).toBe('unknown');
    expect(unknownReport.summary.hasAnyData).toBe(false);
  });

  it('diffs renewal notice days, autoRenew toggle, deposit amount, dueDays, and bank account change alert', () => {
    const report = compareRenewalCommercialTerms(
      makeSnapshot({
        obligation: { renewalNoticeDays: 30, autoRenew: false },
        deposit: {
          amountMode: 'fixed',
          amount: '5000000',
          currency: 'VND',
          dueDays: 5,
          snapshotBankCode: '970436',
          snapshotBankName: 'Vietcombank',
          snapshotAccountNumber: '0123456789',
          snapshotAccountHolder: 'CONG TY SAO MAI',
        },
      }),
      makeSnapshot({
        obligation: { renewalNoticeDays: 45, autoRenew: true },
        deposit: {
          amountMode: 'fixed',
          amount: '6500000',
          currency: 'VND',
          dueDays: 3,
          snapshotBankCode: '970407',
          snapshotBankName: 'Techcombank',
          snapshotAccountNumber: '190333444555',
          snapshotAccountHolder: 'CONG TY SAO MAI',
        },
      }),
    );

    expect(report.renewalRules.noticeDaysDelta).toBe(15);
    expect(report.renewalRules.autoRenewChanged).toBe(true);
    expect(report.renewalRules.changed).toBe(true);

    expect(report.deposit.amountDelta).toBe('+1500000');
    expect(report.deposit.percentChange).toBe('+30.0%');
    expect(report.deposit.dueDaysDelta).toBe(-2);
    expect(report.deposit.bankAccountChanged).toBe(true);
    expect(report.summary.alerts).toContain('bank_account_changed');

    // Same bank account with spacing/case difference must NOT trigger false alert
    const sameBank = compareRenewalCommercialTerms(
      makeSnapshot({
        deposit: {
          amount: '5000000',
          currency: 'VND',
          snapshotBankCode: '970436',
          snapshotAccountNumber: '0123 456 789',
          snapshotAccountHolder: '  Cong Ty Sao Mai ',
        },
      }),
      makeSnapshot({
        deposit: {
          amount: '5000000',
          currency: 'VND',
          snapshotBankCode: '970436',
          snapshotAccountNumber: '0123456789',
          snapshotAccountHolder: 'CONG TY SAO MAI',
        },
      }),
    );
    expect(sameBank.deposit.bankAccountChanged).toBe(false);
    expect(sameBank.deposit.changed).toBe(false);
  });

  it('diffs installment schedule counts, exact Decimal totals, and due-date shifts', () => {
    const report = compareRenewalCommercialTerms(
      makeSnapshot({
        installments: [
          { seq: 1, label: 'Đợt 1', amount: '5000000.25', currency: 'VND', dueDate: '2026-01-10' },
          { seq: 2, label: 'Đợt 2', amount: '5000000.25', currency: 'VND', dueDate: '2026-06-10' },
        ],
      }),
      makeSnapshot({
        installments: [
          { seq: 1, label: 'Đợt 1', amount: '4000000.50', currency: 'VND', dueDate: '2027-01-10' },
          { seq: 2, label: 'Đợt 2', amount: '4000000.25', currency: 'VND', dueDate: '2027-05-10' },
          { seq: 3, label: 'Đợt 3', amount: '4500000.00', currency: 'VND', dueDate: '2027-09-10' },
        ],
      }),
    );

    expect(report.installments.parentCount).toBe(2);
    expect(report.installments.currentCount).toBe(3);
    expect(report.installments.countDelta).toBe(1);
    expect(report.installments.parentTotal).toBe('10000000.5');
    expect(report.installments.currentTotal).toBe('12500000.75');
    expect(report.installments.totalDelta).toBe('+2500000.25');
    expect(report.installments.percentChange).toBe('+25.0%');
    expect(report.installments.firstDueShiftDays).toBe(365);
    expect(report.installments.lastDueShiftDays).toBe(457);
    expect(report.installments.changed).toBe(true);
  });

  it('includes negative installment adjustments honestly in totals, detects mixed currencies without summing them, and reports all currency changes', () => {
    // 1. Signed credit/refund installment adjustment must reflect in totalDec consistently with count
    const creditReport = compareRenewalCommercialTerms(
      makeSnapshot({
        installments: [
          { seq: 1, label: 'Đợt 1', amount: '10000000', currency: 'VND', dueDate: '2026-01-10' },
        ],
      }),
      makeSnapshot({
        installments: [
          { seq: 1, label: 'Đợt 1', amount: '10000000', currency: 'VND', dueDate: '2027-01-10' },
          { seq: 2, label: 'Hoàn chiết khấu', amount: '-1500000.50', currency: 'VND', dueDate: '2027-02-10' },
        ],
      }),
    );
    expect(creditReport.installments.currentCount).toBe(2);
    expect(creditReport.installments.currentTotal).toBe('8499999.5');
    expect(creditReport.installments.totalDelta).toBe('-1500000.5');

    // 2. Mixed-currency installment schedule must never sum VND + USD together
    const mixedReport = compareRenewalCommercialTerms(
      makeSnapshot({
        installments: [
          { seq: 1, label: 'Đợt 1', amount: '10000000', currency: 'VND' },
        ],
      }),
      makeSnapshot({
        installments: [
          { seq: 1, label: 'Đợt 1', amount: '10000000', currency: 'VND' },
          { seq: 2, label: 'Đợt 2', amount: '500', currency: 'USD' },
        ],
      }),
    );
    expect(mixedReport.installments.currentMixedCurrency).toBe(true);
    expect(mixedReport.installments.mixedCurrency).toBe(true);
    expect(mixedReport.installments.currentTotal).toBeNull();
    expect(mixedReport.installments.totalDelta).toBeNull();
    expect(mixedReport.installments.currencyChanged).toBe(true);
    expect(mixedReport.summary.alerts).toContain('currency_changed');

    // 3. Multiple dimensions changing currency must ALL appear in the brief alerts
    const multiCurReport = compareRenewalCommercialTerms(
      makeSnapshot({
        obligation: { contractValue: '10000000', currency: 'VND' },
        deposit: { amount: '2000000', currency: 'VND' },
        installments: [{ label: 'Đợt 1', amount: '500', currency: 'USD' }],
      }),
      makeSnapshot({
        obligation: { contractValue: '400', currency: 'USD' },
        deposit: { amount: '100', currency: 'EUR' },
        installments: [{ label: 'Đợt 1', amount: '12000000', currency: 'VND' }],
      }),
    );
    const brief = formatRenewalChangeBrief(multiCurReport, 'en');
    expect(brief).toContain('Contract value: Currency changed (VND -> USD)');
    expect(brief).toContain('Deposit: Currency changed (VND -> EUR)');
    expect(brief).toContain('Installments: Currency changed (USD -> VND)');
  });

  it('diffs obligation milestones into added, removed, dateChanged, and unchanged', () => {
    const report = compareRenewalCommercialTerms(
      makeSnapshot({
        obligation: {
          obligations: [
            { id: '1', title: 'Bàn giao thiết kế', dueDate: '2026-02-01' },
            { id: '2', title: 'Nghiệm thu giai đoạn 1', dueDate: '2026-04-01' },
            { id: '3', title: 'Báo cáo quý 1', dueDate: '2026-03-31' },
          ],
        },
      }),
      makeSnapshot({
        obligation: {
          obligations: [
            { id: 'a', title: '  bàn giao   thiết kế ', dueDate: '2026-02-01' },
            { id: 'b', title: 'Nghiệm thu giai đoạn 1', dueDate: '2026-04-16' },
            { id: 'c', title: 'Bảo trì định kỳ', dueDate: '2026-07-01' },
          ],
        },
      }),
    );

    expect(report.milestones.unchanged).toHaveLength(1);
    expect(report.milestones.dateChanged).toHaveLength(1);
    expect(report.milestones.dateChanged[0]!.deltaDays).toBe(15);
    expect(report.milestones.added.map((m) => m.title)).toEqual(['Bảo trì định kỳ']);
    expect(report.milestones.removed.map((m) => m.title)).toEqual(['Báo cáo quý 1']);
    expect(report.milestones.changed).toBe(true);
  });

  it('formats crisp VI and EN plain-text change briefs with zero em/en dashes', () => {
    const report = compareRenewalCommercialTerms(
      makeSnapshot({
        envelope: { id: 'p1', title: 'HĐ thuê VP 2026' },
        obligation: {
          contractValue: '20000000',
          currency: 'VND',
          effectiveDate: '2026-01-01',
          expiryDate: '2026-12-31',
          renewalNoticeDays: 30,
          autoRenew: false,
          obligations: [{ title: 'Bàn giao mặt bằng', dueDate: '2026-01-05' }],
        },
        deposit: {
          amount: '40000000',
          currency: 'VND',
          dueDays: 5,
          snapshotBankCode: '970436',
          snapshotAccountNumber: '0011223344',
          snapshotAccountHolder: 'CONG TY A',
        },
        installments: [{ label: 'Kỳ 1', amount: '20000000', currency: 'VND', dueDate: '2026-01-10' }],
      }),
      makeSnapshot({
        envelope: { id: 'c1', title: 'Gia hạn HĐ thuê VP 2027', relationshipKind: 'renewal' },
        obligation: {
          contractValue: '22000000',
          currency: 'VND',
          effectiveDate: '2027-01-05',
          expiryDate: '2028-01-04',
          renewalNoticeDays: 45,
          autoRenew: true,
          obligations: [
            { title: 'Bàn giao mặt bằng', dueDate: '2027-01-05' },
            { title: 'Kiểm tra PCCC', dueDate: '2027-02-01' },
          ],
        },
        deposit: {
          amount: '44000000',
          currency: 'VND',
          dueDays: 3,
          snapshotBankCode: '970407',
          snapshotAccountNumber: '9988776655',
          snapshotAccountHolder: 'CONG TY A',
        },
        installments: [
          { label: 'Kỳ 1', amount: '11000000', currency: 'VND', dueDate: '2027-01-10' },
          { label: 'Kỳ 2', amount: '11000000', currency: 'VND', dueDate: '2027-07-10' },
        ],
      }),
    );

    const viBrief = formatRenewalChangeBrief(report, 'vi');
    expect(viBrief).toContain('So sánh điều khoản thương mại');
    expect(viBrief).toContain('+2.000.000 VND, +10.0%');
    expect(viBrief).toContain('Hở hiệu lực 4 ngày');
    expect(viBrief).toContain('Thay đổi tài khoản ngân hàng nhận cọc');
    expect(viBrief).not.toMatch(/[\u2013\u2014]/);

    const customLabels: Partial<RenewalChangeBriefLabels> = {
      heading: 'Director approval brief',
    };
    const enBrief = formatRenewalChangeBrief(report, 'en', customLabels);
    expect(enBrief).toContain('Director approval brief');
    expect(enBrief).toContain('Coverage gap: 4d');
    expect(enBrief).toContain('Deposit bank account changed');
    expect(enBrief).not.toMatch(/[\u2013\u2014]/);

    // Format helper sanity
    expect(formatCompareMoneyDisplay('10000000.50', 'VND')).toBe('10.000.000,5 VND');
    expect(formatCompareMoneyDisplay('+2500.75', 'USD', { signed: true })).toBe('+2,500.75 USD');
    expect(formatCompareMoneyDisplay(null, 'VND')).toBe('-');
  });
});

describe('eSign Slice 64: SSR rendering and i18n parity (#8193)', () => {
  it('renders RenewalComparisonTable with alerts, deltas, and changed milestones in VI and EN', () => {
    const report: RenewalComparisonReport = compareRenewalCommercialTerms(
      makeSnapshot({
        envelope: { id: 'p1', title: 'Hợp đồng gốc 2026' },
        obligation: {
          contractValue: '10000000',
          currency: 'VND',
          effectiveDate: '2026-01-01',
          expiryDate: '2026-12-31',
          renewalNoticeDays: 30,
          autoRenew: false,
          obligations: [{ title: 'Bàn giao hồ sơ', dueDate: '2026-03-01' }],
        },
        deposit: {
          amount: '2000000',
          currency: 'VND',
          dueDays: 5,
          snapshotBankCode: '970436',
          snapshotBankName: 'Vietcombank',
          snapshotAccountNumber: '0123456789',
          snapshotAccountHolder: 'CONG TY A',
        },
        installments: [{ label: 'Đợt 1', amount: '10000000', currency: 'VND', dueDate: '2026-01-15' }],
      }),
      makeSnapshot({
        envelope: { id: 'c1', title: 'Gia hạn 2027', relationshipKind: 'renewal' },
        obligation: {
          contractValue: '12000000',
          currency: 'VND',
          effectiveDate: '2027-01-05',
          expiryDate: '2028-01-04',
          renewalNoticeDays: 45,
          autoRenew: true,
          obligations: [
            { title: 'Bàn giao hồ sơ', dueDate: '2027-03-01' },
            { title: 'Đánh giá cuối năm', dueDate: '2027-12-01' },
          ],
        },
        deposit: {
          amount: '3000000',
          currency: 'VND',
          dueDays: 3,
          snapshotBankCode: '970407',
          snapshotBankName: 'Techcombank',
          snapshotAccountNumber: '1900112233',
          snapshotAccountHolder: 'CONG TY A',
        },
        installments: [
          { label: 'Đợt 1', amount: '6000000', currency: 'VND', dueDate: '2027-01-15' },
          { label: 'Đợt 2', amount: '6000000', currency: 'VND', dueDate: '2027-07-15' },
        ],
      }),
    );

    const viHtml = renderLocale(<RenewalComparisonTable report={report} />, 'vi');
    expect(viHtml).toContain('data-testid="sign-renewal-compare-table"');
    expect(viHtml).toContain('data-testid="sign-renewal-bank-alert"');
    expect(viHtml).toContain('+2.000.000 VND (+20.0%)');
    expect(viHtml).toContain('Hở hiệu lực 4 ngày');
    expect(viHtml).toContain('Đánh giá cuối năm');

    const enHtml = renderLocale(<RenewalComparisonTable report={report} />, 'en');
    expect(enHtml).toContain('Deposit bank account changed');
    expect(enHtml).toContain('4d coverage gap');

    // Formula deposit percent change (20% -> 30%) must render +10%, never "Bỏ bớt" / "Removed".
    const formulaDepositReport = compareRenewalCommercialTerms(
      makeSnapshot({
        deposit: { amountMode: 'formula', amount: null, depositPercent: 20, currency: 'VND', dueDays: null },
      }),
      makeSnapshot({
        deposit: { amountMode: 'formula', amount: null, depositPercent: 30, currency: 'VND', dueDays: null },
      }),
    );
    const formulaViHtml = renderLocale(<RenewalComparisonTable report={formulaDepositReport} />, 'vi');
    expect(formulaViHtml).toContain('+10%');
    expect(formulaViHtml).not.toContain('Bỏ bớt');
    const formulaEnHtml = renderLocale(<RenewalComparisonTable report={formulaDepositReport} />, 'en');
    expect(formulaEnHtml).toContain('+10%');
    expect(formulaEnHtml).not.toContain('Removed');

    // Confidential envelopes omit installments row completely from table & brief
    const confidentialReport = compareRenewalCommercialTerms(
      makeSnapshot({ obligation: { contractValue: '15000000', currency: 'VND' } }),
      makeSnapshot({ obligation: { contractValue: '18000000', currency: 'VND' } }),
      { omitInstallments: true },
    );
    expect(confidentialReport.installments.omitted).toBe(true);
    const confidentialHtml = renderLocale(
      <RenewalComparisonTable report={confidentialReport} />,
      'vi',
    );
    expect(confidentialHtml).not.toContain('data-testid="sign-renewal-row-installments"');
    const confidentialBrief = formatRenewalChangeBrief(confidentialReport, 'vi');
    expect(confidentialBrief).not.toContain('Lịch thanh toán');
  });

  it('hides RenewalTermsCompareCard for root envelopes and renders hydrated sidebar card for follow-ups', () => {
    const rootProps: RenewalTermsCompareCardProps = {
      orgSlug: 'acme',
      envelope: {
        id: '01900000-0000-7000-8000-000000000010',
        title: 'Hợp đồng gốc',
        parentEnvelopeId: null,
      },
      currentDeposit: null,
    };
    expect(renderLocale(<RenewalTermsCompareCard {...rootProps} />, 'vi')).toBe('');

    const parentId = '01900000-0000-7000-8000-000000000010';
    const currentId = '01900000-0000-7000-8000-000000000011';
    const qc = new QueryClient();
    qc.setQueryData(['sign', 'envelope', parentId], {
      envelope: { id: parentId, title: 'Hợp đồng dịch vụ 2026', relationshipKind: null, status: 'completed' },
      deposit: null,
    });
    qc.setQueryData(['sign', 'obligation', parentId], {
      obligation: {
        contractValue: '10000000',
        currency: 'VND',
        effectiveDate: '2026-01-01',
        expiryDate: '2026-12-31',
        renewalNoticeDays: 30,
        autoRenew: false,
        obligations: [],
      },
      canEdit: true,
    });
    qc.setQueryData(['sign', 'obligation', currentId], {
      obligation: {
        contractValue: '11000000',
        currency: 'VND',
        effectiveDate: '2027-01-01',
        expiryDate: '2027-12-31',
        renewalNoticeDays: 30,
        autoRenew: false,
        obligations: [],
      },
      canEdit: true,
    });
    qc.setQueryData(['sign', 'installments', parentId], { items: [] });
    qc.setQueryData(['sign', 'installments', currentId], { items: [] });

    const html = renderLocale(
      <RenewalTermsCompareCard
        orgSlug="acme"
        envelope={{
          id: currentId,
          title: 'Gia hạn hợp đồng 2027',
          parentEnvelopeId: parentId,
          relationshipKind: 'renewal',
        }}
        currentDeposit={null}
        onOpenPdfDiff={() => undefined}
      />,
      'vi',
      qc,
    );

    expect(html).toContain('data-testid="sign-renewal-compare-card"');
    expect(html).toContain('data-testid="sign-renewal-compare-chips"');
    expect(html).toContain('+1.000.000 VND (+10.0%)');
    expect(html).toContain('Nối tiếp liên tục');
    expect(html).toContain('data-testid="sign-renewal-compare-open-btn"');
    expect(html).toContain('data-testid="sign-renewal-compare-copy-btn"');
    expect(html).toContain('data-testid="sign-renewal-compare-pdf-diff-btn"');
    expect(html).toContain('max-md:min-h-11');
  });

  it('maintains VI/EN key parity, <= 140 char strings, and zero em/en dashes in sign.renewalCompare', () => {
    const viEntries = collectLeafEntries(
      viCatalog.sign.renewalCompare as unknown as Record<string, unknown>,
    );
    const enEntries = collectLeafEntries(
      en.sign.renewalCompare as unknown as Record<string, unknown>,
    );

    expect(viEntries.map(([k]) => k)).toEqual(enEntries.map(([k]) => k));
    for (const [key, value] of [...viEntries, ...enEntries]) {
      expect(value, `dash found in ${key}`).not.toMatch(/[\u2013\u2014]/);
      expect(value.length, `string > 140 chars in ${key}`).toBeLessThanOrEqual(140);
    }
  });
});
