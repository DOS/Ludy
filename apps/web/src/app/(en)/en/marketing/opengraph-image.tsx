// SPDX-License-Identifier: AGPL-3.0-only
import { OG_SIZE, renderOgImage } from '../../../../components/og-image';
import { en } from '../../../../content/en';
import { marketingEn } from '../../../../content/marketing-en';

export const alt = marketingEn.meta.title;
export const size = OG_SIZE;
export const contentType = 'image/png';

export default function Image() {
  return renderOgImage({ name: marketingEn.appName, title: marketingEn.ogTitle, tagline: en.footer.tagline, lang: 'en' });
}
