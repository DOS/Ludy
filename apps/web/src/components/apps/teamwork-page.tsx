// SPDX-License-Identifier: AGPL-3.0-only
import { getDictionary } from '../../content/global-en';
import { teamworkEn } from '../../content/teamwork-en';
import { teamworkVi } from '../../content/teamwork-vi';
import type { Edition } from '../../lib/edition';
import { AppPage } from './app-page';
import {
  ChangeOrderEsignVisual,
  MobileTeamworkVisual,
  NotesMeetingsVisual,
  ProfitabilityUtilizationVisual,
  ProjectsPortalWikiVisual,
  TeamworkHero,
} from './teamwork-visuals';

// The Ludy Cộng tác page (/cong-tac and /en/teamwork): shared app layout with refreshed Wave 15-34 copy,
// pure-RSC hero picture and one visual per feature group keyed by the group ids in the copy.
export function TeamworkPage({ lang, edition = 'vn' }: { lang: 'vi' | 'en'; edition?: Edition }) {
  const dict = getDictionary(lang, edition);
  const copy = lang === 'vi' ? teamworkVi : teamworkEn;
  const props = { dict, copy };
  return (
    <AppPage
      dict={dict}
      copy={copy}
      edition={edition}
      hero={<TeamworkHero {...props} />}
      visuals={{
        [copy.groups.items[0]!.id]: <ProjectsPortalWikiVisual {...props} />,
        [copy.groups.items[1]!.id]: <ChangeOrderEsignVisual {...props} />,
        [copy.groups.items[2]!.id]: <ProfitabilityUtilizationVisual {...props} />,
        [copy.groups.items[3]!.id]: <MobileTeamworkVisual {...props} />,
        [copy.groups.items[4]!.id]: <NotesMeetingsVisual {...props} />,
      }}
    />
  );
}
