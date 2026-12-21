// SPDX-License-Identifier: AGPL-3.0-only
import { getAccountingCopy, getDictionary } from '../../content/global-en';
import type { Edition } from '../../lib/edition';
import { AccountingHero, BooksVisual, IntakeVisual, PostingVisual, TaxVisual } from './accounting-visuals';
import { AppPage } from './app-page';

// The Ludy Tài chính page (/ke-toan) in either language: the shared app page with this app's copy, its hero picture and
// one visual per group of features. The group ids are those of the copy.
export function AccountingPage({ lang, edition = 'vn' }: { lang: 'vi' | 'en'; edition?: Edition }) {
  const dict = getDictionary(lang, edition);
  const copy = getAccountingCopy(lang, edition);
  const props = { dict, copy };
  return (
    <AppPage
      dict={dict}
      copy={copy}
      edition={edition}
      hero={<AccountingHero {...props} />}
      visuals={{
        [copy.groups.items[0]!.id]: <IntakeVisual {...props} />,
        [copy.groups.items[1]!.id]: <PostingVisual {...props} />,
        [copy.groups.items[2]!.id]: <TaxVisual {...props} />,
        [copy.groups.items[3]!.id]: <BooksVisual {...props} />,
      }}
    />
  );
}
