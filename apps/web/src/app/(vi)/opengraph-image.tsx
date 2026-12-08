// SPDX-License-Identifier: AGPL-3.0-only
import { OG_SIZE, renderOgImage } from '../../components/og-image';
import { vi } from '../../content/vi';

export const alt = vi.meta.title;
export const size = OG_SIZE;
export const contentType = 'image/png';

export default function Image() {
  return renderOgImage({
    title: 'Hệ điều hành doanh nghiệp trọn gói với đội đồng nghiệp AI',
    tagline: 'Vy điều phối Ly, Dy, Uy. Bạn duyệt mọi khoản tiền, tin nhắn và chi tiêu.',
    lang: 'vi',
  });
}
