// SPDX-License-Identifier: AGPL-3.0-only
// GHN shipping panel on a confirmed sales order (#6823, owner decision 2026-12-06):
// - Works with AI off: owner connects shop's own GHN API token (sealed server-side), requests a live GHN fee quote,
//   and creates a GHN shipment from the order screen.
// - Shows quoted/actual fee in VND (decimal strings), shipment status, tracking code, and a ready Vietnamese
//   "đã gửi hàng, mã vận đơn ..." copyable message for the customer.
// - Explicitly notes that COD accounting posting is not done here (accountant, #61).
import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { formatDateTime, formatMoney } from '../lib/format.ts';
import { errorMessage, orpc } from '../lib/api.ts';
import { useOrgPermissions } from '../lib/permissions.ts';

const NON_LIVE_STATUSES = new Set(['quoting', 'quoted', 'delivered', 'returned', 'cancelled', 'failed', 'lost']);

export function OrderShippingPanel({ orderId, orderNumber, canEdit }: { orderId: string; orderNumber: string; canEdit: boolean }) {
  const t = useTranslations('quotes.orders.shipping');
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

  const cfg = configQuery.data;
  const shipments = shipmentsQuery.data ?? [];
  const latestQuoted = shipments.find((s) => s.status === 'quoted' && s.quotedAt !== null && s.piiRedactedAt === null);
  const hasLiveShipment = shipments.some((s) => !NON_LIVE_STATUSES.has(s.status));
  const hasFormInputs = Boolean(recipientName.trim() || recipientPhone.trim() || recipientAddress.trim() || toDistrictId.trim() || toWardCode.trim());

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
                at: latestQuoted.quotedAt ? formatDateTime(latestQuoted.quotedAt, locale) : '',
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
            <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2 text-xs">
              <div className="space-y-0.5">
                <p className="font-medium text-foreground">
                  GHN <Badge variant={s.status === 'created' ? 'success' : s.status === 'failed' ? 'destructive' : 'secondary'}>{t(`status.${s.status}`)}</Badge>
                </p>
                <p className="text-muted-foreground">
                  {t('feeLine', { fee: formatMoney(s.actualFeeVnd ?? s.quotedFeeVnd, locale, 'VND') })}
                  {s.trackingCode ? ` · ${s.trackingCode}` : ''}
                </p>
              </div>
              {s.trackingCode && (
                <Button size="sm" variant="outline" className="min-h-11" onClick={() => void copyTrackingMessage(s.id, s.trackingCode!)}>
                  {copiedId === s.id ? t('copied') : t('copyTrackingMessage')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
