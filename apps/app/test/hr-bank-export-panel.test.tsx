// SPDX-License-Identifier: AGPL-3.0-only
// UI, contract, and i18n tests for Built-in VN Bank Payout Presets & Interbank Batch Export UX (#8139, S20-3).
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_VN_BANK_PRESETS,
  HR_VN_BANK_PRESET_CODES,
  getVnBankPresetLayout,
  zHrBankFileQuery,
  zHrBankLayout,
  type HrBankFileSummary,
  type HrBankTemplate,
} from '@ludy/kernel-contract';
import { isBankCode } from '@ludy/l10n-vn';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const apiFetchMock = vi.hoisted(() => vi.fn());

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
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    apiFetch: apiFetchMock,
    client: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    orpc: node([]),
    queryClient: cache.current,
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string; [key: string]: unknown }) =>
      createElement('a', { ...rest, href: to }, children),
  };
});

const { HrBankExportPanel, buildBankFileDownloadUrl } = await import('../src/components/hr-bank-export-panel.tsx');
const { HrBankTemplatesPage } = await import('../src/routes/hr-bank-templates.tsx');
const { presetTemplateForm, templateInput, templateProblems } = await import('../src/lib/bank-template.ts');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const RUN_ID = '00000000-0000-7000-8000-000000000901';
const ENTITY_ID = '00000000-0000-7000-8000-000000000902';
const TEMPLATE_ID = '00000000-0000-7000-8000-000000000903';

function sampleSummary(over: Partial<HrBankFileSummary> = {}): HrBankFileSummary {
  return {
    runId: RUN_ID,
    month: '2026-12',
    totalPayablePeople: 5,
    missingAccountCount: 0,
    missingBankCount: 0,
    byBank: [
      { bankCode: 'VCB', bankShortName: 'Vietcombank', count: 2 },
      { bankCode: 'TCB', bankShortName: 'Techcombank', count: 1 },
      { bankCode: 'BIDV', bankShortName: 'BIDV', count: 1 },
      { bankCode: 'MBB', bankShortName: 'MB', count: 1 },
    ],
    ...over,
  };
}

function sampleTemplates(): HrBankTemplate[] {
  return [
    {
      id: TEMPLATE_ID,
      legalEntityId: ENTITY_ID,
      name: 'VCB Custom',
      layout: HR_VN_BANK_PRESETS.VCB.layout,
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  ];
}

function render(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('VN bank presets & interbank batch export (#8139 S20-3)', () => {
  beforeEach(() => {
    cache.current.clear();
    apiFetchMock.mockReset();
  });

  it('defines valid canonical layouts for VCB, TCB, BIDV, and MB matching VN_BANKS codes', () => {
    expect(HR_VN_BANK_PRESET_CODES).toEqual(['VCB', 'TCB', 'BIDV', 'MB']);
    const orders = new Set<string>();
    for (const code of HR_VN_BANK_PRESET_CODES) {
      const preset = HR_VN_BANK_PRESETS[code];
      expect(isBankCode(preset.bankCode), code).toBe(true);
      const layout = getVnBankPresetLayout(code);
      expect(zHrBankLayout.safeParse(layout).success, code).toBe(true);
      orders.add(layout.columns.map((c) => c.key).join(','));
      const form = presetTemplateForm(code);
      expect(form.name).toBe(preset.defaultName);
      expect(templateProblems(form).size).toBe(0);
      expect(templateInput(form).layout).toEqual(layout);
    }
    expect(orders.size).toBe(4);
  });

  it('enforces backward compatibility and mutual exclusion in zHrBankFileQuery', () => {
    const basic = zHrBankFileQuery.safeParse({ runId: RUN_ID, bankName: 'VCB' });
    expect(basic.success).toBe(true);
    if (basic.success) {
      expect(basic.data.scope).toBe('same_bank');
      expect(basic.data.preset).toBeUndefined();
    }

    expect(zHrBankFileQuery.safeParse({ runId: RUN_ID, bankName: 'VCB', preset: 'VCB', scope: 'all_employees' }).success).toBe(true);
    expect(zHrBankFileQuery.safeParse({ runId: RUN_ID, bankName: 'VCB', preset: 'VCB', templateId: TEMPLATE_ID }).success).toBe(false);
    expect(zHrBankFileQuery.safeParse({ runId: RUN_ID, bankName: 'VCB', preset: 'VCB', columns: ['name'] }).success).toBe(false);
    expect(zHrBankFileQuery.safeParse({ runId: RUN_ID, bankName: 'VCB', templateId: TEMPLATE_ID, columns: ['name'] }).success).toBe(false);
  });

  it('builds exact download URLs for generic, preset, template, same_bank, and all_employees modes', () => {
    expect(
      buildBankFileDownloadUrl({ runId: RUN_ID, bank: 'VCB', scope: 'same_bank', layout: { kind: 'generic' } }),
    ).toBe(`/api/payroll-bank-file/${RUN_ID}.xlsx?bank=VCB&scope=same_bank`);

    expect(
      buildBankFileDownloadUrl({ runId: RUN_ID, bank: 'MBB', scope: 'all_employees', layout: { kind: 'preset', preset: 'MB' } }),
    ).toBe(`/api/payroll-bank-file/${RUN_ID}.xlsx?bank=MBB&scope=all_employees&preset=MB`);

    expect(
      buildBankFileDownloadUrl({ runId: RUN_ID, bank: 'TCB', scope: 'all_employees', layout: { kind: 'template', templateId: TEMPLATE_ID } }),
    ).toBe(`/api/payroll-bank-file/${RUN_ID}.xlsx?bank=TCB&scope=all_employees&template=${TEMPLATE_ID}`);
  });

  it('renders HrBankExportPanel with summary counts, bank chips, 1-click presets, scope toggle, and missing alert', () => {
    const htmlVi = render(
      <HrBankExportPanel
        runId={RUN_ID}
        month="2026-12"
        legalEntityId={ENTITY_ID}
        summaryOverride={sampleSummary({ missingAccountCount: 1, missingBankCount: 2 })}
        templatesOverride={sampleTemplates()}
      />,
      'vi',
    );
    expect(htmlVi).toContain('data-testid="hr-bank-file"');
    expect(htmlVi).toContain('data-testid="hr-bank-file-summary"');
    expect(htmlVi).toContain('5 nhân viên');
    expect(htmlVi).toContain('data-testid="hr-bank-chip-VCB"');
    expect(htmlVi).toContain('data-testid="hr-bank-chip-MBB"');
    expect(htmlVi).toContain('data-testid="hr-bank-file-missing-alert"');
    expect(htmlVi).toContain('1 người thiếu số tài khoản, 2 người thiếu ngân hàng');
    expect(htmlVi).toContain('data-testid="hr-bank-scope-same-bank"');
    expect(htmlVi).toContain('data-testid="hr-bank-scope-all-employees"');
    for (const code of HR_VN_BANK_PRESET_CODES) {
      expect(htmlVi).toContain(`data-testid="hr-bank-preset-${code}"`);
    }
    expect(htmlVi).toContain('VCB Custom');

    const htmlEn = render(
      <HrBankExportPanel
        runId={RUN_ID}
        month="2026-12"
        legalEntityId={ENTITY_ID}
        summaryOverride={sampleSummary({ missingAccountCount: 2, missingBankCount: 0 })}
        templatesOverride={sampleTemplates()}
      />,
      'en',
    );
    expect(htmlEn).toContain('5 employees');
    expect(htmlEn).toContain('2 employees in this payroll run are missing a bank account number');
    expect(htmlEn).toContain('All employees (interbank batch)');
  });

  it('renders 1-click preset buttons on HrBankTemplatesPage and keeps i18n catalogs complete', () => {
    const html = render(<HrBankTemplatesPage />, 'vi');
    expect(html).toContain('data-testid="hr-bank-presets-bar"');
    for (const code of HR_VN_BANK_PRESET_CODES) {
      expect(html).toContain(`data-testid="hr-bank-preset-new-${code}"`);
    }
    expect(viMessages.commands.hr.payroll.bank_file.summary).toBeTruthy();
    expect(en.commands.hr.payroll.bank_file.summary).toBeTruthy();
  });
});
