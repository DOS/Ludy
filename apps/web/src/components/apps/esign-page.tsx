// SPDX-License-Identifier: AGPL-3.0-only
import { esignEn } from '../../content/esign-en';
import { esignVi } from '../../content/esign-vi';
import { getDictionary } from '../../content/global-en';
import type { Edition } from '../../lib/edition';
import { AppPage } from './app-page';
import { EsignComparison } from './esign-comparison';
import { EsignInteractiveHero } from './esign-interactive-hero';
import {
  CeremonyVisual,
  HandoffsVisual,
  IntakeAndTemplatesVisual,
  IntegrationsVisual,
  ObligationsAndPlaybookVisual,
  SealingAndVerifyVisual,
} from './esign-visuals';

// The Ludy eSign page (/esign) in either language: the shared app page with this app's copy, its interactive hero and
// one visual per group of features. The group ids are those of the copy.
export function EsignPage({ lang, edition = 'vn' }: { lang: 'vi' | 'en'; edition?: Edition }) {
  const dict = getDictionary(lang, edition);
  const copy = lang === 'vi' ? esignVi : esignEn;
  const props = { dict, copy };
  return (
    <AppPage
      dict={dict}
      copy={copy}
      edition={edition}
      hero={<EsignInteractiveHero {...props} />}
      comparison={<EsignComparison copy={copy.comparison} />}
      visuals={{
        [copy.groups.items[0]!.id]: <IntakeAndTemplatesVisual {...props} />,
        [copy.groups.items[1]!.id]: <HandoffsVisual {...props} />,
        [copy.groups.items[2]!.id]: <CeremonyVisual {...props} />,
        [copy.groups.items[3]!.id]: <SealingAndVerifyVisual {...props} />,
        [copy.groups.items[4]!.id]: <ObligationsAndPlaybookVisual {...props} />,
        [copy.groups.items[5]!.id]: <IntegrationsVisual {...props} />,
      }}
    />
  );
}
