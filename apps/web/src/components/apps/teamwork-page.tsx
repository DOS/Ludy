// SPDX-License-Identifier: AGPL-3.0-only
import { en } from '../../content/en';
import { teamworkEn } from '../../content/teamwork-en';
import { teamworkVi } from '../../content/teamwork-vi';
import { vi } from '../../content/vi';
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
export function TeamworkPage({ lang }: { lang: 'vi' | 'en' }) {
  const dict = lang === 'vi' ? vi : en;
  const copy = lang === 'vi' ? teamworkVi : teamworkEn;
  const props = { dict, copy };
  return (
    <AppPage
      dict={dict}
      copy={copy}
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
