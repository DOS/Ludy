// SPDX-License-Identifier: AGPL-3.0-only
import { engageEn } from '../../content/engage-en';
import { engageVi } from '../../content/engage-vi';
import { en } from '../../content/en';
import { vi } from '../../content/vi';
import { AppPage } from './app-page';
import { EngageInteractiveHero } from './engage-interactive-hero';
import { EngagePricing } from './engage-pricing';
import { BoardVisual, BookingVisual, EmailVisual, InboxVisual, PostsVisual, ReportsVisual } from './engage-visuals';

// The Ludy Engage page in either language: the shared app page with this app's copy, an interactive product hero
// and one visual per group of features. The group ids are those of the copy.
export function EngagePage({ lang }: { lang: 'vi' | 'en' }) {
  const dict = lang === 'vi' ? vi : en;
  const copy = lang === 'vi' ? engageVi : engageEn;
  const props = { dict, copy };
  return (
    <AppPage
      dict={dict}
      copy={copy}
      hero={<EngageInteractiveHero {...props} />}
      visuals={{
        [copy.groups.items[0]!.id]: <InboxVisual {...props} />,
        [copy.groups.items[1]!.id]: <BoardVisual {...props} />,
        [copy.groups.items[2]!.id]: <BookingVisual {...props} />,
        [copy.groups.items[3]!.id]: <PostsVisual {...props} />,
        [copy.groups.items[4]!.id]: <EmailVisual {...props} />,
        [copy.groups.items[5]!.id]: <ReportsVisual {...props} />,
      }}
      pricing={<EngagePricing copy={copy.pricing} />}
    />
  );
}
