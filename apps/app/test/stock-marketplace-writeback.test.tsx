// SPDX-License-Identifier: AGPL-3.0-only
// Marketplace stock write-back UI tests (#7362, Refs #2525, #2499; Build 14e-3):
// key parity vi vs en, opt-in toggle RBAC, SKU mapping table, Preview & Approve modal blockers + WARN_ZERO_OUT,
// digest-bound confirm disabled on blockers, push history ambiguous/failed badges, and AI-off deterministic operation.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MarketplaceConnection,
  MarketplaceStockAnomalyBriefResult,
  MarketplaceStockListing,
  MarketplaceStockPreview,
  MarketplaceStockPushBatchDetailResult,
  MarketplaceStockPushBatchSummaryResult,
  StockItem,
  StockWarehouse,
} from '@ludy/kernel-contract';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), queryClient: cache.current, errorMessage: (e: unknown) => String(e) };
});

const {
  MarketplaceStockBatchDetailContent,
  MarketplaceStockPreviewContent,
  StockMarketplaceWritebackSection,
} = await import('../src/components/stock-marketplace-writeback.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { en } = await import('../src/i18n/messages/en.ts');
const { vi: viMessages } = await import('../src/i18n/messages/vi.ts');

const LEGAL_ENTITY_ID = '00000000-0000-4000-8000-0000000000e1';
const CONNECTION_ID = '00000000-0000-4000-8000-0000000000c1';
const ITEM_ID = '00000000-0000-4000-8000-0000000000a1';
const LISTING_ID = '00000000-0000-4000-8000-0000000000b1';
const BATCH_ID = '00000000-0000-4000-8000-0000000000d1';
const DIGEST = 'a'.repeat(64);

const SAMPLE_ITEMS: StockItem[] = [
  {
    id: ITEM_ID,
    legalEntityId: LEGAL_ENTITY_ID,
    code: 'SP01',
    name: 'Ca phe rang xay',
    unit: 'goi',
    kind: 'goods',
    stockAccount: '156',
    trade: 'goods',
    trackLots: false,
    active: true,
    onHand: '10',
    moves: 2,
  },
];

const SAMPLE_WAREHOUSES: StockWarehouse[] = [
  {
    id: '00000000-0000-4000-8000-0000000000w1',
    legalEntityId: LEGAL_ENTITY_ID,
    code: 'KHO1',
    name: 'Kho chinh',
    address: null,
    isDefault: true,
    active: true,
    persisted: true,
  },
];

const SAMPLE_CONNECTIONS: MarketplaceConnection[] = [
  {
    id: CONNECTION_ID,
    connectionId: '00000000-0000-4000-8000-0000000000c2',
    legalEntityId: LEGAL_ENTITY_ID,
    provider: 'marketplace_shopee',
    platform: 'shopee',
    displayName: 'Shopee Flagship',
    status: 'active',
    lastTestState: 'works',
    lastTestedAt: '2026-12-08T08:00:00Z',
    lastPolledAt: '2026-12-08T09:00:00Z',
    lastPollState: 'ok',
    ordersWaiting: 0,
    authorizeState: 'authorized',
    reauthorizeBy: null,
    autoConfirm: false,
  },
];

const SAMPLE_LISTINGS: MarketplaceStockListing[] = [
  {
    id: LISTING_ID,
    connectionId: CONNECTION_ID,
    legalEntityId: LEGAL_ENTITY_ID,
    itemId: ITEM_ID,
    itemCode: 'SP01',
    itemName: 'Ca phe rang xay',
    warehouseId: null,
    warehouseCode: null,
    warehouseName: null,
    platformItemId: '10001',
    platformSkuId: '20001',
    platformWarehouseId: null,
    sellerSku: 'CF-250G',
    safetyBuffer: 2,
    enabled: true,
    onHand: '10',
    lastPushedQuantity: 8,
    lastPushedAt: '2026-12-08T09:30:00Z',
    updatedAt: '2026-12-08T09:30:00Z',
  },
];

const SAMPLE_PREVIEW: MarketplaceStockPreview = {
  connectionId: CONNECTION_ID,
  legalEntityId: LEGAL_ENTITY_ID,
  platform: 'shopee',
  stockWritebackEnabled: true,
  providerEnabled: true,
  batchDigest: DIGEST,
  items: [
    {
      listingId: LISTING_ID,
      itemId: ITEM_ID,
      itemCode: 'SP01',
      itemName: 'Ca phe rang xay',
      warehouseId: null,
      warehouseCode: null,
      warehouseName: null,
      platformItemId: '10001',
      platformSkuId: '20001',
      platformWarehouseId: null,
      sellerSku: 'CF-250G',
      onHand: '-2',
      safetyBuffer: 2,
      pushableQuantity: 0,
      lastPushedQuantity: 8,
      blockers: ['BLOCKED_NEGATIVE_STOCK'],
      warnings: ['WARN_ZERO_OUT'],
    },
  ],
  totalItems: 1,
  blockedCount: 1,
  zeroOutWarningCount: 1,
  canQueue: false,
};

const SAMPLE_BATCHES: MarketplaceStockPushBatchSummaryResult[] = [
  {
    id: BATCH_ID,
    connectionId: CONNECTION_ID,
    legalEntityId: LEGAL_ENTITY_ID,
    batchDigest: DIGEST,
    status: 'partial',
    requestedBy: null,
    requestedAt: '2026-12-08T10:00:00Z',
    completedAt: '2026-12-08T10:01:00Z',
    totalItems: 2,
    succeededItems: 0,
    failedItems: 1,
    ambiguousItems: 1,
  },
];

const SAMPLE_BATCH_DETAIL: MarketplaceStockPushBatchDetailResult = {
  ...SAMPLE_BATCHES[0]!,
  items: [
    {
      id: '00000000-0000-4000-8000-0000000000i1',
      batchId: BATCH_ID,
      listingId: LISTING_ID,
      itemId: ITEM_ID,
      itemCode: 'SP01',
      itemName: 'Ca phe rang xay',
      warehouseId: null,
      platformItemId: '10001',
      platformSkuId: '20001',
      sellerSku: 'CF-250G',
      expectedOnHand: '10',
      safetyBuffer: 2,
      pushedQuantity: 8,
      status: 'ambiguous',
      errorCode: 'PROVIDER_TIMEOUT',
      providerRequestId: null,
      sentAt: '2026-12-08T10:00:05Z',
      completedAt: '2026-12-08T10:00:35Z',
    },
    {
      id: '00000000-0000-4000-8000-0000000000i2',
      batchId: BATCH_ID,
      listingId: LISTING_ID,
      itemId: ITEM_ID,
      itemCode: 'SP01',
      itemName: 'Ca phe rang xay',
      warehouseId: null,
      platformItemId: '10001',
      platformSkuId: '20002',
      sellerSku: 'CF-500G',
      expectedOnHand: '10',
      safetyBuffer: 2,
      pushedQuantity: 8,
      status: 'failed',
      errorCode: 'SKU_NOT_FOUND',
      providerRequestId: null,
      sentAt: '2026-12-08T10:00:36Z',
      completedAt: '2026-12-08T10:00:37Z',
    },
  ],
};

const SAMPLE_BRIEF_OFF: MarketplaceStockAnomalyBriefResult = {
  connectionId: CONNECTION_ID,
  platform: 'shopee',
  stockWritebackEnabled: true,
  providerEnabled: true,
  totalItems: 1,
  blockedCount: 1,
  zeroOutWarningCount: 1,
  recentFailedCount: 1,
  recentAmbiguousCount: 1,
  ai: 'off',
  summary: 'Đồng bộ tồn kho Shopee cần kiểm tra: 1 SKU bị chặn, 1 cảnh báo đưa tồn về 0.',
};

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...flattenKeys(v as Record<string, unknown>, next));
    } else {
      out.push(next);
    }
  }
  return out.sort();
}

function seedSectionQueries(preview = SAMPLE_PREVIEW, brief = SAMPLE_BRIEF_OFF) {
  cache.current.setQueryData(['marketplace', 'connections', 'list'], SAMPLE_CONNECTIONS);
  cache.current.setQueryData(['marketplace', 'stockWriteback', 'listings'], SAMPLE_LISTINGS);
  cache.current.setQueryData(['marketplace', 'stockWriteback', 'preview'], preview);
  cache.current.setQueryData(['marketplace', 'stockWriteback', 'pushList'], SAMPLE_BATCHES);
  cache.current.setQueryData(['marketplace', 'stockWriteback', 'anomalyBrief'], brief);
}

describe('StockMarketplaceWritebackSection (#7362)', () => {
  beforeEach(() => cache.current.clear());

  it('maintains exact vi/en i18n key parity for stock.marketplaceWriteback and aiMeter feature label', () => {
    const enKeys = flattenKeys(en.stock.marketplaceWriteback as unknown as Record<string, unknown>);
    const viKeys = flattenKeys(viMessages.stock.marketplaceWriteback as unknown as Record<string, unknown>);
    expect(viKeys).toEqual(enKeys);
    expect(en.aiMeter.features.finance_marketplace_stock_anomaly.trim()).not.toBe('');
    expect(viMessages.aiMeter.features.finance_marketplace_stock_anomaly.trim()).not.toBe('');
  });

  it('renders connection opt-in, deterministic AI-off brief, SKU mapping table, and RBAC read-only view', () => {
    setActiveLocale('vi');
    seedSectionQueries();
    const ownerHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <StockMarketplaceWritebackSection
            legalEntityId={LEGAL_ENTITY_ID}
            ready
            items={SAMPLE_ITEMS}
            warehouses={SAMPLE_WAREHOUSES}
            canWrite
            canManage
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(ownerHtml).toContain('stock-marketplace-writeback-section');
    expect(ownerHtml).toContain('stock-writeback-opt-in-switch');
    expect(ownerHtml).toContain('stock-writeback-add-mapping-btn');
    expect(ownerHtml).toContain('stock-writeback-listing-row');
    expect(ownerHtml).toContain('stock-writeback-anomaly-brief');
    expect(ownerHtml).toContain('Tóm tắt tất định');
    expect(ownerHtml).toContain('stock-writeback-batch-status-partial');

    const viewerHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <StockMarketplaceWritebackSection
            legalEntityId={LEGAL_ENTITY_ID}
            ready
            items={SAMPLE_ITEMS}
            warehouses={SAMPLE_WAREHOUSES}
            canWrite={false}
            canManage={false}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(viewerHtml).not.toContain('stock-writeback-add-mapping-btn');
    expect(viewerHtml).not.toContain('stock-writeback-edit-mapping-btn');
    expect(viewerHtml).toContain('Chỉ chủ sở hữu hoặc quản trị viên mới thay đổi được cài đặt đẩy tồn kho.');
  });

  it('renders Preview & Approve modal content with blockers, WARN_ZERO_OUT banner, and disabled confirm on blockers', () => {
    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <I18nProvider>
        <MarketplaceStockPreviewContent
          preview={SAMPLE_PREVIEW}
          canManage
          staleError={false}
          pushError={null}
          queuedCount={null}
          isRefreshing={false}
          isConfirming={false}
          onRefresh={() => {}}
          onConfirm={() => {}}
        />
      </I18nProvider>,
    );
    expect(html).toContain('stock-writeback-zero-out-banner');
    expect(html).toContain('stock-writeback-blocked-banner');
    expect(html).toContain('stock-writeback-blocker-BLOCKED_NEGATIVE_STOCK');
    expect(html).toContain('stock-writeback-warning-WARN_ZERO_OUT');
    expect(html).toMatch(/disabled=""[^>]*data-testid="stock-writeback-confirm-btn"|data-testid="stock-writeback-confirm-btn"[^>]*disabled=""/);
  });

  it('renders push batch detail with ambiguous and failed badges plus non-auto-retry guidance', () => {
    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <I18nProvider>
        <MarketplaceStockBatchDetailContent batch={SAMPLE_BATCH_DETAIL} />
      </I18nProvider>,
    );
    expect(html).toContain('stock-writeback-ambiguous-guidance');
    expect(html).toContain('stock-writeback-item-status-ambiguous');
    expect(html).toContain('stock-writeback-item-status-failed');
    expect(html).toContain(viMessages.stock.marketplaceWriteback.errorCodes.TIMEOUT);
    expect(html).toContain(viMessages.stock.marketplaceWriteback.errorCodes.SKU_NOT_FOUND);
    expect(html).not.toContain('PROVIDER_TIMEOUT');
    expect(html).not.toContain('SKU_NOT_FOUND');
  });
});
