// SPDX-License-Identifier: AGPL-3.0-only
import { crmEn } from '../../content/crm-en';
import { crmVi } from '../../content/crm-vi';
import { en } from '../../content/en';
import { vi } from '../../content/vi';
import { AppPage } from './app-page';
import { CrmInteractiveHero } from './crm-interactive-hero';
import { BoardVisual, BookingVisual, InboxVisual } from './crm-visuals';

// The Ludy CRM page in either language: the shared app page with CRM copy, an interactive inbox/pipeline hero
// and one visual per group of features.
export function CrmPage({ lang }: { lang: 'vi' | 'en' }) {
  const dict = lang === 'vi' ? vi : en;
  const copy = lang === 'vi' ? crmVi : crmEn;
  const props = { dict, copy };
  return (
    <AppPage
      dict={dict}
      copy={copy}
      hero={<CrmInteractiveHero {...props} />}
      visuals={{
        [copy.groups.items[0]!.id]: <InboxVisual {...props} />,
        [copy.groups.items[1]!.id]: <BoardVisual {...props} />,
        [copy.groups.items[2]!.id]: <BookingVisual {...props} />,
      }}
    />
  );
}
