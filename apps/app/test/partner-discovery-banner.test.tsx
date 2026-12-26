// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Partner Connect Slice 4 contextual discovery banner tests (#11789, Refs #11267, ADR-0070):
// verifies strict visibility gates (oauthEnabled, non-empty directory, zero active grants, owner/admin RBAC,
// per-org & per-touchpoint localStorage dismissal), vendor-neutral dynamic copy, 44px mobile tap targets,
// TanStack Router link to /$slug/settings/accounting#accounting-partner, and en/vi i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AccountingPartnerDirectory,
  AccountingPartnerDirectoryEntry,
  PartnerGrantListItem,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { createScopedDomHarness, FakeDomNode } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  mcpEnabled: true as boolean | 'throw',
  recordedQueries: [] as Array<{ queryKey: unknown; enabled: unknown }>,
}));

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: (
      options: Parameters<typeof actual.useQuery>[0],
      clientArg?: Parameters<typeof actual.useQuery>[1],
    ) => {
      testState.recordedQueries.push({
        queryKey: options.queryKey,
        enabled: options.enabled,
      });
      return actual.useQuery(options, clientArg);
    },
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => {
    if (testState.mcpEnabled === 'throw') throw new Error('config not loaded');
    return { mcpEnabled: testState.mcpEnabled };
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => new Promise(() => undefined),
            retryOnMount: false,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: testState.queryClient,
    errorMessage: String,
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    hash,
    children,
    className,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    hash?: string;
    children?: ReactNode;
    className?: string;
  }) => {
    let resolved = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        resolved = resolved.replace(`$${k}`, v);
      }
    }
    const href = hash ? `${resolved}#${hash}` : resolved;
    return createElement('a', { href, className, ...rest }, children);
  },
}));

// Bootstrap React 19 DOM harness before importing react-dom/client.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { PartnerDiscoveryBanner, partnerDiscoveryDismissKey } = await import(
  '../src/components/finance/partner-discovery-banner.tsx'
);

function makePartner(over: Partial<AccountingPartnerDirectoryEntry> = {}): AccountingPartnerDirectoryEntry {
  return {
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
    ...over,
  };
}

function makeGrant(over: Partial<PartnerGrantListItem> = {}): PartnerGrantListItem {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    consentedBy: '00000000-0000-4000-8000-000000000001',
    clientId: 'https://partner.example.com/oauth/client-metadata.json',
    clientName: 'Example Accounting Partner',
    directoryPartnerId: 'example-cpa',
    scopes: ['finance:partner:read'],
    createdAt: '2026-12-20T00:00:00Z',
    expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    lastUsedAt: null,
    revokedAt: null,
    revokedBy: null,
    ...over,
  };
}

function seedCache(opts: {
  directory?: AccountingPartnerDirectory | undefined;
  grants?: PartnerGrantListItem[] | undefined;
  org?: { slug: string; role: string; localizationPack?: string; countryCode?: string } | undefined;
}) {
  const qc = testState.queryClient;
  qc.clear();
  testState.recordedQueries.length = 0;
  if (opts.directory !== undefined) {
    qc.setQueryData(['financePartnerConnect', 'partnerDirectory'], opts.directory);
  }
  if (opts.grants !== undefined) {
    qc.setQueryData(['financePartnerConnect', 'partnerGrantList'], opts.grants);
  }
  if (opts.org !== undefined) {
    qc.setQueryData(['org', 'get'], opts.org);
  }
}

function renderBanner(opts: {
  touchpoint: 'setup' | 'month-end' | 'dossier';
  slug?: string | undefined;
  role?: string | null | undefined;
  localizationPack?: string | null | undefined;
  countryCode?: string | null | undefined;
  directory?: AccountingPartnerDirectory | undefined;
  grants?: PartnerGrantListItem[] | undefined;
  org?: { slug: string; role: string; localizationPack?: string; countryCode?: string } | undefined;
  locale?: 'vi' | 'en';
}): string {
  seedCache(opts);
  const locale = opts.locale ?? 'vi';
  const pack = opts.org ? opts.localizationPack : (opts.localizationPack ?? 'vn');
  const country = opts.org ? opts.countryCode : (opts.countryCode ?? 'VN');
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.queryClient}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <PartnerDiscoveryBanner
          touchpoint={opts.touchpoint}
          slug={opts.slug}
          role={opts.role}
          localizationPack={pack}
          countryCode={country}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function clickNode(node: FakeDomNode | null): void {
  expect(node).not.toBeNull();
  node!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
}

describe('PartnerDiscoveryBanner (#11789)', () => {
  beforeEach(() => {
    testState.mcpEnabled = true;
    testState.recordedQueries.length = 0;
  });

  afterEach(() => {
    testState.mcpEnabled = true;
  });

  it('renders nothing when ACCOUNTING_PARTNER_DIRECTORY_JSON is empty', () => {
    const html = renderBanner({
      touchpoint: 'setup',
      slug: 'acme',
      role: 'owner',
      directory: { version: 1, partners: [] },
      grants: [],
    });
    expect(html).toBe('');
  });

  it('renders nothing and skips partner queries when oauthEnabled is false or config throws', () => {
    testState.mcpEnabled = false;
    const htmlOff = renderBanner({
      touchpoint: 'month-end',
      slug: 'acme',
      role: 'owner',
      directory: { version: 1, partners: [makePartner()] },
      grants: [],
    });
    expect(htmlOff).toBe('');
    const partnerQueries = testState.recordedQueries.filter(
      (q) => Array.isArray(q.queryKey) && q.queryKey[0] === 'financePartnerConnect',
    );
    expect(partnerQueries.length).toBeGreaterThan(0);
    for (const q of partnerQueries) {
      expect(q.enabled).toBe(false);
    }

    testState.mcpEnabled = 'throw';
    const htmlThrow = renderBanner({
      touchpoint: 'dossier',
      slug: 'acme',
      role: 'owner',
      directory: { version: 1, partners: [makePartner()] },
      grants: [],
    });
    expect(htmlThrow).toBe('');
  });

  it('renders nothing for non-manager roles and fires zero partner queries', () => {
    for (const role of ['member', 'viewer', null]) {
      const html = renderBanner({
        touchpoint: 'setup',
        slug: 'acme',
        role,
        directory: { version: 1, partners: [makePartner()] },
        grants: [],
      });
      expect(html).toBe('');
      const partnerQueries = testState.recordedQueries.filter(
        (q) => Array.isArray(q.queryKey) && q.queryKey[0] === 'financePartnerConnect',
      );
      for (const q of partnerQueries) {
        expect(q.enabled).toBe(false);
      }
    }
  });

  it('renders nothing when org already has an active partner grant, and renders when only revoked/expired grants exist', () => {
    const withActive = renderBanner({
      touchpoint: 'dossier',
      slug: 'acme',
      role: 'owner',
      directory: { version: 1, partners: [makePartner()] },
      grants: [makeGrant()],
    });
    expect(withActive).toBe('');

    const withRevokedOnly = renderBanner({
      touchpoint: 'dossier',
      slug: 'acme',
      role: 'admin',
      directory: { version: 1, partners: [makePartner()] },
      grants: [makeGrant({ revokedAt: '2026-12-21T00:00:00Z' })],
      locale: 'en',
    });
    expect(withRevokedOnly).toContain('data-testid="partner-discovery-banner"');
    expect(withRevokedOnly).toContain('data-touchpoint="dossier"');
  });

  it('renders subtle contextual partner hint, settings deep-link, 44px mobile tap targets, and zero vendor branding or Ask Ly buttons', () => {
    const html = renderBanner({
      touchpoint: 'month-end',
      slug: 'acme',
      role: 'owner',
      directory: {
        version: 1,
        partners: [
          makePartner({ id: 'p1', name: 'Featured CPA Firm', recommended: true }),
          makePartner({ id: 'p2', name: 'Second CPA Firm', recommended: false }),
        ],
      },
      grants: [],
      locale: 'vi',
    });

    expect(html).toContain('data-testid="partner-discovery-banner"');
    expect(html).toContain('data-touchpoint="month-end"');
    expect(html).toContain('Featured CPA Firm');
    expect(html).toContain('href="/acme/settings/accounting#accounting-partner"');
    expect(html).toContain('data-testid="partner-discovery-settings-link"');
    expect(html).toContain('data-testid="partner-discovery-dismiss"');
    expect(html).toContain('aria-label="Ẩn gợi ý đối tác kế toán"');
    expect(html).toContain('max-md:min-h-11');
    expect(html.toLowerCase()).not.toContain('an nhan');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Ask Ly');

    // Neutral count copy when no partner is marked recommended, and org fallback when slug/role omitted.
    const neutralHtml = renderBanner({
      touchpoint: 'setup',
      org: { slug: 'beta-co', role: 'owner', localizationPack: 'vn', countryCode: 'VN' },
      directory: {
        version: 1,
        partners: [
          makePartner({ id: 'p1', name: 'Alpha Books', recommended: false }),
          makePartner({ id: 'p2', name: 'Beta Books', recommended: false }),
        ],
      },
      grants: [],
      locale: 'en',
    });
    expect(neutralHtml).toContain('2 partners available');
    expect(neutralHtml).toContain('href="/beta-co/settings/accounting#accounting-partner"');
  });

  it('filters directory partners by org localizationPack and countryCode before rendering', () => {
    const vnPartner = makePartner({
      id: 'vn-only',
      name: 'Vietnam Only CPA',
      localizationPacks: ['vn'],
      countryCodes: ['VN'],
      recommended: true,
    });
    const usPartner = makePartner({
      id: 'us-only',
      name: 'US Global CPA',
      localizationPacks: ['global'],
      countryCodes: ['US'],
      recommended: false,
    });

    // Global US org with only VN partner configured renders nothing.
    const hiddenHtml = renderBanner({
      touchpoint: 'setup',
      slug: 'us-co',
      role: 'owner',
      localizationPack: 'global',
      countryCode: 'US',
      directory: { version: 1, partners: [vnPartner] },
      grants: [],
      locale: 'en',
    });
    expect(hiddenHtml).toBe('');

    // Global US org with both VN (recommended) and US partners only counts/shows the matching US partner.
    const matchedHtml = renderBanner({
      touchpoint: 'setup',
      slug: 'us-co',
      role: 'owner',
      localizationPack: 'global',
      countryCode: 'US',
      directory: { version: 1, partners: [vnPartner, usPartner] },
      grants: [],
      locale: 'en',
    });
    expect(matchedHtml).toContain('1 partner available');
    expect(matchedHtml).not.toContain('Vietnam Only CPA');
  });

  it('persists dismissal per org and touchpoint in localStorage and tolerates storage errors', async () => {
    const dom = createScopedDomHarness();
    dom.installScopedDom();
    const store = new Map<string, string>();
    Object.defineProperty(globalThis.window, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    });

    try {
      seedCache({
        directory: { version: 1, partners: [makePartner()] },
        grants: [],
      });
      const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
      globalThis.document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as HTMLElement);
      dom.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <IntlProvider locale="en" messages={catalog('en')}>
              <PartnerDiscoveryBanner
                touchpoint="setup"
                slug="acme"
                role="owner"
                localizationPack="vn"
                countryCode="VN"
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      expect(container.querySelector('[data-testid="partner-discovery-banner"]')).not.toBeNull();
      const dismissBtn = container.querySelector('[data-testid="partner-discovery-dismiss"]');

      await act(async () => {
        clickNode(dismissBtn);
      });

      expect(container.querySelector('[data-testid="partner-discovery-banner"]')).toBeNull();
      expect(store.get(partnerDiscoveryDismissKey('acme', 'setup'))).toBe('1');

      // Other touchpoint on the same org stays visible.
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <IntlProvider locale="en" messages={catalog('en')}>
              <PartnerDiscoveryBanner
                touchpoint="dossier"
                slug="acme"
                role="owner"
                localizationPack="vn"
                countryCode="VN"
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      expect(container.querySelector('[data-testid="partner-discovery-banner"]')).not.toBeNull();

      // Safe fallback when localStorage throws SecurityError.
      Object.defineProperty(globalThis.window, 'localStorage', {
        configurable: true,
        value: {
          getItem: () => {
            throw new Error('storage disabled');
          },
          setItem: () => {
            throw new Error('storage disabled');
          },
        },
      });
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <IntlProvider locale="en" messages={catalog('en')}>
              <PartnerDiscoveryBanner
                touchpoint="month-end"
                slug="acme"
                role="owner"
                localizationPack="vn"
                countryCode="VN"
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      expect(container.querySelector('[data-testid="partner-discovery-banner"]')).not.toBeNull();
      const fallbackDismiss = container.querySelector('[data-testid="partner-discovery-dismiss"]');
      await act(async () => {
        clickNode(fallbackDismiss);
      });
      expect(container.querySelector('[data-testid="partner-discovery-banner"]')).toBeNull();
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('maintains complete en/vi i18n key parity for accountingPartnerDiscovery', () => {
    const enDiscovery = enMessages.accountingPartnerDiscovery;
    const viDiscovery = viMessages.accountingPartnerDiscovery;
    expect(Object.keys(viDiscovery).sort()).toEqual(Object.keys(enDiscovery).sort());
    expect(Object.keys(viDiscovery.touchpoints).sort()).toEqual(Object.keys(enDiscovery.touchpoints).sort());
    for (const key of ['setup', 'monthEnd', 'dossier'] as const) {
      expect(Object.keys(viDiscovery.touchpoints[key]).sort()).toEqual(
        Object.keys(enDiscovery.touchpoints[key]).sort(),
      );
    }
  });
});
