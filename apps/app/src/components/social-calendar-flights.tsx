// SPDX-License-Identifier: AGPL-3.0-only
// An ad flight on the Social calendar (ads W5, issue #6491): the chip drawn on each day a campaign covers, beside the date notes. A plan (a draft, or a request waiting for
// approval) is dashed; a launch going or running is solid. The state is always in words, never colour alone, and a draft the AI coworker made says so. It links to the Campaigns
// screen, where the campaign is edited, approved and launched: the calendar changes nothing.
// The day's dialog also lists the day's flights and offers the two ways to plan one from that day (W5 slice 2, issue #6575): a new plan that starts that day, and the
// AI coworker asked for a draft for it. Both only open the Campaigns screen; nothing is saved, approved or launched from the calendar.
import { Link } from '@tanstack/react-router';
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { buttonVariants } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { flightIsCoworkerDraft, flightIsPlan, type Flight } from '../lib/social-flights.ts';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';

export function FlightChip({ slug, flight }: { slug: string; flight: Flight }) {
  const t = useTranslations('social.calendarFlights');
  const f = useFormat();
  const state = flightIsCoworkerDraft(flight) ? t('state.aiDraft') : t(`state.${flight.state}`);
  const budget = flight.dailyBudget !== null && flight.currency !== null ? t('budget', { amount: f.money(flight.dailyBudget, flight.currency) }) : null;
  const period = t('period', { from: f.date(flight.startOn), to: f.date(flight.endOn) });
  const title = [t('ad', { name: flight.name }), state, period, budget].filter((s): s is string => s !== null).join(' · ');
  return (
    <Link
      to="/o/$slug/ads/campaigns"
      params={{ slug }}
      search={{ draft: flight.draftId }}
      title={title}
      aria-label={title}
      data-testid="calendar-flight"
      data-state={flight.state}
      className={cn(
        'block w-full truncate rounded-md border px-1.5 py-0.5 max-sm:py-1.5 text-left text-xs font-medium hover:ring-1 hover:ring-ring/60 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
        flightIsPlan(flight.state) ? 'border-dashed border-border bg-transparent text-muted-foreground' : 'border-label-purple/30 bg-label-purple/10 text-label-purple',
      )}
    >
      {flight.name} · {state}
    </Link>
  );
}

// One flight of the day in the day's dialog: its name linking to the draft, its state in words (the AI coworker's draft says so), the dates and the budget.
function FlightRow({ slug, flight }: { slug: string; flight: Flight }) {
  const t = useTranslations('social.calendarFlights');
  const f = useFormat();
  const mine = flightIsCoworkerDraft(flight);
  return (
    <ProposalSurface as="li" proposed={mine} data-testid="day-flight" data-state={flight.state} className="space-y-1 rounded-lg p-2.5">
      {/* The coworker's draft names who drafted it, as every AI surface does (DESIGN.md 5.6); it is a proposal until a person sends it. */}
      {mine && <CoworkerAttribution coworker="marketing" showRole={false} source={t('state.aiDraftSource')} tag="ai" />}
      <div className="flex min-w-0 flex-wrap items-baseline gap-2">
        <Link to="/o/$slug/ads/campaigns" params={{ slug }} search={{ draft: flight.draftId }} className="min-w-0 flex-1 truncate text-sm text-foreground hover:underline">
          {flight.name}
        </Link>
        {!mine && <Badge variant={flightIsPlan(flight.state) ? 'outline' : 'success'}>{t(`state.${flight.state}`)}</Badge>}
      </div>
      <p className="text-xs text-muted-foreground">
        {t('period', { from: f.date(flight.startOn), to: f.date(flight.endOn) })}
        {flight.dailyBudget !== null && flight.currency !== null ? ` · ${t('budget', { amount: f.money(flight.dailyBudget, flight.currency) })}` : ''}
      </p>
    </ProposalSurface>
  );
}

// The ads part of a day's dialog: the flights that cover the day, and (for a day not yet past) a new plan from that day and, with AI on, the AI coworker asked for a draft
// for it. A past day offers no plan: nothing is planned into the past, as for posts.
export function FlightDaySection({ slug, day, flights, past, aiOn }: { slug: string; day: string; flights: readonly Flight[]; past: boolean; aiOn: boolean }) {
  const t = useTranslations('social.calendarFlights');
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} data-testid="day-flights" className="space-y-2">
      <h4 id={headingId} className="text-xs font-medium text-muted-foreground">
        {t('dayTitle')}
      </h4>
      {flights.length === 0 ? (
        <p className="text-sm text-subtle-foreground">{t('dayNone')}</p>
      ) : (
        <ul className="space-y-2">
          {flights.map((fl) => (
            <FlightRow key={`${fl.draftId}:${fl.launchId ?? ''}`} slug={slug} flight={fl} />
          ))}
        </ul>
      )}
      {!past && (
        <div className="flex flex-wrap items-center gap-2">
          <Link to="/o/$slug/ads/campaigns" params={{ slug }} search={{ start: day }} data-testid="day-flight-new" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
            {t('dayPlan')}
          </Link>
          {aiOn && (
            <Link to="/o/$slug/ads/campaigns" params={{ slug }} search={{ start: day, ask: true }} data-testid="day-flight-ask" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
              {t('dayAsk')}
            </Link>
          )}
        </div>
      )}
    </section>
  );
}
