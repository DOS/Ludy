// SPDX-License-Identifier: AGPL-3.0-only
import type { Lang } from '../lib/language';

export interface NotFoundCopy {
  readonly metaTitle: string;
  readonly metaDescription: string;
  readonly title: string;
  readonly body: string;
  readonly home: string;
  readonly pricing: string;
}

export const NOT_FOUND_COPY: Readonly<Record<Lang, NotFoundCopy>> = {
  vi: {
    metaTitle: 'Không tìm thấy trang | Ludy',
    metaDescription: 'Địa chỉ này không tồn tại hoặc đã được chuyển đi.',
    title: 'Không tìm thấy trang',
    body: 'Địa chỉ này không tồn tại hoặc đã được chuyển đi.',
    home: 'Về trang chủ',
    pricing: 'Xem bảng giá',
  },
  en: {
    metaTitle: 'Page not found | Ludy',
    metaDescription: 'This address does not exist or has been moved.',
    title: 'Page not found',
    body: 'This address does not exist or has been moved.',
    home: 'Back to home',
    pricing: 'View pricing',
  },
};
