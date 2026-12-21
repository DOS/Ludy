// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { legalPageMetadata } from '../../../components/root-document';
import { TermsPage } from '../../../components/terms-page';
import { LEGAL_PAGES } from '../../../content/site';
import { termsVi } from '../../../content/terms-vi';
import { getRequestEdition } from '../../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return legalPageMetadata(termsVi.meta, 'vi', LEGAL_PAGES.terms.path, edition);
}

export default async function TermsViPage() {
  const edition = await getRequestEdition();
  return <TermsPage lang="vi" edition={edition} />;
}
