// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { PrivacyPage } from '../../../components/privacy-page';
import { legalPageMetadata } from '../../../components/root-document';
import { privacyVi } from '../../../content/privacy-vi';
import { LEGAL_PAGES } from '../../../content/site';
import { getRequestEdition } from '../../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return legalPageMetadata(privacyVi.meta, 'vi', LEGAL_PAGES.privacy.path, edition);
}

export default async function PrivacyViPage() {
  const edition = await getRequestEdition();
  return <PrivacyPage lang="vi" edition={edition} />;
}
