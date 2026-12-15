// SPDX-License-Identifier: AGPL-3.0-only
import { OG_SIZE, renderOgImage } from '../../../components/og-image';
import { marketingVi } from '../../../content/marketing-vi';
import { vi } from '../../../content/vi';

export const alt = marketingVi.meta.title;
export const size = OG_SIZE;
export const contentType = 'image/png';

export default function Image() {
  return renderOgImage({ name: marketingVi.appName, title: marketingVi.ogTitle, tagline: vi.footer.tagline, lang: 'vi' });
}
