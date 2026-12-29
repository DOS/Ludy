// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for MISA 5-catalog sync panel and Smart Pro / EasyBooks export presets (#13538).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MISA_CATALOG_MAX_BYTES,
  MISA_CATALOG_SLOTS,
  type MisaCatalogSlotSummary,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildMisaCatalogSlotRows,
  buildPresetExportUrl,
  formatCatalogDecimal,
  formatCatalogFileSize,
  hasPendingMisaCatalogSync,
  validateMisaCatalogFile,
} from '../src/lib/misa-catalog.ts';

const state = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: import('react').ReactNode }) => (open ? <div>{children}</div> : null),
  SheetContent: ({ children }: { children?: import('react').ReactNode }) => <div>{children}</div>,
  SheetHeader: ({ children }: { children?: import('react').ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children?: import('react').ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ children }: { children?: import('react').ReactNode }) => <p>{children}</p>,
  SheetBody: ({ children }: { children?: import('react').ReactNode }) => <div>{children}</div>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.current,
    apiFetch: vi.fn(),
    uploadFiles: vi.fn(),
    getCurrentOrg: () => 'demo-org',
    errorMessage: (e: unknown) => String(e),
  };
});

const { MisaCatalogSyncPanel } = await import('../src/components/finance/misa-catalog-sync-panel.tsx');
const { ExportTemplateDrawer } = await import('../src/components/export-template-drawer.tsx');

const FRESH_PENDING_ISO = new Date(Date.now() - 60_000).toISOString();
const STALE_PENDING_ISO = new Date(Date.now() - 20 * 60_000).toISOString();

const SAMPLE_SLOTS: MisaCatalogSlotSummary[] = [
  {
    legalEntityId: '01950000-0000-7000-8000-000000000010',
    catalogSlot: 'partners',
    entryCount: 42,
    skippedCount: 3,
    syncMode: 'merge',
    sourceSha256: 'a'.repeat(64),
    updatedAt: '2026-12-20T08:00:00.000Z',
    syncStatus: 'idle',
    pendingFileName: null,
    pendingMode: null,
    syncErrorCode: null,
    syncErrorMessage: null,
    syncRequestedAt: null,
  },
  {
    legalEntityId: '01950000-0000-7000-8000-000000000010',
    catalogSlot: 'general_ledger',
    entryCount: 1250,
    skippedCount: 0,
    syncMode: 'replace',
    sourceSha256: 'b'.repeat(64),
    updatedAt: '2026-12-25T09:30:00.000Z',
    syncStatus: 'pending',
    pendingFileName: 'nkc-2026.xlsx',
    pendingMode: 'merge',
    syncErrorCode: null,
    syncErrorMessage: null,
    syncRequestedAt: FRESH_PENDING_ISO,
  },
  {
    legalEntityId: '01950000-0000-7000-8000-000000000010',
    catalogSlot: 'accounts',
    entryCount: 0,
    skippedCount: 0,
    syncMode: 'merge',
    sourceSha256: null,
    updatedAt: STALE_PENDING_ISO,
    syncStatus: 'pending',
    pendingFileName: 'tk-stale.xlsx',
    pendingMode: 'replace',
    syncErrorCode: null,
    syncErrorMessage: null,
    syncRequestedAt: STALE_PENDING_ISO,
  },
  {
    legalEntityId: '01950000-0000-7000-8000-000000000010',
    catalogSlot: 'units',
    entryCount: 0,
    skippedCount: 4,
    syncMode: 'merge',
    sourceSha256: null,
    updatedAt: '2026-12-28T09:00:00.000Z',
    syncStatus: 'failed',
    pendingFileName: 'dvt.xlsx',
    pendingMode: null,
    syncErrorCode: 'MISA_CATALOG_SYNC_DEAD_LETTER',
    syncErrorMessage: 'Đồng bộ thất bại',
    syncRequestedAt: '2026-12-28T09:00:00.000Z',
  },
];

function collectLeafKeys(node: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(node).flatMap(([key, value]) => {
    const next = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return collectLeafKeys(value as Record<string, unknown>, next);
    }
    return [next];
  });
}

function collectLeafStrings(node: Record<string, unknown>): string[] {
  return Object.values(node).flatMap((value) => {
    if (typeof value === 'string') return [value];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return collectLeafStrings(value as Record<string, unknown>);
    }
    return [];
  });
}

function renderPanel(role: string, locale: 'en' | 'vi' = 'vi', rows: MisaCatalogSlotSummary[] = SAMPLE_SLOTS): string {
  state.current.setQueryData(['financeMisaCatalog', 'list', {}], rows);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MisaCatalogSyncPanel slug="demo-org" role={role} ready />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('misa-catalog helpers (#13538)', () => {
  it('validates .xlsx extension, empty files, and strict 10 MiB size ceiling', () => {
    expect(validateMisaCatalogFile({ name: 'partners.xlsx', size: 1024 })).toBeNull();
    expect(validateMisaCatalogFile({ name: 'ITEMS.XLSX', size: MISA_CATALOG_MAX_BYTES })).toBeNull();
    expect(validateMisaCatalogFile({ name: 'big.xlsx', size: MISA_CATALOG_MAX_BYTES + 1 })).toBe('too_large');
    expect(validateMisaCatalogFile({ name: 'empty.xlsx', size: 0 })).toBe('empty');
    expect(validateMisaCatalogFile({ name: 'notes.csv', size: 500 })).toBe('invalid_type');
    expect(validateMisaCatalogFile({ name: 'doc.pdf', size: 500 })).toBe('invalid_type');
    expect(formatCatalogFileSize(11 * 1024 * 1024)).toBe('11.0 MB');
    expect(formatCatalogFileSize(512 * 1024)).toBe('512 KB');
  });

  it('always returns all 5 catalog slots in canonical order', () => {
    const rows = buildMisaCatalogSlotRows(SAMPLE_SLOTS);
    expect(rows.map((r) => r.catalogSlot)).toEqual([...MISA_CATALOG_SLOTS]);
    expect(rows.find((r) => r.catalogSlot === 'partners')?.entryCount).toBe(42);
    expect(rows.find((r) => r.catalogSlot === 'partners')?.synced).toBe(true);
    expect(rows.find((r) => r.catalogSlot === 'items')?.synced).toBe(false);
    expect(rows.find((r) => r.catalogSlot === 'items')?.syncMode).toBeNull();
  });

  it('formats large decimal strings safely without JS floating-point precision loss', () => {
    expect(formatCatalogDecimal('1234567890123456789.50', 'vi')).toBe('1.234.567.890.123.456.789,5');
    expect(formatCatalogDecimal('1234567890123456789.50', 'en')).toBe('1,234,567,890,123,456,789.5');
    expect(formatCatalogDecimal('-500000.00', 'vi')).toBe('-500.000');
    expect(formatCatalogDecimal('-0.00', 'vi')).toBe('0');
    expect(formatCatalogDecimal(null, 'vi')).toBe('');
  });

  it('builds /api/export/custom.xlsx URLs for Smart Pro and EasyBooks presets', () => {
    expect(buildPresetExportUrl('smart_pro', 'purchase')).toBe(
      '/api/export/custom.xlsx?preset=smart_pro&voucherKind=purchase',
    );
    expect(buildPresetExportUrl('easybooks', 'sale', 'entity-1')).toBe(
      '/api/export/custom.xlsx?legalEntityId=entity-1&preset=easybooks&voucherKind=sale',
    );
    expect(
      buildPresetExportUrl('smart_pro', 'purchase', 'entity-1', { from: '2026-10-01', to: '2026-10-31' }),
    ).toBe('/api/export/custom.xlsx?from=2026-10-01&to=2026-10-31&legalEntityId=entity-1&preset=smart_pro&voucherKind=purchase');
    expect(buildPresetExportUrl('misa_sme', 'purchase', 'entity-1')).toBe(
      '/api/export/misa/purchases.xlsx?legalEntityId=entity-1',
    );
    expect(buildPresetExportUrl('misa_sme', 'purchase', 'entity-1', undefined, 'goods')).toBe(
      '/api/export/misa/goods-purchases.xlsx?legalEntityId=entity-1',
    );
    expect(buildPresetExportUrl('misa_sme', 'sale', 'entity-1')).toBe(
      '/api/export/misa/sales.xlsx?legalEntityId=entity-1',
    );
  });
});

describe('MisaCatalogSyncPanel SSR (#13538)', () => {
  beforeEach(() => state.current.clear());

  it('renders all 5 slots, merge/replace radios, Smart Pro / EasyBooks presets, and zero coworker chat buttons', () => {
    for (const [locale, msgs] of [
      ['vi', viMessages],
      ['en', en],
    ] as const) {
      const html = renderPanel('owner', locale);
      expect(html).toContain('role="region"');
      expect(html).toContain(msgs.misaCatalog.title);
      for (const slot of MISA_CATALOG_SLOTS) {
        expect(html).toContain(`data-testid="misa-catalog-slot-${slot}"`);
      }
      expect(html).toContain('data-testid="misa-catalog-mode-merge"');
      expect(html).toContain('data-testid="misa-catalog-mode-replace"');
      expect(html).toContain('data-testid="misa-catalog-clear-partners"');
      expect(html).not.toContain('data-testid="misa-catalog-clear-items"');
      expect(html).toContain('data-testid="misa-catalog-export-preset-smart_pro"');
      expect(html).toContain('data-testid="misa-catalog-export-preset-easybooks"');
      expect(html).toContain('data-testid="misa-catalog-export-preset-misa_sme-services"');
      expect(html).toContain('data-testid="misa-catalog-export-preset-misa_sme-goods"');
      expect(html).toContain('data-testid="misa-catalog-export-from"');
      expect(html).toContain('data-testid="misa-catalog-export-to"');
      expect(html).toContain('data-testid="misa-catalog-skipped-partners"');
      // Skipped count must still render when entryCount === 0 so users see why the slot stayed empty.
      expect(html).toContain('data-testid="misa-catalog-skipped-units"');
      expect(html).toContain('data-testid="misa-catalog-status-pending-general_ledger"');
      expect(html).toContain('data-testid="misa-catalog-status-stale-accounts"');
      expect(html).toContain('data-testid="misa-catalog-status-failed-units"');
      expect(html).toContain('nkc-2026.xlsx');
      expect(html).toContain('tk-stale.xlsx');
      expect(html).toContain('Smart Pro');
      expect(html).toContain('EasyBooks');
      expect(html).toContain('min-h-11');
      expect(html).not.toMatch(/(?:Hỏi|Ask|Nhờ)\s+Ly\b/i);
    }
    expect(hasPendingMisaCatalogSync(SAMPLE_SLOTS)).toBe(true);
    expect(hasPendingMisaCatalogSync([SAMPLE_SLOTS[0]!])).toBe(false);
    // Stale pending (>15 min) must stop 2s polling.
    expect(hasPendingMisaCatalogSync([SAMPLE_SLOTS[2]!])).toBe(false);
  });

  it('hides upload form and clear controls for read-only viewers while keeping export presets visible', () => {
    const html = renderPanel('viewer', 'vi');
    expect(html).toContain('role="note"');
    expect(html).toContain(viMessages.misaCatalog.readOnlyNotice);
    expect(html).not.toContain('data-testid="misa-catalog-submit"');
    expect(html).not.toContain('data-testid="misa-catalog-clear-partners"');
    expect(html).toContain('data-testid="misa-catalog-export-preset-smart_pro"');
    expect(html).toContain('data-testid="misa-catalog-export-preset-easybooks"');
  });

  it('renders Smart Pro and EasyBooks presets inside ExportTemplateDrawer', () => {
    state.current.setQueryData(['exportTemplates', 'list', { voucherKind: 'purchase' }], {
      presets: [
        {
          id: 'smart_pro',
          name: 'Smart Pro',
          voucherKind: 'purchase',
          sheetName: 'SmartPro_MuaHang',
          dateFormat: 'DD/MM/YYYY',
          columns: [{ header: 'NGAY_CT', fieldKey: 'entryDate' }],
        },
        {
          id: 'easybooks',
          name: 'EasyBooks',
          voucherKind: 'purchase',
          sheetName: 'EasyBooks_MuaHang',
          dateFormat: 'DD/MM/YYYY',
          columns: [{ header: 'Ngày hạch toán (*)', fieldKey: 'entryDate' }],
        },
      ],
      templates: [],
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.current}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <ExportTemplateDrawer open onOpenChange={() => undefined} voucherKind="purchase" canManage />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('Smart Pro');
    expect(html).toContain('EasyBooks');
  });

  it('maintains strict EN/VI copy parity with zero em dashes and zero coworker chat labels', () => {
    expect(collectLeafKeys(en.misaCatalog).sort()).toEqual(collectLeafKeys(viMessages.misaCatalog).sort());
    expect(en.kernelErrors.codes.MISA_CATALOG_TOO_LARGE).toContain('10 MB');
    expect(en.kernelErrors.codes.MISA_CATALOG_TOO_LARGE).toContain('8 MB');
    expect(viMessages.kernelErrors.codes.MISA_CATALOG_TOO_LARGE).toContain('10 MB');
    expect(viMessages.kernelErrors.codes.MISA_CATALOG_TOO_LARGE).toContain('8 MB');
    expect(viMessages.exportTemplates.subtitle).toContain('Smart Pro');
    expect(viMessages.exportTemplates.subtitle).toContain('EasyBooks');
    expect(en.exportTemplates.subtitle).toContain('Smart Pro');
    expect(en.exportTemplates.subtitle).toContain('EasyBooks');
    const allStrings = [
      ...collectLeafStrings(viMessages.misaCatalog),
      ...collectLeafStrings(en.misaCatalog),
      viMessages.exportTemplates.subtitle,
      en.exportTemplates.subtitle,
    ];
    for (const text of allStrings) {
      expect(text).not.toContain('\u2014');
      expect(text).not.toMatch(/(?:Hỏi|Ask|Nhờ)\s+Ly\b/i);
    }
  });
});
