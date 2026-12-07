// SPDX-License-Identifier: AGPL-3.0-only
// SSR, i18n, and helper tests for HR Stage 11E Payroll VietQR Panel (#7023).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrPayrollVietQrList } from '@ludy/kernel-contract';
import { vietQrForBank } from '@ludy/l10n-vn';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const vietqrListMock = vi.hoisted(() => vi.fn());

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  return {
    client: {
      hr: {
        payroll: {
          vietqrList: vietqrListMock,
        },
      },
    },
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    queryClient: cache.current,
  };
});

const { HrPayrollVietQrPanel, filterVietQrItems } = await import('../src/components/hr-payroll-vietqr-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const RUN_ID = '00000000-0000-7000-8000-000000000201';
const EMP_READY = '00000000-0000-7000-8000-000000000211';
const EMP_CAKE = '00000000-0000-7000-8000-000000000212';
const EMP_NO_ACCT = '00000000-0000-7000-8000-000000000213';

function sampleList(): HrPayrollVietQrList {
  const qrPayload = vietQrForBank('VCB', {
    accountNumber: '1020304050',
    amount: '15000000',
    memo: 'LUONG032026',
  });
  return {
    runId: RUN_ID,
    month: '2026-03',
    memo: 'LUONG032026',
    total: '24500000',
    readyTotal: '15000000',
    readyCount: 1,
    skippedCount: 2,
    items: [
      {
        employeeId: EMP_READY,
        displayName: 'Nguyễn Văn An',
        bankCode: 'VCB',
        bankShortName: 'Vietcombank',
        napasBin: '970436',
        maskedAccount: '******4050',
        accountNumber: '1020304050',
        amount: '15000000',
        memo: 'LUONG032026',
        status: 'ready',
        qrPayload,
      },
      {
        employeeId: EMP_CAKE,
        displayName: 'Trần Thị Bình',
        bankCode: 'CAKE',
        bankShortName: 'Cake by VPBank',
        napasBin: null,
        maskedAccount: '******4567',
        accountNumber: '0901234567',
        amount: '9500000',
        memo: 'LUONG032026',
        status: 'unsupported_bank_bin',
        qrPayload: null,
      },
      {
        employeeId: EMP_NO_ACCT,
        displayName: 'Lê Văn Cường',
        bankCode: 'TCB',
        bankShortName: 'Techcombank',
        napasBin: '970407',
        maskedAccount: null,
        accountNumber: null,
        amount: '8000000',
        memo: 'LUONG032026',
        status: 'missing_account',
        qrPayload: null,
      },
    ],
  };
}

describe('HR Stage 11E Payroll VietQR Panel UI & i18n (#7023)', () => {
  beforeEach(() => {
    cache.current.clear();
    vietqrListMock.mockReset();
  });

  it('has complete vi and en translations, command labels, and error codes without em/en dashes', () => {
    expect(Object.keys(viMessages.hrPayroll.vietqr).sort()).toEqual(Object.keys(en.hrPayroll.vietqr).sort());
    expect(Object.keys(viMessages.hrPayroll.vietqr.status).sort()).toEqual(
      Object.keys(en.hrPayroll.vietqr.status).sort(),
    );
    expect(Object.keys(viMessages.hrPayroll.vietqr.fallbackHint).sort()).toEqual(
      Object.keys(en.hrPayroll.vietqr.fallbackHint).sort(),
    );
    expect(viMessages.commands.hr.payroll.vietqr.list).toBeTruthy();
    expect(en.commands.hr.payroll.vietqr.list).toBeTruthy();
    expect(KERNEL_ERROR_CODES).toContain('HR_VIETQR_TOO_MANY_PEOPLE');
    expect(viMessages.kernelErrors.codes.HR_VIETQR_TOO_MANY_PEOPLE).toBeTruthy();
    expect(en.kernelErrors.codes.HR_VIETQR_TOO_MANY_PEOPLE).toBeTruthy();

    const combined = `${JSON.stringify(viMessages.hrPayroll.vietqr)} ${JSON.stringify(en.hrPayroll.vietqr)} ${viMessages.commands.hr.payroll.vietqr.list} ${en.commands.hr.payroll.vietqr.list}`;
    expect(combined).not.toMatch(/[\u2013\u2014]/);
  });

  it('renders trigger button and disclaimer on mount without calling sealed vietqrList query automatically', () => {
    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrPayrollVietQrPanel runId={RUN_ID} month="2026-03" />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(vietqrListMock).not.toHaveBeenCalled();
    expect(html).toContain('data-testid="hr-payroll-vietqr-panel"');
    expect(html).toContain('data-testid="hr-vietqr-generate"');
    expect(html).toContain('data-testid="hr-vietqr-disclaimer"');
    expect(html).toContain('max-md:min-h-11');
    expect(html).not.toContain('data-testid="hr-vietqr-results"');
  });

  it('renders VietQR SVGs, masked accounts by default, and fallback hints in vi and en', () => {
    const sample = sampleList();
    setActiveLocale('vi');
    const htmlVi = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrPayrollVietQrPanel runId={RUN_ID} month="2026-03" dataOverride={sample} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(htmlVi).toContain('data-testid="hr-vietqr-summary"');
    expect(htmlVi).toContain('LUONG032026');
    expect(htmlVi).toContain(`data-testid="hr-vietqr-svg-${EMP_READY}"`);
    expect(htmlVi).toContain('role="img"');
    expect(htmlVi).toContain('******4050');
    expect(htmlVi).not.toContain('1020304050');
    expect(htmlVi).toContain(`data-testid="hr-vietqr-fallback-${EMP_CAKE}"`);
    expect(htmlVi).toContain(`data-testid="hr-vietqr-fallback-${EMP_NO_ACCT}"`);

    setActiveLocale('en');
    const htmlEn = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrPayrollVietQrPanel runId={RUN_ID} month="2026-03" dataOverride={sample} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(htmlEn).toContain(en.hrPayroll.vietqr.title);
    expect(htmlEn).toContain(en.hrPayroll.vietqr.status.unsupported_bank_bin);
    expect(htmlEn).toContain(en.hrPayroll.vietqr.status.missing_account);
  });

  it('filters items by status and bank code', () => {
    const { items } = sampleList();
    expect(filterVietQrItems(items, 'all', '')).toHaveLength(3);
    expect(filterVietQrItems(items, 'ready', '').map((i) => i.employeeId)).toEqual([EMP_READY]);
    expect(filterVietQrItems(items, 'attention', '').map((i) => i.employeeId)).toEqual([EMP_CAKE, EMP_NO_ACCT]);
    expect(filterVietQrItems(items, 'all', 'CAKE').map((i) => i.employeeId)).toEqual([EMP_CAKE]);
  });
});
