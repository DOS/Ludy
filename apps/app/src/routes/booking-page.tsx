// The public booking page (#1318): /-/b/<org>/<event type>, no account. A visitor sees the type's free slots for a week
// in their own time zone (or another they choose, #13817), picks one, leaves a name and an email, and the page follows the request until the worker
// confirms it or says the time was just taken. The request token stays in memory and goes to the API in a POST body.
//
// The links in the booking's mails (#1319) open the same page with a manage token in the fragment (#m=<token>), which
// the browser never sends: the page reads the booking with it and lets the visitor cancel it or move it to another
// free slot, then follows the ask until the worker answers. A cancel or a move ends the link.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import {
  BOOKING_ZNS_CONSENT_VERSION,
  DEAL_BOOKING_TOKEN_RE,
  extractUtmFromUrl,
  isSafeHttpsUrl,
  zonedDate,
  type BookingManage,
  type BookingPage as Page,
  type BookingStatus,
  type PublicBookingDeposit,
  type PublicGroupSession,
  type PublicGroupSessionCancelResult,
  type PublicGroupSessionDeposit,
  type PublicGroupSessionRegisterResult,
  type PublicGroupSessionStatusResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Textarea } from '@ludy/ui/components/textarea';
import { CardSkeleton, ErrorText, FieldError, fieldControl, focusFirstInvalid, isEmailAddress, Logo, Spinner, useFieldErrors } from '../components/ui.tsx';
import { BookingZonePicker } from '../components/booking-zone-picker.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import type { Locale } from '../i18n/locale.ts';
import { apiUrl } from '../lib/api-base.ts';
import { getConfig } from '../lib/auth.ts';
import { errorMessage } from '../lib/api.ts';
import { dayLabel, isVietnamZone, manageTokenOf, slotsByDay, timeIn, visitorTimeZone, weekRange, zoneOffset, weekOffset, zonePlace, type Slot } from '../lib/booking.ts';
import { apiErrorFromResponse } from '../lib/errors.ts';
import { formatMoney } from '../lib/format.ts';
import { safeQrSvgPath } from '../lib/qr-svg.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { loadTurnstile } from '../lib/turnstile.ts';

// How long the page follows a request before it says the answer is late.
const POLL_MS = 1000;
const POLL_FOR_MS = 60_000;
const DEPOSIT_POLL_MS = 5_000;

function formatCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hours > 0 ? `${pad(hours)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

// Public VietQR deposit panel (#12388, Wave F2): renders mobile-first QR + copy buttons + countdown while
// awaiting deposit; strictly withholds VietQR, Tingee pending paymentCollection, and bankNote once settled,
// proposed, partially collected, expired, or cancelled.
function PublicBookingDepositPanel({
  bookingStatus,
  deposit,
}: {
  bookingStatus: BookingStatus['status'];
  deposit: PublicBookingDeposit;
}) {
  const t = useTranslations('booking');
  const { locale } = useLocaleSetting();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [copyNote, setCopyNote] = useState('');

  const expiresMs = deposit.expiresAt ? Date.parse(deposit.expiresAt) : NaN;
  const remainingMs = Number.isFinite(expiresMs) ? Math.max(0, expiresMs - nowMs) : 0;
  const timerActive = bookingStatus === 'awaiting_deposit' && deposit.status === 'pending' && remainingMs > 0;

  useEffect(() => {
    if (!timerActive) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [timerActive]);

  const handleCopy = async (value: string, key: 'copiedAccount' | 'copiedAmount' | 'copiedCode') => {
    const ok = await copyTextToClipboard(value);
    setCopyNote(ok ? t(`deposit.${key}`) : t('deposit.copyFailed'));
  };

  const currency = deposit.currency || 'VND';
  const amountLabel = deposit.amount ? formatMoney(deposit.amount, locale, currency) : '';
  const isPaid = deposit.status === 'paid';
  const isLateReceived = deposit.status === 'late_received';
  const isRefundMarked = deposit.status === 'refund_marked';
  const hasPartial = deposit.hasPartialCollection === true;
  const isExpired =
    !isLateReceived &&
    !isRefundMarked &&
    (bookingStatus === 'deposit_expired' ||
      deposit.status === 'expired' ||
      (!hasPartial && bookingStatus === 'awaiting_deposit' && deposit.status === 'pending' && Number.isFinite(expiresMs) && remainingMs <= 0));
  const isProposedOrPaidIntent =
    !isPaid &&
    !isLateReceived &&
    !isRefundMarked &&
    !isExpired &&
    bookingStatus === 'awaiting_deposit' &&
    (deposit.status === 'proposed' || deposit.paymentCollection?.status === 'paid');
  const isPartialOnly = !isPaid && !isLateReceived && !isRefundMarked && !isExpired && bookingStatus === 'awaiting_deposit' && !isProposedOrPaidIntent && hasPartial;
  const isAwaitingConfirm = isProposedOrPaidIntent;

  const canPay = bookingStatus === 'awaiting_deposit' && deposit.status === 'pending' && !isExpired && !isAwaitingConfirm && !hasPartial && !isLateReceived && !isRefundMarked;
  const pc = canPay ? deposit.paymentCollection : null;
  const pcQrSvg = pc && pc.status === 'pending' && pc.qrData ? safeQrSvgPath(pc.qrData, 2) : null;
  const pcPayUrl = pc && pc.status === 'pending' && isSafeHttpsUrl(pc.paymentUrl) ? pc.paymentUrl : null;
  const showPc = Boolean(canPay && pc && pc.status === 'pending' && (pcQrSvg?.ok || pcPayUrl));
  const vietQr = canPay ? deposit.vietQr : null;
  const vietQrSvg = vietQr && vietQr.status === 'pending' && vietQr.qrData ? safeQrSvgPath(vietQr.qrData, 2) : null;
  const showVietQr = Boolean(canPay && !showPc && vietQr && vietQr.status === 'pending' && vietQrSvg?.ok);
  const showBankFallback = Boolean(canPay && !showPc && !showVietQr && (deposit.bankNote || deposit.paymentCode));
  const plainAmount = deposit.amount ? deposit.amount.replace(/\.0+$/, '') : null;

  return (
    <section
      className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
      aria-label={t('deposit.title')}
      data-testid="public-booking-deposit-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">{t('deposit.title')}</h2>
          <Badge
            variant={isPaid ? 'success' : isExpired || isRefundMarked ? 'outline' : 'warning'}
            data-testid="public-booking-deposit-status"
          >
            {isPaid
              ? t('deposit.statusPaid')
              : isLateReceived
                ? t('deposit.statusLateReceived')
                : isRefundMarked
                  ? t('deposit.statusRefundMarked')
                  : isExpired
                    ? t('deposit.statusExpired')
                    : isPartialOnly
                      ? t('deposit.statusPartial')
                      : isAwaitingConfirm
                        ? t('deposit.statusProposed')
                        : t('deposit.statusPending')}
          </Badge>
        </div>
        {amountLabel && (
          <span className="text-base font-semibold tabular-nums text-foreground" data-testid="public-booking-deposit-amount">
            {amountLabel}
          </span>
        )}
      </div>

      {timerActive && (
        <p className="text-xs font-medium text-muted-foreground tabular-nums" data-testid="public-booking-deposit-countdown">
          {t('deposit.holdCountdown', { time: formatCountdown(remainingMs) })}
        </p>
      )}

      {isPaid && (
        <p className="text-sm text-foreground" role="status" data-testid="public-booking-deposit-paid">
          {t('deposit.paidMessage')}
        </p>
      )}

      {isAwaitingConfirm && (
        <p className="text-sm text-foreground" role="status" data-testid="public-booking-deposit-awaiting-confirm">
          {t('deposit.proposedMessage')}
        </p>
      )}

      {isPartialOnly && (
        <p className="text-sm text-foreground" role="status" data-testid="public-booking-deposit-partial">
          {t('deposit.partialMessage')}
        </p>
      )}

      {isLateReceived && (
        <p className="text-sm text-foreground" role="status" data-testid="public-booking-deposit-late-received">
          {t('deposit.lateReceivedMessage')}
        </p>
      )}

      {isRefundMarked && (
        <p className="text-sm text-foreground" role="status" data-testid="public-booking-deposit-refund-marked">
          {t('deposit.refundMarkedMessage')}
        </p>
      )}

      {isExpired && (
        <p className="text-sm text-muted-foreground" role="alert" data-testid="public-booking-deposit-expired">
          {t('deposit.expiredMessage')}
        </p>
      )}

      {canPay && (
        <div className="space-y-3" data-testid="public-booking-deposit-pay">
          <p className="text-xs text-muted-foreground">{t('deposit.payHint')}</p>

          {showPc && pc && (
            <div className="flex flex-col items-center gap-3 rounded-lg border border-border bg-background p-4 sm:flex-row sm:items-start" data-testid="public-booking-deposit-tingee">
              {pcQrSvg && pcQrSvg.ok && (
                <div className="w-fit rounded-md border border-border bg-image-surface p-2 text-foreground dark:text-background">
                  <svg viewBox={pcQrSvg.viewBox} className="h-44 w-44" role="img" aria-label={t('deposit.qrAria')} shapeRendering="crispEdges">
                    <path d={pcQrSvg.d} fill="currentColor" />
                  </svg>
                </div>
              )}
              <div className="w-full space-y-2 text-xs">
                {pc.bankCode && (
                  <p className="text-muted-foreground">
                    {t('deposit.bankLabel')}: <span className="font-medium text-foreground">{pc.bankCode}</span>
                  </p>
                )}
                {pc.virtualAccountNumber && (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-sm font-medium text-foreground">{pc.virtualAccountNumber}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => void handleCopy(pc.virtualAccountNumber as string, 'copiedAccount')}
                      data-testid="public-deposit-copy-account"
                    >
                      {t('deposit.copyAccount')}
                    </Button>
                  </div>
                )}
                {pcPayUrl && (
                  <a
                    href={pcPayUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`inline-flex items-center font-medium text-link underline ${PHONE_TARGET}`}
                  >
                    {t('deposit.openPayLink')}
                  </a>
                )}
              </div>
            </div>
          )}

          {showVietQr && vietQr && vietQrSvg && vietQrSvg.ok && (
            <div className="flex flex-col items-center gap-3 rounded-lg border border-border bg-background p-4 sm:flex-row sm:items-start" data-testid="public-booking-deposit-vietqr">
              <div className="w-fit rounded-md border border-border bg-image-surface p-2 text-foreground dark:text-background">
                <svg viewBox={vietQrSvg.viewBox} className="h-44 w-44" role="img" aria-label={t('deposit.qrAria')} shapeRendering="crispEdges">
                  <path d={vietQrSvg.d} fill="currentColor" />
                </svg>
              </div>
              <div className="w-full space-y-2 text-xs">
                {vietQr.bankCode && (
                  <p className="text-muted-foreground">
                    {t('deposit.bankLabel')}: <span className="font-medium text-foreground">{vietQr.bankCode}</span>
                  </p>
                )}
                {vietQr.accountNumber && (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-sm font-medium text-foreground">{vietQr.accountNumber}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => void handleCopy(vietQr.accountNumber as string, 'copiedAccount')}
                      data-testid="public-deposit-copy-account"
                    >
                      {t('deposit.copyAccount')}
                    </Button>
                  </div>
                )}
              </div>
            </div>
          )}

          {showBankFallback && deposit.bankNote && (
            <div className="whitespace-pre-line rounded-lg border border-border bg-background p-3 text-xs text-foreground" data-testid="public-booking-deposit-bank-note">
              {deposit.bankNote}
            </div>
          )}

          <div className="grid gap-2 sm:grid-cols-2">
            {plainAmount && (
              <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2 text-xs">
                <div className="min-w-0">
                  <p className="text-muted-foreground">{t('deposit.amountLabel')}</p>
                  <p className="font-semibold tabular-nums text-foreground">{amountLabel}</p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => void handleCopy(plainAmount, 'copiedAmount')}
                  data-testid="public-deposit-copy-amount"
                >
                  {t('deposit.copyAmount')}
                </Button>
              </div>
            )}
            {deposit.paymentCode && (
              <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2 text-xs">
                <div className="min-w-0">
                  <p className="text-muted-foreground">{t('deposit.memoLabel')}</p>
                  <p className="font-mono font-semibold text-foreground" data-testid="public-deposit-memo">
                    {deposit.paymentCode}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => void handleCopy(deposit.paymentCode as string, 'copiedCode')}
                  data-testid="public-deposit-copy-code"
                >
                  {t('deposit.copyCode')}
                </Button>
              </div>
            )}
          </div>

          {copyNote && (
            <p role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="public-deposit-copy-status">
              {copyNote}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

async function call<T>(path: string, init?: RequestInit): Promise<T | null> {
  const res = await fetch(apiUrl(path), { credentials: 'omit', referrerPolicy: 'no-referrer', ...init });
  if (res.status === 404) return null;
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as T;
}
const post = <T,>(path: string, body: unknown) => call<T>(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

// "Thứ Hai, 02/11/2026, 09:00 - 09:30" in the visitor's zone; a visitor outside Vietnam is told the offset, "(GMT+9)", never the zone's IANA name (#3646).
// `named: true` is for text that leaves the screen (a reply the host sends to a customer, whose own zone is not known): the offset is always said, "(GMT+7)".
export const whenOf = (s: Slot, zone: string, locale: Locale, { named = false }: { named?: boolean } = {}) => {
  const base = `${dayLabel(zonedDate(zone, Date.parse(s.start)), locale)}, ${timeIn(s.start, zone, locale)} - ${timeIn(s.end, zone, locale)}`;
  const offset = isVietnamZone(zone) && !named ? '' : zoneOffset(zone, Date.parse(s.start));
  return offset ? `${base} (${offset})` : base;
};

// An error in the page's own frame (#3646): what went wrong in the page's words and a "Tải lại" that asks again, not a bare red box.
function RetryError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const t = useTranslations('booking');
  return (
    <div className="space-y-2">
      <ErrorText>{errorMessage(error)}</ErrorText>
      <Button type="button" variant="outline" onClick={onRetry}>
        {t('reload')}
      </Button>
    </div>
  );
}

// A page-level error or "not found": the frame and the logo of the other states of the page.
function PublicMessage({ children }: { children: ReactNode }) {
  return (
    <main className="mx-auto max-w-2xl space-y-4 p-4 sm:p-6">
      <Logo />
      {children}
    </main>
  );
}

// While the week's free times load (DESIGN.md §5.3, #2005): a few days, each with a row of time buttons.
function SlotsSkeleton() {
  const t = useTranslations('common');
  return (
    <div aria-busy="true" className="space-y-3">
      <span className="sr-only">{t('loading')}</span>
      {[0, 1, 2].map((d) => (
        <div key={d} className="space-y-1.5">
          <Skeleton className="h-4 w-32" />
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-11 rounded-md" />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

// While a public booking page loads: the page's frame, its header (the org, the title, the length and place) and a card
// where the booking appears.
function PublicPageSkeleton() {
  return (
    <main className="mx-auto max-w-2xl space-y-4 p-4 sm:p-6">
      <div className="space-y-2">
        <Skeleton className="h-4 w-32" />
        <Skeleton className="h-6 w-64 max-w-full" />
        <Skeleton className="h-4 w-40" />
      </div>
      <CardSkeleton />
    </main>
  );
}

// A week of the type's free slots, with the weeks before and after; picking one calls onPick. The bookings screen
// (#1320) uses it for a host's move too. `zoneShown`: the page already names the zone and its offset now (the zone picker, #13817),
// so the week says its own offset only when the clocks change and it differs.
export function SlotPicker({ path, zone, zoneShown = false, onPick }: { path: string; zone: string; zoneShown?: boolean; onPick: (slot: Slot) => void }) {
  const t = useTranslations('booking');
  const { locale } = useLocaleSetting();
  const [week, setWeek] = useState(0);
  const [now] = useState(() => Date.now());
  const range = weekRange(now, week, zone);
  const page = useQuery({
    queryKey: ['booking-page', path, range.from, range.to],
    queryFn: () => call<Page>(`${path}?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`),
  });
  if (page.isLoading) return <SlotsSkeleton />;
  if (page.error) return <RetryError error={page.error} onRetry={() => void page.refetch()} />;
  const days = slotsByDay(page.data?.slots ?? [], zone);
  const offset = weekOffset(zone, range);
  const zoneSaid = zoneShown ? offset === zoneOffset(zone, now) : isVietnamZone(zone);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* The zone is named only to a visitor outside Vietnam, whose times differ from the host's; by place and offset, never by IANA name (#3646). */}
        {zoneSaid ? <span /> : <p className="text-sm text-muted-foreground">{t(zoneShown ? 'zoneWeek' : 'zone', { place: zonePlace(zone), offset })}</p>}
        <div className="flex gap-2">
          <Button type="button" variant="outline" className="h-11 px-4" disabled={week === 0} onClick={() => setWeek((w) => w - 1)}>
            {t('previousWeek')}
          </Button>
          <Button type="button" variant="outline" className="h-11 px-4" disabled={week >= 8} onClick={() => setWeek((w) => w + 1)}>
            {t('nextWeek')}
          </Button>
        </div>
      </div>
      {days.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('noSlots')}</p>
      ) : (
        <ul className="space-y-3">
          {days.map((d) => (
            <li key={d.date}>
              <p className="text-sm font-medium text-foreground">{dayLabel(d.date, locale)}</p>
              <div className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-4">
                {d.slots.map((s) => (
                  <Button key={s.start} type="button" variant="outline" className="h-11 w-full" aria-label={`${timeIn(s.start, zone, locale)}, ${dayLabel(d.date, locale)}`} onClick={() => onPick(s)}>
                    {timeIn(s.start, zone, locale)}
                  </Button>
                ))}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Followed({ path, token, when, onAgain }: { path: string; token: string; when: string; onAgain: () => void }) {
  const t = useTranslations('booking');
  const [since] = useState(() => Date.now());
  const status = useQuery({
    queryKey: ['booking-status', path, token],
    queryFn: () => post<BookingStatus>(path, { token }),
    refetchInterval: (q) => {
      const data = q.state.data;
      if (!data) return false;
      if (data.status === 'pending' && Date.now() - since < POLL_FOR_MS) return POLL_MS;
      if (data.status === 'awaiting_deposit') {
        const exp = data.deposit?.expiresAt ? Date.parse(data.deposit.expiresAt) : NaN;
        // Keep polling for up to 6 minutes past local expiry so the 5-minute expiry sweep or a late-arriving
        // payment match updates the page automatically without stranding the visitor.
        if (!Number.isFinite(exp) || exp + 6 * 60_000 > Date.now() || data.deposit?.status === 'proposed') {
          return DEPOSIT_POLL_MS;
        }
      }
      return false;
    },
  });
  const s = status.data;
  if (status.error) return <RetryError error={status.error} onRetry={() => void status.refetch()} />;
  // The API no longer knows the request (another page's token, or data erased): say so rather than wait.
  if (s === null) return <ErrorText>{t('requestNotFound')}</ErrorText>;
  if (!s || s.status === 'pending') {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        {Date.now() - since < POLL_FOR_MS ? t('waiting') : t('late')}
      </p>
    );
  }
  if (s.status === 'awaiting_deposit') {
    return (
      <div className="space-y-3" role="status">
        <div className="space-y-1">
          <p className="font-medium text-foreground">{t('deposit.slotHeldTitle')}</p>
          <p className="text-sm text-muted-foreground">{t('confirmedAt', { when })}</p>
        </div>
        {s.deposit && <PublicBookingDepositPanel bookingStatus={s.status} deposit={s.deposit} />}
      </div>
    );
  }
  if (s.status === 'deposit_expired' || s.status === 'cancelled') {
    const hasLatePayment = s.deposit?.status === 'late_received' || s.deposit?.status === 'refund_marked';
    return (
      <div className="space-y-3" role={hasLatePayment ? 'status' : 'alert'}>
        {hasLatePayment && s.deposit ? (
          <PublicBookingDepositPanel bookingStatus={s.status} deposit={s.deposit} />
        ) : (
          <p className="text-sm text-foreground">{s.status === 'cancelled' ? t('manage.isCancelled') : t('deposit.expiredMessage')}</p>
        )}
        <Button type="button" variant="outline" size="sm" className={PHONE_TARGET} onClick={onAgain}>
          {t('pickAnother')}
        </Button>
      </div>
    );
  }
  if (s.status === 'confirmed') {
    return (
      <div className="space-y-3" role="status">
        <div className="space-y-1">
          <p className="font-medium text-foreground">{t('confirmed')}</p>
          <p className="text-sm text-muted-foreground">{t('confirmedAt', { when })}</p>
        </div>
        {s.deposit && s.deposit.status === 'paid' && <PublicBookingDepositPanel bookingStatus={s.status} deposit={s.deposit} />}
      </div>
    );
  }
  return (
    <div className="space-y-2" role="alert">
      <p className="text-sm text-foreground">{s.refusal === 'taken' ? t('taken') : t('unavailable')}</p>
      <Button type="button" variant="outline" size="sm" onClick={onAgain}>
        {t('pickAnother')}
      </Button>
    </div>
  );
}

// A booking opened from a link in its mails: cancel it, or move it to another free slot of the type.
function Manage({ path, token, zone, named, zonePicker }: { path: string; token: string; zone: string; named: boolean; zonePicker: ReactNode }) {
  const t = useTranslations('booking');
  const { locale } = useLocaleSetting();
  const [mode, setMode] = useState<'view' | 'cancel' | 'move'>('view');
  const [asked, setAsked] = useState<string | null>(null);
  const [since, setSince] = useState(0);
  const view = useQuery({
    queryKey: ['booking-manage', path, token],
    queryFn: () => post<BookingManage>(path, { manage: token }),
    refetchInterval: (q) => {
      if (asked && q.state.data?.requestId === asked && q.state.data?.outcome === null && Date.now() - since < POLL_FOR_MS) {
        return POLL_MS;
      }
      if (q.state.data?.status === 'awaiting_deposit') {
        const exp = q.state.data.deposit?.expiresAt ? Date.parse(q.state.data.deposit.expiresAt) : NaN;
        if (!Number.isFinite(exp) || exp + 6 * 60_000 > Date.now() || q.state.data.deposit?.status === 'proposed') {
          return DEPOSIT_POLL_MS;
        }
      }
      return false;
    },
  });
  const ask = useMutation({
    mutationFn: (body: Record<string, unknown>) => post<{ requestId: string }>(path, { manage: token, ...body }),
    onSuccess: (r) => {
      setAsked(r?.requestId ?? null);
      setSince(Date.now());
      setMode('view');
      void view.refetch();
    },
  });
  useEffect(() => {
    document.title = view.data ? `${view.data.eventType.title} · ${view.data.orgName}` : t('title');
  }, [view.data, t]);

  if (view.isLoading) return <PublicPageSkeleton />;
  if (view.error) {
    return (
      <PublicMessage>
        <RetryError error={view.error} onRetry={() => void view.refetch()} />
      </PublicMessage>
    );
  }
  const b = view.data;
  if (!b) {
    return (
      <PublicMessage>
        <p className="text-sm text-muted-foreground">{t('manage.notFound')}</p>
      </PublicMessage>
    );
  }
  const when = whenOf({ start: b.startsAt, end: b.endsAt }, zone, locale, { named });
  const waiting = asked !== null && b.requestId === asked && b.outcome === null;
  const answered = asked !== null && b.requestId === asked ? b.outcome : null;
  let body;
  if (waiting) {
    body = (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        {Date.now() - since < POLL_FOR_MS ? t('manage.working') : t('late')}
      </p>
    );
  } else if (answered === 'cancelled') {
    body = (
      <p className="text-sm text-foreground" role="status">
        {t('manage.cancelled')}
      </p>
    );
  } else if (answered === 'moved') {
    body = (
      <p className="text-sm text-foreground" role="status">
        {t('manage.moved', { when })}
      </p>
    );
  } else if (b.status === 'cancelled') {
    body = <p className="text-sm text-muted-foreground">{t('manage.isCancelled')}</p>;
  } else if (b.status === 'deposit_expired') {
    body =
      b.deposit && (b.deposit.status === 'late_received' || b.deposit.status === 'refund_marked') ? null : (
        <p className="text-sm text-muted-foreground">{t('deposit.expiredMessage')}</p>
      );
  } else if (b.status === 'awaiting_deposit') {
    body = <p className="text-sm text-muted-foreground">{t('deposit.slotHeldTitle')}</p>;
  } else if (!b.usable) {
    body = <p className="text-sm text-muted-foreground">{t('manage.used')}</p>;
  } else if (mode === 'cancel') {
    body = (
      <div className="space-y-2">
        <p className="text-sm text-foreground">{t('manage.cancelConfirm')}</p>
        <div className="flex gap-2">
          <Button loading={ask.isPending} type="button" variant="destructive" onClick={() => ask.mutate({ action: 'cancel' })}>
            {t('manage.cancelYes')}
          </Button>
          <Button type="button" variant="ghost" onClick={() => setMode('view')}>
            {t('manage.keep')}
          </Button>
        </div>
      </div>
    );
  } else if (mode === 'move') {
    body = (
      <div className="space-y-3">
        <p className="text-sm text-foreground">{t('manage.movePick')}</p>
        <SlotPicker path={path} zone={zone} zoneShown onPick={(s) => !ask.isPending && ask.mutate({ action: 'move', startsAt: s.start })} />
        <Button type="button" variant="ghost" onClick={() => setMode('view')}>
          {t('manage.keep')}
        </Button>
      </div>
    );
  } else {
    const canMove = b.eventType.active && b.status === 'confirmed';
    const canCancel = b.status === 'confirmed';
    body = (
      <div className="space-y-2">
        {answered === 'taken' || answered === 'unavailable' ? (
          <p className="text-sm text-foreground" role="alert">
            {answered === 'taken' ? t('taken') : t('unavailable')}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {canMove ? (
            <Button type="button" variant="outline" className={PHONE_TARGET} onClick={() => setMode('move')}>
              {t('manage.move')}
            </Button>
          ) : null}
          {canCancel ? (
            <Button type="button" variant="outline" className={PHONE_TARGET} onClick={() => setMode('cancel')}>
              {t('manage.cancel')}
            </Button>
          ) : null}
        </div>
        {b.status === 'confirmed' && !b.eventType.active ? <p className="text-sm text-muted-foreground">{t('manage.noMove')}</p> : null}
      </div>
    );
  }
  return (
    <main className="mx-auto max-w-2xl space-y-4 p-4 sm:p-6">
      <header>
        <p className="text-sm text-muted-foreground">{b.orgName}</p>
        <h1 className="text-xl font-semibold text-foreground">{b.eventType.title}</h1>
        <p className="text-sm text-muted-foreground">
          {t('minutes', { count: String(b.eventType.durationMin) })} · {t(`locations.${b.eventType.locationKind}`)}
        </p>
      </header>
      <Card className="block space-y-3 p-4">
        <p className="text-sm font-medium text-foreground">{t('manage.title')}</p>
        <p className="text-sm text-foreground">{t('manage.when', { when })}</p>
        {zonePicker}
        {b.deposit && b.deposit.status !== 'none' && (
          <PublicBookingDepositPanel bookingStatus={b.status} deposit={b.deposit} />
        )}
        {body}
        {ask.error && <ErrorText>{errorMessage(ask.error)}</ErrorText>}
      </Card>
    </main>
  );
}

export function BookingPage({ org, type }: { org: string; type: string }) {
  const path = `/api/booking/${encodeURIComponent(org)}/${encodeURIComponent(type)}`;
  const [detected] = useState(visitorTimeZone);
  const [zone, setZone] = useState(detected);
  const [now] = useState(() => Date.now());
  const zonePicker = (disabled = false) => <BookingZonePicker zone={zone} detected={detected} now={now} disabled={disabled} onChange={setZone} />;
  // Vietnam's offset is left unsaid to a visitor there; one who chose Vietnam from elsewhere is told it.
  const named = zone !== detected;
  // The manage token is read once and kept in memory; the address bar loses it, so it is not left on screen.
  const [manage] = useState(() => manageTokenOf(window.location.hash));
  useEffect(() => {
    if (manage) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
  }, [manage]);
  if (manage) return <Manage path={path} token={manage} zone={zone} named={named} zonePicker={zonePicker()} />;
  return <Book path={path} zone={zone} named={named} zonePicker={zonePicker} />;
}

// Cloudflare Turnstile's widget (#1353), when the deployment sets a site key: it hands its token to onToken, and null
// when the token expires or the check fails. A new `round` renders a fresh widget (a token is good for one request).
function TurnstileWidget({ siteKey, round, onToken }: { siteKey: string; round: number; onToken: (token: string | null) => void }) {
  const t = useTranslations('booking');
  const box = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  // The latest callback, so a parent's new function never re-renders the widget.
  const handToken = useRef(onToken);
  handToken.current = onToken;
  useEffect(() => {
    let widget: string | null = null;
    let gone = false;
    handToken.current(null);
    loadTurnstile()
      .then((api) => {
        if (gone || !box.current) return;
        widget = api.render(box.current, {
          sitekey: siteKey,
          callback: (token) => handToken.current(token),
          'expired-callback': () => handToken.current(null),
          'error-callback': () => handToken.current(null),
        });
      })
      .catch(() => setFailed(true));
    return () => {
      gone = true;
      const api = (window as { turnstile?: { remove(id: string): void } }).turnstile;
      if (widget && api) api.remove(widget);
    };
  }, [siteKey, round]);
  return (
    <div>
      <div ref={box} />
      {failed && <ErrorText>{t('checkFailed')}</ErrorText>}
    </div>
  );
}

// The deal a "Đặt lịch" link of a deal names (#3103, #8250): `?deal=<signed-token>` (preferred) or legacy `?deal=<id>`.
// A malformed value is dropped here so a hand-edited link never stops a booking; the server verifies signed tokens
// (and gracefully downgrades legacy unsigned UUIDs to party_unverified = true).
const DEAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function dealTokenOf(search: string): string | null {
  const value = new URLSearchParams(search).get('deal');
  return value !== null && DEAL_BOOKING_TOKEN_RE.test(value) ? value : null;
}
export function dealIdOf(search: string): string | null {
  const id = new URLSearchParams(search).get('deal');
  return id !== null && DEAL_ID.test(id) ? id.toLowerCase() : null;
}

export function isPublicBookingZnsConsentVisible(page: Pick<Page, 'znsAvailable'> | null | undefined, phone: string): boolean {
  return page?.znsAvailable !== false && phone.trim().length > 0;
}

function Book({ path, zone, named, zonePicker }: { path: string; zone: string; named: boolean; zonePicker: (disabled?: boolean) => ReactNode }) {
  const queryClient = useQueryClient();
  const t = useTranslations('booking');
  const { locale } = useLocaleSetting();
  const [dealToken] = useState(() => (typeof window === 'undefined' ? null : dealTokenOf(window.location.search)));
  const [dealId] = useState(() => (typeof window === 'undefined' || dealToken ? null : dealIdOf(window.location.search)));
  const [utm] = useState(() =>
    typeof window === 'undefined'
      ? null
      : extractUtmFromUrl(window.location.href, typeof document === 'undefined' ? null : document.referrer),
  );
  // The page itself (its title, its owner) is read once, for the first week in the zone the visitor came with: picking another zone
  // reads only that zone's slots, so the page, the open form and the zone picker stay in place (#13817).
  const [range] = useState(() => weekRange(Date.now(), 0, zone));
  const [slot, setSlot] = useState<Slot | null>(null);
  const [form, setForm] = useState({ name: '', email: '', phone: '', note: '', znsConsent: false });
  const [token, setToken] = useState<string | null>(null);
  const siteKey = getConfig().turnstileSiteKey ?? null;
  const [check, setCheck] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const page = useQuery({
    queryKey: ['booking-page', path, range.from, range.to],
    queryFn: () => call<Page>(`${path}?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`),
  });
  const request = useMutation({
    mutationFn: (body: unknown) => post<{ token: string }>(path, body),
    onSuccess: (r) => setToken(r?.token ?? null),
    // The widget's token was spent on this request: a fresh one for the next try.
    onError: () => setRound((n) => n + 1),
  });
  useEffect(() => {
    document.title = page.data ? `${page.data.eventType.title} · ${page.data.orgName}` : t('title');
  }, [page.data, t]);

  // The visitor's name and email are checked here, in the page's own words under each field, on leaving it and on submit
  // (DESIGN.md §4.2, #2004), not by the browser; the server checks again.
  const fields = useFieldErrors<'name' | 'email'>((field) => {
    if (field === 'name') return form.name.trim() ? null : t('nameRequired');
    return !form.email.trim() ? t('emailRequired') : isEmailAddress(form.email) ? null : t('emailInvalid');
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fields.checkAll(['name', 'email'])) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    if (!slot || request.isPending || (siteKey && !check)) return;
    request.mutate({
      startsAt: slot.start,
      name: form.name.trim(),
      email: form.email.trim(),
      phone: form.phone.trim() || null,
      note: form.note.trim() || null,
      timeZone: zone,
      ...(dealToken ? { dealToken } : dealId ? { dealId } : {}),
      ...(utm?.utmSource ? { utm_source: utm.utmSource } : {}),
      ...(utm?.utmMedium ? { utm_medium: utm.utmMedium } : {}),
      ...(utm?.utmCampaign ? { utm_campaign: utm.utmCampaign } : {}),
      ...(utm?.utmContent ? { utm_content: utm.utmContent } : {}),
      ...(utm?.referrerHost ? { referrer_host: utm.referrerHost } : {}),
      ...(utm?.clickId && utm?.clickIdKind ? { clickId: utm.clickId, clickIdKind: utm.clickIdKind } : {}),
      ...(isPublicBookingZnsConsentVisible(page.data, form.phone) && form.znsConsent
        ? { znsConsent: true, znsConsentVersion: BOOKING_ZNS_CONSENT_VERSION }
        : {}),
      ...(siteKey && check ? { turnstile: check } : {}),
    });
  };
  const again = () => {
    setToken(null);
    setSlot(null);
    request.reset();
    // Every week read so far, in any zone, may still offer the time that was just taken.
    void queryClient.invalidateQueries({ queryKey: ['booking-page', path] });
  };

  if (page.isLoading) return <PublicPageSkeleton />;
  if (page.error) {
    return (
      <PublicMessage>
        <RetryError error={page.error} onRetry={() => void page.refetch()} />
      </PublicMessage>
    );
  }
  if (!page.data) {
    return (
      <PublicMessage>
        <p className="text-sm text-muted-foreground">{t('notFound')}</p>
      </PublicMessage>
    );
  }
  const { eventType, orgName } = page.data;
  const isGroupType = (eventType.maxAttendees ?? 1) > 1;
  const showZnsConsent = isPublicBookingZnsConsentVisible(page.data, form.phone);
  return (
    <main className="mx-auto max-w-2xl space-y-4 p-4 sm:p-6">
      <header>
        <p className="text-sm text-muted-foreground">{orgName}</p>
        <h1 className="text-xl font-semibold text-foreground">{eventType.title}</h1>
        <p className="text-sm text-muted-foreground">
          {t('minutes', { count: String(eventType.durationMin) })} · {t(`locations.${eventType.locationKind}`)}
          {isGroupType ? ` · ${t('groupSessions.maxSeatsSummary', { count: String(eventType.maxAttendees) })}` : ''}
        </p>
        {eventType.depositRequired && eventType.depositAmount && (
          <p className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="booking-page-deposit-notice">
            <Badge variant="warning">
              {t('deposit.requiredBadge', {
                amount: formatMoney(eventType.depositAmount, locale, eventType.depositCurrency || 'VND'),
              })}
            </Badge>
            {!isGroupType && eventType.depositHoldMinutes ? (
              <span>{t('deposit.holdMinutesNotice', { minutes: String(eventType.depositHoldMinutes) })}</span>
            ) : null}
          </p>
        )}
        {eventType.description && <p className="mt-2 whitespace-pre-line text-sm text-foreground">{eventType.description}</p>}
      </header>
      <Card className="block space-y-4 p-4">
        {/* Fixed once the request is sent: the booking and its mails keep the zone it was sent with. */}
        {token ? null : zonePicker(request.isPending)}
        {isGroupType ? (
          <GroupSessionBook
            path={path}
            zone={zone}
            named={named}
            sessions={page.data.sessions ?? []}
            siteKey={siteKey}
            onRefresh={() => void page.refetch()}
          />
        ) : token && slot ? (
          <Followed path={path} token={token} when={whenOf(slot, zone, locale, { named })} onAgain={again} />
        ) : slot ? (
          <form className="space-y-3" noValidate onSubmit={submit} aria-label={t('formTitle')}>
            <p className="text-sm text-foreground">{t('chosen', { when: whenOf(slot, zone, locale, { named }) })}</p>
            <div className="space-y-1">
              <Label htmlFor="booking-name">{t('name')}</Label>
              <Input
                {...fieldControl('booking-name', { error: Boolean(fields.of('name')) })}
                required
                maxLength={100}
                autoComplete="name"
                value={form.name}
                onChange={(e) => {
                  setForm({ ...form, name: e.target.value });
                  fields.edit('name');
                }}
                onBlur={(e) => fields.blur('name', e.target.value)}
              />
              <FieldError id="booking-name">{fields.of('name')}</FieldError>
            </div>
            <div className="space-y-1">
              <Label htmlFor="booking-email">{t('email')}</Label>
              <Input
                {...fieldControl('booking-email', { error: Boolean(fields.of('email')) })}
                required
                type="email"
                maxLength={254}
                autoComplete="email"
                value={form.email}
                onChange={(e) => {
                  setForm({ ...form, email: e.target.value });
                  fields.edit('email');
                }}
                onBlur={(e) => fields.blur('email', e.target.value)}
              />
              <FieldError id="booking-email">{fields.of('email')}</FieldError>
            </div>
            <div className="space-y-1">
              <Label htmlFor="booking-phone">{t('phone')}</Label>
              <Input id="booking-phone" type="tel" maxLength={30} autoComplete="tel" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
            </div>
            {showZnsConsent ? (
              <label htmlFor="booking-zns-consent" className="flex min-h-11 cursor-pointer items-start gap-2.5 text-sm text-muted-foreground">
                <Checkbox
                  id="booking-zns-consent"
                  className="mt-1"
                  checked={form.znsConsent}
                  onCheckedChange={(checked) => setForm({ ...form, znsConsent: checked === true })}
                />
                <span>{t('znsConsent')}</span>
              </label>
            ) : null}
            <div className="space-y-1">
              <Label htmlFor="booking-note">{t('note')}</Label>
              <Textarea id="booking-note" rows={3} maxLength={1000} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
            </div>
            {siteKey && <TurnstileWidget siteKey={siteKey} round={round} onToken={setCheck} />}
            <p className="text-xs text-muted-foreground">{t('calendarNotice')}</p>
            <div className="flex gap-2">
              <Button loading={request.isPending} type="submit" disabled={request.isPending || Boolean(siteKey && !check)}>
                {t('book')}
              </Button>
              <Button type="button" variant="ghost" onClick={() => setSlot(null)}>
                {t('back')}
              </Button>
            </div>
            {request.error && <ErrorText>{errorMessage(request.error)}</ErrorText>}
          </form>
        ) : (
          <SlotPicker path={path} zone={zone} zoneShown onPick={setSlot} />
        )}
      </Card>
      {page.data.testimonials && page.data.testimonials.length > 0 && (
        <section
          aria-labelledby="booking-testimonials-heading"
          className="space-y-3"
          data-testid="booking-verified-testimonials"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 id="booking-testimonials-heading" className="text-sm font-semibold text-foreground">
              {t('testimonials.heading')}
            </h2>
            <Badge variant="outline">{t('testimonials.verifiedBadge')}</Badge>
          </div>
          <ul className="grid gap-3 sm:grid-cols-2">
            {page.data.testimonials.map((item, idx) => (
              <li
                key={`${item.submittedAt}-${idx}`}
                className="space-y-2 rounded-xl border border-border bg-card p-4"
                data-testid="booking-testimonial-card"
              >
                <p
                  className="text-sm tracking-wider text-warning"
                  aria-label={t('testimonials.starsAria', { count: String(item.rating) })}
                >
                  {'★'.repeat(item.rating)}
                  {'☆'.repeat(5 - item.rating)}
                </p>
                {item.comment && (
                  <p className="text-sm whitespace-pre-line text-foreground">{item.comment}</p>
                )}
                <p className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{item.displayName}</span>
                  {' · '}
                  {t('testimonials.verifiedCustomer')}
                </p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}

// Public VietQR deposit card for a confirmed group session registration (#12628, Wave H2).
function PublicGroupSessionDepositPanel({
  deposit,
  sessionStatus,
  registrationStatus,
}: {
  deposit: PublicGroupSessionDeposit;
  sessionStatus: PublicGroupSessionStatusResult['sessionStatus'];
  registrationStatus: PublicGroupSessionStatusResult['status'];
}) {
  const t = useTranslations('booking');
  const { locale } = useLocaleSetting();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [copyNote, setCopyNote] = useState('');
  const currency = deposit.currency || 'VND';
  const amountLabel = deposit.amount ? formatMoney(deposit.amount, locale, currency) : '';
  const plainAmount = deposit.amount ? deposit.amount.replace(/\.0+$/, '') : null;

  const expiresMs = deposit.expiresAt ? Date.parse(deposit.expiresAt) : NaN;
  const remainingMs = Number.isFinite(expiresMs) ? Math.max(0, expiresMs - nowMs) : 0;
  const isPaid = deposit.status === 'paid';
  const isExpired =
    !isPaid &&
    deposit.status === 'pending' &&
    Number.isFinite(expiresMs) &&
    remainingMs <= 0;
  const canPay =
    sessionStatus === 'scheduled' &&
    (registrationStatus === 'confirmed' || registrationStatus === 'checked_in') &&
    deposit.status === 'pending' &&
    !isExpired;
  const timerActive = canPay && Number.isFinite(expiresMs) && remainingMs > 0;

  useEffect(() => {
    if (!timerActive) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [timerActive]);

  const vietQr = canPay ? deposit.vietQr : null;
  const vietQrSvg = vietQr && vietQr.status === 'pending' && vietQr.qrData ? safeQrSvgPath(vietQr.qrData, 2) : null;

  const handleCopy = async (value: string, key: 'copiedAccount' | 'copiedAmount' | 'copiedCode') => {
    const ok = await copyTextToClipboard(value);
    setCopyNote(ok ? t(`deposit.${key}`) : t('deposit.copyFailed'));
  };

  if (!isPaid && !canPay && !isExpired) return null;

  return (
    <section
      className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
      aria-label={t('deposit.title')}
      data-testid="public-group-session-deposit"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">{t('deposit.title')}</h2>
          <Badge variant={isPaid ? 'success' : isExpired ? 'outline' : 'warning'}>
            {isPaid
              ? t('deposit.statusPaid')
              : isExpired
                ? t('deposit.statusExpired')
                : t('deposit.statusPending')}
          </Badge>
        </div>
        {amountLabel && <span className="text-base font-semibold tabular-nums text-foreground">{amountLabel}</span>}
      </div>
      {timerActive && (
        <p className="text-xs font-medium text-muted-foreground tabular-nums" data-testid="public-group-session-deposit-countdown">
          {t('deposit.holdCountdown', { time: formatCountdown(remainingMs) })}
        </p>
      )}
      {isPaid && (
        <p className="text-sm text-foreground" role="status">
          {t('deposit.paidMessage')}
        </p>
      )}
      {canPay && (
        <div className="space-y-3">
          {vietQr && vietQrSvg && vietQrSvg.ok && (
            <div className="flex flex-col items-center gap-3 rounded-lg border border-border bg-background p-4 sm:flex-row sm:items-start">
              <div className="w-fit rounded-md border border-border bg-image-surface p-2 text-foreground dark:text-background">
                <svg viewBox={vietQrSvg.viewBox} className="h-44 w-44" role="img" aria-label={t('deposit.qrAria')} shapeRendering="crispEdges">
                  <path d={vietQrSvg.d} fill="currentColor" />
                </svg>
              </div>
              <div className="w-full space-y-2 text-xs">
                {vietQr.bankCode && (
                  <p className="text-muted-foreground">
                    {t('deposit.bankLabel')}: <span className="font-medium text-foreground">{vietQr.bankCode}</span>
                  </p>
                )}
                {vietQr.accountNumber && (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-sm font-medium text-foreground">{vietQr.accountNumber}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => void handleCopy(vietQr.accountNumber as string, 'copiedAccount')}
                    >
                      {t('deposit.copyAccount')}
                    </Button>
                  </div>
                )}
              </div>
            </div>
          )}
          {deposit.bankNote && !vietQrSvg?.ok && (
            <div className="whitespace-pre-line rounded-lg border border-border bg-background p-3 text-xs text-foreground">
              {deposit.bankNote}
            </div>
          )}
          <div className="grid gap-2 sm:grid-cols-2">
            {plainAmount && (
              <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2 text-xs">
                <div className="min-w-0">
                  <p className="text-muted-foreground">{t('deposit.amountLabel')}</p>
                  <p className="font-semibold tabular-nums text-foreground">{amountLabel}</p>
                </div>
                <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={() => void handleCopy(plainAmount, 'copiedAmount')}>
                  {t('deposit.copyAmount')}
                </Button>
              </div>
            )}
            {deposit.paymentCode && (
              <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2 text-xs">
                <div className="min-w-0">
                  <p className="text-muted-foreground">{t('deposit.memoLabel')}</p>
                  <p className="font-mono font-semibold text-foreground">{deposit.paymentCode}</p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => void handleCopy(deposit.paymentCode as string, 'copiedCode')}
                >
                  {t('deposit.copyCode')}
                </Button>
              </div>
            )}
          </div>
          {copyNote && (
            <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
              {copyNote}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

// Public group session picker, registration form, and self-service status/cancel view (#12628, Wave H2).
// Displays strictly remaining seat counts (remainingSeats/maxAttendees), never other attendees' PII.
const GROUP_WINDOW_DAYS = 30;
const GROUP_WINDOW_CHUNKS = 2;
const GROUP_MAX_WINDOW_INDEX = 5;

function GroupSessionBook({
  path,
  zone,
  named,
  sessions: initialSessions,
  siteKey,
  onRefresh,
}: {
  path: string;
  zone: string;
  named: boolean;
  sessions: readonly PublicGroupSession[];
  siteKey: string | null;
  onRefresh: () => void;
}) {
  const t = useTranslations('booking');
  const { locale } = useLocaleSetting();
  const storageKey = `ludy:gs:${path}`;
  const readStoredRegistrations = (): {
    activeSessionId: string | null;
    bySession: Record<string, PublicGroupSessionRegisterResult>;
  } => {
    try {
      const raw = typeof window !== 'undefined' ? window.sessionStorage.getItem(storageKey) : null;
      if (!raw) return { activeSessionId: null, bySession: {} };
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && 'bySession' in parsed) {
        const state = parsed as { activeSessionId?: string | null; bySession?: Record<string, PublicGroupSessionRegisterResult> };
        const bySession = state.bySession && typeof state.bySession === 'object' ? state.bySession : {};
        const activeSessionId = typeof state.activeSessionId === 'string' && bySession[state.activeSessionId] ? state.activeSessionId : null;
        return { activeSessionId, bySession };
      }
      if (parsed && typeof parsed === 'object' && 'sessionId' in parsed && 'token' in parsed) {
        const legacy = parsed as PublicGroupSessionRegisterResult;
        return { activeSessionId: legacy.sessionId, bySession: { [legacy.sessionId]: legacy } };
      }
      return { activeSessionId: null, bySession: {} };
    } catch {
      return { activeSessionId: null, bySession: {} };
    }
  };
  const persistRegistrations = (
    bySession: Record<string, PublicGroupSessionRegisterResult>,
    activeSessionId: string | null,
  ) => {
    try {
      window.sessionStorage.setItem(storageKey, JSON.stringify({ activeSessionId, bySession }));
    } catch {
      // Ignore storage errors in restricted browsing modes.
    }
  };
  const [now] = useState(() => Date.now());
  const [windowIndex, setWindowIndex] = useState(0);
  const [selected, setSelected] = useState<PublicGroupSession | null>(null);
  const [form, setForm] = useState({ name: '', email: '', phone: '', note: '' });
  const [check, setCheck] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const [savedBySession, setSavedBySession] = useState<Record<string, PublicGroupSessionRegisterResult>>(
    () => readStoredRegistrations().bySession,
  );
  const [registered, setRegistered] = useState<PublicGroupSessionRegisterResult | null>(() => {
    const initial = readStoredRegistrations();
    return initial.activeSessionId ? (initial.bySession[initial.activeSessionId] ?? null) : null;
  });

  // Fetch successive 30-day windows (strictly within the API's 31-day cap) so classes scheduled
  // more than 7 days out are immediately visible and visitors can browse further ahead.
  const sessionsQuery = useQuery({
    queryKey: ['public-group-sessions', path, windowIndex],
    queryFn: async (): Promise<PublicGroupSession[]> => {
      const dayMs = 86_400_000;
      const baseMs = now + windowIndex * GROUP_WINDOW_CHUNKS * GROUP_WINDOW_DAYS * dayMs;
      const chunks = Array.from({ length: GROUP_WINDOW_CHUNKS }, (_, idx) => {
        const from = new Date(baseMs + idx * GROUP_WINDOW_DAYS * dayMs).toISOString();
        const to = new Date(baseMs + (idx + 1) * GROUP_WINDOW_DAYS * dayMs).toISOString();
        return call<Page>(`${path}?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
      });
      const pages = await Promise.all(chunks);
      const seen = new Map<string, PublicGroupSession>();
      for (const p of pages) {
        for (const s of p?.sessions ?? []) {
          seen.set(s.id, s);
        }
      }
      return [...seen.values()].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
    },
  });
  const sessions = sessionsQuery.data ?? (windowIndex === 0 ? initialSessions : []);

  const fields = useFieldErrors<'name' | 'email'>((field) => {
    if (field === 'name') return form.name.trim() ? null : t('nameRequired');
    return !form.email.trim() ? t('emailRequired') : isEmailAddress(form.email) ? null : t('emailInvalid');
  });

  const register = useMutation({
    mutationFn: (body: unknown) => post<PublicGroupSessionRegisterResult>(path, body),
    onSuccess: (res) => {
      if (res) {
        setRegistered(res);
        setSavedBySession((prev) => {
          const next = { ...prev, [res.sessionId]: res };
          persistRegistrations(next, res.sessionId);
          return next;
        });
        void sessionsQuery.refetch();
        onRefresh();
      }
    },
    onError: () => setRound((n) => n + 1),
  });

  const statusQuery = useQuery({
    queryKey: ['public-group-session-status', path, registered?.token ?? null],
    enabled: registered !== null,
    refetchOnMount: 'always',
    queryFn: () => post<PublicGroupSessionStatusResult>(path, { sessionToken: registered!.token }),
    refetchInterval: (q) => {
      const data = q.state.data;
      if (!data) return false;
      if (data.sessionStatus !== 'scheduled') return false;
      if (data.status !== 'confirmed') return false;
      if (data.deposit?.status !== 'pending') return false;
      const exp = data.deposit.expiresAt ? Date.parse(data.deposit.expiresAt) : NaN;
      if (Number.isFinite(exp) && exp <= Date.now()) return false;
      return 10_000;
    },
  });

  const liveStatus = statusQuery.data ?? null;

  const selfCancel = useMutation({
    mutationFn: (sessionToken: string) =>
      post<PublicGroupSessionCancelResult>(path, { sessionToken, action: 'cancel' }),
    onSuccess: () => {
      void statusQuery.refetch();
      void sessionsQuery.refetch();
      onRefresh();
    },
  });

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fields.checkAll(['name', 'email'])) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    if (!selected || register.isPending || (siteKey && !check)) return;
    register.mutate({
      sessionId: selected.id,
      name: form.name.trim(),
      email: form.email.trim(),
      phone: form.phone.trim() || null,
      note: form.note.trim() || null,
      ...(siteKey && check ? { turnstile: check } : {}),
    });
  };

  if (registered) {
    const activeSessionStatus = liveStatus?.sessionStatus ?? 'scheduled';
    const activeStatus = liveStatus?.status ?? registered.status;
    const activeTitle = liveStatus?.title ?? registered.title;
    const activeStartsAt = liveStatus?.startsAt ?? registered.startsAt;
    const activeEndsAt = liveStatus?.endsAt ?? registered.endsAt;
    const activeWaitlistPos = liveStatus ? liveStatus.waitlistPosition : registered.waitlistPosition;
    const activeDeposit = liveStatus ? liveStatus.deposit : registered.deposit;
    const activeLocationText =
      activeSessionStatus === 'cancelled'
        ? null
        : liveStatus
          ? liveStatus.locationText
          : registered.locationText;
    const when = whenOf({ start: activeStartsAt, end: activeEndsAt }, zone, locale, { named });
    const isSessionCancelled = activeSessionStatus === 'cancelled';
    const showDepositPanel =
      activeDeposit !== null &&
      (activeDeposit.status === 'paid' || (!isSessionCancelled && activeStatus !== 'cancelled'));
    return (
      <div className="space-y-4" data-testid="public-group-session-confirmed">
        <div className="space-y-1">
          <Badge
            variant={
              isSessionCancelled || activeStatus === 'cancelled'
                ? 'outline'
                : activeStatus === 'waitlisted'
                  ? 'warning'
                  : 'success'
            }
          >
            {isSessionCancelled
              ? t('groupSessions.sessionCancelled')
              : activeStatus === 'cancelled'
                ? t('groupSessions.statusCancelled')
                : activeStatus === 'waitlisted'
                  ? t('groupSessions.statusWaitlisted', { pos: String(activeWaitlistPos ?? 1) })
                  : t('groupSessions.statusConfirmed')}
          </Badge>
          <h2 className="text-base font-semibold text-foreground">{activeTitle}</h2>
          <p className="text-sm text-muted-foreground">{when}</p>
          {activeLocationText && <p className="text-xs text-muted-foreground">{activeLocationText}</p>}
        </div>
        {showDepositPanel && (
          <PublicGroupSessionDepositPanel
            deposit={activeDeposit}
            sessionStatus={activeSessionStatus}
            registrationStatus={activeStatus}
          />
        )}
        {(statusQuery.error || selfCancel.error) && <ErrorText>{errorMessage(statusQuery.error ?? selfCancel.error)}</ErrorText>}
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            loading={statusQuery.isFetching}
            onClick={() => void statusQuery.refetch()}
            data-testid="public-group-session-refresh-status"
          >
            {t('groupSessions.refreshStatus')}
          </Button>
          {!isSessionCancelled &&
            (activeStatus === 'confirmed' || activeStatus === 'waitlisted') &&
            Date.parse(activeStartsAt) > Date.now() && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={selfCancel.isPending}
              onClick={() => selfCancel.mutate(registered.token)}
              data-testid="public-group-session-self-cancel"
            >
              {t('groupSessions.cancelRegistration')}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className={PHONE_TARGET}
            onClick={() => {
              setRegistered(null);
              setSelected(null);
              register.reset();
              persistRegistrations(savedBySession, null);
              void sessionsQuery.refetch();
              onRefresh();
            }}
          >
            {t('groupSessions.registerAnother')}
          </Button>
        </div>
      </div>
    );
  }

  if (selected) {
    const when = whenOf({ start: selected.startsAt, end: selected.endsAt }, zone, locale, { named });
    const joinsWaitlist = selected.joinsWaitlist ?? (selected.isFull && selected.waitlistEnabled);
    return (
      <form className="space-y-3" noValidate onSubmit={handleSubmit} aria-label={t('formTitle')} data-testid="public-group-session-form">
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">{selected.title}</p>
          <p className="text-xs text-muted-foreground">
            {when} ·{' '}
            {joinsWaitlist
              ? t('groupSessions.waitlistNotice')
              : t('groupSessions.remainingSeats', {
                  remaining: String(selected.remainingSeats),
                  max: String(selected.maxAttendees),
                })}
          </p>
        </div>
        <div className="space-y-1">
          <Label htmlFor="gs-pub-name">{t('name')}</Label>
          <Input
            {...fieldControl('gs-pub-name', { error: Boolean(fields.of('name')) })}
            required
            maxLength={160}
            autoComplete="name"
            value={form.name}
            onChange={(e) => {
              setForm({ ...form, name: e.target.value });
              fields.edit('name');
            }}
            onBlur={(e) => fields.blur('name', e.target.value)}
          />
          <FieldError id="gs-pub-name">{fields.of('name')}</FieldError>
        </div>
        <div className="space-y-1">
          <Label htmlFor="gs-pub-email">{t('email')}</Label>
          <Input
            {...fieldControl('gs-pub-email', { error: Boolean(fields.of('email')) })}
            required
            type="email"
            maxLength={320}
            autoComplete="email"
            value={form.email}
            onChange={(e) => {
              setForm({ ...form, email: e.target.value });
              fields.edit('email');
            }}
            onBlur={(e) => fields.blur('email', e.target.value)}
          />
          <FieldError id="gs-pub-email">{fields.of('email')}</FieldError>
        </div>
        <div className="space-y-1">
          <Label htmlFor="gs-pub-phone">{t('phone')}</Label>
          <Input
            id="gs-pub-phone"
            type="tel"
            maxLength={40}
            autoComplete="tel"
            value={form.phone}
            onChange={(e) => setForm({ ...form, phone: e.target.value })}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="gs-pub-note">{t('note')}</Label>
          <Textarea
            id="gs-pub-note"
            rows={3}
            maxLength={1000}
            value={form.note}
            onChange={(e) => setForm({ ...form, note: e.target.value })}
          />
        </div>
        {siteKey && <TurnstileWidget siteKey={siteKey} round={round} onToken={setCheck} />}
        <div className="flex flex-wrap gap-2">
          <Button
            loading={register.isPending}
            type="submit"
            className={PHONE_TARGET}
            disabled={register.isPending || Boolean(siteKey && !check)}
            data-testid="public-group-session-submit"
          >
            {joinsWaitlist ? t('groupSessions.joinWaitlist') : t('groupSessions.registerSeat')}
          </Button>
          <Button type="button" variant="ghost" className={PHONE_TARGET} onClick={() => setSelected(null)}>
            {t('back')}
          </Button>
        </div>
        {register.error && <ErrorText>{errorMessage(register.error)}</ErrorText>}
      </form>
    );
  }

  return (
    <div className="space-y-3" data-testid="public-group-session-list">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-foreground">{t('groupSessions.pickSession')}</p>
        <div className="flex gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            disabled={windowIndex === 0}
            onClick={() => setWindowIndex((w) => Math.max(0, w - 1))}
            data-testid="public-group-session-prev-period"
          >
            {t('groupSessions.previousPeriod')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            disabled={windowIndex >= GROUP_MAX_WINDOW_INDEX}
            onClick={() => setWindowIndex((w) => Math.min(GROUP_MAX_WINDOW_INDEX, w + 1))}
            data-testid="public-group-session-next-period"
          >
            {t('groupSessions.nextPeriod')}
          </Button>
        </div>
      </div>
      {sessionsQuery.isLoading && sessions.length === 0 ? (
        <SlotsSkeleton />
      ) : sessionsQuery.error && sessions.length === 0 ? (
        <RetryError error={sessionsQuery.error} onRetry={() => void sessionsQuery.refetch()} />
      ) : sessions.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('groupSessions.noUpcomingSessions')}</p>
      ) : (
        <ul className="space-y-2">
          {sessions.map((s) => {
            const joinsWaitlist = s.joinsWaitlist ?? (s.isFull && s.waitlistEnabled);
            const canRegister = !s.isFull || s.waitlistEnabled;
            return (
              <li
                key={s.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-background p-3"
                data-testid="public-group-session-card"
              >
                <div className="min-w-0 space-y-1">
                  <p className="text-sm font-semibold text-foreground">{s.title}</p>
                  <p className="text-xs text-muted-foreground">
                    {whenOf({ start: s.startsAt, end: s.endsAt }, zone, locale, { named })}
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={s.isFull || joinsWaitlist ? 'warning' : 'success'}>
                      {s.isFull
                        ? s.waitlistEnabled
                          ? t('groupSessions.fullWaitlistBadge')
                          : t('groupSessions.fullClosedBadge')
                        : joinsWaitlist
                          ? t('groupSessions.fullWaitlistBadge')
                          : t('groupSessions.remainingSeats', {
                              remaining: String(s.remainingSeats),
                              max: String(s.maxAttendees),
                            })}
                    </Badge>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {savedBySession[s.id] && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => {
                        const saved = savedBySession[s.id];
                        if (!saved) return;
                        setRegistered(saved);
                        persistRegistrations(savedBySession, saved.sessionId);
                      }}
                      data-testid="public-group-session-reopen-saved"
                    >
                      {t('groupSessions.refreshStatus')}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    className={PHONE_TARGET}
                    disabled={!canRegister}
                    onClick={() => setSelected(s)}
                    data-testid="public-group-session-choose"
                  >
                    {joinsWaitlist ? t('groupSessions.joinWaitlist') : t('groupSessions.registerSeat')}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
