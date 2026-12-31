// SPDX-License-Identifier: AGPL-3.0-only
// "Add logo" on a Creative Studio picture (#14089), clicked on the shared fake DOM: the copy is uploaded once and saved as a new draft with the texts of
// the picture, and a retry after a refused save sends the same request again. The drawing itself needs a real canvas, so it is a stand-in here.
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdAccountView, AdsCreativeAssetView } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  data: {} as Record<string, unknown>,
  fetched: [] as string[],
  uploads: [] as Array<{ name: string; type: string; purpose: string }>,
  saves: [] as Array<Record<string, unknown>>,
  drawn: [] as unknown[],
  refuseSave: false,
  refuseDraw: false,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  state.queryClient = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        const name = path.join('.');
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => (name in state.data ? Promise.resolve(state.data[name]) : Promise.reject(new Error('not served'))),
          });
        }
        if (prop === 'mutationOptions') return (opts: Record<string, unknown> = {}) => ({ mutationFn: () => Promise.resolve({}), ...opts });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.queryClient,
    errorMessage: (e: unknown) => describeError(e, translator(), activeLocale()),
    fetchFile: (id: string) => {
      state.fetched.push(id);
      return Promise.resolve(new Blob([id]));
    },
    uploadFiles: (files: File[], purpose: string) => {
      state.uploads.push({ name: files[0]!.name, type: files[0]!.type, purpose });
      return Promise.resolve({ files: [{ fileId: `copy-${state.uploads.length}` }] });
    },
    client: {
      ads: {
        saveCreativeAsset: (input: Record<string, unknown>) => {
          state.saves.push(input);
          return state.refuseSave ? Promise.reject(Object.assign(new Error('Không lưu được'), { code: 'HTTP_500', status: 500 })) : Promise.resolve({ id: 'asset-2' });
        },
      },
    },
  };
});

vi.mock('../src/lib/social-watermark.ts', async (original) => ({
  ...(await original<typeof import('../src/lib/social-watermark.ts')>()),
  drawWatermark: (_image: Blob, mime: string, _logo: Blob, settings: unknown) => {
    state.drawn.push(settings);
    return state.refuseDraw ? Promise.reject(new Error('canvas')) : Promise.resolve({ blob: new Blob(['drawn']), type: mime, width: 512, height: 512 });
  },
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { AdsCreativeStudio } = await import('../src/components/ads-creative-studio.tsx');

const at = '2026-12-31T00:00:00.000Z';
const logo = { fileId: 'logo-file', mime: 'image/png', corner: 'bottom_right', scalePercent: 20, opacityPercent: 80, updatedAt: at };
const copyVariants: AdsCreativeAssetView['copyVariants'] = [
  { headline: 'Moc coffee', primaryText: 'Fresh every morning.', callToAction: 'learn_more' },
  { headline: 'Try Moc', primaryText: 'For the whole office.', callToAction: 'shop_now' },
];
const picture: AdsCreativeAssetView = {
  id: 'asset-1',
  fileId: 'picture-file',
  filename: 'ads-template-1x1.png',
  contentType: 'image/png',
  imageWidth: 512,
  imageHeight: 512,
  aspectRatio: '1:1',
  headline: 'Moc coffee',
  primaryText: 'Fresh every morning.',
  cta: 'learn_more',
  copyVariants,
  promptSummary: 'Moc coffee for offices',
  origin: 'template',
  status: 'approved',
  styleProfileId: null,
  createdBy: 'u1',
  createdAt: at,
  updatedAt: at,
};
const account = { id: 'acc-1', provider: 'sandbox_ads', name: 'Shop', currency: 'VND', timeZone: 'Asia/Ho_Chi_Minh' } as unknown as AdAccountView;

async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('Add logo on a Creative Studio picture (#14089)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.data = { 'ads.creativeAssets': [picture], 'ads.creativeRequests': [], 'social.watermark.get': logo, 'social.channelAccess.mine': { limited: false, connectionIds: [] } };
    state.fetched = [];
    state.uploads = [];
    state.saves = [];
    state.drawn = [];
    state.refuseSave = false;
    state.refuseDraw = false;
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  async function mount() {
    const body = domHarness.installScopedDom();
    setActiveLocale('en');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <I18nProvider>
            <AdsCreativeStudio account={account} aiOn={false} onAttachToDraft={() => undefined} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    const button = () => container.querySelector('[data-testid="creative-logo-button"]');
    await waitUntil(() => button() !== null, 'the Add logo button');
    const click = async () => {
      await act(async () => {
        button()!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
    };
    return { container, click };
  }

  it('saves one copy as a new draft with the same texts, and leaves the picture alone', async () => {
    const { container, click } = await mount();
    // The card shows the whole picture, so the logo near its edge can be checked.
    await waitUntil(() => container.querySelector('img') !== null, 'the preview');
    expect(container.querySelector('img')!.className).toContain('object-contain');
    await click();
    await waitUntil(() => state.saves.length === 1, 'the copy is saved');
    expect(state.fetched).toEqual(expect.arrayContaining(['picture-file', 'logo-file']));
    expect(state.drawn).toEqual([logo]);
    expect(state.uploads).toEqual([{ name: 'ads-template-1x1-logo.png', type: 'image/png', purpose: 'social' }]);
    const { idempotencyKey, ...saved } = state.saves[0]!;
    expect(String(idempotencyKey)).toMatch(/^[0-9a-f-]{36}$/);
    // No assetId: the save makes a new picture and never writes to the first one.
    expect(saved).toEqual({
      fileId: 'copy-1',
      aspectRatio: '1:1',
      headline: 'Moc coffee',
      primaryText: 'Fresh every morning.',
      cta: 'learn_more',
      copyVariants,
      promptSummary: 'Moc coffee for offices',
      status: 'draft',
      styleProfileId: null,
    });
  });

  it('sends the same request again after a refused save, with no second upload', async () => {
    state.refuseSave = true;
    const { container, click } = await mount();
    await click();
    await waitUntil(() => container.querySelector('[role="alert"]') !== null, 'the refusal is shown');
    state.refuseSave = false;
    await click();
    await waitUntil(() => state.saves.length === 2, 'the save is sent again');
    expect(state.uploads).toHaveLength(1);
    expect(state.saves[1]).toEqual(state.saves[0]);
  });

  it('says so when the logo cannot be drawn, and uploads nothing', async () => {
    state.refuseDraw = true;
    const { container, click } = await mount();
    await click();
    await waitUntil(() => container.textContent.includes('The logo could not be added to the picture; try again'), 'the message');
    expect(state.uploads).toHaveLength(0);
    expect(state.saves).toHaveLength(0);
  });
});
