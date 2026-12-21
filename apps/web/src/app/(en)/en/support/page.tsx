// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { legalPageMetadata } from '../../../../components/root-document';
import { SupportPage } from '../../../../components/support-page';
import { LEGAL_PAGES } from '../../../../content/site';
import { supportEn } from '../../../../content/support-en';
import { getRequestEdition } from '../../../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return legalPageMetadata(supportEn.meta, 'en', LEGAL_PAGES.support.path, edition);
}

export default async function SupportEnPage() {
  const edition = await getRequestEdition();
  return <SupportPage lang="en" edition={edition} />;
}
