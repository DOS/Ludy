// SPDX-License-Identifier: AGPL-3.0-only
import { crmEn } from '../../content/crm-en';
import { crmVi } from '../../content/crm-vi';
import { getDictionary } from '../../content/global-en';
import type { Edition } from '../../lib/edition';
import { AppPage } from './app-page';
import { CrmInteractiveHero } from './crm-interactive-hero';
import { BoardVisual, BookingVisual, InboxVisual } from './crm-visuals';

// The Ludy CRM page in either language: the shared app page with CRM copy, an interactive inbox/pipeline hero
// and one visual per group of features.
export function CrmPage({ lang, edition = 'vn' }: { lang: 'vi' | 'en'; edition?: Edition }) {
  const dict = getDictionary(lang, edition);
  const copy = lang === 'vi' ? crmVi : crmEn;
  const props = { dict, copy };
  return (
    <AppPage
      dict={dict}
      copy={copy}
      edition={edition}
      hero={<CrmInteractiveHero {...props} />}
      visuals={{
        [copy.groups.items[0]!.id]: <InboxVisual {...props} />,
        [copy.groups.items[1]!.id]: <BoardVisual {...props} />,
        [copy.groups.items[2]!.id]: <BookingVisual {...props} />,
      }}
    />
  );
}
