// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { landingMetadata, landingViewport, RootDocument } from '../../components/root-document';
import { getDictionary } from '../../content/global-en';
import { getRequestEdition } from '../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return landingMetadata(getDictionary('en', edition), '/', edition);
}

export const viewport = landingViewport;

export default function EnglishLayout({ children }: { children: ReactNode }) {
  return <RootDocument lang="en">{children}</RootDocument>;
}
