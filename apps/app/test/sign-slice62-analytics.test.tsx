// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR rendering tests for eSign Wave 13 Package AV / Slice 62 (#8144):
// - Formula-safe UTF-8 CSV export (BOM, ^[=+\-@\t\r] neutralization on raw & trimStart, RFC 4180 quoting)
// - SignAnalyticsDrawerView SSR rendering (window selector, KPIs, truncation notice, tabs, tables, CSV buttons)
// - Deterministic 3-line performance insights (100% AI-off) and VI/EN i18n parity
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import type { SignAnalyticsSummaryResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  CSV_UTF8_BOM,
  buildSignStaffAnalyticsCsv,
  buildSignTemplateAnalyticsCsv,
  sanitizeAnalyticsCsvCell,
  signAnalyticsCsvFilename,
} from '../src/lib/sign-analytics-csv.ts';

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

vitest.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    getAnalyticsSummary: vitest.fn(),
  },
}));

import {
  SignAnalyticsDrawerView,
  buildAnalyticsInsights,
} from '../src/components/sign/sign-analytics-drawer.tsx';

const SAMPLE_HEADERS = {
  name: 'Staff',
  sentCount: 'Sent',
  completedCount: 'Completed',
  inProgressCount: 'In progress',
  declinedCount: 'Declined',
  expiredCount: 'Expired',
  completionRatePct: 'Completion %',
  avgTurnaroundHours: 'Avg time',
  medianTurnaroundHours: 'Median time',
};

const SAMPLE_SUMMARY: SignAnalyticsSummaryResult = {
  windowDays: 30,
  truncated: true,
  scannedCount: 2000,
  overall: {
    sentCount: 10,
    completedCount: 7,
    inProgressCount: 2,
    declinedCount: 1,
    expiredCount: 0,
    completionRatePct: '70.0',
    avgTurnaroundHours: '14.5',
    medianTurnaroundHours: '12.0',
  },
  byStaff: [
    {
      userId: '11111111-1111-4111-8111-111111111111',
      displayName: 'Nguyen Minh Anh',
      sentCount: 6,
      completedCount: 5,
      inProgressCount: 1,
      declinedCount: 0,
      expiredCount: 0,
      completionRatePct: '83.3',
      avgTurnaroundHours: '11.2',
      medianTurnaroundHours: '10.0',
    },
  ],
  byTemplate: [
    {
      templateId: '22222222-2222-4222-8222-222222222222',
      kind: 'template',
      templateTitle: 'Hop dong Dich vu Chuan',
      sentCount: 7,
      completedCount: 5,
      inProgressCount: 1,
      declinedCount: 1,
      expiredCount: 0,
      completionRatePct: '71.4',
      avgTurnaroundHours: '13.0',
      medianTurnaroundHours: '12.0',
    },
    {
      templateId: null,
      kind: 'standalone',
      templateTitle: null,
      sentCount: 3,
      completedCount: 2,
      inProgressCount: 1,
      declinedCount: 0,
      expiredCount: 0,
      completionRatePct: '66.7',
      avgTurnaroundHours: '18.0',
      medianTurnaroundHours: '18.0',
    },
  ],
};

describe('sign-analytics-csv formula-safe UTF-8 CSV export (#8144)', () => {
  it('neutralizes formula injection prefixes on raw and leading-whitespace cells and applies RFC 4180 quoting', () => {
    expect(sanitizeAnalyticsCsvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(sanitizeAnalyticsCsvCell('+1+2')).toBe("'+1+2");
    expect(sanitizeAnalyticsCsvCell('-2')).toBe("'-2");
    expect(sanitizeAnalyticsCsvCell('@cmd')).toBe("'@cmd");
    expect(sanitizeAnalyticsCsvCell('\t=1')).toBe("'\t=1");
    expect(sanitizeAnalyticsCsvCell('\r=1')).toBe('"\'\r=1"');
    expect(sanitizeAnalyticsCsvCell('  =CMD()')).toBe("'  =CMD()");
    expect(sanitizeAnalyticsCsvCell('Cong ty "A", TNHH')).toBe('"Cong ty ""A"", TNHH"');
    expect(sanitizeAnalyticsCsvCell('Normal text')).toBe('Normal text');
  });

  it('prepends UTF-8 BOM and builds staff and template CSVs with neutralized names', () => {
    const staffCsv = buildSignStaffAnalyticsCsv(
      [
        {
          userId: '11111111-1111-4111-8111-111111111111',
          displayName: '  =CMD("calc")',
          sentCount: 4,
          completedCount: 3,
          inProgressCount: 1,
          declinedCount: 0,
          expiredCount: 0,
          completionRatePct: '75.0',
          avgTurnaroundHours: '12.5',
          medianTurnaroundHours: '10.0',
        },
      ],
      SAMPLE_HEADERS,
    );
    expect(staffCsv.startsWith(CSV_UTF8_BOM)).toBe(true);
    const staffLines = staffCsv.slice(CSV_UTF8_BOM.length).split('\r\n');
    expect(staffLines).toHaveLength(2);
    expect(staffLines[1]).toContain('"\'  =CMD(""calc"")"');
    expect(staffLines[1]).toContain(',4,3,1,0,0,75.0,12.5,10.0');

    const tplCsv = buildSignTemplateAnalyticsCsv(
      [
        {
          templateId: '22222222-2222-4222-8222-222222222222',
          kind: 'template',
          templateTitle: '+Dangerous, Template',
          sentCount: 2,
          completedCount: 1,
          inProgressCount: 0,
          declinedCount: 1,
          expiredCount: 0,
          completionRatePct: '50.0',
          avgTurnaroundHours: '8.0',
          medianTurnaroundHours: '8.0',
        },
        {
          templateId: null,
          kind: 'standalone',
          templateTitle: null,
          sentCount: 1,
          completedCount: 0,
          inProgressCount: 1,
          declinedCount: 0,
          expiredCount: 0,
          completionRatePct: '0.0',
          avgTurnaroundHours: null,
          medianTurnaroundHours: null,
        },
      ],
      { ...SAMPLE_HEADERS, name: 'Template' },
      'Standalone',
      'Archived',
    );
    expect(tplCsv.startsWith(CSV_UTF8_BOM)).toBe(true);
    const tplLines = tplCsv.slice(CSV_UTF8_BOM.length).split('\r\n');
    expect(tplLines).toHaveLength(3);
    expect(tplLines[1]).toContain('"\'+Dangerous, Template"');
    expect(tplLines[2]).toContain('Standalone,1,0,1,0,0,0.0,,');

    expect(signAnalyticsCsvFilename('staff', 90, '2026-12-11')).toBe(
      'ludy-sign-analytics-staff-90d-2026-12-11.csv',
    );
    expect(signAnalyticsCsvFilename('template', 365, 'invalid')).toBe(
      'ludy-sign-analytics-template-365d-export.csv',
    );
  });
});

describe('SignAnalyticsDrawerView SSR rendering, deterministic insights, and i18n parity (#8144)', () => {
  it('builds deterministic 3-line insights in VI and EN without AI', () => {
    const viLines = buildAnalyticsInsights(
      SAMPLE_SUMMARY,
      'vi',
      'Tài liệu lẻ',
      'Mẫu đã lưu trữ',
    );
    expect(viLines).toHaveLength(3);
    expect(viLines[0]).toContain('70.0%');
    expect(viLines[1]).toContain('Nguyen Minh Anh');
    expect(viLines[2]).toContain('Hop dong Dich vu Chuan');

    const enLines = buildAnalyticsInsights(
      SAMPLE_SUMMARY,
      'en',
      'Standalone',
      'Archived template',
    );
    expect(enLines).toHaveLength(3);
    expect(enLines[0]).toContain('70.0%');
    expect(enLines[1]).toContain('Nguyen Minh Anh');
    expect(enLines[2]).toContain('Hop dong Dich vu Chuan');
  });

  it('renders window buttons, KPIs, truncation notice, staff table, and template table in SSR', () => {
    const renderView = (activeTab: 'staff' | 'template') =>
      renderToStaticMarkup(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <SignAnalyticsDrawerView
            open
            onOpenChange={() => {}}
            windowDays={30}
            onWindowChange={() => {}}
            activeTab={activeTab}
            onTabChange={() => {}}
            summary={SAMPLE_SUMMARY}
            isLoading={false}
            isError={false}
            onExportStaffCsv={() => {}}
            onExportTemplateCsv={() => {}}
          />
        </IntlProvider>,
      );

    const staffHtml = renderView('staff');
    expect(staffHtml).toContain('data-testid="sign-analytics-drawer"');
    expect(staffHtml).toContain('data-testid="sign-analytics-window-30"');
    expect(staffHtml).toContain('data-testid="sign-analytics-window-90"');
    expect(staffHtml).toContain('data-testid="sign-analytics-window-365"');
    expect(staffHtml).toContain('data-testid="sign-analytics-truncated-notice"');
    expect(staffHtml).toContain('data-testid="sign-analytics-insights"');
    expect(staffHtml).toContain('data-testid="sign-analytics-staff-table"');
    expect(staffHtml).toContain('Nguyen Minh Anh');
    expect(staffHtml).toContain('83.3%');
    expect(staffHtml).toContain('data-testid="sign-analytics-export-staff-csv"');
    expect(staffHtml).toContain('data-testid="sign-analytics-export-template-csv"');

    const templateHtml = renderView('template');
    expect(templateHtml).toContain('data-testid="sign-analytics-template-table"');
    expect(templateHtml).toContain('Hop dong Dich vu Chuan');
    expect(templateHtml).toContain('Tài liệu lẻ (không dùng mẫu)');
  });

  it('keeps exact VI/EN i18n key parity for sign.analytics', () => {
    const viKeys = Object.keys(vi.sign.analytics).sort();
    const enKeys = Object.keys(en.sign.analytics).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThan(20);
  });
});
