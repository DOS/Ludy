// SPDX-License-Identifier: AGPL-3.0-only
// Regression checks for Wave 4B-3 eSign rollout (#7943):
//   - Shared @ludy/ui Stepper on SignDirectReadyView & SignBulkWizard
//   - Compact clickable 4-KPI StatStrip, embedded FilterBar & StickyActionBar on SignEnvelopesPage
//   - Be Vietnam Pro (non-mono) VND amounts on deposit/envelope surfaces while keeping font-mono on codes/accounts
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { IntlProvider } from 'use-intl';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { activeLocale, catalog, setActiveLocale } from '../src/i18n/runtime.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: unknown; to?: string; [k: string]: unknown }) => (
    <a href={typeof to === 'string' ? to : '#'} {...rest}>
      {children as never}
    </a>
  ),
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'demo' }),
  useSearch: () => ({}),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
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
    queryClient: testState.qc,
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'demo',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { SignCeremonyDepositCard } = await import('../src/components/sign/sign-ceremony-deposit-card.tsx');
const { SignDepositConfigCard } = await import('../src/components/sign/sign-deposit-config-card.tsx');
const { SignDirectReadyView } = await import('../src/routes/sign-direct.tsx');
const { SignEnvelopesPage } = await import('../src/routes/sign-envelopes.tsx');

function renderWithI18n(node: React.ReactElement, locale: 'vi' | 'en' = 'vi') {
  const prev = activeLocale();
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <I18nProvider>{node}</I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale(prev);
  }
}

describe('Wave 4B-3 eSign UI rollout (#7943)', () => {
  it('renders shared Stepper on SignDirectReadyView with existing testid and labels', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <SignDirectReadyView
          viewState={{
            state: 'ready',
            title: 'Hợp đồng dịch vụ',
            description: null,
            message: null,
            orgName: 'Công ty Demo',
            roleLabel: 'Khách hàng',
            signerRole: 'signer',
            emailRequired: false,
            requireEmailOtp: false,
            otpVerified: false,
            verifiedEmail: null,
            pageCount: 2,
            fieldCount: 1,
          }}
          name="Nguyễn Văn A"
          email=""
          starting={false}
          startError={null}
          pdfBytes={null}
          loadingPdf={false}
          pdfError={null}
          pageNumber={1}
          scale={1}
          onNameChange={() => {}}
          onEmailChange={() => {}}
          onPageChange={() => {}}
          onScaleChange={() => {}}
          onStart={() => {}}
        />
      </IntlProvider>,
    );
    expect(html).toContain('data-slot="stepper"');
    expect(html).toContain('data-testid="sign-direct-stepper"');
    expect(html).toContain('aria-current="step"');
    expect(html).toContain('1. Điền thông tin');
    expect(html).toContain('2. Xem &amp; Ký');
  });

  it('renders compact clickable 4-KPI StatStrip and embedded FilterBar on SignEnvelopesPage', () => {
    const html = renderWithI18n(<SignEnvelopesPage />, 'vi');
    expect(html).toContain('data-slot="stat-strip"');
    expect(html).toContain('data-testid="sign-overview-stats"');
    expect(html).toContain('data-density="compact"');
    expect(html).toContain('data-testid="sign-stat-actionNeeded"');
    expect(html).toContain('data-testid="sign-stat-waiting"');
    expect(html).toContain('data-testid="sign-stat-completed"');
    expect(html).toContain('data-testid="sign-stat-renewals"');
    expect(html).toContain('data-slot="filter-bar"');
    expect(html).toContain('data-variant="embedded"');
    expect(html).toContain('data-testid="sign-envelopes-filter-bar"');
  });

  it('renders deposit VND amounts without font-mono while keeping font-mono on bank account and memo token', () => {
    const ceremonyHtml = renderWithI18n(
      <SignCeremonyDepositCard
        token="demo-token"
        deposit={{
          amount: '5000000',
          currency: 'VND',
          memoToken: 'CK-DEMO01',
          dueDays: 3,
          note: null,
          bankCode: 'vcb',
          bankName: 'Vietcombank',
          accountNumber: '0011001234567',
          accountHolder: 'CONG TY DEMO',
          hasQrPng: false,
          emvcoPayload: null,
          signerNoticeAt: null,
          signerNoticeNote: null,
          signerProofFilename: null,
          signerProofSha256: null,
        }}
      />,
      'vi',
    );
    const amountMatch = ceremonyHtml.match(/<[^>]*data-testid="sign-ceremony-deposit-amount"[^>]*>/);
    expect(amountMatch?.[0]).toBeTruthy();
    expect(amountMatch?.[0]).not.toContain('font-mono');
    expect(amountMatch?.[0]).toContain('tabular-nums');
    expect(amountMatch?.[0]).toContain('whitespace-nowrap');

    const accountMatch = ceremonyHtml.match(/<[^>]*data-testid="sign-ceremony-deposit-account"[^>]*>/);
    expect(accountMatch?.[0]).toContain('font-mono');
    const memoMatch = ceremonyHtml.match(/<[^>]*data-testid="sign-ceremony-deposit-memo"[^>]*>/);
    expect(memoMatch?.[0]).toContain('font-mono');

    const configHtml = renderWithI18n(
      <SignDepositConfigCard
        slug="demo"
        envelopeId="env-1"
        envelopeStatus="sent"
        sourceKind="upload"
        canEditDraft={false}
        deposit={{
          id: '01900000-0000-7000-8000-000000000099',
          orgId: '01900000-0000-7000-8000-000000000001',
          envelopeId: 'env-1',
          depositProfileId: '01900000-0000-7000-8000-000000000050',
          amountMode: 'fixed',
          amount: '5000000',
          currency: 'VND',
          formulaFieldKey: null,
          depositPercent: null,
          dueDays: 3,
          memoToken: 'CK-DEMO01',
          note: null,
          snapshotFrozenAt: '2026-12-01T00:00:00.000Z',
          snapshotBankCode: 'vcb',
          snapshotBankName: 'Vietcombank',
          snapshotAccountNumber: '0011001234567',
          snapshotAccountHolder: 'CONG TY DEMO',
          snapshotFinanceBankAccount: '1121',
          snapshotVietqrFileId: null,
          snapshotEmvcoPayload: null,
          signerNoticeAt: null,
          signerNoticeNote: null,
          signerProofFileId: null,
          signerProofFilename: null,
          signerProofSha256: null,
          createdBy: '01900000-0000-7000-8000-000000000002',
          updatedBy: '01900000-0000-7000-8000-000000000002',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        }}
      />,
      'vi',
    );
    const snapshotAmountMatch = configHtml.match(/<[^>]*data-testid="sign-deposit-snapshot-amount"[^>]*>/);
    expect(snapshotAmountMatch?.[0]).toBeTruthy();
    expect(snapshotAmountMatch?.[0]).not.toContain('font-mono');
    expect(snapshotAmountMatch?.[0]).toContain('tabular-nums');

    const snapshotMemoMatch = configHtml.match(/<[^>]*data-testid="sign-deposit-snapshot-memo"[^>]*>/);
    expect(snapshotMemoMatch?.[0]).toContain('font-mono');
  });

  it('uses shared Stepper and StickyActionBar in SignBulkWizard and keeps VI/EN i18n parity', () => {
    const wizardSrc = readFileSync(new URL('../src/components/sign/sign-bulk-wizard.tsx', import.meta.url), 'utf8');
    expect(wizardSrc).toContain("@ludy/ui/components/stepper");
    expect(wizardSrc).toContain("@ludy/ui/components/sticky-action-bar");
    expect(wizardSrc).toContain('data-testid="sign-bulk-stepper"');
    expect(wizardSrc).toContain('data-testid="sign-bulk-wizard-footer"');

    expect(en.sign.filters.clearAll).toBeTruthy();
    expect(viCatalog.sign.filters.clearAll).toBeTruthy();
    expect(Object.keys(en.sign.bulkSelection).sort()).toEqual(Object.keys(viCatalog.sign.bulkSelection).sort());
    for (const value of [...Object.values(en.sign.bulkSelection), ...Object.values(viCatalog.sign.bulkSelection)]) {
      expect(value).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
