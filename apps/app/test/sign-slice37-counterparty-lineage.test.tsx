// SPDX-License-Identifier: AGPL-3.0-only
// UI & SSR rendering tests for eSign Slice 37 (#7882):
// SignCounterpartyLineagePanel, compare-pair selection, 44px targets, and bilingual vi/en i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { SignCounterpartyLineageResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  apiBase: () => 'http://localhost',
  apiUrl: (path: string) => path,
  rpcUrl: () => 'http://localhost/api/rpc',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'acme',
  };
});

vi.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    getCounterpartyLineage: vi.fn(),
  },
}));

const { SignCounterpartyLineagePanel, buildCounterpartyComparePair } = await import(
  '../src/components/sign/sign-counterparty-lineage-panel.tsx'
);

const ID_MASTER = '01900000-0000-7000-8000-000000000101';
const ID_RENEWAL = '01900000-0000-7000-8000-000000000103';

function renderPanel(locale: 'vi' | 'en', data: SignCounterpartyLineageResult): string {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  qc.setQueryData(['sign', 'counterparty-lineage', 'acme', ''], data);

  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <SignCounterpartyLineagePanel
          slug="acme"
          canCreateFollowupFor={(item) => item.status === 'completed'}
          onOpenEnvelope={vi.fn()}
          onCreateFollowup={vi.fn()}
          onCompareVersions={vi.fn()}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const sampleData: SignCounterpartyLineageResult = {
  groups: [
    {
      counterpartyKey: 'email:minhanh@example.com',
      displayName: 'Cong ty Minh Anh',
      email: 'minhanh@example.com',
      totalContracts: 2,
      activeCount: 1,
      expiringCount: 1,
      latestActivityAt: '2026-12-02T08:00:00.000Z',
      chains: [
        {
          rootEnvelopeId: ID_MASTER,
          nodes: [
            {
              id: ID_MASTER,
              title: 'Hop dong dich vu Minh Anh',
              status: 'completed',
              sourceKind: 'standalone',
              parentEnvelopeId: null,
              relationshipKind: null,
              depth: 0,
              createdAt: '2026-01-05T08:00:00.000Z',
              completedAt: '2026-01-06T08:00:00.000Z',
              effectiveDate: '2026-01-06',
              expiryDate: '2026-12-31',
              contractValue: '100000000',
              currency: 'VND',
              obligationStatus: 'confirmed',
              sourceFileId: '01900000-0000-7000-8000-000000000901',
            },
            {
              id: ID_RENEWAL,
              title: 'Gia han dich vu Minh Anh 2027',
              status: 'completed',
              sourceKind: 'standalone',
              parentEnvelopeId: ID_MASTER,
              relationshipKind: 'renewal',
              depth: 1,
              createdAt: '2026-12-01T08:00:00.000Z',
              completedAt: '2026-12-02T08:00:00.000Z',
              effectiveDate: '2027-01-01',
              expiryDate: '2027-12-31',
              contractValue: '150000000',
              currency: 'VND',
              obligationStatus: 'confirmed',
              sourceFileId: '01900000-0000-7000-8000-000000000903',
            },
          ],
          latestTerms: {
            sourceEnvelopeId: ID_RENEWAL,
            sourceTitle: 'Gia han dich vu Minh Anh 2027',
            sourceStatus: 'completed',
            relationshipKind: 'renewal',
            effectiveDate: '2027-01-01',
            expiryDate: '2027-12-31',
            contractValue: '150000000',
            currency: 'VND',
            isExpiringSoon: true,
            isExpired: false,
          },
        },
      ],
    },
  ],
  totalGroups: 1,
  truncated: false,
};

describe('SignCounterpartyLineagePanel UI & i18n (#7882)', () => {
  it('selects master and latest envelope for compare-versions action', () => {
    const pair = buildCounterpartyComparePair(sampleData.groups[0]!.chains[0]!);
    expect(pair).not.toBeNull();
    expect(pair!.v1EnvelopeId).toBe(ID_MASTER);
    expect(pair!.v2EnvelopeId).toBe(ID_RENEWAL);
    expect(pair!.envelopes).toHaveLength(2);
  });

  it('renders partner card, latest terms highlight, chain nodes, and 44px quick actions in VI and EN', () => {
    const htmlVi = renderPanel('vi', sampleData);
    expect(htmlVi).toContain('Cong ty Minh Anh');
    expect(htmlVi).toContain('minhanh@example.com');
    expect(htmlVi).toContain('Hiệu lực mới nhất');
    expect(htmlVi).toContain('150.000.000 VND');
    expect(htmlVi).not.toContain('VND VND');
    expect(htmlVi).toContain('Hợp đồng gốc');
    expect(htmlVi).toContain('Gia hạn');
    expect(htmlVi).toContain('So sánh phiên bản');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).not.toContain('text-[10px]');
    expect(htmlVi).not.toContain('text-[11px]');

    const htmlEn = renderPanel('en', sampleData);
    expect(htmlEn).toContain('Latest terms');
    expect(htmlEn).toContain('Master contract');
    expect(htmlEn).toContain('Compare versions');
    expect(htmlEn).toContain('Create renewal');
    expect(htmlEn).toContain('Create addendum');
  });

  it('keeps vi and en sign.counterparties i18n keys in parity without em dashes', () => {
    const viKeys = Object.keys(viCatalog.sign.counterparties).sort();
    const enKeys = Object.keys(en.sign.counterparties).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viCatalog.sign.tabs.counterparties).toBeTruthy();
    expect(en.sign.tabs.counterparties).toBeTruthy();
    for (const key of viKeys) {
      const viVal = viCatalog.sign.counterparties[key as keyof typeof viCatalog.sign.counterparties];
      const enVal = en.sign.counterparties[key as keyof typeof en.sign.counterparties];
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
