// SPDX-License-Identifier: AGPL-3.0-only
// The recorder's notes card and Vy's expansion of them (#11608): answers from before an org switch, a refusal wrapped by the client, a read that failed, double clicks on copy, invisible characters, times out of range and what a screen reader hears.
import type { QueryClient } from '@tanstack/react-query';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotesPreview, Summarized } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING = '00000000-0000-4000-8000-000000011608';
const RUN = '11111111-1111-4111-8111-111111111608';
const NOTES_KEY = ['meetings', 'results', 'notesGet', { meetingId: MEETING }];
const STATUS_KEY = ['meetings', 'results', 'summaryStatus', { meetingId: MEETING }];
const PREVIEW_KEY = ['meetings', 'results', 'enhancePreview', { meetingId: MEETING, runId: RUN }];

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const mocks = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  // What a call or a read of a route answers; a read with no handler stays pending.
  handlers: {} as Record<string, (input: unknown) => Promise<unknown>>,
  calls: [] as Array<{ route: string; input: unknown }>,
  copied: [] as string[],
  copy: null as (() => Promise<boolean>) | null,
}));

vi.mock('../src/lib/project-calendar-ics.ts', () => ({
  copyTextWithFallback: async (text: string) => {
    mocks.copied.push(text);
    return mocks.copy ? mocks.copy() : true;
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mocks.client = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const run = (route: string, input: unknown): Promise<unknown> => {
    mocks.calls.push({ route, input });
    return mocks.handlers[route]?.(input) ?? new Promise(() => undefined);
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        const key = (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({ queryKey: key(opts), queryFn: () => run(path.join('.'), opts?.input) });
        }
        if (prop === 'queryKey' || prop === 'key') return key;
        if (prop === 'call') return (input: unknown) => run(path.join('.'), input);
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: mocks.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String((e as { code?: unknown } | null)?.code)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingNotes, NotesPreviewPanel, hasErrorCode, notesSaveInput, parseNoteTimestamps, withinNotesLimit } = await import('../src/components/meeting-notes.tsx');

const domHarness = createScopedDomHarness();

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}
// Lets a refetch run its course: the query's notifications are sent on a timer.
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function mount(node: ReactNode) {
  const body = domHarness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  const render = async (next: ReactNode) => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={mocks.client}>
          <IntlProvider locale="en" messages={catalog('en')}>
            {next}
          </IntlProvider>
        </QueryClientProvider>,
      );
      await flush();
    });
  };
  await render(node);
  return { container, render };
}

const byId = (container: FakeDomNode, id: string): FakeDomNode | null => container.querySelector(`[data-testid="${id}"]`);

async function click(...nodes: Array<FakeDomNode | null>): Promise<void> {
  await act(async () => {
    for (const node of nodes) {
      if (!node) throw new Error('Expected DOM node to click');
      node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    }
    await flush();
  });
  await settle();
}

async function type(container: FakeDomNode, value: string): Promise<void> {
  const area = container.querySelector('textarea');
  if (!area) throw new Error('Expected the notes box');
  await act(async () => {
    Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set?.call(area, value);
    area.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    await flush();
  });
}

function seedNotes(body: string, enabled = false): void {
  mocks.client.setQueryData(NOTES_KEY, { meetingId: MEETING, body, updatedAt: '2026-12-18T08:00:00.000Z' });
  mocks.client.setQueryData(STATUS_KEY, { meetingId: MEETING, enabled, reason: enabled ? null : 'off' });
}

type PreviewLine = NotesPreview['enhanced']['sections'][number]['lines'][number];
const previewOf = (lines: PreviewLine[], dropped = 0): NotesPreview => ({
  meetingId: MEETING,
  runId: RUN,
  template: 'general',
  dropped,
  enhanced: { sections: [{ key: null, lines }] },
});

const callsOf = (route: string) => mocks.calls.filter((c) => c.route === route);

beforeEach(() => {
  setCurrentOrg('acme');
  mocks.client.clear();
  mocks.handlers = {};
  mocks.calls.length = 0;
  mocks.copied.length = 0;
  mocks.copy = null;
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
  setCurrentOrg(null);
  vi.restoreAllMocks();
});

describe('pure helpers', () => {
  it('finds a code on the error, in its data and in the errors it wraps, and survives getters that throw and cycles', () => {
    expect(hasErrorCode({ code: 'NOTES_STALE' }, 'NOTES_STALE')).toBe(true);
    expect(hasErrorCode({ code: 'CONFLICT', data: { code: 'NOTES_STALE' } }, 'NOTES_STALE')).toBe(true);
    expect(hasErrorCode(new Error('x', { cause: { code: 'NOTES_STALE' } }), 'NOTES_STALE')).toBe(true);
    expect(hasErrorCode(new Error('x', { cause: { data: { code: 'NOTES_STALE' } } }), 'NOTES_STALE')).toBe(true);
    const throwing = {
      get code(): string {
        throw new Error('boom');
      },
      cause: { code: 'NOTES_STALE' },
    };
    expect(hasErrorCode(throwing, 'NOTES_STALE')).toBe(true);
    const loop: { cause?: unknown } = {};
    loop.cause = loop;
    expect(hasErrorCode(loop, 'NOTES_STALE')).toBe(false);
    for (const none of [null, undefined, 'NOTES_STALE', { code: 'OTHER' }]) expect(hasErrorCode(none, 'NOTES_STALE')).toBe(false);
  });

  it('keeps a time past 24 hours as text and answers nothing for a value that is not text', () => {
    expect(parseNoteTimestamps('[24:00:00]')).toEqual([{ kind: 'timestamp', label: '[24:00:00]', seconds: 86_400 }]);
    expect(parseNoteTimestamps('a [24:00:01] b [00:05]')).toEqual([
      { kind: 'text', text: 'a [24:00:01] b ' },
      { kind: 'timestamp', label: '[00:05]', seconds: 5 },
    ]);
    expect(parseNoteTimestamps('[999:59:59]')).toEqual([{ kind: 'text', text: '[999:59:59]' }]);
    for (const bad of [null, undefined, 42]) expect(parseNoteTimestamps(bad as unknown as string)).toEqual([]);
  });

  it('saves composed text without invisible characters, keeps the line breaks, and counts the limit on what is sent', () => {
    const typed = `${'Hợp đồng'.normalize('NFD')}\u202e\u2066\u0007\u2800\u3164\u034f\uffa0\u{e0002}\u{e0041}\ud800\nDòng 2`;
    expect(notesSaveInput('m1', typed, null).body).toBe('Hợp đồng\nDòng 2');
    expect(notesSaveInput('m1', '\u200b\u3164\u2800', null).body).toBe('');
    expect(withinNotesLimit(`${'a'.repeat(6000)}\u202e\u2800`)).toBe(true);
    expect(withinNotesLimit('ế'.normalize('NFD').repeat(6000))).toBe(true);
    expect(withinNotesLimit(`${'a'.repeat(6001)}\u202e`)).toBe(false);
  });
});

describe('an org switch', () => {
  const other = { meetingId: MEETING, body: 'Other org', updatedAt: '2026-12-18T09:00:00.000Z' };

  it('drops the answer of a save sent before it: the cache of the org shown now is not written or refetched', async () => {
    seedNotes('Saved');
    const pending = deferred<unknown>();
    mocks.handlers['meetings.results.notesSave'] = () => pending.promise;
    const { container, render } = await mount(<MeetingNotes meetingId={MEETING} />);
    await type(container, 'Private draft');
    await click(byId(container, 'meeting-notes-save'));
    expect(callsOf('meetings.results.notesSave')).toHaveLength(1);

    setCurrentOrg('globex');
    mocks.client.setQueryData(NOTES_KEY, other);
    await render(<MeetingNotes meetingId={MEETING} />);
    // The draft went with the org it was typed in.
    expect(byId(container, 'meeting-notes-discard')).toBeNull();

    const invalidate = vi.spyOn(mocks.client, 'invalidateQueries');
    await act(async () => {
      pending.resolve({ meetingId: MEETING, saved: true, updatedAt: '2026-12-18T10:00:00.000Z' });
      await flush();
    });
    await settle();
    expect(mocks.client.getQueryData(NOTES_KEY)).toEqual(other);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('drops the answer of an expansion when the cache was cleared for another org meanwhile', async () => {
    seedNotes('Saved', true);
    mocks.client.setQueryData(PREVIEW_KEY, previewOf([{ own: false, text: 'From the org left', seconds: 1 }]));
    const pending = deferred<Summarized>();
    mocks.handlers['meetings.results.enhance'] = () => pending.promise;
    const { container } = await mount(<MeetingNotes meetingId={MEETING} />);
    await click(byId(container, 'meeting-notes-enhance'));
    expect(callsOf('meetings.results.enhance')).toHaveLength(1);

    bumpCacheEpoch(mocks.client);
    const invalidate = vi.spyOn(mocks.client, 'invalidateQueries');
    await act(async () => {
      pending.resolve({ meetingId: MEETING, runId: RUN, state: 'ready', errorCode: null });
      await flush();
    });
    await settle();
    expect(invalidate).not.toHaveBeenCalled();
    expect(byId(container, 'notes-preview')).toBeNull();
  });

  it('drops the answer of a copy into the draft', async () => {
    mocks.client.setQueryData(PREVIEW_KEY, previewOf([{ own: true, text: 'One', seconds: null }]));
    const pending = deferred<unknown>();
    mocks.handlers['meetings.results.copySummary'] = () => pending.promise;
    const onCopied = vi.fn();
    const { container } = await mount(<NotesPreviewPanel meetingId={MEETING} runId={RUN} onCopied={onCopied} />);
    await click(byId(container, 'notes-preview-copy-summary'));
    expect(callsOf('meetings.results.copySummary')).toHaveLength(1);

    setCurrentOrg('globex');
    const invalidate = vi.spyOn(mocks.client, 'invalidateQueries');
    await act(async () => {
      pending.resolve({ meetingId: MEETING, decisions: 0, items: 0, dropped: 0 });
      await flush();
    });
    await settle();
    expect(invalidate).not.toHaveBeenCalled();
    expect(onCopied).not.toHaveBeenCalled();
  });

  it('sends no save from a card still showing the org left', async () => {
    seedNotes('Saved');
    const { container } = await mount(<MeetingNotes meetingId={MEETING} />);
    await type(container, 'Private draft');
    setCurrentOrg('globex');
    await click(byId(container, 'meeting-notes-save'));
    expect(callsOf('meetings.results.notesSave')).toHaveLength(0);
  });
});

describe('refusals and failed reads', () => {
  it('offers the latest notes when NOTES_STALE is wrapped, and names the error to the box', async () => {
    seedNotes('Saved');
    mocks.handlers['meetings.results.notesSave'] = () => Promise.reject(Object.assign(new Error('Conflict'), { code: 'CONFLICT', data: { code: 'NOTES_STALE' } }));
    const { container } = await mount(<MeetingNotes meetingId={MEETING} />);
    const before = container.querySelector('textarea')?.getAttribute('aria-describedby') ?? '';
    expect(before.split(' ')).toHaveLength(1);
    await type(container, 'Older draft');
    await click(byId(container, 'meeting-notes-save'));

    expect(byId(container, 'meeting-notes-reload')).not.toBeNull();
    const ids = (container.querySelector('textarea')?.getAttribute('aria-describedby') ?? '').split(' ');
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(before);
    const described = container.querySelectorAll('[role="alert"]').find((n) => n.getAttribute('id') === ids[1]);
    expect(described?.textContent).toContain('NOTES_STALE');
  });

  it('reads the notes again on the retry of a failed read', async () => {
    let fail = true;
    mocks.handlers['meetings.results.notesGet'] = async () => {
      if (fail) throw new Error('offline');
      return { meetingId: MEETING, body: 'Back again', updatedAt: null };
    };
    const { container } = await mount(<MeetingNotes meetingId={MEETING} />);
    await settle();
    expect(byId(container, 'load-error')?.textContent).toContain('offline');
    fail = false;
    await click(byId(container, 'load-error-retry'));
    expect(byId(container, 'load-error')).toBeNull();
    expect(byId(container, 'meeting-notes')).not.toBeNull();
  });

  it('reads the expansion again on the retry of a failed read', async () => {
    let fail = true;
    mocks.handlers['meetings.results.enhancePreview'] = async () => {
      if (fail) throw new Error('offline');
      return previewOf([{ own: true, text: 'One', seconds: null }]);
    };
    const { container } = await mount(<NotesPreviewPanel meetingId={MEETING} runId={RUN} onCopied={() => undefined} />);
    await settle();
    expect(byId(container, 'load-error')).not.toBeNull();
    fail = false;
    await click(byId(container, 'load-error-retry'));
    expect(byId(container, 'notes-preview')).not.toBeNull();
  });
});

describe('copy', () => {
  it('writes the notes to the clipboard once for a double click, and again after the first is done', async () => {
    seedNotes('Saved');
    const pending = deferred<boolean>();
    mocks.copy = () => pending.promise;
    const { container } = await mount(<MeetingNotes meetingId={MEETING} />);
    const button = byId(container, 'meeting-notes-copy');
    await click(button, button);
    expect(mocks.copied).toEqual(['Saved']);
    await act(async () => {
      pending.resolve(true);
      await flush();
    });
    expect(byId(container, 'meeting-notes-copy-status')?.textContent).toBe(en.meetings.notes.workbench.copied);
    await click(button);
    expect(mocks.copied).toHaveLength(2);
  });

  it('writes the expansion once for a double click, without invisible characters', async () => {
    mocks.client.setQueryData(PREVIEW_KEY, previewOf([{ own: true, text: 'Chốt\u202e giá\u2800', seconds: null }]));
    mocks.copy = () => new Promise(() => undefined);
    const { container } = await mount(<NotesPreviewPanel meetingId={MEETING} runId={RUN} onCopied={() => undefined} />);
    const button = byId(container, 'notes-preview-copy');
    await click(button, button);
    expect(mocks.copied).toHaveLength(1);
    expect(mocks.copied[0]).toContain('Chốt giá');
    expect(mocks.copied[0]).not.toMatch(/[\u202e\u2800]/u);
  });
});

describe('the lines of the expansion', () => {
  it('shows clean text, a time only when it is a real one, and no count of dropped lines that is not a number', async () => {
    const onSeek = vi.fn();
    const lines: PreviewLine[] = [
      { own: false, text: `${'Hẹn gặp'.normalize('NFD')}\u202e\u3164`, seconds: 125 },
      { own: false, text: 'a', seconds: Number.NaN },
      { own: false, text: 'b', seconds: -1 },
      { own: false, text: 'c', seconds: 86_401 },
      { own: false, text: 'd', seconds: Number.POSITIVE_INFINITY },
      { own: false, text: 'e', seconds: undefined as unknown as null },
    ];
    mocks.client.setQueryData(PREVIEW_KEY, previewOf(lines, Number.NaN));
    const { container } = await mount(<NotesPreviewPanel meetingId={MEETING} runId={RUN} onCopied={() => undefined} onSeek={onSeek} />);
    const rows = container.querySelectorAll('li[data-own]');
    expect(rows).toHaveLength(6);
    expect(rows[0]?.textContent).toContain('Hẹn gặp');
    expect(rows[0]?.textContent).not.toMatch(/[\u202e\u3164]/u);
    const chips = container.querySelectorAll('[data-testid="notes-chip-seek"]');
    expect(chips).toHaveLength(1);
    expect(chips[0]?.getAttribute('class')).toContain('max-md:min-w-11');
    expect(chips[0]?.getAttribute('class')).toContain('max-md:min-h-11');
    await click(chips[0] ?? null);
    expect(onSeek).toHaveBeenCalledExactlyOnceWith(125);
    expect(container.textContent).not.toContain('NaN');
  });
});

describe('what a phone and a screen reader get', () => {
  it('gives the times in the notes a 44 px square and says politely that Vy is at work', async () => {
    seedNotes('[01:05] Chốt giá', true);
    const { container } = await mount(<MeetingNotes meetingId={MEETING} onSeek={() => undefined} />);
    const seek = byId(container, 'notes-timestamp-seek');
    expect(seek?.getAttribute('class')).toContain('max-md:min-w-11');
    expect(seek?.getAttribute('class')).toContain('max-md:min-h-11');
    await click(byId(container, 'meeting-notes-enhance'));
    const running = container.querySelectorAll('[role="status"]').find((n) => n.textContent === en.meetings.results.vy.running);
    expect(running?.getAttribute('aria-live')).toBe('polite');
  });

  it('says politely that the expansion was copied', async () => {
    mocks.client.setQueryData(PREVIEW_KEY, previewOf([{ own: true, text: 'One', seconds: null }]));
    mocks.handlers['meetings.results.copySummary'] = async () => ({ meetingId: MEETING, decisions: 0, items: 0, dropped: 0 });
    const { container } = await mount(<NotesPreviewPanel meetingId={MEETING} runId={RUN} onCopied={() => undefined} />);
    await click(byId(container, 'notes-preview-copy-summary'));
    const copied = container.querySelectorAll('[role="status"]').find((n) => n.textContent === en.meetings.results.vy.copied);
    expect(copied?.getAttribute('aria-live')).toBe('polite');
  });
});
