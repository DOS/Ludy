// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { AccountingPage } from '../../../../components/apps/accounting-page';
import { appPageMetadata } from '../../../../components/root-document';
import { getAccountingCopy } from '../../../../content/global-en';
import { APP_PAGES } from '../../../../content/site';
import { getRequestEdition } from '../../../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return appPageMetadata(getAccountingCopy('en', edition), 'en', APP_PAGES.finance.path, edition);
}

export default async function AccountingEnPage() {
  const edition = await getRequestEdition();
  return <AccountingPage lang="en" edition={edition} />;
}
