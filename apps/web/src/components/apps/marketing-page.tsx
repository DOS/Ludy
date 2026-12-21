// SPDX-License-Identifier: AGPL-3.0-only
import { getDictionary } from '../../content/global-en';
import { marketingEn } from '../../content/marketing-en';
import { marketingVi } from '../../content/marketing-vi';
import type { Edition } from '../../lib/edition';
import { AppPage } from './app-page';
import { EngagePricing } from './engage-pricing';
import { MarketingInteractiveHero } from './marketing-interactive-hero';
import { EmailVisual, PostsVisual, ReportsVisual } from './marketing-visuals';

// The Ludy Marketing page in either language: the shared app page with Marketing copy, an interactive publishing/email
// hero, one visual per group of features, and transparent Ads pricing.
export function MarketingPage({ lang, edition = 'vn' }: { lang: 'vi' | 'en'; edition?: Edition }) {
  const dict = getDictionary(lang, edition);
  const copy = lang === 'vi' ? marketingVi : marketingEn;
  const props = { dict, copy };
  return (
    <AppPage
      dict={dict}
      copy={copy}
      edition={edition}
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
