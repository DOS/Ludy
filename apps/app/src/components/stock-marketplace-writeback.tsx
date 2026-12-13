// SPDX-License-Identifier: AGPL-3.0-only
// Marketplace stock write-back UI: per-connection opt-in, SKU listing mapping editor,
// digest-bound Preview & Approve modal, push batch history, and Ly anomaly brief (#7362, Refs #2525, #2499; Build 14e-3).
// Works 100% with AI off; a person (owner/admin) confirms every external stock push.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  MarketplaceStockListing,
  MarketplaceStockPreview,
  MarketplaceStockPushBatchDetailResult,
  StockItem,
  StockWarehouse,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Switch } from '@ludy/ui/components/switch';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { DataTable, Empty, ErrorText, LoadError, TableSkeleton } from './ui.tsx';

const NUM = 'text-right tabular-nums';

const refreshWriteback = () =>
  queryClient.invalidateQueries({ queryKey: orpc.marketplace.stockWriteback.key() });

interface ListingFormState {
  id: string | null;
  itemId: string;
  warehouseId: string;
  platformItemId: string;
  platformSkuId: string;
  platformWarehouseId: string;
  sellerSku: string;
  safetyBuffer: string;
  enabled: boolean;
}

const blankListingForm = (defaultItemId: string): ListingFormState => ({
  id: null,
  itemId: defaultItemId,
  warehouseId: '',
  platformItemId: '',
  platformSkuId: '',
  platformWarehouseId: '',
  sellerSku: '',
  safetyBuffer: '0',
  enabled: true,
});

const fromListing = (listing: MarketplaceStockListing): ListingFormState => ({
  id: listing.id,
  itemId: listing.itemId,
  warehouseId: listing.warehouseId ?? '',
  platformItemId: listing.platformItemId,
  platformSkuId: listing.platformSkuId,
  platformWarehouseId: listing.platformWarehouseId ?? '',
  sellerSku: listing.sellerSku ?? '',
  safetyBuffer: String(listing.safetyBuffer),
  enabled: listing.enabled,
});

function batchStatusVariant(
  status: 'queued' | 'running' | 'completed' | 'partial' | 'failed',
): 'secondary' | 'success' | 'warning' | 'destructive' {
  if (status === 'completed') return 'success';
  if (status === 'partial') return 'warning';
  if (status === 'failed') return 'destructive';
  return 'secondary';
}

function itemStatusVariant(
  status: 'queued' | 'sending' | 'succeeded' | 'failed' | 'ambiguous',
): 'secondary' | 'success' | 'warning' | 'destructive' {
  if (status === 'succeeded') return 'success';
  if (status === 'ambiguous') return 'warning';
  if (status === 'failed') return 'destructive';
  return 'secondary';
}

export function MarketplaceStockPreviewContent({
  preview,
  canManage,
  staleError,
  pushError,
  queuedCount,
  isRefreshing,
  isConfirming,
  onRefresh,
  onConfirm,
}: {
  preview: MarketplaceStockPreview;
  canManage: boolean;
  staleError: boolean;
  pushError: unknown;
  queuedCount: number | null;
  isRefreshing: boolean;
  isConfirming: boolean;
  onRefresh: () => void;
  onConfirm: () => void;
}) {
  const t = useTranslations('stock.marketplaceWriteback');

  return (
    <div className="space-y-4" data-testid="stock-writeback-preview-content">
      <p className="text-sm text-subtle-foreground">
        {t('previewSummary', {
          total: String(preview.totalItems),
          blocked: String(preview.blockedCount),
          zeroOut: String(preview.zeroOutWarningCount),
        })}
      </p>

      {!preview.providerEnabled && (
        <Alert data-testid="stock-writeback-preview-dormant">
          <AlertDescription>{t('providerDormant')}</AlertDescription>
        </Alert>
      )}

      {preview.zeroOutWarningCount > 0 && (
        <div
          role="alert"
          className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-warning"
          data-testid="stock-writeback-zero-out-banner"
        >
          {t('previewZeroOutBanner', { count: String(preview.zeroOutWarningCount) })}
        </div>
      )}

      {preview.blockedCount > 0 && (
        <Alert variant="destructive" data-testid="stock-writeback-blocked-banner">
          <AlertDescription>{t('previewBlockedBanner', { count: String(preview.blockedCount) })}</AlertDescription>
        </Alert>
      )}

      {staleError && (
        <Alert variant="destructive" data-testid="stock-writeback-stale-notice">
          <AlertDescription>{t('previewStaleNotice')}</AlertDescription>
        </Alert>
      )}

      {pushError && !staleError ? <ErrorText>{errorMessage(pushError)}</ErrorText> : null}

      {queuedCount !== null && (
        <div
          role="status"
          className="rounded-lg border border-success/40 bg-success/10 p-3 text-sm text-success"
          data-testid="stock-writeback-queued-notice"
        >
          {t('previewQueued', { count: String(queuedCount) })}
        </div>
      )}

      {preview.items.length === 0 ? (
        <Empty title={t('previewEmpty')} />
      ) : (
        <DataTable
          head={[t('colItem'), t('colOnHand'), t('colBuffer'), t('previewColPushable'), t('previewColFlags')]}
          numeric={[1, 2, 3]}
          stacked
        >
          {preview.items.map((item) => (
            <TableRow key={item.listingId} data-testid="stock-writeback-preview-row">
              <TableCell data-label={t('colItem')}>
                <div className="font-medium text-foreground">
                  {item.itemCode} {item.itemName}
                </div>
                <div className="text-xs text-subtle-foreground">
                  {item.platformItemId} / {item.platformSkuId}
                  {item.sellerSku ? ` (${item.sellerSku})` : ''}
                </div>
              </TableCell>
              <TableCell data-label={t('colOnHand')} className={NUM}>
                {item.onHand}
              </TableCell>
              <TableCell data-label={t('colBuffer')} className={NUM}>
                {item.safetyBuffer}
              </TableCell>
              <TableCell data-label={t('previewColPushable')} className={`${NUM} font-medium`}>
                {item.pushableQuantity}
              </TableCell>
              <TableCell data-label={t('previewColFlags')}>
                <div className="flex flex-wrap gap-1">
                  {item.blockers.map((code) => (
                    <Badge key={code} variant="destructive" data-testid={`stock-writeback-blocker-${code}`}>
                      {t(`blocker.${code}`)}
                    </Badge>
                  ))}
                  {item.warnings.map((code) => (
                    <Badge key={code} variant="warning" data-testid={`stock-writeback-warning-${code}`}>
                      {t(`warning.${code}`)}
                    </Badge>
                  ))}
                </div>
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
      )}

      {!canManage && (
        <p className="text-xs text-subtle-foreground" data-testid="stock-writeback-confirm-readonly">
          {t('previewConfirmReadOnly')}
        </p>
      )}

      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          loading={isRefreshing}
          onClick={onRefresh}
          data-testid="stock-writeback-repreview-btn"
        >
          {t('previewRefresh')}
        </Button>
        <Button
          type="button"
          className="min-h-11"
          disabled={!preview.canQueue || !canManage || staleError}
          loading={isConfirming}
          onClick={onConfirm}
          data-testid="stock-writeback-confirm-btn"
        >
          {t('previewConfirm')}
        </Button>
      </div>
    </div>
  );
}

const WRITEBACK_ERROR_KEYS = {
  INVALID_QUANTITY: 'errorCodes.INVALID_QUANTITY',
  INVALID_CREDENTIALS: 'errorCodes.INVALID_CREDENTIALS',
  CREDENTIALS: 'errorCodes.INVALID_CREDENTIALS',
  CREDENTIAL_PROVIDER_MISMATCH: 'errorCodes.INVALID_CREDENTIALS',
  CREDENTIAL_OPEN_FAILED: 'errorCodes.INVALID_CREDENTIALS',
  HTTP_401: 'errorCodes.INVALID_CREDENTIALS',
  HTTP_403: 'errorCodes.INVALID_CREDENTIALS',
  MISSING_SHOP_CIPHER: 'errorCodes.MISSING_SHOP_CIPHER',
  INVALID_PLATFORM_ITEM_ID: 'errorCodes.INVALID_PLATFORM_ITEM_ID',
  INVALID_PLATFORM_SKU_ID: 'errorCodes.INVALID_PLATFORM_SKU_ID',
  INVALID_PLATFORM_WAREHOUSE_ID: 'errorCodes.INVALID_PLATFORM_WAREHOUSE_ID',
  INVALID_SELLER_SKU: 'errorCodes.INVALID_SELLER_SKU',
  SKU_NOT_FOUND: 'errorCodes.SKU_NOT_FOUND',
  PROVIDER_WRITEBACK_DISABLED: 'errorCodes.PROVIDER_WRITEBACK_DISABLED',
  TIMEOUT: 'errorCodes.TIMEOUT',
  PROVIDER_TIMEOUT: 'errorCodes.TIMEOUT',
  NETWORK_ERROR: 'errorCodes.NETWORK_ERROR',
  REDIRECT_REFUSED: 'errorCodes.REDIRECT_REFUSED',
  HTTP_429_EXHAUSTED: 'errorCodes.HTTP_429_EXHAUSTED',
  HTTP_429: 'errorCodes.HTTP_429_EXHAUSTED',
  INVALID_RESPONSE: 'errorCodes.INVALID_RESPONSE',
  UNEXPECTED_ERROR: 'errorCodes.UNKNOWN',
} as const;

export type WritebackErrorMessageKey = (typeof WRITEBACK_ERROR_KEYS)[keyof typeof WRITEBACK_ERROR_KEYS] | 'errorCodes.PROVIDER_SERVER_ERROR' | 'errorCodes.UNKNOWN';

export function writebackErrorKey(code: string): WritebackErrorMessageKey {
  if (Object.hasOwn(WRITEBACK_ERROR_KEYS, code)) {
    return WRITEBACK_ERROR_KEYS[code as keyof typeof WRITEBACK_ERROR_KEYS];
  }
  if (/^HTTP_5\d{2}$/.test(code)) {
    return 'errorCodes.PROVIDER_SERVER_ERROR';
  }
  return 'errorCodes.UNKNOWN';
}

export function MarketplaceStockBatchDetailContent({
  batch,
}: {
  batch: MarketplaceStockPushBatchDetailResult;
}) {
  const t = useTranslations('stock.marketplaceWriteback');
  const hasAmbiguous = batch.items.some((item) => item.status === 'ambiguous');

  return (
    <div className="space-y-3" data-testid="stock-writeback-batch-detail">
      {hasAmbiguous && (
        <div
          role="alert"
          className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-warning"
          data-testid="stock-writeback-ambiguous-guidance"
        >
          {t('ambiguousGuidance')}
        </div>
      )}
      <DataTable
        head={[t('colItem'), t('historyColExpected'), t('historyColPushed'), t('historyColOutcome'), t('historyColError')]}
        numeric={[1, 2]}
        stacked
      >
        {batch.items.map((item) => (
          <TableRow key={item.id} data-testid="stock-writeback-batch-item-row">
            <TableCell data-label={t('colItem')}>
              <div className="font-medium text-foreground">
                {item.itemCode} {item.itemName}
              </div>
              <div className="text-xs text-subtle-foreground">
                {item.platformItemId} / {item.platformSkuId}
              </div>
            </TableCell>
            <TableCell data-label={t('historyColExpected')} className={NUM}>
              {item.expectedOnHand}
            </TableCell>
            <TableCell data-label={t('historyColPushed')} className={NUM}>
              {item.pushedQuantity}
            </TableCell>
            <TableCell data-label={t('historyColOutcome')}>
              <Badge variant={itemStatusVariant(item.status)} data-testid={`stock-writeback-item-status-${item.status}`}>
                {t(`itemStatus.${item.status}`)}
              </Badge>
            </TableCell>
            <TableCell data-label={t('historyColError')} className="text-xs text-subtle-foreground">
              {item.errorCode ? t(writebackErrorKey(item.errorCode)) : '-'}
            </TableCell>
          </TableRow>
        ))}
      </DataTable>
    </div>
  );
}

export function StockMarketplaceWritebackSection({
  legalEntityId,
  ready,
  items,
  warehouses,
  canWrite,
  canManage,
}: {
  legalEntityId: string | undefined;
  ready: boolean;
  items: readonly StockItem[];
  warehouses: readonly StockWarehouse[];
  canWrite: boolean;
  canManage: boolean;
}) {
  const t = useTranslations('stock.marketplaceWriteback');
  const locale = useLocale();
  const f = useFormat();

  const activeItems = items.filter((item) => item.active);
  const activeWarehouses = warehouses.filter((w): w is StockWarehouse & { id: string } => w.active && w.id !== null);

  const connectionsQuery = useQuery({
    ...orpc.marketplace.connections.list.queryOptions(),
    enabled: ready,
  });

  const activeConnections = (connectionsQuery.data ?? []).filter(
    (conn) => conn.status === 'active' && (legalEntityId === undefined || conn.legalEntityId === legalEntityId),
  );

  const [selectedConnectionId, setSelectedConnectionId] = useState<string>('');
  const effectiveConnectionId = activeConnections.some((c) => c.id === selectedConnectionId)
    ? selectedConnectionId
    : (activeConnections[0]?.id ?? '');

  const [editingListing, setEditingListing] = useState<ListingFormState | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [staleError, setStaleError] = useState(false);
  const [queuedCount, setQueuedCount] = useState<number | null>(null);
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null);

  const listingsQuery = useQuery({
    ...orpc.marketplace.stockWriteback.listings.queryOptions({
      input: { connectionId: effectiveConnectionId, includeDisabled: true },
    }),
    enabled: ready && effectiveConnectionId !== '',
  });

  const previewQuery = useQuery({
    ...orpc.marketplace.stockWriteback.preview.queryOptions({
      input: { connectionId: effectiveConnectionId },
    }),
    enabled: ready && effectiveConnectionId !== '',
  });

  const pushListQuery = useQuery({
    ...orpc.marketplace.stockWriteback.pushList.queryOptions({
      input: { connectionId: effectiveConnectionId, limit: 10 },
    }),
    enabled: ready && effectiveConnectionId !== '',
  });

  const pushDetailQuery = useQuery({
    ...orpc.marketplace.stockWriteback.pushGet.queryOptions({
      input: { batchId: selectedBatchId ?? '' },
    }),
    enabled: ready && selectedBatchId !== null,
  });

  const anomalyBriefQuery = useQuery({
    ...orpc.marketplace.stockWriteback.anomalyBrief.queryOptions({
      input: { connectionId: effectiveConnectionId, lang: locale === 'en' ? 'en' : 'vi' },
    }),
    enabled: ready && effectiveConnectionId !== '',
  });

  const setEnabled = useMutation({
    mutationFn: (enabled: boolean) =>
      client.marketplace.stockWriteback.setEnabled({ connectionId: effectiveConnectionId, enabled }),
    onSuccess: async () => {
      await refreshWriteback();
    },
  });

  const saveListing = useMutation({
    mutationFn: (form: ListingFormState) => {
      const parsedBuffer = Number.parseInt(form.safetyBuffer.trim() || '0', 10);
      return client.marketplace.stockWriteback.saveListing({
        ...(form.id ? { id: form.id } : {}),
        connectionId: effectiveConnectionId,
        itemId: form.itemId,
        warehouseId: form.warehouseId === '' ? null : form.warehouseId,
        platformItemId: form.platformItemId.trim(),
        platformSkuId: form.platformSkuId.trim(),
        platformWarehouseId: form.platformWarehouseId.trim() === '' ? null : form.platformWarehouseId.trim(),
        sellerSku: form.sellerSku.trim() === '' ? null : form.sellerSku.trim(),
        safetyBuffer: Number.isNaN(parsedBuffer) ? 0 : Math.max(0, Math.min(1_000_000, parsedBuffer)),
        enabled: form.enabled,
      });
    },
    onSuccess: async () => {
      setEditingListing(null);
      await refreshWriteback();
    },
  });

  const pushQueue = useMutation({
    mutationFn: (batchDigest: string) =>
      client.marketplace.stockWriteback.pushQueue({
        connectionId: effectiveConnectionId,
        batchDigest,
      }),
    onSuccess: async (res) => {
      setStaleError(false);
      setQueuedCount(res.totalItems);
      setSelectedBatchId(res.batchId);
      await refreshWriteback();
    },
    onError: (err) => {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'MARKETPLACE_STOCK_PUSH_STALE') {
        setStaleError(true);
      }
    },
  });

  const currentPreview = previewQuery.data;
  const writebackEnabled = currentPreview?.stockWritebackEnabled ?? false;
  const providerEnabled = currentPreview?.providerEnabled ?? true;

  const listingFormReady =
    editingListing !== null &&
    editingListing.itemId !== '' &&
    editingListing.platformItemId.trim() !== '' &&
    editingListing.platformSkuId.trim() !== '';

  return (
    <section
      className="mt-8 space-y-4"
      aria-label={t('title')}
      data-testid="stock-marketplace-writeback-section"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="text-sm text-subtle-foreground">{t('subtitle')}</p>
        </div>
        {effectiveConnectionId !== '' && (
          <div className="flex flex-wrap gap-2">
            {canWrite && activeItems.length > 0 && (
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={editingListing !== null}
                onClick={() => setEditingListing(blankListingForm(activeItems[0]!.id))}
                data-testid="stock-writeback-add-mapping-btn"
              >
                {t('addMapping')}
              </Button>
            )}
            <Button
              type="button"
              className="min-h-11"
              onClick={() => {
                setStaleError(false);
                setQueuedCount(null);
                setPreviewOpen(true);
                void previewQuery.refetch();
              }}
              data-testid="stock-writeback-open-preview-btn"
            >
              {t('previewButton')}
            </Button>
          </div>
        )}
      </div>

      {connectionsQuery.isPending ? (
        <TableSkeleton columns={4} />
      ) : connectionsQuery.error ? (
        <LoadError
          error={connectionsQuery.error}
          refetch={connectionsQuery.refetch}
          isFetching={connectionsQuery.isFetching}
        />
      ) : activeConnections.length === 0 ? (
        <Card className="p-4" data-testid="stock-writeback-no-connections">
          <p className="text-sm text-subtle-foreground">{t('noConnections')}</p>
        </Card>
      ) : (
        <div className="space-y-4">
          <Card className="space-y-4 p-4" data-testid="stock-writeback-controls">
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="stock-writeback-connection">{t('connectionLabel')}</Label>
                <NativeSelect
                  id="stock-writeback-connection"
                  className="min-h-11"
                  value={effectiveConnectionId}
                  onChange={(e) => {
                    setSelectedConnectionId(e.target.value);
                    setEditingListing(null);
                    setSelectedBatchId(null);
                    setStaleError(false);
                    setQueuedCount(null);
                  }}
                  data-testid="stock-writeback-connection-select"
                >
                  {activeConnections.map((conn) => (
                    <NativeSelectOption key={conn.id} value={conn.id}>
                      {conn.displayName} ({conn.platform})
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="flex items-start justify-between gap-3 rounded-lg border border-border p-3">
                <div className="space-y-0.5">
                  <Label htmlFor="stock-writeback-opt-in">{t('optInLabel')}</Label>
                  <p className="text-xs text-subtle-foreground">
                    {canManage ? t('optInHint') : t('optInReadOnly')}
                  </p>
                </div>
                <Switch
                  id="stock-writeback-opt-in"
                  checked={writebackEnabled}
                  disabled={!canManage || setEnabled.isPending || previewQuery.isPending}
                  onCheckedChange={(checked) => setEnabled.mutate(checked)}
                  data-testid="stock-writeback-opt-in-switch"
                />
              </div>
            </div>

            {setEnabled.error && <ErrorText>{errorMessage(setEnabled.error)}</ErrorText>}

            {currentPreview && !providerEnabled && (
              <Alert data-testid="stock-writeback-dormant-notice">
                <AlertDescription>{t('providerDormant')}</AlertDescription>
              </Alert>
            )}
          </Card>

          {anomalyBriefQuery.data && (
            <Card className="space-y-2 p-4" data-testid="stock-writeback-anomaly-brief">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-medium text-foreground">{t('anomalyTitle')}</h3>
                  <Badge
                    variant={anomalyBriefQuery.data.ai === 'used' ? 'proposal' : 'outline'}
                    data-testid="stock-writeback-anomaly-badge"
                  >
                    {anomalyBriefQuery.data.ai === 'used'
                      ? t('anomalyAiBadge')
                      : t('anomalyDeterministicBadge')}
                  </Badge>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11"
                  loading={anomalyBriefQuery.isFetching}
                  onClick={() => void anomalyBriefQuery.refetch()}
                  data-testid="stock-writeback-anomaly-refresh"
                >
                  {t('anomalyRefresh')}
                </Button>
              </div>
              <p className="text-sm text-foreground" data-testid="stock-writeback-anomaly-summary">
                {anomalyBriefQuery.data.summary}
              </p>
            </Card>
          )}

          {editingListing && (
            <Card className="space-y-3 p-4" data-testid="stock-writeback-mapping-form">
              <h3 className="text-sm font-medium text-foreground">
                {editingListing.id ? t('editMappingTitle') : t('newMappingTitle')}
              </h3>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor="wb-item">{t('itemLabel')}</Label>
                  <NativeSelect
                    id="wb-item"
                    className="min-h-11"
                    value={editingListing.itemId}
                    onChange={(e) => setEditingListing({ ...editingListing, itemId: e.target.value })}
                    data-testid="stock-writeback-form-item"
                  >
                    {activeItems.map((item) => (
                      <NativeSelectOption key={item.id} value={item.id}>
                        {item.code} - {item.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                <div className="space-y-1">
                  <Label htmlFor="wb-warehouse">{t('warehouseLabel')}</Label>
                  <NativeSelect
                    id="wb-warehouse"
                    className="min-h-11"
                    value={editingListing.warehouseId}
                    onChange={(e) => setEditingListing({ ...editingListing, warehouseId: e.target.value })}
                    data-testid="stock-writeback-form-warehouse"
                  >
                    <NativeSelectOption value="">{t('allWarehouses')}</NativeSelectOption>
                    {activeWarehouses.map((w) => (
                      <NativeSelectOption key={w.id} value={w.id}>
                        {w.code} - {w.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                <div className="space-y-1">
                  <Label htmlFor="wb-platform-item">{t('platformItemId')}</Label>
                  <Input
                    id="wb-platform-item"
                    className="min-h-11"
                    value={editingListing.platformItemId}
                    maxLength={128}
                    onChange={(e) => setEditingListing({ ...editingListing, platformItemId: e.target.value })}
                    data-testid="stock-writeback-form-platform-item"
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor="wb-platform-sku">{t('platformSkuId')}</Label>
                  <Input
                    id="wb-platform-sku"
                    className="min-h-11"
                    value={editingListing.platformSkuId}
                    maxLength={128}
                    onChange={(e) => setEditingListing({ ...editingListing, platformSkuId: e.target.value })}
                    data-testid="stock-writeback-form-platform-sku"
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor="wb-platform-warehouse">{t('platformWarehouseId')}</Label>
                  <Input
                    id="wb-platform-warehouse"
                    className="min-h-11"
                    value={editingListing.platformWarehouseId}
                    maxLength={128}
                    onChange={(e) => setEditingListing({ ...editingListing, platformWarehouseId: e.target.value })}
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor="wb-seller-sku">{t('sellerSku')}</Label>
                  <Input
                    id="wb-seller-sku"
                    className="min-h-11"
                    value={editingListing.sellerSku}
                    maxLength={128}
                    onChange={(e) => setEditingListing({ ...editingListing, sellerSku: e.target.value })}
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor="wb-buffer">{t('safetyBuffer')}</Label>
                  <Input
                    id="wb-buffer"
                    type="number"
                    min={0}
                    max={1_000_000}
                    className="min-h-11"
                    value={editingListing.safetyBuffer}
                    onChange={(e) => setEditingListing({ ...editingListing, safetyBuffer: e.target.value })}
                    data-testid="stock-writeback-form-buffer"
                  />
                  <p className="text-xs text-subtle-foreground">{t('safetyBufferHint')}</p>
                </div>

                <div className="flex items-center gap-3 pt-5">
                  <Switch
                    id="wb-enabled"
                    checked={editingListing.enabled}
                    onCheckedChange={(checked) => setEditingListing({ ...editingListing, enabled: checked })}
                    data-testid="stock-writeback-form-enabled"
                  />
                  <Label htmlFor="wb-enabled">{t('enabledLabel')}</Label>
                </div>
              </div>

              {saveListing.error && <ErrorText>{errorMessage(saveListing.error)}</ErrorText>}

              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  className="min-h-11"
                  disabled={!listingFormReady}
                  loading={saveListing.isPending}
                  onClick={() => saveListing.mutate(editingListing)}
                  data-testid="stock-writeback-form-save"
                >
                  {t('saveMapping')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11"
                  onClick={() => setEditingListing(null)}
                >
                  {t('cancel')}
                </Button>
              </div>
            </Card>
          )}

          <div className="space-y-2">
            <h3 className="text-sm font-medium text-foreground">{t('mappingsTitle')}</h3>
            {listingsQuery.isPending ? (
              <TableSkeleton columns={6} />
            ) : listingsQuery.error ? (
              <LoadError
                error={listingsQuery.error}
                refetch={listingsQuery.refetch}
                isFetching={listingsQuery.isFetching}
              />
            ) : (listingsQuery.data ?? []).length === 0 ? (
              <Empty title={t('mappingsEmpty')} />
            ) : (
              <DataTable
                head={[
                  t('colItem'),
                  t('colWarehouse'),
                  t('colPlatformIds'),
                  t('colOnHand'),
                  t('colBuffer'),
                  t('colLastPush'),
                  t('colStatus'),
                  '',
                ]}
                numeric={[3, 4]}
                stacked
              >
                {(listingsQuery.data ?? []).map((listing) => (
                  <TableRow key={listing.id} data-testid="stock-writeback-listing-row">
                    <TableCell data-label={t('colItem')}>
                      <div className="font-medium text-foreground">
                        {listing.itemCode} {listing.itemName}
                      </div>
                      {listing.sellerSku && (
                        <div className="text-xs text-subtle-foreground">{listing.sellerSku}</div>
                      )}
                    </TableCell>
                    <TableCell data-label={t('colWarehouse')}>
                      {listing.warehouseName ?? t('allWarehouses')}
                    </TableCell>
                    <TableCell data-label={t('colPlatformIds')} className="text-xs text-subtle-foreground">
                      {listing.platformItemId} / {listing.platformSkuId}
                    </TableCell>
                    <TableCell data-label={t('colOnHand')} className={NUM}>
                      {listing.onHand}
                    </TableCell>
                    <TableCell data-label={t('colBuffer')} className={NUM}>
                      {listing.safetyBuffer}
                    </TableCell>
                    <TableCell data-label={t('colLastPush')} className="text-xs text-subtle-foreground">
                      {listing.lastPushedQuantity !== null ? String(listing.lastPushedQuantity) : t('neverPushed')}
                    </TableCell>
                    <TableCell data-label={t('colStatus')}>
                      <Badge variant={listing.enabled ? 'success' : 'secondary'}>
                        {listing.enabled ? t('activeBadge') : t('disabledBadge')}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      {canWrite && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="min-h-11"
                          disabled={editingListing !== null}
                          onClick={() => setEditingListing(fromListing(listing))}
                          data-testid="stock-writeback-edit-mapping-btn"
                        >
                          {t('editMapping')}
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </DataTable>
            )}
          </div>

          <div className="space-y-2" data-testid="stock-writeback-history">
            <h3 className="text-sm font-medium text-foreground">{t('historyTitle')}</h3>
            {pushListQuery.isPending ? (
              <TableSkeleton columns={4} />
            ) : pushListQuery.error ? (
              <LoadError
                error={pushListQuery.error}
                refetch={pushListQuery.refetch}
                isFetching={pushListQuery.isFetching}
              />
            ) : (pushListQuery.data ?? []).length === 0 ? (
              <Empty title={t('historyEmpty')} />
            ) : (
              <DataTable
                head={[t('historyColRequested'), t('historyColStatus'), t('historyColCounts'), '']}
                stacked
              >
                {(pushListQuery.data ?? []).map((batch) => (
                  <TableRow key={batch.id} data-testid="stock-writeback-batch-row">
                    <TableCell data-label={t('historyColRequested')}>
                      {f.dateTime(batch.requestedAt)}
                    </TableCell>
                    <TableCell data-label={t('historyColStatus')}>
                      <Badge
                        variant={batchStatusVariant(batch.status)}
                        data-testid={`stock-writeback-batch-status-${batch.status}`}
                      >
                        {t(`batchStatus.${batch.status}`)}
                      </Badge>
                    </TableCell>
                    <TableCell data-label={t('historyColCounts')} className="tabular-nums">
                      <span className="text-success">{batch.succeededItems}</span> /{' '}
                      <span className="text-destructive">{batch.failedItems}</span> /{' '}
                      <span className="text-warning">{batch.ambiguousItems}</span>
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11"
                        onClick={() => setSelectedBatchId(selectedBatchId === batch.id ? null : batch.id)}
                        data-testid="stock-writeback-batch-detail-btn"
                      >
                        {t('historyViewDetail')}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </DataTable>
            )}

            {selectedBatchId !== null && (
              <Card className="space-y-3 p-4">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-sm font-medium text-foreground">{t('historyDetailTitle')}</h4>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11"
                    onClick={() => setSelectedBatchId(null)}
                  >
                    {t('close')}
                  </Button>
                </div>
                {pushDetailQuery.isPending ? (
                  <TableSkeleton columns={5} />
                ) : pushDetailQuery.error ? (
                  <LoadError
                    error={pushDetailQuery.error}
                    refetch={pushDetailQuery.refetch}
                    isFetching={pushDetailQuery.isFetching}
                  />
                ) : pushDetailQuery.data ? (
                  <MarketplaceStockBatchDetailContent batch={pushDetailQuery.data} />
                ) : null}
              </Card>
            )}
          </div>
        </div>
      )}

      <Dialog open={previewOpen} onOpenChange={setPreviewOpen}>
        <DialogContent className="sm:max-w-3xl" closeLabel={t('close')}>
          <DialogHeader>
            <DialogTitle>{t('previewModalTitle')}</DialogTitle>
            <DialogDescription>{t('previewModalSubtitle')}</DialogDescription>
          </DialogHeader>
          {previewOpen &&
            (previewQuery.isPending ? (
              <TableSkeleton columns={5} />
            ) : previewQuery.error ? (
              <LoadError
                error={previewQuery.error}
                refetch={previewQuery.refetch}
                isFetching={previewQuery.isFetching}
              />
            ) : currentPreview ? (
              <MarketplaceStockPreviewContent
                preview={currentPreview}
                canManage={canManage}
                staleError={staleError}
                pushError={pushQueue.error}
                queuedCount={queuedCount}
                isRefreshing={previewQuery.isFetching}
                isConfirming={pushQueue.isPending}
                onRefresh={() => {
                  setStaleError(false);
                  void previewQuery.refetch();
                }}
                onConfirm={() => pushQueue.mutate(currentPreview.batchDigest)}
              />
            ) : null)}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              onClick={() => setPreviewOpen(false)}
            >
              {t('close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
