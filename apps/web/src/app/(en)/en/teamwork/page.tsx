// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { TeamworkPage } from '../../../../components/apps/teamwork-page';
import { appPageMetadata } from '../../../../components/root-document';
import { APP_PAGES } from '../../../../content/site';
import { teamworkEn } from '../../../../content/teamwork-en';
import { getRequestEdition } from '../../../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return appPageMetadata(teamworkEn, 'en', APP_PAGES.teamwork.path, edition);
}

export default async function TeamworkEnPage() {
  const edition = await getRequestEdition();
  return <TeamworkPage lang="en" edition={edition} />;
}
