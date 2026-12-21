// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { MarketingPage } from '../../../../components/apps/marketing-page';
import { appPageMetadata } from '../../../../components/root-document';
import { marketingEn } from '../../../../content/marketing-en';
import { APP_PAGES } from '../../../../content/site';
import { getRequestEdition } from '../../../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return appPageMetadata(marketingEn, 'en', APP_PAGES.marketing.path, edition);
}

export default async function MarketingEnPage() {
  const edition = await getRequestEdition();
  return <MarketingPage lang="en" edition={edition} />;
}
