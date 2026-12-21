// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { landingMetadata, landingViewport, RootDocument } from '../../components/root-document';
import { vi } from '../../content/vi';
import { getRequestEdition } from '../../lib/request-edition';

export async function generateMetadata(): Promise<Metadata> {
  const edition = await getRequestEdition();
  return landingMetadata(vi, '/', edition);
}

export const viewport = landingViewport;

export default function VietnameseLayout({ children }: { children: ReactNode }) {
  return <RootDocument lang="vi">{children}</RootDocument>;
}
