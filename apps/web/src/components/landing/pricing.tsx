// SPDX-License-Identifier: AGPL-3.0-only
import { Check } from 'lucide-react';
import { pricingForEdition } from '../../content/pricing';
import type { Dictionary } from '../../content/vi';
import { DOCS_URL, LEGAL_PAGES, PRIVACY_CONTACT_EMAIL } from '../../content/site';
import { appUrlsForEdition, type Edition } from '../../lib/edition';
import { CopyCommand } from './copy-command';
import { PricingTiers } from './pricing-tiers';
import { ButtonLink, Section, SectionHead } from './ui';

// Option A Ludy Cloud pricing (4 per-org flat platform tiers with Monthly/Annual -20% toggle,
// monthly operational AI coworker add-ons, top-ups, Founding SME Offer) plus Self-host Free Forever (AGPL-3.0).
export function Pricing({ dict, edition = 'vn' }: { dict: Dictionary; edition?: Edition }) {
  const pricing = pricingForEdition(dict.pricing, edition, dict.lang === 'en' ? 'en' : 'vi');
  const { platformStrip, billing, tiers, coworkers, topUps, founding, selfHost } = pricing;
  const { signUpUrl } = appUrlsForEdition(edition);
  const foundingHref = PRIVACY_CONTACT_EMAIL
    ? `mailto:${PRIVACY_CONTACT_EMAIL}?subject=Founding%20SME%20Offer`
    : LEGAL_PAGES.support.path;
  const comboHref = PRIVACY_CONTACT_EMAIL
    ? `mailto:${PRIVACY_CONTACT_EMAIL}?subject=Full%20AI%20Team%20Combo`
    : LEGAL_PAGES.support.path;

  return (
    <Section id="bang-gia" labelledBy="pricing-title" tinted>
      <SectionHead id="pricing-title" title={pricing.title} lead={pricing.lead} />

      <div className="mb-6 rounded-xl border border-line bg-surface p-4 sm:p-5">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-fg">{platformStrip.label}</p>
            <p className="mt-1 text-xs text-muted">{platformStrip.note}</p>
          </div>
          <ul className="flex flex-wrap gap-1.5">
            {platformStrip.apps.map((app) => (
              <li
                key={app}
                className="inline-flex items-center rounded-full border border-line bg-surface-2 px-2.5 py-1 text-xs font-medium text-fg"
              >
                {app}
              </li>
            ))}
          </ul>
        </div>
      </div>

      <PricingTiers billing={billing} tiers={tiers} signUpUrl={signUpUrl} />

      <div className="mt-8 rounded-xl border border-line bg-surface p-5 sm:p-7">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <h3 className="font-display text-xl font-semibold tracking-[-0.015em] text-fg">{coworkers.title}</h3>
          <span className="inline-flex w-fit items-center rounded-full bg-accent-soft px-3 py-1 text-xs font-semibold text-accent-ink">
            {coworkers.badge}
          </span>
        </div>
        <p className="mt-2 max-w-[78ch] text-sm text-muted">{coworkers.lead}</p>

        <div className="mt-5 grid gap-4 md:grid-cols-2 lg:grid-cols-4">
          {coworkers.items.map((worker) => (
            <div key={worker.key} className="flex min-w-0 flex-col rounded-xl border border-line bg-surface-2 p-5">
              <div className="flex items-baseline justify-between gap-2">
                <h4 className="text-base font-semibold text-fg">{worker.name}</h4>
                <span className="text-xs font-medium text-muted">{worker.domains}</span>
              </div>
              <div className="mt-3 flex flex-wrap items-baseline gap-1">
                <span className="font-display text-2xl font-semibold tracking-[-0.02em] text-fg">{worker.price}</span>
                <span className="text-xs text-muted">{worker.period}</span>
              </div>
              <p className="mt-2.5 text-sm text-muted">{worker.summary}</p>
            </div>
          ))}

          <div className="flex min-w-0 flex-col rounded-xl border-2 border-accent bg-surface p-5">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-base font-semibold text-fg">{coworkers.combo.name}</h4>
              <span className="inline-flex shrink-0 items-center rounded-full bg-ok-soft px-2.5 py-0.5 text-xs font-semibold text-ok">
                {coworkers.combo.badge}
              </span>
            </div>
            <p className="mt-1 text-xs font-medium text-muted">{coworkers.combo.members}</p>
            <div className="mt-3 flex flex-wrap items-baseline gap-1">
              <span className="font-display text-2xl font-semibold tracking-[-0.02em] text-fg">
                {coworkers.combo.price}
              </span>
              <span className="text-xs text-muted">{coworkers.combo.period}</span>
            </div>
            <p className="mt-2.5 text-sm text-muted">{coworkers.combo.summary}</p>
            <div className="mt-auto pt-4">
              <ButtonLink href={comboHref} className="min-h-11 w-full">
                {coworkers.combo.cta}
              </ButtonLink>
            </div>
          </div>
        </div>
      </div>

      <div className="mt-6 grid gap-5 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col rounded-xl border border-line bg-surface p-5 sm:p-6">
          <h3 className="text-base font-semibold text-fg">{topUps.title}</h3>
          <p className="mt-1 text-xs text-muted">{topUps.validity}</p>
          <dl className="mt-4 grid gap-3 sm:grid-cols-2">
            {topUps.items.map((item) => (
              <div key={item.label} className="min-w-0 rounded-lg border border-line bg-surface-2 p-3.5">
                <dt className="text-xs font-medium text-muted">{item.label}</dt>
                <dd className="mt-1 font-display text-base font-semibold text-fg">{item.price}</dd>
                <dd className="mt-1 text-xs text-muted">{item.note}</dd>
              </div>
            ))}
          </dl>
        </div>

        <div className="flex min-w-0 flex-col rounded-xl border-2 border-accent bg-surface p-5 sm:p-6">
          <span className="inline-flex w-fit items-center rounded-full bg-accent px-2.5 py-0.5 text-xs font-semibold text-accent-fg">
            {founding.badge}
          </span>
          <h3 className="mt-3 font-display text-xl font-semibold tracking-[-0.015em] text-fg">{founding.title}</h3>
          <p className="mt-2 text-sm text-muted">{founding.body}</p>
          <ul className="mt-4 flex flex-col gap-2 text-sm text-fg">
            {founding.perks.map((perk) => (
              <li key={perk} className="flex items-start gap-2">
                <Check className="mt-0.5 size-4 shrink-0 text-ok" strokeWidth={2.5} aria-hidden="true" />
                <span>{perk}</span>
              </li>
            ))}
          </ul>
          <div className="mt-auto pt-5">
            <ButtonLink href={foundingHref} className="min-h-11 w-full sm:w-auto">
              {founding.cta}
            </ButtonLink>
          </div>
        </div>
      </div>

      <div id="tu-host" className="mt-6 scroll-mt-24 rounded-xl border border-line bg-surface p-6 sm:p-7">
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:items-start">
          <div className="flex min-w-0 flex-col">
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
            <div className="mt-6">
              <ButtonLink href={DOCS_URL} variant="secondary" className="min-h-11 w-full sm:w-auto">
                {selfHost.cta}
              </ButtonLink>
            </div>
          </div>

          <div className="min-w-0">
            <CopyCommand
              command={selfHost.command}
              copy={selfHost.copy}
              copied={selfHost.copied}
              copyFail={selfHost.copyFail}
            />
            <p className="mt-2 text-xs text-muted">{selfHost.openHint}</p>
          </div>
        </div>
      </div>
    </Section>
  );
}
