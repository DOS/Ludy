// SPDX-License-Identifier: AGPL-3.0-only
// SSR rendering and i18n parity tests for CashForecastImportPreviewTable (#13748).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { formatDate } from '../src/lib/format.ts';
import {
  guessCashForecastColumnMapping,
  parseCashForecastImportRows,
  parseScheduleCsvText,
} from '../src/lib/cash-forecast-import.ts';

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), errorMessage: (e: unknown) => String(e), queryClient: {} };
});

const { CashForecastImportPreviewTable } = await import('../src/components/cash-forecast-import-dialog.tsx');

function renderPreview(csv: string, locale: 'vi' | 'en' = 'vi'): string {
  const parsed = parseScheduleCsvText(csv);
  if (!parsed.ok) throw new Error(`unexpected parse failure: ${parsed.error}`);
  const preview = parseCashForecastImportRows(
    parsed.table,
    guessCashForecastColumnMapping(parsed.table.headers),
    { direction: 'out', category: 'other', recurrence: 'once' },
    'VND',
  );
  const qc = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <CashForecastImportPreviewTable
          rows={preview.rows}
          currency="VND"
          validCount={preview.validCount}
          allValidChecked={preview.validCount > 0}
          isBusy={false}
          savedRowNos={new Set()}
          excludedRowNos={new Set()}
          onToggleAllValid={() => undefined}
          onToggleRow={() => undefined}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('CashForecastImportPreviewTable (#13748)', () => {
  it('renders the endDate column with formatted end dates, open-ended recurring notice, and raw invalid endDate', () => {
    const csv = [
      'Nội dung,Số tiền,Ngày,Chu kỳ,Ngày kết thúc',
      'Thuê văn phòng,15000000,2026-10-20,Hàng tháng,2026-12-31',
      'Lương nhân viên,30000000,2026-10-25,Hàng tháng,',
      'Chi một lần,5000000,2026-10-28,Một lần,',
      'Kết thúc sớm,1000000,2026-10-25,Hàng tháng,2026-10-10',
    ].join('\n');

    const viHtml = renderPreview(csv, 'vi');
    expect(viHtml).toContain(viMessages.financeCashForecast.import.fields.endDate);
    expect(viHtml).toContain(formatDate('2026-12-31', 'vi'));
    expect(viHtml).toContain(viMessages.financeCashForecast.import.noEndDate);
    expect(viHtml).toContain('2026-10-10');

    const enHtml = renderPreview(csv, 'en');
    expect(enHtml).toContain(en.financeCashForecast.import.fields.endDate);
    expect(enHtml).toContain(formatDate('2026-12-31', 'en'));
    expect(enHtml).toContain(en.financeCashForecast.import.noEndDate);
    expect(enHtml).toContain('2026-10-10');
  });

  it('keeps financeCashForecast.import EN and VI messages in step with clear quote guidance', () => {
    const keys = (value: unknown, prefix = ''): string[] =>
      Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
        typeof v === 'object' && v !== null ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`],
      );
    expect(keys(viMessages.financeCashForecast.import).sort()).toEqual(keys(en.financeCashForecast.import).sort());
    expect(viMessages.financeCashForecast.import.fileErrors.row_column_overflow).toContain('dấu ngoặc kép');
    expect(en.financeCashForecast.import.fileErrors.row_column_overflow).toContain('double quotes');
  });
});
