// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { HrmPage } from '../../../components/apps/hrm-page';
import { appPageMetadata } from '../../../components/root-document';
import { hrmVi } from '../../../content/hrm-vi';
import { APP_PAGES } from '../../../content/site';
import { getRequestEdition } from '../../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return appPageMetadata(hrmVi, 'vi', APP_PAGES.hr.path, edition);
}

export default async function HrmViPage() {
  const edition = await getRequestEdition();
  return <HrmPage lang="vi" edition={edition} />;
}
