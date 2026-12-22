// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Partner Connect Slice 3 consent UI tests (#11761, Refs #11267, ADR-0070):
// verifies 4-step partner OAuth consent rendering, payload normalization, and en/vi i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildPartnerConsentPayload,
  isPartnerConsentDetails,
  type PartnerConsentDetails,
} from '../src/lib/oauth-consent.ts';

vi.mock('../src/lib/api.ts', () => ({
  apiFetch: vi.fn(),
  errorMessage: String,
  isStepUpRequired: () => false,
}));

const { OauthConsentPage } = await import('../src/routes/oauth-consent.tsx');

const UID = 'partner-s3-uid-0123456789_abcdef';

const partnerDetails = (verified: boolean): PartnerConsentDetails => ({
  resourceKind: 'partner',
  client: {
    id: 'https://partner.example.com/oauth/client-metadata.json',
    name: 'Example Accounting Partner',
    logoUri: verified ? 'https://cdn.example.com/logo.svg' : null,
    redirectHost: 'partner.example.com',
    selfDeclared: !verified,
  },
  directoryPartner: verified
    ? {
        id: 'example-cpa',
        name: 'Example Accounting Partner',
        tagline: 'Monthly bookkeeping and tax review',
        description: 'Vendor-neutral test partner.',
        logoUrl: 'https://cdn.example.com/logo.svg',
        websiteUrl: 'https://partner.example.com',
        privacyUrl: 'https://partner.example.com/privacy',
        supportUrl: 'https://partner.example.com/support',
        recommendedScopes: ['finance:partner:read', 'finance:partner:dossier'],
        defaultDuration: '30d',
        recommended: true,
      }
    : null,
  scopes: ['finance:partner:read', 'finance:partner:dossier', 'finance:partner:propose'],
  durations: ['30d', 'continuous'],
  orgs: [
    {
      orgId: '00000000-0000-4000-8000-000000000010',
      slug: 'acme',
      name: 'Công ty Acme',
      role: 'owner',
    },
  ],
});

function renderPartnerConsent(data: PartnerConsentDetails, locale: 'en' | 'vi' = 'vi'): string {
  const client = new QueryClient();
  client.setQueryData(['oauth-interaction', UID], data);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <OauthConsentPage uid={UID} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Accounting Partner 4-step OAuth consent flow (#11761)', () => {
  it('normalizes consent payloads with baseline read scope and asked-scope intersection', () => {
    const payload = buildPartnerConsentPayload({
      orgId: '00000000-0000-4000-8000-000000000010',
      optionalScopes: ['finance:partner:propose', 'finance:partner:doc-request', 'finance:partner:dossier'],
      askedScopes: ['finance:partner:read', 'finance:partner:dossier'],
      duration: '30d',
    });
    expect(payload).toEqual({
      decision: 'approve',
      orgId: '00000000-0000-4000-8000-000000000010',
      partnerScopes: ['finance:partner:read', 'finance:partner:dossier'],
      duration: '30d',
    });
  });

  it('detects partner consent details cleanly', () => {
    expect(isPartnerConsentDetails(partnerDetails(true))).toBe(true);
    expect(isPartnerConsentDetails(undefined)).toBe(false);
  });

  it('renders 4-step partner consent shell in Vietnamese and English with verified badge and zero coworker chat buttons', () => {
    const viHtml = renderPartnerConsent(partnerDetails(true), 'vi');
    expect(viHtml).toContain('data-testid="partner-oauth-consent"');
    expect(viHtml).toContain('data-testid="partner-oauth-stepper"');
    expect(viHtml).toContain('data-testid="partner-oauth-step-org"');
    expect(viHtml).toContain(viMessages.oauthConsent.partner.verifiedBadge);
    expect(viHtml).toContain('Công ty Acme');
    expect(viHtml).not.toContain('Hỏi Ly');

    const enHtml = renderPartnerConsent(partnerDetails(false), 'en');
    expect(enHtml).toContain(en.oauthConsent.partner.title);
    expect(enHtml).toContain('partner.example.com');
    expect(enHtml).not.toContain(en.oauthConsent.partner.verifiedBadge);
    expect(enHtml).not.toContain('Ask Ly');
  });

  it('keeps en and vi i18n keys synchronized for partner consent and settings', () => {
    expect(Object.keys(viMessages.oauthConsent.partner).sort()).toEqual(Object.keys(en.oauthConsent.partner).sort());
    expect(Object.keys(viMessages.accountingPartnerSettings).sort()).toEqual(
      Object.keys(en.accountingPartnerSettings).sort(),
    );
  });
});
