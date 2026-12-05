// SPDX-License-Identifier: AGPL-3.0-only
// An ad flight on the Social calendar (ads W5, issue #6491): the chip drawn on each day a campaign covers, beside the date notes. A plan (a draft, or a request waiting for
// approval) is dashed; a launch going or running is solid. The state is always in words, never colour alone, and a draft the AI coworker made says so. It links to the Campaigns
// screen, where the campaign is edited, approved and launched: the calendar changes nothing.
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { flightIsCoworkerDraft, flightIsPlan, type Flight } from '../lib/social-flights.ts';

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
