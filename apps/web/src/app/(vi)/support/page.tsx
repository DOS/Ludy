// SPDX-License-Identifier: AGPL-3.0-only
import { legalPageMetadata } from '../../../components/root-document';
import { SupportPage } from '../../../components/support-page';
import { LEGAL_PAGES } from '../../../content/site';
import { supportVi } from '../../../content/support-vi';

export const metadata = legalPageMetadata(supportVi.meta, 'vi', LEGAL_PAGES.support.path);

export default function SupportViPage() {
  return <SupportPage lang="vi" />;
}
