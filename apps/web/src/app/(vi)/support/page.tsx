// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { legalPageMetadata } from '../../../components/root-document';
import { SupportPage } from '../../../components/support-page';
import { LEGAL_PAGES } from '../../../content/site';
import { supportVi } from '../../../content/support-vi';
import { getRequestEdition } from '../../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return legalPageMetadata(supportVi.meta, 'vi', LEGAL_PAGES.support.path, edition);
}

export default async function SupportViPage() {
  const edition = await getRequestEdition();
  return <SupportPage lang="vi" edition={edition} />;
}
