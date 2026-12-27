// SPDX-License-Identifier: AGPL-3.0-only
// Public Digital Gift Card and Prepaid Store Credit Balance Page (/-/gift#<token>, #12629, Wave H3).
// Token stays strictly in window.location.hash and goes to POST /api/gift-card/view in a JSON body only
// with credentials: 'omit' and referrerPolicy: 'no-referrer'. Zero PII, zero UUIDs, mobile-first 44 px targets.
import { useQuery } from '@tanstack/react-query';
import { useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'use-intl';
import { GIFT_CARD_TOKEN_PATTERN, type GiftCardPublicView } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { ErrorText, isEmailAddress, Logo, PageSkeleton, ScreenTitle } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { apiUrl } from '../lib/api-base.ts';
import { errorMessage } from '../lib/api.ts';
import { apiErrorFromResponse } from '../lib/errors.ts';
import { subscribeToHash } from '../lib/quote-hash.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

function giftCardTokenOfHash(): string | null {
  if (typeof window === 'undefined') return null;
  const raw = window.location.hash.replace(/^#/, '');
  return GIFT_CARD_TOKEN_PATTERN.test(raw) ? raw : null;
}

async function loadGiftCardView(token: string): Promise<GiftCardPublicView | null> {
  const res = await fetch(apiUrl('/api/gift-card/view'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as GiftCardPublicView;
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

function remainingPercent(balance: string, initial: string): number {
  try {
    const bal = new Decimal(balance);
    const init = new Decimal(initial);
    if (init.lessThanOrEqualTo(0) || bal.lessThanOrEqualTo(0)) return 0;
    const pct = bal.div(init).mul(100).toDecimalPlaces(0).toNumber();
    return Math.max(0, Math.min(100, pct));
  } catch {
    return 0;
  }
}

function statusVariant(status: GiftCardPublicView['status']): 'success' | 'warning' | 'destructive' | 'outline' {
  if (status === 'active') return 'success';
  if (status === 'depleted') return 'warning';
  if (status === 'voided') return 'destructive';
  return 'outline';
}

function GiftCardPublicContent({ token }: { token: string | null }) {
  const t = useTranslations('giftCardPublic');
  const f = useFormat();
  const [copyStatus, setCopyStatus] = useState('');

  const page = useQuery({
    queryKey: ['public-gift-card', token],
    queryFn: () => loadGiftCardView(token as string),
    enabled: token !== null,
    retry: false,
  });

  if (token !== null && page.isLoading) {
    return (
      <main className="mx-auto max-w-xl px-4 py-12" data-testid="gift-card-public-loading">
        <ScreenTitle name={t('pageTitle')} />
        <PageSkeleton />
      </main>
    );
  }

  if (page.error) {
    return (
      <main className="mx-auto max-w-xl space-y-4 px-4 py-12" data-testid="gift-card-public-error">
        <ScreenTitle name={t('pageTitle')} />
        <Card className="block space-y-3 p-6 text-center">
          <div className="flex justify-center"><Logo /></div>
          <ErrorText>{errorMessage(page.error)}</ErrorText>
          <Button type="button" variant="outline" className={PHONE_TARGET} onClick={() => void page.refetch()}>
            {t('retry')}
          </Button>
        </Card>
      </main>
    );
  }

  const data = page.data;
  if (!token || !data) {
    return (
      <main className="mx-auto max-w-xl px-4 py-12" data-testid="gift-card-public-invalid">
        <ScreenTitle name={t('pageTitle')} />
        <Card className="block space-y-3 p-6 text-center">
          <div className="flex justify-center"><Logo /></div>
          <h1 className="text-base font-semibold text-foreground">{t('invalidTitle')}</h1>
          <p className="text-sm text-muted-foreground">{t('invalidBody')}</p>
        </Card>
      </main>
    );
  }

  const pct = remainingPercent(data.balanceAmount, data.initialAmount);
  const phoneDial = data.seller.phone ? dialOf(data.seller.phone) : null;
  const phoneZalo = data.seller.phone ? zaloOf(data.seller.phone) : null;
  const sellerMail = data.seller.email ? mailOf(data.seller.email) : null;

  const handleCopyCode = async () => {
    const ok = await copyTextToClipboard(data.code);
    setCopyStatus(ok ? t('copiedCode') : t('copyFailed'));
  };

  return (
    <main className="mx-auto max-w-xl space-y-4 px-4 py-8 sm:py-12" data-testid="gift-card-public-page">
      <ScreenTitle name={t('title', { seller: data.seller.name })} />

      <Card className="block space-y-5 p-5 sm:p-6">
        <header className="space-y-2 border-b border-border pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Logo />
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="outline" data-testid="gift-card-public-kind">
                {t(`kind.${data.kind}`)}
              </Badge>
              <Badge variant={statusVariant(data.status)} data-testid="gift-card-public-status">
                {t(`status.${data.status}`)}
              </Badge>
            </div>
          </div>
          <h1 className="pt-1 text-lg font-semibold text-foreground" data-testid="gift-card-public-seller">
            {data.seller.name}
          </h1>
          {data.recipientLabel && (
            <p className="text-sm text-muted-foreground">
              {t('recipientLabel', { label: data.recipientLabel })}
            </p>
          )}
        </header>

        <section className="space-y-3 rounded-xl border border-border bg-muted/20 p-4" aria-label={t('balanceSectionAria')}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">{t('remainingBalance')}</span>
            <span className="text-xs text-muted-foreground tabular-nums">
              {t('initialBalance', { amount: f.money(data.initialAmount, data.currency) })}
            </span>
          </div>
          <p className="text-2xl font-bold tracking-tight tabular-nums text-foreground" data-testid="gift-card-public-balance">
            {f.money(data.balanceAmount, data.currency)}
          </p>
          <div
            className="h-2 w-full overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={t('progressAria', {
              remaining: f.money(data.balanceAmount, data.currency),
              initial: f.money(data.initialAmount, data.currency),
            })}
          >
            <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
            <div className="space-y-0.5">
              <span className="block text-xs text-muted-foreground">{t('codeLabel')}</span>
              <span className="font-mono text-base font-semibold tracking-wide text-foreground" data-testid="gift-card-public-code">
                {data.code}
              </span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => void handleCopyCode()}
              data-testid="gift-card-public-copy-code"
            >
              {t('copyCode')}
            </Button>
          </div>
          {copyStatus && (
            <p role="status" aria-live="polite" className="text-xs font-medium text-foreground">
              {copyStatus}
            </p>
          )}
        </section>

        <dl className="grid grid-cols-2 gap-3 text-xs">
          <div className="rounded-lg border border-border/70 p-2.5">
            <dt className="text-muted-foreground">{t('issuedAt')}</dt>
            <dd className="mt-0.5 font-medium tabular-nums text-foreground">{f.date(data.issuedAt)}</dd>
          </div>
          <div className="rounded-lg border border-border/70 p-2.5">
            <dt className="text-muted-foreground">{t('expiresAt')}</dt>
            <dd className="mt-0.5 font-medium tabular-nums text-foreground">
              {data.expiresAt ? f.date(data.expiresAt) : t('noExpiry')}
            </dd>
          </div>
        </dl>

        <section className="space-y-2 border-t border-border pt-4" aria-labelledby="gift-card-history-heading">
          <h2 id="gift-card-history-heading" className="text-sm font-semibold text-foreground">
            {t('historyTitle')}
          </h2>
          {data.recentHistory.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('historyEmpty')}</p>
          ) : (
            <ul className="space-y-2" data-testid="gift-card-public-history">
              {data.recentHistory.map((entry, idx) => {
                const isPositive = !entry.deltaAmount.startsWith('-');
                return (
                  <li
                    key={`${entry.occurredAt}-${entry.entryKind}-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 px-3 py-2 text-xs"
                  >
                    <div className="space-y-0.5">
                      <p className="font-medium text-foreground">{t(`entryKind.${entry.entryKind}`)}</p>
                      <p className="text-muted-foreground tabular-nums">{f.dateTime(entry.occurredAt)}</p>
                    </div>
                    <div className="text-right tabular-nums">
                      <p className={isPositive ? 'font-semibold text-success' : 'font-semibold text-foreground'}>
                        {isPositive ? `+${f.money(entry.deltaAmount, entry.currency)}` : f.money(entry.deltaAmount, entry.currency)}
                      </p>
                      <p className="text-muted-foreground">
                        {t('balanceAfter', { amount: f.money(entry.balanceAfter, entry.currency) })}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {(phoneDial || phoneZalo || sellerMail) && (
          <footer className="flex flex-wrap gap-2 border-t border-border pt-4">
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
          </footer>
        )}
      </Card>
    </main>
  );
}

export function GiftCardPublicPage() {
  const token = useSyncExternalStore(subscribeToHash, giftCardTokenOfHash, () => null);
  return <GiftCardPublicContent key={token ?? 'none'} token={token} />;
}
