// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Partner Connect Slice 3 Settings card tests (#11761, Refs #11267, ADR-0070):
// verifies neutral empty state when ACCOUNTING_PARTNER_DIRECTORY_JSON is unset, configured directory cards,
// active/ended grant lists, 1-click revoke button accessibility, and owner/admin gating.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { AccountingPartnerDirectory, PartnerGrantListItem } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

const qcHolder = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const configHolder = vi.hoisted(() => ({ mcpEnabled: true }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ mcpEnabled: configHolder.mcpEnabled }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  qcHolder.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve(undefined) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: qcHolder.current,
    errorMessage: String,
  };
});

const { AccountingPartnerSettingsCard, isPartnerGrantActive } = await import(
  '../src/components/finance/accounting-partner-settings-card.tsx'
);

const MEMBERS = [{ userId: '00000000-0000-4000-8000-000000000001', displayName: 'Minh Owner', email: 'owner@acme.test' }];

function renderCard(opts: {
  canManage: boolean;
  directory: AccountingPartnerDirectory;
  grants?: PartnerGrantListItem[];
  locale?: 'vi' | 'en';
}): string {
  const qc = qcHolder.current;
  qc.clear();
  qc.setQueryData(['financePartnerConnect', 'partnerDirectory'], opts.directory);
  if (opts.grants) {
    qc.setQueryData(['financePartnerConnect', 'partnerGrantList'], opts.grants);
  }
  const locale = opts.locale ?? 'vi';
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <AccountingPartnerSettingsCard canManage={opts.canManage} members={MEMBERS} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('AccountingPartnerSettingsCard (#11761)', () => {
  it('classifies active, revoked, and expired grants accurately', () => {
    const now = Date.parse('2026-12-22T12:00:00Z');
    expect(isPartnerGrantActive({ revokedAt: null, expiresAt: null }, now)).toBe(true);
    expect(isPartnerGrantActive({ revokedAt: null, expiresAt: '2027-01-21T12:00:00Z' }, now)).toBe(true);
    expect(isPartnerGrantActive({ revokedAt: null, expiresAt: '2026-12-22T11:59:59Z' }, now)).toBe(false);
    expect(isPartnerGrantActive({ revokedAt: '2026-12-22T10:00:00Z', expiresAt: null }, now)).toBe(false);
  });

  it('renders a vendor-neutral empty state when ACCOUNTING_PARTNER_DIRECTORY_JSON is unset', () => {
    configHolder.mcpEnabled = true;
    const html = renderCard({
      canManage: true,
      directory: { version: 1, partners: [] },
      grants: [],
      locale: 'vi',
    });
    expect(html).toContain('data-testid="accounting-partner-directory-empty"');
    expect(html).toContain('/.well-known/oauth-protected-resource/partner');
    expect(html).not.toContain('data-testid="accounting-partner-directory-card"');
    expect(html.toLowerCase()).not.toContain('an nhan');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('lg:grid-cols-2');

    configHolder.mcpEnabled = false;
    try {
      const disabledHtml = renderCard({
        canManage: true,
        directory: { version: 1, partners: [] },
        grants: [],
        locale: 'en',
      });
      expect(disabledHtml).toContain('OAuth 2.1 partner connect is not enabled');
      expect(disabledHtml).not.toContain('/.well-known/oauth-protected-resource/partner');
    } finally {
      configHolder.mcpEnabled = true;
    }
  });

  it('renders configured directory cards and active/ended grants with accessible revoke buttons', () => {
    const html = renderCard({
      canManage: true,
      directory: {
        version: 1,
        partners: [
          {
            id: 'example-cpa',
            name: 'Example Accounting Partner',
            tagline: 'Monthly bookkeeping and review',
            description: 'Connect your books over OAuth 2.1.',
            logoUrl: 'https://cdn.example.com/logo.svg',
            websiteUrl: 'https://partner.example.com',
            privacyUrl: 'https://partner.example.com/privacy',
            supportUrl: 'https://partner.example.com/support',
            oauthClientId: 'https://partner.example.com/oauth/client-metadata.json',
            authorizeInitiateUrl: 'https://partner.example.com/connect/ludy',
            localizationPacks: ['vn'],
            countryCodes: ['VN'],
            recommendedScopes: ['finance:partner:read', 'finance:partner:dossier'],
            defaultDuration: '30d',
            recommended: true,
          },
        ],
      },
      grants: [
        {
          id: '00000000-0000-4000-8000-000000000101',
          consentedBy: MEMBERS[0]!.userId,
          clientId: 'https://partner.example.com/oauth/client-metadata.json',
          clientName: 'Example Accounting Partner',
          directoryPartnerId: 'example-cpa',
          scopes: ['finance:partner:read', 'finance:partner:dossier'],
          createdAt: '2026-12-20T00:00:00Z',
          expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
          lastUsedAt: null,
          revokedAt: null,
          revokedBy: null,
        },
        {
          id: '00000000-0000-4000-8000-000000000102',
          consentedBy: MEMBERS[0]!.userId,
          clientId: 'old-client',
          clientName: 'Old Partner',
          directoryPartnerId: null,
          scopes: ['finance:partner:read'],
          createdAt: '2026-11-01T00:00:00Z',
          expiresAt: null,
          lastUsedAt: '2026-11-15T00:00:00Z',
          revokedAt: '2026-11-20T00:00:00Z',
          revokedBy: MEMBERS[0]!.userId,
        },
      ],
      locale: 'en',
    });

    expect(html).toContain('data-testid="accounting-partner-directory-card"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('data-testid="accounting-partner-grant-row"');
    expect(html).toContain('aria-label="Revoke Example Accounting Partner"');
    expect(html).toContain('data-testid="accounting-partner-ended-grants"');
    expect(html).toContain('data-testid="accounting-partner-audit-section"');
  });

  it('hides grants and audit sections for non-admin members while keeping directory visible', () => {
    const html = renderCard({
      canManage: false,
      directory: { version: 1, partners: [] },
      locale: 'vi',
    });
    expect(html).not.toContain('data-testid="accounting-partner-grants-section"');
    expect(html).not.toContain('data-testid="accounting-partner-audit-section"');
    expect(html).toContain('data-testid="accounting-partner-directory-section"');
  });

  it('shows neutral OAuth-disabled notice and disables connect CTA on populated directory cards when OAUTH_SERVER=off (#11789)', () => {
    configHolder.mcpEnabled = false;
    try {
      const html = renderCard({
        canManage: true,
        directory: {
          version: 1,
          partners: [
            {
              id: 'example-cpa',
              name: 'Example Accounting Partner',
              tagline: 'Monthly bookkeeping and review',
              description: 'Connect your books over OAuth 2.1.',
              logoUrl: 'https://cdn.example.com/logo.svg',
              websiteUrl: 'https://partner.example.com',
              privacyUrl: 'https://partner.example.com/privacy',
              supportUrl: 'https://partner.example.com/support',
              oauthClientId: 'https://partner.example.com/oauth/client-metadata.json',
              authorizeInitiateUrl: 'https://partner.example.com/connect/ludy',
              localizationPacks: ['vn'],
              countryCodes: ['VN'],
              recommendedScopes: ['finance:partner:read'],
              defaultDuration: '30d',
              recommended: true,
            },
          ],
        },
        grants: [],
        locale: 'en',
      });
      expect(html).toContain('data-testid="accounting-partner-oauth-disabled-notice"');
      expect(html).toContain('OAuth 2.1 partner connect is not enabled');
      expect(html).toContain('data-testid="accounting-partner-directory-card"');
      expect(html).toContain('data-testid="accounting-partner-connect-disabled"');
      expect(html).toContain('disabled=""');
      expect(html).not.toContain('data-testid="accounting-partner-connect-link"');
      expect(html).not.toContain('https://partner.example.com/connect/ludy');
    } finally {
      configHolder.mcpEnabled = true;
    }
  });
});
