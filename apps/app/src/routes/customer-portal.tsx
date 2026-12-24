// SPDX-License-Identifier: AGPL-3.0-only
// Public Unified Customer Self-Service Hub (#12389, Wave F3): /-/customer#<token>, no account required.
// Token stays strictly in window.location.hash and goes to POST /api/customer-portal/view and
// POST /api/customer-portal/logo in a JSON body only with credentials: 'omit' and referrerPolicy: 'no-referrer'.
// Displays ONLY customer-facing summaries of Quotes, Sales Orders (with expandable VietQR & zero-PII shipping),
// Recurring Retainers, and verified Bookings: mobile-first, bilingual VI/EN, 44 px touch targets.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'use-intl';
import type { CustomerPortalPublicHub, CustomerPortalPublicOrder } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { ErrorText, isEmailAddress, Logo, PageSkeleton, ScreenTitle } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { apiUrl } from '../lib/api-base.ts';
import { errorMessage } from '../lib/api.ts';
import { customerPortalTokenOfHash, subscribeToHash } from '../lib/customer-portal-hash.ts';
import { apiErrorFromResponse } from '../lib/errors.ts';
import { safeQrSvgPath } from '../lib/qr-svg.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

async function loadCustomerPortal(token: string): Promise<CustomerPortalPublicHub | null> {
  const res = await fetch(apiUrl('/api/customer-portal/view'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as CustomerPortalPublicHub;
}

async function loadCustomerPortalLogo(token: string): Promise<Blob | null> {
  const res = await fetch(apiUrl('/api/customer-portal/logo'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`customer portal logo: ${res.status}`);
  const blob = await res.blob();
  return blob.type === 'image/png' || blob.type === 'image/jpeg' ? blob : null;
}

function usePortalLogoUrl(token: string | null, wanted: boolean): string | null {
  const logo = useQuery({
    queryKey: ['customer-portal-logo', token],
    queryFn: () => loadCustomerPortalLogo(token as string),
    enabled: token !== null && wanted,
    retry: false,
    staleTime: Infinity,
  });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!logo.data) {
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(logo.data);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [logo.data]);
  return wanted ? url : null;
}

const dialOf = (phone: string): string | null => {
  const text = phone.trim();
  if (!/^\+?[\d\s.()-]+$/.test(text)) return null;
  const digits = text.replace(/[^\d+]/g, '');
  return /^\+?\d{6,15}$/.test(digits) ? digits : null;
};

const zaloOf = (phone: string): string | null => {
  const digits = dialOf(phone)?.replace(/^\+84/, '0') ?? null;
  return digits !== null && /^0[35789]\d{8}$/.test(digits) ? digits : null;
};

const mailOf = (email: string): string | null => {
  const text = email.trim();
  return isEmailAddress(text) && /^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+$/.test(text) ? text : null;
};

const SHIPMENT_STATUS_KEYS = [
  'queued',
  'created',
  'picking',
  'in_transit',
  'delivering',
  'delivery_failed',
  'delivered',
  'returning',
  'returned',
  'cancelled',
  'lost',
] as const;

type ShipmentStatusKey = (typeof SHIPMENT_STATUS_KEYS)[number];
const SHIPMENT_STATUS_SET = new Set<string>(SHIPMENT_STATUS_KEYS);
const isShipmentStatusKey = (status: string): status is ShipmentStatusKey => SHIPMENT_STATUS_SET.has(status);

type HubSection = 'all' | 'orders' | 'quotes' | 'retainers' | 'bookings' | 'referrals';

export function CustomerPortalPage() {
  const token = useSyncExternalStore(subscribeToHash, customerPortalTokenOfHash, customerPortalTokenOfHash);
  return <CustomerPortalView key={token ?? 'empty'} token={token} />;
}

function OrderHubCard({
  order,
  onCopy,
}: {
  order: CustomerPortalPublicOrder;
  onCopy: (value: string, labelKey: 'copiedAccount' | 'copiedAmount' | 'copiedCode' | 'copiedTracking') => void;
}) {
  const t = useTranslations('customerPortal');
  const f = useFormat();
  const [qrOpen, setQrOpen] = useState(false);

  const isConfirmed = order.status === 'confirmed';
  const isPaid = order.paymentStatus === 'paid';
  const isAwaitingConfirm = isConfirmed && !isPaid && (order.paymentStatus === 'proposed' || order.hasPartialCollection);
  const vietQr = order.vietQr;
  const vietQrSvg = vietQr && vietQr.status === 'pending' && vietQr.qrData ? safeQrSvgPath(vietQr.qrData, 2) : null;
  const canShowVietQr = Boolean(isConfirmed && !isPaid && !isAwaitingConfirm && vietQr && vietQr.status === 'pending' && vietQrSvg?.ok);

  return (
    <li className="space-y-3 rounded-xl border border-border bg-card p-4" data-testid="customer-portal-order">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <p className="text-sm font-semibold text-foreground">{order.number}</p>
          <p className="text-xs text-muted-foreground tabular-nums">{f.date(order.orderDate)}</p>
        </div>
        <div className="text-right space-y-1">
          <p className="text-sm font-semibold tabular-nums text-foreground">{f.money(order.total, order.currency || 'VND')}</p>
          <div className="flex flex-wrap justify-end gap-1">
            <Badge variant={isConfirmed ? 'success' : 'destructive'}>{t(`orderStatus.${order.status}`)}</Badge>
            <Badge variant={isPaid ? 'success' : order.paymentStatus === 'proposed' ? 'warning' : 'outline'}>
              {t(`paymentStatus.${order.paymentStatus}`)}
            </Badge>
            {isConfirmed && (
              <Badge
                variant={
                  order.fulfillment.status === 'delivered'
                    ? 'success'
                    : order.fulfillment.status === 'partial'
                      ? 'warning'
                      : 'outline'
                }
              >
                {t(`fulfillmentStatus.${order.fulfillment.status}`)}
              </Badge>
            )}
          </div>
        </div>
      </div>

      {isConfirmed && !isPaid && !isAwaitingConfirm && order.paymentCode && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2">
          <div className="text-xs text-muted-foreground">
            <span>{t('orders.transferCode')}: </span>
            <span className="font-mono font-medium text-foreground">{order.paymentCode}</span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className={PHONE_TARGET}
            aria-label={t('copy.copyCodeAria', { number: order.number })}
            onClick={() => onCopy(order.paymentCode as string, 'copiedCode')}
          >
            {t('copy.action')}
          </Button>
        </div>
      )}

      {isPaid && order.paymentPaidAt && (
        <p className="text-xs text-muted-foreground">{t('orders.paidAt', { date: f.dateTime(order.paymentPaidAt) })}</p>
      )}

      {isAwaitingConfirm && (
        <p className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          {t('orders.awaitingConfirm')}
        </p>
      )}

      {canShowVietQr && vietQr && vietQrSvg?.ok && (
        <div className="space-y-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            aria-expanded={qrOpen}
            data-testid="customer-portal-vietqr-toggle"
            onClick={() => setQrOpen((prev) => !prev)}
          >
            {qrOpen ? t('orders.hideQr') : t('orders.showQr')}
          </Button>
          {qrOpen && (
            <div
              className="grid gap-4 rounded-lg border border-border bg-muted/20 p-3.5 sm:grid-cols-[auto_1fr]"
              data-testid="customer-portal-vietqr"
            >
              <div className="flex flex-col items-center gap-1.5">
                <div className="w-fit rounded-lg border border-border bg-image-surface p-2 text-foreground dark:text-background">
                  <svg
                    viewBox={vietQrSvg.viewBox}
                    className="h-40 w-40"
                    role="img"
                    aria-label={t('orders.qrAria')}
                    shapeRendering="crispEdges"
                  >
                    <path d={vietQrSvg.d} fill="currentColor" />
                  </svg>
                </div>
                <span className="text-xs text-muted-foreground">{t('orders.scanHint')}</span>
              </div>
              <dl className="space-y-2 text-xs">
                {vietQr.bankCode && (
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{t('orders.bankLabel')}</dt>
                    <dd className="font-medium text-foreground">{vietQr.bankCode}</dd>
                  </div>
                )}
                {vietQr.accountNumber && (
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{t('orders.accountLabel')}</dt>
                    <dd className="flex items-center gap-1.5 font-mono font-medium text-foreground">
                      <span>{vietQr.accountNumber}</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        aria-label={t('copy.copyAccountAria', { number: order.number })}
                        onClick={() => onCopy(vietQr.accountNumber as string, 'copiedAccount')}
                      >
                        {t('copy.action')}
                      </Button>
                    </dd>
                  </div>
                )}
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted-foreground">{t('orders.amountLabel')}</dt>
                  <dd className="flex items-center gap-1.5 font-semibold tabular-nums text-foreground">
                    <span>{f.money(vietQr.amount, 'VND')}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      aria-label={t('copy.copyAmountAria', { number: order.number })}
                      onClick={() => onCopy(vietQr.amount, 'copiedAmount')}
                    >
                      {t('copy.action')}
                    </Button>
                  </dd>
                </div>
              </dl>
            </div>
          )}
        </div>
      )}

      {order.fulfillment.totalLines > 0 && (
        <p className="text-xs text-muted-foreground tabular-nums">
          {t('orders.deliveredProgress', {
            delivered: f.number(order.fulfillment.deliveredLines),
            total: f.number(order.fulfillment.totalLines),
          })}
        </p>
      )}

      {order.fulfillment.shipments.length > 0 && (
        <div className="space-y-1.5 border-t border-border/60 pt-2.5" data-testid="customer-portal-shipments">
          {order.fulfillment.shipments.map((shipment, idx) => (
            <div key={`${shipment.carrier}-${shipment.trackingCode ?? idx}`} className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline">
                  {shipment.carrier === 'ghn' || shipment.carrier === 'ghtk' || shipment.carrier === 'viettel_post'
                    ? t(`carriers.${shipment.carrier}`)
                    : shipment.carrier.toUpperCase()}
                </Badge>
                <Badge variant={shipment.status === 'delivered' ? 'success' : 'secondary'}>
                  {isShipmentStatusKey(shipment.status) ? t(`shipmentStatus.${shipment.status}`) : shipment.status}
                </Badge>
                {shipment.trackingCode && (
                  <span className="font-mono text-foreground">{shipment.trackingCode}</span>
                )}
              </div>
              {shipment.trackingCode && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={PHONE_TARGET}
                  aria-label={t('copy.copyTrackingAria', { code: shipment.trackingCode })}
                  onClick={() => onCopy(shipment.trackingCode as string, 'copiedTracking')}
                >
                  {t('copy.action')}
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
    </li>
  );
}

function CustomerPortalView({ token }: { token: string | null }) {
  const t = useTranslations('customerPortal');
  const f = useFormat();
  const [section, setSection] = useState<HubSection>('all');
  const [copyStatus, setCopyStatus] = useState('');

  const page = useQuery({
    queryKey: ['customer-portal', token],
    queryFn: () => loadCustomerPortal(token as string),
    enabled: token !== null,
    retry: false,
  });

  const hub = page.data;
  const logoUrl = usePortalLogoUrl(token, hub?.hasLogo === true);
  const loading = token !== null && page.isLoading;

  const handleCopy = async (
    value: string,
    labelKey:
      | 'copiedAccount'
      | 'copiedAmount'
      | 'copiedCode'
      | 'copiedTracking'
      | 'copiedReferralCode'
      | 'copiedReferralLink'
      | 'copiedVoucherCode',
  ) => {
    const ok = await copyTextToClipboard(value);
    setCopyStatus(ok ? t(`copy.${labelKey}`) : t('copy.failed'));
  };

  if (loading) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-12" data-testid="customer-portal-loading">
        <ScreenTitle name={t('pageTitle')} />
        <PageSkeleton />
      </main>
    );
  }

  if (page.error) {
    return (
      <main className="mx-auto max-w-2xl space-y-4 px-4 py-12" data-testid="customer-portal-error">
        <ScreenTitle name={t('pageTitle')} />
        <div className="rounded-xl border border-border bg-card p-6 text-center space-y-3">
          <div className="flex justify-center"><Logo /></div>
          <ErrorText>{errorMessage(page.error)}</ErrorText>
          <Button type="button" variant="outline" className={PHONE_TARGET} onClick={() => void page.refetch()}>
            {t('retry')}
          </Button>
        </div>
      </main>
    );
  }

  if (!token || !hub) {
    return (
      <main className="mx-auto max-w-2xl space-y-4 px-4 py-12" data-testid="customer-portal-invalid">
        <ScreenTitle name={t('pageTitle')} />
        <div className="rounded-xl border border-border bg-card p-6 text-center space-y-2">
          <div className="flex justify-center"><Logo /></div>
          <h1 className="text-lg font-semibold text-foreground">{t('invalid')}</h1>
          <p className="text-sm text-muted-foreground">{t('invalidNext')}</p>
        </div>
      </main>
    );
  }

  const phoneDial = hub.seller.phone ? dialOf(hub.seller.phone) : null;
  const phoneZalo = hub.seller.phone ? zaloOf(hub.seller.phone) : null;
  const sellerMail = hub.seller.email ? mailOf(hub.seller.email) : null;
  const hasReferral = Boolean(hub.referral);
  const totalCount =
    hub.orders.length +
    hub.quotes.length +
    hub.retainers.length +
    hub.bookings.length +
    (hub.referral ? hub.referral.earnedVouchers.length : 0);

  const tabs: Array<{ id: HubSection; label: string; count: number }> = [
    { id: 'all', label: t('tabs.all'), count: totalCount },
    { id: 'orders', label: t('tabs.orders'), count: hub.orders.length },
    { id: 'quotes', label: t('tabs.quotes'), count: hub.quotes.length },
    { id: 'retainers', label: t('tabs.retainers'), count: hub.retainers.length },
    { id: 'bookings', label: t('tabs.bookings'), count: hub.bookings.length },
    ...(hub.referral
      ? [{ id: 'referrals' as const, label: t('tabs.referrals'), count: hub.referral.earnedVouchers.length }]
      : []),
  ];

  const showSection = (id: Exclude<HubSection, 'all'>): boolean => section === 'all' || section === id;

  return (
    <main className="mx-auto max-w-3xl space-y-6 px-4 py-6" data-testid="customer-portal">
      <ScreenTitle name={t('title', { seller: hub.seller.name })} />

      <header className="space-y-4 rounded-xl border border-border bg-card p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-3.5 min-w-0">
            {logoUrl ? (
              <img
                src={logoUrl}
                alt={hub.seller.name}
                className="h-12 w-12 shrink-0 rounded-lg border border-border object-contain bg-image-surface p-1"
              />
            ) : null}
            <div className="min-w-0 space-y-1">
              <p className="text-xs font-medium text-muted-foreground">{t('pageSubtitle')}</p>
              <h1 className="text-xl font-semibold tracking-tight text-foreground" data-testid="customer-portal-seller">
                {hub.seller.name}
              </h1>
              {hub.seller.taxCode && (
                <p className="text-xs text-muted-foreground">{t('taxCode', { code: hub.seller.taxCode })}</p>
              )}
              {hub.seller.address && <p className="text-xs text-muted-foreground">{hub.seller.address}</p>}
            </div>
          </div>

          {(phoneDial || phoneZalo || sellerMail) && (
            <div className="flex flex-wrap gap-2">
              {phoneDial && (
                <a href={`tel:${phoneDial}`} className={buttonVariants({ size: 'sm', variant: 'outline', className: PHONE_TARGET })}>
                  {t('contact.call')}
                </a>
              )}
              {phoneZalo && (
                <a
                  href={`https://zalo.me/${phoneZalo}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={buttonVariants({ size: 'sm', variant: 'outline', className: PHONE_TARGET })}
                >
                  {t('contact.zalo')}
                </a>
              )}
              {sellerMail && (
                <a href={`mailto:${sellerMail}`} className={buttonVariants({ size: 'sm', variant: 'outline', className: PHONE_TARGET })}>
                  {t('contact.email')}
                </a>
              )}
            </div>
          )}
        </div>

        {hub.seller.bankNote && (
          <p className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs text-muted-foreground whitespace-pre-wrap">
            {hub.seller.bankNote}
          </p>
        )}
      </header>

      <nav aria-label={t('tabs.ariaLabel')} className="flex flex-wrap gap-1.5" data-testid="customer-portal-tabs">
        {tabs.map((tab) => (
          <Button
            key={tab.id}
            type="button"
            size="sm"
            variant={section === tab.id ? 'default' : 'outline'}
            className={PHONE_TARGET}
            aria-pressed={section === tab.id}
            onClick={() => setSection(tab.id)}
          >
            <span>{tab.label}</span>
            <span className="ml-1.5 text-xs opacity-80 tabular-nums">{f.number(tab.count)}</span>
          </Button>
        ))}
      </nav>

      {copyStatus && (
        <p role="status" aria-live="polite" className="text-xs font-medium text-foreground">
          {copyStatus}
        </p>
      )}

      {totalCount === 0 && !hasReferral && (
        <section className="rounded-xl border border-border bg-card p-6 text-center" data-testid="customer-portal-empty">
          <p className="text-sm text-muted-foreground">{t('empty')}</p>
        </section>
      )}

      {hub.referral && showSection('referrals') && (
        <section
          aria-labelledby="portal-referrals-heading"
          className="space-y-3 rounded-xl border border-border bg-card p-4"
          data-testid="customer-portal-referrals-section"
        >
          <div className="space-y-1">
            <h2 id="portal-referrals-heading" className="text-sm font-semibold text-foreground">
              {t('referral.title')}
            </h2>
            <p className="text-xs text-muted-foreground">{t('referral.subtitle')}</p>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5">
            <div className="space-y-0.5">
              <p className="text-xs text-muted-foreground">{t('referral.yourCodeLabel')}</p>
              <p className="font-mono text-sm font-semibold text-foreground" data-testid="customer-portal-referral-code">
                {hub.referral.code}
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                data-testid="customer-portal-copy-referral-code"
                onClick={() => void handleCopy(hub.referral!.code, 'copiedReferralCode')}
              >
                {t('referral.copyCode')}
              </Button>
              {hub.referral.sharePath && (
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  className={PHONE_TARGET}
                  data-testid="customer-portal-copy-referral-link"
                  onClick={() => {
                    const sharePath = hub.referral!.sharePath!;
                    const fullUrl =
                      typeof window !== 'undefined'
                        ? `${window.location.origin}${sharePath.startsWith('/') ? sharePath : `/${sharePath}`}`
                        : sharePath;
                    void handleCopy(fullUrl, 'copiedReferralLink');
                  }}
                >
                  {t('referral.copyLink')}
                </Button>
              )}
            </div>
          </div>

          <dl className="grid grid-cols-3 gap-2 text-xs">
            <div className="rounded-lg border border-border/60 p-2.5">
              <dt className="text-muted-foreground">{t('referral.successfulLabel')}</dt>
              <dd className="font-semibold tabular-nums text-foreground">
                {f.number(hub.referral.totalSuccessfulReferrals)}
              </dd>
            </div>
            <div className="rounded-lg border border-border/60 p-2.5">
              <dt className="text-muted-foreground">{t('referral.pendingLabel')}</dt>
              <dd className="font-semibold tabular-nums text-foreground">
                {f.number(hub.referral.pendingReferrals)}
              </dd>
            </div>
            <div className="rounded-lg border border-border/60 p-2.5">
              <dt className="text-muted-foreground">{t('referral.monthlyCapLabel')}</dt>
              <dd className="font-semibold tabular-nums text-foreground">
                {`${f.number(hub.referral.rewardsEarnedThisMonth)}/${f.number(hub.referral.monthlyRewardCap)}`}
              </dd>
            </div>
          </dl>

          {hub.referral.earnedVouchers.length > 0 && (
            <div className="space-y-2 border-t border-border/60 pt-3" data-testid="customer-portal-referral-vouchers">
              <h3 className="text-xs font-semibold text-foreground">{t('referral.vouchersHeading')}</h3>
              <ul className="space-y-2">
                {hub.referral.earnedVouchers.map((voucher) => (
                  <li
                    key={voucher.code}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 px-3 py-2 text-xs"
                    data-testid="customer-portal-referral-voucher"
                  >
                    <div className="space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-semibold text-foreground">{voucher.code}</span>
                        <Badge variant={voucher.status === 'available' ? 'success' : 'secondary'}>
                          {t(`referral.voucherStatus.${voucher.status}`)}
                        </Badge>
                      </div>
                      <p className="text-muted-foreground tabular-nums">
                        {voucher.discountKind === 'percent'
                          ? `${voucher.discountValue}%`
                          : f.money(voucher.discountValue, voucher.currency ?? hub.referral?.currency ?? 'VND')}
                        {voucher.expiresAt ? ` · ${t('referral.expiresOn', { date: f.date(voucher.expiresAt) })}` : ''}
                      </p>
                    </div>
                    {voucher.status === 'available' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        aria-label={t('referral.copyVoucherAria', { code: voucher.code })}
                        onClick={() => void handleCopy(voucher.code, 'copiedVoucherCode')}
                      >
                        {t('copy.action')}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      {showSection('orders') && (hub.orders.length > 0 || section === 'orders') && (
        <section aria-labelledby="portal-orders-heading" className="space-y-3" data-testid="customer-portal-orders-section">
          <h2 id="portal-orders-heading" className="text-sm font-semibold text-foreground">
            {t('sections.orders')}
          </h2>
          {hub.orders.length === 0 ? (
            <p className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">{t('orders.empty')}</p>
          ) : (
            <ul className="space-y-3">
              {hub.orders.map((order) => (
                <OrderHubCard key={`${order.number}-${order.confirmedAt}`} order={order} onCopy={handleCopy} />
              ))}
            </ul>
          )}
        </section>
      )}

      {showSection('quotes') && (hub.quotes.length > 0 || section === 'quotes') && (
        <section aria-labelledby="portal-quotes-heading" className="space-y-3" data-testid="customer-portal-quotes-section">
          <h2 id="portal-quotes-heading" className="text-sm font-semibold text-foreground">
            {t('sections.quotes')}
          </h2>
          {hub.quotes.length === 0 ? (
            <p className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">{t('quotes.empty')}</p>
          ) : (
            <ul className="space-y-2.5">
              {hub.quotes.map((quote) => (
                <li
                  key={`${quote.number}-r${quote.revision}`}
                  className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-border bg-card p-4"
                  data-testid="customer-portal-quote"
                >
                  <div className="space-y-0.5">
                    <p className="text-sm font-semibold text-foreground">
                      {quote.number}
                      {quote.revision > 1 ? ` · v${quote.revision}` : ''}
                    </p>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {t('quotes.validUntil', { date: f.date(quote.validUntil) })}
                      {quote.lineCount > 0 ? ` · ${t('quotes.lineCount', { count: f.number(quote.lineCount) })}` : ''}
                    </p>
                  </div>
                  <div className="text-right space-y-1">
                    <p className="text-sm font-semibold tabular-nums text-foreground">
                      {f.money(quote.total, quote.currency || 'VND')}
                    </p>
                    <div className="flex flex-wrap justify-end gap-1">
                      <Badge
                        variant={
                          quote.status === 'accepted'
                            ? 'success'
                            : quote.status === 'declined'
                              ? 'destructive'
                              : 'secondary'
                        }
                      >
                        {t(`quoteStatus.${quote.status}`)}
                      </Badge>
                      {quote.paymentStatus !== 'unpaid' && (
                        <Badge variant={quote.paymentStatus === 'paid' ? 'success' : 'warning'}>
                          {t(`paymentStatus.${quote.paymentStatus}`)}
                        </Badge>
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {showSection('retainers') && (hub.retainers.length > 0 || section === 'retainers') && (
        <section aria-labelledby="portal-retainers-heading" className="space-y-3" data-testid="customer-portal-retainers-section">
          <h2 id="portal-retainers-heading" className="text-sm font-semibold text-foreground">
            {t('sections.retainers')}
          </h2>
          {hub.retainers.length === 0 ? (
            <p className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">{t('retainers.empty')}</p>
          ) : (
            <ul className="space-y-2.5">
              {hub.retainers.map((retainer, idx) => (
                <li
                  key={`${retainer.cadence}-${retainer.nextRenewalDate}-${idx}`}
                  className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-border bg-card p-4"
                  data-testid="customer-portal-retainer"
                >
                  <div className="space-y-0.5">
                    <p className="text-sm font-semibold text-foreground">
                      {t('retainers.itemTitle', { index: f.number(idx + 1) })}
                    </p>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {t(`retainerCadence.${retainer.cadence}`)} · {t('retainers.nextRenewal', { date: f.date(retainer.nextRenewalDate) })}
                    </p>
                  </div>
                  <div className="text-right space-y-1">
                    <p className="text-sm font-semibold tabular-nums text-foreground">
                      {f.money(retainer.amount, retainer.currency || 'VND')}
                    </p>
                    <Badge variant={retainer.status === 'active' ? 'success' : 'warning'}>
                      {t(`retainerStatus.${retainer.status}`)}
                    </Badge>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {showSection('bookings') && (hub.bookings.length > 0 || section === 'bookings') && (
        <section aria-labelledby="portal-bookings-heading" className="space-y-3" data-testid="customer-portal-bookings-section">
          <h2 id="portal-bookings-heading" className="text-sm font-semibold text-foreground">
            {t('sections.bookings')}
          </h2>
          {hub.bookings.length === 0 ? (
            <p className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">{t('bookings.empty')}</p>
          ) : (
            <ul className="space-y-2.5">
              {hub.bookings.map((booking, idx) => (
                <li
                  key={`${booking.eventTitle}-${booking.startsAt}-${idx}`}
                  className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-border bg-card p-4"
                  data-testid="customer-portal-booking"
                >
                  <div className="space-y-0.5">
                    <p className="text-sm font-semibold text-foreground">{booking.eventTitle}</p>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {f.dateTime(booking.startsAt)} · {t('bookings.durationMin', { minutes: f.number(booking.durationMin) })}
                    </p>
                  </div>
                  <Badge
                    variant={
                      booking.status === 'confirmed'
                        ? 'success'
                        : booking.status === 'cancelled'
                          ? 'destructive'
                          : 'outline'
                    }
                  >
                    {t(`bookingStatus.${booking.status}`)}
                  </Badge>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </main>
  );
}
