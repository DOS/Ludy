// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { PrivacyPage } from '../../../../components/privacy-page';
import { legalPageMetadata } from '../../../../components/root-document';
import { privacyEn } from '../../../../content/privacy-en';
import { LEGAL_PAGES } from '../../../../content/site';
import { getRequestEdition } from '../../../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return legalPageMetadata(privacyEn.meta, 'en', LEGAL_PAGES.privacy.path, edition);
}

export default async function PrivacyEnPage() {
  const edition = await getRequestEdition();
  return <PrivacyPage lang="en" edition={edition} />;
}
