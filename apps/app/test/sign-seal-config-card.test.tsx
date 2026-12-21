// SPDX-License-Identifier: AGPL-3.0-only
// UI rendering, expiry warning, paired-label a11y, and MISA 2FA OTP 122 tests (#11286, Wave 37D).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { SignSealConfigView } from '@ludy/kernel-contract';
import { SignSealConfigCard, canManageSignSealConfig } from '../src/components/sign/sign-seal-config-card.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignCaSettingsResult } from '../src/lib/sign-api.ts';
import { SignSettingsView } from '../src/routes/sign-settings.tsx';

const MOCK_SEAL_VIEW: SignSealConfigView = {
  configured: true,
  mode: 'csc',
  enabled: true,
  label: 'Cong ty ABC AATL Seal',
  cscBaseUrl: 'https://cs-try.ssl.com',
  cscCredentialId: 'cred-abc',
  credentialConfigured: true,
  credentialHint: 'csc_****9988',
  certSubject: 'CN=Cong ty ABC, O=ABC Co, C=VN',
  certIssuer: 'CN=SSL.com Document Signing CA',
  certSerial: '00AABBCCDD',
  certValidFrom: '2026-06-01T00:00:00.000Z',
  certValidUntil: '2027-06-15T00:00:00.000Z',
  daysUntilExpiry: 14,
  expiryStatus: 'expiring_soon',
  updatedAt: '2027-06-01T00:00:00.000Z',
};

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
              queryFn: async () => MOCK_SEAL_VIEW,
            }),
            queryKey: () => ['sign', 'sealConfig', 'get'],
          },
          upsert: {
            mutationOptions: () => ({ mutationFn: async () => MOCK_SEAL_VIEW }),
          },
          disable: {
            mutationOptions: () => ({ mutationFn: async () => MOCK_SEAL_VIEW }),
          },
          explain: {
            mutationOptions: () => ({ mutationFn: async () => null }),
          },
        },
      },
    },
    queryClient: new QC(),
    client: {},
    isStepUpRequired: () => false,
    errorMessage: (e: unknown) => String(e),
  };
});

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

describe('SignSealConfigCard and MISA 2FA OTP UI (#11286)', () => {
  it('gates editing strictly to owner and admin', () => {
    expect(canManageSignSealConfig('owner')).toBe(true);
    expect(canManageSignSealConfig('admin')).toBe(true);
    expect(canManageSignSealConfig('member')).toBe(false);
    expect(canManageSignSealConfig('viewer')).toBe(false);
    expect(canManageSignSealConfig(null)).toBe(false);
  });

  it('renders BYO seal status, <=30d expiry warning, cert metadata, Vy button, and paired labels', () => {
    const qc = new QueryClient();
    qc.setQueryData(['sign', 'sealConfig', 'get'], MOCK_SEAL_VIEW);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <SignSealConfigCard slug="demo" role="owner" />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('Chứng thư niêm phong PDF (BYO AATL / PKCS#12 / Cloud HSM)');
    expect(html).toContain('sign-seal-expiry-warning-badge');
    expect(html).toContain('sign-seal-expiry-alert');
    expect(html).toContain('CN=SSL.com Document Signing CA');
    expect(html).toContain('sign-seal-vy-explain-btn');
    expect(html).toContain('Vy giải thích chứng thư');
    assertPairedLabels(html);
  });

  it('renders MISA eSign 2FA OTP (122) verification form when lastTestState is signing_needs_person', () => {
    const settings: SignCaSettingsResult = {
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
          lastTestedAt: '2027-06-01T00:00:00.000Z',
          createdBy: '01900000-0000-7000-8000-000000000001',
          createdAt: '2027-06-01T00:00:00.000Z',
          updatedAt: '2027-06-01T00:00:00.000Z',
        },
      ],
    };

    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <SignSettingsView role="owner" settings={settings} />
      </IntlProvider>,
    );

    expect(html).toContain('sign-ca-misa-otp-section');
    expect(html).toContain('sign-ca-misa-otp-input');
    expect(html).toContain('sign-ca-misa-otp-submit');
    expect(html).toContain('122');
    assertPairedLabels(html);
  });
});
