// SPDX-License-Identifier: AGPL-3.0-only
// Public 1-time candidate interview slot-picker page (/-/interview#<token>, #6012, Stage 9D S9-4):
// - Token stays strictly in URL hash fragment and POST JSON body (never URL query strings)
// - Zero candidate login, zero CAPTCHA (#203)
// - Mobile-first layout with >= 44px (min-h-11) interactive touch targets and semantic theme tokens.
import {
  HR_INTERVIEW_BOOKING_TOKEN_PATTERN,
  type HrPublicInterviewBookingConfirmed,
  type HrPublicInterviewBookingView,
} from '@ludy/kernel-contract';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Empty, ErrorText, ListSkeleton, Logo } from '../components/ui.tsx';
import type { Locale } from '../i18n/locale.ts';
import { translatorFor } from '../i18n/runtime.ts';
import { apiUrl } from '../lib/api-base.ts';
import { kernelErrorMessage } from '../lib/kernel-errors.ts';
import { useScreenTitle } from '../lib/screen-title.ts';

function formatInTimeZone(iso: string, locale: Locale, timeZone: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone,
    }).format(new Date(ms));
  } catch {
    return iso;
  }
}

function readBookingTokenFromHash(): string | null {
  if (typeof window === 'undefined') return null;
  const raw = window.location.hash.startsWith('#') ? window.location.hash.slice(1).trim() : window.location.hash.trim();
  return HR_INTERVIEW_BOOKING_TOKEN_PATTERN.test(raw) ? raw : null;
}

function subscribeToHash(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('hashchange', listener);
  return () => window.removeEventListener('hashchange', listener);
}

class BookingFetchError extends Error {
  status: number;
  code: string | null;
  constructor(status: number, code: string | null, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function fetchBookingView(token: string, locale: Locale): Promise<HrPublicInterviewBookingView | null> {
  const res = await fetch(apiUrl('/api/hr/interview-booking/view'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ token }),
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const errJson = (await res.json().catch(() => null)) as { code?: string; message?: string } | null;
    const msg =
      (errJson?.code &&
        kernelErrorMessage(errJson.code, null, translatorFor(locale), { server: errJson.message ?? null })) ||
      errJson?.message ||
      'Request failed';
    throw new BookingFetchError(res.status, errJson?.code ?? null, msg);
  }
  return (await res.json()) as HrPublicInterviewBookingView;
}

export function InterviewBookingPublicPage({ initialToken }: { initialToken?: string | null } = {}) {
  const t = useTranslations('interviewBookingPublic');
  const locale = useLocale() as Locale;

  const hashToken = useSyncExternalStore(subscribeToHash, readBookingTokenFromHash, () => null);
  const token = initialToken ?? hashToken;

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex, nofollow';
    document.head.appendChild(meta);
    return () => {
      meta.remove();
    };
  }, []);

  // The tab names the page for a missing or malformed link; with a token, the session below names it (WCAG 2.4.2, DESIGN.md 7, #6230).
  useScreenTitle(token === null ? t('title') : null);

  if (token === null) {
    return (
      <main className="min-h-screen bg-background px-4 py-8 text-foreground sm:px-6 lg:px-8" data-testid="public-interview-page">
        <div className="mx-auto max-w-2xl space-y-6">
          <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
            <div className="flex items-center gap-3">
              <Logo />
              <div>
                <Badge variant="secondary">{t('badge')}</Badge>
                <h1 className="mt-1 text-xl font-semibold text-foreground sm:text-2xl">{t('title')}</h1>
              </div>
            </div>
          </header>
          <Card className="p-6" data-testid="public-interview-invalid">
            <Empty title={t('invalidTitle')} hint={t('invalidBody')} />
          </Card>
          <footer className="flex justify-center pt-2 text-xs text-subtle-foreground">
            <Logo />
          </footer>
        </div>
      </main>
    );
  }

  return <InterviewBookingSession key={token} token={token} locale={locale} />;
}

function InterviewBookingSession({ token, locale }: { token: string; locale: Locale }) {
  const t = useTranslations('interviewBookingPublic');

  const [selectedKey, setSelectedKey] = useState<string>('');
  const [confirmed, setConfirmed] = useState<HrPublicInterviewBookingConfirmed | null>(null);

  const viewQuery = useQuery({
    queryKey: ['hr-interview-booking-public', token],
    queryFn: () => fetchBookingView(token, locale),
    enabled: confirmed === null,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });

  const book = useMutation({
    mutationFn: async (slot: { startIso: string; endIso: string }) => {
      const res = await fetch(apiUrl('/api/hr/interview-booking/book'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          token,
          startsAt: slot.startIso,
          endsAt: slot.endIso,
        }),
      });
      const raw = (await res.json().catch(() => null)) as
        | (HrPublicInterviewBookingConfirmed & { code?: string; message?: string })
        | null;
      if (!res.ok || !raw || !('bookedAt' in raw)) {
        const msg =
          (raw?.code &&
            kernelErrorMessage(raw.code, null, translatorFor(locale), { server: raw.message ?? null })) ||
          raw?.message ||
          t('confirmFailed');
        throw new BookingFetchError(res.status, raw?.code ?? null, msg);
      }
      return raw;
    },
    onSuccess: (res) => {
      setConfirmed(res);
    },
    onError: (err) => {
      if (err instanceof BookingFetchError && (err.status === 404 || err.status === 409)) {
        void viewQuery.refetch();
      }
    },
  });

  const view = viewQuery.data ?? null;
  const slots = view?.slots ?? [];
  const activeSlot = slots.find((s) => `${s.startIso}:${s.endIso}` === selectedKey) ?? slots[0] ?? null;
  const activeKey = activeSlot ? `${activeSlot.startIso}:${activeSlot.endIso}` : '';

  // The page's name in the tab and for a screen reader: the same words as the heading, in each state (WCAG 2.4.2, DESIGN.md 7, #6230).
  const heading = confirmed ? confirmed.openingTitle : view ? view.orgName : t('title');
  useScreenTitle(heading);

  return (
    <main className="min-h-screen bg-background px-4 py-8 text-foreground sm:px-6 lg:px-8" data-testid="public-interview-page">
      <div className="mx-auto max-w-2xl space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
          <div className="flex items-center gap-3">
            <Logo />
            <div>
              <Badge variant="secondary">{t('badge')}</Badge>
              <h1 className="mt-1 text-xl font-semibold text-foreground sm:text-2xl">{heading}</h1>
            </div>
          </div>
          {(confirmed || view) && (
            <Badge variant="outline" className="text-xs">
              {confirmed ? confirmed.timeZone : view?.timeZone}
            </Badge>
          )}
        </header>

        {confirmed ? (
          <Card className="space-y-4 p-6" data-testid="public-interview-confirmed">
            <Alert>
              <AlertTitle>{t('confirmedTitle')}</AlertTitle>
              <AlertDescription>{t('confirmedBody')}</AlertDescription>
            </Alert>
            <dl className="grid gap-3 rounded-md border border-border bg-muted/30 p-4 text-sm">
              <div>
                <dt className="text-xs text-muted-foreground">{t('openingLabel')}</dt>
                <dd className="font-medium text-foreground">{confirmed.openingTitle}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{t('slotLabel')}</dt>
                <dd className="font-medium tabular-nums text-foreground">
                  {formatInTimeZone(confirmed.startsAt, locale, confirmed.timeZone)} - {formatInTimeZone(confirmed.endsAt, locale, confirmed.timeZone)}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{t('timeZoneLabel')}</dt>
                <dd className="text-foreground">{confirmed.timeZone}</dd>
              </div>
            </dl>
          </Card>
        ) : viewQuery.isLoading ? (
          <div aria-busy="true" aria-label={t('loading')}>
            <ListSkeleton rows={3} />
          </div>
        ) : viewQuery.error ? (
          <Card className="p-6" data-testid="public-interview-error">
            <ErrorText>
              {viewQuery.error instanceof BookingFetchError && viewQuery.error.status === 429
                ? t('rateLimited')
                : viewQuery.error.message}
            </ErrorText>
          </Card>
        ) : view === null ? (
          <Card className="p-6" data-testid="public-interview-invalid">
            <Empty title={t('invalidTitle')} hint={t('invalidBody')} />
          </Card>
        ) : (
          <Card className="space-y-4 p-6" data-testid="public-interview-picker">
            <div>
              <p className="text-xs font-medium text-muted-foreground">{t('openingLabel')}</p>
              <h2 className="text-lg font-semibold text-foreground">{view.openingTitle}</h2>
              <p className="mt-1 text-xs text-muted-foreground">
                {t('expiresHint', { at: formatInTimeZone(view.expiresAt, locale, view.timeZone) })}
              </p>
            </div>

            {slots.length === 0 ? (
              <Empty title={t('noSlotsTitle')} hint={t('noSlotsBody')} />
            ) : (
              <>
                <div className="space-y-2" role="radiogroup" aria-label={t('selectSlotLabel')}>
                  {slots.map((slot) => {
                    const key = `${slot.startIso}:${slot.endIso}`;
                    const selected = key === activeKey;
                    return (
                      <label
                        key={key}
                        className={`flex min-h-11 w-full cursor-pointer items-center justify-between rounded-md border px-4 py-3 text-left text-sm transition-colors focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 ${
                          selected
                            ? 'border-primary bg-muted/40 font-medium text-foreground'
                            : 'border-border bg-card text-foreground hover:bg-muted/30'
                        }`}
                        data-testid="public-interview-slot-option"
                      >
                        <input
                          type="radio"
                          name="interview-slot"
                          value={key}
                          checked={selected}
                          onChange={() => setSelectedKey(key)}
                          className="sr-only"
                        />
                        <span className="tabular-nums">
                          {formatInTimeZone(slot.startIso, locale, view.timeZone)} - {formatInTimeZone(slot.endIso, locale, view.timeZone)}
                        </span>
                        <Badge variant={selected ? 'default' : 'outline'}>
                          {selected ? t('selectedBadge') : t('chooseBadge')}
                        </Badge>
                      </label>
                    );
                  })}
                </div>

                {book.error && <ErrorText>{book.error.message}</ErrorText>}

                <div className="pt-2">
                  <Button
                    type="button"
                    className="min-h-11 w-full sm:w-auto"
                    disabled={!activeSlot || book.isPending}
                    loading={book.isPending}
                    onClick={() => {
                      if (activeSlot) book.mutate(activeSlot);
                    }}
                    data-testid="public-interview-confirm"
                  >
                    {t('confirmButton')}
                  </Button>
                </div>
              </>
            )}
          </Card>
        )}

        <footer className="flex justify-center pt-2 text-xs text-subtle-foreground">
          <Logo />
        </footer>
      </div>
    </main>
  );
}
