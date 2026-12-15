// SPDX-License-Identifier: AGPL-3.0-only
import { legalPageMetadata } from '../../../../components/root-document';
import { SupportPage } from '../../../../components/support-page';
import { LEGAL_PAGES } from '../../../../content/site';
import { supportEn } from '../../../../content/support-en';

export const metadata = legalPageMetadata(supportEn.meta, 'en', LEGAL_PAGES.support.path);

export default function SupportEnPage() {
  return <SupportPage lang="en" />;
}
