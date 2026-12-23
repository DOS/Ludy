// SPDX-License-Identifier: AGPL-3.0-only
// Multi-carrier shipping panel on a confirmed sales order (#6823, #8176, #12305 Wave E3):
// - Supports GHN, GHTK, and Viettel Post side-by-side with sealed per-carrier API credentials,
//   connection test, parallel fee quote comparison, deterministic + metered Dy carrier recommendation,
//   single-click shipment creation, shipment cancellation, live status tracking, and pre-filled
//   "Danh dau da giao" (recording delivery ONLY, zero stock moves / zero COD postings).
// - Works 100% with AI off. Vy is the only user-facing chat/Q&A interface (zero coworker chat buttons).
// - LiveShipmentFeeQuote fetches a live carrier fee quote when a pending crm.order_shipment_create
//   approval card opens (GAP 2).
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { money } from '@ludy/l10n-vn';
import {
  SHIPPING_CARRIER_IDS,
  shippingCarrierLabel,
  vietnamDayOf,
  vietnamToday,
  type EngageProposalView,
  type OrderShipmentRecommendation,
  type OrderShipmentView,
  type SalesOrderShipmentStatus,
  type ShippingCarrier,
  type ShippingCarrierConfigView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { formatMoney } from '../lib/format.ts';
import { errorMessage, orpc } from '../lib/api.ts';
import { useOrgPermissions } from '../lib/permissions.ts';

const NON_LIVE_STATUSES = new Set(['quoting', 'quoted', 'delivered', 'returned', 'cancelled', 'failed', 'lost']);
const CANCELLABLE_STATUSES = new Set<SalesOrderShipmentStatus>(['quoted', 'queued', 'created', 'picking']);

type BadgeVariant = 'success' | 'warning' | 'destructive' | 'brand' | 'secondary';

function shipmentStatusVariant(status: SalesOrderShipmentStatus): BadgeVariant {
  if (status === 'delivered' || status === 'created') return 'success';
  if (status === 'delivery_failed' || status === 'failed' || status === 'lost' || status === 'returned' || status === 'cancelled') return 'destructive';
  if (status === 'returning' || status === 'unknown') return 'warning';
  if (status === 'picking' || status === 'in_transit' || status === 'delivering') return 'brand';
  return 'secondary';
}

function clampDeliveryDay(statusAt: string | null, orderDate: string): string {
  const today = vietnamToday();
  const candidate = statusAt ? vietnamDayOf(statusAt) : today;
  if (candidate > today) return today;
  if (candidate < orderDate) return orderDate;
  return candidate;
}

function isShippingCarrier(value: string): value is ShippingCarrier {
  return value === 'ghn' || value === 'ghtk' || value === 'viettel_post';
}

interface LocalCarrierRecommendation {
  recommendedCarrier: ShippingCarrier | null;
  recommendedShipmentId: string | null;
  cheapestCarrier: ShippingCarrier | null;
  fastestCarrier: ShippingCarrier | null;
  savingsVnd: string;
  comparedCount: number;
}

function computeLocalRecommendation(rows: readonly OrderShipmentView[]): LocalCarrierRecommendation {
  const latestByCarrier = new Map<ShippingCarrier, OrderShipmentView>();
  for (const row of rows) {
    if (row.status !== 'quoted' || row.piiRedactedAt !== null) continue;
    if (!latestByCarrier.has(row.carrier)) latestByCarrier.set(row.carrier, row);
  }
  const quoted = [...latestByCarrier.values()];
  if (quoted.length === 0) {
    return { recommendedCarrier: null, recommendedShipmentId: null, cheapestCarrier: null, fastestCarrier: null, savingsVnd: '0.00', comparedCount: 0 };
  }
  const byFee = [...quoted].sort((a, b) => {
    const cmp = money(a.quotedFeeVnd).comparedTo(money(b.quotedFeeVnd));
    if (cmp !== 0) return cmp;
    const aMs = a.expectedDeliveryAt ? Date.parse(a.expectedDeliveryAt) : Number.POSITIVE_INFINITY;
    const bMs = b.expectedDeliveryAt ? Date.parse(b.expectedDeliveryAt) : Number.POSITIVE_INFINITY;
    return aMs - bMs;
  });
  const cheapest = byFee[0]!;
  const highest = byFee[byFee.length - 1]!;
  const withEta = quoted
    .filter((r) => r.expectedDeliveryAt !== null && Number.isFinite(Date.parse(r.expectedDeliveryAt)))
    .sort((a, b) => Date.parse(a.expectedDeliveryAt!) - Date.parse(b.expectedDeliveryAt!));
  const fastest = withEta[0] ?? null;
  const savings = money(highest.quotedFeeVnd).minus(money(cheapest.quotedFeeVnd));
  return {
    recommendedCarrier: cheapest.carrier,
    recommendedShipmentId: cheapest.id,
    cheapestCarrier: cheapest.carrier,
    fastestCarrier: fastest ? fastest.carrier : null,
    savingsVnd: savings.greaterThan(0) ? savings.toFixed(2) : '0.00',
    comparedCount: quoted.length,
  };
}

const LIVE_QUOTE_FRESH_MS = 15 * 60_000;

export function OrderShippingPanel({ orderId, orderNumber, canEdit }: { orderId: string; orderNumber: string; canEdit: boolean }) {
  const t = useTranslations('quotes.orders.shipping');
  const fmt = useFormat();
  const { locale } = useLocaleSetting();
  const { role } = useOrgPermissions();
  const canManage = role === 'owner' || role === 'admin';
  const isOwner = role === 'owner';
  const queryClient = useQueryClient();

  const configQuery = useQuery({ ...orpc.crm.salesOrders.ghnConfig.queryOptions({ input: {} }), enabled: canManage, retry: false });
  const carrierConfigsQuery = useQuery({
    ...orpc.crm.salesOrders.carrierConfigs.queryOptions({ input: {} }),
    enabled: canManage,
    retry: false,
    refetchInterval: (query) => (query.state.data?.some((c) => c.lastTestStatus === 'testing') ? 3000 : false),
  });
  const shipmentsQuery = useQuery({
    ...orpc.crm.salesOrders.shipments.queryOptions({ input: { orderId } }),
    refetchInterval: (query) => (query.state.data?.some((s) => s.status === 'quoting' || s.status === 'queued') ? 5000 : false),
  });
  const shipments = shipmentsQuery.data ?? [];
  const deliveredShipment = shipments.find((s) => s.status === 'delivered');
  const orderDetailQuery = useQuery({
    ...orpc.crm.salesOrders.get.queryOptions({ input: { orderId } }),
    enabled: Boolean(deliveredShipment) && canEdit,
    retry: false,
  });

  const [showConfig, setShowConfig] = useState(false);
  const [configCarrier, setConfigCarrier] = useState<ShippingCarrier>('ghn');
  const [apiToken, setApiToken] = useState('');
  const [shopId, setShopId] = useState('');
  const [fromAddress, setFromAddress] = useState('');
  const [fromProvince, setFromProvince] = useState('');
  const [fromDistrict, setFromDistrict] = useState('');
  const [fromDistrictId, setFromDistrictId] = useState('');
  const [fromWardCode, setFromWardCode] = useState('');

  const [recipientName, setRecipientName] = useState('');
  const [recipientPhone, setRecipientPhone] = useState('');
  const [recipientAddress, setRecipientAddress] = useState('');
  const [toProvince, setToProvince] = useState('');
  const [toDistrict, setToDistrict] = useState('');
  const [toDistrictId, setToDistrictId] = useState('');
  const [toWardCode, setToWardCode] = useState('');
  const [weightGrams, setWeightGrams] = useState('500');
  const [codAmountVnd, setCodAmountVnd] = useState('0');
  const [weightDirty, setWeightDirty] = useState(false);
  const [codDirty, setCodDirty] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [confirmingOff, setConfirmingOff] = useState(false);
  const [confirmingDisableCarrier, setConfirmingDisableCarrier] = useState<ShippingCarrier | null>(null);
  const [confirmingCancelId, setConfirmingCancelId] = useState<string | null>(null);
  const [dyRecommendation, setDyRecommendation] = useState<OrderShipmentRecommendation | null>(null);
  const offTrigger = useRef<HTMLButtonElement>(null);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.ghnConfig.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.carrierConfigs.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.shipments.key({ input: { orderId } }) });
    void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.get.key({ input: { orderId } }) });
  };

  const connectCarrierMut = useMutation(
    orpc.crm.salesOrders.connectCarrier.mutationOptions({
      onSuccess: () => {
        setErrorText(null);
        setApiToken('');
        invalidate();
      },
      onError: (err) => setErrorText(errorMessage(err)),
    }),
  );

  const disableMut = useMutation(
    orpc.crm.salesOrders.disableGhn.mutationOptions({
      onSuccess: () => {
        setErrorText(null);
        setConfirmingOff(false);
        setShowConfig(false);
      },
      onError: (err) => setErrorText(errorMessage(err)),
      onSettled: invalidate,
    }),
  );

  const disableCarrierMut = useMutation(
    orpc.crm.salesOrders.disableCarrier.mutationOptions({
      onSuccess: () => {
        setErrorText(null);
        setConfirmingDisableCarrier(null);
      },
      onError: (err) => setErrorText(errorMessage(err)),
      onSettled: invalidate,
    }),
  );

  const testCarrierMut = useMutation(
    orpc.crm.salesOrders.testCarrier.mutationOptions({
      onSuccess: () => {
        setErrorText(null);
        invalidate();
      },
      onError: (err) => setErrorText(errorMessage(err)),
    }),
  );

  const closeConfirmOff = () => {
    setConfirmingOff(false);
    // Focus goes back to the button that opened the question once it is shown again.
    setTimeout(() => offTrigger.current?.focus(), 0);
  };

  const quoteMut = useMutation(
    orpc.crm.salesOrders.requestShipmentQuote.mutationOptions({
      onSuccess: () => {
        setErrorText(null);
        setDyRecommendation(null);
        invalidate();
      },
      onError: (err) => setErrorText(errorMessage(err)),
    }),
  );

  const compareMut = useMutation(
    orpc.crm.salesOrders.compareShipmentQuotes.mutationOptions({
      onSuccess: () => {
        setErrorText(null);
        setDyRecommendation(null);
        invalidate();
      },
      onError: (err) => setErrorText(errorMessage(err)),
    }),
  );

  const recommendMut = useMutation(
    orpc.crm.salesOrders.recommendShipment.mutationOptions({
      onSuccess: (res) => {
        setErrorText(null);
        setDyRecommendation(res);
      },
      onError: (err) => setErrorText(errorMessage(err)),
    }),
  );

  const createMut = useMutation(
    orpc.crm.salesOrders.createShipment.mutationOptions({
      onSuccess: () => {
        setErrorText(null);
        invalidate();
      },
      onError: (err) => setErrorText(errorMessage(err)),
    }),
  );

  const cancelMut = useMutation(
    orpc.crm.salesOrders.cancelShipment.mutationOptions({
      onSuccess: () => {
        setErrorText(null);
        setConfirmingCancelId(null);
        invalidate();
      },
      onError: (err) => setErrorText(errorMessage(err)),
    }),
  );

  // Marks all undelivered goods lines delivered on a person's click when the carrier reports delivered (#8176, #12305).
  // Calls crm.sales_order.deliver ONLY: never moves stock and never posts COD (ADR-0050 point 4).
  const markDeliveredMut = useMutation({
    mutationFn: async ({ lineNos, deliveredOn }: { lineNos: number[]; deliveredOn: string }) => {
      for (const lineNo of lineNos) {
        await orpc.crm.salesOrders.deliver.call({ orderId, lineNo, deliveredOn });
      }
    },
    onSuccess: () => {
      setErrorText(null);
      invalidate();
    },
    onError: (err) => setErrorText(errorMessage(err)),
  });

  const carrierConfigs: ShippingCarrierConfigView[] = carrierConfigsQuery.data ?? [];
  const configByCarrier = new Map<ShippingCarrier, ShippingCarrierConfigView>(carrierConfigs.map((c) => [c.carrier, c]));
  const ghnCfg = configByCarrier.get('ghn') ?? configQuery.data;
  const enabledCarriers: ShippingCarrier[] =
    carrierConfigs.length > 0
      ? carrierConfigs.filter((c) => c.enabled).map((c) => c.carrier)
      : ghnCfg?.enabled
        ? ['ghn']
        : [];
  const activeCfg = configByCarrier.get(configCarrier) ?? (configCarrier === 'ghn' ? ghnCfg : undefined);
  const ghnEnabled = enabledCarriers.includes('ghn');
  const needsProvinceDistrict = enabledCarriers.includes('ghtk') || enabledCarriers.includes('viettel_post');

  const latestQuoteByCarrier = new Map<ShippingCarrier, OrderShipmentView>();
  for (const s of shipments) {
    if (s.status !== 'quoted' && s.status !== 'quoting' && s.status !== 'failed') continue;
    if (!latestQuoteByCarrier.has(s.carrier)) latestQuoteByCarrier.set(s.carrier, s);
  }
  const latestQuotedGhn = shipments.find((s) => s.carrier === 'ghn' && s.status === 'quoted' && s.quotedAt !== null && s.piiRedactedAt === null);
  const latestQuotedAny = shipments.find((s) => s.status === 'quoted' && s.quotedAt !== null && s.piiRedactedAt === null);
  const hasLiveShipment = shipments.some((s) => !NON_LIVE_STATUSES.has(s.status));
  const hasFormInputs = Boolean(
    recipientName.trim() ||
      recipientPhone.trim() ||
      recipientAddress.trim() ||
      toProvince.trim() ||
      toDistrict.trim() ||
      toDistrictId.trim() ||
      toWardCode.trim(),
  );
  const localRec = computeLocalRecommendation(shipments);
  const effectiveRecommendedCarrier = dyRecommendation?.recommendedCarrier ?? localRec.recommendedCarrier;
  const effectiveCheapestCarrier = dyRecommendation?.cheapestCarrier ?? localRec.cheapestCarrier;
  const effectiveFastestCarrier = dyRecommendation?.fastestCarrier ?? localRec.fastestCarrier;
  const effectiveSavingsVnd = dyRecommendation?.savingsVnd ?? localRec.savingsVnd;

  const orderDetail = orderDetailQuery.data;
  // Any goods line whose active (non-reversed) delivered quantity is still below its ordered quantity can receive delivery (#11937).
  const activeDeliveredByLine = new Map<number, ReturnType<typeof money>>();
  for (const d of orderDetail?.deliveries ?? []) {
    if (d.reversed) continue;
    const prev = activeDeliveredByLine.get(d.lineNo);
    const qty = money(d.quantity);
    activeDeliveredByLine.set(d.lineNo, prev ? prev.plus(qty) : qty);
  }
  const undeliveredLineNos = (orderDetail?.lines ?? [])
    .filter((l) => {
      if (l.kind !== 'item' || l.quantity === null) return false;
      const delivered = activeDeliveredByLine.get(l.lineNo) ?? money('0');
      return delivered.lessThan(money(l.quantity));
    })
    .map((l) => l.lineNo);
  const prefilledDeliveryDay = deliveredShipment && orderDetail ? clampDeliveryDay(deliveredShipment.statusAt, orderDetail.orderDate) : null;

  const buildPayload = (carrier?: ShippingCarrier) => {
    const parsedDistrictId = Number.parseInt(toDistrictId, 10);
    return {
      orderId,
      ...(carrier ? { carrier } : {}),
      recipientName: recipientName.trim(),
      recipientPhone: recipientPhone.trim(),
      recipientAddress: recipientAddress.trim(),
      ...(toProvince.trim() ? { toProvince: toProvince.trim() } : {}),
      ...(toDistrict.trim() ? { toDistrict: toDistrict.trim() } : {}),
      ...(Number.isInteger(parsedDistrictId) && parsedDistrictId > 0 ? { toDistrictId: parsedDistrictId } : {}),
      ...(toWardCode.trim() ? { toWardCode: toWardCode.trim() } : {}),
      weightGrams: Number.parseInt(weightGrams, 10),
      codAmountVnd: codAmountVnd.trim() || '0',
    };
  };

  const selectConfigCarrier = (carrier: ShippingCarrier) => {
    setConfigCarrier(carrier);
    const next = configByCarrier.get(carrier) ?? (carrier === 'ghn' ? ghnCfg : undefined);
    setShopId(next?.shopId ?? '');
    setApiToken('');
    setFromAddress(next?.fromAddress ?? '');
    setFromProvince(next?.fromProvince ?? '');
    setFromDistrict(next?.fromDistrict ?? '');
    setFromDistrictId(next?.fromDistrictId ? String(next.fromDistrictId) : '');
    setFromWardCode(next?.fromWardCode ?? '');
  };

  const copyTrackingMessage = async (shipmentId: string, carrier: ShippingCarrier, trackingCode: string) => {
    const msg =
      carrier === 'ghn'
        ? t('trackingMessage', { order: orderNumber, code: trackingCode })
        : t('carrierTrackingMessage', { order: orderNumber, carrier: shippingCarrierLabel(carrier), code: trackingCode });
    try {
      await navigator.clipboard.writeText(msg);
      setCopiedId(shipmentId);
    } catch {
      setCopiedId(null);
    }
  };

  const comparisonCarriers = SHIPPING_CARRIER_IDS.filter((c) => enabledCarriers.includes(c) || latestQuoteByCarrier.has(c));

  return (
    <div className="mt-2 w-full space-y-3 rounded-md border border-border bg-muted/30 p-3 text-sm" data-testid="order-shipping-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <p className="font-medium text-foreground">{carrierConfigs.length > 0 ? t('multiTitle') : t('title')}</p>
          {enabledCarriers.map((carrier) => (
            <Badge key={carrier} variant="secondary" data-testid={`carrier-enabled-badge-${carrier}`}>
              {t(`carriers.${carrier}`)}
            </Badge>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          {ghnCfg?.enabled && canManage && !confirmingOff && (
            <Button ref={offTrigger} size="sm" variant="outline" className="min-h-11" onClick={() => setConfirmingOff(true)} data-testid="ghn-disable">
              {t('disable')}
            </Button>
          )}
          {isOwner && (
            <Button
              size="sm"
              variant="outline"
              className="min-h-11"
              onClick={() => {
                if (!showConfig) selectConfigCarrier(configCarrier);
                setShowConfig((v) => !v);
              }}
              data-testid="shipping-settings-toggle"
            >
              {carrierConfigs.length > 0 ? t('carrierSettings') : ghnCfg?.configured ? t('editConfig') : t('connectGhn')}
            </Button>
          )}
        </div>
      </div>

      {confirmingOff && ghnCfg?.enabled && canManage && (
        <div className="space-y-2 rounded-md border border-border bg-background p-3" role="group" aria-label={t('disable')} data-testid="ghn-disable-confirm">
          <p className="text-xs text-foreground">{t('disableConfirm')}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="destructive" className="min-h-11" loading={disableMut.isPending} onClick={() => disableMut.mutate({})} autoFocus>
              {t('disable')}
            </Button>
            <Button size="sm" variant="outline" className="min-h-11" disabled={disableMut.isPending} onClick={closeConfirmOff}>
              {t('disableKeep')}
            </Button>
          </div>
        </div>
      )}

      {ghnCfg?.configured && !ghnCfg.enabled && (
        <p className="text-xs text-muted-foreground" role="status" data-testid="ghn-off">
          {t('off')}
        </p>
      )}

      {enabledCarriers.length === 0 && !ghnCfg?.configured && (
        <p className="text-xs text-muted-foreground" role="status">
          {t('noCarriersEnabled')}
        </p>
      )}

      <p className="text-xs text-muted-foreground">{t('codNote')}</p>

      {errorText && (
        <p className="text-xs text-destructive" role="alert">
          {errorText}
        </p>
      )}

      {showConfig && isOwner && (
        <div className="space-y-3 rounded-md border border-border bg-background p-3" data-testid="shipping-carrier-settings">
          <div className="flex flex-wrap gap-2" role="tablist" aria-label={t('carrierSettings')}>
            {SHIPPING_CARRIER_IDS.map((carrier) => {
              const c = configByCarrier.get(carrier);
              const selected = configCarrier === carrier;
              return (
                <Button
                  key={carrier}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  size="sm"
                  variant={selected ? 'default' : 'outline'}
                  className="min-h-11"
                  onClick={() => selectConfigCarrier(carrier)}
                  data-testid={`carrier-tab-${carrier}`}
                >
                  <span>{t(`carriers.${carrier}`)}</span>
                  {c?.enabled && <Badge variant="success">{t('carrierEnabled')}</Badge>}
                </Button>
              );
            })}
          </div>

          <div className="grid gap-2 sm:grid-cols-2">
            <label className="space-y-1 text-xs">
              <span>{configCarrier === 'ghn' ? t('shopId') : t('warehouseId')}</span>
              <Input
                value={shopId}
                onChange={(e) => setShopId(e.target.value)}
                placeholder={activeCfg?.shopId ?? (configCarrier === 'ghn' ? '123456' : '')}
              />
            </label>
            <label className="space-y-1 text-xs">
              <span>{t('carrierToken', { carrier: t(`carriers.${configCarrier}`) })}</span>
              <Input
                type="password"
                value={apiToken}
                onChange={(e) => setApiToken(e.target.value)}
                placeholder={t('carrierToken', { carrier: t(`carriers.${configCarrier}`) })}
                autoComplete="off"
              />
            </label>
            <label className="space-y-1 text-xs sm:col-span-2">
              <span>{t('fromAddress')}</span>
              <Input value={fromAddress} onChange={(e) => setFromAddress(e.target.value)} />
            </label>
            <label className="space-y-1 text-xs">
              <span>{t('fromProvince')}</span>
              <Input value={fromProvince} onChange={(e) => setFromProvince(e.target.value)} />
            </label>
            <label className="space-y-1 text-xs">
              <span>{t('fromDistrict')}</span>
              <Input value={fromDistrict} onChange={(e) => setFromDistrict(e.target.value)} />
            </label>
            {configCarrier === 'ghn' && (
              <>
                <label className="space-y-1 text-xs">
                  <span>{t('fromDistrictId')}</span>
                  <Input value={fromDistrictId} onChange={(e) => setFromDistrictId(e.target.value)} inputMode="numeric" />
                </label>
                <label className="space-y-1 text-xs">
                  <span>{t('fromWardCode')}</span>
                  <Input value={fromWardCode} onChange={(e) => setFromWardCode(e.target.value)} />
                </label>
              </>
            )}
          </div>

          {activeCfg?.lastTestStatus && (
            <p className="text-xs text-muted-foreground" role="status" data-testid={`carrier-test-status-${configCarrier}`}>
              {activeCfg.lastTestStatus === 'testing'
                ? t('testTesting')
                : activeCfg.lastTestStatus === 'ok'
                  ? t('testOk')
                  : t('testFailed', { code: activeCfg.lastTestErrorCode ?? 'ERROR' })}
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              className="min-h-11"
              loading={connectCarrierMut.isPending}
              onClick={() => {
                const parsedFromDistrictId = Number.parseInt(fromDistrictId, 10);
                connectCarrierMut.mutate({
                  carrier: configCarrier,
                  shopId: shopId.trim() || activeCfg?.shopId || '',
                  ...(apiToken.trim() ? { apiToken: apiToken.trim() } : {}),
                  ...(fromAddress.trim() ? { fromAddress: fromAddress.trim() } : {}),
                  ...(fromProvince.trim() ? { fromProvince: fromProvince.trim() } : {}),
                  ...(fromDistrict.trim() ? { fromDistrict: fromDistrict.trim() } : {}),
                  ...(Number.isInteger(parsedFromDistrictId) && parsedFromDistrictId > 0 ? { fromDistrictId: parsedFromDistrictId } : {}),
                  ...(fromWardCode.trim() ? { fromWardCode: fromWardCode.trim() } : {}),
                  enabled: true,
                });
              }}
              data-testid={`carrier-save-${configCarrier}`}
            >
              {t('saveCarrier', { carrier: t(`carriers.${configCarrier}`) })}
            </Button>
            {activeCfg?.configured && (
              <Button
                size="sm"
                variant="outline"
                className="min-h-11"
                loading={testCarrierMut.isPending || activeCfg.lastTestStatus === 'testing'}
                onClick={() => testCarrierMut.mutate({ carrier: configCarrier })}
                data-testid={`carrier-test-${configCarrier}`}
              >
                {t('testConnection')}
              </Button>
            )}
            {activeCfg?.enabled && configCarrier !== 'ghn' && confirmingDisableCarrier !== configCarrier && (
              <Button
                size="sm"
                variant="outline"
                className="min-h-11"
                onClick={() => setConfirmingDisableCarrier(configCarrier)}
                data-testid={`carrier-disable-${configCarrier}`}
              >
                {t('disableCarrier', { carrier: t(`carriers.${configCarrier}`) })}
              </Button>
            )}
          </div>

          {confirmingDisableCarrier === configCarrier && activeCfg?.enabled && (
            <div className="space-y-2 rounded-md border border-border bg-muted/30 p-2.5" role="group">
              <p className="text-xs text-foreground">{t('disableCarrierConfirm', { carrier: t(`carriers.${configCarrier}`) })}</p>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="destructive"
                  className="min-h-11"
                  loading={disableCarrierMut.isPending}
                  onClick={() => disableCarrierMut.mutate({ carrier: configCarrier })}
                >
                  {t('disableCarrier', { carrier: t(`carriers.${configCarrier}`) })}
                </Button>
                <Button size="sm" variant="outline" className="min-h-11" onClick={() => setConfirmingDisableCarrier(null)}>
                  {t('disableKeep')}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {enabledCarriers.length > 0 && canEdit && canManage && (
        <div className="space-y-3 rounded-md border border-border bg-background p-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="space-y-1 text-xs">
              <span>{t('recipientName')}</span>
              <Input value={recipientName} onChange={(e) => setRecipientName(e.target.value)} />
            </label>
            <label className="space-y-1 text-xs">
              <span>{t('recipientPhone')}</span>
              <Input value={recipientPhone} onChange={(e) => setRecipientPhone(e.target.value)} />
            </label>
            <label className="space-y-1 text-xs sm:col-span-2">
              <span>{t('recipientAddress')}</span>
              <Input value={recipientAddress} onChange={(e) => setRecipientAddress(e.target.value)} />
            </label>
            {needsProvinceDistrict && (
              <>
                <label className="space-y-1 text-xs">
                  <span>{t('toProvince')}</span>
                  <Input value={toProvince} onChange={(e) => setToProvince(e.target.value)} />
                </label>
                <label className="space-y-1 text-xs">
                  <span>{t('toDistrict')}</span>
                  <Input value={toDistrict} onChange={(e) => setToDistrict(e.target.value)} />
                </label>
              </>
            )}
            {ghnEnabled && (
              <>
                <label className="space-y-1 text-xs">
                  <span>{t('toDistrictId')}</span>
                  <Input value={toDistrictId} onChange={(e) => setToDistrictId(e.target.value)} inputMode="numeric" />
                </label>
                <label className="space-y-1 text-xs">
                  <span>{t('toWardCode')}</span>
                  <Input value={toWardCode} onChange={(e) => setToWardCode(e.target.value)} />
                </label>
              </>
            )}
            <label className="space-y-1 text-xs">
              <span>{t('weightGrams')}</span>
              <Input
                value={weightGrams}
                onChange={(e) => {
                  setWeightGrams(e.target.value);
                  setWeightDirty(true);
                }}
                inputMode="numeric"
              />
            </label>
            <label className="space-y-1 text-xs">
              <span>{t('codAmountVnd')}</span>
              <Input
                value={codAmountVnd}
                onChange={(e) => {
                  setCodAmountVnd(e.target.value);
                  setCodDirty(true);
                }}
                inputMode="decimal"
              />
            </label>
          </div>

          {enabledCarriers.length === 1 && ghnEnabled ? (
            latestQuotedGhn ? (
              <p className="text-xs text-foreground" data-testid="ghn-quoted-summary">
                {t('quotedSummary', {
                  fee: formatMoney(latestQuotedGhn.quotedFeeVnd, locale, 'VND'),
                  at: latestQuotedGhn.quotedAt ? fmt.dateTime(latestQuotedGhn.quotedAt) : '',
                })}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">{t('quoteRequired')}</p>
            )
          ) : (
            <p className="text-xs text-muted-foreground">{t('compareHint')}</p>
          )}

          <div className="flex flex-wrap gap-2">
            {enabledCarriers.length > 1 ? (
              <Button
                size="sm"
                variant="outline"
                className="min-h-11"
                loading={compareMut.isPending}
                disabled={hasLiveShipment}
                onClick={() => compareMut.mutate(buildPayload())}
                data-testid="shipping-compare-quotes"
              >
                {t('compareQuotes')}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                className="min-h-11"
                loading={quoteMut.isPending}
                disabled={hasLiveShipment}
                onClick={() => quoteMut.mutate(buildPayload(enabledCarriers[0]))}
              >
                {t('quoteFee')}
              </Button>
            )}
            {enabledCarriers.length === 1 && (
              <Button
                size="sm"
                className="min-h-11"
                loading={createMut.isPending}
                disabled={!latestQuotedAny || hasLiveShipment}
                onClick={() => {
                  if (!latestQuotedAny) return;
                  createMut.mutate(
                    hasFormInputs
                      ? { ...buildPayload(latestQuotedAny.carrier), shipmentId: latestQuotedAny.id }
                      : {
                          orderId,
                          shipmentId: latestQuotedAny.id,
                          ...(weightDirty ? { weightGrams: Number.parseInt(weightGrams, 10) } : {}),
                          ...(codDirty ? { codAmountVnd: codAmountVnd.trim() || '0' } : {}),
                        },
                  );
                }}
              >
                {latestQuotedAny && latestQuotedAny.carrier !== 'ghn'
                  ? t('createWithCarrier', { carrier: t(`carriers.${latestQuotedAny.carrier}`) })
                  : t('createShipment')}
              </Button>
            )}
          </div>

          {comparisonCarriers.length > 0 && latestQuoteByCarrier.size > 0 && (
            <div className="grid gap-2 sm:grid-cols-3" data-testid="shipping-compare-grid">
              {comparisonCarriers.map((carrier) => {
                const quote = latestQuoteByCarrier.get(carrier);
                if (!quote) return null;
                const isRecommended = effectiveRecommendedCarrier === carrier && quote.status === 'quoted';
                const isCheapest = effectiveCheapestCarrier === carrier && quote.status === 'quoted';
                const isFastest = effectiveFastestCarrier === carrier && quote.status === 'quoted';
                return (
                  <Card key={carrier} className="space-y-2 p-3 text-xs" data-testid={`carrier-quote-card-${carrier}`}>
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <span className="font-medium text-foreground">{t(`carriers.${carrier}`)}</span>
                      <div className="flex flex-wrap gap-1">
                        {isRecommended && (
                          <Badge variant="brand" data-testid={`badge-recommended-${carrier}`}>
                            {t('badgeRecommended')}
                          </Badge>
                        )}
                        {isCheapest && (
                          <Badge variant="success" data-testid={`badge-cheapest-${carrier}`}>
                            {t('badgeCheapest')}
                          </Badge>
                        )}
                        {isFastest && (
                          <Badge variant="secondary" data-testid={`badge-fastest-${carrier}`}>
                            {t('badgeFastest')}
                          </Badge>
                        )}
                      </div>
                    </div>
                    {quote.status === 'quoted' ? (
                      <>
                        <p className="text-sm font-semibold text-foreground">{formatMoney(quote.quotedFeeVnd, locale, 'VND')}</p>
                        {quote.expectedDeliveryAt && (
                          <p className="text-muted-foreground">{t('etaLine', { eta: fmt.dateTime(quote.expectedDeliveryAt) })}</p>
                        )}
                        <Button
                          size="sm"
                          className="min-h-11 w-full"
                          loading={createMut.isPending}
                          disabled={hasLiveShipment || quote.piiRedactedAt !== null}
                          onClick={() =>
                            createMut.mutate(
                              hasFormInputs
                                ? { ...buildPayload(carrier), shipmentId: quote.id }
                                : {
                                    orderId,
                                    shipmentId: quote.id,
                                    ...(weightDirty ? { weightGrams: Number.parseInt(weightGrams, 10) } : {}),
                                    ...(codDirty ? { codAmountVnd: codAmountVnd.trim() || '0' } : {}),
                                  },
                            )
                          }
                          data-testid={`create-shipment-${carrier}`}
                        >
                          {t('createWithCarrier', { carrier: t(`carriers.${carrier}`) })}
                        </Button>
                      </>
                    ) : quote.status === 'quoting' ? (
                      <p className="text-muted-foreground" role="status">
                        {t('status.quoting')}
                      </p>
                    ) : (
                      <p className="text-destructive" role="alert" data-testid={`carrier-quote-error-${carrier}`}>
                        {t('quoteFailedLine', { code: quote.errorCode ?? 'ERROR' })}
                      </p>
                    )}
                  </Card>
                );
              })}
            </div>
          )}

          {localRec.comparedCount > 0 && effectiveRecommendedCarrier && (
            <div className="space-y-1.5 rounded-md border border-border bg-muted/40 p-2.5 text-xs" data-testid="shipping-dy-recommendation">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-medium text-foreground">
                  {t('dyRecommendationTitle')}: {t(`carriers.${effectiveRecommendedCarrier}`)}
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  loading={recommendMut.isPending}
                  onClick={() => recommendMut.mutate({ orderId })}
                  data-testid="shipping-dy-recommend-refresh"
                >
                  {t('dyRecommendationRefresh')}
                </Button>
              </div>
              {money(effectiveSavingsVnd).greaterThan(0) && (
                <p className="text-foreground">{t('savingsLine', { amount: formatMoney(effectiveSavingsVnd, locale, 'VND') })}</p>
              )}
              {dyRecommendation?.rationale && <p className="text-foreground">{dyRecommendation.rationale}</p>}
              <p className="text-muted-foreground">{t('dyRecommendationAiNote')}</p>
            </div>
          )}
        </div>
      )}

      {shipments.length > 0 && (
        <ul className="space-y-2">
          {shipments.map((s) => {
            const carrierName = shippingCarrierLabel(s.carrier);
            const canCancel = canEdit && canManage && CANCELLABLE_STATUSES.has(s.status);
            return (
              <li key={s.id} className="space-y-2 rounded-md border border-border bg-background px-3 py-2 text-xs" data-testid={`shipment-item-${s.id}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <p className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                      <span>{carrierName}</span>
                      <Badge variant={shipmentStatusVariant(s.status)}>{t(`status.${s.status}`)}</Badge>
                      {s.statusAt && <span className="font-normal text-muted-foreground">{fmt.dateTime(s.statusAt)}</span>}
                    </p>
                    <p className="text-muted-foreground">
                      {s.carrier === 'ghn'
                        ? t('feeLine', { fee: formatMoney(s.actualFeeVnd ?? s.quotedFeeVnd, locale, 'VND') })
                        : t('carrierFeeLine', { carrier: carrierName, fee: formatMoney(s.actualFeeVnd ?? s.quotedFeeVnd, locale, 'VND') })}
                      {s.codCollectedVnd !== null ? ` · ${t('codCollectedLine', { cod: formatMoney(s.codCollectedVnd, locale, 'VND') })}` : ''}
                      {s.trackingCode ? ` · ${s.trackingCode}` : ''}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {s.trackingCode && (
                      <Button size="sm" variant="outline" className="min-h-11" onClick={() => void copyTrackingMessage(s.id, s.carrier, s.trackingCode!)}>
                        {copiedId === s.id ? t('copied') : t('copyTrackingMessage')}
                      </Button>
                    )}
                    {canCancel && confirmingCancelId !== s.id && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="min-h-11"
                        onClick={() => setConfirmingCancelId(s.id)}
                        data-testid={`shipment-cancel-${s.id}`}
                      >
                        {t('cancelShipment')}
                      </Button>
                    )}
                  </div>
                </div>
                {confirmingCancelId === s.id && canCancel && (
                  <div className="space-y-2 rounded-md border border-border bg-muted/30 p-2.5" role="group" data-testid={`shipment-cancel-confirm-${s.id}`}>
                    <p className="text-foreground">{t('cancelShipmentConfirm', { carrier: carrierName })}</p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant="destructive"
                        className="min-h-11"
                        loading={cancelMut.isPending}
                        onClick={() => cancelMut.mutate({ orderId, shipmentId: s.id })}
                      >
                        {t('cancelShipment')}
                      </Button>
                      <Button size="sm" variant="outline" className="min-h-11" onClick={() => setConfirmingCancelId(null)}>
                        {t('cancelKeep')}
                      </Button>
                    </div>
                  </div>
                )}
                {s.statusHistory.length > 0 && (
                  <ol className="space-y-1 border-t border-border pt-2 text-muted-foreground" aria-label={t('historyLabel')} data-testid={`shipment-history-${s.id}`}>
                    {s.statusHistory.map((entry, idx) => (
                      <li key={`${entry.status}-${entry.at}-${idx}`} className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-foreground">{t(`status.${entry.status}`)}</span>
                        <span>{fmt.dateTime(entry.at)}</span>
                      </li>
                    ))}
                  </ol>
                )}
                {s.status === 'delivered' && canEdit && undeliveredLineNos.length > 0 && prefilledDeliveryDay && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2" data-testid="shipment-mark-delivered-box">
                    <p className="text-muted-foreground">
                      {s.carrier === 'ghn'
                        ? t('deliveredHint', { date: prefilledDeliveryDay })
                        : t('carrierDeliveredHint', { carrier: carrierName, date: prefilledDeliveryDay })}
                    </p>
                    <Button
                      size="sm"
                      className="min-h-11"
                      loading={markDeliveredMut.isPending}
                      onClick={() => markDeliveredMut.mutate({ lineNos: undeliveredLineNos, deliveredOn: prefilledDeliveryDay })}
                      data-testid="shipment-mark-delivered"
                    >
                      {t('markDelivered')}
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

// Live shipping fee quote widget for the Inbox shipment approval card (#8176 GAP 2, #12305 Wave E3):
// Runs via the worker queue (orpc.crm.salesOrders.requestShipmentQuote) so sealed carrier tokens stay worker-only.
export function LiveShipmentFeeQuote({ engage }: { engage: EngageProposalView }) {
  const t = useTranslations('quotes.orders.shipping');
  const { locale } = useLocaleSetting();
  const { role } = useOrgPermissions();
  const canManage = role === 'owner' || role === 'admin';
  const queryClient = useQueryClient();

  const fieldOf = (key: string) => engage.fields.find((f) => f.key === key)?.value ?? '';
  const orderId = fieldOf('orderId');
  const shipmentId = fieldOf('shipmentId');
  const carrierRaw = fieldOf('carrier');
  const carrier: ShippingCarrier = isShippingCarrier(carrierRaw) ? carrierRaw : 'ghn';
  const recipientName = fieldOf('recipientName');
  const recipientPhone = fieldOf('recipientPhone');
  const recipientAddress = fieldOf('recipientAddress');
  const toProvince = fieldOf('toProvince');
  const toDistrict = fieldOf('toDistrict');
  const toProvinceId = Number.parseInt(fieldOf('toProvinceId'), 10);
  const toDistrictId = Number.parseInt(fieldOf('toDistrictId'), 10);
  const toWardCode = fieldOf('toWardCode');
  const weightGrams = Number.parseInt(fieldOf('weightGrams'), 10);
  const codAmountVnd = fieldOf('codAmountVnd') || '0';
  const serviceTypeRaw = fieldOf('serviceTypeId');
  const serviceTypeId = serviceTypeRaw ? Number.parseInt(serviceTypeRaw, 10) : undefined;

  const hasCarrierDestination =
    carrier === 'ghn'
      ? Number.isInteger(toDistrictId) && toDistrictId > 0 && Boolean(toWardCode)
      : carrier === 'ghtk'
        ? Boolean(toProvince) && Boolean(toDistrict)
        : Boolean(toProvince) || (Number.isInteger(toProvinceId) && toProvinceId > 0);

  const canQuote =
    canManage &&
    Boolean(orderId) &&
    Boolean(recipientName) &&
    Boolean(recipientPhone) &&
    Boolean(recipientAddress) &&
    hasCarrierDestination &&
    Number.isInteger(weightGrams) &&
    weightGrams > 0;

  const shipmentsQuery = useQuery({
    ...orpc.crm.salesOrders.shipments.queryOptions({ input: { orderId } }),
    enabled: Boolean(orderId) && canManage,
    refetchInterval: (query) => (query.state.data?.some((s) => s.status === 'quoting') ? 3000 : false),
    retry: false,
  });

  const [quoteError, setQuoteError] = useState<string | null>(null);
  const quoteMut = useMutation(
    orpc.crm.salesOrders.requestShipmentQuote.mutationOptions({
      onSuccess: () => {
        setQuoteError(null);
        void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.shipments.key({ input: { orderId } }) });
      },
      onError: (err) => setQuoteError(errorMessage(err)),
    }),
  );

  const requestedOnce = useRef(false);
  const shipments = shipmentsQuery.data ?? [];
  const quoting = shipments.find((s) => s.status === 'quoting' && s.carrier === carrier);
  const latestQuoted =
    (shipmentId ? shipments.find((s) => s.id === shipmentId && s.status === 'quoted' && s.piiRedactedAt === null) : undefined) ??
    shipments.find((s) => s.carrier === carrier && s.status === 'quoted' && s.piiRedactedAt === null);
  const isFresh =
    Boolean(quoting) ||
    (latestQuoted !== undefined && Date.now() - Date.parse(latestQuoted.quotedAt ?? latestQuoted.createdAt) < LIVE_QUOTE_FRESH_MS);

  const triggerQuote = () => {
    if (!canQuote || quoteMut.isPending) return;
    quoteMut.mutate({
      orderId,
      carrier,
      recipientName,
      recipientPhone,
      recipientAddress,
      ...(toProvince ? { toProvince } : {}),
      ...(toDistrict ? { toDistrict } : {}),
      ...(Number.isInteger(toProvinceId) && toProvinceId > 0 ? { toProvinceId } : {}),
      ...(Number.isInteger(toDistrictId) && toDistrictId > 0 ? { toDistrictId } : {}),
      ...(toWardCode ? { toWardCode } : {}),
      weightGrams,
      codAmountVnd,
      ...(serviceTypeId && Number.isInteger(serviceTypeId) && serviceTypeId > 0 ? { serviceTypeId } : {}),
    });
  };

  useEffect(() => {
    if (requestedOnce.current || !canQuote || !shipmentsQuery.isSuccess || isFresh) return;
    requestedOnce.current = true;
    triggerQuote();
  }, [canQuote, isFresh, shipmentsQuery.isSuccess]);

  if (!canManage || !orderId) return null;

  const carrierLabel = shippingCarrierLabel(latestQuoted?.carrier ?? carrier);

  return (
    <Card className="mt-3 block space-y-2 p-3 text-sm" data-testid="live-shipment-fee-quote">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-foreground">
          {carrier === 'ghn' ? t('liveFeeTitle') : t('liveFeeCarrierTitle', { carrier: carrierLabel })}
        </p>
        {canQuote && (
          <Button size="sm" variant="outline" className="min-h-11" loading={quoteMut.isPending || Boolean(quoting)} onClick={triggerQuote}>
            {t('liveFeeRefresh')}
          </Button>
        )}
      </div>
      {quoting ? (
        <p className="text-xs text-muted-foreground" role="status">
          {t('liveFeeLoading')}
        </p>
      ) : latestQuoted ? (
        <p className="text-sm text-foreground" data-testid="live-shipment-fee-value">
          {latestQuoted.carrier === 'ghn'
            ? t('liveFeeValue', { fee: formatMoney(latestQuoted.quotedFeeVnd, locale, 'VND') })
            : t('liveFeeCarrierValue', { carrier: carrierLabel, fee: formatMoney(latestQuoted.quotedFeeVnd, locale, 'VND') })}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">{t('liveFeeUnavailable')}</p>
      )}
      {quoteError && (
        <p className="text-xs text-destructive" role="alert">
          {quoteError}
        </p>
      )}
    </Card>
  );
}
