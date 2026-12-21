// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { EsignPage } from '../../../components/apps/esign-page';
import { appPageMetadata } from '../../../components/root-document';
import { esignVi } from '../../../content/esign-vi';
import { APP_PAGES } from '../../../content/site';
import { getRequestEdition } from '../../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return appPageMetadata(esignVi, 'vi', APP_PAGES.sign.path, edition);
}

export default async function EsignViPage() {
  const edition = await getRequestEdition();
  return <EsignPage lang="vi" edition={edition} />;
}
