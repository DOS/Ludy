// SPDX-License-Identifier: AGPL-3.0-only
// Dy's brief before a customer booking (#6512, from #4995). On a confirmed booking with a known contact that has not ended and starts within the next day, the host sees what Dy prepared: its words (a
// summary and 2 to 3 points, in the proposal style, only when Dy wrote them) and the facts, always: the contact's open deals and latest sent quote, the earlier bookings and the conversations this person may
// read, as counts with links. Only the host's own rules apply (the server reads every fact under them); nothing is sent to the customer. With the org's switch off, or no contact, nothing shows. With AI off,
// spent or refused the facts stand alone, and the state line says so.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import type { BookingItem, BookingPrep } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { buttonVariants } from '@ludy/ui/components/button';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { formatDate, formatDateTime, formatMoney } from '../lib/format.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

// The bookings that ask for a brief: the server prepares within 18 hours of the start, so a screen with many rows reads only the near ones.
const ASK_WITHIN_MS = 24 * 3_600_000;

export function BookingPrepBody({ prep, slug }: { prep: BookingPrep; slug: string }) {
  const t = useTranslations('bookings.prep');
  const { locale } = useLocaleSetting();
  if (prep.state === 'off') return null;
  if (prep.state === 'waiting') {
    return (
      <p className="mt-2 text-xs text-muted-foreground" data-testid="booking-prep-waiting">
        {t('waiting')}
      </p>
    );
  }
  const { openDeals, quote, pastBookings, conversations } = prep;
  const firstDeal = openDeals.items[0];
  return (
    <section className="mt-2 space-y-2 rounded-lg border border-border p-2 text-xs" aria-label={t('title')} data-testid="booking-prep">
      <p className="font-medium text-foreground">{t('title')}</p>
      <p className="text-muted-foreground" data-testid="booking-prep-state" data-state={prep.state}>
        {t(`state.${prep.state}`)}
        {prep.preparedAt !== null && ` ${t('preparedAt', { when: formatDateTime(prep.preparedAt, locale) })}`}
      </p>
      {prep.summary !== null && (
        <div className="space-y-1 rounded-lg border border-dashed border-proposal/60 p-2" data-testid="booking-prep-words">
          <Badge variant="proposal">{t('proposal')}</Badge>
          <p className="text-foreground" data-testid="booking-prep-summary">
            {prep.summary}
          </p>
          <p className="font-medium text-foreground">{t('pointsTitle')}</p>
          <ul className="list-disc space-y-0.5 pl-4 text-foreground" data-testid="booking-prep-points">
            {prep.points.map((point, i) => (
              <li key={i}>{point}</li>
            ))}
          </ul>
        </div>
      )}
      <div data-testid="booking-prep-facts">
        <p className="font-medium text-foreground">{t('factsTitle')}</p>
        <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
          <li>{openDeals.count === 0 ? t('noDeals') : t('deals', { count: openDeals.count })}</li>
          {openDeals.items.map((deal) => (
            <li key={deal.id} className="list-none">
              {deal.amount === null ? t('dealLine', { title: deal.title, stage: deal.stage }) : t('dealLineAmount', { title: deal.title, stage: deal.stage, amount: formatMoney(deal.amount, locale) })}
              {deal.expectedClose !== null && `, ${t('expectedClose', { date: formatDate(deal.expectedClose, locale) })}`}
            </li>
          ))}
          <li>
            {quote === null
              ? t('noQuote')
              : t('quote', { label: quote.label, total: formatMoney(quote.total, locale), status: quote.expired ? t('quoteExpired') : t(`quoteStatus.${quote.status}`), date: formatDate(quote.validUntil, locale) })}
          </li>
          <li data-testid="booking-prep-past">{t('pastBookings', { count: pastBookings.count, date: pastBookings.lastOn === null ? '' : formatDate(pastBookings.lastOn, locale) })}</li>
          <li data-testid="booking-prep-conversations">{t('conversations', { count: conversations.count, date: conversations.lastOn === null ? '' : formatDate(conversations.lastOn, locale) })}</li>
        </ul>
        <p className="mt-1 text-muted-foreground">{t('scopeNote')}</p>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {firstDeal && (
          <Link
            to="/$slug/deals/$dealId"
            params={{ slug, dealId: firstDeal.id }}
            search={{}}
            className={buttonVariants({ size: 'sm', variant: 'outline', className: PHONE_TARGET })}
            data-testid="booking-prep-open-deal"
          >
            {t('openDeal')}
          </Link>
        )}
        {quote && (
          <Link
            to="/$slug/deals/$dealId"
            params={{ slug, dealId: quote.dealId }}
            search={{ quote: quote.id, tab: 'quotes' }}
            className={buttonVariants({ size: 'sm', variant: 'outline', className: PHONE_TARGET })}
            data-testid="booking-prep-open-quote"
          >
            {t('openQuote')}
          </Link>
        )}
        {conversations.count > 0 && (
          <Link
            to="/$slug/inbox"
            params={{ slug }}
            search={{}}
            className={buttonVariants({ size: 'sm', variant: 'outline', className: PHONE_TARGET })}
            data-testid="booking-prep-open-inbox"
          >
            {t('openInbox')}
          </Link>
        )}
      </div>
    </section>
  );
}

// The card of one booking row. It asks only for a confirmed booking with a known contact that has not ended and starts within a day, and shows nothing while the answer is off, loading or failing: the
// brief is a help, never a gate on the row.
export function BookingPrepCard({ booking, slug }: { booking: BookingItem; slug: string }) {
  const ask = booking.status === 'confirmed' && booking.partyId !== null && !booking.partyUnverified && Date.parse(booking.endsAt) > Date.now() && Date.parse(booking.startsAt) - Date.now() <= ASK_WITHIN_MS;
  const prep = useQuery({ ...orpc.crm.bookings.prep.queryOptions({ input: { bookingId: booking.id } }), enabled: ask, retry: false, refetchOnWindowFocus: false });
  if (!ask || !prep.data) return null;
  return <BookingPrepBody prep={prep.data} slug={slug} />;
}
