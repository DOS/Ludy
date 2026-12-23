// SPDX-License-Identifier: AGPL-3.0-only
// Wave 38E (Slice 111, #11874): Component regression tests for Wave 37A-37D real-world QA,
// 375px mobile polish, 44px tap targets, keyboard focus, empty/error states, and AI-off parity:
// - BYO PDF Document Sealing expired & expiring-soon cert banners + AI-off deterministic guide
// - Intake-to-Sign validation on mobile (DirectIntakeEditor + SignDirectReadyView + validateDirectStartForm)
// - External Template Catalog offline/error state with retry action (SignExternalCatalogImportDialog & settings card)
// - Page-by-page engagement empty state & 375px layout (EnvelopeEngagementCard)
// - 10 SME Starter Templates mobile inputs & keyboard-scrollable category bar + MISA 2FA OTP mobile layout
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  SignDirectIntakeField,
  SignEnvelopeEngagementResult,
  SignSealConfigView,
  SignTemplateCatalogSourceView,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicDirectSignViewState, SignCaSettingsResult } from '../src/lib/sign-api.ts';

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({ children, className }: { children?: ReactNode; className?: string }) =>
      createElement('a', { href: '#mock-link', className }, children),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({
      children,
      className,
      ...rest
    }: { children?: ReactNode | undefined; className?: string } & Record<string, unknown>) =>
      createElement(
        tag,
        {
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      );
  return {
    Dialog: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'dialog' }, children) : null,
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'demo',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {
      ai: {
        meter: {
          queryOptions: () => ({
            queryKey: ['ai', 'meter'],
            queryFn: async () => null,
          }),
        },
      },
      sign: {
        sealConfig: {
          get: {
            queryOptions: () => ({
              queryKey: ['sign', 'sealConfig', 'get'],
              queryFn: async () => null,
            }),
            queryKey: () => ['sign', 'sealConfig', 'get'],
          },
          upsert: {
            mutationOptions: () => ({ mutationFn: async () => null }),
          },
          disable: {
            mutationOptions: () => ({ mutationFn: async () => null }),
          },
          explain: {
            mutationOptions: () => ({ mutationFn: async () => null }),
          },
        },
        templateCatalog: {
          list: {
            queryOptions: ({ input }: { input: { onlyEnabled?: boolean } }) => ({
              queryKey: ['sign', 'templateCatalog', 'list', input.onlyEnabled ? 'enabled' : 'all'],
              queryFn: async () => ({ items: [] as SignTemplateCatalogSourceView[] }),
            }),
            queryKey: ({ input }: { input: { onlyEnabled?: boolean } }) => [
              'sign',
              'templateCatalog',
              'list',
              input.onlyEnabled ? 'enabled' : 'all',
            ],
          },
          search: {
            queryOptions: ({ input }: { input: { sourceId: string } }) => ({
              queryKey: ['sign', 'templateCatalog', 'search', input.sourceId],
              queryFn: async () => ({ sourceId: input.sourceId, sourceName: '', items: [] }),
            }),
          },
          upsert: {
            mutationOptions: () => ({ mutationFn: async () => null }),
          },
          delete: {
            mutationOptions: () => ({ mutationFn: async () => null }),
          },
          import_item: {
            mutationOptions: () => ({ mutationFn: async () => null }),
          },
        },
      },
    },
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    client: {},
    getCurrentOrg: () => 'demo',
    isStepUpRequired: () => false,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

import { DirectIntakeEditor, VIETNAM_B2B_INTAKE_PRESETS } from '../src/components/sign/direct-intake-editor.tsx';
import { EnvelopeEngagementCard } from '../src/components/sign/envelope-engagement-card.tsx';
import { SignExternalCatalogImportDialog } from '../src/components/sign/sign-external-catalog-import-dialog.tsx';
import { SignSealConfigCard } from '../src/components/sign/sign-seal-config-card.tsx';
import { SignStarterTemplatesDialog } from '../src/components/sign/sign-starter-templates-dialog.tsx';
import { SignTemplateCatalogSettingsCard } from '../src/components/sign/sign-template-catalog-settings-card.tsx';
import { SignDirectReadyView, validateDirectStartForm } from '../src/routes/sign-direct.tsx';
import { SignSettingsView } from '../src/routes/sign-settings.tsx';

function renderWithProviders(node: ReactNode, qc: QueryClient, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function assertPairedLabels(html: string): void {
  const labelForMatches = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1]!));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (tag.includes('type="hidden"')) continue;
    const idMatch = tag.match(/\bid="([^"]+)"/);
    expect(idMatch, `control missing id: ${tag}`).not.toBeNull();
    expect(labelForMatches.has(idMatch![1]!), `control missing paired <label for="${idMatch![1]}">`).toBe(true);
  }
}

const BASE_SEAL_VIEW: SignSealConfigView = {
  configured: true,
  mode: 'pkcs12',
  enabled: true,
  label: 'Cong ty TNHH Minh Phat Seal',
  cscBaseUrl: null,
  cscCredentialId: null,
  credentialConfigured: true,
  credentialHint: 'p12_****4321',
  certSubject: 'CN=Cong ty TNHH Minh Phat, C=VN',
  certIssuer: 'CN=GlobalSign Document Signing CA',
  certSerial: '01AABBCC',
  certValidFrom: '2025-01-01T00:00:00.000Z',
  certValidUntil: '2026-01-01T00:00:00.000Z',
  daysUntilExpiry: 0,
  expiryStatus: 'expired',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

describe('Wave 38E (Slice 111) Wave 37 real-world QA & 375px mobile polish (#11874)', () => {
  it('renders expired and expiring-soon BYO cert warning banners with ARIA roles, 44px controls, and AI-off parity', () => {
    const expiredQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    expiredQc.setQueryData(['sign', 'sealConfig', 'get'], BASE_SEAL_VIEW);
    expiredQc.setQueryData(['ai', 'meter'], { aiOn: false, state: 'ok', resetAt: null, percent: null });

    const expiredHtml = renderWithProviders(<SignSealConfigCard slug="demo" role="owner" />, expiredQc);
    expect(expiredHtml).toContain('data-testid="sign-seal-expired-badge"');
    expect(expiredHtml).toContain('data-testid="sign-seal-expired-alert"');
    expect(expiredHtml).toContain('role="alert"');
    expect(expiredHtml).toContain('data-testid="sign-seal-deterministic-guide-btn"');
    expect(expiredHtml).toContain('[&amp;_select]:min-h-11');
    assertPairedLabels(expiredHtml);

    const expiringQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    expiringQc.setQueryData(['sign', 'sealConfig', 'get'], {
      ...BASE_SEAL_VIEW,
      expiryStatus: 'expiring_soon',
      daysUntilExpiry: 12,
    });

    const expiringHtml = renderWithProviders(<SignSealConfigCard slug="demo" role="owner" />, expiringQc);
    expect(expiringHtml).toContain('data-testid="sign-seal-expiry-warning-badge"');
    expect(expiringHtml).toContain('data-testid="sign-seal-expiry-alert"');
    expect(expiringHtml).toContain('role="status"');
    expect(expiringHtml).not.toContain('data-testid="sign-seal-expired-alert"');
  });

  it('validates Intake-to-Sign fields on mobile and renders accessible error state + disambiguated controls', () => {
    const intakeSchema: SignDirectIntakeField[] = [...VIETNAM_B2B_INTAKE_PRESETS];

    const missingTaxCode = validateDirectStartForm({
      name: 'Nguyen Van An',
      email: 'an@example.vn',
      emailRequired: true,
      intakeSchema,
      intakeValues: {
        company_name: 'Cong ty TNHH ABC',
        tax_code: '',
        billing_address: '25 Le Loi, Q1, TP HCM',
        representative_name: 'Nguyen Van An',
      },
    });
    expect(missingTaxCode).toEqual({
      ok: false,
      errorKey: 'intakeRequiredError',
      errorFieldKey: 'tax_code',
    });

    const invalidTaxCode = validateDirectStartForm({
      name: 'Nguyen Van An',
      email: 'an@example.vn',
      emailRequired: true,
      intakeSchema,
      intakeValues: {
        company_name: 'Cong ty TNHH ABC',
        tax_code: '12345',
        billing_address: '25 Le Loi, Q1, TP HCM',
        representative_name: 'Nguyen Van An',
      },
    });
    expect(invalidTaxCode).toEqual({
      ok: false,
      errorKey: 'intakeTaxCodeError',
      errorFieldKey: 'tax_code',
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const readyState: Extract<PublicDirectSignViewState, { state: 'ready' }> = {
      state: 'ready',
      orgName: 'Cong ty Minh Phat',
      title: 'Hop dong cung cap dich vu',
      description: 'Dien thong tin ben B truoc khi ky.',
      message: null,
      roleLabel: 'Ben B',
      signerRole: 'signer',
      emailRequired: true,
      requireEmailOtp: false,
      otpVerified: false,
      verifiedEmail: null,
      pageCount: 1,
      fieldCount: 4,
      intakeSchema,
    };

    const directHtml = renderWithProviders(
      <SignDirectReadyView
        viewState={readyState}
        name="Nguyen Van An"
        email="an@example.vn"
        intakeValues={{
          company_name: 'Cong ty TNHH ABC',
          tax_code: '12345',
          billing_address: '25 Le Loi, Q1, TP HCM',
          representative_name: 'Nguyen Van An',
        }}
        intakeFieldErrorKey="tax_code"
        starting={false}
        startError="Mã số thuế phải gồm 10 hoặc 13 chữ số."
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
      />,
      qc,
    );

    expect(directHtml).toContain('data-testid="direct-intake-input-tax_code"');
    expect(directHtml).toContain('aria-invalid="true"');
    expect(directHtml).toContain('aria-required="true"');
    expect(directHtml).toContain('aria-describedby="direct-intake-tax_code-error"');
    expect(directHtml).toContain('id="direct-intake-tax_code-error"');
    expect(directHtml).toContain('role="alert"');
    assertPairedLabels(directHtml);

    const editorHtml = renderWithProviders(
      <DirectIntakeEditor initialSchema={intakeSchema} pending={false} onSave={() => {}} />,
      qc,
    );
    expect(editorHtml).toContain('aria-label="Xóa Mã số thuế (MST)"');
    expect(editorHtml).toContain('[&amp;_select]:min-h-11');
    assertPairedLabels(editorHtml);
  });

  it('renders External Template Catalog offline/error state with 44px retry buttons and paired settings labels', async () => {
    const searchErrQc = new QueryClient({
      defaultOptions: { queries: { retry: false, retryOnMount: false } },
    });
    const mockSource: SignTemplateCatalogSourceView = {
      id: '00000000-0000-7000-8000-000000000010',
      name: 'luat.app Open API',
      baseUrl: 'https://luat.app/api/v1',
      enabled: true,
      credentialConfigured: false,
      credentialHint: null,
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    };
    searchErrQc.setQueryData(['sign', 'templateCatalog', 'list', 'enabled'], { items: [mockSource] });
    await searchErrQc
      .fetchQuery({
        queryKey: ['sign', 'templateCatalog', 'search', mockSource.id],
        queryFn: async () => {
          throw new Error('External catalog unreachable (offline)');
        },
        retry: false,
      })
      .catch(() => {});

    const dialogHtml = renderWithProviders(
      <SignExternalCatalogImportDialog slug="demo" defaultOpen onImported={() => {}} />,
      searchErrQc,
    );
    expect(dialogHtml).toContain('data-testid="sign-ext-catalog-search-error"');
    expect(dialogHtml).toContain('External catalog unreachable (offline)');
    expect(dialogHtml).toContain('data-testid="sign-ext-catalog-retry-btn"');
    expect(dialogHtml).toContain('min-h-11');
    assertPairedLabels(dialogHtml);

    const sourcesErrQc = new QueryClient({
      defaultOptions: { queries: { retry: false, retryOnMount: false } },
    });
    await sourcesErrQc
      .fetchQuery({
        queryKey: ['sign', 'templateCatalog', 'list', 'enabled'],
        queryFn: async () => {
          throw new Error('Network timeout loading sources');
        },
        retry: false,
      })
      .catch(() => {});

    const sourcesErrHtml = renderWithProviders(
      <SignExternalCatalogImportDialog slug="demo" defaultOpen onImported={() => {}} />,
      sourcesErrQc,
    );
    expect(sourcesErrHtml).toContain('data-testid="sign-ext-catalog-sources-error"');
    expect(sourcesErrHtml).toContain('data-testid="sign-ext-catalog-sources-retry-btn"');

    const settingsQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    settingsQc.setQueryData(['sign', 'templateCatalog', 'list', 'all'], { items: [mockSource] });
    const settingsCardHtml = renderWithProviders(
      <SignTemplateCatalogSettingsCard slug="demo" role="owner" />,
      settingsQc,
    );
    expect(settingsCardHtml).toContain('data-testid="sign-template-catalog-settings-card"');
    assertPairedLabels(settingsCardHtml);
  });

  it('renders page engagement empty state cleanly and keeps 375px flex-wrap & aria-hidden bars', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const nullEmptyHtml = renderWithProviders(
      <EnvelopeEngagementCard
        envelopeId="00000000-0000-7000-8000-000000000001"
        docTitle="Hop dong dich vu"
        envelopeStatus="sent"
        engagementOverride={null}
      />,
      qc,
    );
    expect(nullEmptyHtml).toContain('data-testid="sign-engagement-empty"');

    const populated: SignEnvelopeEngagementResult = {
      envelopeId: '00000000-0000-7000-8000-000000000001',
      pageCount: 2,
      totalViewCount: 3,
      totalDwellMs: 95_000,
      topPageNumber: 2,
      pages: [
        { pageNumber: 1, viewCount: 1, dwellMs: 20_000, lastViewedAt: '2026-12-22T10:00:00.000Z' },
        { pageNumber: 2, viewCount: 2, dwellMs: 75_000, lastViewedAt: '2026-12-22T10:01:00.000Z' },
      ],
      signers: [
        {
          signerId: '00000000-0000-7000-8000-000000000002',
          signerName: 'Tran Thi Binh',
          roleLabel: 'Ben B',
          status: 'viewed',
          totalViewCount: 3,
          totalDwellMs: 95_000,
          topPageNumber: 2,
          lastViewedAt: '2026-12-22T10:01:00.000Z',
          pages: [
            { pageNumber: 1, viewCount: 1, dwellMs: 20_000, lastViewedAt: '2026-12-22T10:00:00.000Z' },
            { pageNumber: 2, viewCount: 2, dwellMs: 75_000, lastViewedAt: '2026-12-22T10:01:00.000Z' },
          ],
        },
      ],
    };

    const populatedHtml = renderWithProviders(
      <EnvelopeEngagementCard
        envelopeId={populated.envelopeId}
        docTitle="Hop dong dich vu"
        envelopeStatus="sent"
        engagementOverride={populated}
        onDraftOverride={async () => ({
          ai: 'off',
          tainted: true,
          subject: 'Nhac ky hop dong',
          message: 'Chao ban, vui long xem trang 2.',
          tone: 'friendly',
          language: 'vi',
        })}
      />,
      qc,
    );
    expect(populatedHtml).toContain('aria-hidden="true"');
    expect(populatedHtml).toContain('flex-wrap items-center justify-between');
    expect(populatedHtml).toContain('data-testid="sign-engagement-vy-followup-btn"');
  });

  it('keeps 10 SME Starter Templates dialog and MISA 2FA OTP panel 375px mobile-friendly', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const startersHtml = renderWithProviders(
      <SignStarterTemplatesDialog open onOpenChange={() => {}} defaultOrgName="Cong ty Minh Phat" />,
      qc,
    );
    expect(startersHtml).toContain('data-testid="sign-sme-starter-search-input"');
    expect(startersHtml).toContain('tabindex="0"');
    expect(startersHtml).toContain('min-h-11');
    assertPairedLabels(startersHtml);

    const misaSettings: SignCaSettingsResult = {
      liveCaEnabled: true,
      brokerAvailable: true,
      connections: [
        {
          id: '01900000-0000-7000-8000-000000000099',
          provider: 'misa_wesign',
          label: 'MISA eSign Cong ty',
          certRef: 'misa-default',
          status: 'active',
          lastTestState: 'signing_needs_person',
          lastTestedAt: '2026-12-22T10:00:00.000Z',
          createdBy: '01900000-0000-7000-8000-000000000001',
          createdAt: '2026-12-22T09:00:00.000Z',
          updatedAt: '2026-12-22T10:00:00.000Z',
        },
      ],
    };

    const settingsHtml = renderWithProviders(<SignSettingsView role="owner" settings={misaSettings} />, qc);
    expect(settingsHtml).toContain('data-testid="sign-ca-misa-otp-input"');
    expect(settingsHtml).toContain('w-full sm:w-40');
    expect(settingsHtml).toContain('w-full sm:w-auto');
    assertPairedLabels(settingsHtml);
  });
});
