// SPDX-License-Identifier: AGPL-3.0-only
// TranscriptAttach hardening (#10932): org and meeting scope fencing, the synchronous submit lock, invalidations scoped to the
// attached meeting, file input cleanup, size hygiene and the accessible error and progress wiring.
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type AttachInput = { meetingId: string; format: string; text: string };

const apiMock = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  attachCalls: [] as AttachInput[],
  attachImpl: null as null | ((input: AttachInput) => Promise<unknown>),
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
              const typed = input as AttachInput;
              apiMock.attachCalls.push(typed);
              if (apiMock.attachImpl !== null) return apiMock.attachImpl(typed);
              return { meetingId: typed.meetingId, segmentCount: 2 };
            }
            return {};
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'queryOptions') {
          return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: apiMock.client,
    errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
    extractMeetingTranscriptDocx: () => Promise.reject(new Error('not used')),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { TranscriptAttach, resolveTranscriptAttachOrgScope, safeTranscriptFileBytes, sameTranscriptAttachScope, transcriptAttachOrgChanged } = await import(
  '../src/components/meeting-transcript-attach.tsx'
);

const domHarness = createScopedDomHarness();
const ORG_KEY = ['org', 'get'];
const TXT = 'Lan: Chào cả nhóm\nMinh: Bắt đầu họp nhé';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

function view(meetingId: string, orgSlug?: string) {
  return (
    <QueryClientProvider client={apiMock.client}>
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <TranscriptAttach meetingId={meetingId} orgSlug={orgSlug} />
      </IntlProvider>
    </QueryClientProvider>
  );
}

async function mount(meetingId = 'm1', orgSlug?: string): Promise<{ container: FakeDomNode; root: Root }> {
  const body = domHarness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  await act(async () => {
    root.render(view(meetingId, orgSlug));
  });
  return { container, root };
}

function fileInput(container: FakeDomNode) {
  const input = container.querySelector('input[type="file"]');
  expect(input).not.toBeNull();
  return input as FakeDomNode & { files: File[] };
}

function submitButton(container: FakeDomNode) {
  return container.querySelector('[data-testid="transcript-attach-submit"]');
}

async function pickTxt(container: FakeDomNode, text = TXT, name = 'hop.txt') {
  const input = fileInput(container);
  const file = new File([text], name, { type: 'text/plain' });
  input.files = [file];
  input.value = `C:\\fakepath\\${name}`;
  await act(async () => {
    input.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    await flush();
  });
  return file;
}

async function click(el: FakeDomNode | null) {
  await act(async () => {
    el?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    await Promise.resolve();
  });
}

describe('TranscriptAttach hardening (#10932)', () => {
  beforeEach(() => {
    apiMock.attachCalls.length = 0;
    apiMock.attachImpl = null;
    apiMock.client.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('resolves the org scope from the prop first, then the cached org answer', () => {
    expect(resolveTranscriptAttachOrgScope(' acme ', { orgId: 'org-1' })).toBe('acme');
    expect(resolveTranscriptAttachOrgScope(undefined, { orgId: 'org-1', slug: 'acme' })).toBe('org-1');
    expect(resolveTranscriptAttachOrgScope('', { slug: 'acme' })).toBe('acme');
    expect(resolveTranscriptAttachOrgScope(null, null)).toBe('');
    expect(resolveTranscriptAttachOrgScope(undefined, 'nope')).toBe('');
  });

  it('keeps only a finite, non-negative file size', () => {
    expect(safeTranscriptFileBytes(1024)).toBe(1024);
    expect(safeTranscriptFileBytes(0)).toBe(0);
    expect(safeTranscriptFileBytes(10.7)).toBe(10);
    expect(safeTranscriptFileBytes(Number.NaN)).toBeNull();
    expect(safeTranscriptFileBytes(Number.POSITIVE_INFINITY)).toBeNull();
    expect(safeTranscriptFileBytes(-1)).toBeNull();
    expect(safeTranscriptFileBytes('12')).toBeNull();
  });

  it('treats a scope made before the org was known as the same meeting scope, never another org', () => {
    expect(sameTranscriptAttachScope('org-a\u0000m1', 'org-a\u0000m1')).toBe(true);
    expect(sameTranscriptAttachScope('\u0000m1', 'org-a\u0000m1')).toBe(true);
    expect(sameTranscriptAttachScope('\u0000m1', 'org-a\u0000m2')).toBe(false);
    expect(sameTranscriptAttachScope('org-a\u0000m1', 'org-b\u0000m1')).toBe(false);
    expect(sameTranscriptAttachScope('org-a\u0000m1', '\u0000m1')).toBe(false);
  });

  it('only a switch between two known orgs counts as an org change', () => {
    expect(transcriptAttachOrgChanged('org-a\u0000m1', 'org-b\u0000m1')).toBe(true);
    expect(transcriptAttachOrgChanged('org-a\u0000m1', 'org-a\u0000m2')).toBe(false);
    expect(transcriptAttachOrgChanged('\u0000m1', 'org-a\u0000m1')).toBe(false);
    expect(transcriptAttachOrgChanged('org-a\u0000m1', '\u0000m1')).toBe(false);
  });

  it('an attach that settles after a switch to another meeting of the same org still refreshes the attached meeting', async () => {
    const pending = deferred<unknown>();
    apiMock.attachImpl = () => pending.promise;
    const m1Key = ['meetings', 'transcript', 'get', { meetingId: 'm1' }];
    const m2Key = ['meetings', 'transcript', 'get', { meetingId: 'm2' }];
    apiMock.client.setQueryData(m1Key, { seeded: true });
    apiMock.client.setQueryData(m2Key, { seeded: true });
    const { container, root } = await mount('m1', 'acme');
    await pickTxt(container);
    await click(submitButton(container));
    await act(async () => {
      root.render(view('m2', 'acme'));
    });
    await act(async () => {
      pending.resolve({ meetingId: 'm1', segmentCount: 2 });
      await flush();
    });
    expect(apiMock.client.getQueryState(m1Key)?.isInvalidated).toBe(true);
    expect(apiMock.client.getQueryState(m2Key)?.isInvalidated).toBe(false);
  });

  it('the org answer arriving late keeps the picked file and still refreshes after the attach', async () => {
    const pending = deferred<unknown>();
    apiMock.attachImpl = () => pending.promise;
    const key = ['meetings', 'transcript', 'get', { meetingId: 'm1' }];
    apiMock.client.setQueryData(key, { seeded: true });
    const { container } = await mount();
    await pickTxt(container);
    await click(submitButton(container));
    expect(apiMock.attachCalls).toHaveLength(1);

    await act(async () => {
      apiMock.client.setQueryData(ORG_KEY, { orgId: 'org-a' });
      await flush();
    });
    await act(async () => {
      pending.resolve({ meetingId: 'm1', segmentCount: 2 });
      await flush();
    });
    expect(apiMock.client.getQueryState(key)?.isInvalidated).toBe(true);
    expect(container.querySelector('[data-testid="transcript-attach-done"]')).not.toBeNull();
  });

  it('a double click sends one attach while the first is in flight', async () => {
    const pending = deferred<unknown>();
    apiMock.attachImpl = () => pending.promise;
    const { container } = await mount();
    await pickTxt(container);
    const submit = submitButton(container);
    expect(submit?.hasAttribute('disabled')).toBe(false);

    await act(async () => {
      submit?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      submit?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await Promise.resolve();
    });
    expect(apiMock.attachCalls).toHaveLength(1);

    await act(async () => {
      pending.resolve({ meetingId: 'm1', segmentCount: 2 });
      await flush();
    });
    expect(container.querySelector('[data-testid="transcript-attach-done"]')?.textContent).toBe(viMessages.meetings.transcript.attach.done);
  });

  it('invalidates only the attached meeting and frees the file input after success', async () => {
    const m1 = { meetingId: 'm1' };
    const m2 = { meetingId: 'm2' };
    for (const route of [
      ['meetings', 'transcript', 'get'],
      ['meetings', 'transcript', 'status'],
      ['meetings', 'transcript', 'redactCandidates'],
      ['meetings', 'speakingStyle', 'get'],
    ]) {
      apiMock.client.setQueryData([...route, m1], { seeded: true });
      apiMock.client.setQueryData([...route, m2], { seeded: true });
    }
    const { container } = await mount();
    await pickTxt(container);
    await click(submitButton(container));
    await act(async () => {
      await flush();
    });

    expect(apiMock.attachCalls).toEqual([{ meetingId: 'm1', format: 'txt', text: TXT }]);
    for (const route of [
      ['meetings', 'transcript', 'get'],
      ['meetings', 'transcript', 'status'],
      ['meetings', 'transcript', 'redactCandidates'],
      ['meetings', 'speakingStyle', 'get'],
    ]) {
      expect(apiMock.client.getQueryState([...route, m1])?.isInvalidated, route.join('.')).toBe(true);
      expect(apiMock.client.getQueryState([...route, m2])?.isInvalidated, route.join('.')).toBe(false);
    }
    expect(fileInput(container).value).toBe('');
  });

  it('an org switch clears the picked file, the input and the problem', async () => {
    apiMock.client.setQueryData(ORG_KEY, { orgId: 'org-a', slug: 'a' });
    const { container } = await mount();
    await pickTxt(container);
    expect(container.querySelector('[data-testid="transcript-attach-ready"]')).not.toBeNull();

    await act(async () => {
      apiMock.client.setQueryData(ORG_KEY, { orgId: 'org-b', slug: 'b' });
      await flush();
    });

    expect(container.querySelector('[data-testid="transcript-attach-ready"]')).toBeNull();
    expect(container.querySelector('[data-testid="transcript-attach-preview"]')).toBeNull();
    expect(fileInput(container).value).toBe('');
    expect(submitButton(container)?.hasAttribute('disabled')).toBe(true);
  });

  it('a late success for the org the screen left does not invalidate the new org cache', async () => {
    apiMock.client.setQueryData(ORG_KEY, { orgId: 'org-a' });
    const pending = deferred<unknown>();
    apiMock.attachImpl = () => pending.promise;
    const key = ['meetings', 'transcript', 'get', { meetingId: 'm1' }];
    const { container } = await mount();
    await pickTxt(container);
    await click(submitButton(container));
    expect(apiMock.attachCalls).toHaveLength(1);

    await act(async () => {
      apiMock.client.setQueryData(ORG_KEY, { orgId: 'org-b' });
      await flush();
    });
    apiMock.client.setQueryData(key, { seeded: 'org-b' });

    await act(async () => {
      pending.resolve({ meetingId: 'm1', segmentCount: 2 });
      await flush();
    });
    expect(apiMock.client.getQueryState(key)?.isInvalidated).toBe(false);
    expect(container.querySelector('[data-testid="transcript-attach-done"]')).toBeNull();
  });

  it('a meeting switch while an attach is settling cannot start a second attach', async () => {
    const pending = deferred<unknown>();
    apiMock.attachImpl = () => pending.promise;
    const { container, root } = await mount('m1', 'acme');
    await pickTxt(container);
    await click(submitButton(container));
    expect(apiMock.attachCalls).toHaveLength(1);

    await act(async () => {
      root.render(view('m2', 'acme'));
    });
    await pickTxt(container);
    await click(submitButton(container));
    expect(apiMock.attachCalls).toHaveLength(1);

    await act(async () => {
      pending.resolve({ meetingId: 'm1', segmentCount: 2 });
      await flush();
    });
    await click(submitButton(container));
    await act(async () => {
      await flush();
    });
    expect(apiMock.attachCalls.map((call) => call.meetingId)).toEqual(['m1', 'm2']);
  });

  it('wires a 44 px file input, a scoped attach error alert and the reading status', async () => {
    apiMock.attachImpl = () => Promise.reject(new Error('Không gắn được tệp'));
    const { container } = await mount();
    const input = fileInput(container);
    expect(input.className.split(/\s+/)).toContain('max-md:min-h-11');
    expect(container.querySelector('[role="status"]')).not.toBeNull();

    await pickTxt(container);
    await click(submitButton(container));
    await act(async () => {
      await flush();
    });

    const inputId = input.getAttribute('id') ?? '';
    const alert = container.querySelector(`[id="${inputId}-attach-error"]`);
    expect(alert).not.toBeNull();
    expect(alert?.getAttribute('role')).toBe('alert');
    expect(alert?.textContent).toContain('Không gắn được tệp');
    expect(submitButton(container)?.getAttribute('aria-describedby')).toBe(`${inputId}-attach-error`);
  });

  it('clears the file input after an unsupported pick', async () => {
    const { container } = await mount();
    await pickTxt(container, 'binary', 'bien_ban.doc');
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(fileInput(container).value).toBe('');
  });
});
