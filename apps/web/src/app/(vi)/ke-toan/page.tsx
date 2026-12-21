// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { AccountingPage } from '../../../components/apps/accounting-page';
import { appPageMetadata } from '../../../components/root-document';
import { accountingVi } from '../../../content/accounting-vi';
import { APP_PAGES } from '../../../content/site';
import { getRequestEdition } from '../../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return appPageMetadata(accountingVi, 'vi', APP_PAGES.finance.path, edition);
}

export default async function AccountingViPage() {
  const edition = await getRequestEdition();
  return <AccountingPage lang="vi" edition={edition} />;
}
