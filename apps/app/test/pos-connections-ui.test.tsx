// SPDX-License-Identifier: AGPL-3.0-only
// SSR rendering and guardrail tests for POS connector summary cards & IntegrationConfigDrawer
// on marketplace-connections.tsx (Wave 39-5, Refs #13903).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { PosConnectionSummary, PosReconciliationPreview } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: (e: unknown) => String(e) };
});

const { PosConnectionsSection, PosPlatformDetailsBody, selectLatestSyncedPosByPlatform } = await import(
  '../src/routes/marketplace-connections.tsx'
);

const sampleConnections: PosConnectionSummary[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    provider: 'pos_kiotviet',
    platform: 'kiotviet',
    displayName: 'KiotViet (my-shop)',
    externalAccountId: 'kiotviet:my-shop',
    status: 'active',
    lastTestState: 'works',
    lastTestedAt: '2026-12-30T00:00:00.000Z',
    lastSyncedAt: '2026-12-30T00:05:00.000Z',
    lastOrderCount: 12,
    readOnly: true,
    autoPosted: false,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    provider: 'pos_sapo',
    platform: 'sapo',
    displayName: 'Sapo (demo.mysapo.net)',
    externalAccountId: 'sapo:demo.mysapo.net',
    status: 'active',
    lastTestState: 'wrong_credentials',
    lastTestedAt: '2026-12-30T00:00:00.000Z',
    lastSyncedAt: null,
    lastOrderCount: null,
    readOnly: true,
    autoPosted: false,
  },
];

const samplePreview: PosReconciliationPreview = {
  orgId: '11111111-1111-4111-8111-111111111111',
  platform: 'kiotviet',
  provider: 'pos_kiotviet',
  periodYm: '2026-12',
  sourceDocumentId: 'doc-1',
  status: 'draft_proposal',
  readOnly: true,
  autoPosted: false,
  inventoryMutated: false,
  posWritesPerformed: 0,
  requiresHumanApproval: true,
  currencyCode: 'VND',
  orderCount: 12,
  skippedOrderCount: 1,
  truncated: false,
  grossRevenue: '5000000',
  returnsAndDiscounts: '200000',
  netRevenue: '4800000',
  platformFees: '100000',
  shippingFees: '50000',
  netPayout: '4650000',
  totalCodAmount: '1000000',
  reconciledVariance: '0',
  falseShortfallSuppressed: false,
  doubleTaxWarning: true,
  requiresAccountantSignOff: true,
  draftLines: [
    { account: '131', debit: '4650000', credit: '0', memo: 'Draft receivable' },
    { account: '6421', debit: '150000', credit: '0', memo: 'Fees' },
    { account: '5111', debit: '0', credit: '4800000', memo: 'Revenue' },
  ],
  warnings: [],
};

function renderPos(locale: 'vi' | 'en', role: 'owner' | 'viewer', nested = false) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <PosConnectionsSection
          role={role}
          nested={nested}
          connections={sampleConnections}
          previews={{ kiotviet: samplePreview }}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('PosConnectionsSection UI', () => {
  it('renders KiotViet, Sapo, and Haravan summary cards with pinned hosts and 44px tap targets in VI and EN', () => {
    const viHtml = renderPos('vi', 'owner');
    expect(viHtml).toContain('pos-summary-card-kiotviet');
    expect(viHtml).toContain('pos-summary-card-sapo');
    expect(viHtml).toContain('pos-summary-card-haravan');
    expect(viHtml).toContain('public.kiotapi.com');
    expect(viHtml).toContain('*.mysapo.net');
    expect(viHtml).toContain('apis.haravan.com');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('Cần kiểm tra');
    expect(viHtml).toContain('Đã kết nối (1)');
    expect(viHtml).toContain('Chưa kết nối');
    expect(viHtml).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly|\u2014/i);

    const enHtml = renderPos('en', 'viewer');
    expect(enHtml).toContain('Read-only');
    expect(enHtml).toContain('View details');
    expect(enHtml).toContain('Needs attention');
    expect(enHtml).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly|\u2014/i);
  });

  it('renders nested expandable cards cleanly with 44px toggle buttons and zero overflow classes', () => {
    const nestedHtml = renderPos('vi', 'owner', true);
    expect(nestedHtml).toContain('pos-toggle-kiotviet');
    expect(nestedHtml).toContain('pos-toggle-sapo');
    expect(nestedHtml).toContain('pos-toggle-haravan');
    expect(nestedHtml).toContain('aria-expanded="false"');
    expect(nestedHtml).toContain('min-w-0');
    expect(nestedHtml).toContain('min-h-11');
  });

  it('picks newest-synced active shop per platform before reading previews and never falls back to another shop', () => {
    const olderShop: PosConnectionSummary = {
      id: '00000000-0000-4000-8000-000000000011',
      provider: 'pos_kiotviet',
      platform: 'kiotviet',
      displayName: 'KiotViet Older Shop',
      externalAccountId: 'kiotviet:older-shop',
      status: 'active',
      lastTestState: 'works',
      lastTestedAt: '2026-12-29T08:00:00.000Z',
      lastSyncedAt: '2026-12-29T08:00:00.000Z',
      lastOrderCount: 5,
      lastPreviewSha256: 'b'.repeat(64),
      readOnly: true,
      autoPosted: false,
    };
    const newerShop: PosConnectionSummary = {
      id: '00000000-0000-4000-8000-000000000012',
      provider: 'pos_kiotviet',
      platform: 'kiotviet',
      displayName: 'KiotViet Newer Shop',
      externalAccountId: 'kiotviet:newer-shop',
      status: 'active',
      lastTestState: 'works',
      lastTestedAt: '2026-12-30T10:00:00.000Z',
      lastSyncedAt: '2026-12-30T10:00:00.000Z',
      lastOrderCount: 12,
      lastPreviewSha256: null,
      readOnly: true,
      autoPosted: false,
    };
    const revokedNewest: PosConnectionSummary = {
      ...newerShop,
      id: '00000000-0000-4000-8000-000000000013',
      status: 'revoked',
      lastSyncedAt: '2026-12-31T10:00:00.000Z',
    };
    const selected = selectLatestSyncedPosByPlatform([olderShop, newerShop, revokedNewest]);
    expect(selected.get('kiotviet')?.id).toBe(newerShop.id);

    const isDisabledButton = (html: string, testId: string): boolean => {
      const tag = html.match(new RegExp(`<button\\b[^>]*\\bdata-testid="${testId}"[^>]*>`))?.[0] ?? '';
      expect(tag, `button ${testId} should be rendered`).not.toBe('');
      return /\sdisabled(?:=""|(?=\s|>))/.test(tag);
    };

    const renderDetails = (props: {
      connections?: PosConnectionSummary[];
      preview?: PosReconciliationPreview | undefined;
      previewConnectionId?: string | undefined;
      previewFetching?: boolean | undefined;
      previewError?: boolean | undefined;
    }) =>
      renderToStaticMarkup(
        <QueryClientProvider client={client.current}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <PosPlatformDetailsBody
              platform="kiotviet"
              connections={props.connections ?? [olderShop, newerShop]}
              preview={props.preview}
              previewConnectionId={props.previewConnectionId}
              previewFetching={props.previewFetching}
              previewError={props.previewError}
              canManage
              canPropose
            />
          </IntlProvider>
        </QueryClientProvider>,
      );

    // Loading or errored newest shop must NOT show the older shop's preview or an enabled propose CTA.
    const loadingHtml = renderDetails({
      preview: undefined,
      previewConnectionId: newerShop.id,
      previewFetching: true,
      previewError: false,
    });
    expect(loadingHtml).not.toContain('pos-preview-kiotviet');
    expect(loadingHtml).not.toContain('pos-propose-draft-kiotviet');

    const errorHtml = renderDetails({
      preview: undefined,
      previewConnectionId: newerShop.id,
      previewFetching: false,
      previewError: true,
    });
    expect(errorHtml).not.toContain('pos-preview-kiotviet');
    expect(errorHtml).not.toContain('pos-propose-draft-kiotviet');

    // Ready preview displays the selected shop identity clearly and enables Propose Draft.
    const readyNewerShop: PosConnectionSummary = { ...newerShop, lastPreviewSha256: 'a'.repeat(64) };
    const readyHtml = renderDetails({
      connections: [olderShop, readyNewerShop],
      preview: samplePreview,
      previewConnectionId: readyNewerShop.id,
      previewFetching: false,
      previewError: false,
    });
    expect(readyHtml).toContain('pos-preview-shop-kiotviet');
    expect(readyHtml).toContain('KiotViet Newer Shop');
    expect(readyHtml).toContain('kiotviet:newer-shop');
    expect(readyHtml).not.toContain('KiotViet Older Shop (kiotviet:older-shop)');
    expect(isDisabledButton(readyHtml, 'pos-propose-draft-kiotviet')).toBe(false);

    // Refetching or erroring while stale preview is present must disable Propose Draft.
    const refetchHtml = renderDetails({
      connections: [olderShop, readyNewerShop],
      preview: samplePreview,
      previewConnectionId: readyNewerShop.id,
      previewFetching: true,
      previewError: false,
    });
    expect(isDisabledButton(refetchHtml, 'pos-propose-draft-kiotviet')).toBe(true);

    const staleErrHtml = renderDetails({
      connections: [olderShop, readyNewerShop],
      preview: samplePreview,
      previewConnectionId: readyNewerShop.id,
      previewFetching: false,
      previewError: true,
    });
    expect(isDisabledButton(staleErrHtml, 'pos-propose-draft-kiotviet')).toBe(true);

    // Non-matching or inactive previewConnectionId must never fall back to another shop.
    const mismatchHtml = renderDetails({
      preview: samplePreview,
      previewConnectionId: revokedNewest.id,
      previewFetching: false,
      previewError: false,
    });
    expect(mismatchHtml).not.toContain('pos-preview-kiotviet');
    expect(mismatchHtml).not.toContain('pos-propose-draft-kiotviet');
  });

  it('keeps IntegrationConfigDrawer wiring, live credential form, and contains zero forbidden UI strings or em dashes', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../src/routes/marketplace-connections.tsx'), 'utf8');
    expect(src).toContain('IntegrationConfigDrawer');
    expect(src).toContain('IntegrationSummaryCard');
    expect(src).toContain('PosConnectForm');
    expect(src).toContain('selectLatestSyncedPosByPlatform');
    expect(src).toContain('Boolean(conn.lastPreviewSha256)');
    expect(src).toContain('orpc.marketplace.pos.connect');
    expect(src).toContain('orpc.marketplace.pos.testDraft');
    expect(src).toContain('orpc.marketplace.pos.test');
    expect(src).toContain('orpc.marketplace.pos.syncPreview');
    expect(src).toContain('orpc.marketplace.pos.preview');
    expect(src).toContain('orpc.marketplace.pos.proposeDraft');
    expect(src).toContain('expectedPreviewSha256');
    expect(src).toContain('orpc.marketplace.pos.disconnect');
    expect(src).toContain('PosDraftProposalCta');
    expect(src).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly|\u2014/i);
    expect(catalog('vi').aiMeter.features.finance_pos_draft_memo.trim()).not.toBe('');
    expect(catalog('en').aiMeter.features.finance_pos_draft_memo.trim()).not.toBe('');

    const integrationsSrc = readFileSync(resolve(import.meta.dirname, '../src/routes/integrations.tsx'), 'utf8');
    expect(integrationsSrc).toContain('PosConnectionsSection');
    expect(integrationsSrc).toContain('orpc.marketplace.pos.list');
    expect(integrationsSrc).toContain('usePosConnectionActions');
    expect(integrationsSrc).toContain('onTest={posActions.onTest}');
    expect(integrationsSrc).toContain('onSyncPreview={posActions.onSyncPreview}');
    expect(integrationsSrc).toContain('previews={posActions.previews}');

    const kernelErrorsSrc = readFileSync(resolve(import.meta.dirname, '../src/lib/kernel-errors.ts'), 'utf8');
    for (const code of [
      'POS_INVALID_URL',
      'POS_INVALID_SCOPE',
      'POS_INVALID_PERIOD',
      'POS_INSECURE_URL',
      'POS_HOST_NOT_ALLOWED',
      'POS_SSRF_BLOCKED',
      'POS_REDIRECT_BLOCKED',
      'POS_WRITE_METHOD_FORBIDDEN',
      'POS_AUTH_FAILED',
      'POS_REQUEST_TIMEOUT',
      'POS_RESPONSE_TOO_LARGE',
      'POS_REQUEST_REJECTED',
      'POS_UPSTREAM_ERROR',
      'POS_INVALID_RESPONSE',
      'POS_INVALID_MONEY',
      'POS_INVALID_CREDENTIALS',
      'POS_UNSUPPORTED_PLATFORM',
      'POS_PREVIEW_NOT_FOUND',
      'POS_PREVIEW_STALE',
      'POS_PREVIEW_EMPTY',
      'POS_PREVIEW_CURRENCY_MISMATCH',
      'POS_PREVIEW_TAG_RESERVED',
      'POS_PREVIEW_ALREADY_PROPOSED',
      'POS_PREVIEW_PERIOD_OPEN',
      'POS_PREVIEW_TRUNCATED',
      'POS_PREVIEW_FRACTIONAL_AMOUNT',
    ]) {
      expect(kernelErrorsSrc, code).toContain(`'${code}'`);
    }
  });
});
