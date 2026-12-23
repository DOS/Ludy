// SPDX-License-Identifier: AGPL-3.0-only
// GHN shipping panel on a confirmed sales order (#6823, #8176, owner decisions 2026-12-06 and 2026-12-12):
// - Works with AI off: owner connects shop's own GHN API token (sealed server-side), requests a live GHN fee quote,
//   creates a GHN shipment from the order screen, tracks status + timestamped history, and clicks pre-filled
//   "Danh dau da giao" when GHN reports delivered (recording delivery ONLY, zero stock moves / zero COD postings).
// - LiveShipmentFeeQuote fetches a live GHN fee quote when a pending crm.order_shipment_create approval card opens (GAP 2).
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { money } from '@ludy/l10n-vn';
import { vietnamDayOf, vietnamToday, type EngageProposalView, type SalesOrderShipmentStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { formatMoney } from '../lib/format.ts';
import { errorMessage, orpc } from '../lib/api.ts';
import { useOrgPermissions } from '../lib/permissions.ts';

const NON_LIVE_STATUSES = new Set(['quoting', 'quoted', 'delivered', 'returned', 'cancelled', 'failed', 'lost']);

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
  const [apiToken, setApiToken] = useState('');
  const [shopId, setShopId] = useState('');
  const [recipientName, setRecipientName] = useState('');
  const [recipientPhone, setRecipientPhone] = useState('');
  const [recipientAddress, setRecipientAddress] = useState('');
  const [toDistrictId, setToDistrictId] = useState('');
  const [toWardCode, setToWardCode] = useState('');
  const [weightGrams, setWeightGrams] = useState('500');
  const [codAmountVnd, setCodAmountVnd] = useState('0');
  const [weightDirty, setWeightDirty] = useState(false);
  const [codDirty, setCodDirty] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [confirmingOff, setConfirmingOff] = useState(false);
  const offTrigger = useRef<HTMLButtonElement>(null);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.ghnConfig.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.shipments.key({ input: { orderId } }) });
    void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.get.key({ input: { orderId } }) });
  };

  const connectMut = useMutation(
    orpc.crm.salesOrders.connectGhn.mutationOptions({
      onSuccess: () => {
        setErrorText(null);
        setApiToken('');
        setShowConfig(false);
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

  const closeConfirmOff = () => {
    setConfirmingOff(false);
    // Focus goes back to the button that opened the question once it is shown again.
    setTimeout(() => offTrigger.current?.focus(), 0);
  };

  const quoteMut = useMutation(
    orpc.crm.salesOrders.requestShipmentQuote.mutationOptions({
      onSuccess: () => {
        setErrorText(null);
        invalidate();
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

  // Marks all undelivered goods lines delivered on a person's click when GHN reports delivered (#8176).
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

  const cfg = configQuery.data;
  const latestQuoted = shipments.find((s) => s.status === 'quoted' && s.quotedAt !== null && s.piiRedactedAt === null);
  const hasLiveShipment = shipments.some((s) => !NON_LIVE_STATUSES.has(s.status));
  const hasFormInputs = Boolean(recipientName.trim() || recipientPhone.trim() || recipientAddress.trim() || toDistrictId.trim() || toWardCode.trim());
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

  const buildPayload = () => ({
    orderId,
    recipientName: recipientName.trim(),
    recipientPhone: recipientPhone.trim(),
    recipientAddress: recipientAddress.trim(),
    toDistrictId: Number.parseInt(toDistrictId, 10),
    toWardCode: toWardCode.trim(),
    weightGrams: Number.parseInt(weightGrams, 10),
    codAmountVnd: codAmountVnd.trim() || '0',
  });

  const copyTrackingMessage = async (shipmentId: string, trackingCode: string) => {
    const msg = t('trackingMessage', { order: orderNumber, code: trackingCode });
    try {
      await navigator.clipboard.writeText(msg);
      setCopiedId(shipmentId);
    } catch {
      setCopiedId(null);
    }
  };

  return (
    <div className="mt-2 w-full space-y-3 rounded-md border border-border bg-muted/30 p-3 text-sm" data-testid="order-shipping-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-foreground">{t('title')}</p>
        <div className="flex flex-wrap gap-2">
          {cfg?.enabled && canManage && !confirmingOff && (
            <Button ref={offTrigger} size="sm" variant="outline" className="min-h-11" onClick={() => setConfirmingOff(true)} data-testid="ghn-disable">
              {t('disable')}
            </Button>
          )}
          {isOwner && (
            <Button size="sm" variant="outline" className="min-h-11" onClick={() => setShowConfig((v) => !v)}>
              {cfg?.configured ? t('editConfig') : t('connectGhn')}
            </Button>
          )}
        </div>
      </div>

      {confirmingOff && cfg?.enabled && canManage && (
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

      {cfg?.configured && !cfg.enabled && (
        <p className="text-xs text-muted-foreground" role="status" data-testid="ghn-off">
          {t('off')}
        </p>
      )}

      <p className="text-xs text-muted-foreground">{t('codNote')}</p>

      {errorText && (
        <p className="text-xs text-destructive" role="alert">
          {errorText}
        </p>
      )}

      {showConfig && isOwner && (
        <div className="space-y-2 rounded-md border border-border bg-background p-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="space-y-1 text-xs">
              <span>{t('shopId')}</span>
              <Input value={shopId} onChange={(e) => setShopId(e.target.value)} placeholder={cfg?.shopId ?? '123456'} />
            </label>
            <label className="space-y-1 text-xs">
              <span>{t('apiToken')}</span>
              <Input type="password" value={apiToken} onChange={(e) => setApiToken(e.target.value)} placeholder="Token GHN" autoComplete="off" />
            </label>
          </div>
          <Button
            size="sm"
            className="min-h-11"
            loading={connectMut.isPending}
            onClick={() =>
              connectMut.mutate({
                shopId: shopId.trim() || cfg?.shopId || '',
                ...(apiToken.trim() ? { apiToken: apiToken.trim() } : {}),
                enabled: true,
              })
            }
          >
            {t('saveConfig')}
          </Button>
        </div>
      )}

      {cfg?.enabled && canEdit && canManage && (
        <div className="space-y-2 rounded-md border border-border bg-background p-3">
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
            <label className="space-y-1 text-xs">
              <span>{t('toDistrictId')}</span>
              <Input value={toDistrictId} onChange={(e) => setToDistrictId(e.target.value)} inputMode="numeric" />
            </label>
            <label className="space-y-1 text-xs">
              <span>{t('toWardCode')}</span>
              <Input value={toWardCode} onChange={(e) => setToWardCode(e.target.value)} />
            </label>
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
          {latestQuoted ? (
            <p className="text-xs text-foreground" data-testid="ghn-quoted-summary">
              {t('quotedSummary', {
                fee: formatMoney(latestQuoted.quotedFeeVnd, locale, 'VND'),
                at: latestQuoted.quotedAt ? fmt.dateTime(latestQuoted.quotedAt) : '',
              })}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">{t('quoteRequired')}</p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" className="min-h-11" loading={quoteMut.isPending} disabled={hasLiveShipment} onClick={() => quoteMut.mutate(buildPayload())}>
              {t('quoteFee')}
            </Button>
            <Button
              size="sm"
              className="min-h-11"
              loading={createMut.isPending}
              disabled={!latestQuoted || hasLiveShipment}
              onClick={() => {
                if (!latestQuoted) return;
                createMut.mutate(
                  hasFormInputs
                    ? { ...buildPayload(), shipmentId: latestQuoted.id }
                    : {
                        orderId,
                        shipmentId: latestQuoted.id,
                        ...(weightDirty ? { weightGrams: Number.parseInt(weightGrams, 10) } : {}),
                        ...(codDirty ? { codAmountVnd: codAmountVnd.trim() || '0' } : {}),
                      },
                );
              }}
            >
              {t('createShipment')}
            </Button>
          </div>
        </div>
      )}

      {shipments.length > 0 && (
        <ul className="space-y-2">
          {shipments.map((s) => (
            <li key={s.id} className="space-y-2 rounded-md border border-border bg-background px-3 py-2 text-xs" data-testid={`shipment-item-${s.id}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <p className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                    <span>GHN</span>
                    <Badge variant={shipmentStatusVariant(s.status)}>{t(`status.${s.status}`)}</Badge>
                    {s.statusAt && <span className="font-normal text-muted-foreground">{fmt.dateTime(s.statusAt)}</span>}
                  </p>
                  <p className="text-muted-foreground">
                    {t('feeLine', { fee: formatMoney(s.actualFeeVnd ?? s.quotedFeeVnd, locale, 'VND') })}
                    {s.codCollectedVnd !== null ? ` · ${t('codCollectedLine', { cod: formatMoney(s.codCollectedVnd, locale, 'VND') })}` : ''}
                    {s.trackingCode ? ` · ${s.trackingCode}` : ''}
                  </p>
                </div>
                {s.trackingCode && (
                  <Button size="sm" variant="outline" className="min-h-11" onClick={() => void copyTrackingMessage(s.id, s.trackingCode!)}>
                    {copiedId === s.id ? t('copied') : t('copyTrackingMessage')}
                  </Button>
                )}
              </div>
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
                  <p className="text-muted-foreground">{t('deliveredHint', { date: prefilledDeliveryDay })}</p>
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
          ))}
        </ul>
      )}
    </div>
  );
}

// Live GHN fee quote widget for the Inbox shipment approval card (#8176 GAP 2):
// Runs via the worker queue (orpc.crm.salesOrders.requestShipmentQuote) so sealed GHN tokens stay worker-only.
export function LiveShipmentFeeQuote({ engage }: { engage: EngageProposalView }) {
  const t = useTranslations('quotes.orders.shipping');
  const { locale } = useLocaleSetting();
  const { role } = useOrgPermissions();
  const canManage = role === 'owner' || role === 'admin';
  const queryClient = useQueryClient();

  const fieldOf = (key: string) => engage.fields.find((f) => f.key === key)?.value ?? '';
  const orderId = fieldOf('orderId');
  const shipmentId = fieldOf('shipmentId');
  const recipientName = fieldOf('recipientName');
  const recipientPhone = fieldOf('recipientPhone');
  const recipientAddress = fieldOf('recipientAddress');
  const toDistrictId = Number.parseInt(fieldOf('toDistrictId'), 10);
  const toWardCode = fieldOf('toWardCode');
  const weightGrams = Number.parseInt(fieldOf('weightGrams'), 10);
  const codAmountVnd = fieldOf('codAmountVnd') || '0';
  const serviceTypeRaw = fieldOf('serviceTypeId');
  const serviceTypeId = serviceTypeRaw ? Number.parseInt(serviceTypeRaw, 10) : undefined;

  const canQuote =
    canManage &&
    Boolean(orderId) &&
    Boolean(recipientName) &&
    Boolean(recipientPhone) &&
    Boolean(recipientAddress) &&
    Number.isInteger(toDistrictId) &&
    toDistrictId > 0 &&
    Boolean(toWardCode) &&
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
  const quoting = shipments.find((s) => s.status === 'quoting');
  const latestQuoted =
    (shipmentId ? shipments.find((s) => s.id === shipmentId && s.status === 'quoted' && s.piiRedactedAt === null) : undefined) ??
    shipments.find((s) => s.status === 'quoted' && s.piiRedactedAt === null);
  const isFresh =
    Boolean(quoting) ||
    (latestQuoted !== undefined && Date.now() - Date.parse(latestQuoted.quotedAt ?? latestQuoted.createdAt) < LIVE_QUOTE_FRESH_MS);

  const triggerQuote = () => {
    if (!canQuote || quoteMut.isPending) return;
    quoteMut.mutate({
      orderId,
      recipientName,
      recipientPhone,
      recipientAddress,
      toDistrictId,
      toWardCode,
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

  return (
    <Card className="mt-3 block space-y-2 p-3 text-sm" data-testid="live-shipment-fee-quote">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-foreground">{t('liveFeeTitle')}</p>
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
          {t('liveFeeValue', { fee: formatMoney(latestQuoted.quotedFeeVnd, locale, 'VND') })}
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
