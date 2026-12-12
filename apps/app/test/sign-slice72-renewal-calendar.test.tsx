// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Wave 17 Package BJ / Slice 72 (#8326): the renewal and recurring fee calendar.
// - Month and quarter grouping, quarter and year boundaries, notice to expiry fallback
// - Per-currency Decimal totals (0.10 + 0.20 = 0.30, VND and USD never summed), blank and negative amounts
// - Earlier, undated, superseded, dismissed, voided and paid rows, deduplication (a radar deposit that is the same
//   payment as an installment counts once), reported transfers kept out of the amounts to collect
// - Notice dates only when the contract states a notice period, never a reply-by date that has passed
// - Copy-only Zalo/SMS reminder texts (VI/EN, with and without bank) and the deterministic plan text
// - SignRenewalCalendar and SignReceivablesPanelView SSR rendering, VI/EN i18n parity
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import type {
  SignInstallmentPortfolioItem,
  SignInstallmentPortfolioListResult,
  SignObligationRenewalListItem,
  SignRadarDepositItem,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { OverdueBankProfile } from '../src/lib/sign-overdue-followup.ts';
import {
  RENEWAL_PLAN_MAX_ROWS_PER_GROUP,
  buildRenewalCalendar,
  buildRenewalPlanText,
  buildRenewalSmsReminder,
  buildRenewalZaloReminder,
  calendarGroupKey,
  formatCalendarGroupLabel,
  formatCurrencyTotals,
  monthStartYmd,
  quarterOfMonth,
  type RenewalCalendarRow,
} from '../src/lib/sign-renewal-calendar.ts';

vitest.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => h('a', { href: to }, children),
  };
});

vitest.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vitest.fn(),
  apiErrorFromResponse: vitest.fn(),
  retryWhileBusy: vitest.fn(),
  getCurrentOrg: () => 'demo',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  return {
    queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
  };
});

vitest.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    listPortfolioInstallments: vitest.fn(),
    sendInstallmentReminder: vitest.fn(),
    getRenewalBrief: vitest.fn(),
  },
}));

// The real button reads the AI meter through a query; the calendar test only checks where the Vy part shows.
vitest.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    AiActionButton: ({ children, 'data-testid': testId }: { children?: ReactNode; 'data-testid'?: string }) =>
      h('button', { type: 'button', 'data-testid': testId }, children),
  };
});

import { SignRenewalCalendar } from '../src/components/sign/sign-renewal-calendar.tsx';
import { SignReceivablesPanelView } from '../src/components/sign/sign-receivables-panel.tsx';

const TODAY = '2026-12-10';
const USER_ID = '01950000-0000-7000-8000-000000000301';
const ORG_ID = '01950000-0000-7000-8000-000000000501';

function envId(n: number): string {
  return `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

function makeRenewal(
  n: number,
  overrides: {
    title?: string;
    status?: SignObligationRenewalListItem['envelope']['status'];
    obligationStatus?: SignObligationRenewalListItem['obligation']['status'];
    expiryDate?: string | null;
    renewalNoticeDate?: string | null;
    autoRenew?: boolean;
    contractValue?: string | null;
    currency?: string;
    counterpartyName?: string | null;
    supersededByEnvelopeId?: string | null;
    renewalNoticeDays?: number | null;
  } = {},
): SignObligationRenewalListItem {
  const id = envId(n);
  return {
    envelope: {
      id,
      title: overrides.title ?? `Hợp đồng gia hạn ${String(n)}`,
      status: overrides.status ?? 'completed',
      routingMode: 'parallel',
      sourceKind: 'standalone',
      sourceId: null,
      sourceFileId: null,
      inspectStatus: 'passed',
      sealStatus: 'sealed',
      certificateCode: null,
      pageCount: 3,
      expiresAt: null,
      sentAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-02T00:00:00.000Z',
      voidedAt: null,
      expiredAt: null,
      version: 1,
      createdBy: USER_ID,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      signerSummary: { total: 1, signed: 1, waitingForMe: false },
    },
    obligation: {
      id: envId(n + 9000),
      orgId: ORG_ID,
      envelopeId: id,
      status: overrides.obligationStatus ?? 'confirmed',
      counterpartyName: overrides.counterpartyName === undefined ? 'Công ty TNHH Bình An' : overrides.counterpartyName,
      effectiveDate: '2026-01-01',
      expiryDate: overrides.expiryDate === undefined ? '2027-01-20' : overrides.expiryDate,
      renewalNoticeDays: overrides.renewalNoticeDays === undefined ? 30 : overrides.renewalNoticeDays,
      autoRenew: overrides.autoRenew ?? false,
      contractValue: overrides.contractValue === undefined ? '120000000' : overrides.contractValue,
      currency: overrides.currency ?? 'VND',
      obligations: [],
      proposal: null,
      promptVersion: null,
      confirmedBy: USER_ID,
      confirmedAt: '2026-01-03T00:00:00.000Z',
      supersededByEnvelopeId: overrides.supersededByEnvelopeId ?? null,
      createdBy: USER_ID,
      createdAt: '2026-01-03T00:00:00.000Z',
      updatedAt: '2026-01-03T00:00:00.000Z',
    },
    renewalNoticeDate: overrides.renewalNoticeDate === undefined ? '2026-12-21' : overrides.renewalNoticeDate,
    daysUntilNotice: null,
    daysUntilExpiry: null,
    pendingObligationCount: 0,
    overdueObligationCount: 0,
    nextObligationDueDate: null,
  };
}

function makeDeposit(
  overrides: Partial<SignRadarDepositItem> & { envelopeId: string; memoToken: string },
): SignRadarDepositItem {
  return {
    title: 'Hợp đồng cung cấp phần mềm',
    amount: '5000000',
    currency: 'VND',
    dueDays: 7,
    dueDate: '2026-12-15',
    daysUntilDue: 5,
    completedAt: '2026-12-08T08:00:00.000Z',
    signerNoticeAt: null,
    financeBankAccount: null,
    signerName: 'Trần Thị Bình',
    ...overrides,
  };
}

function makeInstallment(
  overrides: Partial<SignInstallmentPortfolioItem> & { id: string; dueDate: string | null },
): SignInstallmentPortfolioItem {
  return {
    envelopeId: envId(700),
    envelopeTitle: 'Hợp đồng dịch vụ kế toán',
    envelopeStatus: 'completed',
    seq: 1,
    label: 'Phí tháng 12',
    amount: '15000000',
    currency: 'VND',
    percent: null,
    dueTrigger: null,
    paymentCode: `CK-${overrides.id.slice(-4)}`,
    status: 'pending',
    bucket: 'pending',
    paidAt: null,
    paidNote: null,
    autoRemindEnabled: false,
    lastRemindedAt: null,
    reminderCount: 0,
    signerName: 'Nguyễn Văn An',
    signerEmail: 'an@example.com',
    ...overrides,
  };
}

const SAMPLE_BANK: OverdueBankProfile = {
  bankName: 'Vietcombank',
  bankCode: 'VCB',
  accountNumber: '001100223344',
  accountHolder: 'CONG TY TNHH MINH PHAT',
};

const RENEWALS: SignObligationRenewalListItem[] = [
  // Notice date this month: sits on the notice date.
  makeRenewal(101, { title: 'Hợp đồng thuê văn phòng' }),
  // Notice date already before this month, expiry this month: falls back to the expiry date.
  makeRenewal(102, {
    title: 'Hợp đồng bảo trì máy chủ',
    renewalNoticeDate: '2026-11-20',
    expiryDate: '2026-12-20',
    contractValue: '1200.5',
    currency: 'USD',
    autoRenew: true,
    counterpartyName: 'Acme Pte Ltd',
  }),
  // Both dates before this month: counted as earlier.
  makeRenewal(103, { renewalNoticeDate: '2026-10-01', expiryDate: '2026-11-15' }),
  // Superseded, dismissed and voided obligations never show.
  makeRenewal(104, { supersededByEnvelopeId: envId(999) }),
  makeRenewal(105, { obligationStatus: 'dismissed' }),
  makeRenewal(106, { status: 'voided' }),
  // No dates at all: undated.
  makeRenewal(107, { renewalNoticeDate: null, expiryDate: null }),
];

const DEPOSITS: SignRadarDepositItem[] = [
  // No due date: dated from daysUntilDue (today + 5 = 2026-12-15).
  makeDeposit({ envelopeId: envId(201), memoToken: 'DEP-DEC01', dueDate: null, daysUntilDue: 5 }),
  // Quarter boundary: 31/03 is Q1, 01/04 is Q2. 0.10 + 0.20 must be exactly 0.30.
  makeDeposit({ envelopeId: envId(202), memoToken: 'USD-MAR15', dueDate: '2027-03-15', amount: '0.10', currency: 'USD' }),
  makeDeposit({ envelopeId: envId(203), memoToken: 'USD-MAR31', dueDate: '2027-03-31', amount: '0.20', currency: 'USD' }),
  makeDeposit({ envelopeId: envId(204), memoToken: 'USD-APR01', dueDate: '2027-04-01', amount: '7.5', currency: 'USD' }),
];

const INSTALLMENTS: SignInstallmentPortfolioItem[] = [
  makeInstallment({ id: envId(301), dueDate: '2026-12-15', paymentCode: 'CK-INST0001' }),
  // Duplicate of the first row (the same id twice): counted once.
  makeInstallment({ id: envId(301), dueDate: '2026-12-15', paymentCode: 'CK-INST0001' }),
  // Blank amount: shown, left out of totals, never counted as zero.
  makeInstallment({ id: envId(302), dueDate: '2026-12-28', amount: '  ', seq: 2, paymentCode: 'CK-INST0002' }),
  // Negative (credit note): kept in the totals as a negative.
  makeInstallment({ id: envId(303), dueDate: '2027-01-05', amount: '-500000', seq: 3, paymentCode: 'CK-INST0003' }),
  makeInstallment({ id: envId(304), dueDate: '2026-12-18', status: 'paid', bucket: 'paid' }),
  makeInstallment({ id: envId(305), dueDate: '2026-12-19', status: 'waived', bucket: 'waived' }),
  makeInstallment({ id: envId(306), dueDate: '2026-12-22', envelopeStatus: 'voided' }),
  // No due date: undated.
  makeInstallment({ id: envId(307), dueDate: null, dueTrigger: 'on_delivery' }),
  // Before this month: lives in the overdue queue.
  makeInstallment({ id: envId(308), dueDate: '2026-11-30', bucket: 'overdue' }),
];

function findRow(rows: readonly RenewalCalendarRow[], id: string): RenewalCalendarRow {
  const row = rows.find((entry) => entry.id === id);
  if (!row) throw new Error(`row ${id} not found`);
  return row;
}

describe('sign-renewal-calendar grouping and boundaries', () => {
  it('derives month starts, quarters, group keys and labels', () => {
    expect(monthStartYmd('2026-12-10')).toBe('2026-12-01');
    expect(monthStartYmd('2026-02-30')).toBeNull();
    expect([1, 3, 4, 6, 7, 9, 10, 12].map(quarterOfMonth)).toEqual([1, 1, 2, 2, 3, 3, 4, 4]);
    expect(calendarGroupKey('2027-03-31', 'quarter')).toBe('2027-Q1');
    expect(calendarGroupKey('2027-04-01', 'quarter')).toBe('2027-Q2');
    expect(calendarGroupKey('2026-12-31', 'quarter')).toBe('2026-Q4');
    expect(calendarGroupKey('2027-01-01', 'quarter')).toBe('2027-Q1');
    expect(calendarGroupKey('2027-01-01', 'month')).toBe('2027-01');
    expect(calendarGroupKey('not-a-date', 'month')).toBeNull();
    expect(formatCalendarGroupLabel({ year: 2027, period: 1 }, 'month', 'vi')).toBe('Tháng 01/2027');
    expect(formatCalendarGroupLabel({ year: 2027, period: 1 }, 'month', 'en')).toBe('Jan 2027');
    expect(formatCalendarGroupLabel({ year: 2027, period: 2 }, 'quarter', 'vi')).toBe('Quý 2/2027');
    expect(formatCalendarGroupLabel({ year: 2027, period: 2 }, 'quarter', 'en')).toBe('Q2 2027');
  });

  it('groups by month, falls back from notice to expiry, and skips earlier, undated and closed rows', () => {
    const calendar = buildRenewalCalendar({
      renewals: RENEWALS,
      deposits: DEPOSITS,
      installments: INSTALLMENTS,
      todayYmd: TODAY,
      mode: 'month',
    });

    expect(calendar.groups.map((group) => group.key)).toEqual(['2026-12', '2027-01', '2027-03', '2027-04']);
    expect(calendar.earlierCount).toBe(2);
    expect(calendar.undatedCount).toBe(2);
    expect(calendar.rowCount).toBe(9);

    const dec = calendar.groups[0];
    expect(dec?.rows.map((row) => row.id)).toEqual([
      `deposit:${envId(201)}:DEP-DEC01`,
      envId(301),
      `renewal:${envId(102)}`,
      `renewal:${envId(101)}`,
      envId(302),
    ]);
    expect(dec?.renewalCount).toBe(2);
    expect(dec?.paymentCount).toBe(3);

    const rows = dec?.rows ?? [];
    const notice = findRow(rows, `renewal:${envId(101)}`);
    expect(notice.dateKind).toBe('notice');
    expect(notice.date).toBe('2026-12-21');
    expect(notice.daysUntil).toBe(11);
    const expiry = findRow(rows, `renewal:${envId(102)}`);
    expect(expiry.dateKind).toBe('expiry');
    expect(expiry.date).toBe('2026-12-20');
    expect(expiry.currency).toBe('USD');
    const derived = findRow(rows, `deposit:${envId(201)}:DEP-DEC01`);
    expect(derived.date).toBe('2026-12-15');

    const ids = calendar.groups.flatMap((group) => group.rows.map((row) => row.id));
    for (const hidden of [104, 105, 106, 107, 103]) expect(ids).not.toContain(`renewal:${envId(hidden)}`);
    for (const hidden of [304, 305, 306, 307, 308]) expect(ids).not.toContain(envId(hidden));
  });

  it('groups by quarter across the Mar 31 / Apr 1 and Dec / Jan boundaries', () => {
    const calendar = buildRenewalCalendar({
      renewals: RENEWALS,
      deposits: DEPOSITS,
      installments: INSTALLMENTS,
      todayYmd: TODAY,
      mode: 'quarter',
    });
    expect(calendar.groups.map((group) => group.key)).toEqual(['2026-Q4', '2027-Q1', '2027-Q2']);
    const q1 = calendar.groups[1];
    expect(q1?.year).toBe(2027);
    expect(q1?.period).toBe(1);
    expect(q1?.rows.map((row) => row.date)).toEqual(['2027-01-05', '2027-03-15', '2027-03-31']);
    expect(calendar.groups[2]?.rows.map((row) => row.date)).toEqual(['2027-04-01']);
  });

  it('returns an empty calendar for an invalid today and for no input', () => {
    expect(buildRenewalCalendar({ todayYmd: 'bad', mode: 'month', installments: INSTALLMENTS }).groups).toEqual([]);
    const empty = buildRenewalCalendar({ todayYmd: TODAY, mode: 'month' });
    expect(empty.groups).toEqual([]);
    expect(empty.rowCount).toBe(0);
  });
});

describe('sign-renewal-calendar money honesty', () => {
  it('keeps totals per currency with exact Decimal math, separate from renewal values', () => {
    const month = buildRenewalCalendar({
      renewals: RENEWALS,
      deposits: DEPOSITS,
      installments: INSTALLMENTS,
      todayYmd: TODAY,
      mode: 'month',
    });
    const dec = month.groups[0];
    expect(dec?.dueTotals).toEqual([{ currency: 'VND', total: '20000000' }]);
    expect(dec?.renewalValueTotals).toEqual([
      { currency: 'VND', total: '120000000' },
      { currency: 'USD', total: '1200.50' },
    ]);
    expect(dec?.missingAmountCount).toBe(1);
    expect(dec?.negativeAmountCount).toBe(0);
    expect(month.groups[2]?.dueTotals).toEqual([{ currency: 'USD', total: '0.30' }]);

    const jan = month.groups[1];
    expect(jan?.dueTotals).toEqual([{ currency: 'VND', total: '-500000' }]);
    expect(jan?.negativeAmountCount).toBe(1);

    const quarter = buildRenewalCalendar({
      renewals: RENEWALS,
      deposits: DEPOSITS,
      installments: INSTALLMENTS,
      todayYmd: TODAY,
      mode: 'quarter',
    });
    expect(quarter.groups[1]?.dueTotals).toEqual([
      { currency: 'VND', total: '-500000' },
      { currency: 'USD', total: '0.30' },
    ]);
    expect(quarter.groups[2]?.dueTotals).toEqual([{ currency: 'USD', total: '7.50' }]);
  });

  it('formats totals per currency and never adds VND to USD', () => {
    expect(
      formatCurrencyTotals(
        [
          { currency: 'VND', total: '120000000' },
          { currency: 'USD', total: '1200.50' },
        ],
        'vi',
        'không có',
      ),
    ).toBe('120.000.000 VND + 1.200,50 USD');
    expect(formatCurrencyTotals([{ currency: 'USD', total: '1200.50' }], 'en', 'none')).toBe('1,200.50 USD');
    expect(formatCurrencyTotals([], 'en', 'none')).toBe('none');
  });

  it('counts a radar deposit that is the same payment as an installment once, as the installment', () => {
    const inst = makeInstallment({ id: envId(420), envelopeId: envId(421), dueDate: '2026-12-16', paymentCode: 'ck-same' });
    const calendar = buildRenewalCalendar({
      installments: [inst],
      // The radar list carries pending installments too: same contract and memo (any case) is the same payment.
      deposits: [
        makeDeposit({ envelopeId: envId(421), memoToken: 'CK-SAME', title: 'Hợp đồng dịch vụ kế toán - Phí tháng 12' }),
        makeDeposit({ envelopeId: envId(421), memoToken: 'CK-SAME', dueDate: null, daysUntilDue: null }),
      ],
      todayYmd: TODAY,
      mode: 'month',
    });
    expect(calendar.rowCount).toBe(1);
    expect(calendar.undatedCount).toBe(0);
    const group = calendar.groups[0];
    expect(group?.rows.map((row) => row.kind)).toEqual(['installment']);
    expect(group?.dueTotals).toEqual([{ currency: 'VND', total: '15000000' }]);

    // An undated installment still claims its memo, so its radar twin is not counted as a second undated item.
    const undated = buildRenewalCalendar({
      installments: [makeInstallment({ id: envId(422), envelopeId: envId(423), dueDate: null, paymentCode: 'CK-U1' })],
      deposits: [makeDeposit({ envelopeId: envId(423), memoToken: 'CK-U1', dueDate: null, daysUntilDue: null })],
      todayYmd: TODAY,
      mode: 'month',
    });
    expect(undated.undatedCount).toBe(1);
    expect(undated.rowCount).toBe(0);

    // A dated radar twin of an undated installment takes its place instead of dropping out of the calendar.
    const datedTwin = buildRenewalCalendar({
      installments: [makeInstallment({ id: envId(424), envelopeId: envId(425), dueDate: null, paymentCode: 'CK-U2' })],
      deposits: [
        makeDeposit({ envelopeId: envId(425), memoToken: 'CK-U2', dueDate: '2026-12-20' }),
        makeDeposit({ envelopeId: envId(425), memoToken: 'ck-u2', dueDate: null, daysUntilDue: null }),
      ],
      todayYmd: TODAY,
      mode: 'month',
    });
    expect(datedTwin.undatedCount).toBe(0);
    expect(datedTwin.rowCount).toBe(1);
    expect(datedTwin.groups[0]?.rows.map((row) => `${row.kind}:${row.date}`)).toEqual(['deposit:2026-12-20']);
  });

  it('keeps a deposit the signer reported as paid out of the amounts to collect, awaiting a check', () => {
    const calendar = buildRenewalCalendar({
      deposits: [
        makeDeposit({ envelopeId: envId(430), memoToken: 'DEP-A', amount: '5000000' }),
        makeDeposit({ envelopeId: envId(431), memoToken: 'DEP-B', amount: '3000000', signerNoticeAt: '2026-12-09T03:00:00.000Z' }),
      ],
      todayYmd: TODAY,
      mode: 'month',
    });
    const group = calendar.groups[0];
    expect(group?.paymentCount).toBe(2);
    expect(group?.dueTotals).toEqual([{ currency: 'VND', total: '5000000' }]);
    expect(group?.awaitingCheckCount).toBe(1);
    expect(group?.awaitingCheckTotals).toEqual([{ currency: 'VND', total: '3000000' }]);
    expect(findRow(group?.rows ?? [], `deposit:${envId(431)}:DEP-B`).awaitingCheck).toBe(true);

    const plan = buildRenewalPlanText(calendar, 'vi');
    expect(plan).toContain('Cần thu: 5.000.000 VND. Khách báo đã chuyển, chờ đối soát: 3.000.000 VND.');
    expect(plan).toContain('3.000.000 VND (khách báo đã chuyển, chờ đối soát)');
  });

  it('treats a blank or non-numeric renewal value as missing, never as zero', () => {
    const calendar = buildRenewalCalendar({
      renewals: [makeRenewal(401, { contractValue: null }), makeRenewal(402, { contractValue: 'abc' })],
      todayYmd: TODAY,
      mode: 'month',
    });
    const group = calendar.groups[0];
    expect(group?.renewalValueTotals).toEqual([]);
    expect(group?.missingAmountCount).toBe(2);
    expect(group?.rows.every((row) => row.amount === null)).toBe(true);
  });
});

describe('sign-renewal-calendar reminder and plan texts', () => {
  const calendar = buildRenewalCalendar({
    renewals: RENEWALS,
    deposits: DEPOSITS,
    installments: INSTALLMENTS,
    todayYmd: TODAY,
    mode: 'month',
  });
  const decRows = calendar.groups[0]?.rows ?? [];

  it('writes renewal reminders for manual and auto renewal in VI and EN', () => {
    const manual = findRow(decRows, `renewal:${envId(101)}`);
    const zaloVi = buildRenewalZaloReminder(manual, SAMPLE_BANK, 'vi');
    expect(zaloVi).toContain('Chào anh/chị Công ty TNHH Bình An,');
    expect(zaloVi).toContain('Hợp đồng "Hợp đồng thuê văn phòng" giữa hai bên sẽ hết hạn ngày 20/01/2027.');
    expect(zaloVi).toContain('trước ngày báo trước 21/12/2026.');
    expect(zaloVi).toContain('Giá trị hợp đồng hiện tại: 120.000.000 VND.');
    expect(zaloVi).not.toContain('STK');

    const zaloEn = buildRenewalZaloReminder(manual, null, 'en');
    expect(zaloEn).toContain('Our contract "Hợp đồng thuê văn phòng" ends on 20/01/2027.');
    expect(zaloEn).toContain('before the notice date 21/12/2026.');

    const auto = findRow(decRows, `renewal:${envId(102)}`);
    expect(buildRenewalZaloReminder(auto, null, 'en')).toContain('It renews automatically.');
    expect(buildRenewalZaloReminder(auto, null, 'en')).toContain('Current contract value: 1,200.50 USD.');
    expect(buildRenewalSmsReminder(auto, null, 'vi')).toBe(
      'Nhắc gia hạn (Acme Pte Ltd): HĐ "Hợp đồng bảo trì máy chủ" hết hạn 20/12/2026. HĐ tự gia hạn, phản hồi nếu cần đổi điều khoản. Xin cảm ơn!',
    );
    expect(buildRenewalSmsReminder(manual, null, 'en')).toBe(
      'Renewal notice (Công ty TNHH Bình An): contract "Hợp đồng thuê văn phòng" ends 20/01/2027. Please reply to agree on renewal. Thank you!',
    );
  });

  it('writes payment reminders with and without bank details and amount', () => {
    const inst = findRow(decRows, envId(301));
    const zaloVi = buildRenewalZaloReminder(inst, SAMPLE_BANK, 'vi');
    expect(zaloVi).toContain('Chào anh/chị Nguyễn Văn An,');
    expect(zaloVi).toContain('đợt thanh toán #1 - Phí tháng 12 theo hợp đồng "Hợp đồng dịch vụ kế toán" đến hạn ngày 15/12/2026.');
    expect(zaloVi).toContain('Số tiền: 15.000.000 VND.');
    expect(zaloVi).toContain('Thông tin chuyển khoản: Vietcombank - STK 001100223344 - Chủ TK CONG TY TNHH MINH PHAT.');
    expect(zaloVi).toContain('Nội dung chuyển khoản: CK-INST0001.');
    expect(buildRenewalZaloReminder(inst, null, 'vi')).not.toContain('Thông tin chuyển khoản');

    expect(buildRenewalSmsReminder(inst, SAMPLE_BANK, 'en')).toBe(
      'Payment reminder (Nguyễn Văn An): "Hợp đồng dịch vụ kế toán" #1 - Phí tháng 12 due 15/12/2026, amount 15,000,000 VND. Bank: Vietcombank Acc 001100223344 (CONG TY TNHH MINH PHAT). Memo: CK-INST0001. Thank you!',
    );

    const blank = findRow(decRows, envId(302));
    expect(buildRenewalZaloReminder(blank, null, 'vi')).not.toContain('Số tiền');
    expect(buildRenewalSmsReminder(blank, null, 'vi')).not.toContain('số tiền');

    const deposit = findRow(decRows, `deposit:${envId(201)}:DEP-DEC01`);
    expect(buildRenewalZaloReminder(deposit, null, 'en')).toContain(
      'Friendly reminder: the VietQR deposit for "Hợp đồng cung cấp phần mềm" is due on 15/12/2026.',
    );
    expect(buildRenewalZaloReminder(deposit, null, 'en')).toContain('Transfer memo: DEP-DEC01.');
    // A deposit pays into the account frozen on the contract, so its reminder never names the current default account.
    const depositVi = buildRenewalZaloReminder(deposit, SAMPLE_BANK, 'vi');
    expect(depositVi).not.toContain('STK');
    expect(depositVi).toContain('Anh/chị vui lòng chuyển khoản theo mã VietQR trên hợp đồng.');
    const depositSms = buildRenewalSmsReminder(deposit, SAMPLE_BANK, 'en');
    expect(depositSms).not.toContain('001100223344');
    expect(depositSms).toContain('Pay with the VietQR code on the contract.');
  });

  it('never asks for a reply before a notice date that has passed, and invents no notice period', () => {
    const passed = findRow(decRows, `renewal:${envId(102)}`);
    expect(passed.renewalNoticeDate).toBeNull();
    const autoEn = buildRenewalZaloReminder(passed, null, 'en');
    expect(autoEn).toContain('please let us know soon.');
    expect(autoEn).not.toContain('20/11/2026');
    expect(buildRenewalZaloReminder(passed, null, 'vi')).toContain('vui lòng phản hồi sớm.');

    // Notice date earlier this month: still on the calendar, but the reminder gives no past reply-by date.
    const earlyNotice = buildRenewalCalendar({
      renewals: [makeRenewal(410, { renewalNoticeDate: '2026-12-05' })],
      todayYmd: TODAY,
      mode: 'month',
    }).groups[0]?.rows[0];
    expect(earlyNotice?.dateKind).toBe('notice');
    expect(earlyNotice?.renewalNoticeDate).toBeNull();
    expect(buildRenewalZaloReminder(earlyNotice as RenewalCalendarRow, null, 'vi')).toContain(
      'Xin phép trao đổi việc gia hạn với anh/chị trong thời gian tới.',
    );

    // No notice period on the contract: the computed date equals the expiry and is shown as the expiry.
    for (const days of [null, 0]) {
      const row = buildRenewalCalendar({
        renewals: [makeRenewal(411, { renewalNoticeDays: days, renewalNoticeDate: '2026-12-28', expiryDate: '2026-12-28' })],
        todayYmd: TODAY,
        mode: 'month',
      }).groups[0]?.rows[0];
      expect(row?.dateKind).toBe('expiry');
      expect(row?.renewalNoticeDate).toBeNull();
      expect(buildRenewalZaloReminder(row as RenewalCalendarRow, null, 'en')).not.toContain('notice date');
    }
  });

  it('builds the deterministic plan with per-currency totals and a capped row list', () => {
    const plan = buildRenewalPlanText(calendar, 'vi');
    expect(plan.split('\n')[0]).toBe('Kế hoạch gia hạn và thu phí theo tháng');
    expect(plan).toContain(
      'Tháng 12/2026: 2 hợp đồng gia hạn, 3 khoản thu. Cần thu: 20.000.000 VND. Giá trị gia hạn: 120.000.000 VND + 1.200,50 USD.',
    );
    expect(plan).toContain('- 21/12/2026 Hạn báo gia hạn: "Hợp đồng thuê văn phòng" (Công ty TNHH Bình An), 120.000.000 VND');
    expect(plan).toContain('- 28/12/2026 Đợt thanh toán #2 - Phí tháng 12: "Hợp đồng dịch vụ kế toán" (Nguyễn Văn An), chưa có số tiền');
    expect(plan).toContain('Tháng 03/2027: 0 hợp đồng gia hạn, 2 khoản thu. Cần thu: 0,30 USD. Giá trị gia hạn: không có.');

    const many = buildRenewalCalendar({
      installments: Array.from({ length: RENEWAL_PLAN_MAX_ROWS_PER_GROUP + 2 }, (_, index) =>
        makeInstallment({ id: envId(500 + index), dueDate: '2026-12-20', seq: index + 1 }),
      ),
      todayYmd: TODAY,
      mode: 'quarter',
    });
    const capped = buildRenewalPlanText(many, 'en');
    expect(capped.split('\n')[0]).toBe('Renewal and fee plan by quarter');
    expect(capped).toContain('Q4 2026: 0 renewal(s), 12 payment(s). To collect: 180,000,000 VND. Renewal value: none.');
    expect(capped).toContain('- and 2 more');

    expect(buildRenewalPlanText(buildRenewalCalendar({ todayYmd: TODAY, mode: 'month' }), 'vi')).toContain(
      'Không có mục nào đến hạn từ tháng này.',
    );
  });

  it('says in the copied plan what the calendar could not see', () => {
    const plain = buildRenewalPlanText(calendar, 'en');
    expect(plain).not.toContain('Note:');
    const partial = buildRenewalPlanText(calendar, 'en', { renewalsMissing: true, truncated: true }).split('\n');
    expect(partial[1]).toBe('Note: renewals and deposits could not be loaded, so they are missing from this plan.');
    expect(partial[2]).toBe('Note: only the first 100 items of each source were read, so later items may be missing.');
    const vi = buildRenewalPlanText(calendar, 'vi', { renewalsMissing: true });
    expect(vi).toContain('Lưu ý: không tải được danh sách gia hạn và khoản cọc, kế hoạch này chưa có các mục đó.');
  });
});

function renderVi(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

describe('SignRenewalCalendar SSR rendering and i18n parity', () => {
  it('renders groups, totals, notes and row actions in month mode', () => {
    const html = renderVi(
      <SignRenewalCalendar
        slug="demo"
        todayYmd={TODAY}
        renewals={RENEWALS}
        deposits={DEPOSITS}
        installments={INSTALLMENTS}
        bankProfile={SAMPLE_BANK}
      />,
    );
    expect(html).toContain('data-testid="sign-renewal-calendar"');
    expect(html).toContain('data-testid="sign-renewal-calendar-mode-month"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('data-testid="sign-renewal-calendar-group-2026-12"');
    expect(html).toContain('Tháng 12/2026');
    expect(html).toContain('Cần thu: 20.000.000 VND');
    expect(html).toContain('120.000.000 VND + 1.200,50 USD');
    expect(html).toContain('data-testid="sign-renewal-calendar-missing-2026-12"');
    expect(html).toContain('data-testid="sign-renewal-calendar-negative-2027-01"');
    expect(html).toContain(`data-testid="sign-renewal-calendar-copy-zalo-renewal:${envId(101)}"`);
    expect(html).toContain(`data-testid="sign-renewal-calendar-copy-sms-${envId(301)}"`);
    expect(html).toContain('data-testid="sign-renewal-calendar-earlier-note"');
    expect(html).toContain('data-testid="sign-renewal-calendar-undated-note"');
    expect(html).toContain(`href="/o/$slug/sign/envelopes/$id"`);
    expect(html).not.toContain('data-testid="sign-renewal-calendar-vy"');
    expect(html).not.toContain('data-testid="sign-renewal-calendar-more-2026-12"');
  });

  it('shows a reported transfer as awaiting a check, without reminder buttons, and the truncation note', () => {
    const html = renderVi(
      <SignRenewalCalendar
        todayYmd={TODAY}
        truncated
        deposits={[
          makeDeposit({ envelopeId: envId(440), memoToken: 'DEP-C', amount: '3000000', signerNoticeAt: '2026-12-09T03:00:00.000Z' }),
        ]}
      />,
    );
    const rowId = `deposit:${envId(440)}:DEP-C`;
    expect(html).toContain('data-testid="sign-renewal-calendar-truncated"');
    expect(html).toContain(vi.sign.renewalCalendar.awaitingCheckBadge);
    expect(html).toContain(`data-testid="sign-renewal-calendar-awaiting-${rowId}"`);
    expect(html).toContain('data-testid="sign-renewal-calendar-awaiting-total-2026-12"');
    expect(html).not.toContain(`data-testid="sign-renewal-calendar-copy-zalo-${rowId}"`);
    expect(html).not.toContain(`data-testid="sign-renewal-calendar-copy-sms-${rowId}"`);
  });

  it('renders quarter mode, and caps rows per period behind a show-more button', () => {
    const html = renderVi(
      <SignRenewalCalendar
        todayYmd={TODAY}
        initialMode="quarter"
        installments={Array.from({ length: 8 }, (_, index) =>
          makeInstallment({ id: envId(600 + index), dueDate: '2026-12-20', seq: index + 1 }),
        )}
      />,
      'en',
    );
    expect(html).toContain('data-testid="sign-renewal-calendar-group-2026-Q4"');
    expect(html).toContain('Q4 2026');
    expect(html).toContain('data-testid="sign-renewal-calendar-more-2026-Q4"');
    expect(html).toContain('Show 2 more');
    expect(html).toContain(`data-testid="sign-renewal-calendar-row-${envId(605)}"`);
    expect(html).not.toContain(`data-testid="sign-renewal-calendar-row-${envId(606)}"`);
  });

  it('renders loading, error, partial error and empty states', () => {
    expect(renderVi(<SignRenewalCalendar todayYmd={TODAY} isLoading />)).toContain(
      'data-testid="sign-renewal-calendar-loading"',
    );
    expect(renderVi(<SignRenewalCalendar todayYmd={TODAY} isError />)).toContain(
      'data-testid="sign-renewal-calendar-error"',
    );
    const empty = renderVi(<SignRenewalCalendar todayYmd={TODAY} renewalsError installments={[]} />);
    expect(empty).toContain('data-testid="sign-renewal-calendar-renewals-error"');
    expect(empty).toContain('data-testid="sign-renewal-calendar-empty"');
    expect(empty).toContain(vi.sign.renewalCalendar.emptyTitle);
  });

  it('shows the Vy part only when passed, with the AI-off hint and the draft note', () => {
    const html = renderVi(
      <SignRenewalCalendar
        todayYmd={TODAY}
        installments={INSTALLMENTS}
        vy={{
          aiStatus: 'off',
          pending: false,
          onRequest: () => {},
          result: {
            ai: 'used',
            source: 'ai',
            tainted: true,
            proposedByAi: true,
            lines: ['Tháng này có 2 hợp đồng cần báo gia hạn.'],
            language: 'vi',
          },
        }}
      />,
    );
    expect(html).toContain('data-testid="sign-renewal-calendar-vy"');
    expect(html).toContain('data-testid="sign-renewal-calendar-vy-btn"');
    expect(html).toContain('data-testid="sign-renewal-calendar-vy-off"');
    expect(html).toContain('data-testid="sign-renewal-calendar-vy-result"');
    expect(html).toContain(vi.sign.renewalCalendar.vyDraftNote);
    expect(html).toContain('data-testid="sign-renewal-calendar-vy-scope"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('Tháng này có 2 hợp đồng cần báo gia hạn.');

    const offHtml = renderVi(
      <SignRenewalCalendar
        todayYmd={TODAY}
        installments={INSTALLMENTS}
        vy={{
          aiStatus: 'off',
          pending: false,
          onRequest: () => {},
          result: {
            ai: 'off',
            source: 'deterministic',
            tainted: true,
            proposedByAi: false,
            lines: ['Mọi hợp đồng đều ổn.'],
            language: 'vi',
          },
        }}
      />,
    );
    expect(offHtml).toContain(vi.sign.renewalCalendar.vyOffNote);
    expect(offHtml).not.toContain(vi.sign.renewalCalendar.vyFallbackNote);
  });

  it('shows the truncation note in the view when the table rows are cut at the limit', () => {
    const html = renderVi(
      <SignReceivablesPanelView
        slug="demo"
        canWriteSign
        data={{
          todayYmd: TODAY,
          totalMatched: 140,
          summary: {
            overdueTotal: '0',
            overdueCount: 0,
            dueSoonTotal: '0',
            dueSoonCount: 0,
            pendingTotal: '15000000',
            pendingCount: 1,
            paidTotal: '0',
            paidCount: 0,
            waivedTotal: '0',
            waivedCount: 0,
          },
          items: [makeInstallment({ id: envId(805), dueDate: '2026-12-24' })],
        }}
        isLoading={false}
        isError={false}
        bucketFilter="all"
        onBucketFilterChange={() => {}}
        search=""
        onSearchChange={() => {}}
        selectedIds={[]}
        onToggleRow={() => {}}
        onToggleSelectAllVisible={() => {}}
        onExportCsv={() => {}}
        onOpenBatchRemind={() => {}}
        batchDialogOpen={false}
        batchChannel="email"
        onBatchChannelChange={() => {}}
        batchSending={false}
        batchOutcomes={null}
        onCloseBatchDialog={() => {}}
        onSubmitBatchRemind={() => {}}
      />,
    );
    expect(html).toContain('data-testid="sign-renewal-calendar-truncated"');
  });

  it('keeps SignReceivablesPanelView working without the new props and mounts the calendar', () => {
    const sampleData: SignInstallmentPortfolioListResult = {
      todayYmd: TODAY,
      totalMatched: 1,
      summary: {
        overdueTotal: '0',
        overdueCount: 0,
        dueSoonTotal: '0',
        dueSoonCount: 0,
        pendingTotal: '15000000',
        pendingCount: 1,
        paidTotal: '0',
        paidCount: 0,
        waivedTotal: '0',
        waivedCount: 0,
      },
      items: [makeInstallment({ id: envId(801), dueDate: '2026-12-24', paymentCode: 'CK-CAL801' })],
    };
    const html = renderVi(
      <SignReceivablesPanelView
        slug="demo"
        canWriteSign
        data={sampleData}
        isLoading={false}
        isError={false}
        bucketFilter="all"
        onBucketFilterChange={() => {}}
        search=""
        onSearchChange={() => {}}
        selectedIds={[]}
        onToggleRow={() => {}}
        onToggleSelectAllVisible={() => {}}
        onExportCsv={() => {}}
        onOpenBatchRemind={() => {}}
        batchDialogOpen={false}
        batchChannel="email"
        onBatchChannelChange={() => {}}
        batchSending={false}
        batchOutcomes={null}
        onCloseBatchDialog={() => {}}
        onSubmitBatchRemind={() => {}}
      />,
    );
    expect(html).toContain('data-testid="sign-receivables-panel"');
    expect(html).toContain('data-testid="sign-renewal-calendar"');
    expect(html).toContain(`data-testid="sign-renewal-calendar-row-${envId(801)}"`);
    expect(html).not.toContain('data-testid="sign-renewal-calendar-vy"');
  });

  it('uses the unfiltered calendar rows when the container passes them', () => {
    const html = renderVi(
      <SignReceivablesPanelView
        slug="demo"
        canWriteSign
        data={{
          todayYmd: TODAY,
          totalMatched: 0,
          summary: {
            overdueTotal: '0',
            overdueCount: 0,
            dueSoonTotal: '0',
            dueSoonCount: 0,
            pendingTotal: '0',
            pendingCount: 0,
            paidTotal: '0',
            paidCount: 0,
            waivedTotal: '0',
            waivedCount: 0,
          },
          items: [],
        }}
        isLoading={false}
        isError={false}
        bucketFilter="paid"
        onBucketFilterChange={() => {}}
        search=""
        onSearchChange={() => {}}
        selectedIds={[]}
        onToggleRow={() => {}}
        onToggleSelectAllVisible={() => {}}
        onExportCsv={() => {}}
        onOpenBatchRemind={() => {}}
        batchDialogOpen={false}
        batchChannel="email"
        onBatchChannelChange={() => {}}
        batchSending={false}
        batchOutcomes={null}
        onCloseBatchDialog={() => {}}
        onSubmitBatchRemind={() => {}}
        calendarInstallments={[makeInstallment({ id: envId(802), dueDate: '2026-12-26' })]}
        renewals={[makeRenewal(803)]}
      />,
    );
    expect(html).toContain(`data-testid="sign-renewal-calendar-row-${envId(802)}"`);
    expect(html).toContain(`data-testid="sign-renewal-calendar-row-renewal:${envId(803)}"`);
  });

  it('keeps VI/EN parity for sign.renewalCalendar without em dashes or forbidden terms', () => {
    expect(Object.keys(vi.sign.renewalCalendar).sort()).toEqual(Object.keys(en.sign.renewalCalendar).sort());
    // Parameter names match across locales (both wrap counts in the same ICU plural, so the typed arguments match).
    const params = (value: string) =>
      Array.from(new Set(Array.from(value.matchAll(/\{([a-z]+)\s*[,}]/gi), (match) => match[1]))).sort();
    for (const key of Object.keys(vi.sign.renewalCalendar) as Array<keyof typeof vi.sign.renewalCalendar>) {
      expect(params(en.sign.renewalCalendar[key])).toEqual(params(vi.sign.renewalCalendar[key]));
    }
    // Each rendered text (each plural branch on its own) stays short.
    const branches = (value: string): string[] => {
      const inner = Array.from(value.matchAll(/(?:one|other) \{([^{}]*)\}/g), (match) => match[1] ?? '');
      return inner.length > 0 ? inner : [value];
    };
    for (const val of [...Object.values(vi.sign.renewalCalendar), ...Object.values(en.sign.renewalCalendar)]) {
      for (const text of branches(val)) expect(text.length).toBeLessThanOrEqual(140);
      expect(val).not.toMatch(/[\u2014\u2013]/);
      expect(val.toLowerCase()).not.toContain('trợ lý');
      expect(val.toLowerCase()).not.toContain('assistant');
    }
  });
});
