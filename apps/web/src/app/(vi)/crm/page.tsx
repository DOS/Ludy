// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { CrmPage } from '../../../components/apps/crm-page';
import { appPageMetadata } from '../../../components/root-document';
import { crmVi } from '../../../content/crm-vi';
import { APP_PAGES } from '../../../content/site';
import { getRequestEdition } from '../../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return appPageMetadata(crmVi, 'vi', APP_PAGES.crm.path, edition);
}

export default async function CrmViPage() {
  const edition = await getRequestEdition();
  return <CrmPage lang="vi" edition={edition} />;
}
