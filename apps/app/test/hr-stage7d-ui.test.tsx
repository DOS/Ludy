// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI, client .xlsx parsing, and i18n checks for HR Stage 7D (#5381).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HR_EMPLOYEE_EXPORT_COLUMNS } from '@ludy/kernel-contract';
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
        self: {
          onboarding: { ocrAutofill: vi.fn() },
        },
        payroll: {
          employees: {
            bulkTemplate: vi.fn(),
            bulkPreview: vi.fn(),
            bulkCommit: vi.fn(),
            bulkExport: vi.fn(),
            ocrAutofill: vi.fn(),
          },
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const { HrEmployeeBulkModal, parseXlsxFileToBulkRows } = await import('../src/components/hr-employee-bulk-modal.tsx');
const { HrIdOcrAutofill } = await import('../src/components/hr-id-ocr-autofill.tsx');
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

describe('HR Stage 7D UI & client XLSX parser (#5381)', () => {
  beforeEach(() => cache.current.clear());

  it('ships complete VI and EN translations for bulk import/export and OCR autofill without em dashes', () => {
    for (const locale of [viMessages, en]) {
      expect(locale.hrEmployees.bulkButton).toBeTruthy();
      expect(locale.hrEmployees.bulk.title).toBeTruthy();
      expect(locale.hrEmployees.ocr.pdplNotice).toBeTruthy();
      for (const col of HR_EMPLOYEE_EXPORT_COLUMNS) {
        expect(locale.hrEmployees.bulk.columns[col]).toBeTruthy();
      }
      expect(locale.commands.hr.employee.bulk_import.template).toBeTruthy();
      expect(locale.commands.hr.employee.bulk_import.preview).toBeTruthy();
      expect(locale.commands.hr.employee.bulk_import.commit).toBeTruthy();
      expect(locale.commands.hr.employee.bulk_export).toBeTruthy();
      expect(locale.commands.hr.self.onboarding.ocr_authorize).toBeTruthy();
      expect(locale.commands.hr.self.onboarding.ocr_audit).toBeTruthy();
      expect(locale.commands.hr.payroll.employee.ocr_authorize).toBeTruthy();
      expect(locale.commands.hr.payroll.employee.ocr_audit).toBeTruthy();
      expect(JSON.stringify(locale.hrEmployees.bulk)).not.toContain('\u2014');
      expect(JSON.stringify(locale.hrEmployees.ocr)).not.toContain('\u2014');
    }
  });

  it('renders HrEmployeeBulkModal and HrIdOcrAutofill cleanly in VI and EN', () => {
    const bulkHtml = wrap(
      <HrEmployeeBulkModal
        entities={[
          {
            id: '00000000-0000-7000-8000-000000000901',
            name: 'Công ty TNHH Ludy',
            kind: 'company',
            taxCode: '0100000000',
            parentId: null,
            isDefault: true,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ]}
        onClose={() => undefined}
        onImported={() => undefined}
      />,
      'vi',
    );
    expect(bulkHtml).toContain('hr-employee-bulk-modal');
    expect(bulkHtml).toContain('hr-bulk-template-xlsx');
    expect(bulkHtml).toContain('hr-bulk-file-input');

    const ocrHtml = wrap(<HrIdOcrAutofill mode="self" onApplyDraft={() => undefined} />, 'en');
    expect(ocrHtml).toContain('hr-id-ocr-panel');
    expect(ocrHtml).toContain('hr-id-ocr-upload');
    expect(ocrHtml).toContain('PDPL Law 91/2025/QH15');
  });

  it('parses client-side .xlsx employee sheets via readFirstSheet without touching server XML parser', async () => {
    const workbookBytes = writeWorkbook([
      {
        name: 'NhanVien',
        headerRows: 1,
        widths: [24, 18, 16, 16, 18],
        rows: [
          ['Họ và tên *', 'Loại hợp đồng *', 'Ngày hiệu lực *', 'Lương cơ bản', 'Số CCCD/CMND'],
          ['Nguyễn Văn An', 'indefinite', '2026-03-01', '18000000', '079095000001'],
        ],
      },
    ]);

    const rows = await parseXlsxFileToBulkRows(workbookBytes);
    expect(rows).toEqual([
      {
        rowNumber: 2,
        displayName: 'Nguyễn Văn An',
        contractType: 'indefinite',
        effectiveFrom: '2026-03-01',
        baseWage: '18000000',
        identityNumber: '079095000001',
      },
    ]);
  });
});
