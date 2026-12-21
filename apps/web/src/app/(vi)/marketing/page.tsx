// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { MarketingPage } from '../../../components/apps/marketing-page';
import { appPageMetadata } from '../../../components/root-document';
import { marketingVi } from '../../../content/marketing-vi';
import { APP_PAGES } from '../../../content/site';
import { getRequestEdition } from '../../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return appPageMetadata(marketingVi, 'vi', APP_PAGES.marketing.path, edition);
}

export default async function MarketingViPage() {
  const edition = await getRequestEdition();
  return <MarketingPage lang="vi" edition={edition} />;
}
