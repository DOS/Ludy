// SPDX-License-Identifier: AGPL-3.0-only
import { MarketingPage } from '../../../../components/apps/marketing-page';
import { appPageMetadata } from '../../../../components/root-document';
import { marketingEn } from '../../../../content/marketing-en';
import { APP_PAGES } from '../../../../content/site';

export const metadata = appPageMetadata(marketingEn, 'en', APP_PAGES.marketing.path);

export default function MarketingEnPage() {
  return <MarketingPage lang="en" />;
}
