// SPDX-License-Identifier: AGPL-3.0-only
import { MarketingPage } from '../../../components/apps/marketing-page';
import { appPageMetadata } from '../../../components/root-document';
import { marketingVi } from '../../../content/marketing-vi';
import { APP_PAGES } from '../../../content/site';

export const metadata = appPageMetadata(marketingVi, 'vi', APP_PAGES.marketing.path);

export default function MarketingViPage() {
  return <MarketingPage lang="vi" />;
}
