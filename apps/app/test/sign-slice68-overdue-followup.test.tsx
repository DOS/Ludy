// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for eSign Wave 15 Package BD / Slice 68:
// - Deterministic aging buckets (>7d, 1-7d, due <=3d, excludes >3d & paid/waived/voided)
// - Exact Decimal summation (0.10 + 0.20 = 0.30, 18-digit VND, signed credit adjustments, multi-currency separation)
// - Zalo / SMS / Counterparty consolidated reminder copy with and without bank profile
// - UTF-8 BOM + CRLF + formula-injection-neutralized CSV export
// - SignOverdueFollowupPanel & SignReceivablesPanelView SSR rendering + VI/EN i18n parity
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import type {
  SignInstallmentPortfolioItem,
  SignInstallmentPortfolioListResult,
  SignRadarDepositItem,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  OVERDUE_CSV_UTF8_BOM,
  buildCounterpartyConsolidatedZaloReminder,
  buildOverdueFollowupCsv,
  buildOverdueFollowupQueue,
  buildSmsPaymentReminderText,
  buildZaloPaymentReminderText,
  diffYmdDays,
  formatOverdueMoney,
  formatYmdDisplay,
  overdueFollowupCsvFilename,
  sanitizeOverdueCsvCell,
  type OverdueBankProfile,
  type OverdueCounterpartyGroup,
} from '../src/lib/sign-overdue-followup.ts';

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
  },
}));

import { SignOverdueFollowupPanel } from '../src/components/sign/sign-overdue-followup-panel.tsx';
import { SignReceivablesPanelView } from '../src/components/sign/sign-receivables-panel.tsx';

function makeInstallment(
  overrides: Partial<SignInstallmentPortfolioItem> & { id: string; dueDate: string | null },
): SignInstallmentPortfolioItem {
  return {
    envelopeId: '01950000-0000-7000-8000-000000000100',
    envelopeTitle: 'Hợp đồng dịch vụ thiết kế',
    envelopeStatus: 'completed',
    seq: 1,
    label: 'Đợt 1 - Đặt cọc',
    amount: '15000000',
    currency: 'VND',
    percent: '50',
    dueTrigger: null,
    paymentCode: 'CK-INST0001',
    status: 'pending',
    bucket: 'overdue',
    paidAt: null,
    paidNote: null,
    autoRemindEnabled: false,
    lastRemindedAt: null,
    reminderCount: 1,
    signerName: 'Nguyễn Văn An',
    signerEmail: 'an@example.com',
    ...overrides,
  };
}

function makeDeposit(
  overrides: Partial<SignRadarDepositItem> & { envelopeId: string; memoToken: string },
): SignRadarDepositItem {
  return {
    title: 'Hợp đồng cung cấp phần mềm',
    amount: '25000000',
    currency: 'VND',
    dueDays: 7,
    dueDate: '2026-12-01',
    daysUntilDue: -9,
    completedAt: '2026-11-24T08:00:00.000Z',
    signerNoticeAt: null,
    financeBankAccount: null,
    signerName: 'Nguyễn Văn An',
    ...overrides,
  };
}

const SAMPLE_BANK: OverdueBankProfile = {
  bankName: 'Vietcombank',
  bankCode: 'VCB',
  accountNumber: '0123456789',
  accountHolder: 'CONG TY TNHH MINH PHAT',
};

describe('sign-overdue-followup aging buckets, Decimal accuracy & multi-currency honesty', () => {
  it('computes exact UTC day differences and rejects invalid calendar dates', () => {
    expect(diffYmdDays('2026-12-02', '2026-12-10')).toBe(-8);
    expect(diffYmdDays('2026-12-03', '2026-12-10')).toBe(-7);
    expect(diffYmdDays('2026-12-09', '2026-12-10')).toBe(-1);
    expect(diffYmdDays('2026-12-10', '2026-12-10')).toBe(0);
    expect(diffYmdDays('2026-12-13', '2026-12-10')).toBe(3);
    expect(diffYmdDays('2026-12-14', '2026-12-10')).toBe(4);
    expect(diffYmdDays('2026-02-30', '2026-12-10')).toBeNull();
    expect(diffYmdDays('not-a-date', '2026-12-10')).toBeNull();
    expect(formatYmdDisplay('2026-12-01')).toBe('01/12/2026');
  });

  it('classifies >7d, 1-7d, and due <=3d accurately, excludes due 4d and paid/waived/voided, and deduplicates deposits', () => {
    const todayYmd = '2026-12-10';
    const queue = buildOverdueFollowupQueue({
      todayYmd,
      installments: [
        makeInstallment({
          id: 'inst-gt7',
          dueDate: '2026-12-02', // -8d -> overdue_gt_7
          amount: '10000000',
          paymentCode: 'CK-GT7',
        }),
        makeInstallment({
          id: 'inst-1-7',
          dueDate: '2026-12-03', // -7d -> overdue_1_7
          amount: '5000000',
          paymentCode: 'CK-1TO7',
        }),
        makeInstallment({
          id: 'inst-today',
          dueDate: '2026-12-10', // 0d -> due_soon_3
          amount: '3000000',
          bucket: 'due_soon',
          paymentCode: 'CK-TODAY',
        }),
        makeInstallment({
          id: 'inst-due3',
          dueDate: '2026-12-13', // +3d -> due_soon_3
          amount: '2000000',
          bucket: 'due_soon',
          paymentCode: 'CK-DUE3',
        }),
        makeInstallment({
          id: 'inst-due4-excluded',
          dueDate: '2026-12-14', // +4d -> excluded
          amount: '9999999',
          bucket: 'due_soon',
          paymentCode: 'CK-DUE4',
        }),
        makeInstallment({
          id: 'inst-paid-excluded',
          dueDate: '2026-12-01',
          status: 'paid',
          bucket: 'paid',
          amount: '8888888',
          paymentCode: 'CK-PAID',
        }),
        makeInstallment({
          id: 'inst-voided-excluded',
          dueDate: '2026-12-01',
          envelopeStatus: 'voided',
          amount: '7777777',
          paymentCode: 'CK-VOID',
        }),
      ],
      deposits: [
        // Duplicate of inst-gt7 (same envelopeId + memoToken) -> must be deduplicated
        makeDeposit({
          envelopeId: '01950000-0000-7000-8000-000000000100',
          memoToken: 'ck-gt7',
          dueDate: '2026-12-02',
          amount: '10000000',
        }),
        // Distinct overdue deposit
        makeDeposit({
          envelopeId: '01950000-0000-7000-8000-000000000200',
          memoToken: 'DEP-UNIQUE01',
          dueDate: '2026-12-01', // -9d -> overdue_gt_7
          amount: '25000000',
          signerName: 'Trần Thị Bình',
        }),
      ],
    });

    expect(queue.items).toHaveLength(5);
    expect(queue.buckets.overdue_gt_7.count).toBe(2);
    expect(queue.buckets.overdue_gt_7.totalsByCurrency[0]?.total).toBe('35000000');
    expect(queue.buckets.overdue_1_7.count).toBe(1);
    expect(queue.buckets.overdue_1_7.totalsByCurrency[0]?.total).toBe('5000000');
    expect(queue.buckets.due_soon_3.count).toBe(2);
    expect(queue.buckets.due_soon_3.totalsByCurrency[0]?.total).toBe('5000000');

    // Most overdue item first (-9d before -8d)
    expect(queue.items[0]?.paymentCode).toBe('DEP-UNIQUE01');
    expect(queue.items[0]?.daysOverdue).toBe(9);
    expect(queue.items[1]?.paymentCode).toBe('CK-GT7');
    expect(queue.items[1]?.daysOverdue).toBe(8);
  });

  it('preserves exact Decimal math (0.10 + 0.20 = 0.30, 18-digit VND, signed credits) and never sums VND + USD together', () => {
    const todayYmd = '2026-12-10';
    const queue = buildOverdueFollowupQueue({
      todayYmd,
      installments: [
        makeInstallment({
          id: 'vnd-huge-1',
          dueDate: '2026-12-01',
          amount: '100000000000000001',
          currency: 'VND',
          paymentCode: 'CK-HUGE1',
          signerName: 'Đối tác A',
        }),
        makeInstallment({
          id: 'vnd-huge-2',
          dueDate: '2026-12-01',
          amount: '100000000000000002',
          currency: 'VND',
          paymentCode: 'CK-HUGE2',
          signerName: 'Đối tác A',
        }),
        // Signed credit adjustment (-500000 VND)
        makeInstallment({
          id: 'vnd-credit',
          dueDate: '2026-12-05',
          amount: '-500000',
          currency: 'VND',
          paymentCode: 'CK-CREDIT',
          signerName: 'Đối tác B',
        }),
        makeInstallment({
          id: 'vnd-charge',
          dueDate: '2026-12-05',
          amount: '1000000',
          currency: 'VND',
          paymentCode: 'CK-CHARGE',
          signerName: 'Đối tác B',
        }),
      ],
      deposits: [
        makeDeposit({
          envelopeId: '01950000-0000-7000-8000-000000000301',
          memoToken: 'USD-1',
          dueDate: '2026-12-01',
          amount: '0.10',
          currency: 'USD',
          signerName: 'Đối tác A',
        }),
        makeDeposit({
          envelopeId: '01950000-0000-7000-8000-000000000302',
          memoToken: 'USD-2',
          dueDate: '2026-12-01',
          amount: '0.20',
          currency: 'USD',
          signerName: 'Đối tác A',
        }),
      ],
    });

    // Multi-currency honesty: VND and USD kept strictly separate
    expect(queue.totalsByCurrency.map((entry) => entry.currency)).toEqual(['VND', 'USD']);
    const totalVnd = queue.totalsByCurrency.find((entry) => entry.currency === 'VND');
    const totalUsd = queue.totalsByCurrency.find((entry) => entry.currency === 'USD');
    expect(totalVnd?.total).toBe('200000000000500003');
    expect(totalUsd?.total).toBe('0.30');
    expect(totalUsd?.decimal.toFixed(2)).toBe('0.30');

    // Counterparty A has both VND and USD separated honestly
    const partyA = queue.counterparties.find((group) => group.name === 'Đối tác A');
    expect(partyA).toBeDefined();
    expect(partyA?.totalsByCurrency.map((entry) => `${entry.currency}:${entry.total}`)).toEqual([
      'VND:200000000000000003',
      'USD:0.30',
    ]);

    // Counterparty B signed credit adjustment: 1000000 + (-500000) = 500000
    const partyB = queue.counterparties.find((group) => group.name === 'Đối tác B');
    expect(partyB?.totalsByCurrency[0]?.total).toBe('500000');

    expect(formatOverdueMoney('0.30', 'USD', 'en')).toBe('0.30 USD');
    expect(formatOverdueMoney('0.30', 'USD', 'vi')).toBe('0,30 USD');
    expect(formatOverdueMoney('-500000', 'VND', 'vi')).toBe('-500.000 VND');
  });
});

describe('sign-overdue-followup Zalo/SMS reminders & formula-safe CSV export', () => {
  it('generates polite VI/EN Zalo, SMS, and consolidated reminders with and without bank profile', () => {
    const queue = buildOverdueFollowupQueue({
      todayYmd: '2026-12-10',
      installments: [
        makeInstallment({
          id: 'inst-rem-1',
          dueDate: '2026-12-01',
          amount: '15000000',
          paymentCode: 'CK-AB12CD34',
          signerName: 'Nguyễn Văn An',
        }),
      ],
      deposits: [
        makeDeposit({
          envelopeId: '01950000-0000-7000-8000-000000000401',
          memoToken: 'DEP-USD99',
          dueDate: '2026-12-08',
          amount: '250.50',
          currency: 'USD',
          signerName: 'Nguyễn Văn An',
        }),
      ],
    });

    const first = queue.items[0]!;
    const group: OverdueCounterpartyGroup = queue.counterparties[0]!;

    const zaloViWithBank = buildZaloPaymentReminderText(first, SAMPLE_BANK, 'vi');
    expect(zaloViWithBank).toContain('Nguyễn Văn An');
    expect(zaloViWithBank).toContain('15.000.000 VND');
    expect(zaloViWithBank).toContain('quá hạn 9 ngày');
    expect(zaloViWithBank).toContain('Vietcombank');
    expect(zaloViWithBank).toContain('0123456789');
    expect(zaloViWithBank).toContain('CONG TY TNHH MINH PHAT');
    expect(zaloViWithBank).toContain('CK-AB12CD34');
    expect(zaloViWithBank).not.toMatch(/[\u2014\u2013]/);

    const zaloViNoBank = buildZaloPaymentReminderText(first, null, 'vi');
    expect(zaloViNoBank).toContain('CK-AB12CD34');
    expect(zaloViNoBank).not.toContain('Vietcombank');
    expect(zaloViNoBank).not.toContain('STK');

    const smsEnWithBank = buildSmsPaymentReminderText(first, SAMPLE_BANK, 'en');
    expect(smsEnWithBank).toContain('15,000,000 VND');
    expect(smsEnWithBank).toContain('9d overdue');
    expect(smsEnWithBank).toContain('Vietcombank');
    expect(smsEnWithBank).toContain('CK-AB12CD34');

    const smsEnNoBank = buildSmsPaymentReminderText(first, null, 'en');
    expect(smsEnNoBank).toContain('CK-AB12CD34');
    expect(smsEnNoBank).not.toContain('Bank:');

    const consolidatedVi = buildCounterpartyConsolidatedZaloReminder(group, SAMPLE_BANK, 'vi');
    expect(consolidatedVi).toContain('15.000.000 VND + 250,50 USD');
    expect(consolidatedVi).toContain('CK-AB12CD34');
    expect(consolidatedVi).toContain('DEP-USD99');
    expect(consolidatedVi).toContain('Vietcombank');

    const consolidatedEn = buildCounterpartyConsolidatedZaloReminder(group, null, 'en');
    expect(consolidatedEn).toContain('15,000,000 VND + 250.50 USD');
    expect(consolidatedEn).not.toContain('Vietcombank');
  });

  it('neutralizes formula injection on raw and trimmed cells and outputs UTF-8 BOM + CRLF CSV', () => {
    expect(sanitizeOverdueCsvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(sanitizeOverdueCsvCell('  +1')).toBe("'  +1");
    expect(sanitizeOverdueCsvCell('-2')).toBe("'-2");
    expect(sanitizeOverdueCsvCell('@cmd')).toBe("'@cmd");
    expect(sanitizeOverdueCsvCell('\t=1')).toBe("'\t=1");
    expect(sanitizeOverdueCsvCell('\r=2')).toBe('"\'\r=2"');
    expect(sanitizeOverdueCsvCell('\n=3')).toBe('"\'\n=3"');
    expect(sanitizeOverdueCsvCell('Normal, "quoted"')).toBe('"Normal, ""quoted"""');

    const queue = buildOverdueFollowupQueue({
      todayYmd: '2026-12-10',
      installments: [
        makeInstallment({
          id: 'csv-1',
          dueDate: '2026-12-01',
          envelopeTitle: '=CMD("calc")',
          signerName: '  +Nguyen Van A',
          paymentCode: '@MEMO01',
          amount: '15000000',
        }),
      ],
    });

    const csvVi = buildOverdueFollowupCsv(queue.items, 'vi');
    expect(csvVi.startsWith(OVERDUE_CSV_UTF8_BOM)).toBe(true);
    const lines = csvVi.slice(OVERDUE_CSV_UTF8_BOM.length).split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('Hợp đồng');
    expect(lines[1]).toContain('"\'=CMD(""calc"")"');
    expect(lines[1]).toContain("'+Nguyen Van A");
    expect(lines[1]).toContain("'@MEMO01");

    const directCsv = buildOverdueFollowupCsv(
      [
        {
          ...queue.items[0]!,
          counterpartyName: '  +Nguyen Van A',
          paymentCode: '\t=1+1',
        },
      ],
      'vi',
    );
    const directLines = directCsv.slice(OVERDUE_CSV_UTF8_BOM.length).split('\r\n');
    expect(directLines[1]).toContain("'  +Nguyen Van A");
    expect(directLines[1]).toContain("'\t=1+1");

    const csvEn = buildOverdueFollowupCsv(queue.items, 'en');
    expect(csvEn.slice(OVERDUE_CSV_UTF8_BOM.length).split('\r\n')[0]).toContain('Aging bucket');
    expect(overdueFollowupCsvFilename('2026-12-10')).toBe(
      'ludy-sign-overdue-followup-2026-12-10.csv',
    );
  });
});

describe('SignOverdueFollowupPanel SSR rendering, backward compatibility & i18n parity', () => {
  it('renders aging chips, counterparty rollup, Zalo/SMS buttons, and CSV export in SSR', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <SignOverdueFollowupPanel
          slug="demo"
          todayYmd="2026-12-10"
          bankProfile={SAMPLE_BANK}
          installments={[
            makeInstallment({
              id: 'ssr-inst-1',
              dueDate: '2026-12-01',
              amount: '15000000',
              paymentCode: 'CK-SSR01',
              signerName: 'Nguyễn Văn An',
            }),
          ]}
          deposits={[
            makeDeposit({
              envelopeId: '01950000-0000-7000-8000-000000000501',
              memoToken: 'DEP-SSR02',
              dueDate: '2026-12-08',
              amount: '5000000',
              signerName: 'Trần Thị Bình',
            }),
          ]}
        />
      </IntlProvider>,
    );

    expect(html).toContain('data-testid="sign-overdue-followup-panel"');
    expect(html).toContain('data-testid="sign-overdue-bucket-overdue_gt_7"');
    expect(html).toContain('data-testid="sign-overdue-bucket-overdue_1_7"');
    expect(html).toContain('data-testid="sign-overdue-bucket-due_soon_3"');
    expect(html).toContain('data-testid="sign-overdue-counterparty-rollup"');
    expect(html).toContain('data-testid="sign-overdue-export-csv-btn"');
    expect(html).toContain('data-testid="sign-overdue-copy-zalo-ssr-inst-1"');
    expect(html).toContain('data-testid="sign-overdue-copy-sms-ssr-inst-1"');
    expect(html).toContain('15.000.000 VND');
    expect(html).toContain('5.000.000 VND');
    expect(html).toContain('CK-SSR01');
    expect(html).toContain('DEP-SSR02');
  });

  it('renders compact zero-overdue badge when queue is empty', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <SignOverdueFollowupPanel slug="demo" todayYmd="2026-12-10" installments={[]} deposits={[]} />
      </IntlProvider>,
    );

    expect(html).toContain('data-testid="sign-overdue-followup-panel"');
    expect(html).toContain('data-testid="sign-overdue-empty-badge"');
    expect(html).not.toContain('data-testid="sign-overdue-export-csv-btn"');
  });

  it('keeps SignReceivablesPanelView 100% backward compatible without optional radarDeposits or depositProfile props', () => {
    const sampleData: SignInstallmentPortfolioListResult = {
      todayYmd: '2026-12-10',
      totalMatched: 1,
      summary: {
        overdueTotal: '15000000',
        overdueCount: 1,
        dueSoonTotal: '0',
        dueSoonCount: 0,
        pendingTotal: '0',
        pendingCount: 0,
        paidTotal: '0',
        paidCount: 0,
        waivedTotal: '0',
        waivedCount: 0,
      },
      items: [
        makeInstallment({
          id: 'compat-1',
          dueDate: '2026-12-01',
          amount: '15000000',
          paymentCode: 'CK-COMPAT',
        }),
      ],
    };

    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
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
        />
      </IntlProvider>,
    );

    expect(html).toContain('data-testid="sign-receivables-panel"');
    expect(html).toContain('data-testid="sign-overdue-followup-panel"');
    expect(html).toContain('CK-COMPAT');
  });

  it('maintains VI/EN i18n parity for sign.overdueReceivables without em dashes or forbidden terms', () => {
    expect(Object.keys(vi.sign.overdueReceivables).sort()).toEqual(
      Object.keys(en.sign.overdueReceivables).sort(),
    );
    const viValues = Object.values(vi.sign.overdueReceivables);
    const enValues = Object.values(en.sign.overdueReceivables);
    for (const val of [...viValues, ...enValues]) {
      expect(val.length).toBeLessThanOrEqual(140);
      expect(val).not.toMatch(/[\u2014\u2013]/);
      expect(val.toLowerCase()).not.toContain('trợ lý');
      expect(val.toLowerCase()).not.toContain('assistant');
    }
  });
});
