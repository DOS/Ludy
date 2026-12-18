// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for AdsStyleProfileCard UI and deterministic edit-delta style hint helpers (#2474):
//   - Renders Vietnamese and English copy cleanly with zero hardcoded coworker names or native title attributes
//   - Shows learned closed-vocabulary hint badges and clear-hints checkbox for admins/owners
//   - Renders read-only mode for members without save/reset controls
//   - Strictly asserts zero "Hỏi Uy" / coworker chatbot buttons or drawers
//   - Verifies 44px mobile touch targets (min-h-11 / max-md:min-h-11) and deterministic hint merging/capping
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ADS_STYLE_HINTS_MAX,
  DEFAULT_ADS_STYLE_PROFILE,
  deriveAdStyleHintsFromEdit,
  mergeAdStyleHints,
  type AdsStyleProfile,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: (e: unknown) => String(e) };
});

const { AdsStyleProfileCard } = await import('../src/components/ads-style-profile.tsx');

function render(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={client.current}>
        <IntlProvider locale={locale} messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe('AdsStyleProfileCard (#2474)', () => {
  beforeEach(() => {
    client.current.clear();
  });

  it('renders defaults in Vietnamese and English with 44px mobile targets, zero native-title, and zero coworker chat buttons', () => {
    client.current.setQueryData(['ads', 'styleProfile'], DEFAULT_ADS_STYLE_PROFILE);

    const htmlVi = render(<AdsStyleProfileCard role="owner" defaultOpen />, 'vi');
    expect(htmlVi).toContain('Văn phong quảng cáo của Uy');
    expect(htmlVi).toContain('Chưa có thói quen nào được ghi nhận');
    expect(htmlVi).toContain('Lưu văn phong');
    expect(htmlVi).toContain('Đặt lại mặc định');
    expect(htmlVi).toContain('max-md:min-h-11');
    expect(htmlVi).not.toMatch(/\btitle="/);
    expect(htmlVi).not.toContain('Hỏi Uy');

    const htmlEn = render(<AdsStyleProfileCard role="admin" defaultOpen />, 'en');
    expect(htmlEn).toContain('Uy ad style preferences');
    expect(htmlEn).toContain('No preferences learned yet');
    expect(htmlEn).toContain('Save preferences');
    expect(htmlEn).toContain('Reset to defaults');
    expect(htmlEn).not.toMatch(/\btitle="/);
    expect(htmlEn).not.toContain('Ask Uy');
  });

  it('renders learned hint badges and clear-hints checkbox for owner/admin, and read-only view for member', () => {
    const profile: AdsStyleProfile = {
      tone: 'direct',
      headlineLength: 'short',
      ctaStyle: 'shop_now',
      brandTagline: 'Rang mộc mỗi sáng',
      styleHints: ['prefer_short_headlines', 'avoid_emoji', 'prefer_direct_cta'],
      updatedAt: '2026-12-18T00:00:00.000Z',
    };
    client.current.setQueryData(['ads', 'styleProfile'], profile);

    const adminHtml = render(<AdsStyleProfileCard role="admin" defaultOpen />, 'vi');
    expect(adminHtml).toContain('Đã học 3 thói quen');
    expect(adminHtml).toContain('Ưa tiêu đề ngắn gọn');
    expect(adminHtml).toContain('Không dùng biểu tượng cảm xúc');
    expect(adminHtml).toContain('Ưu tiên nút hành động trực tiếp');
    expect(adminHtml).toContain('Xóa các thói quen đã học khi lưu');
    expect(adminHtml).toContain('data-testid="ads-style-clear-hints-checkbox"');
    expect(adminHtml).toContain('data-testid="ads-style-save"');

    const memberHtml = render(<AdsStyleProfileCard role="member" defaultOpen />, 'vi');
    expect(memberHtml).toContain('Ưa tiêu đề ngắn gọn');
    expect(memberHtml).toContain('data-testid="ads-style-readonly"');
    expect(memberHtml).not.toContain('data-testid="ads-style-save"');
    expect(memberHtml).not.toContain('data-testid="ads-style-clear-hints-checkbox"');
  });
});

describe('deriveAdStyleHintsFromEdit and mergeAdStyleHints (#2474)', () => {
  it('derives bounded closed-vocabulary hints without copying any raw text, and merges with opposite replacement capped at 8', () => {
    const hints = deriveAdStyleHintsFromEdit(
      {
        objective: 'traffic',
        targeting: { locations: [{ country: 'VN', region: null }], ageMin: 20, ageMax: 35, interests: ['A', 'B', 'C'] },
        variants: [
          { headline: 'Khai truong cua hang moi tai Sai Gon ✨', primaryText: 'Day la doan quang cao rat dai de khach hang doc ky thong tin chi tiet ve san pham cua chung toi ✨', callToAction: 'learn_more' },
          { headline: 'Mau thu 2 ✨', primaryText: 'Day la mau thu 2 cung dai khong kem de thu nghiem quang cao ✨', callToAction: 'learn_more' },
        ],
      },
      {
        objective: 'messenger',
        targeting: { locations: [{ country: 'VN', region: 'Ho Chi Minh' }], ageMin: 20, ageMax: 35, interests: ['A'] },
        variants: [{ headline: 'Cua hang moi', primaryText: 'Nhan tin dat ban ngay.', callToAction: 'send_message' }],
      },
    );
    expect(hints).toEqual(
      expect.arrayContaining([
        'prefer_short_headlines',
        'prefer_concise_copy',
        'avoid_emoji',
        'prefer_messenger_cta',
        'prefer_single_variant',
        'prefer_local_targeting',
        'prefer_minimal_interests',
      ]),
    );
    expect(hints.length).toBeLessThanOrEqual(ADS_STYLE_HINTS_MAX);

    const merged = mergeAdStyleHints(
      ['prefer_detailed_headlines', 'allow_emoji', 'prefer_soft_cta', 'prefer_broad_targeting', 'prefer_multiple_variants'],
      ['prefer_short_headlines', 'avoid_emoji', 'prefer_direct_cta', 'prefer_local_targeting', 'prefer_single_variant'],
    );
    expect(merged).toEqual([
      'prefer_short_headlines',
      'avoid_emoji',
      'prefer_direct_cta',
      'prefer_local_targeting',
      'prefer_single_variant',
    ]);
  });
});
