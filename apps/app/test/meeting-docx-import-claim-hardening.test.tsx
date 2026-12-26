// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for MinutesDocxButton and ImportAutoClaim (#11675):
// org identity fencing (getCurrentOrg, cached orpc.org.get, cacheEpoch), state resets on org switch,
// synchronous double-click/retry locks, base64/MIME/filename/title Unicode hygiene, deduped language buttons,
// safe DOM/timer cleanup, useQueryClient() isolation, unhandled invalidation rejection guard, and aria-busy.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MINUTES_DOCX_MIME,
  type MeetingLanguage,
  type MeetingPlatformRecordingView,
  type MinutesDocx,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

const M1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a11';
const M2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a12';

const mockState = vi.hoisted(() => ({
  fallbackClient: null as unknown as QueryClient,
  activeClient: null as QueryClient | null,
  modules: ['kernel', 'meetings'] as string[],
  docxDownload: vi.fn<(input: Record<string, unknown>) => Promise<MinutesDocx>>(),
  claimImportedMedia: vi.fn<(meetingId: string, recordingId: string) => Promise<{ fileId: string }>>(),
  claimImportedTranscript: vi.fn<(meetingId: string, recordingId: string) => Promise<{ fileId: string }>>(),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: mockState.modules }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockState.fallbackClient = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = opts?.input !== undefined ? [...path, opts.input] : path;
            return {
              queryKey: key,
              queryFn: () => {
                const reader = mockState.activeClient ?? mockState.fallbackClient;
                const cached = reader.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`not fetched: ${path.join('.')}`));
              },
            };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return (input: Record<string, unknown>) => {
            if (path.join('.') === 'meetings.minutesDocx.download') {
              return mockState.docxDownload(input);
            }
            return Promise.reject(new Error(`unexpected rpc call: ${path.join('.')}`));
          };
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    queryClient: mockState.fallbackClient,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    claimImportedMedia: (meetingId: string, recordingId: string) => mockState.claimImportedMedia(meetingId, recordingId),
    claimImportedTranscript: (meetingId: string, recordingId: string) =>
      mockState.claimImportedTranscript(meetingId, recordingId),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MinutesDocxButton, bytesOfBase64, saveDocx } = await import('../src/components/meeting-minutes-docx.tsx');
const { ImportAutoClaim } = await import('../src/components/meeting-import-claim.tsx');

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setCache(qc: QueryClient, key: readonly unknown[], value: unknown): void {
  qc.setQueryData(key as unknown[], value);
}

function makeDocx(over: Partial<MinutesDocx> = {}): MinutesDocx {
  return {
    filename: 'Bien-ban.docx',
    mimeType: MINUTES_DOCX_MIME,
    bytes: 4,
    contentBase64: Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString('base64'),
    ...over,
  };
}

function makeRecording(over: Partial<MeetingPlatformRecordingView> = {}): MeetingPlatformRecordingView {
  return {
    id: 'rec-1',
    connectionId: 'conn-1',
    provider: 'zoom',
    title: 'Weekly Sync',
    startedAt: '2026-12-20T02:00:00.000Z',
    lengthSeconds: 1800,
    sizeBytes: 2 * 1024 * 1024,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: false,
    videoImportMaxBytes: null,
    picked: false,
    status: 'staged',
    meetingId: M1,
    errorCode: null,
    matchedMeeting: null,
    ...over,
  };
}

function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
}

describe('bytesOfBase64 and saveDocx hardening (#11675)', () => {
  const clicked: Array<{ href: string; download: string }> = [];
  const revoked: string[] = [];
  let createdBlobs: Blob[] = [];
  let nextUrlId = 0;

  beforeEach(() => {
    clicked.length = 0;
    revoked.length = 0;
    createdBlobs = [];
    nextUrlId = 0;
    vi.useFakeTimers();
    vi.stubGlobal('URL', {
      createObjectURL: (b: Blob) => {
        createdBlobs.push(b);
        nextUrlId += 1;
        return `blob:docx-${nextUrlId}`;
      },
      revokeObjectURL: (u: string) => {
        revoked.push(u);
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('rejects non-string and malformed base64 while stripping ASCII whitespace cleanly and preserving empty compatibility', () => {
    expect(() => bytesOfBase64(null as unknown as string)).toThrow(TypeError);
    expect(() => bytesOfBase64(undefined as unknown as string)).toThrow(TypeError);
    expect(() => bytesOfBase64(123 as unknown as string)).toThrow(TypeError);

    expect(bytesOfBase64('')).toEqual(new Uint8Array(0));
    expect(bytesOfBase64(' \t\r\n\f ')).toEqual(new Uint8Array(0));

    const valid = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14]).toString('base64');
    const spaced = `  ${valid.slice(0, 4)}\r\n\t${valid.slice(4)}  `;
    expect([...bytesOfBase64(spaced)]).toEqual([0x50, 0x4b, 0x03, 0x04, 0x14]);

    expect(() => bytesOfBase64('abc')).toThrow();
    expect(() => bytesOfBase64('!@#$')).toThrow();
    expect(() => bytesOfBase64('AA=A')).toThrow();
    expect(() => bytesOfBase64('====')).toThrow();
  });

  it('rejects empty/invalid DOCX payloads before creating a Blob URL', () => {
    vi.stubGlobal('document', {
      createElement: () => ({ href: '', download: '', click: vi.fn(), remove: vi.fn() }),
      body: { appendChild: vi.fn() },
    });

    expect(() => saveDocx(null as unknown as MinutesDocx)).toThrow(TypeError);
    expect(() => saveDocx(makeDocx({ contentBase64: '' }))).toThrow();
    expect(() => saveDocx(makeDocx({ contentBase64: ' \r\n\t ' }))).toThrow();
    expect(() => saveDocx(makeDocx({ contentBase64: 42 as unknown as string }))).toThrow(TypeError);
    expect(createdBlobs).toHaveLength(0);
  });

  it('sanitizes filename (BiDi/control/invisible/lone surrogates/path separators/leading dots), enforces MIME, and guards stub DOM without .style or body', () => {
    // Stub DOM without .style and without document.body.
    vi.stubGlobal('document', {
      createElement: () => {
        const link = {
          href: '',
          download: '',
          click: () => clicked.push({ href: link.href, download: link.download }),
          remove: () => undefined,
        };
        return link;
      },
      body: null,
    });

    saveDocx(
      makeDocx({
        filename: '  ../../..\\..\\Bie\u0302n\u202E\u200B\u0007\uD800 ba\u0309n.docx  ',
        mimeType: 'text/html' as unknown as typeof MINUTES_DOCX_MIME,
      }),
    );
    expect(clicked).toEqual([{ href: 'blob:docx-1', download: 'Biên bản.docx' }]);
    expect(createdBlobs[0]?.type).toBe(MINUTES_DOCX_MIME);

    // Fallback to 'bien-ban.docx' when filename is only dots, separators, and invisible characters.
    saveDocx(makeDocx({ filename: '  ../..//\\\\\u200B\u202E\u0007\uD800...  ' }));
    expect(clicked[1]).toEqual({ href: 'blob:docx-2', download: 'bien-ban.docx' });

    expect(revoked).toEqual([]);
    vi.advanceTimersByTime(10_000);
    expect(revoked).toEqual(['blob:docx-1', 'blob:docx-2']);
  });

  it('revokes object URL immediately and cleans up DOM node if link.click() throws', () => {
    const removeSpy = vi.fn();
    vi.stubGlobal('document', {
      createElement: () => ({
        href: '',
        download: '',
        style: { display: '' },
        click: () => {
          throw new Error('click blocked');
        },
        remove: removeSpy,
      }),
      body: { appendChild: vi.fn() },
    });

    expect(() => saveDocx(makeDocx())).toThrow('click blocked');
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(revoked).toEqual(['blob:docx-1']);
  });
});

describe('MinutesDocxButton mounted hardening (#11675)', () => {
  const harness = createScopedDomHarness();
  let container: FakeDomNode;
  let root: Root;
  let qc: QueryClient;
  let savedDownloads: Array<{ href: string; download: string }>;
  let revokedUrls: string[];
  let urlCounter: number;

  const renderMounted = async (node: ReactNode, locale: 'vi' | 'en' = 'vi') => {
    await act(async () => {
      root.render(
        <StrictMode>
          <QueryClientProvider client={qc}>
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
    vi.clearAllMocks();
    setCurrentOrg('org-a');
    qc = makeQueryClient();
    mockState.activeClient = qc;
    setCache(qc, ['org', 'get'], { orgId: 'org-a-id', slug: 'org-a' });
    savedDownloads = [];
    revokedUrls = [];
    urlCounter = 0;

    const body = harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;

    const origCreateElement = globalThis.document.createElement.bind(globalThis.document);
    vi.spyOn(globalThis.document, 'createElement').mockImplementation(((tagName: string) => {
      const node = origCreateElement(tagName) as unknown as FakeDomNode & {
        href: string;
        download: string;
        click: () => void;
        remove: () => void;
      };
      if (tagName.toLowerCase() === 'a') {
        node.href = '';
        node.download = '';
        node.click = () => {
          savedDownloads.push({ href: node.href, download: node.download });
        };
        node.remove = () => {
          node.parentNode?.removeChild(node);
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof globalThis.document.createElement);

    vi.stubGlobal('URL', {
      createObjectURL: () => {
        urlCounter += 1;
        return `blob:btn-${urlCounter}`;
      },
      revokeObjectURL: (u: string) => {
        revokedUrls.push(u);
      },
    });

    container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as HTMLElement);
    harness.setMountedRoot(root);
  });

  afterEach(async () => {
    setCurrentOrg(null);
    await harness.teardownScopedDom();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('fences onSuccess, onError, and onSettled across org switches and resets selection/status/error state', async () => {
    const gateA = createDeferred<MinutesDocx>();
    const gateB = createDeferred<MinutesDocx>();
    mockState.docxDownload.mockImplementationOnce(() => gateA.promise).mockImplementationOnce(() => gateB.promise);

    await renderMounted(
      <MinutesDocxButton meetingId={M1} place="Phòng A" originalLanguage="vi" availableLanguages={['en']} />,
      'en',
    );

    // Pick English mode in Org A and start download.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-docx-lang-en"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="minutes-docx-lang-en"]')?.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-docx"]'));
      await flushMicrotasks();
    });
    expect(mockState.docxDownload).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="minutes-docx"]')?.getAttribute('aria-busy')).toBe('true');

    // Switch to Org B while Org A download is still in flight.
    setCurrentOrg('org-b');
    qc.clear();
    setCache(qc, ['org', 'get'], { orgId: 'org-b-id', slug: 'org-b' });

    await renderMounted(
      <MinutesDocxButton meetingId={M1} place="Phòng B" originalLanguage="vi" availableLanguages={['en']} />,
      'en',
    );

    // Selection and pending state must reset for Org B.
    expect(container.querySelector('[data-testid="minutes-docx-lang-original"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="minutes-docx"]')?.getAttribute('aria-busy')).toBe('false');
    expect(container.querySelector('[data-testid="minutes-docx-status"]')?.textContent).toBe('');

    // Start Org B download before Org A resolves.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-docx"]'));
      await flushMicrotasks();
    });
    expect(mockState.docxDownload).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="minutes-docx"]')?.getAttribute('aria-busy')).toBe('true');

    // Late resolution from Org A must NOT invoke saveDocx or alter Org B pending/status state.
    await act(async () => {
      gateA.resolve(makeDocx({ filename: 'org-a-secret.docx' }));
      await flushMicrotasks();
    });
    expect(savedDownloads).toHaveLength(0);
    expect(container.querySelector('[data-testid="minutes-docx"]')?.getAttribute('aria-busy')).toBe('true');
    expect(container.querySelector('[data-testid="minutes-docx-status"]')?.textContent).not.toContain('org-a-secret.docx');

    // Now Org B resolves cleanly.
    await act(async () => {
      gateB.resolve(makeDocx({ filename: 'org-b-minutes.docx' }));
      await flushMicrotasks();
    });
    expect(savedDownloads).toEqual([{ href: 'blob:btn-1', download: 'org-b-minutes.docx' }]);
    expect(container.querySelector('[data-testid="minutes-docx"]')?.getAttribute('aria-busy')).toBe('false');
    expect(container.querySelector('[data-testid="minutes-docx-status"]')?.textContent).toContain('org-b-minutes.docx');

    // Start another download in Org B that fails AFTER switching to Org C (via cached orpc.org.get identity change).
    const gateErrB = createDeferred<MinutesDocx>();
    mockState.docxDownload.mockImplementationOnce(() => gateErrB.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-docx"]'));
      await flushMicrotasks();
    });

    setCache(qc, ['org', 'get'], { orgId: 'org-c-id', slug: 'org-c' });
    await renderMounted(
      <MinutesDocxButton meetingId={M1} place="Phòng C" originalLanguage="vi" availableLanguages={['en']} />,
      'en',
    );
    await act(async () => {
      gateErrB.reject(new Error('Org B failure'));
      await flushMicrotasks();
    });
    expect(container.textContent).not.toContain('Org B failure');
    expect(container.querySelector('[data-testid="minutes-docx-status"]')?.textContent).toBe('');
  });

  it('enforces synchronous double-click lock, rejects empty meetingId, deduplicates languages, sanitizes place/filename, revokes on org switch, and keeps unmount grace window', async () => {
    const gate = createDeferred<MinutesDocx>();
    mockState.docxDownload.mockReturnValueOnce(gate.promise);

    await renderMounted(
      <MinutesDocxButton
        meetingId={M1}
        place={'  Pho\u0300ng\u202E\u200B\u0007\uD800 A  '}
        originalLanguage="vi"
        availableLanguages={['vi', 'en', 'en', 'fr' as MeetingLanguage, 'zh' as MeetingLanguage]}
      />,
      'vi',
    );

    // Extra languages are deduplicated and filtered to known MeetingLanguage values.
    const langGroup = container.querySelector('[data-testid="minutes-docx-language"]');
    expect(langGroup).not.toBeNull();
    const langBtns = langGroup!.querySelectorAll('button');
    expect(langBtns.map((b) => b.getAttribute('data-testid'))).toEqual([
      'minutes-docx-lang-original',
      'minutes-docx-lang-en',
      'minutes-docx-lang-bilingual',
    ]);
    for (const btn of langBtns) {
      expect(btn.className).toContain('min-h-11');
    }

    // Same-tick double click dispatches only one audited download call with NFC-sanitized place.
    await act(async () => {
      const btn = container.querySelector('[data-testid="minutes-docx"]');
      clickNode(btn);
      clickNode(btn);
      await flushMicrotasks();
    });
    expect(mockState.docxDownload).toHaveBeenCalledTimes(1);
    expect(mockState.docxDownload).toHaveBeenCalledWith({
      meetingId: M1,
      place: 'Phòng A',
    });

    const downloadBtn = container.querySelector('[data-testid="minutes-docx"]');
    expect(downloadBtn?.className).toContain('min-h-11');
    expect(downloadBtn?.getAttribute('aria-busy')).toBe('true');

    // Dirty filename returned by server is sanitized in both download attribute and statusText.
    await act(async () => {
      gate.resolve(makeDocx({ filename: '../../\u202E\u0007\uD800Bie\u0302n ba\u0309n.docx' }));
      await flushMicrotasks();
    });
    expect(savedDownloads).toEqual([{ href: 'blob:btn-1', download: 'Biên bản.docx' }]);
    const statusText = container.querySelector('[data-testid="minutes-docx-status"]')?.textContent ?? '';
    expect(statusText).toContain('Biên bản.docx');
    expect(statusText).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}/\\]/u);
    expect(container.querySelector('[data-testid="minutes-docx"]')?.getAttribute('aria-busy')).toBe('false');

    // Empty / whitespace meetingId disables button and never calls RPC.
    await renderMounted(<MinutesDocxButton meetingId="   " place="Hà Nội" />, 'vi');
    const disabledBtn = container.querySelector('[data-testid="minutes-docx"]');
    expect(disabledBtn?.disabled).toBe(true);
    await act(async () => {
      clickNode(disabledBtn);
      await flushMicrotasks();
    });
    expect(mockState.docxDownload).toHaveBeenCalledTimes(1);

    // Org switch revokes pending Org A download URL immediately so Org A blobs do not linger in Org B.
    setCurrentOrg('org-b');
    qc.clear();
    setCache(qc, ['org', 'get'], { orgId: 'org-b-id', slug: 'org-b' });
    await renderMounted(<MinutesDocxButton meetingId={M1} place="Hà Nội" />, 'vi');
    expect(revokedUrls).toEqual(['blob:btn-1']);

    // Unmounting preserves the 10 s revoke grace window for an already-started same-org download.
    const gate2 = createDeferred<MinutesDocx>();
    mockState.docxDownload.mockReturnValueOnce(gate2.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-docx"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      gate2.resolve(makeDocx({ filename: 'org-b.docx' }));
      await flushMicrotasks();
    });
    await act(async () => {
      root.unmount();
      harness.setMountedRoot(null);
      await flushMicrotasks();
    });
    expect(revokedUrls).toEqual(['blob:btn-1']);
  });
});

describe('ImportAutoClaim mounted hardening (#11675)', () => {
  const harness = createScopedDomHarness();
  let container: FakeDomNode;
  let root: Root;
  let qc: QueryClient;

  const renderMounted = async (clientToUse: QueryClient = qc, locale: 'vi' | 'en' = 'en') => {
    await act(async () => {
      root.render(
        <StrictMode>
          <QueryClientProvider client={clientToUse}>
            <IntlProvider locale={locale} messages={catalog(locale)}>
              <ImportAutoClaim />
            </IntlProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      await flushMicrotasks();
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockState.modules = ['kernel', 'meetings'];
    setCurrentOrg('org-a');
    mockState.fallbackClient.clear();
    qc = makeQueryClient();
    mockState.activeClient = qc;
    setCache(qc, ['org', 'get'], { orgId: 'org-a-id', slug: 'org-a' });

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
    await harness.teardownScopedDom();
    vi.restoreAllMocks();
  });

  it('uses provider useQueryClient() in isolation, resets state on org switch, and fences stale Org A claims from mutating Org B', async () => {
    const fallbackInvalidateSpy = vi.spyOn(mockState.fallbackClient, 'invalidateQueries');
    const providerInvalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const claimAInFlight = createDeferred<{ fileId: string }>();
    const claimAFail = createDeferred<{ fileId: string }>();
    const claimB = createDeferred<{ fileId: string }>();

    mockState.claimImportedMedia.mockImplementation((meetingId, recordingId) => {
      if (meetingId === M1 && recordingId === 'rec-shared') return claimAInFlight.promise;
      if (meetingId === M1 && recordingId === 'rec-fail-a') return claimAFail.promise;
      return claimB.promise;
    });

    setCache(qc, ['meetingPlatform', 'recordings'], [
      makeRecording({ id: 'rec-shared', meetingId: M1, title: 'Org A Shared' }),
      makeRecording({ id: 'rec-fail-a', meetingId: M1, title: 'Org A Failed' }),
    ]);

    await renderMounted(qc);
    expect(mockState.claimImportedMedia).toHaveBeenCalledTimes(2);

    // Fail rec-fail-a in Org A so Org A has a visible error while rec-shared is still in flight.
    await act(async () => {
      claimAFail.reject(new Error('Org A failure'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-recording-id="rec-fail-a"]')?.textContent).toContain('Org A failure');
    expect(providerInvalidateSpy).toHaveBeenCalled();
    expect(fallbackInvalidateSpy).not.toHaveBeenCalled();

    // Switch to Org B with its own staged recording using the SAME recording ID 'rec-shared'.
    providerInvalidateSpy.mockClear();
    setCurrentOrg('org-b');
    qc.clear();
    setCache(qc, ['org', 'get'], { orgId: 'org-b-id', slug: 'org-b' });
    setCache(qc, ['meetingPlatform', 'recordings'], [
      makeRecording({ id: 'rec-shared', meetingId: M2, title: 'Org B Shared' }),
    ]);

    await renderMounted(qc);

    // Org A failure must be gone, and Org B's 'rec-shared' must be claimed cleanly despite same ID.
    expect(container.querySelector('[data-recording-id="rec-fail-a"]')).toBeNull();
    expect(container.textContent).not.toContain('Org A failure');
    expect(mockState.claimImportedMedia).toHaveBeenCalledTimes(3);
    expect(mockState.claimImportedMedia.mock.calls[2]).toEqual([M2, 'rec-shared']);

    // Stale Org A claim rejects AFTER org switch: must NOT invalidate Org B queries or leak error or clear Org B's claiming state.
    await act(async () => {
      claimAInFlight.reject(new Error('Late Org A crash'));
      await flushMicrotasks();
    });
    expect(providerInvalidateSpy).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Late Org A crash');
    expect(container.querySelector('[data-testid="meeting-import-claiming"]')).not.toBeNull();

    // Org B claim finishes and invalidates only provider QueryClient.
    await act(async () => {
      claimB.resolve({ fileId: 'f-b' });
      await flushMicrotasks();
    });
    expect(providerInvalidateSpy).toHaveBeenCalled();
    expect(fallbackInvalidateSpy).not.toHaveBeenCalled();
  });

  it('still invalidates same-org queries if unmounted mid-claim without updating unmounted state', async () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const claimGate = createDeferred<{ fileId: string }>();
    mockState.claimImportedMedia.mockReturnValueOnce(claimGate.promise);

    setCache(qc, ['meetingPlatform', 'recordings'], [
      makeRecording({ id: 'rec-unmount', meetingId: M1, title: 'Mid-claim unmount' }),
    ]);

    await renderMounted(qc);
    expect(mockState.claimImportedMedia).toHaveBeenCalledTimes(1);
    invalidateSpy.mockClear();

    // Unmount while the claim is still in flight on the same org.
    await act(async () => {
      root.unmount();
      harness.setMountedRoot(null);
      await flushMicrotasks();
    });

    await act(async () => {
      claimGate.resolve({ fileId: 'f-unmount' });
      await flushMicrotasks();
    });

    expect(invalidateSpy).toHaveBeenCalled();
  });

  it('catches invalidateQueries rejections in .finally without unhandled rejections, guards invalid IDs, locks same-tick Retry, sanitizes titles, and sets aria-busy', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      vi.spyOn(qc, 'invalidateQueries').mockRejectedValue(new Error('invalidation failed'));

      const firstAttempt = createDeferred<{ fileId: string }>();
      const secondAttempt = createDeferred<{ fileId: string }>();
      let validCalls = 0;
      mockState.claimImportedMedia.mockImplementation((_meetingId, recordingId) => {
        if (recordingId === 'rec-valid') {
          validCalls += 1;
          return validCalls === 1 ? firstAttempt.promise : secondAttempt.promise;
        }
        return Promise.reject(new Error('invisible title fail'));
      });

      setCache(qc, ['meetingPlatform', 'recordings'], [
        makeRecording({ id: '', meetingId: M1, title: 'Empty ID' }),
        makeRecording({ id: '   ', meetingId: M1, title: 'Blank ID' }),
        makeRecording({ id: '\u200B\u202E', meetingId: M1, title: 'Invisible ID' }),
        makeRecording({ id: 'rec-no-meeting', meetingId: '   ', title: 'No Meeting' }),
        makeRecording({ id: 'rec-valid', meetingId: M1, title: 'Ho\u0323p\u202E\u200B\u0007\uD800 tua\u0302\u0300n' }),
        makeRecording({ id: 'rec-invis-title', meetingId: M2, title: '\u200B\u202E\u0007\uD800' }),
      ]);

      await renderMounted(qc);

      // Invalid/empty/invisible IDs and meetingIds are skipped; only valid rows are claimed.
      expect(mockState.claimImportedMedia).toHaveBeenCalledTimes(2);
      expect(mockState.claimImportedMedia).toHaveBeenCalledWith(M1, 'rec-valid');
      expect(mockState.claimImportedMedia).toHaveBeenCalledWith(M2, 'rec-invis-title');

      // While rec-valid is still in flight and rec-invis-title already failed, Retry button has aria-busy="true" and disabled.
      const busyRetryBtn = container.querySelector('[data-testid="meeting-import-claim-retry"]');
      expect(busyRetryBtn).not.toBeNull();
      expect(busyRetryBtn?.disabled).toBe(true);
      expect(busyRetryBtn?.getAttribute('aria-busy')).toBe('true');

      // Fail rec-valid while invalidateQueries rejects -> ZERO unhandled rejections, titles sanitized cleanly.
      await act(async () => {
        firstAttempt.reject(new Error('temporary error'));
        await flushMicrotasks();
      });

      expect(unhandled).toEqual([]);
      const validErrText = container.querySelector('[data-recording-id="rec-valid"]')?.textContent ?? '';
      expect(validErrText).toBe('Họp tuần: temporary error');
      expect(validErrText).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}]/u);

      const invisTitleErrText = container.querySelector('[data-recording-id="rec-invis-title"]')?.textContent ?? '';
      expect(invisTitleErrText).toBe('invisible title fail');

      const retryBtn = container.querySelector('[data-testid="meeting-import-claim-retry"]');
      expect(retryBtn?.disabled).toBe(false);
      expect(retryBtn?.getAttribute('aria-busy')).toBe('false');

      // Same-tick double click on Retry dispatches only ONE retry per failed row (sync retryingRef + inFlightRef guard).
      mockState.claimImportedMedia.mockClear();
      await act(async () => {
        clickNode(retryBtn);
        clickNode(retryBtn);
        await flushMicrotasks();
      });
      expect(mockState.claimImportedMedia).toHaveBeenCalledTimes(2);
      expect(mockState.claimImportedMedia).toHaveBeenCalledWith(M1, 'rec-valid');
      expect(mockState.claimImportedMedia).toHaveBeenCalledWith(M2, 'rec-invis-title');

      await act(async () => {
        secondAttempt.resolve({ fileId: 'f-ok' });
        await flushMicrotasks();
      });
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
