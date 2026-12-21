// SPDX-License-Identifier: AGPL-3.0-only
// Component tests for TranscriptAttach .docx and .pdf extraction flow (#7688 Slice 3).
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TRANSCRIPT_EXTRACT_MAX_BYTES, type TranscriptExtractReady } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { ApiError } from '../src/lib/errors.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const apiMock = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  attachCalls: [] as Array<{ meetingId: string; format: string; text: string }>,
  extract: vi.fn<(file: File, options?: { signal?: AbortSignal }) => Promise<TranscriptExtractReady>>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  apiMock.client = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'call') {
          return async (input?: unknown) => {
            if (path.join('.') === 'meetings.transcript.attachFile') {
              apiMock.attachCalls.push(input as { meetingId: string; format: string; text: string });
              return { meetingId: 'm1', segmentCount: 2 };
            }
            return {};
          };
        }
        if (prop === 'key') return () => path;
        // TranscriptAttach subscribes to the cached org.get answer (#10932); it never fetches it.
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: apiMock.client,
    errorMessage: String,
    extractMeetingTranscriptDocx: (file: File, options?: { signal?: AbortSignal }) => apiMock.extract(file, options),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { TranscriptAttach } = await import('../src/components/meeting-transcript-attach.tsx');

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PDF_MIME = 'application/pdf';
const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
const EXPECTED_ACCEPT =
  '.vtt,.srt,.txt,.docx,.pdf,text/vtt,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/pdf';

const domHarness = createScopedDomHarness();

async function mountAttach(locale: 'en' | 'vi' = 'vi') {
  const body = domHarness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  await act(async () => {
    root.render(
      <QueryClientProvider client={apiMock.client}>
        <IntlProvider locale={locale} messages={catalog(locale)}>
          <TranscriptAttach meetingId="m1" />
        </IntlProvider>
      </QueryClientProvider>,
    );
  });
  return container;
}

async function pickFile(container: FakeDomNode, file: File | null) {
  const input = container.querySelector('input[type="file"]');
  expect(input).not.toBeNull();
  (input as unknown as { files: File[] }).files = file === null ? [] : [file];
  await act(async () => {
    input?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    await Promise.resolve();
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('TranscriptAttach .docx and .pdf support (#7688 Slice 3)', () => {
  beforeEach(() => {
    apiMock.attachCalls.length = 0;
    apiMock.extract.mockReset();
    apiMock.client.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders accept attribute with .docx and .pdf and localized hints without em dashes', () => {
    for (const locale of ['en', 'vi'] as const) {
      const html = renderToStaticMarkup(
        <QueryClientProvider client={apiMock.client}>
          <IntlProvider locale={locale} messages={catalog(locale)}>
            <TranscriptAttach meetingId="m1" />
          </IntlProvider>
        </QueryClientProvider>,
      );
      expect(html, locale).toContain(`accept="${EXPECTED_ACCEPT}"`);
      expect(html, locale).toContain('.docx');
      expect(html, locale).toContain('.pdf');
      expect(html, locale).not.toContain('\u2014');
    }

    expect(enMessages.meetings.transcript.attach.hint).toContain('.docx');
    expect(enMessages.meetings.transcript.attach.hint).toContain('.pdf');
    expect(viMessages.meetings.transcript.attach.hint).toContain('.docx');
    expect(viMessages.meetings.transcript.attach.hint).toContain('.pdf');
    expect(enMessages.meetings.transcript.attach.label).toContain('.docx, .pdf');
    expect(viMessages.meetings.transcript.attach.label).toContain('.docx, .pdf');
  });

  it('extracts .docx and .pdf via /api/meetings/transcript-extract, shows status while extracting, and attaches as txt', async () => {
    for (const sample of [
      {
        name: 'hop_tuan_12.docx',
        mime: DOCX_MIME,
        bytes: ZIP_BYTES,
        kind: 'docx' as const,
        text: 'Lan: Chào cả nhóm\nMinh: Bắt đầu họp nhé',
      },
      {
        name: 'bien_ban_hop.pdf',
        mime: PDF_MIME,
        bytes: PDF_BYTES,
        kind: 'pdf' as const,
        text: 'An: Báo cáo quý 3\nBình: Đã rõ mục tiêu',
      },
    ]) {
      apiMock.attachCalls.length = 0;
      apiMock.extract.mockReset();
      const pending = deferred<TranscriptExtractReady>();
      apiMock.extract.mockReturnValueOnce(pending.promise);

      const container = await mountAttach('vi');
      const file = new File([sample.bytes], sample.name, { type: sample.mime });
      await pickFile(container, file);

      expect(apiMock.extract).toHaveBeenCalledTimes(1);
      expect(apiMock.extract.mock.calls[0]?.[0]).toBe(file);
      expect(apiMock.extract.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

      // While extracting: live status message is shown and Submit is disabled.
      const status = container.querySelector('[role="status"]');
      expect(status?.textContent).toContain(viMessages.meetings.form.transcriptFileExtracting);
      const submitBtn = container.querySelector('button');
      expect(submitBtn?.hasAttribute('disabled')).toBe(true);

      await act(async () => {
        pending.resolve({
          status: 'ready',
          jobId: '00000000-0000-7000-8000-000000007688',
          kind: sample.kind,
          text: sample.text,
          chars: sample.text.length,
          lines: 2,
        });
        await Promise.resolve();
      });

      expect(container.querySelector('[data-testid="transcript-attach-extracting"]')).toBeNull();
      const readyText = container.querySelector('[data-testid="transcript-attach-ready"]')?.textContent ?? '';
      expect(readyText).toContain('2');
      expect(readyText).toContain(viMessages.meetings.form.transcriptFileEstimated);
      expect(submitBtn?.hasAttribute('disabled')).toBe(false);

      await act(async () => {
        submitBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(apiMock.attachCalls).toEqual([{ meetingId: 'm1', format: 'txt', text: sample.text }]);
      expect(container.querySelector('[data-testid="transcript-attach-done"]')?.textContent).toBe(viMessages.meetings.transcript.attach.done);

      await domHarness.teardownScopedDom();
    }
  });

  it('refuses .docm and .doc locally without calling extractMeetingTranscriptDocx', async () => {
    const container = await mountAttach('vi');
    for (const name of ['macro.docm', 'legacy.doc']) {
      await pickFile(container, new File([ZIP_BYTES], name));
      expect(apiMock.extract).not.toHaveBeenCalled();
      expect(container.textContent).toContain(viMessages.meetings.form.transcriptProblem.TRANSCRIPT_EXTRACT_MACRO_OR_OLD);
      expect(container.querySelector('input[type="file"]')?.getAttribute('aria-invalid')).toBe('true');
      expect(container.querySelector('button')?.hasAttribute('disabled')).toBe(true);
    }
  });

  it('refuses >10 MiB .docx and .pdf locally without calling extractMeetingTranscriptDocx', async () => {
    const container = await mountAttach('en');
    const oversized = new Uint8Array(TRANSCRIPT_EXTRACT_MAX_BYTES + 1);
    for (const sample of [
      { name: 'huge.docx', mime: DOCX_MIME },
      { name: 'huge.pdf', mime: PDF_MIME },
    ]) {
      await pickFile(container, new File([oversized], sample.name, { type: sample.mime }));
      expect(apiMock.extract).not.toHaveBeenCalled();
      expect(container.textContent).toContain(enMessages.meetings.form.transcriptProblem.TRANSCRIPT_EXTRACT_TOO_LARGE);
      expect(container.querySelector('button')?.hasAttribute('disabled')).toBe(true);
    }
  });

  it('maps server extract error codes to localized error copy', async () => {
    const codes = [
      'TRANSCRIPT_EXTRACT_PDF_PASSWORD',
      'TRANSCRIPT_EXTRACT_PDF_NO_TEXT',
      'TRANSCRIPT_EXTRACT_PDF_TOO_MANY_PAGES',
      'TRANSCRIPT_EXTRACT_TEXT_TOO_LONG',
    ] as const;

    const container = await mountAttach('vi');
    for (const code of codes) {
      apiMock.extract.mockRejectedValueOnce(new ApiError(code, 422, null));
      await pickFile(container, new File([PDF_BYTES], 'locked.pdf', { type: PDF_MIME }));
      expect(container.textContent).toContain(viMessages.meetings.form.transcriptProblem[code]);
      expect(container.querySelector('[data-testid="transcript-attach-ready"]')).toBeNull();
      expect(container.querySelector('button')?.hasAttribute('disabled')).toBe(true);
    }
  });

  it('aborts prior extraction on re-pick and ignores stale results', async () => {
    const first = deferred<TranscriptExtractReady>();
    const second = deferred<TranscriptExtractReady>();
    const signals: Array<AbortSignal | undefined> = [];
    apiMock.extract.mockImplementation((_file, options) => {
      signals.push(options?.signal);
      return signals.length === 1 ? first.promise : second.promise;
    });

    const container = await mountAttach('en');
    await pickFile(container, new File([PDF_BYTES], 'first.pdf', { type: PDF_MIME }));
    expect(signals[0]?.aborted).toBe(false);

    // Picking a second file aborts the first request immediately.
    await pickFile(container, new File([ZIP_BYTES], 'second.docx', { type: DOCX_MIME }));
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    // Resolve the second extraction first.
    await act(async () => {
      second.resolve({
        status: 'ready',
        jobId: '00000000-0000-7000-8000-000000007689',
        kind: 'docx',
        text: 'Lan: Line one\nMinh: Line two',
        chars: 28,
        lines: 2,
      });
      await Promise.resolve();
    });

    // Late resolution from the aborted first pick must be ignored.
    await act(async () => {
      first.resolve({
        status: 'ready',
        jobId: '00000000-0000-7000-8000-000000007688',
        kind: 'pdf',
        text: 'Stale: Only one stale line',
        chars: 26,
        lines: 1,
      });
      await Promise.resolve();
    });

    const submitBtn = container.querySelector('button');
    await act(async () => {
      submitBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await Promise.resolve();
    });

    expect(apiMock.attachCalls).toEqual([{ meetingId: 'm1', format: 'txt', text: 'Lan: Line one\nMinh: Line two' }]);
  });

  it('aborts an in-flight extraction on unmount', async () => {
    const pending = deferred<TranscriptExtractReady>();
    let capturedSignal: AbortSignal | undefined;
    apiMock.extract.mockImplementation((_file, options) => {
      capturedSignal = options?.signal;
      return pending.promise;
    });

    const container = await mountAttach('vi');
    await pickFile(container, new File([PDF_BYTES], 'slow.pdf', { type: PDF_MIME }));
    expect(capturedSignal?.aborted).toBe(false);

    await domHarness.teardownScopedDom();
    expect(capturedSignal?.aborted).toBe(true);
  });
});
