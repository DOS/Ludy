// SPDX-License-Identifier: AGPL-3.0-only
import { en } from '../../content/en';
import { marketingEn } from '../../content/marketing-en';
import { marketingVi } from '../../content/marketing-vi';
import { vi } from '../../content/vi';
import { AppPage } from './app-page';
import { EngagePricing } from './engage-pricing';
import { MarketingInteractiveHero } from './marketing-interactive-hero';
import { EmailVisual, PostsVisual, ReportsVisual } from './marketing-visuals';

// The Ludy Marketing page in either language: the shared app page with Marketing copy, an interactive publishing/email
// hero, one visual per group of features, and transparent Ads pricing.
export function MarketingPage({ lang }: { lang: 'vi' | 'en' }) {
  const dict = lang === 'vi' ? vi : en;
  const copy = lang === 'vi' ? marketingVi : marketingEn;
  const props = { dict, copy };
  return (
    <AppPage
      dict={dict}
      copy={copy}
      hero={<MarketingInteractiveHero {...props} />}
      visuals={{
        [copy.groups.items[0]!.id]: <PostsVisual {...props} />,
        [copy.groups.items[1]!.id]: <EmailVisual {...props} />,
        [copy.groups.items[2]!.id]: <ReportsVisual {...props} />,
      }}
      pricing={<EngagePricing copy={copy.pricing} />}
    />
  );
}
