// SPDX-License-Identifier: AGPL-3.0-only
import { OG_SIZE, renderOgImage } from '../../../components/og-image';
import { en } from '../../../content/en';

export const alt = en.meta.title;
export const size = OG_SIZE;
export const contentType = 'image/png';

export default function Image() {
  return renderOgImage({
    title: 'All-in-one Business OS with your AI coworker team',
    tagline: 'Vy coordinates Ly, Dy, and Uy. You approve every payment, message, and spend.',
    lang: 'en',
  });
}
