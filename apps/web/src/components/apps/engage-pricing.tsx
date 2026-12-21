// SPDX-License-Identifier: AGPL-3.0-only
// Transparent Engage Ads pricing section for /engage and /en/engage (#7748, ADR-0027).
// Pure Server Component using opaque semantic surface and accent tokens (zero client JS).
import { Check } from 'lucide-react';
import { DOCS_URL } from '../../content/site';
import { appUrlsForEdition, type Edition } from '../../lib/edition';
import { getRequestEdition } from '../../lib/request-edition';
import { ButtonLink, Section, SectionHead } from '../landing/ui';

export interface EngagePricingTier {
  label: string;
  value: string;
}

export interface EngagePricingCopy {
  id: string;
  title: string;
  lead: string;
  cloud: {
    name: string;
    badge: string;
    price: string;
    body: string;
    tiers: readonly EngagePricingTier[];
    items: readonly string[];
    cta: string;
  };
  selfHost: {
    name: string;
    tag: string;
    price: string;
    body: string;
    items: readonly string[];
    cta: string;
  };
  pilotNote: string;
}

export async function EngagePricing({ copy, edition }: { copy: EngagePricingCopy; edition?: Edition }) {
  const { cloud, selfHost } = copy;
  const { signUpUrl } = appUrlsForEdition(edition ?? (await getRequestEdition()));
  return (
    <Section id={copy.id} labelledBy="engage-pricing-title" tinted>
      <SectionHead id="engage-pricing-title" title={copy.title} lead={copy.lead} />
      <div className="grid gap-5 md:grid-cols-2">
        <div className="flex min-w-0 flex-col rounded-xl border-2 border-accent bg-surface p-6 sm:p-7">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-base font-semibold text-fg">{cloud.name}</h3>
            <span className="inline-flex items-center rounded-full bg-accent px-2.5 py-0.5 text-xs font-semibold text-accent-fg">
              {cloud.badge}
            </span>
          </div>
          <div className="mt-3 font-display text-3xl font-semibold tracking-[-0.02em] text-fg">{cloud.price}</div>
          <p className="mt-2 text-sm text-muted">{cloud.body}</p>
          <dl className="mt-5 grid gap-3 rounded-lg border border-line bg-surface-2 p-4 sm:grid-cols-3 md:grid-cols-1 lg:grid-cols-3">
            {cloud.tiers.map((tier) => (
              <div key={tier.label} className="min-w-0">
                <dt className="text-xs text-muted">{tier.label}</dt>
                <dd className="mt-1 font-display text-base font-semibold text-fg">{tier.value}</dd>
              </div>
            ))}
          </dl>
          <ul className="mt-5 flex flex-col gap-2.5 text-sm text-fg">
            {cloud.items.map((item) => (
              <li key={item} className="flex items-start gap-2.5">
                <Check className="mt-0.5 size-4 shrink-0 text-ok" strokeWidth={2.5} aria-hidden="true" />
                <span>{item}</span>
              </li>
            ))}
          </ul>
          <div className="mt-8 pt-6 md:mt-auto">
            <ButtonLink href={signUpUrl} className="min-h-11 w-full sm:w-auto">
              {cloud.cta}
            </ButtonLink>
          </div>
        </div>

        <div className="flex min-w-0 flex-col rounded-xl border border-line bg-surface p-6 sm:p-7">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-base font-semibold text-fg">{selfHost.name}</h3>
            <span className="inline-flex items-center rounded-full border border-line bg-surface-2 px-2.5 py-0.5 font-mono text-xs font-medium text-fg">
              {selfHost.tag}
            </span>
          </div>
          <div className="mt-3 font-display text-3xl font-semibold tracking-[-0.02em] text-fg">{selfHost.price}</div>
          <p className="mt-2 text-sm text-muted">{selfHost.body}</p>
          <ul className="mt-5 flex flex-col gap-2.5 text-sm text-fg">
            {selfHost.items.map((item) => (
              <li key={item} className="flex items-start gap-2.5">
                <Check className="mt-0.5 size-4 shrink-0 text-ok" strokeWidth={2.5} aria-hidden="true" />
                <span>{item}</span>
              </li>
            ))}
          </ul>
          <div className="mt-8 pt-6 md:mt-auto">
            <ButtonLink href={DOCS_URL} variant="secondary" className="min-h-11 w-full sm:w-auto">
              {selfHost.cta}
            </ButtonLink>
          </div>
        </div>
      </div>
      <p className="mt-5 max-w-[75ch] text-xs text-muted">{copy.pilotNote}</p>
    </Section>
  );
}
