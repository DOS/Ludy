// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import { cookies, headers } from 'next/headers';
import { NotFoundPage } from '../components/not-found-page';
import { landingViewport, notFoundMetadata, RootDocument } from '../components/root-document';
import { NOT_FOUND_COPY } from '../content/not-found';
import { editionFromHeaders, type Edition } from '../lib/edition';
import { chooseLanguage, LANG_COOKIE, type Lang } from '../lib/language';

// Render per request so cookie, Accept-Language and host edition pick the matching 404 language and links during SSR (#14260).
export const dynamic = 'force-dynamic';
export const viewport = landingViewport;

async function resolveRequestContext(): Promise<{ lang: Lang; edition: Edition }> {
  const headerList = await headers();
  const cookieStore = await cookies();
  const edition = editionFromHeaders(headerList);
  const lang = chooseLanguage(cookieStore.get(LANG_COOKIE)?.value, headerList.get('accept-language'), edition);
  return { lang, edition };
}

export async function generateMetadata(): Promise<Metadata> {
  const { lang, edition } = await resolveRequestContext();
  return notFoundMetadata(
    { title: NOT_FOUND_COPY[lang].metaTitle, description: NOT_FOUND_COPY[lang].metaDescription },
    edition,
  );
}

export default async function GlobalNotFound() {
  const { lang, edition } = await resolveRequestContext();
  return (
    <RootDocument lang={lang}>
      <NotFoundPage lang={lang} edition={edition} />
    </RootDocument>
  );
}
