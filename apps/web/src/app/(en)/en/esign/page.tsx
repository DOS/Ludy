// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { EsignPage } from '../../../../components/apps/esign-page';
import { appPageMetadata } from '../../../../components/root-document';
import { esignEn } from '../../../../content/esign-en';
import { APP_PAGES } from '../../../../content/site';
import { getRequestEdition } from '../../../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return appPageMetadata(esignEn, 'en', APP_PAGES.sign.path, edition);
}

export default async function EsignEnPage() {
  const edition = await getRequestEdition();
  return <EsignPage lang="en" edition={edition} />;
}
