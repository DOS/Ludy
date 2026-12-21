// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for TranscriptExport (#10880): cross-meeting/cross-org/unmounted completion fencing,
// synchronous inFlightRef double-click lock, saveBase64File error recovery without wedging status,
// server filename sanitization (C0/C1 controls, bidi/Cf, Unicode Tags, lone surrogates, path separators,
// NFC normalization, length cap, safe fallback), and button aria-busy + useId aria-describedby a11y.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TRANSCRIPT_EXPORT_MIMES,
  TRANSCRIPT_EXPORT_NAME_MAX,
  type TranscriptExport as TranscriptExportFile,
  type TranscriptExportFormat,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  downloadCall: vi.fn<
    (input: { meetingId: string; format: TranscriptExportFormat }) => Promise<TranscriptExportFile>
  >(),
  saveBase64File: vi.fn<(file: { filename: string; mimeType: string; contentBase64: string }) => void>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });

  return {
    orpc: {
      meetings: {
        transcript: {
          download: {
            call: (input: { meetingId: string; format: TranscriptExportFormat }) => state.downloadCall(input),
          },
        },
      },
    },
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/lib/save-file.ts', () => ({
  saveBase64File: (file: { filename: string; mimeType: string; contentBase64: string }) =>
    state.saveBase64File(file),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { TranscriptExport, sanitizeTranscriptExportFilename } = await import(
  '../src/components/meeting-transcript-export.tsx'
);

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 25; i += 1) {
    await Promise.resolve();
  }
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

const MEETING_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const MEETING_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';
const SAMPLE_BASE64 = Buffer.from('[00:00:05] Ha: Chao\n', 'utf8').toString('base64');

function exportFile(
  format: TranscriptExportFormat,
  over: Partial<TranscriptExportFile> = {},
): TranscriptExportFile {
  return {
    format,
    filename: `Bản ghi - Họp - 2026-12-21.${format}`,
    mimeType: TRANSCRIPT_EXPORT_MIMES[format],
    bytes: 20,
    lines: 1,
    contentBase64: SAMPLE_BASE64,
    ...over,
  };
}

describe('sanitizeTranscriptExportFilename pure helper (#10880)', () => {
  it('preserves clean Vietnamese and ASCII filenames and normalizes NFD Vietnamese to NFC', () => {
    expect(sanitizeTranscriptExportFilename('Bản ghi - Họp - 2026-12-21.srt', 'srt')).toBe(
      'Bản ghi - Họp - 2026-12-21.srt',
    );
    const nfd = 'Ba\u0309n ghi - Ho\u0323p tua\u0302\u0300n.txt';
    const sanitized = sanitizeTranscriptExportFilename(nfd, 'txt');
    expect(sanitized).toBe('Bản ghi - Họp tuần.txt');
    expect(sanitized).toBe(sanitized.normalize('NFC'));
  });

  it('strips C0/C1 controls, bidi/zero-width Cf, Unicode Tags, lone surrogates, and path separators', () => {
    const hostile =
      '../dir\\sub/\x00\x07\x1F\x7F\x85\x9F\u202E\u2066\u2069\u200B\uFEFF\u{E0001}\u{E0041}\u{E007F}\uD800Họp\uDC00 😀.docx';
    const sanitized = sanitizeTranscriptExportFilename(hostile, 'docx');
    expect(sanitized).toBe('dirsubHọp 😀.docx');
    expect(sanitized).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}\u{E0000}-\u{E007F}\\/]/u);
  });

  it('caps oversized filenames without splitting surrogate pairs and preserves matching extension', () => {
    const maxLen = TRANSCRIPT_EXPORT_NAME_MAX + 8;
    const longAscii = `${'a'.repeat(300)}.srt`;
    const cutAscii = sanitizeTranscriptExportFilename(longAscii, 'srt');
    expect(cutAscii.length).toBeLessThanOrEqual(maxLen);
    expect(cutAscii.endsWith('.srt')).toBe(true);

    const longEmoji = `${'😀'.repeat(100)}.docx`;
    const cutEmoji = sanitizeTranscriptExportFilename(longEmoji, 'docx');
    expect(cutEmoji.length).toBeLessThanOrEqual(maxLen);
    expect(cutEmoji.endsWith('.docx')).toBe(true);
    expect(cutEmoji).not.toMatch(/\p{Cs}/u);

    expect(sanitizeTranscriptExportFilename('meeting\u202Etxt.exe', 'txt')).toBe('meetingtxt.exe.txt');
    expect(sanitizeTranscriptExportFilename('CON.txt', 'txt')).toBe('_CON.txt');
    expect(sanitizeTranscriptExportFilename('nul.notes.srt', 'srt')).toBe('_nul.notes.srt');
  });

  it('falls back to a safe format-matched filename when empty, punctuation-only, invisible-only, or non-string', () => {
    const emptyCases: unknown[] = [
      '',
      '   ',
      '.',
      '..',
      '...',
      '///',
      '\\\\\\',
      '../..',
      '\x00\x1F\x85\u202E\u200B\u{E0041}\uD800',
      null,
      undefined,
      123,
    ];
    for (const raw of emptyCases) {
      expect(sanitizeTranscriptExportFilename(raw, 'txt'), String(raw)).toBe('transcript.txt');
      expect(sanitizeTranscriptExportFilename(raw, 'srt'), String(raw)).toBe('transcript.srt');
      expect(sanitizeTranscriptExportFilename(raw, 'docx'), String(raw)).toBe('transcript.docx');
    }
  });
});

describe('TranscriptExport mounted StrictMode hardening (#10880)', () => {
  const harness = createScopedDomHarness();
  let container: FakeDomNode;
  let root: Root;

  const renderMounted = async (node: ReactNode, locale: 'en' | 'vi' = 'en') => {
    await act(async () => {
      root.render(
        <StrictMode>
          <QueryClientProvider client={state.client}>
            <IntlProvider locale={locale} messages={catalog(locale)}>
              {node}
            </IntlProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      await flushMicrotasks();
    });
  };

  beforeEach(() => {
    state.client.clear();
    state.downloadCall.mockReset();
    state.saveBase64File.mockReset();
    setCurrentOrg('org-a');

    const body = harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;

    container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as HTMLElement);
    harness.setMountedRoot(root);
  });

  afterEach(async () => {
    setCurrentOrg(null);
    vi.useRealTimers();
    await harness.teardownScopedDom();
  });

  it('fences saveBase64File and UI state across meeting switches (M1 -> M2 and M1 -> M2 -> M1)', async () => {
    const req1 = createDeferred<TranscriptExportFile>();
    state.downloadCall.mockReturnValueOnce(req1.promise);

    await renderMounted(<TranscriptExport meetingId={MEETING_1} />);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="transcript-export-txt"]'));
      await flushMicrotasks();
    });
    expect(state.downloadCall).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="transcript-export-txt"]')?.getAttribute('aria-busy')).toBe('true');

    // Switch to meeting 2 while meeting 1 export is still in flight: status resets and buttons re-enable immediately.
    await renderMounted(<TranscriptExport meetingId={MEETING_2} />);
    expect(container.querySelector('[data-testid="transcript-export-status"]')?.textContent).toBe('');
    expect(container.querySelector('[data-testid="transcript-export-txt"]')?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="transcript-export-txt"]')?.getAttribute('aria-busy')).toBe('false');

    // Switch back to meeting 1 (M1 -> M2 -> M1): epoch bumped, so original M1 completion must still be ignored.
    await renderMounted(<TranscriptExport meetingId={MEETING_1} />);

    await act(async () => {
      req1.resolve(exportFile('txt', { filename: 'stale-meeting-1.txt' }));
      await flushMicrotasks();
    });
    expect(state.saveBase64File).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="transcript-export-status"]')?.textContent).toBe('');
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // Late rejection from an earlier meeting must also not leak an error alert onto the current meeting.
    const req2 = createDeferred<TranscriptExportFile>();
    state.downloadCall.mockReturnValueOnce(req2.promise);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="transcript-export-srt"]'));
      await flushMicrotasks();
    });
    await renderMounted(<TranscriptExport meetingId={MEETING_2} />);

    await act(async () => {
      req2.reject(new Error('stale-meeting-1-error'));
      await flushMicrotasks();
    });
    expect(state.saveBase64File).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[data-testid="transcript-export-status"]')?.textContent).toBe('');
  });

  it('fences saveBase64File and UI state across org switches (A -> B, A -> B -> A, and mid-flight org change)', async () => {
    const reqOrgA = createDeferred<TranscriptExportFile>();
    state.downloadCall.mockReturnValueOnce(reqOrgA.promise);

    await renderMounted(<TranscriptExport meetingId={MEETING_1} />);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="transcript-export-srt"]'));
      await flushMicrotasks();
    });
    expect(state.downloadCall).toHaveBeenCalledTimes(1);

    // Switch org A -> B on the same meetingId prop: state clears and epoch bumps.
    setCurrentOrg('org-b');
    await renderMounted(<TranscriptExport meetingId={MEETING_1} />);
    expect(container.querySelector('[data-testid="transcript-export-status"]')?.textContent).toBe('');
    expect(container.querySelector('[data-testid="transcript-export-srt"]')?.disabled).toBe(false);

    // Switch back org B -> A before org A's original RPC resolves: epoch fence still blocks download bleed.
    setCurrentOrg('org-a');
    await renderMounted(<TranscriptExport meetingId={MEETING_1} />);

    await act(async () => {
      reqOrgA.resolve(exportFile('srt', { filename: 'org-a-stale.srt' }));
      await flushMicrotasks();
    });
    expect(state.saveBase64File).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="transcript-export-status"]')?.textContent).toBe('');

    // Mid-flight org switch without a React re-render before the RPC settles must also fence saveBase64File.
    const reqMidFlight = createDeferred<TranscriptExportFile>();
    state.downloadCall.mockReturnValueOnce(reqMidFlight.promise);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="transcript-export-docx"]'));
      await flushMicrotasks();
    });
    setCurrentOrg('org-b');

    await act(async () => {
      reqMidFlight.resolve(exportFile('docx', { filename: 'midflight-org-a.docx' }));
      await flushMicrotasks();
    });
    expect(state.saveBase64File).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="transcript-export-status"]')?.textContent).toBe('');
    expect(container.querySelector('[data-testid="transcript-export-docx"]')?.disabled).toBe(false);
  });

  it('fences unmounted completions so late RPC resolves never invoke saveBase64File', async () => {
    const req = createDeferred<TranscriptExportFile>();
    state.downloadCall.mockReturnValueOnce(req.promise);

    await renderMounted(<TranscriptExport meetingId={MEETING_1} />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="transcript-export-docx"]'));
      await flushMicrotasks();
    });
    expect(state.downloadCall).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
      await flushMicrotasks();
    });
    harness.setMountedRoot(null);

    await act(async () => {
      req.resolve(exportFile('docx', { filename: 'unmounted.docx' }));
      await flushMicrotasks();
    });
    expect(state.saveBase64File).not.toHaveBeenCalled();
  });

  it('enforces a synchronous inFlightRef lock on rapid double-clicks within one frame and unlocks after settle', async () => {
    const req1 = createDeferred<TranscriptExportFile>();
    state.downloadCall.mockReturnValueOnce(req1.promise);

    await renderMounted(<TranscriptExport meetingId={MEETING_1} />);

    const txtBtn = container.querySelector('[data-testid="transcript-export-txt"]');
    const srtBtn = container.querySelector('[data-testid="transcript-export-srt"]');

    // Two clicks on TXT and one on SRT in the same synchronous tick before React re-renders disabled.
    await act(async () => {
      clickNode(txtBtn);
      clickNode(txtBtn);
      clickNode(srtBtn);
      await flushMicrotasks();
    });
    expect(state.downloadCall).toHaveBeenCalledTimes(1);
    expect(state.downloadCall).toHaveBeenCalledWith({ meetingId: MEETING_1, format: 'txt' });

    await act(async () => {
      req1.resolve(exportFile('txt'));
      await flushMicrotasks();
    });
    expect(state.saveBase64File).toHaveBeenCalledTimes(1);

    // Once settled, the synchronous lock is released and a new export succeeds.
    state.downloadCall.mockResolvedValueOnce(exportFile('srt'));
    await act(async () => {
      clickNode(container.querySelector('[data-testid="transcript-export-srt"]'));
      await flushMicrotasks();
    });
    expect(state.downloadCall).toHaveBeenCalledTimes(2);
    expect(state.saveBase64File).toHaveBeenCalledTimes(2);
  });

  it('catches saveBase64File failures cleanly, clears downloading status, renders localized alert, and allows retry', async () => {
    state.downloadCall.mockResolvedValueOnce(exportFile('txt', { contentBase64: '!!!invalid-base64!!!' }));
    state.saveBase64File.mockImplementationOnce(() => {
      throw new DOMException('Invalid base64', 'InvalidCharacterError');
    });

    await renderMounted(<TranscriptExport meetingId={MEETING_1} />, 'vi');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="transcript-export-txt"]'));
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-testid="transcript-export-status"]')?.textContent).toBe('');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(viMessages.common.error);
    expect(container.querySelector('[data-testid="transcript-export-txt"]')?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="transcript-export-txt"]')?.getAttribute('aria-busy')).toBe('false');

    // Retry succeeds and clears the error banner.
    state.downloadCall.mockResolvedValueOnce(exportFile('txt', { filename: 'Họp.txt' }));
    await act(async () => {
      clickNode(container.querySelector('[data-testid="transcript-export-txt"]'));
      await flushMicrotasks();
    });

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[data-testid="transcript-export-status"]')?.textContent).toContain('Họp.txt');
  });

  it('sanitizes hostile server filenames before calling saveBase64File and updating the aria-live status banner', async () => {
    state.downloadCall.mockResolvedValueOnce(
      exportFile('srt', {
        filename: '../../evil\\Ba\u0309n ghi\u202E\x00\u{E0041}\uD800.srt',
      }),
    );

    await renderMounted(<TranscriptExport meetingId={MEETING_1} />, 'en');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="transcript-export-srt"]'));
      await flushMicrotasks();
    });

    const expectedName = 'evilBản ghi.srt';
    expect(state.saveBase64File).toHaveBeenCalledTimes(1);
    expect(state.saveBase64File).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: expectedName,
        mimeType: TRANSCRIPT_EXPORT_MIMES.srt,
        contentBase64: SAMPLE_BASE64,
      }),
    );
    const statusText = container.querySelector('[data-testid="transcript-export-status"]')?.textContent ?? '';
    expect(statusText).toContain(expectedName);
    expect(statusText).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}\u{E0000}-\u{E007F}\\/]/u);

    // Empty / invisible-only server filename falls back cleanly to transcript.<ext>.
    state.downloadCall.mockResolvedValueOnce(exportFile('docx', { filename: '///\u202E\x00...' }));
    await act(async () => {
      clickNode(container.querySelector('[data-testid="transcript-export-docx"]'));
      await flushMicrotasks();
    });

    expect(state.saveBase64File).toHaveBeenLastCalledWith(
      expect.objectContaining({ filename: 'transcript.docx' }),
    );
    expect(container.querySelector('[data-testid="transcript-export-status"]')?.textContent).toContain(
      'transcript.docx',
    );
  });

  it('exposes full ARIA semantics (aria-busy, useId aria-describedby, 44px phone targets, status/alert) with AI off', async () => {
    const req = createDeferred<TranscriptExportFile>();
    state.downloadCall.mockReturnValueOnce(req.promise);

    await renderMounted(<TranscriptExport meetingId={MEETING_1} />, 'en');

    const group = container.querySelector('[data-testid="transcript-export"]');
    const hints = container.querySelector('[data-testid="transcript-export-hints"]');
    const status = container.querySelector('[data-testid="transcript-export-status"]');
    const txtBtn = container.querySelector('[data-testid="transcript-export-txt"]');
    const srtBtn = container.querySelector('[data-testid="transcript-export-srt"]');
    const docxBtn = container.querySelector('[data-testid="transcript-export-docx"]');

    expect(group?.getAttribute('role')).toBe('group');
    expect(group?.getAttribute('aria-label')).toBe(en.meetings.transcript.export.label);
    expect(hints?.id).toBeTruthy();
    expect(group?.getAttribute('aria-describedby')).toBe(hints?.id);
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(container.textContent).toContain(en.meetings.transcript.export.note);
    expect(container.textContent).not.toContain('Hỏi ');

    for (const btn of [txtBtn, srtBtn, docxBtn]) {
      expect(btn?.getAttribute('aria-busy')).toBe('false');
      expect(btn?.className).toContain('max-md:min-h-11');
      expect(btn?.disabled).toBe(false);
    }

    await act(async () => {
      clickNode(txtBtn);
      await flushMicrotasks();
    });

    expect(txtBtn?.getAttribute('aria-busy')).toBe('true');
    expect(srtBtn?.getAttribute('aria-busy')).toBe('false');
    expect(docxBtn?.getAttribute('aria-busy')).toBe('false');
    expect(txtBtn?.disabled).toBe(true);
    expect(srtBtn?.disabled).toBe(true);
    expect(docxBtn?.disabled).toBe(true);
    expect(status?.textContent).toContain(en.meetings.transcript.export.txt);

    // Reject RPC -> clears downloading status, clears aria-busy, renders alert.
    await act(async () => {
      req.reject(new Error('network-down'));
      await flushMicrotasks();
    });

    expect(status?.textContent).toBe('');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('network-down');
    for (const btn of [txtBtn, srtBtn, docxBtn]) {
      expect(btn?.getAttribute('aria-busy')).toBe('false');
      expect(btn?.disabled).toBe(false);
    }
  });
});
