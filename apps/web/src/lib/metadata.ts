// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from 'next';
import type { AppPageCopy } from '../content/app-page';
import type { Dictionary } from '../content/vi';
import { siteUrlForEdition, type Edition } from './edition';

const ICONS: Metadata['icons'] = {
  icon: [
    { url: '/favicon.svg', type: 'image/svg+xml' },
    { url: '/brand/favicon-32.png', type: 'image/png', sizes: '32x32' },
    { url: '/brand/favicon-16.png', type: 'image/png', sizes: '16x16' },
  ],
  apple: '/brand/apple-touch-icon.png',
};

export function landingMetadata(dict: Dictionary, path: string, edition: Edition = 'vn'): Metadata {
  return {
    metadataBase: new URL(siteUrlForEdition(edition)),
    title: dict.meta.title,
    description: dict.meta.description,
    alternates: { canonical: path },
    icons: ICONS,
    openGraph: { title: dict.meta.title, description: dict.meta.description, type: 'website', url: path, locale: dict.lang === 'vi' ? 'vi_VN' : 'en_US' },
  };
}

// The metadata of an app page: its own title and description and its canonical address, the same in both languages
// (one URL per page, so no hreflang twin). The social preview image is the page's own opengraph-image file.
export function appPageMetadata(copy: AppPageCopy, lang: 'vi' | 'en', path: string, edition: Edition = 'vn'): Metadata {
  return {
    metadataBase: new URL(siteUrlForEdition(edition)),
    title: copy.meta.title,
    description: copy.meta.description,
    alternates: { canonical: path },
    icons: ICONS,
    openGraph: { title: copy.meta.title, description: copy.meta.description, type: 'website', url: path, locale: lang === 'vi' ? 'vi_VN' : 'en_US' },
  };
}

// The metadata of a legal page (/privacy): the same shape as an app page's, from a title and a description alone.
export function legalPageMetadata(meta: { title: string; description: string }, lang: 'vi' | 'en', path: string, edition: Edition = 'vn'): Metadata {
  return {
    metadataBase: new URL(siteUrlForEdition(edition)),
    title: meta.title,
    description: meta.description,
    alternates: { canonical: path },
    icons: ICONS,
    openGraph: { title: meta.title, description: meta.description, type: 'website', url: path, locale: lang === 'vi' ? 'vi_VN' : 'en_US' },
  };
}

// Metadata for not-found pages: localized title and description, Ludy icons, and no canonical URL.
// Next.js injects <meta name="robots" content="noindex"> automatically on notFound(), so omitting robots here avoids duplicate tags.
export function notFoundMetadata(meta: { title: string; description: string }, edition: Edition = 'vn'): Metadata {
  return {
    metadataBase: new URL(siteUrlForEdition(edition)),
    title: meta.title,
    description: meta.description,
    icons: ICONS,
  };
}
