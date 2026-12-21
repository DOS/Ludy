// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { HrmPage } from '../../../../components/apps/hrm-page';
import { appPageMetadata } from '../../../../components/root-document';
import { hrmEn } from '../../../../content/hrm-en';
import { APP_PAGES } from '../../../../content/site';
import { getRequestEdition } from '../../../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return appPageMetadata(hrmEn, 'en', APP_PAGES.hr.path, edition);
}

export default async function HrmEnPage() {
  const edition = await getRequestEdition();
  return <HrmPage lang="en" edition={edition} />;
}
