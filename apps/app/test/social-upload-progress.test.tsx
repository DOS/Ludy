// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_SOCIAL_VIDEO_BYTES } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { isSocialVideoFile, isUploadAborted, resolveSocialVideoMaxBytes, resolveSocialVideoMaxMb } from '../src/lib/social-upload.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const configRef = vi.hoisted(() => ({ current: { aiEnabled: false, stockPhotos: false, socialVideoMaxBytes: undefined as number | undefined } }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: client.current,
    errorMessage: (e: unknown) => String(e),
    fetchFile: () => Promise.reject(new Error('not fetched')),
    uploadFiles: () => Promise.reject(new Error('not used')),
  };
});

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => configRef.current }));

const { MediaField, UploadProgressPanel } = await import('../src/components/social-media.tsx');

function renderHtml(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('Social video upload helpers and progress UI (#414)', () => {
  beforeEach(() => {
    client.current.clear();
    configRef.current = { aiEnabled: false, stockPhotos: false, socialVideoMaxBytes: undefined };
  });

  it('resolves Social video size caps, detects MP4/MOV video files, and identifies AbortError', () => {
    expect(resolveSocialVideoMaxBytes(undefined)).toBe(MAX_SOCIAL_VIDEO_BYTES);
    expect(resolveSocialVideoMaxMb(undefined)).toBe(500);
    expect(resolveSocialVideoMaxBytes(250 * 1024 * 1024)).toBe(250 * 1024 * 1024);
    expect(resolveSocialVideoMaxMb(250 * 1024 * 1024)).toBe(250);
    // Values out of range fall back to MAX_SOCIAL_VIDEO_BYTES.
    expect(resolveSocialVideoMaxBytes(MAX_SOCIAL_VIDEO_BYTES + 1)).toBe(MAX_SOCIAL_VIDEO_BYTES);
    expect(resolveSocialVideoMaxBytes(100)).toBe(MAX_SOCIAL_VIDEO_BYTES);

    expect(isSocialVideoFile({ type: 'video/mp4', name: 'clip.mp4' })).toBe(true);
    expect(isSocialVideoFile({ type: 'video/quicktime', name: 'reel.mov' })).toBe(true);
    expect(isSocialVideoFile({ type: '', name: 'product.MOV' })).toBe(true);
    expect(isSocialVideoFile({ type: 'image/png', name: 'banner.png' })).toBe(false);

    expect(isUploadAborted(new DOMException('Upload aborted', 'AbortError'))).toBe(true);
    expect(isUploadAborted(new Error('network'))).toBe(false);
  });

  it('renders UploadProgressPanel with accessible progressbar, tabular-nums percentage, 44px mobile cancel button, and no native title', () => {
    const html = renderHtml(
      <UploadProgressPanel
        progress={{ loaded: 210_000_000, total: 500_000_000, percent: 42, fileIndex: 0, fileCount: 1, filename: 'launch-reel.mp4' }}
        onCancel={() => undefined}
      />,
      'vi',
    );
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="42"');
    expect(html).toContain('aria-valuemin="0"');
    expect(html).toContain('aria-valuemax="100"');
    expect(html).toContain('tabular-nums');
    expect(html).toContain('42%');
    expect(html).toContain('launch-reel.mp4');
    expect(html).toContain('Hủy tải lên');
    expect(html).toContain('max-md:min-h-11');
    expect(html).not.toContain(' title="');

    const multiEn = renderHtml(
      <UploadProgressPanel
        progress={{ loaded: 50, total: 100, percent: 50, fileIndex: 1, fileCount: 3, filename: 'clip-2.mov' }}
        onCancel={() => undefined}
      />,
      'en',
    );
    expect(multiEn).toContain('Uploading 2/3: clip-2.mov');
    expect(multiEn).toContain('Cancel upload');
  });

  it('shows dynamic socialVideoMaxBytes in MediaField helper copy', () => {
    configRef.current.socialVideoMaxBytes = 300 * 1024 * 1024;
    const viHtml = renderHtml(<MediaField media={[]} disabled={false} onChange={() => undefined} />, 'vi');
    expect(viHtml).toContain('video MP4 hoặc MOV đến 300 MB');

    const enHtml = renderHtml(<MediaField media={[]} disabled={false} onChange={() => undefined} />, 'en');
    expect(enHtml).toContain('MP4 or MOV video up to 300 MB');
  });
});
