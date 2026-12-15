// SPDX-License-Identifier: AGPL-3.0-only
import { OG_SIZE, renderOgImage } from '../../../../components/og-image';
import { en } from '../../../../content/en';
import { supportEn } from '../../../../content/support-en';

export const alt = supportEn.meta.title;
export const size = OG_SIZE;
export const contentType = 'image/png';

export default function Image() {
  return renderOgImage({ name: 'Ludy', title: supportEn.ogTitle, tagline: en.footer.tagline, lang: 'en' });
}
