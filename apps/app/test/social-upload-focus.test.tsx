// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM keyboard focus test for MediaField upload cancellation (#9818).
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { UploadProgress } from '../src/lib/social-upload.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type UploadOptions = {
  onProgress?: ((progress: UploadProgress) => void) | undefined;
  signal?: AbortSignal | undefined;
};

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  aborted: false,
  completeNext: null as ((files: Array<{ fileId: string }>) => void) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({ queryKey: path, queryFn: async () => null });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      social: {
        stockPhotos: {
          status: async () => ({ enabled: false }),
        },
      },
    },
    queryClient: state.client,
    errorMessage: (e: unknown) => String(e),
    fetchFile: () => Promise.reject(new Error('not fetched')),
    uploadFiles: (files: File[], _purpose: string, _orgId?: string, options?: UploadOptions) =>
      new Promise<{ files: Array<{ fileId: string }> }>((resolve, reject) => {
        const first = files[0];
        options?.onProgress?.({
          loaded: 50,
          total: 100,
          percent: 50,
          fileIndex: 0,
          fileCount: files.length,
          filename: first?.name ?? 'clip.mp4',
        });
        const onAbort = () => {
          state.aborted = true;
          reject(new DOMException('Upload aborted', 'AbortError'));
        };
        if (options?.signal?.aborted) {
          onAbort();
          return;
        }
        options?.signal?.addEventListener('abort', onAbort, { once: true });
        state.completeNext = (stored) => {
          options?.signal?.removeEventListener('abort', onAbort);
          resolve({ files: stored });
        };
      }),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, stockPhotos: false, socialVideoMaxBytes: undefined }),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MediaField } = await import('../src/components/social-media.tsx');

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

describe('MediaField upload cancel focus restoration (#9818)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.client.clear();
    state.aborted = false;
    state.completeNext = null;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('restores keyboard focus to the upload trigger button after cancelling an active upload', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const messages = catalog('vi');
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={messages}>
            <MediaField media={[]} disabled={false} onChange={() => undefined} />
          </IntlProvider>
        </QueryClientProvider>,
      );
      await flush();
    });

    const uploadButton = container.querySelectorAll('button').find((b) => b.textContent.includes(messages.social.addImages));
    expect(uploadButton).toBeDefined();
    expect(uploadButton?.disabled).toBe(false);

    const fileInput = container.querySelector('input[type="file"]');
    expect(fileInput).not.toBeNull();
    (fileInput as unknown as { files: File[] }).files = [new File(['video'], 'launch.mp4', { type: 'video/mp4' })];

    await act(async () => {
      fileInput!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      await flush();
    });

    expect(container.querySelector('[role="progressbar"]')).not.toBeNull();
    expect(uploadButton?.disabled).toBe(true);

    const cancelButton = container.querySelectorAll('button').find((b) => b.textContent.includes(messages.social.uploadCancel));
    expect(cancelButton).toBeDefined();
    cancelButton!.focus();
    expect(document.activeElement).toBe(cancelButton);

    await act(async () => {
      cancelButton!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flush();
    });

    expect(state.aborted).toBe(true);
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    expect(uploadButton?.disabled).toBe(false);
    expect(document.activeElement).toBe(uploadButton);
  });

  it('does not steal keyboard focus when an upload completes normally without cancellation', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const messages = catalog('vi');
    const onChange = vi.fn();
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={messages}>
            <MediaField media={[]} disabled={false} onChange={onChange} />
          </IntlProvider>
        </QueryClientProvider>,
      );
      await flush();
    });

    const uploadButton = container.querySelectorAll('button').find((b) => b.textContent.includes(messages.social.addImages));
    const libraryButton = container.querySelectorAll('button').find((b) => b.textContent.includes(messages.social.libraryOpen));
    expect(uploadButton).toBeDefined();
    expect(libraryButton).toBeDefined();

    const fileInput = container.querySelector('input[type="file"]');
    (fileInput as unknown as { files: File[] }).files = [new File(['video'], 'launch.mp4', { type: 'video/mp4' })];

    await act(async () => {
      fileInput!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      await flush();
    });

    libraryButton!.focus();
    expect(document.activeElement).toBe(libraryButton);

    await act(async () => {
      state.completeNext?.([{ fileId: 'file-1' }]);
      await flush();
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(libraryButton);
  });
});
