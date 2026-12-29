// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for MeetingMediaDropzone (#13870):
// drag-and-drop highlight/drop, MIME/size/empty validation, real progress bar outside aria-live,
// cancel, cancelled/retry state, remove, uploaded badge, disabled state, and reduced-motion classes.
import { act } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingMediaDropzone } = await import('../src/components/meeting-media-dropzone.tsx');

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('missing node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function dispatchDrop(node: FakeDomNode, file: File): void {
  const event = {
    type: 'drop',
    bubbles: true,
    cancelable: true,
    preventDefault: vi.fn(),
    dataTransfer: { files: [file] },
  };
  node.dispatchEvent(event);
}

describe('MeetingMediaDropzone (#13870)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mount(props: Parameters<typeof MeetingMediaDropzone>[0], locale: 'vi' | 'en' = 'en') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const renderProps = async (next: Parameters<typeof MeetingMediaDropzone>[0]) => {
      await act(async () => {
        root.render(
          <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
            <MeetingMediaDropzone {...next} />
          </IntlProvider>,
        );
      });
    };
    await renderProps(props);
    return { container, renderProps };
  }

  it('preserves the native file input and accepts valid dragged files while rejecting invalid ones', async () => {
    const onFileChange = vi.fn();
    const { container } = await mount({
      id: 'meeting-audio',
      testId: 'record-upload-audio',
      kind: 'audio',
      file: null,
      onFileChange,
    });

    const input = container.querySelector('#meeting-audio')!;
    expect(input.getAttribute('type')).toBe('file');
    expect(input.getAttribute('data-testid')).toBe('record-upload-audio');
    expect(input.getAttribute('accept')).toContain('audio/*');

    const dropzone = container.querySelector('[data-testid="meeting-audio-dropzone"]')!;
    const pickBtn = container.querySelector('[data-testid="meeting-audio-pick"]')!;
    expect(pickBtn.getAttribute('class') ?? '').toContain('max-md:min-h-11');

    // Drag enter highlights dropzone cleanly.
    await act(async () => {
      dropzone.dispatchEvent({ type: 'dragenter', bubbles: true, cancelable: true, preventDefault: vi.fn() });
    });
    expect(dropzone.getAttribute('data-dragging')).toBe('true');

    // Invalid file type shows validation error and never propagates the bad file.
    await act(async () => {
      dispatchDrop(dropzone, new File(['hello'], 'notes.txt', { type: 'text/plain' }));
    });
    expect(dropzone.getAttribute('data-dragging')).toBe('false');
    expect(container.querySelector('[data-testid="meeting-audio-validation-error"]')).not.toBeNull();
    expect(onFileChange).toHaveBeenLastCalledWith(null);

    // Valid dropped audio file clears validation error and invokes onFileChange.
    const audio = new File(['audio-data'], 'standup.m4a', { type: 'audio/mp4' });
    await act(async () => {
      dispatchDrop(dropzone, audio);
    });
    expect(container.querySelector('[data-testid="meeting-audio-validation-error"]')).toBeNull();
    expect(onFileChange).toHaveBeenLastCalledWith(audio);
  });

  it('renders honest progress bar outside aria-live, supports cancel/retry/remove, and respects reduced motion', async () => {
    const onFileChange = vi.fn();
    const onCancel = vi.fn();
    const onRetry = vi.fn();
    const file = new File([new Uint8Array(1024)], 'call.mp4', { type: 'video/mp4' });

    const { container, renderProps } = await mount({
      id: 'meeting-audio',
      kind: 'audio',
      file,
      onFileChange,
      progress: { loaded: 512, total: 1024, percent: 50 },
      onCancel,
      onRetry,
    });

    expect(container.querySelector('[data-testid="meeting-audio-filename"]')!.textContent).toBe('call.mp4');
    expect(container.querySelector('[data-testid="meeting-audio-extract-note"]')).not.toBeNull();

    const bar = container.querySelector('[data-testid="meeting-audio-progress"]')!;
    expect(bar.getAttribute('role')).toBe('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('50');
    expect(bar.getAttribute('aria-live')).toBeNull();

    const barFill = bar.children[0] as FakeDomNode;
    expect(barFill.getAttribute('class') ?? '').toContain('motion-reduce:transition-none');
    expect(container.querySelector('[data-testid="meeting-audio-progress-text"]')!.textContent).toContain('50%');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-audio-cancel"]'));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Cancelled state shows calm status + Retry action.
    await renderProps({
      id: 'meeting-audio',
      kind: 'audio',
      file,
      onFileChange,
      progress: null,
      cancelled: true,
      onCancel,
      onRetry,
    });
    const cancelled = container.querySelector('[data-testid="meeting-audio-cancelled"]')!;
    expect(cancelled.getAttribute('role')).toBe('status');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-audio-retry"]'));
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    // Remove button clears file selection.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-audio-remove"]'));
    });
    expect(onFileChange).toHaveBeenCalledWith(null);

    // Uploaded badge locks replacement and removal.
    await renderProps({
      id: 'meeting-audio',
      kind: 'audio',
      file,
      onFileChange,
      uploaded: true,
    });
    expect(container.querySelector('[data-testid="meeting-audio-uploaded-badge"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="meeting-audio-remove"]')).toBeNull();
    expect(container.querySelector('#meeting-audio')!.disabled).toBe(true);
  });
});
