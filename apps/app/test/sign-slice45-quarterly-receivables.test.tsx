// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR rendering tests for eSign Wave 8 Package AB / Slice 45 (#8003, Refs #3318, #3319):
// - Multi-sheet .xlsx workbook generation (PK magic bytes, Tong hop quy + Chi tiet dot thanh toan)
// - Formula-injection neutralization (^[=+\-@\t\r] on raw & trimStart)
// - Print/PDF A4 HTML summary with full HTML escaping (zero XSS) and tabular-nums
// - SignReceivablesPanelView quarter/year selectors, contract summary strip, and export buttons
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import type { SignInstallmentPortfolioListResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildQuarterlyReceivablesPrintHtml,
  buildQuarterlyReceivablesWorkbook,
  escapeQuarterlyHtml,
  neutralizeSpreadsheetCell,
  quarterlyReceivablesWorkbookFilename,
  type QuarterlyReceivablesExportInput,
} from '../src/lib/sign-receivables-quarterly-export.ts';
import { readFirstSheet } from '../src/lib/xlsx.ts';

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

import { SignReceivablesPanelView } from '../src/components/sign/sign-receivables-panel.tsx';

function makeExportInput(): QuarterlyReceivablesExportInput {
  return {
    locale: 'vi',
    orgName: '=CMD("evil") <script>alert(1)</script>',
    todayYmd: '2026-03-31',
    quarter: 'Q1',
    year: 2026,
    summary: {
      overdueTotal: '15000000',
      overdueCount: 1,
      dueSoonTotal: '5000000',
      dueSoonCount: 1,
      pendingTotal: '10000000',
      pendingCount: 1,
      paidTotal: '20000000',
      paidCount: 1,
      waivedTotal: '0',
      waivedCount: 0,
    },
    contractSummary: {
      distinctContracts: 2,
      signedContracts: 1,
      totalContractValueVnd: '50000000',
    },
    items: [
      {
        envelopeId: '01950000-0000-7000-8000-000000000010',
        envelopeTitle: '=SUM(A1:A5) <img src=x onerror=alert(2)>',
        envelopeStatus: 'completed',
        signerName: ' +Nguyen Van A',
        seq: 1,
        label: 'Dot 1 - Coc 50%',
        amount: '20000000',
        dueDate: '2026-02-15',
        bucket: 'paid',
        paymentCode: 'CK-Q1PAID01',
        paidAt: '2026-02-14T08:00:00.000Z',
        reminderCount: 0,
      },
      {
        envelopeId: '01950000-0000-7000-8000-000000000011',
        envelopeTitle: 'Hop dong Bao tri',
        envelopeStatus: 'sent',
        signerName: '@Counterparty',
        seq: 2,
        label: 'Dot 2 - Nghiem thu',
        amount: '15000000',
        dueDate: '2026-03-10',
        bucket: 'overdue',
        paymentCode: 'CK-Q1OVER02',
        paidAt: null,
        reminderCount: 2,
      },
    ],
    labels: {
      reportTitle: 'Bao cao tong hop hop dong & cong no VietQR',
      periodLabel: 'Q1/2026',
      sheetSummaryHeaderMetric: 'Chi tieu',
      sheetSummaryHeaderValue: 'Gia tri',
      metricPeriod: 'Ky bao cao',
      metricOrgName: 'Don vi',
      metricReportDate: 'Ngay lap bao cao',
      metricDistinctContracts: 'Tong so hop dong phat sinh',
      metricSignedContracts: 'So hop dong da ky hoan tat',
      metricTotalValueVnd: 'Tong gia tri phai thu (VND)',
      metricCollectedVnd: 'Da thu (VND)',
      metricPendingVnd: 'Cho thanh toan (VND)',
      metricOverdueVnd: 'Qua han (VND)',
      metricWaivedVnd: 'Da mien giam (VND)',
      colContract: 'Hop dong',
      colCounterparty: 'Doi tac',
      colInstallment: 'Dot thanh toan',
      colAmountVnd: 'So tien (VND)',
      colDueDate: 'Ngay den han',
      colStatus: 'Trang thai',
      colPaymentCode: 'Ma chuyen khoan',
      colPaidAt: 'Ngay thanh toan',
      colReminderCount: 'So lan nhac',
      printSectionSummary: 'I. Tong hop ky bao cao',
      printSectionDetails: 'II. Chi tiet cac dot thanh toan',
      printEmptyDetails: 'Khong co dot thanh toan nao.',
      printSignPreparedBy: 'Nguoi lap bieu',
      printSignChiefAccountant: 'Ke toan truong',
      printSignDirector: 'Giam doc',
      bucketLabels: {
        overdue: 'Qua han',
        due_soon: 'Sap den han',
        pending: 'Cho thanh toan',
        paid: 'Da thu',
        waived: 'Da mien',
      },
    },
  };
}

describe('sign-receivables-quarterly-export .xlsx & print/PDF (#8003)', () => {
  it('neutralizes formula prefixes on raw and leading-whitespace cells', () => {
    expect(neutralizeSpreadsheetCell('=1+1')).toBe("'=1+1");
    expect(neutralizeSpreadsheetCell(' +2')).toBe("' +2");
    expect(neutralizeSpreadsheetCell('-3')).toBe("'-3");
    expect(neutralizeSpreadsheetCell('@cmd')).toBe("'@cmd");
    expect(neutralizeSpreadsheetCell('\t=4')).toBe("'\t=4");
    expect(neutralizeSpreadsheetCell('\r=5')).toBe("'\r=5");
    expect(neutralizeSpreadsheetCell('Normal')).toBe('Normal');
  });

  it('escapes HTML special characters cleanly', () => {
    expect(escapeQuarterlyHtml('<script>alert("x") & \'y\'</script>')).toBe(
      '&lt;script&gt;alert(&quot;x&quot;) &amp; &#39;y&#39;&lt;/script&gt;',
    );
  });

  it('generates a valid multi-sheet .xlsx workbook with PK magic bytes and formula neutralization', async () => {
    const input = makeExportInput();
    const bytes = buildQuarterlyReceivablesWorkbook(input);

    // ZIP / .xlsx magic bytes: 'P' (0x50), 'K' (0x4B)
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);

    // Readable by internal xlsx reader with zero formulas/macros
    const firstSheet = await readFirstSheet(bytes, { refuseFormulas: true, refuseMacros: true });
    expect(firstSheet.get(2)?.get(1)?.value).toBe('Q1/2026');
    expect(firstSheet.get(3)?.get(1)?.value).toBe("'=CMD(\"evil\") <script>alert(1)</script>");
    expect(firstSheet.get(5)?.get(1)?.value).toBe('1');
    expect(firstSheet.get(6)?.get(1)?.value).toBe('2');
    expect(firstSheet.get(7)?.get(1)?.value).toBe('50000000');
    expect(firstSheet.get(8)?.get(1)?.value).toBe('20000000');
    expect(firstSheet.get(9)?.get(1)?.value).toBe('15000000');
    expect(firstSheet.get(10)?.get(1)?.value).toBe('15000000');

    // Verify both sheet names and formula neutralization in Sheet 2 XML
    const decoded = new TextDecoder().decode(bytes);
    expect(decoded).toContain('name="Tong hop quy"');
    expect(decoded).toContain('name="Chi tiet dot thanh toan"');
    expect(decoded).toContain("'=SUM(A1:A5)");
    expect(decoded).toContain("' +Nguyen Van A");
    expect(decoded).toContain("'@Counterparty");

    expect(quarterlyReceivablesWorkbookFilename('Q1', 2026, '2026-03-31')).toBe(
      'ludy-sign-receivables-Q1-2026.xlsx',
    );
    expect(quarterlyReceivablesWorkbookFilename(undefined, undefined, '2026-03-31')).toBe(
      'ludy-sign-receivables-2026-03-31.xlsx',
    );
  });

  it('builds print-ready A4 HTML with full XSS escaping and tabular-nums', () => {
    const html = buildQuarterlyReceivablesPrintHtml(makeExportInput());
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('font-variant-numeric: tabular-nums');
    expect(html).toContain('Q1/2026');
    expect(html).toContain('50.000.000 VND');
    expect(html).toContain('CK-Q1PAID01');
    // Must escape all script/img tags
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(2)&gt;');
  });
});

describe('SignReceivablesPanelView quarterly controls, export buttons & i18n (#8003)', () => {
  it('renders quarter/year selectors, contract summary strip, Excel/PDF/CSV buttons, and preserves Slice 36 testids', () => {
    const sampleData: SignInstallmentPortfolioListResult = {
      todayYmd: '2026-03-31',
      orgName: 'Cong ty TNHH Minh Phat',
      totalMatched: 1,
      summary: {
        overdueTotal: '15000000',
        overdueCount: 1,
        dueSoonTotal: '0',
        dueSoonCount: 0,
        pendingTotal: '0',
        pendingCount: 0,
        paidTotal: '20000000',
        paidCount: 1,
        waivedTotal: '0',
        waivedCount: 0,
      },
      contractSummary: {
        distinctContracts: 2,
        signedContracts: 1,
        totalContractValueVnd: '35000000',
      },
      items: [
        {
          id: '01950000-0000-7000-8000-000000000001',
          envelopeId: '01950000-0000-7000-8000-000000000010',
          envelopeTitle: 'Hop dong Q1',
          envelopeStatus: 'completed',
          seq: 1,
          label: 'Dot 1',
          amount: '15000000',
          currency: 'VND',
          percent: '50',
          dueDate: '2026-03-01',
          dueTrigger: null,
          paymentCode: 'CK-Q1TEST01',
          status: 'pending',
          bucket: 'overdue',
          paidAt: null,
          paidNote: null,
          autoRemindEnabled: false,
          lastRemindedAt: null,
          reminderCount: 1,
          signerName: 'Nguyen Van A',
          signerEmail: 'a@example.com',
        },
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
          quarterFilter="Q1"
          onQuarterFilterChange={() => {}}
          yearFilter={2026}
          onYearFilterChange={() => {}}
          yearOptions={[2027, 2026, 2025]}
          search=""
          onSearchChange={() => {}}
          selectedIds={[]}
          onToggleRow={() => {}}
          onToggleSelectAllVisible={() => {}}
          onExportCsv={() => {}}
          onExportXlsx={() => {}}
          onPrintSummary={() => {}}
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
    expect(html).toContain('data-testid="sign-receivables-kpi-strip"');
    expect(html).toContain('data-testid="sign-receivables-contract-summary"');
    expect(html).toContain('data-testid="sign-receivables-quarter-select"');
    expect(html).toContain('data-testid="sign-receivables-year-select"');
    expect(html).toContain('data-testid="sign-receivables-export-xlsx-btn"');
    expect(html).toContain('data-testid="sign-receivables-print-pdf-btn"');
    expect(html).toContain('data-testid="sign-receivables-export-csv-btn"');
    expect(html).toContain('data-testid="sign-receivables-batch-remind-btn"');
    expect(html).toContain('Q1/2026');
    expect(html).toContain('35.000.000 VND');
  });

  it('maintains VI/EN i18n parity for sign.receivables without em dashes', () => {
    expect(Object.keys(vi.sign.receivables).sort()).toEqual(Object.keys(en.sign.receivables).sort());
    const serialized = JSON.stringify(vi.sign.receivables) + JSON.stringify(en.sign.receivables);
    expect(serialized).not.toMatch(/[\u2014\u2013]/);
  });
});
