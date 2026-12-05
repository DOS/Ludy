// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI, client XLSX parsing, and i18n parity tests for HR Stage 12D (#6673, S12-4):
// 2-step attendance machine Excel/CSV punch import panel inside /hr/attendance.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrAttendanceImportBatchesResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { writeWorkbook } from '../src/lib/xlsx.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      hr: {
        attendance: {
          import: {
            preview: vi.fn(),
            commit: vi.fn(),
            anomaliesBrief: vi.fn(),
          },
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const { HrAttendanceImportPanel, parseAttendanceXlsxToSheet } = await import(
  '../src/components/hr-attendance-import-panel.tsx'
);
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function wrap(ui: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 12D Attendance Machine Import UI (#6673)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('has complete vi/en translations without em/en dashes', () => {
    for (const msg of [viMessages, en]) {
      expect(msg.hrAttendance.import.openBtn).toBeTruthy();
      expect(msg.hrAttendance.import.title).toBeTruthy();
      expect(msg.hrAttendance.import.biometricFreeNote).toBeTruthy();
      expect(msg.hrAttendance.import.vendors.ronald_jack).toBeTruthy();
      expect(msg.hrAttendance.import.vendors.zkteco).toBeTruthy();
      expect(msg.hrAttendance.import.vendors.misa).toBeTruthy();
      expect(msg.hrAttendance.import.vendors.generic).toBeTruthy();
      expect(msg.commands.hr.attendance.import.preview).toBeTruthy();
      expect(msg.commands.hr.attendance.import.commit).toBeTruthy();
      expect(msg.commands.hr.attendance.import.batches).toBeTruthy();
    }
    const serialized = JSON.stringify({
      viImport: viMessages.hrAttendance.import,
      enImport: en.hrAttendance.import,
    });
    expect(serialized).not.toMatch(/[\u2013\u2014]/);
  });

  it('parses real client .xlsx workbook into headers and rows without kernel XML parsing', async () => {
    const bytes = writeWorkbook([
      {
        name: 'ChamCong',
        widths: [14, 22, 24, 14, 10, 10],
        headerRows: 1,
        rows: [
          ['Mã nhân viên', 'Họ và tên', 'Email công ty', 'Ngày chấm công', 'Giờ vào', 'Giờ ra'],
          ['NV01', 'Nguyễn Văn An', 'an@ludy.test', '2026-11-20', '08:00', '17:30'],
        ],
      },
    ]);
    const parsed = await parseAttendanceXlsxToSheet(bytes);
    expect(parsed.headers).toEqual(['Mã nhân viên', 'Họ và tên', 'Email công ty', 'Ngày chấm công', 'Giờ vào', 'Giờ ra']);
    expect(parsed.rows).toEqual([
      {
        rowNumber: 2,
        cells: ['NV01', 'Nguyễn Văn An', 'an@ludy.test', '2026-11-20', '08:00', '17:30'],
      },
    ]);
  });

  it('renders HrAttendanceImportPanel with 44px mobile touch targets, vendor selector, and batch history', () => {
    const legalEntityId = '00000000-0000-7000-8000-000000000001';
    const batchesData: HrAttendanceImportBatchesResult = {
      legalEntityId,
      batches: [
        {
          id: '00000000-0000-7000-8000-000000000099',
          legalEntityId,
          vendorFormat: 'ronald_jack',
          sourceFilename: 'ronald-jack-2026-11.xlsx',
          fileSha256: 'a'.repeat(64),
          periodMonth: '2026-11',
          totalRows: 12,
          matchedEmployees: 6,
          importedLogs: 10,
          skippedDuplicates: 2,
          anomalyCount: 1,
          errorCount: 0,
          status: 'committed',
          importedBy: '00000000-0000-7000-8000-000000000002',
          committedAt: '2026-11-30T10:00:00.000Z',
          createdAt: '2026-11-30T10:00:00.000Z',
        },
      ],
    };
    cache.current.setQueryData(
      ['hr', 'attendance', 'import', 'batches', { legalEntityId, limit: 15 }],
      batchesData,
    );

    const html = wrap(<HrAttendanceImportPanel legalEntityId={legalEntityId} onCommitted={vi.fn()} />, 'vi');
    expect(html).toContain('data-testid="hr-attendance-import-panel"');
    expect(html).toContain('data-testid="hr-attendance-import-vendor"');
    expect(html).toContain('data-testid="hr-attendance-import-file"');
    expect(html).toContain('data-testid="hr-attendance-import-history"');
    expect(html).toContain('ronald-jack-2026-11.xlsx');
    expect(html).toContain('max-md:min-h-11');
  });
});
