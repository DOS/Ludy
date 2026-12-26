// SPDX-License-Identifier: AGPL-3.0-only
'use client';

import { Check } from 'lucide-react';
import { useState } from 'react';
import type { BillingCycle, PricingCopy, PricingTier } from '../../content/pricing';
import { ButtonLink } from './ui';

export function tierPriceForCycle(tier: PricingTier, cycle: BillingCycle): string {
  return cycle === 'annual' ? tier.annualPrice : tier.monthlyPrice;
}

export function PricingTiers({
  billing,
  tiers,
  signUpUrl,
  initialCycle = 'monthly',
}: {
  billing: PricingCopy['billing'];
  tiers: readonly PricingTier[];
  signUpUrl: string;
  initialCycle?: BillingCycle;
}) {
  const [cycle, setCycle] = useState<BillingCycle>(initialCycle);

  return (
    <div>
      <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div
          role="group"
          aria-label={billing.groupLabel}
          className="inline-flex w-full rounded-lg border border-line bg-surface p-1 sm:w-auto"
        >
          <button
            type="button"
            aria-pressed={cycle === 'monthly'}
            onClick={() => setCycle('monthly')}
            className={`inline-flex min-h-11 flex-1 items-center justify-center rounded-md px-4 py-2 text-sm font-medium transition-colors sm:flex-initial ${
              cycle === 'monthly' ? 'bg-accent text-accent-fg' : 'text-fg hover:bg-surface-2'
            }`}
          >
            {billing.monthly}
          </button>
          <button
            type="button"
            aria-pressed={cycle === 'annual'}
            onClick={() => setCycle('annual')}
            className={`inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-md px-4 py-2 text-sm font-medium transition-colors sm:flex-initial ${
              cycle === 'annual' ? 'bg-accent text-accent-fg' : 'text-fg hover:bg-surface-2'
            }`}
          >
            <span>{billing.annual}</span>
            <span
              className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold ${
                cycle === 'annual' ? 'bg-surface text-fg' : 'bg-ok-soft text-ok'
              }`}
            >
              {billing.saveBadge}
            </span>
          </button>
        </div>
        <p aria-live="polite" className="text-sm text-muted">
          {cycle === 'annual' ? billing.annualHint : billing.monthlyHint}
        </p>
      </div>

      <p className="mb-6 rounded-lg border border-line bg-surface px-4 py-3 text-sm text-fg">
        {billing.pilotNotice}
      </p>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {tiers.map((tier) => {
          const price = tierPriceForCycle(tier, cycle);
          return (
            <div
              key={tier.key}
              className={`flex min-w-0 flex-col rounded-xl bg-surface p-5 sm:p-6 ${
                tier.popular ? 'border-2 border-accent' : 'border border-line'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-base font-semibold text-fg">{tier.name}</h3>
                {tier.popular && tier.popularBadge ? (
                  <span className="inline-flex shrink-0 items-center rounded-full bg-accent px-2.5 py-0.5 text-xs font-semibold text-accent-fg">
                    {tier.popularBadge}
                  </span>
                ) : null}
              </div>
              <p className="mt-1 text-xs font-medium text-muted">{tier.users}</p>
              <div className="mt-4 flex flex-wrap items-baseline gap-1">
                <span className="font-display text-2xl font-semibold tracking-[-0.02em] text-fg tabular-nums sm:text-[1.75rem]">
                  {price}
                </span>
                <span className="text-xs text-muted">{tier.period}</span>
              </div>
              {cycle === 'annual' ? (
                <p className="mt-1 text-xs font-medium text-ok">{tier.annualNote}</p>
              ) : null}
              <p className="mt-3 text-sm text-muted">{tier.summary}</p>
              <ul className="mt-5 flex flex-col gap-2.5 text-sm text-fg">
                {tier.items.map((item) => (
                  <li key={item} className="flex items-start gap-2">
                    <Check className="mt-0.5 size-4 shrink-0 text-ok" strokeWidth={2.5} aria-hidden="true" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
              <div className="mt-auto pt-6">
                <ButtonLink
                  href={signUpUrl}
                  variant={tier.popular ? 'primary' : 'secondary'}
                  className="min-h-11 w-full"
                >
                  {tier.cta}
                </ButtonLink>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
