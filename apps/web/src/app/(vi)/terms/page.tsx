// SPDX-License-Identifier: AGPL-3.0-only
import { legalPageMetadata } from '../../../components/root-document';
import { TermsPage } from '../../../components/terms-page';
import { LEGAL_PAGES } from '../../../content/site';
import { termsVi } from '../../../content/terms-vi';

export const metadata = legalPageMetadata(termsVi.meta, 'vi', LEGAL_PAGES.terms.path);

export default function TermsViPage() {
  return <TermsPage lang="vi" />;
}
