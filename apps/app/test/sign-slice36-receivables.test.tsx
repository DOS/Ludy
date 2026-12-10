// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR rendering tests for eSign Wave 6 Package S / Slice 36 (#7881):
// - Formula-safe accountant CSV export (UTF-8 BOM, ^[=+\-@\t\r] neutralization on raw & trimStart, RFC 4180 quoting)
// - SignReceivablesPanelView KPI strip, filter pills, and batch reminder confirmation dialog SSR rendering
// - Max-20 batch reminder cap and VI/EN i18n parity
import type { ReactNode } from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import type { SignInstallmentPortfolioListResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import {
  CSV_UTF8_BOM,
  buildSignReceivablesCsv,
  sanitizeCsvCell,
  signReceivablesCsvFilename,
} from '../src/lib/sign-receivables-csv.ts';

vitest.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => h('a', { href: to }, children),
  };
});

vitest.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      h(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: wrap('div'),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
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

import {
  SIGN_RECEIVABLES_BATCH_REMIND_MAX,
  SignReceivablesPanelView,
  capBatchReminderIds,
  formatReceivableVnd,
} from '../src/components/sign/sign-receivables-panel.tsx';

describe('sign-receivables-csv formula-safe accountant CSV export (#7881)', () => {
  it('neutralizes formula injection prefixes on raw and leading-whitespace cells and applies RFC 4180 quoting', () => {
    expect(sanitizeCsvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(sanitizeCsvCell(' +1')).toBe("' +1");
    expect(sanitizeCsvCell('-2')).toBe("'-2");
    expect(sanitizeCsvCell('@cmd')).toBe("'@cmd");
    expect(sanitizeCsvCell('\t=1')).toBe("'\t=1");
    expect(sanitizeCsvCell('\r=1')).toBe('"\'\r=1"');
    expect(sanitizeCsvCell('Cong ty "A", TNHH')).toBe('"Cong ty ""A"", TNHH"');
    expect(sanitizeCsvCell('Normal text')).toBe('Normal text');
  });

  it('prepends UTF-8 BOM, formats exact Decimal VND amounts, and escapes dangerous contract/counterparty fields', () => {
    const csv = buildSignReceivablesCsv(
      [
        {
          envelopeTitle: '=CMD("calc")',
          signerName: ' +Nguyen Van A',
          seq: 1,
          label: 'Dot 1, coc 50%',
          amount: '15000000',
          dueDate: '2026-12-15',
          bucket: 'overdue',
          paymentCode: 'CK-AB12CD34',
          paidAt: null,
          reminderCount: 2,
        },
      ],
      {
        headers: {
          contractTitle: 'Hop dong',
          counterparty: 'Doi tac',
          installment: 'Dot thanh toan',
          amountVnd: 'So tien (VND)',
          dueDate: 'Ngay den han',
          statusBucket: 'Trang thai',
          paymentCode: 'Ma chuyen khoan',
          paidAt: 'Ngay thanh toan',
          reminderCount: 'So lan nhac',
        },
        bucketLabels: {
          overdue: 'Qua han',
          due_soon: 'Sap den han',
          pending: 'Cho thanh toan',
          paid: 'Da thu',
          waived: 'Da mien',
        },
      },
    );

    expect(csv.startsWith(CSV_UTF8_BOM)).toBe(true);
    const lines = csv.slice(CSV_UTF8_BOM.length).split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('"\'=CMD(""calc"")"');
    expect(lines[1]).toContain("' +Nguyen Van A");
    expect(lines[1]).toContain('"#1 - Dot 1, coc 50%"');
    expect(lines[1]).toContain(',15000000,');
    expect(lines[1]).toContain(',CK-AB12CD34,,2');
    expect(signReceivablesCsvFilename('2026-12-10')).toBe('ludy-sign-receivables-2026-12-10.csv');
  });
});

describe('SignReceivablesPanelView SSR rendering, max-20 cap, and i18n parity (#7881)', () => {
  it('enforces max-20 unique selection cap for batch reminders', () => {
    expect(SIGN_RECEIVABLES_BATCH_REMIND_MAX).toBe(20);
    const input = Array.from({ length: 25 }, (_, i) => `inst-${i}`);
    const capped = capBatchReminderIds([...input, 'inst-0', 'inst-1']);
    expect(capped).toHaveLength(20);
    expect(capped[0]).toBe('inst-0');
    expect(capped[19]).toBe('inst-19');
  });

  it('formats VND amounts via Decimal without JS float math', () => {
    expect(formatReceivableVnd('15000000', 'vi')).toBe('15.000.000 VND');
    expect(formatReceivableVnd('15000000', 'en')).toBe('15,000,000 VND');
  });

  it('renders KPI strip, filter pills, export CSV button, and batch reminder confirmation dialog in SSR', () => {
    const sampleData: SignInstallmentPortfolioListResult = {
      todayYmd: '2026-12-10',
      totalMatched: 2,
      summary: {
        overdueTotal: '15000000',
        overdueCount: 1,
        dueSoonTotal: '5000000',
        dueSoonCount: 1,
        pendingTotal: '0',
        pendingCount: 0,
        paidTotal: '10000000',
        paidCount: 1,
        waivedTotal: '0',
        waivedCount: 0,
      },
      items: [
        {
          id: '01950000-0000-7000-8000-000000000001',
          envelopeId: '01950000-0000-7000-8000-000000000010',
          envelopeTitle: 'Hop dong dich vu thiet ke',
          envelopeStatus: 'sent',
          seq: 1,
          label: 'Dot 1 - Dat coc',
          amount: '15000000',
          currency: 'VND',
          percent: '50',
          dueDate: '2026-12-01',
          dueTrigger: null,
          paymentCode: 'CK-AB12CD34',
          status: 'pending',
          bucket: 'overdue',
          paidAt: null,
          paidNote: null,
          autoRemindEnabled: false,
          lastRemindedAt: null,
          reminderCount: 1,
          signerName: 'Nguyen Van An',
          signerEmail: 'an@example.com',
        },
        {
          id: '01950000-0000-7000-8000-000000000002',
          envelopeId: '01950000-0000-7000-8000-000000000011',
          envelopeTitle: 'Hop dong bao tri',
          envelopeStatus: 'completed',
          seq: 2,
          label: 'Dot 2 - Nghiem thu',
          amount: '5000000',
          currency: 'VND',
          percent: '50',
          dueDate: '2026-12-14',
          dueTrigger: null,
          paymentCode: 'CK-EF56GH78',
          status: 'pending',
          bucket: 'due_soon',
          paidAt: null,
          paidNote: null,
          autoRemindEnabled: true,
          lastRemindedAt: null,
          reminderCount: 0,
          signerName: 'Tran Thi Binh',
          signerEmail: null,
        },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(
        IntlProvider,
        { locale: 'vi', messages: vi },
        createElement(SignReceivablesPanelView, {
          slug: 'demo',
          canWriteSign: true,
          data: sampleData,
          isLoading: false,
          isError: false,
          bucketFilter: 'all',
          onBucketFilterChange: () => {},
          search: '',
          onSearchChange: () => {},
          selectedIds: ['01950000-0000-7000-8000-000000000001'],
          onToggleRow: () => {},
          onToggleSelectAllVisible: () => {},
          onExportCsv: () => {},
          onOpenBatchRemind: () => {},
          batchDialogOpen: true,
          batchChannel: 'email',
          onBatchChannelChange: () => {},
          batchSending: false,
          batchOutcomes: null,
          onCloseBatchDialog: () => {},
          onSubmitBatchRemind: () => {},
        }),
      ),
    );

    expect(html).toContain('data-testid="sign-receivables-kpi-strip"');
    expect(html).toContain('15.000.000 VND');
    expect(html).toContain('data-testid="sign-receivables-filter-overdue"');
    expect(html).toContain('data-testid="sign-receivables-export-csv-btn"');
    expect(html).toContain('data-testid="sign-receivables-batch-remind-dialog"');
    expect(html).toContain('CK-AB12CD34');
  });

  it('maintains VI/EN i18n parity for sign.receivables, sign.tabs.receivables, and commands.sign.installment.portfolio_list without em dashes', () => {
    expect(Object.keys(vi.sign.receivables).sort()).toEqual(Object.keys(en.sign.receivables).sort());
    expect(vi.sign.tabs.receivables).toBeTruthy();
    expect(en.sign.tabs.receivables).toBeTruthy();
    expect(vi.commands.sign.installment.portfolio_list).toBeTruthy();
    expect(en.commands.sign.installment.portfolio_list).toBeTruthy();

    const serialized = JSON.stringify(vi.sign.receivables) + JSON.stringify(en.sign.receivables);
    expect(serialized).not.toMatch(/[\u2014\u2013]/);
  });
});
