// SPDX-License-Identifier: AGPL-3.0-only
import { legalPageMetadata } from '../../../../components/root-document';
import { TermsPage } from '../../../../components/terms-page';
import { LEGAL_PAGES } from '../../../../content/site';
import { termsEn } from '../../../../content/terms-en';

export const metadata = legalPageMetadata(termsEn.meta, 'en', LEGAL_PAGES.terms.path);

export default function TermsEnPage() {
  return <TermsPage lang="en" />;
}
