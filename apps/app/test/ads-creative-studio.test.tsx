// SPDX-License-Identifier: AGPL-3.0-only
// Creative Asset Studio UI tests (Wave K2, issue #13207):
// - Vietnamese copy rendering, deterministic AI-off fallback banner and template mode
// - Aspect ratio previews (1:1, 4:5, 9:16, 1.91:1), 3 copy variants, attach-to-draft seeding
// - Enforces single-chat coworker rule (#1210): zero "Hỏi Uy" button or separate Uy chat drawer
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { X_TWEET_MAX_LENGTH, xTweetLength, type AdAccountView, type AdsCreativeAssetView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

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
  return {
    orpc: node([]),
    queryClient: client.current,
    errorMessage: (e: unknown) => String(e),
    fetchFile: () => Promise.resolve(new Blob()),
  };
});

const { AdsCreativeStudio } = await import('../src/components/ads-creative-studio.tsx');
const { AdsPlanPreview } = await import('../src/components/ads-plan-preview.tsx');
const { formFromCreative, formToPlan, planToForm } = await import('../src/lib/ads-campaigns.ts');
const { orpc } = await import('../src/lib/api.ts');

const at = '2026-12-27T00:00:00.000Z';
const ASSET_ID = '11111111-2222-4333-8444-555555555555';
const FILE_ID = '66666666-7777-4888-8999-aaaaaaaaaaaa';

const account: AdAccountView = {
  id: 'acc-1',
  connectionId: 'conn-1',
  connectionStatus: 'active',
  pausedSince: null,
  pausedReason: null,
  connectionExpiresAt: null,
  writeEnabled: true,
  writeConnectionStatus: 'active',
  canRunAds: true,
  extraScopes: [],
  provider: 'sandbox_ads',
  name: 'Quảng cáo cửa hàng',
  currency: 'VND',
  timeZone: 'Asia/Ho_Chi_Minh',
  legalEntityId: 'e1',
  expenseAccountCode: null,
  resultKind: null,
  resultKinds: ['purchase', 'lead'],
  backfillFrom: '2025-10-01',
  settledThrough: '2026-12-26',
  syncedThrough: '2026-12-27',
  lastRunAt: at,
  lastErrorKind: null,
  nextRunAt: null,
};

const sampleAssets: AdsCreativeAssetView[] = [
  {
    id: ASSET_ID,
    fileId: FILE_ID,
    filename: 'ads-template-9x16.png',
    contentType: 'image/png',
    imageWidth: 512,
    imageHeight: 896,
    aspectRatio: '9:16',
    headline: 'Cà phê rang mộc Đà Lạt',
    primaryText: 'Hương vị rang mộc dành cho khách văn phòng mỗi sáng.',
    cta: 'learn_more',
    copyVariants: [
      { headline: 'Cà phê rang mộc Đà Lạt', primaryText: 'Hương vị rang mộc dành cho khách văn phòng mỗi sáng.', callToAction: 'learn_more' },
      { headline: 'Thử vị cà phê Mộc', primaryText: 'Đặt nhanh cho cả nhóm văn phòng.', callToAction: 'shop_now' },
      { headline: 'Quán cà phê Mộc', primaryText: 'Khám phá hương vị rang mộc nguyên bản.', callToAction: 'contact_us' },
    ],
    promptSummary: 'Cà phê rang mộc Đà Lạt',
    origin: 'template',
    status: 'draft',
    styleProfileId: null,
    createdBy: 'u1',
    createdAt: at,
    updatedAt: at,
  },
];

function render(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('AdsCreativeStudio', () => {
  it('renders Vietnamese Studio in AI-off mode with deterministic template fallback and zero Uy chat button', () => {
    client.current.setQueryData(orpc.ads.creativeAssets.queryOptions({ input: { includeArchived: false, limit: 24 } }).queryKey, sampleAssets);
    client.current.setQueryData(orpc.ads.creativeRequests.queryOptions({ input: { limit: 10 } }).queryKey, []);

    const html = render(<AdsCreativeStudio account={account} aiOn={false} onAttachToDraft={() => undefined} />, 'vi');
    expect(html).toContain('Studio sáng tạo quảng cáo');
    expect(html).toContain('creative-ai-off-note');
    expect(html).toContain('Mẫu có sẵn (không dùng AI)');
    expect(html).toContain('data-aspect-ratio="9:16"');
    expect(html).toContain('Phương án 1');
    expect(html).toContain('Phương án 2');
    expect(html).toContain('Phương án 3');
    expect(html).toContain('Gắn vào bản nháp');
    // Strict Vy single-chat rule (#1210): never render a "Hỏi Uy" button or Uy chat drawer.
    expect(html).not.toContain('Hỏi Uy');
    expect(html).not.toContain('Ask Uy');
  });

  it('renders Vietnamese Studio in AI-on mode with coworker attribution, interpolated mode label, and zero Uy chat button', () => {
    client.current.setQueryData(orpc.ads.creativeAssets.queryOptions({ input: { includeArchived: false, limit: 24 } }).queryKey, sampleAssets);
    client.current.setQueryData(orpc.ads.creativeRequests.queryOptions({ input: { limit: 10 } }).queryKey, []);

    const html = render(<AdsCreativeStudio account={account} aiOn={true} onAttachToDraft={() => undefined} />, 'vi');
    expect(html).toContain('Studio sáng tạo quảng cáo');
    expect(html).not.toContain('creative-ai-off-note');
    expect(html).toContain('Tạo bằng AI (Uy)');
    expect(html).toContain('1.91:1 Ngang (Banner)');
    expect(html).not.toContain('Hỏi Uy');
    expect(html).not.toContain('Ask Uy');
  });

  it('says which brand color new pictures use, where to set one, and nothing when it cannot be read (#13858)', () => {
    client.current.setQueryData(orpc.ads.creativeAssets.queryOptions({ input: { includeArchived: false, limit: 24 } }).queryKey, []);
    client.current.setQueryData(orpc.ads.creativeRequests.queryOptions({ input: { limit: 10 } }).queryKey, []);
    const key = orpc.sign.branding.get.queryOptions({ input: {} }).queryKey;
    const studio = <AdsCreativeStudio account={account} aiOn={false} onAttachToDraft={() => undefined} />;
    const seed = (data: unknown) => (client.current.setQueryData as (k: unknown, d: unknown) => void)(key, data);

    client.current.removeQueries({ queryKey: key });
    expect(render(studio)).not.toContain('creative-brand-color');

    seed({ configured: true, branding: { accentColor: '#0f766e' } });
    const used = render(studio);
    expect(used).toContain('--sign-brand-accent:#0f766e');
    expect(used).toContain('màu thương hiệu #0f766e');
    expect(render(studio, 'en')).toContain('your brand color #0f766e');

    for (const data of [{ configured: false, branding: null }, { configured: true, branding: { accentColor: null } }]) {
      seed(data);
      const missing = render(studio);
      expect(missing).toContain('Thương hiệu trang ký kết');
      expect(missing).not.toContain('--sign-brand-accent');
    }
    client.current.removeQueries({ queryKey: key });
  });

  it('offers the saved logo on made pictures only, says where to save one, and stays silent when it cannot be read (#14089)', () => {
    client.current.setQueryData(orpc.ads.creativeRequests.queryOptions({ input: { limit: 10 } }).queryKey, []);
    const assetsKey = orpc.ads.creativeAssets.queryOptions({ input: { includeArchived: false, limit: 24 } }).queryKey;
    const key = orpc.social.watermark.get.queryOptions({ input: {} }).queryKey;
    const seed = (data: unknown) => (client.current.setQueryData as (k: unknown, d: unknown) => void)(key, data);
    const studio = <AdsCreativeStudio account={account} aiOn={false} onAttachToDraft={() => undefined} />;
    client.current.setQueryData(assetsKey, sampleAssets);
    const accessKey = orpc.social.channelAccess.mine.queryOptions({ input: {} }).queryKey;
    const seedAccess = (data: unknown) => (client.current.setQueryData as (k: unknown, d: unknown) => void)(accessKey, data);
    seedAccess({ limited: false, connectionIds: [] });

    client.current.removeQueries({ queryKey: key });
    const unread = render(studio);
    expect(unread).not.toContain('creative-logo-note');
    expect(unread).not.toContain('creative-logo-button');

    seed(null);
    const missing = render(studio);
    expect(missing).toContain('mục “Logo đóng lên ảnh”');
    expect(missing).not.toContain('creative-logo-button');

    seed({ fileId: 'logo-1', mime: 'image/png', corner: 'bottom_right', scalePercent: 20, opacityPercent: 80, updatedAt: at });
    const ready = render(studio);
    expect(ready).toContain('creative-logo-button');
    expect(ready).toContain('Đóng logo');
    expect(render(studio, 'en')).toContain('Add logo');

    // A member limited to some channels cannot add a picture, so nothing is offered.
    seedAccess({ limited: true, connectionIds: ['c1'] });
    const limited = render(studio);
    expect(limited).not.toContain('creative-logo-button');
    expect(limited).not.toContain('creative-logo-note');
    seedAccess({ limited: false, connectionIds: [] });

    client.current.setQueryData(assetsKey, [{ ...sampleAssets[0]!, origin: 'upload' as const }]);
    expect(render(studio)).not.toContain('creative-logo-button');
    client.current.removeQueries({ queryKey: key });
    client.current.removeQueries({ queryKey: accessKey });
  });

  it('seeds a campaign draft form from a creative asset and preserves per-variant creativeAssetId/mediaFileId round-trip', () => {
    const form = formFromCreative(sampleAssets[0]!, 1, 'traffic', 'sandbox_ads');
    expect(form.mediaFileId).toBe(FILE_ID);
    expect(form.variants).toHaveLength(3);
    // Chosen variant index 1 becomes the first variant in the draft.
    expect(form.variants[0]?.headline).toBe('Thử vị cà phê Mộc');
    expect(form.variants[0]?.creativeAssetId).toBe(ASSET_ID);
    expect(form.variants[0]?.mediaFileId).toBe(FILE_ID);

    const plan = formToPlan(form, 'sandbox_ads');
    expect(plan.variants?.[0]).toMatchObject({ creativeAssetId: ASSET_ID, mediaFileId: FILE_ID });
    const roundTrip = planToForm(plan, 'sandbox_ads');
    expect(roundTrip.variants[0]).toMatchObject({ creativeAssetId: ASSET_ID, mediaFileId: FILE_ID });

    // Detaching one of three variants explicitly sets mediaFileId: null so it does not inherit plan.mediaFileId at launch.
    const detachedForm = {
      ...roundTrip,
      variants: roundTrip.variants.map((v, i) => (i === 0 ? { ...v, creativeAssetId: undefined, mediaFileId: null } : v)),
    };
    const detachedPlan = formToPlan(detachedForm, 'sandbox_ads');
    expect(detachedPlan.mediaFileId).toBe(FILE_ID);
    expect(detachedPlan.variants?.[0]?.mediaFileId).toBeNull();
    expect(detachedPlan.variants?.[0]?.creativeAssetId).toBeUndefined();
    expect(detachedPlan.variants?.[1]?.mediaFileId).toBe(FILE_ID);
    const detachedRoundTrip = planToForm(detachedPlan, 'sandbox_ads');
    expect(detachedRoundTrip.variants[0]?.mediaFileId).toBeNull();
    expect(detachedRoundTrip.variants[1]?.mediaFileId).toBe(FILE_ID);

    // Text-only platforms (e.g. Google Ads) receive copy variants only without unsupported media IDs.
    const googleForm = formFromCreative(sampleAssets[0]!, 0, 'traffic', 'google_ads');
    expect(googleForm.mediaFileId).toBe('');
    expect(googleForm.variants[0]?.mediaFileId).toBeUndefined();
    expect(googleForm.variants[0]?.creativeAssetId).toBeUndefined();

    // X Ads enforces combined tweet length (headline + primaryText + link reserve <= 280) without unsupported media IDs.
    const longAsset: AdsCreativeAssetView = {
      ...sampleAssets[0]!,
      headline: 'A'.repeat(60),
      primaryText: 'B'.repeat(240),
      copyVariants: [
        { headline: 'A'.repeat(60), primaryText: 'B'.repeat(240), callToAction: 'learn_more' },
        { headline: 'C'.repeat(95), primaryText: 'D'.repeat(400), callToAction: 'shop_now' },
      ],
    };
    const xForm = formFromCreative(longAsset, 0, 'traffic', 'x_ads');
    expect(xForm.mediaFileId).toBe('');
    expect(xForm.variants[0]?.mediaFileId).toBeUndefined();
    for (const v of xForm.variants) {
      expect(v.headline.length).toBeGreaterThan(0);
      expect(v.primaryText.length).toBeGreaterThan(0);
      expect(xTweetLength(v.headline, v.primaryText)).toBeLessThanOrEqual(X_TWEET_MAX_LENGTH);
    }

    // Meta Messenger enforces send_message across all variants even when the asset copy used another CTA.
    const metaMessengerForm = formFromCreative(sampleAssets[0]!, 0, 'messenger', 'meta_ads');
    expect(metaMessengerForm.variants.every((v) => v.callToAction === 'send_message')).toBe(true);
  });

  it('renders attached ad creative media inside the campaign launch approval preview card', () => {
    const html = render(
      <AdsPlanPreview
        plan={{
          amount: '700.000 ₫',
          spend: '7 ngày, mỗi ngày 100.000 ₫.',
          objective: 'Lượt truy cập',
          schedule: 'Từ 2027-01-02 đến 2027-01-08',
          audience: { locations: 'Việt Nam', age: 'Từ 20 đến 45', gender: 'Tất cả', interests: 'cà phê' },
          placements: 'Tự động',
          destination: { shown: 'https://moc.example.com', full: null },
          ads: [
            {
              headline: { shown: 'Cà phê rang mộc Đà Lạt', full: null },
              primaryText: { shown: 'Hương vị rang mộc dành cho văn phòng.', full: null },
              button: 'Tìm hiểu thêm',
              mediaFileId: FILE_ID,
            },
          ],
        }}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="creative-preview-frame"');
    expect(html).toContain(`data-file-id="${FILE_ID}"`);
    expect(html).toContain('Cà phê rang mộc Đà Lạt');
  });
});
