// SPDX-License-Identifier: AGPL-3.0-only
import { ArrowDown, ArrowRight } from 'lucide-react';
import type { Dictionary } from '../../content/vi';
import { appUrlsForEdition, type Edition } from '../../lib/edition';
import { HeroTitle } from './hero-title';
import { OrgChart } from './org-chart';
import { ButtonLink } from './ui';

// Hero: compact single-viewport promise above the interactive AI org chart.
export function Hero({ dict, edition = 'vn' }: { dict: Dictionary; edition?: Edition }) {
  const { hero } = dict;
  const { signUpUrl } = appUrlsForEdition(edition);
  return (
    <section aria-labelledby="hero-title" className="scroll-reveal pt-3 pb-8 sm:pt-4 sm:pb-10 lg:pt-4 lg:pb-8">
      <div className="wrap">
        <div className="mx-auto max-w-[820px] text-center">
          <div className="mb-2 inline-flex items-center gap-2 rounded-full border border-line bg-surface px-3 py-0.5 text-xs font-medium text-muted">
            <span className="size-1.5 rounded-full bg-ok" aria-hidden="true" />
            <span>{hero.eyebrow}</span>
          </div>
          <HeroTitle prefix={hero.titlePrefix} words={hero.titleWords} />
          <p className="mt-1.5 font-display text-base font-medium text-muted sm:text-lg">{hero.tagline}</p>
          <div className="mt-3.5 flex flex-wrap items-center justify-center gap-3">
            <ButtonLink href={signUpUrl} className="min-h-11 px-5">
              <span>{hero.primary}</span>
              <ArrowRight className="size-4" aria-hidden="true" />
            </ButtonLink>
            <ButtonLink href="#san-pham" variant="secondary" className="min-h-11 px-5">
              <span>{hero.secondary}</span>
              <ArrowDown className="size-4" aria-hidden="true" />
            </ButtonLink>
          </div>
        </div>
        <div className="mt-4 sm:mt-5">
          <OrgChart dict={dict} />
        </div>
      </div>
    </section>
  );
}
