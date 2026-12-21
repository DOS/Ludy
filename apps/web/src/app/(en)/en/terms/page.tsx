// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { legalPageMetadata } from '../../../../components/root-document';
import { TermsPage } from '../../../../components/terms-page';
import { LEGAL_PAGES } from '../../../../content/site';
import { termsEn } from '../../../../content/terms-en';
import { getRequestEdition } from '../../../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return legalPageMetadata(termsEn.meta, 'en', LEGAL_PAGES.terms.path, edition);
}

export default async function TermsEnPage() {
  const edition = await getRequestEdition();
  return <TermsPage lang="en" edition={edition} />;
}
